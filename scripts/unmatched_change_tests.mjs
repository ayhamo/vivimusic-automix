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
  const { out: [, hi] } = A.windowLimits(moved, cur, next, 25);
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
// a next song that opens quietly until `quiet`, with no beat there (or with one: `bass`)
const opens = (quiet, { bass = false, sung = null } = {}) => { const s = song(80, 200, { level: (t) => (t < quiet ? -25 : -10), sung }); if (!bass) s.bassCurve.values = s.bassCurve.values.map((v, i) => (i * 0.1 < quiet ? 0 : v)); return s; };
test('a next song that opens quietly starts under the end of the playing one, its full part shortly before that', () => {
  for (const quiet of [4, 8, 13]) {
    const p = plan(song(120, 200), opens(quiet));
    assert.equal(p.segue, true);
    const fullAt = p.mixOutTrackTime + quiet - p.mixInTrackTime;
    // (2 s before by the averages the planner reads, which see the full part coming about a second ahead)
    assert.ok(fullAt > 197 && fullAt < 199.5, `${quiet} s: full at ${fullAt}`);
    // the playing song stays at full level that long, then fades; the next one is never held back
    const at = (t) => p.curves.out.gain.filter(([x]) => x <= t).pop()[1];
    assert.ok(at(p.leadSec - 0.2) > 0.99 && at(p.durationSec) < 0.01, 'the playing song\'s fade');
    assert.ok(p.curves.in.gain.every(([t, v]) => t < 0.1 || v > 0.99));
    assert.ok(p.mixOutTrackTime + p.durationSec <= 200);
  }
});
test('not with an opening that is too long, has a beat, or is sung over the playing song\'s last line', () => {
  const cur = song(120, 200, { sung: [[150, 199]] });
  for (const next of [opens(20), opens(8, { bass: true }), opens(8, { sung: [[0, 8]] })]) assert.ok(!plan(cur, next).leadSec);
  assert.ok(plan(cur, opens(8, { sung: [[20, 60]] })).leadSec > 8);
});
test('nothing opens quietly under a song that has gone quiet itself', () => {
  const p = plan(song(120, 200, { level: (t) => (t < 170 ? -10 : -28) }), opens(8));
  assert.ok(!p.leadSec, p.reason);
});
test('a quiet opening moved by hand keeps its place and kind; with the opening skipped, the two fade across', () => {
  const cur = song(120, 200), next = opens(8), own = plan(cur, next), D = own.durationSec, at = own.mixOutTrackTime;
  const move = (out, sec = own.mixInTrackTime, earliest = 25) => A.plan({ fromId: 'a', toId: 'b', from: cur, to: next, durationSec: 200, pos: earliest - 5, earliest, pick: { window: { out: { bar: 0, sec: out }, in: { bar: 0, sec } } } });
  assert.equal(move(at - 3).leadSec, own.leadSec);
  assert.ok(Math.abs(move(at - 3).mixOutTrackTime - at + 3) < 1e-6);
  // later than the plan's own place, with the playing song already past that
  const late = move(at + 0.2, undefined, at + 0.1);
  assert.equal(late.leadSec, own.leadSec);
  const skipped = move(at, 20);
  assert.ok(!skipped.leadSec && !skipped.segue && skipped.durationSec === D);
  assert.ok(skipped.curves.out.gain.some(([t, v]) => t < D * 0.6 && v < 0.8), 'the playing song fades from the start');
});
test('the next song is at full level within 15 ms, however long the change', () => {
  const p = plan(song(120, 200), opens(13)), [rise, fall] = A.fadeGains(p, p.durationSec);
  assert.equal(rise.length, fall.length);
  assert.ok(p.durationSec / (rise.length - 1) <= 0.0121, `${rise.length} samples over ${p.durationSec} s`);
  assert.equal(rise[1], 1);
});
test('on the player: a late start holds the playing song that much shorter, and another song than planned gets a plain fade', () => {
  const pull = (name) => player.match(new RegExp(`const ${name} = (.*);`))[1], D = 12;
  const { asStarted, heardUntil } = new Function(`const asStarted = ${pull('asStarted')}, heardUntil = ${pull('heardUntil')}; return { asStarted, heardUntil };`)();
  const m = { segue: true, leadSec: 9 }, late = asStarted(m, true, 3), other = asStarted(m, false, 0);
  assert.equal(heardUntil(m, D), 9);
  assert.equal(heardUntil(late, D - 3), 6);
  assert.equal(heardUntil(other, D), D / 2);
  const [rise] = A.fadeGains(other, D);
  assert.ok(rise[Math.round(rise.length / 4)] < 0.5, 'the other song fades in');
  assert.match(player, /gainCurves\(asStarted\(m, matched, skip\), style, D\)/);
  assert.match(player, /live\.handoffAt = t0 \+ heardUntil\(asStarted\(m, matched, skip\), D\)/);
});
test('a quiet opening moved by hand never runs past the playing song, however late, at any playlist speed', () => {
  const cur = song(120, 200), next = opens(13);
  for (const [out, earliest] of [[180, 196.5], [192, 189.5], [1e3, 25]]) for (const speed of [null, { out: 1.05, in: 1 }, { out: 1.5, in: 0.9 }]) {
    const p = A.plan({ fromId: 'a', toId: 'b', from: cur, to: next, durationSec: 200, pos: earliest - 4.5, earliest, speed, pick: { window: { out: { bar: 0, sec: out } } } });
    assert.ok(!p.leadSec || p.mixOutTrackTime + p.durationSec * (speed?.out || 1) <= 200, `${out} from ${earliest}: ${p.mixOutTrackTime} + ${p.durationSec}`);
    // (asked for later than it can go: it plays at the overview's own limit)
    if (out === 1e3) assert.ok(p.leadSec && Math.abs(p.mixOutTrackTime - A.windowLimits(p, cur, next, earliest).out[1]) < 1e-6);
  }
});
test('a next song that is hardly longer than its quiet opening is left alone', () => {
  const next = song(80, 16, { level: (t) => (t < 13 ? -25 : -10) });
  next.bassCurve.values = next.bassCurve.values.map((v, i) => (i < 130 ? 0 : v));
  assert.ok(!plan(song(120, 200, { level: (t) => (t < 190 ? -10 : -10 - 3 * (t - 190)) }), next).leadSec);
});
test('at a playlist speed the full part still comes just before the ending', () => {
  const next = opens(8), p = A.plan({ fromId: 'a', toId: 'b', from: song(120, 200), to: next, durationSec: 200, pos: 20, earliest: 25, speed: { out: 1.05, in: 0.96 } });
  const full = p.mixOutTrackTime + ((8 - p.mixInTrackTime) / 0.96) * 1.05;
  assert.ok(full > 197 && full < 199.5, `full at ${full}`);
  assert.ok(Math.abs((p.leadSec - 2) * 0.96 - (plan(song(120, 200), next).leadSec - 2)) < 1e-6, 'the opening takes longer at x0.96');
  assert.ok(p.mixOutTrackTime + p.durationSec * 1.05 <= 200);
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
test('a plain hand-over moved by hand that no longer fits is planned again from there; one that fits keeps its length', () => {
  const cur = { ...song(120, 200), gridConfidence: 0 }, next = song(120, 200);
  const at = (earliest, out) => A.plan({ fromId: 'a', toId: 'b', from: cur, to: next, durationSec: 200, pos: earliest - 5, earliest, ...(out ? { pick: { window: { out: { bar: 0, sec: out } } } } : {}) });
  const own = at(25);
  assert.ok(own.handoff && !own.segue && !own.leadSec, own.reason);
  // `over`: how far past its last place (it ends with the song) the change can start at the earliest
  const last = 200 - own.durationSec, moved = (over) => at(last + over, 190);
  for (const p of [at(25, 180), at(last - 3, 190), moved(0), moved(0.3)]) assert.ok(p.handoff && p.durationSec === own.durationSec, `${p.mixOutTrackTime} + ${p.durationSec}`);
  assert.equal(at(25, 180).mixOutTrackTime, 180);
  for (const over of [0.5, 0.8, 1]) {
    const p = moved(over), auto = at(last + over);
    assert.ok(p.handoff && p.durationSec < own.durationSec);
    assert.deepEqual([p.mixOutTrackTime, p.durationSec], [auto.mixOutTrackTime, auto.durationSec], `${over} s over`);
    assert.ok(p.mixOutTrackTime + p.durationSec <= 200, `ends at ${p.mixOutTrackTime + p.durationSec}`);
  }
});
