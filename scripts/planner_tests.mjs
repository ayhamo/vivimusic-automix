// The planner's own upkeep (src/automix/automix.js, best-mix.js): the analysis frame built again after
// a failure, one lyrics lookup per song, trial plans that ask for nothing, and work done once.
//   node --test scripts/planner_tests.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (p) => fs.readFileSync(new URL('../src/automix/' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const between = (src, from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a + from.length); assert.ok(a >= 0 && b > a, `${from} .. ${to}`); return src.slice(a, b); };
const plain = (x) => JSON.parse(JSON.stringify(x ?? null));
const tick = () => new Promise((r) => setImmediate(r));

// automix.js in a page of its own: its frames, the messages it posts, and its timers, run by hand
function world({ lyrics = null } = {}) {
  const listeners = [], frames = [], posted = [], timers = [];
  const window = {
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    location: { origin: 'https://music.youtube.com' },
    postMessage(d) {
      posted.push(d);
      if (d.type === 'meta') queueMicrotask(() => tell({ source: window, data: { ch: 'vivi-xfade', dir: 'out', type: 'meta', id: d.id, meta: { song: 'Song ' + d.id } } }));
    },
    ...(lyrics ? { __viviLyrics: { fetchBestLyrics: lyrics } } : {}),
  };
  const tell = (e) => { for (const fn of listeners) fn(e); };
  const makeFrame = () => {
    const f = { style: {}, isConnected: false, sent: [], setAttribute() {}, remove() { f.isConnected = false; } };
    f.contentWindow = { postMessage: (d) => f.sent.push(d) };
    f.say = (d) => tell({ origin: 'x://t', source: f.contentWindow, data: { ch: 'vivi-automix', ...d } });
    frames.push(f);
    return f;
  };
  const document = { createElement: makeFrame, body: { appendChild: (f) => { f.isConnected = true; } } };
  let clones = 0;
  const chrome = { runtime: { getURL: (p) => 'x://t' + p }, storage: { local: { get: (d, cb) => cb({ ...d }) }, onChanged: { addListener() {} } } };
  class URLx { constructor() { this.origin = 'x://t'; } }
  const ctx = vm.createContext({ window, document, chrome, console: { log() {} }, performance, URL: URLx, structuredClone: (x) => { clones++; return structuredClone(x); },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {} });
  vm.runInContext(read('automix.js'), ctx);
  const fire = (ms) => { for (const t of timers.splice(0)) if (t.ms === ms) t.fn(); else timers.push(t); };
  return { A: window.__viviAutomix, frames, posted, fire, clones: () => clones };
}
const failed = (p) => p.then(() => null, (e) => e.message);

test('A host that never loads is built again, and its last messages are not heard', async () => {
  const w = world();
  const first = failed(w.A.askFrame({ type: 'cached', id: 'a' }));
  w.fire(15000);
  assert.equal(await first, 'analysis host timed out');
  assert.equal(w.frames[0].isConnected, false);
  const second = w.A.askFrame({ type: 'cached', id: 'b' });
  w.frames[0].say({ type: 'ready' });   // (the removed one)
  await tick();
  assert.equal(w.frames[1].sent.length, 0, 'the new host is still waited for');
  w.frames[1].say({ type: 'ready' });
  await tick();
  w.fire(15000);
  assert.equal(w.frames[1].isConnected, true);
});
test('An answer from the host in use is heard', async () => {
  const w = world(), p = w.A.askFrame({ type: 'cached', id: 'c' });
  w.frames[0].say({ type: 'ready' });
  await tick();
  w.frames[0].say({ type: 'result', fileKey: w.frames[0].sent[0].fileKey, result: { ok: 1 } });
  assert.deepEqual(plain(await p), { ok: 1 });
});
test('A split tape is handed on as it came; every other answer is a copy of our own', async () => {
  const w = world();
  const ask = async (msg, result) => { const p = w.A.askFrame(msg); w.frames[0].say({ type: 'ready' }); await tick(); w.frames[0].say({ type: 'result', fileKey: w.frames[0].sent.at(-1).fileKey, result }); return p; };
  const tape = [new Float32Array(4), new Float32Array(4)], analysis = { bpm: 120 };
  assert.equal(await ask({ type: 'split', id: 'a' }, tape), tape);
  assert.equal(w.clones(), 0);
  const got = await ask({ type: 'cached', id: 'a' }, analysis);
  assert.notEqual(got, analysis);
  assert.deepEqual(plain(got), analysis);
});

const LINES = [{ start: 10000, end: 12000, text: 'one two three' }, { start: 20000, end: 23000, text: 'four five six' }];
test('One lyrics lookup for two asks made together, and a new one for a later ask', async () => {
  let calls = 0;
  const { A } = world({ lyrics: async () => { calls++; return { mode: 'line', lines: LINES }; } });
  const [a, b] = await Promise.all([A.sungSpans('a'), A.loopSungSpans('a')]);
  assert.equal(calls, 1);
  const shapes = A.lineShapes(LINES);
  assert.deepEqual(plain(a), plain(A.sungSpansFromLines(shapes)));
  assert.deepEqual(plain(b), plain(A.loopSpansFromLines(shapes)));
  await A.sungSpans('a');
  assert.equal(calls, 2);
});
test('A lookup that takes too long answers both asks with none', async () => {
  const w = world({ lyrics: () => new Promise(() => {}) });
  const both = Promise.all([w.A.sungSpans('a'), w.A.loopSungSpans('a')]);
  await tick();
  w.fire(8000);
  assert.deepEqual(plain(await both), [null, null]);
});

const song = (id, bpm = 120, d = 200) => ({ fileKey: id, bpm, beatIntervalSec: 60 / bpm, firstDownbeatSec: 0, gridConfidence: 1, durationSec: d, energyCurve: Array(40).fill(1), energy: 1, introEndSec: 20, outroStartSec: d - 20 });
const pairOf = (a, b) => ({ fromId: a.fileKey, toId: b.fileKey, from: a, to: b, durationSec: a.durationSec, pos: 30, earliest: 34.5 });
test('Trial plans read known lyrics, ask for none and leave the playing pair its own', async () => {
  let calls = 0;
  const w = world({ lyrics: async () => { calls++; return { mode: 'line', lines: LINES }; } }), { A } = w;
  A.primeSung('now', [[150, 199]]); A.primeSung('next', [[0, 40]]);
  const live = () => plain(A.plan(pairOf(song('now'), song('next'))));
  const before = live(), rev = A.planRev();
  assert.deepEqual(plain(A.freshPlan(pairOf(song('now'), song('next')))), before);
  for (let i = 0; i < 40; i++) A.freshPlan(pairOf(song('s' + i), song('s' + (i + 1))));
  await tick();
  assert.equal(calls, 0);
  assert.equal(w.posted.length, 0);
  assert.equal(A.planRev(), rev);
  assert.deepEqual(live(), before);
  // a live plan asks as ever, and its answer counts
  A.plan(pairOf(song('next'), song('new')));
  await tick(); await tick();
  assert.equal(calls, 1);
  assert.equal(A.planRev(), rev + 1);
});
test('A song without lyrics leaves the kept plan alone', async () => {
  const { A } = world({ lyrics: async () => null });
  const rev = A.planRev();
  A.plan(pairOf(song('a'), song('b')));
  await tick(); await tick();
  assert.equal(A.planRev(), rev);
});

test("A drawing's points sit where the glide puts them, for each of several glides in turn", () => {
  const { A } = world();
  const glides = [{ q: 1.08, beats: 32, beatOutSec: 0.5 }, { q: 0.93, beats: 32, beatOutSec: 0.5 }, { q: 1.08, beats: 16, beatOutSec: 0.5 }, { q: 1.08, beats: 32, beatOutSec: 0.47 }];
  for (let round = 0; round < 2; round++) for (const g of glides) for (const x of [0, 0.4, 7, 15.9, 20]) {
    const G = A.glideSteps(g.q, g.beats, g.beatOutSec), k = Math.min(g.beats - 1, Math.floor(x));
    const t = A.drawSec(x, 'beat', 0.5, g);
    assert.equal(t, G.at[k] + (x - k) * G.dur[k]);
    assert.ok(Math.abs(A.drawX(t, 'beat', 0.5, g) - x) < 1e-9);
  }
});
test("A bar's loudness is the same read from a copy as from the song's own samples", () => {
  const ctx = vm.createContext({});
  vm.runInContext(between(read('automix.js'), '  let rmsCopy', '  /**\n   * The whole mix on one beat clock') + ';this.rms = rms', ctx);
  const data = Float32Array.from({ length: 50000 }, (_, i) => Math.sin(i * i / 9e4));
  const own = { sampleRate: 8000, length: data.length, getChannelData: () => data };
  const real = { ...own, getChannelData() { throw new Error('the whole song read'); }, copyFromChannel(x, c, at) { if (at >= data.length) throw new Error('past the end'); x.set(data.subarray(at, at + x.length)); } };
  const byHand = (from, to) => {
    let ss = 0, n = 0;
    for (let i = Math.max(0, Math.floor(from * 8000)); i < Math.min(data.length, Math.floor(to * 8000)); i += 16) { ss += data[i] * data[i]; n++; }
    return n ? Math.sqrt(ss / n) : 0;
  };
  for (const [from, to] of [[0, 2], [1.2345, 3.21], [0.5, 0.6], [-1, 0.7], [5, 9], [6.25, 7], [9, 10], [2, 2], [3, 1], [-3, -1]]) {
    assert.equal(ctx.rms(real, from, to), byHand(from, to), `${from} to ${to}`);
    assert.equal(ctx.rms(own, from, to), byHand(from, to), `${from} to ${to}`);
  }
});

test('Best Mix sorted in steps gives the order of the sort in one go, a step per pair planned', () => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(read('best-mix.js'), ctx);
  const BM = ctx.window.__viviBestMix;
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const edge = () => ({ bpm: 90 + 60 * rnd(), key: null, subBass: rnd(), loudness: -20 * rnd(), energy: rnd(), vocal: rnd() });
  for (const n of [2, 3, 12, 20]) {
    const songs = Array.from({ length: n }, (_, i) => ({ key: 's' + i, summary: i % 7 === 5 ? null : { head: edge(), tail: edge() }, plannable: i % 5 !== 4 }));
    const cost = (a, b) => ((a + b).length * 7 + a.charCodeAt(1) * 3 + b.charCodeAt(1)) % 21;
    const args = [songs, { key: 'now', summary: { head: edge(), tail: edge() }, plannable: true }, cost];
    const whole = BM.sortQueue(...args), steps = BM.sortSteps(...args);
    let r, pauses = 0;
    while (!(r = steps.next()).done) pauses++;
    assert.deepEqual(plain(r.value), plain(whole));
    if (whole.refused) continue;
    assert.deepEqual([...whole.order].sort((a, b) => a - b), songs.map((_, i) => i));
    assert.ok(pauses >= whole.planned && whole.planned > 0);
  }
});

test('A next song whose beats lie off its grid in the blend starts where its kicks fit; a wrong hint is not followed', () => {
  const { A } = world(), rate = 3000, beat = 0.5;
  // a kick (a 60 Hz burst) on every beat, `late` seconds after it
  const kicks = (late, half = 0) => { const d = new Float32Array(rate * 40); for (const [at, v] of [[late, 1], [late + beat / 2, half]]) for (let k = 0; k * beat + at + 0.1 < 40; k++) for (let i = 0; i < rate * 0.08; i++) d[Math.round((k * beat + at) * rate) + i] += v * Math.sin((2 * Math.PI * 60 * i) / rate) * Math.exp(-i / (rate * 0.02)); return { data: d, rate, origin: 0 }; };
  const m = { style: 'blend', beatSec: beat, bars: 4, durationSec: 8, mixOutTrackTime: 16, mixInTrackTime: 8, rate: 1, outRate: 1 };
  for (const late of [0.15, -0.12, 0.2]) {
    const inn = kicks((late + beat) % beat), out = kicks(0);
    assert.ok(!A.kickLock(m, out, inn).shift, `${late} s: too far for the kicks alone`);
    const k = A.kickLock({ ...m, beatShift: late + 0.01 }, out, inn);
    assert.ok(Math.abs(k.shift - late) < 0.004, `${late}: moved ${k.shift}`);
    assert.ok(!A.kickLock({ ...m, beatShift: late > 0 ? late - 0.25 : late + 0.25 }, out, inn).shift, 'a wrong hint');
  }
  const near = A.kickLock({ ...m, beatShift: 0.15 }, kicks(0), kicks(0.02));
  assert.ok(Math.abs(near.shift - 0.02) < 0.004, `kicks 20 ms apart keep their own fix: ${near.shift}`);
  // a softer kick between the beats too: half a beat on fits, but less well than the few ms the kicks ask for
  const both = A.kickLock({ ...m, beatShift: 0.25 }, kicks(0, 0.7), kicks(0.03, 0.7));
  assert.ok(Math.abs(both.shift - 0.03) < 0.004, `the better fit is kept: ${both.shift}`);
});

test('The beats measured inside a blend say how far the next song is off, only past the kick lock\'s reach', () => {
  const { A } = world(), song = (late = 0) => { const n = 400, beats = (a) => ({ bpm: 120, beats: Array.from({ length: 80 }, (_, i) => a + i * 0.5 + late), downbeats: [] });
    return { bpm: 120, beatIntervalSec: 0.5, firstDownbeatSec: 0, gridConfidence: 1, durationSec: 200, energyCurve: Array(40).fill(1), energy: 1, introEndSec: 0, outroStartSec: 180,
      loudnessCurve: { start: 0, step: 0.5, values: Array(n).fill(-10) }, bassCurve: { start: 0, step: 0.5, values: Array(n).fill(1) }, headBeats: beats(0), tailBeats: beats(160) }; };
  const at = (late) => A.plan({ fromId: 'a', toId: 'b', from: song(), to: song(late), durationSec: 200, pos: 20, earliest: 25 });
  assert.equal(at(0.12).style, 'blend');
  assert.ok(Math.abs(at(0.12).beatShift - 0.12) < 0.01, `${at(0.12).beatShift}`);
  assert.ok(Math.abs(at(-0.1).beatShift + 0.1) < 0.01, `${at(-0.1).beatShift}`);
  for (const near of [0, 0.03, -0.05]) assert.equal(at(near).beatShift, undefined);
});

test('A blend leaves the playing song between two lines, and does not skip the next song\'s first lines', () => {
  const { A } = world();
  const song = (sung) => {
    const beat = 0.5, step = 0.1, curve = (v) => ({ start: 0, step, values: Array(2000).fill(v) });
    const voice = (from) => ({ startSec: from, fps: 10, curve: Array.from({ length: 600 }, (_, i) => +sung.some(([a, b]) => from + i / 10 >= a && from + i / 10 < b)) });
    return { bpm: 120, beatIntervalSec: beat, firstDownbeatSec: 0, gridConfidence: 1, durationSec: 200, energyCurve: Array(40).fill(1), energy: 1,
      introEndSec: 0, outroStartSec: 180, loudnessCurve: curve(-10), bassCurve: curve(1), vocals: [voice(0), voice(140)] };
  };
  const plan = (from, to) => A.plan({ fromId: 'a', toId: 'b', from: song(from), to: song(to), durationSec: 200, pos: 20, earliest: 25 });
  // sung to the end but for 172-178 s
  const a = plan([[140, 172], [178, 198]], [[40, 60]]), end = a.mixOutTrackTime + a.durationSec;
  assert.ok(a.style === 'blend' && end >= 173.5 && end <= 178.1, `ends at ${end}`);
  const b = plan([[140, 190]], [[2, 14]]);
  assert.ok(b.style === 'blend' && b.mixInTrackTime < 3, `in at ${b.mixInTrackTime}`);
});

// two songs at 120 BPM: bars of 2 s, so a blend of 8 lasts 16. `bass`: where a song has bass (null: not measured);
// `late`: how far its beats lie after its grid, or a function of the beat's number
const tuned = ({ bass = () => 1, sung = null, late = 0, level = () => -10, intro = 0, bpm = 120 } = {}) => {
  const step = 0.1, beat = 60 / bpm, curve = (f) => ({ start: 0, step, values: Array.from({ length: 2000 }, (_, i) => f(i * step)) });
  const beats = (from) => ({ bpm, beats: Array.from({ length: 80 }, (_, i) => (Math.ceil(from / beat) + i) * beat + (typeof late === 'function' ? late(i) : late)), downbeats: [] });
  const voice = (from) => ({ startSec: from, fps: 10, curve: Array.from({ length: 600 }, (_, i) => +sung.some(([a, b]) => from + i / 10 >= a && from + i / 10 < b)) });
  return { bpm, beatIntervalSec: beat, firstDownbeatSec: 0, gridConfidence: 1, durationSec: 200, energyCurve: Array(40).fill(1), energy: 1, introEndSec: intro, outroStartSec: 180,
    keyName: 'C major', keyConfidence: 1, loudnessCurve: curve(level), bassCurve: bass && curve(bass), headBeats: beats(0), tailBeats: beats(160), ...(sung ? { vocals: [voice(0), voice(140)] } : {}) };
};
const mixOf = (A, from, to, pick) => A.plan({ fromId: 'a', toId: 'b', from, to, durationSec: 200, pos: 20, earliest: 25, ...(pick ? { pick } : {}) });
const bassFrom = (sec) => (t) => +(t >= sec);
// 8 bars from 180 s, the next song from its start
const PLACED = { bars: 8, window: { out: { bar: 0, sec: 180 }, in: { bar: 0, sec: 0 } } };
// a curve's value at a second
const valueAt = (c, t) => { const i = c.findIndex(([x]) => x > t); if (i < 0) return c[c.length - 1][1]; if (!i) return c[0][1]; const [[x0, v0], [x1, v1]] = [c[i - 1], c[i]]; return v0 + ((v1 - v0) * (t - x0)) / (x1 - x0); };

test('The bass swap waits for the bar where the next song\'s bass starts, a quarter to three quarters in', () => {
  const { A } = world();
  // [the next song's bass from, the playing song's until, the swap's bar]
  for (const [starts, ends, bar] of [[10, 200, 5], [9.2, 200, 5], [12, 200, 6], [15, 200, 6], [1, 181, 2]]) {
    const p = mixOf(A, tuned({ bass: (t) => +(t < ends) }), tuned({ bass: bassFrom(starts) }), PLACED), at = bar * 2, { out, in: inn } = p.curves;
    assert.deepEqual([p.swapAt, p.swapMoved], [bar / 8, 'for the bass'], `bass from ${starts} s`);
    // the playing song keeps its bass until then, and the next one has none before
    assert.ok(valueAt(out.highpassHz, at - 0.4) < 21 && valueAt(out.highpassHz, at) > 190, `${starts}: the playing song's bass`);
    assert.ok(valueAt(inn.highpassHz, at - 0.4) > 190, `${starts}: the next song's bass`);
    if (bar < 4) continue;   // (its opening filter still covers the bass there)
    assert.ok(valueAt(inn.highpassHz, at) < 25, `${starts}: the next song's bass is in`);
    for (let t = 0; t <= at; t += 0.5) assert.ok(valueAt(out.gain, t) >= valueAt(inn.gain, t) - 0.01, `${starts}: the playing song is under the next at ${t} s`);
  }
  // (a next song placed to come in late is silent there: the swap stays)
  const late = { ...PLACED, window: { ...PLACED.window, in: { ...PLACED.window.in, delaySec: 9 } } };
  assert.deepEqual([4, undefined], [mixOf(A, tuned(), tuned({ bass: bassFrom(10) }), late)].map((p) => [p.swapAt * 8, p.swapMoved ?? undefined])[0]);
});
test('A mix style of Auto\'s stays the same when the swap waits, with its bass and faders at the later bar', () => {
  const { A } = world(), falls = { level: (t) => -10 - 0.4 * Math.max(0, t - 170) };
  for (const [style, from, to] of [['wave', {}, {}], ['melt', falls, {}], ['blend', { sung: [[140, 186]] }, { sung: [[2, 60]] }]]) {
    const usual = mixOf(A, tuned(from), tuned({ ...to, bass: bassFrom(8) })), p = mixOf(A, tuned(from), tuned({ ...to, bass: bassFrom(10) }));
    assert.deepEqual([usual.preset, usual.swapAt, usual.swapMoved], [style, 0.5, null]);
    assert.deepEqual([p.preset, p.swapAt, p.swapMoved], [style, 0.625, 'for the bass']);
    for (const [q, at] of [[usual, 8], [p, 10]]) {
      const { out, in: inn } = q.curves;
      assert.ok(valueAt(out.bassDb, at - 0.3) === 0 && valueAt(out.bassDb, at + 0.3) < -50, `${style}: the playing song's bass until ${at} s`);
      assert.ok(valueAt(inn.bassDb, at - 0.3) < -50 && valueAt(inn.bassDb, at + 0.3) === 0, `${style}: the next song's from ${at} s`);
      if (style !== 'melt') continue;
      assert.ok(valueAt(out.gain, at) === 1 && valueAt(out.gain, at + 1) < 1, `the playing song's fader until ${at} s`);
      assert.ok(valueAt(inn.gain, at - 1) < 1 && valueAt(inn.gain, at) === 1, `the next song's fader by ${at} s`);
      assert.ok(valueAt(out.highpassHz, at) === 20 && valueAt(out.highpassHz, at + 1) > 20 && valueAt(inn.highpassHz, at - 1) > 20 && valueAt(inn.highpassHz, at) === 20, `the filters turn at ${at} s`);
    }
  }
});
test('The bass swap stays where waiting saves under a second, or without both songs\' bass curves', () => {
  const { A } = world();
  for (const [from, to] of [[1, 0], [1, 4], [1, 8.8], [null, 10], [1, null]]) {
    const p = mixOf(A, tuned({ bass: from && (() => 1) }), tuned({ bass: to == null ? null : bassFrom(to) }), PLACED);
    assert.deepEqual([p.style, p.swapAt, p.swapMoved], ['blend', 0.5, null], `bass from ${to}`);
  }
});
test('The bass swap never waits for a bar the playing song sings on', () => {
  const { A } = world(), swap = (sung) => { const p = mixOf(A, tuned({ sung }), tuned({ bass: bassFrom(10) }), PLACED); return [p.swapAt, p.swapMoved]; };
  assert.deepEqual(swap([[189, 191.4]]), [0.75, 'for the bass'], 'sung at 190 s: the bar after it');
  assert.deepEqual(swap([[189, 200]]), [0.5, null], 'sung on every later bar');
});
test('A muffle and a drop-in keep their own bass swap', () => {
  const { A } = world(), sings = { sung: [[0, 60]], intro: 16 };
  // the playing song is silent a quarter and three quarters in; the next one's bass starts at the later of them
  const gaps = tuned({ sung: [[140, 191.5], [192.5, 195.7], [196.3, 200]] });
  for (const bass of [bassFrom(0), bassFrom(14)]) {
    const p = mixOf(A, gaps, tuned({ ...sings, bass }));
    assert.deepEqual([p.shape, p.swapAt, p.swapMoved], ['muffle', 0.25, 'off a sung line, -1 bar']);
  }
  const d = mixOf(A, tuned({ sung: [[140, 193]] }), tuned({ ...sings, bass: bassFrom(3) }));
  assert.deepEqual([d.shape, d.swapAt, d.swapMoved], ['dropin', null, null]);
});

test('Beats steadily 40 ms early or 50 ms late in a blend are a gap to close, up to 120 ms', () => {
  const { A } = world(), gap = (late, from = {}, to = {}) => mixOf(A, tuned(from), tuned({ intro: 20, late, ...to })).beatGap;
  for (const late of [-0.042, 0.052, -0.08, 0.08, -0.117, 0.117]) assert.ok(Math.abs(gap(late) - late) < 0.001, `${late} s: ${gap(late)}`);
  for (const late of [0, -0.037, 0.047, -0.123, 0.123]) assert.equal(gap(late), undefined, `${late} s`);
  // the playing song off its grid instead: the other sign
  assert.ok(Math.abs(gap(0, { late: 0.08 }) + 0.08) < 0.001);
  // in the next song's own seconds, where it is sped up to match
  assert.ok(Math.abs(gap(0.1, {}, { bpm: 115.5 }) - 0.1) < 0.001, `sped up: ${gap(0.1, {}, { bpm: 115.5 })}`);
  // and with both songs at a playlist speed
  const fast = A.plan({ fromId: 'a', toId: 'b', from: tuned(), to: tuned({ intro: 20, late: 0.08 }), durationSec: 200, pos: 20, earliest: 25, speed: { out: 1.2, in: 1.2 } });
  assert.ok(Math.abs(fast.beatGap - 0.08) < 0.001, `at x1.2: ${fast.beatGap}`);
});
test('No beat gap from unsteady beats, from fewer than 8, or to a start before 0:00', () => {
  const { A } = world(), wobble = (by) => (i) => 0.08 + by * ((i % 3) - 1);
  assert.ok(Math.abs(mixOf(A, tuned(), tuned({ late: wobble(0.012) })).beatGap - 0.08) < 0.001, '12 ms around the gap is steady');
  assert.equal(mixOf(A, tuned(), tuned({ late: wobble(0.018) })).beatGap, undefined, '18 ms is not');
  // only the first `n` beats of a side measured inside the blend
  const few = (nOut, nIn) => { const a = tuned(), b = tuned({ late: 0.08 }), o = mixOf(A, a, b).mixOutTrackTime; a.tailBeats.beats = a.tailBeats.beats.filter((t) => t >= o).slice(0, nOut); b.headBeats.beats = b.headBeats.beats.slice(0, nIn); return mixOf(A, a, b).beatGap; };
  assert.ok(few(80, 8) > 0 && few(8, 80) > 0);
  assert.deepEqual([few(80, 7), few(7, 80)], [undefined, undefined]);
  const early = (intro) => mixOf(A, tuned(), tuned({ late: -0.08, intro }));
  assert.deepEqual([early(0).mixInTrackTime, early(0).beatGap], [0, undefined]);
  assert.ok(early(20).mixInTrackTime > 0 && early(20).beatGap < 0);
});
test('A playing song with a beat measured only one time in three gives the same gap, the same way round', () => {
  const { A } = world();
  for (const late of [0.08, -0.08]) {
    const from = tuned(); from.tailBeats.beats = from.tailBeats.beats.filter((_, i) => i % 3 === 0);
    const { beatGap } = mixOf(A, from, tuned({ late, intro: 20 }));
    assert.ok(Math.abs(beatGap - late) < 0.001, `${late}: ${beatGap}`);
  }
});

test('The kick lock closes the beat gap only where the kicks say nothing, and never moves a start placed in the editor', () => {
  const { A } = world(), rate = 3000, beat = 0.5, gap = 0.1;
  // a kick on every beat, `late` seconds after it, and one of `half` its strength between the beats; none: silence
  const kicks = (late, half = 0) => { const d = new Float32Array(rate * 40); if (late != null) for (const [at, v] of [[late, 1], [late + beat / 2, half]]) for (let k = 0; k * beat + at + 0.1 < 40; k++) for (let i = 0; i < rate * 0.08; i++) d[Math.round((k * beat + at) * rate) + i] += v * Math.sin((2 * Math.PI * 60 * i) / rate) * Math.exp(-i / (rate * 0.02)); return { data: d, rate, origin: 0 }; };
  const m = { style: 'blend', beatSec: beat, bars: 4, durationSec: 8, mixOutTrackTime: 16, mixInTrackTime: 8, rate: 1, outRate: 1 };
  const lock = (inn, extra = {}) => plain(A.kickLock({ ...m, beatGap: gap, ...extra }, kicks(0), inn));
  assert.deepEqual(lock(kicks(null)), { shift: gap, beats: true, score: null }, 'no clear kick');
  assert.ok(!lock(kicks(null), { beatGap: undefined }).shift, 'no gap measured, no move');
  const far = lock(kicks(gap));
  assert.ok(far.shift === gap && far.score < 0.3, `kicks that don't match as planned: ${far.score}`);
  // the kicks' own answer: they fit already, well enough, or a few ms on
  for (const inn of [kicks(0), kicks(0, 0.7)]) assert.ok(!lock(inn).shift && lock(inn).score > 0.3, `match ${lock(inn).score}`);
  assert.ok(Math.abs(lock(kicks(0.02)).shift - 0.02) < 0.004, `${lock(kicks(0.02)).shift}`);
  // a start placed in the editor, on a plan as made
  assert.ok(!lock(kicks(null), { windowIn: true }).shift);
  const p = mixOf(A, tuned(), tuned({ late: 0.08 }), PLACED);
  assert.ok(p.beatGap > 0 && !A.kickLock(p, kicks(null), kicks(null)).shift);
});

test('One blend can both wait for the bass and close its beat gap', () => {
  const { A } = world(), p = mixOf(A, tuned(), tuned({ bass: bassFrom(10), late: 0.08 }));
  assert.deepEqual([p.swapAt, p.swapMoved, p.mixInTrackTime], [0.625, 'for the bass', 0]);
  const silent = { data: new Float32Array(3000 * 200), rate: 3000, origin: 0 }, k = A.kickLock(p, silent, silent);
  assert.ok(Math.abs(k.shift - 0.08) < 0.001 && k.beats, `${k.shift}`);
});
