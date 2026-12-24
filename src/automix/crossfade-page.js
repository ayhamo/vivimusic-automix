/* VIVIMUSIC XTEN — crossfade-page.js  (runs in the page's MAIN world)
 *
 * Crossfading needs the *end* of the current song to keep playing after the
 * <video> element has already moved on to the next one. The only place that
 * audio exists ahead of time is the MediaSource buffer YouTube Music feeds
 * the player, and that can only be observed from the page's own JS world.
 *
 * This file therefore does three small jobs and nothing else:
 *   1. Keeps a bounded copy of the audio segments appended to MSE.
 *   2. On request, decodes the final stretch of the current song into PCM
 *      and posts it to crossfade.js (the isolated-world half).
 *   3. Reports a little player state (video id, ad flag, repeat mode) and
 *      can press "next".
 *   4. For automix, downloads the whole current and next song through an app
 *      client (visionOS, with fallbacks, asked as Morphe does: yt-clients-page.js;
 *      the web player only gets ~50 s ahead, often too late for the outro). The current song's
 *      outro is decoded from that copy, and both files go to automix for
 *      the analysis. It also reports which song the queue plays next
 *      and can seek, pause and resume the player for the blend.
 *
 * Talking to crossfade.js happens over window.postMessage on one channel.
 */
(() => {
  'use strict';
  if (window.__viviXfadePage) return;
  window.__viviXfadePage = true;

  const CHANNEL = 'vivi-xfade';
  const MAX_BYTES_PER_SINK = 24 * 1024 * 1024;
  const MAX_SINKS = 4;

  const sinks = [];        // one per audio SourceBuffer we have seen
  let capturing = false;   // chunk copies are only kept while crossfade is on

  const log = (...a) => console.log('%c[ViVi crossfade/page]', 'color:#7aa2ff', ...a);
  const say = (payload) => window.postMessage({ ch: CHANNEL, dir: 'out', ...payload }, window.location.origin);

  // ───────────────────────── byte helpers ─────────────────────────
  const rd32 = (u, i) => ((u[i] << 24) | (u[i + 1] << 16) | (u[i + 2] << 8) | u[i + 3]) >>> 0;

  function findTag(u, tag, from = 0, to = u.length) {
    const a = tag.charCodeAt(0), b = tag.charCodeAt(1), c = tag.charCodeAt(2), d = tag.charCodeAt(3);
    const stop = Math.min(to, u.length) - 4;
    for (let i = from; i <= stop; i++) {
      if (u[i] === a && u[i + 1] === b && u[i + 2] === c && u[i + 3] === d) return i;
    }
    return -1;
  }

  const isWebm = (u) => u[0] === 0x1a && u[1] === 0x45 && u[2] === 0xdf && u[3] === 0xa3;
  const isMp4Init = (u) => findTag(u, 'ftyp', 4, 8) === 4;

  // Big-endian unsigned read of 1..8 bytes.
  function readUint(u, at, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + u[at + i];
    return v;
  }

  // Timescale: mp4 → mdhd box; webm → TimecodeScale element (default 1 ms).
  function timescaleOf(init) {
    if (isWebm(init)) {
      for (let i = 0; i < Math.min(init.length - 5, 512); i++) {
        if (init[i] === 0x2a && init[i + 1] === 0xd7 && init[i + 2] === 0xb1) {
          const n = init[i + 3];
          if ((n & 0xf0) === 0x80) return readUint(init, i + 4, n & 0x0f) / 1e9;
        }
      }
      return 1e6 / 1e9;
    }
    const m = findTag(init, 'mdhd');
    if (m < 0) return 0;
    return 1 / (rd32(init, m + (init[m + 4] ? 24 : 16)) || 1);
  }

  // Start time (seconds, container timeline) of the first fragment in a segment.
  function segmentStart(u, webm, secPerTick) {
    if (webm) {
      if (!(u[0] === 0x1f && u[1] === 0x43 && u[2] === 0xb6 && u[3] === 0x75)) return null;
      let len = 1, mask = 0x80;
      while (len < 8 && !(u[4] & mask)) { len++; mask >>= 1; }
      const from = 4 + len;
      for (let p = from; p < Math.min(u.length - 3, from + 32); p++) {
        if (u[p] !== 0xe7) continue;
        const n = u[p + 1];
        if (n >= 0x81 && n <= 0x88) return readUint(u, p + 2, n & 0x7f) * secPerTick;
      }
      return null;
    }
    const t = findTag(u, 'tfdt', 0, 4096);
    if (t < 0 || !secPerTick) return null;
    const ticks = u[t + 4] ? rd32(u, t + 8) * 4294967296 + rd32(u, t + 12) : rd32(u, t + 8);
    return ticks * secPerTick;
  }

  // ───────────────────────── MSE capture ─────────────────────────
  const nativeAdd = MediaSource.prototype.addSourceBuffer;
  MediaSource.prototype.addSourceBuffer = function (mime) {
    const sb = nativeAdd.call(this, mime);
    try {
      if (/^audio\//i.test(String(mime))) {
        sinks.push({ sb, ms: this, init: null, webm: false, tick: 0, parts: [], bytes: 0 });
        while (sinks.length > MAX_SINKS) sinks.shift();
      }
    } catch { /* never break playback */ }
    return sb;
  };

  const nativeAppend = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (data) {
    try {
      const sink = sinks.find((s) => s.sb === this);
      if (sink) remember(sink, this, data);
    } catch { /* never break playback */ }
    return nativeAppend.call(this, data);
  };

  function remember(sink, sb, data) {
    const u = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    if (isWebm(u) || isMp4Init(u)) {
      sink.init = u.slice();            // init segments are tiny: always keep
      sink.webm = isWebm(u);
      sink.tick = timescaleOf(sink.init);
      return;
    }
    if (!capturing || !sink.init) return;
    const t = segmentStart(u, sink.webm, sink.tick);
    if (t == null || !isFinite(t)) {
      // YouTube Music often appends one segment in several chunks; only the
      // first starts with a cluster / fragment header. The rest belong to the
      // segment before them, and dropping them leaves holes the decoder stops at.
      const last = sink.parts[sink.parts.length - 1];
      if (!last || last.init !== sink.init || last.shift !== sb.timestampOffset) return;
      const joined = new Uint8Array(last.bytes.byteLength + u.byteLength);
      joined.set(last.bytes, 0);
      joined.set(u, last.bytes.byteLength);
      last.bytes = joined;
    } else {
      sink.parts.push({ t, shift: sb.timestampOffset, init: sink.init, bytes: u.slice() });
    }
    sink.bytes += u.byteLength;
    while (sink.bytes > MAX_BYTES_PER_SINK && sink.parts.length > 1) {
      sink.bytes -= sink.parts.shift().bytes.byteLength;
    }
  }

  function dropAll() {
    for (const s of sinks) { s.parts = []; s.bytes = 0; }
    files.clear();
  }

  // ───────────────────────── whole-song prefetch ─────────────────────────
  // The web player is only ever sent ~50 s beyond what has played, so the
  // outro automix needs is often not there in time. Asked as one of YouTube's
  // app clients instead, it returns a plain stream URL (no attestation),
  // which we download in full right after the song starts.
  // Same-origin call from the page: an extension Origin gets a 403 here.
  //
  // Measured 6 Nov 2026: VISIONOS URLs serve the whole file, any range.
  // ANDROID_VR URLs serve ranges of at most 512 KB and refuse every byte
  // past the first ~1 MB; it stays last in case that cap is lifted. IOS and
  // ANDROID only answer with SABR now, the music/creator apps want a login.
  //
  // Fallbacks, in order: each client in turn; for each, the Opus file then
  // the AAC one; every URL is downloaded from its last piece on (where a capped
  // URL refuses), so a dead client costs one request; a URL refused
  // mid-download is resolved once more; network errors are retried with a
  // backoff; the file must decode before it counts. crossfade.js asks once
  // more later in the song if all of that failed, and the web player's own
  // buffer stays the last resort when automix asks for the outro.
  // the clients, their visitor ids and the bot check: src/yt-clients-page.js (Morphe's way)
  const YTC = window.__viviYtClients;
  const CLIENTS = YTC.CLIENTS;
  // id -> { id, state: loading|ready|failed, file, init, segs, why, done }:
  // the playing song and the next one.
  const files = new Map();
  const MAX_FILES = 3;
  // "Analyse the queue" (spec/automix/analyse-queue.md rule 3): its downloads, one song at a time, kept
  // apart from the mix's own, so they never push out the next song's file
  const spareFiles = new Map();
  // a song's file from either: the one that is ready, else the one on its way, else a failed one
  function fileOf(id) {
    const both = [files.get(id), spareFiles.get(id)].filter(Boolean);
    return both.find((f) => f.state === 'ready') || both.find((f) => f.state === 'loading') || both[0];
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const refused = (msg) => Object.assign(new Error(msg), { refused: true });

  // Plain audio formats for `id` as `client` sees it: the best Opus, then the best AAC.
  async function resolveFormats(id, c) {
    const j = await YTC.player(c, id);
    const all = (j.streamingData?.adaptiveFormats || [])
      .filter((f) => f.url && /^audio\//.test(f.mimeType || '') && Number(f.contentLength) > 0)
      .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
    // never YouTube's DRC ("Stable volume") variant while a plain one is there: the add-on copy's level
    // is measured against this file, and a compressed one would leave the add-on quieter (the phone,
    // 2026-11-26: Morphe's "Disable DRC audio")
    const isDrc = (f) => f.isDrc === true || /(^|[;,])drc=1\b/.test(String(f.xtags || '')) || /drc/i.test(String(f.audioTrack?.id || ''));
    const plain = all.filter((f) => !isDrc(f));
    const audio = plain.length ? plain : all;
    const MAX = 64e6;   // the relay's limit (fx-headers.js VIVI_NET_FETCH_MAX)
    if (audio.length && audio.every((f) => Number(f.contentLength) > MAX)) throw new Error('the song is too long to download');
    const picks = [audio.find((f) => Number(f.contentLength) <= MAX && /webm/.test(f.mimeType)), audio.find((f) => Number(f.contentLength) <= MAX && /mp4/.test(f.mimeType))].filter(Boolean);
    if (!picks.length) throw new Error('no plain audio URL');
    // A picture wider than 1.2:1 is a music video; a square
    // one is YouTube's art track for the song. The loop mix leaves videos alone.
    const pictures = (j.streamingData?.adaptiveFormats || []).filter((f) => f.width && f.height);
    const widest = pictures.sort((a, b) => b.width * b.height - a.width * a.height)[0];
    const musicVideo = !!widest && widest.width / widest.height >= 1.2;
    return picks.map((f) => ({ url: f.url, size: Number(f.contentLength), initEnd: Number(f.initRange?.end) || 0, itag: f.itag, musicVideo }));
  }

  // Some files are served after two redirects between Google's servers: the
  // browser then sends Origin "null" and the last server's reply fails the
  // CORS check ("Failed to fetch", every time, for that song). The
  // extension's background worker is not bound by CORS, so crossfade.js
  // fetches those bytes through it (measured 10 Nov 2026: 2 MB in ~0.4 s).
  const viaExtension = new Set();   // URLs the page itself can't fetch
  const relayWait = new Map();      // rid -> { resolve, reject, timer }
  let relaySeq = 0;
  function relayRange(url, whole = false) {
    return new Promise((resolve, reject) => {
      const rid = ++relaySeq;
      const timer = setTimeout(() => { relayWait.delete(rid); reject(new Error('extension fetch timed out')); }, whole ? 115000 : 30000);
      relayWait.set(rid, { resolve, reject, timer });
      say({ type: 'range', rid, url, whole });
    });
  }
  // A whole file in one range always goes through the extension: a page fetch blocked by CORS
  // (1 song in 4, measured 2026-12-11) is a request spent for nothing before the relay gets it.
  async function getRange(url, a, b, whole = false) {
    const ranged = url + '&range=' + a + '-' + b;
    if (whole || viaExtension.has(url)) return relayRange(ranged, whole);
    try {
      return await fetch(ranged, { credentials: 'omit', signal: AbortSignal.timeout(30000) });
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      if (viaExtension.size > 20) viaExtension.clear();
      viaExtension.add(url);
      log('the page may not fetch this file (CORS); fetching it through the extension');
      return relayRange(ranged);
    }
  }

  // Bytes a..b of `url`; null when the song changed meanwhile. A refusal
  // (403/404/410) throws at once with .refused; anything else is retried.
  async function fetchRange(url, a, b, wanted, whole = false) {
    let last = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(600 * 2 ** attempt);
      if (!wanted()) return null;
      try {
        const res = await getRange(url, a, b, whole);
        if (!wanted()) return null;
        if (res.status === 403 || res.status === 404 || res.status === 410) throw refused('HTTP ' + res.status + ' at ' + Math.round(a / 1024) + ' KB');
        if (!res.ok) { last = 'HTTP ' + res.status; continue; }
        const u = new Uint8Array(await res.arrayBuffer());
        if (u.byteLength === b - a + 1) return u;
        // (a whole file cut short: the visitor id's cap, refused as such, not retried as it is)
        if (whole) throw refused('cut short at ' + Math.round(u.byteLength / 1024) + ' KB of ' + Math.round((b - a + 1) / 1024));
        last = 'short read at ' + Math.round(a / 1024) + ' KB';
      } catch (e) {
        if (e.refused) throw e;
        last = String(e?.message || e);
        // (a whole song that didn't make it in 110 s won't the next time either: not asked for again and again)
        if (whole && /time[d-]? ?out|abort/i.test(last)) throw Object.assign(new Error('too slow: ' + last), { slow: true });
      }
    }
    throw new Error(last || 'network error');
  }

  // The last piece first: a URL cut off partway (googlevideo stops unattested streams early) is
  // refused there before the rest is fetched, which a separate probe of the end used to check at the
  // cost of one more request per song.
  async function download(f, step, wanted) {
    const file = new Uint8Array(f.size);
    const starts = [];
    for (let at = 0; at < f.size; at += step) starts.push(at);
    starts.unshift(starts.pop());
    for (const at of starts) {
      const end = Math.min(f.size, at + step) - 1;
      const r = await fetchRange(f.url, at, end, wanted, at === 0 && end === f.size - 1);
      if (!r) return null;
      file.set(r, at);
    }
    return file;
  }

  // Index the file and make sure its outro actually decodes here.
  async function prepareFile(file, initEnd) {
    const init = initEnd + 1;
    const webm = isWebm(file);
    const tick = timescaleOf(file.subarray(0, init));
    const segs = webm ? webmClusters(file, init) : mp4Fragments(file, init, tick);
    if (!segs.length || !tick) throw new Error('could not index the file');
    const p = { file, init, webm, tick, segs };
    const { decoded } = await tailFromFile(p, segs[segs.length - 1].t - 1, 48000);
    if (!(decoded.duration > 1)) throw new Error('outro decodes to nothing');
    return p;
  }

  // One client: Opus then AAC. Each URL is downloaded from its last piece on;
  // one whose last piece came and is refused later was likely stood down
  // mid-download, so it gets one fresh URL for the same file.
  async function tryClient(id, c, wanted) {
    const formats = await resolveFormats(id, c);
    let lastErr = null;
    for (let f of formats) {
      for (let pass = 0; pass < 2; pass++) {
        try {
          const file = await download(f, c.range, wanted);
          if (!file) return null;
          return { ...(await prepareFile(file, f.initEnd)), itag: f.itag, size: f.size, musicVideo: f.musicVideo };
        } catch (e) {
          lastErr = e;
          if (!wanted()) return null;
          if (e.slow) throw e;
          if (!e.refused || pass === 1) break;
          // (the phone, 2026-12-11: YouTube can serve a visitor id only a file's first 1 MB and refuse the
          // rest, with no pcm2 on its links; a new visitor id gets the whole file: so it is dropped first)
          YTC.forget?.(c);
          log('download refused (' + e.message + '): a new visitor id for ' + c.name + ', once more');
          const again = (await resolveFormats(id, c)).find((x) => x.itag === f.itag);
          if (!again || again.size !== f.size) break;
          f = again;
        }
      }
    }
    throw lastErr || new Error('no usable file');
  }

  async function prefetchSong(id, retry = false, spare = false) {
    if (!id) return;
    const map = spare ? spareFiles : files, cap = spare ? 1 : MAX_FILES;
    const old = map.get(id);
    if (old && !(retry && old.state === 'failed')) {
      // (here already: said again, or the asker waits for good)
      if (old.state === 'ready') say({ type: 'prefetch', id, state: 'ready', why: '', client: old.client || '', spare });
      return;
    }
    const me = { id, state: 'loading' };
    map.delete(id);
    map.set(id, me);
    while (map.size > cap) {
      // (never the playing song's: its outro is still to come. A finished one is said too, so it is asked for again)
      let playing = '';
      try { playing = moviePlayer()?.getVideoData?.()?.video_id || ''; } catch { /* no player */ }
      const out = [...map.keys()].find((k) => k !== id && (spare || k !== playing));
      if (out === undefined) break;
      const ready = map.get(out).state === 'ready';
      map.delete(out);
      if (ready && !spare) say({ type: 'prefetch', id: out, state: 'dropped', why: 'evicted', spare });
    }
    const t0 = performance.now();
    const wanted = () => map.get(id) === me;
    // Pushed out by newer downloads before it finished (not replaced by a new
    // try of the same song): the extension forgets it, so it can ask again.
    const dropped = () => { if (!map.has(id)) say({ type: 'prefetch', id, state: 'dropped', why: 'evicted before it finished', spare }); };
    me.done = (async () => {
      const errors = [];
      for (const c of CLIENTS) {
        try {
          const got = await tryClient(id, c, wanted);
          if (!got) { dropped(); return; }   // the song changed
          Object.assign(me, got, { state: 'ready', client: c.name });
          log('prefetch: whole song', id, 'downloaded via', c.name, '| itag', got.itag, '|', (got.size / 1048576).toFixed(1), 'MB in', Math.round(performance.now() - t0), 'ms |', got.segs.length, 'segments' + (errors.length ? ' | after: ' + errors.join('; ') : ''));
          break;
        } catch (e) {
          if (!wanted()) { dropped(); return; }
          errors.push(c.name + ': ' + (e?.message || e));
          if (e?.slow) break;
        }
      }
      if (me.state !== 'ready') {
        me.state = 'failed';
        me.why = errors.join('; ');
        log('prefetch failed' + (retry ? ' again' : '') + ':', me.why);
      }
      if (wanted()) say({ type: 'prefetch', id, state: me.state, why: me.why || '', client: me.client || '', spare });
      else dropped();
    })();
  }

  // EBML variable-length size at u[i]: { len, value } (value -1 = unknown size).
  function vint(u, i) {
    let len = 1, mask = 0x80;
    while (len <= 8 && !(u[i] & mask)) { len++; mask >>= 1; }
    if (len > 8) return null;
    let v = u[i] & (mask - 1), allOnes = v === mask - 1;
    for (let k = 1; k < len; k++) { v = v * 256 + u[i + k]; if (u[i + k] !== 0xff) allOnes = false; }
    return { len, value: allOnes ? -1 : v };
  }

  // Byte ranges and start times of every Cluster in a whole WebM file.
  function webmClusters(u, from) {
    const segs = [];
    let i = findTag(u, '\x1f\x43\xb6\x75', from);
    const tick = timescaleOf(u.subarray(0, from));
    while (i >= 0 && i + 12 < u.length) {
      if (!(u[i] === 0x1f && u[i + 1] === 0x43 && u[i + 2] === 0xb6 && u[i + 3] === 0x75)) break;
      const sz = vint(u, i + 4);
      if (!sz || sz.value < 0) break;
      const end = Math.min(u.length, i + 4 + sz.len + sz.value);
      const t = segmentStart(u.subarray(i, Math.min(end, i + 64)), true, tick);
      if (t == null) break;
      segs.push({ t, start: i, end });
      i = end;
    }
    return segs;
  }

  // Byte ranges (moof + its mdat) and start times of every fragment in a whole MP4 file.
  function mp4Fragments(u, from, tick) {
    const segs = [];
    let i = from;
    while (i + 8 <= u.length) {
      let size = rd32(u, i);
      const type = String.fromCharCode(u[i + 4], u[i + 5], u[i + 6], u[i + 7]);
      if (size === 1) size = rd32(u, i + 8) * 4294967296 + rd32(u, i + 12);
      else if (size === 0) size = u.length - i;
      if (size < 8) break;
      if (type === 'moof') {
        const t = segmentStart(u.subarray(i, Math.min(u.length, i + size)), false, tick);
        if (t != null) segs.push({ t, start: i, end: i + size });
      } else if (type === 'mdat' && segs.length) {
        segs[segs.length - 1].end = Math.min(u.length, i + size);
      }
      i += size;
    }
    return segs;
  }

  // Init segment + every cluster/fragment from the one covering song time
  // `fromSec` to the end of the file, decoded. Times are song time.
  async function tailFromFile(p, fromSec, sampleRate) {
    let first = 0;
    for (let i = 0; i < p.segs.length; i++) { if (p.segs[i].t <= fromSec) first = i; else break; }
    const seg = p.segs[first];
    const lastEnd = p.segs[p.segs.length - 1].end;
    const blob = new Uint8Array(p.init + (lastEnd - seg.start));
    blob.set(p.file.subarray(0, p.init), 0);
    blob.set(p.file.subarray(seg.start, lastEnd), p.init);
    const offline = new OfflineAudioContext(2, 1, sampleRate);
    const decoded = await offline.decodeAudioData(blob.buffer);
    return { decoded, start: seg.t };
  }

  // ───────────────────────── player access ─────────────────────────
  const moviePlayer = () => document.getElementById('movie_player');
  const videoEl = () => document.querySelector('#movie_player video, ytmusic-player video, video');
  const liveSink = () => {
    for (let i = sinks.length - 1; i >= 0; i--) {
      if (sinks[i].ms.readyState !== 'closed') return sinks[i];
    }
    return null;
  };

  function snapshot() {
    const p = moviePlayer(), v = videoEl();
    if (!p || !v || typeof p.getVideoData !== 'function') return null;
    const id = p.getVideoData()?.video_id || '';
    const dur = Number(p.getDuration?.()) || 0;
    const pos = Number(p.getCurrentTime?.()) || 0;
    return {
      id,
      dur,
      off: v.currentTime - pos,           // element timeline minus track timeline
      ad: p.classList.contains('ad-showing'),
      rep: repeatOne(),
      next: nextQueued(id),
      // the listener's volume (the slider, 0-100, without YouTube's loudness levelling) and mute
      uvol: typeof p.getVolume === 'function' ? Number(p.getVolume()) : null,
      umute: typeof p.isMuted === 'function' ? !!p.isMuted() : null,
    };
  }

  // The song the queue plays after `current` on its own: the next queue item,
  // else the first autoplay suggestion, else (repeat all) the first item.
  // Read from YouTube Music's own store; '' when there is none.
  function nextQueued(current) {
    try {
      const q = document.querySelector('ytmusic-player-queue')?.getState?.().queue;
      if (!q || !Array.isArray(q.items)) return '';
      const variants = (it) => {
        const w = it?.playlistPanelVideoWrapperRenderer;
        const main = it?.playlistPanelVideoRenderer || w?.primaryRenderer?.playlistPanelVideoRenderer;
        const other = w?.counterpart?.[0]?.counterpartRenderer?.playlistPanelVideoRenderer;
        return [main?.videoId || '', other?.videoId || ''];
      };
      // (a song twice in the queue: the entry that plays, not the first one)
      let at = playingAt(q);
      if (!variants(q.items[at]).includes(current)) at = q.items.findIndex((it) => variants(it).includes(current));
      if (at < 0) at = Number(q.selectedItemIndex);
      if (!(at >= 0)) return '';
      // a song/video pair: the next one plays in the variant this one is in
      const side = variants(q.items[at])[1] === current ? 1 : 0;
      const pick = (it) => { const v = variants(it); return v[side] || v[0]; };
      // (one YouTube Music can't play here is skipped by it, allQueueSongs)
      const plays = (it) => !it?.playlistPanelVideoRenderer?.unplayableText;
      const next = q.items.slice(at + 1).find(plays) || (q.repeatMode === 'ALL' ? q.items.find(plays) : null);
      if (next) return pick(next);
      if (q.autoplay && q.automixItems?.length) return pick(q.automixItems[0]);
      return '';
    } catch { return ''; }
  }

  // A queued song's title, artist, album and length (for automix's lyrics
  // lookup), from YouTube Music's queue store; the player for the playing song.
  function songMeta(id) {
    const text = (x) => (x?.runs || []).map((r) => r.text).join('').trim();
    const pageType = (r) => r?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '';
    const seconds = (t) => String(t || '').split(':').reduce((acc, n) => acc * 60 + (Number(n) || 0), 0) || null;
    try {
      const q = document.querySelector('ytmusic-player-queue')?.getState?.().queue;
      const items = [...(q?.items || []), ...(q?.automixItems || [])];
      for (const it of items) {
        const w = it?.playlistPanelVideoWrapperRenderer;
        const all = [it?.playlistPanelVideoRenderer, w?.primaryRenderer?.playlistPanelVideoRenderer, w?.counterpart?.[0]?.counterpartRenderer?.playlistPanelVideoRenderer];
        const r = all.find((x) => x?.videoId === id);
        if (!r) continue;
        const by = r.longBylineText?.runs || r.shortBylineText?.runs || [];
        const artists = by.filter((x) => pageType(x) === 'MUSIC_PAGE_TYPE_ARTIST').map((x) => x.text);
        return {
          song: text(r.title),
          artist: artists.join(', ') || r.shortBylineText?.runs?.[0]?.text || '',
          album: by.find((x) => pageType(x) === 'MUSIC_PAGE_TYPE_ALBUM')?.text || '',
          duration: seconds(text(r.lengthText)),
        };
      }
      const p = moviePlayer(), v = p?.getVideoData?.();
      if (v && v.video_id === id) return { song: v.title || '', artist: v.author || '', album: '', duration: Number(p.getDuration?.()) || null };
      if (rowMeta.has(id)) return { ...rowMeta.get(id) };
    } catch { /* store changed shape */ }
    return null;
  }

  setInterval(() => {
    if (!capturing) return;
    const s = snapshot();
    if (s) say({ type: 'state', ...s });
  }, 250);
  // crossfade and automix off: only which song plays, for SponsorBlock and the scrobbles (content.js)
  setInterval(() => {
    if (capturing) return;
    try {
      const p = moviePlayer(), v = videoEl(), id = p?.getVideoData?.()?.video_id || '';
      if (id && v) say({ type: 'playing', id, off: v.currentTime - (Number(p.getCurrentTime?.()) || 0), ad: p.classList.contains('ad-showing') });
    } catch { /* no player */ }
  }, 500);

  // The audio format YouTube's player decodes now, for the quality badge (src/addons/page-addons.js):
  // its itag from stats for nerds ("vp09… (248) / opus (774)"), its bitrate and codec from the
  // player response of that same song. Sent every second, whether crossfade is on or not.
  setInterval(() => {
    try {
      const p = moviePlayer();
      if (!p?.getStatsForNerds || !p.getPlayerResponse) return;
      const audio = String(p.getStatsForNerds()?.codecs || '').split('/').pop();
      const itag = Number(/\((\d+)\)/.exec(audio)?.[1]) || 0;
      const r = p.getPlayerResponse(), id = r?.videoDetails?.videoId || '';
      if (!itag || !id || id !== p.getVideoData?.()?.video_id) return;
      const f = (r.streamingData?.adaptiveFormats || []).find((x) => x.itag === itag && /^audio\//.test(x.mimeType || ''));
      if (!f) return;
      say({ type: 'ytAudio', id, itag, kbps: Math.round(Number(f.bitrate) / 1000) || 0, codec: /codecs="([^".]+)/.exec(f.mimeType)?.[1] || '' });
    } catch { /* the player changed shape */ }
  }, 1000);

  // ───────────────────────── tail decoding ─────────────────────────
  async function buildTail(req) {
    const snap = snapshot();
    if (!snap || snap.id !== req.id) return { ok: false, why: 'track-changed', automix: !!req.automix, manualSkip: !!req.manualSkip };

    // The whole song, when the prefetch has it: the outro is there however
    // little the web player has buffered. Automix waits a little for a
    // download still in flight; anything else uses it only when it's done.
    const p0 = files.get(req.id);
    if (!req.manualSkip && p0) {
      if (p0.state === 'loading' && req.automix) await Promise.race([p0.done, new Promise((r) => setTimeout(r, 10000))]);
      const p = files.get(req.id);
      if (p && p.state === 'ready') {
        try {
          const { decoded, start } = await tailFromFile(p, req.needFrom - snap.off, req.sampleRate);
          const again = snapshot();
          if (!again || again.id !== req.id) return { ok: false, why: 'track-changed', automix: !!req.automix };
          const channels = [];
          for (let c = 0; c < Math.min(2, decoded.numberOfChannels); c++) channels.push(decoded.getChannelData(c).slice());
          log('tail from the prefetched song:', (decoded.duration).toFixed(1), 's from', start.toFixed(1), 's');
          return { ok: true, sampleRate: decoded.sampleRate, start: snap.off + start, channels, automix: !!req.automix, manualSkip: false, source: 'prefetch' };
        } catch (e) {
          log('prefetched song could not be decoded, using the player buffer:', e?.message || e);
        }
      }
    }

    const sink = liveSink();
    if (!sink || !sink.parts.length) return { ok: false, why: 'no-data', automix: !!req.automix, manualSkip: !!req.manualSkip };

    // Segments belonging to this song share one timestampOffset.
    const mine = sink.parts.filter((p) => Math.abs(p.shift - snap.off) < 0.05);
    if (!mine.length) return { ok: false, why: 'no-group', automix: !!req.automix, manualSkip: !!req.manualSkip };

    // Order by time, de-duplicate re-appended segments.
    mine.sort((a, b) => a.t - b.t);
    const uniq = mine.filter((p, i) => i === mine.length - 1 || mine[i + 1].t - p.t > 0.01);

    const gaps = [];
    for (let i = 1; i < uniq.length; i++) gaps.push(uniq[i].t - uniq[i - 1].t);
    gaps.sort((x, y) => x - y);
    const typical = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 8;
    const limit = typical * 1.6 + 0.5;

    let run;
    if (req.manualSkip) {
      let first = -1;
      for (let i = 0; i < uniq.length; i++) {
        const segStart = uniq[i].t + uniq[i].shift;
        if (segStart <= req.needFrom) first = i; else break;
      }
      if (first === -1) first = 0;
      const candidates = uniq.slice(first);
      if (!candidates.length) return { ok: false, why: 'no-candidates', manualSkip: true };
      const lastAvailable = candidates[candidates.length - 1].t + candidates[candidates.length - 1].shift;
      if (lastAvailable < req.needFrom + 0.8) return { ok: false, why: 'not-enough-buffered', manualSkip: true };

      const maxSegs = Math.max(1, Math.min(candidates.length, Math.ceil(((req.cover || 6) + 4) / typical) + 2));
      run = candidates.slice(0, maxSegs);
    } else {
      let begin = uniq.length - 1;
      while (begin > 0 && uniq[begin].t - uniq[begin - 1].t <= limit) begin--;
      const solid = uniq.slice(begin);

      // The song must be buffered right to the end...
      const trackEnd = snap.off + snap.dur;
      const lastStart = solid[solid.length - 1].t + solid[solid.length - 1].shift;
      if (lastStart < trackEnd - (typical * 1.5 + 1)) return { ok: false, why: 'not-buffered', automix: !!req.automix };
      // ...and the unbroken part must reach back far enough to cover the fade.
      if (solid[0].t + solid[0].shift > trackEnd - (req.cover || 6)) return { ok: false, why: 'short', automix: !!req.automix };

      // Start at the last segment that begins at or before the requested time.
      let first = 0;
      for (let i = 0; i < solid.length; i++) {
        if (solid[i].t + solid[i].shift <= req.needFrom) first = i; else break;
      }
      run = solid.slice(first);
    }

    // A quality switch mid-song brings a new init segment; one decode can only
    // cover segments of one format, so keep the run that reaches the end.
    if (run.length > 1) {
      let k = run.length - 1;
      while (k > 0 && run[k - 1].init === run[k].init) k--;
      run = run.slice(k);
    }
    if (!run.length || !run[0].init) return { ok: false, why: 'empty-run', automix: !!req.automix, manualSkip: !!req.manualSkip };
    const init = run[0].init;
    const total = run.reduce((n, p) => n + p.bytes.byteLength, init.byteLength);
    const blob = new Uint8Array(total);
    blob.set(init, 0);
    let at = init.byteLength;
    for (const p of run) { blob.set(p.bytes, at); at += p.bytes.byteLength; }

    let decoded;
    try {
      const offline = new OfflineAudioContext(2, 1, req.sampleRate);
      decoded = await offline.decodeAudioData(blob.buffer);
    } catch {
      return { ok: false, why: 'decode', automix: !!req.automix, manualSkip: !!req.manualSkip };
    }

    // Song might have changed while decoding.
    const again = snapshot();
    if (!again || again.id !== req.id) return { ok: false, why: 'track-changed', automix: !!req.automix, manualSkip: !!req.manualSkip };

    const channels = [];
    for (let c = 0; c < Math.min(2, decoded.numberOfChannels); c++) {
      channels.push(decoded.getChannelData(c).slice());
    }
    return { ok: true, sampleRate: decoded.sampleRate, start: run[0].t + run[0].shift, channels, automix: !!req.automix, manualSkip: !!req.manualSkip };
  }

  // The mouse wheel over the player (content-plus.js): YouTube Music's own volume, the slider's, moved
  // by `step` (of 100) through the player bar's updateVolume, as its slider does: the slider, YouTube
  // Music's store and the player stay together. Before 2026-12-02 it set the player and the element
  // by hand: the slider and store kept the old volume (YouTube went back to it later, at full level
  // when it was 100), the element lost the song's loudness levelling, and a lower volume unmuted.
  // Muted, a lower volume changes nothing (still silent); a higher one unmutes, as the slider.
  function stepPlayerVolume(step) {
    if (!(Math.abs(step) > 0)) return;
    try {
      const bar = document.querySelector('ytmusic-player-bar'), pl = queueStore()?.getState?.()?.player;
      if (typeof bar?.updateVolume === 'function' && typeof pl?.volume === 'number') {
        if (pl.muted && step < 0) return;
        bar.updateVolume(Math.max(0, Math.min(100, Math.round(pl.volume + step))));
        return;
      }
      const mp = moviePlayer();
      if (!mp || typeof mp.getVolume !== 'function' || typeof mp.setVolume !== 'function' || !(Math.abs(step) > 0)) return;
      const next = Math.max(0, Math.min(100, Math.round(Number(mp.getVolume()) + step)));
      if (mp.isMuted?.() && step < 0) return;
      mp.setVolume(next);
      if (step > 0 && next > 0 && mp.isMuted?.()) mp.unMute?.();
    } catch { /* ignore */ }
  }

  // Repeat-one from the player bar; from the queue store when there is no bar
  // (YouTube Music's new-layout test: see NEXT_BUTTONS in crossfade.js).
  function repeatOne() {
    const bar = document.querySelector('ytmusic-player-bar');
    if (bar) return bar.repeatMode === 'ONE';
    try { return document.querySelector('ytmusic-player-queue')?.getState?.().queue?.repeatMode === 'ONE'; } catch { return false; }
  }

  function pressNext() {
    // (the miniplayer selectors: YouTube Music's new-layout test, untested; see crossfade.js)
    const btn = document.querySelector('ytmusic-player-bar .next-button, ytmusic-miniplayer .next-button, ytmusic-miniplayer [class*="NextButton"]');
    if (btn) btn.click();
    else moviePlayer()?.nextVideo?.();
  }
  function pressPrevious() {
    const btn = document.querySelector('ytmusic-player-bar .previous-button, ytmusic-miniplayer .previous-button, ytmusic-miniplayer [class*="PreviousButton"]');
    if (btn) btn.click();
    else moviePlayer()?.previousVideo?.();
  }

  // Media keys and headphone buttons reach the player through the Media
  // Session, past the page's buttons. While an automix mix holds the player
  // they go to crossfade.js instead, which ends the mix the way the buttons do.
  let mixing = false;   // told by crossfade.js
  try {
    const ms = navigator.mediaSession, set = ms?.setActionHandler?.bind(ms);
    if (set) {
      ms.setActionHandler = (action, handler) => {
        const dir = action === 'nexttrack' ? 'next' : action === 'previoustrack' ? 'prev' : '';
        if (!dir || typeof handler !== 'function') return set(action, handler);
        return set(action, (details) => { if (mixing) say({ type: 'media-key', dir }); else handler(details); });
      };
    }
  } catch { /* no Media Session here */ }


  // ───────────────────────── Dev Console Test Helpers ─────────────────────────
  window.viviTest = (type = 'lyrics', customUrl) => {
    const urls = {
      lyrics: 'https://lrclib.net/api/get?artist_name=Lady+Gaga&track_name=Poker+Face',
      sponsorblock: 'https://sponsor.ajay.app/api/skipSegments?videoID=oG-4Uvhm4lI',
      artwork: 'https://yt3.googleusercontent.com/NyFdEd7W29cZ3skSIqph5L1FkDa1ISRY0Rjwm82LqlmUuxq6MuEDUs8vLwvTUWi4PwiaJyHhjqHZ2ReT=w60-h60-l90-rj'
    };
    const testUrl = customUrl || urls[type] || type;
    say({ type: 'vivi-dev-test', testUrl });
    console.log('%c[ViVi Test]', 'color:#3b82f6;font-weight:bold;', 'Testing relay fetch for:', testUrl);
  };

  window.viviAutomixStatus = () => {
    say({ type: 'vivi-automix-status' });
  };

  // ───────────────────────── messages in ─────────────────────────
  window.addEventListener('message', async (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.ch !== CHANNEL || d.dir !== 'in') return;
    if (d.type === 'config') {
      capturing = !!d.enabled;
      log('capturing =', capturing, '| audio sinks seen so far:', sinks.length);
      if (!capturing) dropAll();
    } else if (d.type === 'prepare') {
      const out = await buildTail(d);
      if (!out.ok) log('buildTail failed:', out.why, '| sinks:', sinks.length, '| parts:', sinks.map((s) => s.parts.length));
      // (the decoded channels are copies of their own: handed over, not cloned)
      window.postMessage({ ch: CHANNEL, dir: 'out', type: 'tail', id: d.id, ...out }, window.location.origin, out.channels?.map((c) => c.buffer) || []);
    } else if (d.type === 'prefetch') {
      if (d.spare) {
        // the mix's own copy, when it has one, does as well, and one an earlier run left in the slot; a song
        // that failed in an earlier run is downloaded again (a new run: analyse-queue.md rule 3). Without an
        // answer here the run waited 2 minutes on it and counted it failed (audit 2026-12-16)
        const id = String(d.id || '');
        if (fileOf(id)?.state === 'ready') say({ type: 'prefetch', id, state: 'ready', spare: true });
        else prefetchSong(id, true, true);
      } else if (capturing) prefetchSong(String(d.id || ''), !!d.retry);
    } else if (d.type === 'bytes') {
      // A downloaded song for automix's analysis, waited for if still loading.
      const id = String(d.id || '');
      let f = fileOf(id);
      if (f?.state === 'loading') { await f.done; f = fileOf(id); }
      if (f?.state === 'ready') {
        const bytes = f.file.slice().buffer;
        if (spareFiles.get(id) === f) spareFiles.delete(id);   // handed over once: the analysis keeps its own copy
        window.postMessage({ ch: CHANNEL, dir: 'out', type: 'bytes', id, ok: true, bytes, musicVideo: !!f.musicVideo }, window.location.origin, [bytes]);
      } else say({ type: 'bytes', id, ok: false, why: f ? f.why || f.state : 'not downloaded' });
    } else if (d.type === 'meta') {
      const id = String(d.id || '');
      say({ type: 'meta', id, meta: songMeta(id) });
    } else if (d.type === 'seek') {
      // song time, through the player so its own state follows
      try { moviePlayer()?.seekTo?.(Number(d.t) || 0, true); } catch { /* ignore */ }
    } else if (d.type === 'pause') {
      try { moviePlayer()?.pauseVideo?.(); } catch { /* ignore */ }
    } else if (d.type === 'play') {
      try { moviePlayer()?.playVideo?.(); } catch { /* ignore */ }
    } else if (d.type === 'range') {
      // bytes crossfade.js fetched through the extension (see relayRange)
      const w = relayWait.get(d.rid);
      if (!w) return;
      relayWait.delete(d.rid);
      clearTimeout(w.timer);
      if (d.ok) w.resolve(new Response(d.bytes, { status: d.status }));
      else w.reject(new Error(d.why || 'extension fetch failed'));
    } else if (d.type === 'next') {
      pressNext();
    } else if (d.type === 'previous') {
      pressPrevious();
    } else if (d.type === 'mixing') {
      mixing = !!d.on;
    } else if (d.type === 'step-volume') {
      stepPlayerVolume(Number(d.step));
    } else if (d.type === 'queue-upcoming') {
      try { say({ type: 'upcoming', rid: d.rid, ok: true, ...upcomingSongs() }); } catch (err) { say({ type: 'upcoming', rid: d.rid, ok: false, why: String(err?.message || err) }); }
    } else if (d.type === 'queue-order') {
      try { say({ type: 'ordered', rid: d.rid, ok: true, ...orderUpcoming(Array.isArray(d.ids) ? d.ids.map(String) : [], String(d.current || ''), !!d.restore) }); } catch (err) { say({ type: 'ordered', rid: d.rid, ok: false, why: String(err?.message || err) }); }
    } else if (d.type === 'queue-all') {
      allQueueSongs().then((r) => say({ type: 'upcoming', rid: d.rid, ok: true, ...r }), (err) => say({ type: 'upcoming', rid: d.rid, ok: false, why: String(err?.message || err) }));
    } else if (d.type === 'queue-own' || d.type === 'queue-append') {
      const ids = Array.isArray(d.ids) ? d.ids.map(String).slice(0, 10000) : [];
      (d.type === 'queue-own' ? ownQueue(ids) : appendSongs(ids))
        .then((n) => say({ type: 'queued', rid: d.rid, ok: true, n }), (e) => say({ type: 'queued', rid: d.rid, ok: false, why: String(e?.message || e) }));
    } else if (d.type === 'queue-now') {
      try { say({ type: 'upcoming', rid: d.rid, ok: true, ...queueNow() }); } catch (err) { say({ type: 'upcoming', rid: d.rid, ok: false, why: String(err?.message || err) }); }
    } else if (d.type === 'queue-songs') {
      queueSongs(Array.isArray(d.ids) ? d.ids.map(String) : [])
        .then((n) => say({ type: 'queued', rid: d.rid, ok: true, n }), (e) => say({ type: 'queued', rid: d.rid, ok: false, why: String(e?.message || e) }));
    }
  });

  // Best Mix (spec/automix/best-mix.md rules 2 and 7): the queue's songs after the playing one (not
  // YouTube Music's Autoplay suggestions), and that part put in a new order in one step. Each queue entry
  // is moved, never fetched again; the playing entry keeps its place.
  const queueStore = () => document.querySelector('ytmusic-player-queue')?.queue?.store?.store;
  const itemVideoId = (it) => (it?.playlistPanelVideoRenderer || it?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer)?.videoId || '';
  // The playing entry's index (best-mix.md rule 2). Opened by a watch?v=X&list=… link, YouTube Music can
  // keep selectedItemIndex at 0 while X plays further down (seen 2026-12-08: index 0, X at 40, only X's
  // entry marked selected; its own Next went on from X). So: the selected index when its entry is the
  // playing song (or that entry's song/video counterpart), else the entry that is, the one marked selected
  // first, else the nearest to the index. The index as it is when nothing in the queue is playing.
  function playingAt(q) {
    const sel = Number(q?.selectedItemIndex);
    let p = '';
    try { p = (typeof moviePlayer === 'function' ? moviePlayer() : null)?.getVideoData?.()?.video_id || ''; } catch { /* no player */ }
    if (!p || !q?.items?.length) return sel;
    const panel = (it) => it?.playlistPanelVideoRenderer || it?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
    const other = (it) => it?.playlistPanelVideoWrapperRenderer?.counterpart?.[0]?.counterpartRenderer?.playlistPanelVideoRenderer?.videoId || '';
    const is = (it) => itemVideoId(it) === p || other(it) === p;
    if (sel >= 0 && is(q.items[sel])) return sel;
    const hits = [];
    q.items.forEach((it, k) => { if (is(it)) hits.push(k); });
    if (!hits.length) return sel;
    const marked = hits.find((k) => panel(q.items[k])?.selected);
    if (marked != null) return marked;
    return hits.reduce((a, k) => (Math.abs(k - sel) < Math.abs(a - sel) ? k : a));
  }
  function upcomingSongs() {
    const q = queueStore()?.getState?.()?.queue;
    const at = playingAt(q);
    if (!q?.items?.length || !(at >= 0)) throw new Error("YouTube Music's queue isn't ready");
    return { current: itemVideoId(q.items[at]), ids: q.items.slice(at + 1).map(itemVideoId) };
  }
  // "Analyse the queue" (spec/automix/analyse-queue.md rule 1): the playing song, the queue after it, then
  // the rest of the playlist it plays from. YouTube Music loads a long playlist into the queue 50 songs at
  // a time as playback nears their end, so the playlist's own pages (100 songs each) give the others.
  // a playlist row's title, artists, album and length, for the songs not in the queue yet (songMeta: the
  // Apple lookup of best-mix.md rule 3 needs a title; a drawn song is often far from the queue's part)
  const rowMeta = new Map();
  function keepRowMeta(id, r) {
    try {
      const text = (x) => (x?.runs || []).map((t) => t.text).join('').trim();
      const runs = (r.flexColumns || []).slice(1).flatMap((c) => c?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []);
      const type = (t) => t?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '';
      const song = text(r.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text);
      if (!song) return;
      const artists = runs.filter((t) => type(t) === 'MUSIC_PAGE_TYPE_ARTIST').map((t) => t.text);
      const len = text(r.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text);
      const duration = len ? len.split(':').reduce((a, n) => a * 60 + (Number(n) || 0), 0) || null : null;
      rowMeta.set(id, { song, artist: artists.join(', ') || runs[0]?.text || '', album: runs.find((t) => type(t) === 'MUSIC_PAGE_TYPE_ALBUM')?.text || '', duration });
      if (rowMeta.size > 12000) rowMeta.delete(rowMeta.keys().next().value);
    } catch { /* the row changed shape */ }
  }
  async function allQueueSongs() {
    const q = queueStore()?.getState?.()?.queue;
    const at = playingAt(q);
    if (!q?.items?.length || !(at >= 0)) throw new Error("YouTube Music's queue isn't ready");
    // (songs YouTube Music can't play here, "Video blocked in country", are left out: it skips them anyway)
    const blocked = (it) => !!(it?.playlistPanelVideoRenderer?.unplayableText);
    let ids = [...new Set(q.items.slice(at).filter((it, k) => k === 0 || !blocked(it)).map(itemVideoId).filter(Boolean))];
    let list = '', fromPlaylist = 0;
    // (the playing entry's own playlist: the page may show another one, or none; its address only on the player page)
    const now = q.items[at], row = now?.playlistPanelVideoRenderer || now?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
    list = row?.navigationEndpoint?.watchEndpoint?.playlistId || '';
    if (!list) try { const u = new URL(location.href); if (u.pathname === '/watch') list = u.searchParams.get('list') || ''; } catch { /* no list */ }
    // (radios and mixes, RD…, have no end: only their loaded part)
    const nm = document.querySelector('ytmusic-app')?.networkManager;
    if (list && !list.startsWith('RD') && nm?.fetch) {
      const found = [], grey = new Set();
      const walk = (o, toks) => {
        if (!o || typeof o !== 'object') return;
        const r = o.musicResponsiveListItemRenderer, v = r?.playlistItemData?.videoId;
        if (v && r.musicItemRendererDisplayPolicy === 'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT') grey.add(v);
        else if (v) { found.push(v); keepRowMeta(v, r); }
        const t = o.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if (t) toks.push(t);
        for (const k in o) walk(o[k], toks);
      };
      try {
        let toks = [];
        walk(await nm.fetch('/browse', { browseId: list.startsWith('VL') ? list : 'VL' + list }), toks);
        for (let page = 0; toks.length && page < 100; page++) {   // (10,000 songs at most)
          const next = [];
          walk(await nm.fetch('/browse', { continuation: toks[0] }), next);
          toks = next;
        }
      } catch (e) { log('Analyse the queue: the playlist pages stopped:', e?.message || e); }
      ids = ids.filter((v, k) => k === 0 || !grey.has(v));
      const have = new Set(ids);
      for (const v of found) if (!have.has(v)) { have.add(v); ids.push(v); fromPlaylist++; }
    }
    return { current: ids[0] || '', ids, fromPlaylist };
  }
  function orderUpcoming(ids, current, restore = false) {
    const store = queueStore(), q = store?.getState?.()?.queue;
    const sel = playingAt(q);
    if (!q?.items?.length || !(sel >= 0)) throw new Error("YouTube Music's queue isn't ready");
    if (current && itemVideoId(q.items[sel]) !== current) throw new Error('another song is playing now');
    const pool = q.items.slice(sel + 1), moved = [];
    for (const id of ids) { const k = pool.findIndex((it) => itemVideoId(it) === id); if (k >= 0) moved.push(pool.splice(k, 1)[0]); }
    const items = [...q.items.slice(0, sel + 1), ...moved, ...pool];
    if (items.every((it, k) => it === q.items[k])) return { moved: 0 };
    store.dispatch({ type: 'RESET_ITEMS', payload: items });
    const after = store.getState().queue;
    if (playingAt(after) !== sel) log('Best Mix: the queue index moved from', sel, 'to', playingAt(after));
    log(restore ? `Best Mix: the queue's old order restored (${moved.length} songs after the playing one)` : `Best Mix: the ${moved.length} songs after the playing one put in a new order`);
    return { moved: moved.length, index: playingAt(after) };
  }

  // "Play these mixes" (spec/automix/mix-file.md rule 7): a fresh queue of the file's songs, in order,
  // made the way YouTube Music makes its own (music/get_queue for the items, then the queue store's
  // CLEAR, ADD_ITEMS and SET_INDEX), and the first of them plays; when it is the playing song, it plays
  // on. (Adding after the playing song instead let YouTube Music merge a song already in its queue, and
  // the wrong song played first.)
  async function queueSongs(ids) {
    const store = document.querySelector('ytmusic-player-queue')?.queue?.store?.store;
    const app = document.querySelector('ytmusic-app');
    const q = store?.getState?.()?.queue;
    if (!q || typeof app?.networkManager?.fetch !== 'function') throw new Error("YouTube Music's queue isn't ready");
    if (!(q.items?.length > 0) || !(q.selectedItemIndex >= 0)) throw new Error('play any song first, then Play these mixes');
    if (!ids.length) return 0;
    // (any number of songs, mix-file.md rule 1: the first 100 make the queue, the rest are added after them in
    // parts of 100, as ownQueue writes Best Mix's; until 2026-12-16 a file's songs past the 601st were left out)
    const first = ids.slice(0, 100);
    const res = await app.networkManager.fetch('/music/get_queue', { queueContextParams: q.queueContextParams, queueInsertPosition: 'INSERT_AFTER_CURRENT_VIDEO', videoIds: first });
    const items = (res?.queueDatas || []).map((x) => x?.content).filter(Boolean);
    if (!items.length) throw new Error('YouTube Music found none of the songs');
    const mp = moviePlayer();
    const keep = ids[0] === (mp?.getVideoData?.()?.video_id || '');
    stopTopUps();
    store.dispatch({ type: 'CLEAR' });
    // the queue's new context, as YouTube Music's own queue adds keep it: without it Next asked the
    // server for the old queue's next song, and the first song played again (seen 2026-12-02)
    if (res.queueContextParams) store.dispatch({ type: 'SET_QUEUE_CONTEXT_PARAMS', payload: res.queueContextParams });
    store.dispatch({ type: 'ADD_ITEMS', payload: { nextQueueItemId: store.getState().queue.nextQueueItemId, index: 0, items, shuffleEnabled: false, shouldAssignIds: true } });
    // ADD_ITEMS puts a song YouTube Music had queued before first: the items back in the file's order
    const idOf = (it) => (it?.playlistPanelVideoRenderer || it?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer)?.videoId;
    const pool = store.getState().queue.items.slice(), ordered = [];
    for (const id of first) { const k = pool.findIndex((it) => idOf(it) === id); if (k >= 0) ordered.push(pool.splice(k, 1)[0]); }
    ordered.push(...pool);
    if (ordered.some((it, k) => it !== store.getState().queue.items[k])) store.dispatch({ type: 'RESET_ITEMS', payload: ordered });
    if (!keep) store.dispatch({ type: 'SET_INDEX', payload: 0 });
    const more = ids.length > 100 ? await appendSongs(ids.slice(100)) : 0;
    log('a fresh queue of', items.length + more, 'songs');
    return items.length + more;
  }

  // best-mix.md rule 9.5: YouTube Music fetches the playlist's next 50 songs whenever fewer than 5 are
  // left after the selected one, as long as its queue controller holds the playlist's continuation.
  // Cleared before a queue of ours is written (after it is too late: the write itself starts a fetch).
  function stopTopUps() {
    const qc = document.querySelector('ytmusic-player-queue')?.queue;
    if (!qc) return;
    try { qc.pendingFetchItemsRequest?.cancel?.('Vivimusic: a queue of its own'); } catch { /* ignore */ }
    qc.pendingFetchItemsRequest = null;
    qc.continuation = undefined;
  }

  // best-mix.md rule 9.4: songs added after the last one of the queue, as YouTube Music's own
  // "Add to queue" adds them (music/get_queue, its new context kept)
  async function appendSongs(ids) {
    const store = queueStore(), app = document.querySelector('ytmusic-app');
    const q = store?.getState?.()?.queue;
    if (!q || typeof app?.networkManager?.fetch !== 'function') throw new Error("YouTube Music's queue isn't ready");
    let n = 0;
    for (let i = 0; i < ids.length; i += 100) {
      // Seen 2026-12-02: after a jump within the queue, INSERT_AT_END with the queue's context gave no
      // songs at all, while INSERT_AFTER_CURRENT_VIDEO did, as did INSERT_AT_END with no context. The
      // songs are placed by ADD_ITEMS below either way, so the asked position doesn't matter.
      const videoIds = ids.slice(i, i + 100), ctx = store.getState().queue.queueContextParams;
      let res = null, items = [];
      for (const body of [{ queueContextParams: ctx, queueInsertPosition: 'INSERT_AT_END' }, { queueContextParams: ctx, queueInsertPosition: 'INSERT_AFTER_CURRENT_VIDEO' }, { queueInsertPosition: 'INSERT_AT_END' }]) {
        res = await app.networkManager.fetch('/music/get_queue', { ...body, videoIds });
        items = (res?.queueDatas || []).map((x) => x?.content).filter(Boolean);
        if (items.length) break;
      }
      stopTopUps();
      if (res?.queueContextParams) store.dispatch({ type: 'SET_QUEUE_CONTEXT_PARAMS', payload: res.queueContextParams });
      if (items.length) store.dispatch({ type: 'ADD_ITEMS', payload: { nextQueueItemId: store.getState().queue.nextQueueItemId, index: store.getState().queue.items.length, items, shuffleEnabled: false, shouldAssignIds: true } });
      n += items.length;
    }
    return n;
  }

  // best-mix.md rule 9.3: everything after the playing song replaced by `ids` (ids[0]: the playing song).
  // The playing entry and the songs played before it are kept as they are: written anew (queueSongs) the
  // playing song started over from 0:00 (seen 2026-12-02).
  async function ownQueue(ids) {
    const store = queueStore(), app = document.querySelector('ytmusic-app');
    const q = store?.getState?.()?.queue;
    if (!q?.items?.length || !(playingAt(q) >= 0) || typeof app?.networkManager?.fetch !== 'function') throw new Error("YouTube Music's queue isn't ready");
    const cur = itemVideoId(q.items[playingAt(q)]);
    if (ids[0] !== cur) throw new Error('another song is playing now');
    const first = ids.slice(1, 101);
    let items = [];
    let res = null;
    if (first.length) {
      for (const body of [{ queueContextParams: q.queueContextParams, queueInsertPosition: 'INSERT_AFTER_CURRENT_VIDEO' }, { queueInsertPosition: 'INSERT_AFTER_CURRENT_VIDEO' }, { queueInsertPosition: 'INSERT_AT_END' }]) {
        res = await app.networkManager.fetch('/music/get_queue', { ...body, videoIds: first });
        items = (res?.queueDatas || []).map((x) => x?.content).filter(Boolean);
        if (items.length) break;
      }
      if (!items.length) throw new Error('YouTube Music gave no songs');   // (before anything is taken out: the queue stays)
    }
    stopTopUps();
    const now = store.getState().queue, sel = playingAt(now);
    if (itemVideoId(now.items[sel]) !== cur) throw new Error('another song is playing now');
    if (res?.queueContextParams) store.dispatch({ type: 'SET_QUEUE_CONTEXT_PARAMS', payload: res.queueContextParams });
    const old = new Set(now.items);
    if (items.length) store.dispatch({ type: 'ADD_ITEMS', payload: { nextQueueItemId: store.getState().queue.nextQueueItemId, index: sel + 1, items, shuffleEnabled: false, shouldAssignIds: true } });
    // the new entries (whatever order ADD_ITEMS left them in) in the asked order, the old upcoming ones dropped
    const after = store.getState().queue;
    const fresh = after.items.filter((it) => !old.has(it)), added = [];
    for (const id of first) { const k = fresh.findIndex((it) => itemVideoId(it) === id); if (k >= 0) added.push(fresh.splice(k, 1)[0]); }
    const keepUpTo = after.items.indexOf(now.items[sel]);
    store.dispatch({ type: 'RESET_ITEMS', payload: [...after.items.slice(0, keepUpTo + 1), ...added] });
    const done = store.getState().queue;
    if (playingAt(done) !== keepUpTo) log('Best Mix: the queue index moved from', keepUpTo, 'to', playingAt(done));
    log('Best Mix: everything after the playing song replaced by', added.length, 'songs');
    return added.length + (ids.length > 101 ? await appendSongs(ids.slice(101)) : 0);
  }

  // best-mix.md rule 9.4, 9.6: what the queue holds now
  function queueNow() {
    const q = queueStore()?.getState?.()?.queue;
    const sel = playingAt(q);
    if (!q?.items?.length || !(sel >= 0)) throw new Error("YouTube Music's queue isn't ready");
    const ids = q.items.map(itemVideoId);
    // a song/video pair plays either one (music-only plays a video's song version): the entry's own id
    // (2026-12-02: the song version of the playing video ended Best Mix as "the queue was replaced")
    const raw = moviePlayer()?.getVideoData?.()?.video_id || '';
    const other = (it) => it?.playlistPanelVideoWrapperRenderer?.counterpart?.[0]?.counterpartRenderer?.playlistPanelVideoRenderer?.videoId || '';
    const at = raw && !ids.includes(raw) ? q.items.findIndex((it) => other(it) === raw) : -1;
    return { current: ids[sel] || '', index: sel, ids, shuffle: !!q.shuffleEnabled, playing: at >= 0 ? ids[at] : raw };
  }
})();
