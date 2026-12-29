// Two songs whose beats can't be matched: the change as radio does it, and an echo out in the next song's beat.
//   node --test scripts/unmatched_change_tests.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const window = { addEventListener() {} };
vm.runInContext(fs.readFileSync(new URL('../src/automix/automix.js', import.meta.url), 'utf8'), vm.createContext({
  window, document: {}, console: { log() {} }, performance, setTimeout, clearTimeout, URL,
  chrome: { runtime: { getURL: (p) => 'x://t/' + p }, storage: { local: { get: (d, cb) => cb?.({ ...d }), set() {} }, onChanged: { addListener() {} } } },
}));
const A = window.__viviAutomix;

// `level`: the song's loudness at a second; `sung`: spans with a voice
function song(bpm, durationSec, { level = () => -10, sung = null } = {}) {
  const beat = 60 / bpm, step = 0.1, curve = (f) => ({ start: 0, step, values: Array.from({ length: Math.round(durationSec / step) }, (_, i) => f(i * step)) });
  const voice = (from, to) => ({ startSec: from, fps: 10, curve: Array.from({ length: Math.round((to - from) * 10) }, (_, i) => +sung.some(([a, b]) => from + i / 10 >= a && from + i / 10 < b)) });
  return {
    bpm, beatIntervalSec: beat, firstDownbeatSec: 0, gridConfidence: 1, durationSec, energyCurve: Array(40).fill(1), energy: 1,
    introEndSec: 0, outroStartSec: durationSec - 20, loudnessCurve: curve(level), bassCurve: curve((t) => (level(t) > -30 ? 1 : 0)),
    ...(sung ? { vocals: [voice(0, 60), voice(durationSec - 60, durationSec)] } : {}),
  };
}
const plan = (cur, next, pick) => A.plan({ fromId: 'aaaaaaaaaaa', toId: 'bbbbbbbbbbb', from: cur, to: next, durationSec: cur.durationSec, pos: 20, earliest: 25, ...(pick ? { pick } : {}) });
const fades = (from) => (t) => (t < from ? -10 : -10 - 8 * (t - from));   // 8 LU a second from `from` on

test('the next song starts at full level where the playing one has dropped 8 LU', () => {
  const p = plan(song(120, 200, { level: fades(190) }), song(80, 200));
  assert.equal(p.segue, true);
  assert.ok(Math.abs(p.mixOutTrackTime - 191) < 1.2, `out at ${p.mixOutTrackTime}`);
  assert.ok(p.durationSec >= 0.6 && p.durationSec <= 3);
  assert.equal(p.rate, 1);
  const g = p.curves.in.gain;
  assert.ok(g.every(([t, v]) => t < 0.1 || v > 0.99), 'full from the start');
});
// what crossfade.js makes of the plan: its own lines, run here
const player = fs.readFileSync(new URL('../src/automix/crossfade.js', import.meta.url), 'utf8');
test('a song that stops dead gets the change too, and the player lets it through', () => {
  const cur = song(120, 200), p = plan(cur, song(80, 200)), refuses = player.match(/if \((!\(p\.durationSec >= .*?\))\) \{ amxGiveUp/);
  assert.equal(p.segue, true);
  assert.ok(p.mixOutTrackTime > 199 && p.mixOutTrackTime + p.durationSec <= 200, `${p.mixOutTrackTime} + ${p.durationSec}`);
  assert.ok(refuses, "the player's limit on a mix's length wasn't found");
  assert.equal(new Function('p', `return ${refuses[1]}`)(p), false, `${p.durationSec} s is refused`);
  assert.equal(new Function('p', `return ${refuses[1]}`)({ durationSec: 0.9 }), true, 'another kind of mix still needs 1 s');
});
test('the next song is played at full level from the start, not only planned so', () => {
  const line = player.match(/const gainCurves = (.*);/);
  assert.ok(line, "the player's faders weren't found");
  const gains = new Function('window', 'djShape', `return ${line[1]}`)(window, () => assert.fail('no filters here'));
  const at = (g, D, t) => g[Math.round(t / D * (g.length - 1))];
  for (const D of [0.6, 3]) assert.ok(at(gains({ segue: true }, 'crossfade', D)[0], D, 0.02) > 0.99, `${D} s: full after 20 ms`);
  assert.ok(Math.abs(at(gains({}, 'crossfade', 3)[0], 3, 1.5) - Math.SQRT1_2) < 0.01, 'any other crossfade is still equal power');
});
test('the next song starts on the playing one\'s beat, counted on past its ending', () => {
  // `silent`: seconds before the next song's first sound. It is the sound that has to land on the beat, not the plan's start.
  for (const silent of [0, 0.3, 1.2]) for (const [bpm, from] of [[120, 190], [97, 189.3], [133, 190.7]]) {
    const next = song(bpm * 0.67, 200, { level: (t) => (t < silent - 0.01 ? -90 : -10) }), p = plan(song(bpm, 200, { level: fades(from) }), next);
    const beats = (p.mixOutTrackTime + silent - p.mixInTrackTime) / (60 / bpm);
    assert.equal(p.segue, true);
    assert.ok(Math.abs(beats - Math.round(beats)) < 0.06, `${bpm}, ${silent} s of silence: ${beats} beats`);
  }
});
test('moved by hand, it is still the same short change, where it was put', () => {
  const cur = song(120, 200, { level: fades(190) }), next = song(80, 200), own = plan(cur, next), at = own.mixOutTrackTime - 0.01;
  const moved = plan(cur, next, { window: { out: { bar: 0, sec: at }, in: { bar: 0, sec: own.mixInTrackTime } } });
  assert.equal(moved.segue, true);
  assert.ok(Math.abs(moved.mixOutTrackTime - at) < 1e-6 && moved.durationSec === own.durationSec, `${moved.mixOutTrackTime}, ${moved.durationSec} s`);
  // the overview lets it go as far as the planner does
  const [, hi] = A.windowLimits(moved, cur, next, 25);
  assert.ok(Math.abs(plan(cur, next, { window: { out: { bar: 0, sec: 1e3 } } }).mixOutTrackTime - hi) < 1e-6, `${hi}`);
  // a late start or cue jumps with it: the fade that plays them
  assert.ok(!plan(cur, next, { window: { out: { bar: 0, sec: 180 }, in: { bar: 0, sec: 5, delaySec: 1 } } }).handoff);
  assert.ok(!plan(cur, next, { window: { out: { bar: 0, sec: 180 } }, cues: { in: [[2, 30]] } }).handoff);
  // a length picked with it is another mix: that length
  const long = plan(cur, next, { bars: 4, window: { out: { bar: 0, sec: 180 } } });
  assert.ok(!long.segue && long.durationSec > 3, `${long.durationSec} s`);
});
test('silence at the head of the next song is skipped', () => {
  const p = plan(song(120, 200, { level: fades(190) }), song(80, 200, { level: (t) => (t < 1 ? -90 : -10) }));
  assert.equal(p.segue, true);
  assert.ok(p.mixInTrackTime > 0.4 && p.mixInTrackTime <= 1, `in at ${p.mixInTrackTime}`);
});
test('a next song that is quiet for long keeps the mix it had: no hole', () => {
  const p = plan(song(120, 200, { level: fades(190) }), song(80, 200, { level: (t) => (t < 8 ? -25 : -10) }));
  assert.ok(!p.segue);
});
test('songs that can be matched are not touched', () => {
  assert.ok(!plan(song(120, 200, { level: fades(190) }), song(122, 200)).segue);
});
test('an echo out repeats in the next song\'s beat, the first repeat on the catch', () => {
  // both sing to the end of the one and from the start of the other, and the next song starts too quietly for a radio change
  let seen = 0;
  for (const bpm of [80, 88, 150, 165]) {
    const cur = song(120, 200, { sung: [[140, 185.4], [186.1, 200]] }), next = song(bpm, 200, { level: (t) => (t < 8 ? -20 : -10), sung: [[0, 60]] }), p = plan(cur, next);
    if (p.echo) seen++; else continue;
    const beat = 60 / bpm, k = p.echo.delaySec / beat;
    assert.ok([0.5, 1, 2].some((x) => Math.abs(k - x) < 1e-6), `${bpm}: ${p.echo.delaySec}`);
    assert.ok(Math.abs(p.echo.preSec + p.echo.delaySec - p.echo.fromSec) < 1e-6);
    assert.ok(Math.abs(p.echo.beats * p.echo.delaySec - p.durationSec) < 1e-6, 'the echo lasts as long as the mix');
    assert.deepEqual([...p.curves.out.highpassHz[0]], [0, 20], 'the bass goes on the catch, not before it');
    assert.ok(p.curves.out.highpassHz.every(([t, hz]) => t < 0.1 || hz === 200), 'the echo has no bass under the next song');
    assert.ok(p.echo.feedSec <= p.echo.delaySec + 1e-6);
    assert.ok(Math.abs(p.echo.fromSec - 0.5) < 1e-6, 'the beat before the last is sung: only the last one is fed');
  }
  assert.ok(seen >= 3, `only ${seen} of 4 pairs got an echo`);
});
