// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { buildSchedule } from '../src/audio/schedule';
import { countInBeats } from '../src/audio/player';
import { Editor } from '../src/editor/editor';
import { ticksOf } from '../src/model/duration';
import { createScore, eventTicks } from '../src/model/score';
import { scoreToMidi } from '../src/export/midi';
import { toMusicXml } from '../src/export/musicxml';
import { parseMusicXml } from '../src/import/musicxml';

describe('メトロノーム', () => {
  it('4/4 は1小節に4拍、頭を強く', () => {
    const e = new Editor(createScore({ tempo: 120 }));
    const b = buildSchedule(e.score).beats;
    expect(b).toHaveLength(8 * 4);
    expect(b.slice(0, 5).map((x) => [x.time, x.accent])).toEqual([[0, true], [0.5, false], [1, false], [1.5, false], [2, true]]);
  });

  it('6/8 は付点4分で2拍', () => {
    const e = new Editor(createScore({ tempo: 60, timeSignature: { beats: 6, beatType: 8 } }));
    expect(buildSchedule(e.score).beats.slice(0, 3).map((x) => x.accent)).toEqual([true, false, true]);
  });

  it('弱起の小節は小節の終わりにそろえて数える', () => {
    const e = new Editor(createScore({ tempo: 60 }));
    e.setPickup(480);
    const b = buildSchedule(e.score).beats;
    expect(b[0]).toEqual({ time: 0, accent: false });
    expect(b[1]).toEqual({ time: 1, accent: true });
  });

  it('カウントは1小節ぶん、再生の前（負の時刻）', () => {
    const e = new Editor(createScore({ tempo: 120, timeSignature: { beats: 3, beatType: 4 } }));
    expect(countInBeats(e.score, 0).map((x) => x.time)).toEqual([-1.5, -1, -0.5]);
  });
});

describe('32分音符と複付点', () => {
  it('複付点の4分音符は 480+240+120 ティック', () => {
    const e = new Editor(createScore());
    e.setInputDuration('q');
    e.toggleDot(2);
    e.inputMidi(60);
    const ev = e.score.parts[0].measures[0].events[0];
    expect(ev.dots).toBe(2);
    expect(eventTicks(ev)).toBe(ticksOf('q', 2));
    expect(eventTicks(ev)).toBe(840);
    // もう一度押すと外れる
    e.toggleDot(2);
    expect(e.inputDots).toBe(0);
  });

  it('32分音符・複付点を MusicXML で出し入れできる', () => {
    const e = new Editor(createScore());
    e.setInputDuration('32');
    e.inputMidi(60);
    e.setInputDuration('q');
    e.toggleDot(2);
    e.inputMidi(62);
    const back = parseMusicXml(toMusicXml(e.score)).score;
    const evs = back.parts[0].measures[0].events;
    expect([evs[0].duration, evs[0].dots]).toEqual(['32', 0]);
    expect([evs[1].duration, evs[1].dots]).toEqual(['q', 2]);
  });
});

describe('MIDI 書き出し', () => {
  it('ヘッダーとトラック数、音の数', () => {
    const e = new Editor(createScore({ grandStaff: true, tempo: 100 }));
    e.inputMidi(60);
    e.inputMidi(64);
    e.setPartInstrument(1, 'bass');
    e.setCursor({ partIndex: 1, measureIndex: 0, eventIndex: 0 });
    e.inputMidi(36);
    const bytes = scoreToMidi(e.score);
    const text = (a: number, n: number) => String.fromCharCode(...bytes.slice(a, a + n));
    expect(text(0, 4)).toBe('MThd');
    expect((bytes[10] << 8) | bytes[11]).toBe(3); // 指揮トラック＋2譜表
    expect((bytes[12] << 8) | bytes[13]).toBe(480);
    let noteOns = 0;
    let program33 = false;
    for (let i = 0; i < bytes.length - 2; i++) {
      if ((bytes[i] & 0xf0) === 0x90 && bytes[i + 2] > 0 && bytes[i + 1] >= 36 && bytes[i + 1] <= 64) noteOns++;
      if (bytes[i] === 0xc1 && bytes[i + 1] === 33) program33 = true;
    }
    expect(noteOns).toBeGreaterThanOrEqual(3);
    expect(program33).toBe(true);
  });
});

describe('操作の途中で失敗しても楽譜を壊さない', () => {
  it('例外が出た操作は丸ごと取り消す', () => {
    const e = new Editor(createScore());
    e.inputMidi(60);
    const before = JSON.stringify(e.score);
    const mutate = (e as unknown as { mutate: (fn: () => void) => void }).mutate.bind(e);
    expect(() => mutate(() => { e.score.parts[0].measures.length = 0; throw new Error('x'); })).toThrow('x');
    expect(JSON.stringify(e.score)).toBe(before);
  });
});
