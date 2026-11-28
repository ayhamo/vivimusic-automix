// spec/automix/best-mix-cases.json against src/automix/best-mix.js (best-mix.md rules 4-6).
//   node scripts/best_mix_tests.mjs
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const B = require(ROOT + 'src/automix/best-mix.js');
const cases = JSON.parse(readFileSync(ROOT + 'spec/automix/best-mix-cases.json', 'utf8'));

let passed = 0, failed = 0;
const check = (name, ok, detail) => { if (ok) passed++; else { failed++; console.log(`FAIL ${name}: ${detail}`); } };
const edge = (e) => ({ bpm: null, key: null, subBass: null, loudness: null, energy: null, vocal: null, ...e });

for (const c of cases.predict) {
  const got = B.predict(edge(c.tail), edge(c.head));
  check(c.name, Math.abs(got - c.cost) <= 1e-6, `${got}, expected ${c.cost}`);
}
for (const [x, y, h] of cases.harmony) {
  const got = B.harmony(x, y);
  check(`harmony ${x.num}${x.letter} ${y.num}${y.letter}`, got === h, `${got}, expected ${h}`);
}
for (const c of cases.optimize) {
  const pair = c.pair.map((row) => row.map((v) => (v == null ? Infinity : v)));
  const got = B.optimize(c.start, pair);
  check(c.name, JSON.stringify(got) === JSON.stringify(c.order), `${JSON.stringify(got)}, expected ${JSON.stringify(c.order)}`);
}
for (const c of cases.sort) {
  const sum = (s) => (s ? { head: edge(s.head), tail: edge(s.tail) } : null);
  const songs = c.songs.map((s) => ({ key: s.key, summary: sum(s.summary), plannable: !!c.plans && !!s.summary }));
  const before = c.before ? { key: c.before.key, summary: sum(c.before.summary), plannable: !!c.plans && !!c.before.summary } : null;
  let calls = 0;
  const planPair = c.plans ? (a, b) => { calls++; const v = c.plans[`${a}>${b}`]; if (v == null) throw new Error('not plannable'); return v; } : null;
  const r = B.sortQueue(songs, before, planPair);
  if (c.refused) { check(c.name, r.refused === c.refused, `refused ${r.refused}`); continue; }
  const got = r.order?.map((i) => songs[i].key);
  check(c.name, JSON.stringify(got) === JSON.stringify(c.order), `${JSON.stringify(got)}, expected ${JSON.stringify(c.order)}`);
  if ('planned' in c) check(`${c.name}: plans`, r.planned === c.planned && calls === c.planned, `${r.planned} (${calls} calls), expected ${c.planned}`);
}
console.log(`best mix cases: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
