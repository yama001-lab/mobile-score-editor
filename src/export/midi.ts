/**
 * 標準MIDIファイル（.mid、フォーマット1）に書き出す。
 * 鳴らす内容は再生と同じ buildSchedule() を使うので、リピート・D.S.・強弱・装飾音・ペダルなどもそのまま入る。
 * 時間は曲頭のテンポで拍に直す（途中のテンポ変更やフェルマータは、音の時刻としては正しく入るが、小節線は少しずれて見える）。
 */
import { PPQ } from '../model/duration';
import { Instrument, Score, tempoAt, timeSigAt } from '../model/score';
import { buildSchedule } from '../audio/schedule';

/** General MIDI の音色番号 */
export const GM_PROGRAM: Record<Instrument, number> = {
  piano: 0, organ: 19, strings: 48, flute: 73, guitar: 24, bass: 33, synth: 81,
};

function vlq(n: number): number[] {
  n = Math.max(0, Math.round(n));
  const out = [n & 0x7f];
  while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
  return out;
}

function u32(n: number) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
function u16(n: number) { return [(n >> 8) & 255, n & 255]; }
function ascii(s: string): number[] {
  return [...new TextEncoder().encode(s)];
}

interface TrackEvent { tick: number; order: number; bytes: number[] }

function track(events: TrackEvent[]): number[] {
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body: number[] = [];
  let last = 0;
  for (const e of events) {
    body.push(...vlq(e.tick - last), ...e.bytes);
    last = e.tick;
  }
  body.push(0, 0xff, 0x2f, 0);
  return [...ascii('MTrk'), ...u32(body.length), ...body];
}

export function scoreToMidi(score: Score): Uint8Array {
  const sched = buildSchedule(score, 0);
  const tempo = tempoAt(score, 0);
  const ticksPerSec = (tempo / 60) * PPQ;
  const toTick = (sec: number) => Math.round(sec * ticksPerSec);
  const ts = timeSigAt(score, 0);

  const head: TrackEvent[] = [];
  const title = ascii(score.title || '');
  head.push({ tick: 0, order: 0, bytes: [0xff, 0x03, ...vlq(title.length), ...title] });
  const us = Math.round(60_000_000 / tempo);
  head.push({ tick: 0, order: 1, bytes: [0xff, 0x51, 3, (us >> 16) & 255, (us >> 8) & 255, us & 255] });
  head.push({ tick: 0, order: 2, bytes: [0xff, 0x58, 4, ts.beats, Math.round(Math.log2(ts.beatType)), 24, 8] });
  const kf = score.keyFifths ?? 0;
  head.push({ tick: 0, order: 3, bytes: [0xff, 0x59, 2, kf & 255, 0] });
  const tracks = [track(head)];

  score.parts.forEach((part, pi) => {
    const ch = pi >= 9 ? (pi + 1) % 16 : pi % 16; // 10ch（打楽器）は使わない
    const evs: TrackEvent[] = [];
    const name = ascii(part.name || `譜表${pi + 1}`);
    evs.push({ tick: 0, order: 0, bytes: [0xff, 0x03, ...vlq(name.length), ...name] });
    evs.push({ tick: 0, order: 1, bytes: [0xc0 | ch, GM_PROGRAM[part.instrument] ?? 0] });
    for (const n of sched.notes) {
      if (n.partIndex !== pi) continue;
      const midi = Math.min(127, Math.max(0, n.midi));
      const vel = Math.min(127, Math.max(1, Math.round((n.velocity ?? 0.75) * 100)));
      const on = toTick(n.time);
      const off = Math.max(on + 1, toTick(n.time + n.duration));
      // 同じ時刻なら「止める」を先に（同じ高さの音が続くとき）
      evs.push({ tick: on, order: 3, bytes: [0x90 | ch, midi, vel] });
      evs.push({ tick: off, order: 2, bytes: [0x80 | ch, midi, 0] });
    }
    tracks.push(track(evs));
  });

  const header = [...ascii('MThd'), ...u32(6), ...u16(1), ...u16(tracks.length), ...u16(PPQ)];
  return new Uint8Array([...header, ...tracks.flat()]);
}
