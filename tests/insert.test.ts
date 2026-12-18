// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { createScore, eventTicks, measureEvents } from '../src/model/score';

const names = (e: Editor, mi: number, p = 0) =>
  e.score.parts[p].measures[mi].events.map((ev) => (ev.kind === 'note' ? `${ev.pitches[0].step}${ev.duration}` : `r${ev.duration}`)).join(' ');

describe('挿入入力', () => {
  it('途中に入れると後ろの音がずれ、小節をまたいだ音はタイで分かれる', () => {
    const e = new Editor(createScore());
    e.setMode('input');
    for (const k of ['C', 'D', 'E', 'F'] as const) e.inputStep(k);
    e.setCursor({ partIndex: 0, measureIndex: 0, eventIndex: 1 });
    e.toggleInsertMode();
    e.inputStep('G');
    expect(names(e, 0)).toBe('Cq Gq Dq Eq');
    expect(names(e, 1).startsWith('Fq')).toBe(true);
    // 入力位置は入れた音のすぐ後ろ
    expect(e.cursor).toMatchObject({ measureIndex: 0, eventIndex: 2 });
    // 1小節目の合計はそのまま
    expect(e.score.parts[0].measures[0].events.reduce((s, ev) => s + eventTicks(ev), 0)).toBe(1920);
  });

  it('曲の終わりの休符を詰めて使うので、小節は増えない', () => {
    const e = new Editor(createScore());
    e.setMode('input');
    e.inputStep('C');
    const n = e.score.parts[0].measures.length;
    e.setCursor({ partIndex: 0, measureIndex: 0, eventIndex: 0 });
    e.toggleInsertMode();
    e.inputStep('A');
    expect(e.score.parts[0].measures.length).toBe(n);
    expect(names(e, 0).startsWith('Aq Cq')).toBe(true);
  });

  it('ほかの譜表は動かない', () => {
    const e = new Editor(createScore({ grandStaff: true }));
    e.setMode('input');
    e.setCursor({ partIndex: 1, measureIndex: 0, eventIndex: 0 });
    e.inputStep('C');
    e.setCursor({ partIndex: 0, measureIndex: 0, eventIndex: 0 });
    e.toggleInsertMode();
    e.inputStep('E');
    expect(names(e, 0, 1).startsWith('Cq')).toBe(true);
  });

  it('元に戻すと挿入前に戻る', () => {
    const e = new Editor(createScore());
    e.setMode('input');
    e.inputStep('C');
    e.inputStep('D');
    const before = JSON.stringify(e.score.parts);
    e.setCursor({ partIndex: 0, measureIndex: 0, eventIndex: 0 });
    e.toggleInsertMode();
    e.inputStep('B');
    e.undo();
    expect(JSON.stringify(e.score.parts)).toBe(before);
  });

  it('スラーはずれた音についたまま', () => {
    const e = new Editor(createScore());
    e.setMode('input');
    e.inputStep('C');
    e.inputStep('D');
    e.toggleSpanner('slur');
    const ids = e.score.parts[0].measures[0].events.slice(0, 2).map((x) => x.id);
    e.setCursor({ partIndex: 0, measureIndex: 0, eventIndex: 0 });
    e.toggleInsertMode();
    e.inputStep('E');
    const now = measureEvents(e.score.parts[0].measures[0]).map((x) => x.id);
    expect(now.slice(1, 3)).toEqual(ids);
  });
});

describe('パート譜・譜表の名前・音色の出し入れ', async () => {
  const { extractParts } = await import('../src/model/score');
  const { toMusicXml } = await import('../src/export/musicxml');
  const { parseMusicXml } = await import('../src/import/musicxml');

  it('選んだ譜表だけの楽譜を作り、元は変えない', () => {
    const e = new Editor(createScore({ grandStaff: true }));
    e.setMode('input');
    e.inputStep('C');
    e.inputStep('D');
    e.toggleSpanner('slur');
    const only = extractParts(e.score, [1]);
    expect(only.parts.map((p) => p.name)).toEqual(['左手']);
    expect(only.spanners ?? []).toHaveLength(0);
    expect(e.score.parts).toHaveLength(2);
    expect(extractParts(e.score, [0]).spanners).toHaveLength(1);
    expect(() => extractParts(e.score, [])).toThrow();
  });

  it('名前と音色を MusicXML で出し入れできる', () => {
    if (typeof DOMParser === 'undefined') return;
    const e = new Editor(createScore());
    e.setPartName(0, 'フルート');
    e.setPartInstrument(0, 'flute');
    const back = parseMusicXml(toMusicXml(e.score)).score;
    expect(back.parts[0].name).toBe('フルート');
    expect(back.parts[0].instrument).toBe('flute');
  });
});

describe('元に戻す履歴', () => {
  it('長い曲でも、1回の操作で増えるのは変わった小節の分だけ', () => {
    const e = new Editor(createScore({ grandStaff: true }));
    e.setMode('input');
    for (let i = 0; i < 200 * 4; i++) e.inputStep('C');
    const full = JSON.stringify(e.score).length;
    for (let i = 0; i < 100; i++) e.inputStep('D');
    // 全体の写しを100回とる（約 full×100）より十分小さい
    expect(e.historySize()).toBeLessThan(full * 10);
  });

  it('元に戻したあとに続けて入力すると、やり直しの履歴は消える（入力が消えない）', () => {
    const e = new Editor(createScore());
    e.setMode('input');
    e.inputStep('C');
    e.inputStep('D');
    e.undo();
    e.inputStep('E');
    e.redo(); // やり直すものはない
    expect(e.score.parts[0].measures[0].events.slice(0, 2).map((x) => (x.kind === 'note' ? x.pitches[0].step : 'r'))).toEqual(['C', 'E']);
  });

  it('元に戻すと更新時刻は進む（バックアップの判定がずれない）', () => {
    const e = new Editor(createScore());
    e.inputMidi(60);
    const t = e.score.updatedAt;
    e.undo();
    expect(e.score.updatedAt).toBeGreaterThanOrEqual(t);
  });
});
