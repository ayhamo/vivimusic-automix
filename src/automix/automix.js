/**
 * VIVIMUSIC WEB — automix.js  (content script, isolated world)
 *
 * Automix, built on AutoMix by David Finnegan. AGPL-3.0-only (NOTICES-PLUS.md).
 *
 *   • Analysis: the whole playing song and
 *     the whole next song are downloaded (crossfade-page.js) and analysed one
 *     at a time: essentia over the song at 44.1 kHz for tempo, key, energy,
 *     intro and outro, and the Beat This! model over its first and last 59 s
 *     for the grid it is mixed in on (head) and out on (tail).
 *   • Planning: a phrase-aligned
 *     blend in the outgoing song's outro, the incoming song started on its
 *     pre-full-energy phrase and time-stretched to the outgoing tempo (pitch
 *     kept); a filter mix when the pair can't be beatmatched; AutoMix's plain
 *     12-second crossfade when there is no grid. Times here are song seconds;
 *     crossfade.js puts them on the audio clock and plays them.
 *
 *   • The loop mix, when both songs have
 *     instrumental bars to loop (the vocal mask says where they
 *     are sung); the planning is here, the stretch decks in crossfade.js.
 *
 * The model runs in a Worker inside a hidden extension frame (host.html):
 * Firefox refuses Workers started from a content script with an extension URL.
 */
(() => {
  'use strict';
  if (window.__viviAutomix) return;

  const log = (...a) => console.log('%c[ViVi automix]', 'color:#ff4b8b', ...a);
  const HOST_ORIGIN = new URL(chrome.runtime.getURL('/')).origin;
  const RETRY_FAILED_MS = 60000;      // a failed analysis is asked for again after this long
  const KEEP_RESULTS = 12;

  let enabled = true;
  let barsSetting = 'auto';
  let planRev = 0;        // counts what a plan is made from besides its arguments: a setting, an analysis, a song's lyrics
  let useApple = true;    // apple-analysis.md rule 1: Apple Music's analysis in place of the models
  try {
    chrome.storage.local.get({ automixEnabled: true, automixBars: 'auto', automixAppleAnalysis: true }, (s) => {
      planRev++;
      useApple = s.automixAppleAnalysis !== false;
      enabled = s.automixEnabled !== false;
      barsSetting = s.automixBars === 'auto' ? 'auto' : (Number(s.automixBars) || 8);
    });
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local') return;
      if ('automixEnabled' in ch) enabled = ch.automixEnabled.newValue !== false;
      planRev++;
      if ('automixBars' in ch) barsSetting = ch.automixBars.newValue === 'auto' ? 'auto' : (Number(ch.automixBars.newValue) || 8);
      if ('automixAppleAnalysis' in ch) useApple = ch.automixAppleAnalysis.newValue !== false;
    });
    // settings of the older engine, retired on 2026-12-22: gone from storage
    chrome.storage.local.remove?.(['automixVersion', 'automixKeyAware']);
  } catch { /* extension context gone */ }
  // barsSetting: a number is a fixed limit ("Up to N
  // bars"), which the scheduler treats as a maximum and shortens for weaker
  // grids; 'auto' picks the length per pair (bestSpot below).

  const live = { status: 'idle', bpm: null, conf: null, mix: null, updatedAt: 0 };
  const setStatus = (status, extra = {}) => Object.assign(live, { status, updatedAt: Date.now() }, extra);

  // ───────── analysis host frame ─────────
  let frame = null, frameReady = null;
  const pending = new Map();
  let seq = 0;

  window.addEventListener('message', (e) => {
    if (e.origin !== HOST_ORIGIN || !e.data || e.data.ch !== 'vivi-automix') return;
    if (e.source !== frame?.contentWindow) return;   // (a removed host's last messages)
    const d = e.data;
    if (d.type === 'ready') { frameReady?.resolve(); return; }
    if (d.type === 'progress') { const id = String(d.fileKey || '').split(':')[0]; if (status.get(id) === 'analyzing') stageOf(id, d.stage); return; }
    const p = pending.get(d.fileKey);
    if (!p) return;
    pending.delete(d.fileKey);
    // (copied once into this script's own world: in Firefox a message's data stays the page's, read
    // through a wrapper that costs microseconds a property, and the planner reads the curves every
    // tick; one carve of the vocal mask took 240 ms of the main thread at a song's start, a crackle)
    // (a split tape as it came: its sound only goes to copyToChannel, which reads it without the wrapper)
    if (d.type === 'result') { let r = d.result; if (!p.raw) try { r = structuredClone(r); } catch { /* as it came */ } p.resolve(r); }
    else p.reject(new Error(d.message || 'analysis failed'));
  });

  function ensureFrame() {
    if (frame && frame.isConnected) return frameReady.promise;
    const ready = frameReady = { done: false };
    ready.promise = new Promise((resolve, reject) => {
      ready.resolve = (v) => { ready.done = true; resolve(v); };
      ready.reject = (e) => { ready.done = true; reject(e); };
    });
    const f = frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('src/automix/host.html');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;left:-9999px;top:0';
    (document.body || document.documentElement).appendChild(frame);
    // a host that never said ready is removed, so the next request builds a new one
    setTimeout(() => {
      if (ready.done) return;
      if (frame === f) { f.remove(); frame = null; }
      ready.reject(new Error('analysis host timed out'));
    }, 15000);
    return ready.promise;
  }

  // ───────── the downloaded songs (crossfade-page.js) ─────────
  const byteWaits = new Map();
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.ch !== 'vivi-xfade' || d.dir !== 'out' || d.type !== 'bytes') return;
    const ws = byteWaits.get(d.id);
    if (!ws) return;
    byteWaits.delete(d.id);
    // each asker gets its own copy: the analysis hands its bytes on to the analyzer frame
    ws.forEach((w, i) => {
      if (d.ok && d.bytes) w.resolve({ bytes: i === 0 ? d.bytes : d.bytes.slice(0), musicVideo: !!d.musicVideo });
      else w.reject(new Error(d.why || 'song not downloaded'));
    });
  });
  function songBytes(id) {
    return new Promise((resolve, reject) => {
      // one ask per song at a time; a second asker (the addon deck, the analysis) waits for the same download
      const ws = byteWaits.get(id), w = { resolve, reject };
      if (ws) { ws.push(w); return; }
      byteWaits.set(id, [w]);
      window.postMessage({ ch: 'vivi-xfade', dir: 'in', type: 'bytes', id }, window.location.origin);
      setTimeout(() => {
        const left = byteWaits.get(id);
        if (left?.[0] === w) { byteWaits.delete(id); left.forEach((x) => x.reject(new Error('download timed out'))); }
      }, 120000);
    });
  }

  // ───────── analyzer ─────────
  // Sequential queue: one decoded song in memory at a time.
  const results = new Map();
  const status = new Map();
  const failedAt = new Map();
  // editor.md §11 (the progress row): each analysing song's stage and its fixed % at the stage's start
  // (nothing is counted inside a stage), and a failure's reason, kept until the song is asked again
  const STAGES = { waiting: ['waiting its turn', 0], audio: ['getting the audio', 0], decoding: ['decoding', 5], lowEnd: ['measuring the low end and keys', 15], models: ['finding the beats, the key and the vocals', 25], saving: ['saving', 95] };
  const stage = new Map(), failedWhy = new Map();
  const stageOf = (id, k) => { if (STAGES[k]) stage.set(id, k); };
  function progressOf(id) {
    const s = status.get(id) ?? null;
    if (s === 'pending') return { status: s, stage: STAGES.waiting[0], pct: 0 };
    if (s === 'analyzing') { const k = stage.get(id) || 'audio'; return { status: s, stage: STAGES[k][0], pct: STAGES[k][1] }; }
    if (s === 'error') return { status: s, why: failedWhy.get(id) || 'unknown' };
    return { status: s };
  }
  let queue = [];
  let running = false;

  // Songs over 15 minutes aren't analysed (raised from 8 on 2026-12-01 for extended versions;
  // versions.md "Analysis length"): "too long", a status of its own (not a failure, never retried); they
  // mix as songs without an analysis do. (The whole file is decoded: an hour-long set is about 1 GB.)
  const ANALYSIS_MAX_SEC = 900;
  const APPLE_WAIT_MS = 15000;   // the Apple lookup's longest wait (the download runs alongside)
  function request(id, urgent = false, durationSec = null) {
    if (!id || !enabled) return;
    const known = status.get(id);
    if (known === 'done' || known === 'analyzing' || known === 'tooLong') return;
    if (durationSec > ANALYSIS_MAX_SEC) {
      status.set(id, 'tooLong');
      log(`analysis of ${id}: too long (${Math.round(durationSec)} s, over ${ANALYSIS_MAX_SEC} s), not analysed`);
      return;
    }
    if (known === 'error' && Date.now() - (failedAt.get(id) ?? 0) < RETRY_FAILED_MS) return;
    if (known === 'pending') {
      if (urgent) {
        const at = queue.indexOf(id);
        if (at > 0) queue.unshift(...queue.splice(at, 1));
      }
      return;
    }
    status.set(id, 'pending');
    if (urgent) queue.unshift(id); else queue.push(id);
    void run();
  }

  // an analysis kept in memory for the planner (the KEEP_RESULTS most recent; the playing song's and the next one's always)
  let held = new Set();
  function hold(ids) { if (ids.some((x) => x && !held.has(x))) held = new Set(ids.filter(Boolean)); }
  function keep(id, a) {
    planRev++;
    results.set(id, withBarPhase(a));
    while (results.size > KEEP_RESULTS) {
      const old = [...results.keys()].find((k) => k !== id && !held.has(k));
      if (old === undefined) break;
      results.delete(old);
      status.delete(old);
      peeked.delete(old);
    }
    status.set(id, 'done');
  }

  // A saved analysis is read as soon as its song is wanted, not after the song's download: after the app
  // is opened again the download (needed only to play the mix) took seconds to minutes, and until then the
  // song showed as not analysed and a saved mix planned without its analysis (2026-12-08). Once per song;
  // a song not saved, or saved before the evidence that needs its audio (analyzeOne), waits for its
  // download as before.
  const peeked = new Set();
  async function savedFirst(id) {
    if (!id || !enabled || peeked.has(id) || status.has(id)) return;
    peeked.add(id);
    const a = await askHostWhenReady({ type: 'cached', id }).catch(() => null);
    if (!a || status.get(id) === 'done' || status.get(id) === 'tooLong') return;
    if (a.contentEndSec === undefined || a.loudnessCurve === undefined || a.oldVocals) return;
    if (status.get(id) === 'pending') { const at = queue.indexOf(id); if (at >= 0) queue.splice(at, 1); }
    else if (status.get(id) === 'analyzing') return;   // (its own read is under way)
    keep(id, a);
    log(`analysis of ${id} (saved, read before its download): ${a.bpm?.toFixed(1) ?? '?'} BPM, grid ${a.gridConfidence?.toFixed(2) ?? '?'}`);
  }

  async function run() {
    if (running) return;
    running = true;
    while (queue.length) {
      const id = queue.shift();
      if (status.get(id) !== 'pending') continue;
      status.set(id, 'analyzing');
      stageOf(id, 'audio'); failedWhy.delete(id);
      const started = performance.now();
      try {
        const a = await analyzeOne(id);
        if (a?.tooLong) {
          status.set(id, 'tooLong');
          log(`analysis of ${id}: too long (${Math.round(a.durationSec)} s, over ${ANALYSIS_MAX_SEC} s), not analysed`);
          continue;
        }
        keep(id, a);
        stage.delete(id);
        // (outroStartSec: the analyser's 16-beat energy windows, the song's end when it finds none; logged only,
        // the planner finds its own outro over the music's end: so past the music end it reads as none)
        log(`analysis of ${id}${a.cached ? ' (saved)' : ''}${a.musicVideo ? ' (music video)' : ''}: ${a.bpm?.toFixed(1) ?? '?'} BPM (end ${a.tailGrid?.bpm?.toFixed(1) ?? '?'}), ${a.keyName ?? '?'}, grid ${a.gridConfidence.toFixed(2)} / end ${a.tailGrid?.gridConfidence?.toFixed(2) ?? '-'}, intro ends ${a.introEndSec?.toFixed(1) ?? '-'} s, ${a.outroStartSec != null && a.contentEndSec != null && a.outroStartSec >= a.contentEndSec ? 'no outro before the music ends' : `outro from ${a.outroStartSec?.toFixed(1) ?? '-'} s`}${a.contentEndSec != null ? `, music ends ${a.contentEndSec.toFixed(1)} s` : ''}${a.subBassRatio != null ? `, sub-bass ${a.subBassRatio.toFixed(2)}` : ''}, in${Math.round(performance.now() - started)} ms`);
      } catch (e) {
        log('analysis of', id, 'failed:', e?.message || e);
        failedAt.set(id, Date.now());
        status.set(id, 'error');
        stage.delete(id);
        failedWhy.set(id, String(e?.message || e).slice(0, 120));
      }
    }
    running = false;
  }

  const askHostWhenReady = (msg) => askHost(msg, [], 15000);
  // A message to the analysis frame, answered by fileKey. (The frame is waited for each time: it may
  // have been built again since the last message, and one still loading would lose this one.)
  async function askHost(msg, transfer = [], timeoutMs = 180000) {
    await ensureFrame();
    const fileKey = msg.id + ':' + (++seq);
    return new Promise((resolve, reject) => {
      pending.set(fileKey, { resolve, reject, raw: msg.type === 'split' });
      setTimeout(() => { if (pending.delete(fileKey)) reject(new Error('analysis timed out')); }, timeoutMs);
      frame.contentWindow.postMessage({ ch: 'vivi-automix', ...msg, fileKey }, HOST_ORIGIN, transfer);
    });
  }

  // The frame decodes and analyses (off this page's
  // main thread) and keeps the result; a song it has seen before answers at once.
  async function analyzeOne(id) {
    await ensureFrame();
    const cached = await askHost({ type: 'cached', id }, [], 15000).catch(() => null);
    if (cached) {
      cached.cached = true;
      // A song saved before its music end was measured gets
      // it now (a decode, not a new analysis; saved with it). null: unmeasurable.
      // It gets the planner's evidence too (subBassRatio, bassCurve, chroma, loudnessCurve).
      if (cached.contentEndSec === undefined || cached.loudnessCurve === undefined) {
        try {
          const { bytes } = await songBytes(id);
          const got = await askHost({ type: 'contentEnd', id, bytes }, [bytes], 30000);
          cached.contentEndSec = got?.contentEndSec ?? null;
          cached.subBassRatio = got?.subBassRatio ?? null;
          for (const k of ['bassCurve', 'chroma', 'chromaCurve', 'loudnessCurve']) cached[k] = got?.[k] ?? null;
        } catch { /* not downloaded (yet): the song's length, as before */ }
      }
      // Its vocal curves are an earlier model's (host.js oldVocals): those again, nothing else.
      if (cached.oldVocals) {
        try {
          const { bytes } = await songBytes(id);
          Object.assign(cached, await askHost({ type: 'vocals', id, bytes }, [bytes]));
          log(`analysis of ${id}: its sung parts found again with the new model`);
        } catch (e) { log(`analysis of ${id}: its sung parts stay the old model's for now (${e?.message || e})`); }
        delete cached.oldVocals;
      }
      return cached;
    }
    const applePending = useApple ? appleAnalysisOf(id) : Promise.resolve(null);   // (alongside the download)
    const { bytes, musicVideo } = await songBytes(id);
    const apple = await applePending;
    stageOf(id, 'decoding');
    const result = await askHost({ type: 'analyzeSong', id, bytes, musicVideo, apple }, [bytes]);
    if (!result) throw new Error('analysis failed');
    if (result.appleAnalysis) log(`analysis of ${id}: from Apple Music's analysis (${result.appleAnalysis.id}, ${result.appleAnalysis.why}, offset ${Math.round(result.appleAnalysis.offsetSec * 1000)} ms)`);
    else if (result.appleWhy) log(`analysis of ${id}: Apple Music's analysis not used (${result.appleWhy}): our models`);
    delete result.appleWhy;
    return result;
  }

  // apple-analysis.md rule 2: the song on Apple and its analysis, from the background
  // (bg-apple-analysis.js). null: not found or failed, logged; the models then run (rule 7).
  // forBestMix: only a summary is wanted (best-mix.md rule 3), nothing is analysed; its misses are logged as such
  async function appleAnalysisOf(id, forBestMix = false) {
    const miss = (why) => { log(forBestMix ? `Best Mix: no Apple Music analysis for ${id} (${why})` : `analysis of ${id}: Apple Music's analysis not used (${why}): our models`); return null; };
    try {
      const meta = await songMeta(id);
      if (!meta?.song) return miss('no title to look for');
      const track = { videoId: id, title: meta.song, artist: meta.artist || '', album: meta.album || '', durationSec: Number(meta.duration) || null };
      const r = await Promise.race([
        chrome.runtime.sendMessage({ type: 'VIVI_APPLE_ANALYSIS', track }),
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, why: 'Apple took too long' }), APPLE_WAIT_MS)),
      ]);
      if (!r?.ok) return miss(r?.why || 'no answer');
      return { id: r.id, durationSec: r.durationSec, attrs: r.attrs };
    } catch (e) {
      return miss(e?.message || e);
    }
  }

  // The decoded song for the loop mix: its
  // bytes again from the page, which keeps the last few downloaded songs.
  const audioBytes = (id) => songBytes(id).then((r) => r.bytes);

  // ───────── grid ─────────
  const BEATS_PER_BAR = 4;
  const BEATS_PER_PHRASE = 32;   // 8 bars

  function gridOf(a) {
    if (!a || !a.bpm || !a.beatIntervalSec || a.firstDownbeatSec == null) return null;
    const beatSec = a.beatIntervalSec;
    return { beatSec, barSec: beatSec * BEATS_PER_BAR, phraseSec: beatSec * BEATS_PER_PHRASE, downbeatSec: a.firstDownbeatSec, bpm: a.bpm };
  }
  // Bar phase (analysis-cases.md "The bar"): a grid's bars start where most of the beat model's
  // downbeats fall (each counted at its grid beat's place in the bar, k mod 4 from the first
  // downbeat, when within a quarter beat of it), not at its first downbeat, which is often a lone
  // pickup. A tie keeps the first downbeat's place. Moving it again changes nothing, so a saved
  // analysis is phased on load.
  function votedDownbeat(beatSec, fd, downs) {
    if (!(beatSec > 0) || fd == null || !downs?.length) return fd;
    const votes = [0, 0, 0, 0];
    for (const d of downs) {
      const k = Math.round((d - fd) / beatSec);
      if (Math.abs(fd + k * beatSec - d) <= beatSec / 4) votes[((k % 4) + 4) % 4]++;
    }
    let best = 0;
    for (let p = 1; p < 4; p++) if (votes[p] > votes[best]) best = p;
    return fd + best * beatSec;
  }
  // A weak grid at the strong one's tempo (analysis-cases.md "A weak grid at the other end's tempo"):
  // a window whose own beats gave a grid under REFIT_WEAK, while the song's other window gave one at
  // REFIT_WEAK or more, is fitted again on its own model beats at the other grid's beat length
  // (within 1%, 201 steps, the steadiest by phase coherence). It is kept when the share of its grid
  // beats that have a model beat within REFIT_TOL is REFIT_WEAK or more and higher than its own
  // grid's share; that share is its new grid confidence. Its bars start where the coherent phase
  // falls nearest the window's first downbeat (the bar vote then moves them as usual). The model's
  // own analyses only (Apple's grids are Apple's); a second pass changes nothing.
  const REFIT_WEAK = 0.6, REFIT_TOL = 0.07, REFIT_SPAN = 0.01, REFIT_STEPS = 200;
  // the share of grid beats (over the window's beats) with a model beat within REFIT_TOL, and the
  // median offset of those nearest model beats
  function gridHits(beats, fd, beatSec) {
    const lo = beats[0] - REFIT_TOL, hi = beats[beats.length - 1] + REFIT_TOL, offs = [];
    let j = 0, n = 0;
    for (let k = Math.ceil((lo - fd) / beatSec), t; (t = fd + k * beatSec) <= hi; k++) {
      n++;
      while (j < beats.length && beats[j] < t - REFIT_TOL) j++;
      let best = null;
      for (let i = j; i < beats.length && beats[i] <= t + REFIT_TOL; i++) if (best == null || Math.abs(beats[i] - t) < Math.abs(best)) best = beats[i] - t;
      if (best != null) offs.push(best);
    }
    offs.sort((x, y) => x - y);
    return { share: n ? offs.length / n : 0, offset: offs.length ? offs[offs.length >> 1] : 0 };
  }
  function refitGrid(track, own, otherBeatSec) {
    const beats = track?.beats;
    if (!beats || beats.length < 8 || !(own?.beatIntervalSec > 0) || own.firstDownbeatSec == null || !(otherBeatSec > 0)) return null;
    let best = null;
    for (let k = 0; k <= REFIT_STEPS; k++) {
      const iv = otherBeatSec * (1 - REFIT_SPAN + (2 * REFIT_SPAN * k) / REFIT_STEPS);
      let c = 0, s = 0;
      for (const t of beats) { const ph = (2 * Math.PI * t) / iv; c += Math.cos(ph); s += Math.sin(ph); }
      const R = Math.hypot(c, s) / beats.length;
      if (!best || R > best.R) best = { R, iv, phase: Math.atan2(s, c) };
    }
    const d0 = track.downbeats?.[0] ?? beats[0];
    const off = ((((best.phase / (2 * Math.PI)) % 1) + 1) % 1) * best.iv;
    const fd0 = off + Math.round((d0 - off) / best.iv) * best.iv;
    // (stray beats pull the coherent phase: moved by the median offset of the beats it hits)
    const fd = fd0 + gridHits(beats, fd0, best.iv).offset;
    const share = gridHits(beats, fd, best.iv).share;
    if (share < REFIT_WEAK || share <= gridHits(beats, own.firstDownbeatSec, own.beatIntervalSec).share) return null;
    return { bpm: 60 / best.iv, beatIntervalSec: best.iv, firstDownbeatSec: fd, gridConfidence: share };
  }
  function refitWeakGrid(a) {
    if (a.appleAnalysis || !a.headBeats || !a.tailBeats || !a.tailGrid) return a;
    const head = a.gridConfidence ?? 0, tail = a.tailGrid.gridConfidence ?? 0;
    if (head < REFIT_WEAK && tail >= REFIT_WEAK) {
      const g = refitGrid(a.headBeats, a, a.tailGrid.beatIntervalSec);
      return g ? { ...a, ...g } : a;
    }
    if (tail < REFIT_WEAK && head >= REFIT_WEAK) {
      const g = refitGrid(a.tailBeats, a.tailGrid, a.beatIntervalSec);
      return g ? { ...a, tailGrid: { ...a.tailGrid, ...g } } : a;
    }
    return a;
  }
  function withBarPhase(a0) {
    if (!a0 || a0.tooLong) return a0;
    const a = refitWeakGrid(a0);
    const fd = votedDownbeat(a.beatIntervalSec, a.firstDownbeatSec, a.headBeats?.downbeats);
    const t = a.tailGrid, tfd = t ? votedDownbeat(t.beatIntervalSec, t.firstDownbeatSec, a.tailBeats?.downbeats) : null;
    if (fd === a.firstDownbeatSec && (!t || tfd === t.firstDownbeatSec)) return a;
    return { ...a, firstDownbeatSec: fd, ...(t ? { tailGrid: { ...t, firstDownbeatSec: tfd } } : {}) };
  }
  // The analysis as the outgoing side sees it: its grid fields swapped for the tail grid.
  function asOutgoing(a) {
    if (a.tailGrid === undefined) return a;
    const t = a.tailGrid;
    return t
      ? { ...a, bpm: t.bpm, beatIntervalSec: t.beatIntervalSec, firstDownbeatSec: t.firstDownbeatSec, gridConfidence: t.gridConfidence }
      : { ...a, beatIntervalSec: null, firstDownbeatSec: null, gridConfidence: 0 };
  }
  const phraseAtOrAfter = (g, t) => g.downbeatSec + Math.ceil((t - g.downbeatSec) / g.phraseSec) * g.phraseSec;
  const downbeatAtOrAfter = (g, t) => g.downbeatSec + Math.ceil((t - g.downbeatSec) / g.barSec) * g.barSec;
  const downbeatAtOrBefore = (g, t) => g.downbeatSec + Math.floor((t - g.downbeatSec) / g.barSec) * g.barSec;

  // Where the blend starts. AutoMix ends it where the outro begins,
  // rounded back to a whole phrase, which on a short song left a third of it
  // unplayed. Here, as in Advanced Automix (the exit
  // at the content end, pulled back onto a downbeat; never more than 12 s of
  // music skipped), it plays over the outro and ends on the downbeat a bar
  // before the song does.
  const naturalMixOut = (g, cur, dur) => downbeatAtOrBefore(g, cur.durationSec - g.barSec - dur);

  // The song's energy over [from, to] as a share of its mean (null: no curve).
  function energyShare(a, from, to) {
    const c = a?.energyCurve;
    if (!c?.length || !(a.durationSec > 0) || !(a.energy > 0)) return null;
    const w = a.durationSec / c.length;
    const i0 = Math.max(0, Math.min(c.length - 1, Math.floor(from / w)));
    const i1 = Math.max(i0, Math.min(c.length - 1, Math.floor(Math.max(from, to - 1e-6) / w)));
    let sum = 0;
    for (let i = i0; i <= i1; i++) sum += c[i];
    return sum / (i1 - i0 + 1) / a.energy;
  }

  // A length picked for this pair in the Automix overview; comes before the "Up to N bars" setting
  let pinnedBars = null;
  let planSpeed = null;   // { out, in } while plan() runs with song speeds (spotify-mixes.md rule 10)
  // A filter mix's bars: picked, the setting (Automix's own never over FILTER_MAX_BARS), else 4
  const filterBars = () => pinnedBars || (barsSetting === 'auto' ? 4 : barsSetting);
  // A length picked (editor.md §6 "A length picked is kept", ruled 2026-11-26 [all]): whichever move
  // Automix picks plays at it. In seconds of A: its bars on A's end grid, else on A's own tempo; null
  // with no length picked, or for a song with no tempo at all (then the move keeps its own length).
  const pinnedSec = (a) => {
    if (!pinnedBars) return null;
    const bar = gridOf(a)?.barSec || (a?.beatIntervalSec > 0 ? a.beatIntervalSec * 4 : 0);
    // (A's bars are in its song seconds: at its playlist speed they pass that much faster)
    return bar > 0 ? (pinnedBars * bar) / (planSpeed?.out || 1) : null;
  };

  // ───────── transition planner ─────────
  const MIN_GRID_CONFIDENCE = 0.2;
  const KILL_DB = -12;
  const SHORT_BLEND_KILL_DB = -6;
  const FULL_SWAP_MIN_BARS = 8;
  // Advanced Automix's tempo ramp: a song is
  // brought to a faster tempo one 0.75% step per beat.
  const TEMPO_STEP_PER_BEAT = 0.0075;
  // Sync's glide back after the window, a rate per second (Spotify's, measured 2026-12-08: about 0.5%)
  const SYNC_BACK_PER_SEC = 0.005;
  const FILTER_MAX_BARS = 8;
  const FALLBACK_SEC = 12;
  // the plain crossfade's length: the user's crossfade slider (1-12 s) when the
  // engine passes it (plan's fadeSec), else 12 s (versions.md: Fallbacks)
  let fallbackSec = FALLBACK_SEC;

  function effectiveBlendBars(requested, fromConf, toConf) {
    const conf = Math.min(fromConf, toConf);
    if (conf >= 0.6) return requested;
    if (conf >= 0.45) return Math.min(requested, 8);
    return Math.min(requested, 4);
  }
  // Automix v2: the speed-up a pair needs, however it is split. 12% (the user,
  // 2026-12-01: 8% left too many pairs unmatched): over 4% the glide plays it, each song at x1.0 at its loud end
  const V2_MAX_STRETCH = 0.12;
  const V2_LOOP_MAX_STRETCH = 0.08;   // the loop mix's (planLoopMix)
  const stretchOf = (ratio) => Math.max(ratio, 1 / ratio) - 1;
  // v2: a constant stretch up to 4%; 4-12% only as a glide
  // (both songs' tempo moves together across the blend, each at its own speed at its loud end)
  const V2_MAX_CONSTANT = 0.04;
  // The glide, one step per beat of the blend: the shared tempo moves
  // geometrically from the playing song's (x = 0) to the next one's (x = 1),
  // q = next tempo / playing tempo (folded). Each beat k plays at x = (k + 0.5) / B:
  // the playing song at q^x, the next at q^(x - 1), so both play one beat of
  // their own in the same output time and stay beat-locked. The playing song
  // starts at its own speed, the next ends at its own. Output seconds per beat
  // in `dur`, `at[k]` = where beat k starts (from the blend's start).
  function glideSteps(q, beats, beatOutSec) {
    const outRate = [], inRate = [], dur = [], at = [];
    let t = 0;
    for (let k = 0; k < beats; k++) {
      const x = (k + 0.5) / beats;
      outRate.push(Math.pow(q, x)); inRate.push(Math.pow(q, x - 1));
      at.push(t); dur.push(beatOutSec / outRate[k]); t += dur[k];
    }
    return { outRate, inRate, dur, at, total: t, beatInSec: beatOutSec / q };
  }
  // v2's gates:
  // two 808 styles (subBassRatio apart by this much) are never overlapped;
  const V2_SUB_BASS_VETO = 0.9;
  const subBassContrast = (a, b) => (Number.isFinite(a?.subBassRatio) && Number.isFinite(b?.subBassRatio) ? Math.abs(a.subBassRatio - b.subBassRatio) : null);
  // "beatmatch or do nothing": a pair that can't be beatmatched meets at its natural boundary, with this short fade;
  const V2_SWITCH_SEC = 1.5;
  // the bass swap moves off a line the playing song is singing (voice risk, 0.5 / 0.3).
  const SWAP_SINGING = 0.5, SWAP_CLEAR = 0.3;
  // The fallback ladder: a blend both songs would sing over
  // more than this share of is not played as a blend.
  const V2_CLASH_MAX = 0.3;
  const DROP_IN_BARS = 2;              // a drop-in's overlap (two bars)
  // a drop-in trims the playing song at least this much (versions.md "The mix's ceiling"): B lands at
  // full level over A's first beats, and on a loud entry the sum alone tripped the limiter more than either song
  const DROP_IN_OUT_DB = -1.5;
  const dropInTrim = (t) => (t && t.outDb <= DROP_IN_OUT_DB ? t : { ...(t || { diffDb: null, inDb: 0 }), outDb: DROP_IN_OUT_DB });
  const MUFFLE_LEAD_BEATS = 8, MUFFLE_MIN_LEAD_BEATS = 4, MUFFLE_EXIT_BEATS = 2, MUFFLE_MIN_BODY = 0.3, MUFFLE_MIN_OPENING_SEC = 2;
  const BRIDGE_MIN_SEC = 4, BRIDGE_MAX_SEC = 12, BRIDGE_MAX_SKIP_SEC = 16, BEATLESS = 0.3;
  // Fold half/double time so the stretch stays near 1 (64 vs 128 BPM still beat-locks).
  const foldRate = (raw) => [raw, raw / 2, raw * 2].reduce((best, r) => (Math.abs(r - 1) < Math.abs(best - 1) ? r : best));

  // A song with no analysis: no grid, so the planner takes AutoMix's plain-crossfade fallback.
  const stub = (id, durationSec) => ({
    fileKey: id, durationSec, bpm: null, beatIntervalSec: null, firstDownbeatSec: null, gridConfidence: 0,
    energy: 0.5, energyCurve: [], introEndSec: null, outroStartSec: null, stub: true,
  });

  /**
   * The blend from the playing song into the next, in song seconds.
   *   from, to: analyses (null: not analysed yet; then both are stubs)
   *   durationSec: the playing song's length as the player reports it
   *   pos: where it is now; earliest: the first song time the blend can start
   * Returns { style, mixOutTrackTime, durationSec, mixInTrackTime, rate, bars,
   *   swapDb, barSec, bpm, reason, fallback } (durationSec is output seconds;
   *   the outgoing song always plays at rate 1 here).
   */
  // [pick]: what the Automix overview asked for this pair, { style, bars }
  // (style 'blend', 'filter' or 'crossfade'; either may be null: Auto).
  // (an editor override, editor.md §9, or a pick from before the editor: migratePick)
  // speed: { out, in }, each song's speed in its playlist (spotify-mixes.md rule 10), or null (x1)
  function plan({ fromId, toId, from, to, durationSec, pos, earliest, pick = null, fadeSec = null, speed = null, split = false }) {
    let ov = migratePick(pick);
    // drawn with parts of a song (normalizeSplit): its own drawing while the splitter can be used, else the whole songs'
    if (ov?.split) ov = { ...ov, split: normalizeSplit(ov.split) };
    const layers = split && ov?.split && ov.preset !== 'loop' ? ov.split : null;
    if (ov?.split) ov = withSplit(ov, !!layers);
    const notes = [];
    // a preset no longer offered plays as Automatic, and says so (editor.md §6)
    if (ov?.preset && ov.preset !== 'auto' && !PRESET_NAMES.includes(ov.preset)) {
      notes.push(`the preset "${ov.preset}" is no longer offered: Automatic plays`);
      ov = { ...ov, preset: 'auto' };
    }
    // an imported mix beat-matches as Sync unless its file or the listener said otherwise (beatMatchOf)
    if (ov && ov.preset !== 'loop') {
      const bm = beatMatchOf(ov);
      if (bm === 'auto') { if (ov.beatMatch) { ov = { ...ov }; delete ov.beatMatch; } }
      else if (ov.beatMatch !== bm) ov = { ...ov, beatMatch: bm };
    }
    // beats counted on another app's grid at half or double time: on this one's (mix-file.md rule 4)
    if (ov?.gridBpm) {
      const f = foldOverride(ov, editorGrid(from, 'out')?.bpm);
      if (f.note) notes.push(f.note);
      ov = f.ov;
    }
    // a length picked plays as picked: no cap at a third of either song (editor.md §6, ruled
    // 2026-11-26: only Automix's own choices have rules; the songs' ends still bound it)
    fallbackSec = fadeSec > 0 ? Math.min(FALLBACK_SEC, Math.max(1, Math.round(fadeSec))) : FALLBACK_SEC;
    pinnedBars = (ov?.preset !== 'loop' && (ov?.bars || PRESET_BARS[ov?.preset])) || null;
    const sOut = speed?.out > 0 ? speed.out : 1, sIn = speed?.in > 0 ? speed.in : 1;
    planSpeed = Math.abs(sOut - 1) >= 1e-4 || Math.abs(sIn - 1) >= 1e-4 ? { out: sOut, in: sIn } : null;
    try {
      const warnings = [...notes];
      const p = planFor({ fromId, toId, from, to, durationSec, pos, earliest, pick: ov, warnings });
      // a saved build-up whose window isn't the one played (its mix-out has passed, another tempo or speed): its
      // roll and chops would miss the beat and the drop, so Auto builds the pair again (editor.md §7)
      if (from && to && ov?.preset !== 'loop' && isRoll(ov?.cues?.out) && !rollFits(ov, p)) {
        const { cues: _c, window: _w, lanes: _l, preset: _p, ...rest } = ov;
        const again = plan({ fromId, toId, from, to, durationSec, pos, earliest, pick: Object.keys(rest).length ? rest : null, fadeSec, speed });
        again.warnings = [...(again.warnings || []), "the saved build-up doesn't fit here any more: Auto's mix instead"];
        return again;
      }
      // each song's speed (spotify-mixes.md rule 10): A plays at its own from before the mix (the blend's
      // outRate is it), B at its own, through the mix and after it (set first: the curves' tempo shows them)
      if (planSpeed) {
        p.speedOut = planSpeed.out;
        p.speedIn = planSpeed.in;
        if (p.style !== 'blend') p.rate = planSpeed.in;
      }
      // B's late entry (mix-file.md rule 2): B stays silent that long into the mix, then starts at its
      // mix-in; the curves stay where they are. Only a plain blend or crossfade plays it. Set before the
      // curves: djShape trims A's dip by it (its warnings go last, after the pick's)
      const lateNotes = [];
      const late = ov?.preset !== 'loop' ? ov?.window?.in?.delaySec : null;
      if (late > 0) {
        if (p.fallback || p.handoff || p.bridge || p.shape || p.glide || !['blend', 'crossfade'].includes(p.style)) {
          lateNotes.push(`B's late start (${late} s) isn't played in this kind of mix: B starts with it`);
        } else {
          const most = Math.max(0, p.durationSec - 0.5);
          if (late > most + 1e-6) lateNotes.push(`B's late start of ${late} s is past the mix's end: ${most.toFixed(1)} s`);
          const at = Math.round(Math.min(late, most) * 1e3) / 1e3;
          if (at > 0) p.inDelaySec = at;   // (a mix of half a second or less has no room for it)
        }
      }
      // B's cue jumps (normalizeCues): a plain blend or crossfade plays them on the incoming deck, within the mix
      const cues = ov?.preset !== 'loop' ? ov?.cues?.in : null;
      if (cues?.length) {
        if (p.fallback || p.handoff || p.bridge || p.shape || p.glide || !['blend', 'crossfade'].includes(p.style)) lateNotes.push("B's cue jumps aren't played in this kind of mix: B plays straight on");
        else {
          const inMix = cues.filter((q) => q[0] < p.durationSec - 0.05 && q[0] > (p.inDelaySec || 0));
          if (inMix.length < cues.length) lateNotes.push(`${cues.length - inMix.length} of B's cue jumps lie outside the mix (${p.durationSec.toFixed(1)} s): left out`);
          // (a cue's speed holds until the next one with its own: written out, so each cue says its speed)
          let sp = 0;
          if (inMix.length) p.cuesIn = inMix.map((q, i) => { sp = q[3] || sp; const c = sp ? [q[0], q[1], q[2] || 0, sp] : q; return i === inMix.length - 1 ? noLoop(c) : c; });
        }
      }
      // A's cue jumps: a plain blend or crossfade plays them on the stretch deck, within the mix
      const cuesOut = ov?.preset !== 'loop' ? ov?.cues?.out : null;
      if (cuesOut?.length) {
        if (p.fallback || p.handoff || p.bridge || p.shape || p.glide || !['blend', 'crossfade'].includes(p.style)) lateNotes.push("A's cue jumps aren't played in this kind of mix: A plays straight on");
        else {
          const inMix = cuesOut.filter((q) => q[0] < p.durationSec - 0.05);
          if (inMix.length < cuesOut.length) lateNotes.push(`${cuesOut.length - inMix.length} of A's cue jumps lie outside the mix (${p.durationSec.toFixed(1)} s): left out`);
          if (inMix.length) p.cuesOut = inMix;
          if (isRoll(p.cuesOut)) p.trim = rollTrim(p.trim);
        }
      }
      // parts of the songs (normalizeSplit): a plain blend or crossfade plays them on its stretch decks
      if (layers) {
        if (p.fallback || p.handoff || p.bridge || p.shape || p.glide || !['blend', 'crossfade'].includes(p.style)) lateNotes.push("the songs' parts aren't played in this kind of mix: whole songs play");
        else {
          // (B is back on the whole song before the player takes over at the mix's end)
          const end = { out: p.durationSec + 0.1, in: p.durationSec - 0.5 }, first = { out: 0, in: p.inDelaySec || 0 }, s = {};
          for (const k of ['out', 'in']) {
            const l = (layers[k] || []).filter((x) => x.at >= first[k] && x.at < end[k] - 0.05).map((x) => (x.to <= end[k] ? x : { ...x, to: end[k], ...(x.end == null ? {} : { end: x.gain + ((x.end - x.gain) * (end[k] - x.at)) / (x.to - x.at) }) }));
            if (l.length < (layers[k]?.length || 0)) lateNotes.push(`${layers[k].length - l.length} of ${k === 'out' ? 'A' : 'B'}'s parts lie outside the mix (${p.durationSec.toFixed(1)} s): left out`);
            if (l.length) s[k] = l.map((x) => ({ ...x, to: Math.round(x.to * 1e3) / 1e3 }));
          }
          if (s.out || s.in) { p.split = s; p.fromId = fromId; }
        }
      }
      p.curves = blendCurves(p);
      // a length picked is kept whatever the move (editor.md §6); only a song with no tempo can't take it
      if (ov?.bars && ov.preset !== 'loop' && warnings.length === notes.length && pinnedSec(from) == null && (p.handoff || p.bridge || p.fallback)) {
        warnings.push(`${ov.bars} bars not used: ${p.reason || 'a plain fade here'} (no tempo for this song)`);
      }
      if (ov && ov.preset !== 'loop') {
        // (said, not dropped in silence: a plain fade plays until both songs are analysed)
        const skipped = p.fallback && !(from && to);
        if (skipped && ov.preset && ov.preset !== 'auto') warnings.push('a song not analysed in time: a plain fade instead of the saved mix');
        if (warnings.length) p.warnings = warnings;
        if (ov.window?.in && p.style === 'blend') p.windowIn = true;   // placed by the user: the kick lock leaves it (editor.md §6)
        // a drawing's beats (editor.md §10 rule 4): the mix's beat of A, its glide steps; with no beat match, A's own beat
        // (a saved mix's beats on its file's tempo: the same seconds as its length, overlap)
        // (without beat match A's own beat, in its song seconds, passes faster at A's playlist speed: the mix's beat is
        // that over the speed, as the length is)
        const sOut = planSpeed?.out || 1;
        const draw = p.style !== 'crossfade' && p.barSec > 0 ? { beatSec: p.barSec / 4, glide: p.glide } : { beatSec: ((ov.gridBpm > 0 ? 60 / ov.gridBpm : null) || editorGrid(from, 'out')?.beatSec || 0.5) / sOut, glide: null };
        // (that beat on the plan: the overview places a drawing's points on it, as played; editor.md §10 rule 4)
        if (p.style === 'crossfade' || !(p.barSec > 0)) p.drawBeatSec = draw.beatSec;
        const pc = !skipped && presetCurves(ov, p.durationSec, p.style === 'crossfade' ? null : p.beatSec, draw);
        if (pc) {
          // the preset's gain, shelves and filters; the planner's tempo stays (editor.md §9)
          for (const side of ['out', 'in']) { if (p.curves[side].rate) pc[side].rate = p.curves[side].rate; }
          p.curves = pc;
          p.preset = ov.preset;
          // the Looping lane (editor.md §13): N of A's beats, in A's song seconds
          if (pc.loopBeats) p.loopSec = pc.loopBeats * (p.beatSec > 0 ? p.beatSec : draw.beatSec * sOut);
        }
      }
      // Auto's tools (versions.md "Auto's tools" rule 1): Automix v2's own plain blend, nothing of the editor
      // picked but a length
      const own = !!(from && to) && !forcedBy(ov) && !ov?.family && !ov?.lanes && !(ov?.preset && ov.preset !== 'auto')
        && !(ov?.beatMatch && ov.beatMatch !== 'auto') && !ov?.cues && !p.split && !(late > 0);
      if (own && p.v2 && p.style === 'blend' && !p.shape && !p.fallback && !p.handoff && !p.bridge && !p.unanalysed && !p.preset && !p.cuesIn && !p.inDelaySec) {
        const t = autoTools(p, asOutgoing({ ...from, durationSec }), to);
        if (t) applyTools(p, t);
      }
      // (after the tools: a build-up moves the next song's start)
      const off = beatShift(p, from, to), gap = beatGap(p, from, to);
      if (off) p.beatShift = off;
      if (gap) p.beatGap = gap;
      if (lateNotes.length) p.warnings = [...(p.warnings || []), ...lateNotes];
      return p;
    } finally { pinnedBars = null; planSpeed = null; fallbackSec = FALLBACK_SEC; }
  }
  // An override as saved (editor.md §1, override.schema.json): Auto fields dropped, null when nothing
  // but Auto is left (Auto is the reset). Picking a preset drops a migrated pick's family.
  const nudge = (ms) => (Number.isFinite(ms) ? clamp(Math.round(ms / 10) * 10, -2000, 2000) || 0 : 0);
  // { out, in }: A's and B's speed, 0.5..2 to 0.00001; a 1 left out; null when both are 1
  // B's cue jumps (mix-file.md rule 2, 2026-12-14): where in the mix B's deck jumps to another second of B,
  // as a DJ's hot cue does: [mixSec, songSec] or [mixSec, songSec, loopSec] (that span repeats until the
  // next cue). mixSec on the mix's clock (played seconds from its start), songSec in B's own seconds.
  // Up to 16, in time order, 50 ms apart at least; the last one doesn't loop (B plays on from it).
  // `out`: the same for A (2026-12-22): its last one may loop, to the mix's end, and it may sit at 0 (the mix-out).
  // In `in`, [mixSec, songSec, loopSec or 0, speed] also sets B's speed from there on (0.5-2, key kept), until a
  // later cue with its own; a cue without one keeps the speed B has by then.
  const noLoop = (q) => (q[3] ? [q[0], q[1], 0, q[3]] : q.slice(0, 2));
  function normalizeCues(c) {
    const side = (list, first, lastLoops, speeds) => {
      const r = [];
      for (const x of Array.isArray(list) ? list : []) {
        if (!Array.isArray(x) || !Number.isFinite(x[0]) || !Number.isFinite(x[1]) || x[0] < first || x[0] > 120 || x[1] < 0 || x[1] > 3600) continue;
        const q = [Math.round(x[0] * 1e3) / 1e3, Math.round(x[1] * 1e3) / 1e3];
        if (Number.isFinite(x[2]) && x[2] >= 0.05 && x[2] <= 16) q.push(Math.round(x[2] * 1e3) / 1e3);
        if (speeds && Number.isFinite(x[3]) && x[3] >= 0.5 && x[3] <= 2) q[3] = Math.round(x[3] * 1e4) / 1e4, q[2] ??= 0;
        r.push(q);
      }
      r.sort((a, b) => a[0] - b[0]);
      const out = r.filter((q, i) => i === 0 || q[0] - r[i - 1][0] >= 0.05).slice(0, 16);
      if (out.length && !lastLoops) out[out.length - 1] = noLoop(out[out.length - 1]);
      return out;
    };
    const out = side(c?.out, 0, true), inn = side(c?.in, 0.05, false, true);
    return out.length || inn.length ? { ...(out.length ? { out } : {}), ...(inn.length ? { in: inn } : {}) } : null;
  }
  // Parts of the songs (split.js): { out, in, lanes, bars, window, cues }. Each side a list of layers
  // { part, at, to, sec, loop, gain }: from `at` to `to` in the mix's seconds, that part of the song from its
  // second `sec`, the first `loop` seconds of it again and again. Layers sound together. From a side's first
  // layer on, only its layers are heard; after the last one B is back where it would have been, A is silent.
  // lanes, bars, window and cues, when there are lanes, are the drawing the mix has with them, in place of the
  // override's own, which is for whole songs and plays wherever songs can't be split.
  // (a loop is kept to 0.01 ms: half a millisecond is 12 ms off the beat after 24 repeats)
  // A layer may also have: end, its gain at its end (straight from gain to it); hp and lp, a high- and a
  // low-pass in Hz; low and high, dB added below about 200 Hz and above about 1.2 kHz.
  // Part 'hits' is a drum drawn, not taken from a song: at each time of `hits` (seconds into the layer, and
  // into each `loop` of the mix's seconds when it has one) its tones [Hz, Hz it falls or rises to, seconds that
  // takes, seconds to fade to a third, level] and its noises [from Hz, to Hz, seconds to fade to a third, level].
  const SPLIT_PARTS = ['vocals', 'drums', 'bass', 'other', 'music', 'all', 'hits'];   // music: all but the voice
  const SPLIT_LAYERS = 32;
  // The drawn drums of one side, in seconds of sound to work out and to add up: a file that asks for more
  // (it would hold up the analysis frame) loses the layers past it
  const HIT_MAKE = 400, HIT_ADD = 2000;
  function normalizeSplit(s) {
    if (!s || typeof s !== 'object') return null;
    const r3 = (v) => Math.round(v * 1e3) / 1e3, inside = (v, a, b) => Number.isFinite(v) && v >= a && v <= b;
    const rows = (list, max, ranges) => (Array.isArray(list) ? list : []).filter((x) => Array.isArray(x) && ranges.every(([a, b], i) => inside(x[i], a, b))).slice(0, max).map((x) => ranges.map((_, i) => r3(x[i])));
    const drum = (l) => {
      const times = (Array.isArray(l.hits) ? l.hits : []).filter((t) => inside(t, 0, l.loop > 0 ? l.loop : 180)).map((t) => Math.min(r3(t), l.loop > 0 ? l.loop : 180)).sort((a, b) => a - b).slice(0, 64);
      const tones = rows(l.tones, 12, [[20, 16000], [20, 16000], [0, 2], [0.002, 1], [0, 4]]), noises = rows(l.noises, 8, [[20, 16000], [20, 20000], [0.002, 1], [0, 12]]).filter((x) => x[1] > x[0]);
      return times.length && (tones.length || noises.length) ? { hits: times, ...(tones.length ? { tones } : {}), ...(noises.length ? { noises } : {}) } : null;
    };
    const opt = (l, k, a, b) => (inside(l[k], a, b) ? { [k]: r3(l[k]) } : {});
    const affordable = () => {
      let make = 0, add = 0;
      return (l) => {
        if (l.part !== 'hits') return true;
        const len = l.to - l.at, one = Math.min(len, 7 * Math.max(...(l.tones || []).map((t) => t[3]), ...(l.noises || []).map((t) => t[2])));
        const m = one * ((l.tones?.length || 0) + 2 * (l.noises?.length || 0)), a = one * l.hits.length * (l.loop > 0 ? Math.ceil(len / l.loop) : 1);
        if (make + m > HIT_MAKE || add + a > HIT_ADD) return false;
        make += m; add += a;
        return true;
      };
    };
    const side = (list) => (Array.isArray(list) ? list : [])
      .filter((l) => l && SPLIT_PARTS.includes(l.part) && inside(l.at, 0, 120) && inside(l.to, 0, 180) && r3(l.to) - r3(l.at) >= 0.05 - 1e-6 && (l.part === 'hits' ? drum(l) : inside(l.sec, 0, 3600)))
      .map((l) => ({
        part: l.part, at: r3(l.at), to: r3(l.to), sec: l.part === 'hits' ? 0 : r3(l.sec), ...(inside(l.loop, 0.05, 16) ? { loop: Math.round(l.loop * 1e5) / 1e5 } : {}), gain: inside(l.gain, 0, 4) ? r3(l.gain) : 1,
        ...opt(l, 'end', 0, 4), ...opt(l, 'hp', 20, 16000), ...opt(l, 'lp', 40, 20000), ...opt(l, 'low', -40, 12), ...opt(l, 'high', -40, 12), ...(l.part === 'hits' ? drum(l) : {}),
      }))
      .sort((a, b) => a.at - b.at).slice(0, SPLIT_LAYERS).filter(affordable());
    const out = side(s.out), inn = side(s.in);
    if (!out.length && !inn.length) return null;
    const own = s.lanes ? normalizeOverride({ preset: 'custom', lanes: s.lanes, bars: s.bars, window: s.window, cues: s.cues }) : null;
    return { ...(out.length ? { out } : {}), ...(inn.length ? { in: inn } : {}), ...(own?.lanes ? { lanes: own.lanes, ...(own.bars ? { bars: own.bars } : {}), ...(own.window ? { window: own.window } : {}), ...(own.cues ? { cues: own.cues } : {}) } : {}) };
  }
  // The override as it is played or edited: with its parts, their drawing in place of the whole songs' (the
  // layers stay on it); without, the whole songs' alone
  function withSplit(ov, parts) {
    if (!ov?.split) return ov;
    const { split: { out, in: inn, ...own }, ...rest } = ov;
    if (!parts) return rest;
    if (own.lanes) { delete rest.bars; delete rest.window; delete rest.cues; rest.preset = 'custom'; Object.assign(rest, own); }
    return { ...rest, split: { ...(out ? { out } : {}), ...(inn ? { in: inn } : {}) } };
  }
  // An edit of one of the two drawings such a mix has (with its parts, for whole songs): the other stays as it was.
  // next, the edited one, as withSplit gave it; other, the one not shown. A preset picked takes both away.
  function keepOther(next, other, change) {
    if (!next || !other || !next.split === !other.split) return next;
    if ('preset' in change && change.preset !== 'custom') { const { split, ...one } = next; return one; }
    const own = (o) => Object.fromEntries(['lanes', 'bars', 'window', 'cues'].filter((k) => o[k]).map((k) => [k, o[k]]));
    const parts = next.split ? next : other, whole = next.split ? other : next;
    if (!parts.lanes) return { ...next, split: parts.split };   // (layers alone, over the mix's one drawing)
    const { lanes, bars, window, cues, preset, split, ...rest } = next;
    if (other.gridBpm && countsBeats(other)) rest.gridBpm = other.gridBpm;   // (foldOverride leaves the tempo of one that counts no beats)
    return { ...rest, ...(whole.preset ? { preset: whole.preset } : {}), ...own(whole), split: { ...parts.split, ...(parts.lanes ? own(parts) : {}) } };
  }
  // The build-up's roll (versions.md "Auto's tools" rule 10), among A's cue jumps: one spot of the song again and
  // again, each loop half the one before
  function isRoll(list) {
    return list?.length > 1 && list.every((q, i) => q[2] > 0 && Math.abs(q[1] - list[0][1]) < 0.005 && (i === 0 || Math.abs(q[2] * 2 - list[i - 1][2]) < 0.005));
  }
  // Whether a saved roll still plays as saved on the plan p: from its own mix-out (when it has one), as a plain blend,
  // its last repeats ending with the window (each stretch is as long as the rest after it)
  function rollFits(ov, p) {
    if (p.fallback || p.handoff || p.bridge || p.shape || p.glide || !['blend', 'crossfade'].includes(p.style)) return false;
    const c = ov.cues.out, n = c.length, sec = ov.window?.out?.sec;
    if (Number.isFinite(sec) && Math.abs(p.mixOutTrackTime - sec) > 0.05) return false;
    return Math.abs(c[n - 1][0] + (c[n - 1][0] - c[n - 2][0]) - p.durationSec) < 0.1;
  }
  // B's speed t seconds into the mix: the last jump's own (normalizeCues), else the mix's
  const inSpeedAt = (m, t) => (m.cuesIn || []).filter((q) => q[0] <= t + 1e-9).pop()?.[3] || m.rate || 1;
  // Where a song with cue jumps [t in the mix, song s, loop s?, speed?] is t seconds into the mix, at rate r from `start`
  function cuedAt(jumps, start, r, t) {
    let c = [0, start];
    for (const q of jumps) if (q[0] <= t + 1e-9) c = q;
    const run = (t - c[0]) * (c[3] || r);
    return c[1] + (c[2] > 0 ? run % c[2] : run);
  }
  // An edit of a mix with that roll, in the editor (editor.md §7): was, the pick before; next, with `change` on it;
  // m, the plan shown; now(): Auto's plan as a pick ({ lanes, window }), for the first edit of Auto's own build-up
  function rollEdit(was, next, change, m, now) {
    const fresh = !!m?.tools?.build && !was.cues && (!!change.window || change.preset === 'custom');
    if (fresh) {
      const n = now();
      next = { ...next, preset: 'custom', lanes: next.lanes || n.lanes, bars: next.bars || m.bars, window: next.window || n.window, cues: { ...next.cues, out: m.cuesOut.map((q) => [...q]) } };
    }
    if (!isRoll(next.cues?.out)) return next;
    const drop = (...keys) => { next = { ...next }; for (const k of keys) delete next[k]; return next; };
    if ('preset' in change && change.preset !== 'custom') return change.preset && change.preset !== 'auto' ? drop('cues') : drop('cues', 'window');
    // (its window is where the next song drops: another length or beat match, or a window placed by Auto, is Auto's to build)
    if (!fresh && !('preset' in change) && (change.window === null || ('beatMatch' in change && (change.beatMatch || 'auto') !== (was.beatMatch || 'auto')) || ('bars' in change && (change.bars || null) !== (was.bars || null)))) return drop('cues', 'window', 'lanes', 'preset');
    const from = was.window?.out?.sec ?? m?.mixOutTrackTime, by = change.window?.out ? change.window.out.sec - from : 0;
    if (Math.abs(by) > 1e-6) next = { ...next, cues: { ...next.cues, out: next.cues.out.map((q) => [q[0], Math.round(Math.max(0, q[1] + by) * 1e3) / 1e3, ...q.slice(2)]) } };
    return next;
  }
  function normalizeSpeed(sp) {
    if (!sp || typeof sp !== 'object') return null;
    const r = {};
    for (const k of ['out', 'in']) {
      const v = sp[k];
      if (Number.isFinite(v) && v >= 0.5 && v <= 2 && Math.abs(v - 1) >= 1e-4) r[k] = Math.round(v * 1e5) / 1e5;
    }
    return Object.keys(r).length ? r : null;
  }
  // A song's speed while it plays (spotify-mixes.md rule 10): the speed the mix that brought it in
  // gives it (prev → id), else the one the mix taking it out gives it (id → next), else 1.
  // overrideOf(key) → the saved override of that pair, or null.
  function songSpeed(id, prevId, nextId, overrideOf) {
    const inn = prevId ? overrideOf(`${prevId}>${id}`)?.speed?.in : null;
    if (Number.isFinite(inn)) return inn;
    const out = nextId ? overrideOf(`${id}>${nextId}`)?.speed?.out : null;
    return Number.isFinite(out) ? out : 1;
  }
  // The beat match a saved mix plays with (editor.md §4, mix-file.md rule 4, ruled 2026-11-26 [all]): its own,
  // else Sync for a mix that came from a file (it carries gridBpm; the editor never sets one), else Auto.
  // An imported mix the listener set back to Auto keeps 'auto' (normalizeOverride keeps it there).
  function beatMatchOf(ov) {
    if (!ov || ov.preset === 'loop') return 'auto';
    if (['sync', 'glide', 'off', 'auto'].includes(ov.beatMatch)) return ov.beatMatch;
    return ov.gridBpm > 0 ? 'sync' : 'auto';
  }
  function normalizeOverride(o) {
    o = migratePick(o);
    if (!o) return null;
    const n = {};
    if (PRESET_NAMES.includes(o.preset)) n.preset = o.preset;
    if (n.preset === 'custom' && o.lanes) {
      // each lane a shape name (§3) or a drawing (§10 rule 2)
      const l = {};
      for (const k of Object.keys(LANE_VALUES)) {
        // (the Effects and Looping lanes may be missing: none, editor.md §12 rule 1, §13)
        const v = OPTIONAL_LANES.includes(k) && o.lanes[k] == null ? 'none' : o.lanes[k];
        l[k] = typeof v === 'string' ? (LANE_VALUES[k].includes(v) ? v : null) : normalizeDrawing(k, v);
      }
      if (Object.values(l).every((v) => v)) { for (const k of OPTIONAL_LANES) if (l[k] === 'none') delete l[k]; n.lanes = l; }
    }
    if (n.preset === 'custom' && !n.lanes) delete n.preset;
    if (!n.preset && (o.family === 'blend' || o.family === 'filter')) n.family = o.family;
    if (n.preset !== 'loop') {
      if ([2, 4, 8, 16, 32].includes(o.bars)) n.bars = o.bars;
      // (no bar: a position in seconds only, as a mix file from another app gives it: editor.md §6)
      const pos = (p) => p && Math.abs(p.sec) <= 3600 && Number.isFinite(p.sec) && (Number.isInteger(p.bar) || p.bar == null)
        ? { ...(Number.isInteger(p.bar) ? { bar: p.bar, ...([1, 2, 3].includes(p.beat) ? { beat: p.beat } : {}) } : {}), ...(nudge(p.nudgeMs) ? { nudgeMs: nudge(p.nudgeMs) } : {}), sec: Math.round(p.sec * 1e3) / 1e3 } : null;
      // (B's late entry, mix-file.md rule 2: on the mix-in only, 1 ms to 60 s)
      const late = (p) => (Number.isFinite(p?.delaySec) && p.delaySec >= 0.001 ? { delaySec: Math.round(Math.min(p.delaySec, 60) * 1e3) / 1e3 } : {});
      const w = { out: pos(o.window?.out), in: pos(o.window?.in) && { ...pos(o.window.in), ...late(o.window.in) } };
      if (w.out || w.in) n.window = Object.fromEntries(Object.entries(w).filter(([, v]) => v));
      // (Loop: the loop decks do their own tempo ramp, editor.md §2)
      if (['sync', 'glide', 'off'].includes(o.beatMatch)) n.beatMatch = o.beatMatch;
      // (Auto chosen on an imported mix, which plays as Sync without it: beatMatchOf)
      else if (o.beatMatch === 'auto' && Number.isFinite(o.gridBpm) && o.gridBpm >= 20 && o.gridBpm <= 400) n.beatMatch = 'auto';
      const cues = normalizeCues(o.cues);
      if (cues) n.cues = cues;
      const parts = normalizeSplit(o.split);
      if (parts) n.split = parts;
    }
    // each song's speed in the playlist it came from (editor.md §1, spotify-mixes.md rule 10)
    const sp = normalizeSpeed(o.speed);
    if (sp) n.speed = sp;
    if (!Object.keys(n).length) return null;
    if (o.lock) n.lock = true;
    // the tempo of A the beats count on (mix-file.md rule 2): not an edit on its own
    if (Number.isFinite(o.gridBpm) && o.gridBpm >= 20 && o.gridBpm <= 400) n.gridBpm = Math.round(o.gridBpm * 100) / 100;
    return { v: 1, ...n, ...(o.savedAt ? { savedAt: o.savedAt } : {}) };
  }
  // Mix files (spec/automix/mix-file.md): pairs' overrides in one JSON file, to move mixes between
  // the apps and to import ready-made ones. readMixFile → { mixes: [{ key, from, to, override }],
  // skipped: [{ n, why }] } or { refused }; writeMixFile → the file's object; importPlan sorts the
  // mixes against the saved overrides; mixChanges says what a replacement changes.
  // (no cap on the number of mixes since 2026-12-11 [all]: the size is the guard, 5 MB, about 8,500 mixes)
  const MIX_FORMAT = 'vivi-mix', MIX_VERSION = 1, MIX_FILE_MAX_BYTES = 5 * 1024 * 1024;
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
  const textOf = (t) => (typeof t === 'string' && t.trim() ? t.trim().slice(0, 200) : null);
  function mixSong(s) {
    if (!s || typeof s !== 'object' || typeof s.videoId !== 'string' || !VIDEO_ID.test(s.videoId)) return null;
    const title = textOf(s.title), artist = textOf(s.artist);
    return { videoId: s.videoId, ...(title ? { title } : {}), ...(artist ? { artist } : {}) };
  }
  // the override as a mix file carries it: normalized, without this app's engine and savedAt
  function mixOverride(o) {
    const n = normalizeOverride(o);
    if (!n) return null;
    const { engine, savedAt, ...rest } = n;
    return rest;
  }
  // Half and double time (mix-file.md rule 4): an override's beats (bars, drawings in beats) count on
  // A's grid at gridBpm. An app that reads A at half or double that tempo (within 4%) counts its beats
  // x2 or x1/2, so the mix plays the same seconds. k: the factor, or null when the tempos don't fold.
  const FOLD_TOL = 0.04;
  function foldFactor(gridBpm, bpm) {
    if (!(gridBpm > 0) || !(bpm > 0)) return null;
    const r = bpm / gridBpm;
    for (const k of [1, 2, 0.5]) if (Math.abs(r / k - 1) <= FOLD_TOL) return k;
    return null;
  }
  const countsBeats = (o) => !!o && (!!o.bars || (o.preset === 'custom' && Object.values(o.lanes || {}).some((d) => d && typeof d === 'object' && d.unit === 'beat')));
  // -> { ov, k, note }: the override on this app's grid (gridBpm then this app's tempo)
  function foldOverride(o, bpm) {
    if (!o || !countsBeats(o) || !(o.gridBpm > 0) || !(bpm > 0)) return { ov: o, k: 1, note: null };
    const k = foldFactor(o.gridBpm, bpm);
    if (k === null) return { ov: o, k: null, note: `drawn at ${Math.round(o.gridBpm)} BPM, this song reads ${Math.round(bpm)} BPM: its beats are taken as they are` };
    if (k === 1) return { ov: o, k, note: null };
    const ov = JSON.parse(JSON.stringify(o));
    const r3 = (v) => Math.round(v * 1e3) / 1e3;
    const scale = (pts) => (Array.isArray(pts) ? pts.map(([x, v]) => [r3(x * k), v]) : pts);
    for (const d of Object.values(ov.lanes || {})) {
      if (!d || typeof d !== 'object' || d.unit !== 'beat') continue;
      for (const side of ['out', 'in']) {
        if (Array.isArray(d[side])) d[side] = scale(d[side]);
        else if (d[side]) for (const c of Object.keys(d[side])) d[side][c] = scale(d[side][c]);
      }
    }
    let note = null;
    if (ov.bars) {
      const want = ov.bars * k;
      ov.bars = [2, 4, 8, 16, 32].includes(want) ? want : want > 32 ? 32 : 2;
      if (ov.bars !== want) note = `${want} bars on this song's grid: ${ov.bars} play`;
    }
    ov.gridBpm = Math.round(o.gridBpm * k * 100) / 100;
    return { ov, k, note };
  }
  // the import summary's note for one mix (mix-file.md rule 7): no tempo, or one that doesn't fold
  function foldNote(o, bpm) {
    if (!countsBeats(o)) return null;
    if (!(o.gridBpm > 0)) return 'no gridBpm: its beats are taken as they are';
    return foldOverride(o, bpm).note;
  }
  const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',')}}` : JSON.stringify(v));
  const noGrid = (o) => { if (!o) return o; const { gridBpm, ...rest } = o; return rest; };
  // (the beat match as it plays, beatMatchOf, mix-file.md rule 5: an own export's beatMatch "auto" is the
  // saved mix's unwritten Auto, not a change)
  const forSame = (o) => { const n = mixOverride(o); if (!n) return n; const r = noGrid(n); delete r.beatMatch; if (n.preset !== 'loop') r.beatMatch = beatMatchOf(n); return r; };
  const sameMix = (a, b) => stable(forSame(a)) === stable(forSame(b));
  function readMixFile(text) {
    if (typeof text !== 'string') return { refused: 'not a Vivimusic mix file' };
    if (text.length > MIX_FILE_MAX_BYTES) return { refused: 'the file is over 5 MB: not a Vivimusic mix file' };
    let j;
    try { j = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return { refused: 'not a Vivimusic mix file: it is not JSON' }; }
    if (j && typeof j === 'object' && j.format === SPOTIFY_FORMAT) return readSpotifyMixes(j);
    if (!j || typeof j !== 'object' || j.format !== MIX_FORMAT) return { refused: 'not a Vivimusic mix file' };
    if (!Number.isInteger(j.version) || j.version < 1) return { refused: 'the mix file has no valid version' };
    if (j.version > MIX_VERSION) return { refused: `this mix file is version ${j.version}, newer than this app reads (${MIX_VERSION}): update the app to import it` };
    if (!Array.isArray(j.mixes) || !j.mixes.length) return { refused: 'the mix file has no mixes' };
    return collectMixes(j.mixes.map((m, i) => ({ n: i + 1, from: m?.from, to: m?.to, override: m?.override })));
  }
  // items: [{ n, from, to, override, why? }] → { mixes, skipped } (mix-file.md rule 4); why: skipped as is
  function collectMixes(items) {
    const mixes = [], skipped = [], at = new Map();
    items.forEach((m) => {
      const n = m.n;
      if (m.why) { skipped.push({ n, why: m.why }); return; }
      const from = mixSong(m.from), to = mixSong(m.to);
      if (!from || !to) { skipped.push({ n, why: 'a song has no valid videoId' }); return; }
      if (from.videoId === to.videoId) { skipped.push({ n, why: 'the same song on both sides' }); return; }
      const o = m.override;
      const ov = mixOverride(o);
      // a preset or a lane this app doesn't know is not dropped quietly
      if (o?.preset && o.preset !== 'auto' && ov?.preset !== o.preset) {
        skipped.push({ n, why: o.preset === 'custom' ? 'its lanes are not valid' : `the preset "${o.preset}" is unknown here` });
        return;
      }
      if (!ov) { skipped.push({ n, why: 'nothing but Auto in it' }); return; }
      const key = from.videoId + '>' + to.videoId;
      const mix = { key, from, to, override: ov };
      if (at.has(key)) { skipped.push({ n: at.get(key).n, why: `the same pair again in mix ${n}: the later one is used` }); mixes[at.get(key).i] = mix; at.set(key, { i: at.get(key).i, n }); return; }
      at.set(key, { i: mixes.length, n });
      mixes.push(mix);
    });
    return { mixes, skipped };
  }
  // A Spotify mix export (spec/automix/spotify-mixes.md): "spotify-mix-export" version 3, the songs'
  // YouTube ids in youtubeVideoId. Each Spotify mix becomes a custom override; the queue is the
  // playlist's tracks in order. → { mixes, skipped, queue, notes, name } or { refused }
  const SPOTIFY_FORMAT = 'spotify-mix-export', SPOTIFY_VERSION = 3;
  // (the names as Spotify's editor shows them: research/spotify-mixes/tools/style_names.json)
  const SP_VOLUME = { 1: 'centerCut', 2: 'crossfade', 5: 'fadeInFadeOut', 6: 'smooth', 7: 'overlap', 9: 'fadeInCutOut', 10: 'cutInFadeOut', 11: 'fadeInFastOut', 12: 'fadeIn1BarCutOut', 13: 'overlap1BarCutOut' };
  const SP_EQ = { 0: 'none', 1: 'threeBandFade', 4: 'centerBassSwap', 10: 'endBassSwap', 11: 'startBassSwap', 12: 'quickBassCut', 13: 'longBassCut', 15: 'bassFadeOut' };
  const SP_FILTER = { 0: 'none', 5: 'hpIn', 6: 'hpOut', 7: 'hpBoth', 9: 'lpIn', 10: 'lpOut', 11: 'lpBoth', 12: 'hpInLpOut', 13: 'lpInHpOut', 14: 'hpHalfOut', 15: 'noiseOutEnd' };
  // (Spotify 9.2.2's names; a drawn lane still carries its drawing, the name its echo or delay time)
  const SP_FX = { 0: 'none', 1: 'reverbOutCenter', 2: 'reverbCutEnd', 3: 'reverbOutEnd', 4: 'echoHalfCutEnd', 5: 'echoHalfOutEnd', 6: 'echo34CutEnd',
    7: 'echo34OutEnd', 8: 'delayHalfCutEnd', 9: 'delay34CutEnd', 10: 'echo1CutEnd', 11: 'echo1OutEnd' };
  const SP_LOOP = { 0: 'none', 1: 'loop2', 2: 'loop4', 3: 'loop8', 4: 'loop16', 8: 'loop1' };
  const SP_DEFAULT = { volume: 'overlap', eq: 'centerBassSwap', effect: 'none', fx: 'none', looping: 'none' };
  // a lane Spotify leaves unset plays its base preset's own (spotify-mixes.md rule 4): style.basePresetId's
  // lanes, the ones of today's presets as editor.md §2; any other id: SP_DEFAULT
  // (ids from Spotify 9.2.2's preset enum; 5, 10 and 19 are older presets, seen in its editor)
  const SP_BASE = { 1: 'smooth', 2: 'blend', 3: 'rise', 4: 'melt', 11: 'slam', 17: 'wave', 20: 'dissolve', 21: 'surge', 22: 'afterglow',
    5: { volume: 'fadeInCutOut' }, 10: { eq: 'centerBassSwap', effect: 'hpBoth' }, 19: { volume: 'overlap', eq: 'centerBassSwap', effect: 'lpBoth' } };
  const spBase = (id) => (typeof SP_BASE[id] === 'string' ? PRESET_LANES[SP_BASE[id]] : SP_BASE[id]) || {};
  function readSpotifyMixes(j) {
    if (!Number.isInteger(j.version) || j.version < 1) return { refused: 'the Spotify mix file has no valid version' };
    if (j.version > SPOTIFY_VERSION) return { refused: `this Spotify mix file is version ${j.version}, newer than this app reads (${SPOTIFY_VERSION}): update the app to import it` };
    if (j.version < SPOTIFY_VERSION) return { refused: `this Spotify mix file is version ${j.version}: it has no YouTube ids yet (version ${SPOTIFY_VERSION} has them)` };
    if (!Array.isArray(j.mixes) || !j.mixes.length) return { refused: 'the mix file has no mixes' };
    const song = (t) => (t && VIDEO_ID.test(t.youtubeVideoId || '') ? { videoId: t.youtubeVideoId, title: t.title, artist: Array.isArray(t.artists) ? t.artists.join(', ') : undefined } : null);
    const lost = { unnamed: 0, notCarried: new Set(), late: 0 };
    const items = j.mixes.map((m, i) => {
      const n = Number.isInteger(m?.index) ? m.index : i + 1;
      const from = song(m?.from), to = song(m?.to);
      if (!from || !to) return { n, why: `no YouTube id for ${(!from ? m?.from?.title : m?.to?.title) || 'a song'}` };
      // (a mix of a millisecond with no start: Spotify's straight cut, its No transition: rule 3)
      // (no durationMs at all is no straight cut: its timing is not valid, rule 7)
      if (Number.isFinite(m.durationMs) && m.durationMs >= 0 && m.durationMs < 100 && !Number.isFinite(m.fromStartMs)) return { n, from, to, override: { v: 1, preset: 'none' } };
      const override = spotifyOverride(m, lost);
      return override ? { n, from, to, override } : { n, why: 'its timing is not valid' };
    });
    const r = collectMixes(items);
    const queue = [];
    for (const t of Array.isArray(j.playlist?.tracks) ? j.playlist.tracks : []) { const id = song(t)?.videoId; if (id && queue[queue.length - 1] !== id) queue.push(id); }
    const notes = [];
    if (lost.unnamed) notes.push(`${lost.unnamed} lane${lost.unnamed === 1 ? '' : 's'} in a Spotify style with no match here play the default shape`);
    if (lost.notCarried.size) notes.push(`not carried: ${[...lost.notCarried].join(', ')}`);
    // (rule 10: saved with the mix; this app doesn't play a song's speed yet)
    if (lost.late) notes.push(`${lost.late} mix${lost.late === 1 ? '' : 'es'} bring${lost.late === 1 ? 's' : ''} B in late in an older export's unsigned time: here B starts with the mix`);
    return { ...r, queue, notes, name: textOf(j.playlist?.name) };
  }
  // One Spotify mix as an override (spotify-mixes.md rules 3 to 6)
  function spotifyOverride(m, lost) {
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const D = m.durationMs / 1000;
    // (an older export carries a negative time read as unsigned, 2^64 − x: negative too)
    const ms = (v) => (Number.isFinite(v) && v >= 0 && v < 2 ** 53 ? v : null);
    // a negative B start: B's 0:00 comes in that long after the mix starts (spotify-mixes.md rule 3)
    // (an unsigned one is too far off to read back: B starts with the mix, and the summary says so)
    if (m.toStartMs >= 2 ** 53) lost.late++;
    const late = m.toStartMs < 0 && Number.isFinite(m.toStartMs) ? r3(-m.toStartMs / 1000) : 0;
    if (!(D > 0) || ms(m.fromStartMs) === null) return null;
    const bars = [2, 4, 8, 16, 32].includes(m.bars) ? m.bars : null;
    const unit = bars ? 'beat' : 'sec', N = bars ? bars * 4 : r3(D);
    const st = m.style || {};
    const c = m.curves || {};
    // (spotify-mixes.md rules 6 and 9: no lane here plays a jogwheel, so it is named)
    if (st.jogwheel || c.jogwheel) lost.notCarried.add('jogwheel');
    // (a number with no name here counts only on a lane with no drawing: a drawing carries it)
    const base = { ...SP_DEFAULT, ...spBase(st.basePresetId) };
    const pick = (map, k, lane) => {
      if (st[k] == null) return base[lane] ?? SP_DEFAULT[lane];
      if (st[k] in map) return map[st[k]];
      if (!c[k]) lost.unnamed++;
      return base[lane] ?? SP_DEFAULT[lane];
    };
    const lanes = { volume: pick(SP_VOLUME, 'volume', 'volume'), eq: pick(SP_EQ, 'eq', 'eq'), effect: pick(SP_FILTER, 'filter', 'effect'), fx: pick(SP_FX, 'fx', 'fx'), looping: pick(SP_LOOP, 'looping', 'looping') };
    // a Spotify curve (segments of fractions, lines or cubic Beziers) as [x, v] points in N units
    const points = (segs, f) => {
      const pts = [];
      for (const s of Array.isArray(segs) ? segs : []) {
        const P = Array.isArray(s?.points) ? s.points : [];
        // (a malformed segment or point, as an untrusted file may hold, is passed over: it threw here)
        if (P.length < 2 || !Number.isFinite(s.start) || !Number.isFinite(s.end) || !P.every((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1]))) continue;
        const at = (px) => (s.start + px * (s.end - s.start)) * N;
        if (P.length === 4) {
          for (let k = 0; k <= 8; k++) {
            const t = k / 8, u = 1 - t, w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
            pts.push([at(w.reduce((a, c, i) => a + c * P[i][0], 0)), f(w.reduce((a, c, i) => a + c * P[i][1], 0))]);
          }
        } else if (f.dense) {
          // (a line in y that is not a line in the value: each sloped part taken in 8 steps)
          pts.push([at(P[0][0]), f(P[0][1])]);
          for (let i = 1; i < P.length; i++) {
            const n = P[i][1] === P[i - 1][1] ? 1 : 8;
            for (let k = 1; k <= n; k++) { const t = k / n; pts.push([at(P[i - 1][0] + t * (P[i][0] - P[i - 1][0])), f(P[i - 1][1] + t * (P[i][1] - P[i - 1][1]))]); }
          }
        } else if (f.linear) {
          for (const p of P) pts.push([at(p[0]), f(p[1])]);
        } else {
          const [a, b] = [P[0], P[P.length - 1]];
          for (let k = 0; k <= 4; k++) { const t = k / 4; pts.push([at(a[0] + t * (b[0] - a[0])), f(a[1] + t * (b[1] - a[1]))]); }
        }
      }
      const out = pts.map(([x, v]) => [r3(clamp(x, 0, N)), r3(v)]).filter((p, i, a) => !i || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]);
      // points at one x (a segment with start == end, Spotify's instant jump, or steps closer than the
      // rounding): the first and the last, a jump from the value before to the value after (a drawing
      // keeps two points at one x, editor.md §10 rule 2; its third was dropped and the jump lost)
      const kept = out.filter((p, i, a) => !(i > 0 && i < a.length - 1 && a[i - 1][0] === p[0] && a[i + 1][0] === p[0]));
      // more points than a line holds: the ones nearest the line between their neighbours go (the end was cut off)
      while (kept.length > DRAW_MAX_POINTS) {
        let at = 1, least = Infinity;
        for (let i = 1; i < kept.length - 1; i++) {
          const [a, p, b] = [kept[i - 1], kept[i], kept[i + 1]];
          const off = Math.abs(p[1] - (b[0] > a[0] ? a[1] + (b[1] - a[1]) * (p[0] - a[0]) / (b[0] - a[0]) : a[1]));
          if (off < least) { least = off; at = i; }
        }
        kept.splice(at, 1);
      }
      return kept;
    };
    const gain = Object.assign((y) => clamp(y, 0, 1), { linear: true });
    const amount = gain, amountAbove = Object.assign((y) => clamp((y - 0.5) / 0.5, 0, 1), { linear: true });
    const db = Object.assign((y) => (y >= 0.5 ? 0 : (EDITOR_CUT_DB * (0.5 - y)) / 0.5), { linear: true });
    // the low band as Spotify plays it (editor.md §3 "The bass band"): to BASS_KILL_DB at 0, a boost above 0.5
    const bassDb = Object.assign((y) => bassDbOfY(clamp(y, 0, 1)), { dense: true });
    const cutoff = (y) => (y >= 0.5 ? { hp: 20 * Math.pow(HP_CLOSED / 20, (y - 0.5) / 0.5) } : { lp: 20000 * Math.pow(LP_CLOSED / 20000, (0.5 - y) / 0.5) });
    // a lane's shape as a drawing (the deck a curve leaves out, and the shapes drawn here)
    const shape = (lane, v) => {
      const d = shapeDrawing(lane, v, D, unit === 'beat' ? D / N : 0.5, null, unit);
      return d && d !== 'none' ? d : { unit, out: {}, in: {} };
    };
    if (c.volume) {
      const base = shape('volume', lanes.volume);
      lanes.volume = { unit, out: c.volume.from?.curve ? points(c.volume.from.curve, gain) : base.out, in: c.volume.to?.curve ? points(c.volume.to.curve, gain) : base.in };
    }
    if (c.eq) {
      const base = shape('eq', lanes.eq);
      const deck = (dk, b) => {
        const e = c.eq[dk];
        if (!e?.low && !e?.mid && !e?.high) return b;
        const out = {};
        for (const [k, ours] of [['low', 'bass'], ['mid', 'mid'], ['high', 'high']]) {
          const pts = e[k] ? points(e[k], k === 'low' ? bassDb : db) : null;
          if (pts?.some(([, v]) => (k === 'low' ? v !== 0 : v < 0))) out[ours] = pts;
        }
        return out;
      };
      lanes.eq = { unit, out: deck('from', base.out), in: deck('to', base.in) };
    }
    if (c.filter) {
      const base = shape('effect', lanes.effect);
      const deck = (dk, b) => {
        const segs = c.filter[dk]?.cutoff, ns = c.filter[dk]?.noiseColor;
        if (!segs && !ns) return b;
        const d = {};
        if (segs) {
          const lp = [], hp = [];
          for (const [x, y] of points(segs, (y) => y)) { const v = cutoff(y); lp.push([x, r3(v.lp ?? 20000)]); hp.push([x, r3(v.hp ?? 20)]); }
          if (lp.some(([, v]) => v < 20000)) d.lp = lp;
          if (hp.some(([, v]) => v > 20)) d.hp = hp;
        } else {
          if (b.lp) d.lp = b.lp;
          if (b.hp) d.hp = b.hp;
        }
        // noiseColor 0.5 is no noise; above it, the noise's level up to 1 (rule 5)
        const noise = ns ? points(ns, amountAbove) : null;
        if (noise?.some(([, v]) => v > 0)) d.noise = noise;
        return d;
      };
      lanes.effect = { unit, out: deck('from', base.out), in: deck('to', base.in) };
      if (c.filter.from?.resonance || c.filter.to?.resonance) lost.notCarried.add('filter resonance');
    }
    if (c.fx) {
      const base = shape('fx', lanes.fx);
      const deck = (dk, b) => {
        const e = c.fx[dk];
        if (!e?.echo && !e?.reverb && !e?.delay) return b;
        const out = {};
        for (const k of ['echo', 'reverb', 'delay']) {
          const pts = e[k] ? points(e[k], amount) : null;
          if (pts?.some(([, v]) => v > 0)) out[k] = pts;
        }
        return out;
      };
      const t = FX_SHAPES[lanes.fx];
      lanes.fx = { unit, out: deck('from', base.out), in: deck('to', base.in), ...(t?.send === 'echoSend' ? { echoBeats: t.beats } : t?.send === 'delaySend' ? { delayBeats: t.beats } : {}) };
    }
    // no bars: a lane still named is drawn over the mix's own length, else that length is lost and the
    // mix plays the default seconds (spotify-mixes.md rule 4; bearsjourney's 5 s How Deep Is Your Love >
    // Shake It Off played over 12 s, 2026-12-11)
    if (!bars) {
      for (const k of ['volume', 'eq', 'effect']) {
        if (typeof lanes[k] !== 'string' || lanes[k] === 'none') continue;
        const d = shape(k, lanes[k]);
        if (Object.keys(d.out).length || Object.keys(d.in).length) lanes[k] = d;
      }
    }
    for (const k of OPTIONAL_LANES) if (lanes[k] === 'none') delete lanes[k];
    const gridBpm = m.fromBpm > 0 ? m.fromBpm : bars ? (bars * 4 * 60) / D : null;
    // each song's speed in the playlist (rule 10: f18 A's, f19 B's; missing is 1)
    const speed = normalizeSpeed({ out: m.f18, in: m.f19 });

    return mixOverride({
      v: 1, preset: 'custom', lanes,
      ...(bars ? { bars } : { beatMatch: 'off' }),
      // B's start: none → from 0; a negative one → from 0, that long after the mix starts (rule 3)
      window: { out: { sec: r3(m.fromStartMs / 1000) }, in: { sec: r3((ms(m.toStartMs) ?? 0) / 1000), ...(late >= 0.001 ? { delaySec: late } : {}) } },
      ...(gridBpm ? { gridBpm } : {}),
      ...(speed ? { speed } : {}),
    });
  }
  // entries: [{ from: { videoId, title?, artist? }, to, override }] (an invalid one is left out)
  // A saved mix as it goes into a file (mix-file.md rules 6, 8): with the tempo its beats count on
  // (gridBpm: as saved, else this app's for A) and its beat match as it plays (beatMatchOf). A file's
  // mix carries gridBpm, so an own mix's Auto is written as "auto" (unwritten it would come back as
  // Sync) and an imported one with none as Sync. A loop mix has no beat match.
  function exportOverride(ov, bpm = null) {
    if (!ov) return ov;
    const grid = ov.gridBpm || (bpm > 0 ? bpm : null);
    const bm = ov.preset !== 'loop' ? beatMatchOf(ov) : null;
    return { ...ov, ...(grid ? { gridBpm: grid } : {}), ...(bm && grid ? { beatMatch: bm } : {}) };
  }
  function writeMixFile(entries) {
    const mixes = [];
    for (const e of entries || []) {
      const from = mixSong(e?.from), to = mixSong(e?.to), override = mixOverride(e?.override);
      if (from && to && override) mixes.push({ from, to, override });
    }
    return { format: MIX_FORMAT, version: MIX_VERSION, mixes };
  }
  const cueText = (list, name) => (list?.length ? list.map((q) => `${q[0]} s: ${name} ${q[1]} s${q[2] ? ` looping ${q[2]} s` : ''}${q[3] ? ` at x${q[3]}` : ''}`).join(', ') : 'none');
  const speedText = (sp) => (sp ? `A x${sp.out ?? 1} B x${sp.in ?? 1}` : 'x1');
  // What replacing a saved override with another changes, one line per field
  function mixChanges(was, now) {
    const a = mixOverride(was) || {}, b = mixOverride(now) || {};
    const lane = (o, k) => (o.preset !== 'custom' ? (o.preset === 'loop' ? 'loop' : o.preset ? o.preset + "'s" : 'auto') : o.lanes?.[k] == null ? 'none' : typeof o.lanes[k] === 'string' ? o.lanes[k] : 'drawn');
    // (a position in seconds only, editor.md §6, as its time: "218.142 s")
    const pos = (p) => (p ? `${Number.isInteger(p.bar) ? `bar ${p.bar}${p.beat ? '.' + (p.beat + 1) : ''}` : `${p.sec} s`}${p.nudgeMs ? ` ${p.nudgeMs > 0 ? '+' : ''}${p.nudgeMs} ms` : ''}${p.delaySec ? `, ${p.delaySec} s into the mix` : ''}` : null);
    // (the same bar at another second: the seconds, or the row would say nothing changed)
    const place = (p, q) => pos(p) && pos(p) === pos(q) && Math.abs((p.sec ?? 0) - (q.sec ?? 0)) > 1e-6 ? `${pos(p)} (${p.sec} s)` : pos(p) || 'auto';
    const rows = [
      ['preset', a.preset || 'auto', b.preset || 'auto'],
      ['family', a.family || 'auto', b.family || 'auto'],
      ...['volume', 'eq', 'effect', 'fx', 'looping'].map((k) => [k === 'fx' ? 'effects' : k, lane(a, k), lane(b, k)]),
      ['length', a.bars ? a.bars + ' bars' : 'auto', b.bars ? b.bars + ' bars' : 'auto'],
      ['beat match', a.preset === 'loop' ? 'auto' : beatMatchOf(a), b.preset === 'loop' ? 'auto' : beatMatchOf(b)],
      ['speed', speedText(a.speed), speedText(b.speed)],
      ['mix-out', place(a.window?.out, b.window?.out), place(b.window?.out, a.window?.out)],
      ['mix-in', place(a.window?.in, b.window?.in), place(b.window?.in, a.window?.in)],
      ['lock', a.lock ? 'on' : 'off', b.lock ? 'on' : 'off'],
      ['A cues', cueText(a.cues?.out, 'A'), cueText(b.cues?.out, 'A')],
      ['B cues', cueText(a.cues?.in, 'B'), cueText(b.cues?.in, 'B')],
      ...(stable(a.split) === stable(b.split) ? [] : [['split parts', a.split ? 'drawn' : 'none', b.split ? (a.split ? 'another drawing' : 'drawn') : 'none']]),
    ];
    const out = [];
    for (const [k, x, y] of rows) {
      // (the Effects lane only when a side has one: most mixes have none)
      if (k === 'effects' && !a.lanes?.fx && !b.lanes?.fx) continue;
      if (k === 'looping' && !a.lanes?.looping && !b.lanes?.looping) continue;
      const lk = k === 'effects' ? 'fx' : k;
      const same = x === y && !(x === 'drawn' && stable(a.lanes?.[lk]) !== stable(b.lanes?.[lk]));
      if (!same) out.push(`${k}: ${x} → ${x === 'drawn' && y === 'drawn' ? 'another drawing' : y}`);
    }
    return out;
  }
  // The file's mixes against the saved overrides (key → override): new, replacing one (with its
  // changes), or the same as saved
  function importPlan(mixes, saved) {
    const add = [], replace = [], same = [];
    for (const m of mixes || []) {
      const was = saved?.[m.key] ? migratePick(saved[m.key]) : null;
      if (!was || !normalizeOverride(was)) add.push(m);
      else if (sameMix(was, m.override)) same.push(m);
      else replace.push({ ...m, changes: mixChanges(was, m.override) });
    }
    return { add, replace, same };
  }
  // "Play these mixes" (mix-file.md rule 7): the file's songs in its order, each mix's from then to; a
  // song that is already next in line isn't added twice (A→B, B→C plays A, B, C)
  function mixQueue(mixes) {
    const ids = [];
    for (const m of mixes || []) {
      for (const id of [m?.from?.videoId, m?.to?.videoId]) if (VIDEO_ID.test(id || '') && ids[ids.length - 1] !== id) ids.push(id);
    }
    return ids;
  }
  // The window's limits as the planner clamps them (editor.md §6), in song seconds: A's mix-out from
  // the earliest it can still start (with the tempo ramp before a blend) to where the window ends with
  // A's last bar (length − 0.3 − a bar: a placed window may run through A's fading outro and past A's
  // end, as Spotify's do; A plays out inside the mix); B's mix-in from 0 to where the window ends 0.3 s
  // before B's end. from: A's analysis with the playing length; earliest: the playhead plus the hand-over lead.
  // A placed mix-out may run past A's end (Spotify's do: Sorry -> One Dance, 6 s past Sorry's end, DJ club
  // Mixes 2026-12-08): A plays out inside the mix. A still plays a bar of it (2 s with no tempo).
  // How long B plays on from its mix-in before its first cue jump (normalizeCues), in mix seconds: the
  // whole mix without cues. The mix-in may then sit that close to B's end (bigbasel #7: B's line from
  // 146.84 s of a 159 s song, then a jump back to 6 s; clamped to 144.05 s before 2026-12-14)
  const firstCueRun = (pick, D) => (pick?.preset !== 'loop' && pick?.cues?.in?.[0]?.[0] > 0 ? Math.min(D, pick.cues.in[0][0]) : D);
  const lastBar = (span, barSec) => Math.min(span, barSec > 0 ? barSec : 2);
  function windowLimits(m, from, to, earliest) {
    const blend = m?.style === 'blend' && m.beatSec > 0 && m.bars > 0;
    const outSpan = blend ? m.bars * 4 * m.beatSec : m?.durationSec || 0;
    const inSpan = blend ? outSpan * (m.glide?.q ? 1 / m.glide.q : (m.rate || 1) / (m.outRate || 1)) : outSpan * ((m?.handoff && m.speedIn) || 1);
    const dur = from?.durationSec || 0;
    const lo = Math.max(0, earliest || 0) + (blend ? m.rampSongSec || 0 : 0);
    // (a hand-over ends inside the song, up to its last 0.1 s: overlap())
    const hi = m?.handoff ? dur - 0.1 - outSpan * (m.speedOut || 1) : dur - 0.3 - lastBar(outSpan, blend ? 4 * m.beatSec : m?.barSec);
    const cue = m?.cuesIn?.[0]?.[0] > 0 ? m.cuesIn[0][0] * (m.rate || 1) : Infinity;
    return { out: [lo, Math.max(lo, hi)], in: [0, Math.max(0, (to?.durationSec || 0) - 0.3 - Math.min(inSpan, cue))] };
  }
  // A 10 ms nudge of one side's window position (editor.md §6): { pos } or { refused: 'max' | 'lo' | 'hi' }.
  // A nudge stops at ±2 s of nudges and at the window's limits ([lo, hi] from windowLimits), as a drag
  // does: past a limit the planner clamps it back, so the nudge would save a position that never plays.
  // A nudge back towards the limits from outside them is allowed.
  const NUDGE_STEP_MS = 10, NUDGE_MAX_MS = 2000;
  function nudgeWindow(pos, dir, limits) {
    const n = (pos.nudgeMs || 0) + dir * NUDGE_STEP_MS;
    if (Math.abs(n) > NUDGE_MAX_MS) return { refused: 'max' };
    const sec = Math.round((pos.sec + dir * NUDGE_STEP_MS / 1000) * 1000) / 1000;
    const [lo, hi] = limits || [-Infinity, Infinity];
    if (dir < 0 && sec < lo - 1e-6) return { refused: 'lo' };
    if (dir > 0 && sec > hi + 1e-6) return { refused: 'hi' };
    const out = { ...pos, nudgeMs: n, sec };
    if (!out.nudgeMs) delete out.nudgeMs;
    return { pos: out };
  }
  // A song's grid as the editor snaps to it: the playing song's end grid ('out'), the next song's opening ('in')
  function editorGrid(a, side) {
    const g = a ? gridOf(side === 'out' ? asOutgoing(a) : a) : null;
    return g ? { beatSec: g.beatSec, downbeatSec: g.downbeatSec, bpm: g.bpm } : null;
  }
  // A pick from before the editor ({ style, bars }) as an override (editor.md §1); an override as it is.
  function migratePick(p) {
    if (!p || typeof p !== 'object') return null;
    if (!('style' in p)) return p;
    const o = {};
    if (p.style === 'loop') o.preset = 'loop';
    else if (p.style === 'blend' || p.style === 'filter') { o.preset = 'auto'; o.family = p.style; }
    else if (p.style === 'crossfade') { o.preset = 'auto'; o.beatMatch = 'off'; }
    if (p.bars) o.bars = p.bars;
    return Object.keys(o).length ? o : null;
  }
  // The user's own choice beyond Auto: the planner's style gates warn instead of refusing (editor.md §6)
  const forcedBy = (ov) => !!ov && ((ov.preset && !['auto', 'loop'].includes(ov.preset)) || ['sync', 'glide'].includes(ov.beatMatch) || !!(ov.window?.out || ov.window?.in));
  // Beat match Off (or Sync/Glide out of range): both songs at their own speed, overlapping over the
  // window and length asked for; with neither asked for, the plain crossfade at the song's end.
  // `auto`: Auto's own plan for the pair, where it can't be beat-matched
  function overlap(cur, next, fromGrid, ov, earliest, reason, warnings, auto) {
    const base = fallback(cur, next, earliest, reason);
    const outW = resolveWindow(ov?.window?.out, null), inW = resolveWindow(ov?.window?.in, null);
    const bars = ov?.bars || PRESET_BARS[ov?.preset] || null;
    // Auto's hand-over (or change as radio does it), only moved: still that one, with its length and faders, not
    // a plain fade of the fade setting's length (editor.md §6). Cue jumps and a late start keep the fade: a
    // hand-over can't play them. (With its place given, the kind doesn't hang on how far A has played)
    const sOut = planSpeed?.out || 1, sIn = planSpeed?.in || 1;   // (song seconds a second of the mix, at a playlist speed)
    let own = auto && !bars && (outW || inW) && !ov.cues?.in?.length && !ov.cues?.out?.length && !(ov.window?.in?.delaySec > 0) && (ov.preset || 'auto') === 'auto' && (ov.beatMatch || 'auto') === 'auto' ? auto(outW ? 0 : earliest) : null;
    // (a hand-over that no longer fits before A's end: what Auto does from here. Half a second over is let through:
    // the earliest mix-out passes the last place by that much just before the mix starts there)
    if (own?.handoff && outW && earliest > cur.durationSec + 0.4 - own.durationSec * sOut) own = auto(earliest);
    if (own?.handoff) {
      const last = Math.max(earliest, cur.durationSec - 0.1 - own.durationSec * sOut), played = outW && outW.sec < earliest - 0.01;
      if (played) warnings?.push(playedNote(outW.sec));
      const mixIn = inW ? clampWindow(inW.sec, 0, Math.max(0, next.durationSec - 0.3 - own.durationSec * sIn), 'the mix-in', warnings, null) : own.mixInTrackTime;
      // (a quiet opening skipped: B is loud from its start, so the two fade across each other instead of A staying full)
      const kind = own.leadSec && mixIn > own.mixInTrackTime + 1 ? { segue: undefined, leadSec: undefined, reason } : {};
      return { ...own, ...kind, mixInTrackTime: mixIn,
        mixOutTrackTime: outW ? (played ? Math.min(Math.max(own.mixOutTrackTime, earliest), last) : clampWindow(outW.sec, earliest, last, 'the mix-out', warnings, null)) : own.mixOutTrackTime };
    }
    if (!bars && !outW && !inW) return base;
    // a placed mix-out may run to A's real end; a length alone stays within A's music
    const end = outW ? cur.durationSec : musicEnd(cur).durationSec, room = end - 0.3 - earliest;
    if (room < 1) { warnings?.push('no room left in this song for the window asked for'); return base; }
    // a saved mix's length in the file's seconds (its bars on gridBpm: Spotify's own seconds, whatever
    // tempo this app reads, folded or not); else on A's grid
    const fileBar = ov?.gridBpm > 0 ? 240 / ov.gridBpm : null;
    const barSec = fileBar || fromGrid?.barSec;
    const want = bars && barSec ? bars * barSec : base.durationSec || fallbackSec;
    if (bars && barSec && !outW && want > room + 0.01) warnings?.push(`${bars} bars don't fit before the end: ${room.toFixed(1)} s`);
    // a placed mix-out keeps the whole length and may run past A's end (lastBar); a length alone fits
    const Ds = outW ? want : Math.min(want, room), hi = Math.max(earliest, end - 0.3 - (outW ? lastBar(Ds, barSec) : Ds));
    // (those are A's song seconds: at A's playlist speed the mix lasts that over the speed)
    const D = Ds / (planSpeed?.out || 1);
    let mixOut = hi;
    if (outW && outW.sec < earliest - 0.01) warnings?.push(playedNote(outW.sec));
    else if (outW) mixOut = clampWindow(outW.sec, earliest, hi, 'the mix-out', warnings, fromGrid);
    // (a next song not analysed yet has no length here: its mix-in as saved)
    const mixIn = inW ? clampWindow(inW.sec, 0, next.stub ? Infinity : Math.max(0, next.durationSec - 0.3 - firstCueRun(ov, D)), 'the mix-in', warnings, gridOf(next)) : base.mixInTrackTime;
    return { ...base, fallback: false, mixOutTrackTime: mixOut, durationSec: D, mixInTrackTime: mixIn, trim: loudnessTrim(cur, mixOut, D, next, mixIn, D) };
  }
  function clampWindow(t, lo, hi, what, warnings, grid) {
    let c = clamp(t, lo, hi);
    if (Math.abs(c - t) <= 0.01) return c;
    if (grid?.barSec > 0 && Number.isFinite(grid.downbeatSec)) {
      const d = t < lo ? downbeatAtOrAfter(grid, lo) : downbeatAtOrBefore(grid, hi);
      if (d >= lo - 1e-6 && d <= hi + 1e-6) c = d;
    }
    warnings?.push(`${what} moved to ${c.toFixed(1)} s (${t < lo ? 'before the song' : 'too close to the end'})`);
    return c;
  }
  // A saved mix-out the playhead has passed: the planner's own (editor.md §6)
  const playedNote = (sec) => `the mix-out at ${sec.toFixed(1)} s has already played: Auto's mix-out instead`;
  function planFor({ fromId, toId, from, to, durationSec, pos, earliest, pick, warnings = [] }) {
    const both = !!(from && to);
    const cur = asOutgoing(both ? { ...from, durationSec } : stub(fromId, durationSec));
    const next = both ? to : stub(toId, 0);
    const fromGrid = gridOf(cur);
    const toGrid = gridOf(next);
    const forced = forcedBy(pick);
    const bm = pick?.beatMatch || 'auto';

    // A saved mix and a song not analysed yet (editor.md §6): the mix as saved, on its window in seconds and
    // its file's tempo, without beat match; marked, so the engine plans it again once the analyses land
    if (!both && forced && pick.preset !== 'loop' && (pick.window?.out || pick.window?.in || pick.bars || PRESET_BARS[pick.preset])) {
      const bpm = pick.gridBpm > 0 ? pick.gridBpm : null;
      warnings.push('a song not analysed in time: the saved mix plays without beat match');
      const p = overlap(cur, next, bpm ? { bpm, beatSec: 60 / bpm, barSec: 240 / bpm } : null, pick, earliest, 'songs not analysed in time', warnings);
      return p.fallback ? p : { ...p, unanalysed: true };
    }
    if (bm === 'off' && both) return overlap(cur, next, fromGrid, pick, earliest, pick.family || pick.preset === 'auto' ? 'picked in the overview' : 'beat match off', warnings);
    if (!fromGrid || cur.gridConfidence < MIN_GRID_CONFIDENCE) {
      if (forced && both) { warnings.push('no beat grid at this song\'s end: plays without beat match'); return overlap(cur, next, null, pick, earliest, 'this song has no beat grid at its end', warnings, (from) => handoff(cur, next, from, 'this song has no beat grid at its end')); }
      if (both) return handoff(cur, next, earliest, 'this song has no beat grid at its end');
      return fallback(cur, next, earliest, 'songs not analysed in time');
    }
    if (forced && both && (!toGrid || next.gridConfidence < MIN_GRID_CONFIDENCE)) {
      warnings.push('the next song has no beat grid: plays without beat match');
      return overlap(cur, next, fromGrid, pick, earliest, 'next song has no beat grid', warnings, (from) => unmatchedMix(cur, next, fromGrid, null, Math.min(pos, from), from, 'next song has no beat grid'));
    }
    // the tempos as they play: each BPM x its song's speed (spotify-mixes.md rule 10)
    const playedRatio = (g1, g2) => foldRate((g1.bpm * (planSpeed?.out || 1)) / (g2.bpm * (planSpeed?.in || 1)));
    // Sync or Glide picked: always beat-matched, however far apart the tempos (editor.md §4, ruled
    // 2026-11-26: only Automix's own choices have rules); Auto's tempo limits below pass it by
    const asked = bm === 'sync' || bm === 'glide';
    if (pick?.family === 'filter') {
      if (pick.window?.out || pick.window?.in) warnings.push("a Filter mix places itself: the saved window isn't used (pick a preset to use it)");
      return filterMix(cur, next, fromGrid, toGrid && next.gridConfidence >= MIN_GRID_CONFIDENCE ? toGrid : null, filterBars(), pos, earliest, 'picked in the overview');
    }
    if (!toGrid || next.gridConfidence < MIN_GRID_CONFIDENCE) return unmatchedMix(cur, next, fromGrid, null, pos, earliest, 'next song has no beat grid');

    const ratio = playedRatio(fromGrid, toGrid);
    // v2: never more than V2_MAX_STRETCH of speed-up (6% fine, 11.8% forced):
    // past that it can't beatmatch
    if (!asked && stretchOf(ratio) > V2_MAX_STRETCH) {
      const why = `tempos ${Math.round(stretchOf(ratio) * 100)}% apart (v2 stretches at most ${Math.round(V2_MAX_STRETCH * 100)}%)`;
      // (a length alone, "Auto, 8 bars": Auto's own move at that length, editor.md §6 "A length picked is kept")
      if (!forced) return unmatchedMix(cur, next, fromGrid, toGrid, pos, earliest, why);
      warnings.push(`${why}: plays without beat match`);
      return overlap(cur, next, fromGrid, pick, earliest, why, warnings, (from) => unmatchedMix(cur, next, fromGrid, toGrid, Math.min(pos, from), from, why));
    }
    const contrast = subBassContrast(cur, next);
    const harmonic = harmonicEvidence(cur, next);
    if (forced && contrast >= V2_SUB_BASS_VETO) warnings.push(`the productions clash (sub-bass ${contrast.toFixed(2)} apart)`);
    if (forced && harmonic.severeClash) warnings.push(`the keys clash (${cur.keyName} → ${next.keyName})`);
    // Tempo only ever moves up: slowing a song
    // with its pitch kept repeats slivers of it, which smears piano and voices,
    // while speeding one up stays clean. The next song faster: the playing one
    // is brought up to its tempo over its last beats before the blend and the
    // next song plays at its own speed. The next song slower: it is sped up.
    // Automix v2: over 4% apart, a glide on both songs instead (glideSteps)
    // (each song's speed from its playlist, spotify-mixes.md rule 10: A at its speed with no ramp or glide,
    // B at its speed times what is left between the played tempos, gliding back to its speed after the
    // mix; this one may slow a song)
    // Sync picked (an imported mix plays as Sync): Spotify's way (DJ club Mixes, 2026-12-08): A at its own
    // tempo through the window, B at A's tempo, slowed or sped up, then B back to its own after the window
    // at SYNC_BACK_PER_SEC (Spotify's ramp after the mix, 7.5-16.5 s for 5-8%). Auto keeps "only up".
    const sync = bm === 'sync' && !planSpeed;
    const sp = planSpeed;
    const glideQ = sp ? null : bm === 'sync' ? null : bm === 'glide' ? (Math.abs(ratio - 1) > 1e-4 ? 1 / ratio : null) : stretchOf(ratio) > V2_MAX_CONSTANT ? 1 / ratio : null;
    const rate = sp ? sp.in * ratio : glideQ ? 1 : sync || ratio >= 1 ? ratio : 1;               // the next song's
    const outRate = sp ? sp.out : glideQ ? 1 : sync || ratio >= 1 ? 1 : 1 / ratio;        // the playing song's, from the blend on
    const rampBeats = !sp && outRate > 1.0001 ? Math.ceil((outRate - 1) / TEMPO_STEP_PER_BEAT) : 0;
    const rampSongSec = rampBeats * fromGrid.beatSec;  // song time the ramp covers, ending at the mix-out
    const keyClash = harmonic.short ? `${cur.keyName} → ${next.keyName}, ${harmonic.score}` : null;
    const inPerOut = glideQ ? 1 / glideQ : rate / outRate;   // next song's seconds per playing song's
    const first = Math.max(earliest, pos) + rampSongSec;     // the ramp before the blend has to fit too
    const sung = { out: lyricSpans(cur), in: lyricSpans(next) };
    const mostBars = effectiveBlendBars(Infinity, cur.gridConfidence, next.gridConfidence);
    // a length picked on a grid too weak to beat-match that many bars:
    // the length kept, played without beat match, as for no grid (editor.md §6, ruled 2026-11-26)
    if (pinnedBars > mostBars) {
      const why = `the beat grid is too weak to beat-match ${pinnedBars} bars`;
      warnings.push(`${why}: plays without beat match`);
      return overlap(cur, next, fromGrid, pick, earliest, why, warnings);
    }
    // the blend's length and place, searched together (versions.md "Where the blend sits"), unless the user
    // placed or drew the mix. A length picked or set is the only one tried; a preset without one keeps its plain length
    const clashing = !!keyClash, theirs = pick?.preset === 'custom' || !!(pick?.window?.out || pick?.window?.in);
    const setBars = pinnedBars || (barsSetting === 'auto' ? null : barsSetting) || (forced ? plainBars(cur, next, fromGrid, toGrid, clashing, true) : null);
    const longest = Math.min(SPOT_MAX_SEC, next.durationSec * MAX_NEXT_SHARE);
    const lengths = setBars ? [Math.min(setBars, mostBars)]
      : AUTO_BARS.filter((b) => b <= mostBars && b * fromGrid.barSec <= longest);
    const searched = !theirs && hasCurves(cur) && hasCurves(next);
    const spot = searched ? bestSpot(cur, next, fromGrid, toGrid, inPerOut, first, lengths, !!setBars, clashing || contrast >= V2_SUB_BASS_VETO, keysApart(cur, next)) : null;
    const bars = spot?.bars ?? Math.min(setBars ?? (searched ? plainBars(cur, next, fromGrid, toGrid, clashing, false) : 4), mostBars);
    const outSpan = bars * fromGrid.barSec;        // the playing song's seconds the blend covers
    const glide = glideQ ? glideSteps(glideQ, bars * 4, fromGrid.beatSec) : null;
    const dur = glide ? glide.total : outSpan / outRate;   // output seconds

    // no spot: the exit search's place for the ladder; a preset picked, or not searched: the song's natural end; too late for it, the next phrase
    let mixOut = spot?.mixOut ?? (searched && !forced ? anchoredMixOut(cur, fromGrid, outSpan, first)?.mixOut : null) ?? naturalMixOut(fromGrid, musicEnd(cur), outSpan);
    if (mixOut < pos + rampSongSec) mixOut = phraseAtOrAfter(fromGrid, first);
    if (mixOut < first) mixOut = downbeatAtOrAfter(fromGrid, first);
    // the editor's window (editor.md §6): A's mix-out on A's end grid, clamped to what can still play
    // (up to A's real end, not its music end: a saved or imported window may run through the outro)
    const wOut = resolveWindow(pick?.window?.out, fromGrid), wIn = resolveWindow(pick?.window?.in, toGrid);
    if (wOut && wOut.sec < first - 0.01) warnings.push(playedNote(wOut.sec));
    else if (wOut) mixOut = clampWindow(wOut.sec, first, Math.max(first, cur.durationSec - 0.3 - lastBar(outSpan, fromGrid.barSec)), 'the mix-out', warnings, fromGrid);
    if (wOut?.moved) warnings.push('the mix-out moved with a new beat grid');
    const placed = wOut && wOut.sec >= first - 0.01;   // may run past A's end: A plays out inside the mix
    if (!placed && mixOut + outSpan > cur.durationSec - 0.3) {
      if (forced) { warnings.push('too close to the end for the window asked for'); return overlap(cur, next, fromGrid, pick, earliest, 'too close to the end for a blend', warnings); }
      return echoOrHandoff(cur, next, fromGrid, toGrid, pos, earliest, 'too close to the end for a blend');
    }

    // the mix-in: the spot's, else its full-energy phrase at the blend's end, or its first downbeat
    const landing = fullEnergyPhrase(next, toGrid) - outSpan * inPerOut;
    const introShort = landing < toGrid.downbeatSec - 1e-6;
    let mixIn = spot?.mixIn ?? capIncomingSkip(next, toGrid, Math.max(landing, toGrid.downbeatSec));
    if (wIn) {
      // (B's song seconds: a cue's mix seconds at B's rate, as windowLimits counts them; mix-file.md rule 2)
      const run = outSpan * inPerOut, cue = firstCueRun(pick, Infinity);
      mixIn = clampWindow(wIn.sec, 0, Math.max(0, next.durationSec - 0.3 - Math.min(run, cue * rate)), 'the mix-in', warnings, toGrid);
      if (wIn.moved) warnings.push('the mix-in moved with a new beat grid');
    }
    const clash = spot?.clash ?? vocalOverlap(cur, next, mixOut, outSpan, mixIn, inPerOut, sung) ?? 0;
    const vocalsBy = `${sung.out ? 'lyrics' : 'mask'}/${sung.in ? 'lyrics' : 'mask'}`;
    // v2: the bass changes hands on a bar where the playing song isn't mid-line
    const swap = bars >= 2 ? vocalSafeSwap(cur, mixOut, outSpan, bars) : null;

    // v2's fallback ladder for a pair that beatmatches but has no spot for a blend, or would have both sing over it:
    // a drop-in, then a muffle, then an echo out; else it does nothing.
    let shape = null, shapeWhy = null, muffleLead = null;
    if (forced && clash > V2_CLASH_MAX) warnings.push(`both sing over ${Math.round(clash * 100)}% of the window`);
    if (!forced && !spot && (searched || clash > V2_CLASH_MAX)) {
      const why = clash > V2_CLASH_MAX ? `both would sing ${Math.round(clash * 100)}% of a blend` : 'no clean spot for a blend';
      const avoid = avoidedMove();   // an effect heard twice running isn't picked a third time
      // drop-in: the next song on its first downbeat at full level, two bars over the
      // playing song's exit, which may not cut a line (exit at most 12 s of music earlier;
      // 24 s once no muffle fits either)
      const dBars = pinnedBars || DROP_IN_BARS;   // a length picked: the drop-in's overlap is it
      const dSpan = dBars * fromGrid.barSec;
      const dGlide = glideQ ? glideSteps(glideQ, dBars * 4, fromGrid.beatSec) : null;
      const natural = naturalMixOut(fromGrid, musicEnd(cur), dSpan);
      const dropIn = (kFrom, reach) => {
      for (let k = kFrom; avoid !== 'dropin' && k * fromGrid.barSec <= reach; k++) {
        const o = natural - k * fromGrid.barSec;
        if (o < first) break;
        const cut = voiceRisk(cur, o + dSpan - 1.5, o + dSpan, sung.out);
        if (cut != null && cut >= SWAP_CLEAR && !singsOut(cur, o + dSpan, sung.out)) continue;
        const both = vocalOverlap(cur, next, o, dSpan, toGrid.downbeatSec, inPerOut, sung);
        if ((both ?? 0) > V2_CLASH_MAX) continue;
        const dDur = dGlide ? dGlide.total : dSpan / outRate;
        return {
          style: 'blend', shape: 'dropin', fallback: false,
          reason: `${why}: a drop-in on the next song's first beat${k ? ` (exit ${k} bar${k === 1 ? '' : 's'} earlier, off a sung line)` : ''}`,
          v2: true, clash: both ?? 0, vocalsBy, keyClash,
          subBassContrast: contrast, swapAt: null, swapMoved: null, glide: dGlide ? { q: glideQ, beats: dBars * 4, beatOutSec: fromGrid.beatSec } : null,
          harmonic, trim: dropInTrim(loudnessTrim(cur, o, dSpan, next, toGrid.downbeatSec, dSpan * inPerOut)),
          mixOutTrackTime: o, durationSec: dDur, mixInTrackTime: toGrid.downbeatSec, rate: dGlide ? dGlide.inRate[0] : rate,
          outRate, rampBeats, rampSongSec, beatSec: fromGrid.beatSec,
          bars: dBars, swapDb: SHORT_BLEND_KILL_DB,
          barSec: dGlide ? dDur / dBars : fromGrid.barSec / outRate, bpm: dGlide ? fromGrid.bpm * Math.sqrt(glideQ) : fromGrid.bpm * outRate, outBpm: fromGrid.bpm, inBpm: toGrid.bpm,
        };
      }
      return null;
      };
      const near = dropIn(0, MAX_DISCARD_SEC);
      if (near) return near;
      // muffle: the playing song keeps its level while a low-pass
      // closes over it, the next fades in over the bars before the bass swap and
      // takes the bass on it; the muffled song is gone two beats later
      const B = bars * 4;
      const inAt = (f) => mixIn + f * outSpan * inPerOut;
      const swapsSingers = (f) => (voiceRisk(cur, mixOut + f * outSpan - 0.5, mixOut + f * outSpan + 0.5, sung.out) ?? 0) >= 0.5
        && (voiceRisk(next, inAt(f) - 0.5, inAt(f) + 0.5, sung.in) ?? 0) >= 0.7;
      // both sing at the swap: it moves to the bar nearest the middle where they don't (versions.md "The muffle's swap")
      const usual = swap?.at ?? 0.5;
      let at = usual, clear = !swapsSingers(usual);
      for (let d = 0; !clear && d <= bars / 2; d++) {   // d: half bars from the middle, the earlier bar first
        for (const b of [(bars - d) / 2, (bars + d) / 2]) {
          const f = b / bars;
          if (Number.isInteger(b) && f >= 0.25 && f <= 0.75 && !swapsSingers(f)) { at = f; clear = true; break; }
        }
      }
      const leadBeats = Math.min(MUFFLE_LEAD_BEATS, Math.round(at * B));
      const lead = leadBeats / B;
      const body = bassMean(cur, mixOut, mixOut + at * outSpan);
      const fits = avoid !== 'muffle' && !introShort && leadBeats >= MUFFLE_MIN_LEAD_BEATS && at + MUFFLE_EXIT_BEATS / B <= 1 + 1e-6
        && (body == null || body >= MUFFLE_MIN_BODY) && inAt(at - lead) >= MUFFLE_MIN_OPENING_SEC;
      if (!fits || !clear) {
        // v2's last reach (V2_LAST_REACH_SEC): a drop-in up to 24 s back, then an echo out
        const far = dropIn(Math.floor(MAX_DISCARD_SEC / fromGrid.barSec) + 1, V2_LAST_REACH_SEC)
          ?? echoOrHandoff(cur, next, fromGrid, toGrid, pos, earliest, `${why} and no drop-in or muffle fits`);
        // both sing on every bar: the muffle after all, before a straight hand-over
        if (!fits || !far.handoff) return far;
      }
      shape = 'muffle'; muffleLead = lead;
      shapeWhy = `${why}: a muffle (${clear ? 'the playing song closes behind a low-pass' : 'the last resort: both sing on every bar'})`;
      if (swap && at !== usual) {
        const by = Math.round((at - usual) * bars);
        swap.at = at;
        swap.moved = `off a bar both sing on, ${by > 0 ? '+' : ''}${by} bar${Math.abs(by) === 1 ? '' : 's'}`;
      }
    }
    // (a muffle has its own rule for its swap, above; a next song that comes in late is silent where its bass is read)
    if (swap && !shape && !(pick?.window?.in?.delaySec > 0)) Object.assign(swap, bassSwapWait(cur, next, mixOut, outSpan, mixIn, inPerOut, bars, swap.at));

    return {
      style: 'blend', fallback: false, reason: shapeWhy,
      ...(shape ? { shape, muffleLead } : {}),
      v2: true, clash, vocalsBy, keyClash,
      glide: glide ? { q: glideQ, beats: bars * 4, beatOutSec: fromGrid.beatSec } : null,
      subBassContrast: contrast, swapAt: swap?.at ?? null, swapMoved: swap?.moved ?? null,
      harmonic, trim: loudnessTrim(cur, mixOut, outSpan, next, mixIn, outSpan * inPerOut),
      mixOutTrackTime: mixOut, durationSec: dur, mixInTrackTime: mixIn, rate: glide ? glide.inRate[0] : rate,
      outRate, rampBeats, rampSongSec, beatSec: fromGrid.beatSec,
      ...(sync && !glide && Math.abs(rate - 1) >= 0.002 ? { glideBackPerSec: SYNC_BACK_PER_SEC } : {}),
      bars: bars, swapDb: bars >= FULL_SWAP_MIN_BARS ? KILL_DB : SHORT_BLEND_KILL_DB,
      barSec: glide ? dur / bars : fromGrid.barSec / outRate, bpm: glide ? fromGrid.bpm * Math.sqrt(glideQ) : fromGrid.bpm * outRate, outBpm: fromGrid.bpm, inBpm: toGrid.bpm,
    };
  }

  // The phone's DJ_FILTER: incoming on its own downbeat at its own tempo,
  // low-passed; outgoing drains through a rising high-pass; bass swaps in one bar.
  // picked: a length the user picked for a filter mix they picked, played as picked (no FILTER_MAX_BARS:
  // editor.md §6, ruled 2026-11-26, only Automix's own filter mixes keep the cap; the song's end still bounds it)
  function filterMix(cur, next, fromGrid, toGrid, requested, pos, earliest, reason, anchorLo = null, picked = !!pinnedBars, at = null) {
    let bars = picked ? requested : Math.min(requested, FILTER_MAX_BARS);
    let dur = bars * fromGrid.barSec;
    let mixOut = naturalMixOut(fromGrid, musicEnd(cur), dur);
    // Automix v2's own filter mix (a tempo gap): placed by the exit search (versions.md "The exit search")
    const anchor = at == null && anchorLo != null ? anchoredMixOut(cur, fromGrid, dur, anchorLo) : null;
    if (anchor) mixOut = anchor.mixOut;
    if (at != null) mixOut = at;   // unmatchedMix's search: a set exit
    if (mixOut < pos) mixOut = phraseAtOrAfter(fromGrid, earliest);
    if (mixOut < earliest) mixOut = downbeatAtOrAfter(fromGrid, earliest);
    // never past the outgoing song's end: shorten to the bars that still fit
    const room = cur.durationSec - 0.3 - mixOut;
    if (dur > room) {
      bars = Math.max(1, Math.floor(room / fromGrid.barSec));
      dur = bars * fromGrid.barSec;
    }
    if (room < fromGrid.barSec) return fallback(cur, next, earliest, reason);
    const mixIn = toGrid ? toGrid.downbeatSec : Math.min(next.introEndSec ?? 0, 1);
    // AutoDJ: how much the two sing at once, for the filter shapes 
    const clash = vocalOverlap(cur, next, mixOut, dur, mixIn, 1, { out: lyricSpans(cur), in: lyricSpans(next) }) ?? 0;
    return {
      style: 'filter', fallback: false, reason, v2: true, clash,
      ...(anchor ? { anchor: { kind: anchor.kind, sec: anchor.sec, score: anchor.score } } : {}),
      mixOutTrackTime: mixOut, durationSec: dur, mixInTrackTime: mixIn, rate: 1,
      bars, swapDb: KILL_DB, barSec: fromGrid.barSec, bpm: fromGrid.bpm, inBpm: toGrid?.bpm ?? null,
    };
  }

  // ───────── keeping two voices apart ─────────
  // The
  // vocal mask decides whether a blend has both songs singing at once.
  const VOCAL_SUNG = 0.25;          // VOCAL_ACTIVE_THRESHOLD
  const MAX_DISCARD_SEC = 12;       // MAX_DISCARDED_MUSIC_SECONDS
  // Automix v2's last reach (2026-12-01): Spotify's mixes (331 pairs) leave the playing song a median
  // 28 s before its music ends, a quarter 47 s or more; where every exit within 12 s has both songs
  // singing (or no unsung beat to echo), v2 looks up to 24 s back before it gives up a move
  const V2_LAST_REACH_SEC = 24;
  const MAX_IN_SKIP = 0.25;         // MAX_INCOMING_SKIP_FRACTION

  // ───────── Automix v2: keys, loudness, kick lock ─────────
  // Keys: the two songs' keys on v2's table, 0.7 of
  // the score, and their whole-song pitch profiles (cosine), 0.3. With both
  // keys trusted (0.65), a score under 0.2 is a severe clash (no loop
  // mix), under 0.55 a short length (SPOT_LENGTH).
  const KEY_ROOTS = { C: 0, 'B#': 0, 'C#': 1, DB: 1, D: 2, 'D#': 3, EB: 3, E: 4, FB: 4, F: 5, 'E#': 5, 'F#': 6, GB: 6, G: 7, 'G#': 8, AB: 8, A: 9, 'A#': 10, BB: 10, B: 11, CB: 11 };
  const TRUSTED_KEY = 0.65;
  function parsedKey(name) {
    const m = String(name || '').trim().match(/^(\S+)\s+(major|minor)$/i);
    const root = m ? KEY_ROOTS[m[1].toUpperCase().replace('♯', '#').replace('♭', 'B')] : undefined;
    return root === undefined ? null : { root, mode: m[2].toLowerCase() };
  }
  function keyRelationship(a, b) {
    if (!a || !b) return null;
    const cw = (b.root - a.root + 12) % 12, d = Math.min(cw, 12 - cw);
    if (a.mode !== b.mode) {
      if ((a.mode === 'major' && cw === 9) || (a.mode === 'minor' && cw === 3)) return 0.95;   // relative
      return d === 0 ? 0.7 : d === 5 ? 0.55 : d === 6 ? 0.05 : 0.35;
    }
    return d === 0 ? 1 : d === 5 ? 0.85 : d === 2 ? 0.65 : d === 1 ? 0.3 : d === 6 ? 0 : 0.45;
  }
  function cosine(a, b) {
    if (!Array.isArray(a) || a.length !== 12 || !Array.isArray(b) || b.length !== 12) return null;
    let dot = 0, pa = 0, pb = 0;
    for (let k = 0; k < 12; k++) { dot += a[k] * b[k]; pa += a[k] * a[k]; pb += b[k] * b[k]; }
    return pa > 0 && pb > 0 ? clamp(dot / Math.sqrt(pa * pb), 0, 1) : null;
  }
  function harmonicEvidence(a, b) {
    const keyScore = keyRelationship(parsedKey(a.keyName), parsedKey(b.keyName));
    const chromaScore = cosine(a.chroma, b.chroma);
    const score = keyScore != null && chromaScore != null ? keyScore * 0.7 + chromaScore * 0.3 : keyScore ?? chromaScore ?? 0.5;
    const confidence = Math.sqrt(clamp(a.keyConfidence || 0, 0, 1) * clamp(b.keyConfidence || 0, 0, 1));
    const r = (v) => (v == null ? null : Math.round(v * 1000) / 1000);
    return {
      score: r(score), confidence: r(confidence), keyScore: r(keyScore), chromaScore: r(chromaScore),
      severeClash: confidence >= TRUSTED_KEY && score < 0.2, short: confidence >= TRUSTED_KEY && score < 0.55,
    };
  }
  // Both keys trusted and 2 or more steps apart on the circle of fifths (a minor key counts as its relative major)
  const keysApart = (a, b) => keySteps(a, b) >= 2;
  // The steps, 0 to 6; null: a key missing or not trusted
  function keySteps(a, b) {
    const ka = parsedKey(a.keyName), kb = parsedKey(b.keyName);
    if (!ka || !kb || harmonicEvidence(a, b).confidence < TRUSTED_KEY) return null;
    const fifths = (k) => (k.root + (k.mode === 'minor' ? 3 : 0)) * 7;
    const d = (((fifths(ka) - fifths(kb)) % 12) + 12) % 12;
    return Math.min(d, 12 - d);
  }
  // Where two songs meet (localHarmony.js): each side's pitch profile over at
  // least 24 s (a key, not the passing chord), correlated; a side without a
  // clear pitch (drums) can't clash. A semitone, tritone or major third apart
  // (-0.3 or under) with both sides tonal is a clash. null: no chroma.
  const CLASH_CORRELATION = -0.3, CLASH_CONFIDENCE = 0.5, KEY_CONTEXT_SEC = 24;
  function chromaProfile(a, from, to) {
    const c = a?.chromaCurve;
    if (!c?.values?.length || !(to >= from)) return null;
    const profile = new Array(12).fill(0);
    let weight = 0, frames = 0;
    for (let i = 0; i < c.values.length; i++) {
      const t = c.start + i * c.step, f = c.values[i];
      if (t < from || t > to || !f) continue;
      for (let k = 0; k < 12; k++) profile[k] += f[k] * c.weights[i];
      weight += c.weights[i]; frames++;
    }
    return frames ? { profile, weight: weight / frames } : null;
  }
  function pearson(a, b) {
    const ma = a.reduce((s, v) => s + v, 0) / a.length, mb = b.reduce((s, v) => s + v, 0) / b.length;
    let cov = 0, pa = 0, pb = 0;
    for (let k = 0; k < a.length; k++) { cov += (a[k] - ma) * (b[k] - mb); pa += (a[k] - ma) ** 2; pb += (b[k] - mb) ** 2; }
    return pa > 0 && pb > 0 ? cov / Math.sqrt(pa * pb) : 0;
  }
  function tonality(side) {
    const total = side.profile.reduce((s, v) => s + v, 0);
    if (!(total > 0)) return 0;
    return clamp((Math.max(...side.profile) / (total / 12) - 1.3) / 0.4, 0, 1) * clamp(side.weight, 0, 1);
  }
  function overlapHarmony(cur, next, outFrom, outTo, inFrom, inTo) {
    const left = chromaProfile(cur, Math.min(outFrom, outTo - KEY_CONTEXT_SEC), outTo);
    const right = chromaProfile(next, inFrom, Math.max(inTo, inFrom + KEY_CONTEXT_SEC));
    if (!left || !right) return null;
    const confidence = Math.min(tonality(left), tonality(right)), correlation = pearson(left.profile, right.profile);
    return { correlation: Math.round(correlation * 1000) / 1000, confidence: Math.round(confidence * 1000) / 1000, severeClash: correlation <= CLASH_CORRELATION && confidence >= CLASH_CONFIDENCE };
  }

  // Loudness: a region's EBU
  // R128 gated loudness from the song's 100 ms K-weighted levels (400 ms
  // blocks, 75% overlap, gates at -70 LUFS and 10 LU under the mean). YouTube
  // plays every song at its own normalised level, so each region counts against
  // its whole song. More than 1 dB apart, the louder side is trimmed (at most
  // 6 dB): the playing song down towards the blend's end, or the next song
  // from under its level up to it, both on a smoothstep.
  const TRIM_TOLERANCE_DB = 1, TRIM_MAX_DB = 6;
  function regionLoudness(a, from, dur) {
    const c = a?.loudnessCurve;
    if (!c?.values?.length || !(dur > 0)) return null;
    const i0 = Math.max(0, Math.round((from - c.start) / c.step)), i1 = Math.min(c.values.length, Math.round((from + dur - c.start) / c.step));
    if (i1 <= i0) return null;
    const p = [];
    for (let i = i0; i < i1; i++) p.push(10 ** (c.values[i] / 10));
    const lufs = (x) => -0.691 + 10 * Math.log10(x + 1e-30), mean = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
    const blocks = [];
    for (let i = 0; i + 4 <= p.length; i++) blocks.push((p[i] + p[i + 1] + p[i + 2] + p[i + 3]) / 4);
    const loud = blocks.filter((x) => lufs(x) > -70);
    if (!loud.length) return Math.max(-70, lufs(mean(p)));   // (too short or quiet for the gates: its plain level)
    const rel = lufs(mean(loud)) - 10;
    return lufs(mean(loud.filter((x) => lufs(x) > rel)));
  }
  // a whole song's loudness, kept by its curve and length: the planner asks for it every tick on a
  // fresh copy of the song (as anchoredMixOut's candidates)
  const songLoudness = new WeakMap();   // loudnessCurve -> Map(durationSec -> LUFS)
  function wholeLoudness(a) {
    const c = a?.loudnessCurve;
    if (!c || typeof c !== 'object') return regionLoudness(a, 0, a?.durationSec);
    let byDur = songLoudness.get(c);
    if (!byDur) { byDur = new Map(); songLoudness.set(c, byDur); }
    if (!byDur.has(a.durationSec)) { if (byDur.size >= 4) byDur.clear(); byDur.set(a.durationSec, regionLoudness(a, 0, a.durationSec)); }
    return byDur.get(a.durationSec);
  }
  function loudnessTrim(cur, outFrom, outDur, next, inFrom, inDur) {
    const o = regionLoudness(cur, outFrom, outDur), i = regionLoudness(next, inFrom, inDur);
    const ow = wholeLoudness(cur), iw = wholeLoudness(next);
    if (o == null || i == null || ow == null || iw == null) return null;
    const diff = (o - ow) - (i - iw), r = (v) => Math.round(v * 10) / 10;
    if (Math.abs(diff) <= TRIM_TOLERANCE_DB) return { diffDb: r(diff), outDb: 0, inDb: 0 };
    const t = r(Math.min(Math.abs(diff), TRIM_MAX_DB));
    return diff > 0 ? { diffDb: r(diff), outDb: -t, inDb: 0 } : { diffDb: r(diff), outDb: 0, inDb: -t };
  }
  // ... never the playing song's under a build-up: it plays on full until its last bar, and the next song before its
  // drop is quieter than the song as a whole, so the trim turned it down by up to 6 dB (the phone's audit, 2026-12-22)
  const rollTrim = (t) => (t?.outDb ? { ...t, outDb: 0 } : t);
  // A blend's fader with its trim: the playing song from 1 to its trim, the next from its trim to 1.
  function trimmed(m, gIn, gOut) {
    const t = m?.trim;
    if (!t || (!t.outDb && !t.inDb)) return [gIn, gOut];
    const ss = (x) => x * x * (3 - 2 * x), gi = 10 ** (t.inDb / 20), go = 10 ** (t.outDb / 20);
    const along = (arr, f) => Float32Array.from(arr, (v, i) => v * f(arr.length > 1 ? i / (arr.length - 1) : 1));
    return [along(gIn, (x) => gi + (1 - gi) * ss(x)), along(gOut, (x) => 1 + (go - 1) * ss(x))];
  }

  // Kick lock: beat trackers put a beat tens of ms off its
  // kick, differently per song, and two kicks 30 ms apart flam. Over the blend
  // and 8 beats either side, each song's kick onsets (35-140 Hz level, 10 ms
  // smoothing, its rise over 10 ms, every 1 ms) are folded into 256 bins of the
  // playing song's beat; the next song's cue moves by the shift (under an
  // eighth of a beat) that lines its profile up, when the two match much better
  // so than as planned (kickMoves). Sides: { data, rate, origin }
  // (mono samples, their rate, the song second of data[0]).
  const KICK_HOP = 0.001, KICK_BINS = 256, KICK_CONTEXT_BEATS = 8, KICK_LIMIT = KICK_BINS / 8;
  // the shift's match, and its gain over the match as planned: the weaker the match, the more it has to gain
  const kickMoves = (match, gain) => gain >= 0.2 && match >= 0.35 && match + gain >= 0.7;
  function lowBiquad(x, type, f, sr) {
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
  function kickOnsets(side, from, to) {
    const r = side.rate, a = Math.max(0, Math.floor((from - side.origin) * r)), b = Math.min(side.data.length, Math.ceil((to - side.origin) * r));
    if (b - a < r) return null;
    let x = side.data.subarray(a, b);
    for (const [t, f] of [['hp', 35], ['hp', 35], ['lp', 140], ['lp', 140]]) x = lowBiquad(x, t, f, r);
    const alpha = 1 - Math.exp(-1 / (0.010 * r)), step = Math.max(1, Math.round(KICK_HOP * r)), levels = [];
    let level = 0;
    for (let i = 0; i < x.length; i++) {
      level += alpha * (x[i] * x[i] - level);
      if (i % step === 0) levels.push(Math.log1p(level * 1e4));
    }
    const values = levels.map((v, i) => (i >= 10 ? Math.max(0, v - levels[i - 10]) : 0));
    // (a step is whole samples: at 44.1 kHz's 3150 Hz it is 3, 0.952 ms and not KICK_HOP's 1 ms)
    const origin = side.origin + a / r, hop = step / r;
    return (t) => { const i = Math.round((t - origin) / hop); return i >= 0 && i < values.length ? values[i] : null; };
  }
  // A side for kickLock from decoded channels: downmixed, low-passed under
  // 400 Hz twice and kept every few samples (about 3 kHz), so the next song's
  // opening costs ~1.5 MB to hold until its blend.
  function kickSource(channels, rate, origin = 0, from = 0, to = Infinity) {
    const a = Math.max(0, Math.floor(from * rate)), b = Math.min(channels[0].length, Math.ceil(to * rate));
    const n = Math.max(0, b - a), mono = new Float32Array(n);
    for (const c of channels) for (let i = 0; i < n; i++) mono[i] += c[a + i] / channels.length;
    const low = lowBiquad(lowBiquad(mono, 'lp', 400, rate), 'lp', 400, rate);
    const step = Math.max(1, Math.floor(rate / 3000)), data = new Float32Array(Math.floor(n / step));
    for (let i = 0; i < data.length; i++) data[i] = low[i * step];
    return { data, rate: rate / step, origin: origin + a / rate };
  }
  // The same from a decoded song's opening, `to` seconds of it, in slices with a pause after each: whole, it held the
  // page for a quarter of a second. (Copied into an array of our own first: see crossfade.js ownChannel.)
  const KICK_SLICE_SEC = 4;
  async function kickSourceOf(buf, to, pause = () => new Promise((r) => setTimeout(r, 0))) {
    const rate = buf.sampleRate, n = Math.min(buf.length, Math.ceil(to * rate)), chs = Math.min(2, buf.numberOfChannels);
    const step = Math.max(1, Math.floor(rate / 3000)), data = new Float32Array(Math.floor(n / step));
    const w = 2 * Math.PI * 400 / rate, cw = Math.cos(w), al = Math.sin(w) / (2 * Math.SQRT1_2), a0 = 1 + al;
    const B0 = (1 - cw) / 2 / a0, B1 = (1 - cw) / a0, A1 = -2 * cw / a0, A2 = (1 - al) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
    const size = Math.round(KICK_SLICE_SEC * rate), x = new Float32Array(size), tmp = new Float32Array(size);
    for (let at = 0; at < n; at += size) {
      const len = Math.min(size, n - at), xs = x.subarray(0, len), ts = tmp.subarray(0, len);
      xs.fill(0);
      for (let c = 0; c < chs; c++) { buf.copyFromChannel(ts, c, at); for (let i = 0; i < len; i++) xs[i] += ts[i] / chs; }
      for (let i = 0; i < len; i++) {
        const v = xs[i], y = B0 * v + B1 * x1 + B0 * x2 - A1 * y1 - A2 * y2;
        const z = B0 * y + B1 * y1 + B0 * y2 - A1 * z1 - A2 * z2;
        x2 = x1; x1 = v; y2 = y1; y1 = y; z2 = z1; z1 = z;
        const k = at + i;
        if (k % step === 0 && k / step < data.length) data[k / step] = z;
      }
      await pause();
    }
    return { data, rate: rate / step, origin: 0 };
  }
  // The two songs' second at output second t of a blend plan (before it: its first speed; after: its last).
  function blendClocks(m) {
    if (m.glide) {
      const G = glideSteps(m.glide.q, m.glide.beats, m.glide.beatOutSec), B = G.outRate.length;
      const along = (t, base, beatSec, rates, after) => {
        if (t < 0) return base + t * rates[0];
        if (t >= G.total) return base + B * beatSec + (t - G.total) * after;
        let k = 0;
        while (k + 1 < B && G.at[k + 1] <= t) k++;
        return base + k * beatSec + (t - G.at[k]) * rates[k];
      };
      return { D: G.total, inPerOut: G.beatInSec / m.glide.beatOutSec,
        out: (t) => along(t, m.mixOutTrackTime, m.glide.beatOutSec, G.outRate, G.outRate[B - 1]),
        in: (t) => along(t, m.mixInTrackTime, G.beatInSec, G.inRate, 1) };
    }
    const outRate = m.outRate || 1, rate = m.rate || 1;
    return { D: m.durationSec, inPerOut: rate / outRate, out: (t) => m.mixOutTrackTime + t * outRate, in: (t) => m.mixInTrackTime + t * rate };
  }
  // How far the next song's measured beats lie from the playing one's inside the blend, in its own seconds, where that
  // is more than the kick lock can reach by itself: a grid fits a whole song and can be off in the part that is
  // mixed. The kick lock tries the start it points to as well (kickLock). 0: near enough, or not sure.
  function beatShift(m, cur, next) {
    if (m.style !== 'blend' || m.shape || !(m.beatSec > 0) || !cur?.tailBeats?.beats || !next?.headBeats?.beats) return 0;
    const ck = blendClocks(m);
    const phase = (beats, from, to, iv) => {
      let x = 0, y = 0, n = 0;
      for (const t of beats) {
        if (t < from - 0.1 || t > to + 0.1) continue;
        const a = (2 * Math.PI * (t - from)) / iv;
        x += Math.cos(a); y += Math.sin(a); n++;
      }
      return n >= 8 && Math.hypot(x, y) >= 0.5 * n ? Math.atan2(y, x) / (2 * Math.PI) : null;
    };
    const a = phase(cur.tailBeats.beats, m.mixOutTrackTime, ck.out(ck.D), m.beatSec);
    const b = phase(next.headBeats.beats, m.mixInTrackTime, ck.in(ck.D), m.beatSec * ck.inPerOut);
    if (a == null || b == null) return 0;
    const d = b - a - Math.round(b - a);
    return Math.abs(d) > KICK_LIMIT / KICK_BINS ? Math.round(d * m.beatSec * ck.inPerOut * 1e4) / 1e4 : 0;
  }
  // How far the next song's drums lie from the playing one's inside the blend, in its own seconds, by pairing their
  // measured beats: what the kick lock falls back on where the kicks can't be compared (kickLock). Only a steady gap
  // that is heard as a double hit: 40 ms early or 50 ms late, up to 120 ms. 0: none, or not sure.
  const BEAT_GAP_EARLY = 0.04, BEAT_GAP_LATE = 0.05, BEAT_GAP_MAX = 0.12, BEAT_GAP_SPREAD = 0.015, BEAT_GAP_MIN_BEATS = 8;
  function beatGap(m, cur, next) {
    if (m.style !== 'blend' || m.shape || !(m.beatSec > 0) || !cur?.tailBeats?.beats || !next?.headBeats?.beats) return 0;
    const ck = blendClocks(m), mid = (x) => [...x].sort((p, q) => p - q)[x.length >> 1];
    // a song's beats inside the blend, on the mix's clock
    const heard = (beats, clock) => beats.filter((t) => t >= clock(0) - 0.1 && t <= clock(ck.D) + 0.1).map((t) => {
      let lo = -1, hi = ck.D + 1;
      for (let k = 0; k < 40; k++) { const x = (lo + hi) / 2; if (clock(x) < t) lo = x; else hi = x; }
      return (lo + hi) / 2;
    });
    const a = heard(cur.tailBeats.beats, ck.out), b = heard(next.headBeats.beats, ck.in);
    if (a.length < BEAT_GAP_MIN_BEATS || b.length < BEAT_GAP_MIN_BEATS) return 0;
    // each beat of the next song to the nearest of the playing one (the other way round where the playing one has far fewer)
    const fewer = a.length < b.length * 0.75, [each, of, sign] = fewer ? [a, b, -1] : [b, a, 1];
    const gaps = each.map((t) => sign * of.reduce((d, u) => (Math.abs(t - u) < Math.abs(d) ? t - u : d), Infinity));
    const gap = mid(gaps), spread = mid(gaps.map((d) => Math.abs(d - gap)));
    if (spread > BEAT_GAP_SPREAD || Math.abs(gap) > BEAT_GAP_MAX || (gap < BEAT_GAP_LATE && gap > -BEAT_GAP_EARLY)) return 0;
    // (the gap is in the mix's seconds: times the next song's own speed there)
    const shift = Math.round(((gap * (ck.in(ck.D) - ck.in(0))) / ck.D) * 1e4) / 1e4;
    return m.mixInTrackTime + shift >= 0 ? shift : 0;
  }
  // a blend's mix-in moves to the kicks unless the user placed it (editor.md §6)
  const BEAT_GAP_MATCH = 0.3;   // under this the kicks don't say the songs line up
  const kickLockAllowed = (m) => m?.style === 'blend' && !m.windowIn;
  function kickLock(m, outSide, inSide) {
    if (m.windowIn) return { none: 'the mix-in was placed in the editor' };
    if (m.style !== 'blend' || !(m.beatSec > 0)) return null;
    const own = kickMatch(m, outSide, inSide);
    // the start the measured beats point to, where the real kicks agree with it much better
    if (m.beatShift && own.asPlanned != null && m.mixInTrackTime + m.beatShift >= 0) {
      const at = kickMatch({ ...m, mixInTrackTime: m.mixInTrackTime + m.beatShift }, outSide, inSide);
      if (at.asPlanned != null) {
        const got = at.shift ? at.score : at.asPlanned, gain = Math.round((got - own.asPlanned) * 1000) / 1000;
        if (got > (own.shift ? own.score : own.asPlanned) && kickMoves(got, gain)) return { shift: m.beatShift + (at.shift || 0), score: got, gain, beats: true };
      }
    }
    // the kicks can't be compared: the measured beats, where they are steadily apart
    if (!own.shift && m.beatGap && (own.asPlanned ?? 0) < BEAT_GAP_MATCH) return { shift: m.beatGap, beats: true, score: own.asPlanned ?? null };
    const { asPlanned: _, ...rest } = own;
    return rest;
  }
  // The two songs' kicks over a blend: the shift that lines them up, or `none` with the reason; `asPlanned`: how well
  // they match without it
  function kickMatch(m, outSide, inSide) {
    const interval = m.beatSec;
    const ck = blendClocks(m), context = KICK_CONTEXT_BEATS * interval;
    const outAt = kickOnsets(outSide, ck.out(-context) - 0.05, ck.out(ck.D + context) + 0.05);
    const inAt = kickOnsets(inSide, ck.in(-context) - 0.05, ck.in(ck.D + context) + 0.05);
    if (!outAt || !inAt) return { none: 'not enough audio' };
    const sums = [new Float64Array(KICK_BINS), new Float64Array(KICK_BINS)], counts = [new Uint32Array(KICK_BINS), new Uint32Array(KICK_BINS)];
    const steps = Math.floor((ck.D + 2 * context) / KICK_HOP);
    for (let s = 0; s < steps; s++) {
      const t = -context + s * KICK_HOP, o = ck.out(t);
      const ph = (o - m.mixOutTrackTime) / interval;
      const bin = Math.min(KICK_BINS - 1, Math.floor((ph - Math.floor(ph)) * KICK_BINS));
      const vo = outAt(o), vi = inAt(ck.in(t));
      if (vo != null) { sums[0][bin] += vo; counts[0][bin]++; }
      if (vi != null) { sums[1][bin] += vi; counts[1][bin]++; }
    }
    const profile = (k) => {
      const means = Array.from(sums[k], (v, i) => v / Math.max(1, counts[k][i]));
      const mean = means.reduce((s, v) => s + v, 0) / KICK_BINS, peak = Math.max(...means);
      return counts[k].every((c) => c > 0) && mean > 0 && peak > 2 * mean ? means.map((v) => v - mean) : null;
    };
    const L = profile(0), R = profile(1);
    if (!L || !R) return { none: 'no clear kick' };
    const norm = Math.sqrt(L.reduce((s, v) => s + v * v, 0) * R.reduce((s, v) => s + v * v, 0));
    if (!(norm > 0)) return { none: 'no clear kick' };
    const score = (sh) => { let s = 0; for (let b = 0; b < KICK_BINS; b++) s += L[b] * R[(((b + sh) % KICK_BINS) + KICK_BINS) % KICK_BINS]; return s / norm; };
    let best = 0;
    for (let sh = -KICK_LIMIT; sh <= KICK_LIMIT; sh++) if (score(sh) > score(best)) best = sh;
    const r = (v) => Math.round(v * 1000) / 1000, got = { score: r(score(best)), gain: r(score(best) - score(0)), asPlanned: r(score(0)) };
    if (Math.abs(best) >= KICK_LIMIT || !kickMoves(got.score, got.gain)) return { none: 'the kicks already line up, or match too loosely', ...got };
    // positive: the next song's kick comes late, so its cue moves on
    return { shift: (best / KICK_BINS) * interval * ck.inPerOut, ...got };
  }

  // The song with its length cut to where its music ends (analysis
  // contentEndSec), when there's real silence after it; never over 20 s cut.
  function musicEnd(a) {
    const end = a.contentEndSec;
    if (!(end > 0) || end >= a.durationSec - 1) return a;
    return { ...a, durationSec: Math.max(end, a.durationSec - 20) };
  }

  // Where a filter mix, an echo out or a ladder move leaves (versions.md "The exit search"): candidates over
  // the playing song's last min(60 s, 40%), each a mix-out on its end grid, scored;
  // null when none fits (the natural point then).
  const ANCHOR_SEARCH_SEC = 60, ANCHOR_SEARCH_SHARE = 0.4, ANCHOR_SIDE_SEC = 2, ANCHOR_STEP_SEC = 0.5;
  const NOVELTY_MIN = 0.14, NOVELTY_MERGE_SEC = 4, AUDIBLE_SHARE = 0.1;
  const OUTRO_BELOW = 0.6, OUTRO_MIN_SEC = 6, OUTRO_NOT_BEFORE = 0.6, OUTRO_MAX_EARLY_SEC = 20;
  const ANCHOR_SOURCE = { change: 4, outro: 4, end: 3, downbeat: 2 };
  // the loudness curve as amplitude (0.1 s steps), mean over [from, to)
  function ampMean(a, from, to) {
    const c = a?.loudnessCurve;
    if (!c?.values?.length) return null;
    const i0 = Math.max(0, Math.floor((from - c.start) / c.step)), i1 = Math.min(c.values.length, Math.ceil((to - c.start) / c.step));
    if (i1 <= i0) return null;
    let s = 0;
    for (let i = i0; i < i1; i++) s += 10 ** (c.values[i] / 20);
    return s / (i1 - i0);
  }
  // the song's 85th-percentile second (amplitude): its usual level
  const levelCache = new WeakMap();
  function usualLevel(a) {
    if (levelCache.has(a.loudnessCurve)) return levelCache.get(a.loudnessCurve);
    const xs = [];
    for (let t = 0; t + 1 <= a.durationSec; t += 1) { const v = ampMean(a, t, t + 1); if (v != null) xs.push(v); }
    xs.sort((x, y) => x - y);
    const v = xs.length ? xs[Math.min(xs.length - 1, Math.floor(xs.length * 0.85))] : null;
    levelCache.set(a.loudnessCurve, v);
    return v;
  }
  // the audible end: the last half second at a tenth of the usual level, within the music
  function audibleEnd(a, level) {
    let end = Math.min(musicEnd(a).durationSec, a.durationSec - 0.3);
    while (end > a.durationSec / 2 && (ampMean(a, end - ANCHOR_STEP_SEC, end) ?? 0) < AUDIBLE_SHARE * level) end -= ANCHOR_STEP_SEC;
    return end;
  }
  const meanOf = (xs) => xs.reduce((s, v) => s + v, 0) / xs.length;
  // Only `lo` moves with the playhead, and the planner asks every tick (the blend, the filter mix and
  // the echo out each) on a fresh copy of the song (asOutgoing, musicEnd spread it): the candidates and
  // their scores are kept by the loudness curve and what else they read, as carveSung's are. Worked
  // out each tick, they were 85% of a plan, 10-20 ms every 150 ms on the real pairs (2026-11-26).
  const anchorMemo = new WeakMap();   // loudnessCurve -> { bass, vocals, sung, byKey: Map(key -> scored candidates) }
  function anchoredMixOut(cur, g, span, lo) {
    if (!hasCurves(cur)) return null;
    const sung = lyricSpans(cur);
    let memo = anchorMemo.get(cur.loudnessCurve);
    if (!memo || memo.bass !== cur.bassCurve || memo.vocals !== cur.vocals || memo.sung !== sung) {
      memo = { bass: cur.bassCurve, vocals: cur.vocals, sung, byKey: new Map() };
      anchorMemo.set(cur.loudnessCurve, memo);
    }
    const key = [cur.durationSec, cur.contentEndSec, cur.gridConfidence, g.downbeatSec, g.barSec, g.beatSec, g.phraseSec, span].join('|');
    let scored = memo.byKey.get(key);
    if (!scored) {
      scored = anchorCandidates(cur, g, span, sung);
      if (memo.byKey.size >= 16) memo.byKey.clear();
      memo.byKey.set(key, scored);
    }
    let best = null;
    for (const c of scored) {
      if (c.start < lo - 1e-6) continue;
      if (!best || c.raw > best.score + 1e-9) best = c;
    }
    return best && { kind: best.kind, sec: best.sec, mixOut: best.start, score: best.score };
  }
  // anchoredMixOut's candidates that fit wherever the playhead is, each with its score
  function anchorCandidates(cur, g, span, sung) {
    const level = usualLevel(cur);
    if (!(level > 0)) return [];
    const dur = cur.durationSec;
    const audible = audibleEnd(cur, level);
    const from = Math.max(dur / 2, audible - Math.min(ANCHOR_SEARCH_SEC, ANCHOR_SEARCH_SHARE * dur));
    const E = (x, y) => Math.min(1.5, (ampMean(cur, x, y) ?? 0) / level);
    const L = (x, y) => Math.min(1.5, bassMean(cur, x, y) ?? 0);
    const V = (x, y) => voiceRisk(cur, x, y, sung) ?? 0;
    // how steady the energy is over [x, x + 2 s): 1 - 2 x its spread in half seconds
    const steady = (x) => { const e = [0, 1, 2, 3].map((k) => E(x + k * 0.5, x + k * 0.5 + 0.5)), m = meanOf(e); return clamp(1 - 2 * Math.sqrt(meanOf(e.map((v) => (v - m) ** 2))), 0, 1); };
    const nearestDownbeat = (t) => g.downbeatSec + Math.round((t - g.downbeatSec) / g.barSec) * g.barSec;
    const grid = clamp(cur.gridConfidence ?? 0, 0, 1);
    const cands = [];
    // a section change: the novelty (energy 0.55, low end 0.25, voice 0.2), the 2 s after against the 2 s before
    const frames = [];
    for (let t = from + ANCHOR_SIDE_SEC; t <= audible - ANCHOR_SIDE_SEC; t += ANCHOR_STEP_SEC) {
      const a0 = t - ANCHOR_SIDE_SEC, b1 = t + ANCHOR_SIDE_SEC;
      const n = Math.abs(E(t, b1) - E(a0, t)) / 1.5 * 0.55 + Math.abs(L(t, b1) - L(a0, t)) / 1.5 * 0.25 + Math.abs(V(t, b1) - V(a0, t)) * 0.2;
      frames.push({ t, n: clamp(n, 0, 1) });
    }
    const peaks = [];
    for (let i = 1; i < frames.length - 1; i++) {
      const f = frames[i];
      if (f.n < NOVELTY_MIN || f.n < frames[i - 1].n || f.n < frames[i + 1].n) continue;
      const last = peaks[peaks.length - 1];
      if (last && f.t - last.t < NOVELTY_MERGE_SEC) { if (f.n > last.n) peaks[peaks.length - 1] = f; continue; }
      peaks.push(f);
    }
    for (const p of peaks) {
      const end = nearestDownbeat(p.t), stab = Math.max(steady(p.t - ANCHOR_SIDE_SEC), steady(p.t));
      cands.push({ kind: 'change', sec: end, end, conf: clamp(p.n * 0.65 + grid * 0.2 + stab * 0.15, 0, 1), stab });
    }
    // the outro: energy over 3 s under 0.6 of the body's median to the end, 6 s or
    // more; the blend ENDS on the phrase that opens it (else the first beat in it), so the next song
    // is in by the time the playing one drops. Its music doesn't count as cut.
    // Found by walking back from the end, second by second, while it stays under that limit.
    const secs = [];
    for (let t = 0; t + 1 <= audible; t += 1) secs.push(ampMean(cur, t, t + 1) ?? 0);
    const body = [...secs].sort((x, y) => x - y)[Math.floor(secs.length / 2)];
    const smooth = (i) => meanOf(secs.slice(Math.max(0, i - 1), Math.min(secs.length, i + 2)));
    let o = secs.length - 1;
    while (o >= 0 && smooth(o) < OUTRO_BELOW * body) o--;
    o++;
    let keepUntil = audible;   // the music a blend ending early cuts: up to the outro
    if (body > 0 && secs.length - o >= OUTRO_MIN_SEC && o >= OUTRO_NOT_BEFORE * dur && o >= audible - OUTRO_MAX_EARLY_SEC) {
      const phrase = g.downbeatSec + Math.floor((o + 2 * g.beatSec - g.downbeatSec) / g.phraseSec) * g.phraseSec;
      const start = o - phrase <= g.barSec ? phrase : g.downbeatSec + Math.ceil((o - g.downbeatSec) / g.beatSec) * g.beatSec;
      const drop = 1 - meanOf(secs.slice(o)) / body, stab = steady(start);
      cands.push({ kind: 'outro', sec: start, end: start, conf: clamp(drop * 0.65 + grid * 0.2 + stab * 0.15, 0, 1), stab });
      keepUntil = Math.min(audible, start);
    }
    // the end of the music (today's point), and each downbeat in the search as downbeat evidence
    const natural = naturalMixOut(g, musicEnd(cur), span) + span;
    cands.push({ kind: 'end', sec: natural, end: natural, conf: 0.5, stab: steady(natural - ANCHOR_SIDE_SEC) });
    for (let t = g.downbeatSec + Math.ceil((from - g.downbeatSec) / g.barSec) * g.barSec; t <= audible; t += g.barSec) {
      const stab = steady(t - ANCHOR_SIDE_SEC);
      cands.push({ kind: 'downbeat', sec: t, end: t, conf: Math.min(0.6, grid * 0.35 + stab * 0.35 + (1 - V(t - 1, t + 1)) * 0.3), stab });
    }
    // the score; the blend must fit before the audible end, cut at most 12 s of the music before
    // the outro (all of it without one), start past half the song
    const scored = [];
    for (const c of cands) {
      const start = c.end - span;
      const cut = Math.max(0, keepUntil - c.end);
      if (start < dur / 2 || c.end > audible + 1e-6 || c.end > dur - 0.3 || cut > MAX_DISCARD_SEC) continue;
      const risk = voiceRisk(cur, c.end - 1.5, c.end, sung);
      const clean = risk == null ? 0.35 : 1 - risk;
      const score = ANCHOR_SOURCE[c.kind] / 4 * 0.2 + c.conf * 0.55 + c.stab * 0.15 + clean * 0.1 - cut / MAX_DISCARD_SEC * 0.15;
      scored.push({ kind: c.kind, sec: Math.round(c.sec * 1000) / 1000, start, raw: score, score: Math.round(score * 1000) / 1000 });
    }
    return scored;
  }

  // ───────── one search for the blend (versions.md "Where the blend sits") ─────────
  // Every exit, entry and length of a beat-matched blend scored together, best first; the blend plays
  // at the best one still ahead of the playhead.
  const AUTO_BARS = [8, 4];
  const SPOT_LENGTH = { usual: { 8: 1.2, 4: 0.7 }, calm: { 8: 1.2, 4: 0.6 }, short: { 8: 0.6, 4: 0.8 } };
  const SPOT_MAX_SEC = 34, MAX_NEXT_SHARE = 0.4;                      // the longest blend: seconds, share of the next song
  const SPOT_LOST_SEC = 24, SPOT_PAST_SEC = 0.25;                     // it ends this long before A's audible end, or after it
  const SPOT_SKIP_SEC = 60, SPOT_SHIFT_BARS = [-8, -4, 4, 8];         // how far into B an entry may lie; the entries' shifts
  const CALM_ENERGY = 0.7, ENERGY_WINDOW_BEATS = 8, LONG_INTRO_BARS = 16;
  const SPOT_STEP_SEC = 0.1, SPOT_BASS = 0.3, SPOT_GAP_AFTER_SEC = 8;   // bass gaps are looked for up to 8 s past the blend
  const SPOT_FULL = 0.6;                                              // a song at full strength: over this share of its usual level
  const spotMemo = new WeakMap();   // A's loudness curve -> its last search (the planner asks every tick)
  const hasCurves = (a) => !!(a.loudnessCurve?.values?.length && a.bassCurve?.values?.length);
  const fullEnergyPhrase = (a, g) => phraseAtOrAfter(g, Math.max(a.introEndSec ?? 0, g.downbeatSec));
  // both songs under 0.7 of their mean energy where they'd naturally join
  function calmJoin(cur, next, g, tg) {
    const join = cur.durationSec - g.barSec, window = ENERGY_WINDOW_BEATS * g.beatSec;
    return (energyShare(cur, join - window, join) ?? 1) < CALM_ENERGY && (energyShare(next, tg.downbeatSec, tg.downbeatSec + window) ?? 1) < CALM_ENERGY;
  }
  const longIntro = (next, tg) => (next.introEndSec ?? 0) - tg.downbeatSec >= LONG_INTRO_BARS * tg.barSec - 1e-6;
  // The length where the search isn't asked or finds no spot: 2 bars for clashing keys (4 where 2 are under
  // 4 s), else 4, doubled where both songs are calm and, with a preset picked, for a long intro, as far as 2 s a bar allows
  function plainBars(cur, next, g, tg, clashing, preset) {
    if (clashing) return 2 * g.barSec >= 4 ? 2 : 4;
    const want = 4 * (calmJoin(cur, next, g, tg) ? 2 : 1) * (preset && longIntro(next, tg) ? 2 : 1);
    const fits = (b) => b <= want && b * g.barSec <= Math.min(2 * want, next.durationSec * MAX_NEXT_SHARE) + 1e-6;
    return [16, 8].find(fits) ?? 4;
  }
  function bestSpot(cur, next, g, tg, inPerOut, lo, lengths, set, short, apart) {
    const sung = { out: lyricSpans(cur), in: lyricSpans(next) };
    const read = [next.loudnessCurve, cur.vocals, next.vocals, sung.out, sung.in, cur.durationSec, cur.contentEndSec,
      g.downbeatSec, g.barSec, tg.downbeatSec, tg.barSec, inPerOut, short, set, apart, lengths.join()];
    let m = spotMemo.get(cur.loudnessCurve);
    if (!m || read.some((x, i) => x !== m.read[i])) {
      m = { read, spots: blendSpots(cur, next, g, tg, inPerOut, lengths, set, short, apart, sung) };
      spotMemo.set(cur.loudnessCurve, m);
    }
    return m.spots.find((s) => s.mixOut >= lo - 1e-6) ?? null;
  }
  function blendSpots(cur, next, g, tg, inPerOut, lengths, set, short, apart, sung) {
    const level = usualLevel(cur), end = audibleEnd(cur, level);
    // both songs' voice (1 sung, 0 not, NaN unknown) and bass (1 there, 0 not) every SPOT_STEP_SEC
    const sample = (a, f) => Float32Array.from({ length: Math.ceil(a.durationSec / SPOT_STEP_SEC) }, (_, i) => f(a, i * SPOT_STEP_SEC));
    const voice = (spans) => (a, t) => { const v = vocalAt(a, t, spans); return v == null ? NaN : +(v >= VOCAL_SUNG); };
    const bass = (a, t) => +((bassMean(a, t, t + SPOT_STEP_SEC) ?? 0) >= SPOT_BASS);
    const songs = { voiceA: sample(cur, voice(sung.out)), voiceB: sample(next, voice(sung.in)), bassA: sample(cur, bass), bassB: sample(next, bass) };
    // (keys apart only: where each song is at full strength)
    const strong = (a, usual) => sample(a, (_, t) => +((ampMean(a, t, t + SPOT_STEP_SEC) ?? 0) > SPOT_FULL * usual));
    if (apart) Object.assign(songs, { fullA: strong(cur, level), fullB: strong(next, usualLevel(next)) });
    // a section change at t, 0 to 1: the 2 s after it against the 2 s before, in level and in bass
    const loud = (x, y) => Math.min(1.5, (ampMean(cur, x, y) ?? 0) / level), low = (x, y) => Math.min(1.5, bassMean(cur, x, y) ?? 0);
    const step = (f, t) => Math.abs(f(t, t + 2) - f(t - 2, t)) / 1.5;
    const change = (t) => Math.min(1, (0.65 * step(loud, t) + 0.35 * step(low, t)) / 0.3);
    // both songs calm at their natural join, or a long intro: a long blend suits them
    const calm = calmJoin(cur, next, g, tg) || longIntro(next, tg);
    const weight = SPOT_LENGTH[short ? 'short' : calm ? 'calm' : 'usual'];
    const lastIn = Math.min(next.durationSec * MAX_IN_SKIP, SPOT_SKIP_SEC);
    // the seconds B sings before t: lost when it comes in there
    const sungB = new Float32Array(songs.voiceB.length + 1);
    songs.voiceB.forEach((v, i) => { sungB[i + 1] = sungB[i] + (v > 0 ? SPOT_STEP_SEC : 0); });
    const sungBefore = (t) => sungB[clamp(Math.round(t / SPOT_STEP_SEC), 0, songs.voiceB.length)];
    const spots = [];
    for (const bars of lengths) {
      const span = bars * g.barSec;
      // the entries: B's full-energy phrase at the blend's end, B's first downbeat, and both shifted
      const landing = fullEnergyPhrase(next, tg) - span * inPerOut, start = tg.downbeatSec;
      const entries = [[landing, 0.4], [start, 0.3], ...SPOT_SHIFT_BARS.flatMap((n) => [[landing + n * tg.barSec, 0], ...(n < 0 ? [[start - n * tg.barSec, 0]] : [])])]
        .filter(([t]) => t >= start - 1e-6 && t <= lastIn + 1e-6 && t + span * inPerOut <= next.durationSec - 0.3);   // (a long set length has to fit a short song)
      const lastOut = downbeatAtOrBefore(g, Math.min(end + SPOT_PAST_SEC, cur.durationSec - 0.3) - span);
      // in the last 30% of the song; a length set or picked that is too long for that starts as late as it fits
      const late = cur.durationSec * 0.7, firstOut = set ? Math.max(cur.durationSec / 2, Math.min(late, lastOut)) : late;
      for (let mixOut = lastOut; mixOut >= firstOut && end - mixOut - span <= SPOT_LOST_SEC; mixOut -= g.barSec) {
        const lost = Math.max(0, end - mixOut - span);
        const exit = (weight[bars] ?? 0) + 0.6 * change(mixOut) + 0.4 * change(mixOut + span)
          - 0.03 * Math.max(0, lost - 6) - 0.6 * (voiceRisk(cur, mixOut + span - 1.5, mixOut + span, sung.out) ?? 0);
        for (const [mixIn, bonus] of entries) {
          const { clash, gap, full } = meeting(songs, mixOut, mixIn, span, inPerOut);
          if (clash > V2_CLASH_MAX) continue;
          const score = exit + bonus - 5 * clash - 0.2 * full - 0.2 * Math.max(0, gap - 2)
            - 0.03 * Math.max(0, mixIn - start - 16) - 0.1 * Math.max(0, mixIn - 30) - 0.06 * Math.max(0, sungBefore(mixIn) - 1);
          spots.push({ bars, mixOut, mixIn, clash, score: Math.round(score * 1e6) / 1e6 });   // (equal scores: the first one tried)
        }
      }
    }
    return spots.sort((x, y) => y.score - x.score);
  }
  // How two songs meet over a blend: the share both sing (0 where the masks know under half of it), the
  // longest stretch without bass: A's until the middle, B's from there to SPOT_GAP_AFTER_SEC past it, and
  // the seconds both are at full strength (0 unless their keys are apart)
  function meeting({ voiceA, voiceB, bassA, bassB, fullA, fullB }, mixOut, mixIn, span, inPerOut) {
    const steps = Math.ceil(span / SPOT_STEP_SEC - 1e-6), half = steps / 2, all = steps + SPOT_GAP_AFTER_SEC / SPOT_STEP_SEC;
    let both = 0, known = 0, run = 0, gap = 0, full = 0;
    for (let k = 0; k < all; k++) {
      const i = Math.floor(mixOut / SPOT_STEP_SEC + k), j = Math.floor(mixIn / SPOT_STEP_SEC + k * inPerOut);
      if (k < steps && voiceA[i] >= 0 && voiceB[j] >= 0) { known++; both += voiceA[i] * voiceB[j]; }
      if (fullA && k < steps && fullA[i] && fullB[j]) full++;
      run = (k < half ? bassA[i] : bassB[j]) ? 0 : run + 1;
      if (run > gap) gap = run;
    }
    return { clash: known >= steps / 2 ? both / known : 0, gap: gap * SPOT_STEP_SEC, full: full * SPOT_STEP_SEC };
  }

  // capIncomingSkip: the cue pulled back by whole bars to within a quarter of the song.
  function capIncomingSkip(next, toGrid, mixIn) {
    const cap = next.durationSec > 0 ? next.durationSec * MAX_IN_SKIP : Infinity;
    if (mixIn <= cap) return mixIn;
    return Math.max(toGrid.downbeatSec, mixIn - Math.ceil((mixIn - cap) / toGrid.barSec) * toGrid.barSec);
  }

  // Where a song is sung, from its synced lyrics (the lyrics panel's lookup,
  // as the loop mix uses): asked for once per song, answered on a later
  // plan (the plan is redone every tick until the outro is asked for);
  // until then, and for songs without synced lyrics, the vocal mask. Not
  // for a music video: its audio rarely runs on the song's lyric times.
  const sungCache = new Map();   // id -> { spans: array | null | 'pending', at, tries }
  const SUNG_RETRY_MS = 60000;   // no lyrics found: asked once more after this long (a slow lookup), then never
  let askLyrics = true;          // false in a trial plan (freshPlan): only lyrics already known are read
  function lyricSpans(a) {
    if (!a || a.stub || a.musicVideo || !a.fileKey) return null;
    const id = a.fileKey;
    const known = sungCache.get(id);
    if (!askLyrics) return Array.isArray(known?.spans) ? carveSung(known.spans, a) : null;
    if (!known || (known.spans === null && known.tries < 2 && Date.now() - known.at > SUNG_RETRY_MS)) {
      const me = { spans: 'pending', at: Date.now(), tries: (known?.tries ?? 0) + 1 };
      sungCache.set(id, me);
      // (no lyrics, or an entry since dropped, changes no plan)
      const got = (s) => { me.spans = s ?? null; me.at = Date.now(); if (Array.isArray(s) && sungCache.get(id) === me) planRev++; };
      sungSpans(id).then(got, () => got(null));
      while (sungCache.size > 24) sungCache.delete(sungCache.keys().next().value);
    }
    const s = sungCache.get(id).spans;
    return Array.isArray(s) ? carveSung(s, a) : null;
  }

  // Sung or not at song second t: 1/0 from lyric lines when the song has
  // them, else the vocal mask (0..1 per ~23 ms frame); null
  // where neither knows. A mask value that isn't a number doesn't know either
  // (NaN gets past clamp's Math.min/Math.max, and voiceRisk read it as sung).
  function vocalAt(a, t, spans = null) {
    if (spans) return spans.some(([x, y]) => t >= x && t < y) ? 1 : 0;
    for (const w of a.vocals ?? []) {
      const i = Math.round((t - w.startSec) * w.fps);
      if (i >= 0 && i < w.curve.length) return Number.isFinite(w.curve[i]) ? w.curve[i] : null;
    }
    return null;
  }

  // simultaneousVocalFraction: the share of the blend where both songs
  // sing. [inPerOut]: incoming song seconds per outgoing song second. null
  // when the masks cover under half of it.
  function vocalOverlap(cur, next, mixOut, outSpan, mixIn, inPerOut, sung = {}) {
    let both = 0, n = 0, steps = 0;
    for (let t = mixOut; t < mixOut + outSpan; t += 0.05) {
      steps++;
      const a = vocalAt(cur, t, sung.out), b = vocalAt(next, mixIn + (t - mixOut) * inPerOut, sung.in);
      if (a == null || b == null) continue;
      n++;
      if (a >= VOCAL_SUNG && b >= VOCAL_SUNG) both++;
    }
    return steps && n >= steps * 0.5 ? both / n : null;
  }

  // AutoMix's fallback: a plain equal-power fade of the user's crossfade length
  // (12 s when none is given), no beatmatch, no EQ.
  // AutoMix put it on the last 12 s before the outro; here, like the
  // blend, it ends with the song.
  // Automix v2's "beatmatch or do nothing" (a hand-over at the boundary): two
  // beats that can't be matched are never laid over each other. The playing
  // song runs to where its music ends and the next starts from its beginning,
  // with a short fade between (the fallback ladder adds more ways later).
  // Automix v2, a pair too far apart in tempo to beatmatch (versions.md "Tempo too far
  // apart"): the beatless bridge, else a filter mix at an anchor, else (both would sing
  // over the filter mix) an echo out at one, else the hand-over.
  function unmatchedMix(cur, next, fromGrid, toGrid, pos, earliest, why) {
    const b = beatlessBridge(cur, next);
    if (!b.none && b.mixOut >= earliest) return handoff(cur, next, earliest, why);
    const lo = Math.max(earliest, pos), avoid = avoidedMove();
    const fWhy = `${why}: a filter mix (no beat match)`;
    const s = segue(cur, next, fromGrid, earliest, why);
    if (s) return s;
    const f = filterMix(cur, next, fromGrid, toGrid, filterBars(), pos, earliest, fWhy, lo);
    if (f.style === 'filter' && f.clash <= V2_CLASH_MAX && avoid !== 'filter') return f;
    const search = f.style === 'filter' && avoid !== 'filter' && !pinnedBars;
    const sang = f.style !== 'filter' ? '' : avoid === 'filter' ? ', a filter mix the last two times' : f.clash > V2_CLASH_MAX ? `, both would sing ${Math.round(f.clash * 100)}% of a filter mix` : '';
    // (no echo out at a playlist speed, spotify-mixes.md rule 10: it plays B at x1, a 'blend' that plan()'s speeds pass over)
    const e = avoid === 'echo' || planSpeed ? null : echoOut(cur, next, fromGrid, toGrid, lo, `${why}${sang}: an echo out (no beat match)`);
    if (e) return e;
    // no echo out: a shorter filter mix, or one further back, then an echo out up to 24 s back
    const q2 = search ? quieterFilter(cur, next, fromGrid, toGrid, f, pos, earliest, fWhy, lo, 2) : null;
    if (q2) return q2;
    const e2 = avoid === 'echo' || planSpeed ? null : echoOut(cur, next, fromGrid, toGrid, lo, `${why}${sang}: an echo out (no beat match, the song sings to its end)`, V2_LAST_REACH_SEC);
    return e2 ?? handoff(cur, next, earliest, `${why}${sang}, and no ${avoid === 'echo' ? 'third echo out in a row or ' : ''}filter mix${planSpeed ? ' (no echo out at a playlist speed)' : ' or echo out'} fits`);
  }
  // A filter mix whose two songs sang at once: the same exit with fewer bars (down to `min`), then
  // exits up to 12 s of music earlier (MAX_DISCARDED_MUSIC_SECONDS), each length longest first;
  // the first where they sing under V2_CLASH_MAX of it; tried after the echo out, which has
  // no voices over each other (Spotify's mixes, 331 pairs: 4 bars a fifth of the time, 2 bars 4%).
  function quieterFilter(cur, next, g, toGrid, f, pos, earliest, reason, lo, min) {
    const lengths = [f.bars, 4, 2].filter((b, i, a) => b <= f.bars && b >= min && a.indexOf(b) === i);
    for (let k = 0; k * g.barSec <= MAX_DISCARD_SEC; k++) {
      for (const bars of lengths) {
        if (!k && bars === f.bars) continue;
        const at = f.mixOutTrackTime + (f.bars - bars) * g.barSec - k * g.barSec;
        if (at < lo - 1e-6) continue;
        const c = filterMix(cur, next, g, toGrid, bars, pos, earliest, `${reason} (${bars} bars${k ? `, exit ${k} bar${k === 1 ? '' : 's'} earlier` : ''}, off a sung line)`, null, true, at);
        if (c.style === 'filter' && c.bars === bars && c.clash <= V2_CLASH_MAX) return c;
      }
    }
    return null;
  }
  // No blend fits (both sing over it, or there's no room): an echo out, the playing
  // song's dry sound gone on the catch, before a straight hand-over (2026-12-01)
  function echoOrHandoff(cur, next, fromGrid, toGrid, pos, earliest, why) {
    const avoid = avoidedMove();
    const lo = Math.max(earliest, pos), no = avoid === 'echo' || planSpeed;
    const e = no ? null : echoOut(cur, next, fromGrid, toGrid, lo, `${why}: an echo out`)
      ?? echoOut(cur, next, fromGrid, toGrid, lo, `${why}: an echo out (the song sings to its end)`, V2_LAST_REACH_SEC);
    return e ?? handoff(cur, next, earliest, `${why}, and no echo out fits`);
  }
  // Echo out (editor.md §5): the beat before the catch (a bar line,
  // at an anchor) is fed to a 1-beat delay with feedback 0.53; the playing song's dry sound is
  // cut on the catch in 10 ms and the next song comes in there at full level on its first
  // downbeat (its first 10 s; else from its start), at its own speed, under 8 beats of echo.
  // The repeated beat may not be sung; at most 12 s of music earlier than the anchor (`reach`:
  // 24 s as the last try before a hand-over, V2_LAST_REACH_SEC).
  const ECHO_BEATS = 8, ECHO_FEEDBACK = 0.53, ECHO_CUT_SEC = 0.01, ECHO_FIRST_BEAT_MAX_SEC = 10;
  function echoOut(cur, next, g, toGrid, lo, reason, reach = MAX_DISCARD_SEC) {
    const beats = pinnedBars ? pinnedBars * 4 : ECHO_BEATS;   // a length picked: the echo runs it
    const beat = g.beatSec, D = beats * beat, sung = lyricSpans(cur);
    const end = Math.min(musicEnd(cur).durationSec, cur.durationSec - 0.3);
    const a = anchoredMixOut(cur, g, beat, lo);
    const bar = (t) => g.downbeatSec + Math.floor((t - g.downbeatSec + 1e-6) / g.barSec) * g.barSec;
    const first = a ? bar(a.mixOut + beat) : bar(end - beat);
    // the anchor's bar, then the nearest bars either side (earlier first), within 12 s of it
    for (let j = 0; j <= 2 * Math.floor(reach / g.barSec); j++) {
      const k = j % 2 ? (j + 1) / 2 : -j / 2;   // 0, 1, -1, 2, -2, ...: k bars earlier
      const c = first - k * g.barSec;
      if (c - beat < lo - 1e-6 || c < cur.durationSec / 2 || c + D > cur.durationSec - 0.3 || c > end) continue;
      if ((voiceRisk(cur, c - beat, c, sung) ?? 0) >= SWAP_CLEAR) continue;   // the beat that repeats is sung
      const mixIn = toGrid && toGrid.downbeatSec <= ECHO_FIRST_BEAT_MAX_SEC ? toGrid.downbeatSec : 0;
      const inTime = mixIn > 0 || toGrid?.downbeatSec === 0
        ? echoOnNext(beat, toGrid).find((e) => c - e.fromSec >= lo - 1e-6 && !((voiceRisk(cur, c - e.fromSec, c - e.fromSec + beat, sung) ?? 0) >= SWAP_CLEAR)) : null;
      return {
        style: 'blend', shape: 'echo', fallback: false,
        reason: `${reason}${k ? ` (${Math.abs(k)} bar${Math.abs(k) === 1 ? '' : 's'} ${k > 0 ? 'earlier' : 'later'}, off a sung beat)` : ''}`,
        v2: true, clash: 0, vocalsBy: null, keyClash: null,
        ...(a ? { anchor: { kind: a.kind, sec: a.sec, score: a.score } } : {}),
        echo: { beats, delaySec: beat, feedback: ECHO_FEEDBACK, cutSec: ECHO_CUT_SEC, ...(inTime ? { ...inTime, beats: D / inTime.delaySec } : {}) },
        glide: null, subBassContrast: null, swapAt: null, swapMoved: null, harmonic: null, trim: null,
        mixOutTrackTime: c, durationSec: D, mixInTrackTime: mixIn, rate: 1,
        outRate: 1, rampBeats: 0, rampSongSec: 0, beatSec: beat,
        bars: beats / 4, swapDb: 0, barSec: g.barSec, bpm: g.bpm, outBpm: g.bpm, inBpm: toGrid?.bpm ?? null,
      };
    }
    return null;
  }
  // The echo in the next song's beat (it plays at its own speed from the catch on): the repeats (`delaySec`) that beat
  // apart, or half or double it, whichever is nearest the playing song's. The first one lands on the catch, and what
  // is fed starts on a beat of the playing song: `fromSec` before the catch, whole beats, held back `preSec`; no longer
  // than a beat or a repeat (`feedSec`). Repeats longer than a beat need the beat before the last too; where that one
  // is sung, half of them (second in the list) take the last beat alone.
  function echoOnNext(beat, toGrid) {
    if (!(toGrid?.beatSec > 0)) return [];
    const far = (x) => Math.abs(Math.log(x / beat)), near = [0.5, 1, 2].map((k) => k * toGrid.beatSec).sort((a, b) => far(a) - far(b))[0];
    return (near > beat + 1e-6 ? [near, near / 2] : [near]).map((delaySec) => {
      const fromSec = Math.ceil(delaySec / beat - 1e-6) * beat;
      return { delaySec, fromSec, preSec: Math.max(0, fromSec - delaySec), feedSec: Math.min(beat, delaySec) };
    });
  }
  // The adlib outro: from `time` to the music's end the voice
  // never pauses 2 s for a line to finish, while the beat is gone over the last 4 s (beat presence
  // under 0.5 at 2 s and at 0.5 s before the end). Any exit cuts such a voice, the song's own end
  // included, so an exit may cut it (versions.md "Adlib outro").
  const SINGS_OUT_TAIL_SEC = 4, LINE_PAUSE_SEC = 2;
  function singsOut(a, time, spans = null) {
    const end = Math.min(musicEnd(a).durationSec, a.durationSec - 0.3);
    if (!(end - time >= SINGS_OUT_TAIL_SEC)) return false;
    const closing = beatPresence(a, end - SINGS_OUT_TAIL_SEC / 2);
    if (closing == null || closing >= 0.5 || (beatPresence(a, end - 0.5) ?? 1) >= 0.5) return false;
    let pause = 0;
    for (let at = time; at < end - 1; at += 0.25) {
      const r = voiceRisk(a, at, at + 0.5, spans);
      if (r == null) return false;
      pause = r < 0.3 ? pause + 0.25 : 0;
      if (pause >= LINE_PAUSE_SEC) return false;
    }
    return true;
  }
  // An effect move isn't heard a third time running (versions.md "No effect
  // three times in a row"). The mixes as heard (crossfade.js finishLive reports each mix that played, at its end), the last 16.
  const RECENT_MOVES = 16, EFFECT_MOVES = ['filter', 'echo', 'dropin', 'muffle'];
  const recentMoves = [];
  const moveOf = (p) => (!p ? null : p.style === 'filter' ? 'filter' : p.style === 'loop' ? 'loop' : p.style === 'blend' ? p.shape || 'blend' : 'crossfade');
  // (each heard mix's tools too, versions.md "Auto's tools" rule 8: [] for a mix with none)
  const recentTools = [];
  function heard(p) {
    planRev++;
    const m = moveOf(p);
    if (!m) return;
    recentMoves.push(m);
    recentTools.push(p.tools?.moves ? [...p.tools.moves] : []);
    while (recentMoves.length > RECENT_MOVES) recentMoves.shift();
    while (recentTools.length > RECENT_MOVES) recentTools.shift();
  }
  // a plan as if no mix was heard yet (Best Mix: what was played last says nothing about a pair further on);
  // it asks for no lyrics: a block's lookups would push the playing pair's out of sungCache
  function freshPlan(args) {
    const moves = recentMoves.splice(0), tools = recentTools.splice(0);
    askLyrics = false;
    try { return plan(args); } finally { askLyrics = true; recentMoves.push(...moves); recentTools.push(...tools); }
  }
  function avoidedMove() {
    const n = recentMoves.length, m = recentMoves[n - 1];
    return n >= 2 && EFFECT_MOVES.includes(m) && recentMoves[n - 2] === m ? m : null;
  }
  // a tool heard on both of the last two mixes isn't picked for the next one (rule 8)
  function avoidedTool(t) {
    const n = recentTools.length;
    return n >= 2 && recentTools[n - 1].includes(t) && recentTools[n - 2].includes(t);
  }
  const heardLast = (t) => !!recentTools[recentTools.length - 1]?.includes(t);
  // A change as radio does it: the playing song runs to its ending, and once it has dropped SEGUE_DROP_LU under
  // its own loudness for good (SEGUE_TAIL_LU where a tail longer than SEGUE_TAIL_SEC follows) and its last line is
  // sung, the next song starts at full level from its first sound; what is left of the playing one fades under it.
  // A next song that opens quietly for longer than SEGUE_SLOW_SEC starts that much earlier, under this one's end
  // (`leadSec`), so its full part arrives just before the ending (LEAD_BEFORE_SEC; the averages
  // over SEGUE_OVER_SEC see it coming about a second ahead): when the opening has no beat, is at
  // most LEAD_MAX_SEC long and the two hardly sing at once.
  // null where it can't: no loudness curves, a length picked, too late, or over SEGUE_SLOW_SEC of quiet around the
  // change (it would leave a hole).
  const SEGUE_DROP_LU = 8, SEGUE_TAIL_LU = 20, SEGUE_TAIL_SEC = 15, SEGUE_FADE_SEC = [0.6, 3], SEGUE_SLOW_SEC = 2;
  const SEGUE_SOUND_LU = 35, SEGUE_OVER_SEC = 2, SEGUE_LEAD_SEC = 0.03, SEGUE_LINE_SEC = 4;
  const LEAD_BEFORE_SEC = 2, LEAD_MAX_SEC = 14, LEAD_BASS = 0.3, LEAD_SUNG_SEC = 1;
  function segue(cur, next, grid, earliest, reason) {
    if (pinnedBars || !hasCurves(cur) || !hasCurves(next)) return null;
    const la = wholeLoudness(cur), lb = wholeLoudness(next);
    if (la == null || lb == null) return null;
    const at = (a, t, len = 0.4) => { const m = ampMean(a, t, t + len); return m > 0 ? 20 * Math.log10(m) - 0.691 : -99; };
    const end = Math.min(musicEnd(cur).durationSec, cur.durationSec - 0.3);
    // (over two seconds: a last hit alone after the music has dropped doesn't count, nor a loud blip before a quiet start)
    const last = (drop) => { let t = end; while (t > end / 2 && (at(cur, t - 0.4) < la - drop - 4 || at(cur, t - SEGUE_OVER_SEC, SEGUE_OVER_SEC) < la - drop)) t -= 0.1; return t; };
    const audible = last(SEGUE_SOUND_LU);
    let out = last(SEGUE_DROP_LU);
    if (audible - out > SEGUE_TAIL_SEC) out = last(SEGUE_TAIL_LU);
    // the last line is sung to its end
    const sung = lyricSpans(cur), until = Math.min(audible, out + SEGUE_LINE_SEC);
    while (out < until && (voiceRisk(cur, out, out + 0.4, sung) ?? 0) >= SWAP_SINGING) out += 0.1;
    if (out < earliest) return null;
    let from = 0;
    while (from < 20 && at(next, from) < lb - SEGUE_SOUND_LU) from += 0.1;
    // (`at` looks 0.4 s ahead: on to the 0.1 s its first sound is in, which is what has to land on the beat)
    const head = next.loudnessCurve;
    let first = from;
    while (first < from + 0.4 && (head.values[Math.round((first - head.start) / head.step)] ?? 0) < lb - SEGUE_SOUND_LU) first += 0.1;
    const inAt = Math.max(0, first - SEGUE_LEAD_SEC);
    let full = from;
    while (full < from + 60 && at(next, full, SEGUE_OVER_SEC) < lb - SEGUE_DROP_LU) full += 0.1;
    const plan = (mixOut, D, why, more) => ({
      style: 'crossfade', fallback: false, handoff: true, segue: true, ...more,
      reason: `${reason}, so the next song ${why}`,
      mixOutTrackTime: mixOut, durationSec: D, mixInTrackTime: inAt, rate: 1,
      bars: 0, swapDb: 0, barSec: 0, bpm: null, inBpm: null,
    });
    // the quiet around the change, this song's before it and the next one's after it
    let quietA = 0, quietB = 0;
    while (quietA < 60 && at(cur, out - quietA - 0.4) < la - SEGUE_DROP_LU) quietA += 0.1;
    if (quietA > SEGUE_SLOW_SEC) return null;
    if (full - from > SEGUE_SLOW_SEC) {
      if (full - from > LEAD_MAX_SEC || (bassMean(next, from, full) ?? 1) >= LEAD_BASS) return null;
      // (`lead` in the mix's seconds: at a playlist speed each song passes faster or slower than that)
      const sOut = planSpeed?.out || 1, sIn = planSpeed?.in || 1, sungIn = lyricSpans(next);
      const tail = clamp(audible - out, ...SEGUE_FADE_SEC), ending = Math.min(out, cur.durationSec - 0.1 - tail * sOut);
      const lead = (full - inAt) / sIn + LEAD_BEFORE_SEC, mixOut = ending - lead * sOut;
      if (mixOut < earliest || inAt + (lead + tail) * sIn > next.durationSec - 0.3) return null;
      let both = 0;
      for (let t = 0; t < lead + tail; t += 0.1) if ((vocalAt(cur, mixOut + t * sOut, sung) ?? 0) >= VOCAL_SUNG && (vocalAt(next, inAt + t * sIn, sungIn) ?? 0) >= VOCAL_SUNG) both += 0.1;
      if (both >= LEAD_SUNG_SEC) return null;
      return plan(mixOut, lead + tail, "opens quietly under this one's end", { leadSec: lead });
    }
    while (quietB < 60 && at(next, from + quietB) < lb - SEGUE_DROP_LU) quietB += 0.1;
    if (quietA + quietB > SEGUE_SLOW_SEC) return null;
    // the next song's first sound on this song's next beat, counted on past its ending, where the quiet allows it
    if (grid?.beatSec > 0) {
      const beats = (out + first - inAt - grid.downbeatSec) / grid.beatSec, wait = (Math.ceil(beats - 0.05) - beats) * grid.beatSec;
      if (quietA + wait + quietB <= SEGUE_SLOW_SEC && out + wait <= cur.durationSec - 0.1 - SEGUE_FADE_SEC[0]) out += wait;
    }
    const D = clamp(audible - out, ...SEGUE_FADE_SEC), mixOut = Math.min(out, cur.durationSec - 0.1 - D * (planSpeed?.out || 1));
    if (mixOut < earliest) return null;
    return plan(mixOut, D, "starts as this one's ending fades");
  }
  function handoff(cur, next, earliest, reason) {
    // first rung: the two songs' beatless edges, at any tempo
    // a length picked: the bridge or hand-over runs it, ending where it would have ended
    const len = pinnedSec(cur);
    const b = beatlessBridge(cur, next);
    if (!b.none && b.mixOut >= earliest) {
      const bEnd = b.mixOut + b.dur, bOut = len ? Math.max(earliest, bEnd - len) : b.mixOut, bDur = bEnd - bOut;
      return {
        style: 'crossfade', fallback: false, bridge: true, reason: `${reason}: a beatless bridge (${bDur.toFixed(1)} s, no beat on either side)`,
        mixOutTrackTime: bOut, durationSec: bDur, mixInTrackTime: b.mixIn, rate: 1,
        bars: 0, swapDb: 0, barSec: 0, bpm: null, inBpm: null, trim: loudnessTrim(cur, bOut, bDur, next, b.mixIn, bDur),
      };
    }
    const end = Math.min(musicEnd(cur).durationSec, cur.durationSec - 0.3);
    const mixOut = Math.max(earliest, end - (len ?? V2_SWITCH_SEC));
    return {
      style: 'crossfade', fallback: false, handoff: true, reason: `${reason}, so a straight hand-over (no beatless bridge: ${b.none || 'past the playhead'})`,
      mixOutTrackTime: mixOut, durationSec: Math.max(0, end - mixOut), mixInTrackTime: 0, rate: 1,
      bars: 0, swapDb: 0, barSec: 0, bpm: null, inBpm: null,
    };
  }

  // Beat presence: 0 in a beatless passage, 1 once kick and bass are in
  // (bass curve: 0.1 of the song's usual level is none, 0.5 full). null: unmeasured.
  function bassMean(a, from, to) {
    const c = a?.bassCurve;
    if (!c?.values?.length) return null;
    const i0 = Math.max(0, Math.floor((from - c.start) / c.step)), i1 = Math.min(c.values.length - 1, Math.floor((to - c.start) / c.step));
    if (i1 < i0) return null;
    let s = 0;
    for (let i = i0; i <= i1; i++) s += c.values[i];
    return s / (i1 - i0 + 1);
  }
  const beatPresence = (a, t) => { const m = bassMean(a, t - 0.5, t + 0.5); return m == null ? null : clamp((m - 0.1) / 0.4, 0, 1); };
  function beatlessRun(a, from, limit, step) {
    let run = 0;
    for (let t = from; step > 0 ? t < limit : t > limit; t += step) {
      const p = beatPresence(a, t);
      if (p == null || p >= BEATLESS) break;
      run += Math.abs(step);
    }
    return run;
  }
  // The beatless bridge: the playing song's beatless ending under the next
  // one's beatless opening (4-12 s, both sides beatless throughout), so no beat
  // plays against another and the tempos need not match; the next song's beat
  // lands as the playing one ends. { mixOut, dur, mixIn } or { none: why }.
  function beatlessBridge(cur, next) {
    if (!cur.bassCurve || !next.bassCurve) return { none: 'no bass curves' };
    if (subBassContrast(cur, next) >= V2_SUB_BASS_VETO) return { none: 'the productions clash' };
    const end = Math.min(musicEnd(cur).durationSec, cur.durationSec - 0.3);
    const outRun = beatlessRun(cur, end - 0.125, end - BRIDGE_MAX_SEC, -0.25);
    const inRun = beatlessRun(next, 0.125, Math.min(next.durationSec || 60, 60), 0.25);
    if (Math.min(outRun, inRun) < BRIDGE_MIN_SEC) return { none: `beatless ending ${outRun} s, opening ${inRun} s` };
    const beat = cur.beatIntervalSec > 0 ? cur.beatIntervalSec : 0.5;
    const dur = Math.floor(Math.min(outRun, inRun, BRIDGE_MAX_SEC) / beat) * beat;
    if (dur < BRIDGE_MIN_SEC) return { none: 'beatless edges too short' };
    const skip = Math.min(Math.max(0, inRun - dur), BRIDGE_MAX_SKIP_SEC);
    const sung = { out: lyricSpans(cur), in: lyricSpans(next) };
    if ((vocalOverlap(cur, next, end - dur, dur, skip, 1, sung) ?? 0) > 0.25) return { none: 'voices meet over the bridge' };
    if ((voiceRisk(next, skip - 0.5, skip + 1, sung.in) ?? 0) >= 0.5) return { none: 'the next song would fade in mid-line' };
    const keys = overlapHarmony(cur, next, end - dur, end, skip, skip + dur);
    if (keys?.severeClash) return { none: `the keys clash where they meet (${keys.correlation})` };
    return { mixOut: end - dur, dur, mixIn: skip };
  }

  // Voice risk: the vocal mask's share mapped to 0..1 (lyric lines: sung or not).
  function voiceRisk(a, from, to, spans) {
    let sum = 0, n = 0;
    for (let t = from; t < to; t += 0.05) {
      const v = vocalAt(a, t, spans);
      if (v == null) continue;
      sum += spans ? v : clamp((v - 0.15) / 0.45, 0, 1);
      n++;
    }
    return n ? sum / n : null;
  }

  // The bass swap, by the playing song's voice only (no bass curve
  // here): the swap sits on the bar nearest the middle; when the playing song
  // is mid-line there, it moves to the bar nearest the middle (a quarter to
  // three quarters in) where that song is clear. { at: fraction, moved }.
  function vocalSafeSwap(cur, mixOut, outSpan, bars) {
    const spans = lyricSpans(cur);
    const mid = clamp(Math.round(bars / 2), 1, bars - 1) / bars;
    const riskAt = (f) => voiceRisk(cur, mixOut + f * outSpan - 0.5, mixOut + f * outSpan + 0.5, spans);
    const here = riskAt(mid);
    if (here == null || here < SWAP_SINGING) return { at: mid, moved: null };
    const moves = [];
    for (let k = 1; k < bars; k++) {
      const f = k / bars;
      if (f < 0.25 || f > 0.75 || Math.abs(f - mid) < 1e-9) continue;
      const r = riskAt(f);
      if (r != null && r < SWAP_CLEAR) moves.push(f);
    }
    moves.sort((x, y) => Math.abs(x - 0.5) - Math.abs(y - 0.5) || x - y);
    if (!moves.length) return { at: mid, moved: 'sung at the middle, no clear bar' };
    const by = Math.round((moves[0] - mid) * bars);
    return { at: moves[0], moved: `off a sung line, ${by > 0 ? '+' : ''}${by} bar${Math.abs(by) === 1 ? '' : 's'}` };
  }

  // The bass swap waits for the next song's bass (versions.md "The swap waits for the bass"): the bar line, a quarter to
  // three quarters in and off the playing song's lines, with the shortest stretch without bass, where that is at least
  // SWAP_BASS_GAIN_SEC shorter than at `at`. { at, moved }, or null: the swap stays.
  const FOR_THE_BASS = 'for the bass', SWAP_BASS_MIN = 0.3, SWAP_BASS_GAIN_SEC = 1, SWAP_BASS_AFTER_SEC = 8;
  const bassWaitMemo = new WeakMap();   // A's bass curve -> its last answer (the planner asks every tick)
  function bassSwapWait(cur, next, mixOut, outSpan, mixIn, inPerOut, bars, at) {
    if (!cur.bassCurve || !next.bassCurve) return null;
    const spans = lyricSpans(cur), read = [next.bassCurve, spans, cur.vocals, mixOut, outSpan, mixIn, inPerOut, bars, at];
    const kept = bassWaitMemo.get(cur.bassCurve);
    if (kept && read.every((x, i) => x === kept.read[i])) return kept.got;
    const without = (f) => {
      let run = 0, max = 0;
      for (let t = 0; t < outSpan + SWAP_BASS_AFTER_SEC; t += 0.1) {
        const from = t < f * outSpan ? mixOut + t : mixIn + t * inPerOut;
        run = (bassMean(t < f * outSpan ? cur : next, from, from + 0.1) ?? 0) >= SWAP_BASS_MIN ? 0 : run + 0.1;
        max = Math.max(max, run);
      }
      return max;
    };
    const here = without(at);
    let best = null, least = here;
    for (let k = 1; k < bars; k++) {
      const f = k / bars;
      if (f < 0.25 || f > 0.75) continue;
      const sung = voiceRisk(cur, mixOut + f * outSpan - 0.5, mixOut + f * outSpan + 0.5, spans);
      if (sung != null && sung >= SWAP_SINGING) continue;
      const gap = without(f);
      if (gap < least - 1e-6 && here - gap >= SWAP_BASS_GAIN_SEC) { best = f; least = gap; }
    }
    const got = best == null ? null : { at: best, moved: FOR_THE_BASS };
    bassWaitMemo.set(cur.bassCurve, { read, got });
    return got;
  }

  function fallback(cur, next, earliest, reason) {
    const len = pinnedSec(cur) ?? fallbackSec;   // a length picked: the crossfade runs it
    const target = cur.durationSec - 0.3 - len;
    const mixOut = Math.max(earliest, target);
    const dur = Math.max(0, Math.min(len, cur.durationSec - 0.3 - mixOut));
    return {
      style: 'crossfade', fallback: true, reason,
      mixOutTrackTime: mixOut, durationSec: dur, mixInTrackTime: next.introEndSec ?? 0, rate: 1,
      bars: 0, swapDb: 0, barSec: 0, bpm: null, inBpm: null,
    };
  }

  // ───────── curves: what each deck does over the transition ─────────
  // spec/automix/plan.schema.json "curves". The engine (crossfade.js) plays
  // these same shapes (djShape below, loopSchedule), so the overview and the
  // phone app can draw a transition without knowing how it was made.
  // Each curve is [[t, v], …] in seconds from the transition's start (t = 0:
  // the mix-out, or the outgoing loop's start), held before its first point and
  // after its last; linear between points (Hz: geometric), a step is two
  // points at one t. A curve that is absent stays neutral.
  // (a value that is not a number reads as lo: Math.max/min let NaN through, and a NaN filter aim throws in setValueAtTime)
  const clamp = (x, lo, hi) => (Number.isNaN(x) ? lo : Math.min(hi, Math.max(lo, x)));
  const glideTo = (a, b, x) => a * Math.pow(b / a, clamp(x, 0, 1));
  const bassCutHz = (x) => glideTo(20, 200, x);
  const entryHp = (p, top, openBy) => (p >= openBy ? 20 : glideTo(20, top, Math.pow(1 - p / openBy, 0.35)));
  const DECK_GLIDE_STEP = 0.0025, DECK_GLIDE_STEP_SEC = 0.25;   // the incoming deck's glide back to x1.0 (crossfade.js deckGlideBack)

  // AutoDJ's fader and filters for a blend or filter mix of D
  // seconds, sampled at n points over p = 0..1. The clash (the share both
  // sing, from the plan) deepens the filters and moves the fader towards a
  // vocal-safe pair.
  const LATE_RISE_SEC = 0.01;   // B's rise at a late entry (crossfade.js LATE_RAMP)
  function djShape(m, style, D, n) {
    if (style === 'blend' && (m.shape === 'dropin' || m.shape === 'muffle' || m.shape === 'echo')) return ladderShape(m, D, n);
    const clash = clamp(m.clash || 0, 0, 1);
    const beat = m.bpm > 0 ? 60 / m.bpm : 0;
    const grid = beat ? D / beat : 0;   // beats in the blend
    const onBar = (f) => (grid >= 8 ? clamp(Math.round((f * grid) / 4) * 4 / grid, 4 / grid, 1 - 4 / grid) : f);
    const w = grid >= 2 ? 0.5 / grid : 0.2;
    const swapAt = m.swapAt > 0 && m.swapAt < 1 ? m.swapAt : onBar(0.5);
    const h = (p) => clamp((p - (swapAt - w)) / w, 0, 1);
    const S = Math.PI / 2;
    let inHp, outHp, outLp, rise, fall;
    if (style === 'filter') {
      const top = glideTo(1200, 2400, clash), openBy = onBar(0.6 + 0.18 * clash);
      outLp = (p) => glideTo(7000, 300, Math.pow(p, 0.75));
      outHp = (p) => bassCutHz(h(p));
      inHp = (p) => Math.max(entryHp(p, top, openBy), bassCutHz(1 - h(p)));
      rise = (p) => Math.sin(Math.pow(p, 0.8) * S);
      fall = (p) => Math.cos(Math.pow(p, 1.6) * S);
    } else {
      const top = glideTo(520, 950, clash), openBy = onBar(0.45 + 0.25 * clash);
      const from = onBar(0.3 - 0.18 * clash), floor = glideTo(2200, 1100, clash);
      const fallFrom = Math.max(0, Math.min(swapAt, m.swapMoved === FOR_THE_BASS ? 0.75 : 0.5, grid ? 1 - 4 / grid : 0.5));
      outLp = (p) => glideTo(20000, floor, (p - from) / (1 - from));
      outHp = (p) => bassCutHz(h(p));
      inHp = (p) => Math.max(bassCutHz(1 - h(p)), entryHp(p, top, openBy));
      const held = (plain, dj) => plain + (dj - plain) * (1 - clash);
      rise = (p) => held(Math.sin(p * S), Math.sin(clamp(p / swapAt, 0, 1) * S));
      fall = (p) => held(Math.cos(p * S), p <= fallFrom ? 1 : Math.cos(((p - fallFrom) / (1 - fallFrom)) * S));
    }
    const mk = (f) => Float32Array.from({ length: n }, (_, i) => f(i / (n - 1)));
    // The equal-power trim is worked out from B's heard rise (mix-file.md rule 2, "A while B is held",
    // ruled 2026-11-26): with a late entry B is silent until inDelaySec, then reaches
    // its curve in 10 ms (crossfade.js lateFade), so A isn't trimmed while it plays alone and its trim
    // follows B in; the curves' shapes are unchanged, only what the trim reads
    const late = m.inDelaySec > 0 && D > 0 ? m.inDelaySec : 0;
    const heard = (p) => (!late ? 1 : clamp((p * D - late) / LATE_RISE_SEC, 0, 1));
    const gIn = new Float32Array(n), gOut = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = i / (n - 1);
      let r = rise(p), f = fall(p);
      r += (Math.sin(Math.pow(p, 1.65) * S) - r) * clash;
      f += (Math.cos(Math.pow(p, 0.65) * S) - f) * clash;
      const rh = r * heard(p);
      const trim = rh + f <= 1 ? 1 : Math.max(0.5, 1 / Math.sqrt(rh + f));
      gIn[i] = r * trim; gOut[i] = f * trim;
    }
    return { D, style, gIn, gOut, inHp: mk(inHp), outHp: mk(outHp), outLp: mk(outLp) };
  }

  // Automix v2's fallback ladder shapes. Drop-in: the next song at full
  // level on its first beat (20 ms), its bass with it; the playing song closes and
  // fades over the two bars. Muffle: the playing song holds its level while its
  // low-pass closes (18 kHz -> 300 Hz) over the lead before the bass swap; the
  // next fades in over the same bars, takes the bass on the swap, and the playing
  // song is gone two beats after it.
  function ladderShape(m, D, n) {
    const S = Math.PI / 2, beats = Math.max(1, (m.bars || 1) * 4);
    let gIn, gOut, inHp, outHp, outLp;
    if (m.shape === 'echo') {
      // echo out: the playing song's dry sound cut on the catch (10 ms), the next song in at full
      // level with it; the echo (crossfade.js, the outgoing deck's delay line) rings on over it,
      // without its bass: the next song's is in
      const e = Math.min((m.echo?.cutSec ?? ECHO_CUT_SEC) / D, 0.05);
      gIn = (p) => clamp(p / e, 0, 1);
      gOut = (p) => 1 - clamp(p / e, 0, 1);
      outLp = () => 20000;
      outHp = (p) => (p < e ? 20 : 200);
      inHp = () => 20;
    } else if (m.shape === 'dropin') {
      const e = Math.min(0.02 / D, 0.05);
      gIn = (p) => clamp(p / e, 0, 1);
      gOut = (p) => Math.cos(p * S);
      outLp = (p) => glideTo(18000, 2000, p);
      outHp = (p) => bassCutHz(clamp(p / e, 0, 1));
      inHp = () => 20;
    } else {
      const at = m.swapAt > 0 && m.swapAt < 1 ? m.swapAt : 0.5, from = Math.max(0, at - (m.muffleLead || 0.25));
      const exit = Math.min(1, at + MUFFLE_EXIT_BEATS / beats), w = 0.5 / beats;
      const h = (p) => clamp((p - at) / w, 0, 1);
      gOut = (p) => (p <= at ? 1 : Math.cos(clamp((p - at) / (exit - at), 0, 1) * S));
      gIn = (p) => Math.sin(clamp((p - from) / (at - from), 0, 1) * S);
      outLp = (p) => glideTo(18000, 300, (p - from) / (at - from));
      outHp = (p) => bassCutHz(h(p));
      inHp = (p) => bassCutHz(1 - h(p));
    }
    const mk = (f) => Float32Array.from({ length: n }, (_, i) => f(i / (n - 1)));
    return { D, style: 'blend', gIn: mk(gIn), gOut: mk(gOut), inHp: mk(inHp), outHp: mk(outHp), outLp: mk(outLp) };
  }

  // the incoming deck's glide back to x1.0 after a blend at [rate]: [seconds, steps]; perSec: the plan's
  // glideBackPerSec (Sync's 0.5% a second), else 1% (crossfade.js deckGlideBack, editor.md §3 "Rate")
  function glideBack(rate, perSec = 0) {
    if (Math.abs(rate - 1) < 0.002) return null;
    const step = perSec > 0 ? perSec * DECK_GLIDE_STEP_SEC : DECK_GLIDE_STEP;
    const n = Math.ceil(Math.abs(rate - 1) / step);
    return { n, sec: n * DECK_GLIDE_STEP_SEC };
  }

  // sampled shape → points over 0..D (about 8 a second, at least 65)
  const pointsOf = (arr, D) => Array.from(arr, (v, i) => [(D * i) / (arr.length - 1), v]);
  const curveSamples = (D) => Math.max(65, Math.ceil(D * 8) + 1);
  // The faders of a change without a beat match: equal power, or (a change as radio does it, `segue`) the next song
  // at full level from its start: a sample at least every 12 ms, so that rise stays that short.
  const fadeGains = (m, D) => {
    if (!m.segue) return [equalPower(65, true), equalPower(65, false)];
    // (`leadSec`: the playing song stays at full level that long, then fades)
    const n = Math.max(256, Math.ceil(D / 0.012)), rise = Float32Array.from({ length: n + 1 }, (_, i) => Math.min(1, (i / n) * D / 0.01)), lead = Math.min(m.leadSec || 0, D - SEGUE_FADE_SEC[0]);
    return [rise, lead > 0 ? rise.map((_, i) => Math.cos((clamp(((i / n) * D - lead) / (D - lead), 0, 1) * Math.PI) / 2)) : equalPower(65, false)];
  };
  const equalPower = (n, rising) => Float32Array.from({ length: n }, (_, i) => (rising ? Math.sin : Math.cos)((i / (n - 1)) * Math.PI / 2));

  // A blend, filter mix or crossfade plan's curves.
  function blendCurves(m) {
    const D = m.durationSec, style = m.style;
    // the songs' own speeds (spotify-mixes.md rule 10): B's glide back ends at it, not x1
    const sIn = m.speedIn > 0 ? m.speedIn : 1, sOut = m.speedOut > 0 ? m.speedOut : 1;
    const out = {}, inn = {};
    if (m.v2 && style !== 'crossfade') {
      const s = djShape(m, style, D, curveSamples(D));
      const [gIn, gOut] = trimmed(m, s.gIn, s.gOut);
      out.gain = pointsOf(gOut, D); inn.gain = pointsOf(gIn, D);
      out.lowpassHz = pointsOf(s.outLp, D); out.highpassHz = pointsOf(s.outHp, D);
      inn.highpassHz = pointsOf(s.inHp, D);
    } else {
      const [gIn, gOut] = trimmed(m, ...fadeGains(m, D));
      out.gain = pointsOf(gOut, D); inn.gain = pointsOf(gIn, D);
      if (style !== 'crossfade') {
        // the bass swaps within one bar at the midpoint
        const mid = D / 2, bar = Math.min(m.barSec || 0, D / 2);
        inn.bassDb = [[0, m.swapDb], [mid - bar / 2, m.swapDb], [mid + bar / 2, 0]];
        out.bassDb = [[mid - bar / 2, 0], [mid + bar / 2, m.swapDb]];
        if (style === 'blend') { out.highDb = [[0, 0], [D, -8]]; inn.highDb = [[0, -8], [D, 0]]; }
        else { out.highpassHz = [[0, 20], [D, 1800]]; inn.lowpassHz = [[0, 350], [D, 20000]]; }
      }
    }
    // tempo: the playing song speeds up beat by beat before the mix-out (blend only)
    if (style === 'blend' && m.outRate > 1.0001 && m.rampBeats > 0) {
      const R = m.outRate, n = m.rampBeats, b = m.beatSec;
      let t = 0;
      for (let k = 1; k <= n; k++) t -= b / (1 + ((R - 1) * k) / n);
      const pts = [[t, 1]];
      for (let k = 1; k <= n; k++) {
        const r = 1 + ((R - 1) * k) / n, prev = pts[pts.length - 1][1];
        pts.push([t, prev], [t, r]);
        t += b / r;
      }
      pts.push([D, R]);
      out.rate = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
    } else if (!m.glide && Math.abs((style === 'blend' ? m.outRate || 1 : sOut) - 1) > 1e-4) {
      // (A at a steady speed through the mix: its playlist speed, spotify-mixes.md rule 10)
      const R = style === 'blend' ? m.outRate : sOut;
      out.rate = [[0, R], [D, R]];
    }
    const rate = style === 'blend' ? m.rate : 1;
    if (style === 'blend' && m.glide) {
      // Automix v2's glide: both songs step once per beat, the next one ends at x1.0
      const G = glideSteps(m.glide.q, m.glide.beats, m.glide.beatOutSec);
      const steps = (rates) => rates.flatMap((r, k) => (k ? [[G.at[k], rates[k - 1]], [G.at[k], r]] : [[0, r]]));
      out.rate = [...steps(G.outRate), [D, G.outRate[G.outRate.length - 1]]];
      inn.rate = [...steps(G.inRate), [D, G.inRate[G.inRate.length - 1]], [D, sIn]];
    } else if (style === 'blend' && Math.abs(rate - sIn) > 1e-9) {
      const g = glideBack(1 + rate - sIn, m.glideBackPerSec);
      inn.rate = g ? [[0, rate], [D, rate], [D + g.sec, sIn]] : [[0, rate], [D, rate], [D, sIn]];
    } else if (Math.abs(sIn - 1) > 1e-4) inn.rate = [[0, sIn], [D, sIn]];   // (B at its own speed throughout)
    return { durationSec: D, out, in: inn };
  }

  // ───────── the transition editor (spec/automix/editor.md) ─────────
  // A preset's (or custom lanes') curves over a window of D seconds, editor.md §3: points at a
  // fraction x of the window, given here in seconds. beatSec: the beat (null with beat match Off).
  const EDITOR_CUT_DB = -18 /* BASS_CUT_DB, declared further down */, LP_CLOSED = 400, HP_CLOSED = 1000, CUT_RAMP_SEC = 0.008;
  // editor.md §3 "The bass band" (measured on Spotify's own playback of DJ club Mixes, 2026-12-08): Spotify's
  // EQ low is a 300 Hz isolator band, y = 0 taking it out entirely. Here the band's level in dB (bassDb):
  // BASS_KILL_DB at y = 0, gain (y / 0.5)^1.5 below 0.5, y / 0.5 above (a boost, +6.02 dB at 1).
  const BASS_KILL_DB = -54, BASS_BOOST_DB = 20 * Math.log10(2);   // (+6.02 dB)
  const bassDbOfY = (y) => (!(y > 0) ? BASS_KILL_DB : y >= 0.5 ? Math.min(BASS_BOOST_DB, 20 * Math.log10(y / 0.5)) : Math.max(BASS_KILL_DB, 30 * Math.log10(y / 0.5)));
  const yOfBassDb = (v) => (v <= BASS_KILL_DB ? 0 : v >= 0 ? Math.min(1, 0.5 * 10 ** (v / 20)) : 0.5 * 10 ** (v / 30));
  // The band's level as the three filters each deck has: the 250 Hz low shelf, a peaking filter at 309 Hz
  // (Q 0.585) and one at 1475 Hz (Q 0.85) after it. Their gains for a bassDb, fitted to a 4th-order
  // Linkwitz-Riley split at 300 Hz over 30 Hz-16 kHz (0.33 dB rms; the kill within 2 dB of Spotify's
  // measured cut, the rest within 0.6 dB). All 0 at 0 dB, so at rest the samples pass unchanged.
  const BASS_PEAK = { hz: 309, Q: 0.585 }, BASS_DIP = { hz: 1475, Q: 0.85 };
  const BASS_STAGES = [[-54, -56.06, 20.94, -2.13], [-48, -49.87, 16.77, -1.94], [-42, -43.56, 12.79, -1.65], [-36, -37.2, 9.13, -1.3],
    [-30, -30.85, 5.92, -0.91], [-24, -24.53, 3.26, -0.53], [-18, -18.28, 1.26, -0.2], [-15, -15.17, 0.54, -0.08],
    [-12, -12.09, 0.01, 0.02], [-9, -9.03, -0.31, 0.08], [-6, -5.99, -0.42, 0.09], [-3, -2.98, -0.31, 0.07],
    [-1.5, -1.49, -0.18, 0.04], [0, 0, 0, 0], [1.5, 1.48, 0.24, -0.05], [3, 2.96, 0.52, -0.11],
    [4.5, 4.43, 0.86, -0.17], [6.02, 5.91, 1.25, -0.25]];
  function bassStages(v) {
    const T = BASS_STAGES, x = clamp(Number(v) || 0, T[0][0], T[T.length - 1][0]);
    if (x === 0) return [0, 0, 0];
    let i = 1;
    while (i < T.length - 1 && T[i][0] < x) i++;
    const [a, b] = [T[i - 1], T[i]], u = (x - a[0]) / (b[0] - a[0]);
    return [1, 2, 3].map((k) => a[k] + u * (b[k] - a[k]));
  }
  // Spotify's presets, as its mix editor shows them (editor.md §2); `smooth` is Spotify's Fade
  const PRESET_LANES = {
    smooth: { volume: 'smooth', eq: 'centerBassSwap', effect: 'none' },
    rise: { volume: 'overlap', eq: 'endBassSwap', effect: 'lpInHpOut' },
    wave: { volume: 'overlap', eq: 'centerBassSwap', effect: 'lpBoth' },
    blend: { volume: 'overlap', eq: 'threeBandFade', effect: 'none' },
    slam: { volume: 'centerCut', eq: 'none', effect: 'none' },
    melt: { volume: 'fadeInFadeOut', eq: 'centerBassSwap', effect: 'hpBoth' },
    afterglow: { volume: 'smooth', eq: 'centerBassSwap', effect: 'none', fx: 'reverbOutCenter' },
    surge: { volume: 'fadeInCutOut', eq: 'endBassSwap', effect: 'hpHalfOut', fx: 'reverbOutEnd' },
    dissolve: { volume: 'fadeInCutOut', eq: 'endBassSwap', effect: 'hpHalfOut', fx: 'echoHalfOutEnd' },
  };
  const PRESET_BARS = {};   // (no preset sets a length: Spotify's show the pair's own)
  // none: Spotify's No transition, the playing song to its end and the next from its start
  const PRESET_NAMES = ['smooth', 'rise', 'wave', 'blend', 'slam', 'melt', 'afterglow', 'surge', 'dissolve', 'none', 'loop', 'custom'];
  const LANE_VALUES = {
    volume: ['smooth', 'crossfade', 'overlap', 'cutInFadeOut', 'fadeInCutOut', 'centerCut', 'fadeInFadeOut', 'fadeInFastOut', 'fadeIn1BarCutOut', 'overlap1BarCutOut'],
    eq: ['centerBassSwap', 'endBassSwap', 'threeBandFade', 'quickBassCut', 'none', 'startBassSwap', 'longBassCut', 'bassFadeOut'],
    effect: ['none', 'lpOut', 'hpIn', 'lpBoth', 'hpBoth', 'lpInHpOut', 'hpOut', 'lpIn', 'hpInLpOut', 'hpHalfOut', 'noiseOutEnd'],
    // editor.md §13: A loops its first N beats of the window (a shape only, never drawn)
    looping: ['none', 'loop1', 'loop2', 'loop4', 'loop8', 'loop16'],
    fx: ['none', 'echo1CutEnd', 'echo34CutEnd', 'echoHalfCutEnd', 'echo1OutEnd', 'echo34OutEnd', 'echoHalfOutEnd', 'delay34CutEnd', 'delayHalfCutEnd', 'reverbCutEnd', 'reverbOutEnd', 'reverbOutCenter'],
  };
  // editor.md §12 rule 4: the Effects shapes, a send on the outgoing deck (x a fraction of the window)
  const FX_CUT = [[0.75, 0], [1, 0.5]], FX_OUT = [[0.5, 0], [1, 0.5]];
  const FX_SHAPES = {
    echo1CutEnd: { send: 'echoSend', curve: FX_CUT, beats: 1 }, echo34CutEnd: { send: 'echoSend', curve: FX_CUT, beats: 0.75 }, echoHalfCutEnd: { send: 'echoSend', curve: FX_CUT, beats: 0.5 },
    echo1OutEnd: { send: 'echoSend', curve: FX_OUT, beats: 1 }, echo34OutEnd: { send: 'echoSend', curve: FX_OUT, beats: 0.75 }, echoHalfOutEnd: { send: 'echoSend', curve: FX_OUT, beats: 0.5 },
    delay34CutEnd: { send: 'delaySend', curve: FX_CUT, beats: 0.75 }, delayHalfCutEnd: { send: 'delaySend', curve: FX_CUT, beats: 0.5 },
    reverbCutEnd: { send: 'reverbSend', curve: FX_CUT }, reverbOutEnd: { send: 'reverbSend', curve: FX_OUT },
    reverbOutCenter: { send: 'reverbSend', curve: [[0.25, 0], [0.5, 0.5], [0.75, 0]] },
  };
  const FX_ECHO_BEATS = 0.75, FX_DELAY_BEATS = 0.5;
  const OPTIONAL_LANES = ['fx', 'looping'];
  const LOOP_BEATS = { loop1: 1, loop2: 2, loop4: 4, loop8: 8, loop16: 16 };
  // the echo's and the delay's time in seconds (§12 rule 3)
  const fxTime = (echoBeats, delayBeats, beatSec) => {
    const b = beatSec > 0 ? beatSec : 0.5, r6 = (v) => Math.round(v * 1e6) / 1e6;
    return { echoSec: r6((echoBeats || FX_ECHO_BEATS) * b), delaySec: r6((delayBeats || FX_DELAY_BEATS) * b) };
  };
  // draw: { beatSec, glide } for drawn lanes (editor.md §10 rule 4; default: beatSec, no glide); its `swapAt`: where
  // Auto's own lane moves change the bass over (a fraction of D), instead of the middle
  function presetCurves(override, D, beatSec, draw = null) {
    const lanes = override?.preset === 'custom' ? override.lanes : PRESET_LANES[override?.preset];
    if (!lanes || !(D > 0)) return null;
    const drawn = (k) => lanes[k] && typeof lanes[k] === 'object';
    if (Object.keys(LANE_VALUES).some(drawn)) {
      // the named lanes as §3, then each drawn lane's curves in their place (§10 rule 7)
      const named = { ...lanes };
      for (const k of Object.keys(LANE_VALUES)) if (drawn(k)) named[k] = k === 'volume' ? 'crossfade' : 'none';
      const base = presetCurves({ preset: 'custom', lanes: named }, D, beatSec);
      if (!base) return null;
      const pc = pointCurves(lanes, D, draw?.beatSec ?? beatSec ?? 0.5, draw?.glide || null);
      for (const k of Object.keys(LANE_VALUES)) {
        if (!drawn(k)) continue;
        for (const side of ['out', 'in']) for (const key of DRAW_KEYS[k]) { if (pc[side][key]) base[side][key] = pc[side][key]; else delete base[side][key]; }
      }
      if (drawn('fx')) base.fxTime = fxTime(lanes.fx.echoBeats, lanes.fx.delayBeats, draw?.beatSec ?? beatSec);
      return base;
    }
    const SW = draw?.swapAt || 0.5;
    const e = CUT_RAMP_SEC / D, hb = beatSec > 0 ? (0.5 * beatSec) / D : 0.02, C = EDITOR_CUT_DB;
    const r4 = (v) => Math.round(v * 1e6) / 1e6;
    const at = (pts) => pts.map(([x, v]) => [r4(x * D), r4(v)]);
    const out = {}, inn = {};
    const ramp17 = (f) => Array.from({ length: 17 }, (_, i) => [i / 16, f((i / 16) * Math.PI / 2)]);
    // §3: the "1 bar cut out" shapes cut A one bar (4 beats) before the end; no beat known: at 7/8
    const bar1 = beatSec > 0 ? Math.max(0.5, 1 - (4 * beatSec) / D) : 0.875;
    switch (lanes.volume) {
      case 'smooth': out.gain = at(ramp17(Math.cos)); inn.gain = at(ramp17(Math.sin)); break;
      case 'crossfade': out.gain = at([[0, 1], [1, 0]]); inn.gain = at([[0, 0], [1, 1]]); break;
      // Spotify's (editor.md §3, measured 2026-12-11 on DJ club and bearsjourney recordings): B full from the
      // window's start, A full to its last beat and out over it
      case 'overlap': out.gain = at([[0, 1], [1 - 2 * hb, 1], [1, 0]]); inn.gain = at([[0, 0], [e, 1]]); break;
      case 'cutInFadeOut': out.gain = at([[0, 1], [1, 0]]); inn.gain = at([[0, 0], [e, 1]]); break;
      case 'fadeInCutOut': out.gain = at([[0, 1], [1 - e, 1], [1, 0]]); inn.gain = at([[0, 0], [1, 1]]); break;
      case 'centerCut': out.gain = at([[0, 1], [0.5, 1], [0.5 + e, 0]]); inn.gain = at([[0, 0], [0.5, 0], [0.5 + e, 1]]); break;
      // (Spotify's names, editor.md §3: its own shapes aren't known, these are this app's)
      case 'fadeInFadeOut': out.gain = at([[0, 1], [SW, 1], [1, 0]]); inn.gain = at([[0, 0], [SW, 1]]); break;
      case 'fadeInFastOut': out.gain = at([[0, 1], [0.75, 1], [1, 0]]); inn.gain = at([[0, 0], [0.75, 1]]); break;
      case 'fadeIn1BarCutOut': out.gain = at([[0, 1], [bar1, 1], [bar1 + e, 0]]); inn.gain = at([[0, 0], [0.5, 1]]); break;
      case 'overlap1BarCutOut': out.gain = at([[0, 1], [bar1, 1], [bar1 + e, 0]]); inn.gain = at([[0, 0], [e, 1]]); break;
      default: return null;
    }
    // the bass goes to BASS_KILL_DB (the band out, as Spotify plays it); the highs to C. A ramp moves the EQ
    // knob in a straight line (y 0.5 <-> 0, 17 points through bassDbOfY), as Spotify's does: measured
    // 2026-12-11 on 19 recorded swaps, Spotify's bass dips 4-10 dB at a centre swap (the two basses
    // overlap briefly) where a straight line in dB left a 13-20 dB hole for a beat
    const K = BASS_KILL_DB, h2 = Math.min(0.5, 2 * hb);
    const knob = (x0, x1, y0, y1) => Array.from({ length: 17 }, (_, i) => [x0 + ((x1 - x0) * i) / 16, bassDbOfY(y0 + ((y1 - y0) * i) / 16)]);
    const down = (x0, x1) => knob(x0, x1, 0.5, 0), up = (x0, x1) => knob(x0, x1, 0, 0.5);
    const swap = (c) => { out.bassDb = at(down(c - hb, c + hb)); inn.bassDb = at([[0, K], ...up(c - hb, c + hb)]); };
    switch (lanes.eq) {
      case 'centerBassSwap': swap(SW); break;
      // (Spotify's: over the window's last beat, B's bass in at its end; measured 2026-12-08)
      case 'endBassSwap': out.bassDb = at(down(1 - h2, 1)); inn.bassDb = at([[0, K], ...up(1 - h2, 1)]); break;
      // (Spotify's, measured 2026-12-11 on 3 of 3 recorded pairs: A's high band -3 dB by 0.3, -6 at the
      // centre, -9 at 0.7, -11 at the end; its mid band -3.5 at the centre, -8 at 0.7, -11.5 at the end; B's
      // highs and mids in by the centre, as the swap. Our shelves move those bands about half the knob's
      // dB, so the knob goes twice as deep: set to -12, the high band measured -6)
      case 'threeBandFade': swap(SW);
        out.highDb = at([[0, 0], [0.3, -6], [0.5, -12], [0.7, -18], [1, -20]]); out.midDb = at([[0, 0], [0.2, -2], [0.5, -6], [0.7, -10.5], [1, -15]]);
        inn.highDb = at([[0, C], [0.5, 0]]); inn.midDb = at([[0, C], [0.5, 0]]); break;
      // (Spotify's, measured 2026-12-11 on its recording of For Real -> Heads Will Roll: B's bass out for the
      // whole window and in over its last beats, A's bass untouched; ours cut A's at the start)
      case 'quickBassCut': inn.bassDb = at([[0, K], ...up(1 - h2, 1)]); break;
      // (Spotify's: over the window's first beat; measured 2026-12-08)
      case 'startBassSwap': out.bassDb = at(down(0, h2)); inn.bassDb = at(up(0, h2)); break;
      case 'longBassCut': out.bassDb = at(down(0, 0.5)); break;
      // A's bass eases out over the first half (an S-curve on the EQ knob, y 0.5 to 0), B's stays full
      case 'bassFadeOut': out.bassDb = at(Array.from({ length: 17 }, (_, i) => [i / 32, bassDbOfY(0.25 * (1 + Math.cos((i / 16) * Math.PI)))])); break;
      case 'none': break;
      default: return null;
    }
    switch (lanes.effect) {
      case 'none': break;
      case 'lpOut': out.lowpassHz = at([[0, 20000], [1, LP_CLOSED]]); break;
      case 'hpIn': inn.highpassHz = at([[0, HP_CLOSED], [0.5, 20]]); break;
      case 'lpBoth': out.lowpassHz = at([[0.5, 20000], [1, LP_CLOSED]]); inn.lowpassHz = at([[0, LP_CLOSED], [0.5, 20000]]); break;
      case 'hpBoth': out.highpassHz = at([[SW, 20], [1, HP_CLOSED]]); inn.highpassHz = at([[0, HP_CLOSED], [SW, 20]]); break;
      // (Spotify's two-deck filters take the half-window shape of lpBoth/hpBoth: A's flat to the centre, then
      // closing; B's open by the centre. Its editor (DJ club pairs 34, 84) and recordings,
      // checked on the PC 2026-12-12 against Spotify's recordings 034/084: B's highs and bass match the half shape)
      case 'lpInHpOut': out.highpassHz = at([[0.5, 20], [1, HP_CLOSED]]); inn.lowpassHz = at([[0, LP_CLOSED], [0.5, 20000]]); break;
      // (Spotify's: flat to the window's centre, then up; its editor (2 screenshots) and recordings 2026-12-11)
      case 'hpOut': out.highpassHz = at([[0.5, 20], [1, HP_CLOSED]]); break;
      case 'lpIn': inn.lowpassHz = at([[0, LP_CLOSED], [1, 20000]]); break;
      case 'hpInLpOut': out.lowpassHz = at([[0.5, 20000], [1, LP_CLOSED]]); inn.highpassHz = at([[0, HP_CLOSED], [0.5, 20]]); break;
      case 'hpHalfOut': out.highpassHz = at([[0.5, 20], [1, HP_CLOSED]]); break;
      case 'noiseOutEnd': out.noise = at([[0.5, 0], [1, 1]]); break;
      default: return null;
    }
    // the Effects lane (§12; missing: none)
    const fx = lanes.fx ?? 'none';
    if (fx !== 'none' && !FX_SHAPES[fx]) return null;
    const fs = FX_SHAPES[fx];
    if (fs) out[fs.send] = at(fs.curve);
    // the Looping lane (§13; missing: none): N beats of A, looped by the engine
    const lo = lanes.looping ?? 'none';
    if (lo !== 'none' && !LOOP_BEATS[lo]) return null;
    return { durationSec: r4(D), out, in: inn, ...(fs ? { fxTime: fxTime(fs.send === 'echoSend' ? fs.beats : 0, fs.send === 'delaySend' ? fs.beats : 0, beatSec) } : {}),
      ...(LOOP_BEATS[lo] ? { loopBeats: LOOP_BEATS[lo] } : {}) };
  }

  // ───────── Auto's tools (versions.md "Auto's tools", the user 2026-12-15: "auto should use all new tools") ─────────
  // Automix v2's own plain blend takes the editor's tools where the pair fits them: one lane move (a
  // preset's lanes), an Effects tail, the Looping lane, a cue of B to its hook. Each from what the planner
  // already reads (levels, voices, beat, keys), so a pair keeps its tools tick to tick.
  const TOOL_UNSUNG = 0.3, TOOL_B_SUNG = 0.5, TOOL_BEAT = 0.3, TOOL_KEYS = 0.65, TOOL_CUE_GRID = 0.6;
  const TOOL_DROP = 1.4, TOOL_BUILD = 1.2, TOOL_FALL = 0.8, TOOL_STEADY = 1.18;
  const TOOL_LANES = { bassStart: { volume: 'smooth', eq: 'startBassSwap', effect: 'none' } };
  // Rule 10, the build-up into the next song's drop (the user, 2026-12-22; djacademy.01's S&M x Barbra Streisand):
  // the playing song's last beat rolls (1 beat, then a half, then a quarter, chopped), thinning out, while the
  // next song builds under it; the cut is on the drop. Strict on purpose: a wrong one is worse than none.
  const BUILD_MAX_IN_SEC = 60, BUILD_AFTER = 0.9, BUILD_BEFORE = 0.1, BUILD_A_FULL = 0.7, BUILD_HP_HZ = 400, BUILD_UNDER = 0.75, BUILD_BACK = 0.45;
  // the next song's first drop with `span` seconds of it before: a downbeat its level steps up on, with a beat after
  function dropOf(next, tg, span, uB) {
    const bar = tg.barSec, last = Math.min(next.durationSec / 4, BUILD_MAX_IN_SEC) + span;
    let best = null;
    for (let d = tg.downbeatSec; d <= last + 1e-6 && d + 4 * bar < next.durationSec; d += bar) {
      if (d - span < -1e-6) continue;
      if (best && d > best.at + 1.5 * bar) break;   // (the step is spread over two bars at most: its strongest one)
      const after = ampMean(next, d, d + 4 * bar), step = after / Math.max(1e-9, ampMean(next, d - 2 * bar, d) ?? Infinity);
      if (!(step >= TOOL_DROP) || !(after >= BUILD_AFTER * uB) || !(ampMean(next, d - span, d) >= BUILD_BEFORE * uB)) continue;
      if (!(bassMean(next, d, d + 2 * bar) >= 0.5)) continue;
      if (!best || step > best.step) best = { at: d, step };
    }
    return best;
  }
  function buildUp(p, cur, next) {
    const g = gridOf(cur), tg = gridOf(next), bars = p.bars, D = p.durationSec;
    if (p.glide || !(bars >= 4) || bars % 2 || !(cur.gridConfidence >= TOOL_CUE_GRID) || !(next.gridConfidence >= TOOL_CUE_GRID)) return null;
    // (never twice within three mixes: a trick heard often is no trick)
    if (p.harmonic?.severeClash || recentTools.slice(-2).some((t) => t.includes('build'))) return null;
    const uA = cur.loudnessCurve?.values?.length ? usualLevel(cur) : null, uB = next.loudnessCurve?.values?.length ? usualLevel(next) : null;
    if (!(uA > 0 && uB > 0)) return null;
    const inSpan = D * (p.rate || 1), o = p.mixOutTrackTime, beat = g.beatSec;
    const drop = dropOf(next, tg, inSpan, uB);
    // (a beat of its own under the roll: with none, the thinning song leaves a hole before the drop)
    if (!drop || !(bassMean(next, drop.at - inSpan, drop.at) >= TOOL_BEAT)) return null;
    const sung = { out: lyricSpans(cur), in: lyricSpans(next) }, mixIn = drop.at - inSpan;
    const under = voiceRisk(next, mixIn, drop.at, sung.in);
    if (under != null && under >= TOOL_B_SUNG) return null;
    // the roll: half the window, or when the playing song is mid-line there, a bar later or earlier (2 bars at
    // least). The beat just heard rolls, and the song is never cut inside a line (its voice unknown: no build-up)
    const half = bars / 2;
    const ready = (n) => {
      const at = o + (bars - n) * g.barSec, mid = voiceRisk(cur, at + 0.05, at + 0.05 + beat, sung.out);
      return ampMean(cur, o, at) >= BUILD_A_FULL * uA && ampMean(cur, at - beat, at) >= 0.6 * uA && mid != null && mid < TOOL_UNSUNG;
    };
    const roll = [half, half - 1, half + 1].find((n) => n >= 2 && n < bars && ready(n));
    if (!roll) return null;
    const s = o + (bars - roll) * g.barSec, from = s - beat;
    const clash = vocalOverlap(cur, next, o, bars * g.barSec, mixIn, inSpan / (bars * g.barSec), sung) ?? 0;
    if (clash > V2_CLASH_MAX) return null;
    const r3 = (v) => Math.round(v * 1e3) / 1e3, b = D / (bars * 4), t0 = (bars - roll) * 4 * b, n = roll * 4;
    return {
      mixIn, clash, dropSec: drop.at, beat: b, rollAt: t0,
      cues: [[r3(t0), r3(from), r3(beat)], [r3(t0 + (n / 2) * b), r3(from), r3(beat / 2)], [r3(t0 + (n * 3 / 4) * b), r3(from), r3(beat / 4)]],
      trim: rollTrim(loudnessTrim(cur, o, bars * g.barSec, next, mixIn, inSpan)),
      why: `the next song drops at ${drop.at.toFixed(1)} s (x${drop.step.toFixed(2)}): a ${roll}-bar roll into it`,
    };
  }
  // its curves over the window: A full, thinning out as it rolls, each repeat chopped over its last bar, cut on the drop;
  // B under it without its bass, back a step over the last bar (the quarter repeats were lost under it, live), whole on the drop; an echo of the last chop rings over it
  function buildCurves(D, u) {
    const r4 = (v) => Math.round(v * 1e4) / 1e4, b = u.beat, chops = [];
    // (each repeat its own chop: chopped once a beat, the half and quarter repeats fell into the silence, live
    // 2026-12-22; its length in the mix's seconds: the cues' are the song's own, 3% longer where A is sped up)
    for (let t = D - 4 * b; t < D - 1e-3;) {
      const k = u.cues.filter(([at]) => at <= t + 2e-3).length - 1, len = b / 2 ** k, on = t + 0.7 * len;
      chops.push([t, 1], [on, 1], [on + 0.012, 0]);
      if ((t += len) < D - 1e-3) chops.push([t - 0.012, 0]);
    }
    const rnd = (c) => c.map(([t, v]) => [r4(t), v]);
    return {
      durationSec: r4(D),
      out: { gain: rnd([[0, 1], ...chops, [D, 0]]), highpassHz: rnd([[0, 20], [u.rollAt, 20], [D, BUILD_HP_HZ]]), echoSend: rnd([[0, 0], [D - 2 * b, 0], [D, 0.5]]) },
      in: { gain: rnd([[0, 0], [2 * b, BUILD_UNDER], [D - 4 * b, BUILD_UNDER], [D - 2 * b, BUILD_BACK], [D - 0.02, BUILD_BACK], [D, 1]]), bassDb: rnd([[0, BASS_KILL_DB], [D - 0.02, BASS_KILL_DB], [D, 0]]) },
      fxTime: fxTime(0.5, 0, b),
    };
  }
  // { build } alone, or { lane, fx, looping, cue }: each [value, why] or null (rules 3-6); null when the grids are missing
  function autoTools(p, cur, next) {
    const g = gridOf(cur), tg = gridOf(next);
    if (!g || !tg || !(p.bars > 0) || !(p.durationSec > 0)) return null;
    const build = buildUp(p, cur, next);
    if (build) return { build };
    const bars = p.bars, outSpan = bars * g.barSec;
    const inPerOut = p.glide?.q ? 1 / p.glide.q : (p.rate || 1) / (p.outRate || 1), inSpan = outSpan * inPerOut;
    const o = p.mixOutTrackTime, i = p.mixInTrackTime;
    const aL = (f0, f1) => ampMean(cur, o + f0 * outSpan, o + f1 * outSpan);
    const bL = (f0, f1) => ampMean(next, i + f0 * inSpan, i + f1 * inSpan);
    const uA = cur.loudnessCurve?.values?.length ? usualLevel(cur) : null;
    const uB = next.loudnessCurve?.values?.length ? usualLevel(next) : null;
    const levels = uA > 0 && uB > 0;
    const ratio = (x, y) => (x > 0 && y > 0 ? x / y : null);
    const sung = { out: lyricSpans(cur), in: lyricSpans(next) };
    const aRisk = (f0, f1) => voiceRisk(cur, o + f0 * outSpan, o + f1 * outSpan, sung.out);
    const bRisk = (f0, f1) => voiceRisk(next, i + f0 * inSpan, i + f1 * inSpan, sung.in);
    const unsung = (r) => r != null && r < TOOL_UNSUNG;
    // rule 2: the key table marks some pairs down that are a step or less apart (C minor, Ab major); the steps let them in
    const h = p.harmonic, steps = keySteps(cur, next);
    const keys = !!h && h.confidence >= TRUSTED_KEY && (h.score >= TOOL_KEYS || (steps != null && steps <= 1));
    const clash = p.clash || 0, midSwap = !p.swapMoved || p.swapMoved === FOR_THE_BASS;
    const x2 = (v) => v.toFixed(2);
    // rule 3: the lane moves that fit, in their order
    const fits = [];
    const aRise = levels ? ratio(aL(0.5, 1), aL(0, 0.5)) : null, bRise = levels ? ratio(bL(0.5, 1), bL(0, 0.5)) : null;
    if (levels && bars % 2 === 0) {
      const drop = ratio(bL(0.5, 0.75), bL(0.25, 0.5)), beatF = 1 / (bars * 4);
      if (drop >= TOOL_DROP && bL(0.5, 0.75) >= 0.8 * uB && aL(0.25, 0.5) >= 0.7 * uA && unsung(aRisk(0.5 - beatF, 0.5))) fits.push(['slam', `the next song drops at the centre (x${x2(drop)}): a slam`]);
    }
    if (bars >= 4 && keys && clash <= 0.1 && bRise >= TOOL_BUILD && aRise > TOOL_FALL) fits.push(['rise', `the next song builds (x${x2(bRise)}): a rise`]);
    if (bars >= 4 && keys && clash <= 0.15 && aRise != null && aRise <= TOOL_FALL && midSwap) fits.push(['melt', `the playing song winds down (x${x2(aRise)}): a melt`]);
    const aBass = bassMean(cur, o, o + outSpan), bBass = bassMean(next, i, i + tg.barSec);
    if (aBass != null && bBass != null && aBass < TOOL_BEAT && bBass >= 0.5) fits.push(['bassStart', 'no beat in the playing song, the next one\'s from its first bar: the bass swaps at the start']);
    if (bars >= 4 && keys && midSwap && clash > 0.1 && clash <= V2_CLASH_MAX) fits.push(['blend', `both sing ${Math.round(clash * 100)}%: a 3-band fade`]);
    const steady = (r) => r != null && r >= 1 / TOOL_STEADY && r <= TOOL_STEADY;
    if (bars >= 4 && keys && clash <= 0.1 && midSwap && steady(aRise) && steady(bRise)) fits.push(['wave', 'both songs steady: a wave']);
    // rule 8: a move heard on the last two mixes isn't picked; one not heard last time comes first
    const open = fits.filter(([m]) => !avoidedTool(m));
    const lane = open.find(([m]) => !heardLast(m)) || open[0] || null;
    const L = lane?.[0];
    // rule 4: the tail
    let fx = null;
    if (L === 'slam') {
      if (unsung(aRisk(0.25, 0.5))) fx = ['reverbOutCenter', 'the playing song rings on over the cut'];
    } else if (L !== 'melt' && L !== 'bassStart') {
      const full = L === 'rise' || L === 'blend' || L === 'wave' || (levels && aL(0.85, 1) >= 0.6 * uA);
      const bR = bRisk(0.5, 1);
      if (full && unsung(aRisk(0.5, 1)) && !(bR >= TOOL_B_SUNG)) {
        const calm = levels && aL(0.5, 1) < 0.7 * uA;
        fx = calm ? ['reverbOutEnd', 'a calm, unsung exit: a reverb tail'] : [g.beatSec >= 0.55 ? 'echoHalfOutEnd' : 'echo1OutEnd', 'an unsung exit at full level: an echo tail'];
      }
    }
    if (fx && avoidedTool(FX_SHAPES[fx[0]].send === 'reverbSend' ? 'reverbTail' : 'echoTail')) fx = null;
    // rule 5: the Looping lane
    let looping = null;
    if (!p.glide && L !== 'slam' && uA > 0 && !avoidedTool('looping')) {
      const N = bars >= 8 ? 8 : 4, span = N * g.beatSec;
      const l = ampMean(cur, o, o + span), beat = bassMean(cur, o, o + span);
      if (span < outSpan - 1e-6 && unsung(voiceRisk(cur, o, o + span, sung.out)) && beat != null && beat >= TOOL_BEAT && l >= 0.5 * uA) {
        const after = voiceRisk(cur, o + span, o + outSpan, sung.out), rest = ampMean(cur, o + span, o + outSpan);
        const gain = after != null && after >= TOOL_UNSUNG ? 'the playing song sings later in the window'
          : musicEnd(cur).durationSec < o + outSpan - 1e-6 ? 'its music ends inside the window'
            : rest != null && rest < 0.6 * l ? 'it drops out after them' : null;
        if (gain) looping = [`loop${N}`, `${N} unsung beats looped: ${gain}`];
      }
    }
    // rule 6: B cued to its hook over the window's last bar
    let cue = null;
    if (!p.glide && L !== 'slam' && bars >= 2 && next.gridConfidence >= TOOL_CUE_GRID && uB > 0 && !avoidedTool('cue')) {
      const hook = phraseAtOrAfter(tg, Math.max(next.introEndSec ?? 0, tg.downbeatSec));
      const tc = (p.durationSec * (bars - 1)) / bars, at = i + tc * (p.rate || 1), s = hook - tg.barSec;
      const phase = (s - at) / tg.barSec, left = (hook - (i + inSpan)) / tg.barSec;
      if (left >= 8 - 1e-6 && Math.abs(phase - Math.round(phase)) <= 0.02 && ampMean(next, hook, hook + 4 * tg.barSec) >= 0.8 * uB
        && !((voiceRisk(next, at - 0.5, at, sung.in) ?? 0) >= TOOL_B_SUNG) && hook + 4 * tg.barSec < next.durationSec - 0.3
        && tc >= 0.05 && tc <= 120 && p.durationSec - tc > 0.05) {
        const r3 = (v) => Math.round(v * 1e3) / 1e3;
        cue = [[r3(tc), r3(s)], `the next song's intro runs ${Math.round(left)} more bars: cued to its hook at ${hook.toFixed(1)} s`];
      }
    }
    return lane || fx || looping || cue ? { lane, fx, looping, cue } : null;
  }
  // The tools on the plan (rule 9): a lane move plays as a preset does (its curves, the blend's tempo); a
  // tail, a loop or a cue on Auto's own curves are added to them
  function applyTools(p, t) {
    if (t.build) {
      const u = t.build, rates = { out: p.curves?.out?.rate, in: p.curves?.in?.rate };
      p.mixInTrackTime = u.mixIn; p.cuesOut = u.cues; p.trim = u.trim; p.clash = u.clash;
      p.curves = buildCurves(p.durationSec, u);
      for (const side of ['out', 'in']) if (rates[side]) p.curves[side].rate = rates[side];
      p.preset = 'custom';
      p.tools = { moves: ['build', 'echoTail'], why: [u.why, 'an echo over the drop'], build: true };
      return;
    }
    const moves = [], why = [], tools = {};
    const D = p.durationSec, r6 = (v) => Math.round(v * 1e6) / 1e6;
    // the tail repeats on the mix's beat at its end, where it rings over B (a glide's last step: B's own tempo)
    const G = p.glide?.q ? glideSteps(p.glide.q, p.glide.beats, p.glide.beatOutSec) : null;
    const endBeat = G ? G.dur[G.dur.length - 1] : p.barSec > 0 ? p.barSec / 4 : p.beatSec;
    const fs = t.fx ? FX_SHAPES[t.fx[0]] : null;
    const tailTime = () => fxTime(fs.send === 'echoSend' ? fs.beats : 0, fs.send === 'delaySend' ? fs.beats : 0, endBeat);
    if (t.lane) {
      const lanes = { ...(TOOL_LANES[t.lane[0]] || PRESET_LANES[t.lane[0]]) };
      if (t.fx) lanes.fx = t.fx[0];
      if (t.looping) lanes.looping = t.looping[0];
      const pc = presetCurves({ preset: 'custom', lanes }, D, p.beatSec, { beatSec: p.barSec / 4, glide: p.glide, swapAt: p.swapMoved === FOR_THE_BASS ? p.swapAt : null });
      if (!pc) return;
      for (const side of ['out', 'in']) { if (p.curves[side].rate) pc[side].rate = p.curves[side].rate; }
      if (fs) pc.fxTime = tailTime();
      p.curves = pc;
      p.preset = TOOL_LANES[t.lane[0]] ? 'custom' : t.lane[0];
      moves.push(t.lane[0]); why.push(t.lane[1]); tools.lanes = t.lane[0];
    } else {
      if (fs) {
        p.curves.out[fs.send] = fs.curve.map(([x, v]) => [r6(x * D), v]);
        p.curves.fxTime = tailTime();
      }
      if (t.looping) p.curves.loopBeats = LOOP_BEATS[t.looping[0]];
    }
    if (t.fx) { moves.push(FX_SHAPES[t.fx[0]].send === 'reverbSend' ? 'reverbTail' : 'echoTail'); why.push(t.fx[1]); tools.fx = t.fx[0]; }
    if (t.looping) { p.loopSec = LOOP_BEATS[t.looping[0]] * p.beatSec; moves.push('looping'); why.push(t.looping[1]); tools.looping = t.looping[0]; }
    if (t.cue) { p.cuesIn = [t.cue[0]]; moves.push('cue'); why.push(t.cue[1]); tools.cue = true; }
    if (moves.length) p.tools = { moves, why, ...tools };
  }

  // ───────── drawn curves (editor.md §10) ─────────
  const DRAW_MAX_POINTS = 128;   // 20 gates of 4 points (a stutter) fit
  // a lane's plan curves, and each drawn curve's name in the stored deck and its range
  const DRAW_KEYS = { volume: ['gain'], eq: ['bassDb', 'midDb', 'highDb'], effect: ['lowpassHz', 'highpassHz', 'noise'], fx: ['echoSend', 'reverbSend', 'delaySend'] };
  const DRAW_CURVES = {
    gain: { lane: 'volume', name: null, lo: 0, hi: 1, hz: false },
    bassDb: { lane: 'eq', name: 'bass', lo: BASS_KILL_DB, hi: BASS_BOOST_DB, hz: false },
    highDb: { lane: 'eq', name: 'high', lo: EDITOR_CUT_DB, hi: 0, hz: false },
    lowpassHz: { lane: 'effect', name: 'lp', lo: 20, hi: 20000, hz: true },
    highpassHz: { lane: 'effect', name: 'hp', lo: 20, hi: 20000, hz: true },
    midDb: { lane: 'eq', name: 'mid', lo: EDITOR_CUT_DB, hi: 0, hz: false },
    noise: { lane: 'effect', name: 'noise', lo: 0, hi: 1, hz: false },
    echoSend: { lane: 'fx', name: 'echo', lo: 0, hi: 1, hz: false },
    reverbSend: { lane: 'fx', name: 'reverb', lo: 0, hi: 1, hz: false },
    delaySend: { lane: 'fx', name: 'delay', lo: 0, hi: 1, hz: false },
  };
  const deckCurve = (drawing, side, key) => { const c = DRAW_CURVES[key], d = drawing?.[side]; return c.name ? d?.[c.name] : d; };
  // the last glide worked out: a drawing asks for the same one at each of its points
  let lastGlide = null;
  function glideFor({ q, beats, beatOutSec }) {
    if (lastGlide?.q !== q || lastGlide.beats !== beats || lastGlide.beatOutSec !== beatOutSec) lastGlide = { q, beats, beatOutSec, G: glideSteps(q, beats, beatOutSec) };
    return lastGlide.G;
  }
  // rule 4: x (beats of A, or seconds) -> seconds of the mix. glide: the plan's { q, beats, beatOutSec }.
  function drawSec(x, unit, beatSec, glide) {
    if (unit === 'sec') return x;
    if (glide?.q && glide.beats > 0) {
      const G = glideFor(glide), B = G.dur.length;
      const k = Math.min(B - 1, Math.max(0, Math.floor(x)));
      return G.at[k] + (x - k) * G.dur[k];
    }
    return x * (beatSec > 0 ? beatSec : 0.5);
  }
  // seconds of the mix -> x (the inverse, for the editor)
  function drawX(t, unit, beatSec, glide) {
    if (unit === 'sec') return t;
    if (glide?.q && glide.beats > 0) {
      const G = glideFor(glide), B = G.dur.length;
      let k = 0;
      while (k < B - 1 && G.at[k + 1] <= t) k++;
      return k + (t - G.at[k]) / G.dur[k];
    }
    return t / (beatSec > 0 ? beatSec : 0.5);
  }
  const valueAt = (a, b, t, hz) => {
    const f = (t - a[0]) / Math.max(1e-12, b[0] - a[0]);
    return hz ? a[1] * Math.pow(b[1] / a[1], f) : a[1] + (b[1] - a[1]) * f;
  };
  // rules 3-5: the drawn lanes -> plan curves { out, in } over a window of D seconds
  function pointCurves(lanes, D, beatSec, glide) {
    const r6 = (v) => Math.round(v * 1e6) / 1e6;
    const res = { out: {}, in: {} };
    for (const [lane, keys] of Object.entries(DRAW_KEYS)) {
      const d = lanes?.[lane];
      if (!d || typeof d !== 'object') continue;
      for (const side of ['out', 'in']) for (const key of keys) {
        const pts = deckCurve(d, side, key);
        if (!Array.isArray(pts) || !pts.length) continue;
        const hz = DRAW_CURVES[key].hz;
        const ts = pts.map(([x, v]) => [drawSec(x, d.unit, beatSec, glide), v]);
        // a step (two points at one x): its second point 8 ms on, held at the next point's t
        for (let i = 1; i < ts.length; i++) {
          if (pts[i][0] === pts[i - 1][0]) ts[i][0] = Math.min(ts[i][0] + CUT_RAMP_SEC, i + 1 < ts.length ? ts[i + 1][0] : Infinity);
        }
        // the window's end: later points cut, the value at D the last one
        let c = ts;
        const past = ts.findIndex(([t]) => t > D + 1e-9);
        if (past === 0) c = [[0, ts[0][1]]];
        else if (past > 0) {
          c = ts.slice(0, past);
          if (c[c.length - 1][0] < D - 1e-9) c.push([D, valueAt(ts[past - 1], ts[past], D, hz)]);
        }
        res[side][key] = c.map(([t, v]) => [r6(t), r6(v)]);
      }
    }
    return res;
  }
  // rule 2: a drawing as saved (null: invalid; 'none' for an EQ or effect drawing with no curve left)
  function normalizeDrawing(lane, d) {
    if (!d || typeof d !== 'object' || !['beat', 'sec'].includes(d.unit) || !DRAW_KEYS[lane]) return null;
    const r3 = (v) => Math.round(v * 1e3) / 1e3;
    const clean = (pts, c) => {
      if (!Array.isArray(pts)) return null;
      const ok = pts.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
        .map(([x, v]) => [clamp(r3(x), 0, 1e5), c.hz ? Math.round(clamp(v, c.lo, c.hi)) : r3(clamp(v, c.lo, c.hi))])
        .map((p, i) => [p, i]).sort((a, b) => a[0][0] - b[0][0] || a[1] - b[1]).map(([p]) => p);
      const kept = [];
      for (const p of ok) {
        if (kept.length >= DRAW_MAX_POINTS) break;
        const n = kept.length;
        if (n >= 2 && kept[n - 1][0] === p[0] && kept[n - 2][0] === p[0]) continue;   // a third at one x
        kept.push(p);
      }
      return kept.length ? kept : null;
    };
    const out = { unit: d.unit };
    let any = false;
    for (const side of ['out', 'in']) {
      if (lane === 'volume') {
        const c = clean(d[side], DRAW_CURVES.gain);
        if (!c) return null;
        out[side] = c;
        any = true;
      } else {
        const deck = {};
        for (const key of DRAW_KEYS[lane]) {
          const c = clean(d[side]?.[DRAW_CURVES[key].name], DRAW_CURVES[key]);
          if (c) { deck[DRAW_CURVES[key].name] = c; any = true; }
        }
        out[side] = deck;
      }
    }
    if (lane === 'fx') {
      if ([1, 0.75, 0.5].includes(d.echoBeats)) out.echoBeats = d.echoBeats;
      if ([0.75, 0.5].includes(d.delayBeats)) out.delayBeats = d.delayBeats;
    }
    return any ? out : 'none';
  }
  // rule 6: a named shape as a drawing, so "Draw" starts from the shape. The shape's curves read
  // back to x; an 8 ms ramp read back as a step (two points at one x).
  function shapeDrawing(lane, shape, D, beatSec, glide, unit) {
    const pc = presetCurves({ preset: 'custom', lanes: { volume: 'crossfade', eq: 'none', effect: 'none', fx: 'none', [lane]: shape } }, D, beatSec);
    if (!pc) return null;
    const r3 = (v) => Math.round(v * 1e3) / 1e3;
    const toX = (pts) => {
      const xs = pts.map(([t, v]) => [r3(drawX(t, unit, beatSec, glide)), v]);
      for (let i = 1; i < pts.length; i++) if (pts[i][0] - pts[i - 1][0] <= CUT_RAMP_SEC + 1e-6 && pts[i][0] > pts[i - 1][0]) xs[i][0] = xs[i - 1][0];
      return xs.map(([x, v]) => [x, r3(v)]);
    };
    const d = { unit };
    for (const side of ['out', 'in']) {
      if (lane === 'volume') d[side] = toX(pc[side].gain);
      else {
        d[side] = {};
        for (const key of DRAW_KEYS[lane]) if (pc[side][key]) d[side][DRAW_CURVES[key].name] = toX(pc[side][key]);
      }
    }
    const fs = lane === 'fx' ? FX_SHAPES[shape] : null;
    if (fs?.send === 'echoSend') d.echoBeats = fs.beats;
    if (fs?.send === 'delaySend') d.delayBeats = fs.beats;
    return normalizeDrawing(lane, d);
  }

  // A saved window position back to song seconds, editor.md §6. grid: { downbeatSec, beatSec } of that
  // song (A's end grid for the mix-out, B's opening grid for the mix-in). moved: the grid changed by
  // more than a beat since the save, so the saved seconds were snapped to the new grid instead.
  function resolveWindow(pos, grid) {
    if (!pos) return null;
    const nudge = (pos.nudgeMs || 0) / 1000;
    if (!grid || !(grid.beatSec > 0) || !Number.isFinite(grid.downbeatSec)) return { sec: pos.sec, moved: false, snapped: false };
    // seconds only (no bar, as another app's mix file gives it): played at the second as saved, the way
    // Spotify plays its own (snapped to our grid's nearest beat, B came in 0.1-0.2 s off Spotify's on 4 of
    // 12 recorded pairs, the same in each take, 2026-12-11)
    if (!Number.isInteger(pos.bar)) return { sec: pos.sec, moved: false, snapped: false };
    const bar = 4 * grid.beatSec;
    const t = grid.downbeatSec + pos.bar * bar + (pos.beat || 0) * grid.beatSec + nudge;
    if (!Number.isFinite(pos.sec) || Math.abs(t - pos.sec) <= grid.beatSec) return { sec: Math.round(t * 1e6) / 1e6, moved: false, snapped: true };
    const k = Math.round((pos.sec - grid.downbeatSec) / bar);
    return { sec: Math.round((grid.downbeatSec + k * bar) * 1e6) / 1e6, moved: true, snapped: true, bar: k };
  }

  // A loop mix's curves (crossfade.js scheduleLoopMix), from its loopSchedule: the
  // baseline's (versions.md "The loop mix's baseline"), no trim.
  function loopCurves(plan) {
    const x = loopSchedule(plan, 0), half = x.bar / 2;
    const steps = (changes, until) => {
      const pts = [];
      for (const c of changes) {
        if (c.output > until) break;
        const prev = pts.length ? pts[pts.length - 1][1] : null;
        if (prev === null) pts.push([c.output, c.rate]);
        else if (Math.abs(prev - c.rate) > 1e-9) pts.push([c.output, prev], [c.output, c.rate]);
      }
      return pts;
    };
    return {
      durationSec: x.releaseAt,
      out: {
        gain: [[0, 1], [x.enterEnd, 1], [x.rampEnd, 0.6], [x.releaseAt, 0]],
        bassDb: [[x.mid - half, 0], [x.mid + half, BASS_CUT_DB]],
        highpassHz: [[x.rampEnd, 20], [x.releaseAt, 1500]],
        rate: steps(x.outChanges.filter((c) => c.active), x.releaseAt),
      },
      in: {
        gain: [[0, 0], [x.enterEnd, 0.55], [x.rampEnd, 1]],
        bassDb: [[0, BASS_CUT_DB], [x.mid - half, BASS_CUT_DB], [x.mid + half, 0]],
        rate: steps(x.inChanges, x.releaseAt),
      },
    };
  }

  // ───────── the loop mix ─────────
  // The outgoing song hands over to a stretch deck at the start of an
  // instrumental loop near its end and loops it. The incoming song comes in
  // on its own instrumental loop, bass cut, at the outgoing tempo. One master
  // tempo then ramps from the outgoing song's BPM to the incoming one's, both
  // decks following it beat by beat. The bass swaps, the outgoing loop drains
  // through a rising high-pass, the incoming loop lets go into the rest of
  // its song at its own tempo, and its player takes over two bars later.
  // Where a song is sung comes from its synced lyrics (the lyrics panel's
  // own lookup); the vocal mask is the fallback for a song
  // without them.
  const LOOP_BARS = 4;
  const LOOP_LENGTHS = [4, 2, 1];
  const ENTER_BARS = 4;
  const SETTLE_BARS = 2;
  const MAX_BPM_PER_BAR = 2.5;
  const MIN_RAMP_BARS = 2;
  const MAX_RAMP_BARS = 24;
  const VOCAL_ACTIVE = 0.25;
  const MAX_SUNG_SHARE = 0.03;
  const MAX_SUNG_RUN_SEC = 0.2;
  // Clear time before a loop: from lyrics (which time each line's end) a short
  // guard; from the mask, a whole beat. A synced line is padded at its start
  // (the breath before it) and its end (the voice's tail and reverb).
  const LYRIC_GUARD_SEC = 0.3;
  const LYRICS_WAIT_MS = 8000;
  const MIN_LOUDNESS = 0.6;
  const OUT_SEARCH_SEC = 60;
  const IN_SEARCH_SEC = 45;
  const OUT_REGION_SEC = OUT_SEARCH_SEC + 5;
  const IN_REGION_SEC = IN_SEARCH_SEC + 40;

  const LOOP_SETUP_SEC = 15;                      // the outgoing loop starts at least this far ahead of the playhead
  const HANDOVER_SEC = 0.025;                     // identical audio crossed this quickly is heard as one
  const BASS_CUT_DB = -18;

  // Why a pair can have no loop mix whatever its bars sound like, or '' (asked before either song is decoded).
  // The tempo: planLoopMix measures it on the loops found, up to a quarter beat off over one bar (LOOP_LENGTHS), so
  // only a gap past that on both songs is refused here.
  const LOOP_TEMPO_SLACK = (1 + 1 / 16) / (1 - 1 / 16);
  function loopVeto(out, inn) {
    const contrast = subBassContrast(out, inn);
    if (contrast >= V2_SUB_BASS_VETO) return `different sub-bass styles (${contrast.toFixed(2)} apart)`;
    const harmonic = harmonicEvidence(out, inn);
    if (harmonic.severeClash) return `the keys clash (${out.keyName} → ${inn.keyName}, ${harmonic.score})`;
    const bpms = (a, side) => [a.beatIntervalSec > 0 ? 60 / a.beatIntervalSec : 0, side?.bpm].filter((x) => x > 0);
    let least = Infinity;
    for (const o of bpms(out, out.tailBeats)) for (const i of bpms(inn, inn.headBeats)) for (const f of [1, 2, 0.5]) least = Math.min(least, stretchOf(i / f / o));
    if (Number.isFinite(least) && least > (1 + V2_LOOP_MAX_STRETCH) * LOOP_TEMPO_SLACK - 1) return `tempos ${Math.round(least * 100)}% apart (a v2 loop mix stretches at most ${Math.round(V2_LOOP_MAX_STRETCH * 100)}%)`;
    return '';
  }

  /**
   * The bars to loop on each side; null when there is no usable grid, and
   * { none: why } when a side has no instrumental bars (a
   * sung word is never looped). [out] is the outgoing song as asOutgoing() gives it;
   * [sung] is each song's sung spans from its synced lyrics, when it has them.
   */
  function planLoopMix(out, outBuffer, inn, inBuffer, earliestOutSec, sung = {}) {
    if (!out.beatIntervalSec || out.firstDownbeatSec == null || !out.bpm) return null;
    if (!inn.beatIntervalSec || inn.firstDownbeatSec == null || !inn.bpm) return null;
    // A music video (2026-12-01): its analysis is of its own audio, so its beats and vocal mask are the
    // video's; what doesn't fit it is the song's synced lyrics (loopSungSpans leaves them out) and a
    // constant grid run over a spoken intro or a skit. Its loops sit on the beat model's own downbeats only.
    const outBar = out.beatIntervalSec * 4;
    const inBar = inn.beatIntervalSec * 4;

    // outgoing: the latest instrumental loop that ends before the song does
    const outEnd = Math.min(out.durationSec - 0.5, outBuffer.duration - 0.1);
    const outFirst = Math.max(earliestOutSec, out.durationSec - OUT_SEARCH_SEC);
    const outPick = firstClean((bars) => loopsBetween(out.tailBeats, out.firstDownbeatSec, outBar, outFirst, outEnd, bars, out.musicVideo).reverse(), outBuffer, out.vocals ?? [], sung.out ?? null, out.beatIntervalSec);
    if (!outPick) return { none: `no instrumental bars near the end of the playing song${out.musicVideo ? ' (a music video: on its own downbeats only)' : ''}` };
    // incoming: the earliest instrumental loop in its opening
    const inEnd = Math.min(IN_SEARCH_SEC + LOOP_BARS * inBar, inBuffer.duration - 20);
    const inPick = firstClean((bars) => loopsBetween(inn.headBeats, inn.firstDownbeatSec, inBar, 0, inEnd, bars, inn.musicVideo), inBuffer, inn.vocals ?? [], sung.in ?? null, inn.beatIntervalSec);
    if (!inPick) return { none: `no instrumental bars in the opening of the next song${inn.musicVideo ? ' (a music video: on its own downbeats only)' : ''}` };
    // a loop's own length is its tempo: its beats exactly, bar line to bar line
    const outBeat = (outPick.end - outPick.start) / (outPick.bars * 4);
    const inBeat = (inPick.end - inPick.start) / (inPick.bars * 4);
    const outBpm = 60 / outBeat;
    const inBpm = 60 / inBeat;
    const fold = [1, 2, 0.5].reduce((best, f) => (Math.abs(Math.log(inBpm / f / outBpm)) < Math.abs(Math.log(inBpm / best / outBpm)) ? f : best));
    const target = inBpm / fold;
    // v2: the loop ramps the tempo over its bars, both loops heard at the ramped tempo, so it keeps the
    // 8% cap (a wider gap: a blend or filter mix instead; Stereo Love -> Midnight Sun, 11%, is never a loop)
    if (stretchOf(target / outBpm) > V2_LOOP_MAX_STRETCH) return { none: `tempos ${Math.round(stretchOf(target / outBpm) * 100)}% apart (a v2 loop mix stretches at most ${Math.round(V2_LOOP_MAX_STRETCH * 100)}%)` };
    const contrast = subBassContrast(out, inn);
    if (contrast >= V2_SUB_BASS_VETO) return { none: `different sub-bass styles (${contrast.toFixed(2)} apart)` };
    const harmonic = harmonicEvidence(out, inn);
    if (harmonic.severeClash) return { none: `the keys clash (${out.keyName} → ${inn.keyName}, ${harmonic.score})` };
    const rampBars = Math.min(MAX_RAMP_BARS, Math.max(MIN_RAMP_BARS, Math.ceil(Math.abs(target - outBpm) / MAX_BPM_PER_BAR)));
    // the incoming loop lets go only at its own loop boundary: whole incoming loops
    const inLoopOutBars = inPick.bars / fold;
    const totalBars = Math.ceil((ENTER_BARS + rampBars + 2) / inLoopOutBars) * inLoopOutBars;
    const pick = (key, p, beatSec, bpm) => ({ key, loop: [p.start, p.end], bars: p.bars, beatSec, bpm, vocal: p.vocal, checkedBy: p.checkedBy });
    const plan = {
      out: pick(out.fileKey, outPick, outBeat, outBpm),
      in: pick(inn.fileKey, inPick, inBeat, inBpm),
      fold, enterBars: ENTER_BARS, rampBars, exitBars: totalBars - ENTER_BARS - rampBars, totalBars,
    };
    plan.curves = loopCurves(plan);
    return plan;
  }

  // [bars]-bar loops in [from, to]: on the model's own downbeats where it has
  // them (the seam is the music's bar line), else AutoMix's constant grid.
  // modelOnly (a music video): no constant grid when the model's downbeats give no loop.
  function loopsBetween(side, anchor, bar, from, to, bars, modelOnly = false) {
    const loops = [];
    if (side && side.downbeats.length >= bars + 1) {
      const beat = 60 / side.bpm;
      const downs = side.downbeats;
      for (const start of downs) {
        if (start < from) continue;
        const target = start + bars * 4 * beat;
        const end = downs.reduce((best, d) => (Math.abs(d - target) < Math.abs(best - target) ? d : best), downs[0]);
        if (Math.abs(end - target) > beat / 4 || end > to) continue;   // a missed or doubled downbeat in between
        loops.push({ start, end });
      }
      if (loops.length) return loops;
    }
    if (to < from || modelOnly) return loops;
    const len = bars * bar;
    for (let t = anchor + Math.ceil((from - anchor) / bar) * bar; t + len <= to; t += bar) loops.push({ start: t, end: t + len });
    return loops;
  }

  // The first loop (in the order given) that grooves and is instrumental:
  // with synced lyrics, no sung line overlaps it or the guard before it;
  // without them, the vocal mask covers it and finds almost nothing sung in
  // it or the beat before it.
  function firstClean(candidates, buffer, vocals, sung, beatSec) {
    for (const bars of LOOP_LENGTHS) {
      const loops = candidates(bars);
      if (!loops.length) continue;
      // loudness of the quietest bar against the stretch's own: no fade-out tail, no breakdown
      const barLoud = (l) => Math.min(...Array.from({ length: bars }, (_, b) => rms(buffer, l.start + (b * (l.end - l.start)) / bars, l.start + ((b + 1) * (l.end - l.start)) / bars)));
      const louds = loops.map(barLoud);
      const typical = [...louds].sort((a, b) => a - b)[Math.floor(louds.length * 0.6)] ?? 0;
      for (let i = 0; i < loops.length; i++) {
        const l = loops[i];
        if (louds[i] < typical * MIN_LOUDNESS || louds[i] <= 0.01) continue;
        if (sung) {
          const from = l.start - LYRIC_GUARD_SEC;
          if (sung.some(([a, b]) => a < l.end && b > from)) continue;
          return { ...l, bars, vocal: 0, checkedBy: 'lyrics' };
        }
        const m = maskStats(vocals, l.start - beatSec, l.end);
        if (!m || m.share > MAX_SUNG_SHARE || m.longestRunSec > MAX_SUNG_RUN_SEC) continue;
        return { ...l, bars, vocal: m.share, checkedBy: 'mask' };
      }
    }
    return null;
  }

  // How much of [from, to) the vocal mask calls sung, and its longest sung run; null when it covers under 80%.
  // (a frame that isn't a number covers nothing: NaN isn't over VOCAL_ACTIVE, so it read as instrumental)
  function maskStats(windows, from, to) {
    let sung = 0, n = 0, covered = 0, run = 0, longest = 0, fps = 1;
    for (const w of windows) {
      const a = Math.max(0, Math.ceil((from - w.startSec) * w.fps));
      const b = Math.min(w.curve.length, Math.floor((to - w.startSec) * w.fps));
      let k = 0;
      for (let i = a; i < b; i++) {
        if (!Number.isFinite(w.curve[i])) { run = 0; continue; }
        n++; k++;
        if (w.curve[i] > VOCAL_ACTIVE) { sung++; run++; longest = Math.max(longest, run); } else run = 0;
      }
      if (b > a) { covered += k / w.fps; fps = w.fps; }
    }
    return n && covered >= (to - from) * 0.8 ? { share: sung / n, longestRunSec: longest / fps } : null;
  }

  // A synced line's shape, without its text: start and end (s; end null when the
  // provider gives none), its word count, and its words' [start, end] when timed.
  function lineShapes(lines, meta = null) {
    const shapes = [];
    for (const l of lines) {
      if (!Number.isFinite(l?.start)) continue;
      const timed = Array.isArray(l.words) ? l.words.filter((w) => Number.isFinite(w?.start) && Number.isFinite(w?.end) && w.end >= w.start) : [];
      const text = String(l.text ?? '').trim();
      if (!text && !timed.length) continue;   // a gap line
      shapes.push({
        start: l.start / 1000,
        end: Number.isFinite(l.end) && l.end > l.start ? l.end / 1000 : null,
        words: text ? text.split(/\s+/).length : timed.length,
        ...(notSung(text, l.start / 1000, meta) ? { notSung: true } : {}),
        wordTimes: timed.length ? timed.map((w) => [w.start / 1000, w.end / 1000]) : null,
      });
    }
    return shapes.sort((a, b) => a.start - b.start);
  }
  // Where each line is sung (versions.md "Where a song is sung", 2026-11-24). With
  // word times: the first word's start to the last word's end + 0.3 s. Without: the
  // line's start to the earliest of the next line's start, the start + its words x
  // 0.35 s + 0.5 s, its own end when the provider gives one, and 10 s. (Until then a
  // line without word times was sung up to the next line, 10 s at most: nearly
  // every second of a song counted as sung, and Automix v2's ladder fell to the
  // hand-over.) A line with no words (0, or no count at all) and no word times is
  // a gap, as lineShapes skips it: no span (a NaN count made a NaN span).
  const LINE_WORD_SEC = 0.35, LINE_PAD_SEC = 0.5, LINE_MAX_SEC = 10, WORD_TAIL_SEC = 0.3;
  function sungSpansFromLines(shapes) {
    const spans = [];
    shapes.forEach((l, i) => {
      if (l.wordTimes?.length) {
        spans.push([Math.min(...l.wordTimes.map((w) => w[0])), Math.max(...l.wordTimes.map((w) => w[1])) + WORD_TAIL_SEC]);
        return;
      }
      if (!(l.words > 0) || !Number.isFinite(l.start)) return;
      const next = shapes.slice(i + 1).find((n) => n.start > l.start)?.start ?? Infinity;
      const end = Math.min(next, l.start + l.words * LINE_WORD_SEC + LINE_PAD_SEC, l.end ?? Infinity, l.start + LINE_MAX_SEC);
      spans.push([l.start, Math.max(end, l.start)]);
    });
    return spans;
  }
  // The vocal mask, where the song has one, still hears a gap: inside a sung span a
  // run of a beat or more with the mask under 0.3 isn't sung (so lyrics never mark
  // sung what the mask hears as instrumental for 2 s or more either).
  const MASK_GAP = 0.3;
  // Cached by the spans, the mask (a.vocals) and the beat, not by the analysis object: the
  // planner hands this a fresh copy of the song every tick (withBarPhase, asOutgoing,
  // musicEnd spread it), so a cache by the analysis missed every time and the carve
  // (50 steps a second of song) re-ran on every plan, a whole core in Firefox (2026-11-26).
  const carved = new WeakMap();   // spans array -> WeakMap(vocals array -> Map(beat -> carved spans))
  function carveSung(spans, a) {
    if (!Array.isArray(spans) || !a?.vocals?.length) return spans;
    const beat = a.beatIntervalSec > 0 ? a.beatIntervalSec : 0.5, out = [];
    let byV = carved.get(spans);
    if (!byV) { byV = new WeakMap(); carved.set(spans, byV); }
    let byBeat = byV.get(a.vocals);
    if (!byBeat) { byBeat = new Map(); byV.set(a.vocals, byBeat); }
    if (byBeat.has(beat)) return byBeat.get(beat);
    // lines that touch or overlap are one run first: a breath across a line change is one gap
    const runs = [];
    for (const [x, y] of [...spans].sort((p, q) => p[0] - q[0])) {
      const last = runs[runs.length - 1];
      if (last && x <= last[1]) last[1] = Math.max(last[1], y); else runs.push([x, y]);
    }
    const mask = (t) => { for (const w of a.vocals) { const i = Math.round((t - w.startSec) * w.fps); if (i >= 0 && i < w.curve.length) return Number.isFinite(w.curve[i]) ? w.curve[i] : null; } return null; };
    for (const [x, y] of runs) {
      let from = x, gapAt = null;
      for (let t = x; t < y; t += 0.02) {
        const m = mask(t);
        if (m != null && m < MASK_GAP) { if (gapAt == null) gapAt = t; continue; }
        if (gapAt != null && t - gapAt >= beat) { if (gapAt > from) out.push([from, gapAt]); from = t; }
        gapAt = null;
      }
      if (gapAt != null && y - gapAt >= beat) { if (gapAt > from) out.push([from, gapAt]); }
      else if (y > from) out.push([from, y]);
    }
    byBeat.set(beat, out);
    return out;
  }

  // Song details from YouTube Music's queue (crossfade-page.js), for the lyrics lookup.
  // Asks for the same song while one is under way share its answer (a second
  // ask used to answer the first with nothing, so the overview, open during the
  // loop mix's lookup, could leave a song without lyrics and change its loop).
  const metaWaits = new Map();   // id -> { promise, resolve }
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.ch !== 'vivi-xfade' || d.dir !== 'out' || d.type !== 'meta') return;
    const w = metaWaits.get(d.id);
    if (!w) return;
    metaWaits.delete(d.id);
    w.resolve(d.meta || null);
  });
  function songMeta(id) {
    const pending = metaWaits.get(id);
    if (pending) return pending.promise;
    const w = {};
    w.promise = new Promise((resolve) => { w.resolve = resolve; });
    metaWaits.set(id, w);
    window.postMessage({ ch: 'vivi-xfade', dir: 'in', type: 'meta', id }, window.location.origin);
    setTimeout(() => { if (metaWaits.get(id) === w) { metaWaits.delete(id); w.resolve(null); } }, 3000);
    return w.promise;
  }

  // Where [id] is sung, from its synced
  // lyrics (the lyrics panel's lookup and cache); null when it has none, or
  // they don't come in time: the loop mix then goes by the vocal mask.
  // One lookup per song at a time: the loop mix's and the planner's, made at the same moment, share its answer.
  const linesInflight = new Map();
  function lyricLines(id) {
    let p = linesInflight.get(id);
    if (!p) {
      p = findLines(id).finally(() => linesInflight.delete(id));
      linesInflight.set(id, p);
    }
    return p;
  }
  async function findLines(id) {
    try {
      const L = window.__viviLyrics;
      if (!L?.fetchBestLyrics) return null;
      const meta = await songMeta(id);
      if (!meta?.song) return null;
      const track = { song: meta.song, artist: meta.artist || '', album: meta.album || '', duration: meta.duration || null, videoId: id };
      // the providers the listener turned away from for this song stay out, as in the lyrics panel
      const excludeKeys = await window.__viviLyricsUI?.loadExcludedProviders?.(track).catch?.(() => []) ?? [];
      const found = await Promise.race([
        L.fetchBestLyrics(track, { excludeKeys }).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), LYRICS_WAIT_MS)),
      ]);
      if (!found || found.mode === 'plain' || !Array.isArray(found.lines) || !found.lines.length) return null;
      const shapes = lineShapes(found.lines, meta);
      return shapes.length ? shapes : null;
    } catch { return null; }
  }
  async function sungSpans(id) {
    const shapes = await lyricLines(id);
    const spans = shapes ? sungSpansFromLines(shapes) : [];
    return spans.length ? spans : null;
  }
  // A timed line that isn't sung (versions.md "The loop mix's baseline" rule 6): a credit
  // ("作曲: …", "Letra: …", "Lyrics by …", "Prod. …"), the song's title or artist alone,
  // symbols only, or a start before 0. NetEase sends credits as timed lines, with no end.
  const CREDIT_LINE = /^\s*(?:作词|作詞|作曲|编曲|編曲|词|詞|曲|制作人|製作人|监制|監製|混音|母带|母帶|和声|和聲|录音|錄音|出品|发行|發行|letra|m[uú]sica|compositor(?:es)?|autor(?:es)?|lyrics?|lyricist|written|writers?|words|music|composed|composer|composition|arranged|arrangement|arranger|produced|producers?|prod\.?|mixed|mixing|mastered|mastering|recorded|engineer(?:ed)?)\s*(?:by\b|[:：]|\s-\s)/iu;
  const plainOf = (x) => String(x ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  function notSung(text, startSec, meta) {
    if (!(startSec >= 0)) return true;
    if (!text) return false;
    if (!/[\p{L}\p{N}]/u.test(text)) return true;
    if (CREDIT_LINE.test(text) || /^\s*prod\.\s/i.test(text)) return true;
    const t = plainOf(text);
    const names = [meta?.song, meta?.artist].map(plainOf).filter(Boolean);
    return names.some((n) => t === n) || (names.length === 2 && t.includes(names[0]) && t.includes(names[1]));
  }

  // The loop mix's sung spans, as the baseline reads
  // them: each line padded 0.15 s before and 0.35 s after; a line with word times ends at its
  // last word, one without at its own end, else at the next line, 10 s at most.
  const LOOP_LYRIC_LEAD_SEC = 0.15, LOOP_LYRIC_TAIL_SEC = 0.35;
  function loopSpansFromLines(shapes) {
    const spans = [];
    shapes.forEach((l, i) => {
      if (!Number.isFinite(l?.start) || l.notSung) return;
      const next = shapes.slice(i + 1).find((n) => n.start > l.start && !n.notSung)?.start;
      const end = l.wordTimes?.length
        ? Math.max(...l.wordTimes.map((w) => w[1]))
        : Math.min(l.start + LINE_MAX_SEC, l.end ?? next ?? l.start + LINE_MAX_SEC);
      spans.push([l.start - LOOP_LYRIC_LEAD_SEC, Math.max(end, l.start) + LOOP_LYRIC_TAIL_SEC]);
    });
    return spans;
  }
  async function loopSungSpans(id) {
    // a music video: the song's lyrics aren't timed on its audio (as lyricSpans), so its vocal mask
    if (results.get(id)?.musicVideo) return null;
    const shapes = await lyricLines(id);
    const spans = shapes ? loopSpansFromLines(shapes) : [];
    return spans.length ? spans : null;
  }

  // (each stretch copied into an array of our own first: in Firefox the song's own samples are the page's,
  // and reading them one by one through the wrapper held the page for most of a second)
  let rmsCopy = new Float32Array(0);
  function rms(buffer, from, to) {
    const a = Math.max(0, Math.floor(from * buffer.sampleRate));
    const b = Math.min(buffer.length, Math.floor(to * buffer.sampleRate));
    if (!(b > a)) return 0;
    let data;
    if (typeof buffer.copyFromChannel === 'function') {
      if (rmsCopy.length < b - a) rmsCopy = new Float32Array(b - a);
      data = rmsCopy.subarray(0, b - a);
      buffer.copyFromChannel(data, 0, a);
    } else data = buffer.getChannelData(0).subarray(a, b);
    let ss = 0, n = 0;
    for (let i = 0; i < data.length; i += 16) { ss += data[i] * data[i]; n++; }
    return Math.sqrt(ss / n);
  }

  /**
   * The whole mix on one beat clock from [t0] (the audio time the outgoing
   * song reaches its loop start): every deck change, and the times the
   * player needs (scheduleLoopMix, without the decks: crossfade.js posts them).
   */
  function loopSchedule(plan, t0) {
    const { out, in: inn, fold } = plan;
    const beats = plan.totalBars * 4;
    const settleBeats = Math.round((SETTLE_BARS * 4) / fold);
    const rampFrom = plan.enterBars * 4;
    const rampTo = (plan.enterBars + plan.rampBars) * 4;
    const target = inn.bpm / fold;
    const tempo = (k) => (k < rampFrom ? out.bpm : k >= rampTo ? target : out.bpm + ((target - out.bpm) * (k - rampFrom + 0.5)) / (rampTo - rampFrom));
    const beatTimes = [t0];
    for (let k = 0; k < beats + settleBeats; k++) beatTimes.push(beatTimes[k] + 60 / tempo(k));
    const outLoopBeats = out.bars * 4;
    const inLoopBeats = inn.bars * 4;
    const inPerBeat = fold * inn.beatSec;   // incoming track seconds per outgoing beat
    const outChanges = [], inChanges = [];
    for (let k = 0; k < beats; k++) {
      const t = beatTimes[k], T = tempo(k);
      outChanges.push({ output: t, input: out.loop[0] + (k % outLoopBeats) * out.beatSec, rate: (T * out.beatSec) / 60, active: true, loop: out.loop });
      inChanges.push({ output: t, input: inn.loop[0] + ((k * fold) % inLoopBeats) * inn.beatSec, rate: (T * inPerBeat) / 60, active: true, loop: inn.loop });
    }
    const releaseAt = beatTimes[beats];
    outChanges.push({ output: releaseAt + 0.05, input: out.loop[0], rate: 1, active: false, loop: null });
    inChanges.push({ output: releaseAt, input: inn.loop[1], rate: 1, active: true, loop: null });
    const elementAt = beatTimes[beats + settleBeats];
    const elementTrackTime = inn.loop[1] + (elementAt - releaseAt);
    inChanges.push({ output: elementAt + 0.1, input: elementTrackTime + 0.1, rate: 1, active: false, loop: null });
    const midBeat = Math.round((rampFrom + rampTo) / 2);
    return {
      t0, beatTimes, outChanges, inChanges, releaseAt, elementAt, elementTrackTime,
      enterEnd: beatTimes[rampFrom], rampEnd: beatTimes[rampTo],
      mid: beatTimes[midBeat], bar: 4 * (60 / tempo(midBeat)),
      handoffAt: beatTimes[midBeat],
      HANDOVER_SEC, BASS_CUT_DB,
    };
  }

  window.__viviAutomix = {
    isEnabled: () => enabled,
    getBars: () => barsSetting,
    kickLockAllowed,
    request,
    savedFirst,
    get: (id) => results.get(id) ?? null,
    // Best Mix (best-mix.md rule 3): a song's saved analysis without analysing it (null: none), and Apple's for it
    saved: async (id) => results.get(id) ?? withBarPhase(await askHostWhenReady({ type: 'cached', id }).catch(() => null)) ?? null,
    appleFor: (id) => (useApple ? appleAnalysisOf(id, true) : Promise.resolve(null)),   // best-mix.md rule 3: only while its setting is on
    statusOf: (id) => status.get(id) ?? null,
    progressOf,
    plan,
    withBarPhase,
    heard,
    freshPlan,
    recentMoves: () => [...recentMoves],
    recentTools: () => recentTools.map((t) => [...t]),
    autoTools,
    applyTools,
    singsOut,
    asOutgoing,
    gridOk: (a) => !!gridOf(a) && a.gridConfidence >= MIN_GRID_CONFIDENCE,
    audioBytes,
    planLoopMix, loopVeto,
    sungSpans,
    lyricLines,
    sungSpansFromLines,
    carveSung,
    loopSpansFromLines,
    lineShapes,
    loopSungSpans,
    // fixtures and tests: a song's sung spans as if its lyrics had come in (null: none)
    primeSung: (id, spans) => { planRev++; sungCache.set(id, { spans: Array.isArray(spans) ? spans : null, at: Date.now(), tries: 2 }); },
    planRev: () => planRev,
    meta: songMeta,
    loopSchedule,
    djShape,
    glideSteps,
    trimmed, fadeGains,
    dropInTrim,
    DROP_IN_OUT_DB,
    kickLock,
    kickSource, kickSourceOf,
    presetCurves, migratePick, normalizeOverride, withSplit, keepOther, readMixFile, writeMixFile, exportOverride, mixChanges, importPlan, mixQueue, foldOverride, foldNote, editorGrid, windowLimits, nudgeWindow, beatMatchOf,
    isRoll, rollEdit, cuedAt, inSpeedAt, hold,
    pointCurves, drawSec, drawX, shapeDrawing, normalizeDrawing, songSpeed,
    BASS_KILL_DB, BASS_BOOST_DB, BASS_PEAK, BASS_DIP, bassDbOfY, yOfBassDb, bassStages, BASS_STAGE_DB: BASS_STAGES.map((r) => r[0]),
    resolveWindow,
    PRESET_LANES,
    LANE_VALUES,
    FX_SHAPES,
    LOOP: { OUT_REGION_SEC, IN_REGION_SEC, LOOP_SETUP_SEC },
    setStatus,
    getLiveState: () => ({ ...live }),
    // a message to the analysis frame (split.js)
    askFrame: (msg, transfer = [], timeoutMs) => askHost(msg, transfer, timeoutMs),
    // the addon copy's fit and level in the analysis frame's worker (addons/fit.worker.js);
    // `transfer`: the job's arrays, handed over (gone here afterwards)
    addonWork: (job, transfer = []) => askHost({ id: 'addon', type: 'addonWork', job, transfer }, transfer, 60000),
  };
})();
