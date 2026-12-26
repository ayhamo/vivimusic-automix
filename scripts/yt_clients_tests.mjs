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
function page(answer, stored = {}, blocked = false) {
  const store = new Map(Object.entries(stored));
  const calls = [];
  let now = 1_000_000;
  const ctx = {
    console, URL, AbortController, setTimeout, clearTimeout, JSON,
    Date: { now: () => now },
    localStorage: blocked
      ? { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } }
      : { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
    fetch: async (url, o) => {
      const endpoint = url.replace('/youtubei/v1/', '').split('?')[0], body = JSON.parse(o.body);
      calls.push({ endpoint, body, headers: o.headers, credentials: o.credentials });
      const j = answer(endpoint, body, o.headers);
      if (typeof j === 'number') return { ok: false, status: j, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => { if (j === undefined) throw new SyntaxError('empty body'); return j; } };
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL('../src/yt-clients-page.js', import.meta.url), 'utf8'), ctx);
  return { Y: ctx.__viviYtClients, calls, store, tick: (ms) => { now += ms; } };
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
  const vision = p.Y.CLIENTS[0], androidVr = p.Y.CLIENTS.at(-1);
  await p.Y.player(vision, 'aaa');
  await p.Y.player(androidVr, 'aaa');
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
  check('the clients in order: visionOS 1.02, visionOS 0.1, Android VR', p.Y.CLIENTS.map((x) => x.name).join() === 'visionOS 1.02,visionOS 0.1,Android VR', p.Y.CLIENTS.map((x) => x.name));
  check('the canvas has two clients', p.Y.CLIENTS.filter((x) => x.client.clientName === 'VISIONOS').length === 2);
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
  const s = page((e) => (e === 'visitor_id' ? visitorAnswer() : 503));
  await s.Y.player(s.Y.CLIENTS[0], 'aaa').catch(() => {});
  check('HTTP 503 is not the visitor id: no new one', s.calls.filter((x) => x.endpoint === 'player').length === 1);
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

console.log(`${n - failed} of ${n} passed`);
process.exit(failed ? 1 : 0);
