// The Automix overview (automix-overview.js) on a small stand-in for the page: closing, what a frame writes,
// when the waveforms are drawn, and a rough waveform's replacement.
//   node --test scripts/overview_tests.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (p) => fs.readFileSync(new URL('../src/' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// ── the page: just enough elements, each write that a MutationObserver would report counted ──
function page() {
  const log = [], canvases = [];
  class El {
    constructor(tag) { Object.assign(this, { tagName: tag.toUpperCase(), attrs: new Map(), kids: [], on: {}, parentElement: null, text: '', _v: '' }); if (tag === 'canvas') { canvases.push(this); this.ops = []; this.w = 300; this.h = 150; }
      const store = {}, say = (k) => log.push(`${tag}.${k}`);
      this.style = new Proxy(store, { get: (o, k) => o[k] ?? '', set: (o, k, v) => { o[k] = String(v); say('style.' + k); return true; } });
      this.dataset = new Proxy({}, { set: (o, k, v) => { o[k] = String(v); say('data-' + k); return true; } });
      const cls = new Set(); this.cls = cls;
      this.classList = { add: (c) => { cls.add(c); say('class'); }, remove: (c) => { cls.delete(c); say('class'); }, toggle: (c, f) => { if (cls.has(c) !== !!f) { f ? cls.add(c) : cls.delete(c); say('class'); } } }; }
    set className(v) { this.cls.clear(); for (const c of v.split(' ')) this.cls.add(c); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); log.push(`${this.tagName}[${k}]`); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(t, f) { (this.on[t] ||= []).push(f); }
    append(...n) { for (const k of n) { this.kids.push(k); if (k instanceof El) k.parentElement = this; } log.push('append'); }
    replaceChildren(...n) { if (this.kids.length || n.length) log.push('replace'); this.kids = n; }
    remove() { const p = this.parentElement; if (p) p.kids = p.kids.filter((k) => k !== this); this.parentElement = null; }
    get isConnected() { let e = this; while (e.parentElement) e = e.parentElement; return e === body; }
    get textContent() { return this.text + this.kids.map((k) => k.textContent).join(''); }
    set textContent(v) { if (this.textContent || v) log.push(`${this.tagName}.text`); this.kids = []; this.text = String(v); }
    get options() { return this.kids; }
    get value() { return this.tagName === 'SELECT' ? (this.kids.some((o) => o._v === this._v) ? this._v : '') : this._v; }
    set value(v) { this._v = String(v); }
    getBoundingClientRect() { return { left: 0, top: 0, width: 720, height: 220 }; }
    get clientWidth() { return 720; } get clientHeight() { return 220; }
    get width() { return this.w; } set width(v) { this.w = v; if (this.ops) this.ops = ['size']; }
    get height() { return this.h; } set height(v) { this.h = v; if (this.ops) this.ops = ['size']; }
    getContext() {
      const cv = this;
      return this.g ||= new Proxy({}, { get: (o, k) => (...a) => { if (k === 'clearRect') cv.ops = []; cv.ops.push(k + '(' + a.map((x) => (typeof x === 'number' ? Math.round(x * 1e6) / 1e6 : 'layer')).join() + ')'); }, set: (o, k, v) => { cv.ops.push(`${k}=${v}`); return true; } });
    }
    setPointerCapture() {} releasePointerCapture() {}
    fire(type, e = {}) { for (const f of this.on[type] || []) f({ target: this, button: 0, buttons: 1, detail: 1, pointerId: 1, preventDefault() {}, stopPropagation() {}, ...e }); }
    find(f) { for (const k of this.kids) { if (!(k instanceof El)) continue; if (f(k)) return k; const r = k.find(f); if (r) return r; } return null; }
  }
  for (const k of ['hidden', 'disabled', 'title', 'type']) {
    Object.defineProperty(El.prototype, k, { get() { return this['$' + k] ?? (k === 'hidden' || k === 'disabled' ? false : ''); },
      // (a boolean attribute taken off where there is none reports nothing)
      set(v) { if (v !== false || this['$' + k]) log.push(`${this.tagName}.${k}`); this['$' + k] = v; } });
  }
  const body = new El('body');
  const document = { body, activeElement: null, on: {}, addEventListener() {}, removeEventListener() {}, querySelector: () => null,
    getElementById: (id) => body.find((e) => e.id === id), createElement: (t) => new El(t), createElementNS: (_, t) => new El(t), createTextNode: (t) => { const e = new El('#text'); e.text = t; return e; } };
  return { document, body, log, canvases };
}

const song = (bpm, d) => ({ bpm, beatIntervalSec: 60 / bpm, firstDownbeatSec: 0.4, gridConfidence: 1, durationSec: d, energyCurve: Array.from({ length: 40 }, (_, i) => 0.3 + 0.7 * ((i * 7) % 10) / 10), energy: 0.6, introEndSec: 0, outroStartSec: d - 20 });
const ID = ['aaaaaaaaaaa', 'bbbbbbbbbbb'], songs = { [ID[0]]: song(120, 240), [ID[1]]: song(121, 200) };
const wave = (sec = 10) => ({ sampleRate: 22050, numberOfChannels: 1, length: 22050 * sec, copyFromChannel(x, _, at) { for (let i = 0; i < x.length; i++) { const s = (at + i) / 3509; x[i] = Math.sin(s * 100) + Math.sin(s * 1000) / 2 + Math.sin(s * 6000) / 4; } } });
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };

function overview({ bytes = async () => new ArrayBuffer(8), decode = async () => wave() } = {}) {
  const p = page(), timers = [], clock = { now: 1000 }, sets = { bm: new Set(), aq: new Set() };
  const base = { console, performance: { now: () => clock.now }, chrome: { runtime: { getURL: (x) => 'x://t/' + x }, storage: { local: { get: (d, cb) => cb?.({ ...d }), set() {} }, onChanged: { addListener() {} } } }, URL, structuredClone };
  const wa = { addEventListener() {} };
  vm.runInContext(read('automix/automix.js'), vm.createContext({ ...base, setTimeout, clearTimeout, window: wa, document: {} }));
  const asks = [], A = { ...wa.__viviAutomix, get: (id) => songs[id] || null, isEnabled: () => true, meta: async (id) => ({ song: id, artist: 'X' }), progressOf: () => ({ status: 'done' }),
    audioBytes: (id) => { asks.push(id); return bytes(id, asks.length); } };
  const curves = read('automix/crossfade.js');
  const at = curves.indexOf('  function curveAt('), curveAt = vm.runInNewContext(curves.slice(at, curves.indexOf('\n  }\n', at) + 5) + ';curveAt');
  const plan = (pick = null) => A.plan({ fromId: ID[0], toId: ID[1], from: songs[ID[0]], to: songs[ID[1]], durationSec: 240, pos: 20, earliest: 25, ...(pick ? { pick } : {}) });
  const shape = (mix) => ({ fromId: ID[0], toId: ID[1], pairKey: ID.join('>'), mix, x: null, D: mix.durationSec, at: -60, live: false, phase: 'idle', paused: true, fromDur: 240, earliest: 25,
    gIn: Float32Array.from({ length: 256 }, (_, i) => i / 255), gOut: Float32Array.from({ length: 256 }, (_, i) => 1 - i / 255), saved: null, pick: null, other: null, loop: null, editable: true, previewAt: 100 });
  const w = { p, timers, clock, sets, asks, A, plan, shape, snap: null };
  let frames = [];
  const listen = (set) => (f) => { set.add(f); return () => set.delete(f); };
  const xf = { overview: () => w.snap, curveAt, active: () => false, onBestMix: listen(sets.bm), onAnalyseQueue: listen(sets.aq), bestMixState: () => ({}), analyseQueueState: () => ({}), canRestoreOrder: () => false,
    warmPreview() {}, seekTo() {}, setPairPick: (_, pick) => { const n = A.normalizeOverride(pick); w.snap = { ...shape(plan(n)), saved: n, pick: n }; return {}; } };
  const window = { __viviAutomix: A, __viviCrossfade: xf, devicePixelRatio: 1, addEventListener() {}, confirm: () => true };
  vm.runInContext(read('automix-overview.js'), vm.createContext({ ...base, window, document: p.document, innerHeight: 900, setInterval() {}, cancelAnimationFrame() { frames = []; },
    requestAnimationFrame: (f) => frames.push(f), setTimeout: (f, ms) => { if (ms) timers.push(f); else setImmediate(f); }, OfflineAudioContext: class { decodeAudioData(b) { return decode(b); } } }));
  w.frame = (n = 1) => { while (n--) { const f = frames; frames = []; clock.now += 16; for (const g of f) g(); } };
  w.ov = window.__viviAutomixOverview;
  w.canvas = () => p.body.find((e) => e.tagName === 'CANVAS');
  // (the waveforms' own canvas is the one that is not on the page)
  w.layer = () => p.canvases.filter((c) => !c.isConnected && c.ops.length > 1).at(-1);
  w.drawn = () => w.layer()?.ops.filter((o) => o.startsWith('scale')).length ? w.layer().ops : null;
  w.button = (text) => p.body.find((e) => e.tagName === 'BUTTON' && e.textContent === text);
  w.snap = shape(plan());
  return w;
}
// ── end of the stand-in ──

test('Closing takes the listeners off and lets the canvases go; a pointer over the fading dialog does no harm', async () => {
  const w = overview();
  for (let i = 0; i < 20; i++) {
    w.ov.open(); w.frame(2);
    const cv = w.canvas();
    w.ov.hide();
    for (const t of ['pointermove', 'pointerdown', 'pointerup']) cv.fire(t, { clientX: 100, clientY: 50 });
    // opened again within the fade: the old canvas goes, the new one stays
    w.ov.open(); w.frame();
    const now = w.canvas();
    for (const t of w.timers.splice(0)) t();
    assert.deepEqual([cv.width, now.width], [0, 720]);
    assert.deepEqual([w.sets.bm.size, w.sets.aq.size], [1, 1]);
    w.ov.hide();
  }
  assert.deepEqual([w.sets.bm.size, w.sets.aq.size], [0, 0]);
});

test('A frame where nothing changed writes nothing to the page, with a mix, an edit, and no mix to show', async () => {
  const w = overview();
  w.ov.open(); w.frame(); await settle(); w.frame(2);
  const custom = w.A.normalizeOverride({ v: 1, preset: 'custom', bars: 8, lanes: { ...w.A.PRESET_LANES.smooth, volume: { unit: 'beat', out: [[0, 1], [32, 0]], in: [[0, 0], [32, 1]] } } });
  const none = w.A.normalizeOverride({ v: 1, preset: 'none' }), pairKey = ID.join('>');
  const states = { auto: w.snap, edit: { ...w.shape(w.plan(custom)), pick: custom, saved: custom }, mixing: { ...w.snap, editable: false, live: true, at: 2, paused: false },
    planning: { why: 'Planning the mix…', curId: ID[0], nextId: ID[1] }, 'an edit, no mix': { why: 'Planning the mix…', pairKey, toId: ID[1], pick: custom },
    'no transition': { why: 'No transition', pairKey, toId: ID[1], pick: none, noTransition: true }, off: null };
  for (const [name, s] of Object.entries(states)) {
    w.snap = s; w.frame(2); await settle(); w.frame();
    w.p.log.length = 0;
    w.frame(20);
    assert.deepEqual(w.p.log, [], name);
    const kept = name === 'edit' || name === 'an edit, no mix' || name === 'no transition';
    assert.equal(w.button('Reset to Auto').disabled, !kept, `${name}: Reset`);
    assert.equal(w.p.body.find((e) => e.cls.has('vivi-amx-ov-badge')).hidden, !kept, `${name}: Custom`);
    assert.equal(/edit of their own/.test(w.p.body.find((e) => e.cls.has('vivi-amx-ov-actions')).textContent), kept && name !== 'edit', `${name}: the note`);
  }
});

test('The waveforms are drawn again for a new plan, not while hovering or drawing a line', async () => {
  const w = overview();
  let draws = 0;
  const count = () => { const l = w.layer(); if (l && l.ops !== count.last) { count.last = l.ops; draws++; } };
  const frame = () => { w.frame(); count(); };
  w.ov.open(); frame(); await settle(); frame();
  const lane = w.p.body.find((e) => e.tagName === 'SELECT' && !e.cls.has('vivi-amx-ov-pill'));
  lane.value = 'draw'; lane.fire('change');
  frame(); await settle(); frame();
  const cv = w.canvas(), x = (n) => 100 + n * 20;
  assert.ok(w.snap.pick?.lanes?.volume?.out, 'the volume line is a drawing');
  draws = 0;
  for (let i = 0; i < 10; i++) { cv.fire('pointermove', { clientX: x(i), clientY: 40, buttons: 0 }); frame(); }
  cv.fire('pointerdown', { clientX: 300, clientY: 90 }); frame();
  const shown = new Set();
  for (let i = 0; i < 10; i++) { cv.fire('pointermove', { clientX: 300 + i * 8, clientY: 90 - i * 4 }); frame(); shown.add(cv.ops.join()); }
  assert.equal(draws, 0, 'no waveform drawn');
  assert.equal(shown.size, 10, 'the line follows the pointer');
  cv.fire('pointerup', { clientX: 380, clientY: 50 }); frame();
  assert.equal(draws, 1, 'the saved line is a new plan');
  assert.equal(w.p.canvases.filter((c) => c !== cv).length, 1, 'one canvas for the waveforms');
});

test('A rough waveform gives way to the real one once the audio is there, asked for again only for want of it', async () => {
  const colours = (w) => new Set(w.layer().ops.filter((o) => /^fillStyle=#/.test(o)).map((o) => o.slice(10)));
  const wait = async (w, sec) => { for (let i = 0; i < sec; i++) { w.clock.now += 1000; w.frame(); await settle(); } w.frame(); };
  // refused once: rough (the middle band alone), then the three bands
  let w = overview({ bytes: async (id, n) => { if (n <= 2) throw new Error('not downloaded'); return new ArrayBuffer(8); }, decode: async () => wave(240) });
  w.ov.open(); w.frame(); await settle(); w.frame();
  assert.ok(!colours(w).has('#1432B4') && colours(w).has('#844C1A'));
  await wait(w, 9);
  assert.equal(w.asks.length, 2, 'not before 10 s');
  await wait(w, 3); for (let i = 0; i < 10; i++) await settle();
  w.frame();
  assert.deepEqual(w.asks, [...ID, ID[0]], 'the playing song alone');
  assert.ok(colours(w).has('#1432B4'), 'the real bands');
  // the next song's comes with its decode
  const before = w.layer().ops.length;
  w.ov.primeWave(ID[1], wave(200)); for (let i = 0; i < 10; i++) await settle();
  w.frame();
  assert.notEqual(w.layer().ops.length, before);
  await wait(w, 60);
  assert.equal(w.asks.length, 3, 'no more asks');
  // never there: six more, no end of them; a file that does not decode: never again
  w = overview({ bytes: async () => { throw new Error('not downloaded'); } });
  w.ov.open(); await wait(w, 200);
  assert.equal(w.asks.length, 2 + 6);
  w = overview({ decode: async () => { throw new Error('no'); } });
  w.ov.open(); await wait(w, 100); w.ov.hide(); w.ov.open(); await wait(w, 20);
  assert.equal(w.asks.length, 2);
});

test('Waveforms that finish out of order are all still drawn', async () => {
  const hold = [], w = overview({ bytes: (id) => new Promise((r) => hold.push([id, r])), decode: async () => wave(240) });
  w.ov.open(); w.frame();                                        // both songs of the pair asked for, the answer late
  for (let i = 0; i < 6; i++) w.ov.primeWave('song' + i, wave(1));
  for (let i = 0; i < 5; i++) await settle();
  for (const [, r] of hold) r(new ArrayBuffer(8));
  for (let i = 0; i < 12; i++) await settle();
  w.ov.hide(); w.ov.open(); w.frame(); await settle(); w.frame();
  assert.ok(w.layer().ops.filter((o) => o === 'fillStyle=#1432B4').length > 50, 'both lanes');
  assert.equal(w.asks.length, 2);
});
