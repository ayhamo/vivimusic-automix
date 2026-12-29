/* Vivimusic Web+ — automix/split-host.js  (in the hidden analysis frame, beside host.js)
 *
 * Splits a song into voice, drums, bass and the rest for mixes drawn with parts of a song
 * (split.js). The model (htdemucs, 126 MB) is not in the extension: it is downloaded once, when
 * the setting is turned on, checked piece by piece, and kept in this browser until the setting
 * is turned off. The splitting runs in split.worker.js on the graphics card; without one the
 * browser can use, nothing is downloaded and mixes play whole songs.
 */
(() => {
  'use strict';
  const PARENT_ORIGIN = 'https://music.youtube.com';
  const SR = 44100;                 // the model's rate
  const CONTEXT = SR;               // a second of the song on both sides of what is needed: the model hears where it is
  const SEG = 343980;               // the model's length, 7.8 s
  const ANSWER_MS = 90000;
  const IDLE_MS = 20000;            // the worker holds about 2 GB of graphics memory: gone this long after its last job
  const FADE = Math.round(0.006 * SR);
  const MODEL_URL = 'https://huggingface.co/monteslu/htdemucs-web-onnx/resolve/a4a57cc0cf707e5b9a3e6ad3c2c4b21fcbe608c1/';
  // file, bytes, SHA-256, and true where its result is read back from the graphics card
  const PIECES = [
    ['htdemucs_p00.onnx', 28110, 'dc981b294afd05180890334d7a1994bd01af049c828634f5e9589c996baf9342'],
    ['htdemucs_p01.onnx', 16551977, 'a3dbe16bfa14cc438bc9906e7949658794d4df8a23260815d4ebc7bbaa0e2cba'],
    ['htdemucs_p02.onnx', 293808, '2dd65ec05b6d1b3eba32394b7c39c3081d7086542373a5011e01a414b4f8504e'],
    ['htdemucs_p03.onnx', 6207085, 'e306ad650ef8f41c34f5c68b0f25fbc2d9944ebecc810dddfd00e96f9370bf82'],
    ['htdemucs_p04.onnx', 21052, 'b67b06ddbacdce6d25f3c2390018b1c3cac81124e85e99abeaab223b7a5ea4bd'],
    ['htdemucs_p05.onnx', 36401, '72800f59b4897a8d4768ae89a60712c24c3b35528348b6d3298a53cceed1df2a'],
    ['htdemucs_p06.onnx', 293435, '3a13a16ba15a5a6b1afb99597ab4dc72333d002d634964017244b46fec14be7d'],
    ['htdemucs_p07.onnx', 6205601, '745602c473ea3887e483fd2ced4ed191356294c9591d0cf595c9cf048c81ebf1'],
    ['htdemucs_p08.onnx', 16789948, '9885a20cd42090b0033c2dc9be4f236b15e930896d0040caf684f0600402e0a0'],
    ['htdemucs_p09.onnx', 12663168, 'c477f4ce84e2a936effab2a2c6260dba42a4062e02fddeb5f18afe1d2c757615'],
    ['htdemucs_p10.onnx', 12656234, '56cc39a9bb812a5cd4daefe0a0d903dc7b752866d88694b4e7063dcf764a6060'],
    ['htdemucs_p11.onnx', 12663251, '6bbb50b8afe31ea1dce6c9c2a5025d5dd35a05331841eeeade983ac443b21e09'],
    ['htdemucs_p12.onnx', 12655956, '857583f4618a255f675cb146aef3276cf3aca682a0df34c05c2913ef6197ed50'],
    ['htdemucs_p13.onnx', 22007636, 'a72774f04ee131596066c9768f430f8671e85635a44b56972310e368a3a5f71b'],
    ['htdemucs_p14.onnx', 5149584, '90542229d4662c01e428282838d1b39b840dfce7f2081a4ac5157e7b6fd3b6e3'],
    ['htdemucs_p15.onnx', 884773, 'e46d3a24d84627ed85b13328a07e2717a9ddfdfb7fe8e318739d08db022b97c3'],
    ['htdemucs_p16.onnx', 441716, '1f4acdec85a277613cc7929d4f51601ce0a58bee5f77034f437192b7a8db0d66'],
    ['htdemucs_p17.onnx', 184145, '396a306a69ab388eb4b6773106c10862bb3249808109144c2d8e9b49c1d28988'],
    ['htdemucs_p18.onnx', 43437, '488d9cb2672cb1211a719a9170c76eef1cf1d278d832f8a756ce4cfa85836346', true],
    ['htdemucs_p19.onnx', 73203, '331d197571f917b752416592b3cc776ede027a87258adf461d65bfd5753db327'],
    ['htdemucs_p20.onnx', 30725, 'b7acdfcda80ca8d1f23768af12ec8b93d5b46d5f3918629859380ee5d864777e', true]
  ];
  const TOTAL = PIECES.reduce((s, p) => s + p[1], 0);
  const reply = (msg, transfer) => parent.postMessage({ ch: 'vivi-automix', ...msg }, PARENT_ORIGIN, transfer || []);
  const tell = (s) => chrome.storage.local.set({ automixSplitState: { ...s, at: Date.now() } });

  // ───────── the model's files ─────────
  let dbp = null;
  function db() {
    dbp ??= new Promise((resolve, reject) => {
      const r = indexedDB.open('vivi-split', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('files');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => { dbp = null; reject(r.error); };
    });
    return dbp;
  }
  async function store(mode, f) {
    const tx = (await db()).transaction('files', mode), q = f(tx.objectStore('files'));
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(q?.result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('storage failed'));
    });
  }
  const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
  async function gpuOk() {
    const a = await navigator.gpu?.requestAdapter?.().catch(() => null);
    return !!a?.features.has('shader-f16');   // (the model's numbers are 16 bit)
  }
  // (the setting as it is now: this tab or another may have changed it while a request waited its turn)
  const wanted = () => new Promise((r) => chrome.storage.local.get({ automixSplit: false }, (x) => r(x.automixSplit === true)));
  let stopGet = null;
  // Downloads what is missing (a broken-off download goes on where it was), one tab at a time.
  function getModel() {
    return navigator.locks.request('vivi-split-model', async () => {
      if (!(await wanted())) return;
      if (!(await gpuOk())) { await tell({ state: 'nogpu' }); return; }
      const have = new Set(await store('readonly', (s) => s.getAllKeys()));
      let got = 0;
      const missing = PIECES.filter((p) => { if (have.has(p[2])) { got += p[1]; return false; } return true; });
      const ctl = stopGet = new AbortController();
      try {
        for (const [file, size, sha] of missing) {
          if (!(await wanted())) return;
          await tell({ state: 'loading', got, total: TOTAL });
          const r = await fetch(MODEL_URL + file, { signal: ctl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
          if (!r.ok) throw new Error(`download failed (${r.status})`);
          const bytes = await r.arrayBuffer();
          if (bytes.byteLength !== size || hex(await crypto.subtle.digest('SHA-256', bytes)) !== sha) throw new Error('a file arrived damaged');
          if (ctl.signal.aborted) return;
          await store('readwrite', (s) => s.put(bytes, sha));
          got += size;
        }
        if (!ctl.signal.aborted && await wanted()) await tell({ state: 'ready' });
      } catch (e) {
        if (!ctl.signal.aborted) await tell({ state: 'failed', why: String(e?.message || e) });
      } finally { if (stopGet === ctl) stopGet = null; }
    });
  }
  function dropModel() {
    stopGet?.abort();
    endWorker();
    return navigator.locks.request('vivi-split-model', async () => {
      if (await wanted()) return;
      await store('readwrite', (s) => s.clear());
      await tell({ state: 'off' });
    });
  }

  // ───────── the splitter ─────────
  let worker = null, idle = 0, waiting = null;
  function endWorker(why = 'stopped') {
    clearTimeout(idle);
    worker?.terminate();
    worker = null;
    waiting?.reject(new Error(why));
    waiting = null;
  }
  function ask(msg, transfer) {
    const late = setTimeout(() => endWorker('the splitter did not answer'), ANSWER_MS);   // (a hung graphics driver)
    return new Promise((resolve, reject) => { waiting = { resolve, reject }; worker.postMessage(msg, transfer); }).finally(() => { clearTimeout(late); waiting = null; });
  }
  async function ensureWorker() {
    clearTimeout(idle);
    if (worker) return;
    const files = await Promise.all(PIECES.map((p) => store('readonly', (s) => s.get(p[2]))));
    if (files.some((f) => !f)) { await tell({ state: 'failed', why: 'the download is incomplete' }); throw new Error('the model is incomplete'); }
    const w = worker = new Worker(chrome.runtime.getURL('src/automix/split.worker.js'), { type: 'module' });
    w.onmessage = (e) => { if (worker !== w) return; if (e.data.error) waiting?.reject(new Error(e.data.error)); else waiting?.resolve(e.data); };
    w.onerror = (e) => { if (worker === w) endWorker(String(e?.message || 'the splitter failed')); };
    await ask({ type: 'load', pieces: files.map((bytes, i) => ({ bytes, cpu: !!PIECES[i][3] })) }, files);
  }
  // The stretches of the song the layers play, in samples, each with its context, joined where they meet
  function regions(layers, rate, n) {
    const r = layers.filter((l) => l.part !== 'all' && l.part !== 'hits').map((l) => {
      const a = l.sec * SR, len = (l.loop > 0 ? Math.min(l.loop, (l.to - l.at) * rate) : (l.to - l.at) * rate) * SR;
      let from = Math.max(0, Math.floor(a - CONTEXT)), to = Math.min(n, Math.ceil(a + len + CONTEXT));
      const lack = SEG - (to - from);
      if (lack > 0) { from = Math.max(0, from - (lack >> 1)); to = Math.min(n, from + SEG); from = Math.max(0, to - SEG); }
      return [from, to];
    }).filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
    const out = [];
    for (const x of r) { const l = out[out.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else out.push(x); }
    return out;
  }
  // One of Web Audio's filters over x, in place: 'hp' and 'lp' 12 dB an octave, 'low' and 'high' shelves of g dB
  function filter(x, kind, f, g = 0) {
    const w = (2 * Math.PI * Math.min(f, SR * 0.49)) / SR, c = Math.cos(w), s = Math.sin(w), al = s * Math.SQRT1_2;
    let b, a;
    if (kind === 'hp' || kind === 'lp') {
      const u = kind === 'hp' ? 1 : -1, k = 1 + u * c;
      b = [k / 2, -u * k, k / 2]; a = [1 + al, -2 * c, 1 - al];
    } else {
      const A = 10 ** (g / 40), u = kind === 'low' ? 1 : -1, k = 2 * Math.sqrt(A) * al, p = A + 1, m = A - 1;
      b = [A * (p - u * m * c + k), u * 2 * A * (m - u * p * c), A * (p - u * m * c - k)];
      a = [p + u * m * c + k, -u * 2 * (m + u * p * c), p + u * m * c - k];
    }
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i], y = (b[0] * v + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2) / a[0];
      x2 = x1; x1 = v; y2 = y1; y1 = y; x[i] = y;
    }
  }
  // A drawn drum (automix.js normalizeSplit): one hit, `rate` times as long, as the deck plays the tape that much
  // faster, and no longer than its layer (len samples)
  function hit(l, rate, len) {
    const tones = l.tones || [], noises = l.noises || [], long = Math.max(...tones.map((t) => t[3]), ...noises.map((t) => t[2]));
    const n = Math.min(len, Math.ceil(long * 7 * rate * SR)), y = new Float32Array(n), up = Math.round(0.001 * SR);
    for (const [f0, f1, glide, fade, level] of tones) {
      let ph = 0;
      for (let i = 0; i < n; i++) {
        const t = i / SR / rate;
        y[i] += Math.sin(ph) * level * Math.exp(-t / fade);
        ph += (2 * Math.PI * (f1 + (f0 - f1) * (glide > 0 ? Math.exp((-3 * t) / glide) : 0))) / SR;
      }
    }
    noises.forEach(([lo, hi, fade, level], j) => {
      const z = new Float32Array(n);
      let r = 12345 + j * 7919;   // (the same noise every time)
      for (let i = 0; i < n; i++) { r = (Math.imul(r, 1103515245) + 12345) & 0x7fffffff; z[i] = r / 0x40000000 - 1; }
      filter(z, 'hp', lo); filter(z, 'lp', hi);
      for (let i = 0; i < n; i++) y[i] += z[i] * level * Math.exp(-i / SR / rate / fade);
    });
    for (let i = 0; i < Math.min(up, n); i++) y[i] *= i / up;
    return y;
  }
  function drum(l, rate, len) {
    const x = new Float32Array(len), one = hit(l, rate, len), every = l.loop > 0 ? l.loop : Infinity;
    for (let k = 0; k === 0 || k * every * rate * SR < len; k++) {
      for (const t of l.hits) {
        const o = Math.round((t + (k ? k * every : 0)) * rate * SR);
        for (let i = 0; i < one.length && o + i < len; i++) x[o + i] += one[i];
      }
      if (every === Infinity) break;
    }
    return x;
  }
  // A drawing's numbers are each kept in bounds, but not what they add up to: a piece louder than this many times
  // full scale is brought down to it (real mixes: drawn drums reach 2.7, a tape's gains add up to 8 at most)
  const LOUDEST = { drums: 4, tape: 8 };
  function calm(ch, most) {
    let peak = 0;
    for (const x of ch) for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    if (peak > most) for (const x of ch) for (let i = 0; i < x.length; i++) x[i] *= most / peak;
    return ch;
  }
  // The layers as one piece of sound at the song's own speed, from the first one's start (split.js)
  // (pauses between the layers: a long drawing takes seconds, and downloads share this thread in Firefox. By
  // message, not by timer: a tab in the background may get its timers only once a second)
  const pause = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });
  async function render(song, parts, layers, rate) {
    const at = Math.min(...layers.map((l) => l.at)), end = Math.max(...layers.map((l) => l.to));
    const n = Math.ceil((end - at) * rate * SR), out = [new Float32Array(n), new Float32Array(n)];
    let last = performance.now();
    for (const l of layers) {
      if (!l.gain && !l.end) continue;
      const from = Math.round((l.at - at) * rate * SR), len = Math.min(n - from, Math.round((l.to - l.at) * rate * SR)), start = Math.round(l.sec * SR), loop = l.loop > 0 ? Math.round(l.loop * SR) : 0;
      const drawn = l.part === 'hits' ? drum(l, rate, len) : null;
      const reg = l.part === 'all' || drawn ? null : parts.find((p) => start >= p.from && start < p.to);
      if (l.part !== 'all' && !drawn && !reg) continue;   // (past the song's end)
      for (let c = 0; c < 2; c++) {
        const whole = song[c], o = out[c], x = new Float32Array(len);
        const one = (k) => {
          if (k < 0 || k >= whole.length) return 0;
          if (!reg) return whole[k];
          const i = k - reg.from;
          if (i < 0 || i >= reg.to - reg.from) return 0;
          return l.part === 'music' ? whole[k] - reg.stems.vocals[c][i] : reg.stems[l.part][c][i];
        };
        for (let i = 0; i < len; i++) {
          let v;
          if (drawn) v = drawn[i];
          else if (loop) {
            // a repeat's last 6 ms cross into the sound just before its start: no click at the join
            const k = i % loop, left = loop - k;
            v = one(start + k);
            if (left <= FADE && loop > 2 * FADE) { const x = left / FADE; v = v * x + one(start + k - loop) * (1 - x); }
          } else v = one(start + i);
          x[i] = v;
        }
        if (l.hp) filter(x, 'hp', l.hp);
        if (l.lp) filter(x, 'lp', l.lp);
        if (l.low) filter(x, 'low', 200, l.low);
        if (l.high) filter(x, 'high', 1200, l.high);
        const slope = l.end == null ? 0 : (l.end - l.gain) / len;
        for (let i = 0; i < len; i++) o[from + i] += x[i] * (l.gain + slope * i) * Math.min(1, (i + 1) / FADE, (len - i) / FADE);
      }
      if (performance.now() - last > 50) { await pause(); last = performance.now(); }
    }
    return out;
  }
  // The tape and, after it, the drawn drums alone at the mix's own speed: the stretcher would blur each hit another way
  async function tapeAndDrums(song, parts, layers, rate) {
    const drums = layers.filter((l) => l.part === 'hits');
    if (!drums.length) return [calm(await render(song, parts, layers, rate), LOUDEST.tape)];
    const tape = drums.length < layers.length && await render(song, parts, layers.map((l) => (l.part === 'hits' ? { ...l, gain: 0, end: null } : l)), rate);
    return [tape ? calm(tape, LOUDEST.tape) : [0, 1].map(() => new Float32Array(Math.ceil((Math.max(...layers.map((l) => l.to)) - Math.min(...layers.map((l) => l.at))) * rate * SR))), calm(await render(song, [], drums, 1), LOUDEST.drums)];
  }
  async function toRate(ch, sampleRate) {
    if (sampleRate === SR) return ch;
    const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: Math.ceil((ch[0].length * sampleRate) / SR), sampleRate });
    const buf = ctx.createBuffer(2, ch[0].length, SR);
    ch.forEach((x, c) => buf.copyToChannel(x, c));
    const src = new AudioBufferSourceNode(ctx, { buffer: buf });
    src.connect(ctx.destination);
    src.start();
    const r = await ctx.startRendering();
    return [0, 1].map((c) => { const x = new Float32Array(r.length); r.copyFromChannel(x, c); return x; });
  }
  async function tapeOf({ bytes, layers, rate, sampleRate }) {
    const buf = await new OfflineAudioContext({ numberOfChannels: 2, length: 1, sampleRate: SR }).decodeAudioData(bytes);
    const song = [0, 1].map((c) => buf.getChannelData(Math.min(c, buf.numberOfChannels - 1)));   // (the decoded sound itself: only read)
    const parts = [], rs = regions(layers, rate, buf.length);
    // only the parts the layers play: each one costs the worker time and memory of its own
    const need = [...new Set(layers.filter((l) => l.part !== 'all' && l.part !== 'hits').map((l) => (l.part === 'music' ? 'vocals' : l.part)))];
    if (rs.length) {
      try {
        await ensureWorker();
        for (const [from, to] of rs) {
          const ch = song.map((x) => x.slice(from, to));
          parts.push({ from, to, stems: (await ask({ type: 'split', ch, need }, ch.map((x) => x.buffer))).stems });
        }
      } catch (e) { endWorker(); throw e; }   // (a lost graphics card: the next job starts afresh)
      idle = setTimeout(() => endWorker(), IDLE_MS);
    }
    const out = [];
    for (const ch of await tapeAndDrums(song, parts, layers, rate)) out.push(...await toRate(ch, sampleRate));
    return out;
  }

  let queue = Promise.resolve();   // one song at a time
  window.addEventListener('message', (e) => {
    if (e.origin !== PARENT_ORIGIN || e.source !== parent || e.data?.ch !== 'vivi-automix') return;
    const d = e.data;
    const answer = (p) => p.then((r) => reply({ type: 'result', fileKey: d.fileKey, result: r ?? null }, Array.isArray(r) ? r.map((x) => x.buffer) : []),
      (err) => reply({ type: 'error', fileKey: d.fileKey, message: String(err?.message || err) }));
    if (d.type === 'splitModel') answer(d.on ? getModel() : dropModel());
    else if (d.type === 'split') { const job = queue.then(() => { if (Date.now() > d.until) throw new Error('asked for too long ago'); return tapeOf(d); }); queue = job.catch(() => {}); answer(job); }
  });
  globalThis.__viviSplitHost = { regions, render, tapeAndDrums, SR, SEG };   // (tests)
})();
