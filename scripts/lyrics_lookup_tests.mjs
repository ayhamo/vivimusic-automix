// LRCLIB lookups (src/lyrics.js, src/plus/lyrics-rules.js): the right search result, the pause after "too many
// requests", songs without singing; and likes Last.fm refuses (src/background.js). No network.
//
//   node --test scripts/lyrics_lookup_tests.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const row = (artistName, trackName, duration, more = {}) => ({ artistName, trackName, duration, syncedLyrics: `[00:05.00]${artistName} sings\n[00:20.00]${trackName}`, plainLyrics: `${artistName} sings\n${trackName}`, instrumental: false, ...more });

// the page's lyrics code, with LRCLIB the only source; answer(path, query) is its server
function page(answer, on = { lrclib: true }) {
  const calls = [], clock = { now: 1766600000000 };
  class FakeDate extends Date { static now() { return clock.now; } }
  const providers = Object.fromEntries(['lyricsplus', 'betterlyrics', 'lrcred', 'musixmatch', 'unison', 'binilyrics', 'paxsenix', 'genius', 'simpmusic', 'ytmusic', 'ytcaptions', 'spotify', 'lrclib'].map((k) => [k, !!on[k]]));
  const ctx = vm.createContext({ console: { log() {}, warn() {} }, setTimeout: (f, ms) => setTimeout(f, ms).unref(), clearTimeout,   // (a time limit still running must not hold the tests open)
    URL, URLSearchParams, structuredClone, Date: FakeDate, navigator: { onLine: true },
    fetch: async (url) => {
      const u = new URL(url), path = u.pathname.split('/').pop(), q = Object.fromEntries(u.searchParams);
      calls.push(path);
      const a = answer(path, q);
      return { ok: !a.status, status: a.status ?? 200, headers: { get: (h) => (h === 'Retry-After' ? a.retry ?? null : null) }, json: async () => a.body };
    },
    chrome: { storage: { local: { get: (d, cb) => cb?.({ ...d, lyricsProviders: providers }) }, onChanged: { addListener() {} } }, runtime: { sendMessage: async () => null, onMessage: { addListener() {} } } } });
  ctx.window = ctx; ctx.globalThis = ctx;
  for (const f of ['plus/lyrics-plus.js', 'plus/lyrics-rules.js', 'lyrics.js']) vm.runInContext(src(f), ctx);
  return { L: ctx.__viviLyrics, R: ctx.__viviLyricsRules, calls, clock };
}
const none = { status: 404 };
const text = (r) => r && r.lines.map((l) => l.text).join(' / ');

test('the search result that is the song, not the first one', async () => {
  const rows = [row('David Guetta', 'Hey Mama', 40), row('The Black Eyed Peas', 'Hey Mama', 193), row('David Guetta, Nicki Minaj', 'Hey Mama (feat. Bebe Rexha)', 192)];
  const { L } = page((p) => (p === 'get' ? none : { body: rows }));
  assert.match(text(await L.fetchBestLyrics({ song: 'Hey Mama', artist: 'David Guetta', duration: 193 })), /Nicki Minaj sings/);
});

test('no result that fits: no lyrics, rather than another song\'s', async () => {
  const { L } = page((p) => (p === 'get' ? none : { body: [row('Asia', 'Midnight Sun', 226), row('Zara Larsson', 'Lush Life', 190)] }));
  assert.equal(await L.fetchBestLyrics({ song: 'Midnight Sun', artist: 'Zara Larsson', duration: 190 }), null);
});

test('by the title alone: only within 3 s, the song\'s own artist first', () => {
  const { R } = page(() => none), t = { song: 'Hey Mama', artist: '', rawArtist: 'David Guetta', duration: 193 };
  const rows = [row('The Black Eyed Peas', 'Hey Mama', 215), row('A Cover Band', 'Hey Mama', 193), row('David Guetta', 'Hey Mama', 191)];
  assert.equal(R.pickLrclib(rows, t).row.artistName, 'David Guetta');
  assert.equal(R.pickLrclib(rows.slice(0, 1), t), null);
  // the uploader's name only: two songs share the title, so neither; a cover's same words are one song
  const words = { plainLyrics: 'be my woman girl I will be your man', syncedLyrics: null }, other = { plainLyrics: 'cutie cutie make sure you move your booty', syncedLyrics: null };
  const up = { ...t, rawArtist: 'Some Channel' };
  assert.equal(R.pickLrclib([row('A', 'Hey Mama', 193, words), row('B', 'Hey Mama', 215, other)], up), null);
  assert.equal(R.pickLrclib([row('A', 'Hey Mama', 193, words), row('B', 'Hey Mama', 215, words)], up).row.artistName, 'A');
  assert.equal(R.pickLrclib(rows, { ...t, duration: null }), null, 'no length to go by');
});

test('the same song at another length: its text, without the times', async () => {
  const { L } = page((p) => (p === 'get' ? none : { body: [row('Ann', 'Rain', 220)] }));
  const r = await L.fetchBestLyrics({ song: 'Rain', artist: 'Ann', duration: 190 });
  assert.equal(r.mode, 'plain');
  assert.equal(r.provider, 'LRCLIB');
});

test('titles: remaster notes, accents and features don\'t matter, a live cut or a remix does', () => {
  const { R } = page(() => none);
  const pick = (title, song, more = {}) => !!R.pickLrclib([row('Queen', title, 354)], { song, artist: 'Queen', duration: 354, ...more });
  assert.ok(pick('Bohemian Rhapsody - Remastered 2011', 'Bohemian Rhapsody'));
  assert.ok(pick('Bohemian Rhapsody', 'Bohemian Rhapsody (Remastered 2011)'));
  assert.ok(pick('Déjà Vu', 'Deja vu'));
  assert.ok(pick('Don’t Stop Me Now', "Don't Stop Me Now"));
  assert.ok(pick('الليل', 'الليل'), 'titles in other scripts');
  assert.ok(!pick('Bohemian Rhapsody (Live at Wembley)', 'Bohemian Rhapsody'));
  assert.ok(!pick('Song (Remix)', 'Song'));
  assert.ok(pick('Song (Remix)', 'Song', { rawSong: 'Song (Remix)' }));
  assert.ok(!pick('Bohemian', 'Bohemian Rhapsody'));
});

test('"too many requests": no second request, LRCLIB left alone as long as it asks, then asked again', async () => {
  let busy = true;
  const { L, calls, clock } = page((p) => (busy ? { status: 429, retry: '120' } : p === 'get' ? { body: row('Ann', 'Rain', 190) } : { body: [] }));
  assert.equal(await L.fetchBestLyrics({ song: 'Rain', artist: 'Ann', duration: 190 }), null);
  assert.deepEqual(calls, ['get'], 'neither the search nor the title-only try');
  busy = false; clock.now += 119e3;
  await L.fetchBestLyrics({ song: 'Snow', artist: 'Bob', duration: 200 });
  assert.equal(calls.length, 1, 'another song waits too');
  clock.now += 17e3;
  assert.match(text(await L.fetchBestLyrics({ song: 'Rain', artist: 'Ann', duration: 190 })), /Ann sings/, 'the busy answer was not kept as "no lyrics"');
});

test('Retry-After: seconds, a date, none, nonsense, too long', () => {
  const { R } = page(() => none), now = Date.parse('2026-12-25T12:00:00Z');
  assert.deepEqual(['30', 'Fri, 25 Dec 2026 12:02:00 GMT', null, 'soon', '0', '99999'].map((h) => R.retryAfterMs(h, now)), [30e3, 120e3, 60e3, 60e3, 60e3, 3600e3]);
});

test('an instrumental: said so, and not searched further by its title', async () => {
  const bare = { syncedLyrics: null, plainLyrics: null, instrumental: true };
  const { L, calls } = page((p) => (p === 'get' ? { body: row('Hans Zimmer', 'Time', 276, bare) } : { body: [row('Pink Floyd', 'Time', 275)] }));
  const t = { song: 'Time', artist: 'Hans Zimmer', duration: 275 };
  assert.equal(await L.fetchBestLyrics(t), null);
  assert.deepEqual(calls, ['get']);
  assert.equal(L.isInstrumental(t), true);
  assert.equal(L.isInstrumental({ song: 'Time', artist: 'Pink Floyd' }), false);
});

test('a like Last.fm refuses: told once, not sent again until the browser restarts', async () => {
  const bg = src('background.js'), a = bg.indexOf('const LASTFM_PRO_REQUIRED'), b = bg.indexOf('\n}\n', bg.indexOf('async function handleLastfmLove(')) + 3;
  assert.ok(a > 0 && b > a);
  const session = {}; let sent = 0, code = 11;
  const ctx = vm.createContext({ chrome: { storage: { session: { get: async (k) => ({ [k]: session[k] }), set: async (o) => { Object.assign(session, o); } } } },
    lastfmGetSession: async () => ({ sessionKey: 'k' }), lastfmLoveTrack: async () => { sent++; throw Object.assign(new Error('no'), { lastfmCode: code }); } });
  vm.runInContext(bg.slice(a, b) + '\nthis.love = handleLastfmLove;', ctx);
  assert.equal((await ctx.love({}, true)).refused, undefined, 'a passing error is not a refusal');
  code = 33;
  assert.equal((await ctx.love({}, true)).tell, true);
  const again = await ctx.love({}, true);
  assert.deepEqual([again.refused, again.tell, sent], [true, undefined, 2]);
});

test('KuGou says "pure music": no lyrics, "Instrumental", and no search by the title alone', async () => {
  const { L, calls } = page((p) => (p === 'getLyrics' ? { body: { lyrics: '[00:00.00]Alpha - Ann\n[00:05.00]纯音乐，请欣赏' } } : p === 'get' ? none : { body: [row('Bob', 'Alpha', 200)] }), { betterlyrics: true, lrclib: true });
  const t = { song: 'Alpha', artist: 'Ann', duration: 200 };
  assert.equal(await L.fetchBestLyrics(t), null);
  assert.equal(L.isInstrumental(t), true);
  assert.equal(calls.filter((c) => c === 'search').length, 1);
});

// the panel's own part (src/plus/lyrics-ui-plus.js) on a stand-in list
test('The lit line follows a song shown anew with as many lines, a duet lights both, a gap mark comes and goes', () => {
  const names = () => { const s = new Set(); return { add: (c) => s.add(c), remove: (c) => s.delete(c), has: (c) => s.has(c), toggle: (c, on) => (on ? s.add(c) : s.delete(c)), [Symbol.iterator]: () => s[Symbol.iterator]() }; };
  const el = () => ({ classList: names(), dataset: {}, style: {}, children: [], append(...x) { this.children.push(...x); }, insertBefore(x, at) { this.children.splice(this.children.indexOf(at), 0, x); },
    set className(v) { this.classList.add(v); }, set innerHTML(v) { this.children = v.match(/<i>/g).map(el); }, querySelectorAll(q) { return this.children.filter((x) => x.classList.has(q.slice(1))); } });
  const ctx = vm.createContext({ document: { createElement: el, head: el(), addEventListener() {} }, chrome: { storage: { local: { get: async (d) => d }, onChanged: { addListener() {} } } }, navigator: {} });
  ctx.window = ctx;
  for (const f of ['plus/lyrics-rules.js', 'plus/lyrics-ui-plus.js']) vm.runInContext(src(f), ctx);
  const U = ctx.__viviPlus.lyricsUi;
  const shown = (times) => {
    const list = el(), lines = times.map(([start, end]) => ({ start, end }));
    for (const l of lines) { const e = el(); e.className = 'vivi-lyrics-line'; Object.assign(e.dataset, { start: String(l.start), end: String(l.end) }); list.append(e); }
    U.addGaps(list, { mode: 'line', lines });
    const els = list.querySelectorAll('.vivi-lyrics-line'), gap = list.querySelectorAll('.vivi-lyrics-gap')[0];
    return { at: (ms) => els.indexOf(U.activeLine(els, ms, 'line')), els, gap: () => [gap.classList.has('on'), gap.children.filter((d) => d.classList.has('f')).length] };
  };
  const a = shown([[0, 1000], [2000, 3000], [2500, 4000]]);
  assert.deepEqual([a.at(100), a.at(1900), a.at(2400)], [0, 1, 1]);
  assert.equal(a.els[2].classList.has('vivi-lyrics-active'), true, 'the second voice');
  const b = shown([[9000, 10000], [11000, 12000], [13000, 14000]]);
  assert.deepEqual([b.at(100), b.gap(), b.at(5000), b.gap(), b.at(8500), b.gap()], [-1, [true, 1], -1, [true, 2], 0, [false, 2]]);
  assert.equal(b.at(11500), 1);
});
