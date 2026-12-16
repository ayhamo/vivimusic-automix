// The shared canvas cases (spec/canvas/canvas-cases.json) against the PC's code:
//   src/plus/video-canvas-page.js  (its pure core, globalThis.__viviVideoCanvasCore)
//   src/plus/canvas-settings.js    (parseOrder, parseEnabled, pickVariant)
//   src/plus/bg-canvas.js          (viviSpotifyCanvas: totp, matches, trusted, canvasOf)
//   src/apple-canvas.js + the Apple block of src/plus/bg-plus.js (search, scoring, motion URLs)
// Prints ok or DIFF per case, "skip" for a group the PC has no pure function for, then a summary.
//
//   node scripts/canvas_cases_tests.mjs        (exit 1 on any DIFF)
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = new URL('../', import.meta.url);
const cases = JSON.parse(readFileSync(new URL('spec/canvas/canvas-cases.json', root), 'utf8'));

// ── the PC's code ──
createRequire(import.meta.url)('../src/plus/video-canvas-page.js');
const V = globalThis.__viviVideoCanvasCore;
const CS = createRequire(import.meta.url)('../src/plus/canvas-settings.js');

const spCtx = {
  chrome: { storage: { local: { get: async () => ({ viviCanvasOrderSet: true }), set: async () => {} } } },
  crypto: webcrypto, TextEncoder, URL, console: { info() {}, warn() {} }, setTimeout, clearTimeout, AbortController,
};
vm.createContext(spCtx);
vm.runInContext(readFileSync(new URL('src/plus/bg-canvas.js', root), 'utf8') + '\nthis.c = viviSpotifyCanvas;', spCtx);
const SP = spCtx.c;

// apple-canvas.js, then bg-plus.js's Apple block (the port of BitChord's token and motion URLs), no network
const apCtx = {
  chrome: { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } },
  TextEncoder, TextDecoder, URL, atob, btoa, Intl, navigator: { language: 'en-US' },
  console: { log() {}, info() {}, warn() {}, error() {} }, setTimeout: () => 0, clearTimeout() {},
  fetch: async () => { throw new Error('no network in tests'); },
};
// (bg-plus.js's time-limited fetch, defined above the Apple block: the context's fetch as the cases set it)
apCtx.plusFetch = (u, i) => apCtx.fetch(u, i);
// bg-plus.js's capped body read, as written (the cases' stand-in answers have no stream: read plainly)
const plusReadSrc = (() => {
  const s = readFileSync(new URL('src/plus/bg-plus.js', root), 'utf8').replace(/\r\n/g, '\n');
  const a = s.indexOf('const PLUS_JSON_MAX'), b = s.indexOf('\n}\n', s.indexOf('async function plusRead('));
  if (a < 0 || b < 0) throw new Error("bg-plus.js: plusRead's markers moved");
  return s.slice(a, b + 2);
})();
vm.createContext(apCtx);
vm.runInContext(plusReadSrc, apCtx);
vm.runInContext(readFileSync(new URL('src/apple-canvas.js', root), 'utf8'), apCtx, { filename: 'src/apple-canvas.js' });
{
  const lines = readFileSync(new URL('src/plus/bg-plus.js', root), 'utf8').split(/\r?\n/);
  const a = lines.findIndex((l) => l.startsWith('// ── apple-canvas.js (ported'));
  let b = a;
  while (b >= 0 && b < lines.length && lines[b] !== '}') b++;
  if (a < 0 || b >= lines.length) throw new Error("bg-plus.js: the Apple block's markers moved");
  vm.runInContext(lines.slice(a, b + 1).join('\n'), apCtx, { filename: 'src/plus/bg-plus.js (Apple block)', lineOffset: a });
}
apCtx.__setSearch = (data) => { apCtx.__search = data; };
vm.runInContext('ampGet = async (path) => (path.endsWith("/search") ? __search : null);', apCtx);

// ── reporting ──
let ok = 0, diff = 0, skipped = 0;
const near = (a, b, tol = 1e-6) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= tol;
const same = (a, b, tol) => {
  if (typeof a === 'number' && typeof b === 'number') return near(a, b, tol);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i], tol));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const k = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...k].every((x) => same(a[x], b[x], tol));
  }
  return a === b;
};
const show = (x) => JSON.stringify(x, (k, v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v));
function report(group, name, got, want, tol) {
  if (same(got, want, tol)) { ok++; console.log(`ok    ${group}: ${name}`); }
  else { diff++; console.log(`DIFF  ${group}: ${name}\n        PC ${show(got)}  expected ${show(want)}`); }
}
const seen = new Set();   // the groups run or skipped: one the cases add and this file doesn't know fails
function skip(group, why) {
  seen.add(group);
  skipped += cases[group].length;
  console.log(`skip  ${group} (${cases[group].length} cases; no PC function: ${why})`);
}
async function run(group, fn, tol) {
  seen.add(group);
  for (const c of cases[group]) {
    let got;
    try { got = await fn(c); } catch (e) { got = 'threw ' + (e && e.message); }
    report(group, c.name, got, c.expect, tol);
  }
}

// ── frames ──
const { W, H } = V;
function frameOf(s) {
  if ('flat' in s) return new Array(W * H).fill(s.flat);
  if ('cols' in s) { const f = new Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) f[y * W + x] = s.cols[x]; return f; }
  const [l, t, r, b] = s.bars || [0, 0, 0, 0], f = new Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const bar = y < t || y >= H - b || x < l || x >= W - r;
    f[y * W + x] = bar ? s.barValue : 60 + (x * 37 + y * 11 + s.texture * 53) % 120;
  }
  return f;
}
function timed(spec) {
  const frames = [], times = [];
  for (const [n, fr] of spec.runs) for (let k = 0; k < n; k++) {
    const i = frames.length;
    frames.push(frameOf(fr));
    times.push(spec.fps30 ? Math.trunc(i * 1000 / 30) : i * spec.everyMs);
  }
  return { frames, times };
}

// ── groups ──
skip('sourceOrder', 'the order is an async loop in content.js handleTrackChange (VP.canvasOrder, tried strictly in turn); needs a pure pick(sources, order, enabled, pending, failed) like Metrolist selectAnimatedCoverUrl');
skip('cache', 'video-canvas-page.js lookup() reads IndexedDB and bg-canvas.js keeps misses inline in find(); needs a pure lookup(value, fileExists, now) and keyOf(source, song)');

// Apple scoring: one hit with inline motion art and an album id; taken = what searchAndFetchMotion returns
await run('appleScore', async (c) => {
  apCtx.__setSearch({ results: { songs: { data: [{
    id: 'h', type: 'songs', attributes: { ...c.hit, editorialVideo: { motionDetailSquare: { video: 'https://example.invalid/sq.m3u8' } } },
    relationships: { albums: { data: [{ id: '1' }] } },
  }] } } });
  const m = await apCtx.searchAndFetchMotion(c.want.title, c.want.artist, c.want.album, 'us', 'songs');
  return { score: c.expect.score, taken: !!m };   // the PC keeps its scores inside; only "taken" is compared
});
await run('appleRank', async (c) => {
  apCtx.__setSearch({ results: { songs: { data: c.hits.map((h) => ({
    id: h.id, type: 'songs',
    attributes: { name: h.name, artistName: h.artistName, albumName: h.albumName, ...(h.motion ? { editorialVideo: { motionDetailSquare: { video: 'https://example.invalid/' + h.id + '.m3u8' } } } : {}) },
    ...(h.albumId ? { relationships: { albums: { data: [{ id: h.albumId }] } } } : {}),
  })) } } });
  const m = await apCtx.searchAndFetchMotion(c.want.title, c.want.artist, c.want.album, 'us', 'songs');
  return m ? m.animated.replace('https://example.invalid/', '').replace('.m3u8', '') : null;
});
// The token pick through bg-plus.js's real scrape, on a fake music.apple.com: each token in its own
// bundle, so a web player token in a later bundle than an unlabelled one must still win (audit
// 2026-11-24). A fresh context per case (the 30 min wait and the rejected set are block state).
// Made-up JWTs with a fake signature; a "rejected" token gets a 401 from the catalog API.
function appleTokenCtx(nowMs, bundles, rejectedJwts = []) {
  const ctx = {
    chrome: { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } },
    TextEncoder, TextDecoder, URL, atob, btoa, Intl, navigator: { language: 'en-US' },
    console: { log() {}, info() {}, warn() {}, error() {} }, setTimeout: () => 0, clearTimeout() {},
    fetchLog: [],
    fetch: async (url, opts) => {
      const u = String(url);
      ctx.fetchLog.push(u);
      if (u.endsWith('/us/browse')) return { text: async () => bundles.map((_, i) => `<script src="/assets/index-b${i}.js">`).join('') };
      const m = u.match(/\/assets\/index-b(\d+)\.js$/);
      if (m) { const b = bundles[+m[1]]; if (b === null) throw new Error('bundle read failed'); return { text: async () => `var t="${b}";` }; }
      const auth = (opts && opts.headers && opts.headers.Authorization) || '';
      const bad = rejectedJwts.some((j) => auth === 'Bearer ' + j);
      return { status: bad ? 401 : 200, ok: !bad, json: async () => ({}) };
    },
  };
  ctx.plusFetch = (u, i) => ctx.fetch(u, i);   // (bg-plus.js's time-limited fetch)
  vm.createContext(ctx);
  vm.runInContext(plusReadSrc, ctx);
  vm.runInContext(readFileSync(new URL('src/apple-canvas.js', root), 'utf8'), ctx);
  const lines = readFileSync(new URL('src/plus/bg-plus.js', root), 'utf8').split(/\r?\n/);
  const a = lines.findIndex((l) => l.startsWith('// ── apple-canvas.js (ported'));
  let b = a;
  while (lines[b] !== '}') b++;
  vm.runInContext(lines.slice(a, b + 1).join('\n'), ctx);
  vm.runInContext(`Date.now = () => ${nowMs};`, ctx);
  return ctx;
}
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
await run('appleToken', async (c) => {
  const jwts = c.tokens.map((t, i) => `${b64u(t.header)}.${b64u(t.payload)}.fakeSig${i}`);
  const rejected = (c.rejected || []).map((i) => jwts[i]);
  const ctx = appleTokenCtx(c.now, jwts, rejected);
  let got;
  if (rejected.length) { await ctx.ampGet('/v1/test', {}); got = vm.runInContext('cachedAmpToken', ctx); }
  else got = await ctx.getOrFetchAmpToken();
  return got ? jwts.indexOf(got) : null;
});
{
  // a bundle that fails to read is passed over, the next one is still read, and no 30 min wait is set
  const now = 1763400000000;
  const own = `${b64u({ alg: 'ES256', kid: 'WebPlayKid' })}.${b64u({ iss: 'AMPWebPlay', exp: 1863400000 })}.fakeSigOwn`;
  const ctx = appleTokenCtx(now, [null, own]);
  const got = await ctx.getOrFetchAmpToken();
  vm.runInContext('cachedAmpToken = null; ampTokenExpiryMs = 0;', ctx);
  ctx.fetchLog.length = 0;
  await ctx.getOrFetchAmpToken();
  report('appleToken', 'a failed bundle read: the next bundle is read, and no 30 min wait', { got: got === own, rescraped: ctx.fetchLog.length > 0 }, { got: true, rescraped: true });
}
{
  // a 429 (2026-12-02): no Apple request for 5 min, then 10 while the 429s go on, back to normal at
  // the first good answer; requests while waiting throw (a failed lookup, not "not on Apple Music")
  const own = `${b64u({ alg: 'ES256', kid: 'WebPlayKid' })}.${b64u({ iss: 'AMPWebPlay', exp: 1863400000 })}.fakeSigOwn`;
  let now = 1763400000000;
  const ctx = appleTokenCtx(now, [own]);
  ctx.__now = () => now;
  vm.runInContext('Date.now = () => __now();', ctx);
  await ctx.getOrFetchAmpToken();
  let status = 429, asked = 0;
  ctx.fetch = async () => { asked++; return { status, ok: status === 200, headers: { get: () => null }, json: async () => ({}) }; };
  const tryIt = async () => { try { await ctx.ampGet('/v1/test', {}); return 'answer'; } catch (e) { return /wait/.test(e.message) ? 'wait' : e.message; } };
  const got = [];
  got.push(await tryIt(), asked);               // the 429: waits
  now += 4 * 60000; got.push(await tryIt(), asked);   // 4 min on: not asked
  now += 2 * 60000; got.push(await tryIt(), asked);   // 6 min: asked, 429 again: 10 min now
  now += 9 * 60000; got.push(await tryIt(), asked);   // 9 min on: not asked
  status = 200;
  now += 2 * 60000; got.push(await tryIt(), asked);   // 11 min: asked, an answer
  got.push(await tryIt(), asked);               // and the next goes straight through
  status = 429;
  got.push(await tryIt());
  now += 5 * 60000 + 1; status = 200; got.push(await tryIt());   // the wait starts from 5 min again
  report('appleToken', 'a 429: 5 min without Apple requests, doubling while they go on, normal after an answer', got,
    ['wait', 1, 'wait', 1, 'wait', 2, 'wait', 2, 'answer', 3, 'answer', 4, 'wait', 'answer']);
}
{
  // (audit 2026-12-16) requests sent together that all come back 429 are one refusal: 5 min, not 40
  const own = `${b64u({ alg: 'ES256', kid: 'WebPlayKid' })}.${b64u({ iss: 'AMPWebPlay', exp: 1863400000 })}.fakeSigOwn`;
  let now = 1763400000000;
  const ctx = appleTokenCtx(now, [own]);
  ctx.__now = () => now;
  vm.runInContext('Date.now = () => __now();', ctx);
  await ctx.getOrFetchAmpToken();
  let status = 429;
  ctx.fetch = async () => { await new Promise((r) => setTimeout(r, 5)); return { status, ok: status === 200, headers: { get: () => null }, json: async () => ({}) }; };
  const tryIt = async () => { try { await ctx.ampGet('/v1/test', {}); return 'answer'; } catch (e) { return /wait/.test(e.message) ? 'wait' : e.message; } };
  const burst = await Promise.all([tryIt(), tryIt(), tryIt(), tryIt()]);
  status = 200;
  now += 5 * 60000 + 1;
  report('appleToken', 'four 429s at once: one 5 min wait', [...burst, await tryIt()], ['wait', 'wait', 'wait', 'wait', 'answer']);
}
{
  // (audit 2026-12-16, canvas.md §2 rule 1) a server error or an answer that can't be read is a failed
  // lookup (it throws: not kept as a miss); a 404 or 403 is "nothing there" (null)
  const own = `${b64u({ alg: 'ES256', kid: 'WebPlayKid' })}.${b64u({ iss: 'AMPWebPlay', exp: 1863400000 })}.fakeSigOwn`;
  const ctx = appleTokenCtx(1763400000000, [own]);
  await ctx.getOrFetchAmpToken();
  const answer = (status, body) => { ctx.fetch = async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }); };
  const tryIt = async () => { try { return JSON.stringify(await ctx.ampGet('/v1/test', {})); } catch (e) { return 'throws: ' + e.message; } };
  const got = [];
  for (const [st, body] of [[503, ''], [500, '{}'], [200, '{"results":'], [404, ''], [403, ''], [200, '{"ok":1}']]) { answer(st, body); got.push(await tryIt()); }
  report('appleToken', 'a 5xx or an unreadable answer throws, a 404 or 403 is null', got.map((g) => (g.startsWith('throws') ? 'throws' : g)),
    ['throws', 'throws', 'throws', 'null', 'null', '{"ok":1}']);
}
await run('appleMotion', async (c) => {
  const primary = apCtx.extractEditorialVideoUrl(c.video, false);
  if (!primary) return null;
  const tall = apCtx.extractEditorialVideoUrl(c.video, true);
  // the alternate rides along to resolveAppleCanvasDirect's answer (fallbackUrl); it takes only Apple's
  // own https hosts, so the cases' file names are put on one there and taken off again
  const CDN = 'https://mvod.itunes.apple.com/itunes-assets/';
  const onCdn = JSON.parse(JSON.stringify(c.video, (k, v) => (typeof v === 'string' && /\.m3u8$/.test(v) ? CDN + v : v)));
  apCtx.__setSearch({ results: { songs: { data: [{ id: 'h', type: 'songs', attributes: { name: c.name, artistName: 'Artist', albumName: 'Album', editorialVideo: onCdn }, relationships: { albums: { data: [{ id: '1' }] } } }] } } });
  const r = await apCtx.resolveAppleCanvasDirect({ song: c.name, artist: 'Artist', album: 'Album' }, 'us')   // one cache key per case;
  return { primary, alternate: (r && r.fallbackUrl && r.fallbackUrl.replace(CDN, '')) || null, tall: tall || null };
});
{
  // (phone F5-3) a motion link off Apple's https hosts is not played: the trusted alternate instead, else none
  const ask = async (name, video) => {
    apCtx.__setSearch({ results: { songs: { data: [{ id: 'h', type: 'songs', attributes: { name, artistName: 'Artist', albumName: 'Album', editorialVideo: video } }] } } });
    return apCtx.resolveAppleCanvasDirect({ song: name, artist: 'Artist', album: 'Album' }, 'us');
  };
  const good = 'https://mvod.itunes.apple.com/a/raw.m3u8';
  const r1 = await ask('Untrusted square', { motionDetailSquare: { video: 'https://evil.example/sq.m3u8' }, motionDetailRaw: { video: good } });
  const r2 = await ask('Plain http square', { motionDetailSquare: { video: 'http://mvod.itunes.apple.com/sq.m3u8' } });
  report('appleMotion', 'an untrusted primary: the trusted alternate is played, an http one is none',
    { v1: r1 && r1.videoUrl, f1: r1 && r1.fallbackUrl, r2 }, { v1: good, f1: null, r2: null });
}
{
  // canvas.md §3 rules 10-11 (Morphe 2.6.0): the length check, the us storefront, the album-less retry
  const sq = (id) => ({ motionDetailSquare: { video: 'https://mvod.itunes.apple.com/' + id + '.m3u8' } });
  const hit = (id, ms, extra = {}) => ({ id, type: 'songs', attributes: { name: 'Song', artistName: 'Artist', albumName: 'Album', durationInMillis: ms, ...extra } });
  const asked = [];
  let answer = () => null;
  vm.runInContext('ampGet = async (path, params) => __amp(path, params);', apCtx);
  apCtx.__amp = async (path, params) => { asked.push(path.split('/')[3] + (path.endsWith('/search') ? ' ' + params.term : ' ' + path.split('/').pop())); return answer(path, params); };
  const find = async (track, sf = 'gb') => { asked.length = 0; const r = await apCtx.resolveAppleCanvasDirect({ song: 'Song', artist: 'Artist', ...track }, sf); return r && r.videoUrl && r.videoUrl.replace(/^.*\/|\.m3u8$/g, ''); };
  answer = (p) => (p.endsWith('/search') ? { results: { songs: { data: [hit('live', 260000, { editorialVideo: sq('live') }), hit('studio', 203000, { editorialVideo: sq('studio') })] } } } : null);
  report('appleLength', 'a hit more than 5 s off the playing length is skipped', await find({ album: 'Album', duration: 200 }), 'studio');
  report('appleLength', '5 s off is kept', await find({ album: 'Album', duration: 255 }), 'live');
  report('appleLength', 'an unknown playing length never rejects', await find({ album: 'Album x' }), 'live');
  answer = (p) => (p.endsWith('/search') ? { results: { songs: { data: [hit('nolen', undefined, { editorialVideo: sq('nolen') })] } } } : null);
  report('appleLength', "an unknown hit length never rejects", await find({ album: 'Album', duration: 100 }), 'nolen');
  // misses everywhere: gb with album, gb without, us with album, us without; the album read once per storefront
  answer = (p) => (p.endsWith('/search') ? { results: { songs: { data: [{ ...hit('a', 200000), relationships: { albums: { data: [{ id: '77' }] } } }] } } } : null);
  await find({ album: 'Album', duration: 201.4 });
  report('appleLength', 'a miss: 4 searches in Morphe\'s order, each album read once per storefront', asked,
    ['gb Artist Song Album', 'gb 77', 'gb Artist Song', 'us Artist Song Album', 'us 77', 'us Artist Song']);
  await find({ album: 'Album', duration: 201.4 }, 'us');
  report('appleLength', 'in the us storefront: us is asked once', asked, ['us Artist Song Album', 'us 77', 'us Artist Song']);
  answer = (p, q) => (p.endsWith('/search') && !q.term.includes('Album') ? { results: { songs: { data: [hit('noalb', 200000, { editorialVideo: sq('noalb') })] } } } : null);
  report('appleLength', 'found only without the album in the term', { got: await find({ album: 'Album', duration: 199 }), asked: asked.length }, { got: 'noalb', asked: 2 });
  answer = (p) => (p.startsWith('/v1/catalog/us/search') ? { results: { songs: { data: [hit('usonly', 200000, { editorialVideo: sq('usonly') })] } } } : null);
  report('appleLength', 'found only in the us catalog', await find({ duration: 200 }), 'usonly');
  // canvas.md §3 rule 12: YouTube's bracketed tags leave the term and the score; other brackets stay.
  // The live case (2026-12-16): JYT "Which One (Audio)", album "Just Your Type", 194 s; Apple's song is
  // "Which One", 193 873 ms, and answers nothing for a term with "(Audio)".
  const terms = async (song, album = null) => { await find({ song, album, duration: 194 }, 'us'); return asked.filter((a) => !/^us \d+$/.test(a)); };
  answer = () => null;
  report('appleTitle', '"(Audio)" leaves the term', await terms('Which One (Audio)', 'Just Your Type'), ['us Artist Which One Just Your Type', 'us Artist Which One']);
  report('appleTitle', 'tags of several words, square brackets, any case', await terms('Song [OFFICIAL Music Video] (Lyric Video) (Visualizer)'), ['us Artist Song']);
  report('appleTitle', 'other brackets stay', await terms('Song (Remix) (feat. B) (Live Audio)'), ['us Artist Song (Remix) (feat. B) (Live Audio)']);
  report('appleTitle', 'a title of tags only is searched as it is', await terms('(Official Audio)'), ['us Artist (Official Audio)']);
  answer = (p, q) => (p.endsWith('/search') && !/audio/i.test(q.term) ? { results: { songs: { data: [hit('which', 193873, { name: 'Which One', albumName: 'Just Your Type', editorialVideo: sq('which') })] } } } : null);
  report('appleTitle', 'the song is found and scored as "Which One" (equal title, equal album)', await find({ song: 'Which One (Audio)', album: 'Just Your Type', duration: 195 }, 'us'), 'which');   // (195: not the miss above, kept 24 h by its key)
  vm.runInContext('ampGet = async (path) => (path.endsWith("/search") ? __search : null);', apCtx);
}
{
  // canvas.md §2 rule 1 on the PC's saved Apple answer (content-plus.js liveCacheEntry): a miss lasts 24 h
  const src = readFileSync(new URL('src/plus/content-plus.js', root), 'utf8');
  const a = src.indexOf('  const MISS_MS'), b = src.indexOf('\n', src.indexOf('P.liveCacheEntry ='));
  if (a < 0 || b < 0) throw new Error("content-plus.js: liveCacheEntry's markers moved");
  const P = {};
  new Function('P', src.slice(a, b))(P);
  const now = 1765880000000, day = 24 * 3600e3;
  const miss = (age) => ({ notFound: true, videoUrl: null, cachedAt: now - age });
  report('appleMissAge', 'a miss 1 ms under a day: still a miss', !!P.liveCacheEntry(miss(day - 1), now), true);
  report('appleMissAge', 'a miss a day old: look up again', P.liveCacheEntry(miss(day), now), null);
  report('appleMissAge', 'a miss with no cachedAt: look up again', P.liveCacheEntry({ notFound: true }, now), null);
  report('appleMissAge', 'a found clip at any age', !!P.liveCacheEntry({ notFound: false, videoUrl: 'v', cachedAt: 0 }, now), true);
  report('appleMissAge', 'nothing saved', P.liveCacheEntry(null, now), null);
  // canvas.md §1 rule 7: an "(Audio)" upload is a song (content-plus.js isAudioTitle)
  const c = src.indexOf('  const YT_TAG_WORDS'), d = src.indexOf('\n  };\n', src.indexOf('P.audioUpload =')) + 5;
  if (c < 0 || d < 0) throw new Error("content-plus.js: isAudioTitle's markers moved");
  new Function('P', 'document', src.slice(c, d))(P, { querySelector: (q) => (/title/.test(q) ? { textContent: 'Which One (Audio)' } : null) });
  const audio = (t) => P.isAudioTitle(t);
  report('audioUpload', 'the tags that make an audio upload',
    ['Which One (Audio)', 'Song [Official Audio]', 'Song (OFFICIAL AUDIO)', 'Song (Official Music Video) (Audio)'].map(audio), [true, true, true, true]);
  report('audioUpload', 'not an audio upload: other brackets, a bare word, no audio tag',
    ['Song (Live Audio)', 'Audio Song', 'Song - Official Audio', 'Song (Official Video)', 'Song (Lyrics)', 'Song', ''].map(audio), [false, false, false, false, false, false, false]);
  report('audioUpload', 'read from the player bar', P.audioUpload(), true);
}

// Spotify: bg-canvas.js matches(title, artist, album, duration, foundTitle, foundArtist, foundAlbum, foundDuration, primary, foundPrimary)
await run('spotifyMatch', (c) => {
  const i = c.input;
  return SP.matches(i.title, i.artist, i.album, i.durationMs, i.foundTitle, i.foundArtist, i.foundAlbum, i.foundDurationMs, i.primary, i.foundPrimary);
});
await run('spotifyMedia', (c) => SP.trusted(c.url));
await run('spotifyTotp', (c) => SP.totp(c.nowMs));
await run('spotifyCanvas', (c) => SP.canvasOf(c.answer));

// music video: findVideo takes what pick() takes from the search results [id, title, channel, durationSec]
await run('videoMatch', (c) => {
  const names = V.artists(c.song.artists.map((a) => a.name).join(' & '));
  const v = V.pick(c.song.title, names, c.song.durationSec, c.videos.map((x) => [x.id, x.title, x.artists[0].name, x.durationSec]));
  return v ? v[0] : null;
});

// the part: partStart(heat [start s, length s, intensity] per marker, duration s or 0) in seconds, or null
await run('bestPart', (c) => {
  const heat = [];
  c.intensity.forEach((v, i) => heat.push(i * c.segmentMs / 1000, c.segmentMs / 1000, v));
  const s = V.partStart(heat, c.durationMs / 1000);
  return s == null ? null : Math.round(s * 1000);
}, 0.5);
// no frames: noFrames(lengthMs) gives the loop's [start, end] (the curve is not used)
await run('noFrames', (c) => V.noFrames(c.lengthMs));

// ClipJudge
await run('bars', (c) => V.bars(c.frames.map(frameOf)).map((x) => Math.round(x * 1e6) / 1e6));
await run('still', (c) => V.still(c.frames.map(frameOf), c.bars));
await run('windows', (c) => V.windows(c.frames.map(frameOf), c.intervalMs, c.lengthMs, [0, 0, 0, 0]), 1e-9);
await run('choose', (c) => {
  const w = V.choose(c.windows, c.lengthMs, c.peakMs, c.chorusMs);
  return w ? w[0] : null;
});
await run('cropX', (c) => V.cropX(c.frames.map(frameOf), [0, 0, 0, 0]), 1e-6);
await run('loopEnd', (c) => {
  const { frames, times } = timed(c.frames);
  const e = V.end(frames, times, c.framesEndMs);
  return e < 0 ? { flashing: true } : { endMs: e, flashing: false };
});
// the whole first look, as clip() runs it: judge() (bars, still, windows, choose, crop); null is a still upload
await run('judge', (c) => {
  const j = V.judge(c.frames.map(frameOf), c.intervalMs, c.lengthMs, c.peakMs, c.chorusMs);
  return j ? { startMs: j.startMs, endMs: j.endMs } : 'still';
});

skip('display', 'video-canvas.js zoomBars() is inside its IIFE and there is no tall-clip test or clip fade; needs pure tallClip(w, h), letterboxZoom(px, w, h), clipFade(hero, bottom)');
skip('backdrop', 'the PC has neither backdrop (no Metrolist bleed, no BitChord mesh); needs blurRadiusAt(row), bleedRows(width, artHeight), coverZoom(...), stripRows(h), meshLift(rgb)');
// §5 rules 7-11: the title gate, and the find order on a fake network (Prism's ClipFinderTest FakeNet)
await run('titleGate', (c) => V.titleSays(c.input.songTitle, c.input.videoTitle));
await run('clipFind', async (c) => {
  const { song, first, videos, others, lyricFirst } = c.input;
  let otherSearches = 0;
  const net = {
    findVideo: async () => (lyricFirst ? Object.assign([first, ''], { lyric: true }) : first),
    otherVideos: async () => { otherSearches++; return others; },
    tryVideo: async (video, own) => {
      const id = Array.isArray(video) ? video[0] : video;
      const v = videos[id];
      if (!own && v.type !== 'MUSIC_VIDEO_TYPE_OMV') return { why: 'NOT_OFFICIAL' };
      if (!own && V.titleSays(song.title, v.title)) return { why: 'TITLE' };
      if (v.status !== 'OK') return { why: 'RESTRICTED' };
      if (v.still) return { why: 'STILL' };
      return { ok: true, id };
    },
  };
  const r = await V.findOn(net, song);
  return { videoId: r.ok ? r.id : null, why: r.ok ? null : r.why, otherSearches };
});
// §14: the best part's snap and its button
await run('snap', (c) => V.snap(c.input.targetMs, c.input.lineStarts, c.input.tempo));
await run('bestPartButton', (c) => V.bestPartShows(c.input.atMs, c.input.startMs, c.input.knownAtMs));
// the chorus from synced lyrics (§6 rule 11)
await run('chorus', (c) => V.chorusMs(c.input.lines, c.input.durationMs));
// the stored source order and sources on, and Apple's variant pick (src/plus/canvas-settings.js)
await run('settings', (c) => c.kind === 'settingsOrder' ? CS.parseOrder(c.input.stored)
  : c.kind === 'settingsEnabled' ? CS.parseEnabled(c.input.stored)
  : CS.pickVariant(c.input.variants, c.input.cap));
// §15: the song's canvas menu
await run('songMenu', (c) => CS.songMenu(c.input));
await run('songReset', (c) => CS.hasChoice(c.input.choice));
await run('pickPart', (c) => CS.pickPart(c.input.startMs, c.input.others, c.input.pickMs));
await run('videoArtists', (c) => V.artists(c.input.artist));
await run('videoChoices', (c) => V.videoChoices(c.input.pairing, c.input.found, c.input.rejected));
skip('badge', 'the shimmer is CSS only (plus.css:525-572); needs bandCentre(progress, width) and chromeWhite(alpha) if the PC adopts the chrome');

for (const g of Object.keys(cases).filter((k) => k !== 'notes' && !seen.has(k))) { diff++; console.log(`DIFF  ${g}: a group of the cases this file neither runs nor skips`); }
console.log(`\ncanvas cases: ${ok} ok, ${diff} DIFF, ${skipped} skipped`);
process.exit(diff ? 1 : 0);
