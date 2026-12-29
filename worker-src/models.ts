/*
 * Beat This! beat and downbeat tracking, and FireRedVAD for the sung parts.
 * AGPL-3.0 (LICENSE in the repo root). The weights: Beat This! MIT (CP JKU),
 * FireRedVAD Apache-2.0 (FireRedTeam); NOTICES-PLUS.md.
 *
 * Runs inside the analysis worker. Everything here is optional: a model that
 * won't load or infer resolves to null and the caller keeps essentia's answer.
 */
import * as ort from 'onnxruntime-web/wasm';
import { VOCAL_MEAN, VOCAL_SCALE } from './cmvn';

// Set by the host's init message (the .wasm must be the package's own, so it matches the JS).
let beatModelUrl = '';
let vocalModelUrl = '';
export function setUrls(u: { wasmUrl?: string; modelUrl?: string; vocalModelUrl?: string }) {
  if (u.wasmUrl) ort.env.wasm.wasmPaths = { wasm: u.wasmUrl };
  if (u.modelUrl) beatModelUrl = u.modelUrl;
  if (u.vocalModelUrl) vocalModelUrl = u.vocalModelUrl;
}
// No cross-origin isolation here, so no SharedArrayBuffer: one thread.
ort.env.wasm.numThreads = 1;

// ---- FFT (radix-2, in place) -------------------------------------------

function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let start = 0; start < n; start += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = start + k;
        const b = a + len / 2;
        const or = re[b]! * cr - im[b]! * ci;
        const oi = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - or;
        im[b] = im[a]! - oi;
        re[a] = re[a]! + or;
        im[a] = im[a]! + oi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** Periodic Hann, as torch.hann_window(periodic=True). */
function hann(size: number): Float64Array {
  const w = new Float64Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return w;
}

/** torch.stft(center=True, pad_mode="reflect") padding. */
function reflectPad(samples: Float32Array, pad: number): Float32Array {
  const out = new Float32Array(samples.length + 2 * pad);
  for (let i = 0; i < pad; i++) out[i] = samples[pad - i]!;
  out.set(samples, pad);
  for (let i = 1; i <= pad; i++) out[pad + samples.length - 1 + i] = samples[samples.length - 1 - i]!;
  return out;
}

// ---- Beat This! log-mel front end -------------------------------------

export const BEAT_SR = 22050;
const BEAT_FFT = 1024;
const BEAT_HOP = 441;
const BEAT_MELS = 128;
export const BEAT_FPS = BEAT_SR / BEAT_HOP; // 50

function hzToMel(hz: number): number {
  const fSp = 200 / 3;
  const minLogHz = 1000;
  const minLogMel = minLogHz / fSp;
  const logstep = Math.log(6.4) / 27;
  return hz >= minLogHz ? minLogMel + Math.log(hz / minLogHz) / logstep : hz / fSp;
}

function melToHz(mel: number): number {
  const fSp = 200 / 3;
  const minLogHz = 1000;
  const minLogMel = minLogHz / fSp;
  const logstep = Math.log(6.4) / 27;
  return mel >= minLogMel ? minLogHz * Math.exp(logstep * (mel - minLogMel)) : fSp * mel;
}

let melFilters: { first: number; weights: Float64Array }[] | null = null;

/** Triangular Slaney-scale filters, unit peak (torchaudio norm=None), 30 Hz–11 kHz. */
function filterbank() {
  if (melFilters) return melFilters;
  const bins = BEAT_FFT / 2 + 1;
  const lo = hzToMel(30);
  const hi = hzToMel(11000);
  const edges = Array.from({ length: BEAT_MELS + 2 }, (_, i) => melToHz(lo + ((hi - lo) * i) / (BEAT_MELS + 1)));
  melFilters = [];
  for (let m = 0; m < BEAT_MELS; m++) {
    const [left, centre, right] = [edges[m]!, edges[m + 1]!, edges[m + 2]!];
    const toBin = (hz: number) => (hz * BEAT_FFT) / BEAT_SR;
    const first = Math.max(0, Math.floor(toBin(left)));
    const last = Math.min(bins - 1, Math.ceil(toBin(right)));
    const weights = new Float64Array(Math.max(0, last - first + 1));
    for (let b = first; b <= last; b++) {
      const hz = (b * BEAT_SR) / BEAT_FFT;
      const rising = centre > left ? (hz - left) / (centre - left) : 0;
      const falling = right > centre ? (right - hz) / (right - centre) : 0;
      weights[b - first] = Math.max(0, Math.min(rising, falling));
    }
    melFilters.push({ first, weights });
  }
  return melFilters;
}

/** [frames][128] row-major log-mel of mono PCM at 22,050 Hz. */
export function beatSpectrogram(samples: Float32Array): { values: Float32Array; frames: number } | null {
  const pad = BEAT_FFT / 2;
  if (samples.length <= pad + 1) return null;
  const padded = reflectPad(samples, pad);
  const frames = Math.floor((padded.length - BEAT_FFT) / BEAT_HOP) + 1;
  const window = hann(BEAT_FFT);
  const filters = filterbank();
  const norm = Math.sqrt(BEAT_FFT); // torchaudio normalized=True
  const values = new Float32Array(frames * BEAT_MELS);
  const re = new Float64Array(BEAT_FFT);
  const im = new Float64Array(BEAT_FFT);
  const mag = new Float64Array(BEAT_FFT / 2 + 1);
  for (let f = 0; f < frames; f++) {
    const start = f * BEAT_HOP;
    for (let i = 0; i < BEAT_FFT; i++) {
      re[i] = padded[start + i]! * window[i]!;
      im[i] = 0;
    }
    fft(re, im);
    for (let b = 0; b < mag.length; b++) mag[b] = Math.hypot(re[b]!, im[b]!) / norm;
    for (let m = 0; m < BEAT_MELS; m++) {
      const { first, weights } = filters[m]!;
      let e = 0;
      for (let k = 0; k < weights.length; k++) e += mag[first + k]! * weights[k]!;
      values[f * BEAT_MELS + m] = Math.log1p(1000 * Math.max(e, 1e-10));
    }
  }
  return { values, frames };
}

// ---- Beat This! ------------------------------------------------------------

/**
 * Beat This! final0 (the official checkpoint, MIT), exported to ONNX on
 * 2026-10-23 with only its MatMuls quantized to int8 (23 MB). With the convolutions
 * quantized too it finds no beats; this one matches the float model on 99-100% of beats and every downbeat.
 */
const CHUNK_FRAMES = 1500;
const BORDER_FRAMES = 6;
const PEAK_WINDOW = 7;
const MIN_BEATS = 8;

let beatSession: Promise<ort.InferenceSession | null> | null = null;
/** The model didn't load the last time it was asked for: the song has no beats for that reason alone. */
export let beatModelMissing = false;

function session(url: string): Promise<ort.InferenceSession | null> {
  return ort.InferenceSession.create(url, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' }).catch(
    (e: unknown) => {
      console.warn(`automix: model ${url} unavailable`, e);
      return null;
    },
  );
}

export interface ModelGrid {
  beats: number[];
  downbeats: number[];
  bpm: number;
  confidence: number;
}

/**
 * Beats and downbeats of [pcm] (mono, 22,050 Hz); times offset by
 * [offsetSec]. Null when the model can't load or finds no plausible grid.
 */
export async function trackBeats(pcm: Float32Array, offsetSec: number): Promise<ModelGrid | null> {
  const spec = beatSpectrogram(pcm);
  if (!spec) return null;
  beatSession ??= session(beatModelUrl);
  const s = await beatSession;
  beatModelMissing = !s;
  if (!s) { beatSession = null; return null; }   // (loaded again for the next song: a failed load isn't kept)

  const beatLogits = new Float32Array(spec.frames);
  const downLogits = new Float32Array(spec.frames);
  const stride = CHUNK_FRAMES - 2 * BORDER_FRAMES;
  for (let start = 0; start < spec.frames; start += stride) {
    const length = Math.min(CHUNK_FRAMES, spec.frames - start);
    if (length <= 2 * BORDER_FRAMES && start > 0) break;
    const chunk = spec.values.slice(start * BEAT_MELS, (start + length) * BEAT_MELS);
    const out = await s.run({ [s.inputNames[0]!]: new ort.Tensor('float32', chunk, [1, length, BEAT_MELS]) }).catch((e: unknown) => {
      beatSession = null;   // (nor is a session that failed: the next song loads the model again)
      void s.release().catch(() => {});
      throw e;
    });
    const beat = out[s.outputNames[0]!]!.data as Float32Array;
    const down = out[s.outputNames[1]!]!.data as Float32Array;
    const keepFrom = start === 0 ? 0 : BORDER_FRAMES;
    const keepTo = start + length >= spec.frames ? length : length - BORDER_FRAMES;
    for (let i = keepFrom; i < keepTo; i++) {
      beatLogits[start + i] = beat[i]!;
      downLogits[start + i] = down[i]!;
    }
    if (start + length >= spec.frames) break;
  }

  const beatFrames = pickPeaks(beatLogits);
  const beats = beatFrames.map((f) => f / BEAT_FPS + offsetSec);
  if (beats.length < MIN_BEATS) return null;
  const bpm = tempoFromBeats(beats);
  if (bpm <= 0) return null;
  const downbeats = [
    ...new Set(
      pickPeaks(downLogits)
        .map((f) => f / BEAT_FPS + offsetSec)
        .map((t) => beats.reduce((best, b) => (Math.abs(b - t) < Math.abs(best - t) ? b : best), beats[0]!)),
    ),
  ].sort((a, b) => a - b);
  const confidence = gridConfidence(
    beats,
    beatFrames.map((f) => beatLogits[Math.round(f)] ?? 0),
  );
  return { beats, downbeats, bpm, confidence };
}

/** Local maxima over seven frames with a positive logit, ties collapsed, refined by a parabola. */
export function pickPeaks(logits: Float32Array): number[] {
  const half = PEAK_WINDOW >> 1;
  const peaks: number[] = [];
  for (let i = 0; i < logits.length; i++) {
    if (logits[i]! <= 0) continue;
    let max = true;
    for (let o = -half; o <= half && max; o++) {
      const n = i + o;
      if (n >= 0 && n < logits.length && logits[n]! > logits[i]!) max = false;
    }
    if (max) peaks.push(i);
  }
  const deduped: number[] = [];
  for (let i = 0; i < peaks.length; i++) {
    let mean = peaks[i]!;
    let count = 1;
    while (i + 1 < peaks.length && peaks[i + 1]! - mean <= 1) {
      i++;
      count++;
      mean += (peaks[i]! - mean) / count;
    }
    deduped.push(Math.round(mean));
  }
  return deduped.map((f) => {
    if (f <= 0 || f + 1 >= logits.length) return f;
    const l = logits[f - 1]!;
    const c = logits[f]!;
    const r = logits[f + 1]!;
    const d = l - 2 * c + r;
    if (Math.abs(d) <= 1e-9) return f;
    return f + Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / d));
  });
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[s.length >> 1]!;
}

export function tempoFromBeats(beats: number[]): number {
  if (beats.length < MIN_BEATS) return 0;
  const gaps = beats.slice(1).map((b, i) => b - beats[i]!);
  const rough = median(gaps);
  if (rough <= 0) return 0;
  const kept = gaps.filter((g) => Math.abs(g - rough) <= rough * 0.2);
  const interval = median(kept.length >= 4 ? kept : gaps);
  if (interval <= 0) return 0;
  // a window read at double time (every eighth note, over 220 BPM) is halved, not thrown away
  // (spec/automix/analysis-cases.md "A beat window kept": Clarity's opening at 255)
  let bpm = 60 / interval;
  while (bpm > 220) bpm /= 2;
  return bpm >= 40 && bpm <= 220 ? bpm : 0;
}

/** Regularity of the spacing and decisiveness of the peaks, capped at 0.95. */
export function gridConfidence(beats: number[], peakLogits: number[]): number {
  if (beats.length < MIN_BEATS) return 0;
  const gaps = beats.slice(1).map((b, i) => b - beats[i]!);
  const interval = median(gaps);
  if (interval <= 0) return 0;
  const regular = gaps.filter((g) => Math.abs(g - interval) <= interval * 0.1).length / gaps.length;
  const strength = 1 / (1 + Math.exp(-(median(peakLogits) - 0.5)));
  return Math.max(0, Math.min(0.95, 0.35 + 0.4 * regular + 0.25 * strength));
}

// ---- FireRedVAD: where a song is sung --------------------------
// (spec/automix/analysis-cases.md "The singing model")

const VOCAL_SR = 16000;
const VOCAL_FRAME = 400;   // 25 ms
const VOCAL_HOP = 160;     // 10 ms
const VOCAL_FFT = 512;
const VOCAL_MELS = VOCAL_MEAN.length;
const VOCAL_LOG_FLOOR = 1.1920929e-7;
/** The curve's values a second, and how many a full window has. */
export const VOCAL_FPS = 44100 / 1024;
const VOCAL_FRAMES = 959;

/** 44.1 kHz to 16 kHz (160 : 441): a Kaiser-windowed sinc, flat to 7.3 kHz, closed at 8 kHz. */
const UP = 160;
const DOWN = 441;
const SINC_HALF = 176;     // input samples either side
let sincPhases: Float64Array[] | null = null;
function bessel0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; term > sum * 1e-12; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}
function resamplePhases(): Float64Array[] {
  const cutoff = 7680 / 44100;   // of the input rate
  const beta = 8;
  return Array.from({ length: UP }, (_, phase) => {
    const taps = new Float64Array(2 * SINC_HALF);
    let sum = 0;
    for (let i = 0; i < taps.length; i++) {
      const x = i - SINC_HALF + 1 - phase / UP;
      const w = Math.abs(x) >= SINC_HALF ? 0 : bessel0(beta * Math.sqrt(1 - (x / SINC_HALF) ** 2));
      const arg = 2 * Math.PI * cutoff * x;
      taps[i] = w * (Math.abs(arg) < 1e-9 ? 1 : Math.sin(arg) / arg);
      sum += taps[i]!;
    }
    return taps.map((v) => v / sum);
  });
}
export function to16k(samples: Float32Array): Float32Array {
  sincPhases ??= resamplePhases();
  const out = new Float32Array(Math.floor((samples.length * UP) / DOWN));
  for (let n = 0; n < out.length; n++) {
    const at = n * DOWN;
    const taps = sincPhases[at % UP]!;
    const first = Math.floor(at / UP) - SINC_HALF + 1;
    let v = 0;
    for (let i = Math.max(0, -first), end = Math.min(taps.length, samples.length - first); i < end; i++) v += samples[first + i]! * taps[i]!;
    out[n] = v;
  }
  return out;
}

/** Kaldi's mel filters over the FFT's bins, 20 Hz to 8 kHz. */
let vocalFilters: { first: number; weights: Float64Array }[] | null = null;
function kaldiFilters() {
  if (vocalFilters) return vocalFilters;
  const mel = (hz: number) => 1127 * Math.log(1 + hz / 700);
  const lo = mel(20);
  const step = (mel(VOCAL_SR / 2) - lo) / (VOCAL_MELS + 1);
  vocalFilters = Array.from({ length: VOCAL_MELS }, (_, m) => {
    const left = lo + m * step;
    const centre = left + step;
    const right = centre + step;
    const weights: number[] = [];
    let first = 0;
    for (let b = 0; b < VOCAL_FFT / 2; b++) {
      const at = mel((b * VOCAL_SR) / VOCAL_FFT);
      if (at <= left || at >= right) continue;
      if (!weights.length) first = b;
      weights.push(at <= centre ? (at - left) / step : (right - at) / step);
    }
    return { first, weights: Float64Array.from(weights) };
  });
  return vocalFilters;
}

/** [frames][80] normalised log-mel features of mono PCM at 16 kHz (-1 to 1), as Kaldi's fbank gives them. */
export function vocalFeatures(samples: Float32Array): { values: Float32Array; frames: number } | null {
  if (samples.length < VOCAL_FRAME) return null;
  const frames = 1 + Math.floor((samples.length - VOCAL_FRAME) / VOCAL_HOP);
  const filters = kaldiFilters();
  const povey = Float64Array.from({ length: VOCAL_FRAME }, (_, i) => (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (VOCAL_FRAME - 1))) ** 0.85);
  const values = new Float32Array(frames * VOCAL_MELS);
  const x = new Float64Array(VOCAL_FRAME);
  const re = new Float64Array(VOCAL_FFT);
  const im = new Float64Array(VOCAL_FFT);
  for (let f = 0; f < frames; f++) {
    let mean = 0;
    for (let i = 0; i < VOCAL_FRAME; i++) {
      x[i] = Math.max(-32768, Math.min(32767, samples[f * VOCAL_HOP + i]! * 32768));   // the model's scale: 16-bit
      mean += x[i]! / VOCAL_FRAME;
    }
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < VOCAL_FRAME; i++) re[i] = (x[i]! - mean - 0.97 * (x[Math.max(0, i - 1)]! - mean)) * povey[i]!;
    fft(re, im);
    for (let m = 0; m < VOCAL_MELS; m++) {
      const { first, weights } = filters[m]!;
      let e = 0;
      for (let k = 0; k < weights.length; k++) e += (re[first + k]! ** 2 + im[first + k]! ** 2) * weights[k]!;
      values[f * VOCAL_MELS + m] = (Math.log(Math.max(e, VOCAL_LOG_FLOOR)) - VOCAL_MEAN[m]!) * VOCAL_SCALE[m]!;
    }
  }
  return { values, frames };
}

/** The model's speech, singing and music values, frame by frame, as the planner's curve of `points` values. */
export function sungCurve(probs: Float32Array, points: number): Float32Array {
  const frames = Math.floor(probs.length / 3);
  // the higher of speech (a rapped line) and singing; the model's 0.5 is the planner's 0.25 (VOCAL_SUNG)
  const sung = Float32Array.from({ length: frames }, (_, f) => {
    const p = Math.max(probs[f * 3]!, probs[f * 3 + 1]!) || 0;   // (not a number: not sung)
    return p < 0.5 ? p / 2 : 0.25 + (p - 0.5) * 1.5;
  });
  return Float32Array.from({ length: points }, (_, k) => {
    const at = Math.max(0, Math.min(frames - 1, (k / VOCAL_FPS) * 100 - 1.25));   // frame i stands for (i + 1.25) x 10 ms
    const i = Math.min(frames - 2, Math.floor(at));
    return i < 0 ? sung[0]! : sung[i]! + (sung[i + 1]! - sung[i]!) * (at - i);
  });
}

let vocalSession: Promise<ort.InferenceSession | null> | null = null;

/** How sung each moment of the window at [startSec] of a mono song (44.1 kHz) is, 0-1. Null when the model can't run. */
export async function vocalCurve(song: Float32Array, startSec: number): Promise<Float32Array | null> {
  const from = Math.round(startSec * 44100);
  const pcm = song.subarray(from, from + (VOCAL_FRAMES - 1) * 1024);
  const spec = vocalFeatures(to16k(pcm));
  if (!spec) return null;
  vocalSession ??= session(vocalModelUrl);
  const s = await vocalSession;
  if (!s) { vocalSession = null; return null; }
  const out = await s.run({ [s.inputNames[0]!]: new ort.Tensor('float32', spec.values, [1, spec.frames, VOCAL_MELS]) });
  const probs = out[s.outputNames[0]!]!.data as Float32Array;
  return sungCurve(probs, Math.min(VOCAL_FRAMES, Math.floor(pcm.length / 1024) + 1));
}
