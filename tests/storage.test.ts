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
