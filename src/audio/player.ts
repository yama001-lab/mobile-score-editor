/**
 * 再生。少し先までの音だけを順に予約していく（長い曲でも一度に大量の音を作らない）。
 * 再生位置は onMark で知らせ、画面側で楽譜上に印を出す。
 */
import { Score, playOrder, tempoAt, timeSigAt } from '../model/score';
import { ScheduledMark, beatUnitTicks, buildSchedule, secondsPerTick } from './schedule';
import { Voice, audioContext, playClick, playNote, unlock } from './synth';

const LOOKAHEAD = 0.4;
const TICK_MS = 60;

export interface PlayOptions {
  fromMeasure?: number;
  /** 再生位置が次の音符に進んだとき（パートごと） */
  onMark?: (mark: ScheduledMark) => void;
  onEnd?: () => void;
  /** 拍ごとにクリックを鳴らす */
  metronome?: boolean;
  /** 始める前に1小節ぶん数える */
  countIn?: boolean;
  /** この小節まで（範囲の再生） */
  toMeasure?: number;
  /** 終わったら頭からくり返す（範囲の練習） */
  loop?: boolean;
}

/** カウントの拍（再生開始からの秒、負の値） */
export function countInBeats(score: Score, fromMeasure: number): { time: number; accent: boolean }[] {
  const order = playOrder(score);
  const first = order.find((m) => m >= fromMeasure) ?? fromMeasure;
  const ts = timeSigAt(score, first);
  const unit = beatUnitTicks(ts);
  const spt = secondsPerTick(tempoAt(score, first));
  const n = Math.max(1, Math.round((ts.beats * (1920 / ts.beatType)) / unit));
  return Array.from({ length: n }, (_, i) => ({ time: (i - n) * unit * spt, accent: i === 0 }));
}

export class Player {
  private timer = 0;
  private raf = 0;
  private voices: Voice[] = [];
  private onEnd: (() => void) | null = null;
  playing = false;

  play(score: Score, opts: PlayOptions = {}) {
    this.stop();
    unlock();
    const c = audioContext();
    if (!c) return false;
    const sched = buildSchedule(score, opts.fromMeasure ?? 0, opts.toMeasure);
    if (!sched.length) { this.playing = false; return true; }
    const count = opts.countIn ? countInBeats(score, opts.fromMeasure ?? 0) : [];
    const beats = [...count, ...(opts.metronome ? sched.beats : [])];
    const t0 = c.currentTime + 0.12 - (count[0]?.time ?? 0);
    const len = sched.length;
    // くり返し（範囲の練習）では、音・拍・目印をそれぞれ何回目かで数える。カウントは最初の1回だけ
    let ni = 0, bi = 0, mi = 0;
    let nRound = 0, bRound = 0, mRound = 0;
    const loopBeats = opts.metronome ? sched.beats : [];
    this.playing = true;
    this.onEnd = opts.onEnd ?? null;
    const pump = () => {
      const horizon = c.currentTime + LOOKAHEAD - t0;
      for (;;) {
        if (ni >= sched.notes.length) {
          if (!opts.loop || !sched.notes.length) break;
          ni = 0;
          nRound++;
        }
        const n = sched.notes[ni];
        if (n.time + nRound * len >= horizon) break;
        ni++;
        // 同じ高さの音が続くとき聞き分けられるよう、ほんの少し短くする
        const v = playNote(n.instrument, n.midi, t0 + n.time + nRound * len, Math.max(0.05, n.duration - 0.02), n.velocity ?? 0.75);
        if (v) this.voices.push(v);
      }
      for (;;) {
        const list = bRound === 0 ? beats : loopBeats;
        if (bi >= list.length) {
          if (!opts.loop || !loopBeats.length) break;
          bi = 0;
          bRound++;
          continue;
        }
        const b = list[bi];
        if (b.time + bRound * len >= horizon) break;
        bi++;
        const v = playClick(t0 + b.time + bRound * len, b.accent);
        if (v) this.voices.push(v);
      }
      if (this.voices.length > 200) this.voices.splice(0, this.voices.length - 200);
    };
    const follow = () => {
      const now = c.currentTime - t0;
      for (;;) {
        if (mi >= sched.marks.length) {
          if (!opts.loop) break;
          if (now < (mRound + 1) * len) break;
          mi = 0;
          mRound++;
        }
        const m = sched.marks[mi];
        if (!m || m.time + mRound * len > now) break;
        mi++;
        opts.onMark?.(m);
      }
      if (!opts.loop && now >= len + 0.1) {
        this.finish();
        return;
      }
      this.raf = requestAnimationFrame(follow);
    };
    pump();
    this.timer = window.setInterval(pump, TICK_MS);
    this.raf = requestAnimationFrame(follow);
    return true;
  }

  private finish() {
    clearInterval(this.timer);
    cancelAnimationFrame(this.raf);
    this.playing = false;
    const cb = this.onEnd;
    this.onEnd = null;
    cb?.();
  }

  stop() {
    if (!this.playing) return;
    for (const v of this.voices) v.stop();
    this.voices = [];
    this.finish();
  }
}
