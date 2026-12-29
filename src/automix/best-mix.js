// Vivimusic Web+: Best Mix (spec/automix/best-mix.md), the queue order for the best transitions, as
// pure functions for the content script (src/automix/crossfade.js) and scripts/best_mix_tests.mjs.
'use strict';

(() => {
  const EDGE_SEC = 30;             // §3: a head is the first 30 s, a tail the last 30 s
  const MAX_SONGS = 50;            // §2
  const DRAW = 100;                // §9.2: the songs drawn for one block
  const STYLE_CLASH = 0.9;         // §4
  const MAX_TEMPO_GAP = 0.12;     // the planner's beat-match limit (automix.js V2_MAX_STRETCH; 8% until 2026-12-01)
  const PLAY_OUT = 20, BEAT_MATCH = 9;
  const PLANS_PER_SONG = 3;        // §6
  const MAX_MOVE = 3;              // §5
  const SAME_SONG = 1000;   // §4: a song after another copy of itself
  // §4: a pair with a saved mix: so far under every other cost that no saving elsewhere splits it (at -1 the search,
  // which moves 3 songs at most, left one in five of them split; at -30 none)
  const SAVED = -30;
  const PLANNED = { clean: 0, warned: 4, bridge: 8, fade: 12, handoff: 20, failed: 40 };   // §6
  const VOCAL_SUNG = 0.25, MIN_VOCAL_COVER_SEC = 10;
  const APPLE_SUNG = new Set(['low', 'medium', 'high', 'very-high']);
  const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];   // tonic pitch class (C = 0) → number
  const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];

  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const num = (x) => (Number.isFinite(x) ? x : null);

  // ── §3 summaries ──
  function edgeSpan(durationSec, tail) { return tail ? [Math.max(0, durationSec - EDGE_SEC), durationSec] : [0, Math.min(durationSec, EDGE_SEC)]; }

  function loudnessOver(curve, [a, b]) {
    if (!curve?.values?.length || !(curve.step > 0)) return null;
    let s = 0, n = 0;
    for (let i = 0; i < curve.values.length; i++) {
      const t = curve.start + i * curve.step;
      if (t < a || t >= b) continue;
      s += 10 ** (curve.values[i] / 10); n++;
    }
    return n && s > 0 ? 10 * Math.log10(s / n) - 0.691 : null;
  }

  function energyOver(a, [from, to]) {
    const c = a.energyCurve;
    if (!c?.length || !(a.energy > 0) || !(a.durationSec > 0)) return null;
    const w = a.durationSec / c.length;
    const i0 = Math.max(0, Math.min(c.length - 1, Math.floor(from / w)));
    const i1 = Math.max(i0, Math.min(c.length - 1, Math.floor(Math.max(from, to - 1e-6) / w)));
    let s = 0; for (let i = i0; i <= i1; i++) s += c[i];
    return s / (i1 - i0 + 1) / a.energy;
  }

  function vocalOver(vocals, [a, b]) {
    if (!Array.isArray(vocals) || !vocals.length) return null;
    let covered = 0, sung = 0;
    const step = 0.1;
    for (let t = a; t < b; t += step) {
      let v = null;
      for (const w of vocals) { const i = Math.round((t - w.startSec) * w.fps); if (i >= 0 && i < w.curve.length && Number.isFinite(w.curve[i])) { v = w.curve[i]; break; } }
      if (v == null) continue;
      covered += step; if (v >= VOCAL_SUNG) sung += step;
    }
    return covered >= MIN_VOCAL_COVER_SEC ? sung / covered : null;
  }

  /** §3: head and tail summaries from our saved analysis. */
  function fromOurs(a) {
    const d = a.durationSec;
    const key = a.camelot && a.keyConfidence >= 0.5 ? { num: a.camelot.num, letter: a.camelot.letter } : null;
    const edge = (tail) => {
      const span = edgeSpan(d, tail);
      return {
        bpm: num(tail ? (a.tailGrid?.bpm ?? a.tailBeats?.bpm ?? a.bpm) : (a.headBeats?.bpm ?? a.bpm)),
        key, subBass: num(a.subBassRatio), loudness: loudnessOver(a.loudnessCurve, span),
        energy: energyOver(a, span), vocal: vocalOver(a.vocals, span),
      };
    };
    return { source: 'ours', head: edge(false), tail: edge(true) };
  }

  /** §3: head and tail summaries from Apple's analysis attributes (durationSec: Apple's length). */
  function fromApple(attrs, durationSec) {
    const beats = (attrs?.beats?.beatsInMilliseconds || []).filter(Number.isFinite).map((t) => t / 1000).sort((x, y) => x - y);
    const m = /^([A-Ga-g])([#♯b♭]*)$/.exec(String(attrs?.key?.main?.tonic || '').trim());
    let key = null;
    if (m && (attrs.key.main.mode === 'major' || attrs.key.main.mode === 'minor')) {
      const pc = ((({ C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 })[m[1].toUpperCase()] + [...m[2]].reduce((s, c) => s + (c === '#' || c === '♯' ? 1 : -1), 0)) % 12 + 12) % 12;
      key = attrs.key.main.mode === 'minor' ? { num: CAMELOT_MINOR[pc], letter: 'A' } : { num: CAMELOT_MAJOR[pc], letter: 'B' };
    }
    const spans = (attrs?.vocalActivity || []).map((s) => [s.startInMilliseconds / 1000, s.endInMilliseconds / 1000, APPLE_SUNG.has(s.strength)]);
    const mainEnergy = attrs?.energy?.main;
    const edge = (tail) => {
      const span = edgeSpan(durationSec, tail), section = tail ? 'ending' : 'beginning';
      const b = beats.filter((t) => t >= span[0] && t <= span[1]);
      const gaps = []; for (let i = 1; i < b.length; i++) gaps.push(b[i] - b[i - 1]);
      const bpm = b.length >= 8 && median(gaps) > 0 ? 60 / median(gaps) : num(attrs?.bpm?.[section]);
      let sung = 0; for (const [x, y, s] of spans) if (s) sung += Math.max(0, Math.min(y, span[1]) - Math.max(x, span[0]));
      const e = attrs?.energy?.[section];
      return {
        bpm: bpm > 0 ? bpm : null, key, subBass: null, loudness: num(attrs?.loudness?.[section]?.value),
        energy: Number.isFinite(e) && mainEnergy > 0 ? e / mainEnergy : null,
        vocal: Array.isArray(attrs?.vocalActivity) && span[1] > span[0] ? sung / (span[1] - span[0]) : null,
      };
    };
    return { source: 'apple', head: edge(false), tail: edge(true) };
  }

  // ── §4 predicted cost ──
  function tempoGap(a, b) {
    if (!(a > 0) || !(b > 0)) return null;
    let r = b / a;
    while (r > 1.5) r /= 2;
    while (r < 0.67) r *= 2;
    return Math.max(Math.abs(r - 1), Math.abs(1 / r - 1));
  }

  /** §4's table: two Camelot keys → h. */
  function harmony(x, y) {
    const pc = (k) => (k.letter === 'A' ? CAMELOT_MINOR : CAMELOT_MAJOR).indexOf(k.num);
    const px = pc(x), py = pc(y);
    if (px < 0 || py < 0) return null;
    let d = Math.abs(px - py) % 12; d = Math.min(d, 12 - d);
    if (x.letter === y.letter) return [1, 0.3, 0.65, 0.4, 0.4, 0.85, 0][d];
    if (x.num === y.num) return 0.95;                         // relative
    if (px === py) return 0.7;                                 // parallel
    if (Math.abs(x.num - y.num) % 12 === 1 || Math.abs(x.num - y.num) % 12 === 11) return 0.6;
    return 0.3;
  }

  /** §4: the predicted cost of a tail into a head. */
  const predict = (tail, head) => parts(tail, head).cost;
  /** §4 and §6: the cost, and its part on top of its kind (the tempo gap's share and the soft terms). */
  function parts(tail, head) {
    if (!tail || !head) return { cost: 0, extra: 0 };
    const contrast = tail.subBass != null && head.subBass != null ? Math.abs(tail.subBass - head.subBass) : null;
    const gap = tempoGap(tail.bpm, head.bpm);
    let cost, base;
    if (gap != null && gap <= MAX_TEMPO_GAP) { base = BEAT_MATCH; cost = BEAT_MATCH + (0.5 * gap) / MAX_TEMPO_GAP; }
    else cost = base = PLAY_OUT;
    if (tail.key && head.key) { const h = harmony(tail.key, head.key); if (h != null) cost += 0.5 * (1 - h); }
    if (contrast != null) cost += 0.4 * Math.min(1, contrast / STYLE_CLASH);
    if (tail.energy != null && head.energy != null) cost += 0.3 * Math.min(1, Math.abs(tail.energy - head.energy) / 1.5);
    if (tail.loudness != null && head.loudness != null) cost += 0.3 * Math.min(1, Math.abs(tail.loudness - head.loudness) / 12);
    if (tail.vocal != null && head.vocal != null) cost += 0.35 * clamp01(2 * (tail.vocal - 0.5)) * clamp01(2 * (head.vocal - 0.5));
    return { cost, extra: cost - base };
  }

  /** §6 [PC]: a plan of src/automix/automix.js plan() as a cost. */
  function planned(p) {
    if (!p) return PLANNED.failed;
    if (p.fallback || (p.handoff && !p.segue)) return PLANNED.handoff;   // (a change as radio does it, `segue`: as the filter mix it is picked over)
    if (p.bridge) return PLANNED.bridge;
    // (a filter mix and an echo out play each song at its own tempo, on no shared beat)
    if (p.style === 'crossfade' || p.style === 'filter' || p.shape === 'echo') return PLANNED.fade;
    if (p.style === 'blend') return p.warnings?.length || p.shape ? PLANNED.warned : PLANNED.clean;
    return PLANNED.handoff;
  }

  /** §4: a pair's override (normalized) that is a mix of its own: a preset or a place, not "No transition", nor only a length, a beat match or a song's speed. */
  const isMix = (ov) => !!ov && ov.preset !== 'none' && !!(ov.preset || ov.window);

  // ── §5 the search ──
  const pathCost = (order, start, pair) => (order.length ? start[order[0]] : 0) + order.slice(1).reduce((s, j, k) => s + pair[order[k]][j], 0);

  function nearest(start, pair) {
    const left = start.map((_, i) => i), order = [];
    let prev = null;
    while (left.length) {
      let bi = 0;
      for (let k = 1; k < left.length; k++) {
        const c = prev == null ? start[left[k]] : pair[prev][left[k]], cb = prev == null ? start[left[bi]] : pair[prev][left[bi]];
        if (c < cb) bi = k;
      }
      // a row of saved mixes is entered at its first song: entered in the middle, the moves below (3 songs at
      // most) can't always join its parts again (a row of 25 was split in 34 of 40 sorts)
      if ((prev == null ? start[left[bi]] : pair[prev][left[bi]]) !== SAVED) {
        for (const seen = new Set([bi]); ;) {
          const lead = left.findIndex((i, k) => !seen.has(k) && pair[i][left[bi]] === SAVED);
          if (lead < 0) break;
          seen.add(bi = lead);
        }
      }
      prev = left.splice(bi, 1)[0]; order.push(prev);
    }
    return order;
  }

  /** §5: nearest neighbour (unless seeded), then Or-opt moves of 1-3 songs until none helps. */
  const optimize = (start, pair, seed = null) => drain(optimizeSteps(start, pair, seed));
  const drain = (steps) => { let r; while (!(r = steps.next()).done); return r.value; };
  // (a pause can be made after each move found)
  function* optimizeSteps(start, pair, seed = null) {
    let order = seed ? seed.slice() : nearest(start, pair);
    let best = pathCost(order, start, pair);
    const n = order.length;
    for (let improved = true; improved;) {
      improved = false;
      search: for (let len = 1; len <= Math.min(MAX_MOVE, n - 1); len++) {
        for (let from = 0; from + len <= n; from++) {
          for (let to = 0; to + len <= n; to++) {
            if (to === from) continue;
            const c = order.slice(), block = c.splice(from, len);
            c.splice(to, 0, ...block);
            const cost = pathCost(c, start, pair);
            if (cost + 1e-9 < best) { order = c; best = cost; improved = true; break search; }
          }
        }
      }
      if (improved) yield;
    }
    return order;
  }

  /**
   * §2, §5, §6: the new order of the upcoming songs.
   *   songs: [{ key, summary|null, plannable }]: the upcoming songs in queue order (the first 50 are used);
   *   before: the playing song's { summary|null, key, plannable };
   *   planPair(fromKey, toKey) -> cost (§6), called only for pairs whose songs are both plannable;
   *   saved(fromKey, toKey) -> whether the pair has a saved mix (§4): never planned.
   * Answers { order: [index into songs], planned, beatMatched, saved, sorted } or { refused }.
   */
  const sortQueue = (songs, before, planPair = null, saved = null) => drain(sortSteps(songs, before, planPair, saved));
  /** sortQueue as a generator, for a sort that lets the page breathe: a step is one pair's plan or one move of the search. */
  function* sortSteps(songs, before, planPair = null, saved = null) {
    const list = songs.slice(0, MAX_SONGS);
    if (list.filter((s) => s.summary).length < 3) return { refused: 'not enough songs with an analysis' };
    const order = [], stats = { planned: 0, beatMatched: 0, saved: 0 };
    let prev = before, run = [];
    for (let i = 0; i <= list.length; i++) {
      if (list[i]?.summary) { run.push(i); continue; }
      // a song without a summary keeps its place: the run before it is sorted on its own (as is the last one)
      if (run.length) order.push(...yield* sortRun(run, prev, list, planPair, saved, stats));
      run = [];
      if (i < list.length) { order.push(i); prev = list[i]; }
    }
    for (let i = MAX_SONGS; i < songs.length; i++) order.push(i);
    // §8: the pairs next to each other with a saved mix, songs without a summary too
    if (saved) order.slice(0, list.length).forEach((i, k) => { const a = k ? list[order[k - 1]] : before; if (a?.key != null && a.key !== list[i].key && saved(a.key, list[i].key)) stats.saved++; });
    return { order, sorted: list.filter((s) => s.summary).length, ...stats };   // §8: the songs with a summary
  }

  function* sortRun(run, prev, list, planPair, saved, stats) {
    const n = run.length;
    // §4: a song never follows itself or another copy of itself (the same video twice, or the playing song again)
    const same = (a, b) => a?.key != null && a.key === b.key;
    const start = run.map((i) => (same(prev, list[i]) ? SAME_SONG : prev?.summary ? predict(prev.summary.tail, list[i].summary.head) : 0));
    const pair = run.map((i) => run.map((j) => (i === j ? Infinity : same(list[i], list[j]) ? SAME_SONG : predict(list[i].summary.tail, list[j].summary.head))));
    const mine = new Set();   // "from>to" as in `done`: the pairs with a saved mix
    if (saved) {
      run.forEach((i, to) => {
        if (prev?.key != null && !same(prev, list[i]) && saved(prev.key, list[i].key)) { start[to] = SAVED; mine.add(`null>${to}`); }
        run.forEach((j, from) => { if (i !== j && !same(list[j], list[i]) && saved(list[j].key, list[i].key)) { pair[from][to] = SAVED; mine.add(`${from}>${to}`); } });
      });
    }
    let order = yield* optimizeSteps(start, pair);
    if (!planPair) return order.map((k) => run[k]);
    const done = new Map();   // "from>to" (indices into the run, from null: the song before) → its planned cost
    let budget = PLANS_PER_SONG * n;
    while (budget > 0) {
      const pending = [];
      order.forEach((to, k) => {
        const from = k ? order[k - 1] : null;
        const fromSong = from == null ? prev : list[run[from]], toSong = list[run[to]];
        const id = `${from}>${to}`;
        if (done.has(id) || mine.has(id) || !fromSong?.plannable || !toSong.plannable || same(fromSong, toSong)) return;
        pending.push([from, to, id]);
      });
      if (!pending.length) break;
      for (const [from, to, id] of pending.slice(0, budget)) {
        const fromKey = from == null ? prev.key : list[run[from]].key;
        let c;
        try { c = planPair(fromKey, list[run[to]].key); } catch { c = PLANNED.failed; }
        if (!Number.isFinite(c)) c = PLANNED.failed;
        done.set(id, c); stats.planned++;
        // the plan's cost, plus the prediction's part on top of its kind (§6), so pairs the planner mixes alike keep their order
        const fromSum = from == null ? prev.summary : list[run[from]].summary;
        const total = c + (fromSum ? parts(fromSum.tail, list[run[to]].summary.head).extra : 0);
        if (from == null) start[to] = total; else pair[from][to] = total;
        yield;
      }
      budget -= Math.min(budget, pending.length);
      order = yield* optimizeSteps(start, pair, order);
    }
    // the path's pairs the planner mixes on the beat (§8)
    order.forEach((to, k) => { const c = done.get(`${k ? order[k - 1] : null}>${to}`); if (c != null && c <= PLANNED.warned) stats.beatMatched++; });
    return order.map((k) => run[k]);
  }

  /**
   * §9.2: which of the drawn songs make the next block. The drawn songs without a summary take their
   * share of the block (as many as their share of the draw; they can't be judged, and the others go back
   * to the pool, so none is left out); the rest of the block is the ones with a summary, chained from the
   * song before the block, each next one the cheapest left (rule 4). Too few of those: more without.
   *   drawn: [{ key, summary|null }]: the songs drawn at random; before: { key, summary|null };
   *   saved(fromKey, toKey): as in sortQueue.
   * Answers { take: [index into drawn, in block order], rest: [index into drawn] }.
   */
  function pickBlock(drawn, before, n = MAX_SONGS, saved = null) {
    const blind = [], judged = [];
    drawn.forEach((s, i) => (s.summary ? judged : blind).push(i));
    if (drawn.length <= n) return { take: [...judged, ...blind], rest: [] };
    const share = Math.min(blind.length, Math.round((n * blind.length) / drawn.length));
    const room = n - share;
    const take = [];
    let cur = before;
    const left = judged.slice();
    while (take.length < room && left.length) {
      let best = 0, bestCost = Infinity;
      left.forEach((i, k) => {
        const c = cur?.key != null && cur.key === drawn[i].key ? SAME_SONG
          : cur?.key != null && saved?.(cur.key, drawn[i].key) ? SAVED
          : cur?.summary ? predict(cur.summary.tail, drawn[i].summary.head) : 0;
        if (c < bestCost) { bestCost = c; best = k; }
      });
      // a song another drawn one leads into by a saved mix: that one first, so the mix isn't cut in half
      for (const seen = new Set([best]); saved;) {
        const lead = left.findIndex((i, k) => !seen.has(k) && drawn[i].key !== cur?.key && saved(drawn[i].key, drawn[left[best]].key));
        if (lead < 0 || (cur?.key != null && saved(cur.key, drawn[left[best]].key))) break;
        seen.add(best = lead);
      }
      const [i] = left.splice(best, 1);
      take.push(i);
      cur = drawn[i];
    }
    const blindTaken = blind.slice(0, n - take.length);
    return { take: [...take, ...blindTaken], rest: [...left, ...blind.slice(blindTaken.length)] };
  }

  const api = { fromOurs, fromApple, predict, harmony, planned, isMix, optimize, sortQueue, sortSteps, pickBlock, MAX_SONGS, DRAW };
  // on window: in a Firefox content script globalThis is the script's own sandbox, not the window crossfade.js reads
  if (typeof window === 'object') window.__viviBestMix = api; else globalThis.__viviBestMix = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
