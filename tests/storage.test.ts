// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createScore } from '../src/model/score';
import {
  deleteScore, flushStorage, initStorage, lastScoreId, listScores, loadScore, resetStorageForTest, saveScore, storageBackend,
} from '../src/storage/local';

describe('IndexedDB への保存', () => {
  beforeEach(() => { localStorage.clear(); resetStorageForTest(); });
  afterEach(() => resetStorageForTest());

  it('localStorage の古い保存を移し、localStorage からは消す', async () => {
    const a = createScore({ title: '古い曲' });
    saveScore(a); // まだ localStorage
    expect(localStorage.getItem('score-editor:score:' + a.id)).not.toBeNull();
    const factory = new IDBFactory();
    expect(await initStorage(factory)).toBe('indexeddb');
    expect(storageBackend()).toBe('indexeddb');
    expect(loadScore(a.id)?.title).toBe('古い曲');
    expect(localStorage.getItem('score-editor:score:' + a.id)).toBeNull();
    expect(lastScoreId()).toBe(a.id);
  });

  it('書いた楽譜は開き直しても残り、消したものは消える', async () => {
    const factory = new IDBFactory();
    await initStorage(factory);
    const a = createScore({ title: 'A' });
    const b = createScore({ title: 'B' });
    saveScore(a);
    saveScore(b);
    deleteScore(a.id);
    await flushStorage();
    resetStorageForTest();
    await initStorage(factory);
    expect(listScores().map((s) => s.title)).toEqual(['B']);
    expect(loadScore(b.id)?.parts.length).toBe(1);
  });

  it('読み出した楽譜を書き換えても保存は変わらない', async () => {
    await initStorage(new IDBFactory());
    const a = createScore({ title: 'A' });
    saveScore(a);
    loadScore(a.id)!.title = 'X';
    expect(loadScore(a.id)!.title).toBe('A');
  });

  it('IndexedDB がなければ localStorage のまま', async () => {
    expect(await initStorage(undefined)).toBe('localstorage');
    const a = createScore({ title: 'A' });
    saveScore(a);
    expect(loadScore(a.id)?.title).toBe('A');
  });
});

describe('保存の信頼性', () => {
  beforeEach(() => { localStorage.clear(); resetStorageForTest(); });
  afterEach(() => resetStorageForTest());

  it('接続が切れても開き直して保存する（iPad で裏に回したとき）', async () => {
    const { dropConnectionForTest } = await import('../src/storage/local');
    const factory = new IDBFactory();
    await initStorage(factory);
    dropConnectionForTest();
    const a = createScore({ title: '切れたあと' });
    const errors: unknown[] = [];
    const { onStorageError } = await import('../src/storage/local');
    onStorageError((e) => errors.push(e));
    saveScore(a);
    await flushStorage();
    expect(errors).toHaveLength(0);
    resetStorageForTest();
    await initStorage(factory);
    expect(loadScore(a.id)?.title).toBe('切れたあと');
  });

  it('消した楽譜はゴミ箱に入り、戻せる。30日たつと消える', async () => {
    const { listTrash, restoreScore, purgeTrash } = await import('../src/storage/local');
    await initStorage(new IDBFactory());
    const a = createScore({ title: 'A' });
    saveScore(a);
    deleteScore(a.id, 1000);
    expect(listScores()).toHaveLength(0);
    expect(listTrash().map((s) => s.title)).toEqual(['A']);
    restoreScore(a.id);
    expect(listScores().map((s) => s.title)).toEqual(['A']);
    deleteScore(a.id, 1000);
    purgeTrash(1000 + 31 * 24 * 3600 * 1000);
    expect(listTrash()).toHaveLength(0);
    expect(loadScore(a.id)).toBeNull();
  });

  it('ほかのタブの書き込みを読み直せる', async () => {
    const { refreshStorage } = await import('../src/storage/local');
    const factory = new IDBFactory();
    await initStorage(factory);
    const a = createScore({ title: '前' });
    saveScore(a);
    await flushStorage();
    // 別のタブ：同じデータベースへ直接書く
    const db: IDBDatabase = await new Promise((res) => { const r = factory.open('mobile-score-editor', 1); r.onsuccess = () => res(r.result); });
    await new Promise<void>((res) => {
      const tx = db.transaction('scores', 'readwrite');
      tx.objectStore('scores').put({ id: a.id, title: '後', updatedAt: a.updatedAt + 1, json: JSON.stringify({ ...a, title: '後' }) });
      tx.oncomplete = () => res();
    });
    db.close();
    expect(loadScore(a.id)?.title).toBe('前');
    await refreshStorage();
    expect(loadScore(a.id)?.title).toBe('後');
  });

  it('壊れたデータは読まない', () => {
    localStorage.setItem('score-editor:score:x', '{"parts":[{"oops":1}]}');
    localStorage.setItem('score-editor:index', JSON.stringify([{ id: 'x', title: 'x', updatedAt: 1 }]));
    expect(loadScore('x')).toBeNull();
  });
});
