// spec/automix/apple-cases.json against src/automix/apple-analysis.js (apple-analysis.md rules 4 and 5).
//   node scripts/apple_analysis_tests.mjs
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const A = require(ROOT + 'src/automix/apple-analysis.js');
const cases = JSON.parse(readFileSync(ROOT + 'spec/automix/apple-cases.json', 'utf8'));

// (then: the tempo moves after count beats, to then.stepMs for then.count more)
const beatList = ({ startMs, stepMs, count, then }) => {
  const b = Array.from({ length: count }, (_, i) => startMs + i * stepMs);
  if (then) for (let i = 1; i <= then.count; i++) b.push(b[count - 1] + i * then.stepMs);
  return b;
};
const barList = (beats, { every, fromBeat, plusMs }) => beats.filter((_, i) => i >= fromBeat && (i - fromBeat) % every === 0).map((t) => t + plusMs);
function envelope(beatsMs, pulses, durationSec) {
  const values = new Float32Array(Math.round(durationSec / 0.01));
  for (const p of pulses) for (const ms of beatsMs) {
    const t = ms / 1000;
    if (t < p.from || t >= p.to) continue;
    const i = Math.round((t + p.lagMs / 1000) / 0.01);
    if (i >= 0 && i < values.length && p.value > values[i]) values[i] = p.value;
  }
  return { start: 0, step: 0.01, values };
}

let failed = 0, passed = 0;
const check = (name, ok, detail) => { if (ok) passed++; else { failed++; console.log(`FAIL ${name}: ${detail}`); } };
const near = (a, b, tol) => (a == null || b == null ? a === b : Math.abs(a - b) <= tol);

for (const c of cases.offset) {
  const beats = beatList(c.beats);
  const attrs = { beats: { beatsInMilliseconds: beats, barsInMilliseconds: [] } };
  const r = A.checkOffset(attrs, envelope(beats, c.pulses, c.durationSec), { durationSec: c.durationSec, appleDurationSec: c.appleDurationSec });
  const e = c.expect;
  check(c.name, r.ok === e.ok, `ok ${r.ok}, expected ${e.ok} (${r.why})`);
  if (e.why) check(c.name, r.why === e.why, `why "${r.why}", expected "${e.why}"`);
  if (e.whyStartsWith) check(c.name, String(r.why).startsWith(e.whyStartsWith), `why "${r.why}"`);
  if ('offsetSec' in e) check(c.name, near(r.offsetSec, e.offsetSec, 0.006), `offset ${r.offsetSec}, expected ${e.offsetSec}`);
}

for (const c of cases.map) {
  const beats = beatList(c.beats);
  const attrs = { beats: { beatsInMilliseconds: beats, barsInMilliseconds: barList(beats, c.bars) }, key: { main: c.key } };
  const a = A.toAnalysis(attrs, { offsetSec: c.offsetSec, durationSec: c.durationSec });
  const e = c.expect, got = {
    bpm: a.bpm, beatIntervalSec: a.beatIntervalSec, firstDownbeatSec: a.firstDownbeatSec, gridConfidence: a.gridConfidence,
    tailGridBpm: a.tailGrid?.bpm, headBeatsFirst: a.headBeats?.beats[0], headBeatsDownbeatsFirst: a.headBeats?.downbeats[0],
    headBeatsConfidence: a.headBeats?.confidence, tailBeats: !!a.tailBeats, keyName: a.keyName,
    camelot: a.camelot ? a.camelot.num + a.camelot.letter : null, keyConfidence: a.keyConfidence,
  };
  for (const [k, v] of Object.entries(e)) {
    const ok = typeof v === 'number' ? near(got[k], v, 1e-6 * Math.max(1, Math.abs(v)) + 1e-9) : got[k] === v;
    check(`${c.name}: ${k}`, ok, `${got[k]}, expected ${v}`);
  }
}

for (const c of cases.vocals) {
  const [w] = A.vocalsOf({ vocalActivity: c.spans }, c.offsetSec, [c.window]);
  check(`${c.name}: fps`, w.fps === c.expect.fps, w.fps);
  check(`${c.name}: length`, w.curve.length === c.expect.length, w.curve.length);
  for (const [t, v] of c.expect.at) check(`${c.name}: at ${t} s`, near(w.curve[Math.round((t - c.window.startSec) * w.fps)], v, 1e-9), `${w.curve[Math.round((t - c.window.startSec) * w.fps)]}, expected ${v}`);
}

for (const c of cases.merge || []) {
  const ours = c.ours === 'ours-short' ? cases.mergeOursShort : cases.mergeOurs;
  const miss = A.missing(c.apple, c.durationSec);
  check(`${c.name}: models that run`, miss.beats === c.expect.missing.beats && miss.vocals === c.expect.missing.vocals, JSON.stringify(miss));
  const m = A.merge(ours, c.apple);
  const got = { bpm: m.bpm, keyName: m.keyName, camelot: m.camelot ? m.camelot.num + m.camelot.letter : null, keyConfidence: m.keyConfidence, tailBeatsBpm: m.tailBeats?.bpm ?? null, vocal0: m.vocals?.[0]?.curve[0] };
  for (const [k, v] of Object.entries(c.expect.fields)) check(`${c.name}: ${k}`, got[k] === v, `${got[k]}, expected ${v}`);
}

console.log(`apple analysis cases: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
