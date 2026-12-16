// The phone's and BitChord's Automix engine findings (cross-app audit, 2026-11-26), checked on the PC:
// functions of src/automix/crossfade.js run alone with just enough of their world.
// Run: node scripts/automix_engine_audit_tests.mjs (exits 1 on a failure)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const xf = readFileSync(new URL('../src/automix/crossfade.js', import.meta.url), 'utf8');
const between = (src, from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a + from.length); assert.ok(a >= 0 && b > a, `${from} .. ${to}`); return src.slice(a, b); };

test('B2-6: the lyrics stay on the playing song until a late entry brings the next one in', () => {
  // the hold, as crossfade.js exports it on window.__viviCrossfade
  const hold = (live, now) => {
    const ctx = vm.createContext({ live, graph: () => ({ ctx: { currentTime: now } }) });
    return vm.runInContext('({' + between(xf, 'lyricsHold: () =>', 'status: () =>') + '}).lyricsHold()', ctx);
  };
  const base = { phase: 'mixing', oldId: 'a', aPos: 100, T: 10, t0: 20, mixStart: 20, mixEnd: 28, handoffAt: 24 };
  // no late entry: up to the blend's middle
  assert.equal(hold({ ...base, mix: { style: 'blend' } }, 23.9)?.id, 'a');
  assert.equal(hold({ ...base, mix: { style: 'blend' } }, 24), null);
  // B comes in 6 s into the mix: its lyrics wait for that, not the middle (the player plays its pre-roll before)
  const late = { ...base, mix: { style: 'blend', inDelaySec: 6 } };
  assert.deepEqual({ ...hold(late, 25) }, { id: 'a', timeSec: 115 });
  assert.equal(hold(late, 25.99)?.id, 'a');
  assert.equal(hold(late, 26), null);
  // a short late entry, before the middle: the middle still decides
  assert.equal(hold({ ...base, mix: { style: 'blend', inDelaySec: 1 } }, 23.9)?.id, 'a');
  assert.equal(hold({ ...base, mix: { style: 'blend', inDelaySec: 1 } }, 24), null);
  // no mix: nothing held
  assert.equal(hold(null, 25), null);
});

// driveLive in the 'asked' phase before Next, with a fake world around it
function drive(live, { now = 15, enabled = true } = {}) {
  const calls = [];
  const v = { paused: false, currentTime: 100 + (now - 10), volume: 1, muted: false };
  const ctx = vm.createContext({
    live, st: { id: 'a', off: 0, rep: false, next: live.mix?.nextId || 'b' },
    seconds: () => 6, clockStalled: () => false, CLOCK_STOPPED: 'the audio clock stopped', AD_GRACE: 2,
    abortLive: (why) => calls.push('abort ' + why), askNext: () => calls.push('next'),
    performance: { now: () => 0 }, window: { __viviAutomix: { isEnabled: () => enabled } },
  });
  vm.runInContext(between(xf, 'function mixLevel(', 'const remaining0') + '\ndriveLive(g, v);', Object.assign(ctx, { g: { ctx: { currentTime: now }, video: v }, v }));
  return calls;
}

test('B2-7: Automix switched off while its mix is armed and not yet heard calls the mix off, unmarked', () => {
  const armed = () => ({ phase: 'asked', askedAt: 0, oldId: 'a', T: 10, aPos: 100, askAt: 30, t0: 20, mix: { style: 'blend', nextId: 'b' }, k: 1, volRef: 1, muted: false });
  assert.deepEqual(drive(armed(), { enabled: false }), ['abort automix switched off']);
  assert.deepEqual(drive(armed(), { enabled: true }), [], 'on: the mix waits for its Next');
  // already heard (the incoming deck's blend starts at t0, before Next): it plays to its end
  assert.deepEqual(drive(armed(), { now: 21, enabled: false }), []);
  // a plain crossfade is not Automix's
  assert.deepEqual(drive({ ...armed(), mix: null, t0: undefined }, { enabled: false }), []);
  assert.match(between(xf, 'const BY_LISTENER', ']);'), /'automix switched off'/, 'not marked as the song failing');
});

test("BitChord loop flags: a soft stop's late stop never lands on the loop decks a new loop mix has taken", () => {
  const run = (liveAfter) => {
    const stops = [], timers = [];
    const loopDecks = [{ stop: () => stops.push(0) }, { stop: () => stops.push(1) }];
    const p = { cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} };
    const ctx = vm.createContext({ loopDecks, deckOut: { context: { currentTime: 5 }, gain: p }, live: null, setTimeout: (f) => timers.push(f) });
    vm.runInContext(between(xf, 'function stopLoopDecks(', 'function finishLive(') + '\nstopLoopDecks(true);', ctx);
    assert.deepEqual(stops, [], 'not at once: it fades first');
    ctx.live = liveAfter;
    timers.forEach((f) => f());
    return stops;
  };
  assert.deepEqual(run(null), [0, 1], 'no new mix: both decks stop');
  assert.deepEqual(run({ mix: { style: 'blend' } }), [0, 1], 'a blend does not use them');
  assert.deepEqual(run({ mix: { style: 'loop' } }), [], 'a new loop mix keeps them');
});

test("BitChord 1b #4: a playlist speed's rate, once off the player, never takes the user's own speed back to x1", () => {
  // the speed block of the tick, with the player, the song's want and the rate last set
  const body = between(xf, 'const want = window.__viviAutomix', 'const eligible');
  const tickOnce = (ctx) => vm.runInContext('{' + body + '}', ctx);
  const ctx = vm.createContext({ live: null, gliding: false, st: { id: 'a' }, speedSet: 0, log() {},
    off1: (s) => Math.abs(s - 1) >= 1e-4, window: { __viviAutomix: { isEnabled: () => true } } });
  ctx.v = { playbackRate: 1 };
  ctx.speedOf = () => 1.08;
  tickOnce(ctx);
  assert.equal(ctx.v.playbackRate, 1.08, 'the song plays at its playlist speed');
  // the next song has none: back to x1
  ctx.speedOf = () => 1;
  tickOnce(ctx);
  assert.equal(ctx.v.playbackRate, 1);
  // a song at x1.08, the user then sets x1.25, then x1.08 on a song with no playlist speed: theirs stays
  ctx.speedOf = () => 1.08; tickOnce(ctx);
  ctx.v.playbackRate = 1.25; ctx.speedOf = () => 1; tickOnce(ctx);
  assert.equal(ctx.v.playbackRate, 1.25);
  ctx.v.playbackRate = 1.08; tickOnce(ctx);
  assert.equal(ctx.v.playbackRate, 1.08, "the user's x1.08 is not the rate this code set");
  // and a song with a playlist speed doesn't take it over either
  ctx.speedOf = () => 0.97; tickOnce(ctx);
  assert.equal(ctx.v.playbackRate, 1.08);
});

const ov = readFileSync(new URL('../src/automix-overview.js', import.meta.url), 'utf8');
test('BitChord 3a #8, #10: Reset to Auto drops a Draw waiting on a loop mix; an emptied "B in after" saves nothing', () => {
  assert.match(between(ov, "reset.addEventListener('click'", '\n'), /pendingDraw = null/);
  const change = between(ov, "lateIn.addEventListener('change'", '\n');
  const asked = [];
  for (const value of ['', '  ', '2.5', '0']) {
    vm.runInContext(change.replace("lateIn.addEventListener('change', ", '(').replace(/\);\s*$/, ')()'), vm.createContext({ lateIn: { value }, setLate: (x) => asked.push(x), Number }));
  }
  assert.deepEqual(asked.map((x) => (Number.isNaN(x) ? 'NaN' : x)), ['NaN', 'NaN', 2.5, 0]);
});

// skipDuringMix with a fake world: what one press posts to the page (playback.md "The queue during a mix" rule 7)
function press(dir, { askedAt, stId, key = false }) {
  const posts = [], aborts = [];
  const live = { mix: { style: 'blend', nextId: 'b' }, oldId: 'a', askedAt, t0: 20 };
  const ctx = vm.createContext({ live, st: { id: stId }, graph: () => ({ ctx: { currentTime: 22 } }), inTrackAt: () => 31,
    abortLive: (why) => aborts.push(why), post: (m) => posts.push(m.type + (m.t != null ? ' ' + m.t : '')), performance: { now: () => 0 } });
  const e = key ? null : { preventDefault() {}, stopImmediatePropagation() {} };
  vm.runInContext('let jumpTo = null;\n' + between(xf, 'function skipDuringMix(', 'function onManualSkipRequested') + '\nthis.r = skipDuringMix(e, dir); this.jump = jumpTo;', Object.assign(ctx, { e, dir }));
  return { posts, aborts, jump: ctx.jump };
}

test('BitChord PBK-R2: a Next or Previous between our Next and the new song acts on the new song, never a second press', () => {
  // our Next pressed (askedAt), the title still the old song's: no second Next, the new song goes on from the mix's place
  for (const key of [false, true]) {
    const n = press('next', { askedAt: 19, stId: 'a', key });
    assert.deepEqual(n.posts, [], 'no Next posted again');
    assert.deepEqual({ ...n.jump, at: 0 }, { id: 'b', t: 31, at: 0 });
    const p = press('prev', { askedAt: 19, stId: 'a', key });
    assert.deepEqual(p.posts, [], 'no Previous: the new song plays from its start');
    assert.equal(p.jump, null);
  }
  // before our Next: the press is the listener's own Next, posted once
  assert.deepEqual(press('next', { askedAt: undefined, stId: 'a' }).posts, ['next']);
  // the new song named: seek there and play, as before
  assert.deepEqual(press('next', { askedAt: 19, stId: 'b' }).posts, ['seek 31', 'play']);
});

test('BitChord PBK-04: a song the queue plays next after itself (repeat all, one song) gets no mix', () => {
  assert.match(between(xf, 'const eligible =', ';'), /st\.next !== st\.id/);
});

test('Level match (2026-12-01): a reading louder than the player can be is dropped (x1.00 -> x2.22 on gmN6PdloyGQ)', () => {
  const run = ({ player, deck, addon = false, recDb = null, wantDb = recDb, uvol, base, inBase = 1 }) => {
    const ramps = [], logs = [];
    const fill = (v) => ({ fftSize: 16384, getFloatTimeDomainData: (a) => a.fill(v) });
    const L = { inBase, k: 1, muted: false, base };
    const ctx = vm.createContext({
      live: L, st: { id: 'b', ad: false, uvol }, tap: fill(player), inTap: fill(deck), loopDecks: null, deckOut: null,
      inBus: { gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime: (v) => ramps.push(v) } },
      graph: () => ({ ctx: { currentTime: 10, sampleRate: 48000 }, video: { seeking: false, paused: false } }),
      loopPrep: {}, inPrep: { addon }, readyRec: () => (recDb == null ? null : { gainDb: recDb, lvl: { wantDb } }),
      rms: (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length), clamp: (x, lo, hi) => Math.min(hi, Math.max(lo, x)),
      log: (...a) => logs.push(a.join(' ')),
    });
    vm.runInContext(between(xf, 'const LEVEL_OVER_DB', '// A tap on a deck') + '\nmatchInLevel(live, 12);', ctx);
    return { ramps, logs };
  };
  // YouTube's copy: the player quieter than the deck is a level (its normalisation); louder isn't
  assert.deepEqual(run({ player: 0.25, deck: 0.5 }).ramps, [0.5]);
  const bad = run({ player: 0.555, deck: 0.25 });
  assert.deepEqual(bad.ramps, [], 'x2.22 on YouTube\'s copy: kept');
  assert.match(bad.logs.join(), /kept at 1\.00: x2\.22 would play the YouTube's copy louder/);
  assert.equal(run({ player: 0.27, deck: 0.25 }).ramps.length, 1, '+0.7 dB: within a decoder\'s difference');
  // an addon's copy: the deck plays it at its fit's level already (addonSamples, rec.k), so the ceiling is x1 + 1 dB
  // as for YouTube's, whatever the fit (audit 2026-12-16: +8 dB of fit had let x2.22 through, 9 dB over the player)
  assert.deepEqual(run({ player: 0.555, deck: 0.25, addon: true, recDb: 8 }).ramps, [], 'x2.22 on a +8 dB fit: kept');
  assert.deepEqual(run({ player: 0.555, deck: 0.25, addon: true, recDb: 0 }).ramps, []);
  assert.equal(run({ player: 0.27, deck: 0.25, addon: true, recDb: -8 }).ramps.length, 1, 'a cut fit: +0.7 dB still matched (the old ceiling, -7 dB, refused it)');
  // a boost the cap cut short (+8 wanted, +6 played): the 2 dB left out may still come from the match
  assert.equal(run({ player: 0.325, deck: 0.25, addon: true, recDb: 6, wantDb: 8 }).ramps.length, 1, 'x1.3 within the 2 dB the cap left out');
  assert.deepEqual(run({ player: 0.555, deck: 0.25, addon: true, recDb: 6, wantDb: 8 }).ramps, []);
  // 2026-12-02, volume 3 (Talking Body -> Heartbeat): the player's output carries its volume (base 0.03), so it
  // is at most x0.03 of the raw copy; 0.03 -> 0.05 came from the floor of 0.05 (and a ceiling of x1) and Heartbeat fell 6 dB at the take-over
  const v3 = run({ player: 0.0125, deck: 0.25, uvol: 3, base: 0.03, inBase: 0.03 });
  assert.deepEqual(v3.ramps, [], 'x0.05 at volume 3: kept');
  assert.match(v3.logs.join(), /kept at 0\.03: x0\.05 would play the YouTube's copy louder than the player can be \(at most x0\.03\)/);
  assert.deepEqual(run({ player: 0.005, deck: 0.25, uvol: 3, base: 0.03, inBase: 0.03 }).ramps.map((x) => +x.toFixed(4)), [0.02], 'quieter (its levelling): matched, under the old floor of 0.05');
  // a player whose output doesn't carry its volume (its base over that volume): the ceiling stays x1
  assert.deepEqual(run({ player: 0.125, deck: 0.25, uvol: 3, base: 0.9, inBase: 0.9 }).ramps, [0.5]);
});

test('Play these mixes (2026-12-02): the fresh queue takes get_queue\'s new context, or Next replays the first song', async () => {
  const page = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8');
  const item = (id) => ({ playlistPanelVideoRenderer: { videoId: id } });
  let state = { queue: { items: [item('old')], selectedItemIndex: 0, queueContextParams: 'OLD', nextQueueItemId: 5 } };
  const actions = [];
  const store = {
    getState: () => state,
    dispatch: (a) => {
      actions.push(a.type);
      const q = state.queue;
      if (a.type === 'CLEAR') state = { queue: { ...q, items: [] } };
      if (a.type === 'SET_QUEUE_CONTEXT_PARAMS') state = { queue: { ...q, queueContextParams: a.payload } };
      if (a.type === 'ADD_ITEMS') state = { queue: { ...q, items: [...a.payload.items] } };
      if (a.type === 'RESET_ITEMS') state = { queue: { ...q, items: [...a.payload] } };
      if (a.type === 'SET_INDEX') state = { queue: { ...q, selectedItemIndex: a.payload } };
    },
  };
  const asked = [];
  const document = { querySelector: (s) => (s === 'ytmusic-player-queue' ? { queue: { store: { store } } } : s === 'ytmusic-app'
    ? { networkManager: { fetch: async (url, body) => { asked.push(body.queueContextParams); return { queueContextParams: 'NEW', queueDatas: body.videoIds.map((id) => ({ content: item(id) })) }; } } } : null) };
  const ctx = vm.createContext({ document, moviePlayer: () => ({ getVideoData: () => ({ video_id: 'a' }) }), log: () => {} });
  vm.runInContext(between(page, 'async function queueSongs', '\n})();') + '\nthis.queueSongs = queueSongs;', ctx);
  assert.equal(await ctx.queueSongs(['a', 'b', 'c']), 3);
  assert.equal(asked[0], 'OLD', 'asked with the playing queue\'s context');
  assert.equal(state.queue.queueContextParams, 'NEW', 'the new queue\'s context is kept');
  assert.ok(actions.indexOf('SET_QUEUE_CONTEXT_PARAMS') < actions.indexOf('ADD_ITEMS'));
  assert.deepEqual(state.queue.items.map((it) => it.playlistPanelVideoRenderer.videoId), ['a', 'b', 'c']);
});

test('Analyse the queue (2026-12-02), rule 1: the playing song, the queue after it, then the rest of its playlist, each once', async () => {
  const page = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const item = (id) => ({ playlistPanelVideoRenderer: { videoId: id } });
  const row = (id) => ({ musicResponsiveListItemRenderer: { playlistItemData: { videoId: id } } });
  const more = (token) => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
  const grey = (id) => ({ musicResponsiveListItemRenderer: { playlistItemData: { videoId: id }, musicItemRendererDisplayPolicy: 'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT' } });
  const blocked = (id) => ({ playlistPanelVideoRenderer: { videoId: id, unplayableText: { runs: [{ text: '[Video blocked in country]' }] } } });
  const run = async (list) => {
    const state = { queue: { items: [...['p0', 'cur', 'a', 'b'].map(item), blocked('x'), item('g')], selectedItemIndex: 1 } };
    const asked = [];
    const nm = { fetch: async (url, body) => {
      asked.push(body.browseId || body.continuation);
      if (body.browseId) return { contents: { shelf: [row('p0'), row('cur'), row('a'), row('c'), more('T1')] } };
      if (body.continuation === 'T1') return { items: [row('d'), row('b'), grey('g'), grey('h'), row('e')] };
      throw new Error('unexpected ' + JSON.stringify(body));
    } };
    const document = { querySelector: (s) => (s === 'ytmusic-player-queue' ? { queue: { store: { store: { getState: () => state } } } } : s === 'ytmusic-app' ? { networkManager: nm } : null) };
    const ctx = vm.createContext({ document, location: { href: 'https://music.youtube.com/watch?v=cur&list=' + list }, URL, log: () => {} });
    vm.runInContext(between(page, '  const queueStore = ', '\n  function orderUpcoming') + '\nthis.allQueueSongs = allQueueSongs;', ctx);
    return { r: await ctx.allQueueSongs(), asked };
  };
  const pl = await run('PLx');
  assert.deepEqual([...pl.r.ids], ['cur', 'a', 'b', 'p0', 'c', 'd', 'e'], "songs YouTube Music can't play here left out (blocked in the queue, greyed out in the playlist)");
  assert.equal(pl.r.fromPlaylist, 4);
  assert.deepEqual(pl.asked, ['VLPLx', 'T1']);
  const radio = await run('RDAMVMcur');
  assert.deepEqual([...radio.r.ids], ['cur', 'a', 'b', 'g'], 'a radio: only its loaded part (the blocked song left out)');
  assert.deepEqual(radio.asked, []);
});

test('Analyse the queue (2026-12-02), rules 2-6: skips saved songs, one download at a time in its own slot, waits out a mix, stops', async () => {
  const block = between(xf, '  const AQ_GAP_MS', '\n  // Whole-song downloads');
  const make = (ids, { read = null } = {}) => {
    const posts = [], status = new Map();
    const A = {
      on: true,
      isEnabled: () => A.on,
      statusOf: (id) => status.get(id) ?? null,
      saved: async (id) => (id === 'saved' ? { durationSec: 200 } : null),
      request: (id) => { status.set(id, 'analyzing'); setImmediate(() => status.set(id, id === 'bad' ? 'error' : 'done')); },
    };
    status.set('long', 'tooLong');
    const ctx = vm.createContext({
      window: { __viviAutomix: A }, live: null, log: () => {}, setImmediate,
      // (no real waits: the long timers, the time-outs, never fire)
      setTimeout: (f, ms) => (ms >= 60000 ? 0 : setTimeout(f, 0)), clearTimeout: () => {},
      askPage: async () => { await read; return { ok: true, ids, fromPlaylist: 0 }; },
      post: (m) => { posts.push({ ...m, live: !!ctx.live }); setImmediate(() => ctx.spareWaits.get(m.id)?.({ id: m.id, state: m.id === 'gone' ? 'failed' : 'ready' })); },
      Date, Object, Set, Map, Promise,
    });
    vm.runInContext(block + '\nthis.analyseQueue = analyseQueue; this.aq = aq; this.spareWaits = spareWaits;'
      + ' this.stopIt = () => { aq.stop = true; }; this.listen = (f) => aqListeners.add(f);', ctx);
    return { ctx, posts, A };
  };
  const finished = (ctx) => new Promise((resolve) => ctx.listen((s) => { if (!s.running) resolve(s); }));

  const { ctx, posts } = make(['saved', 'long', 'gone', 'ok', 'bad', 'ok']);
  ctx.live = {};   // a mix is playing when it starts
  setTimeout(() => { ctx.live = null; }, 1500);
  const done = finished(ctx);
  assert.equal((await ctx.analyseQueue()).ok, true);
  const s = await done;
  assert.deepEqual(posts.map((p) => p.id), ['gone', 'ok', 'bad', 'ok'], 'saved and too-long songs are not downloaded');
  assert.ok(posts.every((p) => p.spare === true && p.type === 'prefetch'), 'its own download slot');
  assert.ok(posts.every((p) => !p.live), 'no download while a mix plays');
  assert.equal(s.total, 6);
  assert.equal(s.checked, 6);
  assert.equal(s.saved, 1);
  assert.equal(s.tooLong, 1);
  assert.equal(s.analysed, 2);
  assert.equal(s.failed, 2);
  assert.equal(s.note, 'finished');

  const two = make(['x1', 'x2', 'x3']);
  const stopped = finished(two.ctx);
  await two.ctx.analyseQueue();
  two.ctx.stopIt();
  const t = await stopped;
  assert.equal(t.note, 'stopped');
  assert.ok(two.posts.length <= 1, 'nothing new after a stop');
  assert.equal((await two.ctx.analyseQueue()).ok, true, 'a new run can start after a stop');

  // audit 2026-12-16, rule 6: one run from the press on (a second press while a long playlist is read: an
  // overview opened again), and Automix turned off is a stop: "Analysis stopped" (rule 7)
  let open;
  const three = make(['y1', 'y2'], { read: new Promise((r) => { open = r; }) });
  const first = three.ctx.analyseQueue();
  assert.equal(three.ctx.aq.running, true, 'running while the queue is read');
  assert.deepEqual({ ...(await three.ctx.analyseQueue()) }, { ok: false, why: 'already analysing' });
  const end3 = finished(three.ctx);
  open();
  assert.equal((await first).ok, true);
  assert.equal((await end3).checked, 2);
  assert.equal(three.posts.length, 2, 'one run: each song asked for once');
  const four = make(['z1', 'z2', 'z3']);
  const end4 = finished(four.ctx);
  await four.ctx.analyseQueue();
  four.A.on = false;
  const t4 = await end4;
  assert.equal(t4.note, 'stopped', 'Automix turned off: "Analysis stopped", not "Queue analysed"');
  assert.ok(t4.checked < 3);
  let open5;
  const five = make(['w1'], { read: new Promise((r) => { open5 = r; }) });
  const p5 = five.ctx.analyseQueue();
  five.ctx.stopIt();
  open5();
  assert.equal((await p5).ok, false, 'stopped while the queue was read: no run');
  assert.equal(five.ctx.aq.running, false);
  assert.equal(five.posts.length, 0);
});

test("Best Mix keeps going (2026-12-02), rule 9.5: YouTube Music's own top-ups are off before a queue of ours is written", async () => {
  const page = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const item = (id) => ({ playlistPanelVideoRenderer: { videoId: id } });
  const playing = item('cur');
  let state = { queue: { items: [item('played'), playing, item('yt1'), item('yt2')], selectedItemIndex: 1, queueContextParams: 'PLAYLIST', nextQueueItemId: 5 } };
  let cancelled = 0;
  const qc = { continuation: 'PLAYLIST-NEXT-50', pendingFetchItemsRequest: { cancel: () => { cancelled++; } } };
  const seen = [];
  const store = {
    getState: () => state,
    dispatch: (a) => {
      seen.push(`${a.type}:${qc.continuation === undefined ? 'off' : 'ON'}`);
      const q = state.queue;
      if (a.type === 'CLEAR') state = { queue: { ...q, items: [] } };
      if (a.type === 'SET_QUEUE_CONTEXT_PARAMS') state = { queue: { ...q, queueContextParams: a.payload } };
      if (a.type === 'ADD_ITEMS') { const items = [...q.items]; items.splice(a.payload.index, 0, ...a.payload.items); state = { queue: { ...q, items } }; }
      if (a.type === 'RESET_ITEMS') state = { queue: { ...q, items: [...a.payload] } };
    },
  };
  qc.store = { store };
  const asked = [];
  let endEmpty = false;   // live 2026-12-02: after a jump, INSERT_AT_END with the queue's context gave no songs
  const nm = { fetch: async (url, body) => { asked.push(body); if (endEmpty && body.queueContextParams && body.queueInsertPosition === 'INSERT_AT_END') return { queueContextParams: 'OURS' }; return { queueContextParams: 'OURS', queueDatas: body.videoIds.map((id) => ({ content: item(id) })) }; } };
  const document = { querySelector: (s) => (s === 'ytmusic-player-queue' ? { queue: qc } : s === 'ytmusic-app' ? { networkManager: nm } : null) };
  const ctx = vm.createContext({ document, moviePlayer: () => ({ getVideoData: () => ({ video_id: 'cur' }) }), log: () => {} });
  vm.runInContext(between(page, '  const queueStore = ', '\n  function upcomingSongs') + between(page, 'async function queueSongs', '\n})();')
    + '\nthis.ownQueue = ownQueue; this.appendSongs = appendSongs;', ctx);
  assert.equal(await ctx.ownQueue(['cur', 'a', 'b']), 2);
  assert.equal(state.queue.items[1], playing, 'the playing entry is kept as it is (written anew it started over from 0:00)');
  assert.deepEqual(state.queue.items.map((it) => it.playlistPanelVideoRenderer.videoId), ['played', 'cur', 'a', 'b'], "the songs played kept, YouTube Music's upcoming ones replaced");
  assert.equal(cancelled, 1, "YouTube Music's pending top-up is called off");
  assert.ok(seen.every((x) => x.endsWith(':off')), 'every write after the top-ups are off: ' + seen.join(' '));
  qc.continuation = 'PLAYLIST-NEXT-50';   // (as if YouTube Music had set it again)
  seen.length = 0;
  assert.equal(await ctx.appendSongs(['c', 'd']), 2);
  assert.ok(seen.every((x) => x.endsWith(':off')), 'the added songs too: ' + seen.join(' '));
  assert.equal(asked.at(-1).queueInsertPosition, 'INSERT_AT_END');
  assert.equal(asked.at(-1).queueContextParams, 'OURS', 'added with the queue context ours got');
  assert.deepEqual(state.queue.items.map((it) => it.playlistPanelVideoRenderer.videoId), ['played', 'cur', 'a', 'b', 'c', 'd']);
  endEmpty = true;
  assert.equal(await ctx.appendSongs(['e', 'f']), 2, 'no songs for INSERT_AT_END: asked again after the current song');
  assert.equal(asked.at(-1).queueInsertPosition, 'INSERT_AFTER_CURRENT_VIDEO');
  assert.deepEqual(state.queue.items.map((it) => it.playlistPanelVideoRenderer.videoId), ['played', 'cur', 'a', 'b', 'c', 'd', 'e', 'f'], 'still added at the end');
});

test('Best Mix keeps going (2026-12-02), rules 9.1-9.6: blocks drawn from the whole playlist, the next at 5 left, none twice, the ends, Restore', async () => {
  const require = (await import('node:module')).createRequire(import.meta.url);
  const BM = require('../src/automix/best-mix.js');
  const block = between(xf, '  const BM_LEFT', '  // ───────── Analyse the queue');
  const all = Array.from({ length: 120 }, (_, i) => 's' + i);
  const make = () => {
    const fake = { ids: [], index: 0, shuffle: false, playing: '' };
    const asks = [], wanted = [];
    const ctx = vm.createContext({
      window: { __viviBestMix: BM, __viviAutomix: { saved: async () => { fake.duringDraw?.(); fake.duringDraw = null; return null; }, appleFor: async () => null, plan: () => null, isEnabled: () => true } },
      live: null, log: () => {}, Math, Map, Set, Promise, setInterval: () => 1, clearInterval: () => {}, setTimeout: (f) => f(),
      wantSong: (id) => wanted.push(id), songs: new Map(), analyseWhenIn: new Set(),
      askPage: async (m) => {
        asks.push(m.type);
        if (m.type === 'queue-all') return { ok: true, current: 's0', ids: all.slice(), fromPlaylist: 70 };
        if (m.type === 'queue-own') { fake.duringOwn?.(); if (fake.ownFails) return { ok: false, why: 'another song is playing now' }; fake.ids = m.ids.slice(); fake.index = 0; return { ok: true, n: m.ids.length }; }
        if (m.type === 'queue-append') {
          if (fake.failsAfterAppend) { fake.readFails = fake.failsAfterAppend; fake.failsAfterAppend = 0; }
          if (fake.drop) return { ok: true, n: 0 }; fake.ids.push(...m.ids); return { ok: true, n: m.ids.length };
        }
        if (m.type === 'queue-now') { if (fake.readFails > 0) { fake.readFails--; return { ok: false, why: 'not ready' }; } return { ok: true, current: fake.ids[fake.index], index: fake.index, ids: fake.ids.slice(), shuffle: fake.shuffle, playing: fake.playing || fake.ids[fake.index] }; }
        return { ok: false, why: 'unexpected ' + m.type };
      },
    });
    vm.runInContext(block + '\nthis.bestMix = bestMix; this.bmCheck = bmCheck; this.restoreOrder = restoreOrder; this.state = bestMixState;', ctx);
    return { ctx, fake, asks, wanted };
  };

  const { ctx, fake, asks, wanted } = make();
  const r = await ctx.bestMix();
  assert.equal(r.ok, true, r.why);
  assert.equal(fake.ids.length, 51, 'the playing song and a block of 50');
  assert.equal(fake.ids[0], 's0');
  assert.deepEqual(wanted, [fake.ids[1]], 'the new next song is asked for (download, then analysis) at once (2026-12-02)');
  assert.ok(ctx.analyseWhenIn.has(fake.ids[1]), 'and analysed once its download is in, also while paused (live 2026-12-02)');
  assert.equal(ctx.state().active, true);
  await ctx.bmCheck();
  assert.equal(fake.ids.length, 51, 'nothing added while more than 5 are left');
  fake.index = 45;   // 5 left
  await ctx.bmCheck();
  assert.equal(fake.ids.length, 101, 'the next block once 5 are left');
  fake.index = 95; ctx.live = {};
  await ctx.bmCheck();
  assert.equal(fake.ids.length, 101, 'nothing while a mix plays');
  ctx.live = null;
  await ctx.bmCheck();
  assert.equal(fake.ids.length, 120, 'the last 19 songs');
  assert.deepEqual([...fake.ids].sort(), [...all].sort(), 'every song of the playlist once, none twice');
  fake.index = 117;
  await ctx.bmCheck();
  assert.equal(ctx.state().active, false);
  assert.match(ctx.state().note, /every song of the playlist has been queued/);
  assert.ok(!asks.includes('queue-order'), 'the queue is written as a queue of its own, not reordered');

  const two = make();
  await two.ctx.bestMix();
  two.fake.shuffle = true;
  await two.ctx.bmCheck();
  assert.match(two.ctx.state().note, /Shuffle/);
  const three = make();
  await three.ctx.bestMix();
  three.fake.ids = ['other', 'x', 'y']; three.fake.index = 0;
  await three.ctx.bmCheck();
  assert.match(three.ctx.state().note, /replaced/);

  const four = make();
  await four.ctx.bestMix();
  four.fake.index = 10;
  const playing = four.fake.ids[10], played = new Set(four.fake.ids.slice(0, 10));
  four.fake.ids.push('mine');   // a song the listener added
  const back = await four.ctx.restoreOrder();
  assert.equal(back.ok, true, back.why);
  assert.equal(four.fake.ids[0], playing);
  const expected = all.filter((id) => id !== playing && !played.has(id));
  assert.deepEqual([...four.fake.ids.slice(1)], [...expected, 'mine'], "the songs not played yet in the playlist's order, the listener's song after them");
  assert.equal(four.wanted.at(-1), four.fake.ids[1], 'after Restore too, the next song is asked for at once');
  assert.equal(four.ctx.state().active, false);

  // live test 3 (2026-12-02): seven blocks drawn for one that landed. Two checks at once add one block,
  // and a block that did not land goes back to the pool.
  const five = make();
  await five.ctx.bestMix();
  five.fake.index = 45;
  await Promise.all([five.ctx.bmCheck(), five.ctx.bmCheck(), five.ctx.bmCheck()]);
  assert.equal(five.fake.ids.length, 101, 'three checks at once add one block');
  assert.equal(five.ctx.state().queued, 100, 'only the songs written left the pool');
  const six = make();
  await six.ctx.bestMix();
  six.fake.index = 45; six.fake.drop = true;
  await six.ctx.bmCheck();
  assert.equal(six.fake.ids.length, 51);
  assert.equal(six.ctx.state().queued, 50, 'a block that did not land goes back to the pool');
  assert.equal(six.ctx.state().active, true, 'one miss does not end it');
  six.fake.drop = false;
  await six.ctx.bmCheck();
  assert.equal(six.fake.ids.length, 101, 'the next check adds it');
  assert.deepEqual([...new Set(six.fake.ids)].length, 101, 'none twice');
  six.fake.index = 95; six.fake.drop = true;
  for (let i = 0; i < 3; i++) await six.ctx.bmCheck();
  assert.equal(six.ctx.state().active, false, 'three misses in a row end it');
  assert.match(six.ctx.state().note, /could not be added/);

  // phone audit (2026-12-09) A: a song the listener added, reaching the top, doesn't end the run (rule 9.4)
  const seven = make();
  await seven.ctx.bestMix();
  seven.fake.ids.splice(1, 0, 'mine');   // Play next
  await seven.ctx.bmCheck();             // a check sees it after the playing song
  seven.fake.index = 1;                  // and then it plays
  await seven.ctx.bmCheck();
  assert.equal(seven.ctx.state().active, true, "the listener's song is the run's own");
  await seven.ctx.bmCheck();             // live 2026-12-09: the next check, while it still plays, had ended it
  await seven.ctx.bmCheck();
  assert.equal(seven.ctx.state().active, true, 'and stays so while it plays');
  seven.fake.index = 2;
  await seven.ctx.bmCheck();
  assert.equal(seven.ctx.state().active, true, 'and the run goes on after it');
  // phone 89ef0de (2026-12-09): Play next and then Next at once, before any check saw it
  const quick = make();
  await quick.ctx.bestMix();
  quick.fake.ids.splice(1, 0, 'mine'); quick.fake.index = 1;
  await quick.ctx.bmCheck(); await quick.ctx.bmCheck();
  assert.equal(quick.ctx.state().active, true, 'a song played at once, with songs Best Mix wrote still after it, is the listener\'s');
  seven.fake.ids = ['elsewhere', 'x']; seven.fake.index = 0;
  await seven.ctx.bmCheck();
  assert.match(seven.ctx.state().note, /replaced/, 'a song from elsewhere still ends it');
  // B: a re-read that fails after an append retries; failing twice, the block counts as written (rule 9.1)
  const eight = make();
  await eight.ctx.bestMix();
  eight.fake.index = 45;
  eight.fake.failsAfterAppend = 2;        // both reads after the append fail
  await eight.ctx.bmCheck();
  assert.equal(eight.fake.ids.length, 101, 'the block was appended');
  assert.equal(eight.ctx.state().queued, 100, 'and counts as written: none back in the pool');
  eight.fake.index = 95;
  await eight.ctx.bmCheck();
  assert.equal(new Set(eight.fake.ids).size, eight.fake.ids.length, 'none queued twice');
  const nine = make();
  await nine.ctx.bestMix();
  nine.fake.index = 45;
  nine.fake.failsAfterAppend = 1;        // one failed read: the retry reads the queue
  await nine.ctx.bmCheck();
  assert.equal(nine.ctx.state().queued, 100);

  // audit 2026-12-16 (rule 9.4, 9.6): the block takes its time (Apple's lookups); what happened meanwhile counts
  const ten = make();
  await ten.ctx.bestMix();
  ten.fake.index = 45;
  ten.fake.duringDraw = () => { ten.ctx.live = {}; };   // a mix begins while the block is drawn
  await ten.ctx.bmCheck();
  assert.equal(ten.fake.ids.length, 51, 'nothing added under the mix');
  assert.equal(ten.ctx.state().queued, 50, 'the block went back to the pool');
  assert.equal(ten.ctx.state().active, true);
  ten.ctx.live = null;
  await ten.ctx.bmCheck();
  assert.equal(ten.fake.ids.length, 101, 'added once the mix is over');
  assert.equal(new Set(ten.fake.ids).size, 101, 'none twice');
  const eleven = make();
  await eleven.ctx.bestMix();
  eleven.fake.index = 45;
  eleven.fake.duringDraw = () => { eleven.fake.ids = ['new1', 'new2', 'new3']; eleven.fake.index = 0; };   // a new playlist picked meanwhile
  await eleven.ctx.bmCheck();
  assert.deepEqual([...eleven.fake.ids], ['new1', 'new2', 'new3'], "the new queue gets none of the old playlist's songs");
  assert.match(eleven.ctx.state().note, /replaced/);
  const twelve = make();
  await twelve.ctx.bestMix();
  twelve.fake.index = 45;
  twelve.fake.duringDraw = () => { twelve.fake.shuffle = true; };
  await twelve.ctx.bmCheck();
  assert.equal(twelve.fake.ids.length, 51);
  assert.match(twelve.ctx.state().note, /Shuffle/);

  // Restore (rule 9.6, audit 2026-12-16): busy while it writes, and Best Mix ends only once the order is back
  const thirteen = make();
  await thirteen.ctx.bestMix();
  thirteen.fake.index = 45;
  let during = null;
  thirteen.fake.duringOwn = () => { during = thirteen.ctx.state(); };
  thirteen.fake.ownFails = true;
  const failed = await thirteen.ctx.restoreOrder();
  assert.equal(failed.ok, false);
  assert.equal(during.busy, true, 'busy while the queue is written');
  assert.equal(thirteen.ctx.state().active, true, 'a failed write leaves Best Mix running');
  assert.equal(thirteen.ctx.state().busy, false, 'and Restore can be pressed again');
  thirteen.fake.ownFails = false;
  thirteen.fake.duringOwn = () => { void thirteen.ctx.bmCheck(); during = thirteen.fake.ids.length; };
  const ok = await thirteen.ctx.restoreOrder();
  assert.equal(ok.ok, true, ok.why);
  assert.equal(during, 51, 'no block appended while Restore writes');
  assert.equal(thirteen.ctx.state().active, false);
  assert.equal((await thirteen.ctx.bestMix()).ok, true, 'Best Mix can be pressed again after it');
});

test("Volume (2026-12-02): the wheel moves YouTube Music's own volume, a lower one never unmutes, a mix follows the slider to its end", async () => {
  const page = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // YouTube Music's way: the player bar's updateVolume (slider, store and player together)
  const store = { player: { volume: 40, muted: true } }, calls = [];
  const bar = { updateVolume: (x) => { calls.push('update ' + x); store.player = { volume: x, muted: false }; } };
  const video = { volume: 0.23, muted: true };
  const make = (withBar) => {
    const mp = { vol: 40, muted: true, getVolume() { return this.vol; }, setVolume(x) { calls.push('set ' + x); this.vol = x; }, isMuted() { return this.muted; }, unMute() { calls.push('unmute'); this.muted = false; } };
    const c = vm.createContext({ moviePlayer: () => mp, queueStore: () => ({ getState: () => store }), document: { querySelector: (q) => (q === 'ytmusic-player-bar' ? (withBar ? bar : null) : video) }, Math, Number });
    vm.runInContext(between(page, '  function stepPlayerVolume', '\n  // Repeat-one') + '\nthis.step = stepPlayerVolume;', c);
    return { step: c.step, mp };
  };
  const yt = make(true);
  yt.step(-5);
  assert.deepEqual(calls, [], 'muted, lower: nothing (still silent, the mute kept)');
  yt.step(5);
  assert.deepEqual(calls, ['update 45'], "higher: through the slider's own way (it unmutes, as the slider does)");
  yt.step(-5);
  assert.deepEqual(calls, ['update 45', 'update 40']);
  assert.equal(video.volume, 0.23, "the element's volume is left to YouTube Music (it holds the loudness levelling)");
  store.player.volume = 98; yt.step(5); assert.equal(calls.at(-1), 'update 100');
  store.player.volume = 3; yt.step(-5); assert.equal(calls.at(-1), 'update 0');
  // no player bar: the player itself, same rules
  calls.length = 0;
  const bare = make(false);
  bare.step(-5); assert.deepEqual(calls, [], 'muted, lower: nothing');
  bare.step(5); assert.deepEqual(calls, ['set 45', 'unmute']);

  const xfSrc = between(xf, '  function mixLevel', '\n  function driveLive');
  const c2 = vm.createContext({});
  vm.runInContext(xfSrc + '\nthis.mixLevel = mixLevel;', c2);
  const live = { uvolRef: 80, volRef: 0.6, k: 1, askedAt: 5 };
  const el = { volume: 0.9, muted: false };   // after Next: the new song's level on the element
  assert.deepEqual({ ...c2.mixLevel(el, { uvol: 40, umute: false }, live) }, { muted: false, k: 0.5 }, 'after Next the slider still counts');
  assert.equal(c2.mixLevel(el, { uvol: 40, umute: true }, live).muted, true, "YouTube Music's mute");
  assert.equal(c2.mixLevel(el, { uvol: 0, umute: false }, live).muted, true, 'the slider at 0');
  assert.equal(c2.mixLevel(el, { uvol: null }, live).k, 1, 'no slider value, after Next: the level kept');
  assert.equal(c2.mixLevel(el, { uvol: null }, { ...live, askedAt: 0 }).k, 1.5, "no slider value, before Next: the element's volume");
});

test('Preview (2026-12-02): 10 s before the mix once the outro copy is in hand; the old, longer jump without it; a loop mix at once', async () => {
  const src = between(xf, '  const PREVIEW_LEAD', '\n  function overviewSnapshot').replace('PREVIEW_WAIT_MS = 5000', 'PREVIEW_WAIT_MS = 300');
  const make = (style, answer) => {
    const posts = [];
    const ctx = vm.createContext({
      HAND_LEAD: 4, TAIL_LEAD: 14, live: null, reqId: '', plan: null, setTimeout, Math, Promise,
      st: { id: 'a', off: 0, dur: 200 }, log: () => {}, graph: () => ({ ctx: { sampleRate: 48000 } }),
      amx: { id: 'a', state: 'idle', plan: { style, mixOutTrackTime: 150, rampSongSec: 2, durationSec: 12, outRate: 1 } },
    });
    ctx.post = (m) => { posts.push(m); if (m.type === 'prepare' && answer) setTimeout(() => { ctx.plan = { id: 'a', start: m.needFrom - 1, buf: { duration: 60 } }; }, 50); };
    vm.runInContext(src + '\nthis.previewMix = previewMix; this.previewTimes = previewTimes;', ctx);
    return { ctx, posts };
  };
  const ok = make('blend', true);
  assert.equal(ok.ctx.previewTimes(ok.ctx.amx.plan).at, 138, '10 s before the blend is heard (its 2 s speed-up first)');
  await ok.ctx.previewMix();
  assert.deepEqual(ok.posts.map((p) => p.type + (p.t != null ? ' ' + p.t : '')), ['prepare', 'seek 138'], 'the outro first, then the jump');
  const late = make('blend', false);
  await late.ctx.previewMix();
  assert.deepEqual(late.posts.map((p) => p.type + (p.t != null ? ' ' + p.t : '')), ['prepare', 'seek 127'], 'no outro in time: the old jump (150 - 4 - 14 - 3 - 2)');
  const loop = make('loop', false);
  await loop.ctx.previewMix();
  assert.deepEqual(loop.posts.map((p) => p.type + (p.t != null ? ' ' + p.t : '')), ['seek 140'], 'a loop mix: its copy comes from its loop deck, at once');
});

test('Best Mix: a video played as its song version (music-only) is still its queue entry (live 2026-12-02)', () => {
  const page = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const pv = (id) => ({ playlistPanelVideoRenderer: { videoId: id } });
  const paired = { playlistPanelVideoWrapperRenderer: { primaryRenderer: pv('vid'), counterpart: [{ counterpartRenderer: pv('song') }] } };
  const q = { items: [pv('played'), paired, pv('a')], selectedItemIndex: 1, shuffleEnabled: false };
  let playing = 'song';
  const document = { querySelector: (s) => (s === 'ytmusic-player-queue' ? { queue: { store: { store: { getState: () => ({ queue: q }) } } } } : null) };
  const ctx = vm.createContext({ document, moviePlayer: () => ({ getVideoData: () => ({ video_id: playing }) }) });
  vm.runInContext(between(page, '  const queueStore = ', '\n  function upcomingSongs') + between(page, '  function queueNow', '\n})();') + '\nthis.queueNow = queueNow;', ctx);
  const n = ctx.queueNow();
  assert.equal(n.current, 'vid');
  assert.equal(n.playing, 'vid', 'the song version playing is the entry it belongs to: Best Mix goes on');
  playing = 'elsewhere';
  assert.equal(ctx.queueNow().playing, 'elsewhere', 'a song from elsewhere is still not one of the queue');
});

test('A saved mix planned before its songs were analysed is planned again once both are, while there is time (live 2026-12-03)', () => {
  const block = between(xf, '// a saved mix planned before its songs were analysed', "    if (amx.state === 'idle' || amx.state === 'waiting'");
  const run = ({ state = 'waiting', unanalysed = true, analysed = ['a', 'b'], pos = 180, live = null, next = 'b', on = true } = {}) => {
    const logs = [];
    const ctx = vm.createContext({
      amxOn: on, amx: { id: 'a', state, plan: { mixOutTrackTime: 203.972, unanalysed } }, st: { id: 'a', next }, pos, live, reqId: 'a',
      HAND_LEAD: 4, A: { get: (id) => (analysed.includes(id) ? { id } : null) }, log: (...a) => logs.push(a.join(' ')),
    });
    vm.runInContext(block + '\nglobalThis.out = { state: amx.state, reqId };', ctx);
    return { ...ctx.out, logs };
  };
  // both in, 24 s before the mix-out: planned again from idle, the outro asked again
  assert.deepEqual(run(), { state: 'idle', reqId: '', logs: ['automix: both songs analysed now: the saved mix is planned again with beat match'] });
  assert.equal(run({ state: 'ready' }).state, 'idle');
  // one still missing, a plan made with analyses, too close to the hand-over, mixing, Automix off, no plan state to leave: kept
  for (const o of [{ analysed: ['a'] }, { analysed: ['b'] }, { unanalysed: false }, { pos: 194 }, { live: { phase: 'mixing' } }, { on: false }, { state: 'idle' }, { state: 'fallback' }]) {
    const r = run(o);
    assert.equal(r.reqId, 'a', JSON.stringify(o));
    assert.equal(r.logs.length, 0, JSON.stringify(o));
  }
  // no next song: the playing one is enough
  assert.equal(run({ next: '', analysed: ['a'] }).state, 'idle');
});

test('Preview (2026-12-08): the outro copy is asked for once the overview shows the mix, so the press jumps at once', async () => {
  const src = between(xf, '  const PREVIEW_LEAD', '\n  function overviewSnapshot');
  const make = ({ song = 'ready', state = 'idle', style = 'blend', reqId = '', live = null } = {}) => {
    const posts = [];
    const ctx = vm.createContext({
      HAND_LEAD: 4, TAIL_LEAD: 14, live, reqId, plan: null, setTimeout, Math, Promise, songs: new Map([['a', { state: song }]]),
      st: { id: 'a', off: 0, dur: 200 }, log: () => {}, graph: () => ({ ctx: { sampleRate: 48000 } }),
      amx: { id: 'a', state, plan: { style, mixOutTrackTime: 150, rampSongSec: 2, durationSec: 12, outRate: 1 } },
    });
    ctx.post = (m) => { posts.push(m); if (m.type === 'prepare') ctx.plan = { id: 'a', start: m.needFrom - 1, buf: { duration: 60 } }; };
    vm.runInContext(src + '\nthis.previewMix = previewMix; this.warmPreview = warmPreview; this.warm = () => warmId;', ctx);
    return { ctx, posts };
  };
  const types = (posts) => posts.map((p) => p.type + (p.t != null ? ' ' + p.t : ''));
  const w = make();
  assert.equal(w.ctx.warmPreview(), true);
  assert.equal(w.ctx.amx.state, 'idle', 'the plan keeps being made afresh: the early ask is not the tick\'s waiting');
  assert.equal(w.ctx.reqId, '', 'nor its request: the tick still asks if the plan moves');
  assert.equal(w.ctx.warmPreview(), false, 'once per song (asked every frame while the overview is open)');
  const t0 = Date.now();
  await w.ctx.previewMix();
  assert.deepEqual(types(w.posts), ['prepare', 'seek 138'], 'the press: the jump at once, nothing asked again');
  assert.ok(Date.now() - t0 < 50, 'no wait');
  // not asked: the song not downloaded yet, the tick already asking or past idle, a loop mix, in a mix
  for (const o of [{ song: 'loading' }, { reqId: 'a' }, { state: 'waiting' }, { state: 'ready' }, { style: 'loop' }, { live: { phase: 'mixing' } }]) {
    const x = make(o);
    assert.equal(x.ctx.warmPreview(), false, JSON.stringify(o));
    assert.equal(x.posts.length, 0, JSON.stringify(o));
  }
  // pressed while the early ask is on its way: waited for, not asked twice
  const inFlight = make();
  inFlight.ctx.post = (m) => inFlight.posts.push(m);
  inFlight.ctx.warmPreview();
  setTimeout(() => { inFlight.ctx.plan = { id: 'a', start: 0, buf: { duration: 300 } }; }, 50);
  await inFlight.ctx.previewMix();
  assert.deepEqual(types(inFlight.posts), ['prepare', 'seek 138']);
  // it failed: never asked again early (the overview asks every frame), but the press asks itself
  const failed = make();
  vm.runInContext("warmId = 'a failed'", failed.ctx);
  assert.equal(failed.ctx.warmPreview(), false);
  await failed.ctx.previewMix();
  assert.deepEqual(types(failed.posts), ['prepare', 'seek 138']);
  // a failed early ask is the tick's business, not a give-up (the tail handler)
  assert.match(between(xf, 'if (!d.ok) {', 'if (d.automix) {'), /warmId === d\.id && reqId !== d\.id\) \{ warmId = d\.id \+ ' failed'; return; \}/);
});

test('Best Mix: opened by a watch?v=X&list= link, the playing entry is X, not the stale queue index 0 (live 2026-12-08)', async () => {
  const page = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const item = (id, selected) => ({ playlistPanelVideoRenderer: { videoId: id, ...(selected ? { selected: true } : {}) } });
  // seen live on a 600-song playlist: selectedItemIndex 0, X 40 songs down and the only entry marked selected
  let state = { queue: { items: [item('first'), item('b'), item('X', true), item('c'), item('d')], selectedItemIndex: 0, queueContextParams: 'PL', nextQueueItemId: 9 } };
  const store = { getState: () => state, dispatch: (a) => {
    const q = state.queue;
    if (a.type === 'RESET_ITEMS') state = { queue: { ...q, items: [...a.payload] } };
    if (a.type === 'ADD_ITEMS') { const items = [...q.items]; items.splice(a.payload.index, 0, ...a.payload.items); state = { queue: { ...q, items } }; }
    if (a.type === 'SET_QUEUE_CONTEXT_PARAMS') state = { queue: { ...q, queueContextParams: a.payload } };
  } };
  const qc = { store: { store } };
  const nm = { fetch: async (url, body) => ({ queueContextParams: 'OURS', queueDatas: (body.videoIds || []).map((id) => ({ content: item(id) })) }) };
  const document = { querySelector: (s) => (s === 'ytmusic-player-queue' ? { queue: qc } : s === 'ytmusic-app' ? { networkManager: nm } : null) };
  let playing = 'X';
  const ctx = vm.createContext({ document, location: { href: 'https://music.youtube.com/watch?v=X&list=RDX' }, URL, moviePlayer: () => ({ getVideoData: () => ({ video_id: playing }) }), log: () => {} });
  vm.runInContext(between(page, '  const queueStore = ', '\n  // "Play these mixes"') + between(page, '  function stopTopUps', '\n  // best-mix.md rule 9.4: songs added') + between(page, '  async function ownQueue', '\n  // best-mix.md rule 9.4, 9.6')
    + between(page, '  function queueNow', '\n})();') + '\nObject.assign(this, { upcomingSongs, allQueueSongs, orderUpcoming, ownQueue, queueNow, playingAt });', ctx);
  const ids = () => state.queue.items.map((it) => it.playlistPanelVideoRenderer.videoId);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.upcomingSongs())), { current: 'X', ids: ['c', 'd'] });
  assert.deepEqual([...(await ctx.allQueueSongs()).ids], ['X', 'c', 'd']);
  const n = ctx.queueNow();
  assert.equal(n.current, 'X'); assert.equal(n.index, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.orderUpcoming(['d', 'c'], 'X'))), { moved: 2, index: 2 });
  assert.deepEqual(ids(), ['first', 'b', 'X', 'd', 'c'], 'the songs after X reordered, the ones before it left');
  assert.equal(await ctx.ownQueue(['X', 'e', 'f']), 2);
  assert.deepEqual(ids(), ['first', 'b', 'X', 'e', 'f']);
  // the same song twice in the queue: the one marked selected; with neither marked, the nearest to the index
  state = { queue: { items: [item('X'), item('a'), item('X', true)], selectedItemIndex: 1 } };
  assert.equal(ctx.playingAt(state.queue), 2);
  state = { queue: { items: [item('a'), item('X'), item('b'), item('X')], selectedItemIndex: 0 } };
  assert.equal(ctx.playingAt(state.queue), 1);
  // the index as it is when it is the playing entry, or when nothing in the queue plays
  state = { queue: { items: [item('X'), item('a')], selectedItemIndex: 0 } };
  assert.equal(ctx.playingAt(state.queue), 0);
  playing = 'elsewhere';
  state = { queue: { items: [item('a'), item('b')], selectedItemIndex: 1 } };
  assert.equal(ctx.playingAt(state.queue), 1);
});

test('Where A ends (editor.md §6, live 2026-12-09): a fader held up to the window\'s end closes there, not at the take-over', () => {
  // a fake AudioParam that plays its events back (set, linear ramp, curve, target), as Web Audio does
  const param = () => {
    const ev = [];
    const p = {
      setValueAtTime: (v, t) => ev.push({ k: 'set', v, t }),
      linearRampToValueAtTime: (v, t) => ev.push({ k: 'lin', v, t }),
      setValueCurveAtTime: (c, t, d) => ev.push({ k: 'curve', c: [...c], t, d }),
      setTargetAtTime: (v, t, tc) => ev.push({ k: 'target', v, t, tc }),
      at(time) {
        let v = 1, prevT = 0;
        for (const e of ev) {
          if (e.k === 'lin') { if (time < e.t) return v + (e.v - v) * Math.max(0, (time - prevT) / (e.t - prevT)); v = e.v; prevT = e.t; continue; }
          if (time < e.t) return v;
          if (e.k === 'set') v = e.v;
          else if (e.k === 'curve') { const x = Math.min(1, (time - e.t) / e.d) * (e.c.length - 1), i = Math.floor(x); v = i >= e.c.length - 1 ? e.c.at(-1) : e.c[i] + (e.c[i + 1] - e.c[i]) * (x - i); if (time < e.t + e.d) return v; }
          else if (e.k === 'target') return e.v + (v - e.v) * Math.exp(-(time - e.t) / e.tc);
          prevT = e.t;
        }
        return v;
      },
    };
    return p;
  };
  const ctx = vm.createContext({});
  vm.runInContext(between(xf, 'function playEvents(', '  // a bassDb ramp cut') + between(xf, '  const CLOSE_SEC', '  // the faders of a preset') + '\nthis.playEvents = playEvents; this.closeOut = closeOut;', ctx);
  const t0 = 100, D = 20.1;
  // Love Me Like You Do -> Closer: A's drawn volume full to the window's end (Spotify's own drawing)
  const out = param();
  ctx.playEvents(out, [[0, 1, false], [D, 1, false]], t0, t0, false);
  ctx.closeOut(out, t0 + D);
  assert.equal(out.at(t0 + D - 0.5), 1, 'heard in full up to the end');
  assert.ok(out.at(t0 + D + 0.0101) < 0.01, `closed within 10 ms (${out.at(t0 + D + 0.01)})`);
  assert.ok(out.at(t0 + D + 5) < 1e-6, 'silent while B glides back to x1.0');
  // a fade that already ends at 0 (a preset's curve) stays at 0
  const fadeOut = param();
  fadeOut.setValueCurveAtTime([1, 0.5, 0], t0, D);
  ctx.closeOut(fadeOut, t0 + D);
  assert.ok(Math.abs(fadeOut.at(t0 + D / 2) - 0.5) < 1e-9, "the curve itself untouched");
  assert.ok(fadeOut.at(t0 + D + 1) < 1e-6);
  // both blends (on the player, and on the incoming deck) close A's fader at the window's end
  assert.equal((xf.match(/closeOut\(out, t0 \+ D\);/g) || []).length, 2);
  assert.match(between(xf, 'function beginAutomix(', 'blendShape(g, style'), /closeOut\(out, t0 \+ D\)/);
  assert.match(between(xf, 'inDeck.schedule(', 'live.handoffAt'), /closeOut\(out, t0 \+ D\)/);
});

test('Looping lane (live 2026-12-14, bigbasel #9): a looped A plays to the window\'s end, not where its copy would run out unlooped', () => {
  // DALOONA x1.06 loops 2.31 s from 155.47 s over a 34.8 s window; its copy (139.5-170.8 s) runs out unlooped
  // 14.5 s into the mix: the stretch deck was switched off there, 2.3 s after B came in
  const ctx = vm.createContext({ PREROLL_SEC: 0.5, log: () => {} });
  vm.runInContext(between(xf, '  function steadyOutgoing(', '  // Automix v2\'s glide') + between(xf, '  const loopedEnd', '  function runOutDeck(')
    + '\nthis.steadyOutgoing = steadyOutgoing; this.loopedEnd = loopedEnd;', ctx);
  const got = [];
  ctx.blendDeck = { loadedKey: 'k' };
  ctx.runOutDeck = (L, p, changes) => got.push(...changes);
  const p = { key: 'k', start: 139.5, buf: { duration: 31.27 } };
  const m = { mixOutTrackTime: 155.466, durationSec: 34.836, loopSec: 2.308, style: 'crossfade' };
  const L = { T: 100, aPos: 152.3 };
  assert.equal(ctx.steadyOutgoing(L, m, p, 0, 1.06), true);
  assert.ok(L.tailEnd >= L.t0 + m.durationSec, `the deck plays to the window's end (${(L.tailEnd - L.t0).toFixed(2)} s)`);
  assert.equal(got.at(-1).active, false);
  assert.ok(got.at(-1).output >= L.t0 + m.durationSec);
  assert.equal(JSON.stringify(got.find((c) => c.loop)?.loop.map((x) => Math.round(x * 1000) / 1000)), '[15.966,18.274]');
  // without a loop the copy's end stands (A has run out by then)
  const L2 = { T: 100, aPos: 152.3 };
  ctx.steadyOutgoing(L2, { ...m, loopSec: 0 }, p, 0, 1.06);
  assert.ok(L2.tailEnd - L2.t0 < 15, String(L2.tailEnd - L2.t0));
  // a loop mix (style loop) has its own decks: untouched
  assert.equal(ctx.loopedEnd({ t0: 0 }, { loopSec: 2, style: 'loop', durationSec: 30 }, 5), 5);
  // the copy at x1 (no stretch deck) stops where loopedEnd says, too
  assert.match(between(xf, 'src.loop = true;', 'src.stop(me.tailEnd)'), /me\.tailEnd = loopedEnd\(me, mix, me\.tailEnd\)/);
});

test('B\'s cue jumps on the incoming deck (mix-file.md rule 2, bigbasel #8 2026-12-14): its position, its reach and its schedule', () => {
  const ctx = vm.createContext({ off1: (s) => Math.abs(s - 1) >= 1e-4, window: { __viviAutomix: { glideSteps: () => null } } });
  vm.runInContext(between(xf, '  const glideOf =', '  // True once the deck holds') + '\nthis.inTrackAt = inTrackAt; this.inReach = inReach;', ctx);
  // B enters at 145.8 s, loops 1.714 s from 0.5 s into the mix, jumps to 37 s at 13 s; x1.0, 17 s long
  const m = { mixInTrackTime: 145.8, rate: 1, cuesIn: [[0.5, 145.8, 1.714], [13, 37]] };
  const at = (dt) => Math.round(ctx.inTrackAt(m, 100, 100 + dt) * 1000) / 1000;
  assert.equal(at(0.25), 146.05, 'before the first cue B plays straight from its mix-in');
  assert.equal(at(0.5), 145.8);
  assert.equal(at(2.5), 145.8 + (2 % 1.714));
  assert.equal(at(13), 37);
  assert.equal(at(17), 41, 'after the last cue B plays on from it: the player takes over there');
  // the deck must hold B up to the loop's end and the end of the mix
  assert.equal(Math.round(ctx.inReach(m, 17) * 1000) / 1000, 147.514);
  assert.equal(Math.round(ctx.inReach({ ...m, cuesIn: [[2, 160], [13, 37]] }, 17) * 1000) / 1000, 171);
  // without cues: as before
  const plain = { mixInTrackTime: 20, rate: 1.05, inDelaySec: 2 };
  assert.equal(ctx.inTrackAt(plain, 0, 1), 20);
  assert.equal(Math.round(ctx.inTrackAt(plain, 0, 10) * 1000) / 1000, 28.4);
  assert.equal(Math.round(ctx.inReach(plain, 10) * 1000) / 1000, 28.4);
  // the deck's schedule: the cue points (the loop's span in B's seconds) after the start, before the glide back
  const sched = between(xf, '  function scheduleDeckBlend(', '    const ig = inDeck.gain.gain');
  assert.match(sched, /loop: q\[2\] > 0 \? \[q\[1\], q\[1\] \+ q\[2\]\] : null/);
  assert.match(sched, /loop: null \}, \.\.\.cues, \.\.\.\(live\.deckGlide\?\.points \|\| \[\]\)\]/);
  // the glide back and the take-over start where the cues leave B
  assert.match(between(xf, '  function deckGlideBack(', '  // The new song is on YouTube'), /input = inTrackAt\(m, t0, t0 \+ D\)/);
  assert.match(between(xf, '  function blendTakeOver(', 'const earAfterGlide'), /m\.cuesIn\?\.length \? inTrackAt\(m, L\.t0, t\)/);
  // a sped-up song's low alignment score tries again on the next ticks (at most 5 more, ~0.9 s) before the plan is retried,
  // and a missed hand-over says why
  const ho = between(xf, '  function handOver(', '    startIdx = hit.index;');
  assert.match(ho, /if \(\(!hit \|\| hit\.score < minScore\) && steady && mix && amx\.state === 'done' && \(p\.alignMisses = \(p\.alignMisses \|\| 0\) \+ 1\) < 6\) \{\s+amx\.state = 'ready';\s+return;\s+\}\s+if \(!hit \|\| hit\.score < minScore\) \{ retryOrGiveUp/);
  assert.match(xf, /automix: the hand-over at \$\{handAt\.toFixed\(2\)\} s was missed \(\$\{why\}\)/);
  // the stretch deck loads the playing song's copy as soon as it is here, not only at the hand-over
  assert.match(xf, /const deckOk = amx\.plan\.style === 'loop' \|\| outgoingDeckReady\(g, amx\.plan\);\r?\n\s+if \(pos >= handAt - TICK_MS \/ 2000 && deckOk\) \{/);
  // the player (which can't jump) is lined up after the last cue, and taken over a while into that stretch
  const tko = between(xf, '  function blendTakeOver(', '    deck.quietUntil');
  assert.match(tko, /if \(lastCue != null\) tk = Math\.max\(tk, lastCue \+ GLIDE_EAR_SEC\);/);
  assert.match(tko, /const from = Math\.max\(Math\.min\(now \+ 0\.5, tk - 1\.5\), lastCue != null \? lastCue \+ 0\.05 : -Infinity\);/);
  assert.ok(tko.indexOf('tk = Math.max(tk, lastCue') < tko.indexOf('if (trackAt(tk + 0.5) > inPrep.end)'), 'the deck is checked to hold B to the later take-over');
  // on YouTube's player (no incoming deck) B plays straight on, lined up with the last cue
  assert.match(between(xf, '  function beginAutomix(', '    if (matched) {'), /mixInTrackTime: Math\.max\(0, c\[1\] - \(c\[0\] - late\) \* \(m\.rate \|\| 1\)\)/);
});

test('a mix called off by a seek back is asked for again (reqId cleared; playback.md 2)', () => {
  const ctx = vm.createContext({ live: { oldId: 'a', mix: null }, st: { id: 'a' }, reqId: 'a', failedId: '', plan: {}, tap: null,
    graph: () => ({ limit: () => {}, ctx: { currentTime: 0 } }), log: () => {}, streamDeckBack: () => {}, cleanup: () => {},
    dropPlan() { ctx.plan = null; }, BY_LISTENER: new Set(['seeked before the mix']) });
  vm.runInContext(between(xf, 'function abortLive(', 'const BY_LISTENER') + "\nabortLive('seeked before the mix');", ctx);
  assert.equal(ctx.reqId, '', 'the tick asks for the outro again when the song gets back to its mix');
  assert.equal(ctx.failedId, '', 'and the song is not marked as failed');
});


test('the mix is over at its window\'s end: the bar\'s "Mixing" and the overview stop there, not at the take-over (editor.md §6, 2026-12-15)', () => {
  // a blend of 18 s from t0 20; B glides on the incoming deck and the player takes over 3.3 s past the window (mixEnd)
  const run = (expr, live, now) => vm.runInContext(between(xf, '  function mixBeat()', '\n  function stepPulse') + between(xf, '  function mixShown()', '\n  function overviewSnapshot') + expr,
    vm.createContext({ live, graph: () => ({ ctx: { currentTime: now } }) }));
  const L = { phase: 'mixing', mixStart: 20, mixEnd: 41.3, winEnd: 38, beatSec: 0.5 };
  assert.ok(run('mixBeat()', L, 37.9), 'mixing inside the window');
  assert.equal(run('mixBeat()', L, 38.1), null, 'no "Mixing" past the window while B waits for the player');
  assert.equal(run('mixShown()', L, 37.9), L);
  assert.equal(run('mixShown()', L, 38.1), null, 'the overview no longer shows the mix past its window');
  // the player hasn't moved on yet (a late player): the mix stays the overview's, so the old pair isn't shown as editable
  assert.equal(run('mixShown()', { ...L, phase: 'asked' }, 38.1)?.phase, 'asked');
  // a plain crossfade (no window end of its own): as before, up to mixEnd
  assert.ok(run('mixBeat()', { phase: 'mixing', mixStart: 20, mixEnd: 26, beatSec: 0 }, 25.9));
  // set where the window is known: a blend's t0 + D, a loop mix's elementAt
  assert.match(xf, /live\.mixEnd = t0 \+ D;\r?\n\s+live\.winEnd = t0 \+ D;/);
  assert.match(xf, /live\.mixEnd = x\.elementAt \+ 0\.15;\r?\n\s+live\.winEnd = x\.elementAt;/);
  assert.match(between(xf, '  function overviewSnapshot() {', 'if (!A?.isEnabled())'), /const live = mixShown\(\);/);
});

test("Auto's tools (versions.md, 2026-12-15): a tail on Auto's own fader plays its sends and echo time; Auto's cue moves with the kick lock", () => {
  // autoSends with fake params: each records its events
  const param = (name, log) => ({ setValueAtTime: (v, t) => log.push([name, 'set', v, t]), linearRampToValueAtTime: (v, t) => log.push([name, 'lin', v, t]), exponentialRampToValueAtTime: (v, t) => log.push([name, 'exp', v, t]) });
  const log = [];
  const bus = { echoDelay: { delayTime: param('echoTime', log) }, delayDelay: { delayTime: param('delayTime', log) },
    inSend: { echoSend: { gain: param('inEcho', log) }, reverbSend: { gain: param('inReverb', log) }, delaySend: { gain: param('inDelay', log) } } };
  const ctx = vm.createContext({ fxBus: () => bus, live: { sends: { echoSend: { gain: param('outEcho', log) } } }, Math });
  vm.runInContext(between(xf, '  function curveAt(', '  // a bassDb ramp cut') + between(xf, '  function autoSends(', '  // the player\'s volume for the noise') + '\nthis.autoSends = autoSends;', ctx);
  const m = { durationSec: 8, curves: { durationSec: 8, out: { echoSend: [[4, 0], [8, 0.5]] }, in: {}, fxTime: { echoSec: 0.5, delaySec: 0.25 } } };
  ctx.autoSends({ ctx: { currentTime: 90 } }, m, 100, 8, 99);
  const js = (x) => JSON.stringify(x);
  assert.equal(js(log.filter((e) => e[0] === 'echoTime')), js([['echoTime', 'set', 0.5, 100]]), 'the echo time at the window\'s start');
  const out = log.filter((e) => e[0] === 'outEcho');
  assert.equal(js(out.slice(0, 3)), js([['outEcho', 'set', 0, 100], ['outEcho', 'set', 0, 104], ['outEcho', 'lin', 0.5, 108]]), 'A\'s send rises over the second half');
  assert.equal(js(out.at(-1)), js(['outEcho', 'set', 0, 108.002]), 'and shuts at the window\'s end (the return rings on)');
  assert.equal(log.filter((e) => e[0].startsWith('in')).length, 0, 'B sends nothing');
  // the copy gets its sends for Auto's tail too, and Auto's own fader path plays them
  assert.match(xf, /const sends = mix\?\.preset \|\| mix\?\.tools\?\.fx \? fxSends\(g, vol, mix\.curves\?\.out\) : null;/);
  assert.match(between(xf, '  function blendShape(', '    const name = m.v2'), /djFilters\(g, style, t0, D, pre\);\r?\n\s+if \(m\.tools\?\.fx\) autoSends\(g, m, t0, D, pre, skip\);/);
  // the kick lock moves Auto's cue with B's mix-in; a cue from a mix file stays as written
  const kick = (m) => {
    const L = { mix: m };
    const c = vm.createContext({ window: { __viviAutomix: { getVersion: () => 3, kickLock: () => ({ shift: 0.02, score: 0.8, gain: 0.3 }) } }, inPrep: { kick: {}, key: 'b' }, performance, log: () => {} });
    vm.runInContext(between(xf, '  function kickLockFor(', '  // The deck\'s way back') + '\nkickLockFor(L, { mono: [1], rate: 1, start: 0 }, 0);', Object.assign(c, { L }));
    return L.mix;
  };
  const auto = kick({ style: 'blend', nextId: 'b', mixInTrackTime: 10, cuesIn: [[6, 38.4]], tools: { moves: ['cue'], why: [''], cue: true } });
  assert.equal(js(auto.cuesIn.map((q) => q.map((v) => Math.round(v * 1e3) / 1e3))), '[[6,38.42]]');
  assert.equal(Math.round(auto.mixInTrackTime * 1e3) / 1e3, 10.02);
  assert.equal(js(kick({ style: 'blend', nextId: 'b', mixInTrackTime: 10, cuesIn: [[6, 38.4]] }).cuesIn), '[[6,38.4]]');
});

// ───────── the audit of 2026-12-16 ─────────
test("Audit 2026-12-16: before Next, A's video runs on at its playlist speed: no seek read from it (spotify-mixes.md rule 10)", () => {
  const run = (vRate, after) => {
    const calls = [];
    const live = { phase: 'asked', askedAt: 0, oldId: 'a', T: 10, aPos: 100, askAt: 1e9, t0: 14, vRate, mix: { style: 'blend', nextId: 'b', speedOut: vRate }, k: 1, volRef: 1, muted: false };
    const v = { paused: false, currentTime: 100 + after * vRate, volume: 1, muted: false };   // the <video> at the song's speed
    const ctx = vm.createContext({ live, st: { id: 'a', off: 0, rep: false, next: 'b' }, seconds: () => 6, clockStalled: () => false, CLOCK_STOPPED: 'x', AD_GRACE: 2,
      abortLive: (why) => calls.push('abort ' + why), askNext: () => calls.push('next'), performance: { now: () => 0 }, window: { __viviAutomix: { isEnabled: () => true } },
      g: { ctx: { currentTime: 10 + after }, video: v }, v });
    vm.runInContext(between(xf, 'function mixLevel(', 'const remaining0') + '\ndriveLive(g, v);', ctx);
    return calls;
  };
  assert.deepEqual(run(1.06, 55), [], 'x1.06, 55 s after the hand-over (counted at x1: 3.3 s off, "seeked before the mix")');
  assert.deepEqual(run(1.2, 30), []);
  assert.deepEqual(run(0.97, 120), []);
  assert.match(between(xf, '    const me = {', '    };'), /vRate: sA,/);
  // and the video's end, which Next must come before, at that speed too
  assert.equal((between(xf, '    me.askAt = mix ?', '    live = me;').match(/const oldEnd = T \+ \(st\.dur - me\.aPos\) \/ sA;/g) || []).length, 2);
});

test("Audit 2026-12-16: Analyse the queue's download is answered when a run before left the song in its slot (analyse-queue.md rule 3)", async () => {
  const page = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const handler = between(page, "} else if (d.type === 'prefetch') {", "} else if (d.type === 'bytes') {");
  const run = async (left) => {
    const said = [];
    const ctx = vm.createContext({
      files: new Map(), spareFiles: new Map(left ? [['X', { id: 'X', state: left }]] : []), MAX_FILES: 3, CLIENTS: [{ name: 'c' }], capturing: true,
      say: (m) => said.push(m), log() {}, performance, tryClient: async () => ({ itag: 251, size: 1048576, segs: [] }),
    });
    vm.runInContext(between(page, '  async function prefetchSong', '  // EBML variable-length') + '\nfunction handle(d) {' + handler.slice(handler.indexOf('{') + 1) + '}\nhandle({ spare: true, id: "X" });', ctx);
    await new Promise((r) => setTimeout(r, 10));
    return said.map((m) => `${m.state}${m.spare ? ' spare' : ''}`);
  };
  assert.deepEqual(await run('ready'), ['ready spare'], 'its copy from the run before');
  assert.deepEqual(await run('failed'), ['ready spare'], 'failed in the run before: downloaded again');
  assert.deepEqual(await run(null), ['ready spare']);
});

test('Audit 2026-12-16: Play these mixes queues every song of a long file, in parts of 100 (mix-file.md rule 7)', async () => {
  const page = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(page, /queueSongs\(Array\.isArray\(d\.ids\) \? d\.ids\.map\(String\) : \[\]\)/, 'no cap at 601 songs');
  const item = (id) => ({ playlistPanelVideoRenderer: { videoId: id } });
  let state = { queue: { items: [item('old')], selectedItemIndex: 0, queueContextParams: 'OLD', nextQueueItemId: 5 } };
  const store = {
    getState: () => state,
    dispatch: (a) => {
      const q = state.queue;
      if (a.type === 'CLEAR') state = { queue: { ...q, items: [] } };
      if (a.type === 'SET_QUEUE_CONTEXT_PARAMS') state = { queue: { ...q, queueContextParams: a.payload } };
      if (a.type === 'ADD_ITEMS') { const items = [...q.items]; items.splice(a.payload.index, 0, ...a.payload.items); state = { queue: { ...q, items } }; }
      if (a.type === 'RESET_ITEMS') state = { queue: { ...q, items: [...a.payload] } };
      if (a.type === 'SET_INDEX') state = { queue: { ...q, selectedItemIndex: a.payload } };
    },
  };
  const sizes = [];
  const document = { querySelector: (s) => (s === 'ytmusic-player-queue' ? { queue: { store: { store } } } : s === 'ytmusic-app'
    ? { networkManager: { fetch: async (url, body) => { sizes.push(body.videoIds.length); return { queueContextParams: 'NEW', queueDatas: body.videoIds.map((id) => ({ content: item(id) })) }; } } } : null) };
  const ctx = vm.createContext({ document, moviePlayer: () => ({ getVideoData: () => ({ video_id: 'x' }) }), log: () => {}, queueStore: () => store });
  vm.runInContext(between(page, 'async function queueSongs', '\n})();') + '\nthis.queueSongs = queueSongs;', ctx);
  const ids = Array.from({ length: 750 }, (_, i) => 's' + i);
  assert.equal(await ctx.queueSongs(ids), 750);
  assert.deepEqual(sizes, [100, 100, 100, 100, 100, 100, 100, 50]);
  assert.deepEqual(state.queue.items.map((it) => it.playlistPanelVideoRenderer.videoId), ids, "every song, in the file's order");
  assert.equal(state.queue.selectedItemIndex, 0);
  assert.match(between(xf, '  function queueSongs(ids) {', '  function askPage'), /\}, 120000\);/, 'the extension waits for the long write');
});

test('Audit 2026-12-16: a song that came in paused gets its paused plan (editor.md §9 rule 5)', () => {
  const gate = between(xf, '    const eligible = !v.paused', '    if (!eligible) {');
  const run = (amx, { paused = true, on = true } = {}) => {
    const planned = [];
    const ctx = vm.createContext({ v: { paused, playbackRate: 1 }, want: 1, gliding: false, N: 6, failedId: '', userAutoAdvance: true, g: {},
      st: { id: 'b', next: 'c', dur: 200, ad: false, rep: false }, amx, window: { __viviAutomix: { isEnabled: () => on } }, pausedPlan: () => planned.push(ctx.amx.id) });
    vm.runInContext(gate, ctx);
    return { planned, amx: ctx.amx };
  };
  assert.deepEqual(run({ id: '', state: 'idle', plan: null }).planned, ['b'], 'opened paused: planned (it said "Planning the mix…" until it played)');
  assert.deepEqual(run({ id: 'a', state: 'done', plan: {} }).planned, ['b'], 'a new song while paused');
  assert.deepEqual(run({ id: 'b', state: 'waiting', plan: { x: 1 } }).amx, { id: 'b', state: 'waiting', plan: { x: 1 } }, 'its own song: left as it is');
  assert.deepEqual(run({ id: '', state: 'idle', plan: null }, { on: false }).planned, [], 'Automix off: nothing');
  assert.deepEqual(run({ id: '', state: 'idle', plan: null }, { paused: false }).planned, [], 'playing: the tick plans it as before');
});
