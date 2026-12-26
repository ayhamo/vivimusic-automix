// Tests for the Spotify transfer: src/plus/song-match.js (which result is the song), src/ytm-page.js (the
// search and its limits), src/transfer.js (pauses and counts) and the track fields src/spotify.js reads.
//
//   node --test scripts/spotify_transfer_tests.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
await import('../src/plus/song-match.js');
const M = globalThis.__viviSongMatch;

const song = (o = {}) => ({ videoId: 'v', title: 'Alpha', artists: ['Artist'], album: 'First', durationMs: 200000, video: false, explicit: false, ...o });
const want = (o = {}) => ({ song: 'Alpha', artist: 'Artist', artists: ['Artist'], album: 'First', durationMs: 200000, explicit: false, ...o });
const asRows = (rows) => rows.map((r, i) => song({ videoId: String(i), ...r }));
const picks = (w, ...rows) => M.pick(want(w), asRows(rows))?.videoId ?? null;
const guesses = (w, ...rows) => M.pick(want(w), asRows(rows), true)?.videoId ?? null;

test('text is compared without case, accents and punctuation, but keeps other scripts', () => {
  assert.equal(M.plainText('AC/DC'), 'acdc');
  assert.equal(M.plainText('Don’t  Stop!'), 'dont stop');
  assert.equal(M.plainText('Şımarık'), 'simarik');
  assert.equal(M.plainText('夜に駆ける'), '夜に駆ける');
  assert.notEqual(M.plainText('कि'), M.plainText('की'));
});

test('the song itself, however the two services write it', () => {
  assert.equal(picks({}, {}), '0');
  assert.equal(picks({ song: 'Alpha (feat. Guest)', artists: ['Artist', 'Guest'] }, { title: 'ALPHA' }), '0');
  assert.equal(picks({ song: 'Alpha - Remastered 2011' }, { title: 'Alpha (Remastered 2011)' }), '0');
  assert.equal(picks({ artists: ['The Artists'] }, { artists: ['Artists - Topic'] }), '0');
  assert.equal(picks({ song: 'Alpha - Live' }, { title: 'Alpha (Live)' }), '0');
  assert.equal(picks({ song: 'Live Forever' }, { title: 'Live Forever' }), '0');
  assert.equal(picks({ artists: undefined, artist: 'Earth, Wind & Fire' }, { artists: ['Earth, Wind & Fire'] }), '0');
});

test('another song, a cover or another version is not found', () => {
  assert.equal(picks({}), null);
  assert.equal(picks({}, { title: 'Beta' }), null);
  assert.equal(picks({}, { artists: ['Somebody'], album: 'Covers' }), null);
  assert.equal(picks({ artists: ['Drake'] }, { artists: ['Drake Bell'], album: 'Other' }), null);
  for (const v of ['Live', 'Remix', 'Acoustic', 'Karaoke Version', 'Sped Up', 'Instrumental', 'Demo']) {
    assert.equal(picks({}, { title: `Alpha (${v})` }), null, v);
    assert.equal(picks({ song: `Alpha - ${v}` }, {}), null, v);
  }
  assert.equal(picks({ song: 'Saga (Part 1)' }, { title: 'Saga (Part 2)' }), null);
  assert.equal(picks({}, { durationMs: 215000 }), null, 'far too long');
});

test('another concert or remixer is told by the length', () => {
  assert.equal(picks({ song: 'Alpha - Live at Hall One' }, { title: 'Alpha (Live at Hall Two)', durationMs: 205000 }), null);
  assert.equal(picks({ song: 'Alpha - Live at Hall One' }, { title: 'Alpha (Live)', durationMs: 201000 }), '0');
  assert.equal(picks({}, { title: 'Alpha (Zebra)', durationMs: 205000 }), null);
  assert.equal(picks({}, { title: 'Alpha (Zebra)', durationMs: 201000 }), '0');
  assert.equal(picks({}, { title: 'Alpha - Artist Music Video', durationMs: 205000, video: true }), '0');
});

test('without a length the names decide', () => {
  assert.equal(picks({ durationMs: 0 }, {}), '0');
  assert.equal(picks({ durationMs: 0 }, { title: 'Alpha (Zebra)' }), null);
  assert.equal(picks({ durationMs: 0, song: 'Alpha - Live at Hall One' }, { title: 'Alpha (Live at Hall Two)' }), null);
  assert.equal(picks({ durationMs: 0, song: 'Alpha - Live' }, { title: 'Alpha (Live)' }), '0');
});

test('among several, the closest: length, song before video, master, album, explicit', () => {
  assert.equal(picks({}, { durationMs: 208000 }, { durationMs: 201000 }), '1');
  assert.equal(picks({}, { video: true }, { album: 'Other' }), '1');
  assert.equal(picks({ song: 'Alpha - Remastered 2015' }, { title: 'Alpha (Remastered 2009)' }, { title: 'Alpha (Remastered 2015)' }), '1');
  assert.equal(picks({}, { album: 'Best Of' }, { album: 'First (Deluxe Edition)' }), '1');
  assert.equal(picks({ explicit: true }, {}, { explicit: true }), '1');
  assert.equal(picks({ explicit: undefined }, {}, { explicit: true }), '0');
  assert.equal(picks({}, {}, {}), '0', 'the search order last');
});

test('names in another script, and a title with two names', () => {
  assert.equal(picks({ song: 'seesaw' }, { title: '삐그덕 (seesaw)' }), '0');
  assert.equal(picks({ song: '夜 - Night' }, { title: 'Night', album: 'X' }), '0');
  assert.equal(picks({ artists: ['ヨルシカ'], album: 'A' }, { artists: ['Yorushika'], album: 'B' }), '0');
  // neither name can be read: only when guessing is asked for, the first result, at the same length
  assert.equal(picks({ song: 'Nam', artists: ['Fadel'] }, { title: 'نام', artists: ['فضل'], album: 'حلم' }), null);
  assert.equal(guesses({ song: 'Nam', artists: ['Fadel'] }, { title: 'نام', artists: ['فضل'], album: 'حلم' }), '0');
  assert.equal(guesses({ song: 'Nam', artists: ['Fadel'] }, { title: 'Beta' }, { title: 'نام', artists: ['فضل'], album: 'حلم' }), null);
  assert.equal(guesses({ song: 'Nam', artists: ['Fadel'] }, { title: 'نام', artists: ['فضل'], album: 'حلم', durationMs: 202500 }), null);
  assert.equal(picks({ song: 'Nam' }, { title: 'نام', album: 'حلم', durationMs: 203000 }), null);
});

test('the artist under another name: only with the same album', () => {
  assert.equal(picks({ artists: ['Old Name'] }, { artists: ['New Name'] }), '0');
  assert.equal(picks({ artists: ['Old Name'] }, { artists: ['New Name'], album: 'Other' }), null);
  assert.equal(picks({ artists: ['Old Name'] }, { artists: ['New Name'], durationMs: 206000 }), null);
});

test('a cover is not the song: a single\'s album and a guest in the title prove nothing', () => {
  assert.equal(picks({ album: 'Alpha' }, { artists: ['Cover Band'], album: 'Alpha' }), null);
  assert.equal(picks({ song: 'Alpha (feat. Guest)', artists: ['Artist', 'Guest'] }, { title: 'Alpha (feat. Guest)', artists: ['Karaoke Kings'], album: 'Party' }), null);
  assert.equal(picks({ song: 'Alpha (feat. Guest)', artists: ['Artist', 'Guest'] }, { title: 'Alpha', artists: ['Guest'], album: 'Party' }), '0');
  assert.equal(picks({ artists: ['Earth, Wind & Fire'] }, { artists: ['Fire'], durationMs: 206000 }), null);
  assert.equal(picks({ artists: ['One & Two'] }, { artists: ['One', 'Two'] }), '0');
});

test('the remixer, the place and the movement that the title names', () => {
  assert.equal(picks({ song: 'Alpha - Zedd Remix', durationMs: 200400 }, { title: 'Alpha (Tiesto Remix)' }, { title: 'Alpha (Zedd Remix)', durationMs: 201000 }), '1');
  assert.equal(picks({ song: 'Alpha - Zedd Remix' }, { title: 'Alpha (Tiesto Remix)' }), null);
  assert.equal(picks({ song: 'Alpha - Live at Wembley' }, { title: 'Alpha (Live in Paris)' }), null);
  assert.equal(picks({ song: 'Seasons - Summer', durationMs: 200400 }, { title: 'Seasons - Spring' }, { title: 'Seasons - Summer', durationMs: 201000 }), '1');
  assert.equal(picks({ song: 'Seasons - Summer' }, { title: 'Seasons - Spring', durationMs: 202000 }), null);
});

test('titles without letters, and a wanted title that says more', () => {
  assert.equal(picks({ song: '22' }, { title: 'Starlight', durationMs: 199000 }), null);
  assert.equal(picks({ song: '22' }, { title: '22' }), '0');
  assert.equal(picks({ song: '!!!!!!!' }, { title: '???' }), null);
  assert.equal(picks({ song: '!!!!!!!' }, { title: '!!!!!!!' }), '0');
  assert.equal(picks({ song: '' }, {}), null);
  assert.equal(picks({}, { artists: [], album: 'Other' }), null);
  for (const n of ['Interlude', 'Part 2', 'Piano Version']) {
    assert.equal(picks({ song: `Alpha (${n})` }, { durationMs: 208000 }), null, n);
    assert.equal(picks({ song: `Alpha (${n})` }, { durationMs: 201000 }), '0', n);
  }
});

test('a name in another script: the search order before the length', () => {
  assert.equal(picks({ song: 'Yoru', durationMs: 200400 }, { title: '夜', durationMs: 201000 }, { title: '春' }), '0');
});

test('one song, spelled two ways', () => {
  const same = (a, b, o = {}) => { assert.equal(picks({ song: a, ...o }, { title: b }), '0', a + ' = ' + b); assert.equal(picks({ song: b, ...o }, { title: a }), '0', b + ' = ' + a); };
  same('Alpha - Radio Edit', 'Alpha');
  assert.equal(picks({ song: 'Alpha - Radio Edit' }, { durationMs: 206000 }), null);
  same('أنا', 'انا'); same('سهلة', 'سهله'); same('تباعاً', 'تباعا'); same('Ёлка', 'Елка'); same('ΆΛΦΑ', 'Αλφα'); same('שָׁלוֹם', 'שלום');
  assert.equal(picks({ song: 'май' }, { title: 'маи' }), null);
  same('Alpha feat. Bob', 'Alpha (feat. Bob)', { artists: ['Artist', 'Bob'] });
  same('Wall, Pt. 2', 'Wall (Part 2)'); same('Wall, Part II', 'Wall (Pt. 2)');
  assert.equal(picks({ song: 'Wall, Pt. 1' }, { title: 'Wall, Pt. 2' }), null);
  same('Part of Me', 'Part of Me');
  same('Ob-La-Di', 'Ob La Di'); same('Alpha/Beta', 'Alpha / Beta'); same('Straße', 'Strasse');
  same('Alpha - Live / MTV Unplugged', 'Alpha (MTV Unplugged)');
  assert.equal(picks({}, { title: 'Alpha (Live-Version)' }), null);
  assert.equal(picks({ song: 'Alpha (Akustik)' }, { title: 'Alpha (Acoustic)' }), '0');
  assert.equal(picks({}, { title: 'Artist - Alpha (Official Video)', durationMs: 205000, video: true }), '0');
  assert.equal(picks({ song: 'Stay' }, { title: 'Stay (With Me)', durationMs: 206000 }), null);
  assert.equal(picks({ song: 'Stay (with Bob)', artists: ['Artist', 'Bob'] }, { title: 'Stay', durationMs: 206000 }), '0');
});

test('ten seconds are the limit; videos count for an artist in another script only by the name', () => {
  assert.equal(picks({}, { durationMs: 210000 }), '0'); assert.equal(picks({}, { durationMs: 211000 }), null);
  assert.equal(picks({ artists: ['角巻'] }, { artists: ['Watame'], album: '', video: true }), '0');
  assert.equal(picks({ artists: ['Old Name'] }, { artists: ['New Name'], video: true }), null);
});

test('a very long title is judged quickly', () => {
  const long = 'a' + ' '.repeat(20000) + '(x '.repeat(5000), t0 = performance.now();
  picks({ song: long, artists: [long] }, { title: long, artists: [long] });
  assert.ok(performance.now() - t0 < 1000);
});

test('what is searched: the whole credit, then the bare name', () => {
  assert.deepEqual([...M.queries(want({ song: 'Alpha (feat. Guest) - Live', artist: 'Artist, Guest', artists: ['Artist', 'Guest'] }))], ['Artist, Guest Alpha (feat. Guest) - Live', 'alpha Artist']);
  assert.equal(M.queries({ song: '', artist: '' }).length, 1);
});

// ── a search answer as YouTube Music sends it ──
const run = (text, browseId, watch) => ({ text, ...(browseId && { navigationEndpoint: { browseEndpoint: { browseId } } }), ...(watch && { navigationEndpoint: { watchEndpoint: watch } }) });
const col = (...runs) => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs } } });
const typed = (videoId, t) => ({ videoId, watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { musicVideoType: 'MUSIC_VIDEO_TYPE_' + t } } });
const item = (id, title, artist, length = '3:20', t = 'ATV') => ({ musicResponsiveListItemRenderer: { playlistItemData: { videoId: id }, flexColumns: [col(run(title, '', typed(id, t))), col(run(artist, 'UC1'), run(' • '), run('First', 'MPRE1'), run(' • '), run(length)), col(run('5M plays'))] } });
const answer = (...items) => ({ contents: { tabbedSearchResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{ musicShelfRenderer: { contents: items } }] } } } }] } } });

test('rows: title, artists, album, length, kind', () => {
  const [a, b] = M.rows(answer(item('a', 'Alpha', 'Artist', '1:03:20'), item('b', 'Beta', 'Artist', '3:05', 'OMV')));
  assert.deepEqual({ ...a, artists: [...a.artists] }, { videoId: 'a', album: 'First', title: 'Alpha', artists: ['Artist'], durationMs: 3800000, video: false, explicit: false });
  assert.equal(b.video, true);
  // artists without a page have no link; the badge says explicit
  const r = item('c', 'Alpha', 'x'); r.musicResponsiveListItemRenderer.flexColumns[1] = col(run('One', 'UC1'), run(' & '), run('Two'), run(' • '), run('First', 'MPRE1'), run(' • '), run('3:20'));
  r.musicResponsiveListItemRenderer.badges = [{ musicInlineBadgeRenderer: { icon: { iconType: 'MUSIC_EXPLICIT_BADGE' } } }];
  const [c] = M.rows(answer(r));
  assert.deepEqual([...c.artists], ['One', 'Two']); assert.equal(c.explicit, true);
  // " und " between two artists is not one; "3.20" and Arabic digits are lengths; a greyed-out row can't be played
  const l = (length, ...who) => { const x = item('d', 'Alpha', 'x', length); x.musicResponsiveListItemRenderer.flexColumns[1].musicResponsiveListItemFlexColumnRenderer.text.runs.splice(0, 1, ...who); return x; };
  const [d, e] = M.rows(answer(l('3.20', run('One', 'UC1'), run(' und '), run('Two', 'UC2')), l('٣:٢٠', run('One', 'UC1'))));
  assert.deepEqual([...d.artists], ['One', 'Two']); assert.equal(d.durationMs, 200000); assert.equal(e.durationMs, 200000);
  const grey = item('g', 'Alpha', 'Artist'); grey.musicResponsiveListItemRenderer.musicItemRendererDisplayPolicy = 'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT';
  assert.equal(M.rows(answer(grey)).length, 0);
  assert.equal(M.rows({}).length, 0);
});

// ── ytm-page.js in a page of its own ──
function page(reply) {
  const calls = [], heard = [];
  const win = {
    ytcfg: { get: (k) => ({ INNERTUBE_API_KEY: 'k', SESSION_INDEX: '1', DELEGATED_SESSION_ID: 'brand', INNERTUBE_CONTEXT: { client: { clientName: 'WEB_REMIX' }, user: {} } })[k] },
    addEventListener: (_, f) => heard.push(f), postMessage: (m) => win.answered?.(m),
  };
  const ctx = vm.createContext({
    window: win, structuredClone, TextEncoder, crypto, document: { cookie: 'SAPISID=abc', title: '' }, navigator: { language: 'en' }, URL,
    location: { origin: 'https://music.youtube.com', hostname: 'music.youtube.com' }, setTimeout: (f) => setTimeout(f, 0), encodeURIComponent, decodeURIComponent,
    fetch: async (url, o) => {
      const c = { endpoint: /v1\/([^?]+)/.exec(url)[1], body: JSON.parse(o.body), headers: o.headers, credentials: o.credentials }; calls.push(c);
      const a = reply(c, calls.length); const status = typeof a === 'number' ? a : 200;
      return { ok: status === 200, status, text: async () => (status === 200 ? JSON.stringify(a) : 'no') };
    },
  });
  vm.runInContext(src('plus/song-match.js'), ctx); vm.runInContext(src('ytm-page.js'), ctx);
  const ask = (op, payload) => new Promise((r) => { win.answered = (m) => r(m.result); heard[0]({ source: win, data: { source: 'VIVI_YTM_TRANSFER_CONTENT_2', id: 1, op, payload } }); });
  return { ask, calls };
}

test('the search is for songs, signed out, and takes the right one', async () => {
  const p = page(() => answer(item('live', 'Alpha (Live)', 'Artist'), item('cover', 'Alpha', 'Somebody'), item('right', 'Alpha', 'Artist')));
  const r = await p.ask('SEARCH', { track: want() });
  assert.equal(r.result.videoId, 'right');
  assert.equal(p.calls.length, 1);
  const c = p.calls[0];
  assert.equal(c.credentials, 'omit');
  assert.ok(!c.headers.Authorization && !c.headers['X-Goog-PageId'] && !c.headers['X-Goog-AuthUser'] && !c.body.context.user);
  assert.match(c.body.params, /^EgWKAQII/);
});

test('nothing fits: the bare name, then videos, then not found', async () => {
  const p = page(() => answer(item('x', 'Beta', 'Somebody')));
  const r = await p.ask('SEARCH', { track: want({ song: 'Alpha - Live' }) });
  assert.equal(r.ok, true); assert.equal(r.result, null);
  assert.deepEqual(p.calls.map((c) => c.body.params.slice(0, 8)), ['EgWKAQII', 'EgWKAQII', 'EgWKAQIQ']);
  const v = page((c) => (c.body.params.startsWith('EgWKAQIQ') ? answer(item('vid', 'Artist - Alpha (Official Video)', 'Artist', '3:21', 'OMV')) : answer()));
  assert.equal((await v.ask('SEARCH', { track: want() })).result.videoId, 'vid');
});

test('an unreadable name is only taken when both searches have it first', async () => {
  const t = want({ song: 'Nam (Remastered)', artists: ['Fadel'], artist: 'Fadel' }), nam = () => { const x = item('nam', 'نام', 'فضل'); return x; };
  let p = page((c) => (c.body.params.startsWith('EgWKAQII') ? answer(nam()) : answer()));
  assert.equal((await p.ask('SEARCH', { track: { ...t, song: 'Nam' } })).result?.videoId, 'nam');
  p = page((c, n) => (n === 2 ? answer(item('x', 'Beta', 'B'), nam()) : c.body.params.startsWith('EgWKAQII') ? answer(nam()) : answer()));
  assert.equal((await p.ask('SEARCH', { track: { ...t, song: 'Nam (feat. Somebody)' } })).result, null);
});

test('signed-out searches refused: signed in, and a song missing there is not "not found"', async () => {
  const p = page((c) => (c.credentials === 'omit' ? 403 : answer(item('right', 'Alpha', 'Artist'))));
  assert.equal((await p.ask('SEARCH', { track: want() })).result.videoId, 'right');
  assert.deepEqual(p.calls.map((c) => c.credentials), ['omit', 'include']);
  assert.match(p.calls[1].headers.Authorization, /^SAPISIDHASH/);
  const r = await p.ask('SEARCH', { track: want({ song: 'Beta' }) });
  assert.deepEqual([r.ok, r.limited], [false, false]);
  assert.ok(p.calls.slice(1).every((c) => c.credentials === 'include'), 'not asked signed out again for now');
});

test('an answer without results is an error, not "not found"', async () => {
  const p = page(() => ({ responseContext: {} }));
  const r = await p.ask('SEARCH', { track: want() });
  assert.equal(r.ok, false); assert.equal(p.calls.length, 1);
});

test('the page and the content script speak the same version', () => {
  for (const n of ['VIVI_YTM_TRANSFER_CONTENT', 'VIVI_YTM_TRANSFER_PAGE']) {
    const of = (f) => new RegExp(`'(${n}\\w*)'`).exec(src(f))[1];
    assert.equal(of('ytm-page.js'), of('ytm-transfer.js'));
  }
});

test('a limit is reported at once as one, a hiccup is asked again once', async () => {
  let p = page(() => 429);
  let r = await p.ask('SEARCH', { track: want() });
  assert.deepEqual([r.ok, r.limited, p.calls.length], [false, true, 1]);
  p = page((_, n) => (n === 1 ? 503 : answer(item('right', 'Alpha', 'Artist'))));
  r = await p.ask('SEARCH', { track: want() });
  assert.equal(r.result.videoId, 'right'); assert.equal(p.calls[1].credentials, 'omit');
  p = page(() => 500);
  r = await p.ask('SEARCH', { track: want() });
  assert.deepEqual([r.ok, r.limited, p.calls.length], [false, false, 2]);
});

test('the playlist is made and filled signed in', async () => {
  const p = page((c) => (c.endpoint === 'playlist/create' ? { playlistId: 'PL1' } : { status: 'STATUS_SUCCEEDED' }));
  assert.equal((await p.ask('CREATE', { title: 'T' })).playlistId, 'PL1');
  assert.equal((await p.ask('ADD', { playlistId: 'PL1', videoIds: ['a', 'b'] })).added, 2);
  assert.ok(p.calls[1].body.actions.every((a) => a.dedupeOption === 'DEDUPE_OPTION_SKIP'), 'a song twice is added twice');
  const q = page(() => 429);
  assert.equal((await q.ask('CREATE', { title: 'T' })).limited, true); assert.equal((await q.ask('READY')).limited, true);
  for (const c of p.calls) { assert.equal(c.credentials, 'include'); assert.match(c.headers.Authorization, /^SAPISIDHASH/); assert.equal(c.body.context.user.onBehalfOfUser, 'brand'); }
});

// ── transfer.js: a playlist through it, with a clock that doesn't wait ──
function transfer(tracks, ytm) {
  const el = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild(d) { log.push(d.textContent); }, addEventListener() {}, setAttribute() {}, querySelector: () => el(), querySelectorAll: () => [], replaceWith() {}, value: '' });
  const log = [], els = {}, sent = []; let waited = 0;
  const ctx = vm.createContext({
    document: { getElementById: (id) => (els[id] ||= el()), createElement: el, addEventListener() {}, title: '', hidden: true }, CSS: { escape: String }, console,
    setInterval: () => 0, clearInterval() {}, Date: class extends Date { static now() { return waited; } }, setTimeout: (f, ms) => { waited += ms; setImmediate(f); },
    chrome: { runtime: { sendMessage: (m, cb) => {
      const t = m.payload?.type || m.type; if (m.payload) sent.push({ ...m.payload, type: t.replace('VIVI_YTM_TRANSFER_', '') });
      if (t === 'VIVI_SPOTIFY_TRANSFER_PLAYLIST_TRACKS') return cb({ ok: true, items: tracks });
      if (t === 'VIVI_YTM_TRANSFER_READY') { const a = ytm(sent.at(-1), sent); return cb(a?.account || a?.limited ? a : { ok: true, account: { key: 'me', name: 'Me' } }); }
      if (!m.payload) return cb({ ok: false, error: 'no' });
      return cb(ytm(sent.at(-1), sent));
    } } },
  });
  ctx.window = ctx; ctx.addEventListener = () => {}; ctx.scrollTo = () => {};
  vm.runInContext(src('transfer.js') + '\n;globalThis.T={transferOne,showResults,stop(){cancelRequested=true},counts:()=>st,go(ids){transferring=false;ytAccount={key:"me"};window.__playlists=ids.map(id=>({id,name:id}));sources=ids.map(id=>({id,name:id}));sourceList.querySelectorAll=()=>ids.map(id=>({dataset:{id}}));return run()}};', ctx);
  return { T: ctx.T, one: () => ctx.T.transferOne({ id: 'p', name: 'P' }, 0, 1, 'me'), log, sent, els, waited: () => waited };
}
const tracks = (n) => Array.from({ length: n }, (_, i) => ({ song: 'S' + i, artist: 'A' }));
const fine = (m) => (m.type === 'READY' ? null : m.type === 'SEARCH' ? { ok: true, result: { videoId: 'v' + m.track.song } } : m.type === 'CREATE' ? { ok: true, playlistId: 'PL' } : { ok: true, added: m.videoIds.length });
const refused = { ok: false, limited: true, error: 'limited' };

test('a limit that passes: longer pauses, nothing lost, nothing called not found', async () => {
  let no = 3;
  const x = transfer(tracks(3), (m) => (m.type === 'SEARCH' && m.track.song === 'S1' && no-- > 0 ? refused : fine(m)));
  const r = await x.one();
  assert.deepEqual([r.added, r.missed.length, r.unsearched.length], [3, 0, 0]);
  assert.ok(x.waited() >= 50000, 'waited 5 + 15 + 30 s: ' + x.waited());
});

test('a limit that stays: the rest is not searched, what was found is kept', async () => {
  const x = transfer(tracks(5), (m) => (m.type === 'SEARCH' && m.track.song > 'S1' ? refused : fine(m)));
  const r = await x.one();
  assert.deepEqual([r.added, r.missed.length, r.unsearched.length, r.limited], [2, 0, 3, true]);
  assert.equal(x.sent.filter((m) => m.type === 'SEARCH').length, 2 + 6, 'the songs after it are not asked');
  assert.match(x.els.statMissed.textContent, /^0 not found · 3 not searched$/);
});

test('not found and failed searches are counted apart', async () => {
  const x = transfer(tracks(3), (m) => (m.type !== 'SEARCH' ? fine(m) : m.track.song === 'S0' ? { ok: true, result: null } : m.track.song === 'S1' ? { ok: false, error: 'broken' } : fine(m)));
  const r = await x.one();
  assert.deepEqual([r.added, r.missed.map((t) => t.song).join(), r.unsearched.map((t) => t.song).join()], [1, 'S0', 'S1']);
  x.T.showResults([r], { target: {}, elapsed: 0 });
  assert.match(x.els.resultList.innerHTML, /1 not found · 1 not searched/);
  assert.match(x.els.resultList.innerHTML, /Show 1 track not searched/);
});

test('a refused group of songs is added once, and a stop halfway is told', async () => {
  let no = 1;
  let x = transfer(tracks(45), (m, all) => (m.type === 'ADD' && all.filter((s) => s.type === 'ADD').length === 2 && no-- > 0 ? refused : fine(m)));
  let r = await x.one();
  const ok = x.sent.filter((m) => m.type === 'ADD').map((m) => m.videoIds.length);
  assert.deepEqual([r.added, ok.join()], [45, '20,20,20,5']);
  x = transfer(tracks(45), (m, all) => (m.type === 'ADD' && all.filter((s) => s.type === 'ADD').length > 1 ? refused : fine(m)));
  r = await x.one();
  assert.deepEqual([r.added, r.playlistId, r.limited, r.stopped], [20, 'PL', true, 'limited']);
});

test('Stop ends a pause, and nothing is made', async () => {
  const x = transfer(tracks(2), (m) => { if (m.type === 'SEARCH') x.T.stop(); return m.type === 'SEARCH' ? refused : fine(m); });
  const r = await x.one();
  assert.equal(r.cancelled, true); assert.equal(x.sent.some((m) => m.type === 'CREATE'), false); assert.ok(x.waited() < 5000);
});

const kinds = (x) => x.sent.map((m) => m.type).join();
test('Stop while songs are added, or during the account check', async () => {
  let x = transfer(tracks(60), (m) => { if (m.type === 'ADD') x.T.stop(); return fine(m); });
  let r = await x.one();
  assert.deepEqual([r.added, r.stopped, r.playlistId], [20, 'Stopped', 'PL']);
  x = transfer(tracks(2), (m) => { if (m.type === 'READY') x.T.stop(); return fine(m); });
  r = await x.one();
  assert.equal(r.cancelled, true); assert.doesNotMatch(kinds(x), /CREATE/);
});

test('the account is looked up before the playlist is made and after each pause', async () => {
  const other = { ok: true, account: { key: 'other', name: 'Other' } };
  let x = transfer(tracks(1), (m) => (m.type === 'READY' ? other : fine(m)));
  let r = await x.one();
  assert.equal(r.fatal, true); assert.doesNotMatch(kinds(x), /CREATE/);
  let no = 1;
  x = transfer(tracks(1), (m, all) => (m.type === 'READY' && all.some((s) => s.type === 'CREATE') ? other : m.type === 'CREATE' && no-- > 0 ? refused : fine(m)));
  r = await x.one();
  assert.equal(kinds(x), 'SEARCH,READY,CREATE,READY'); assert.match(r.error, /account changed/);
  no = 1;
  x = transfer(tracks(1), (m, all) => (m.type === 'READY' && all.some((s) => s.type === 'ADD') ? other : m.type === 'ADD' && no-- > 0 ? refused : fine(m)));
  r = await x.one();
  assert.deepEqual([r.added, r.playlistId, r.fatal], [0, 'PL', true]);
  // the lookup itself limited: waited for, not taken for another account
  no = 1;
  x = transfer(tracks(1), (m) => (m.type === 'READY' && no-- > 0 ? refused : fine(m)));
  assert.equal((await x.one()).added, 1);
});

test('a playlist that could not be made keeps its lists', async () => {
  const x = transfer(tracks(3), (m) => (m.type === 'CREATE' ? refused : m.track?.song === 'S0' ? { ok: true, result: null } : fine(m)));
  const r = await x.one();
  assert.deepEqual([r.total, r.missed.length, r.limited, r.error], [3, 1, true, 'limited']);
});

test('one failed group does not end the others, and a refused one is told', async () => {
  const nth = (m, all) => m.type === 'ADD' && all.filter((s) => s.type === 'ADD').length === 2;
  let x = transfer(tracks(60), (m, all) => (nth(m, all) ? { ok: false, error: 'broken' } : fine(m)));
  let r = await x.one();
  assert.deepEqual([r.added, r.stopped], [40, 'broken']);
  x = transfer(tracks(60), (m, all) => (nth(m, all) ? { ok: true, added: 0 } : fine(m)));
  r = await x.one();
  assert.equal(r.added, 40); assert.match(r.stopped, /refused 20/);
});

test('the results: not searched is not "no matches", skipped playlists are listed, names are escaped', () => {
  const x = transfer([], fine), t = { song: '<b>', artist: 'A' };
  const html = (r) => { x.T.showResults([r], { target: {}, elapsed: 0 }); return x.els.resultList.innerHTML; };
  assert.match(html({ name: 'P', total: 1, added: 0, empty: true, missed: [], unsearched: [t] }), /pill bad">Not searched/);
  assert.match(html({ name: 'P', total: 1, added: 0, empty: true, missed: [t], unsearched: [] }), /pill bad">No matches/);
  assert.match(html({ name: '<i>P', total: 1, added: 0, empty: true, missed: [t], unsearched: [] }), /&lt;i&gt;P.*A — &lt;b&gt;/s);
  assert.match(html({ name: 'P', total: 9, added: 0, skipped: true }), /Skipped<.*>9 source tracks/s);
});

test('after a limit the playlists still waiting are skipped', async () => {
  const x = transfer(tracks(1), (m) => (m.type === 'SEARCH' ? refused : fine(m)));
  await x.T.go(['one', 'two']);
  assert.equal(x.sent.filter((m) => m.type === 'SEARCH').length, 6);
  assert.match(x.els.resultSub.textContent, /limiting requests/);
  assert.match(x.els.resultList.innerHTML, /two.*Skipped/s);
});

test("Spotify's track: length, artists and explicit are read", () => {
  const s = src('spotify.js'), cut = s.slice(s.indexOf('function gqlTrackFromData('), s.indexOf('function collectGqlPlaylistWrappers('));
  const read = vm.runInNewContext(cut + ';gqlTrackFromData');
  const base = { uri: 'spotify:track:1', name: 'Alpha', artists: { items: [{ profile: { name: 'One' } }, { profile: { name: 'Two' } }] }, albumOfTrack: { name: 'First' } };
  const t = read({ ...base, trackDuration: { totalMilliseconds: 200123 }, contentRating: { label: 'EXPLICIT' } });
  assert.deepEqual([t.durationMs, t.explicit, t.artist, [...t.artists].join('|'), t.album], [200123, true, 'One, Two', 'One|Two', 'First']);
  assert.equal(read({ ...base, duration: { totalMilliseconds: 5 } }).durationMs, 5);
  assert.equal(read(base).explicit, undefined);
});

// Spotify's lists, from a server that holds [rows]: a number is a song, null an episode or a local file
async function listed(rows, { most = 100, liked = true, shape = true } = {}) {
  const s = src('spotify.js'), asked = [];
  const cut = s.slice(s.indexOf('function gqlTrackFromData('), s.indexOf('function collectGqlPlaylistWrappers('))
    + s.slice(s.indexOf('function extractTrackItemsFromContent('), s.indexOf('// Pull an image URL out of'))
    + s.slice(s.indexOf('function deepFindTotalCount('), s.indexOf('async function spotifyPlaylistTrackCount('));
  const song = (n) => ({ _uri: `spotify:track:${n}`, data: { uri: `spotify:track:${n}`, name: `Song ${n}`, artists: { items: [{ profile: { name: 'A' } }] }, duration: { totalMilliseconds: 1000 }, trackDuration: { totalMilliseconds: 1000 } } });
  const ctx = vm.createContext({ console: { info() {} }, SPOTIFY_LIKED_SONGS_ID: 'liked', spotifyGql: async (_q, { offset, limit }) => {
    asked.push(offset);
    assert.ok(asked.length < 60, 'endless');
    const got = rows.slice(offset, offset + Math.min(limit, most));
    if (liked) return { data: { me: { library: { tracks: { [shape ? 'items' : 'rows']: got.map((n) => ({ track: n === null ? { _uri: 'spotify:local:x', data: {} } : song(n) })), ...(shape ? { totalCount: rows.length } : {}) } } } } };
    return { data: { playlistV2: { content: { totalCount: rows.length, items: got.map((n) => ({ itemV2: n === null ? { data: { __typename: 'Episode' } } : song(n) })) } } } };
  } });
  vm.runInContext(cut + `\nthis.r = spotifyListPlaylistTracks('${liked ? 'liked' : 'p'}');`, ctx);
  return { ids: [...await ctx.r].map((t) => Number(t.spotifyId)), asked };
}
const count = (n, from = 0) => Array.from({ length: n }, (_, i) => from + i);

test('Liked Songs and playlists: short pages, and pages without a new song, lose nothing', async () => {
  for (const liked of [true, false]) {
    const short = await listed(count(130), { most: 50, liked });
    assert.deepEqual(short.ids, count(130));
    assert.deepEqual(short.asked, [0, 50, 100]);
    assert.deepEqual((await listed([...count(100), ...Array(100).fill(null), ...count(20, 100)], { liked })).ids, count(120), 'a page of episodes');
    assert.deepEqual((await listed([...count(100), ...count(100), ...count(20, 100)], { liked })).ids, count(120), 'a page of doubles');
    assert.deepEqual((await listed([], { liked })).asked, [0]);
  }
});

test('Liked Songs in an unknown shape: read to the empty page, without a total', async () => {
  const r = await listed(count(130), { most: 50, shape: false });
  assert.deepEqual(r.ids, count(130));
});

test('the matcher is loaded before the page script, wherever it is injected', () => {
  const b = src('background.js');
  assert.equal(b.split("'src/ytm-page.js'").length, b.split("['src/plus/song-match.js', 'src/ytm-page.js']").length);
});
