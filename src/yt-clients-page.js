/*
 * YouTube's app clients, as the extension asks them for a song's plain stream URLs (MAIN world, before
 * crossfade-page.js and video-canvas-page.js, which use it as window.__viviYtClients).
 *
 * Follows Morphe's "Spoof video streams" (MorpheApp/morphe-patches, checked 2026-12-25 at bc520d4aa:
 * shared/spoof/ClientType.java, spoof/requests/StreamingDataRequest.java, innertube/VisitorIdRequester.java):
 *  - each client asks with a visitor id of its own, from YouTube's /visitor_id, kept 30 days. One visitor
 *    id across clients raises the bot score (Morphe issue #2283); the page's own one is never used, so the
 *    listener's web session is not tied to these requests.
 *  - a "Sign in to confirm you're not a bot" answer to a visitor id at least 60 s old throws that id away
 *    and asks once more with a new one; a newer one asked the same means the network is asked, not the id,
 *    so it fails without asking again.
 *  - visionOS answers with streams marked pcm2=yes (an attestation test the real app answers on the
 *    device) stop after about a minute: another visitor id, at most 3 in all.
 *  - visionOS 1.02 as the app sends it (visionOS 26.6.1, the visionosyoutube user agent); Morphe dropped
 *    1.03 as no longer reliable (653aa6af3). Then visionOS 0.1 with the values Metrolist 14.2.1 sends
 *    (Morphe used it before 1.02), so the music-video canvas, visionOS only, has a second one. Then
 *    Android VR as Morphe's "Android VR Downgraded" (Pico 4, 1.64.34: plain stream URLs, no SABR), last,
 *    since signed out it may not play everything.
 *  - some visitor ids only ever get HTTP 400 or an empty answer (Metrolist: 2 of 48): the id is dropped and
 *    the song asked once more with a new one, then the next client's turn comes. A new id answered the same
 *    says it isn't the id: that client gets no other one for 10 minutes. Nor does a live or SABR-only song.
 * Morphe's first client for YouTube Music, TV signed in, needs a JavaScript challenge solver and SABR,
 * which this extension does not have.
 */
(() => {
  if (window.__viviYtClients) return;
  const CLIENTS = [
    // (visionOS URLs serve the whole file in one range: measured 2026-12-11 on 13 songs of 3.3-6.9 MB,
    // every one whole; where the page's fetch fails CORS after a redirect, the extension's relay gets it.
    // One request per song instead of one per 2 MB. 0.1 too: 9 songs of 2.5-4.1 MB, 2026-12-26)
    {
      name: 'visionOS 1.02',
      id: 101,
      range: Infinity,
      client: {
        clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice14,1',
        osName: 'visionOS', osVersion: '26.6.1',
        userAgent: 'com.google.visionosyoutube/1.02 (RealityDevice14,1; U; CPU visionOS 26_6_1 like Mac OS X; en_US) gzip',
      },
    },
    {
      name: 'visionOS 0.1',
      id: 101,
      range: Infinity,
      client: {
        clientName: 'VISIONOS', clientVersion: '0.1', deviceMake: 'Apple', deviceModel: 'RealityDevice14,1',
        osName: 'VISION_OS', osVersion: '1.3', platform: 'MOBILE',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
      },
    },
    {
      name: 'Android VR',
      id: 28,
      // (its URLs serve ranges of at most 512 KB: measured 6 Nov 2026 on 1.65.10)
      range: 512 * 1024,
      client: {
        clientName: 'ANDROID_VR', clientVersion: '1.64.34', deviceMake: 'Pico', deviceModel: 'A8110',
        osName: 'Android', osVersion: '10', androidSdkVersion: 29,
        userAgent: 'com.google.android.apps.youtube.vr.pico/1.64.34 (Linux; U; Android 10; eureka-user Build/5.13.7) gzip',
      },
    },
  ];

  // ── a visitor id per client (Morphe's VisitorIdRequester) ──
  const KEY = 'vivi-client-visitors', DAY = 864e5, KEEP_MS = 30 * DAY, MIN_AGE_TO_REPLACE_MS = 60e3;
  // (null when storage can't be read: the ids in memory then stand, so one client's id doesn't wipe the others')
  let memOnly = false;   // a save failed: what storage still holds is old, a dropped id among it
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch { return null; } };
  const save = (all) => { try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { memOnly = true; /* storage full or blocked: ids live for the page */ } };
  let ids = load() || {};
  const fresh = () => (memOnly ? ids : load() || ids);   // the stored ids, else those of this page
  const keyOf = (c) => c.client.clientName + ' ' + c.client.clientVersion;
  const pending = new Map();
  // a visitor id in one spelling: YouTube sends its base64 padding percent-encoded ("%3D%3D") and the
  // player answer may echo it so; decoded, so the id asked and the one an answer hands out compare
  // (a malformed % sequence is kept as it came)
  const visitorOf = (s) => { const v = String(s || ''); try { return decodeURIComponent(v); } catch { return v; } };
  const cfg = (k) => { try { return window.ytcfg?.get?.(k); } catch { return undefined; } };

  async function post(endpoint, c, body, visitor, timeoutMs = 15000) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch('/youtubei/v1/' + endpoint, {
        method: 'POST',
        credentials: 'omit',   // the app clients don't take the web session
        signal: ctl.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-YouTube-Client-Name': String(c.id),
          'X-YouTube-Client-Version': c.client.clientVersion,
          ...(visitor ? { 'X-Goog-Visitor-Id': visitor } : {}),
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw Object.assign(new Error(endpoint.split('?')[0] + ' HTTP ' + res.status), { badId: res.status === 400 });
      try { return await res.json(); } catch (e) {
        if (e?.name !== 'SyntaxError') throw e;   // (timed out, or the connection dropped: not the visitor id)
        throw Object.assign(new Error(endpoint.split('?')[0] + ' answered nothing'), { badId: true });
      }
    } catch (e) {
      throw e?.name === 'AbortError' ? new Error(endpoint.split('?')[0] + ' timed out') : e;
    } finally { clearTimeout(timer); }
  }
  const context = (c, visitor) => ({
    client: { ...c.client, hl: cfg('HL') || 'en', gl: cfg('GL') || 'US', utcOffsetMinutes: 0, ...(visitor ? { visitorData: visitor } : {}) },
    request: { useSsl: true },
    user: { lockedSafetyMode: false },
  });

  async function visitorFor(c) {
    const k = keyOf(c), v = ids[k];
    if (v?.id && Date.now() - v.at < KEEP_MS) return visitorOf(v.id);   // (one saved before 2026-12-16 may be encoded)
    if (pending.has(k)) return pending.get(k);
    const p = (async () => {
      try {
        const j = await post('visitor_id?prettyPrint=false&fields=responseContext.visitorData', c, { context: context(c, '') }, '', 5000);
        const id = visitorOf(j?.responseContext?.visitorData);
        if (id) { ids = { ...fresh(), [k]: { id, at: Date.now() } }; save(ids); }
        return id;
      } catch { return ''; } finally { pending.delete(k); }
    })();
    pending.set(k, p);
    return p;
  }
  // A visitor id the server asked something of: dropped if at least `minAge` old (true: the next ask has
  // another one), else kept (false).
  function discard(c, id, minAge = 0) {
    ids = fresh();
    const k = keyOf(c), v = ids[k];
    if (!v || visitorOf(v.id) !== id) return true;   // already replaced
    if (Date.now() - v.at < minAge) return false;
    delete ids[k]; save(ids);
    return true;
  }
  // a new visitor id the answer hands out for this client (Morphe: updateVisitorIdIfNeed)
  function adopt(c, j, asked) {
    const id = visitorOf(j?.responseContext?.visitorData);
    if (id && id !== asked) { ids = { ...fresh(), [keyOf(c)]: { id, at: Date.now() } }; save(ids); }
  }

  const botChecked = (ps) => ps?.status !== 'OK' && /not a bot/i.test(String(ps?.reason || '') + JSON.stringify(ps?.errorScreen || ''));
  const HOLD_MS = 10 * 60e3, hold = new Map();   // client -> until when a bad answer gets it no new visitor id
  const hasStreams = (j) => (j?.streamingData?.adaptiveFormats || []).some((f) => f.url);
  const pcm2 = (j) => (j?.streamingData?.adaptiveFormats || []).some((f) => { try { return new URL(f.url).searchParams.get('pcm2') === 'yes'; } catch { return false; } });

  // The player answer for `videoId` as client `c`: { j } with status OK, or throws with the reason.
  async function player(c, videoId) {
    const ask = (v) => post('player?prettyPrint=false', c, { context: context(c, v), videoId, contentCheckOk: true, racyCheckOk: true }, v);
    const k = keyOf(c);
    let renewed = false, bot = '';
    // (a bot check on the way stays in the text: crossfade.js waits longer after one)
    const fail = (why) => new Error(why + (bot && !/not a bot/i.test(why) ? ' (after: ' + bot + ')' : ''));
    for (let attempt = 1; attempt <= 3; attempt++) {
      const v = await visitorFor(c);
      let j;
      try {
        j = await ask(v);
        if (!j?.playabilityStatus?.status) throw Object.assign(new Error('player answered nothing'), { badId: true });
        if (j.playabilityStatus.status === 'OK' && !hasStreams(j)) {
          const byNature = !!(j.streamingData?.serverAbrStreamingUrl || j.videoDetails?.isLive);
          throw Object.assign(new Error('player OK but no streams'), { badId: !byNature });
        }
      } catch (e) {
        if (e.badId && v && !renewed && attempt < 3 && !(hold.get(k) > Date.now())) { discard(c, v); renewed = true; continue; }
        if (e.badId && renewed) hold.set(k, Date.now() + HOLD_MS);
        throw fail(e.message);
      }
      adopt(c, j, v);
      const ps = j.playabilityStatus;
      if (ps.status === 'OK') {
        if (c.client.clientName === 'VISIONOS' && pcm2(j)) {
          // its streams need the app's attestation answer: another visitor id
          discard(c, v);
          if (attempt < 3) continue;
          throw fail('player OK but every visitor id was in the attestation test');
        }
        return j;
      }
      if (botChecked(ps)) {
        bot = /not a bot/i.test(ps.reason || '') ? ps.reason : "Sign in to confirm you're not a bot";   // (or only on its error screen)
        if (!renewed && attempt < 3 && discard(c, v, MIN_AGE_TO_REPLACE_MS)) { renewed = true; continue; }
      }
      throw fail('player ' + ps.status + (ps.reason ? ' (' + ps.reason + ')' : ''));
    }
    throw new Error('player: no answer');
  }

  // a client's visitor id whose links were refused partway (the 1 MB cap): the next ask gets a new one
  function forget(c) {
    ids = fresh();
    if (!ids[keyOf(c)]) return;
    delete ids[keyOf(c)]; save(ids);
  }

  window.__viviYtClients = { CLIENTS, player, forget, isBotCheck: (why) => /not a bot/i.test(String(why || '')) };
})();
