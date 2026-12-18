/**
 * ブラウザ内への保存。サーバーは使わない。
 *
 * 保存先は IndexedDB（容量が大きく、Safari でも数百MBまで使える）。読み書きの呼び出しは同期のまま使えるよう、
 * 起動時に `initStorage()` で全曲をメモリに読み込み、書き込みは IndexedDB へ順に流す（失敗は `onStorageError` で知らせる）。
 * IndexedDB が使えない環境（古いブラウザ・一部のプライベートモード）と、`initStorage()` を呼ぶ前は localStorage に保存する。
 * 以前の版が localStorage に保存した楽譜は、`initStorage()` が IndexedDB へ移してから localStorage から消す。
 */
import { SCHEMA_VERSION, Score } from '../model/score';

const PREFIX = 'score-editor:';
const INDEX_KEY = PREFIX + 'index';
const LAST_KEY = PREFIX + 'last';
const DB_NAME = 'mobile-score-editor';
const STORE = 'scores';

export interface ScoreSummary {
  id: string;
  title: string;
  updatedAt: number;
}

interface Row extends ScoreSummary {
  json: string;
}

export type StorageBackend = 'indexeddb' | 'localstorage';

let backend: StorageBackend = 'localstorage';
let db: IDBDatabase | null = null;
/** IndexedDB のときの全曲（id → 行） */
const cache = new Map<string, Row>();
let pending: Promise<void> = Promise.resolve();
const errorListeners: ((err: unknown) => void)[] = [];

export function storageBackend(): StorageBackend {
  return backend;
}

/** IndexedDB への書き込みに失敗したときに呼ばれる */
export function onStorageError(fn: (err: unknown) => void): void {
  errorListeners.push(fn);
}

function reportError(err: unknown) {
  for (const fn of errorListeners) fn(err);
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
    const r = factory.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('blocked'));
  });
}

/** 書き込みを順に流す（前の書き込みの失敗で止まらない） */
function enqueue(work: (store: IDBObjectStore) => void): Promise<void> {
  const d = db;
  if (!d) return Promise.resolve();
  pending = pending.then(async () => {
    try {
      const tx = d.transaction(STORE, 'readwrite');
      work(tx.objectStore(STORE));
      await txDone(tx);
    } catch (err) {
      reportError(err);
    }
  });
  return pending;
}

/** 待っている書き込みがすべて終わるまで待つ */
export function flushStorage(): Promise<void> {
  return pending;
}

/**
 * 起動時に1回呼ぶ。IndexedDB を開いて全曲を読み込み、localStorage に残る古い保存を移す。
 * 使えなければ localStorage のまま続ける。戻り値は使うことになった保存先。
 */
export async function initStorage(factory: IDBFactory | undefined = globalThis.indexedDB): Promise<StorageBackend> {
  if (!factory) return backend;
  try {
    const d = await openDb(factory);
    const rows = await req(d.transaction(STORE, 'readonly').objectStore(STORE).getAll() as IDBRequest<Row[]>);
    cache.clear();
    for (const r of rows) cache.set(r.id, r);
    // localStorage の古い保存を移す（新しいほうを残す）
    const moved: Row[] = [];
    for (const s of readIndex()) {
      const json = safeGet(PREFIX + 'score:' + s.id);
      if (!json) continue;
      const have = cache.get(s.id);
      if (!have || have.updatedAt < s.updatedAt) moved.push({ id: s.id, title: s.title, updatedAt: s.updatedAt, json });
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
    db = d;
    backend = 'indexeddb';
    d.onversionchange = () => d.close();
  } catch {
    backend = 'localstorage';
  }
  return backend;
}

// ---------- 共通の窓口 ----------

export function listScores(): ScoreSummary[] {
  const list = backend === 'indexeddb'
    ? [...cache.values()].map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
    : readIndex();
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function saveScore(score: Score, opts: { makeLast?: boolean } = {}): void {
  const json = JSON.stringify(score);
  if (backend === 'indexeddb') {
    const row: Row = { id: score.id, title: score.title, updatedAt: score.updatedAt, json };
    cache.set(score.id, row);
    void enqueue((st) => st.put(row));
  } else {
    localStorage.setItem(PREFIX + 'score:' + score.id, json);
    const list = readIndex().filter((s) => s.id !== score.id);
    list.push({ id: score.id, title: score.title, updatedAt: score.updatedAt });
    writeIndex(list);
  }
  if (opts.makeLast !== false) safeSet(LAST_KEY, score.id);
}

export function loadScore(id: string): Score | null {
  const raw = backend === 'indexeddb' ? cache.get(id)?.json ?? null : safeGet(PREFIX + 'score:' + id);
  if (!raw) return null;
  try {
    return migrate(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function deleteScore(id: string): void {
  if (backend === 'indexeddb') {
    cache.delete(id);
    void enqueue((st) => st.delete(id));
  } else {
    localStorage.removeItem(PREFIX + 'score:' + id);
    writeIndex(readIndex().filter((s) => s.id !== id));
  }
  if (safeGet(LAST_KEY) === id) safeRemove(LAST_KEY);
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
  if (!s || typeof s !== 'object' || !Array.isArray(s.parts)) throw new Error('楽譜データではありません');
  if (!s.schemaVersion) s.schemaVersion = SCHEMA_VERSION;
  return s;
}

/** 試験用：保存先を最初の状態（localStorage）に戻す */
export function resetStorageForTest(): void {
  db?.close();
  db = null;
  cache.clear();
  backend = 'localstorage';
  pending = Promise.resolve();
}
