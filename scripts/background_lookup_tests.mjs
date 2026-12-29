// The background's lookups (src/plus/bg-plus.js, src/fx-headers.js): Apple Music's token and its waits across a
// restarted background, the part of a Genius page that is sent to the tab, and the relays' base64. No network.
//
//   node --test scripts/background_lookup_tests.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const between = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return s.slice(i, j); };
const plus = src('plus/bg-plus.js');

// ── Apple Music ──
const NOW = 1766600000000, HOUR = 3600e3;
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (name, { exp = NOW + 1000 * HOUR, own = true } = {}) => `${b64u({ alg: 'ES256', kid: own ? 'WebPlayKid' : 'x' })}.${b64u({ iss: own ? 'AMPWebPlay' : 'y', exp: exp / 1000 })}.${name}`;
const area = (data) => ({ data, get: async (k) => { await null; return typeof k === 'string' ? (k in data ? { [k]: structuredClone(data[k]) } : {}) : { ...k, ...data }; }, set: async (p) => { Object.assign(data, structuredClone(p)); }, remove: async (k) => { delete data[k]; } });
// one background: its stores outlive it. site: what Apple's page holds and which tokens the catalog takes
function background(site, local, session, clock) {
  const asked = { page: 0, api: 0 };
  class FakeDate extends Date { static now() { return clock.now; } }
  const answer = (status, body) => ({ status, ok: status < 300, headers: { get: () => null }, text: async () => body, json: async () => JSON.parse(body) });
  const ctx = vm.createContext({ console: { log() {}, info() {}, warn() {} }, Date: FakeDate, URL, atob, btoa, TextDecoder, TextEncoder, AbortSignal, Intl, navigator: { language: 'en-US' }, setTimeout, clearTimeout,
    chrome: { storage: { local, ...(session ? { session } : {}) } },
    fetch: async (url, o) => {
      await new Promise((r) => setTimeout(r, 1));
      if (url.endsWith('/us/browse')) { asked.page++; if (site.offline) throw new TypeError('NetworkError'); return answer(site.pageStatus || 200, site.pageStatus ? 'busy' : '<script src="/assets/index-a1.js">'); }
      if (/\/assets\//.test(url)) { if (site.noBundle) throw new TypeError('NetworkError'); return answer(site.bundleStatus || 200, site.bundleStatus ? 'busy' : `t="${site.token ?? ''}"`); }
      asked.api++;
      if (site.status) return answer(site.status, '{}');
      return o.headers.Authorization === 'Bearer ' + site.good ? answer(200, '{"ok":1}') : answer(401, '');
    } });
  vm.runInContext(src('apple-canvas.js'), ctx);
  vm.runInContext(between(plus, 'function plusFetch(', '\n// ── Chrome/Edge:'), ctx);
  vm.runInContext(between(plus, '// ── apple-canvas.js ──', '\n}\n') + '\n}', ctx);
  return { get: () => ctx.ampGet('/v1/x', {}), token: () => ctx.getOrFetchAmpToken(), asked };
}
const four = (f) => Promise.all([f(), f(), f(), f()].map((p) => p.then(() => 'answer', (e) => e.message)));

test('Apple token: the saved one needs no scrape; four callers share one', async () => {
  const T = jwt('T'), clock = { now: NOW }, local = area({}), site = { token: T, good: T };
  const a = background(site, local, null, clock);
  assert.deepEqual(await four(a.get), ['answer', 'answer', 'answer', 'answer']);
  assert.deepEqual(a.asked, { page: 1, api: 4 });
  const b = background(site, local, null, clock);
  assert.deepEqual([await b.token(), b.asked.page], [T, 0], 'a restarted background');
  clock.now += 1000 * HOUR;
  site.token = site.good = jwt('U', { exp: clock.now + HOUR });
  const c = background(site, local, null, clock);
  assert.deepEqual([await c.token(), c.asked.page], [site.token, 1], 'the saved one ran out');
});
test('Apple token: a saved one that is refused goes, with one scrape for four requests', async () => {
  const old = jwt('Old'), T = jwt('T'), local = area({ viviAppleTokenBackup: { jwt: old, exp: NOW + 100 * HOUR } });
  const a = background({ token: T, good: T }, local, null, { now: NOW });
  assert.deepEqual(await four(a.get), ['answer', 'answer', 'answer', 'answer']);
  assert.deepEqual([a.asked.page, local.data.viviAppleTokenBackup.jwt], [1, T]);
  // the page still gives the refused one: it is not picked again, and not scraped once per request
  const l2 = area({ viviAppleTokenBackup: { jwt: old, exp: NOW + 100 * HOUR } }), b = background({ token: old, good: T }, l2, null, { now: NOW });
  assert.deepEqual([(await four(b.get)).every((x) => /token/.test(x)), b.asked.page, l2.data.viviAppleTokenBackup], [true, 1, undefined]);
});
test('Apple token: one that is not the web player\'s own is looked up again, and is the backup when that fails', async () => {
  const guess = jwt('G', { own: false }), saved = { viviAppleTokenBackup: { jwt: guess, exp: NOW + 100 * HOUR } }, T = jwt('T');
  assert.equal(await background({ token: T }, area({ ...saved }), null, { now: NOW }).token(), T);
  assert.equal(await background({ offline: true }, area({ ...saved }), null, { now: NOW }).token(), guess);
});
test('Apple token: pages that can\'t be read wait 1 min, pages without a token 30', async () => {
  for (const [broken, min] of [[{ offline: true }, 1], [{ noBundle: true }, 1], [{ pageStatus: 503 }, 1], [{ bundleStatus: 503 }, 1], [{ token: '' }, 30]]) {
    const T = jwt('T'), clock = { now: NOW }, site = { good: T, token: T, ...broken }, a = background(site, area({}), null, clock);
    assert.equal(await a.token(), null);
    Object.assign(site, { offline: false, noBundle: false, pageStatus: 0, bundleStatus: 0, token: T });
    clock.now += min * 60e3 - 1000;
    assert.equal(await a.token(), null, 'still waiting');
    clock.now += 2000;
    assert.equal(await a.token(), T);
    assert.equal(a.asked.page, 2);
  }
});
test('Apple\'s "too many requests": the wait and its doubling outlast the background', async () => {
  const T = jwt('T'), clock = { now: NOW }, local = area({}), session = area({}), site = { token: T, good: T, status: 429 };
  const says = (b) => b.get().then(() => 'answer', (e) => (/wait/.test(e.message) ? 'wait' : e.message));
  assert.equal(await says(background(site, local, session, clock)), 'wait');
  clock.now += 4 * 60e3;
  let b = background(site, local, session, clock);
  assert.deepEqual([await says(b), b.asked.api], ['wait', 0], '4 min on, restarted: not asked');
  clock.now += 2 * 60e3;
  b = background(site, local, session, clock);
  assert.deepEqual([await says(b), b.asked.api], ['wait', 1], 'asked, refused again');
  clock.now += 9 * 60e3;
  b = background(site, local, session, clock);
  assert.deepEqual([await says(b), b.asked.api], ['wait', 0], '10 min this time');
  site.status = 0; clock.now += 2 * 60e3;
  assert.equal(await says(background(site, local, session, clock)), 'answer');
  assert.equal(session.data.viviAmpWait.ms, 0);
  // a clock set back: never more than the longest wait
  session.data.viviAmpWait = { until: clock.now + 50 * HOUR, ms: 5, scrape: 0 };
  b = background(site, local, session, clock);
  assert.equal(await says(b), 'wait');
  clock.now += HOUR + 1000;
  assert.equal(await says(b), 'answer');
});

// ── Genius ──
test('Genius: only the lyric blocks go to the tab, the whole page when they can\'t be cut for sure', () => {
  const cut = vm.runInNewContext(between(plus, 'function geniusLyricsPart(', '\nasync function getGeniusLyrics') + ';geniusLyricsPart');
  const real = '<div data-lyrics-container="true" class="x"><div>5 Contributors<!-- --> <span>i</span></div>one</div>';   // as Genius's pages are: React's empty comment
  assert.equal(cut('<body>' + real + '<p>more</p></body>'), real);
  const one = '<div data-lyrics-container="true" class="Lyrics__Container"><div data-exclude-from-selection="true"><div>12 Contributors</div></div>[Verse]<br/>a <a href="/1"><span>line</span></a></div>';
  const two = '<div class="Lyrics__Container" data-lyrics-container="true">two<div class="InreadAd"></div><br>three</div>';
  const page = (body) => `<html><head><style>[data-lyrics-container="true"]{}</style><script>x = "<div data-lyrics-container=\\"true\\">"</script></head><body><div id="r"><div>${body}</div><p>rest</p></div></body></html>`;
  assert.equal(cut(page(one + '<div>ad</div>' + two)), one + two);
  for (const [why, body] of [['no block', '<div class="lyrics">old layout</div>'], ['not closed', one.replace(/(<\/div>)+$/, '<div><div><div><div><div>')],
    ['a tag the cut misses', one + '<div title="a > b" data-lyrics-container="true">x</div>'], ['a script in it', one.replace('a <a', '<script>"</div>"</script><a')],
    ['one in another', '<div data-lyrics-container="true">a' + two + '</div>']]) assert.equal(cut(page(body)), page(body), why);
});

// ── the relays' base64 ──
test('base64: the browser\'s own gives the same text as the loop', () => {
  const own = between(src('fx-headers.js'), 'function viviB64(', '\n}\n') + '\n}', native = function () { return Buffer.from(this).toString('base64'); };
  for (const n of [0, 1, 2, 3, 32768, 32769, 100000]) {
    const buf = Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 8)) & 255).buffer, want = Buffer.from(buf).toString('base64');
    class Without extends Uint8Array { get toBase64() { return undefined; } }
    class With extends Uint8Array { get toBase64() { return native; } }
    for (const U of [Without, With]) assert.equal(vm.runInNewContext(own + ';viviB64', { Uint8Array: U, btoa })(buf), want, `${n} bytes`);
  }
});
