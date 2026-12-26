// Tests for src/yt-clients-page.js: the app clients as Morphe asks them (a visitor id per client, a new one
// after a bot check or an attestation answer, the headers), against a fake YouTube.
//
//   node scripts/yt_clients_tests.mjs        (exit 1 on a failure)
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let failed = 0, n = 0;
const check = (name, ok, info = '') => {
  n++;
  if (!ok) failed++;
  console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : info);
};

// A fresh page with the module loaded; `answer(endpoint, body, headers)` plays YouTube.
function page(answer, stored = {}, blocked = false, full = false) {
  const store = new Map(Object.entries(stored));
  const calls = [];
  let now = 1_000_000;
  const ctx = {
    console, URL, AbortController, setTimeout, clearTimeout, JSON,
    Date: { now: () => now },
    localStorage: blocked
      ? { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } }
      : { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { if (full) throw new Error('full'); store.set(k, String(v)); } },
    fetch: (url, o) => net.now(url, o),
  };
  const net = {
    now: async (url, o) => {
      const endpoint = url.replace('/youtubei/v1/', '').split('?')[0], body = JSON.parse(o.body);
      calls.push({ endpoint, body, headers: o.headers, credentials: o.credentials });
      const j = answer(endpoint, body, o.headers);
      if (j instanceof Error) return { ok: true, status: 200, json: async () => { throw j; } };
      if (typeof j === 'number') return { ok: false, status: j, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => { if (j === undefined) throw new SyntaxError('empty body'); return j; } };
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL('../src/yt-clients-page.js', import.meta.url), 'utf8'), ctx);
  return { Y: ctx.__viviYtClients, calls, fetch: net, store, tick: (ms) => { now += ms; } };
}
const ok = (url = 'https://rr1.googlevideo.com/videoplayback?itag=251') => ({
  playabilityStatus: { status: 'OK' },
  streamingData: { adaptiveFormats: [{ url, mimeType: 'audio/webm; codecs="opus"', contentLength: '100' }] },
});
const bot = { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };
let seq = 0;
const visitorAnswer = () => ({ responseContext: { visitorData: 'V' + ++seq } });

// a visitor id per client, kept, sent in the header and the body; no cookies
{
  const p = page((e) => (e === 'visitor_id' ? visitorAnswer() : ok()));
  const vision = p.Y.CLIENTS[0], second = p.Y.CLIENTS[1];
  await p.Y.player(vision, 'aaa');
  await p.Y.player(second, 'aaa');
  await p.Y.player(vision, 'bbb');
  const players = p.calls.filter((c) => c.endpoint === 'player');
  const ids = players.map((c) => c.headers['X-Goog-Visitor-Id']);
  check('each client asks with its own visitor id', ids[0] && ids[1] && ids[0] !== ids[1], ids);
  check('a client keeps its visitor id (one /visitor_id per client)', ids[2] === ids[0] && p.calls.filter((c) => c.endpoint === 'visitor_id').length === 2, ids);
  check('the visitor id is in the body too', players[0].body.context.client.visitorData === ids[0]);
  check('no cookies are sent', p.calls.every((c) => c.credentials === 'omit'));
  check('the client name and version headers are sent', players[0].headers['X-YouTube-Client-Name'] === '101' && players[0].headers['X-YouTube-Client-Version'] === '1.02', players[0].headers);
  const c = players[0].body.context.client;
  check('visionOS as the app sends it', c.osVersion === '26.6.1' && /^com\.google\.visionosyoutube\/1\.02 \(RealityDevice14,1;/.test(c.userAgent) && c.id === undefined, c);
  check('the clients in order: visionOS 1.02, visionOS 0.1', p.Y.CLIENTS.map((x) => x.name).join() === 'visionOS 1.02,visionOS 0.1', p.Y.CLIENTS.map((x) => x.name));
  const w = p.Y.CLIENTS[1].client;
  check('visionOS 0.1 as Metrolist sends it', w.osName === 'VISION_OS' && w.osVersion === '1.3' && w.platform === 'MOBILE' && w.deviceModel === 'RealityDevice14,1' && /Version\/17\.5 Safari/.test(w.userAgent), w);
}

// a bot check on a visitor id over a minute old: a new one, asked once more
{
  let first = true;
  const p = page((e) => {
    if (e === 'visitor_id') return visitorAnswer();
    if (first) { first = false; return bot; }
    return ok();
  });
  const c = p.Y.CLIENTS[0];
  await p.Y.player(c, 'warm').catch(() => {});   // gets a visitor id (and the bot check)
  p.tick(120_000);
  first = true;
  const j = await p.Y.player(c, 'aaa');
  const ids = p.calls.filter((x) => x.endpoint === 'player').map((x) => x.headers['X-Goog-Visitor-Id']);
  check('after a bot check an old visitor id is replaced and the song asked again', j.playabilityStatus.status === 'OK' && ids.at(-1) !== ids.at(-2), ids);
}

// a bot check on a new visitor id: the network is asked, so no new id and no second ask
{
  const p = page((e) => (e === 'visitor_id' ? visitorAnswer() : bot));
  let why = '';
  await p.Y.player(p.Y.CLIENTS[0], 'aaa').catch((e) => { why = e.message; });
  const asks = p.calls.filter((x) => x.endpoint === 'player').length;
  check('a bot check on a fresh visitor id fails at once', asks === 1 && /not a bot/.test(why) && p.Y.isBotCheck(why), { asks, why });
}

// a visitor id that only gets HTTP 400 or an empty answer: dropped, asked once more with a new one; when
// that fails too it throws after 2 asks, so the caller goes on with the next client
{
  const noStreams = { playabilityStatus: { status: 'OK' }, streamingData: { adaptiveFormats: [] } };
  for (const [what, bad] of [['HTTP 400', 400], ['an empty body', undefined], ['no status', {}], ['no streams', noStreams]]) {
    let first = true;
    const p = page((e) => { if (e === 'visitor_id') return visitorAnswer(); if (first) { first = false; return bad; } return ok(); });
    const j = await p.Y.player(p.Y.CLIENTS[1], 'aaa').catch((e) => e);
    const ids = p.calls.filter((x) => x.endpoint === 'player').map((x) => x.headers['X-Goog-Visitor-Id']);
    check(what + ': asked once more with a new visitor id', j?.playabilityStatus?.status === 'OK' && ids.length === 2 && ids[0] !== ids[1], ids);
    const q = page((e) => (e === 'visitor_id' ? visitorAnswer() : bad));
    let why = '';
    await q.Y.player(q.Y.CLIENTS[1], 'aaa').catch((e) => { why = e.message; });
    check(what + ' twice: fails after 2 asks', why && q.calls.filter((x) => x.endpoint === 'player').length === 2, why);
  }
}

// player answers in turn (the last one stays); why it failed, how often it asked, with which ids
const KEY1 = 'VISIONOS 1.02', oldId = (id = 'OLD') => ({ 'vivi-client-visitors': JSON.stringify({ [KEY1]: { id, at: 1 } }) });
async function turns(answers, { stored = {}, visitor = visitorAnswer, full = false } = {}) {
  const left = [...answers];
  const p = page((e) => (e === 'visitor_id' ? visitor() : left.length > 1 ? left.shift() : left[0]), stored, false, full);
  const go = async (id = 'aaa', c = 0) => {
    const from = p.calls.length;
    let why = '', j = null;
    try { j = await p.Y.player(p.Y.CLIENTS[c], id); } catch (e) { why = e.message; }
    const asks = p.calls.slice(from).filter((x) => x.endpoint === 'player').map((x) => x.headers['X-Goog-Visitor-Id']);
    return { ok: !!j, why, asks, n: asks.length };
  };
  return { ...(await go()), p, go, kept: () => JSON.parse(p.store.get('vivi-client-visitors') || '{}')[KEY1]?.id };
}
const attest = ok('https://rr1.googlevideo.com/videoplayback?pcm2=yes');
const abort = Object.assign(new Error('aborted'), { name: 'AbortError' }), dropped = new TypeError('network error');
{
  for (const code of [403, 429, 500, 503]) {
    const r = await turns([code]);
    check('HTTP ' + code + ' is not the visitor id: one ask, the id kept', r.n === 1 && r.kept() === r.asks[0] && r.why === 'player HTTP ' + code, r.why);
  }
  let r = await turns([abort]);
  check('timed out while reading the answer: one ask, the id kept', r.n === 1 && r.why === 'player timed out' && r.kept() === r.asks[0], r.why);
  r = await turns([dropped]);
  check('the connection dropped while reading: one ask, the id kept, its own words', r.n === 1 && r.why === 'network error' && r.kept() === r.asks[0], r.why);
  for (const status of ['UNPLAYABLE', 'ERROR', 'LOGIN_REQUIRED']) {
    r = await turns([{ playabilityStatus: { status, reason: 'why' } }]);
    check(status + ': one ask, the id kept', r.n === 1 && r.kept() === r.asks[0] && r.why === 'player ' + status + ' (why)', r.why);
  }
  r = await turns([400], { visitor: () => ({}) });
  check('no visitor id to be had and HTTP 400: one ask', r.n === 1 && r.why === 'player HTTP 400', r.why);
  r = await turns([attest, attest, 400]);
  check('attestation twice, then HTTP 400: that is what it says', r.n === 3 && r.why === 'player HTTP 400', r.why);
}
// live and SABR-only songs have no links by nature: no new visitor id for them
{
  const noUrl = [{ mimeType: 'audio/webm', contentLength: '100' }];
  let r = await turns([{ playabilityStatus: { status: 'OK' }, streamingData: { adaptiveFormats: noUrl, serverAbrStreamingUrl: 'https://x' } }]);
  check('SABR only: one ask, the id kept', r.n === 1 && r.kept() === r.asks[0] && r.why === 'player OK but no streams', r.why);
  r = await turns([{ playabilityStatus: { status: 'OK' }, streamingData: { adaptiveFormats: noUrl }, videoDetails: { isLive: true } }]);
  check('live: one ask, the id kept', r.n === 1 && r.kept() === r.asks[0], r.why);
  r = await turns([{ playabilityStatus: { status: 'OK' }, streamingData: { adaptiveFormats: noUrl } }]);
  check('formats without a link count as no streams', r.n === 2, r.n);
}
// a new visitor id answered the same: the client gets no other one for 10 minutes; the other clients do
{
  const r = await turns([400]);
  const again = await r.go('bbb'), other = await r.go('bbb', 1);
  r.p.tick(10 * 60e3 + 1);
  const later = await r.go('ccc');
  check('two bad ids in a row: no more new ones for 10 minutes', r.n === 2 && again.n === 1 && later.n === 2, [r.n, again.n, later.n]);
  check('the other clients keep their own turn', other.n === 2, other.n);
}
// a bot check on the way stays in the text, so crossfade.js waits 10 minutes before the next try
{
  for (const [what, next] of [['HTTP 400', 400], ['no streams', { playabilityStatus: { status: 'OK' } }], ['a time-out', abort]]) {
    const r = await turns([bot, next], { stored: oldId() });
    check('a bot check, then ' + what + ': still says "not a bot"', r.n === 2 && /^player .*not a bot/.test(r.why), r.why);
  }
  let r = await turns([bot], { stored: oldId() });
  check('a bot check on the new id too: 2 asks', r.n === 2 && /^player LOGIN_REQUIRED \(Sign in/.test(r.why) && !/after:/.test(r.why), r.why);
  r = await turns([attest, attest, bot], { visitor: () => ({}), stored: oldId() });
  check('a bot check on the third ask keeps its words', r.n === 3 && /not a bot/.test(r.why), r.why);
}
{
  let n = 0;
  const p = page((e) => { if (e === 'visitor_id') return visitorAnswer(); p.tick(61e3); n++; return bot; }, oldId());   // slow answers: the new id is over a minute old too
  await p.Y.player(p.Y.CLIENTS[0], 'aaa').catch(() => {});
  check('bot checks answered slowly: still only one new id', n === 2, n);
  const r = await turns([{ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Please sign in', errorScreen: { t: 'you are not a bot' } } }]);
  check('a bot check only on the error screen is named in the text', r.n === 1 && /not a bot/.test(r.why), r.why);
}
// two songs at once on the same bad id: one new id, which the slower one leaves alone
{
  const p = page((e, b, h) => (e === 'visitor_id' ? visitorAnswer() : h['X-Goog-Visitor-Id'] === 'OLD' ? 400 : ok()), oldId());
  const got = await Promise.all(['aaa', 'bbb'].map((id) => p.Y.player(p.Y.CLIENTS[0], id).then(() => true, () => false)));
  check('two songs on one bad id: both play, one new id asked', got.every(Boolean) && p.calls.filter((x) => x.endpoint === 'visitor_id').length === 1, got);
  // the slower one, answered after the new id is in place
  let release, slow = true;
  const gate = new Promise((res) => { release = res; });
  const q = page((e, b, h) => (e === 'visitor_id' ? visitorAnswer() : h['X-Goog-Visitor-Id'] !== 'OLD' ? ok() : 400), oldId());
  const ctxFetch = q.fetch.now;
  q.fetch.now = async (u, o) => { const r = await ctxFetch(u, o); if (slow && JSON.parse(o.body).videoId === 'slow') { slow = false; await gate; } return r; };
  const s = q.Y.player(q.Y.CLIENTS[0], 'slow');
  await q.Y.player(q.Y.CLIENTS[0], 'quick');
  release(); await s;
  check('a late bad answer does not drop the new id', q.calls.filter((x) => x.endpoint === 'visitor_id').length === 1);
}
// storage that can be read but not written (full): a dropped id doesn't come back from it
{
  const r = await turns([400, ok()], { stored: oldId(), full: true });
  await r.go('bbb', 1);
  const next = await r.go('ccc');
  check('full storage: a dropped visitor id stays dropped', r.ok && r.asks[0] === 'OLD' && next.asks[0] === r.asks[1], next.asks);
}

// visionOS streams in the attestation test (pcm2=yes): another visitor id, at most 3 asks
{
  let marked = 2;
  const p = page((e) => {
    if (e === 'visitor_id') return visitorAnswer();
    return marked-- > 0 ? ok('https://rr1.googlevideo.com/videoplayback?itag=251&pcm2=yes') : ok();
  });
  const j = await p.Y.player(p.Y.CLIENTS[0], 'aaa');
  const ids = p.calls.filter((x) => x.endpoint === 'player').map((x) => x.headers['X-Goog-Visitor-Id']);
  check('pcm2=yes streams are asked again with another visitor id', !/pcm2/.test(j.streamingData.adaptiveFormats[0].url) && new Set(ids).size === 3, ids);
  const q = page((e) => (e === 'visitor_id' ? visitorAnswer() : ok('https://x/videoplayback?pcm2=yes')));
  let why = '';
  await q.Y.player(q.Y.CLIENTS[0], 'aaa').catch((e) => { why = e.message; });
  check('three pcm2=yes answers in a row fail', /attestation/.test(why) && q.calls.filter((x) => x.endpoint === 'player').length === 3, why);
}

// the ids outlive the page (localStorage), for 30 days
{
  const p = page((e) => (e === 'visitor_id' ? visitorAnswer() : ok()));
  await p.Y.player(p.Y.CLIENTS[0], 'aaa');
  const saved = Object.fromEntries(p.store);
  const q = page((e) => (e === 'visitor_id' ? visitorAnswer() : ok()), saved);
  await q.Y.player(q.Y.CLIENTS[0], 'bbb');
  check('a saved visitor id is used by the next page', q.calls.filter((x) => x.endpoint === 'visitor_id').length === 0);
}

// forget: a visitor id whose links were refused partway (the 1 MB cap) is dropped, the next ask gets a new
// one; the other clients keep theirs
{
  const p = page((e) => (e === 'visitor_id' ? visitorAnswer() : ok()));
  const [a, b] = p.Y.CLIENTS;
  await p.Y.player(a, 'aaa'); await p.Y.player(b, 'aaa');
  p.Y.forget(a);
  await p.Y.player(a, 'bbb'); await p.Y.player(b, 'bbb');
  const pl = p.calls.filter((x) => x.endpoint === 'player').map((x) => x.headers['X-Goog-Visitor-Id']);
  check('forget gives that client a new visitor id', pl[2] !== pl[0] && p.calls.filter((x) => x.endpoint === 'visitor_id').length === 3, pl);
  check('forget leaves the other clients alone', pl[3] === pl[1], pl);
  p.Y.forget(a); p.Y.forget(a);
  check('forget twice is harmless', true);
}

// YouTube's own spelling (2026-12-16 audit): the visitor id's base64 padding percent-encoded, and the
// player answer echoing the id it was asked with. The id asked and the echo are the same visitor, so a
// pcm2=yes or bot-check answer still gets a new one, and the 60 s rule still holds
{
  let k = 0;
  const encVisitor = () => ({ responseContext: { visitorData: `Cgt${++k}AAAA%3D%3D` } });
  const echo = (h, rest) => ({ responseContext: { visitorData: encodeURIComponent(decodeURIComponent(h['X-Goog-Visitor-Id'])) }, ...rest });
  const marked = { playabilityStatus: { status: 'OK' }, streamingData: { adaptiveFormats: [{ url: 'https://rr1.googlevideo.com/videoplayback?pcm2=yes' }] } };
  const p = page((e, b, h) => (e === 'visitor_id' ? encVisitor() : echo(h, marked)));
  await p.Y.player(p.Y.CLIENTS[0], 'aaa').catch(() => {});
  const ids = p.calls.filter((x) => x.endpoint === 'player').map((x) => decodeURIComponent(x.headers['X-Goog-Visitor-Id']));
  check('an encoded visitor id echoed back: pcm2=yes still asks with 3 different visitors', ids.length === 3 && new Set(ids).size === 3, ids);
  const q = page((e, b, h) => (e === 'visitor_id' ? encVisitor() : echo(h, bot)));
  await q.Y.player(q.Y.CLIENTS[0], 'aaa').catch(() => {});
  check('an encoded visitor id echoed back: a bot check on a fresh id still fails at once', q.calls.filter((x) => x.endpoint === 'player').length === 1);
  const r = page((e) => (e === 'visitor_id' ? { responseContext: { visitorData: 'Cgt%zzAA' } } : { responseContext: { visitorData: 'Cgt%zzAA' }, ...ok() }));
  let threw = null;
  await r.Y.player(r.Y.CLIENTS[0], 'aaa').catch((e) => { threw = e; });
  check('a malformed % sequence in a visitor id does not throw', !threw && r.calls.filter((x) => x.endpoint === 'visitor_id').length === 1, threw?.message);
}

// storage that can't be read (blocked): the ids live for the page, one client's doesn't wipe another's
{
  const p = page((e) => (e === 'visitor_id' ? visitorAnswer() : ok()), {}, true);
  const [a, b] = p.Y.CLIENTS;
  await p.Y.player(a, 'aaa'); await p.Y.player(b, 'aaa'); await p.Y.player(a, 'bbb'); await p.Y.player(b, 'bbb');
  check('blocked storage: each client keeps its visitor id for the page', p.calls.filter((x) => x.endpoint === 'visitor_id').length === 2);
}

// ── the whole-song download (crossfade-page.js) over these clients ──
{
  const text = readFileSync(new URL('../src/automix/crossfade-page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const code = text.slice(text.indexOf('  const files = new Map();'), text.indexOf('  // Index the file and make sure')) + text.slice(text.indexOf('  // One client: Opus then AAC.'), text.indexOf('  // EBML variable-length'));
  const SIZE = 100;
  // relay(n, url): { status, bytes } or a string (why the extension's fetch failed), for the n-th request
  const song = async (player, relay, format = {}) => {
    const said = [], asked = [], forgot = [];
    const ctx = vm.createContext({
      console, URL, Response, performance, setTimeout: (f, ms) => (ms > 60000 ? 0 : setTimeout(f, 0)), clearTimeout() {}, log() {}, moviePlayer: () => null,
      CLIENTS: [{ name: 'one' }, { name: 'two' }], prepareFile: async (file) => ({ file, segs: [1] }),
      YTC: { player: (c) => player(c.name), forget: (c) => forgot.push(c.name) },
      say: (m) => {
        if (m.type !== 'range') { said.push(m); return; }
        asked.push(m.url);
        const a = relay(asked.length, m.url), w = ctx.waiting().get(m.rid);
        if (typeof a === 'string') w.reject(new Error(a)); else w.resolve(new Response(new Uint8Array(a.bytes ?? SIZE), { status: a.status ?? 200 }));
      },
    });
    vm.runInContext(code + '\nvar waiting = () => relayWait, start = prefetchSong, fileNow = (id) => files.get(id);', ctx);
    // (relay() registers its wait before it asks, so the answer finds it)
    ctx.start('aaa'); await ctx.fileNow('aaa').done;
    return { said: said.at(-1), asked, forgot };
  };
  const answer = async (name) => ({ streamingData: { adaptiveFormats: [{ itag: 251, url: 'https://x.googlevideo.com/' + name + '?a=1', mimeType: 'audio/webm', contentLength: String(SIZE), bitrate: 1 }] } });
  let r = await song(answer, () => ({}));
  check('a song comes whole, in one request', r.said.state === 'ready' && r.said.client === 'one' && r.asked.join() === 'https://x.googlevideo.com/one?a=1&range=0-99', r);
  r = await song(answer, (n) => (n === 1 ? { bytes: 40 } : {}));
  check('cut short: a new visitor id, once more', r.said.state === 'ready' && r.said.client === 'one' && r.forgot.join() === 'one' && r.asked.length === 2, r);
  r = await song(answer, (n, url) => (/one/.test(url) ? { status: 403 } : {}));
  check('three visitor ids refused: the second client', r.said.state === 'ready' && r.said.client === 'two' && r.asked.length === 4 && r.forgot.join() === 'one,one', r);
  r = await song(answer, (n) => (n < 3 ? { status: 403 } : {}));
  check('two visitor ids refused: the third gets the song', r.said.state === 'ready' && r.said.client === 'one' && r.asked.length === 3 && r.forgot.join() === 'one,one', r);
  let v = 0;   // two formats, their links marked with the visitor id they were given to
  const both = async (name) => { v++; return { streamingData: { adaptiveFormats: [[251, 'audio/webm'], [140, 'audio/mp4']].map(([itag, mimeType]) => ({ itag, url: `https://x.googlevideo.com/${name}?v=${v}&i=${itag}`, mimeType, contentLength: String(SIZE), bitrate: 1 })) } }; };
  r = await song(both, (n, url) => (/i=251/.test(url) ? { status: 403 } : {}));
  check('three ids for both formats together, and AAC asked with the last one\'s link', r.said.state === 'ready' && r.asked.map((u) => u.match(/v=(\d)&i=(\d+)/).slice(1).join(':')).join() === '1:251,2:251,3:251,3:140' && r.forgot.length === 2, r);
  r = await song(answer, (n) => (n === 1 ? { status: 410 } : {}));
  check('410 is a refusal too, not asked again as it is', r.said.state === 'ready' && r.forgot.join() === 'one', r);
  r = await song(answer, (n) => (n < 3 ? 'network' : {}));
  check('a network error is asked again', r.said.state === 'ready' && r.asked.length === 3 && !r.forgot.length, r);
  r = await song(answer, () => 'The operation timed out.');
  check('too slow: not asked again, not of the second client either', r.said.state === 'failed' && r.asked.length === 1 && /too slow/.test(r.said.why), r);
  r = await song(async (name) => { throw new Error('player HTTP 400 ' + name); }, () => ({}));
  check('both clients fail: said once as failed, with both reasons', r.said.state === 'failed' && r.said.why === 'one: player HTTP 400 one; two: player HTTP 400 two' && !r.asked.length, r);
}

console.log(`${n - failed} of ${n} passed`);
process.exit(failed ? 1 : 0);
