// Tests for src/addons/page-addons.js (step 4: per-song resolve). A fake page
// (window messages, the queue's 'meta' answers) and a fake background that
// answers FIND and OPEN. The playing song is opened at once; the next song is
// only searched (no /stream call) until something asks for it.
//
//   node scripts/addon_page_tests.mjs        (exit 1 on a failure)
import fs from 'node:fs';
import vm from 'node:vm';

let failed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : `\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const tick = () => new Promise((r) => setTimeout(r, 5));

const listeners = [], storageListeners = [], sent = [];
const meta = { s1: { song: 'Poker Face', artist: 'Lady Gaga', album: 'The Fame', duration: 237 }, s2: { song: 'Vaina Loca', artist: 'Ozuna', album: '', duration: 0 }, s3: null };
const win = {
  location: { origin: 'https://music.youtube.com' },
  addEventListener: (t, f) => t === 'message' && listeners.push(f),
  postMessage(d) {   // the page answers 'meta' like crossfade-page.js
    if (d.type === 'meta') setTimeout(() => deliver({ ch: 'vivi-xfade', dir: 'out', type: 'meta', id: d.id, meta: meta[d.id] ?? null }), 1);
  },
};
const deliver = (data) => listeners.forEach((f) => f({ source: win, data }));
let store = { addonsEnabled: false };
let probeAnswer = { probe: new ArrayBuffer(1) }, probes = 0, findFails = 0;
let fetchAnswer = { none: 'ticket expired' };
const chrome = {
  storage: {
    local: { get: (d, cb) => cb({ ...d, ...store }) },
    onChanged: { addListener: (f) => storageListeners.push(f) },
  },
  runtime: {
    lastError: null,
    sendMessage(msg, cb) {
      if (msg.type === 'VIVI_ADDONS_PROBE') { probes++; setTimeout(() => cb(probeAnswer), 1); return; }
      sent.push(msg);
      setTimeout(() => {
        if (msg.type === 'VIVI_ADDONS_FIND' && findFails > 0) {   // (the background stopped before it answered)
          findFails--;
          chrome.runtime.lastError = { message: 'Could not establish connection.' };
          cb(undefined);
          chrome.runtime.lastError = null;
          return;
        }
        if (msg.type === 'VIVI_ADDONS_FIND') cb(msg.song.title === 'Vaina Loca' || msg.song.title === 'Poker Face' ? { ticket: 't-' + msg.song.title, candidates: [{ addon: 'nullbeat.example', rows: 1 }], tried: [] } : { none: 'no addon has it', tried: [] });
        else if (msg.type === 'VIVI_ADDONS_REFRESH') cb({ ok: true, cleared: 2, files: 1 });
        else if (msg.type === 'VIVI_ADDONS_UPGRADE') cb({ addon: { name: 'Better', host: 'better.example' }, row: { id: 'better-1' }, stream: { codec: 'flac', sampleRate: 96000, bitDepth: 24 }, tried: [] });
        else if (msg.type === 'VIVI_ADDONS_KEEP') cb({ ok: true });
        else if (msg.type === 'VIVI_ADDONS_FETCH') cb(fetchAnswer);
        else if (msg.type === 'VIVI_ADDONS_OPEN') cb({ addon: { name: 'NullBeat', host: 'nullbeat.example' }, row: { id: 'r-' + msg.ticket }, stream: { codec: 'flac', sampleRate: 44100, bitDepth: 16 }, tried: [] });
      }, 1);
    },
  },
};
const ctx = vm.createContext({ window: win, chrome, console: { info: () => {} }, setTimeout: (f, ms) => setTimeout(f, Math.min(ms, 2)), Promise, ArrayBuffer });   // fast timers: the details retries take ms, not s
vm.runInContext(fs.readFileSync(new URL('../src/addons/page-addons.js', import.meta.url), 'utf8'), ctx);
const P = win.__viviAddonsPage;
const state = (id, next, dur = 237) => deliver({ ch: 'vivi-xfade', dir: 'out', type: 'state', id, next, dur });
const types = () => sent.map((m) => m.type + (m.song ? ':' + m.song.title : '') + (m.ticket ? ':' + m.ticket : ''));

state('s1', 's2');
await tick(); await tick();
check('addons off: nothing asked', [sent.length, P.statusOf('s1').state], [0, 'off']);

store = { addonsEnabled: true };
storageListeners.forEach((f) => f({ addonsEnabled: { newValue: true } }, 'local'));
state('s1', 's2');
for (let i = 0; i < 6; i++) await tick();
check('the playing song: found and opened; the next: searched only', types(), ['VIVI_ADDONS_FIND:Poker Face', 'VIVI_ADDONS_FIND:Vaina Loca', 'VIVI_ADDONS_OPEN:t-Poker Face']);
check('the playing song is ready', [P.statusOf('s1').state, P.statusOf('s1').row.id], ['ready', 'r-t-Poker Face']);
check('the next song is found, not opened', P.statusOf('s2').state, 'found');
check('a song without length in the queue gets none (no fallback for the look-ahead)', sent[1].song.durationSec, null);
state('s1', 's2');
for (let i = 0; i < 3; i++) await tick();
check('the same state again: nothing new', sent.length, 3);
const opened = await P.openFor('s2');
check('openFor the next song: one OPEN, just then', [opened.state, types().at(-1)], ['ready', 'VIVI_ADDONS_OPEN:t-Vaina Loca']);
await P.openFor('s2');
check('openFor again: no second OPEN', sent.length, 4);
state('s3', '');
for (let i = 0; i < 20; i++) await tick();
check('a song without details: none, nothing asked', [P.statusOf('s3').state, P.statusOf('s3').why, sent.length], ['none', 'no song details', 4]);
// 8.1.7 "Upgrade quality", and YouTube's bitrate going with OPEN (the lossy floor, 8.2.1)
deliver({ ch: 'vivi-xfade', dir: 'out', type: 'ytAudio', id: 's1', itag: 251, kbps: 150, codec: 'opus' });
const refreshed = [];
win.dispatchEvent = (e) => refreshed.push(e.detail.id);
ctx.CustomEvent = class { constructor(type, o) { this.type = type; this.detail = o?.detail; } };
const up = await P.upgradeQuality('s1');
check('upgradeQuality: REFRESH with the ticket, the song forgotten, crossfade told', [up, sent.at(-1), P.statusOf('s1').state, refreshed], [true, { type: 'VIVI_ADDONS_REFRESH', ticket: 't-Poker Face', song: { videoId: 's1', title: 'Poker Face', artist: 'Lady Gaga' }, addonId: null, rowId: 'r-t-Poker Face' }, 'none', ['s1']]);
const again = await P.openFor('s1');
check("then FIND and OPEN again, with YouTube's bitrate", [again.state, types().slice(-2), sent.at(-1).ytKbps], ['ready', ['VIVI_ADDONS_FIND:Poker Face', 'VIVI_ADDONS_OPEN:t-Poker Face'], 150]);
storageListeners.forEach((f) => f({ addonsEnabled: { newValue: false } }, 'local'));
check('turned off: off, forgotten', P.statusOf('s1').state, 'off');
{
  // (audit 2026-11-24) turned on again on the same song: it is asked for again
  const n = sent.length;
  storageListeners.forEach((f) => f({ addonsEnabled: { newValue: true } }, 'local'));
  state('s1', '');
  for (let i = 0; i < 6; i++) await tick();
  check('turned on again on the same song: FIND and OPEN again', [types().slice(n), P.statusOf('s1').state], [['VIVI_ADDONS_FIND:Poker Face', 'VIVI_ADDONS_OPEN:t-Poker Face'], 'ready']);
  storageListeners.forEach((f) => f({ addonsEnabled: { newValue: false } }, 'local'));
}

{
  // (audit 2026-11-26) 8.6: a better copy refused by the fit gives the playing one back; the fit's length slack is the setting's
  storageListeners.forEach((f) => f({ addonsEnabled: { newValue: true } }, 'local'));
  state('s1', '');
  for (let i = 0; i < 6; i++) await tick();
  P.note('s1', { play: { state: 'playing' } });
  P.note('s1', { stream: { codec: 'mp3', bitrate: 320 } });
  P.deckAlive();
  const before = P.badgeFor('s1');
  const better = await P.upgradeFor('s1');
  const during = [P.statusOf('s1').addon.host, P.statusOf('s1').play];
  // (audit 2026-11-27) while the better copy is fetched and fitted, the playing copy keeps its badge
  check('upgradeFor: the playing copy keeps its badge while the better one is readied', [before?.kind, P.badgeFor('s1')?.kind, P.badgeFor('s1')?.title], ['high', 'high', before?.title]);
  const kept = await P.keepCopy('s1', 'no match');
  const s1 = P.statusOf('s1');
  check('upgradeFor stages the better copy; keepCopy: KEEP sent, the playing copy and its badge back',
    [better, during, kept, sent.at(-1), s1.state, s1.addon.host, s1.row.id, s1.play.state, await P.keepCopy('s1', 'again')],
    [true, ['better.example', null], true, { type: 'VIVI_ADDONS_KEEP', ticket: 't-Poker Face', why: 'no match' }, 'ready', 'nullbeat.example', 'r-t-Poker Face', 'playing', false]);
  check('the length slack: the setting (5 s by default), then its changes, kept within 0-10 s', [P.slackSec(),
    (storageListeners.forEach((f) => f({ addonsSlackSec: { newValue: 2 } }, 'local')), P.slackSec()),
    (storageListeners.forEach((f) => f({ addonsSlackSec: { newValue: 40 } }, 'local')), P.slackSec())], [5, 2, 10]);
  storageListeners.forEach((f) => f({ addonsEnabled: { newValue: false } }, 'local'));
}

{
  // (audit 2026-12-16) 8.6: crossfade.js readies the better copy as 'starting', 'fetching', 'fitting': the
  // playing copy keeps its badge through all three; once the better copy plays, the one kept aside is done
  storageListeners.forEach((f) => f({ addonsEnabled: { newValue: true } }, 'local'));
  state('s1', '');
  for (let i = 0; i < 6; i++) await tick();
  P.note('s1', { play: { state: 'playing' } });
  P.note('s1', { stream: { codec: 'mp3', bitrate: 320 } });
  P.deckAlive();
  const before = P.badgeFor('s1');
  await P.upgradeFor('s1');
  const during = [];
  for (const state of ['starting', 'fetching', 'fitting']) { P.note('s1', { play: { state } }); during.push(P.badgeFor('s1')?.title); }
  check('the better copy readied (starting, fetching, fitting): the playing copy\'s badge all along', during, [before.title, before.title, before.title]);
  // LOW 4: the ticket lost meanwhile (a suspended background): no fresh OPEN over the playing copy
  const n = sent.length;
  const f = await P.fetchFor('s1');
  check('a FETCH that lost its ticket during an upgrade: no OPEN again, the upgrade fails', [f.none, sent.slice(n).map((m) => m.type)], ['ticket expired', ['VIVI_ADDONS_FETCH']]);
  P.note('s1', { play: { state: 'playing' } });
  check('the better copy plays: its badge, and the copy kept aside is let go', [P.badgeFor('s1')?.label, await P.keepCopy('s1', 'late')], ['Hi-Res Lossless', false]);
  storageListeners.forEach((f) => f({ addonsEnabled: { newValue: false } }, 'local'));
}

{
  // (audit 2026-12-16) protocol.md 8.6: after a pause, a seek or a stall (lose()), the deck takes over anew
  // by the same rule as at the start: only where YouTube's output is matched, 20 tries, then YouTube's
  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {}, setTargetAtTime() {} });
  class GainNode { constructor(c, o = {}) { this.gain = param(); this.gain.value = o.gain ?? 1; } connect(n) { return n; } disconnect() {} }
  class AudioBufferSourceNode { connect(n) { return n; } start() {} stop() {} }
  const dctx = vm.createContext({ window: {}, console: { log() {} }, GainNode, AudioBufferSourceNode, setInterval: () => 0, clearInterval() {}, setTimeout, Math, Float32Array });
  vm.runInContext(fs.readFileSync(new URL('../src/addons/buffer-deck.js', import.meta.url), 'utf8'), dctx);
  const d = dctx.window.__viviBufferDeck.create({ currentTime: 10, sampleRate: 48000 }, {});
  d.load({ duration: 200, length: 200 * 48000, numberOfChannels: 2 }, 0.5, new Float32Array(0));
  Object.assign(d, { state: 'following', level: () => 1, gate: param(), tp: {}, tapMisses: 0, retryAt: 0, audibleAt: Infinity, timer: 0 });
  let handedBack = null; d.onHandback = (why) => { handedBack = why; };
  const c = { pos: 30, playing: true };
  let anchor = { t: 10, at: 30.5, score: 0.97, by: 'tap' };
  d.findAnchor = async () => anchor;
  await d.anchorAndStart(c, !d.started);   // (as tick() asks it)
  const inAtFirst = d.started;
  d.lose(10.5);
  anchor = { t: 10, at: 30.6, score: null, by: 'time', missed: true };
  const startedAfter = [];
  for (let i = 0; i < 19; i++) { await d.anchorAndStart(c, !d.started); startedAfter.push(d.started); }
  const before20 = handedBack;
  await d.anchorAndStart(c, !d.started);
  check('after a seek: never back in by YouTube\'s time while heard; 20 misses leave the song to YouTube',
    [inAtFirst, startedAfter.some(Boolean), before20, handedBack], [true, false, null, "YouTube's output never matched the file"]);
}

// protocol.md 8.1.3: the next song is opened only from 25 s before the transition
check('read-ahead: 26 s before the mix-out: not yet; 25 s: now; past it: still', [P.openDue(174, 200), P.openDue(175, 200), P.openDue(199, 200)], [false, true, true]);
check('read-ahead: a song shorter than 25 s: from its start', P.openDue(0, 20), true);
check('read-ahead: no transition known: never', [P.openDue(100, NaN), P.openDue(100, 0), P.openDue(NaN, 200)], [false, false, false]);

// a search whose message itself failed is sent once more; with no answer again it is 'none' like before
{
  const on = () => { storageListeners.forEach((f) => f({ addonsEnabled: { newValue: false } }, 'local')); storageListeners.forEach((f) => f({ addonsEnabled: { newValue: true } }, 'local')); };
  on();
  let n = sent.length;
  findFails = 1;
  const once = await P.lookAhead('s2');
  check('FIND: the background stopped meanwhile: asked once more', [once.state, types().slice(n)], ['found', ['VIVI_ADDONS_FIND:Vaina Loca', 'VIVI_ADDONS_FIND:Vaina Loca']]);
  on();
  n = sent.length;
  findFails = 9;
  const twice = await P.lookAhead('s2');
  findFails = 0;
  check('FIND: failed twice: none, no third message', [twice.state, sent.length - n], ['none', 2]);
}
// a browser whose messages can't carry a file
{
  check('the file check: asked once while it is answered', probes, 1);
  const load = async (answer) => {
    probeAnswer = answer; store = { addonsEnabled: true }; listeners.length = 0; storageListeners.length = 0;
    vm.runInContext(fs.readFileSync(new URL('../src/addons/page-addons.js', import.meta.url), 'utf8'), ctx);
    const n = sent.length, Q = win.__viviAddonsPage;
    state('s1', 's2');
    for (let i = 0; i < 6; i++) await tick();
    storageListeners.forEach((f) => f({ addonsEnabled: { newValue: true } }, 'local'));
    state('s2', 's1');
    for (let i = 0; i < 6; i++) await tick();
    return [Q.isOn(), Q.statusOf('s1').state, types().slice(n).filter((t) => /FIND|OPEN/.test(t)).length];
  };
  check('a file that arrives as {}: addons stay off, nothing is searched or opened', await load({ probe: {} }), [false, 'off', 0]);
  check('no answer to the file check: addons go on', await load(undefined), [true, 'ready', 4]);
}

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
