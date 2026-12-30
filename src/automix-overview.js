/* VIVIMUSIC WEB — automix-overview.js
 *
 * The Automix overview (with Spotify Mix's
 * per-transition choices): the coming mix, or the one playing, drawn on its
 * own clock. Each song gets a 3-band waveform (low under 200 Hz, mid to
 * 2.5 kHz, high above), dimmed where it is not heard; the mix is a lighter
 * box with its beat grid (bars brighter) and each song's lanes (editor.md §14).
 *
 * Also here: the transition editor (spec/automix/editor.md): a preset
 * or custom lanes, beat match, a length (Auto, 2 to 32 bars) and the window
 * (each song dragged under the mix, onto its beats, free with Shift, nudged in 10 ms) can
 * be set for each pair of songs, kept (or locked) for the next time the pair
 * plays, and Preview jumps to just before the mix. A lane can be drawn point by
 * point instead (editor.md §10): Draw in its dropdown, then the curve chips.
 *
 * Opened by its button in the player bar (while Automix is on) or by
 * clicking the Automix toast. Everything here only reads what crossfade.js plans
 * (window.__viviCrossfade.overview()); a pick goes back through setPairPick.
 */
(() => {
  'use strict';
  if (window.__viviAutomixOverview) return;

  // editor.md §14 rule 3: Spotify's band colours (the mid band brown with an orange edge)
  const COLORS = { low: '#1432B4', mid: '#844C1A', midEdge: '#C68434', high: '#CBC3B3', playhead: '#1ED760' };
  const OUTSIDE_ALPHA = 0.25;      // audio that is not heard (§14 rule 3)
  // a band's colour dimmed onto the card (#121212): blended here, so overlapping bands don't show through each other
  const DIM = Object.fromEntries(Object.entries(COLORS).map(([k, c]) => {
    const v = [1, 3, 5].map((i) => Math.round(parseInt(c.slice(i, i + 2), 16) * OUTSIDE_ALPHA + 0x12 * (1 - OUTSIDE_ALPHA)));
    return [k, '#' + v.map((x) => x.toString(16).padStart(2, '0')).join('')];
  }));
  const BANDS = ['low', 'mid', 'high'];
  const FR = 40;                   // waveform columns per second of song
  const HOLD = 2;                  // frames each side a column's peak holds (50 ms: Spotify's solid envelope, editor.md §14 rule 3)
  const DECODE_SR = 22050;
  // editor.md §2-§4, §7
  // Spotify's preset row in its order (editor.md §2), then this app's Loop
  const PRESETS = [['auto', 'Auto'], ['custom', 'Custom'], ['smooth', 'Fade'], ['rise', 'Rise'], ['wave', 'Wave'], ['blend', 'Blend'], ['slam', 'Slam'], ['melt', 'Melt'],
    ['afterglow', 'Afterglow'], ['surge', 'Surge'], ['dissolve', 'Dissolve'], ['none', 'No transition'], ['loop', 'Loop']];
  const BEAT_MATCH = [['auto', 'Auto'], ['sync', 'Sync'], ['glide', 'Glide'], ['off', 'Off']];
  const BARS = [[0, 'Auto'], [2, '2'], [4, '4'], [8, '8'], [16, '16'], [32, '32']];
  const LANE_OPTIONS = {
    // (Spotify's names for its shapes, spotify-mixes.md rule 4)
    volume: [['smooth', 'Smooth crossfade'], ['crossfade', 'Crossfade'], ['overlap', 'Overlap'], ['cutInFadeOut', 'Cut in fade out'], ['fadeInCutOut', 'Fade in cut out'], ['centerCut', 'Center cut'],
      ['fadeInFadeOut', 'Fade in fade out'], ['fadeInFastOut', 'Fade in fast out'], ['fadeIn1BarCutOut', 'Fade in 1 bar cut out'], ['overlap1BarCutOut', 'Overlap 1 bar cut out']],
    eq: [['centerBassSwap', 'Center bass swap'], ['endBassSwap', 'End bass swap'], ['startBassSwap', 'Start bass swap'], ['threeBandFade', '3-band fade'],
      ['quickBassCut', 'Quick bass cut'], ['longBassCut', 'Long bass cut'], ['bassFadeOut', 'Bass fade out'], ['none', 'None']],
    effect: [['none', 'None'], ['hpIn', 'High pass filter in'], ['hpOut', 'High pass filter out'], ['hpBoth', 'High pass filter in high pass filter out'],
      ['lpIn', 'Low pass filter in'], ['lpOut', 'Low pass filter out'], ['lpBoth', 'Low pass filter in low pass filter out'],
      ['hpInLpOut', 'High pass filter in low pass filter out'], ['lpInHpOut', 'Low pass filter in high pass filter out'], ['hpHalfOut', 'High-pass filter half out'], ['noiseOutEnd', 'Noise out end']],
    // editor.md §12: Spotify's Effects list
    fx: [['none', 'None'], ['echo1CutEnd', 'Echo 1 cut end'], ['echo34CutEnd', 'Echo ¾ cut end'], ['echoHalfCutEnd', 'Echo ½ cut end'],
      ['echo1OutEnd', 'Echo 1 out end'], ['echo34OutEnd', 'Echo ¾ out end'], ['echoHalfOutEnd', 'Echo ½ out end'],
      ['delay34CutEnd', 'Delay ¾ cut end'], ['delayHalfCutEnd', 'Delay ½ cut end'],
      ['reverbCutEnd', 'Reverb cut end'], ['reverbOutEnd', 'Reverb out end'], ['reverbOutCenter', 'Reverb out center']],
  };
  for (const k of Object.keys(LANE_OPTIONS)) LANE_OPTIONS[k].push(['draw', 'Draw…']);
  // editor.md §13: the playing song loops its first N beats of the window (a shape only, never drawn)
  LANE_OPTIONS.looping = [['none', 'None'], ['loop1', '1 beat loop'], ['loop2', '2 beat loop'], ['loop4', '4 beat loop'], ['loop8', '8 beat loop'], ['loop16', '16 beat loop']];
  // editor.md §14 rule 5: Spotify's lane colours (the legend's too)
  const LANE_COLORS = { volume: '#41ADDF', eq: '#FFD035', effect: '#EF97FF', fx: '#DADADA', looping: '#FFA500' };
  // editor.md §14 rule 8: a key's Camelot code, for an analysis with a key name and no camelot field
  const PITCH = { c: 0, 'b#': 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, fb: 4, f: 5, 'e#': 5, 'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11, cb: 11 };
  const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1], CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];
  const KEY_MIN_CONFIDENCE = 0.5;   // as automix.js shows a key (its log), editor.md §14 rule 8
  function camelotOf(an) {
    if (an?.camelot?.num) return `${an.camelot.num}${an.camelot.letter}`;
    const m = /^([A-Ga-g][#b]?)\s+(major|minor)$/.exec(String(an?.keyName || '').trim());
    const pc = m ? PITCH[m[1].toLowerCase()] : undefined;
    return pc == null ? null : m[2] === 'minor' ? `${CAMELOT_MINOR[pc]}A` : `${CAMELOT_MAJOR[pc]}B`;
  }
  const NUDGE_MS = 10, NUDGE_MAX_MS = 2000;
  // editor.md §10: the drawable curves: plan key, chip, lane, name in the stored deck, and the
  // lane's height (0 at the bottom, 1 at the top) as the canvas draws it
  const LOG1K = Math.log(1000);
  const CURVES = {
    gain: { chip: 'Volume', lane: 'volume', name: null, norm: (v) => v, value: (n) => n },
    // (Spotify's EQ low knob, editor.md §3 "The bass band": the band out at the bottom, flat in the middle, +6 dB at the top)
    bassDb: { chip: 'Bass', lane: 'eq', name: 'bass', norm: (v) => A().yOfBassDb(v), value: (n) => A().bassDbOfY(n) },
    highDb: { chip: 'High', lane: 'eq', name: 'high', norm: (v) => 1 + v / 18, value: (n) => 18 * n - 18 },
    lowpassHz: { chip: 'Lowpass', lane: 'effect', name: 'lp', norm: (v) => Math.log(v / 20) / LOG1K, value: (n) => 20 * Math.pow(1000, n) },
    highpassHz: { chip: 'Highpass', lane: 'effect', name: 'hp', norm: (v) => 1 - Math.log(v / 20) / LOG1K, value: (n) => 20 * Math.pow(1000, 1 - n) },
    // editor.md §12
    midDb: { chip: 'Mid', lane: 'eq', name: 'mid', norm: (v) => 1 + v / 18, value: (n) => 18 * n - 18 },
    noise: { chip: 'Noise', lane: 'effect', name: 'noise', norm: (v) => v, value: (n) => n },
    echoSend: { chip: 'Echo', lane: 'fx', name: 'echo', norm: (v) => v, value: (n) => n },
    reverbSend: { chip: 'Reverb', lane: 'fx', name: 'reverb', norm: (v) => v, value: (n) => n },
    delaySend: { chip: 'Delay', lane: 'fx', name: 'delay', norm: (v) => v, value: (n) => n },
  };
  // a new curve in an empty deck: open (0 dB, the filter open, no noise, nothing sent)
  const OPEN = { bassDb: 0, midDb: 0, highDb: 0, lowpassHz: 20000, highpassHz: 20, noise: 0, echoSend: 0, reverbSend: 0, delaySend: 0 };
  const MAX_POINTS = 128, UNDO_MAX = 50, HIT_PX = 14, PEN_PX = 5;

  const xf = () => window.__viviCrossfade;
  const A = () => window.__viviAutomix;
  const fmt = (s) => { s = Math.max(0, Math.round(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  // ───────── a song's 3-band waveform ─────────
  // Decoded on demand from the song automix already downloaded, at 22 kHz
  // mono, and filtered here in slices (the page stays responsive). The last
  // few songs are kept. Without the download, the analysis' energy curve.
  // (a coarse one with noBytes: the audio wasn't there, asked for again later)
  const waves = new Map();       // id -> Promise<{ low, mid, high, fr, coarse?, noBytes? }>
  const waveCache = new Map();   // id -> the same, once there (the drawing is synchronous)
  function waveOf(id, decoded = null) {
    if (waves.has(id)) return waves.get(id);
    const p = decoded ? bandsOf(decoded).catch(() => null) : (async () => {
      let noBytes = false;
      try {
        const bytes = await A().audioBytes(id).catch((e) => { noBytes = true; throw e; });
        const ctx = new OfflineAudioContext(1, DECODE_SR, DECODE_SR);
        const buf = await ctx.decodeAudioData(bytes);
        return await bandsOf(buf);
      } catch {
        const a = A()?.get(id);
        const c = a?.energyCurve;
        if (!c?.length || !(a.durationSec > 0)) return null;
        const max = Math.max(...c) || 1;
        const mid = Float32Array.from(c, (v) => v / max);
        return { low: new Float32Array(mid.length), mid, high: new Float32Array(mid.length), fr: c.length / a.durationSec, coarse: true, noBytes };
      }
    })();
    waves.set(id, p);
    p.then((w) => {
      if (!w || w.noBytes) waves.delete(id);
      const had = waveCache.get(id);
      if (!w || (w.coarse && had && !had.coarse)) return;
      waveCache.delete(id);
      waveCache.set(id, w);
      sig = '';
      // (both maps let go of the same songs: one still in `waves` alone was never drawn)
      while (waveCache.size > 6) { const old = waveCache.keys().next().value; waveCache.delete(old); waves.delete(old); }
    });
    return p;
  }
  // The playing song's audio, asked for again while its picture is coarse for want of it: at most every 10 s,
  // 6 times (each answered ask copies the file). The next song's comes with its decode (primeWave).
  let again = { id: '', n: 0, at: 0 };
  function askWaveAgain(id) {
    if (!waveCache.get(id)?.noBytes || waves.has(id)) return;
    const now = performance.now();
    if (again.id !== id) again = { id, n: 0, at: now };
    if (again.n >= 6 || now - again.at < 10000) return;
    again.n++; again.at = now;
    waveOf(id);
  }
  // RBJ biquad coefficients
  function biquad(type, f, sr, q = Math.SQRT1_2) {
    const w = 2 * Math.PI * f / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q);
    const b = type === 'lp' ? [(1 - c) / 2, 1 - c, (1 - c) / 2] : [(1 + c) / 2, -(1 + c), (1 + c) / 2];
    const a0 = 1 + al;
    return { b0: b[0] / a0, b1: b[1] / a0, b2: b[2] / a0, a1: (-2 * c) / a0, a2: (1 - al) / a0 };
  }
  // Any decoded song (this file's mono 22 kHz one, or the deck's stereo one at the player's rate: primeWave),
  // its channels averaged. Each 2 s slice is copied into an array of our own first: in Firefox a content
  // script reads the page's AudioBuffer arrays through a wrapper, about 10x slower (crossfade.js ownChannel).
  async function bandsOf(buf) {
    const sr = buf.sampleRate, hop = Math.round(sr / FR), chs = buf.numberOfChannels;
    const n = Math.floor(buf.length / hop);
    const low = new Float32Array(n), mid = new Float32Array(n), high = new Float32Array(n);
    const L = biquad('lp', 200, sr), H = biquad('hp', 2500, sr);
    let l1 = 0, l2 = 0, ly1 = 0, ly2 = 0, h1 = 0, h2 = 0, hy1 = 0, hy2 = 0;
    const slice = sr * 2, x = new Float32Array(slice), tmp = chs > 1 ? new Float32Array(slice) : null;
    for (let start = 0; start < n * hop; start += slice) {
      const end = Math.min(n * hop, start + slice), len = end - start;
      const xs = len === slice ? x : x.subarray(0, len);
      buf.copyFromChannel(xs, 0, start);
      for (let c = 1; c < chs; c++) {
        const ts = len === slice ? tmp : tmp.subarray(0, len);
        buf.copyFromChannel(ts, c, start);
        for (let j = 0; j < len; j++) xs[j] += ts[j];
      }
      if (chs > 1) for (let j = 0; j < len; j++) xs[j] /= chs;
      for (let i = start; i < end; i++) {
        const s = xs[i - start];
        const lo = L.b0 * s + L.b1 * l1 + L.b2 * l2 - L.a1 * ly1 - L.a2 * ly2;
        l2 = l1; l1 = s; ly2 = ly1; ly1 = lo;
        const hi = H.b0 * s + H.b1 * h1 + H.b2 * h2 - H.a1 * hy1 - H.a2 * hy2;
        h2 = h1; h1 = s; hy2 = hy1; hy1 = hi;
        const k = (i / hop) | 0;
        const al = lo < 0 ? -lo : lo, ah = hi < 0 ? -hi : hi, md = s - lo - hi, am = md < 0 ? -md : md;
        if (al > low[k]) low[k] = al;
        if (am > mid[k]) mid[k] = am;
        if (ah > high[k]) high[k] = ah;
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    // one scale for the three bands: the song's loud parts fill the lane
    const all = Float32Array.from(low, (v, i) => Math.max(v, mid[i], high[i])).sort();
    const top = all[Math.floor(all.length * 0.99)] || 1;
    for (const b of [low, mid, high]) for (let i = 0; i < n; i++) b[i] = Math.min(1, b[i] / top);
    return { low, mid, high, fr: FR };
  }

  // ───────── the mix on its own clock ─────────
  // Track seconds each song plays at mix time t (null: silent), and its fader.
  function lanes(s) {
    const m = s.mix, x = s.x, D = s.D;
    const seg = (changes, t) => {
      let c = null;
      for (const ch of changes) { if (ch.output <= t) c = ch; else break; }
      return c && c.active ? c.input + (t - c.output) * c.rate : null;
    };
    const sample = (arr, p) => {
      if (!arr) return p;
      const f = Math.max(0, Math.min(1, p)) * (arr.length - 1), i = Math.floor(f), r = f - i;
      return arr[i] + ((arr[Math.min(arr.length - 1, i + 1)] ?? arr[i]) - arr[i]) * r;
    };
    if (x) {
      const outAt = m.loop.out.loop[0];
      const lin = (t, pts) => {   // piecewise linear through [t, v] points
        if (t <= pts[0][0]) return pts[0][1];
        for (let i = 1; i < pts.length; i++) if (t <= pts[i][0]) { const [a, va] = pts[i - 1], [b, vb] = pts[i]; return va + (vb - va) * ((t - a) / Math.max(1e-6, b - a)); }
        return pts[pts.length - 1][1];
      };
      return {
        out: (t) => (t < 0 ? outAt + t : t < x.releaseAt ? seg(x.outChanges, t) : null),
        in: (t) => (t < 0 ? null : t < x.releaseAt ? seg(x.inChanges, t) : m.loop.in.loop[1] + (t - x.releaseAt)),
        gOut: (t) => lin(t, [[0, 1], [x.enterEnd, 1], [x.rampEnd, 0.6], [x.releaseAt, 0]]),
        gIn: (t) => lin(t, [[0, 0], [x.enterEnd, 0.55], [x.rampEnd, 1]]),
      };
    }
    const outRate = m.outRate || 1, rate = m.rate || 1;
    // (each song's playlist speed, spotify-mixes.md rule 10: A at its own before the mix, B at its own after it)
    const sOut = m.speedOut > 0 ? m.speedOut : 1, sIn = m.speedIn > 0 ? m.speedIn : 1;
    // each song through its loop and its cue jumps, as heard (editor.md §14 rule 3; crossfade.js outJumps, cueTrackAt)
    const cued = (jumps, start, r) => (t) => A().cuedAt(jumps, start, r, t);
    const late = m.inDelaySec || 0;
    const outAt = cued([...(m.loopSec > 0 ? [[0, m.mixOutTrackTime, m.loopSec]] : []), ...(m.cuesOut || [])], m.mixOutTrackTime, outRate);
    const inAt = cued(m.cuesIn || [], m.mixInTrackTime - late * rate, rate);
    return {
      out: (t) => (t < 0 ? m.mixOutTrackTime + t * sOut : t <= D ? outAt(t) : null),
      // (a late entry: B is silent, and not drawn, until inDelaySec into the mix)
      in: (t) => (t < late ? null : t <= D ? inAt(t) : inAt(D) + (t - D) * sIn),
      gOut: (t) => (t < 0 ? 1 : t > D ? 0 : sample(s.gOut, t / D)),
      gIn: (t) => (t < 0 ? 0 : t > D ? 1 : sample(s.gIn, t / D)),
    };
  }
  // the beats to draw: the loop mix's own, else the blend's tempo from its start
  function beatsOf(s, t0, t1) {
    if (s.x) return s.x.beatTimes.map((t, k) => ({ t, bar: k % 4 === 0 }));
    const bpm = s.mix.bpm;
    if (!(bpm > 0) || s.mix.style === 'crossfade') return [];
    const b = 60 / bpm, out = [];
    for (let k = Math.ceil(t0 / b); k * b <= t1; k++) out.push({ t: k * b, bar: ((k % 4) + 4) % 4 === 0 });
    return out;
  }

  // the canvas's layout (drawStatic, and the drawing editor's hit tests)
  function layout(D, w, h) {
    const pad = Math.max(4, D * 0.24), t0 = -pad, t1 = D + pad;
    const gap = 10, laneH = (h - gap * 3) / 2;
    const top = [gap, gap * 2 + laneH];
    return {
      t0, t1, top, laneH,
      X: (t) => ((t - t0) / (t1 - t0)) * w,
      T: (x) => t0 + (x / w) * (t1 - t0),
      // a curve's height n (0..1) in deck k's half: the fader's own scale for volume, the EQ/filter one else
      Y: (key, k, n) => (key === 'gain' ? top[k] + laneH - 1 - n * (laneH - 4) : top[k] + 2 + (1 - n) * (laneH - 6)),
      N: (key, k, y) => Math.max(0, Math.min(1, key === 'gain' ? (top[k] + laneH - 1 - y) / (laneH - 4) : 1 - (y - top[k] - 2) / (laneH - 6))),
    };
  }

  // ───────── the dialog ─────────
  let ui = null;   // { root, card, canvas, ... } while open
  let customOpen = false;   // the Customize section open, kept from one opening to the next
  let frame = 0, sig = '', staticLayer = null, songsSig = '', drawnShape = null;

  function open() {
    if (ui) return;
    const root = el('div', 'vivi-amx-ov');
    root.id = 'vivi-amx-ov';
    const card = el('div', 'vivi-amx-ov-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Automix overview');
    const head = el('div', 'vivi-amx-ov-head');
    const titles = el('div', 'vivi-amx-ov-titles');
    const title = el('div', 'vivi-amx-ov-title', 'Automix');
    const sub = el('div', 'vivi-amx-ov-sub', '');
    titles.append(title, sub);
    const close = el('button', 'vivi-amx-ov-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', hide);
    head.append(titles, close);
    // editor.md §14 rule 2: the playing song above the waveforms, the next one below
    const songOut = el('div', 'vivi-amx-ov-songs vivi-out'), songIn = el('div', 'vivi-amx-ov-songs vivi-in');
    const well = el('div', 'vivi-amx-ov-well');
    const canvas = el('canvas', 'vivi-amx-ov-canvas');
    const msg = el('div', 'vivi-amx-ov-msg', '');
    // §14 rule 6: the play button on the window (Preview; ■ pauses while the mix is near or playing)
    const play = el('button', 'vivi-amx-ov-play', '▶');
    play.type = 'button';
    play.hidden = true;
    play.addEventListener('click', () => {
      const st = xf()?.overview?.();
      if (play.dataset.mode === 'stop' && xf()?.pauseMix?.()) return;   // a mix that is heard stops as the player's own button stops it
      if (play.dataset.mode === 'stop' || play.dataset.mode === 'resume') {
        const btn = document.querySelector('#play-pause-button');
        const v = document.querySelector('video');
        if (btn) btn.click(); else if (v) { if (v.paused) v.play(); else v.pause(); }
      } else if (st?.editable && st.previewAt > 0) {
        // (paused, as while editing: the jump plays too, one press to hear the edit)
        const go = () => { const v = document.querySelector('video'); if (!v?.paused) return; const b = document.querySelector('#play-pause-button'); if (b) b.click(); else void v.play(); };
        if (xf().previewMix) void xf().previewMix().then(go); else { xf().seekTo(st.previewAt); go(); }
      }
    });
    // §14 rule 7: the length pill under the window (the choices of §6)
    const pill = el('select', 'vivi-amx-ov-pill');
    pill.setAttribute('aria-label', 'Length');
    for (const [v, t] of BARS) { const o = el('option', '', v ? `${t} bars` : 'Auto'); o.value = String(v); pill.append(o); }
    ofPair(pill, () => pick({ bars: Number(pill.value) || null }));
    pill.hidden = true;
    well.append(canvas, play, pill, msg);
    // editor.md §11: the progress row, under the drawing well: hidden until first shown, then it keeps its room
    const prog = el('div', 'vivi-amx-ov-prog');
    const progText = el('div', 'vivi-amx-ov-prog-text', '');
    const progBar = el('div', 'vivi-amx-ov-prog-bar');
    const progFill = el('i');
    progBar.append(progFill);
    prog.append(progText, progBar);
    prog.hidden = true;
    const legend = el('div', 'vivi-amx-ov-legend');
    for (const [k, t] of [['low', 'Low'], ['mid', 'Mid'], ['high', 'High'], ['volume', 'Volume'], ['eq', 'EQ'], ['effect', 'Filter'], ['fx', 'Effects']]) {
      const i = el('span', 'vivi-amx-ov-key');
      const sw = el('i', LANE_COLORS[k] ? 'vivi-bar' : '');
      sw.style.background = k === 'mid' ? COLORS.midEdge : COLORS[k] || LANE_COLORS[k];
      i.append(sw, document.createTextNode(t));
      legend.append(i);
    }
    const clock = el('span', 'vivi-amx-ov-clock', '');
    legend.append(clock);
    const controls = el('div', 'vivi-amx-ov-controls');
    // a shape or preset over a drawing asks first, and Undo brings the drawing back (editor.md §10 rule 7)
    const presetRow = chipRow('Preset', PRESETS, (v) => { if (v !== 'custom' && !replaceDrawing(null)) { sig = ''; return; } if (v === 'custom') pickLanes(lanesNow()); else pick({ preset: v }); });
    const custom = el('details', 'vivi-amx-ov-custom');
    custom.append(el('summary', '', 'Customize'));
    // (open as it was left: the lanes were one click further away at each opening)
    custom.open = customOpen;
    custom.addEventListener('toggle', () => { customOpen = custom.open; });
    const laneSel = {};
    // Spotify's lane names: the `effect` lane is its Filter (editor.md §2)
    for (const [k, label] of [['volume', 'Volume'], ['eq', 'EQ'], ['effect', 'Filter'], ['fx', 'Effects'], ['looping', 'Looping']]) {
      const lab = el('label', 'vivi-amx-ov-lane');
      const sw = el('i');
      sw.style.background = LANE_COLORS[k];
      const sel = el('select');
      // (Auto: the plan's own curves, shown while Auto plans the mix; never picked, editor.md §7)
      const auto = el('option', '', 'Auto');
      auto.value = 'auto'; auto.disabled = true; auto.hidden = true;
      sel.append(auto);
      for (const [v, t] of LANE_OPTIONS[k]) { const o = el('option', '', t); o.value = v; sel.append(o); }
      sel.addEventListener('change', () => {
        if (sel.value === 'draw') { startDraw(k); return; }
        if (sel.value === 'auto') return;
        const last = undo[undo.length - 1];
        if (!replaceDrawing(k)) { sig = ''; return; }
        // (a shape picked after a drawing edit goes on the undo list too: the older undo took it away with it)
        const s = xf()?.overview?.();
        if (undo[undo.length - 1] === last && undo.some((u) => u.pair === s?.pairKey)) undoWhole(s);
        pickLanes({ ...lanesNow(), [k]: sel.value });
      });
      lab.append(sw, document.createTextNode(label), sel);
      custom.append(lab);
      laneSel[k] = sel;
    }
    // the drawing's tools (editor.md §10 rule 6): which curve, Repeat, Undo
    const drawRow = el('div', 'vivi-amx-ov-draw');
    drawRow.hidden = true;
    const curveChips = chipRow('Draw', [...Object.entries(CURVES).map(([k, c]) => [k, c.chip]), ['', 'Done']], (v) => { drawKey = v || null; pdrag = null; sig = ''; });
    const rep = el('div', 'vivi-amx-ov-repeat');
    const num = (title, v) => { const i = el('input'); i.type = 'number'; i.min = '0'; i.step = '0.25'; i.value = String(v); i.title = title; return i; };
    const repFrom = num('Where the part to repeat starts', 0), repLen = num('How long it is, and how far apart the copies are', 2);
    const repUnit = el('span', '', 'beats');
    const repBtn = el('button', 'vivi-amx-ov-chip', 'Repeat');
    repBtn.type = 'button';
    repBtn.title = 'Copy this part of the chosen line along the window, both songs';
    repBtn.addEventListener('click', () => repeat(Number(repFrom.value), Number(repLen.value)));
    const undoBtn = el('button', 'vivi-amx-ov-chip', 'Undo');
    undoBtn.type = 'button';
    undoBtn.title = 'Undo (Ctrl+Z)';
    undoBtn.addEventListener('click', undoDraw);
    rep.append(document.createTextNode('Repeat from'), repFrom, document.createTextNode('every'), repLen, repUnit, repBtn, undoBtn);
    const drawHint = el('div', 'vivi-amx-ov-hint', '');
    drawRow.append(curveChips.row, rep, drawHint);
    const matchRow = chipRow('Beat match', BEAT_MATCH, (v) => pick({ beatMatch: v }));
    const winRow = el('div', 'vivi-amx-ov-row');
    winRow.append(el('span', 'vivi-amx-ov-label', 'Window'));
    const nudges = el('div', 'vivi-amx-ov-chips');
    const nudgeBtn = (side, d, text) => {
      const b = el('button', 'vivi-amx-ov-chip', text);
      b.type = 'button';
      b.title = `${side === 'out' ? 'The playing song' : 'The next song'} ${d < 0 ? 'earlier' : 'later'} by ${NUDGE_MS} ms`;
      b.dataset.title = b.title;
      b.addEventListener('click', () => { if (!b.disabled) nudge(side, d); });
      nudges.append(b);
      return b;
    };
    const nudgeBtns = [nudgeBtn('out', -1, 'A −10 ms'), nudgeBtn('out', 1, 'A +10 ms'), nudgeBtn('in', -1, 'B −10 ms'), nudgeBtn('in', 1, 'B +10 ms')];
    const winReset = el('button', 'vivi-amx-ov-chip', 'Auto');
    winReset.type = 'button';
    winReset.title = winReset.dataset.title = 'The planner places the window';
    winReset.addEventListener('click', () => { if (!winReset.disabled) pick({ window: null }); });
    nudges.append(winReset);
    // B's late entry (mix-file.md rule 2): seconds into the mix before B starts at its mix-in
    const lateIn = el('input');
    lateIn.type = 'number'; lateIn.min = '0'; lateIn.max = '60'; lateIn.step = '0.1'; lateIn.value = '0';
    lateIn.title = lateIn.dataset.title = 'B comes in this long after the mix starts, silent until then (a late entry, as in a Spotify mix); 0: with the mix';
    // (an emptied or unreadable field is no number: nothing saved, the saved one shows again; Number('') was 0 and cleared it)
    ofPair(lateIn, () => setLate(lateIn.value.trim() === '' ? NaN : Number(lateIn.value)));
    const late = el('label', 'vivi-amx-ov-repeat');
    late.append(document.createTextNode('B in after'), lateIn, document.createTextNode('s'));
    nudges.append(late);
    winRow.append(nudges);
    const actions = el('div', 'vivi-amx-ov-actions');
    const lock = el('button', 'vivi-amx-ov-btn', 'Lock');
    lock.type = 'button';
    lock.setAttribute('aria-pressed', 'false');
    lock.title = 'Mark this edit as one to keep';
    lock.addEventListener('click', () => { if (!lock.disabled) pick({ lock: lock.getAttribute('aria-pressed') !== 'true' }); });
    const reset = el('button', 'vivi-amx-ov-btn', 'Reset to Auto');
    reset.type = 'button';
    reset.addEventListener('click', () => { const s = xf()?.overview?.(); if (s?.pairKey && !reset.disabled) { undoWhole(s); savePick(s.pairKey, null); refused = null; nudged = ''; pendingDraw = null; sig = ''; } });   // (a Draw waiting on a loop mix goes with the edit)
    const note = el('span', 'vivi-amx-ov-note', '');
    const badge = el('span', 'vivi-amx-ov-badge', 'Custom');
    badge.hidden = true;
    // Undo outside the drawing's tools: a drawing replaced by a shape or preset comes back
    const undoReplace = el('button', 'vivi-amx-ov-btn', 'Undo');
    undoReplace.type = 'button';
    undoReplace.title = 'Bring the edit back (Ctrl+Z)';
    undoReplace.hidden = true;
    undoReplace.addEventListener('click', undoDraw);
    actions.append(lock, reset, undoReplace, badge, note);
    // mix files (spec/automix/mix-file.md rule 9): import ready-made mixes, export this pair's or all
    const files = el('div', 'vivi-amx-ov-row');
    files.append(el('span', 'vivi-amx-ov-label', 'Mix files'));
    const fileChips = el('div', 'vivi-amx-ov-chips');
    const fileBtn = (text, title, fn) => { const b = el('button', 'vivi-amx-ov-chip', text); b.type = 'button'; b.title = title; b.addEventListener('click', () => { if (!b.disabled) fn(); }); fileChips.append(b); return b; };
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = '.json,application/json';
    fileInput.hidden = true;
    fileInput.addEventListener('change', () => { const f = fileInput.files?.[0]; fileInput.value = ''; if (f) importFile(f); });
    const importBtn = fileBtn('Import…', 'Add the mixes of a mix file (.json) or a Spotify mix export (spotify-mix-export)', () => fileInput.click());
    const exportPair = fileBtn('Export this pair', "Save these two songs' edit as a mix file", () => exportMixes(true));
    const exportAll = fileBtn('Export all', 'Save every edited pair as one mix file', () => exportMixes(false));
    const playMixes = fileBtn('Play these mixes', "Queue the last imported file's songs in its order and play them", playImported);
    playMixes.disabled = !lastImport?.ids.length;
    const fileNote = el('span', 'vivi-amx-ov-note', '');
    files.append(fileChips, fileInput, fileNote);
    // Best Mix (spec/automix/best-mix.md): the upcoming songs reordered for the best transitions, and back
    const queueRow = el('div', 'vivi-amx-ov-row');
    queueRow.append(el('span', 'vivi-amx-ov-label', 'Queue'));
    const queueChips = el('div', 'vivi-amx-ov-chips');
    const queueNote = el('span', 'vivi-amx-ov-note', '');
    const queueBtn = (text, title, fn) => { const b = el('button', 'vivi-amx-ov-chip', text); b.type = 'button'; b.title = title; b.addEventListener('click', () => { if (!b.disabled) fn(); }); queueChips.append(b); return b; };
    // (best-mix.md rule 9: pressed once, it keeps adding blocks of 50 drawn from the whole playlist)
    const bestMixBtn = queueBtn('Best Mix order', 'Play the whole playlist in blocks of up to 50 songs drawn at random and put in the order that mixes best, your saved mixes first; the next block comes by itself', async () => {
      bestMixBtn.disabled = restoreBtn.disabled = true; queueNote.textContent = 'Drawing songs and sorting…';
      const r = await xf().bestMix();
      bestMixBtn.disabled = false; restoreBtn.disabled = !xf().canRestoreOrder?.();
      queueNote.textContent = r.ok ? r.text + '.' : 'Not sorted: ' + r.why + '.';
    });
    const restoreBtn = queueBtn('Restore order', "Stop Best Mix and play the songs not played yet in the playlist's order", async () => {
      restoreBtn.disabled = true;
      const r = await xf().restoreOrder();
      restoreBtn.disabled = !xf().canRestoreOrder?.();
      queueNote.textContent = r.ok ? r.text + '.' : 'Not restored: ' + r.why + '.';
    });
    restoreBtn.disabled = !xf()?.canRestoreOrder?.();
    const bmOff = xf()?.onBestMix?.((s) => {
      if (!root.isConnected && bmOff) { bmOff(); return; }
      restoreBtn.disabled = !xf().canRestoreOrder?.();
      if (!xf().analyseQueueState?.().running && s.note && !s.busy) queueNote.textContent = s.note + (s.note.endsWith('.') ? '' : '.');
    });
    const bmNow = xf()?.bestMixState?.();
    if (bmNow?.note) queueNote.textContent = bmNow.note + (bmNow.note.endsWith('.') ? '' : '.');
    // Analyse the queue (spec/automix/analyse-queue.md): every song in it saved with our analysis; the same
    // button stops it (rule 6), and the note keeps its count (rule 7)
    const aqText = (s) => {
      const parts = [`${s.checked} / ${s.total}`];
      if (s.analysed) parts.push(`${s.analysed} analysed now`);
      if (s.saved) parts.push(`${s.saved} analysed before`);
      if (s.failed) parts.push(`${s.failed} failed`);
      if (s.tooLong) parts.push(`${s.tooLong} too long`);
      const head = s.running ? (s.stop ? 'Stopping' : 'Analysing the queue') : s.note === 'stopped' ? 'Analysis stopped' : 'Queue analysed';
      return `${head}: ${parts.join(', ')}${s.running && s.note ? ` (${s.note})` : ''}.`;
    };
    const aqShow = (s) => {
      aqBtn.textContent = s.running ? 'Stop analysing' : 'Analyse the queue';
      aqBtn.disabled = !!(s.running && s.stop);
      if (s.running || s.total) queueNote.textContent = aqText(s);
    };
    const aqBtn = queueBtn('Analyse the queue', 'Analyse every song in the queue and the rest of its playlist, one at a time, so Best Mix and the mixes know them all. Songs analysed before are skipped.', async () => {
      if (xf().analyseQueueState?.().running) { xf().stopAnalyseQueue(); return; }
      aqBtn.disabled = true; queueNote.textContent = 'Reading the queue…';
      const r = await xf().analyseQueue();
      aqBtn.disabled = false;
      if (!r.ok) queueNote.textContent = 'Not analysed: ' + r.why + '.';
    });
    const aqOff = xf()?.onAnalyseQueue?.((s) => { if (!root.isConnected && aqOff) { aqOff(); return; } aqShow(s); });
    const aqNow = xf()?.analyseQueueState?.();
    if (aqNow?.running) aqShow(aqNow);
    queueRow.append(queueChips, queueNote);
    controls.append(presetRow.row, custom, drawRow, matchRow.row, winRow, actions, files, queueRow);
    card.append(head, songOut, well, songIn, prog, legend, controls);
    root.append(card);
    root.addEventListener('pointerdown', (e) => { if (e.target === root) hide(); });
    document.getElementById(root.id)?.remove();   // (one closing, or left open by the copy before an update of the add-on)
    document.body.append(root);
    ui = { root, card, sub, songOut, songIn, canvas, play, pill, msg, clock, prog, progText, progFill, presetRow, custom, laneSel, matchRow, nudgeBtns, winReset, lateIn, lock, reset, badge, note,
      drawRow, curveChips, repUnit, repBtn, undoBtn, undoReplace, drawHint, importBtn, exportPair, exportAll, playMixes, fileNote, offs: [bmOff, aqOff] };
    canvas.addEventListener('dblclick', (e) => pointDelete(e));
    canvas.addEventListener('contextmenu', (e) => { if (drawOn(xf()?.overview?.())) { e.preventDefault(); pointDelete(e); } });
    canvas.addEventListener('pointerdown', dragStart);
    canvas.addEventListener('pointermove', dragMove);
    canvas.addEventListener('pointerup', dragEnd);
    canvas.addEventListener('pointercancel', () => { drag = null; pdrag = null; sig = ''; });
    document.addEventListener('keydown', onKey, true);
    sig = ''; songsSig = ''; staticLayer = null;
    requestAnimationFrame(() => root.classList.add('vivi-open'));
    loop();
  }
  function hide() {
    if (!ui) return;
    const { root, canvas, offs } = ui;
    ui = null;
    for (const off of offs) off?.();   // (kept, they held the closed dialog until the page's reload)
    staticLayer = drawnShape = hover = null;
    drag = null;   // (a drag the Esc key cut short is dropped, not saved)
    pdrag = null; drawKey = null; undo.length = 0; pendingDraw = null;
    if (refused?.until) refused = null;
    cancelAnimationFrame(frame);
    frame = 0;
    document.removeEventListener('keydown', onKey, true);
    root.classList.remove('vivi-open');
    setTimeout(() => { root.remove(); canvas.width = canvas.height = 0; }, 250);
  }
  function onKey(e) {
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); hide(); return; }
    // Ctrl+Z: a drawing's last edit back (not while typing in a field)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && undo.length && !/^(INPUT|TEXTAREA)$/.test(e.target?.tagName || '')) {
      e.stopPropagation(); e.preventDefault(); undoDraw();
    }
  }
  // A field's change, for the pair it was opened on: when the song moved on meanwhile, it isn't the new pair's
  function ofPair(field, onChange) {
    let pair = '';
    const now = () => xf()?.overview?.()?.pairKey || '';
    for (const t of ['focus', 'pointerdown', 'keydown']) field.addEventListener(t, () => { pair = now(); });
    field.addEventListener('change', () => { if (pair === now()) onChange(); else sig = ''; });
  }
  function chipRow(label, items, onPick) {
    const row = el('div', 'vivi-amx-ov-row');
    row.append(el('span', 'vivi-amx-ov-label', label));
    const group = el('div', 'vivi-amx-ov-chips');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', label);
    const chips = items.map(([v, t]) => {
      const b = el('button', 'vivi-amx-ov-chip', t);
      b.type = 'button';
      b.dataset.v = String(v);
      b.setAttribute('role', 'radio');
      b.addEventListener('click', () => { if (!b.disabled) onPick(v); });
      group.append(b);
      return b;
    });
    row.append(group);
    return { row, chips };
  }
  // An edit of this pair's override (editor.md §1): merged into what is saved; a field set to its
  // Auto value goes; picking a preset drops a migrated pick's family. The planner gets it next tick.
  let refused = null;   // { pair, text }: a refused save, shown while that pair is on screen
  const refuse = (pair, text) => { refused = { pair, text, until: performance.now() + 6000 }; };   // (said for 6 s; one that wasn't saved stays)
  let nudged = '';      // the pair a 10 ms nudge was saved for: its readout to the millisecond until the next edit
  function pick(change) {
    const s = xf()?.overview?.();
    if (!s?.pairKey || !s.toId) return;
    nudged = '';
    // (the drawing shown is the one edited; a mix with split parts has another one too, kept by Lock alone)
    const was = A().migratePick(Object.keys(change).join() === 'lock' && s.saved ? s.saved : s.pick) || {};
    let next = { ...was, ...change };
    if ('preset' in change) delete next.family;
    const kept = next;
    next = A().rollEdit(was, next, change, s.mix, () => ({
      lanes: lanesNow(s),
      window: { out: positionOf(s.mix.mixOutTrackTime, gridFor(s, 'out'), false, false), in: positionOf(s.mix.mixInTrackTime, gridFor(s, 'in'), false, false) },
    }));
    // the first change of the lanes keeps the mix where it is shown, at the length shown (§7): a Custom mix is
    // never searched, so without its place it would move to the song's natural end
    if (change.preset === 'custom' && !next.window) {
      const window = placeShown(s, was);
      if (window) next = { ...next, window, bars: next.bars || barsShown(s) };
    }
    // a window placed on a plain blend keeps the length shown (§6): Auto picks it together with the place, and would change it
    if (change.window && !next.bars && !next.cues && !('bars' in change) && s.mix.style === 'blend' && !s.mix.shape && [2, 4, 8, 16, 32].includes(s.mix.bars)) next.bars = s.mix.bars;
    // (a build-up's own drawings go with its roll: asked first, unless the preset row did)
    if (kept.lanes && !next.lanes && !('preset' in change) && !replaceDrawing(null)) { ui.pill.value = String(was.bars || 0); sig = ''; return; }   // (the pill has the focus: setControls leaves it)
    if (next.preset !== 'custom') delete next.lanes;
    if (next.preset === 'loop') { delete next.bars; delete next.window; delete next.beatMatch; }
    if (!next.bars) delete next.bars;
    if (!next.window) delete next.window;
    if (Object.keys(change).join() !== 'lock') next = A().keepOther(next, s.other, change);
    savePick(s.pairKey, next);
    sig = '';
  }
  // the length of the mix shown, in bars (none: a loop mix, and a fade, a bridge or a hand-over, measured in seconds)
  function barsShown(s) {
    const m = s?.mix;
    return m && m.style !== 'crossfade' && m.style !== 'loop' && [2, 4, 8, 16, 32].includes(m.bars) ? m.bars : null;
  }
  // The place a first change of the lanes saves (null: Custom or placed already, no length in bars, or mixing now:
  // Next may have started that mix anywhere)
  function placeShown(s, ov) {
    if (ov?.preset === 'custom' || ov?.window || !windowEditable(s) || !barsShown(s)) return null;
    return { out: positionOf(s.mix.mixOutTrackTime, gridFor(s, 'out'), false, false), in: positionOf(s.mix.mixInTrackTime, gridFor(s, 'in'), false, false) };
  }
  // saved, and said when it could not be (the storage failed, or the extension was updated under this page)
  function savePick(pair, ov) {
    const r = xf().setPairPick(pair, ov);
    refused = r?.refused ? { pair, text: r.refused } : null;
    r?.done?.then((d) => { if (!d.ok) { refused = { pair, text: `Not saved (${d.why}): reload the page and try again` }; sig = ''; } });
  }
  // Custom with these lanes; with a drawn lane (Auto's curves too) the length shown is kept when Length
  // is Auto, as a drawing edit keeps it (§10 rule 6): Auto could otherwise shorten the window under it
  function pickLanes(lanes) {
    const s = xf()?.overview?.(), ov = A().migratePick(s?.pick) || {};
    const drawn = Object.values(lanes).some((v) => v && typeof v === 'object');
    const bars = !ov.bars && drawn ? barsShown(s) : null;
    pick({ preset: 'custom', lanes, ...(bars ? { bars } : {}) });
  }
  // The lanes a change starts from: the custom ones, else the preset's; on Auto the plan's own curves,
  // each lane as a drawing (editor.md §7, ruled 2026-12-15), and Fade's only where the plan has no
  // curves to read (a loop mix)
  function lanesNow(s = xf()?.overview?.()) {
    const ov = A().migratePick(s?.pick);
    if (ov?.preset === 'custom' && ov.lanes) return { ...ov.lanes };
    if (A().PRESET_LANES[ov?.preset]) return { ...A().PRESET_LANES[ov.preset] };
    const auto = !ov?.preset || ov.preset === 'auto' ? autoLanes(s) : null;
    if (auto) autoSeed = { pair: s.pairKey, lanes: Object.fromEntries(Object.entries(auto).map(([k, v]) => [k, JSON.stringify(v)])) };
    return { ...(auto || A().PRESET_LANES.smooth) };
  }
  // Auto's plan as lanes: each lane's curves of plan.curves read back to points on the drawing's x (the
  // way the planner reads a drawing back, §10 rule 4), 'none' where the plan has none of that lane's
  // curves, the Looping lane from the plan's loop. null: nothing to read (no plan, a loop mix).
  let autoSeed = null;   // { pair, lanes: { lane: JSON } }: the lanes a first change from Auto saved, as saved
  const AUTO_POINTS = 64;   // at most this many points a line (half of the 128 a line takes: room to add)
  function autoLanes(s) {
    const m = s?.mix, c0 = m?.curves;
    // (a quiet opening's faders fit its own length only, which a pick can't hold: the plain fade's lanes instead)
    if (!c0 || m.style === 'loop' || m.leadSec || s.x || !(s.D > 0)) return null;
    const c = drawCtx(s), r3 = (v) => Math.round(v * 1e3) / 1e3;
    // (Auto's faders carry the plan's loudness trim, which a custom plan puts on its faders again
    // (crossfade.js presetGains): read back without it, as automix.js trimmed put it on. A lane move of
    // Auto's tools (m.preset, automix.js applyTools) has the preset's faders, without it already: as they are)
    const tr = m.preset ? null : m.trim, ss = (x) => x * x * (3 - 2 * x), gi = 10 ** ((tr?.inDb || 0) / 20), go = 10 ** ((tr?.outDb || 0) / 20);
    const untrim = (side, t, v) => { const x = Math.max(0, Math.min(1, t / s.D)); return v / (side === 'in' ? gi + (1 - gi) * ss(x) : 1 + (go - 1) * ss(x)); };
    const lanes = {};
    for (const lane of ['volume', 'eq', 'effect', 'fx']) {
      const keys = Object.keys(CURVES).filter((k) => CURVES[k].lane === lane);
      const d = { unit: c.unit, out: lane === 'volume' ? [] : {}, in: lane === 'volume' ? [] : {} };
      for (const side of ['out', 'in']) {
        for (const key of keys) {
          // (a build-up's times are rounded to 0.1 ms: its last point can lie just past the end, and without it
          // the first edit lost the drop)
          const pts = (c0[side]?.[key] || []).filter(([t]) => t >= -1e-6 && t <= s.D + 1e-3).map(([t, v]) => [Math.min(t, s.D), v]);
          if (!pts.length) continue;
          const val = (t, v) => (key === 'gain' ? r3(Math.min(1, untrim(side, t, v))) : key.endsWith('Hz') ? Math.round(v) : r3(v));
          const xs = thin(pts.map(([t, v]) => [r3(Math.max(0, A().drawX(Math.max(0, t), c.unit, c.beatSec, c.glide))), val(t, v)]), CURVES[key].norm);
          if (CURVES[key].name) d[side][CURVES[key].name] = xs; else d[side] = xs;
        }
      }
      if (lane === 'fx' && c0.fxTime) {
        // the echo's and the delay's time as the plan has them, in A's beats (§12 rule 3: 1, ¾ or ½)
        const near = (sec, opts) => { const b = sec / (m.beatSec > 0 ? m.beatSec : c.beatSec); return opts.reduce((a, o) => (Math.abs(o - b) < Math.abs(a - b) ? o : a)); };
        if (c0.fxTime.echoSec > 0) d.echoBeats = near(c0.fxTime.echoSec, [1, 0.75, 0.5]);
        if (c0.fxTime.delaySec > 0) d.delayBeats = near(c0.fxTime.delaySec, [0.75, 0.5]);
      }
      const n = A().normalizeDrawing(lane, d);
      if (lane === 'volume' && (!n || n === 'none')) return null;   // (a plan always has its faders)
      lanes[lane] = n || 'none';
    }
    // the Looping lane (§13): the loop the plan plays, in beats of A
    const beats = m.loopSec > 0 && m.beatSec > 0 ? Math.round(m.loopSec / m.beatSec) : 0;
    lanes.looping = LANE_OPTIONS.looping.some(([v]) => v === `loop${beats}`) ? `loop${beats}` : 'none';
    return lanes;
  }
  // A curve's points, as few as draw it within half a percent of its lane's height (Ramer-Douglas-Peucker
  // on the lane's own scale), at most AUTO_POINTS: the planner samples its fades 8 times a second, and a
  // shape's bass ramp is 17 points on one beat (a straight line on the knob), too close to pick one out
  function thin(pts, norm, from = 0.005) {
    if (pts.length <= 2) return pts;
    const y = pts.map(([, v]) => norm(v)), x0 = pts[0][0], span = Math.max(1e-6, pts[pts.length - 1][0] - x0);
    const X = pts.map(([x]) => (x - x0) / span);
    for (let tol = from; ; tol *= 1.5) {
      const keep = new Uint8Array(pts.length);
      keep[0] = keep[pts.length - 1] = 1;
      const stack = [[0, pts.length - 1]];
      while (stack.length) {
        const [a, b] = stack.pop();
        let best = -1, bd = tol;
        for (let i = a + 1; i < b; i++) {
          // (a step, two points at one x, is kept whole: its drop is off any line)
          const f = X[b] - X[a] > 1e-9 ? (X[i] - X[a]) / (X[b] - X[a]) : 0;
          const dist = X[i] === X[i - 1] || X[i] === X[i + 1] ? Infinity : Math.abs(y[i] - (y[a] + (y[b] - y[a]) * f));
          if (dist > bd) { bd = dist; best = i; }
        }
        if (best > 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
      }
      const out = pts.filter((_, i) => keep[i]);
      if (out.length <= AUTO_POINTS || tol > 1) return out;   // (steps alone past it: kept)
    }
  }
  // every curve of a lane's drawing thinned (thin)
  function thinDrawing(lane, d) {
    if (!d || typeof d !== 'object') return d;
    const c = JSON.parse(JSON.stringify(d));
    for (const key of Object.keys(CURVES).filter((k) => CURVES[k].lane === lane)) {
      for (const side of ['out', 'in']) { const pts = pointsOf(c, key, side); if (pts.length > 2) Object.assign(c, withPoints(c, key, side, thin(pts, CURVES[key].norm))); }
    }
    return c;
  }
  // a lane as a first change from Auto saved it, untouched since (no "Replace the drawing?" for it)
  const autoSeeded = (s, lane, v) => autoSeed?.pair === s?.pairKey && autoSeed.lanes[lane] === JSON.stringify(v);
  // "Auto · <what the planner chose>" (editor.md §7)
  function autoName(m) {
    if (!m) return 'Auto';
    if (m.style === 'loop') return 'Auto · Loop';
    if (m.style === 'filter') return 'Auto · Filter';
    if (m.style === 'crossfade') return m.handoff ? 'Auto · Hand-over' : m.bridge ? 'Auto · Bridge' : 'Auto · Fade';
    return m.shape === 'dropin' ? 'Auto · Drop-in' : m.shape === 'muffle' ? 'Auto · Muffle' : m.shape === 'echo' ? 'Auto · Echo out' : m.glide ? 'Auto · Glide' : 'Auto · Blend';
  }

  // ───────── the window (editor.md §6) ─────────
  // Each song is dragged under the mix's frame: its lane (top: the playing song, A; bottom: the
  // next, B) moves, and the song second at the frame's start is that song's mix-out or mix-in.
  // It follows the pointer and lands on whole beats when beat-matched (free with Shift, or with beat match Off).
  let drag = null;   // { side, x0, base, sec, pos, s, w, span, limit }
  const fmtSec = (t) => { t = Math.max(0, t); const m = Math.floor(t / 60); return `${m}:${(t - m * 60).toFixed(1).padStart(4, '0')}`; };
  function gridFor(s, side) { return A().editorGrid?.(A().get(side === 'out' ? s.fromId : s.toId), side) || null; }
  // a song second as a saved position: { bar, beat?, nudgeMs?, sec } on that song's grid
  function positionOf(sec, grid, snap, beats) {
    if (!grid) return { sec };   // (not analysed yet: bar 0 moved it to the nearest bar once it was)
    const b = grid.beatSec;
    if (snap) {
      const j = beats ? Math.round((sec - grid.downbeatSec) / b) : 4 * Math.round((sec - grid.downbeatSec) / (4 * b));
      const bar = Math.floor(j / 4), beat = j - 4 * bar;
      return { bar, ...(beat ? { beat } : {}), sec: grid.downbeatSec + j * b };
    }
    // (the nearest beat, the rest a nudge either way: a 10 ms nudge before a bar showed the bar before it)
    const j = Math.round((sec - grid.downbeatSec) / b), bar = Math.floor(j / 4), beat = j - 4 * bar;
    const nudgeMs = Math.round((sec - grid.downbeatSec - j * b) * 100) * 10;
    return { bar, ...(beat ? { beat } : {}), ...(nudgeMs ? { nudgeMs } : {}), sec };
  }
  const barNo = (p) => p.bar + 1;   // on screen bars count from 1
  // (ms: to the millisecond, after a 10 ms nudge: to a tenth of a second one showed no change)
  function readout(s, out, inn, ms = false) {
    // (a position in seconds only, from a mix file, has no bar until it is moved here)
    const bar = (p) => (Number.isInteger(p.bar) ? ` (bar ${barNo(p)})` : '');
    const at = (p) => (ms ? fmtMs(p.sec) : fmtSec(p.sec));
    return `A mixes out at ${at(out)}${bar(out)} · B enters at ${at(inn)}${bar(inn)}${inn.delaySec ? `, ${inn.delaySec} s into the mix` : ''}`;
  }
  const fmtMs = (t) => { t = Math.max(0, Math.round(t * 1000) / 1000); const m = Math.floor(t / 60); return `${m}:${(t - m * 60).toFixed(3).padStart(6, '0')}`; };
  function windowEditable(s) {
    const ov = A().migratePick(s?.pick);
    return !!s && !s.why && s.editable && !!s.toId && s.mix.style !== 'loop' && ov?.preset !== 'loop';
  }
  function dragStart(e) {
    if (!ui) return;   // (fading out: the canvas still gets the pointer; dragMove, dragEnd too)
    const s = xf()?.overview?.();
    if (drawOn(s)) { if (e.button === 0 && e.detail < 2) pointStart(e, s); return; }
    if (!windowEditable(s) || e.button !== 0) return;
    const r = ui.canvas.getBoundingClientRect();
    const side = e.clientY - r.top < r.height / 2 ? 'out' : 'in';
    const pad = Math.max(4, s.D * 0.24);
    drag = { side, x0: e.clientX, base: side === 'out' ? s.mix.mixOutTrackTime : s.mix.mixInTrackTime, sec: null, s, w: r.width, span: s.D + 2 * pad };
    ui.canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  }
  // the limits a drag stops at (the planner's, automix.js windowLimits) and what each one means
  function limitsOf(s, side) {
    const a = A().get(s.fromId);
    const from = a ? { ...a, durationSec: s.fromDur || a.durationSec } : null;
    return A().windowLimits(s.mix, from, A().get(s.toId), s.earliest)[side];
  }
  const LIMIT_WHY = {
    out: ['A has already played up to there', "the window has to end before A does"],
    in: ["that is B's start", "the window has to end before B does"],
  };
  // what a press here would take: the pointer's shape, and the point under it lit
  let hover = null;              // { side, i }
  function hoverAt(e) {
    const s = xf()?.overview?.();
    const h = drawOn(s) ? hitOf(e, s) : null;
    hover = h && h.i != null ? { side: h.side, i: h.i } : null;
    const cur = h ? (hover ? 'grab' : 'crosshair') : windowEditable(s) ? 'grab' : '';
    if (ui.canvas.style.cursor !== cur) ui.canvas.style.cursor = cur;
  }
  function dragMove(e) {
    if (!ui) return;
    if (pdrag) { pointMove(e); return; }
    if (!drag) { hoverAt(e); return; }
    if (!(e.buttons & 1)) { drag = null; sig = ''; return; }   // released where we didn't hear it
    const s = drag.s, ov = A().migratePick(s.pick);
    // the song moves with the pointer: what was left of the frame comes under it
    const want = drag.base - ((e.clientX - drag.x0) / drag.w) * drag.span;
    const [lo, hi] = limitsOf(s, drag.side);
    const sec = Math.max(lo, Math.min(want, hi));
    // The song follows the pointer; let go, a beat-matched mix settles on the nearest whole beat from where the
    // song was (the two stay in time, a nudge's offset is kept). Shift, or no beat match: exactly there, to 10 ms.
    const grid = gridFor(s, drag.side);
    const step = !e.shiftKey && ov?.beatMatch !== 'off' && grid && s.mix.style !== 'crossfade' ? grid.beatSec : 0.01;
    let t = drag.base + Math.round((sec - drag.base) / step) * step;
    if (t < lo - 1e-6) t += step; else if (t > hi + 1e-6) t -= step;
    t = Math.round(t * 1000) / 1000;
    // (no step inside the limits: held where it was)
    if (t >= lo - 1e-6 && t <= hi + 1e-6) drag.pos = positionOf(t, grid, false, false);
    drag.sec = sec;
    drag.limit = want < lo - 0.01 ? LIMIT_WHY[drag.side][0] : want > hi + 0.01 ? LIMIT_WHY[drag.side][1] : null;
    sig = '';
  }
  // A window edit of one side (editor.md §6): the other side is saved too, where the plan has it
  // now, so the planner's own moves of an unsaved side (capIncomingSkip) don't
  // move it once the window is the user's.
  function windowWith(s, ov, side, pos) {
    // (a moved mix-in keeps its late entry, unless the move sets one)
    if (side === 'in' && ov?.window?.in?.delaySec && !('delaySec' in pos)) pos = { ...pos, delaySec: ov.window.in.delaySec };
    const w = { ...(ov?.window || {}), [side]: pos }, other = side === 'out' ? 'in' : 'out';
    if (!w[other]) w[other] = positionOf(other === 'out' ? s.mix.mixOutTrackTime : s.mix.mixInTrackTime, gridFor(s, other), false, false);
    return w;
  }
  function dragEnd(e) {
    if (!ui) return;
    if (pdrag) { pointEnd(e); return; }
    if (!drag) return;
    const d = drag;
    drag = null;
    try { ui.canvas.releasePointerCapture(e.pointerId); } catch { /* gone */ }
    sig = '';
    if (d.pos == null || Math.abs(d.pos.sec - d.base) < 0.005) return;
    if (xf()?.overview?.()?.pairKey !== d.s.pairKey) return;   // the song changed under the drag
    const ov = A().migratePick(d.s.pick);
    pick({ window: windowWith(d.s, ov, d.side, d.pos) });
  }
  // A 10 ms step of one song's position (from where the plan has it, when nothing is saved yet),
  // held at the drag's limits (automix.js nudgeWindow, editor.md §6)
  function nudge(side, dir) {
    const s = xf()?.overview?.();
    if (!windowEditable(s)) return;
    const ov = A().migratePick(s.pick);
    const grid = gridFor(s, side);
    const now = ov?.window?.[side] || positionOf(side === 'out' ? s.mix.mixOutTrackTime : s.mix.mixInTrackTime, grid, false, false);
    const r = A().nudgeWindow(now, dir, limitsOf(s, side));
    if (r.refused === 'max') { refuse(s.pairKey, `Nudges reach ${NUDGE_MAX_MS / 1000} s at most: drag the song instead`); return; }
    if (r.refused) { refuse(s.pairKey, `Held: ${LIMIT_WHY[side][r.refused === 'lo' ? 0 : 1]}`); return; }
    pick({ window: windowWith(s, ov, side, r.pos) });
    nudged = s.pairKey;
  }

  // B's late entry, in seconds (0 clears it): saved on the mix-in, placed where the plan has it if unsaved
  function setLate(v) {
    const s = xf()?.overview?.();
    if (!windowEditable(s) || !Number.isFinite(v)) return;
    const ov = A().migratePick(s.pick);
    const now = ov?.window?.in || positionOf(s.mix.mixInTrackTime, gridFor(s, 'in'), false, false);
    const want = Math.round(Math.min(Math.max(v, 0), 60) * 1000) / 1000;
    if (want === (now.delaySec || 0)) return;
    pick({ window: windowWith(s, ov, 'in', { ...now, delaySec: want }) });
  }

  // ───────── drawn curves (editor.md §10) ─────────
  let drawKey = null;            // the curve being drawn (a CURVES key), null: none chosen
  let pdrag = null;              // a point being dragged: { s, key, side, i, d, moved }
  let pendingDraw = null;        // { pair, lane }: Draw picked on a loop mix or a quiet opening, started once the blend is planned
  const undo = [];               // { pair, lanes } before each edit, newest last
  // the beat a drawing's x counts in, as the planner reads it (automix.js plan, §10 rule 4)
  function drawCtx(s) {
    const m = s.mix;
    const beat = m.style !== 'crossfade' && m.barSec > 0;
    return {
      // (without beat match the planner's own: a file's gridBpm, A's playlist speed; plan.drawBeatSec)
      beatSec: beat ? m.barSec / 4 : m.drawBeatSec > 0 ? m.drawBeatSec : A().editorGrid(A().get(s.fromId), 'out')?.beatSec || 0.5,
      glide: beat ? m.glide || null : null,
      unit: m.style === 'crossfade' ? 'sec' : 'beat',
    };
  }
  const drawingOf = (s, lane) => { const l = A().migratePick(s?.pick)?.lanes?.[lane]; return l && typeof l === 'object' ? l : null; };
  const pointsOf = (d, key, side) => { const n = CURVES[key].name; return (n ? d?.[side]?.[n] : d?.[side]) || []; };
  function withPoints(d, key, side, pts) {
    const n = CURVES[key].name, c = JSON.parse(JSON.stringify(d));
    if (n) { c[side] = { ...(c[side] || {}) }; if (pts.length) c[side][n] = pts; else delete c[side][n]; } else c[side] = pts;
    return c;
  }
  function drawOn(s) {
    return !!(drawKey && s && !s.why && s.toId && s.mix && s.mix.style !== 'loop' && drawingOf(s, CURVES[drawKey].lane));
  }
  // Draw in a lane's dropdown: the lane's shape as points, saved (rule 6)
  function startDraw(lane) {
    const s = xf()?.overview?.();
    if (!s?.mix || s.why || !s.toId) { sig = ''; return; }
    // on a loop mix or a quiet opening (Auto chose it; Custom can't play it): Custom first, and the drawing once that is planned
    if (s.mix.style === 'loop' || s.mix.leadSec) { pendingDraw = { pair: s.pairKey, lane }; pick({ preset: 'custom', lanes: lanesNow() }); return; }
    const cur = lanesNow()[lane];
    const c = drawCtx(s);
    // (a shape's curves as few points as draw it: thinDrawing)
    let d = typeof cur === 'object' ? cur : thinDrawing(lane, A().shapeDrawing(lane, cur, s.D, c.beatSec, c.glide, c.unit));
    if (!d || d === 'none') d = { unit: c.unit, out: {}, in: {} };
    // the lane's curves the shape didn't have start flat and open, so each can be drawn
    for (const key of Object.keys(CURVES).filter((k) => CURVES[k].lane === lane)) {
      for (const side of ['out', 'in']) if (!pointsOf(d, key, side).length && key !== 'gain') d = withPoints(d, key, side, [[0, OPEN[key]]]);
    }
    saveDrawing(s, lane, d);
    drawKey = Object.keys(CURVES).find((k) => CURVES[k].lane === lane);
  }
  function saveDrawing(s, lane, d) {
    const ov = A().migratePick(s.pick) || {};
    // the length it was drawn for stays (rule 6): Auto would move it under the drawing
    const bars = ov.bars || barsShown(s);
    undo.push({ pair: s.pairKey, placed: placeShown(s, ov), lanes: ov.lanes ? JSON.parse(JSON.stringify(ov.lanes)) : null, preset: ov.preset || null, bars: ov.bars || null, barsAfter: bars });
    if (undo.length > UNDO_MAX) undo.shift();
    pick({ preset: 'custom', lanes: { ...lanesNow(), [lane]: d }, ...(bars ? { bars } : {}) });
  }
  // A shape (lane: its name) or a preset (lane: null) over a drawing: "Replace the drawing?" first;
  // on yes the whole override goes on the undo list. false: declined, nothing changes.
  function replaceDrawing(lane) {
    const s = xf()?.overview?.();
    const ov = A().migratePick(s?.pick);
    if (!s?.pairKey || ov?.preset !== 'custom' || !ov.lanes) return true;
    // (Auto's curves a first change saved as drawings, untouched since, go without asking: editor.md §7)
    const drawn = Object.keys(ov.lanes).filter((k) => typeof ov.lanes[k] === 'object' && (lane == null || k === lane) && !autoSeeded(s, k, ov.lanes[k]));
    if (!drawn.length) return true;
    if (!window.confirm(drawn.length > 1 ? 'Replace the drawings?' : 'Replace the drawing?')) return false;
    undo.push({ pair: s.pairKey, whole: JSON.parse(JSON.stringify(A().migratePick(s.saved || s.pick))) });
    if (undo.length > UNDO_MAX) undo.shift();
    return true;
  }
  // the whole edit of this pair on the undo list, before Reset or an import takes it away
  function undoWhole(s) {
    const ov = A().migratePick(s?.saved || s?.pick);
    if (!s?.pairKey || !ov) return;
    undo.push({ pair: s.pairKey, whole: JSON.parse(JSON.stringify(ov)) });
    if (undo.length > UNDO_MAX) undo.shift();
  }
  function undoDraw() {
    const s = xf()?.overview?.();
    while (undo.length && undo[undo.length - 1].pair !== s?.pairKey) undo.pop();   // another pair's edits are gone with it
    const u = undo.pop();
    if (!u) return;
    if (u.whole) { savePick(u.pair, u.whole); sig = ''; return; }
    // the length goes back only if this edit set it (one picked by hand since stays)
    const ov = A().migratePick(s.pick), now = ov?.bars || null;
    // (and so does the place)
    const same = u.placed && ['out', 'in'].every((k) => ov?.window?.[k] && !ov.window[k].delaySec && Math.abs(ov.window[k].sec - u.placed[k].sec) < 0.005);
    pick({ ...(u.lanes && u.preset === 'custom' ? { preset: 'custom', lanes: u.lanes } : { preset: u.preset || 'auto' }), bars: now === u.barsAfter ? u.bars : now, ...(same ? { window: null } : {}) });
  }
  // the point of the chosen curve under the pointer: { side, k, i } (i: null when none is near)
  function hitOf(e, s) {
    const r = ui.canvas.getBoundingClientRect(), L = layout(s.D, r.width, r.height);
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const k = py < r.height / 2 ? 0 : 1, side = k ? 'in' : 'out';
    const c = drawCtx(s), d = drawingOf(s, CURVES[drawKey].lane), C = CURVES[drawKey];
    const pts = pointsOf(d, drawKey, side);
    let best = null, bd = HIT_PX;
    pts.forEach(([x, v], i) => {
      const dist = Math.hypot(L.X(A().drawSec(x, d.unit, c.beatSec, c.glide)) - px, L.Y(drawKey, k, C.norm(v)) - py);
      if (dist <= bd) { bd = dist; best = i; }
    });
    return { side, k, i: best, px, py, L, c, d, pts };
  }
  // a pointer position as a point [x, v]: x snapped (a quarter beat, or 10 ms; Shift: free)
  function pointAt(h, e) {
    const t = Math.max(0, Math.min(h.L.T(h.px), pdrag?.s?.D ?? Infinity));
    let x = Math.max(0, A().drawX(t, h.d.unit, h.c.beatSec, h.c.glide));
    x = e.shiftKey ? Math.round(x * 1000) / 1000 : h.d.unit === 'sec' ? Math.round(x * 100) / 100 : Math.round(x * 4) / 4;
    let n = h.L.N(drawKey, h.k, h.py);
    if (!e.shiftKey) n = n < 0.04 ? 0 : n > 0.96 ? 1 : n;   // the very top and bottom are easy to hit
    const v = CURVES[drawKey].value(n);
    return [x, drawKey.endsWith('Hz') ? Math.round(v) : Math.round(v * 1000) / 1000];
  }
  // A press on a point takes it, on the line makes a point there and takes it; anywhere else it draws freehand
  // (a click without a move: one point there)
  function pointStart(e, s) {
    const h = hitOf(e, s);
    let pts = h.pts.map((p) => [...p]), i = h.i;
    if (i == null) {
      const t = h.L.T(h.px);
      if (t < 0 || t > s.D) return;   // points go inside the frame
      pdrag = { s };
      const p = pointAt(h, e);
      const added = pts.length < MAX_POINTS && pts.filter((q) => q[0] === p[0]).length < 2;   // never a third at one x
      i = pts.findIndex((q) => q[0] > p[0]);
      if (i < 0) i = pts.length;
      const pen = Math.abs(lineY(h) - h.py) > HIT_PX;
      if (!added && !pen) { pdrag = null; if (pts.length >= MAX_POINTS) refuse(s.pairKey, `${MAX_POINTS} points is the most for one line`); return; }
      if (pen) pdrag = { s, key: drawKey, side: h.side, k: h.k, d: h.d, base: pts, pen: [], px: h.px, py: h.py, click: added ? [i, p] : null, moved: false };
      else pts.splice(i, 0, p);
    }
    if (!pdrag?.pen) pdrag = { s, key: drawKey, side: h.side, k: h.k, i, at: i, base: pts, d: withPoints(h.d, drawKey, h.side, pts), moved: h.i == null };
    ui.canvas.setPointerCapture(e.pointerId);
    ui.canvas.style.cursor = pdrag.pen ? 'crosshair' : 'grabbing';
    e.preventDefault();
  }
  // the chosen line's height under the pointer, in px
  function lineY(h) {
    const xy = h.pts.map(([x, v]) => [h.L.X(A().drawSec(x, h.d.unit, h.c.beatSec, h.c.glide)), h.L.Y(drawKey, h.k, CURVES[drawKey].norm(v))]);
    if (!xy.length) return Infinity;
    const j = xy.findIndex(([x]) => x >= h.px);
    if (j < 0) return xy[xy.length - 1][1];
    if (j === 0) return xy[0][1];
    const [x0, y0] = xy[j - 1], [x1, y1] = xy[j];
    return y0 + ((y1 - y0) * (h.px - x0)) / Math.max(1e-6, x1 - x0);
  }
  // A point moved to p: the points it passes give way, and are back when it comes back. One at its own x (a step)
  // holds it on its side.
  function movePoint(base, i, p) {
    const x0 = base[i][0];
    let x = p[0];
    if (x < x0 && base[i - 1]?.[0] === x0) x = x0;
    if (x > x0 && base[i + 1]?.[0] === x0) x = x0;
    const left = base.slice(0, i).filter((q) => q[0] <= x), right = base.slice(i + 1).filter((q) => q[0] >= x);
    // (never a third point at one x)
    while (left.length > 1 && left[left.length - 2][0] === x) left.pop();
    while (right.length > 1 && right[1][0] === x) right.shift();
    if (left.length && right.length && left[left.length - 1][0] === x && right[0][0] === x) { if (x < x0) left.pop(); else right.shift(); }
    return { pts: [...left, [x, p[1]], ...right], i: left.length };
  }
  // The freehand path takes the place of the points under it, in as few points as draw it
  function penPoints(base, pen, norm) {
    const a = pen[0][0], b = pen[pen.length - 1][0];
    return [...base.filter(([x]) => x < a), ...thin(pen, norm, 0.025), ...base.filter(([x]) => x > b)];
  }
  function pointMove(e) {
    if (!(e.buttons & 1)) { pdrag = null; return; }
    const r = ui.canvas.getBoundingClientRect(), s = pdrag.s;
    const h = { px: e.clientX - r.left, py: e.clientY - r.top, k: pdrag.k, L: layout(s.D, r.width, r.height), c: drawCtx(s), d: pdrag.d };
    if (pdrag.pen) {
      if (!pdrag.moved && Math.hypot(h.px - pdrag.px, h.py - pdrag.py) < PEN_PX) return;
      const add = (px, py) => {
        const t = Math.max(0, Math.min(h.L.T(px), s.D)), n = h.L.N(pdrag.key, h.k, py), v = CURVES[pdrag.key].value(n < 0.04 ? 0 : n > 0.96 ? 1 : n);
        const x = Math.round(Math.max(0, A().drawX(t, h.d.unit, h.c.beatSec, h.c.glide)) * 1000) / 1000;
        const last = pdrag.last ?? x, lo = Math.min(last, x), hi = Math.max(last, x);
        // (back over what was just drawn: the newest pass counts)
        pdrag.pen = pdrag.pen.filter(([q]) => q < lo || q > hi || (q === last && q !== x));
        pdrag.pen.push([x, pdrag.key.endsWith('Hz') ? Math.round(v) : Math.round(v * 1000) / 1000]);
        pdrag.pen.sort((p, q) => p[0] - q[0]);
        pdrag.last = x;
      };
      if (!pdrag.moved) add(pdrag.px, pdrag.py);
      add(h.px, h.py);
      const pts = penPoints(pdrag.base, pdrag.pen, CURVES[pdrag.key].norm);
      if (pts.length <= MAX_POINTS) pdrag.d = withPoints(pdrag.d, pdrag.key, pdrag.side, pts);
      else refuse(s.pairKey, `${MAX_POINTS} points is the most for one line`);
    } else {
      const p = pointAt(h, e), x0 = pdrag.base[pdrag.at][0];
      // (the line's ends stay at the mix's: pulled inside, they swept every point on the way off; Shift moves them)
      if (!e.shiftKey && (x0 === 0 || A().drawSec(x0, h.d.unit, h.c.beatSec, h.c.glide) >= s.D - 0.01)) p[0] = x0;
      const m = movePoint(pdrag.base, pdrag.at, p);
      pdrag.i = m.i;
      pdrag.d = withPoints(pdrag.d, pdrag.key, pdrag.side, m.pts);
    }
    pdrag.moved = true;
  }
  function pointEnd(e) {
    const d = pdrag;
    pdrag = null;
    try { ui.canvas.releasePointerCapture(e.pointerId); } catch { /* gone */ }
    sig = '';
    if (d.pen && !d.moved && d.click) {
      const pts = d.base.map((p) => [...p]);
      pts.splice(d.click[0], 0, d.click[1]);
      d.d = withPoints(d.d, d.key, d.side, pts); d.moved = true;
    }
    if (!d.moved || xf()?.overview?.()?.pairKey !== d.s.pairKey) return;
    saveDrawing(d.s, CURVES[d.key].lane, d.d);
  }
  // a double-click or right-click on a point deletes it; a volume deck keeps its last point
  function pointDelete(e) {
    const s = xf()?.overview?.();
    if (!drawOn(s)) return;
    e.preventDefault();
    pdrag = null;
    const h = hitOf(e, s);
    if (h.i == null) return;
    if (drawKey === 'gain' && h.pts.length <= 1) { refuse(s.pairKey, 'A volume line keeps at least one point'); return; }
    saveDrawing(s, CURVES[drawKey].lane, withPoints(h.d, drawKey, h.side, h.pts.filter((_, j) => j !== h.i)));
  }
  // Repeat (rule 6): the chosen curve's points in [from, from + len), both decks, copied every len
  // along the window; each copy replaces the points in its span
  function repeat(from, len) {
    const s = xf()?.overview?.();
    if (!drawOn(s) || !(len > 0) || !(from >= 0)) return;
    const lane = CURVES[drawKey].lane, c = drawCtx(s);
    let d = drawingOf(s, lane);
    const end = A().drawX(s.D, d.unit, c.beatSec, c.glide);
    for (const side of ['out', 'in']) {
      const pts = pointsOf(d, drawKey, side);
      const part = pts.filter(([x]) => x >= from && x < from + len);
      if (!part.length) continue;
      let out = pts.filter(([x]) => x < from + len);
      for (let a = from + len; a < end - 1e-9; a += len) {
        out = out.filter(([x]) => x < a);
        out.push(...part.map(([x, v]) => [Math.round((x - from + a) * 1000) / 1000, v]));
        // (a tiny interval would copy without end: refused as soon as it is over)
        if (out.length > MAX_POINTS) { refuse(s.pairKey, `${MAX_POINTS} points is the most for one line`); return; }
      }
      out.push(...pts.filter(([x]) => x >= end - 1e-9 && x > out[out.length - 1][0]));
      if (out.length > MAX_POINTS) { refuse(s.pairKey, `${MAX_POINTS} points is the most for one line`); return; }
      d = withPoints(d, drawKey, side, out);
    }
    saveDrawing(s, lane, d);
  }
  // the chosen curve on top of the canvas: bold, with its points (the one being dragged as it moves)
  function drawPoints(g, s, w, h) {
    if (!drawOn(s)) return;
    const lane = CURVES[drawKey].lane, d = pdrag?.d || drawingOf(s, lane), C = CURVES[drawKey];
    const L = layout(s.D, w, h), c = drawCtx(s);
    const x0 = L.X(0), x1 = L.X(s.D);
    g.save();
    g.beginPath(); g.rect(x0, 0, x1 - x0, h); g.clip();
    for (const [k, side] of [[0, 'out'], [1, 'in']]) {
      const pts = pointsOf(d, drawKey, side);
      if (!pts.length) continue;
      const xy = pts.map(([x, v]) => [L.X(A().drawSec(x, d.unit, c.beatSec, c.glide)), L.Y(drawKey, k, C.norm(v))]);
      g.strokeStyle = LANE_COLORS[lane];
      g.lineWidth = 2.5;
      g.beginPath();
      g.moveTo(x0, xy[0][1]);
      for (const [x, y] of xy) g.lineTo(x, y);
      g.lineTo(x1, xy[xy.length - 1][1]);
      g.stroke();
      xy.forEach(([x, y], i) => {
        const lit = pdrag ? pdrag.side === side && pdrag.i === i : hover?.side === side && hover.i === i;
        g.fillStyle = lit ? '#fff' : '#121212';
        g.beginPath(); g.arc(x, y, lit ? 5.5 : 3.75, 0, Math.PI * 2); g.fill();   // 10 px across with its 2.5 px ring (§14 rule 5)
        g.strokeStyle = LANE_COLORS[lane]; g.lineWidth = 2.5; g.stroke();
      });
    }
    g.restore();
  }

  function loop() {
    frame = 0;
    if (!ui) return;
    try { clearPlayerBar(ui.root); render(); } catch (e) { console.warn('[ViVi automix overview]', e); }
    frame = requestAnimationFrame(loop);
  }
  // The card sits between YouTube's top bar and its player bar (both are drawn over the overlay),
  // and scrolls inside what's left, so its head (the close button) and its last rows are never
  // hidden under a bar, where a click would land on YouTube's bar instead.
  function clearPlayerBar(root) {
    const r = document.querySelector('ytmusic-player-bar')?.getBoundingClientRect();
    const under = r && r.height > 0 && r.top < innerHeight ? Math.round(innerHeight - r.top) : 0;
    const pad = `${16 + under}px`;
    if (root.style.paddingBottom !== pad) root.style.paddingBottom = pad;
    const t = document.querySelector('ytmusic-nav-bar')?.getBoundingClientRect();
    const over = t && t.height > 0 && t.bottom > 0 ? Math.round(Math.min(t.bottom, innerHeight / 3)) : 0;
    const top = `${16 + over}px`;
    if (root.style.paddingTop !== top) root.style.paddingTop = top;
  }

  function describe(m, s) {
    if (m.style === 'loop') {
      const l = m.loop;
      return `Loop mix · ${l.totalBars} bars · ${Math.round(l.out.bpm)}→${Math.round(l.in.bpm)} BPM · ${s.D.toFixed(1)} s`;
    }
    // (Automix v2 names its ways: the hand-over and bridge of a pair it can't beatmatch, the drop-in, muffle and glide)
    if (m.style === 'crossfade') return `${m.bridge ? 'Beatless bridge' : m.handoff ? 'Hand-over' : 'Fade'} · ${s.D.toFixed(1)} s${m.reason ? ' · ' + m.reason : ''}`;
    const bpm = m.inBpm && Math.round(m.inBpm) !== Math.round(m.bpm) ? `${Math.round(m.outBpm || m.bpm)}→${Math.round(m.inBpm)} BPM` : `${Math.round(m.bpm)} BPM`;
    const kind = m.style === 'filter' ? 'Filter mix' : m.shape === 'dropin' ? 'Drop-in' : m.shape === 'muffle' ? 'Muffle' : m.shape === 'echo' ? 'Echo out' : m.glide ? 'Glide blend' : 'Blend';
    return `${kind} · ${m.bars} bars · ${bpm} · ${s.D.toFixed(1)} s`;
  }

  // editor.md §11: one row, this song's analysis before the next one's; "Looking for a loop mix…" while the
  // loop search runs; a failure's reason in its place; hidden during a live mix. Shown once, it keeps its room.
  // rule 6: this song's addon copy, after its analysis: fetched, lined up with YouTube's, then the take-over
  function addonStage(id, paused = false) {
    const AP = window.__viviAddonsPage;
    if (!id || !AP?.isOn?.()) return '';
    const a = AP.statusOf(id), play = a?.play?.state;
    const st = a?.stream || {};
    const copy = /^(flac|alac|wav|aiff|pcm)/i.test(st.codec || '') || st.bitDepth > 0 ? 'the lossless copy' : "the addon's copy";
    if (a?.state === 'opening' || play === 'starting' || play === 'fetching') return a?.state === 'ready' || play === 'fetching' ? `Getting ${copy}…` : 'Asking your addons…';
    if (play === 'fitting') return `Lining up ${copy} with YouTube's…`;
    // (paused, the deck can't line up with YouTube's sound, which stands still: it takes over once the song plays)
    if (play === 'playing' && xf()?.addonTakeover?.(id) === 'switching') return paused ? `${copy[0].toUpperCase() + copy.slice(1)} is ready: it takes over when the song plays` : `Switching to ${copy}…`;
    return '';
  }
  function progressRow(s) {
    const P = A()?.progressOf;
    const live = !!s?.live;
    let text = '', pct = null, kind = '';
    if (P && s && !live) {
      const cur = s.curId ?? s.fromId, nxt = s.nextId ?? s.toId;
      for (const [id, who] of [[cur, 'this song'], [nxt, 'the next song']]) {
        if (!id) continue;
        const p = P(id);
        if (p.status === 'pending' || p.status === 'analyzing') { text = `Analysing ${who}: ${p.stage} · ${p.pct}%`; pct = p.pct; break; }
        if (p.status === 'error') { text = `Analysis of ${who} failed: ${p.why}`; kind = 'failed'; break; }
        if (p.status === 'tooLong') { text = `${who === 'this song' ? 'This song' : 'The next song'} is over 15 minutes: not analysed, a plain crossfade`; kind = 'note'; break; }
      }
      if (!text) { const a = addonStage(cur, !!s.paused); if (a) { text = a; kind = a.endsWith('…') ? 'busy' : 'note'; } }
      if (!text && s.loop?.state === 'loading') { text = 'Looking for a loop mix…'; kind = 'busy'; }
    }
    const { prog, progText, progFill } = ui;
    if (text) setIf(prog, 'hidden', false);
    setIf(prog.style, 'visibility', text ? 'visible' : 'hidden');
    setIf(progText, 'textContent', text);
    setIf(prog.dataset, 'kind', kind);
    setIf(progFill.style, 'width', pct == null ? '' : pct + '%');
  }

  // ───────── mix files (spec/automix/mix-file.md) ─────────
  function fileSay(text) { if (ui) ui.fileNote.textContent = text; }
  // the last imported file's songs (rule 7: "Play these mixes"), kept while the page is open
  let lastImport = null;   // { ids, n }
  let queuing = false;     // a queue request on its way (Play these mixes)
  async function playImported() {
    if (!lastImport?.ids.length || queuing) return;
    queuing = true;
    fileSay('Queuing…');
    const r = await xf().queueSongs(lastImport.ids);
    queuing = false;
    fileSay(r.ok ? `Playing ${lastImport.n === 1 ? 'the mix' : 'the ' + lastImport.n + ' mixes'}: ${lastImport.ids.length} songs in the queue, in the ${lastImport.playlist ? 'playlist' : "file"}'s order.` : 'Not queued: ' + r.why + '.');
    sig = '';
  }
  async function importFile(f) {
    if (f.size > 5 * 1024 * 1024) { fileSay('Not imported: the file is over 5 MB, not a mix file.'); return; }
    let text;
    try { text = await f.text(); } catch { fileSay('Not imported: the file could not be read.'); return; }
    const r = A().readMixFile(text);
    if (r.refused) { fileSay('Not imported: ' + r.refused + '.'); return; }
    const plan = A().importPlan(r.mixes, xf().pairPicksAll());
    const name = (m) => `${m.from.title || m.from.videoId} → ${m.to.title || m.to.videoId}`;
    // rule 5: a saved edit is replaced only after a confirm that lists what changes
    if (plan.replace.length) {
      const lines = plan.replace.map((m) => `${name(m)}:\n  ${m.changes.join('\n  ')}`);
      const ask = `${plan.replace.length === 1 ? 'One pair already has' : plan.replace.length + ' pairs already have'} an edit. Replace with the file's?\n\n${lines.join('\n\n')}`
        + (plan.add.length ? `\n\n(${plan.add.length} new pair${plan.add.length === 1 ? '' : 's'} are added either way.)` : '');
      if (!window.confirm(ask)) plan.replace.length = 0;
    }
    const on = xf()?.overview?.();
    if (on?.pairKey && plan.replace.some((m) => m.key === on.pairKey)) undoWhole(on);
    const r2 = xf().importPairPicks([...plan.add, ...plan.replace]);
    const wrote = await r2.done;
    if (wrote && !wrote.ok) { fileSay(`Not saved (${wrote.why}): reload the page and import again.`); return; }
    const parts = [];
    parts.push(`Imported ${r2.saved.length} mix${r2.saved.length === 1 ? '' : 'es'}`);
    if (plan.same.length) parts.push(`${plan.same.length} already saved as they are`);
    const kept = r.mixes.length - plan.add.length - plan.replace.length - plan.same.length;
    if (kept > 0) parts.push(`${kept} kept as saved`);
    for (const x of r.skipped) parts.push(`mix ${x.n} skipped: ${x.why}`);
    for (const x of r.notes || []) parts.push(x);   // (a Spotify export: what didn't carry over)
    r.mixes.forEach((m) => {
      const why = A().foldNote(m.override, A().editorGrid?.(A().get(m.from.videoId), 'out')?.bpm);
      if (why && r2.saved.includes(m.key)) parts.push(`${m.from.title || m.from.videoId}: ${why}`);
    });
    // a Spotify export queues its playlist in order, songs in no mix too (spotify-mixes.md rule 8)
    const ids = r.queue || A().mixQueue(r.mixes);
    lastImport = ids.length ? { ids, n: r.mixes.length, playlist: !!r.queue } : lastImport;
    fileSay(parts.join(' · ') + '.' + (ids.length ? ' Play these mixes queues them.' : ''));
    sig = '';
  }
  async function exportMixes(onlyThis) {
    const s = xf()?.overview?.();
    const picks = xf().pairPicksAll();
    const keys = onlyThis ? (s?.pairKey && picks[s.pairKey] ? [s.pairKey] : []) : Object.keys(picks);
    if (!keys.length) { fileSay(onlyThis ? 'These two songs have no edit to export.' : 'No edited pairs to export.'); return; }
    const song = async (id) => {
      let meta = null;
      try { meta = await Promise.race([A().meta?.(id), new Promise((res) => setTimeout(res, 3000))]); } catch { meta = null; }
      return { videoId: id, ...(meta?.song ? { title: meta.song } : {}), ...(meta?.artist ? { artist: meta.artist } : {}) };
    };
    const entries = [];
    for (const k of keys) {
      const [from, to] = k.split('>');
      // the tempo the beats count on (mix-file.md rule 8): as saved, else this app's for A
      const ov = A().migratePick(picks[k]);
      const bpm = ov?.gridBpm || A().editorGrid?.(A().get(from), 'out')?.bpm;
      entries.push({ from: await song(from), to: await song(to), override: A().exportOverride(ov, bpm) });
    }
    const file = A().writeMixFile(entries);
    if (!file.mixes.length) { fileSay('Nothing to export: no valid edit.'); return; }
    const slug = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '').slice(0, 24) || 'song';
    const one = file.mixes.length === 1 ? file.mixes[0] : null;
    const fname = (one ? `${slug(one.from.title || one.from.videoId)}-${slug(one.to.title || one.to.videoId)}` : `mixes-${new Date().toISOString().slice(0, 10)}`) + '.json';
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2) + '\n'], { type: 'application/json' }));
    const a = el('a');
    a.href = url;
    a.download = fname;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    fileSay(`Exported ${file.mixes.length} mix${file.mixes.length === 1 ? '' : 'es'} as ${fname}.`);
  }

  function render() {
    let s = xf()?.overview?.();
    progressRow(s);
    setIf(ui.playMixes, 'disabled', !lastImport?.ids.length || queuing);   // (with or without a mix on screen)
    if (!s || s.why) {
      setIf(ui.sub, 'textContent', s?.why || 'Automix is not running');
      setIf(ui.msg, 'textContent', s?.why || '');
      setIf(ui.msg, 'hidden', false);
      setIf(ui.canvas, 'hidden', true);
      if (songsSig) { ui.songOut.replaceChildren(); ui.songIn.replaceChildren(); }
      setIf(ui.play, 'hidden', true); setIf(ui.pill, 'hidden', true);
      songsSig = '';
      // (No transition: the presets stay, to pick another)
      // an edit for these two songs, with no mix to show: Reset can still clear it
      setControls(s?.noTransition ? s : null, !!s?.pick);
      setIf(ui.clock, 'textContent', '');
      return;
    }
    setIf(ui.msg, 'hidden', true);
    setIf(ui.canvas, 'hidden', false);
    setIf(ui.sub, 'textContent', describe(s.mix, s));
    // while a song is dragged, it is drawn where it would mix
    if (drag?.sec != null) s = { ...s, mix: { ...s.mix, [drag.side === 'out' ? 'mixOutTrackTime' : 'mixInTrackTime']: drag.sec,
      // (a build-up's roll moves with its song, as the drag will save it)
      ...(drag.side === 'out' && A().isRoll(s.mix.cuesOut) ? { cuesOut: s.mix.cuesOut.map((q) => [q[0], q[1] + drag.sec - drag.base, q[2]]) } : {}) } };
    // the cards again once an analysis lands (their BPM and key)
    const ss = s.pairKey + '|' + [s.fromId, s.toId].map((id) => (id && A()?.get(id)?.bpm ? 1 : 0)).join('');
    if (songsSig !== ss) { songsSig = ss; drawSongs(s); }
    if (pendingDraw && (pendingDraw.pair !== s.pairKey || !s.editable)) pendingDraw = null;
    else if (pendingDraw && s.mix.style !== 'loop' && s.mix.preset === 'custom') { const l = pendingDraw.lane; pendingDraw = null; startDraw(l); return; }   // (the next frame shows the saved drawing)
    setControls(s);
    draw(s);
    askWaveAgain(s.fromId);
    // the outro copy Preview waits for, asked for now (once per song), so the press jumps at once
    if (s.editable && s.previewAt > 0) xf().warmPreview?.();
  }

  // (every frame: only what changed is written, or each frame woke the page's observers and its layout)
  const setIf = (node, key, v) => { if (node[key] !== v) node[key] = v; };
  const setAria = (node, name, on) => { if (node.getAttribute(name) !== String(on)) node.setAttribute(name, String(on)); };
  // (keptEdit: no mix to show, but an edit for the pair)
  function setControls(s, keptEdit = false) {
    const { presetRow, custom, laneSel, matchRow, pill, nudgeBtns, winReset, lateIn, lock, reset, badge, note } = ui;
    const ov = A()?.migratePick?.(s?.pick) || {};
    const has = !!s?.pick;
    const preset = ov.preset || 'auto', bm = A()?.beatMatchOf?.(ov) || ov.beatMatch || 'auto';   // (an imported mix: Sync)
    const loopNone = s?.loop?.state === 'none';
    const mark = (b, on) => { b.classList.toggle('vivi-on', on); setAria(b, 'aria-checked', on); };
    for (const b of presetRow.chips) {
      mark(b, b.dataset.v === preset);
      setIf(b, 'disabled', !s?.toId || (b.dataset.v === 'loop' && loopNone));
      setIf(b, 'title', b.dataset.v === 'loop' && loopNone ? `No loop mix for these two: ${s.loop.why}` : '');
      if (b.dataset.v === 'auto') setIf(b, 'textContent', preset === 'auto' ? autoName(s?.mix) : 'Auto');
    }
    // (Auto: "Auto" in every lane, the plan's own curves drawn in the canvas; a first change starts from
    // them, lanesNow, editor.md §7)
    const onAuto = preset === 'auto' && !!s?.mix;
    const lanes = preset === 'loop' || onAuto ? null : preset === 'custom' && ov.lanes ? ov.lanes : A()?.PRESET_LANES?.[preset] || A()?.PRESET_LANES?.smooth || null;
    for (const [k, sel] of Object.entries(laneSel)) {
      setIf(sel, 'disabled', !s?.toId || preset === 'loop' || preset === 'none');
      setIf(sel.options[0], 'hidden', !onAuto);
      // (no Effects or Looping lane: none, editor.md §12 rule 1, §13)
      const v = onAuto ? 'auto' : lanes?.[k] ? (typeof lanes[k] === 'object' ? 'draw' : lanes[k]) : lanes && (k === 'fx' || k === 'looping') ? 'none' : '';
      if (v && sel.value !== v) sel.value = v;
    }
    // the drawing's tools: shown while a lane is drawn; the chips of the drawn lanes' curves
    const drawnLanes = preset === 'custom' && ov.lanes ? Object.keys(ov.lanes).filter((k) => typeof ov.lanes[k] === 'object') : [];
    const canDraw = !!s?.toId && !!s.mix && s.mix.style !== 'loop' && drawnLanes.length > 0;
    if (drawKey && !(canDraw && drawnLanes.includes(CURVES[drawKey].lane))) { drawKey = null; pdrag = null; }
    setIf(ui.drawRow, 'hidden', !canDraw);
    setIf(ui.undoReplace, 'hidden', canDraw || !undo.some((u) => u.pair === s?.pairKey));
    for (const b of ui.curveChips.chips) {
      const key = b.dataset.v;
      setIf(b, 'hidden', !!key && !drawnLanes.includes(CURVES[key].lane));
      mark(b, key === (drawKey || ''));
    }
    if (canDraw) {
      setIf(ui.repUnit, 'textContent', ((drawKey && drawingOf(s, CURVES[drawKey].lane)?.unit) || drawCtx(s).unit) === 'sec' ? 's' : 'beats');
      setIf(ui.repBtn, 'disabled', !drawKey);
      setIf(ui.undoBtn, 'disabled', !undo.some((u) => u.pair === s.pairKey));
      setIf(ui.drawHint, 'textContent', drawKey
        ? `Draw ${CURVES[drawKey].chip.toLowerCase()} with the mouse held down, or click to add a point. Drag a point or the line to move it, double-click or right-click a point to delete it (Shift: no snapping). Done moves the songs again.`
        : 'Pick a line to draw on.');
    }
    custom.classList.toggle('vivi-off', preset === 'loop');
    for (const b of matchRow.chips) { mark(b, b.dataset.v === bm); setIf(b, 'disabled', !s?.toId || preset === 'loop' || preset === 'none'); }
    const isLoop = preset === 'loop' || (preset === 'auto' && s?.mix?.style === 'loop');
    // §14 rule 7: the pill reads the plan's length; its options are §6's
    // (a plan with no bars, a crossfade-style one, shows its seconds; a Loop pick its loop's bars, no "Auto")
    const shown = s?.mix ? (s.mix.style === 'loop' ? s.mix.loop?.totalBars : s.mix.bars) : null;
    const secs = s?.D ? `${s.D.toFixed(1)} s` : '';
    for (const o of pill.options) {
      const v = Number(o.value);
      setIf(o, 'disabled', isLoop && v !== 0);
      if (!v) setIf(o, 'textContent', preset === 'loop' && shown ? `${shown} bars` : shown ? `Auto · ${shown} bars` : secs || 'Auto');
      else setIf(o, 'textContent', v === (ov.bars || 0) && s?.mix && !shown && secs ? secs : `${v} bars`);
    }
    // (a new pair: a field left focused shows its own values too)
    const moved = ui.pair !== (s?.pairKey || '');
    ui.pair = s?.pairKey || '';
    if (moved || document.activeElement !== pill) setIf(pill, 'value', String(ov.bars || 0));
    if (pill.disabled !== (!s?.toId || preset === 'none')) pill.disabled = !s?.toId || preset === 'none';
    setIf(pill, 'title', isLoop ? 'A loop mix sets its own length' : 'Length');
    const winOn = windowEditable(s);
    // (disabled, they say why: a disabled button that said nothing looked broken)
    const winWhy = winOn || !s?.mix ? '' : !s.editable ? 'Mixing now: the window is for the next time these two play'
      : 'A loop mix places its own window: pick another preset (or Custom) to move it';
    for (const b of nudgeBtns) { setIf(b, 'disabled', !winOn); setIf(b, 'title', winWhy || b.dataset.title); }
    setIf(winReset, 'disabled', !winOn || !ov.window);
    setIf(lateIn, 'disabled', !winOn);
    setIf(winReset, 'title', winWhy || winReset.dataset.title);
    setIf(lateIn, 'title', winWhy || lateIn.dataset.title);
    if (moved || document.activeElement !== lateIn) setIf(lateIn, 'value', String(ov.window?.in?.delaySec || 0));
    mark(winReset, !ov.window);
    setIf(lock, 'disabled', !has);
    setAria(lock, 'aria-pressed', !!ov.lock);
    lock.classList.toggle('vivi-on', !!ov.lock);
    setIf(lock, 'textContent', ov.lock ? 'Locked' : 'Lock');
    setIf(reset, 'disabled', !has && !keptEdit);
    setIf(ui.exportPair, 'disabled', !has);
    setIf(badge, 'hidden', !has && !keptEdit);   // any saved override is an edit (a lone lock is never saved: editor.md §1, §2)
    // §14 rule 6: Preview while the mix is far; ■ (pause) while it is near or playing; ▶ resumes a paused player
    const left = s && s.at != null ? -s.at : null;
    const mixing = !!s?.mix && left != null && left <= 0 && -left <= s.D;
    const near = left != null && left > 0 && left < 25;
    // (a loop mix holds the player paused while it is heard: the engine says whether a mix plays)
    const paused = !xf()?.active?.() && !!document.querySelector('video')?.paused;
    // (far from the mix and paused, as while editing, ▶ is still Preview: it jumps and plays; it resumed where the player stood)
    const mode = mixing || near ? (paused ? 'resume' : 'stop') : s?.editable && s.previewAt > 0 && left != null ? 'preview' : '';
    setIf(ui.play, 'hidden', !mode || !s?.toId);
    if (ui.play.dataset.mode !== mode) {
      ui.play.dataset.mode = mode;
      ui.play.textContent = mode === 'stop' ? '■' : '▶';
      ui.play.title = mode === 'stop' ? 'Pause' : mode === 'resume' ? 'Play' : 'Preview: jump to just before the mix and play';
      ui.play.setAttribute('aria-label', ui.play.title);
    }
    const m = s?.mix;
    if (refused?.until < performance.now()) refused = null;
    let n = '';
    if (keptEdit) n = 'These two songs have an edit of their own: Reset to Auto clears it.';
    else if (!s) n = '';
    else if (drag?.pos) {
      const other = drag.side === 'out' ? positionOf(m.mixInTrackTime, gridFor(s, 'in'), false, false) : positionOf(m.mixOutTrackTime, gridFor(s, 'out'), false, false);
      n = (drag.side === 'out' ? readout(s, drag.pos, other) : readout(s, other, drag.pos)) + (drag.limit ? ` · held: ${drag.limit}` : '');
    } else if (refused?.pair === s.pairKey) n = refused.text;
    // after a nudge: where the plan now plays the window, to the millisecond (to a tenth of a second a 10 ms
    // nudge showed no change), its warnings after it (a saved position the planner moves says so)
    else if (nudged === s.pairKey && ov.window) {
      const inn = positionOf(m.mixInTrackTime, gridFor(s, 'in'), false, false);
      n = readout(s, positionOf(m.mixOutTrackTime, gridFor(s, 'out'), false, false), m.inDelaySec ? { ...inn, delaySec: m.inDelaySec } : inn, true) + (m.warnings?.length ? ' · ⚠ ' + m.warnings.join('; ') : '');
    }
    else if (!s.editable) n = 'Mixing now: an edit is for the next time these two play.';
    else if (preset === 'loop' && m.style !== 'loop') n = loopNone ? `No loop mix for these two: ${s.loop.why}` : m.speedOut || m.speedIn ? 'No loop mix at a playlist speed: Auto plays instead.' : 'Preparing the loop mix…';
    else if (m.warnings?.length) n = '⚠ ' + m.warnings.join('; ');
    else if (ov.bars && m.bars && ov.bars !== m.bars && m.style !== 'loop' && m.style !== 'crossfade') n = `${ov.bars} bars asked; ${m.bars} fit here.`;
    else if (ov.window && m.style !== 'loop') n = readout(s, ov.window.out || positionOf(m.mixOutTrackTime, gridFor(s, 'out'), false, false), ov.window.in || positionOf(m.mixInTrackTime, gridFor(s, 'in'), false, false));
    else if (has) n = ov.lock ? 'Locked for these two songs.' : 'Kept for these two songs.';
    else if (m.reason) n = m.reason;
    else if (windowEditable(s)) n = 'Drag a song left or right to move it. It lands on the nearest beat (Shift: exactly where you let go).';
    else if (winWhy) n = winWhy + '.';
    setIf(note, 'textContent', n);
  }

  async function drawSongs(s) {
    const key = songsSig;
    ui.songOut.replaceChildren(); ui.songIn.replaceChildren();
    const card = (id, side) => {
      const c = el('div', 'vivi-amx-ov-song vivi-' + side);
      const img = el('img', 'vivi-amx-ov-cover');
      img.alt = '';
      img.decoding = 'async';
      if (id) img.src = `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`;
      else img.hidden = true;
      const text = el('div', 'vivi-amx-ov-text');
      const t = el('div', 'vivi-amx-ov-name', id ? '…' : 'Nothing queued');
      const ar = el('div', 'vivi-amx-ov-artist', '');
      const tags = el('div', 'vivi-amx-ov-tags');
      text.append(t, ar);
      c.append(img, text, tags);
      return { c, t, ar, tags };
    };
    const a = card(s.fromId, 'out'), b = card(s.toId, 'in');
    ui.songOut.append(a.c); ui.songIn.append(b.c);
    for (const [id, c] of [[s.fromId, a], [s.toId, b]]) {
      if (!id) continue;
      const an = A()?.get(id);
      // editor.md §14 rules 2 and 8: BPM, the Camelot pill (the key's name as its tooltip), the duration
      if (an?.bpm) c.tags.append(el('span', 'vivi-amx-ov-tag', `${Math.round(an.bpm)} BPM`));
      // (rule 8: a key under the confidence keys are shown at gets no pill)
      const cam = an?.keyConfidence == null || an.keyConfidence >= KEY_MIN_CONFIDENCE ? camelotOf(an) : null;
      if (cam) {
        const k = el('span', 'vivi-amx-ov-camelot', cam);
        if (an.keyName) { k.title = an.keyName; k.setAttribute('aria-label', `Key ${cam}, ${an.keyName}`); }
        c.tags.append(k);
      }
      if (an?.durationSec) c.tags.append(el('span', 'vivi-amx-ov-tag', fmt(an.durationSec)));
      A()?.meta?.(id).then((meta) => {
        if (!ui || songsSig !== key) return;
        c.t.textContent = meta?.song || id;
        c.ar.textContent = meta?.artist || '';
      });
      waveOf(id);
    }
  }

  // The static picture (waveforms, window, grid, lanes) is drawn once per
  // plan; each frame only adds the playhead and the chosen curve (drawPoints).
  function draw(s) {
    const cv = ui.canvas, dpr = window.devicePixelRatio || 1;
    const w = Math.max(200, cv.clientWidth), h = Math.max(120, cv.clientHeight);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); sig = ''; }
    const pad = Math.max(4, s.D * 0.24);
    const t0 = -pad, t1 = s.D + pad;
    const m = s.mix;
    const want = [s.pairKey, m.style, m.mixOutTrackTime.toFixed(2), m.mixInTrackTime.toFixed(2), s.D.toFixed(2), m.bars, cv.width, cv.height].join('|');
    // (s.gOut / s.x: the engine's shape of this plan, made once per plan: a replan is a new one)
    const shape = s.x || s.gOut || s.mix;
    if (want !== sig || !staticLayer || shape !== drawnShape) {
      sig = want;
      drawnShape = shape;
      staticLayer = drawStatic(s, w, h, dpr);
    }
    const g = cv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, cv.width, cv.height);
    g.drawImage(staticLayer, 0, 0);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    // playhead, on the mix's clock
    const X = (t) => ((t - t0) / (t1 - t0)) * w;
    let clock = '';
    if (s.at != null) {
      if (s.at < t0) clock = `Mix in ${fmt(-s.at)}`;
      else if (s.at > t1) clock = '';
      else {
        const x = X(s.at);
        g.fillStyle = COLORS.playhead;   // editor.md §14 rule 9
        g.fillRect(x - 1.25, 4, 2.5, h - 8);
        clock = s.at < 0 ? `Mix in ${fmt(-s.at)}` : s.at <= s.D ? `Mixing · ${fmt(s.at)} / ${fmt(s.D)}` : '';
      }
    }
    setIf(ui.clock, 'textContent', s.paused && clock ? clock + ' (paused)' : clock);
    drawPoints(g, s, w, h);
    // editor.md §14 rules 6, 7: the play button and the length pill centred on the window
    const cx = Math.round(Math.min(w - 24, Math.max(24, X(s.D / 2))));
    setIf(ui.play.style, 'left', cx + 'px');
    setIf(ui.play.style, 'top', Math.round(h / 2) + 'px');
    setIf(ui.pill.style, 'left', cx + 'px');
    setIf(ui.pill.style, 'top', (h - 2) + 'px');   // on the window's bottom edge, whatever the canvas' height (rule 7)
    setIf(ui.pill, 'hidden', !s.toId);
  }

  function drawStatic(s, w, h, dpr) {
    const layer = staticLayer || document.createElement('canvas');   // (setting its size clears it)
    layer.width = Math.round(w * dpr); layer.height = Math.round(h * dpr);
    const g = layer.getContext('2d');
    g.scale(dpr, dpr);
    const { X, T, top, laneH } = layout(s.D, w, h);
    const L = lanes(s);
    // editor.md §14 rule 4: the mix window, a lighter rounded box over both songs, its beat grid inside it
    const fx0 = X(0), fx1 = X(s.D);
    g.fillStyle = 'rgba(255,255,255,0.075)';
    roundRect(g, fx0, 2, fx1 - fx0, h - 4, 8);
    g.fill();
    for (const b of beatsOf(s, 0, s.D)) {
      const x = Math.round(X(b.t)) + 0.5;
      g.strokeStyle = `rgba(255,255,255,${b.bar ? 0.06 : 0.03})`;
      g.beginPath(); g.moveTo(x, 2); g.lineTo(x, h - 2); g.stroke();
    }
    // waveforms
    const ids = [s.fromId, s.toId], maps = [L.out, L.in];
    for (let lane = 0; lane < 2; lane++) {
      const id = ids[lane];
      const yMid = top[lane] + laneH / 2, half = laneH / 2 - 2;
      if (!id) continue;
      const wv = waveCache.get(id);
      if (!wv) continue;
      const step = 2;
      for (let x = 0; x < w; x += step) {
        const t = T(x + step / 2);
        const tt = maps[lane](t);
        if (tt == null || tt < 0) continue;
        const i = Math.floor(tt * wv.fr);
        if (i < 0 || i >= wv.mid.length) continue;
        // the loudest moment of the time the column covers, so the shape is a solid envelope as Spotify's (§14 rule 3)
        const tt1 = maps[lane](T(x + step));
        const i1 = tt1 == null ? i : Math.min(wv.mid.length - 1, Math.max(i, Math.ceil(tt1 * wv.fr) - 1));
        const peak = (band) => { let m = 0; for (let j = Math.max(0, i - HOLD); j <= Math.min(wv[band].length - 1, i1 + HOLD); j++) if (wv[band][j] > m) m = wv[band][j]; return m; };
        // dimmed where it is not heard: the playing song after the window, the next song before it
        const P = (lane === 0 ? t > s.D : t < 0) ? DIM : COLORS;
        // Spotify's order, back to front: low, mid (brown, its outer 1 px orange), high
        for (const band of BANDS) {
          const a = peak(band) * half;
          if (a < 0.5) continue;
          if (band === 'mid') {
            g.fillStyle = P.midEdge;
            g.fillRect(x, yMid - a, step, a * 2);
            if (a <= 1) continue;
            g.fillStyle = P.mid;
            g.fillRect(x, yMid - a + 1, step, a * 2 - 2);
          } else {
            g.fillStyle = P[band];
            g.fillRect(x, yMid - a, step, a * 2);
          }
        }
      }
    }
    // faders
    const faders = [L.gOut, L.gIn];
    g.strokeStyle = LANE_COLORS.volume;
    g.lineWidth = 2.5;   // editor.md §14 rule 5
    for (let lane = 0; lane < 2; lane++) {
      const y0 = top[lane] + laneH - 1, span = laneH - 4;
      g.beginPath();
      // (inside the window only, as every lane: §14 rule 5)
      for (let x = Math.max(0, Math.floor(fx0)); x <= Math.min(w, Math.ceil(fx1)); x += 2) {
        const y = y0 - faders[lane](T(x)) * span;
        if (x <= fx0 + 1) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    }
    g.lineWidth = 1;
    // the plan's EQ (bass, then highs; 0 dB at the top of the lane, -18 dB at its bottom, the bass on its
    // knob's scale: out at the bottom, a boost drawn at the top) and its
    // filters (log Hz: 20 Hz at the bottom, 20 kHz at the top, as the opening of each song's filter)
    const c = s.mix.curves;
    if (c && s.mix.style !== 'loop') {
      const at = xf().curveAt;
      const lane = (pts, k, color, geo, toY) => {
        if (!pts?.length) return;
        const y0 = top[k] + 2, span = laneH - 6;
        g.strokeStyle = color;
        g.lineWidth = 2.5;   // editor.md §14 rule 5
        g.beginPath();
        for (let x = Math.max(0, Math.floor(fx0)); x <= Math.min(w, Math.ceil(fx1)); x += 2) {
          const y = y0 + (1 - toY(at(pts, T(x), geo))) * span;
          if (x <= fx0 + 1) g.moveTo(x, y); else g.lineTo(x, y);
        }
        g.stroke();
      };
      const db = (v) => 1 - Math.min(1, Math.max(0, v / -18));
      const hzLp = (v) => Math.log(Math.max(20, v) / 20) / Math.log(1000);
      const hzHp = (v) => 1 - Math.log(Math.max(20, v) / 20) / Math.log(1000);
      for (const [k, side] of [[0, c.out], [1, c.in]]) {
        lane(side.bassDb, k, LANE_COLORS.eq, false, (v) => Math.min(1, 2 * A().yOfBassDb(v)));
        lane(side.highDb, k, LANE_COLORS.eq + 'aa', false, db);
        lane(side.lowpassHz, k, LANE_COLORS.effect, true, hzLp);
        lane(side.highpassHz, k, LANE_COLORS.effect + 'aa', true, hzHp);
        // editor.md §12: the mid band as the other EQ curves; noise and the sends 0 at the bottom, 1 at the top
        lane(side.midDb, k, LANE_COLORS.eq + '77', false, db);
        lane(side.noise, k, LANE_COLORS.effect + 'aa', false, (v) => v);
        lane(side.echoSend, k, LANE_COLORS.fx, false, (v) => v);
        lane(side.reverbSend, k, LANE_COLORS.fx + 'bb', false, (v) => v);
        lane(side.delaySend, k, LANE_COLORS.fx + '88', false, (v) => v);
      }
    }
    // (no border on the window: §14 rule 4)
    return layer;
  }
  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }
  // ───────── ways in ─────────
  // A button in the player bar (while Automix is on), and the Automix toast.
  const toggle = () => { try { if (ui) hide(); else open(); } catch (err) { console.warn('[ViVi automix overview] could not open:', err?.stack || err); } };
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || !e.target.closest?.('#vivi-automix-toast')) return;
    e.preventDefault();
    e.stopPropagation();
    toggle();
  }, true);

  const BTN_ID = 'vivi-amx-ov-open';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function makeButton() {
    const b = el('button', 'vivi-amx-ov-open');
    b.id = BTN_ID;
    b.type = 'button';
    b.setAttribute('aria-label', 'Automix overview');
    b.setAttribute('aria-haspopup', 'dialog');
    // two lines crossing: one song out, the next in
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ['M3 7h3.5c4 0 7 10 11 10H21', 'M3 17h3.5c4 0 7-10 11-10H21']) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    b.append(svg);
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggle(); });
    return b;
  }
  // YT Music redraws the player bar now and then: the button is put back each check.
  let warned = '', btn = null;   // (btn: this copy's own button)
  function syncButton() {
    const host = document.querySelector('ytmusic-player-bar .right-controls-buttons');
    if (!host) return;
    let s = null;
    try { s = xf()?.overview?.() || null; } catch (err) {
      if (warned !== String(err)) { warned = String(err); console.warn('[ViVi automix overview] no view of the mix:', err?.stack || err); }
    }
    const on = !!window.__viviAutomix?.isEnabled?.();
    let b = document.getElementById(BTN_ID);
    // A button from before an update of the add-on: Firefox unloads the old scripts, its click handler with
    // them, but the button stays in the page and did nothing when clicked. Ours replaces it.
    if (b && b !== btn) { b.remove(); b = null; }
    if (!on) { if (b) b.hidden = true; return; }
    if (!b) b = btn || (btn = makeButton());
    // between the volume control (left) and Repeat (right)
    const kids = [...host.children];
    const at = kids.find((c) => c.matches('.repeat')) || kids.find((c) => c.matches('.volume'))?.nextElementSibling;
    if (b.parentElement !== host || (at ? b.nextElementSibling !== at : b !== host.firstElementChild)) {
      if (at) host.insertBefore(b, at); else host.prepend(b);
    }
    b.hidden = false;
    const state = !s || s.why ? 'idle' : s.editable ? 'planned' : 'mixing';
    if (b.dataset.state !== state) b.dataset.state = state;
    const title = s?.why ? `Automix: ${s.why}` : state === 'mixing' ? 'Automix: mixing now' : 'Automix: see the next mix';
    if (b.title !== title) b.title = title;
  }
  setInterval(syncButton, 1000);

  // crossfade.js hands over the next song it decoded for its deck (YouTube's copy, the whole song), so its
  // waveform is ready before the overview opens and the song isn't decoded a second time.
  const primeWave = (id, buf) => {
    if (!id || !buf || (waves.has(id) && !waveCache.get(id)?.coarse)) return;
    waves.delete(id);   // (a coarse one gives way)
    waveOf(id, buf);
  };
  window.__viviAutomixOverview = { open, hide, primeWave };
})();
