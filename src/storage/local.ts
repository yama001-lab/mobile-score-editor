/**
 * ブラウザ内への保存。サーバーは使わない。
 *
 * 保存先は IndexedDB（容量が大きく、Safari でも数百MBまで使える）。読み書きの呼び出しは同期のまま使えるよう、
 * 起動時に `initStorage()` で全曲をメモリに読み込み、書き込みは IndexedDB へ順に流す（失敗は `onStorageError` で知らせる）。
 * IndexedDB が使えない環境（古いブラウザ・一部のプライベートモード）と、`initStorage()` を呼ぶ前は localStorage に保存する。
 * 以前の版が localStorage に保存した楽譜は、`initStorage()` が IndexedDB へ移してから localStorage から消す。
 *
 * - iPad の Safari はアプリを裏に回すと IndexedDB の接続を切ることがあるので、書き込みに失敗したら開き直して1回やり直す
 * - 同じ楽譜を別のタブ（ホーム画面のアプリとSafariなど）でも開いているときのため、書いたら BroadcastChannel で知らせる。
 *   受け取った側は `onExternalChange` で知り、`refreshStorage()` で読み直す
 * - 消した楽譜はすぐには消さずゴミ箱（trashedAt）に入れ、30日たったら起動時に消す
 */
import { SCHEMA_VERSION, Score } from '../model/score';

const PREFIX = 'score-editor:';
const INDEX_KEY = PREFIX + 'index';
const LAST_KEY = PREFIX + 'last';
const DB_NAME = 'mobile-score-editor';
const STORE = 'scores';
const OPEN_TIMEOUT_MS = 5000;
/** ゴミ箱に置いておく日数 */
export const TRASH_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;

export interface ScoreSummary {
  id: string;
  title: string;
  updatedAt: number;
  /** ゴミ箱に入れた時刻 */
  trashedAt?: number;
}

interface Row extends ScoreSummary {
  json: string;
}

export type StorageBackend = 'indexeddb' | 'localstorage';

let backend: StorageBackend = 'localstorage';
let factoryRef: IDBFactory | null = null;
let db: IDBDatabase | null = null;
/** IndexedDB のときの全曲（id → 行） */
const cache = new Map<string, Row>();
let pending: Promise<void> = Promise.resolve();
const errorListeners: ((err: unknown) => void)[] = [];
const changeListeners: ((ids: string[]) => void)[] = [];
let channel: BroadcastChannel | null = null;

export function storageBackend(): StorageBackend {
  return backend;
}

/** IndexedDB への書き込みに失敗したときに呼ばれる */
export function onStorageError(fn: (err: unknown) => void): void {
  errorListeners.push(fn);
}

/** 別のタブ・画面が楽譜を書き換えたときに呼ばれる（書き換わった楽譜の id） */
export function onExternalChange(fn: (ids: string[]) => void): void {
  changeListeners.push(fn);
}

function reportError(err: unknown) {
  for (const fn of errorListeners) fn(err);
}

function announce(ids: string[]) {
  try { channel?.postMessage({ type: 'changed', ids }); } catch { /* 知らせられなくても保存はできている */ }
}

// ---------- localStorage ----------

function readIndex(): ScoreSummary[] {
  try {
    return JSON.parse(localStorage.getItem(INDEX_KEY) || '[]');
  } catch {
    return [];
  }
}

function writeIndex(list: ScoreSummary[]) {
  localStorage.setItem(INDEX_KEY, JSON.stringify(list));
}

function safeGet(k: string): string | null {
  try { return localStorage.getItem(k); } catch { return null; }
}
function safeSet(k: string, v: string) {
  try { localStorage.setItem(k, v); } catch { /* 最後に開いた曲を覚えられないだけ */ }
}
function safeRemove(k: string) {
  try { localStorage.removeItem(k); } catch { /* 無視 */ }
}

// ---------- IndexedDB ----------

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('保存が取り消されました'));
  });
}

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // まれに open が返ってこないことがある（Safari）。待ち続けず localStorage で始める
    const timer = setTimeout(() => reject(new Error('IndexedDB を開けませんでした（時間切れ）')), OPEN_TIMEOUT_MS);
    const r = factory.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    r.onsuccess = () => {
      clearTimeout(timer);
      const d = r.result;
      // ほかのタブが新しい版で開こうとしたら譲る。接続が切れたら次の書き込みで開き直す
      d.onversionchange = () => { d.close(); if (db === d) db = null; };
      (d as IDBDatabase & { onclose: (() => void) | null }).onclose = () => { if (db === d) db = null; };
      resolve(d);
    };
    r.onerror = () => { clearTimeout(timer); reject(r.error); };
    r.onblocked = () => { clearTimeout(timer); reject(new Error('blocked')); };
  });
}

async function connection(): Promise<IDBDatabase> {
  if (db) return db;
  if (!factoryRef) throw new Error('保存先が開かれていません');
  db = await openDb(factoryRef);
  return db;
}

async function runTx(work: (store: IDBObjectStore) => void): Promise<void> {
  const d = await connection();
  const tx = d.transaction(STORE, 'readwrite');
  work(tx.objectStore(STORE));
  await txDone(tx);
}

/** 書き込みを順に流す（前の書き込みの失敗で止まらない）。接続が切れていたら開き直して1回やり直す */
function enqueue(work: (store: IDBObjectStore) => void, ids: string[]): Promise<void> {
  pending = pending.then(async () => {
    try {
      await runTx(work);
    } catch {
      try {
        try { db?.close(); } catch { /* もう閉じている */ }
        db = null;
        await runTx(work);
      } catch (err) {
        reportError(err);
        return;
      }
    }
    announce(ids);
  });
  return pending;
}

/** 待っている書き込みがすべて終わるまで待つ */
export function flushStorage(): Promise<void> {
  return pending;
}

async function readAll(): Promise<Row[]> {
  const d = await connection();
  return req(d.transaction(STORE, 'readonly').objectStore(STORE).getAll() as IDBRequest<Row[]>);
}

/**
 * 起動時に1回呼ぶ。IndexedDB を開いて全曲を読み込み、localStorage に残る古い保存を移す。
 * 使えなければ localStorage のまま続ける。戻り値は使うことになった保存先。
 */
export async function initStorage(factory: IDBFactory | undefined = globalThis.indexedDB): Promise<StorageBackend> {
  if (!factory) return backend;
  try {
    factoryRef = factory;
    db = null;
    const rows = await readAll();
    const d = db!;
    cache.clear();
    for (const r of rows) cache.set(r.id, r);
    // localStorage の古い保存を移す（新しいほうを残す）
    const moved: Row[] = [];
    for (const s of readIndex()) {
      const json = safeGet(PREFIX + 'score:' + s.id);
      if (!json) continue;
      const have = cache.get(s.id);
      if (!have || have.updatedAt < s.updatedAt) moved.push({ ...s, json });
    }
    if (moved.length) {
      const tx = d.transaction(STORE, 'readwrite');
      for (const r of moved) tx.objectStore(STORE).put(r);
      await txDone(tx);
      for (const r of moved) cache.set(r.id, r);
    }
    // 移し終えたものだけ消す（容量を空ける）
    for (const s of readIndex()) safeRemove(PREFIX + 'score:' + s.id);
    safeRemove(INDEX_KEY);
    backend = 'indexeddb';
    if (typeof BroadcastChannel !== 'undefined') {
      channel?.close();
      channel = new BroadcastChannel('score-editor');
      channel.onmessage = (e) => {
        const ids = (e.data as { ids?: string[] })?.ids;
        if (Array.isArray(ids)) void refreshStorage().then(() => { for (const fn of changeListeners) fn(ids); });
      };
    }
    purgeTrash();
  } catch {
    factoryRef = null;
    db = null;
    backend = 'localstorage';
  }
  return backend;
}

/** IndexedDB から全曲を読み直す（ほかのタブで書き換わったとき、画面に戻ってきたとき） */
export async function refreshStorage(): Promise<void> {
  if (backend !== 'indexeddb') return;
  await pending;
  try {
    const rows = await readAll();
    cache.clear();
    for (const r of rows) cache.set(r.id, r);
  } catch { /* 読めなければ今のまま */ }
}

// ---------- 共通の窓口 ----------

function allSummaries(): ScoreSummary[] {
  return backend === 'indexeddb'
    ? [...cache.values()].map(({ json: _json, ...rest }) => rest)
    : readIndex();
}

/** 楽譜の一覧（ゴミ箱の中は除く）。新しい順 */
export function listScores(): ScoreSummary[] {
  return allSummaries().filter((s) => !s.trashedAt).sort((a, b) => b.updatedAt - a.updatedAt);
}

/** ゴミ箱の中。消した順（新しい順） */
export function listTrash(): ScoreSummary[] {
  return allSummaries().filter((s) => s.trashedAt).sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
}

function putRow(row: Row) {
  if (backend === 'indexeddb') {
    cache.set(row.id, row);
    void enqueue((st) => st.put(row), [row.id]);
  } else {
    localStorage.setItem(PREFIX + 'score:' + row.id, row.json);
    const list = readIndex().filter((s) => s.id !== row.id);
    const { json: _json, ...summary } = row;
    list.push(summary);
    writeIndex(list);
  }
}

function getRow(id: string): Row | null {
  if (backend === 'indexeddb') return cache.get(id) ?? null;
  const json = safeGet(PREFIX + 'score:' + id);
  const s = readIndex().find((x) => x.id === id);
  return json && s ? { ...s, json } : null;
}

export function saveScore(score: Score, opts: { makeLast?: boolean } = {}): void {
  putRow({ id: score.id, title: score.title, updatedAt: score.updatedAt, json: JSON.stringify(score) });
  if (opts.makeLast !== false) safeSet(LAST_KEY, score.id);
}

export function loadScore(id: string): Score | null {
  const raw = getRow(id)?.json;
  if (!raw) return null;
  try {
    return migrate(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** 楽譜をゴミ箱に入れる（30日のあいだは restoreScore で戻せる） */
export function deleteScore(id: string, now = Date.now()): void {
  const row = getRow(id);
  if (row) putRow({ ...row, trashedAt: now });
  if (safeGet(LAST_KEY) === id) safeRemove(LAST_KEY);
}

/** ゴミ箱から戻す */
export function restoreScore(id: string): void {
  const row = getRow(id);
  if (!row) return;
  const { trashedAt: _t, ...rest } = row;
  putRow(rest);
}

/** ゴミ箱から完全に消す */
export function purgeScore(id: string): void {
  if (backend === 'indexeddb') {
    cache.delete(id);
    void enqueue((st) => st.delete(id), [id]);
  } else {
    safeRemove(PREFIX + 'score:' + id);
    writeIndex(readIndex().filter((s) => s.id !== id));
  }
  if (safeGet(LAST_KEY) === id) safeRemove(LAST_KEY);
}

/** ゴミ箱に入れて30日たったものを消す */
export function purgeTrash(now = Date.now()): void {
  for (const s of listTrash()) if (now - (s.trashedAt ?? now) > TRASH_DAYS * DAY) purgeScore(s.id);
}

export function lastScoreId(): string | null {
  return safeGet(LAST_KEY);
}

/** このアプリの保存データのおおよその量（バイト） */
export function usageBytes(): number {
  if (backend === 'indexeddb') {
    let n = 0;
    for (const r of cache.values()) n += r.json.length * 2;
    return n;
  }
  let n = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(PREFIX)) n += (k.length + (localStorage.getItem(k)?.length ?? 0)) * 2;
    }
  } catch { /* 読めない環境 */ }
  return n;
}

/** 古い形式のデータを今の形式に直す。schemaVersion を上げたらここに変換を足す。 */
export function migrate(data: unknown): Score {
  const s = data as Score;
  if (!s || typeof s !== 'object' || !Array.isArray(s.parts) || !s.parts.length) throw new Error('楽譜データではありません');
  for (const p of s.parts) {
    if (!p || !Array.isArray(p.measures)) throw new Error('楽譜データが壊れています');
  }
  if (!s.schemaVersion) s.schemaVersion = SCHEMA_VERSION;
  return s;
}

/** 試験用：保存先を最初の状態（localStorage）に戻す */
export function resetStorageForTest(): void {
  db?.close();
  db = null;
  factoryRef = null;
  channel?.close();
  channel = null;
  cache.clear();
  backend = 'localstorage';
  pending = Promise.resolve();
}

/** 試験用：IndexedDB の接続が切れた状態にする（iPad で裏に回したとき） */
export function dropConnectionForTest(): void {
  db?.close();
}
