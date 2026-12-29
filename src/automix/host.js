/* VIVIMUSIC WEB — automix/host.js  (hidden extension iframe inside YouTube Music)
 *
 * A content script cannot start a Worker from an extension URL in Firefox
 * (the worker would belong to music.youtube.com and be refused), so the
 * analysis worker lives here, in an extension-origin frame. In Firefox the
 * frame shares YouTube Music's main thread: long work goes to a worker.
 *
 * For a whole song this frame does the whole job itself
 * (decode at 44.1 kHz, mono mix, the Beat This! windows at 22.05 kHz, the
 * vocal mask) and keeps every
 * result in IndexedDB under its video id: a song is
 * analysed once, whatever browser session it comes back in.
 */
(() => {
  'use strict';
  const PARENT_ORIGIN = 'https://music.youtube.com';
  const ANALYSIS_SR = 44100;          // RhythmExtractor2013 assumes 44.1 kHz
  const BEAT_SR = 22050;              // Beat This! input
  const BEAT_WINDOW_SEC = 59;         // two model chunks: the opening and the end
  const VOCAL_WINDOW_SEC = (958 * 1024) / 44100;   // one window of the vocal mask, ~22.2 s
  // The worker's version (8), plus ours: a change to either redoes the cache.
  // (v2, 2026-12-08: a beat window kept, analysis-cases.md "A beat window kept"; a v1 analysis is kept
  // unless a beat window of it came out empty, which v2 may fill)
  const ANALYSIS_VERSION = '8.v2';
  // Analyses saved before 2026-12-23 have letters before the number; they count as the same version.
  const versionOf = (a) => String(a?.analysisVersion || '').replace(/^[a-z]+(?=8\.)/, '');
  const keptV1 = (a) => versionOf(a) === '8.v1' && !!a.headBeats && (a.durationSec <= BEAT_WINDOW_SEC || !!a.tailBeats);
  // An analysis whose grids, beats, key and vocals came from Apple (apple-analysis.md rule 6)
  // (+apple2: a field Apple doesn't give keeps ours, §5.8; +apple3, 2026-12-09: a weak grid is the first
  // 59 s' or none, §5.1; an +apple2 analysis is kept unless a grid of it is under 0.6)
  const APPLE_VERSION = '8.v1+apple3';
  const keptApple2 = (a) => versionOf(a) === '8.v1+apple2' && (a.gridConfidence ?? 0) >= 0.6 && (!a.tailGrid || (a.tailGrid.gridConfidence ?? 0) >= 0.6);
  // The model that made an analysis's vocal curves (analysis-cases.md "The singing model" rule 8). Curves of
  // an earlier one are redone from the song's audio, and nothing else of its analysis; Apple's (10 values a second) stay.
  const VOCAL_MODEL = 'fireredvad';
  // (none at all, where the song has windows to read: the model didn't run that time)
  const oldVocals = (a) => !!a && a.vocalModel !== VOCAL_MODEL && (a.vocals?.length ? a.vocals.some((w) => w.fps > 20) : vocalStartsOf(a.durationSec).length > 0);
  const AppleA = globalThis.__viviAppleAnalysis;
  let fitWorker = null;

  const reply = (msg, transfer) => parent.postMessage({ ch: 'vivi-automix', ...msg }, PARENT_ORIGIN, transfer || []);

  // A worker made for its first job and ended IDLE_MS after its last one. Its memory never shrinks (about
  // 600 MB once the beat model ran), but the models load again in a new one: so it stays between two songs
  // in a row, and goes when nothing new is played. One that fails to load or dies fails the jobs it holds,
  // and the next job makes a new one.
  const IDLE_MS = 6 * 60 * 1000;
  function jobWorker(make, idOf) {
    let worker = null, idle = 0;
    const jobs = new Map();   // id -> { resolve, reject }
    function end(why) {
      worker?.terminate();
      worker = null;
      for (const job of jobs.values()) job.reject(new Error(why));
      jobs.clear();
    }
    return async (id, msg, transfer) => {
      clearTimeout(idle);
      try {
        if (!worker) {
          const w = make();
          w.onmessage = (e) => { if (worker === w) jobs.get(idOf(e.data))?.resolve(e.data); };
          w.onerror = (e) => { if (worker === w) end(String(e?.message || 'worker error')); };
          w.onmessageerror = () => { if (worker === w) end('a message of the worker could not be read'); };
          worker = w;
        }
        return await new Promise((resolve, reject) => { jobs.set(id, { resolve, reject }); worker.postMessage(msg, transfer); });
      } finally {
        jobs.delete(id);
        clearTimeout(idle);
        if (worker && !jobs.size) idle = setTimeout(() => end('idle'), IDLE_MS);
      }
    };
  }
  const analysisJob = jobWorker(() => {
    const w = new Worker(chrome.runtime.getURL('src/vendor/automix/analysis.worker.js'), { type: 'module' });
    w.postMessage({
      type: 'init',
      wasmUrl: chrome.runtime.getURL('src/vendor/automix/ort-wasm-simd-threaded.wasm'),
      modelUrl: chrome.runtime.getURL('src/vendor/automix/beat_this_final0_q8.onnx'),
      vocalModelUrl: chrome.runtime.getURL('src/vendor/automix/fireredvad_aed.onnx'),
    });
    return w;
  }, (m) => m?.fileKey);
  const evidenceJob = jobWorker(() => new Worker(chrome.runtime.getURL('src/automix/evidence.worker.js')), (m) => m?.id);

  // ───────── cache ─────────
  let dbp = null;
  function db() {
    dbp ??= new Promise((resolve) => {
      try {
        const open = indexedDB.open('vivi-automix', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('analysis', { keyPath: 'fileKey' });
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => resolve(null);   // private window: no cache, analysis still works
      } catch { resolve(null); }
    });
    return dbp;
  }
  async function getCached(id) {
    const d = await db();
    if (!d) return null;
    return new Promise((resolve) => {
      try {
        const r = d.transaction('analysis').objectStore('analysis').get(id);
        r.onsuccess = () => resolve(r.result && (versionOf(r.result) === ANALYSIS_VERSION || versionOf(r.result) === APPLE_VERSION || keptV1(r.result) || keptApple2(r.result)) ? r.result : null);
        r.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  async function putCached(a) {
    const d = await db();
    if (!d) return;
    try { d.transaction('analysis', 'readwrite').objectStore('analysis').put(a); } catch { /* full or gone: no cache */ }
  }

  // The popup's "Clear" for saved analyses.
  try {
    chrome.storage.onChanged.addListener(async (ch, area) => {
      if (area !== 'local' || !ch.automixCacheClearedAt?.newValue) return;
      const d = await db();
      if (!d) return;
      try { d.transaction('analysis', 'readwrite').objectStore('analysis').clear(); } catch { /* gone */ }
    });
  } catch { /* no storage API here */ }

  // Where the music ends: RMS
  // in 0.25 s windows; a trailing run under the silence level of 0.35 s or
  // more ends it where that run starts; otherwise it is the end of the last
  // 1.5 s block that is still mostly playing. Used by Automix version 2, so
  // a blend isn't laid over a song's trailing silence. null: unmeasurable.
  function contentEnd(mono, sr) {
    const win = Math.round(0.25 * sr);
    const n = Math.floor(mono.length / win);
    if (n < 12) return null;
    const env = new Float32Array(n);
    for (let w = 0; w < n; w++) {
      let ss = 0, c = 0;
      for (let i = w * win, e = i + win; i < e; i += 4) { ss += mono[i] * mono[i]; c++; }
      env[w] = Math.sqrt(ss / c);
    }
    const sorted = Float32Array.from(env).sort();
    const ref = sorted[Math.floor(n * 0.85)], noise = sorted[Math.floor(n * 0.05)];
    if (!(ref > 0)) return null;
    const thr = Math.max(0.0025, Math.min(noise * 2.6, ref * 0.28), ref * 0.1);
    const silence = Math.max(0.0015, Math.min(thr * 0.25, ref * 0.04));
    let w = n;
    while (w > 0 && env[w - 1] < silence) w--;
    if ((n - w) * 0.25 >= 0.35) return w * 0.25;
    for (let b = n - 6; b >= 0; b--) {
      let on = 0, sum = 0;
      for (let k = b; k < b + 6; k++) { if (env[k] >= thr) on++; sum += env[k]; }
      if (on >= 3 && sum / 6 >= 0.85 * thr) return (b + 6) * 0.25;
    }
    return null;
  }

  // A job on a decoded song for evidence.worker.js. The song's channels go with it.
  async function evidence(fileKey, request) {
    const res = await evidenceJob(fileKey, { id: fileKey, ...request }, request.channels.map((c) => c.buffer));
    if (!res.ok) throw new Error(res.error || 'analysis failed');
    return res.result;
  }
  // The song decoded: its length and its channels (none when it is over maxSec). In a function of its own,
  // so nothing holds the decoded buffer while the models run.
  async function decode(bytes, sampleRate, numberOfChannels, maxSec = Infinity) {
    const buffer = await new OfflineAudioContext({ numberOfChannels, length: 1, sampleRate }).decodeAudioData(bytes);
    const durationSec = buffer.duration;
    if (durationSec > maxSec) return { durationSec, channels: null };
    return { durationSec, channels: Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch)) };
  }
  // A job for the analysis worker, answered with its result. `samples` goes with it.
  async function runWorker(fileKey, request, transfer = []) {
    const res = await analysisJob(fileKey, { fileKey, sampleRate: ANALYSIS_SR, ...request }, [request.samples.buffer, ...transfer]);
    if (res.type !== 'result' || !res.result) throw new Error(res.message || 'analysis failed');
    return res.result;
  }
  // Where the vocal mask is read: the opening the incoming loop is looked for in (two windows) and the end
  // the outgoing one is (up to three).
  function vocalStartsOf(durationSec) {
    const starts = [0, VOCAL_WINDOW_SEC].filter((s) => s + VOCAL_WINDOW_SEC <= durationSec);
    for (let k = 1; k <= 3; k++) {
      const s = durationSec - k * VOCAL_WINDOW_SEC;
      if (s >= 2 * VOCAL_WINDOW_SEC) starts.push(s);
    }
    return starts;
  }
  // A saved analysis whose vocal curves an earlier model made: those again, from its bytes, saved with it.
  async function redoVocals(id, fileKey, bytes) {
    const { durationSec, channels } = await decode(bytes, ANALYSIS_SR, 2);
    const vocalStarts = vocalStartsOf(durationSec);
    const { mono } = await evidence(fileKey, { op: 'mono', channels, sr: ANALYSIS_SR });
    const { vocals } = await runWorker(fileKey, { samples: mono, vocalStarts, vocalsOnly: true });
    if (vocals.length < vocalStarts.length) throw new Error('no vocal curves');
    const saved = await getCached(id);
    if (saved) await putCached({ ...saved, vocals, vocalModel: VOCAL_MODEL });
    return { vocals, vocalModel: VOCAL_MODEL };
  }

  const ANALYSIS_MAX_SEC = 900;
  // One song, from the song's compressed bytes.
  // apple: { id, durationSec, attrs } from bg-apple-analysis.js, or null (the models only)
  async function analyzeSong(id, fileKey, bytes, musicVideo, apple) {
    const { durationSec, channels } = await decode(bytes.slice(0), ANALYSIS_SR, 2, ANALYSIS_MAX_SEC);
    // over 15 minutes: not analysed, and not saved (automix.js ANALYSIS_MAX_SEC; versions.md "Analysis length")
    if (!channels) return { tooLong: true, durationSec };
    reply({ type: 'progress', fileKey, stage: 'lowEnd' });   // the page's progress row (editor.md §11)
    const { mono, low } = await evidence(fileKey, { op: 'mono', channels, sr: ANALYSIS_SR, low: true });
    const contentEndSec = contentEnd(mono, ANALYSIS_SR);   // (before mono goes to the worker)
    // Beat This! wants mono at 22,050 Hz: the browser's resampler, not decimation.
    const { channels: channels22 } = await decode(bytes, BEAT_SR, 1);
    const cuts = [{ offsetSec: 0, window: [0, Math.round(Math.min(durationSec, BEAT_WINDOW_SEC) * BEAT_SR)] }];
    if (durationSec > BEAT_WINDOW_SEC) {
      const from = durationSec - BEAT_WINDOW_SEC;
      cuts.push({ offsetSec: from, window: [Math.round(from * BEAT_SR)] });
      // the 59 s before the end window, run only when the end window has no beats (a beatless outro):
      // the end grid then comes from the last music with a beat (analysis-cases.md "A beat window kept")
      if (from >= BEAT_WINDOW_SEC) cuts.push({ offsetSec: from - BEAT_WINDOW_SEC, window: [Math.round((from - BEAT_WINDOW_SEC) * BEAT_SR), Math.round(from * BEAT_SR)] });
    }
    const vocalStarts = vocalStartsOf(durationSec);
    // Apple's analysis in place of both models when its times sit on our copy (apple-analysis.md rules 3-5)
    const { pcm, appleWhy, fromApple } = await evidence(fileKey, {
      op: 'beats', channels: channels22, sr: BEAT_SR, windows: cuts.map((c) => c.window), durationSec,
      apple: AppleA ? apple : null, vocalWindows: vocalStarts.map((s) => ({ startSec: s, lengthSec: VOCAL_WINDOW_SEC })),
    });
    // §5.8: our models still run for what Apple gives none of
    const need = fromApple ? AppleA.missing(fromApple, durationSec) : { beats: true, vocals: true };
    const beatWindows = need.beats ? cuts.map((c, i) => ({ offsetSec: c.offsetSec, pcm: pcm[i] })) : [];

    reply({ type: 'progress', fileKey, stage: 'models' });
    const { noBeatModel, ...ours } = await runWorker(fileKey, { samples: mono, beatWindows, vocalStarts: need.vocals ? vocalStarts : [], haveTail: fromApple?.tailGrid != null, haveKey: fromApple?.keyName != null }, beatWindows.map((w) => w.pcm.buffer));
    const analysis = { fileKey: id, durationSec, contentEndSec, ...low, ...(fromApple ? AppleA.merge(ours, fromApple) : ours), ...(need.vocals && ours.vocals.length === vocalStarts.length ? { vocalModel: VOCAL_MODEL } : {}), musicVideo: !!musicVideo, analysisVersion: fromApple ? APPLE_VERSION : ANALYSIS_VERSION };
    reply({ type: 'progress', fileKey, stage: 'saving' });
    // (the beat model didn't load or failed: used now, and analysed again next time instead of kept without its beats)
    if (!noBeatModel) await putCached(analysis);
    return appleWhy ? { ...analysis, appleWhy } : analysis;   // (appleWhy only for the log, not saved)
  }

  // (after the page's other scripts too: they hear the first message)
  window.addEventListener('load', () => reply({ type: 'ready' }));
  window.addEventListener('message', async (e) => {
    if (e.origin !== PARENT_ORIGIN || !e.data || e.data.ch !== 'vivi-automix') return;
    const d = e.data;
    if (d.type === 'cached') {
      const a = await getCached(d.id);
      reply({ type: 'result', fileKey: d.fileKey, result: a && oldVocals(a) ? { ...a, oldVocals: true } : a });
    } else if (d.type === 'analyzeSong') {
      try {
        reply({ type: 'result', fileKey: d.fileKey, result: await analyzeSong(d.id, d.fileKey, d.bytes, d.musicVideo, d.apple) });
      } catch (err) {
        reply({ type: 'error', fileKey: d.fileKey, message: String(err?.message || err) });
      }
    } else if (d.type === 'vocals') {
      try {
        reply({ type: 'result', fileKey: d.fileKey, result: await redoVocals(d.id, d.fileKey, d.bytes) });
      } catch (err) {
        reply({ type: 'error', fileKey: d.fileKey, message: String(err?.message || err) });
      }
    } else if (d.type === 'contentEnd') {
      // A song saved before contentEndSec or the low-end evidence existed: those, from its bytes, saved with it.
      try {
        const { channels } = await decode(d.bytes, ANALYSIS_SR, 2);
        const { mono, low } = await evidence(d.fileKey, { op: 'mono', channels, sr: ANALYSIS_SR, low: true });
        const measured = { contentEndSec: contentEnd(mono, ANALYSIS_SR), ...low };
        const saved = await getCached(d.id);
        if (saved) await putCached({ ...saved, ...measured });
        reply({ type: 'result', fileKey: d.fileKey, result: measured });
      } catch (err) {
        reply({ type: 'error', fileKey: d.fileKey, message: String(err?.message || err) });
      }
    } else if (d.type === 'addonWork') {
      // the addon copy's fit and level (addons/fit.worker.js), off the page's main thread
      // A worker that fails to load or dies answers every job it holds with an error (the page then
      // fits on its own thread), and the next job starts a new one.
      if (!fitWorker) {
        const w = new Worker(chrome.runtime.getURL('src/addons/fit.worker.js'));
        const jobs = w.jobs = new Set();
        fitWorker = w;
        w.addEventListener('message', (m) => {
          const id = m.data?.id;
          if (!jobs.delete(id)) return;
          reply(m.data.ok ? { type: 'result', fileKey: id, result: m.data.result } : { type: 'error', fileKey: id, message: m.data.error });
        });
        const fail = (why) => () => {
          if (fitWorker === w) fitWorker = null;
          try { w.terminate(); } catch { /* gone */ }
          for (const id of jobs) reply({ type: 'error', fileKey: id, message: why });
          jobs.clear();
        };
        w.addEventListener('error', fail('the fit worker failed'));
        w.addEventListener('messageerror', fail('the fit worker could not read a job'));
      }
      const w = fitWorker;
      w.jobs.add(d.fileKey);
      try { w.postMessage({ id: d.fileKey, ...d.job }, d.transfer || []); } catch (err) {
        w.jobs.delete(d.fileKey);
        reply({ type: 'error', fileKey: d.fileKey, message: String(err?.message || err) });
      }
    }
  });
})();
