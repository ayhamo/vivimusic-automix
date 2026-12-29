// Tests for the page half of src/plus/video-canvas-page.js, run whole on a fake page: YouTube's answers,
// the media bytes, an in-memory IndexedDB and the clips' blob URLs.
//
//   node scripts/video_canvas_page_tests.mjs        (exit 1 on a failure)
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../src/plus/video-canvas-page.js', import.meta.url), 'utf8');
let failed = 0, n = 0;
const check = (name, ok, info = '') => {
  n++;
  if (!ok) failed++;
  console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : info);
};
const MB = 1024 * 1024;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 2000; i++) { if (fn()) return; await wait(1); }
  throw new Error('never came: ' + what);
}

// ───────────── an in-memory IndexedDB: one store, clones, rollback, one readwrite transaction at a time ─────────────
function fakeStore(rows = new Map()) {
  const st = { rows, clipReads: 0, gets: 0, writes: [], failPut: null, busy: Promise.resolve() };
  const copy = (k, v) => { if (v && v.bytes) st.clipReads++; return structuredClone(v); };
  st.transaction = () => {
    const t = { oncomplete: null, onerror: null, onabort: null };
    const written = [];
    let asked = [], open = true;
    const ask = (work) => {
      if (!open) throw new Error('TransactionInactiveError');
      const r = { onsuccess: null, result: undefined };
      asked.push([r, work]);
      return r;
    };
    const os = {
      get: (k) => ask(() => { st.gets++; const v = copy(k, rows.get(k)); if (st.dropRead === k) { st.dropRead = null; rows.delete(k); rows.set('lru', {}); } return v; }),
      put: (v, k) => { const c = structuredClone(v); return ask(() => { if (st.failPut && st.failPut(k)) throw new Error('QuotaExceededError'); rows.set(k, c); written.push(k); return k; }); },
      delete: (k) => ask(() => { rows.delete(k); }),
      getAllKeys: () => ask(() => [...rows.keys()].sort()),
    };
    t.objectStore = () => os;
    const work = async () => {
      const undo = new Map(rows);
      try {
        while (asked.length) {
          const [r, fn] = asked.shift();
          await wait(0);
          r.result = fn();
          open = true;
          if (r.onsuccess) r.onsuccess({ target: r });
          open = false;   // a request made after an await is refused, as in the browser
        }
        st.writes.push(...written);
        if (t.oncomplete) t.oncomplete();
      } catch {
        rows.clear();
        for (const [k, v] of undo) rows.set(k, v);
        if (t.onabort) t.onabort();
      }
    };
    queueMicrotask(() => { open = false; });
    st.busy = st.busy.then(() => wait(0)).then(work);
    return t;
  };
  st.indexedDB = { open: () => {
    const r = { result: { objectStoreNames: { contains: () => true }, transaction: st.transaction } };
    setTimeout(() => r.onsuccess && r.onsuccess(), 0);
    return r;
  } };
  return st;
}

// ───────────── a small DASH file: init, sidx, a fragment every 2 s (4 samples each, the first a key frame) ─────────────
const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const bx = (type, ...parts) => { const body = parts.flat(); return [...u32(8 + body.length), ...[...type].map((c) => c.charCodeAt(0)), ...body]; };
const fb = (type, ver, flags, ...parts) => bx(type, [ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);
const zeros = (k) => new Array(k).fill(0);
function dashFile(seconds, sampleBytes) {
  const stsd = fb('stsd', 0, 0, u32(1), bx('avc1', zeros(6), [0, 1], zeros(16), [5, 0, 2, 0xd0], zeros(50), bx('avcC', [1, 0x4d, 0x40, 0x1f, 0xff, 0xe0, 0])));
  const init = [...bx('ftyp', u32(0x64617368), u32(0)), ...bx('moov',
    fb('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), zeros(80)),
    bx('trak', fb('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(0), zeros(60)),
      bx('mdia', fb('mdhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), zeros(4)), bx('minf', bx('stbl', stsd)))),
    bx('mvex', fb('trex', 0, 0, u32(1), u32(1), u32(500), u32(0), u32(0x10000))))];
  const frags = [];
  for (let k = 0; k < seconds / 2; k++) {
    const rows = [0, 1, 2, 3].flatMap((i) => [...u32(500), ...u32(sampleBytes), ...u32(i ? 0x01010000 : 0x02000000), ...u32(0)]);
    const mk = (off) => bx('moof', fb('mfhd', 0, 0, u32(k + 1)), bx('traf', fb('tfhd', 0, 0x020000, u32(1)), fb('tfdt', 0, 0, u32(k * 2000)), fb('trun', 0, 0xf01, u32(4), u32(off), rows)));
    const head = mk(mk(0).length + 8), f = new Uint8Array(head.length + 8 + 4 * sampleBytes);
    f.set([...head, ...u32(8 + 4 * sampleBytes), 0x6d, 0x64, 0x61, 0x74]);
    for (let i = head.length + 8; i < f.length; i++) f[i] = (i * 7 + k) & 255;
    frags.push(f);
  }
  const sidx = fb('sidx', 0, 0, u32(1), u32(1000), u32(0), u32(0), [0, 0, frags.length >> 8, frags.length & 255], frags.flatMap((f) => [...u32(f.length), ...u32(2000), ...u32(0x90000000)]));
  const all = new Uint8Array(init.length + sidx.length + frags.reduce((s, f) => s + f.length, 0));
  all.set(init); all.set(sidx, init.length);
  let at = init.length + sidx.length;
  for (const f of frags) { all.set(f, at); at += f.length; }
  return { all, initLen: init.length, indexEnd: init.length + sidx.length - 1 };
}
const SMALL = dashFile(200, 50);

// ───────────── the page ─────────────
/**
 * Song `X` has the music video `vX`. asked: every request in order, as `kind:video`. gate(name): the named request
 * waits until the returned function is called. videos: { vX: { still, noCurve, file, boardFails } }.
 */
function page({ store = fakeStore(), videos = {}, idb = true } = {}) {
  const asked = [], gates = new Map(), revoked = [], blobs = [], logs = [], listeners = [];
  const say = async (name) => { asked.push(name); if (gates.has(name)) await gates.get(name); };
  const json = (o) => new Response(JSON.stringify(o));
  const of = (v) => videos[v] || {};
  const window = {
    location: { origin: 'https://music.youtube.com' },
    ytcfg: { get: () => '' },
    addEventListener: (_, fn) => listeners.push(fn),
    postMessage: (m) => setTimeout(() => { for (const fn of listeners) fn({ data: m, source: window }); }, 0),
    __viviYtClients: { CLIENTS: [{ name: 'vision' }], forget() {}, player: async (_, v) => {
      await say('player:' + v);
      const f = of(v).file || SMALL;
      const fmt = (height) => ({ mimeType: 'video/mp4; codecs="avc1.4d401f"', url: `https://r1.googlevideo.com/v?id=${v}&h=${height}`, height, width: height * 16 / 9, fps: 30, itag: height,
        initRange: { start: 0, end: f.initLen - 1 }, indexRange: { start: f.initLen, end: f.indexEnd } });
      return { playabilityStatus: { status: 'OK' }, videoDetails: { title: v.slice(1), lengthSeconds: '200' }, streamingData: { adaptiveFormats: [fmt(480), fmt(240)] },
        storyboards: { playerStoryboardSpecRenderer: { spec: `https://i.ytimg.com/sb/${v}/L$L/$N.jpg?x=1|160#90#100#10#10#2000#M$M#sig` } } };
    } },
  };
  const fetchFake = async (url, init) => {
    const u = new URL(url, 'https://music.youtube.com');
    if (u.hostname === 'i.ytimg.com') {
      const v = u.pathname.split('/')[2];
      await say('sheet:' + v);
      if (of(v).boardFails) throw new Error('board down');
      return new Response(new Uint8Array([of(v).still ? 1 : 0]));
    }
    if (u.hostname === 'r1.googlevideo.com') {
      const v = u.searchParams.get('id'), h = u.searchParams.get('h'), [a, b] = u.searchParams.get('range').split('-').map(Number);
      await say((h === '240' ? 'low:' : 'video:') + v);
      return new Response((of(v).file || SMALL).all.slice(a, b + 1));
    }
    const body = JSON.parse(init.body), kind = u.pathname.split('/').pop();
    if (kind === 'search') {
      const song = body.query.split(' ')[0];
      await say('search:' + song);
      if (song === 'None') return json({});
      return json([{ musicResponsiveListItemRenderer: { playlistItemData: { videoId: 'v' + song }, flexColumns: [song, 'Band'].map((text) => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text }] } } })) } }]);
    }
    await say(kind + ':' + body.videoId);
    if (kind === 'player') return json({ videoDetails: { musicVideoType: 'MUSIC_VIDEO_TYPE_OMV' } });
    if (of(body.videoId).noCurve) return json({});
    const markers = Array.from({ length: 100 }, (_, i) => ({ startMillis: i * 2000, durationMillis: 2000, intensityScoreNormalized: Math.abs(i - 60) < 8 ? 1 - Math.abs(i - 60) / 16 : 0.2 }));
    return json({ frameworkUpdates: { entityBatchUpdate: { mutations: [{ payload: { macroMarkersListEntity: { markersList: { markerType: 'MARKER_TYPE_HEATMAP', markers } } } }] } } });
  };
  class Page2d {   // a sheet of 10x10 preview frames, each its own picture (or all the same: a still upload)
    drawImage(img) { this.img = img; }
    getImageData(_x, _y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0, j = 0; y < h; y++) for (let x = 0; x < w; x++, j += 4) {
        const f = this.img.still ? 0 : Math.floor(y / 90) * 10 + Math.floor(x / 160);
        data[j] = data[j + 1] = data[j + 2] = 40 + ((((x % 160) >> 4) * 31 + ((y % 90) >> 4) * 17 + f * 23) % 160);
      }
      return { data };
    }
  }
  const ctx = vm.createContext({
    window, document: { getElementById: () => null }, console: { log: (...a) => logs.push(a.slice(2).join(' ')) },
    setTimeout, clearTimeout, AbortController, Response, performance, structuredClone, fetch: fetchFake,
    Blob: class { constructor(parts) { this.bytes = parts[0]; } },
    URL: class extends URL { static createObjectURL(b) { blobs.push(b); return 'blob:' + blobs.length; } static revokeObjectURL(u) { revoked.push(u); } },
    OffscreenCanvas: class { getContext() { return new Page2d(); } },
    createImageBitmap: async (b) => ({ width: 1600, height: 900, still: new Uint8Array(await b.arrayBuffer())[0] === 1 }),
    ...(idb ? { indexedDB: store.indexedDB } : {}),
  });
  vm.runInContext(src, ctx);
  let req = 0;
  // asked for, and past its look in the store: its lookup is queued
  const queued = async (...a) => { const n = store.gets, answer = find(...a); await until(() => store.gets > n, 'the store'); await store.busy; await wait(5); return { answer }; };
  const find = (song, more = {}) => new Promise((resolve) => {
    const reqId = 'r' + (++req);
    listeners.push((e) => { if (e.data.reqId === reqId && e.data.dir === 'out') resolve(e.data); });
    window.postMessage({ ch: 'vivi-vcanvas', dir: 'in', op: 'find', reqId, id: song, title: song, artist: 'Band', durationSec: 200, ...more });
  });
  const gate = (name) => { let open; gates.set(name, new Promise((r) => { open = () => { gates.delete(name); r(); }; })); return open; };
  return { find, queued, gate, asked, revoked, blobs, logs, store, of: (v) => asked.filter((x) => x.endsWith(':' + v)) };
}
const key = (song, tail = '|480') => 'mv_' + song + tail;
const clipRow = (size, shown) => ({ at: shown, shown, size, bytes: new Uint8Array(4).buffer, meta: { videoId: 'v' } });

// ───────────── the curve and the storyboard ─────────────
{
  const p = page(), curve = p.gate('next:vSong');
  const got = p.find('Song');
  await until(() => p.asked.includes('next:vSong'), 'the curve'); await wait(5);
  check('the storyboard is asked for after the curve', !p.asked.includes('sheet:vSong'));
  curve();
  const r = await got;
  check('the clip starts from the storyboard near the most replayed part', r.ok && r.videoId === 'vSong' && r.startSec > 80 && r.startSec < 130 && p.logs.some((l) => l.includes('most replayed at')), JSON.stringify(r));
  const none = page({ videos: { vSong: { noCurve: true } } }), rn = await none.find('Song');
  check('no curve: the storyboard alone', rn.ok && none.logs.some((l) => l.includes('no most-replayed curve')), JSON.stringify(rn));
  const bad = page({ videos: { vSong: { boardFails: true } } }), rb = await bad.find('Song');
  check('a storyboard that fails: the middle of the video, and said so', rb.ok && rb.startSec === 96 && bad.logs.some((l) => l.includes('storyboard not read: board down')), JSON.stringify(rb));
  const rp = await page({ videos: { vSong: { still: true } } }).find('Song');
  check('a still upload is refused', rp.none === true, JSON.stringify(rp));
}

// ───────────── the stored clips ─────────────
{
  // 60 clips of 2 MB, the older ones out of order, saved by a version without the index
  const rows = new Map();
  for (let i = 0; i < 60; i++) rows.set(key('Old' + i), clipRow(2 * MB, 1000 + (i * 37) % 60));
  rows.set(key('Gone'), { at: Date.now(), miss: true, why: '' });
  const size = 2 * MB;
  const survive = [...rows].filter(([, v]) => !v.miss).sort((a, b) => b[1].shown - a[1].shown);
  const store = fakeStore(rows), p = page({ store });
  // a stored song first (it makes the index), then a new one
  const oldest = survive.at(-1)[0], song = oldest.slice(3, -4);
  const hit = await p.find(song);
  await until(() => rows.has('lru'), 'the index');
  check('a stored clip is shown and only the index is written', hit.ok && hit.from === 'cache' && store.writes.join() === 'lru', store.writes.join());
  check('the first index counts every stored clip and no miss', Object.keys(rows.get('lru')).length === 60 && !rows.get('lru')[key('Gone')]);
  store.clipReads = 0;
  const r = await p.find('New');
  await until(() => rows.has(key('New')), 'the new clip'); await store.busy;
  const newSize = rows.get(key('New')).size;
  // what the 80 MB leave room for: the new clip, the one just shown, then the others by when they were shown
  let total = newSize + size;
  const want = [key('New'), oldest];
  for (const [k] of survive.slice(0, -1)) { total += size; if (total <= 80 * MB) want.push(k); }
  const left = [...rows.keys()].filter((k) => k !== 'lru' && k !== key('Gone')).sort();
  check('the least recently shown clips go, the index with them', r.ok && left.join() === want.sort().join() && Object.keys(rows.get('lru')).sort().join() === left.join(), left.length + ' left, wanted ' + want.length);
  check('no stored clip is read to know which go', store.clipReads === 0, store.clipReads);
  check('the miss stays', rows.has(key('Gone')));
  // back later, on a page that has nothing in memory
  const again = await page({ store }).find('New');
  check('the new clip comes back from the store', again.ok && again.from === 'cache' && again.videoId === 'vNew');
}
{
  // no room: neither the clip nor the index changes
  const store = fakeStore(new Map([[key('A'), clipRow(MB, 5)], ['lru', { [key('A')]: { shown: 5, size: MB } }]]));
  store.failPut = (k) => k === key('New');
  const p = page({ store }), r = await p.find('New');
  await wait(10); await store.busy;
  check('a full disk: the clip is shown, the index unchanged', r.ok && !store.rows.has(key('New')) && JSON.stringify(store.rows.get('lru')) === JSON.stringify({ [key('A')]: { shown: 5, size: MB } }));
  check('and the next song is looked up', (await p.find('Next')).ok);
}
{
  // an older version in another tab stored a clip the index doesn't know, and one it knows is gone
  const store = fakeStore(new Map([[key('A'), clipRow(MB, 5)], [key('B'), clipRow(MB, 7)], ['lru', { [key('A')]: { shown: 5, size: MB }, [key('Lost')]: { shown: 9, size: 40 * MB } }]]));
  await page({ store }).find('New');
  await until(() => store.rows.has(key('New')), 'the new clip'); await store.busy;
  check('the index learns what others stored and dropped', Object.keys(store.rows.get('lru')).sort().join() === [key('A'), key('B'), key('New')].sort().join(), Object.keys(store.rows.get('lru')).join());
}
{
  // another tab drops a clip between its read and the note that it was shown
  const store = fakeStore(new Map([[key('A'), clipRow(MB, 5)]])), p = page({ store });
  store.dropRead = key('A');
  const r = await p.find('A');
  await until(() => store.rows.get('lru')?.[key('A')], 'the index'); await store.busy;
  check('a clip dropped meanwhile is stored again, and counted', r.ok && store.rows.get(key('A'))?.size === MB);
}
{
  // the first write of the page fails: the clips it had counted are counted again by the next one
  const store = fakeStore(new Map([[key('A'), clipRow(MB, 5)], [key('B'), clipRow(MB, 7)], ['lru', { [key('A')]: { shown: 5, size: MB } }]]));
  store.failPut = (k) => k === key('New');
  const p = page({ store });
  await p.find('New'); await wait(10); await store.busy;
  store.failPut = null; await p.find('Next');
  await until(() => store.rows.has(key('Next')), 'the next clip'); await store.busy;
  check('a failed first write leaves no clip uncounted', !!store.rows.get('lru')[key('B')]);
}
{
  // two tabs on one store
  const store = fakeStore(), a = page({ store }), b = page({ store });
  await Promise.all([a.find('One'), b.find('Two')]);
  await until(() => store.rows.has(key('One')) && store.rows.has(key('Two')), 'both clips'); await store.busy;
  check('two tabs: both clips are in the index', Object.keys(store.rows.get('lru')).sort().join() === [key('One'), key('Two')].join());
}
{
  const store = fakeStore(new Map([[key('A'), clipRow(MB, 5)]])), p = page({ store });
  const [x, y] = await Promise.all([p.find('A'), p.find('A')]);
  check('two askers of a stored song: one read of it, one blob', x.ok && x.blobUrl === y.blobUrl && p.blobs.length === 1);
  const q = page(), [v, w] = await Promise.all([q.find('B'), q.find('B')]);
  check('two askers of a new song: one lookup, one blob', v.ok && v.blobUrl === w.blobUrl && q.blobs.length === 1 && q.asked.filter((k) => k === 'player:vB').length === 2, q.asked.join());
  const bare = page({ idb: false });
  check('without IndexedDB the clip is still made', (await bare.find('B')).ok);
}
{
  // the answer goes out before the cache is written
  const store = fakeStore(), p = page({ store });
  let r = null;
  store.failPut = () => { if (!r) check('the canvas does not wait for the cache', false, 'written first'); return false; };
  const get = p.find('A').then((x) => { r = x; });
  await until(() => p.asked.includes('video:vA'), 'the cut');
  let let_go; const held = new Promise((res) => { let_go = res; });
  store.busy = store.busy.then(() => held);
  await get;
  check('the canvas does not wait for the cache', r.ok && !store.rows.has(key('A')));
  let_go();
  await until(() => store.rows.has(key('A')), 'the write after it');
  const m = page(), first = await m.find('None'), second = await m.find('None');
  check('a song with no video is saved as a miss', first.none && second.none && /saved miss/.test(second.why), JSON.stringify(second));
}

// ───────────── a skipped song ─────────────
for (const at of ['search:A', 'player:vA', 'sheet:vA', 'next:vA', 'low:vA']) {
  const p = page(), open = p.gate(at);
  const a = p.find('A');
  await until(() => p.asked.includes(at), at);
  const { answer: b } = await p.queued('B');
  const before = p.asked.length;
  check(`skipped at ${at}: one lookup at a time`, !p.asked.includes('search:B'));
  open();
  const [ra, rb] = await Promise.all([a, b]);
  await wait(10); await p.store.busy;
  check(`skipped at ${at}: nothing more is asked for it, the next song runs`, rb.ok && p.asked.slice(before).every((x) => /B$/.test(x)), p.asked.slice(before).join());
  check(`skipped at ${at}: not this time, and not saved`, ra.ok === false && ra.none === false && /skipped/.test(ra.why) && !p.store.rows.has(key('A')), JSON.stringify(ra));
  if (at === 'sheet:vA') check('back to it: looked up again', (await p.find('A')).ok);
}
{
  const p = page(), open = p.gate('sheet:vA');
  const a = p.find('A'); await until(() => p.asked.includes('sheet:vA'), 'the sheet');
  const { answer: b } = await p.queued('B'), { answer: again } = await p.queued('A');
  open();
  const [x, y, z] = await Promise.all([a, b, again]);
  await until(() => p.store.rows.has(key('A')) && p.store.rows.has(key('B')), 'both saved'); await p.store.busy;
  check('asked again before it stopped: it finishes, and is saved', x.ok && z.ok && x.blobUrl === z.blobUrl && y.ok && p.asked.filter((k) => k === 'search:A').length === 1);
}
{
  // a video tried from the menu: the song's own lookup goes on; the try is not stopped by the next song
  const p = page(), open = p.gate('sheet:vA');
  const a = p.find('A'); await until(() => p.asked.includes('sheet:vA'), 'the sheet');
  const { answer: pick } = await p.queued('A', { choice: { picked: 'vPick', rejected: [], part: null, only: true } });
  open();
  const ra = await a;
  check('a video tried for the same song: its own canvas still comes', ra.ok && ra.videoId === 'vA', JSON.stringify(ra));
  const rp = await pick;
  check('and the tried one after it', rp.ok && rp.videoId === 'vPick', JSON.stringify(rp));
  const q = page(), go = q.gate('sheet:vPick');
  const tried = q.find('A', { choice: { picked: 'vPick', rejected: [], part: null, only: true } });
  await until(() => q.asked.includes('sheet:vPick'), 'the tried one\'s sheet');
  const { answer: next } = await q.queued('B');
  go();
  check('a tried video is not stopped by the next song', (await tried).ok && (await next).ok);
}

// ───────────── full video: many steps, one buffer, the clips kept ─────────────
{
  const file = dashFile(200, 12000);   // 4.8 MB: three steps
  const p = page({ videos: { vA: { file } } });
  const r = await p.find('A', { mode: 'full' });
  const V = p.blobs[0].bytes, boxes = [];
  for (let at = 0; at < V.length;) { const len = (V[at] << 24 | V[at + 1] << 16 | V[at + 2] << 8 | V[at + 3]) >>> 0; boxes.push([String.fromCharCode(...V.subarray(at + 4, at + 8)), at, len]); at += len; }
  let same = true, at = boxes.at(-1)[1] + 8;
  for (let k = 0, f = file.indexEnd + 1; k < 100; k++) {
    const moof = (file.all[f + 2] << 8) | file.all[f + 3], from = f + moof + 8;
    for (let i = 0; i < 48000 && same; i++) same = V[at + i] === file.all[from + i];
    at += 48000; f = from + 48000;
  }
  check('full video: read in steps, every sample byte in its place', r.ok && r.full && p.of('vA').filter((x) => x.startsWith('video')).length === 4
    && boxes.map((b) => b[0]).join() === 'ftyp,moov,moof,mdat' && same && at === V.length, JSON.stringify([boxes, p.of('vA')]));
  const q = page({ videos: { vA: { file } } }), open = q.gate('video:vA');
  const a = q.find('A', { mode: 'full' }); await until(() => q.asked.includes('video:vA'), 'the first bytes');
  const { answer: b } = await q.queued('B', { mode: 'full' });
  open();
  check('full video skipped: the rest is not downloaded', (await a).ok === false && (await b).ok && q.of('vA').filter((x) => x.startsWith('video')).length === 1, q.asked.join());
}
{
  // stored rows that only say how big they are
  const big = (mb) => ({ at: 5, shown: 5, size: MB, bytes: { byteLength: mb * MB }, meta: { videoId: 'v' } });
  const row = (sizes) => fakeStore(new Map(Object.entries(sizes).map(([k, mb]) => [key(k), big(mb)])));
  const play = async (p, song) => { await p.find(song); return p.revoked.map((u) => u.slice(5)).join(); };
  const p = page({ store: row({ A: 100, B: 100, C: 100, D: 1 }) });
  await play(p, 'A');
  check('clips kept: the one before the new one still plays while they swap', await play(p, 'B') === '');
  check('clips kept: past 64 MB the older one goes', await play(p, 'C') === '1');
  check('clips kept: the next one again', await play(p, 'D') === '1,2');
  check('clips kept: one let go is made again', (await p.find('A')).blobUrl === 'blob:5');
  const q = page({ store: row({ A: 30, B: 30, C: 30, D: 30, E: 30 }) });
  let out = '';
  for (const s of ['A', 'B', 'C', 'D']) out = await play(q, s);
  check('clips kept: 64 MB beside the two on show', out === '', out);
  check('clips kept: at most 4, the first shown goes', await play(q, 'E') === '1');
}
console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
