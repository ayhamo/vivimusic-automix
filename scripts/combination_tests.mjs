// Features working together (audit 2026-12-22): each test runs the real functions of the sources with just enough of
// their world, for a bug that only showed when two of them met.
// Run: node scripts/combination_tests.mjs (exits 1 on a failure)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const between = (s, from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a + from.length); assert.ok(a >= 0 && b > a, `${from} .. ${to}`); return s.slice(a, b); };
const run = (ctx, code) => vm.runInContext(code, vm.isContext(ctx) ? ctx : vm.createContext(ctx));
const xf = src('automix/crossfade.js'), page = src('automix/crossfade-page.js'), content = src('content.js');
const plain = (x) => JSON.parse(JSON.stringify(x));

// ── storage: two tabs, and a read that fails ──
function storage(initial, { fail = 0 } = {}) {
  const data = plain(initial);
  let left = fail;
  const area = {
    async get(q) { if (left > 0) { left--; throw new Error('An unexpected error occurred'); } const out = plain(q || {}); for (const k in out) if (k in data) out[k] = plain(data[k]); return out; },
    async set(o) { Object.assign(data, plain(o)); },
  };
  const tab = (over) => { const ctx = { window: {}, chrome: { storage: { local: { get: area.get, set: area.set } } }, navigator: {}, setTimeout: (f) => setImmediate(f), console: { warn() {} }, ...over }; run(ctx, src('fx-storage.js')); return ctx.window.__viviMapWrite; };
  return { data, tab };
}
test('Saved mixes: an edit in one tab keeps the other tab\'s, and two quick edits both land', async () => {
  const s = storage({ m: { 'a>b': 1 } }), t1 = s.tab(), t2 = s.tab();
  await t1('m', (m) => { m['c>d'] = 2; });
  await t2('m', (m) => { m['e>f'] = 3; });
  await Promise.all([t1('m', (m) => { m.x = 1; }), t1('m', (m) => { m.y = 1; })]);
  assert.deepEqual(s.data.m, { 'a>b': 1, 'c>d': 2, 'e>f': 3, x: 1, y: 1 });
});
test('Saved mixes in Firefox: its page-side locks, which refuse our promises, are left alone (nothing was saved, live 2026-12-22)', async () => {
  const s = storage({ m: {} }), refuse = { request: async () => { throw new Error('Permission denied to access property "then"'); } };
  await s.tab({ window: { wrappedJSObject: {} }, navigator: { locks: refuse } })('m', (m) => { m.x = 1; });
  assert.deepEqual(s.data.m, { x: 1 });
});
test('Saved mixes: when they can\'t be read nothing is written over them', async () => {
  const s = storage({ m: { 'a>b': 1 } }, { fail: 99 });
  await assert.rejects(s.tab()('m', (m) => { m.x = 1; }));
  assert.deepEqual(s.data.m, { 'a>b': 1 });
  const s2 = storage({ m: { 'a>b': 1 } }, { fail: 2 });   // a read that works the third time
  await s2.tab()('m', (m) => { m.x = 1; });
  assert.deepEqual(s2.data.m, { 'a>b': 1, x: 1 });
});
test('An older write\'s event does not take back a newer edit', async () => {
  let done = [];
  const ctx = vm.createContext({ pairPicks: {}, window: { __viviMapWrite: () => new Promise((r) => done.push(r)) }, PICKS_KEY: 'k', log() {}, unsaved: new Map() });
  run(ctx, between(xf, '  function writePicks(', '\n  // spotify-mixes.md rule 10') + ';this.writePicks = writePicks');
  const a = ctx.writePicks([['p', 1]]), b = ctx.writePicks([['p', 2]]);
  done[0](); assert.equal((await a).ok, true);
  assert.equal(ctx.unsaved.get('p'), 2, 'the first write done: the second still counts as unsaved');
  done[1](); await b;
  assert.equal(ctx.unsaved.size, 0);
});

// ── the queue ──
const item = (id, extra = {}) => ({ playlistPanelVideoRenderer: { videoId: id, ...extra } });
function next(items, playing, repeatMode = 'NONE', current = null) {
  const ctx = vm.createContext({
    document: { querySelector: () => ({ getState: () => ({ queue: { items, repeatMode, automixItems: [] } }) }) }, playingAt: () => playing,
  });
  run(ctx, between(page, '  function nextQueued(current) {', '\n  // ') + ';this.r = nextQueued(' + JSON.stringify(current ?? items[playing].playlistPanelVideoRenderer.videoId) + ')');
  return ctx.r;
}
test('The same song twice in the queue: the next song is the one after the entry that plays', () => {
  const q = ['a', 'b', 'a', 'c'].map((id) => item(id));
  assert.equal(next(q, 0), 'b');
  assert.equal(next(q, 2), 'c');
});
test('A song that can\'t play here is passed over, as YouTube Music does', () => {
  const no = { unplayableText: {} };
  assert.equal(next([item('a'), item('x', no), item('c')], 0), 'c');
  assert.equal(next([item('x', no), item('b'), item('a')], 2, 'ALL'), 'b');
});
test('Best Mix: when YouTube Music gives no songs the queue is left as it was', async () => {
  const dispatched = [];
  const queue = { items: [item('a'), item('b')], selectedItemIndex: 0, queueContextParams: 'c', nextQueueItemId: 9 };
  const ctx = vm.createContext({
    queueStore: () => ({ getState: () => ({ queue }), dispatch: (x) => dispatched.push(x) }), playingAt: () => 0, itemVideoId: (i) => i.playlistPanelVideoRenderer.videoId,
    document: { querySelector: () => ({ networkManager: { fetch: async () => ({}) } }) }, stopTopUps() {}, log() {}, appendSongs: async () => 0,
  });
  run(ctx, between(page, '  async function ownQueue(ids) {', '\n  // best-mix.md rule 9.4, 9.6') + ';this.ownQueue = ownQueue');
  await assert.rejects(ctx.ownQueue(['a', 'c']), /no songs/);
  assert.equal(dispatched.length, 0);
});
test('Analysing other songs never throws out the playing song\'s analysis or the next one\'s', () => {
  const am = src('automix/automix.js');
  const ctx = vm.createContext({ results: new Map(), status: new Map(), peeked: new Set(), KEEP_RESULTS: 3, planRev: 0, withBarPhase: (a) => a });
  run(ctx, between(am, '  let held = new Set();', '\n  // A saved analysis is read') + ';this.keep = keep; this.hold = hold');
  ctx.hold(['now', 'next']);
  for (const id of ['now', 'next', 'q1', 'q2', 'q3', 'q4']) ctx.keep(id, {});
  assert.deepEqual([...ctx.results.keys()].sort(), ['next', 'now', 'q4']);
});

// ── SponsorBlock with a mix, a repeat, the lyrics ──
function sponsor(segments, { active = false } = {}) {
  const seeks = [], offsets = [];
  const video = { currentTime: 0, paused: false, duration: 200 };
  const world = { active, id: 'v', ad: false, off: 0 };
  const ctx = vm.createContext({
    sponsorVideoId: '', sponsorSegments: [], sponsorSkippedIdx: new Set(), sponsorSegmentsToken: 0, sponsorBlockEnabled: true,
    window: { __viviSponsorBlock: { getSegments: async () => segments }, __viviCrossfade: { active: () => world.active, nowPlaying: () => ({ ...world }) }, postMessage: (m) => seeks.push(m.t), location: {}, __viviLyricsUI: { setSponsorOffset: (x) => offsets.push(x) } },
    getVideoEl: () => video, warn() {}, console: { log() {} }, setInterval() {}, Set,
  });
  run(ctx, between(content, '  const SPONSOR_TICK_MS = 200;', "  // Upsizes iTunes'") + ';this.tick = sponsorTick');
  const at = (t) => { video.currentTime = t; ctx.tick(); };
  const play = (t) => { for (let k = 0; k < 7; k++) at(t + k * 0.2); };   // 1.2 s of play from t
  return { ctx, world, video, seeks, offsets, at, play, load: async () => { ctx.tick(); await new Promise((r) => setImmediate(r)); } };
}
test('SponsorBlock skips an intro once, again when the song starts over, and the lyrics follow the position', async () => {
  const s = sponsor([{ start: 0, end: 20000 }]);
  await s.load(); s.play(0.1);
  assert.deepEqual(s.seeks, [20]);
  s.at(30); assert.equal(s.offsets.at(-1), 20000);
  s.play(10); assert.deepEqual(s.seeks, [20], 'a seek back into it is the listener\'s');
  assert.equal(s.offsets.at(-1), 0);
  s.at(150); s.play(0.4); assert.deepEqual(s.seeks, [20, 20], 'started over');
});
test('SponsorBlock never jumps inside a mix, nor right after one that came in there', async () => {
  const s = sponsor([{ start: 0, end: 20000 }, { start: 100000, end: 110000 }]);
  s.world.active = true; s.play(5); assert.deepEqual(s.seeks, []);
  s.world.active = false; await s.load(); s.play(12);
  assert.deepEqual(s.seeks, [], 'the mix brought it in there');
  s.play(101); assert.deepEqual(s.seeks, [110], 'a later part is skipped as usual');
});
test('SponsorBlock leaves a link that starts later alone: 0:00 is only passed through', async () => {
  const s = sponsor([{ start: 0, end: 20000 }]);
  await s.load(); s.at(0); s.at(0.2); s.at(0.4); s.play(150);
  assert.deepEqual(s.seeks, []);
});
test('A non-music end is where the song ends for the mix; a saved mix that goes out later stays', async () => {
  const s = sponsor([{ start: 170000, end: 200000 }]);
  await s.load();
  assert.equal(s.ctx.window.__viviNonMusicEnd('v', 200), 170);
  assert.equal(s.ctx.window.__viviNonMusicEnd('other', 200), null);
  const cut = (picks) => {
    const log = [];
    const ctx = vm.createContext({ live: null, window: s.ctx.window, st: { id: 'v', next: 'w', dur: 200 }, pairPicks: picks, nonMusic: '', seenId: 'v', reqId: 'x', dropPlan: () => log.push('drop'), replanPair: () => log.push('replan') });
    run(ctx, between(xf, '  function cutNonMusicEnd() {', '\n  let plan = null') + ';cutNonMusicEnd()');
    return [ctx.st.dur, ctx.st.fileDur, log.length];
  };
  assert.deepEqual(cut({}), [170, 200, 2], 'planned anew, the file length kept for the other sources');
  assert.deepEqual(cut({ 'v>w': { window: { out: { sec: 180 } } } }), [200, undefined, 0]);
});

// ── scrobbles ──
test('A scrobble counts what was heard: a jump to the end doesn\'t, a song that repeats is a new play', () => {
  const video = { currentTime: 0, duration: 200, playbackRate: 1 };
  let now = 0, resets = 0;
  const ctx = vm.createContext({ getVideoEl: () => video, window: {}, performance: { now: () => now }, setInterval() {}, lastfmCurrentKey: 'k', resetLastfmForNewTrack: () => { resets++; }, VP: {} });
  run(ctx, between(content, '  let heardSec = 0, heardAt', '\n  function sendLastfmNowPlaying') + ';this.t = heardTick; this.h = () => heardSec');
  const at = (t) => { now += 1000; video.currentTime = t; ctx.t(); };
  for (let t = 0; t <= 10; t++) at(t);
  assert.equal(ctx.h(), 10);
  at(195); assert.equal(ctx.h(), 10, 'the jump is not heard');
  at(196); at(0.5); assert.equal(resets, 1);
  at(150); at(1); assert.equal(resets, 1, 'back to the start in the middle is the same play');
});
test('The same title, another recording: seen once, never while a song change settles', () => {
  const ctx = vm.createContext({});
  run(ctx, between(content, '  let settledKey = null', '\n  function poll()') + ';this.o = otherRecording');
  assert.equal(ctx.o('A', 'old', 0), false); assert.equal(ctx.o('A', 'old', 1000), false);
  assert.equal(ctx.o('A', 'a1', 1200), false, 'the id catches up with the title');
  assert.equal(ctx.o('A', 'a1', 4300), false, 'settled');
  assert.equal(ctx.o('A', 'a2', 9000), false); assert.equal(ctx.o('A', 'a2', 10100), true); assert.equal(ctx.o('A', 'a2', 12000), false);
  assert.equal(ctx.o('B', 'a2', 13000), false);
});

// ── whose lyrics ──
test('Lyrics of another artist\'s song of the same name are not shown', () => {
  const ctx = vm.createContext({});
  run(ctx, between(src('plus/bg-plus.js'), '// Two names: true', 'function cleanArtistForLyrics') + ';this.same = sameSong');
  const want = { title: 'Hello', artist: 'Adele', sec: 295 };
  assert.ok(ctx.same(want, { title: 'Hello', artist: 'Adele', sec: 296 }));
  assert.ok(!ctx.same(want, { title: 'Hello', artist: 'Lionel Richie', sec: 295 }));
  assert.ok(!ctx.same(want, { title: 'Hello', artist: 'Adele', sec: 250 }));
  assert.ok(ctx.same({ title: 'Beyoncé Song', artist: 'Beyoncé & Jay-Z', sec: 0 }, { title: 'Beyonce Song', artist: 'Beyoncé' }));
  // Arabic against Latin: the length tells
  const amr = { title: 'تملي معاك', artist: 'عمرو دياب', sec: 270 };
  assert.ok(ctx.same(amr, { title: 'Tamally Maak', artist: 'Amr Diab', sec: 271 }));
  assert.ok(!ctx.same(amr, { title: 'Tamally Maak', artist: 'Amr Diab', sec: 262 }));
  assert.ok(!ctx.same({ ...amr, sec: 0 }, { title: 'Tamally Maak', artist: 'Amr Diab' }), 'nothing to tell by');
});

// ── the editor before the song is analysed ──
test('A position saved before the song\'s beats are known is its second, not bar 1', () => {
  const ctx = vm.createContext({});
  run(ctx, between(src('automix-overview.js'), '  function positionOf(sec, grid, snap, beats) {', '  const barNo') + ';this.p = positionOf');
  assert.deepEqual(plain(ctx.p(61.3, null, true, false)), { sec: 61.3 });
  assert.deepEqual(plain(ctx.p(2.1, { beatSec: 0.5, downbeatSec: 0 }, true, false)), { bar: 1, sec: 2 });
});

// ── sound ──
test('A muted player: the mix starts muted (it let 0.2 s out); the slider at 0 counts from full', () => {
  const ctx = vm.createContext({});
  run(ctx, between(xf, '  function mixLevel(v, s, l) {', '  function driveLive') + ';this.m = mixLevel');
  assert.equal(ctx.m({ muted: false, volume: 0.5 }, { uvol: 50, umute: true }, { k: 1, uvolRef: 0, askedAt: 1 }).muted, true);
  assert.equal(ctx.m({ muted: false, volume: 0 }, { uvol: 0 }, { k: 1, uvolRef: 0, askedAt: 1 }).muted, true);
  assert.equal(ctx.m({ muted: false, volume: 0.5 }, { uvol: 50 }, { k: 1, uvolRef: 100, askedAt: 1 }).k, 0.5, 'raised from 0 to 50 in the mix');
  assert.match(between(xf, 'const muted = mixLevel(v, st', 'hold(g.gate.gain'), /muted \? 0 : base/);
});
test('3D audio switched off: new pan gains take over at the same level and ramp to full (Firefox can\'t stop a curve)', () => {
  const calls = [];
  const gain = (name, value) => ({ name, gain: { value, setValueAtTime: (v, t) => calls.push([name, 'set', v, t]), linearRampToValueAtTime: (v, t) => calls.push([name, 'ramp', v, t]) }, connect: (to, o, i) => calls.push([name, 'on', i]), disconnect: () => calls.push([name, 'off']) });
  let n = 0;
  const ctx = vm.createContext({ audioCtx: { currentTime: 5, createGain: () => gain('new' + n++, 1) }, spatialGainL: gain('L', 1), spatialGainR: gain('R', 0.4), spatialMerger: {},
    spatialSplitter: { connect: () => {}, disconnect: () => {} }, spatialTopupTimer: null, spatialScheduledUntil: 9, scheduleSpatialAhead() {}, clearInterval() {}, setInterval() {}, SPATIAL_TOPUP_INTERVAL_MS: 1 });
  run(ctx, between(src('equalizer.js'), '  function freshPan() {', '  function saveSettings()') + ';stopSpatial()');
  assert.deepEqual(calls.filter((c) => c[1] !== 'on'), [['L', 'off'], ['R', 'off'], ['new0', 'set', 1, 5], ['new0', 'ramp', 1, 5.3], ['new1', 'set', 0.4, 5], ['new1', 'ramp', 1, 5.3]]);
  calls.length = 0;
  run(ctx, 'stopSpatial()');
  assert.deepEqual(calls, [], 'no pan runs: a band move leaves the gains alone');
});

// ── the fluid background's switch ──
test('Fluid background: no cover is loaded while it is off; switched on again, this song\'s cover comes back', async () => {
  for (const compat of [false, true]) {
    const asked = [], img = { src: '' }, el = () => ({ style: { removeProperty() {} }, isConnected: true, width: 0, height: 0 });
    const layer = { appendChild(c) { this.canvas = c; c.parentElement = layer; } };
    let made = 0, lastKey = null;
    const ctx = vm.createContext({ console: { log() {}, warn() {} }, URL, Blob, Uint8Array, atob, location: { href: 'https://music.youtube.com/', origin: 'https://music.youtube.com' }, queueMicrotask, clearTimeout() {}, setTimeout() {},
      innerWidth: 10, innerHeight: 10, addEventListener() {}, MutationObserver: class { observe() {} }, ResizeObserver: class { observe() {} disconnect() {} },
      Image: class { set src(v) { setTimeout(() => this.onload(), 1); } },
      Kawarp: class { constructor() { made++; } resize() {} start() { this.isPlaying = true; } stop() { this.isPlaying = false; } setOptions() {} loadImageElement() { this.hasImage = true; } renderFrame() {} },
      chrome: { runtime: { sendMessage: async (m) => { asked.push(m.url); return { ok: true, status: 200, body: btoa('x'), headers: {} }; } } },
      document: { hidden: false, documentElement: {}, addEventListener() {}, createElement: el, getElementById: (id) => (id === 'vivi-bg-layer' ? layer : id === 'vivi-bg-kawarp' ? layer.canvas ?? null : null),
        querySelector: (q) => (q === 'ytmusic-player-bar' ? { querySelector: () => img, addEventListener() {} } : /player-page-open/.test(q) ? {} : null) } });
    ctx.window = ctx;
    ctx.URL = Object.assign(class extends URL {}, { createObjectURL: () => 'blob:x', revokeObjectURL() {} });
    if (compat) ctx.__viviLayoutCompat = { shouldApplyCover: (k) => (k === lastKey ? false : ((lastKey = k), true)) };
    const cover = (n) => `https://lh3.googleusercontent.com/${n}=w60-h60-l90-rj`, wait = () => new Promise((r) => setTimeout(r, 15));
    img.src = cover('A');
    run(ctx, src('kawarp-bg.js'));
    const K = ctx.__viviKawarp, shown = () => layer.canvas?.style.opacity === '1';
    K.setEnabled(false, false); await wait();
    assert.deepEqual([asked.length, made], [0, 0], 'off');
    K.setEnabled(false, true); await wait();
    assert.deepEqual([asked.length, made, shown()], [1, 1, false], 'on, another page open: the cover is ready');
    K.setEnabled(true, true); assert.equal(shown(), true, 'the player opened');
    K.setEnabled(false, false); assert.equal(shown(), false);
    K.setEnabled(true, true); assert.equal(shown(), true, 'on again in the same song: at once'); await wait();
    assert.equal(asked.length, 1);
    K.setEnabled(false, false); img.src = cover('B');
    K.setEnabled(false, false); await wait();
    assert.equal(asked.length, 1, 'off: the next song\'s cover is not loaded');
    K.setEnabled(true, true); assert.equal(shown(), false, 'never the old cover'); await wait();
    assert.deepEqual([asked.length, asked.at(-1).includes('/B=w544'), shown()], [2, true, true]);
  }
});

// ── Discord with two tabs ──
test('Discord: a paused or closing tab doesn\'t take the playing tab\'s presence', async () => {
  const dc = src('discord-rpc.js');
  const own = async (tabId, from, quiet) => { const ctx = vm.createContext({ sget: async () => ({ tabId }) }); run(ctx, between(dc, '  async function ownsPresence', '\n\n  /*') + ';this.o = ownsPresence'); return ctx.o({ tab: { id: from } }, quiet); };
  assert.equal(await own(1, 2, true), false); assert.equal(await own(1, 1, true), true);
  assert.equal(await own(null, 2, true), true); assert.equal(await own(1, 2, false), true, 'the tab that plays takes over');
});

// ── drawing in the overview (editor.md §10) ──
function drawing() {
  const ov = src('automix-overview.js'), ctx = vm.createContext({ AUTO_POINTS: 32 });
  run(ctx, between(ov, '  function movePoint(', '  function pointMove(e) {') + between(ov, '  function thin(pts, norm', '  // every curve of a lane') + ';this.f = { movePoint, penPoints }');
  return { move: (b, i, p) => plain(ctx.f.movePoint(b, i, p)), pen: (b, q) => plain(ctx.f.penPoints(b, q, (v) => v)) };
}
test('Drawing: a point passes its neighbours, which come back when it does; a step keeps its other point', () => {
  const d = drawing(), line = [[0, 1], [4, 0.8], [8, 0.5], [16, 0]];
  assert.deepEqual(d.move(line, 1, [10, 0.2]), { pts: [[0, 1], [10, 0.2], [16, 0]], i: 1 });
  assert.deepEqual(d.move(line, 1, [5, 0.2]).pts, [[0, 1], [5, 0.2], [8, 0.5], [16, 0]]);
  const step = [[0, 1], [8, 1], [8, 0], [16, 0]];
  assert.deepEqual(d.move(step, 2, [6, 0.3]).pts, [[0, 1], [8, 1], [8, 0.3], [16, 0]], 'held at the step');
  for (const x of [0, 4, 8, 12, 16]) for (const i of [0, 1, 2, 3]) {
    const { pts } = d.move(step, i, [x, 0.5]);
    for (let k = 1; k < pts.length; k++) assert.ok(pts[k][0] >= pts[k - 1][0], 'in order');
    for (let k = 2; k < pts.length; k++) assert.ok(pts[k][0] > pts[k - 2][0], 'never three at one x');
  }
});
test('Drawing: freehand takes the place of the points under it, in few points', () => {
  const d = drawing(), pen = Array.from({ length: 81 }, (_, k) => [4 + k / 10, k / 80]);
  assert.deepEqual(d.pen([[0, 1], [6, 0.9], [9, 0.1], [16, 0]], pen), [[0, 1], [4, 0], [12, 1], [16, 0]]);
});

// ── the analysis frame (automix/host.js) ──
// its workers: evidence.worker.js as it is, the analysis worker as `analyse(message, worker)` answers
function hostWorkers(analyse, made = []) {
  return class {
    constructor(url) {
      made.push(this);
      this.url = url;
      if (!url.endsWith('evidence.worker.js')) return;
      // (as functions, not in a context of their own: number work is a hundred times slower there)
      const world = {}, load = (f, end = '') => new Function('globalThis', 'importScripts', 'postMessage', 'onmessage', src('automix/' + f) + end)(world, load, (m) => this.say(m));
      this.hear = load('evidence.worker.js', '\nreturn onmessage;');
    }
    say(data) { setImmediate(() => { if (!this.ended) this.onmessage({ data }); }); }
    postMessage(m) { if (this.hear) this.hear({ data: m }); else if (m.type !== 'init') analyse(m, this); }
    terminate() { this.ended = true; }
  };
}
test('The analysis frame: its workers come with the first job, serve the next, and go when idle; a dead one fails its song only', async () => {
  const SR = 22050, sec = 70, made = [], asked = [], saved = {}, replies = new Map(), timers = new Map(), hears = {};
  const request = (result) => { const r = { result }; setImmediate(() => r.onsuccess?.()); return r; };
  const store = { get: (id) => request(saved[id]), put: (a) => { saved[a.fileKey] = plain(a); }, clear() {} };
  const posted = [];
  let analyse = (m, w) => w.say({ type: 'result', fileKey: m.fileKey, result: { bpm: 120, vocals: [] } }), length = sec, t = 0;
  run({
    window: { addEventListener: (type, f) => { hears[type] = f; } }, console,
    parent: { postMessage: (m) => { posted.push(m); if (m.type !== 'progress') replies.get(m.fileKey)?.(m); } },
    setTimeout: (f, ms) => { timers.set(++t, { f, ms }); return t; }, clearTimeout: (k) => timers.delete(k),
    indexedDB: { open: () => request({ transaction: () => ({ objectStore: () => store }) }) },
    chrome: { runtime: { getURL: (p) => p }, storage: { onChanged: { addListener() {} } } },
    // a click every half second
    OfflineAudioContext: class { constructor(o) { this.sr = o.sampleRate; } async decodeAudioData() { const x = Float32Array.from({ length: length > 900 ? 1 : length * this.sr }, (_, i) => (i % (this.sr / 2) < 40 ? 0.5 : 0.001 * Math.sin(i / 9))); return { duration: length, length: x.length, numberOfChannels: 2, getChannelData: () => x }; } },
    Worker: hostWorkers((m, w) => { asked.push(m); analyse(m, w); }, made),
  }, src('automix/apple-analysis.js') + src('automix/host.js'));
  let n = 0;
  const ask = (type, id, more) => new Promise((r) => { const fileKey = `${id}:${++n}`; replies.set(fileKey, r); hears.message({ origin: 'https://music.youtube.com', data: { ch: 'vivi-automix', type, id, fileKey, bytes: new ArrayBuffer(8), ...more } }); });
  hears.load();
  assert.deepEqual(posted.map((m) => m.type), ['ready'], 'ready with no worker made');
  await ask('cached', 'a');
  assert.equal(made.length, 0, 'a saved song needs none');

  const a = (await ask('analyzeSong', 'a')).result;
  assert.ok(a.bpm === 120 && a.contentEndSec > 60 && a.loudnessCurve.values.length === 700 && a.bassCurve && 'chroma' in a, 'the evidence is there');
  assert.deepEqual(plain(asked[0].beatWindows.map((w) => [w.offsetSec, w.pcm.length])), [[0, 59 * SR], [11, 59 * SR]]);
  assert.deepEqual([asked[0].samples.length, asked[0].haveTail, asked[0].haveKey], [sec * 44100, false, false]);
  assert.ok(saved.a, 'kept');
  const beats = Array.from({ length: 140 }, (_, i) => i * 500);
  const apple = { id: 7, durationSec: sec, attrs: { beats: { beatsInMilliseconds: beats, barsInMilliseconds: beats.filter((_, i) => i % 4 === 0) }, key: { main: { tonic: 'A', mode: 'minor' } }, vocalActivity: [] } };
  const b = (await ask('analyzeSong', 'b', { apple })).result;
  assert.deepEqual([b.appleAnalysis?.id, Math.round(b.tailGrid.bpm), b.keyName], ['7', 120, 'A minor']);
  assert.deepEqual([asked[1].beatWindows.length, asked[1].haveTail, asked[1].haveKey], [0, true, true], 'neither the beats nor the end nor the key are worked out again');
  assert.equal(made.length, 2, 'the same two workers for both songs');

  analyse = (m, w) => w.say({ type: 'result', fileKey: m.fileKey, result: { bpm: 120, vocals: [], noBeatModel: true } });
  assert.equal((await ask('analyzeSong', 'c')).type, 'result');
  assert.equal(saved.c, undefined, 'a song whose beat model failed is not kept');
  length = 1000;
  assert.deepEqual(plain((await ask('analyzeSong', 'long')).result), { tooLong: true, durationSec: 1000 });
  length = sec;

  // no timer to end a worker while a job runs; one after it, longer than most songs
  let during;
  analyse = (m, w) => { during = timers.size; w.onerror({ message: 'crashed' }); };
  assert.deepEqual([(await ask('analyzeSong', 'd')).message, during], ['crashed', 1], 'its song fails (the timer left is the other worker\'s)');
  assert.ok(!posted.some((m) => m.type === 'fatal'), 'and only its song');
  analyse = (m, w) => w.say({ type: 'result', fileKey: m.fileKey, result: { bpm: 121, vocals: [] } });
  assert.equal((await ask('analyzeSong', 'd')).result.bpm, 121, 'the next job makes a new worker');
  assert.equal(made.length, 3);
  assert.equal(timers.size, 2);
  for (const { f, ms } of [...timers.values()]) { assert.ok(ms >= 5 * 60000); f(); }
  assert.ok(made.every((w) => w.ended), 'idle: ended');
  assert.equal((await ask('contentEnd', 'a')).result.loudnessCurve.values.length, 700, 'and made again when needed');
  // a song that can't be decoded or posted answers too
  analyse = () => { throw new Error('could not be cloned'); };
  assert.equal((await ask('analyzeSong', 'e')).message, 'could not be cloned');
});

// ── saved analyses and a new vocal model ──
test('A new vocal model: a saved song gets its sung parts again and keeps the rest; Apple\'s curves stay; a failure keeps the old', async () => {
  const curve = (fps) => [{ startSec: 0, fps, curve: [0.9] }];
  const saved = {
    ours: { fileKey: 'ours', analysisVersion: '8.v2', bpm: 120, headBeats: {}, vocals: curve(43.07) },
    apple: { fileKey: 'apple', analysisVersion: '8.v1+apple3', bpm: 90, vocals: curve(10) },
    mixed: { fileKey: 'mixed', analysisVersion: '8.v1+apple3', bpm: 100, vocals: curve(43.07) },
    fresh: { fileKey: 'fresh', analysisVersion: '8.v2', vocalModel: 'fireredvad', bpm: 110, vocals: curve(43.07) },
    // the model didn't run that time: none, though the song has windows (a short one has none to read)
    none: { fileKey: 'none', analysisVersion: '8.v2', bpm: 100, durationSec: 100, vocals: [] },
    short: { fileKey: 'short', analysisVersion: '8.v2', bpm: 100, durationSec: 20, vocals: [] },
  };
  const asked = [], replies = new Map();
  let hear = null, answer = () => ({ type: 'result', result: { vocals: curve(43.07).map((w) => ({ ...w, curve: [0.1] })) } });
  const request = (result) => { const r = { result }; setImmediate(() => r.onsuccess?.()); return r; };
  const store = { get: (id) => request(saved[id]), put: (a) => { saved[a.fileKey] = plain(a); }, clear() {} };
  const window = { addEventListener: (_, f) => { hear = f; } };
  run({
    window, parent: { postMessage: (m) => { replies.get(m.fileKey)?.(m); } }, console, setTimeout: () => 0, clearTimeout() {},   // (the workers' idle end)
    indexedDB: { open: () => request({ transaction: () => ({ objectStore: () => store }) }) },
    chrome: { runtime: { getURL: (p) => p }, storage: { onChanged: { addListener() {} } } },
    OfflineAudioContext: class { async decodeAudioData() { return { duration: 100, length: 441, numberOfChannels: 1, getChannelData: () => new Float32Array(441) }; } },
    Worker: hostWorkers((m, w) => { asked.push(m); w.say({ fileKey: m.fileKey, ...answer() }); }),
  }, src('automix/host.js'));
  let n = 0;
  const ask = (type, id) => new Promise((r) => { const fileKey = `${id}:${++n}`; replies.set(fileKey, r); hear({ origin: 'https://music.youtube.com', data: { ch: 'vivi-automix', type, id, fileKey, bytes: new ArrayBuffer(8) } }); });
  const old = {};
  for (const id in saved) old[id] = !!(await ask('cached', id)).result.oldVocals;
  assert.deepEqual(old, { ours: true, apple: false, mixed: true, fresh: false, none: true, short: false });
  answer = () => ({ type: 'result', result: { vocals: [] } });
  assert.equal((await ask('vocals', 'ours')).type, 'error', 'the model gave none');
  assert.deepEqual(saved.ours.vocals[0].curve, [0.9]);
  answer = () => ({ type: 'result', result: { vocals: [{ startSec: 0, fps: 43.07, curve: [0.1] }] } });
  assert.equal((await ask('vocals', 'ours')).type, 'error', 'one window of four');
  answer = () => ({ type: 'result', result: { vocals: [0, 1, 2, 3].map((k) => ({ startSec: k, fps: 43.07, curve: [0.1] })) } });
  const got = (await ask('vocals', 'ours')).result;
  assert.deepEqual([got.vocals[0].curve[0], got.vocalModel], [0.1, 'fireredvad']);
  assert.deepEqual([saved.ours.bpm, saved.ours.analysisVersion, saved.ours.vocals[0].curve[0], saved.ours.oldVocals], [120, '8.v2', 0.1, undefined]);
  assert.equal((await ask('cached', 'ours')).result.oldVocals, undefined);
  assert.ok(asked.every((m) => m.vocalsOnly && !m.beatWindows && m.vocalStarts.length === 4), 'the beats are left alone');
});

// ── a next song YouTube loads slowly (10.6 s of silence, live 2026-12-24) ──
// one mix after our Next, ticked every 0.15 s: v(t) is the player, the result what ended the wait and when
function lateSong(player, { state = () => ({}), live: { musicEnd = 0, ...over } = {}, end = 120 } = {}) {
  const out = {}, ctx = vm.createContext({ out, performance: { now: () => 0 }, log() {}, seconds: () => 6, st: null, inPrep: { end }, deck: null, AD_GRACE: 2,
    mixLevel: () => ({ muted: false, k: 1 }), clockStalled: () => false, CLOCK_STOPPED: '', deckTrackAt: (L, t) => 0.2 + t - L.t0,
    loopDecks: [null, {}], loopMusicEnd: () => musicEnd, loopPlaysOn: () => true,
    abortLive: (why) => { out.why = why; }, blendTakeOver: () => { out.why = 'taken over'; }, loopTakeOver: () => { out.why = 'taken over'; }, beginAutomix() {}, beginMix() {}, finishLive() {}, askNext() {} });
  run(ctx, 'let live = null;' + between(xf, '  const LATE_SONG_SEC', '  const remaining0') + ';this.go = (L, s, g, v) => { live = L; st = s; driveLive(g, v); };');
  const L = { phase: 'asked', oldId: 'a', T: -20, t0: -13, D: 26, k: 1, muted: false, askedAt: 0.001, playedAt: 0, newId: '', newAt: 0, inDeck: true, mix: { style: 'blend', nextId: 'b' }, ...over };
  // (loading, YouTube's player says it plays, at 0:00 and with no data: seen live 2026-12-24)
  for (let t = 0.15; t < 40 && !out.why; t += 0.15) {
    const v = { currentTime: 0, paused: false, readyState: 0, ...player(t) }, g = { video: v, ctx: { currentTime: t } };
    if (!v.paused) L.playedAt ||= t;
    ctx.go(L, { id: 'b', off: 0, ...state(t) }, g, v); out.t = t;
  }
  return [out.why, Math.round(out.t)];
}
const loads = (at, pos = (t) => t - at) => (t) => (t < at ? {} : { readyState: 4, paused: false, currentTime: pos(t) });
test('A key held down in a mix or a skip: only its first press counts, and nothing else is swallowed', () => {
  const on = [], doc = [], ctx = vm.createContext({ window: { addEventListener: (_t, f) => on.push(f) }, document: { addEventListener: (_t, f) => doc.push(f), activeElement: null }, live: { mix: {} } });
  const took = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
  Object.assign(ctx, { onPlayPauseDuringHold: (e) => { if (!ctx.live) return; took(e); ctx.live = null; }, onManualSkipRequested: (e) => { if (!ctx.live) return; took(e); ctx.live = null; }, skipDuringMix: () => { ctx.live = null; } });
  const part = (from, to) => between(xf, from, to);
  run(ctx, part('  let takenKey = null;', '\n  // While a mix runs, what is heard is ours') + "\n  window.addEventListener('keydown', (e) => {\n    if (!e.isTrusted || e.ctrlKey" + part('    if (!e.isTrusted || e.ctrlKey', '\n  // ───').slice('    if (!e.isTrusted || e.ctrlKey'.length));
  // true: YouTube Music never sees the press
  const press = (code, key, more = {}) => {
    let stopped = false;
    const e = { isTrusted: true, code, key, repeat: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { stopped = true; }, ...more };
    for (const f of [...on, ...doc]) { f(e); if (stopped) break; }
    return stopped;
  };
  const held = { repeat: true }, shift = { shiftKey: true };
  for (const [code, key, m] of [['Space', ' ', {}], ['KeyK', 'k', {}], ['KeyN', 'N', shift]]) {
    ctx.live = { mix: {} };
    assert.deepEqual([press(code, key, m), press(code, key, { ...m, ...held }), press(code, key, { ...m, ...held })], [true, true, true], code);
    assert.equal(press('ArrowRight', 'ArrowRight', held), false, 'another key held');
    assert.equal(press(code, key, m), false, 'a new press is YouTube Music\'s again');
    assert.equal(press(code, key, { ...m, ...held }), false, 'and its repeats');
  }
  ctx.live = { mix: {} };   // Previous on the old song runs as usual: held as well
  assert.deepEqual([press('KeyP', 'P', shift), press('KeyP', 'P', { ...shift, ...held })], [false, false]);
});

test('A next song that loads slowly: our copy of it plays on until it is there, 20 s at most', () => {
  assert.deepEqual(lateSong(loads(2)), ['taken over', 2]);
  assert.deepEqual(lateSong(loads(12)), ['taken over', 12]);
  assert.deepEqual(lateSong(loads(99)), ['next song silent', 20], 'it never loads');
  assert.deepEqual(lateSong((t) => (t < 9 ? {} : { readyState: 4, paused: t < 9.6, currentTime: Math.max(0, t - 9.6) })), ['taken over', 10], 'loaded, and playing a moment later');
  assert.deepEqual(lateSong(loads(99), { end: 22 }), ['next song silent', 9], 'the copy runs out first');
  assert.deepEqual(lateSong(loads(12), { live: { inDeck: false } }), ['next song silent', 5], 'no copy of ours playing: as before');
  assert.deepEqual(lateSong(loads(12), { live: { mix: { style: 'loop', nextId: 'b' }, inDeck: false, loopX: { elementAt: 18 } } }), ['taken over', 12], 'the loop mix waits too');
  assert.deepEqual(lateSong(loads(99), { live: { mix: { style: 'loop', nextId: 'b' }, inDeck: false, loopX: { elementAt: 8 } } }), ['next song silent', 11], 'its deck has no more music');
  const loop = { mix: { style: 'loop', nextId: 'b' }, inDeck: false, loopX: { elementAt: 8 } };
  assert.deepEqual(lateSong(loads(12), { live: { ...loop, musicEnd: 60 } }), ['taken over', 12], 'the loop\'s deck plays on past its take-over');
  assert.deepEqual(lateSong(loads(99), { live: { ...loop, musicEnd: 60 } }), ['next song silent', 20], 'and 20 s at most');
  assert.deepEqual(lateSong(loads(99), { live: { ...loop, musicEnd: 14 } }), ['next song silent', 14], 'or to where its music ends');
});
test('A loop mix whose next song loads slowly: the incoming deck\'s stop and fade move with the take-over', () => {
  const calls = [], idk = { regionStart: 0, pending: [{ output: 5, active: true }, { output: 20.1, active: false }], schedule(c) { this.pending.push(...c); },
    gain: { gain: { cancelScheduledValues: (t) => calls.push(['cancel', t]), setValueAtTime: (v, t) => calls.push(['set', v, t]), linearRampToValueAtTime: (v, t) => calls.push(['ramp', v, t]) } } };
  const ctx = vm.createContext({ window: { __viviAutomix: { LOOP: { IN_REGION_SEC: 70 } } }, loopDecks: [null, idk] });
  run(ctx, between(xf, '  const loopMusicEnd', '  function loopTakeOver') + ';this.go = loopPlaysOn; this.end = loopMusicEnd;');
  const x = { elementAt: 20, elementTrackTime: 30, HANDOVER_SEC: 0.025 };
  assert.equal(ctx.end(x, idk), 59.4);
  assert.equal(ctx.go(x, 60), false, 'past its music');
  assert.equal(ctx.go(x, 35), true);
  assert.deepEqual(plain(idk.pending), [{ output: 5, active: true }, { output: 35.1, input: 45.1, rate: 1, active: false, loop: null }]);
  assert.deepEqual(calls, [['cancel', 20], ['set', 1, 35], ['ramp', 0, 35.025]], 'what was set before the old end stays');
  assert.equal(ctx.go(x, 33), true, 'moved again at the take-over');
  assert.equal(idk.pending.length, 2);
  idk.pending = [];
  assert.equal(ctx.go(x, 40), false, 'its stop is already on its way');
});
test('Called off while the next song loads: it goes on from the mix\'s place once it can be moved', () => {
  const go = (readyState) => {
    const posts = [], ctx = vm.createContext({ posts, post: (m) => posts.push(m), st: { id: 'b' }, graph: () => ({ video: { readyState } }), performance: { now: () => 5 } });
    run(ctx, 'let jumpTo = null;' + between(xf, '  function goOnAt', '  // where a loop mix') + 'goOnAt(12); this.jump = jumpTo;');
    return [plain(posts), ctx.jump && plain(ctx.jump)];
  };
  assert.deepEqual(go(4), [[{ type: 'seek', t: 12 }], null]);
  assert.deepEqual(go(0), [[{ type: 'seek', t: 12 }], { id: 'b', t: 12, at: 5, held: true }]);
  // the tick: kept 30 s (the wait is up to 20 s), applied paused or not once the song is there
  const tick = (video, at = 0, held = true) => {
    const posts = [], ctx = vm.createContext({ posts, post: (m) => posts.push(m.t), v: { currentTime: 0, paused: false, readyState: 4, ...video }, st: { id: 'b', off: 0 }, live: null, performance: { now: () => 25000 } });
    run(ctx, `let jumpTo = { id: 'b', t: 12, at: ${at}, held: ${held} };` + between(xf, '    if (jumpTo && (performance.now()', '    if (live) {') + 'this.left = !!jumpTo;');
    return [plain(posts), ctx.left];
  };
  assert.deepEqual(tick({ readyState: 0 }), [[], true]);
  assert.deepEqual(tick({}), [[12], false]);
  assert.deepEqual(tick({ paused: true }), [[12], false]);
  assert.deepEqual(tick({ paused: true }, 0, false), [[], true]);
  assert.deepEqual(tick({ currentTime: 12.3 }), [[], false], 'the seek took after all');
  assert.deepEqual(tick({}, -6000), [[], false], 'too long ago');
  const at = (now) => { const ctx = vm.createContext({}); run(ctx, between(xf, '  const loopTrackAt', '\n') + `;this.r = loopTrackAt({ mix: {}, loopX: { elementAt: 20, elementTrackTime: 30 } }, ${now});`); return ctx.r; };
  assert.deepEqual([at(15), at(24)], [30, 34], 'a loop mix: its take-over, then on from there');
});
test('A next song that loads slowly: paused, skipped or moved by the listener meanwhile', () => {
  assert.deepEqual(lateSong((t) => ({ paused: t > 7 })), ['paused', 8], 'paused outside our buttons');
  assert.deepEqual(lateSong((t) => (t < 2 ? { paused: t < 0.3 || (t > 1 && t < 1.6) } : loads(2)(t))), ['taken over', 2], 'a blink of the player is no pause');
  // (the title changes while the <video> still plays the old song, then the new one loads with the player paused)
  assert.deepEqual(lateSong((t) => (t < 0.4 ? { currentTime: 150, readyState: 4 } : t < 4 ? { paused: true } : loads(4)(t))), ['taken over', 4], 'a pause to load is not the listener\'s');
  assert.deepEqual(lateSong((t) => (t < 3 ? {} : t < 5 ? { paused: true } : loads(5)(t)), { state: (t) => (t > 3.4 && t < 5 ? { ad: true } : {}) }), ['taken over', 5], 'nor one that an ad slot runs through');
  assert.deepEqual(lateSong(loads(99), { state: (t) => (t > 7 ? { id: 'c' } : {}) }), ['skipped again', 7]);
  assert.deepEqual(lateSong((t) => ({ currentTime: t > 6 ? 90 : 0 })), ['seeked', 7], 'moved while it loads: it stays where they put it');
});

// ── a song's start: the work around it, and what a mix leaves behind ──
const am = src('automix/automix.js');
const tone = (sec, rate, f) => Float32Array.from({ length: Math.round(sec * rate) }, (_, i) => 0.5 * Math.sin(2 * Math.PI * f * i / rate) + 0.2 * Math.sin(i * i / 9e5));
const audio = (chans, sampleRate) => ({ sampleRate, length: chans[0].length, numberOfChannels: chans.length, copyFromChannel: (x, c, at = 0) => x.set(chans[c].subarray(at, at + x.length)), copyToChannel: (x, c) => { chans[c] = x; }, chans });
test('The kick lock\'s side of the next song, made in slices, is the one made whole', async () => {
  const ctx = vm.createContext({ setTimeout });
  run(ctx, between(am, '  function lowBiquad(', '  function kickOnsets(') + between(am, '  function kickSource(', "  // The two songs' second at output second t") + ';this.whole = kickSource; this.sliced = kickSourceOf');
  for (const rate of [44100, 48000]) for (const chans of [[tone(10.3, rate, 60), tone(10.3, rate, 210)], [tone(3, rate, 90)]]) {
    let pauses = 0;
    const a = ctx.whole(chans, rate, 0, 0, 9.7), b = await ctx.sliced(audio(chans, rate), 9.7, async () => { pauses++; });
    assert.equal(b.data.length, a.data.length); assert.equal(b.rate, a.rate); assert.equal(b.origin, a.origin);
    assert.ok(a.data.every((v, i) => Math.abs(v - b.data[i]) < 1e-5));
    assert.equal(pauses, Math.ceil(Math.min(9.7, chans[0].length / rate) / 4));
  }
});
test('A plan is made once while nothing it is made from changes, and each tick again near its mix', () => {
  let made = 0, rev = 0, now = 0;
  const A = { planRev: () => rev, plan: (a) => ({ n: ++made, mixOutTrackTime: 180, rampSongSec: 5, split: a.split }) };
  const ctx = vm.createContext({ Date: { now: () => now } });
  run(ctx, between(xf, '  const PLAN_KEEP_MS', '  function planNow(') + ';this.planOf = planOf');
  const from = {}, base = { fromId: 'a', toId: 'b', from, to: {}, durationSec: 200, pos: 10, earliest: 15, pick: null, fadeSec: 6, speed: { out: 1, in: 1 }, split: false };
  const n = (over = {}) => ctx.planOf(A, { ...base, ...over }).n;
  assert.equal(n(), 1); assert.equal(n({ pos: 12, earliest: 17 }), 1);
  ctx.planOf(A, base).mixInTrackTime = 5;
  assert.equal(ctx.planOf(A, base).mixInTrackTime, undefined, 'what the mix changes on it is not kept');
  assert.equal(n({ pick: { preset: 'fade' } }), 2, 'edited'); assert.equal(n(), 3, 'and back');
  assert.equal(n({ to: {} }), 4, 'the next song analysed'); assert.equal(n(), 5);
  rev++; assert.equal(n(), 6, 'lyrics, a setting, a mix heard');
  assert.equal(n({ split: true }), 7); assert.equal(n(), 6, 'with and without split parts are kept side by side');
  assert.equal(n({ pos: 5, earliest: 10 }), 8, 'sought back');
  now = 10001; assert.equal(n(), 9, 'and every 10 s in any case');
  assert.equal(n({ pos: 160, earliest: 165 }), 10); assert.equal(n({ pos: 160, earliest: 165 }), 11, 'near the mix');
});
test('The next song is decoded once for the loop mix and the incoming deck, one song at a time', async () => {
  let decodes = 0, busy = 0, most = 0; const timers = [];
  const ctx = vm.createContext({ setTimeout: (f) => timers.push(f), clearTimeout: (n) => { if (n) timers[n - 1] = null; },
    window: { __viviAutomix: { audioBytes: async (id) => { if (id === 'gone') throw new Error('song not downloaded'); return id; } } },
    decodeAside: async (g, id) => { decodes++; most = Math.max(most, ++busy); await new Promise((r) => setImmediate(r)); busy--; return { id }; } });
  run(ctx, between(xf, '  const DECODED_KEEP_MS', '\n  // The loop decks, made once') + ';this.go = decodedSong');
  const g = { ctx: { sampleRate: 48000 } };
  const [a, b, b2] = await Promise.all([ctx.go(g, 'a'), ctx.go(g, 'b'), ctx.go(g, 'b')]);
  assert.equal(b, b2); assert.equal(a.id, 'a'); assert.equal(decodes, 2); assert.equal(most, 1);
  await ctx.go(g, 'b'); assert.equal(decodes, 2);
  timers.forEach((f) => f?.()); await ctx.go(g, 'b'); assert.equal(decodes, 3, 'let go of after a while');
  let late; ctx.window.__viviAutomix.audioBytes = ((was) => (id) => (id === 'slow' ? new Promise((r) => { late = r; }) : was(id)))(ctx.window.__viviAutomix.audioBytes);
  const slow = ctx.go(g, 'slow'); assert.equal((await ctx.go(g, 'd')).id, 'd', 'a slow download holds up no other song'); late('slow'); assert.equal((await slow).id, 'slow');
  await assert.rejects(ctx.go(g, 'gone')); await assert.rejects(ctx.go(g, 'gone'), 'a failed one is asked for again');
  assert.equal((await ctx.go(g, 'c')).id, 'c', 'and holds up no other');
});
test('A mix that ends, or is called off, leaves no jump in the sound as the next song starts', () => {
  const now = 50, sec = 0.03;
  // (chrome: its cancelAndHoldAtTime, which adds nothing at t on a value holding still)
  const param = (value, chrome) => ({ value, log: [], ...(chrome ? { cancelAndHoldAtTime() {} } : {}), cancelScheduledValues() {}, setValueAtTime(v, t) { this.log.push(['set', v, t]); }, linearRampToValueAtTime(v, t) { this.log.push(['ramp', v, t]); } });
  const go = (rampGate, chrome) => {
    const g = { ctx: { currentTime: now, sampleRate: 48000 }, gate: { gain: param(0, chrome) }, bassFilter: { gain: param(-18, chrome) }, highpass: { frequency: param(400, chrome) }, lowpass: { frequency: param(900, chrome) } };
    const L = { vol: { gain: param(0.4, chrome) }, src: { stop(t) { this.at = t; } }, sends: null };
    const ctx = vm.createContext({ fxBuses: new Map(), blendDeck: null, sdeck: null, setTimeout() {}, dropCopy() {} });
    run(ctx, between(xf, '  const hold = (param, t)', '  // A fade along `shape`') + between(xf, '  function resetPlayerFilters(', "  // The loop mix's decks fall silent") + ';this.cleanup = cleanup');
    ctx.cleanup(L, g, rampGate);
    return { g, L };
  };
  for (const [rampGate, chrome] of [[false, false], [true, false], [false, true], [true, true]]) {
    const { g, L } = go(rampGate, chrome);
    for (const [p, was, end] of [[g.gate.gain, 0, 1], [L.vol.gain, 0.4, 0], [g.bassFilter.gain, -18, 0], [g.highpass.frequency, 400, 0], [g.lowpass.frequency, 900, 24000]]) {
      assert.equal(p.log[0][1], was, 'from where it is');
      assert.ok(p.log.at(-1)[0] === 'ramp' && p.log.at(-1)[1] === end && p.log.at(-1)[2] >= now + sec);
    }
    assert.ok(L.src.at > L.vol.gain.log.at(-1)[2], 'the copy stops once it is silent');
  }
});
test('The mix\'s ceiling comes in over 5 ms on a song already above it, and holds it after that', () => {
  let P; run({ registerProcessor: (n, c) => { P = c; }, sampleRate: 48000, AudioWorkletProcessor: class { constructor() { this.port = { postMessage() {} }; } } }, src('automix/limiter-worklet.js'));
  const lim = new P(), out = [];
  for (let q = 0; q < 200; q++) {
    if (q === 100) lim.port.onmessage({ data: { engaged: true } });
    const x = Float32Array.from({ length: 128 }, (_, i) => 1.3 * Math.sin(2 * Math.PI * 120 * (q * 128 + i) / 48000)), o = [new Float32Array(128), new Float32Array(128)];
    lim.process([[x, x]], [o]); out.push(...o[0]);
  }
  const step = (a, b) => { let m = 0; for (let i = a + 1; i < b; i++) m = Math.max(m, Math.abs(out[i] - out[i - 1])); return m; };
  assert.ok(step(12700, 13200) < step(5000, 12000) * 1.15, 'no step where it comes in');
  assert.ok(Math.max(...out.slice(100 * 128).map(Math.abs)) <= 10 ** (-1 / 20) + 1e-6);
});
test('The Looping lane on the copy itself: going back to the loop\'s start is no step', () => {
  const rate = 48000, x = tone(3, rate, 97), buf = audio([x.slice()], rate);
  const ctx = vm.createContext({ AudioBuffer: class { constructor(o) { Object.assign(this, audio(Array.from({ length: o.numberOfChannels }, () => new Float32Array(o.length)), o.sampleRate)); } } });
  run(ctx, between(xf, '  const LOOP_JOIN_SEC', '  // Flat / open again') + ';this.join = joinedLoop');
  const out = ctx.join(buf, 1, 0.503).chans[0], a = rate, b = Math.round(1.503 * rate);
  assert.ok(buf.chans[0].every((v, i) => v === x[i]), 'the copy stays as it is');
  assert.ok(Math.abs(out[b - 1] - x[a - 1]) < 1e-6, 'the loop ends on what comes before its start');
  assert.ok(x.subarray(0, b - 240).every((v, i) => v === out[i]));
  assert.equal(ctx.join(buf, 2.9, 0.5), buf, 'a loop past the copy is left alone');
});
test('A drawn lane that ends away from rest goes back over 60 ms after the window, not in one step', () => {
  const param = () => ({ log: [], setValueAtTime(v, t) { this.log.push([v, +t.toFixed(3)]); }, linearRampToValueAtTime(v, t) { this.log.push([v, +t.toFixed(3), 'ramp']); } });
  const g = { ctx: { sampleRate: 48000, currentTime: 0 }, bassFilter: { gain: param() }, bassPeak: { gain: param() }, bassDip: { gain: param() }, midFilter: { gain: param() }, lowpass: { frequency: param() } };
  const ctx = vm.createContext({ g, live: {}, window: { __viviAutomix: { bassStages: (v) => [v, v / 2, 0] } }, curvesSec() {}, bassEvents: (e) => e, playEvents() {}, curveEvents: (pts) => pts, fxBus() {} });
  run(ctx, between(xf, '  function presetShape(', '    // the noise (§12 rule 3)') + '}\npresetShape(g, { curves: { in: { bassDb: [[0, 0], [1, -18]], midDb: [[0, -6], [1, 0]], lowpassHz: [[0, 20000], [1, 900]] }, out: {} } }, 10, 5, 9);');
  const at = 15.002, back = 15.062;
  assert.deepEqual(g.bassFilter.gain.log, [[-18, at], [0, back, 'ramp']]);
  assert.deepEqual(g.bassPeak.gain.log, [[-9, at], [0, back, 'ramp']]);
  assert.deepEqual(g.bassDip.gain.log, [[0, at]], 'at rest already: nothing to do');
  assert.deepEqual(g.midFilter.gain.log, [[0, at]]);
  assert.deepEqual(g.lowpass.frequency.log, [[900, at], [24000, back, 'ramp']]);
});
test('A deck hands its last song back in pieces before the next one is loaded (whole, it cost the playing song 15-30 ms)', async () => {
  // the shipped worklet's own dropBuffers and addBuffers
  const lib = src('vendor/signalsmith-stretch.js'), rate = 100;
  for (const pieces of [[], [400, 400, 400, 130], [400, 90, 100, 400, 60]]) {
    const drops = [];
    const w = vm.createContext({ sampleRate: rate });
    run(w, 'this.w = new (class { constructor() { this.audioBuffers = []; this.audioBuffersStart = this.audioBuffersEnd = 0; this.m = {' + between(lib, '\t\t\t\tdropBuffers: toSeconds => {', '\n\t\t\t};') + '}; } })();');
    for (const n of pieces) w.w.m.addBuffers([new Float32Array(n), new Float32Array(n)]);
    const ctx = vm.createContext({ LOAD_PIECE_SEC: 4, LOAD_PIECE_GAP_MS: 40, setTimeout: (f) => f() });
    run(ctx, 'this.empty = (class {' + between(xf, '    async empty() {', '    async loadNow(') + '}).prototype.empty;');
    await ctx.empty.call({ stretch: { dropBuffers: async (to) => { const r = w.w.m.dropBuffers(to); drops.push(r.transfer.length); return r.value; } } });
    assert.ok(drops.every((n) => n <= 6), 'never much at once: ' + drops);
    assert.equal(drops.reduce((a, b) => a + b, 0), pieces.length * 2);
    assert.equal(w.w.audioBuffers.length, 0); assert.equal(w.w.audioBuffersStart, 0); assert.equal(w.w.audioBuffersEnd, 0);
  }
});
test('The outgoing deck lets go of its song after a mix, called off or not; a load that follows waits for it', async () => {
  for (const [rampGate, cleared] of [[false, 1], [true, 1]]) {
    let n = 0; const later = [], param = { value: 0, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} };
    const ctx = vm.createContext({ fxBuses: new Map(), sdeck: null, live: null, blendBus: { disconnect() {} }, setTimeout: (f) => later.push(f), dropCopy() {}, blendDeck: { gain: { gain: param }, stop() {} }, letGo: () => n++ });
    run(ctx, between(xf, '  const hold = (param, t)', '  // A fade along `shape`') + between(xf, '  function resetPlayerFilters(', "  // The loop mix's decks fall silent") + ';this.cleanup = cleanup');
    ctx.cleanup({ deckRamp: true, vol: { gain: param }, src: { stop() {} } }, { ctx: { currentTime: 1, sampleRate: 48000 }, gate: { gain: param } }, rampGate);
    later.forEach((f) => f()); assert.equal(n, cleared);
  }
  const order = [], ctx = vm.createContext({ log() {} });
  run(ctx, 'this.D = class {' + between(xf, '    load(key, buffer, startSec, endSec) {', '    async loadNow(').replace(/async empty\(\) \{[\s\S]*$/, '') + '}');
  const d = Object.assign(new ctx.D(), { loadedKey: 'a', empty: async () => { await new Promise((r) => setImmediate(r)); order.push('empty'); }, loadNow: async () => { order.push('load'); } });
  d.clear(); assert.equal(d.loadedKey, ''); await d.load('b');
  assert.deepEqual(order, ['empty', 'load']);
  order.length = 0; d.loadNow = async (key) => { order.push('load'); d.loadedKey = key; };
  const loading = d.load('c'); d.clear(); await loading; await d.loading;
  assert.deepEqual([order, d.loadedKey], [['load'], 'c'], 'a song already being loaded stays');
});
test('Two changes of a deck close together are both heard: the later one leaves the earlier in place', () => {
  const lib = src('vendor/signalsmith-stretch.js');
  const w = vm.createContext({ currentTime: 0 });
  run(w, 'this.w = new (class { constructor() { this.timeMap = [{ active: false, input: 0, output: 0, rate: 1 }]; this.port = { postMessage() {} }; this.m = {' + between(lib, '\t\t\t\tschedule: (objIn, adjustPrevious) => {', '\n\t\t\t\tdropBuffers: toSeconds => {') + '}; } })();');
  const { m } = w.w, map = () => w.w.timeMap.map((x) => [x.output, x.input, x.active]);
  m.schedule({ output: 1, input: 10, rate: 1, active: true });
  m.schedule({ output: 1.05, input: 20, rate: 1, active: true });
  assert.deepEqual(JSON.parse(JSON.stringify(map().slice(-2))), [[1, 10, true], [1.05, 20, true]]);
  m.schedule({ output: 1.02, input: 30, rate: 1, active: true });   // one put before another takes its place, as before
  assert.deepEqual(JSON.parse(JSON.stringify(map().slice(-2))), [[1, 10, true], [1.02, 30, true]]);
  w.currentTime = 0.5;
  m.schedule({ active: false });   // a stop drops everything ahead
  assert.ok(map().every((x) => x[0] <= 0.5) && map().at(-1)[2] === false);
});
test("Drawn drums are handed over at once with their time, come in partway when late, end with their part, and never play twice", () => {
  const log = [], ctx = vm.createContext({ AudioBufferSourceNode: class { constructor(c, o) { this.o = o; } connect() {} disconnect() {} start(...a) { log.push(['start', ...a.map((x) => Math.round(x * 1000) / 1000)]); } stop() { log.push(['stop']); } } });
  run(ctx, 'this.D = class {' + between(xf, '    schedule(changes) {', '    // Stops now, forgets everything queued') + '}; const POST_AHEAD_SEC = 0.25, DISPATCH_MS = 20, setInterval = () => 1, clearInterval = () => {};');
  const d = Object.assign(new ctx.D(), { ctx: { currentTime: 1 }, low: {}, pending: [], timer: null, regionStart: 0, stretch: { schedule() {} } }), c = (o) => ({ output: 10, sec: 4, drums: { duration: 6 }, ...o });
  d.schedule([c(), { output: 12, input: 3, rate: 1, active: true }]);   // 9 s ahead
  assert.equal(d.pending.length, 1);
  d.ctx.currentTime = 10.4;
  d.schedule([c()]);
  d.ctx.currentTime = 14.5;
  d.schedule([c()]);   // over already
  assert.deepEqual(log, [['start', 10, 0, 4], ['stop'], ['start', 10.5, 0.5, 3.5]]);
  // a mix called off while its drums still wait: the deck's stop takes them back
  assert.match(between(xf, '    // Stops now, forgets everything queued', '\n    }'), /this\.drums\?\.stop\(\)/);
});
