/* Vivimusic Web+ — automix/evidence.worker.js (a Worker of the hidden analysis frame, automix/host.js)
 *
 * The frame's long number work on a decoded song, off its thread: in Firefox that is YouTube Music's own.
 *   { id, op: 'mono', channels, sr, low }  -> { mono, low }   (low: with Automix v2's evidence, lowEnd)
 *   { id, op: 'beats', channels, sr, windows, durationSec, apple, vocalWindows }
 *        -> { pcm, appleWhy, fromApple }   (the windows [from, to) of the mono song; Apple's analysis
 *           where its times sit on our copy, apple-analysis.md rules 3-5)
 * answered as { id, ok: true, result } or { id, ok: false, error }.
 */
'use strict';
importScripts('apple-analysis.js');
const AppleA = globalThis.__viviAppleAnalysis;

function downmixToMono(channels) {
  if (channels.length === 1) return channels[0];
  const out = new Float32Array(channels[0].length);
  for (const data of channels) {
    for (let i = 0; i < out.length; i++) out[i] += data[i] / channels.length;
  }
  return out;
}

// Automix v2's low-end evidence, from one 250 Hz-and-under copy of the song.
function biquad(x, type, f, sr) {
  const w = 2 * Math.PI * f / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * Math.SQRT1_2);
  const b1 = type === 'lp' ? 1 - cw : -(1 + cw), b0 = Math.abs(b1) / 2, a0 = 1 + al;
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b0 / a0, A1 = -2 * cw / a0, A2 = (1 - al) / a0;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = B0 * x[i] + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
// A band (two high-passes, two low-passes).
const band = (x, lo, hi, r) => biquad(biquad(biquad(biquad(x, 'hp', lo, r), 'hp', lo, r), 'lp', hi, r), 'lp', hi, r);
// The song low-passed under 400 Hz, then every 16th sample (2756 Hz at 44.1 kHz).
function lowCopy(mono, sr) {
  const pre = biquad(biquad(mono, 'lp', 400, sr), 'lp', 400, sr);
  const step = 16, low = new Float32Array(Math.floor(pre.length / step));
  for (let i = 0; i < low.length; i++) low[i] = pre[i * step];
  return { low, r: sr / step };
}
// Production style (sub_bass_ratio): log10 of the energy at 25-60 Hz over
// 60-250 Hz in the song's middle 60%. Automix v2 never overlaps two songs
// 0.9 or more apart (an 808 song and a bass-guitar one). null: silent.
function subBassRatio({ low, r }) {
  const body = low.subarray(Math.floor(low.length / 5), Math.floor(low.length * 4 / 5));
  const energy = (x) => { let e = 0; for (let i = 0; i < x.length; i++) e += x[i] * x[i]; return e; };
  const sub = energy(band(body, 25, 60, r)), bass = energy(band(body, 60, 250, r));
  return sub > 0 && bass > 0 ? Math.log10(sub / bass) : null;
}
// Kick and bass level (bass_curve): 35-140 Hz RMS every 0.25 s, where 1 is
// the song's usual level (the 75th percentile of its per-second means).
// Beatless intros and outros read near 0: Automix v2's beatless bridge and
// fallback ladder read where a song has a beat from it. null: silent.
const BASS_STEP = 0.25;
function bassCurve({ low, r }) {
  const f = band(low, 35, 140, r);
  const edge = (i) => Math.round(i * BASS_STEP * r);
  const levels = [];
  for (let i = 0; edge(i + 1) <= f.length; i++) {
    let ss = 0;
    for (let k = edge(i); k < edge(i + 1); k++) ss += f[k] * f[k];
    levels.push(Math.sqrt(ss / Math.max(1, edge(i + 1) - edge(i))));
  }
  const perSec = Math.round(1 / BASS_STEP), seconds = [];
  for (let i = 0; i < levels.length; i += perSec) {
    const c = levels.slice(i, i + perSec);
    seconds.push(c.reduce((a, b) => a + b, 0) / c.length);
  }
  if (!seconds.length) return null;
  const sorted = seconds.slice().sort((a, b) => a - b);
  const ref = Math.max(sorted[Math.round((sorted.length - 1) * 0.75)], 1e-6);
  return { start: 0, step: BASS_STEP, values: levels.map((v) => Math.round((v / ref) * 1000) / 1000) };
}
// Pitch classes: every 0.5 s a 16384-point
// spectrum (2.7 Hz bins); each peak from 65 Hz to 2.1 kHz over twice the
// frame's median, parabolic on log magnitude, adds its square root to its
// two nearest pitch classes. chromaCurve: each
// frame summed to 1, with its weight against the song's median frame (drum
// frames weigh little). chroma: the whole song's profile, summed to 1.
// Automix v2's key checks read them. null: silent or too short.
const CHROMA_STEP = 0.5, CHROMA_LOW = 65, CHROMA_HIGH = 2100;
function fftMagnitudes(size) {
  const bits = Math.log2(size), rev = new Uint32Array(size);
  for (let i = 0; i < size; i++) rev[i] = (rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));
  const cos = new Float64Array(size / 2), sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / size); sin[i] = -Math.sin(2 * Math.PI * i / size); }
  const re = new Float64Array(size), im = new Float64Array(size), mag = new Float64Array(size / 2 + 1);
  return (frame) => {
    for (let i = 0; i < size; i++) { re[rev[i]] = frame[i]; im[rev[i]] = 0; }
    for (let len = 2; len <= size; len <<= 1) {
      const half = len >> 1, step = size / len;
      for (let i = 0; i < size; i += len) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half;
          const tr = re[b] * cos[k] - im[b] * sin[k], ti = re[b] * sin[k] + im[b] * cos[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
    for (let i = 0; i <= size / 2; i++) mag[i] = Math.hypot(re[i], im[i]);
    return mag;
  };
}
function chromaEvidence(mono, sr) {
  const size = 2 ** Math.ceil(Math.log2(Math.max(512, sr / 2.7)));
  const hop = Math.max(1, Math.round(CHROMA_STEP * sr));
  if (mono.length < size) return { chroma: null, chromaCurve: null };
  const win = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1)));
  const low = Math.max(2, Math.ceil(CHROMA_LOW * size / sr));
  const high = Math.min(size / 2 - 2, Math.floor(Math.min(CHROMA_HIGH, sr * 0.45) * size / sr));
  const spectrum = fftMagnitudes(size), frame = new Float64Array(size), band = new Float64Array(high - low + 1);
  const binHz = sr / size, frames = [];
  for (let begin = 0; begin + size <= mono.length; begin += hop) {
    for (let i = 0; i < size; i++) frame[i] = mono[begin + i] * win[i];
    const m = spectrum(frame);
    band.set(m.subarray(low, high + 1));
    band.sort();
    const floor = band[band.length >> 1] * 2;
    const c = new Float64Array(12);
    for (let bin = low; bin <= high; bin++) {
      const l = m[bin - 1], mid = m[bin], r = m[bin + 1];
      if (mid <= floor || mid <= l || mid < r) continue;
      const a = Math.log(l + 1e-12), b = Math.log(mid + 1e-12), cc = Math.log(r + 1e-12);
      const curv = a - 2 * b + cc;
      const off = curv < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - cc) / curv)) : 0;
      const pitch = 69 + 12 * Math.log2(((bin + off) * binHz) / 440);
      const lower = Math.floor(pitch), near = Math.cos((pitch - lower) * Math.PI / 2) ** 2, w = Math.sqrt(mid);
      c[((lower % 12) + 12) % 12] += w * near;
      c[(((lower + 1) % 12) + 12) % 12] += w * (1 - near);
    }
    frames.push(c);
  }
  const totals = frames.map((f) => f.reduce((s, v) => s + v, 0));
  const sorted = totals.slice().sort((a, b) => a - b);
  const typical = Math.max(sorted[Math.floor(sorted.length / 2)] ?? 0, 1e-9);
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const sum = new Float64Array(12);
  for (const f of frames) for (let k = 0; k < 12; k++) sum[k] += f[k];
  const all = sum.reduce((s, v) => s + v, 0);
  if (!(all > 0)) return { chroma: null, chromaCurve: null };
  return {
    chroma: Array.from(sum, (v) => Math.round((v / all) * 1e4) / 1e4),
    chromaCurve: {
      start: r3(size / 2 / sr), step: hop / sr,
      values: frames.map((f, i) => Array.from(f, (v) => r3(v / Math.max(totals[i], 1e-12)))),
      weights: totals.map((t) => r3(Math.min(t / typical, 4))),
    },
  };
}
// Loudness every 100 ms (ITU BS.1770, which EBU R128 uses): the song
// K-weighted (a high shelf, then a high-pass), its mean square in dB.
// Automix v2 reads a region's gated loudness from it (the loudness trim).
const LOUDNESS_STEP = 0.1;
function kStage(x, b0, b1, b2, a1, a2) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
function loudnessCurve(mono, sr) {
  let K = Math.tan(Math.PI * 1681.974450955533 / sr);
  const Q1 = 0.7071752369554196, Vh = 10 ** (3.999843853973347 / 20), Vb = Vh ** 0.4996667741545416;
  let a0 = 1 + K / Q1 + K * K;
  const shelf = kStage(mono, (Vh + Vb * K / Q1 + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q1 + K * K) / a0, 2 * (K * K - 1) / a0, (1 - K / Q1 + K * K) / a0);
  K = Math.tan(Math.PI * 38.13547087602444 / sr);
  const Q2 = 0.5003270373238773;
  a0 = 1 + K / Q2 + K * K;
  const z = kStage(shelf, 1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q2 + K * K) / a0);
  const n = Math.round(LOUDNESS_STEP * sr), values = [];
  for (let i = 0; i + n <= z.length; i += n) {
    let ss = 0;
    for (let k = i; k < i + n; k++) ss += z[k] * z[k];
    values.push(Math.max(-120, Math.round(10 * Math.log10(ss / n + 1e-30) * 10) / 10));
  }
  return values.length ? { start: 0, step: LOUDNESS_STEP, values } : null;
}
// Automix v2's evidence from the mono song (before it goes to the worker).
function lowEnd(mono, sr) {
  const c = lowCopy(mono, sr);
  return { subBassRatio: subBassRatio(c), bassCurve: bassCurve(c), ...chromaEvidence(mono, sr), loudnessCurve: loudnessCurve(mono, sr) };
}

function beats({ sr, windows, durationSec, apple, vocalWindows }, mono) {
  let appleWhy = null, fromApple = null;
  if (apple?.attrs) {
    const check = AppleA.checkOffset(apple.attrs, AppleA.onsetEnvelope(mono, sr), { durationSec, appleDurationSec: apple.durationSec });
    appleWhy = check.why;
    if (check.ok) {
      fromApple = AppleA.toAnalysis(apple.attrs, { offsetSec: check.offsetSec, durationSec, vocalWindows });
      if (fromApple) fromApple.appleAnalysis = { id: String(apple.id), offsetSec: check.offsetSec, why: check.why };
      else appleWhy = 'Apple has no beat grid';
    }
  }
  return { pcm: windows.map(([from, to]) => mono.slice(from, to)), appleWhy, fromApple };
}

onmessage = (e) => {
  const d = e.data || {};
  try {
    const mono = downmixToMono(d.channels);
    d.channels = null;   // (the decoded song can go)
    let result, transfer;
    if (d.op === 'mono') {
      result = { mono, low: d.low ? lowEnd(mono, d.sr) : null };
      transfer = [mono.buffer];
    } else if (d.op === 'beats') {
      result = beats(d, mono);
      transfer = result.pcm.map((p) => p.buffer);
    } else throw new Error('unknown op ' + d.op);
    postMessage({ id: d.id, ok: true, result }, transfer);
  } catch (err) {
    postMessage({ id: d.id, ok: false, error: String(err?.message || err) });
  }
};
