// Vivimusic Web+: Apple Music's own audio analysis as ours (spec/automix/apple-analysis.md), pure
// functions for the analysis frame (src/automix/host.js) and scripts/apple_analysis_tests.mjs.
// Times in seconds of the song's YouTube copy unless named otherwise.
'use strict';

(() => {
  // ── §3 the onset envelope ──
  const ENV_STEP_SEC = 0.01;        // one value every 10 ms
  const ENV_FRAME_SEC = 0.046;      // a ~46 ms frame (1024 points at 22,050 Hz)
  const ENV_MEAN_SEC = 0.5;         // the moving mean taken off
  const ENV_LATE_SEC = 0.011;       // the flux peaks this much before a beat as Spotify and Apple place it (the bench)
  // ── §4 the offset check ──
  const NEAR_SEC = 0.02;            // a peak this close to Apple's own times is taken as is
  const SHIFT_RATIO = 1.7;          // a peak further off must beat Apple's own times by this much
  const AGREE_SEC = 0.05;           // and the opening's and the end's peaks must agree this well
  const EDGE_SEC = 60;              // the opening and the end looked at for that
  const MIN_BEATS = 16;
  const HEAD_GRID_WEAK = 0.6;       // §5.1: a whole-song grid under this gives way to the first 59 s' grid
  const MAX_DURATION_GAP_SEC = 2.5; // §2: YouTube's copy and Apple's may differ this much in length
  // ── §5 the mapping ──
  const BEAT_WINDOW_SEC = 59;       // host.js's model windows: headBeats over the first 59 s, tailBeats the last
  const GRID_TOL_BEATS = 0.1;       // a beat this close to the constant grid fits it
  const MAX_CONFIDENCE = 0.95;      // head/tail beat tracks: Apple's grids are whole-track and regular
  const KEY_CONFIDENCE = 0.8;       // §5.4, from the Spotify bench
  const VOCAL_FPS = 10;
  // §5.5: Apple's strengths as our vocal mask (sung from 0.25, VOCAL_SUNG): low and above are sung
  const VOCAL_LEVEL = { none: 0, 'very-low': 0.05, low: 0.3, medium: 0.4, high: 0.7, 'very-high': 0.9 };
  const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  // Camelot numbers by tonic pitch class (C = 0)
  const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
  const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];

  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
  const r3 = (x) => Math.round(x * 1000) / 1000;

  /** In-place radix-2 FFT of (re, im), length a power of two. */
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2;
          const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
        }
      }
    }
  }

  /**
   * §3: the onset envelope of our own copy. Spectral flux (the rise of log magnitude, summed over
   * the bins) every 10 ms over ~46 ms Hann frames, its 0.5 s moving mean taken off, floored at 0,
   * divided by its mean. Value i belongs to the time between frames i - 1 and i, plus 11 ms.
   */
  function onsetEnvelope(mono, sr) {
    let n = 1; while (n < ENV_FRAME_SEC * sr) n <<= 1;
    const hop = Math.round(ENV_STEP_SEC * sr);
    const frames = Math.max(0, Math.floor((mono.length - n) / hop) + 1);
    const bins = n / 2 + 1, win = new Float32Array(n);
    for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    const re = new Float64Array(n), im = new Float64Array(n);
    let prev = null, spare = new Float32Array(bins); const flux = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      const o = f * hop;
      for (let i = 0; i < n; i++) { re[i] = mono[o + i] * win[i]; im[i] = 0; }
      fft(re, im);
      const cur = spare;
      let s = 0;
      for (let k = 0; k < bins; k++) {
        cur[k] = Math.log1p(1000 * Math.sqrt(re[k] * re[k] + im[k] * im[k]));
        if (prev) { const d = cur[k] - prev[k]; if (d > 0) s += d; }
      }
      flux[f] = s; spare = prev || new Float32Array(bins); prev = cur;
    }
    const k = Math.round(ENV_MEAN_SEC / ENV_STEP_SEC), half = k >> 1, out = new Float32Array(frames);
    let acc = 0, sum = 0;
    for (let i = 0; i < Math.min(frames, half); i++) acc += flux[i];
    for (let i = 0; i < frames; i++) {
      if (i + half < frames) acc += flux[i + half];
      if (i - half - 1 >= 0) acc -= flux[i - half - 1];
      const v = Math.max(0, flux[i] - acc / k); out[i] = v; sum += v;
    }
    const mean = sum / Math.max(1, frames) || 1;
    for (let i = 0; i < frames; i++) out[i] /= mean;
    return { start: (n / 2 - hop / 2) / sr + ENV_LATE_SEC, step: hop / sr, values: out };
  }

  /** §4: the mean envelope at the beats moved by lag (the strongest of the three nearest values). */
  function comb(env, beats, lag) {
    const v = env.values; let s = 0, c = 0;
    for (const b of beats) {
      const i = Math.round((b + lag - env.start) / env.step);
      if (i < 1 || i >= v.length - 1) continue;
      s += Math.max(v[i - 1], v[i], v[i + 1]); c++;
    }
    return c >= 8 ? s / c : NaN;
  }

  /** §4: the best lag from -halfSpan to +halfSpan in 5 ms steps; a flat top's middle (the lags within 15 ms of the
   *  best scoring at least 0.99 of it, averaged). */
  function peak(env, beats, halfSpan) {
    const steps = Math.floor((2 * halfSpan) / 0.005 + 1e-9), lags = [], scores = [];
    let best = -Infinity, at = 0;
    for (let k = 0; k <= steps; k++) {
      const lag = -halfSpan + k * 0.005, s = comb(env, beats, lag);
      lags.push(lag); scores.push(s);
      if (s > best) { best = s; at = lag; }
    }
    let sum = 0, n = 0;
    for (let k = 0; k < lags.length; k++) if (Math.abs(lags[k] - at) <= 0.015 + 1e-9 && scores[k] >= 0.99 * best) { sum += lags[k]; n++; }
    return { lag: Math.round((n ? sum / n : at) * 1000) / 1000, score: best };
  }

  const beatsOf = (attrs) => [...new Set((attrs?.beats?.beatsInMilliseconds || []).filter((t) => Number.isFinite(t) && t >= 0))].sort((a, b) => a - b).map((t) => t / 1000);
  const barsOf = (attrs) => [...new Set((attrs?.beats?.barsInMilliseconds || []).filter((t) => Number.isFinite(t) && t >= 0))].sort((a, b) => a - b).map((t) => t / 1000);

  function interval(beats) {
    const gaps = []; for (let i = 1; i < beats.length; i++) gaps.push(beats[i] - beats[i - 1]);
    const rough = median(gaps);
    const kept = gaps.filter((g) => Math.abs(g - rough) <= rough * 0.2);
    return median(kept.length >= 4 ? kept : gaps);
  }

  /**
   * §4: where Apple's times sit on our copy. Answers { ok, offsetSec, why, ...numbers }; YouTube
   * time = Apple time + offsetSec. Refused (ok false): our analysis is used instead.
   */
  function checkOffset(attrs, env, { durationSec, appleDurationSec } = {}) {
    const beats = beatsOf(attrs);
    if (beats.length < MIN_BEATS) return { ok: false, why: 'Apple has no beat grid' };
    const ib = interval(beats);
    if (!(ib > 0) || 60 / ib < 40 || 60 / ib > 220) return { ok: false, why: 'Apple tempo out of range' };
    if (Number.isFinite(durationSec) && Number.isFinite(appleDurationSec) && Math.abs(durationSec - appleDurationSec) > MAX_DURATION_GAP_SEC)
      return { ok: false, why: `another length (${durationSec.toFixed(1)} s, Apple ${appleDurationSec.toFixed(1)} s)` };
    const half = ib / 2, best = peak(env, beats, half), s0 = comb(env, beats, 0);
    const res = (offsetSec, why) => ({ ok: offsetSec != null, offsetSec, why, peakSec: best.lag, peakScore: r3(best.score), ownScore: r3(s0) });
    if (!Number.isFinite(best.score)) return res(null, 'our copy is too short');
    if (Math.abs(best.lag) <= NEAR_SEC) return res(best.lag, 'on Apple\'s times');
    const end = (env.values.length * env.step) + env.start;
    const head = beats.filter((b) => b < EDGE_SEC), tail = beats.filter((b) => b > end - EDGE_SEC);
    if (best.score >= SHIFT_RATIO * s0 && head.length >= MIN_BEATS && tail.length >= MIN_BEATS) {
      const h = peak(env, head, half).lag, t = peak(env, tail, half).lag;
      let d = Math.abs(h - t) % ib; d = Math.min(d, ib - d);
      if (d <= AGREE_SEC) return res(best.lag, 'moved');
    }
    if (s0 >= comb(env, beats, half)) return res(0, 'Apple\'s own times');
    return res(null, 'Apple\'s beats are not on our copy');
  }

  /** §5.1: a constant grid through the beats: interval and phase by least squares over their indices. */
  function fitGrid(beats, bars) {
    if (beats.length < MIN_BEATS) return null;
    const rough = interval(beats);
    const idx = [0];
    for (let i = 1; i < beats.length; i++) idx.push(idx[i - 1] + Math.max(1, Math.round((beats[i] - beats[i - 1]) / rough)));
    const n = beats.length, mx = idx.reduce((a, b) => a + b, 0) / n, my = beats.reduce((a, b) => a + b, 0) / n;
    let sxy = 0, sxx = 0; for (let i = 0; i < n; i++) { sxy += (idx[i] - mx) * (beats[i] - my); sxx += (idx[i] - mx) ** 2; }
    const ib = sxx > 0 ? sxy / sxx : rough, a = my - ib * mx;
    const fits = beats.filter((b, i) => Math.abs(b - (a + ib * idx[i])) <= GRID_TOL_BEATS * ib).length / n;
    // the bar phase: the beat index (mod 4) most of Apple's bars fall on
    const votes = [0, 0, 0, 0];
    for (const bar of bars) {
      if (bar < beats[0] - ib / 2 || bar > beats[n - 1] + ib / 2) continue;
      const k = Math.round((bar - a) / ib); votes[((k % 4) + 4) % 4]++;
    }
    const phase = votes.indexOf(Math.max(...votes));
    let k0 = Math.ceil((beats[0] - a) / ib - 0.5); while (((k0 % 4) + 4) % 4 !== phase) k0++;
    return { bpm: 60 / ib, beatIntervalSec: ib, firstDownbeatSec: a + ib * k0, gridConfidence: Math.min(1, fits) };
  }

  /** §5.2: Apple's beats and bars over a window as a beat track (bars snapped onto the nearest beat). */
  function track(beats, bars, from, to) {
    const b = beats.filter((t) => t >= from && t <= to);
    if (b.length < 8) return null;
    const ib = interval(b);
    // (a bar counts only when a beat of the window is within half a beat of it: one just outside isn't moved onto the edge beat)
    const nearest = (bar) => b.reduce((best, t) => (Math.abs(t - bar) < Math.abs(best - bar) ? t : best), b[0]);
    const downbeats = [...new Set(bars.map((bar) => [bar, nearest(bar)]).filter(([bar, t]) => Math.abs(t - bar) <= ib / 2).map(([, t]) => t))];
    const gaps = []; for (let i = 1; i < b.length; i++) gaps.push(b[i] - b[i - 1]);
    const regular = gaps.filter((g) => Math.abs(g - ib) <= ib * 0.1).length / gaps.length;
    return { beats: b.map(r3), downbeats: downbeats.map(r3), bpm: 60 / ib, confidence: Math.min(MAX_CONFIDENCE, 0.35 + 0.6 * regular) };
  }

  /** §5.4: Apple's main key ({ tonic: 'F#', mode: 'major' }) as our key fields. */
  function keyOf(attrs) {
    const main = attrs?.key?.main;
    const m = /^([A-Ga-g])([#♯b♭]*)$/.exec(String(main?.tonic || '').trim());
    if (!m || (main.mode !== 'major' && main.mode !== 'minor')) return { keyName: null, keyConfidence: null, camelot: null };
    const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1].toUpperCase()];
    const shift = [...m[2]].reduce((s, c) => s + (c === '#' || c === '♯' ? 1 : -1), 0);
    const pc = (((base + shift) % 12) + 12) % 12, minor = main.mode === 'minor';
    return { keyName: `${NAMES[pc]} ${main.mode}`, keyConfidence: KEY_CONFIDENCE, camelot: { num: (minor ? CAMELOT_MINOR : CAMELOT_MAJOR)[pc], letter: minor ? 'A' : 'B' } };
  }

  /** §5.5: Apple's vocal activity as our vocal mask, over the windows given (host.js's vocal windows). */
  function vocalsOf(attrs, offsetSec, windows) {
    if (!Array.isArray(attrs?.vocalActivity)) return null;   // (none: our vocal model's mask, §5.8)
    const spans = attrs.vocalActivity.map((s) => ({ a: s.startInMilliseconds / 1000 + offsetSec, b: s.endInMilliseconds / 1000 + offsetSec, v: VOCAL_LEVEL[s.strength] ?? 0 })).filter((s) => s.b > s.a);
    return windows.map(({ startSec, lengthSec }) => {
      const curve = [];
      for (let i = 0; i <= Math.floor(lengthSec * VOCAL_FPS); i++) {
        const t = startSec + i / VOCAL_FPS;
        let v = 0; for (const s of spans) if (t >= s.a && t < s.b && s.v > v) v = s.v;
        curve.push(v);
      }
      return { startSec, fps: VOCAL_FPS, curve };
    });
  }

  /**
   * §5: Apple's analysis, moved by offsetSec, as the fields our models give (analysis.schema.json):
   * the grids, the beat tracks, the key, the vocal mask. The rest of an analysis comes from our copy.
   */
  function toAnalysis(attrs, { offsetSec, durationSec, vocalWindows = [] }) {
    const beats = beatsOf(attrs).map((t) => t + offsetSec).filter((t) => t >= 0 && t <= durationSec);
    const bars = barsOf(attrs).map((t) => t + offsetSec);
    // §5.1: a song whose tempo moves (I Like To Move It: 127.4 BPM at the start, 130 at the end) fits no
    // one grid; the grid the next song comes in on is then the first 59 s' (the beat model's head window)
    const whole = fitGrid(beats, bars);
    if (!whole) return null;
    const headTo = Math.min(durationSec, BEAT_WINDOW_SEC);
    const head = whole.gridConfidence < HEAD_GRID_WEAK ? fitGrid(beats.filter((t) => t <= headTo), bars.filter((t) => t <= headTo)) : null;
    const grid = head && head.gridConfidence >= HEAD_GRID_WEAK ? head : whole;
    const tailFrom = Math.max(0, durationSec - BEAT_WINDOW_SEC);
    const fitTail = fitGrid(beats.filter((t) => t >= tailFrom), bars.filter((t) => t >= tailFrom));
    // a grid still under HEAD_GRID_WEAK is no grid: its fields and beat track stay none, so the beat
    // model runs (§5.8) and gives them; the same for the end
    const weak = grid.gridConfidence < HEAD_GRID_WEAK, tail = fitTail && fitTail.gridConfidence >= HEAD_GRID_WEAK ? fitTail : null;
    return {
      ...(weak ? { bpm: null, beatIntervalSec: null, firstDownbeatSec: null, gridConfidence: null } : grid),
      tailGrid: tail,
      headBeats: weak ? null : track(beats, bars, 0, headTo),
      tailBeats: durationSec > BEAT_WINDOW_SEC && tail ? track(beats, bars, tailFrom, durationSec) : null,
      ...keyOf(attrs),
      vocals: vocalsOf(attrs, offsetSec, vocalWindows),
    };
  }

  /** §5.8: which of our models still run: the fields Apple gives none of. */
  function missing(fromApple, durationSec) {
    const long = durationSec > BEAT_WINDOW_SEC;
    return {
      beats: fromApple.headBeats == null || (long && (fromApple.tailGrid == null || fromApple.tailBeats == null)),
      vocals: fromApple.vocals == null,
    };
  }

  /** §5.8: Apple's fields over ours, each one Apple gives none of left as ours (the key's three fields together). */
  function merge(ours, fromApple) {
    const out = { ...ours };
    for (const [k, v] of Object.entries(fromApple)) {
      if (k === 'keyName' || k === 'camelot' || k === 'keyConfidence') continue;
      if (v != null) out[k] = v;
    }
    if (fromApple.keyName != null) Object.assign(out, { keyName: fromApple.keyName, camelot: fromApple.camelot, keyConfidence: fromApple.keyConfidence });
    return out;
  }

  const api = { onsetEnvelope, comb, checkOffset, toAnalysis, missing, merge, fitGrid, keyOf, vocalsOf, beatsOf, barsOf,
    consts: { ENV_STEP_SEC, NEAR_SEC, SHIFT_RATIO, AGREE_SEC, MAX_DURATION_GAP_SEC, KEY_CONFIDENCE, VOCAL_LEVEL } };
  globalThis.__viviAppleAnalysis = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
