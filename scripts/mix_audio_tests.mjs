// The audio a mix reads (crossfade.js, buffer-deck.js): the same samples and the same places found, whichever
// way they are read. The functions are cut from the source and run alone.
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const src = (p) => readFileSync(new URL('../src/' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const xf = src('automix/crossfade.js');
const between = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i); assert.ok(i >= 0 && j > i, 'not found: ' + a); return s.slice(i, j); };
const line = (a) => between(xf, a, '\n') + '\n';
const rand = (seed) => () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const noise = (n, seed) => { const r = rand(seed); return Float32Array.from({ length: n }, () => r() * 2 - 1); };

class Buf {
  constructor(chans, sampleRate = 48000) { Object.assign(this, { chans, sampleRate, numberOfChannels: chans.length, length: chans[0].length, duration: chans[0].length / sampleRate }); }
  copyFromChannel(x, c, from = 0) { x.set(this.chans[c].subarray(from, from + x.length)); }
  copyToChannel(x, c) { this.chans[c].set(x); }
  getChannelData(c) { return this.chans[c]; }
}
const newBuf = (n, len, rate) => new Buf(Array.from({ length: n }, () => new Float32Array(len)), rate);

test('the wide alignment search answers exactly as a plain search of every place', () => {
  const { scan } = new Function(between(xf, '  function scan(tmpl', '  // Coarse (÷16)') + 'return { scan };')();
  // every place worked out (scan's own averages and formula, no shortcut)
  const plain = (t, buf, lo, hi, D) => {
    const n = Math.floor(t.length / D), m = Math.floor((hi - lo) / D) + 1, a = new Float32Array(n), b = new Float32Array(m + n);
    let ea = 0;
    for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < D; k++) s += t[i * D + k]; a[i] = s; ea += s * s; }
    for (let i = 0; i < b.length; i++) { let s = 0; for (let k = 0; k < D; k++) s += buf[lo + i * D + k] || 0; b[i] = s; }
    const pre = new Float64Array(b.length + 1);
    for (let i = 0; i < b.length; i++) pre[i + 1] = pre[i] + b[i] * b[i];
    let at = 0, best = -2;
    for (let j = 0; j < m; j++) {
      let dot = 0;
      for (let i = 0; i < n; i++) dot += a[i] * b[j + i];
      const c = dot / Math.sqrt(ea * (pre[j + n] - pre[j]) + 1e-12);
      if (c > best) { best = c; at = j; }
    }
    return { index: lo + at * D, score: best };
  };
  const len = 48000 * 6, L = 12000;
  const beats = Float32Array.from({ length: len }, (_, i) => Math.exp(-(i % 24000) / 3000) * Math.sin(i * 0.02 * (1 + Math.floor(i / 24000) % 3)));
  const loop = noise(len, 3); for (let i = 60000; i < len; i++) loop[i] = loop[i - 60000];   // the same again and again: ties
  const gaps = noise(len, 4); gaps.fill(0, 50000, 130000); for (let i = 180000; i < 220000; i++) gaps[i] *= 1e-7;
  for (const [name, song] of Object.entries({ noise: noise(len, 1), beats, loop, gaps, silence: new Float32Array(len) })) {
    for (const at of [0, 65432, 190001, len - L]) for (const heard of [0, 0.5]) {
      const off = noise(L, 9), tmpl = song.slice(at, at + L).map((v, i) => v + heard * off[i]);
      assert.deepEqual(scan(tmpl, song, 0, len - L, 16), plain(tmpl, song, 0, len - L, 16), `${name} at ${at}`);
    }
  }
});

test('the outro copy: its mono mix is the two channels\' mean, read from the audio buffer and not from the message', () => {
  const run = (channels) => {
    const ctx = vm.createContext({ Float32Array, plan: null, planSeq: 0, readyRec: () => null, sdeck: null, st: null });
    vm.runInContext(line('  const ownChannel =') + between(xf, '  function setPlan(g, d) {', '  function amxGiveUp('), ctx);
    // (the message's arrays may be copied as a whole, never read sample by sample)
    const whole = channels.map((c) => new Proxy(c, { get: (t, k) => { assert.ok(typeof k === 'symbol' || !/^\d+$/.test(k), 'read sample by sample'); const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } }));
    ctx.g = { ctx: { createBuffer: (n, len, rate) => { const b = newBuf(n, len, rate); b.copyToChannel = (x, c) => b.chans[c].set(channels[whole.indexOf(x)]); return b; } } };
    ctx.d = { id: 'a', channels: whole, sampleRate: 48000, start: 3 };
    return vm.runInContext('setPlan(g, d); plan', ctx);
  };
  const l = noise(5000, 1), r = noise(5000, 2);
  assert.deepEqual(run([l, r]).mono, l.map((v, i) => (v + r[i]) * 0.5));
  assert.deepEqual(run([l]).mono, l);
});

test('a piece of a channel equals the slice, short at the end, and an addon\'s stand-in gives its own', () => {
  const pieceOf = new Function(between(xf, '  const pieceOf =', '  const monoOf =') + 'return pieceOf;')();
  const x = noise(1000, 5), b = new Buf([x]);
  for (const [from, to] of [[0, 400], [800, 1200], [1000, 1000], [0, 1000]]) assert.deepEqual(pieceOf(b, 0, from, to), x.slice(from, to));
  assert.deepEqual(pieceOf({ length: 1000, getChannelData: () => ({ slice: (p, q) => x.slice(p, q) }) }, 0, 10, 20), x.slice(10, 20));
});

test('an addon copy that comes after the loop mix was loaded is put on its deck, once; the playing song\'s not after its tail was cut', async () => {
  const loads = [];
  const deckOf = (n) => ({ load: async (id, view, a, b) => { loads.push([n, id, view.getChannelData(0).slice(0, 4).length, a, b]); } });
  const rec = (seed) => ({ buf: new Buf([noise(4000, seed), noise(4000, seed + 1)]), off: 0, k: 1 });
  const recs = {};
  const ctx = vm.createContext({ Float32Array, Math, window: { __viviAddonsPage: { isOn: () => true } }, readyRec: (id) => recs[id] || null, sdeck: null, live: null, st: { id: 'a' }, loopPrep: null,
    deckLoads: Promise.resolve(), loopDecks: [deckOf('out'), deckOf('in')], addonEvent() {}, log() {} });
  vm.runInContext(between(xf, '  function addonSamples(', '  // FIND, OPEN') + between(xf, '  const pieceOf =', '  const monoOf =') + between(xf, '  const shapeOf =', '  async function prepareLoopMix(') +
    'const shape = { sampleRate: 48000, length: 4000, duration: 4000 / 48000, numberOfChannels: 2 }; const make = (me) => { loopPrep = me; me.reload = loopReload(me, "a", "b", shape, shape, [1, 2], [0, 1], 1000); return me; };', ctx);
  const make = (me) => { ctx.me = me; return vm.runInContext('make(me)', ctx); };
  const settled = () => vm.runInContext('deckLoads', ctx);
  let me = make({ tail: { start: 1 } });
  me.reload(); await settled();
  assert.deepEqual(loads, [], 'no copy yet');
  recs.b = rec(1);
  me.reload(); me.reload(); await settled();
  assert.deepEqual(loads.splice(0), [['in', 'b', 4, 0, 1]]);
  recs.a = rec(3);
  me.reload(); await settled();
  assert.deepEqual(loads, [], 'the playing song\'s copy only while its addon deck plays');
  ctx.sdeck = { addon: true, addonId: 'a' };
  me.reload(); await settled();
  assert.deepEqual(loads.splice(0), [['out', 'a', 4, 1, 2]]);
  assert.equal(me.tail.start, 1);
  assert.deepEqual([...me.tail.channels[1]], [...recs.a.buf.chans[1].slice(1000)]);
  me = make({ tail: {}, tailCut: true, inAddon: true });
  me.reload(); await settled();
  assert.deepEqual(loads, []);
});

test('addon copies refused one after another: YouTube\'s audio is decoded once, and the file\'s size is kept past its decode', async () => {
  const decoded = [];
  let row = 0;
  class OfflineAudioContext {
    constructor(ch, len, rate) { this.rate = rate; }
    async decodeAudioData(bytes) { decoded.push([new Uint8Array(bytes)[0], this.rate]); structuredClone(bytes, { transfer: [bytes] }); return newBuf(2, 1000, this.rate); }
  }
  const s = { state: 'ready', addon: { name: 'x', host: 'x' }, stream: {} };
  const ctx = vm.createContext({ OfflineAudioContext, Float32Array, Uint8Array, ArrayBuffer, performance, setTimeout, Math, log() {}, prepared: new Map(), upgrading: new Map(), sdeck: null, st: { id: 'a' }, adeck: null, live: null, keptLeft: () => false,
    window: { __viviOffsetFit: { FIT_RATE: 22050, sourceGainDb: () => ({ gainDb: 0 }) },
      __viviAutomix: { audioBytes: async () => new Uint8Array([9]).buffer, addonWork: async () => (row < 3 ? { fit: { none: 'another song' } } : { fit: { offsetSec: 0, score: 1, checkScore: 1, checkSec: 0 }, ytLufs: -14, addonLufs: -14 }) } } });
  vm.runInContext(between(xf, '  function flacFormat(', '  // an addon\'s audio on the song\'s own timeline') + between(xf, '  const retryable =', '  async function startAddonDeck('), ctx);
  ctx.AP = { openFor: async () => s, fetchFor: async () => ({ bytes: new Uint8Array(30 + ++row).fill(row).buffer }), nextFor: async () => s, note() {}, refuseFor() {} };
  const r = await vm.runInContext('prepareAddon({ ctx: { sampleRate: 48000 } }, "a", AP, 200)', ctx);
  assert.equal(r.rec?.passedOver, 2);
  assert.equal(r.rec.fileBytes, 33);
  assert.deepEqual(decoded, [[9, 22050], [1, 22050], [2, 22050], [3, 22050], [3, 48000]]);
});

test('Effects are made before the hand-over only for a mix that has them', () => {
  const made = [];
  const ctx = vm.createContext({ fxBus: () => made.push('bus'), noiseBuffer: () => made.push('noise') });
  vm.runInContext(between(xf, '  function warmFx(', '  const gainCurves ='), ctx);
  const warm = (m) => { made.length = 0; ctx.m = m; vm.runInContext('warmFx({ ctx: {} }, m)', ctx); return made.join(); };
  const pts = [[0, 0], [1, 1]];
  assert.equal(warm(null), '');
  assert.equal(warm({ curves: { out: { echoSend: pts }, in: {} } }), '', 'a plain blend');
  assert.equal(warm({ preset: 'x', curves: { out: {}, in: { reverbSend: [] } } }), '');
  assert.equal(warm({ preset: 'x', curves: { out: {}, in: { reverbSend: pts } } }), 'bus');
  assert.equal(warm({ tools: { fx: true }, curves: { out: { echoSend: pts }, in: {} } }), 'bus');
  assert.equal(warm({ preset: 'x', curves: { out: { noise: [[0, 0]] }, in: { noise: pts } } }), 'noise');
});

test('the addon deck finds its place in a file wherever the player is, and answers when it was closed meanwhile', async () => {
  const sr = 8000, L = sr / 4, file = new Buf([noise(sr * 20, 11), noise(sr * 20, 12)], sr);
  const ctx = vm.createContext({ window: {}, console: { log() {} }, Float32Array, Math, setTimeout, clearInterval() {}, GainNode: class { constructor() { this.gain = {}; } connect(n) { return n; } } });
  vm.runInContext(src('addons/buffer-deck.js'), ctx);
  const BD = ctx.window.__viviBufferDeck, mono = BD.monoSpan(file, 0, file.length);
  const deck = () => { const d = BD.create({ currentTime: 5, sampleRate: sr }, {}); d.load(file, 0); d.state = 'following'; return d; };
  // the tap heard the file at sample `at`; the player's time is `late` samples off that
  const find = async (d, at, late) => {
    const n = L + Math.round(0.05 * sr), chans = file.chans.map((c) => { const x = new Float32Array(n); x.set(c.subarray(at, at + L), n - L); return x; });
    d.tp = { grab: async () => ({ chans, end: 5 * sr, filled: n }) };
    return d.findAnchor({ pos: (at + L + late) / sr });
  };
  for (const at of [0, 700, sr * 9 + 3, sr * 20 - L]) {
    const want = BD.locate(mono, mono.slice(at, at + L), at, Math.round(0.35 * sr));
    const a = await find(deck(), at, 0);
    assert.deepEqual([a.by, Math.round(a.at * sr) - L, a.score], ['tap', at, want.score], `at ${at}`);
  }
  assert.equal((await find(deck(), 700, -4000)).missed, true, 'before the file: no match');
  assert.equal((await find(deck(), sr * 20 - L, 20000)).missed, true, 'past its end');
  const gone = deck();
  gone.buf = null;
  assert.equal((await find(gone, 700, 0)).by, 'time');
});

// ── what is let go after a mix, and work done in slices ──
const turn = () => new Promise((r) => setImmediate(r));
// a deck as the engine has it: its own load, clear and chain, the worklet's work replaced by a wait
function decksIn(ctx, events) {
  vm.runInContext('this.Deck = class {' + between(xf, '    load(key, buffer, startSec, endSec) {', '    // Takes the last song out of the worklet') + '}', ctx);
  return (name, loadedKey = '') => Object.assign(new ctx.Deck(), {
    name, loadedKey, ctx, tape: null, held: loadedKey, stop() {},
    async empty() { events.push(name + ' empties'); await turn(); this.held = ''; events.push(name + ' empty'); },
    async loadNow(key) { this.loadedKey = ''; await turn(); this.held = this.loadedKey = key; events.push(name + ' has ' + key); },
  });
}
const LET_GO = between(xf, '  const lettingGo =', '  // Prepares the loop mix: picks');
const settle = async () => { for (let i = 0; i < 40; i++) await turn(); };

test('decks let their songs go one after another; a song loaded before its turn stays', async () => {
  const events = [], ctx = vm.createContext({ WeakMap, LOAD_PIECE_GAP_MS: 0, setTimeout: (f) => f(), log() {} }), deck = decksIn(ctx, events);
  vm.runInContext(LET_GO + 'this.letGo = letGo;', ctx);
  const a = deck('a', 'x'), b = deck('b', 'y'), c = deck('c', 'z');
  ctx.letGo([a, b, c]);
  assert.deepEqual([a, b, c].map((d) => d.loadedKey), ['', '', ''], 'none counts as loaded from now on');
  const loading = c.load('new');
  await loading; await settle();
  assert.deepEqual(events.filter((e) => /empt/.test(e)), ['a empties', 'a empty', 'b empties', 'b empty']);
  assert.equal(c.held, 'new'); assert.equal(c.loadedKey, 'new');
});

test('after a loop mix or a blend its decks are emptied and prepared again next time; another pair\'s song stays', async () => {
  const run = async (L, over = {}) => {
    const events = [], ctx = vm.createContext({ WeakMap, LOAD_PIECE_GAP_MS: 0, setTimeout: (f) => f(), log() {}, window: {}, live: L, graph: () => ({}), stopLoopDecks() {}, stopInDeck() {}, cleanup() {}, dropPlan() {},
      loopPrep: { key: 'A>B', state: 'ready' }, inPrep: { key: 'B', state: 'ready' }, reqId: '', failedId: '', tries: 0 });
    const deck = decksIn(ctx, events);
    Object.assign(ctx, { loopDecks: [deck('out', 'A'), deck('in', 'B')], inDeck: deck('blend', 'B') }, over.with?.(deck));
    vm.runInContext(LET_GO + between(xf, 'function finishLive()', 'function abortLive(') + '\nfinishLive();', ctx);
    await settle();
    return { held: [...ctx.loopDecks, ctx.inDeck].map((d) => d.held), loop: ctx.loopPrep.state, blend: ctx.inPrep.state };
  };
  assert.deepEqual(await run({ oldId: 'A', mix: { style: 'loop', nextId: 'B' } }), { held: ['', '', 'B'], loop: 'idle', blend: 'ready' });
  assert.deepEqual(await run({ oldId: 'A', inDeck: true, mix: { style: 'blend', nextId: 'B' } }), { held: ['A', 'B', ''], loop: 'ready', blend: 'idle' });
  assert.deepEqual(await run({ oldId: 'A', mix: { style: 'loop', nextId: 'B' } }, { with: (deck) => ({ loopDecks: [deck('out', 'B'), deck('in', 'C')], loopPrep: { key: 'B>C', state: 'ready' } }) }),
    { held: ['B', 'C', 'B'], loop: 'ready', blend: 'ready' });
  assert.deepEqual(await run({ oldId: 'A' }), { held: ['A', 'B', 'B'], loop: 'ready', blend: 'ready' }, 'a plain crossfade');
});

test('a pair without a loop mix empties the loop decks, never during a mix or while one fades out', async () => {
  const run = async (state) => {
    const events = [], timers = [], ctx = vm.createContext({ WeakMap, LOAD_PIECE_GAP_MS: 0, setTimeout: (f) => f(), log() {}, live: null, deckLoads: Promise.resolve(), lastLiveAt: -1e9, loopPrep: { state: 'none' }, now: 5000,
      setTimeout: (f, ms) => { if (ms === 1000) timers.push(f); else f(); }, performance: { now: () => ctx.now }, ...state });
    const deck = decksIn(ctx, events);
    ctx.loopDecks = [deck('out', 'A'), deck('in', 'B')];
    vm.runInContext(LET_GO + between(xf, '  function sweepLoopDecks()', '  async function prepareLoopMix(') + 'sweepLoopDecks();', ctx);
    const held = () => ctx.loopDecks.map((d) => d.held).join('');
    const tick = async () => { timers.splice(0).forEach((f) => f()); await settle(); return held(); };
    return { ctx, tick, timers };
  };
  const plain = await run({}); assert.equal(await plain.tick(), ''); assert.equal(plain.timers.length, 0);
  for (const state of ['ready', 'loading', 'idle']) { const r = await run({ loopPrep: { state } }); assert.equal(await r.tick(), 'AB', state); assert.equal(r.timers.length, 0); }
  const busy = await run({ live: {} });
  assert.equal(await busy.tick(), 'AB'); assert.equal(busy.timers.length, 1);
  Object.assign(busy.ctx, { live: null, lastLiveAt: 4900 }); assert.equal(await busy.tick(), 'AB', 'just after a mix');
  busy.ctx.now = 6000; assert.equal(await busy.tick(), '');
});

test('the long sort gives the page a turn between slices and answers the same', async () => {
  let pauses = 0, now = 0;
  const ctx = vm.createContext({ Promise, Date: { now: () => now }, MessageChannel: class { constructor() { this.port1 = { close() {} }; this.port2 = { postMessage: () => { pauses++; setImmediate(() => this.port1.onmessage()); } }; } } });
  vm.runInContext(between(xf, '  const BM_SLICE_MS', '  // rule 9.2: draw, pick') + 'this.bmSort = bmSort;', ctx);
  assert.equal(await ctx.bmSort((function* () { for (let i = 0; i < 10; i++) { now += 5; yield; } return 'order'; })()), 'order');
  assert.equal(pauses, 3);
  await assert.rejects(ctx.bmSort((function* () { yield; throw new Error('broken'); })()), /broken/);
});

test('the overview takes a plan made anew with the same fields as the same plan', () => {
  const samePlan = new Function(between(xf, '  function samePlan(', '  function overviewSnapshot() {') + 'return samePlan;')();
  const curves = {}, p = { style: 'blend', curves, score: NaN, shape: undefined };
  assert.ok(samePlan(p, { ...p }));
  for (const other of [{ ...p, curves: {} }, { ...p, style: 'loop' }, { ...p, nextId: 'b' }, { style: 'blend', curves, score: NaN, tools: undefined }, null]) assert.ok(!samePlan(p, other));
  assert.ok(!samePlan(null, p));
});

test('a better copy found for a song that was left is forgotten; the playing song\'s stays', () => {
  const ctx = vm.createContext({ testRecording: false, prepared: new Map(), upgrading: new Map([['old', {}], ['playing', {}]]), st: { id: 'playing' }, adeck: null, live: null, keptLeft: () => false });
  vm.runInContext(between(xf, '  function pruneAddons(', '  let pausedSince') + 'pruneAddons();', ctx);
  assert.deepEqual([...ctx.upgrading.keys()], ['playing']);
});

test('an addon deck that fails at a take-over leaves the song free to be tried again', async () => {
  for (const later of [false, true]) {
    const ctx = vm.createContext({ log() {}, window: { __viviAddonsPage: { isOn: () => true }, __viviBufferDeck: {} }, readyRec: () => ({ buf: { sampleRate: 48000 } }), speedOf: () => 1, off1: () => false,
      userStreamDeck: false, sdeck: null, adeck: null, streamDeckBack() {}, playAddon: async () => { if (later) ctx.adeck = { id: 'other' }; throw new Error('no node'); } });
    vm.runInContext(between(xf, '  async function startStreamDeck(', '  // the stream deck stops') + 'this.start = startStreamDeck;', ctx);
    await ctx.start({ ctx: { sampleRate: 48000 }, bassFilter: {} }, {}, 'b', 1, 1, {}, 0);
    assert.equal(ctx.adeck?.id, later ? 'other' : undefined);
  }
});

test('the stream deck lives through a pause before it had begun; a real refusal hands back', async () => {
  const make = () => {
    let now = 0; const els = [];
    class Audio { constructor() { Object.assign(this, { paused: true, currentTime: 0, readyState: 4, duration: 200, plays: 0, answer: null }); els.push(this); } addEventListener() {} pause() { this.paused = true; }
      play() { this.plays++; if (this.answer) return Promise.reject(Object.assign(new Error('x'), { name: this.answer })); this.paused = false; return Promise.resolve(); } }
    const param = () => ({ value: 0, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {} }), node = { connect: (x) => x };
    const window = {}, back = [];
    vm.runInNewContext(src('plus/stream-deck.js'), { window, Audio, console: { log() {} }, performance: { now: () => now }, setInterval: () => 1, clearInterval() {}, setTimeout() {},
      GainNode: class { constructor() { this.gain = param(); } connect(x) { return x; } } });
    const d = window.__viviStreamDeck.create({ currentTime: 0, createMediaElementSource: () => node }, node), el = els[0], c = { pos: 10, playing: true };
    return { d, el, c, back, after: (ms) => { now += ms; }, follow: () => d.follow({ clock: () => ({ ...c }), level: () => 1, gate: param(), takeAt: 1e9, onHandback: (why) => back.push(why) }) };
  };
  const a = make(); a.el.answer = 'AbortError'; a.follow(); await turn();
  assert.equal(a.d.state, 'following');
  a.el.answer = null; a.d.tick(); await turn();
  assert.equal(a.el.paused, false); assert.equal(a.d.state, 'following'); assert.equal(a.d.aborts, 0);
  const refused = make(); refused.el.answer = 'NotAllowedError'; refused.follow(); await turn();
  assert.equal(refused.back.length, 1);
  const never = make(); never.el.answer = 'AbortError'; never.follow();
  for (let i = 0; i < 25; i++) { never.d.tick(); await turn(); }
  assert.equal(never.back.length, 1, 'broken off for good: the sound goes back');
  const paused = make(); paused.follow(); paused.c.playing = false; paused.d.tick();
  paused.after(10000); paused.d.tick(); paused.c.playing = true; paused.d.tick();
  paused.el.readyState = 1; paused.after(100); paused.d.tick();
  assert.equal(paused.back.length, 0, 'the wait counts playing time only');
  paused.after(9000); paused.d.tick(); assert.equal(paused.back.length, 1);
});

test('a closed player\'s audio is let go when the next one starts', () => {
  const page = src('automix/crossfade-page.js');
  const { MS, sinks } = new Function('class MediaSource { constructor() { this.readyState = "open"; } addSourceBuffer() { return {}; } } const sinks = [], MAX_SINKS = 4;' +
    between(page, '  const nativeAdd =', '  const nativeAppend =') + 'return { MS: MediaSource, sinks };')();
  const add = () => { const m = new MS(); m.addSourceBuffer('audio/webm'); Object.assign(sinks.at(-1), { parts: [1], bytes: 9 }); return m; };
  const first = add(); add(); first.readyState = 'closed'; add();
  assert.deepEqual(sinks.map((s) => [s.parts.length, s.bytes]), [[0, 0], [1, 9], [1, 9]]);
});

test('the take-over by ear is not fooled by a long bass note', async () => {
  // a 46 Hz bass note over quiet highs; the player's bass swells a cycle (1038 samples) early, and the deck's highs are a little changed
  const sr = 48000, n = sr * 2, smooth = (x) => x.map((_, i) => { let v = 0; for (let k = 0; k < 8; k++) v += x[i - k] || 0; return v / 3; });
  const highs = smooth(noise(n, 21)), other = smooth(noise(n, 22)), ahead = 471;   // 9.8 ms
  const bass = (i) => 0.6 * (1 + 0.3 * Math.sin(i / 1500)) * Math.sin(2 * Math.PI * 46.25 * i / sr);
  const player = Float32Array.from({ length: n }, (_, i) => bass(i + 1038) + 0.03 * highs[i]);
  const heard = Float32Array.from({ length: n }, (_, i) => bass(i) + 0.03 * highs[i] + 0.02 * other[i]);
  const run = (code) => {
    const grab = (x, end) => ({ grab: async (k) => ({ chans: [x.slice(end - k, end), x.slice(end - k, end)], end }) });
    const yt = grab(player, 60000 + ahead), dk = grab(heard, 60000 + 7200);
    yt.grab = ((g) => async (k) => ({ ...(await g(k)), end: 60000 }))(yt.grab);   // its sound runs `ahead` of the deck's
    return new Function('window', 'ears', 'setTimeout', 'const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);' + line('  const EAR_SEC =') + line('  const EAR_MIN =') + between(xf, '  const monoOfChans =', '  // Brings the incoming deck').replace('earOn(g.ctx, g.source)', 'ears.yt').replace('earOn(g.ctx, node)', 'ears.dk') + code + 'return earError({ ctx: { sampleRate: 48000 } }, null, 1);')(
      { __viviBufferDeck: {} }, { yt, dk }, (f) => f());
  };
  const off = (m) => Math.abs(m.err * sr - ahead);
  assert.ok(off(await run('')) <= 2, 'the real place');
  const full = await run('earHighs = (x) => x;');
  assert.ok(off(full) > 200 && full.score > 0.9, 'at full range the bass wins, elsewhere');
});
