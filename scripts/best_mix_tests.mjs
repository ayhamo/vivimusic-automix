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
// rule 9.2 (2026-12-02): the block taken from the songs drawn at random
{
  // a song at `bpm` (120 BPM songs chain on the beat; 70 and 200 are play-outs from them)
  const at = (key, bpm) => ({ key, summary: { head: edge({ bpm }), tail: edge({ bpm }) } });
  const blind = (key) => ({ key, summary: null });
  const before = at('now', 120);
  const drawn = [at('slow1', 70), at('a', 121), blind('x'), at('fast', 200), at('b', 119), blind('y'), at('c', 120), at('slow2', 72)];
  const { take, rest } = B.pickBlock(drawn, before, 5);
  const keys = (ix) => ix.map((i) => drawn[i].key);
  // 2 of 8 drawn have no summary: their share of 5 is 1 (rounded)
  check('pickBlock: the songs that chain best from the song before, then the ones with no summary at their share',
    JSON.stringify(keys(take)) === JSON.stringify(['c', 'a', 'b', 'slow1', 'x']), JSON.stringify(keys(take)));
  check('pickBlock: the others go back to the pool, none lost or twice',
    JSON.stringify(keys(rest).sort()) === JSON.stringify(['fast', 'slow2', 'y']) && new Set([...take, ...rest]).size === drawn.length, JSON.stringify(keys(rest)));
  const few = B.pickBlock([at('d', 120), blind('p'), blind('q'), blind('r'), blind('s'), blind('t')], before, 4);
  check('pickBlock: too few with a summary: more songs with no summary fill the block',
    JSON.stringify(few.take) === '[0,1,2,3]', JSON.stringify(few));
  const all = B.pickBlock(drawn.slice(0, 4), before, 5);
  check('pickBlock: fewer drawn than a block: all of them', all.take.length === 4 && !all.rest.length, JSON.stringify(all));
  const noData = B.pickBlock(Array.from({ length: 8 }, (_, i) => blind('n' + i)), before, 5);
  check('pickBlock: none with a summary: the first 5 drawn (they are drawn at random)', JSON.stringify(noData.take) === '[0,1,2,3,4]' && noData.rest.length === 3, JSON.stringify(noData));
  const again = B.pickBlock([at('now', 120), at('d', 120), at('e', 120)], before, 2);
  check('pickBlock: a copy of the song before never comes right after it', again.take[0] !== 0, JSON.stringify(again));
  check('pickBlock: draws 100, blocks of 50', B.DRAW === 100 && B.MAX_SONGS === 50, `${B.DRAW} ${B.MAX_SONGS}`);
}
console.log(`best mix cases: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
