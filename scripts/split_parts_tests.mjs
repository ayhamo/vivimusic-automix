// Mixes drawn with parts of a song: the saved form (automix.js normalizeSplit), the plan with and
// without them, and the sound put together for a deck (split-host.js).
//   node --test scripts/split_parts_tests.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (p) => fs.readFileSync(new URL('../src/automix/' + p, import.meta.url), 'utf8');
const storage = { local: { get: (d, cb) => cb?.({ ...d }), set() {} }, onChanged: { addListener() {} } };
const base = () => ({ console: { log() {} }, performance, setTimeout, clearTimeout, MessageChannel, URL, structuredClone, chrome: { runtime: { getURL: (p) => 'x://t/' + p }, storage } });
const A = (() => {
  const window = { addEventListener() {} };
  vm.runInContext(read('automix.js'), vm.createContext({ ...base(), window, document: {} }));
  return window.__viviAutomix;
})();
const H = (() => {
  const g = vm.createContext({ ...base(), window: { addEventListener() {} }, parent: {}, navigator: {}, indexedDB: {} });
  vm.runInContext(read('split-host.js'), g);
  return g.__viviSplitHost;
})();
const plain = (x) => JSON.parse(JSON.stringify(x ?? null));

const flat = (n) => [[0, 0], [n, 0]];
const lanes = (n, vol) => ({ volume: { unit: 'beat', out: [[0, vol], [n, vol]], in: [[0, 1], [n, 1]] }, eq: { unit: 'beat', out: { bass: flat(n), mid: flat(n) }, in: { bass: flat(n), mid: flat(n) } }, effect: 'none' });
const OV = {
  v: 1, preset: 'custom', lanes: lanes(32, 0.5), bars: 8, gridBpm: 120, beatMatch: 'off',
  window: { out: { sec: 60 }, in: { sec: 30 } }, cues: { out: [[1, 2, 0.5]] },
  split: {
    lanes: lanes(64, 1), bars: 16, window: { out: { sec: 61 }, in: { sec: 20, delaySec: 4 } },
    out: [{ part: 'drums', at: 6, to: 99, sec: 80, loop: 2 }, { part: 'vocals', at: 0, to: 8, sec: 50, loop: 0.5, gain: 1.5 }],
    in: [{ part: 'music', at: 5, to: 40, sec: 21 }],
  },
};
const song = (d) => ({ bpm: 120, beatIntervalSec: 0.5, firstDownbeatSec: 0, gridConfidence: 1, durationSec: d, energyCurve: Array(40).fill(1), energy: 1, introEndSec: 0, outroStartSec: d - 20 });
const plan = (pick, split) => A.plan({ fromId: 'aaaaaaaaaaa', toId: 'bbbbbbbbbbb', from: song(240), to: song(200), durationSec: 240, pos: 20, earliest: 25, pick, split });

test('the saved form keeps its layers in time order and its own drawing, once more unchanged', () => {
  const n = A.normalizeOverride(OV);
  assert.deepEqual(plain(n.split.out.map((l) => l.part)), ['vocals', 'drums']);
  assert.equal(n.split.out[1].gain, 1);
  assert.equal(n.split.bars, 16);
  assert.deepEqual(plain(A.normalizeOverride(n)), plain(n));
});
test('layers that make no sense are dropped, and an empty list with them', () => {
  const bad = [{ part: 'guitar', at: 0, to: 1, sec: 0 }, { part: 'vocals', at: 5, to: 5, sec: 0 }, { part: 'vocals', at: 0, to: 1, sec: -1 }, { part: 'drums', at: NaN, to: 1, sec: 0 }, null];
  assert.equal(A.normalizeOverride({ ...OV, split: { out: bad } }).split, undefined);
  assert.equal(A.normalizeOverride({ ...OV, split: 'x' }).split, undefined);
});
test('a mix file carries the parts out and back', () => {
  const s = (videoId) => ({ videoId, title: 't', artist: 'a' });
  const file = A.writeMixFile([{ from: s('aaaaaaaaaaa'), to: s('bbbbbbbbbbb'), override: OV }]);
  const back = A.readMixFile(JSON.stringify(file)).mixes[0].override;
  assert.deepEqual(plain(back.split), plain(A.normalizeOverride(OV).split));
});
test('without the splitter the plan is the one of the same mix without parts', () => {
  const { split, ...whole } = OV;
  assert.deepEqual(plain(plan(OV, false)), plain(plan(whole, false)));
  assert.deepEqual(plain(plan(whole, true)), plain(plan(whole, false)));
});
test('with it the mix has its own window, length and layers, inside the mix', () => {
  const p = plan(OV, true);
  assert.equal(p.mixOutTrackTime, 61);
  assert.equal(p.mixInTrackTime, 20);
  assert.equal(p.durationSec, 32);
  assert.equal(p.cuesOut, undefined);
  assert.deepEqual(plain(p.split.out.map((l) => [l.part, l.at, l.to])), [['vocals', 0, 8], ['drums', 6, 32.1]]);
  assert.deepEqual(plain(p.split.in.map((l) => [l.part, l.at, l.to])), [['music', 5, 31.5]]);   // B whole again before the player takes over
  assert.equal(p.fromId, 'aaaaaaaaaaa');
});
test("B's parts wait for B's late entry", () => {
  const ov = { ...OV, split: { ...OV.split, in: [{ part: 'vocals', at: 1, to: 3, sec: 10 }] } };
  const p = plan(ov, true);
  assert.equal(p.split.in, undefined);
  assert.ok(p.warnings.some((w) => /lie outside the mix/.test(w)));
});
test('an edit goes on the drawing that plays', () => {
  const n = A.normalizeOverride(OV);
  const parts = A.withSplit(n, true), whole = A.withSplit(n, false);
  assert.equal(parts.bars, 16);
  assert.equal(parts.cues, undefined);
  assert.deepEqual(plain(Object.keys(parts.split)), ['out', 'in']);
  assert.equal(whole.bars, 8);
  assert.equal(whole.split, undefined);
  const { gridBpm, ...noDrawing } = { ...n, split: { out: n.split.out } };
  assert.equal(A.withSplit(noDrawing, true).bars, 8);   // (layers alone: over the mix's one drawing)
});

const SR = H.SR, N = SR * 40;
const ramp = [0, 1].map((c) => Float32Array.from({ length: N }, (_, i) => (i / N) * (c ? -1 : 1)));
test('only the seconds the layers play are split, each with room for the model', () => {
  const r = plain(H.regions([{ part: 'vocals', at: 0, to: 10, sec: 20, loop: 0.5 }, { part: 'drums', at: 0, to: 2, sec: 22 }, { part: 'all', at: 0, to: 9, sec: 1 }], 1, N));
  assert.equal(r.length, 1);
  assert.ok(r[0][1] - r[0][0] >= H.SEG && r[0][0] <= 19 * SR && r[0][1] >= 25 * SR);
  const ends = plain(H.regions([{ part: 'vocals', at: 0, to: 1, sec: 0 }, { part: 'vocals', at: 0, to: 1, sec: 39.5 }], 1, N));
  assert.deepEqual(ends.map(([a, b]) => b - a), [H.SEG, H.SEG]);
  assert.ok(ends[0][0] === 0 && ends[1][1] === N);
  assert.deepEqual(plain(H.regions([{ part: 'vocals', at: 0, to: 1, sec: 0 }], 1, SR)), [[0, SR]]);
});
const parts = [{ from: 0, to: N, stems: { vocals: ramp.map((x) => x.map((v) => v * 0.25)), drums: ramp.map((x) => x.map((v) => v * 0.5)) } }];
const at = (x, sec) => x[Math.round(sec * SR)];
test('layers sum, each from its own second, at its level', async () => {
  const [l, r] = await H.render(ramp, parts, [{ part: 'vocals', at: 3, to: 5, sec: 20, gain: 2 }, { part: 'drums', at: 4, to: 6, sec: 30, gain: 1 }], 1);
  assert.equal(l.length, 3 * SR);
  assert.ok(Math.abs(at(l, 0.5) - (20.5 / 40) * 0.5) < 1e-4);
  assert.ok(Math.abs(at(l, 1.5) - ((21.5 / 40) * 0.5 + (30.5 / 40) * 0.5)) < 1e-4);
  assert.ok(Math.abs(at(l, 2.5) - (31.5 / 40) * 0.5) < 1e-4);
  assert.ok(Math.abs(at(r, 0.5) + at(l, 0.5)) < 1e-6);
});
test('the music is the song without its voice, and all is the song', async () => {
  const [m] = await H.render(ramp, parts, [{ part: 'music', at: 0, to: 1, sec: 10, gain: 1 }], 1), [w] = await H.render(ramp, [], [{ part: 'all', at: 0, to: 1, sec: 10, gain: 1 }], 1);
  assert.ok(Math.abs(at(m, 0.5) - (10.5 / 40) * 0.75) < 1e-4 && Math.abs(at(w, 0.5) - 10.5 / 40) < 1e-4);
});
test('a loop repeats its seconds, in the song’s own time at another speed, without a click', async () => {
  const [l] = await H.render(ramp, [], [{ part: 'all', at: 0, to: 4, sec: 10, loop: 1, gain: 1 }], 1.25);
  assert.equal(l.length, 5 * SR);
  for (const k of [0, 1, 2, 3, 4]) assert.ok(Math.abs(at(l, k + 0.5) - 10.5 / 40) < 1e-4);
  let step = 0;
  for (let i = SR / 2; i < 4.5 * SR; i++) step = Math.max(step, Math.abs(l[i] - l[i - 1]));
  assert.ok(step < 2e-4, `largest step ${step}`);   // (1 s back is 0.025: cut hard, the step would be that)
});

// the level of x around a frequency, between two moments
const tone = (x, f, a, b) => { let c = 0, s = 0; const i0 = Math.round(a * SR), i1 = Math.round(b * SR); for (let i = i0; i < i1; i++) { c += x[i] * Math.cos((2 * Math.PI * f * i) / SR); s += x[i] * Math.sin((2 * Math.PI * f * i) / SR); } return (2 * Math.hypot(c, s)) / (i1 - i0); };
const dB = (x) => 20 * Math.log10(x);
const two = [0, 1].map(() => Float32Array.from({ length: SR * 6 }, (_, i) => 0.2 * Math.sin((2 * Math.PI * 100 * i) / SR) + 0.2 * Math.sin((2 * Math.PI * 3000 * i) / SR)));
const layer = (o) => ({ part: 'all', at: 0, to: 4, sec: 1, gain: 1, ...o });
test('a layer has its own filters and shelves, and without them is untouched', async () => {
  const [dry] = await H.render(two, [], [layer()], 1), level = async (o) => { const [x] = await H.render(two, [], [layer(o)], 1); return [100, 3000].map((f) => dB(tone(x, f, 1, 3) / 0.2)); };
  assert.ok(Math.abs(at(dry, 2) - at(two[0], 3)) < 1e-7);
  const near = (got, want) => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 0.6, `${got} for ${want}`));
  near(await level({ hp: 400 }), [-24.1, 0]);
  near(await level({ lp: 750 }), [0, -24.1]);
  near(await level({ low: -12 }), [-11.1, 0]);
  near(await level({ high: 6 }), [0, 5.9]);
});
test('a layer goes from its gain to the one at its end', async () => {
  const [x] = await H.render(two, [], [layer({ gain: 1, end: 0 })], 1);
  for (const t of [0.5, 2, 3.5]) assert.ok(Math.abs(tone(x, 3000, t - 0.1, t + 0.1) / 0.2 - (1 - t / 4)) < 0.02);
});
test('drawn hits sound at their times, in the mix\u2019s own time at another speed, the same every time', async () => {
  const l = { part: 'hits', at: 0, to: 4, sec: 0, loop: 1, hits: [0.25, 0.75], tones: [[300, 200, 0.02, 0.05, 0.5]], noises: [[2000, 6000, 0.01, 0.2]], gain: 1 };
  for (const rate of [1, 1.25]) {
    const [x, r] = await H.render(two, [], [l], rate), loud = (t) => { let m = 0; for (let i = Math.round(t * rate * SR); i < Math.round((t + 0.03) * rate * SR); i++) m = Math.max(m, Math.abs(x[i])); return m; };
    for (const k of [0, 1, 2, 3]) for (const t of [0.25, 0.75]) { assert.ok(loud(k + t) > 0.2); assert.ok(loud(k + t - 0.04) < 0.02); }
    assert.deepEqual([...x.slice(0, 5000)], [...(await H.render(two, [], [l], rate))[0].slice(0, 5000)]);
    assert.ok(tone(x, 200, 0.29 * rate, 0.35 * rate) > 4 * tone(x, 300, 0.29 * rate, 0.35 * rate));   // (settled on 200 Hz, not moved by the speed)
    assert.equal(x[SR], r[SR]);
  }
  assert.deepEqual(plain(H.regions([l], 1, N)), []);   // nothing to split
});
test('drawn drums are a piece of their own at the mix\u2019s speed, and out of the tape', async () => {
  const drums = { part: 'hits', at: 1, to: 4, sec: 0, loop: 0.5, hits: [0.1], tones: [[300, 200, 0.02, 0.03, 0.5]], gain: 1 }, song = { part: 'all', at: 0, to: 2, sec: 10, gain: 1 };
  const got = await H.tapeAndDrums(ramp, [], [song, drums], 1.25), same = (a, b) => assert.deepEqual([...a.slice(0, 60000)], [...b.slice(0, 60000)]);
  assert.equal(got.length, 2);
  assert.equal(got[0][0].length, Math.ceil(4 * 1.25 * SR));
  same(got[0][0], (await H.render(ramp, [], [song], 1.25))[0]);
  assert.ok(got[0][0].slice(2.5 * SR).every((v) => v === 0));
  assert.equal(got[1][0].length, 3 * SR);
  const one = got[1][0].slice(0, 17640), third = got[1][0].slice(SR, SR + 17640);
  assert.ok(one.some((v) => v !== 0) && one.every((v, i) => v === third[i]));   // (every round the same)
  assert.equal((await H.tapeAndDrums(ramp, [], [song], 1.25)).length, 1);
  const only = await H.tapeAndDrums(ramp, [], [drums], 1.25);
  assert.equal(only[0][0].length, Math.ceil(3 * 1.25 * SR));
  assert.ok(only[0][0].every((v) => v === 0) && only[1][0].some((v) => v !== 0));
});
test('the new fields are kept within their ranges, bad ones dropped, and hits need a sound', () => {
  const side = (l) => plain(A.normalizeOverride({ ...OV, split: { out: [l] } }).split?.out ?? null);
  assert.deepEqual(side({ part: 'all', at: 0, to: 1, sec: 2, hp: 480, lp: 5, low: -50, high: 3, end: 9 }), [{ part: 'all', at: 0, to: 1, sec: 2, gain: 1, hp: 480, high: 3 }]);
  const hits = { part: 'hits', at: 0, to: 4, loop: 1, hits: [0.5, 2, 'x', 0.1], tones: [[200, 60, 0.1, 0.1, 1], [5, 5, 0, 1, 1], 'no'], noises: [[900, 300, 0.1, 1]] };
  assert.deepEqual(side(hits), [{ part: 'hits', at: 0, to: 4, sec: 0, loop: 1, gain: 1, hits: [0.1, 0.5], tones: [[200, 60, 0.1, 0.1, 1]] }]);
  assert.deepEqual(side({ ...hits, tones: [], noises: [[250, 700, 0.03, 9.8], [250, 700, 0.03, 12.1]] })[0].noises, [[250, 700, 0.03, 9.8]]);
  assert.equal(side({ ...hits, tones: [] }), null);
  assert.equal(side({ ...hits, hits: [] }), null);
  const once = A.normalizeOverride({ ...OV, split: { out: [hits] } });
  assert.deepEqual(plain(A.normalizeOverride(once)), plain(once));
});

test("a jump of B can set B's speed from there on, and only where it is written", () => {
  const ov = (inn) => ({ v: 1, preset: 'custom', lanes: lanes(64, 1), bars: 16, gridBpm: 120, beatMatch: 'off', window: { out: { sec: 60 }, in: { sec: 30 } }, cues: { out: [[1, 2, 0.5, 1.5]], in: inn } });
  const n = A.normalizeOverride(ov([[4, 40, 0, 1.0249], [8, 50, 2], [12, 60, 2, 9], [20, 70, 2, 0.98]]));
  assert.deepEqual(plain(n.cues.in), [[4, 40, 0, 1.0249], [8, 50, 2], [12, 60, 2], [20, 70, 0, 0.98]]);
  assert.deepEqual(plain(n.cues.out), [[1, 2, 0.5]]);
  assert.deepEqual(plain(A.normalizeOverride(n).cues), plain(n.cues));
  // the plan writes the speed out for the jumps after it
  assert.deepEqual(plain(plan(n).cuesIn), [[4, 40, 0, 1.0249], [8, 50, 2, 1.0249], [12, 60, 2, 1.0249], [20, 70, 0, 0.98]]);
  assert.deepEqual(plain(plan(A.normalizeOverride(ov([[4, 40, 2], [8, 50]]))).cuesIn), [[4, 40, 2], [8, 50]]);
  const at = (t) => A.cuedAt(plan(n).cuesIn, 30, 1, t);
  assert.ok(Math.abs(at(3) - 33) < 1e-9 && Math.abs(at(6) - (40 + 2 * 1.0249)) < 1e-9 && Math.abs(at(25) - (70 + 5 * 0.98)) < 1e-9 && Math.abs(at(11) - (50 + ((3 * 1.0249) % 2))) < 1e-9);
});

test('a file asking for hours of drawn drums loses the layers past what a mix can use, and one hit is no longer than its layer', async () => {
  const tones = Array(12).fill([200, 60, 0.1, 1, 4]), noises = Array(8).fill([20, 20000, 1, 4]);
  const mad = { part: 'hits', at: 0, to: 60, loop: 0.05, hits: Array(64).fill(0.01), tones, noises };
  const n = A.normalizeOverride({ ...OV, split: { out: Array(32).fill(mad), in: [{ ...mad, to: 0.1 }] } });
  assert.equal(n.split.out, undefined);
  assert.equal(n.split.in.length, 1);
  const t0 = performance.now(), [x] = await H.render([new Float32Array(SR), new Float32Array(SR)], [], n.split.in, 2);
  assert.ok(performance.now() - t0 < 1500 && x.length === Math.ceil(0.1 * 2 * SR));
  // a real pattern keeps all its layers
  const real = { part: 'hits', at: 0, to: 30, loop: 1.7, hits: [0.1, 0.9], tones: tones.slice(0, 8).map((q) => [q[0], q[1], q[2], 0.2, 1]) };
  assert.equal(A.normalizeOverride({ ...OV, split: { out: Array(16).fill(real) } }).split.out.length, 16);
});

test('a layer the mix cuts short keeps its own slope, and rounding never drops one', () => {
  const p = plan({ ...OV, cues: undefined, split: { ...OV.split, in: undefined, out: [{ part: 'all', at: 0, to: 64, sec: 10, gain: 1, end: 0 }] } }, true);
  const l = p.split.out[0];
  assert.ok(l.to < 40 && Math.abs(l.end - (1 - l.to / 64)) < 1e-3, JSON.stringify(l));
  const once = plain(A.normalizeOverride({ ...OV, split: { out: [{ part: 'hits', at: 0, to: 2, loop: 0.46154, hits: [0.4615], tones: [[200, 200, 0, 0.1, 1]] }, { part: 'all', at: 0.1004, to: 0.1504, sec: 1 }] } }));
  assert.equal(once.split.out.length, 2);
  assert.deepEqual(plain(A.normalizeOverride(once)), once);
});

test("the deck, its tape and its way back follow a jump's speed", () => {
  const src = read('crossfade.js').replace(/\r/g, ''), cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i > 0 && j > i, a); return src.slice(i, j); };
  const code = cut('  function cueTrackAt(m, dt) {', '  // The next song\u2019s second'.replace('\u2019', "'"));
  const back = cut('  function deckGlideBack(', '\n  }\n') + '\n  }\n';
  const f = new Function('A', `const window = { __viviAutomix: A }, inPrep = { end: 1e9 }, GLIDE_STEP_SEC = ${/GLIDE_STEP_SEC = ([\d.]+)/.exec(src)[1]}, GLIDE_STEP = ${/GLIDE_STEP = ([\d.]+)/.exec(src)[1]};
    const inStartOf = (m) => m.mixInTrackTime - (m.inDelaySec || 0) * (m.rate || 1), inTrackAt = (m, t0, t) => cueTrackAt(m, t - t0) ?? inStartOf(m) + (t - t0) * (m.rate || 1);
    ${code} ${back} return { cueTrackAt, endRate, glideReach, inReach, deckGlideBack };`)(A);
  const m = { rate: 1, mixInTrackTime: 30, cuesIn: [[4, 40, 0, 1.35], [10, 80, 2, 1.35], [12, 100, 0, 1.35]] }, old = { rate: 1.05, mixInTrackTime: 30, cuesIn: [[4, 40]] };
  assert.equal(f.cueTrackAt(m, 6), 40 + 2 * 1.35);
  assert.equal(f.endRate(m), 1.35);
  assert.equal(f.inReach(m, 20), 100 + 8 * 1.35);
  assert.deepEqual([f.endRate(old), f.glideReach(old), f.cueTrackAt(old, 6)], [1.05, 0, 40 + 2 * 1.05]);
  // the seconds asked for hold the whole glide and the 10 s the deck wants behind it
  for (const [sp, per] of [[1.35, 0], [0.5, 0], [1.17, 0.005], [2, 0]]) {
    const q = { ...m, glideBackPerSec: per, cuesIn: [[4, 40, 0, sp]] }, end = f.deckGlideBack(q, 0, 20, sp).trackAtEnd;
    assert.ok(f.inReach(q, 20) + Math.max(45, f.glideReach(q)) >= end + 10, `${sp}`);
  }
  // B's parts play at the speed B has where they start
  assert.deepEqual([3, 4, 8].map((t) => A.inSpeedAt({ rate: 1, cuesIn: [[4, 40, 0, 1.1]] }, t)), [1, 1.1, 1.1]);
  assert.equal(A.inSpeedAt({ rate: 0.97 }, 3), 0.97);
});

test('an edit of the drawing shown leaves the other one and the parts as saved', () => {
  const n = plain(A.normalizeOverride(OV)), shown = (parts) => A.withSplit(n, parts), saved = (ov) => plain(A.normalizeOverride(ov));
  for (const parts of [true, false]) {
    const window = { out: { sec: 70 }, in: { sec: 33 } };
    const r = saved(A.keepOther({ ...shown(parts), window }, shown(!parts), { window }));
    const want = structuredClone(n);
    if (parts) want.split.window = window; else want.window = window;
    assert.deepEqual(r, saved(want));
  }
  for (const parts of [true, false]) assert.equal(saved(A.keepOther({ ...shown(parts), preset: 'fade', lanes: undefined }, shown(!parts), { preset: 'fade' })).split, undefined);   // another preset: a mix of its own
  // layers over the mix's one drawing: the edit is on that one
  const one = plain(A.normalizeOverride({ v: 1, preset: 'smooth', bars: 8, window: OV.window, split: { out: OV.split.out } }));
  for (const parts of [true, false]) {
    const r = saved(A.keepOther({ ...A.withSplit(one, parts), bars: 16 }, A.withSplit(one, !parts), { bars: 16 }));
    assert.deepEqual([r.preset, r.bars, r.split], ['smooth', 16, one.split]);
  }
  // drawn at half this song's tempo, and only one of the two counts beats: folded once
  const { bars, lanes: _, cues, ...placed } = OV, half = plain(A.normalizeOverride({ ...placed, preset: 'smooth', gridBpm: 60 }));
  const f = (ov, parts) => A.foldOverride(A.withSplit(ov, parts), 120).ov, twice = saved(A.keepOther({ ...f(half, false), window: OV.window }, f(half, true), { window: OV.window }));
  assert.deepEqual([twice.gridBpm, twice.split.bars, f(twice, true).bars], [120, 32, 32]);
});

// The frame with a model store, a network and a worker of our own
function frame({ setting = true, load = 'ok', fetched = () => {} } = {}) {
  const st = { automixSplit: setting }, files = new Map(), log = [], workers = [], handlers = [];
  const req = (result) => { const r = { result }; return r; };
  const db = { transaction: () => { const tx = { objectStore: () => ({ getAllKeys: () => req([...files.keys()]), get: (k) => req(files.get(k)), put: (v, k) => (files.set(k, v), req()), clear: () => (files.clear(), req()) }) }; setTimeout(() => tx.oncomplete?.()); return tx; } };
  let lock = Promise.resolve();
  class Worker {
    constructor() { this.n = workers.push(this); }
    terminate() { this.gone = true; }
    postMessage(m) {
      setTimeout(() => {
        if (this.gone) return;
        if (m.type === 'load') return this.onmessage({ data: load === 'fail' && this.n === 1 ? { error: 'load failed' } : { ok: true } });
        const z = () => [0, 1].map((c) => new Float32Array(m.ch[c].length));
        this.onmessage({ data: { stems: { vocals: z(), drums: z(), bass: z(), other: z() } } });
      });
    }
  }
  const parent = { postMessage: (m) => log.push(m) };
  const sizes = [...read('split-host.js').matchAll(/\['(htdemucs_p\d+\.onnx)', (\d+), '([0-9a-f]{64})'/g)].map((x) => [x[1], +x[2], x[3]]);
  const g = vm.createContext({
    ...base(), parent, Worker, AbortController, Uint8Array, Float32Array, Date,
    window: { addEventListener: (_, f) => handlers.push(f) },
    navigator: { gpu: { requestAdapter: async () => ({ features: new Set(['shader-f16']) }) }, locks: { request: (_, f) => { const p = lock.then(f); lock = p.catch(() => {}); return p; } } },
    indexedDB: { open: () => { const r = { result: db }; setTimeout(() => r.onsuccess()); return r; } },
    fetch: async (url, { signal }) => {
      const f = sizes.find((x) => url.endsWith(x[0]));
      await fetched(f[0], st);
      if (signal.aborted) throw new Error('aborted');
      return { ok: true, arrayBuffer: async () => ({ byteLength: f[1], sha: f[2] }) };
    },
    crypto: { subtle: { digest: async (_, b) => Uint8Array.from(b.sha.match(/../g), (x) => parseInt(x, 16)).buffer } },
    OfflineAudioContext: class { async decodeAudioData() { const x = new Float32Array(SR * 10); return { length: x.length, numberOfChannels: 2, copyFromChannel: (o) => o.set(x) }; } },
    chrome: { runtime: { getURL: (p) => p }, storage: { local: { get: (d, cb) => setTimeout(() => cb({ ...d, ...st })), set: async (o) => { Object.assign(st, o); } } } },
  });
  vm.runInContext(read('split-host.js'), g);
  let k = 0;
  const send = async (m) => {
    const fileKey = `k${k++}`;
    handlers[0]({ origin: 'https://music.youtube.com', source: parent, data: { ch: 'vivi-automix', fileKey, ...m } });
    for (;;) { const r = log.find((x) => x.fileKey === fileKey); if (r) return r; await new Promise((ok) => setTimeout(ok, 2)); }
  };
  return { st, files, send, workers, total: sizes.length };
}
const job = { type: 'split', bytes: new ArrayBuffer(8), layers: [{ part: 'vocals', at: 0, to: 1, sec: 2, gain: 1 }], rate: 1, sampleRate: SR };

test('turned off while it downloads, no other request that waited its turn goes on with it', async () => {
  let n = 0;
  const f = frame({ fetched: (_, st) => { if (++n === 3) st.automixSplit = false; } });
  await Promise.all([f.send({ type: 'splitModel', on: true }), f.send({ type: 'splitModel', on: true })]);
  assert.ok(n <= 3, `${n} files asked for`);
  await f.send({ type: 'splitModel', on: false });
  assert.equal(f.files.size, 0);
  assert.equal(f.st.automixSplitState.state, 'off');
});
test('turned on again before the model was removed, it stays', async () => {
  const f = frame();
  await f.send({ type: 'splitModel', on: true });
  assert.equal(f.st.automixSplitState.state, 'ready');
  await f.send({ type: 'splitModel', on: false });   // (the setting is on by the time this one runs)
  assert.equal(f.files.size, f.total);
  assert.equal(f.st.automixSplitState.state, 'ready');
});
test('after a splitter that did not start, the next job gets a new one', async () => {
  const f = frame({ load: 'fail' });
  await f.send({ type: 'splitModel', on: true });
  assert.match((await f.send(job)).message, /load failed/);
  assert.equal(f.workers[0].gone, true);
  assert.equal((await f.send(job)).type, 'result');
  assert.match((await f.send({ ...job, until: Date.now() - 1 })).message, /too long ago/);
  f.st.automixSplit = false;
  await f.send({ type: 'splitModel', on: false });   // (ends the splitter, and its idle timer)
});
test('parts that never come: the whole songs’ mix plays at its own place, decided once', () => {
  const xf = read('crossfade.js').replace(/\r\n/g, '\n'), cut = (a, b) => { const i = xf.indexOf(a), j = xf.indexOf(b, i); assert.ok(i > 0 && j > i, a); return xf.slice(i, j); };
  const run = (wholeAt, splitAt) => {
    const pick = A.normalizeOverride({ ...OV, window: { out: { sec: wholeAt }, in: { sec: 30 } }, split: { ...OV.split, window: { out: { sec: splitAt }, in: { sec: 20 } } } });
    let said = 0;
    const ctx = vm.createContext({
      window: { __viviAutomix: { ...A, get: (id) => song(id === 'aaaaaaaaaaa' ? 240 : 200) }, __viviSplit: { usable: () => true } },
      st: { id: 'aaaaaaaaaaa', next: 'bbbbbbbbbbb', dur: 240 }, amx: {}, pairPicks: { 'aaaaaaaaaaa>bbbbbbbbbbb': pick }, speedOf: () => 1, off1: () => false, HAND_LEAD: 4, seconds: () => 5,
      loopPrep: { key: '' }, prepareLoopMix() {}, partsReady: () => false, log: () => { said++; }, Math, JSON, Infinity,
    });
    vm.runInContext(cut('  const A0 = () => window.__viviAutomix;', '  // Paused before the mix') + '\nthis.tick = (g, pos) => {' + cut('        let r = planNow(g, pos), partsPending = false;', '        if (!r) {') + '\nreturn { at: r.p.mixOutTrackTime, split: !!r.p.split, partsPending }; };', ctx);
    const seen = [];
    for (let pos = 30; pos < wholeAt - 6; pos += 0.5) seen.push(ctx.tick(null, pos));
    return { last: seen[seen.length - 1], first: seen[0], said };
  };
  for (const [w, s] of [[61, 100], [100, 61], [61, 61]]) {
    const r = run(w, s);
    assert.deepEqual([r.first.split, r.first.at, r.first.partsPending], [true, s, true]);
    assert.deepEqual([r.last.split, r.last.at, r.last.partsPending, r.said], [false, w, false, 1], `whole at ${w}, parts at ${s}`);
  }
});

test('drums a file asks for far too loud are brought down, those of real mixes are not touched', async () => {
  const mad = { part: 'hits', at: 0, to: 1, sec: 0, hits: [0.1, 0.1, 0.1], gain: 4, tones: Array(12).fill([200, 200, 0, 0.1, 4]) };
  const peak = (ch) => Math.max(...ch.map((x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0)));
  assert.ok(peak(await H.render(ramp, [], [mad], 1)) > 100);
  const [, loud] = await H.tapeAndDrums(ramp, [], [mad], 1);
  assert.ok(Math.abs(peak(loud) - 4) < 1e-3);
  const real = [{ ...mad, gain: 1, hits: [0.1], tones: [[200, 60, 0.05, 0.1, 2]] }];
  const [, fine] = await H.tapeAndDrums(ramp, [], real, 1), was = await H.render(ramp, [], real, 1);
  assert.deepEqual([...fine[0].slice(0, 20000)], [...was[0].slice(0, 20000)]);
});
