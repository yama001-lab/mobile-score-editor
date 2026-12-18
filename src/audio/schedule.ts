/** 楽譜を「いつ・どの高さを・どれだけ鳴らすか」の一覧にする。音は出さないので単体テストできる。 */
import { PPQ } from '../model/duration';
import { toMidi } from '../model/pitch';
import {
  Instrument, Score, TimeSignature, VOICE_COUNT, capacityAt, eventTicks, measureCapacity, playOrder, tempoAt, timeSigAt, voiceEvents,
} from '../model/score';
import { ottavaShifts, resolveSpanners } from '../model/marks';
import { DynamicsTrack, fermataPauses, graceTimes, noteVelocity, shortenFor } from './expression';

export interface ScheduledNote {
  /** 再生開始からの秒 */
  time: number;
  duration: number;
  midi: number;
  instrument: Instrument;
  partIndex: number;
  /** 強さ 0〜1.2 くらい（強弱記号・アクセントから）。省略時は既定の強さ */
  velocity?: number;
}

/** 再生中の位置を楽譜上に示すための目印 */
export interface ScheduledMark {
  time: number;
  partIndex: number;
  measureIndex: number;
  eventIndex: number;
}

/** メトロノームの1拍 */
export interface ScheduledBeat {
  time: number;
  /** 小節の頭（強く鳴らす） */
  accent: boolean;
}

export interface Schedule {
  notes: ScheduledNote[];
  marks: ScheduledMark[];
  /** メトロノームの拍（演奏順） */
  beats: ScheduledBeat[];
  /** 全体の長さ（秒） */
  length: number;
}

/** メトロノームで数える1拍のティック（6/8・9/8・12/8 などは付点4分で数える） */
export function beatUnitTicks(ts: TimeSignature): number {
  const unit = (PPQ * 4) / ts.beatType;
  return ts.beatType >= 8 && ts.beats % 3 === 0 && ts.beats > 3 ? unit * 3 : unit;
}

export function secondsPerTick(tempo: number) {
  return 60 / (tempo * PPQ);
}

/**
 * fromMeasure 小節目（0始まり）から最後まで。リピート記号と番号付きカッコをたどって、同じ小節を何度も鳴らす。
 * タイでつながった同じ高さの音は1つの長い音にする。テンポは小節ごと（途中のテンポ変更は小節の頭から効く）。
 */
export function buildSchedule(score: Score, fromMeasure = 0, toMeasure?: number): Schedule {
  const full = playOrder(score);
  // 再生を始める小節が最初に出てくる所から（なければその後ろの小節から）
  let k0 = full.indexOf(fromMeasure);
  if (k0 < 0) k0 = full.findIndex((m) => m > fromMeasure);
  let order = k0 < 0 ? [] : full.slice(k0);
  // toMeasure までの区間だけ（範囲の再生）：区間の外へ出たところで終わる
  if (toMeasure !== undefined) {
    const k1 = order.findIndex((m) => m < fromMeasure || m > toMeasure);
    if (k1 >= 0) order = order.slice(0, k1);
  }
  // 演奏順の各小節の開始時刻と、1ティックの秒数
  const starts: number[] = [];
  const spts: number[] = [];
  let t = 0;
  // フェルマータ：その音の終わりで、全パートそろって音の長さぶん待つ（リピートで同じ小節を弾くたびに待つ）
  const pauses = fermataPauses(score, 0, (mi) => capacityAt(score, mi), (mi, ticks) => ticks * secondsPerTick(tempoAt(score, mi)));
  const pauseBefore = (mi: number, tick: number) => {
    let s = 0;
    for (const p of pauses) if (p.measure === mi && p.tick <= tick) s += p.seconds;
    return s;
  };
  order.forEach((mi, k) => {
    starts[k] = t;
    spts[k] = secondsPerTick(tempoAt(score, mi));
    t += capacityAt(score, mi) * spts[k] + pauseBefore(mi, Infinity);
  });
  const length = t;
  const timeAt = (k: number, tick: number) => starts[k] + tick * spts[k] + pauseBefore(order[k], tick);

  const notes: ScheduledNote[] = [];
  const marks: ScheduledMark[] = [];
  // メトロノーム：小節の頭からの拍。弱起の小節は小節の終わりにそろえて数える
  const beats: ScheduledBeat[] = [];
  order.forEach((mi, k) => {
    const ts = timeSigAt(score, mi);
    const unit = beatUnitTicks(ts);
    const cap = capacityAt(score, mi);
    const offset = Math.max(0, measureCapacity(ts) - cap);
    for (let pos = Math.ceil(offset / unit) * unit; pos < offset + cap; pos += unit) {
      beats.push({ time: timeAt(k, pos - offset), accent: pos === 0 });
    }
  });
  // オクターブ記号：書いた高さから鳴らす高さへのずれ
  const shifts = ottavaShifts(score);
  // ペダル：音符・休符が鳴った時刻（リピートで何度も鳴るので並び）。あとでペダルの区間を求める
  const pedals = resolveSpanners(score).filter((r) => r.spanner.kind === 'pedal');
  const pedalIds = new Set(pedals.flatMap((r) => [r.from.ev.id, r.to.ev.id]));
  const played = new Map<string, { start: number; end: number }[]>();
  score.parts.forEach((part, partIndex) => {
    const dyn = new DynamicsTrack(score, partIndex);
    // 譜表ごとの音量（0〜1）。0（消音）なら鳴らさない
    const partGain = part.volume ?? 1;
    if (partGain <= 0) return;
    /** 声部1の強さ（小節の位置 → 強さ）。声部2の音は、同じ時刻の声部1の強さで鳴らす */
    const v1Levels = new Map<number, { tick: number; level: number }[]>();
    // 声部ごとに。目印（再生位置）は声部1だけ
    for (let voice = 0; voice < VOICE_COUNT; voice++) {
      if (voice && !part.measures.some((m) => m.voice2)) continue;
      // タイで次へ続く音（MIDI番号 → 鳴らしている音）
      let tied = new Map<number, ScheduledNote>();
      order.forEach((mi, k) => {
        let tick = 0;
        voiceEvents(part.measures[mi], voice).forEach((ev, eventIndex) => {
          const len = eventTicks(ev);
          const start = timeAt(k, tick);
          const end = timeAt(k, tick + len);
          if (!voice) marks.push({ time: start, partIndex, measureIndex: mi, eventIndex });
          if (pedalIds.has(ev.id)) played.set(ev.id, [...(played.get(ev.id) ?? []), { start, end }]);
          const next = new Map<number, ScheduledNote>();
          let level = dyn.levelAt(ev);
          if (!voice) {
            if (!v1Levels.has(mi)) v1Levels.set(mi, []);
            v1Levels.get(mi)!.push({ tick, level });
          } else if (!ev.dynamic) {
            for (const x of v1Levels.get(mi) ?? []) if (x.tick <= tick) level = x.level;
          }
          if (ev.kind === 'note') {
            const shift = shifts.get(ev.id) ?? 0;
            // 装飾音：本音符の頭から少しずつ鳴らし、本音符はそのぶん遅らせる（タイの続きには付けない）
            let mainStart = start;
            if (ev.graces?.length) {
              const g = graceTimes(ev.graces, end - start);
              ev.graces.forEach((gr, gi) => {
                for (const p of gr.pitches) {
                  notes.push({
                    time: start + g.offsets[gi], duration: g.lengths[gi], midi: toMidi(p) + shift, instrument: part.instrument,
                    partIndex, velocity: noteVelocity(ev, level) * 0.85 * partGain,
                  });
                }
              });
              mainStart = start + g.total;
            }
            // スタッカートなどは鳴らす長さを縮める（タイの途中は縮めない）
            const playEnd = ev.tie ? end : mainStart + (end - mainStart) * shortenFor(ev);
            for (const p of ev.pitches) {
              const midi = toMidi(p) + shift;
              let n = tied.get(midi);
              if (n) n.duration = playEnd - n.time;
              else {
                n = {
                  time: mainStart, duration: playEnd - mainStart, midi, instrument: part.instrument, partIndex,
                  velocity: noteVelocity(ev, level) * partGain,
                };
                notes.push(n);
              }
              if (ev.tie) next.set(midi, n);
            }
          }
          tied = next;
          tick += len;
        });
        // 声部2のない小節ではタイは切れる
        if (voice && !part.measures[mi].voice2) tied = new Map();
      });
    }
  });
  // ペダル：踏んでいる間に鳴り始めた音は、ペダルを上げるまで伸ばす（同じパートの音）
  for (const r of pedals) {
    const downs = played.get(r.from.ev.id) ?? [];
    const ups = played.get(r.to.ev.id) ?? [];
    for (const d of downs) {
      const up = ups.find((u) => u.end > d.start);
      if (!up) continue;
      for (const n of notes) {
        if (n.partIndex !== r.partIndex || n.time < d.start - 1e-9 || n.time >= up.end - 1e-9) continue;
        n.duration = Math.max(n.duration, up.end - n.time);
      }
    }
  }
  notes.sort((a, b) => a.time - b.time);
  marks.sort((a, b) => a.time - b.time || a.partIndex - b.partIndex);
  return { notes, marks, beats, length };
}
