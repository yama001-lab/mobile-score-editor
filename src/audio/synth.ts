/**
 * Web Audio API だけで作る簡単な音源。音源ファイルは使わない（軽さ優先）。
 * - piano: 三角波＋倍音のサイン波を、だんだん暗く・小さくする（減衰する音）
 * - synth: のこぎり波2本を少しずらして重ね、ローパスフィルターを通す（伸びる電子音）
 * - organ / strings / flute: 伸びる音。guitar / bass: はじいて減衰する音
 * iPadのSafariは、画面に触れた操作の中で AudioContext を作り直す／再開する必要がある（unlock()）。
 */
import { Instrument } from '../model/score';

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

type AudioContextCtor = typeof AudioContext;

export function audioContext(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor: AudioContextCtor | undefined =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext;
  if (!Ctor) return null;
  ctx = new Ctor();
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.ratio.value = 4;
  master = ctx.createGain();
  master.gain.value = 0.8;
  master.connect(comp).connect(ctx.destination);
  return ctx;
}

let unlocked = false;

/** 画面に触れたときに呼ぶ。iPadで音が出るようにする。 */
export function unlock() {
  const c = audioContext();
  if (!c) return;
  // 鳴る状態なら何もしない（触れるたびに呼ばれる。スリープ・着信のあとは suspended / interrupted になる）
  if (c.state === 'running' && unlocked) return;
  unlocked = true;
  void c.resume().catch(() => undefined);
  // iOSの古い版向け：無音を一度鳴らすと以降の音が出る
  const b = c.createBuffer(1, 1, 22050);
  const s = c.createBufferSource();
  s.buffer = b;
  s.connect(c.destination);
  s.start(0);
}

let a4 = 440;
/** チューニング（A4の周波数 Hz）を変える */
export function setTuning(hz: number) {
  a4 = Math.min(480, Math.max(400, hz || 440));
}
const freqOf = (midi: number) => a4 * Math.pow(2, (midi - 69) / 12);

export interface Voice {
  /** 音を止める（離鍵）。when は AudioContext の時刻、省略で今すぐ */
  stop(when?: number): void;
}

/**
 * 1音を鳴らし始める。start は AudioContext の時刻。
 * duration を渡すとその長さで自動的に止める。
 */
export function playNote(instrument: Instrument, midi: number, start?: number, duration?: number, velocity = 0.8): Voice | null {
  const c = audioContext();
  if (!c || !master) return null;
  const t = Math.max(start ?? c.currentTime, c.currentTime);
  const f = freqOf(midi);
  const out = c.createGain();
  out.connect(master);
  const oscs: OscillatorNode[] = [];
  let release = 0.12;

  if (instrument === 'synth') {
    const filter = c.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.value = 2;
    filter.frequency.setValueAtTime(Math.min(f * 6, 9000), t);
    filter.frequency.exponentialRampToValueAtTime(Math.min(f * 3, 6000), t + 0.3);
    filter.connect(out);
    for (const detune of [-7, 7]) oscs.push(osc(c, 'sawtooth', f, detune, 1, filter));
    const peak = 0.13 * velocity;
    out.gain.setValueAtTime(0, t);
    out.gain.linearRampToValueAtTime(peak, t + 0.015);
    out.gain.linearRampToValueAtTime(peak * 0.7, t + 0.2);
    release = 0.1;
  } else if (instrument === 'organ') {
    // 足鍵盤のような倍音（16'・8'・4'・2 2/3'）をそのまま重ねる。減衰しない
    for (const [mul, g] of [[0.5, 0.25], [1, 0.6], [2, 0.35], [3, 0.15], [4, 0.1]] as const) oscs.push(osc(c, 'sine', f * mul, 0, g, out));
    const peak = 0.22 * velocity;
    out.gain.setValueAtTime(0, t);
    out.gain.linearRampToValueAtTime(peak, t + 0.02);
    release = 0.06;
  } else if (instrument === 'strings') {
    // ゆっくり立ち上がるのこぎり波3本＋ビブラート
    const filter = c.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = Math.min(f * 4, 7000);
    filter.connect(out);
    const lfo = c.createOscillator();
    lfo.frequency.value = 5.2;
    const depth = c.createGain();
    depth.gain.value = 6;
    lfo.connect(depth);
    for (const detune of [-9, 0, 9]) {
      const o = osc(c, 'sawtooth', f, detune, 0.33, filter);
      depth.connect(o.detune);
      oscs.push(o);
    }
    oscs.push(lfo);
    const peak = 0.16 * velocity;
    out.gain.setValueAtTime(0, t);
    out.gain.linearRampToValueAtTime(peak, t + 0.12);
    release = 0.3;
  } else if (instrument === 'flute') {
    // サイン波＋少しの倍音、やわらかい立ち上がりとビブラート
    const lfo = c.createOscillator();
    lfo.frequency.value = 4.8;
    const depth = c.createGain();
    depth.gain.value = 5;
    lfo.connect(depth);
    for (const [mul, g] of [[1, 0.85], [2, 0.12], [3, 0.05]] as const) {
      const o = osc(c, 'sine', f * mul, 0, g, out);
      depth.connect(o.detune);
      oscs.push(o);
    }
    oscs.push(lfo);
    const peak = 0.24 * velocity;
    out.gain.setValueAtTime(0, t);
    out.gain.linearRampToValueAtTime(peak, t + 0.06);
    release = 0.12;
  } else if (instrument === 'guitar' || instrument === 'bass') {
    // はじく音：明るく始まってすぐ暗くなり、減衰する
    const bass = instrument === 'bass';
    const decay = bass ? 2.2 : Math.max(0.8, 2.6 - (midi - 52) * 0.04);
    const filter = c.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.value = bass ? 1 : 3;
    filter.frequency.setValueAtTime(Math.min(f * (bass ? 6 : 12), 9000), t);
    filter.frequency.exponentialRampToValueAtTime(Math.min(f * (bass ? 2 : 3), 5000), t + 0.25);
    filter.connect(out);
    oscs.push(osc(c, bass ? 'triangle' : 'sawtooth', f, 0, bass ? 1 : 0.5, filter));
    if (!bass) oscs.push(osc(c, 'triangle', f, 4, 0.5, filter));
    const peak = (bass ? 0.4 : 0.26) * velocity;
    out.gain.setValueAtTime(0, t);
    out.gain.linearRampToValueAtTime(peak, t + 0.003);
    out.gain.exponentialRampToValueAtTime(peak * 0.3, t + 0.3);
    out.gain.exponentialRampToValueAtTime(0.0008, t + decay);
    release = 0.1;
  } else {
    // ピアノ風：高い音ほど早く減衰する
    const decay = Math.max(0.6, 3.2 - (midi - 48) * 0.04);
    const filter = c.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(f * 10, 12000), t);
    filter.frequency.exponentialRampToValueAtTime(Math.min(f * 2.5, 8000), t + decay * 0.6);
    filter.connect(out);
    const parts: [OscillatorType, number, number][] = [
      ['triangle', 1, 0.9],
      ['sine', 2, 0.35],
      ['sine', 3, 0.12],
    ];
    for (const [type, mul, gain] of parts) oscs.push(osc(c, type, f * mul, mul > 1 ? 3 : 0, gain, filter));
    const peak = 0.32 * velocity * (midi > 84 ? 0.7 : 1);
    out.gain.setValueAtTime(0, t);
    out.gain.linearRampToValueAtTime(peak, t + 0.004);
    out.gain.exponentialRampToValueAtTime(peak * 0.35, t + 0.25);
    out.gain.exponentialRampToValueAtTime(0.0008, t + decay);
    release = 0.18;
  }

  for (const o of oscs) o.start(t);
  let stopped = false;
  const stop = (when?: number) => {
    if (stopped) return;
    stopped = true;
    const at = Math.max(when ?? c.currentTime, t + 0.01);
    out.gain.cancelScheduledValues(at);
    // 現在値から滑らかに消す（プツッという音を防ぐ）
    out.gain.setTargetAtTime(0, at, release / 4);
    for (const o of oscs) safeStop(o, at + release * 2);
    setTimeout(() => out.disconnect(), Math.max(0, (at - c.currentTime + release * 2) * 1000) + 100);
  };
  if (duration !== undefined) stop(t + duration);
  else if (DECAYING.has(instrument)) {
    // 押しっぱなしでも、減衰しきったら止める
    for (const o of oscs) safeStop(o, t + 5);
  }
  return { stop };
}

/** 減衰して自然に消える音色（押しっぱなしでも止める） */
const DECAYING = new Set<Instrument>(['piano', 'guitar', 'bass']);

function osc(c: AudioContext, type: OscillatorType, freq: number, detune: number, gain: number, dest: AudioNode): OscillatorNode {
  const o = c.createOscillator();
  o.type = type;
  o.frequency.value = freq;
  o.detune.value = detune;
  const g = c.createGain();
  g.gain.value = gain;
  o.connect(g).connect(dest);
  return o;
}

/** メトロノームのクリック。accent は小節の頭 */
export function playClick(start: number, accent: boolean): Voice | null {
  const c = audioContext();
  if (!c || !master) return null;
  const t = Math.max(start, c.currentTime);
  const o = c.createOscillator();
  o.type = 'square';
  o.frequency.value = accent ? 1760 : 1175;
  const g = c.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(accent ? 0.22 : 0.13, t + 0.001);
  g.gain.exponentialRampToValueAtTime(0.0005, t + 0.05);
  o.connect(g).connect(master);
  o.start(t);
  safeStop(o, t + 0.07);
  setTimeout(() => g.disconnect(), Math.max(0, (t - c.currentTime) * 1000) + 200);
  // 止めたとき：まだ鳴っていない（予約しただけの）クリックも鳴らさない
  return {
    stop: () => {
      try { g.disconnect(); } catch { /* もう外れている */ }
    },
  };
}

function safeStop(o: OscillatorNode, when: number) {
  try { o.stop(when); } catch { /* 古いSafariは stop() を2回呼ぶと例外になる */ }
}
