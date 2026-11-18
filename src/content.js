/**
 * VIVIMUSIC XTEN — content.js
 */

(() => {
  'use strict';

  // Apple Music's animated Canvas is now resolved directly against Apple's
  // own catalog API from background.js (see apple-canvas.js) rather than a
  // third-party proxy — nothing to preconnect to here, since that request
  // never leaves this content script's process.
  const ITUNES_SEARCH_BASE = 'https://itunes.apple.com/search';
  const POLL_INTERVAL  = 2500;           // slow safety-net poll (scrobble progress etc.) — real track-change detection is event-driven now
  const FETCH_TIMEOUT  = 6000;           // give up on a hung request instead of waiting forever
  const RETRY_DELAYS   = [2000, 5000, 12000]; // progressive backoff instead of one fixed 8s wait
  const THEME_LINK_ID  = 'vivi-theme-link';
  const DEBUG          = false;
  const SPOTIFY_CANVAS_DEFAULT = true;

  // Warm up the DNS/TLS connection to Apple's iTunes search endpoint (the
  // one request this content script still makes directly) as early as
  // possible, since it's on the critical path for perceived load time.
  (function preconnect() {
    try {
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = ITUNES_SEARCH_BASE;
      link.crossOrigin = 'anonymous';
      document.head.appendChild(link);
    } catch { /* no-op */ }
  })();

  let currentTrackKey = null;
  let canvasRenderToken = 0;

  // ── SponsorBlock (skip non-music sections of music videos) ──
  let sponsorBlockEnabled = true;
  let sponsorSegments = [];          // [{start, end}] ms, for the current video
  let sponsorSkippedIdx = new Set(); // indices already skipped this track, so we only skip once
  let sponsorSkipOffsetMs = 0;       // cumulative ms skipped so far — fed to the lyrics panel
  let sponsorSegmentsToken = 0;      // guards against a late fetch applying to a track that's since changed
    let retryTimer      = null;
  let pollTimer       = null;
  let currentVideoUrl = null;
  let currentImageUrl = null;
  const memCache      = {};

  let themeUserEnabled  = true;
  let themeCurrentlyOn  = true;
  let imageOnlyMode     = false; // when true, canvas video is skipped entirely (still image only) to save bandwidth/CPU
  // These two toggles are independent artwork *sources*. Either or both can be on at once —
  // Spotify Canvas is always tried first for a track, and Apple Music-style animated artwork
  // (fetched from the boidu.dev API, historically labelled "Enable Canvas" in the popup) is
  // used as the fallback whenever Spotify has no Canvas for that track. Neither toggle stops
  // the shared polling loop, since that loop also drives lyrics/last.fm/track-change detection.
  let appleCanvasEnabled = true;
  let spotifyCanvasEnabled = true;
  // Which artwork source wins when a track has both a Spotify Canvas and
  // Apple Music-style animated artwork available. 'spotify' (default)
  // preserves the original always-try-Spotify-first behavior; 'apple' flips it.
  let canvasPriority = 'apple';
  // Where the Spotify Canvas plays: 'cover' (on the artwork, the original),
  // 'lyrics' (blurred behind the lyrics) or 'side' (behind the whole side
  // panel). Behind the panel the cover keeps Apple's animated art (or the
  // still cover). Kept apart from currentSpotifyCanvasUrl, which drives the
  // cover overlay.
  let canvasPlacement = 'cover';
  let lyricsCanvasUrl = null;
  let currentSpotifyCanvasUrl = null;
  let deferredCanvasTrack = null;
  let spotifyCanvasRequestKey = null;

  
  const LASTFM_DEFAULTS = {
    lastfmEnabled: false,
    lastfmSendNowPlaying: true,
    lastfmSendLikes: true,
    lastfmMinDurationSec: 30,   
    lastfmDelayPercent: 50,     
    lastfmDelayMinutes: 3,      
  };
  let lastfmSettings = { ...LASTFM_DEFAULTS };

  // ── Optimized & resource saving mode ──
  // While on, this overrides (never overwrites) the saved choices for Kawarp,
  // Apple Music artwork fetching/caching, Last.fm, SponsorBlock and the
  // equalizer. The *Enabled variables below hold what the person picked; the
  // effective values the rest of the file reads are derived from them, so
  // switching the mode off restores exactly what they had.
  let resourceSaver = false;
  let appleUserEnabled = true;
  let sponsorUserEnabled = true;
  let lastfmUserEnabled = false;

  const LISTENBRAINZ_DEFAULTS = {
    listenbrainzEnabled: false,
    listenbrainzSendNowPlaying: true,
  };
  let listenbrainzSettings = { ...LISTENBRAINZ_DEFAULTS };
  let listenbrainzUserEnabled = false;
  let listenbrainzScrobbled = false;
  let listenbrainzSentNowPlaying = false;

  function applyResourceSaverState() {
    appleCanvasEnabled = appleUserEnabled && !resourceSaver;
    sponsorBlockEnabled = sponsorUserEnabled && !resourceSaver;
    lastfmSettings.lastfmEnabled = lastfmUserEnabled && !resourceSaver;
    listenbrainzSettings.listenbrainzEnabled = listenbrainzUserEnabled && !resourceSaver;
    updateKawarpVisibility(); // Kawarp + equalizer
  }
  let lastfmCurrentKey = null;
  let lastfmStartedAt  = 0;     
  let lastfmScrobbled  = false;
  let lastfmSentNowPlaying = false;
  let lastfmLikeObserver = null;

  const log  = (...a) => DEBUG && console.log('[Vivi]', ...a);
  const warn = (...a) => DEBUG && console.debug('[Vivi]', ...a);

  
  let themeCssInjected = false;
  function requestThemeCss(on, attempt) {
    try {
      chrome.runtime.sendMessage({ type: 'VIVI_THEME_CSS', on }, (res) => {
        void chrome.runtime.lastError;
        // Retry a couple of times (e.g. background still starting up).
        if (on && !res?.ok && attempt < 2 && themeCssInjected) {
          setTimeout(() => { if (themeCssInjected) requestThemeCss(true, attempt + 1); }, 800 * (attempt + 1));
        }
      });
    } catch { /* extension context gone */ }
  }

  function applyTheme(enabled) {
    themeCurrentlyOn = enabled;
    // After the extension is reloaded/updated, tabs that were already open keep
    // running the OLD content script with a dead extension context. Its attempt
    // to load theme.css is refused by the browser and logged as an error on
    // chrome://extensions. A dead context has no runtime id, so skip quietly.
    if (enabled && !chrome.runtime?.id) return;
    const existing = document.getElementById(THEME_LINK_ID);
    if (enabled) {
      // canvas.css's header/sidebar glass-tint rules key off this class so
      // that they only ever apply while the theme is actually on — see
      // canvas.css for why they can't just live in theme.css itself.
      document.documentElement.classList.add('vivi-theme-on');
      // theme.css is injected by the background script (scripting.insertCSS)
      // instead of a <link> to a chrome-extension:// URL. The browser refuses
      // that kind of page-side load in some situations ("Unsafe attempt to
      // load URL … Domains, protocols and ports must match"), which was logged
      // as an error on the extensions page. insertCSS has no such check.
      if (existing) existing.remove(); // leftover <link> from an older version
      if (themeCssInjected) return;
      themeCssInjected = true;
      requestThemeCss(true, 0);
      // Restore background layer if we have artwork
      if (currentVideoUrl || currentImageUrl) {
        setBackgroundVar(currentImageUrl);
      }
    } else {
      document.documentElement.classList.remove('vivi-theme-on');
      existing?.remove();
      if (themeCssInjected) { themeCssInjected = false; requestThemeCss(false, 0); }
      const inner = document.getElementById(BG_IMG_ID);
      if (inner) inner.style.backgroundImage = '';
      document.documentElement.style.removeProperty('--blyrics-background-img');
    }
  }

  const BG_ID    = 'vivi-bg-layer';
  const BG_IMG_ID = 'vivi-bg-img';

  function ensureBgEl() {
    let wrapper = document.getElementById(BG_ID);
    if (!wrapper) {
      wrapper = document.createElement('div');
      wrapper.id = BG_ID;
      wrapper.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:-1',
        'pointer-events:none',
        'overflow:hidden',
      ].join(';');

      
      const inner = document.createElement('div');
      inner.id = BG_IMG_ID;
      inner.style.cssText = [
        'position:absolute',
        'inset:-20%',          
        'background-size:cover',
        'background-position:center',
        'background-repeat:no-repeat',
        'transform:scale(1.35)',
        'filter:blur(100px) saturate(1.5) brightness(0.55)',
        'transition:background-image 0.4s ease-in-out',
      ].join(';');

      wrapper.appendChild(inner);

      if (document.documentElement && document.body) {
        document.documentElement.insertBefore(wrapper, document.body);
      } else {
        document.body.insertBefore(wrapper, document.body.firstChild);
      }
    }
    return document.getElementById(BG_IMG_ID);
  }

  function setBackgroundVar(imageUrl) {
    const inner = ensureBgEl();
    if (!inner) return;
    // Ambient layer follows the miniplayer thumbnail (same source as Kawarp),
    // so Apple/iTunes covers can't leave Home tinted by a different cover.
    let url = null;
    if (true) {
      // Scope this strictly inside the player bar itself. #thumbnail is a
      // generic id YT Music reuses on lots of unrelated list-item tiles
      // (queue, up-next, home shelves) — an unscoped document-wide selector
      // for it just grabs whichever matching tile happens to appear first in
      // the DOM, which is how the background ended up showing a random
      // unrelated thumbnail instead of the currently playing track's.
      const bar = document.querySelector('ytmusic-player-bar');
      const thumb = bar?.querySelector(
        '.image-wrapper img, ytmusic-thumbnail img, #thumbnail img, .thumbnail-image-wrapper img'
      );
      if (thumb?.src) url = thumb.src;
      if (!url && !bar) url = window.__viviLayoutCompat?.fallbackArtworkUrl() || null;
    }
    if (!url) url = imageUrl;
    if (url) {
      inner.style.backgroundImage = `url("${url}")`;
      
      document.documentElement.style.setProperty('--blyrics-background-img', `url("${url}")`);
      // Feed the same artwork to the fluid Kawarp background, when enabled.
      // It layers on top of this static blurred image and cross-fades in,
      // so nothing regresses if Kawarp is off, still loading, or fails
      // (e.g. a thumbnail host that doesn't send permissive CORS headers).
    }
  }

  // ── Artwork URL cache (chrome.storage.local) ─────────────────────────────
  // This mirrors how Better Lyrics Shaders caches Apple Music-style animated
  // artwork: the artwork API (artwork.boidu.dev) is only ever asked to
  // *resolve* a track to a video/image URL. We persist that resolved URL —
  // a few hundred bytes of text — and nothing else. We never download the
  // actual video/image bytes ourselves, never store them as Blobs, and never
  // hand the player an object: URL.
  //
  // Playback always points the <video>/<img> element straight at the
  // upstream CDN URL. The instant-replay behaviour users actually want
  // ("plays immediately the next time") comes from two much simpler things:
  //   1. Looking the URL up is synchronous once primed into memCache, so
  //      there's zero async round trip standing between "track changed" and
  //      "we know what to show".
  //   2. The browser's own HTTP disk cache serves the media bytes for a
  //      previously-played URL without hitting the network again, the same
  //      way it would for any other <video src> the page reuses — we don't
  //      need to (and shouldn't) reimplement that ourselves.
  // This is simpler, avoids IndexedDB/Blob/object-URL lifetime bugs, and
  // uses a tiny fraction of the disk space the old blob cache did.
  const CACHE_PREFIX = 'vivi_cache_';

  function cacheKeyFor(trackKey) {
    return CACHE_PREFIX + trackKey;
  }

  function readCache(trackKey) {
    if (trackKey in memCache) return Promise.resolve(memCache[trackKey]);
    return new Promise((resolve) => {
      chrome.storage.local.get(cacheKeyFor(trackKey), (stored) => {
        const entry = chrome.runtime.lastError ? null : (stored[cacheKeyFor(trackKey)] || null);
        memCache[trackKey] = entry;
        resolve(entry);
      });
    });
  }

  // Read every entry into memory once at startup so per-track cache hits for
  // the rest of the session are plain object lookups instead of an async
  // storage round trip — this is what makes replays of an already-seen track
  // show up with zero perceptible delay.
  function primeMemCacheFromStorage() {
    chrome.storage.local.get(null, (all) => {
      if (chrome.runtime.lastError || !all) return;
      // One-time cleanup: older builds saved failed lookups (for example while
      // the background page was broken) as "no Canvas", which hid the Canvas
      // of those songs forever. Drop every saved "no Canvas" once so they are
      // looked up again.
      const purge = !all.viviCanvasNotFoundPurgedV1;
      const stale = [];
      for (const [k, v] of Object.entries(all)) {
        if (!k.startsWith(CACHE_PREFIX)) continue;
        if (purge && v && v.notFound) { stale.push(k); continue; }
        memCache[k.slice(CACHE_PREFIX.length)] = v;
      }
      if (purge) {
        chrome.storage.local.remove(stale, () => {
          chrome.storage.local.set({ viviCanvasNotFoundPurgedV1: true });
          if (stale.length) log('cleared', stale.length, 'saved "no Canvas" results so they are looked up again');
        });
      }
    });
  }

  // No cap: artwork cache is now unlimited, entries are kept forever until
  // the user manually clears them (clearArtworkCache).

  function writeCache(trackKey, data, track) {
    const entry = {
      trackKey,
      videoUrl: data.videoUrl || null,
      fallbackVideoUrl: data.fallbackVideoUrl || null,
      imageUrl: data.imageUrl || null,
      notFound: !!data.notFound,
      song: track.song,
      artist: track.artist,
      videoId: track.videoId || null,
      cachedAt: Date.now(),
    };
    memCache[trackKey] = entry;
    return new Promise((resolve) => {
      chrome.storage.local.set({ [cacheKeyFor(trackKey)]: entry }, () => {
        chrome.runtime.lastError && warn('Cache write failed', chrome.runtime.lastError.message);
        chrome.runtime.sendMessage({ type: 'VIVI_CACHE_UPDATED' }).catch(() => {});
        resolve();
      });
    });
  }

  // Single entry point for "make sure this track's Apple-style artwork URL is
  // fetched and cached" — used by the live playback path, the cache-aware
  // priority branch, and next-track prefetch alike, so there's exactly one
  // code path to reason about instead of three slightly-different copies.
  //
  // Deliberately module-level (not nested in handleTrackChange) so the
  // in-flight map survives across track changes: skipping tracks must NOT
  // cancel a lookup that's already underway for a track you skipped away
  // from. Resolves with {videoUrl, imageUrl} — the URLs are what's shown
  // immediately; the first listen still costs one network round trip to
  // *resolve* them, but nothing further is downloaded or stored beyond that.
  const appleFetchInflight = new Map(); // trackKey -> Promise<{videoUrl,imageUrl}|null>
  function ensureAppleCached(track, trackKey) {
    if (resourceSaver) return Promise.resolve(null); // no Apple lookups / cache writes in resource saving mode
    if (appleFetchInflight.has(trackKey)) return appleFetchInflight.get(trackKey);
    const job = (async () => {
      try {
        const existing = await readCache(trackKey);
        if (existing) return existing;
        const data = await fetchCanvasData(track, new AbortController().signal);
        if (!data) return null;
        if (!data.noStore) {
          await writeCache(trackKey, data, track);
        } else {
          // Session-only result (e.g. the resolver streamed raw video bytes
          // with no stable upstream URL to persist — see fetchCanvasData).
          // We deliberately don't write this to chrome.storage.local since
          // the blob: URL won't survive a reload, but it's still genuinely
          // showing right now, so memCache needs to reflect that. Without
          // this, readCache() keeps returning the `null` it cached on the
          // very first miss, so Alt+C reports "Not cached" — and every
          // replay this session re-fetches from scratch — even while the
          // artwork is actively playing.
          memCache[trackKey] = {
            trackKey,
            videoUrl: data.videoUrl || null,
            imageUrl: data.imageUrl || null,
            notFound: false,
            song: track.song,
            artist: track.artist,
            videoId: track.videoId || null,
            cachedAt: Date.now(),
            sessionOnly: true,
          };
        }
        return data;
      } finally {
        appleFetchInflight.delete(trackKey);
      }
    })();
    appleFetchInflight.set(trackKey, job);
    return job;
  }

  // Turns a cache entry into something playable right now — just the plain
  // remote URLs. No object: URLs, no Blobs, nothing to revoke.
  function resolvePlayableSource(entry) {
    if (!entry) return null;
    return { videoUrl: entry.videoUrl || null, fallbackVideoUrl: entry.fallbackVideoUrl || null, imageUrl: entry.imageUrl || null };
  }

  function clearArtworkCache() {
    return new Promise((resolve) => {
      chrome.storage.local.get(null, (all) => {
        if (chrome.runtime.lastError) { resolve(); return; }
        const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
        Object.keys(memCache).forEach((k) => delete memCache[k]);
        if (!keys.length) { resolve(); return; }
        chrome.storage.local.remove(keys, resolve);
      });
    });
  }

  

  
  // ── Real music video detection ──────────────────────────────────────────
  // YouTube Music serves two very different kinds of "tracks": plain songs
  // (rendered as a static piece of artwork — internally an "Art Track",
  // musicVideoType MUSIC_VIDEO_TYPE_ATV) and genuine music videos (official
  // videos, UGC uploads, live performances, etc. — actual filmed footage).
  // Canvas/animated-artwork overlays only make sense for the former: for a
  // real video, the overlay was covering the actual video content the user
  // is trying to watch. We ask YouTube's own player API what kind of video
  // is currently loaded and only allow Canvas for ATV (art-track/song) items.
  function getMusicVideoType() {
    try {
      const player = document.querySelector('#movie_player') || document.querySelector('ytmusic-player');
      const resp = typeof player?.getPlayerResponse === 'function' ? player.getPlayerResponse() : null;
      return resp?.videoDetails?.musicVideoType || null;
    } catch {
      return null;
    }
  }

  // Fallback/primary DOM signal: YT Music renders a visibly different stat
  // line in the player bar for tracks that are actually plain YouTube videos
  // (official videos, UGC uploads, etc.) rather than catalog songs — it shows
  // "<views> views • <likes> likes" instead of the "<plays> plays" line real
  // songs get. getPlayerResponse() above is frequently unavailable/empty on
  // YT Music (unlike classic YouTube), so this text check is the check that
  // actually fires in practice and must not be treated as a secondary fallback.
  function playerBarLooksLikeRealVideo() {
    const byline = document.querySelector(
      '.ytmusic-player-bar yt-formatted-string.byline, .ytmusic-player-bar .byline'
    );
    const text = (byline?.textContent || '').toLowerCase();
    return /\bviews?\b/.test(text) && /\blikes?\b/.test(text);
  }

  // Second, independent DOM signal, needed because the views/likes byline
  // text above isn't always rendered (many catalog videos show only the
  // artist name with no stat line at all). The underlying <video> element's
  // native pixel dimensions don't lie, though: a real filmed video is ~16:9
  // widescreen, while a plain song's "art track" video is a square (~1:1)
  // loop of the cover art. Checking that ratio directly catches every case
  // the text-based check above misses.
  function nativeVideoIsWidescreen() {
    try {
      const vid = document.querySelector(
        '.html5-main-video, ytmusic-player video, #movie_player video'
      );
      if (!vid || !vid.videoWidth || !vid.videoHeight) return null; // not loaded yet — unknown
      const ratio = vid.videoWidth / vid.videoHeight;
      return ratio > 1.3; // wider than ~4:3 — treat as a real video, not square art
    } catch {
      return null;
    }
  }

  // A YouTube ad playing before the song is a 16:9 video too; judging the
  // track then marked songs as music videos ("Lyrics are off for video
  // songs", no Canvas). While an ad shows, nothing is known about the song.
  function adIsShowing() {
    return !!document.querySelector('.html5-video-player.ad-showing, .html5-video-player.ad-interrupting');
  }

  function isRealMusicVideo() {
    if (adIsShowing()) return false;
    if (playerBarLooksLikeRealVideo()) return true;
    const widescreen = nativeVideoIsWidescreen();
    if (widescreen === true) return true;
    if (widescreen === false) return false; // confidently square art — don't fall through to the API guess
    const type = getMusicVideoType();
    // Unknown (API not ready yet, different surface, etc.) — assume it's a
    // normal song rather than risk permanently hiding Canvas for everyone.
    if (!type) return false;
    return type !== 'MUSIC_VIDEO_TYPE_ATV';
  }

  // ── "Is this really a song yet?" gate ──────────────────────────────────
  // On a slow network YT Music first lays out its 16:9 video surface (the
  // black rectangle) and only switches to square art-track presentation once
  // the new media has loaded. isRealMusicVideo() deliberately answers "no"
  // while nothing is known yet, so Canvas used to pop up on top of that black
  // video surface. This stricter check requires positive evidence that the
  // CURRENT track is an art-track song (square media, or API says ATV for the
  // current videoId) before Canvas is allowed to become visible. If YT never
  // gives us a signal we still reveal after a grace period so Canvas can
  // never be blocked forever.
  const SONG_CONFIRM_GRACE_MS = 1200;
  let songConfirmKey = null;
  let songConfirmSince = 0;
  let songConfirmRetryTimer = null;

  function isSongSurfaceConfirmed() {
    try {
      if (nativeVideoIsWidescreen() === false) return true;
      const player = document.querySelector('#movie_player') || document.querySelector('ytmusic-player');
      const resp = typeof player?.getPlayerResponse === 'function' ? player.getPlayerResponse() : null;
      const apiType = resp?.videoDetails?.musicVideoType || null;
      const apiId = resp?.videoDetails?.videoId || null;
      let curId = null;
      try { curId = getRobustVideoId(); } catch { /* no-op */ }
      const apiIsCurrent = !apiId || !curId || apiId === curId; // ignore the previous track's response
      if (apiType === 'MUSIC_VIDEO_TYPE_ATV' && apiIsCurrent) return true;
    } catch { /* fall through to grace period */ }
    if (songConfirmKey !== currentTrackKey) {
      songConfirmKey = currentTrackKey;
      songConfirmSince = Date.now();
    }
    const elapsed = Date.now() - songConfirmSince;
    // Fast path: the page API is often unreadable from a content script, so also
    // accept the player bar once it has rendered a normal (non-video) byline.
    if (elapsed > 350 && document.querySelector('.ytmusic-player-bar .byline, .ytmusic-player-bar yt-formatted-string.byline') && !playerBarLooksLikeRealVideo()) return true;
    return elapsed > SONG_CONFIRM_GRACE_MS;
  }

  function scheduleSongConfirmRetry() {
    if (songConfirmRetryTimer) return;
    songConfirmRetryTimer = setTimeout(() => {
      songConfirmRetryTimer = null;
      try { syncMainCanvasToRoute(); } catch { /* no-op */ }
    }, 150);
  }

  // Re-evaluate the moment the new media's metadata arrives (media events
  // don't bubble, so listen in the capture phase on the document).
  ['loadedmetadata', 'loadeddata', 'emptied'].forEach((evt) => {
    document.addEventListener(evt, (e) => {
      if (e.target && e.target.tagName === 'VIDEO') {
        try { syncMainCanvasToRoute(); } catch { /* no-op */ }
      }
    }, true);
  });

  // Shared with lyrics-ui.js (loaded earlier in the content-script bundle,
  // but it only calls this lazily on track changes — by then this IIFE has
  // long since run and set it) so both the Canvas overlay and the lyrics
  // "hide on real videos" setting agree on what counts as a video.
  window.__viviTrackInfo = { isRealMusicVideo, adIsShowing };

  // Shared artist-text extraction so every place that derives a cache key
  // from a "byline" element (player bar, queue panel, ...) agrees on the
  // same string for the same song. Previously getCurrentTrack() read only
  // the first <a> inside the byline (i.e. just the primary artist), while
  // getNextQueuedTrack() read the byline's full text up to the first "•"
  // (i.e. every credited artist, e.g. "Artist A, Artist B"). For any
  // multi-artist track those two disagreed, so the same song produced two
  // different trackKeys depending on whether it was read live off the
  // player bar or prefetched off the queue panel — the prefetch would cache
  // under one key while playback looked the other key up, so Alt+C showed
  // "Not cached" for the track that was, in fact, already cached (just
  // under a sibling key). Both call sites now go through this one function.
  function bylineArtistText(bylineEl) {
    if (!bylineEl) return null;
    const text = bylineEl.textContent?.trim()?.split('•')[0]?.trim();
    return text || null;
  }

  // Classic player bar, or the new miniplayer on accounts with the new layout.
  function getBarEl() {
    return document.querySelector('ytmusic-player-bar') || window.__viviLayoutCompat?.getMiniplayer() || null;
  }

  function getCurrentTrack() {
    const titleEl  = document.querySelector('.ytmusic-player-bar yt-formatted-string.title');
    const bylineEl = document.querySelector(
      '.ytmusic-player-bar yt-formatted-string.byline, .ytmusic-player-bar .byline'
    );
    if (!titleEl || !bylineEl) {
      const ms = window.__viviLayoutCompat?.mediaSessionTrack();
      if (ms) return { song: ms.song, artist: ms.artist, videoId: getRobustVideoId(), album: ms.album, year: null, duration: getCurrentDuration() };
      const parts = document.title.replace(' - YouTube Music', '').split(' · ');
      if (parts.length >= 2) return { song: parts[0].trim(), artist: parts[1].trim() };
      return null;
    }
    const song = titleEl.textContent.trim(), artist = bylineArtistText(bylineEl);
    if (!song || !artist) return null;
    const href = document.querySelector('.ytmusic-player-bar a[href*="watch?v="]')?.href || '';
    let videoId = null;
    try { videoId = new URL(href).searchParams.get('v'); } catch {}
    if (!videoId) videoId = getRobustVideoId(); // player-bar link isn't always present — fall back to URL/player API
    return { song, artist, videoId, album: getCurrentAlbum(), year: getCurrentYear(), duration: getCurrentDuration() };
  }

  // The player-bar byline is "Artist • Album • Year" when the track came off
  // an album (rendered as separate <a> links), but can also just be "Artist"
  // for singles/videos with no album link. When there's a second link, it's
  // the album — same DOM shape Better Lyrics Shaders reads this from. This is
  // what lets the artwork resolver disambiguate between multiple releases of
  // the same song title (album cut vs. single edit vs. deluxe reissue), which
  // song+artist alone can't do.
  function getCurrentAlbum() {
    const byline = document.querySelector(
      '.ytmusic-player-bar yt-formatted-string.byline, .ytmusic-player-bar .byline'
    );
    if (!byline) return window.__viviLayoutCompat?.mediaSessionTrack()?.album || null;
    const links = byline.querySelectorAll('a');
    if (links.length < 2) return null;
    const album = links[links.length - 1].textContent?.trim();
    return (album && album !== '•' && album !== '&') ? album : null;
  }

  // Release year — unlike the album, YT Music renders this as plain text
  // (not a link), as the last "• "-separated segment of the byline. Used
  // alongside album to disambiguate which release of a song is playing
  // (e.g. an original vs. a remaster/anniversary reissue sharing the same
  // title, artist, and near-identical duration but a different year).
  function getCurrentYear() {
    const byline = document.querySelector(
      '.ytmusic-player-bar yt-formatted-string.byline, .ytmusic-player-bar .byline'
    );
    if (!byline) return null;
    const segments = (byline.textContent || '').split('•').map((s) => s.trim()).filter(Boolean);
    const last = segments[segments.length - 1];
    if (last && /^\d{4}$/.test(last)) return Number(last);
    return null;
  }

  // Track duration in whole seconds, straight off the native <video>, same
  // value Better Lyrics Shaders sends as its `d` param.
  function getCurrentDuration() {
    const video = document.querySelector('video');
    return (video && video.duration && !Number.isNaN(video.duration)) ? video.duration : null;
  }

  // Same fallback chain lyrics-ui.js uses: current URL's ?v=, then the player
  // API directly. The player-bar anchor above is the fussiest of the three
  // (it isn't rendered on every layout), so this is what actually resolves
  // videoId most of the time.
  function getRobustVideoId() {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('v');
    if (fromUrl) return fromUrl;
    const player = document.querySelector('#movie_player, ytmusic-player');
    try {
      const data = player?.getVideoData?.() || window.__viviPageVideoData?.();
      if (data?.video_id) return data.video_id;
    } catch { /* ignore */ }
    return null;
  }

  // ── SponsorBlock: fetch + auto-skip "non-music" segments ──
  async function loadSponsorSegmentsForTrack(track) {
    sponsorSegments = [];
    sponsorSkippedIdx = new Set();
    sponsorSkipOffsetMs = 0;
    window.__viviLyricsUI?.setSponsorOffset(0);

    if (!sponsorBlockEnabled) return;
    if (!window.__viviSponsorBlock) return;

    const videoId = track.videoId || getRobustVideoId();
    if (!videoId) { warn('SponsorBlock: could not resolve a video ID for', track.song); return; }

    const token = ++sponsorSegmentsToken;
    const segments = await window.__viviSponsorBlock.getSegments(videoId);
    if (token !== sponsorSegmentsToken) return; // track changed while we were fetching
    sponsorSegments = segments;
    console.log('[Vivi:SponsorBlock]', `${segments.length} non-music segment(s) for "${track.song}"`, segments);
  }

  // Runs every animation frame (same technique the lyrics panel uses to
  // track playback position) rather than depending on a 'timeupdate' event —
  // more reliable than an event listener given how deep YouTube Music nests
  // its player DOM.
  function sponsorSkipLoop() {
    if (!sponsorSegments.length) { setTimeout(sponsorSkipLoop, 250); return; }
    requestAnimationFrame(sponsorSkipLoop);
    checkSponsorSkip();
  }

  function checkSponsorSkip() {
    if (!sponsorSegments.length) return;
    const video = getVideoEl();
    if (!video || video.paused) return;
    const nowMs = video.currentTime * 1000;

    for (let i = 0; i < sponsorSegments.length; i++) {
      if (sponsorSkippedIdx.has(i)) continue;
      const seg = sponsorSegments[i];
      if (nowMs >= seg.start && nowMs < seg.end) {
        sponsorSkippedIdx.add(i);
        sponsorSkipOffsetMs += (seg.end - seg.start);
        video.currentTime = seg.end / 1000;
        window.__viviLyricsUI?.setSponsorOffset(sponsorSkipOffsetMs);
        console.log('[Vivi:SponsorBlock] skipped non-music section', seg);
        break;
      }
    }
  }


  // Upsizes iTunes' default thumbnail ("...100x100bb.jpg") to a much larger
  // rendition. iTunes serves the same artwork at whatever pixel size is
  // baked into the filename, up to very large sizes, so we just swap the
  // token instead of settling for the tiny default.
  const ITUNES_ARTWORK_SIZE_RE = /(\d+)x\1(bb)?\.(jpe?g|png)$/i;
  function upsizeItunesArtwork(url) {
    if (!url) return url;
    return url.replace(ITUNES_ARTWORK_SIZE_RE, (_, __, bb, ext) => `1200x1200${bb || ''}.${ext}`);
  }

  // Static album cover — always tried, since (unlike animated Canvas) Apple
  // Music has one for basically every released track, and this is a plain,
  // public, unauthenticated endpoint (no token/CORS games needed, so this
  // can just run directly here in the content script).
  async function fetchItunesArtworkFallback(track, signal) {
    const term = `${track.song} ${track.artist}`;
    const params = { term, media: 'music', entity: 'song', limit: '5' };
    const url = `${ITUNES_SEARCH_BASE}?${new URLSearchParams(params)}`;
    let res;
    try {
      res = await fetch(url, { signal });
    } catch (err) {
      if (err.name !== 'AbortError') warn('iTunes fallback fetch:', err.message);
      return null;
    }
    if (!res.ok) return null;
    let data;
    try { data = await res.json(); } catch { return null; }
    const results = Array.isArray(data.results) ? data.results : [];
    if (!results.length) return null;

    // Prefer a result whose album name matches the track's album (when we
    // know it) — a title can have several catalog entries (single vs. album
    // cut vs. reissue), and iTunes' relevance ranking doesn't always put the
    // one we actually want first.
    const norm = (s) => (s || '').toLowerCase().trim();
    const match = (track.album && results.find((r) => norm(r.collectionName) === norm(track.album)))
      || results.find((r) => norm(r.artistName) === norm(track.artist))
      || results[0];

    const raw = match.artworkUrl100 || match.artworkUrl60 || match.artworkUrl30;
    if (!raw) return null;
    return { imageUrl: upsizeItunesArtwork(raw) };
  }

  // Animated Canvas — resolved directly against Apple's own private catalog
  // API (amp-api.music.apple.com), the same one music.apple.com's own web
  // player calls, instead of a third-party proxy. This has to happen in the
  // background service worker (see apple-canvas.js for why: forbidden
  // Origin/Referer headers, and reading a cross-origin response regardless
  // of CORS both require that privileged context) — this just relays the
  // request over runtime messaging, same pattern already used for Spotify
  // Canvas and Last.fm.
  // Resolves { videoUrl } (null = this song has no Canvas) or { failed: true }
  // when the lookup itself broke, which must not be cached as "no Canvas".
  async function fetchAppleCanvasDirect(track) {
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'VIVI_APPLE_CANVAS_DIRECT',
        track: { song: track.song, artist: track.artist, album: track.album || null },
      });
      if (!res || res.error) {
        warn('Apple Canvas lookup failed:', res?.error || 'no reply');
        return { failed: true };
      }
      return { videoUrl: res.videoUrl || null, fallbackUrl: res.fallbackUrl || null };
    } catch (err) {
      warn('Apple Canvas (direct) message failed:', err.message);
      return { failed: true };
    }
  }

  async function fetchCanvasData(track, signal) {
    // Only the animated Apple Music Canvas video counts as "Canvas" here —
    // the user wants motion artwork only, never a plain static cover. We
    // still fire the iTunes artwork fetch in parallel (so it's warm if a
    // video is found and momentarily fails later, see makeMediaEl's
    // fallbackToImage), but a track with no motion asset must resolve as
    // "no canvas", not silently fall back to a static image.
    const [canvas, artworkResult] = await Promise.all([
      fetchAppleCanvasDirect(track),
      fetchItunesArtworkFallback(track, signal),
    ]);
    if (canvas.failed) return null;   // try again next time instead of caching "no Canvas"
    const videoUrl = canvas.videoUrl;
    if (!videoUrl) return { videoUrl: null, imageUrl: null, notFound: true };
    const imageUrl = artworkResult?.imageUrl || null;
    return { videoUrl, fallbackVideoUrl: canvas.fallbackUrl || null, imageUrl, notFound: false };
  }

 
  const SLOT_CLASS = 'vivi-canvas-slot';
  const MAIN_PLAYER_CLASS = 'vivi-canvas-player';

  // Apple Music-style artwork is an independent overlay over the native
  // YouTube Music thumbnail. YT Music can replace/rebuild thumbnail nodes at
  // runtime, so the overlay is kept in a small reconciliation loop instead of
  // being permanently tied to one DOM node.
  let activeAppleArtwork = null;
  let appleOverlayObserver = null;
  let appleStateObserver = null;
  let appleRadiusTimer = null;
  let appleOverlaySyncTimer = null;
  let appleOverlaySyncing = false;

  const APPLE_MAIN_IMG_SELECTOR =
    'ytmusic-player #song-image img, ' +
    'ytmusic-player .ytmusic-player-thumbnail img, ' +
    '#song-image img, ytmusic-thumbnail.ytmusic-player img';
  const APPLE_BAR_IMG_SELECTOR =
    'ytmusic-player-bar .image-wrapper img, ' +
    'ytmusic-player-bar ytmusic-thumbnail img, ' +
    'ytmusic-player-bar .thumbnail img';

  function getAppleTargetImages() {
    return {
      main: (isMainPlayerPageActive() || isFullscreenPlayerView()) ? document.querySelector(APPLE_MAIN_IMG_SELECTOR) : null,
      bar: document.querySelector(APPLE_BAR_IMG_SELECTOR),
    };
  }

  function removeAppleOverlay(el) {
    if (!el) return;
    try { el.__viviHls?.destroy(); } catch (_) {}
    el.__viviHls = null;
    try { el.pause?.(); } catch (_) {}
    const parent = el.parentElement;
    el.remove();
    if (parent?.dataset.viviApplePositionSet === '1' &&
        !parent.querySelector('.vivi-canvas-media[data-vivi-apple-overlay="1"]')) {
      parent.style.removeProperty('position');
      delete parent.dataset.viviApplePositionSet;
    }
    if (parent?.dataset.viviAppleOverflowSet === '1' &&
        !parent.querySelector('.vivi-canvas-media[data-vivi-apple-overlay="1"]')) {
      parent.style.removeProperty('overflow');
      delete parent.dataset.viviAppleOverflowSet;
    }
  }

  function clearAppleOverlays() {
    document.querySelectorAll('.vivi-canvas-media[data-vivi-apple-overlay="1"]').forEach(removeAppleOverlay);
  }

  function ensureAppleOverlayOnImage(imgEl, source) {
    if (!imgEl?.isConnected || !source?.videoUrl && !source?.imageUrl) return null;
    const parent = imgEl.parentElement;
    if (!parent) return null;

    let overlay = [...parent.children].find(el =>
      el.classList?.contains('vivi-canvas-media') &&
      el.dataset?.viviAppleOverlay === '1'
    );

    const desiredUrl = source.videoUrl || source.imageUrl || '';
    const isValidFallback = overlay?.dataset.viviAppleFallback === '1' &&
      source.videoUrl && overlay.dataset.viviAppleOriginalUrl === source.videoUrl;
    if (overlay && !isValidFallback && overlay.dataset.viviAppleSourceUrl !== desiredUrl) {
      removeAppleOverlay(overlay);
      overlay = null;
    }

    if (!overlay) {
      const computed = getComputedStyle(parent);
      if (computed.position === 'static') {
        parent.style.setProperty('position', 'relative');
        parent.dataset.viviApplePositionSet = '1';
      }
      // The overlay intentionally overshoots its box by 1px on each edge (see
      // canvas.css) to avoid a subpixel seam. That only works if this parent
      // actually clips it — native YT Music thumbnail wrappers are usually
      // already overflow:hidden with a rounded corner, but assert it here
      // too rather than assume, or the overshoot would show as a stray
      // sliver of video poking past the intended thumbnail edge instead of
      // fixing anything.
      if (computed.overflow !== 'hidden') {
        parent.style.setProperty('overflow', 'hidden');
        parent.dataset.viviAppleOverflowSet = '1';
      }

      const thumbRadius = appleRadiusFor(imgEl);
      overlay = makeMediaEl(source, parent, { appleOverlay: true, radius: thumbRadius });
      if (!overlay) return null;
      applyAppleRadius(overlay, thumbRadius);
      overlay.dataset.viviAppleOverlay = '1';
      overlay.dataset.viviAppleSourceUrl = desiredUrl;
      overlay.dataset.viviAppleOriginalUrl = source.videoUrl || '';
      overlay.dataset.viviAppleSlot = imgEl.closest('ytmusic-player-bar') ? 'bar' : 'main';
      overlay.style.opacity = '0';
      overlay.style.objectFit = 'cover';
      overlay.style.objectPosition = 'center';
      overlay.style.zIndex = '10';
      overlay.style.pointerEvents = 'none';
      // Do not animate the Apple overlay. A live YT thumbnail is underneath and
      // animation/crossfade was causing the thumbnail to flash when YT rebuilt it.
      overlay.classList.remove('vivi-canvas-crossfade', 'vivi-canvas-fadeout');
      parent.appendChild(overlay);

      const reveal = () => {
        if (!overlay?.isConnected) return;
        overlay.style.opacity = '1';
      };
      if (overlay.tagName === 'VIDEO') {
        overlay.addEventListener('canplay', reveal, { once: true });
        overlay.addEventListener('loadeddata', reveal, { once: true });
        overlay.addEventListener('error', () => {
          if (activeAppleArtwork?.videoUrl === source.videoUrl && source.imageUrl) {
            const replacement = makeMediaEl(
              { videoUrl: null, imageUrl: source.imageUrl },
              parent,
              { appleOverlay: true }
            );
            if (replacement) {
              applyAppleRadius(replacement, appleRadiusFor(imgEl));
              replacement.dataset.viviAppleOverlay = '1';
              replacement.dataset.viviAppleFallback = '1';
              replacement.dataset.viviAppleSourceUrl = source.imageUrl;
              replacement.dataset.viviAppleOriginalUrl = source.videoUrl || '';
              replacement.dataset.viviAppleSlot = overlay.dataset.viviAppleSlot || 'main';
              replacement.style.opacity = '0';
              replacement.style.objectFit = 'cover';
              replacement.style.objectPosition = 'center';
              replacement.style.zIndex = '10';
              replacement.style.pointerEvents = 'none';
              replacement.addEventListener('load', () => replacement.style.opacity = '1', { once: true });
              overlay.replaceWith(replacement);
            } else {
              overlay.remove();
            }
          }
        }, { once: true });
        if (overlay.readyState >= 3) reveal();
      } else if (overlay.dataset.viviAppleAwaitsPlaying === '1') {
        // Apple HLS iframe: same fix as the main dedicated-player path — the
        // iframe document's own 'load' fires almost instantly, long before
        // the video inside has any decoded frames. Revealing on that (the
        // previous behavior here) is exactly why this overlay was showing
        // solid black immediately, with no timeout to recover if something
        // stalled. Wait for the real 'vivi-apple-playing' signal instead,
        // with a timeout as a safety net only.
        overlay.addEventListener('vivi-apple-playing', reveal, { once: true });
        setTimeout(() => { if (overlay.isConnected && overlay.style.opacity === '0') reveal(); }, 2500);
      } else {
        overlay.addEventListener('load', reveal, { once: true });
        if (overlay.complete) reveal();
      }
      // Attempt playback once the element exists; hidden/offscreen overlays still
      // retain the native muted autoplay behavior in Chromium.
      if (overlay.tagName === 'VIDEO') overlay.play().catch(() => {});
    }

    // YT Music may rewrite the native img's parent styles. Reassert only the
    // dimensions/stacking needed for this overlay without touching the img.
    applyAppleRadius(overlay, appleRadiusFor(imgEl));
    overlay.style.inset = '0';
    overlay.style.width = '100%';
    overlay.style.height = '100%';
    overlay.style.position = 'absolute';
    overlay.style.zIndex = '10';
    return overlay;
  }

  function syncAppleOverlaysNow() {
    if (appleOverlaySyncing || !activeAppleArtwork) return;
    appleOverlaySyncing = true;
    try {
      const { main, bar } = getAppleTargetImages();
      const wantedParents = new Set();
      if (main) wantedParents.add(main.parentElement);
      if (bar) wantedParents.add(bar.parentElement);

      if (main) ensureAppleOverlayOnImage(main, activeAppleArtwork);
      if (bar) ensureAppleOverlayOnImage(bar, activeAppleArtwork);

      document.querySelectorAll('.vivi-canvas-media[data-vivi-apple-overlay="1"]').forEach(el => {
        if (!wantedParents.has(el.parentElement)) removeAppleOverlay(el);
      });
    } finally {
      appleOverlaySyncing = false;
    }
  }

  function scheduleAppleOverlaySync() {
    if (appleOverlaySyncTimer || !activeAppleArtwork) return;
    appleOverlaySyncTimer = setTimeout(() => {
      appleOverlaySyncTimer = null;
      requestAnimationFrame(syncAppleOverlaysNow);
    }, 30);
  }

  function startAppleOverlayObserver() {
    if (appleOverlayObserver) return;
    appleOverlayObserver = new MutationObserver(() => scheduleAppleOverlaySync());
    appleOverlayObserver.observe(document.documentElement, {
      childList: true,
      subtree: true
    });
    // The sync above only runs when DOM nodes are added/removed. Minimising or
    // re-opening the player mostly flips attributes, so watch those too and
    // re-check the corner radius while the layout settles.
    appleStateObserver = new MutationObserver(() => {
      [0, 250, 700, 1500].forEach((ms) => setTimeout(resyncAppleRadii, ms));
    });
    appleStateObserver.observe(document.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ['player-ui-state', 'player-page-open', 'player-page-ui-state', 'player-fullscreened']
    });
    appleRadiusTimer = setInterval(resyncAppleRadii, 800);
  }

  function stopAppleOverlayObserver() {
    appleOverlayObserver?.disconnect();
    appleOverlayObserver = null;
    appleStateObserver?.disconnect();
    appleStateObserver = null;
    if (appleRadiusTimer) clearInterval(appleRadiusTimer);
    appleRadiusTimer = null;
    if (appleOverlaySyncTimer) clearTimeout(appleOverlaySyncTimer);
    appleOverlaySyncTimer = null;
  }

  // Kept for the existing cleanup paths. It now clears only Apple overlays and
  // never moves or destroys the native YT Music image.
  function overlayOnImage(imgEl, source) {
    activeAppleArtwork = source ? { ...source } : null;
    if (activeAppleArtwork) {
      startAppleOverlayObserver();
      ensureAppleOverlayOnImage(imgEl, activeAppleArtwork);
      scheduleAppleOverlaySync();
    }
  }

  function cleanupLegacyArtworkSlots() {
    document.querySelectorAll(`.${SLOT_CLASS}`).forEach(wrapper => {
      // v14 wrapped the native img. Restore it before deleting the legacy wrapper.
      const nativeImg = wrapper.querySelector('img:not(.vivi-canvas-media)');
      if (nativeImg && wrapper.parentElement) wrapper.parentElement.insertBefore(nativeImg, wrapper);
      wrapper.remove();
    });
  }

  function restoreAppleOverlayParents() {
    activeAppleArtwork = null;
    stopAppleOverlayObserver();
    clearAppleOverlays();
    document.querySelectorAll('[data-vivi-apple-position-set="1"]').forEach(parent => {
      parent.style.removeProperty('position');
      delete parent.dataset.viviApplePositionSet;
    });
  }

  // Apple's motion-artwork assets are sometimes a segmented HLS manifest
  // (.m3u8) rather than a single progressive file. For those specifically,
  // playback is delegated to apple-canvas-player.html running in an
  // <iframe> at the extension's own chrome-extension:// origin — see the
  // long comment at the top of that file for why: a bare page with plain
  // `new Hls(); loadSource(); attachMedia();` (github.com/bharadwajpro/
  // m3u8-player's exact pattern) was confirmed to play this same CDN's
  // .m3u8 with zero special handling, so this reproduces that bare setup
  // instead of running hls.js inside music.youtube.com's own page context.
  // Non-Apple / non-HLS sources are unaffected and keep using a plain
  // <video> below.
  let appleCanvasFrameSeq = 0;
  const applePendingFrames = new Map(); // frameId -> { onError, onPlaying }

  window.addEventListener('message', (evt) => {
    const msg = evt.data;
    if (!msg || !msg.__viviAppleCanvas || !msg.id) return;
    const pending = applePendingFrames.get(msg.id);
    if (!pending) return;
    if (msg.type === 'error') {
      pending.onError();
      applePendingFrames.delete(msg.id);
    } else if (msg.type === 'playing') {
      // Fire the reveal callback the instant the video inside the iframe is
      // actually decoding frames — NOT when the iframe document merely
      // finishes loading (that happens almost immediately and was causing
      // the black box to be revealed before there was any real video data,
      // i.e. the "black flash then it starts playing" symptom).
      pending.onPlaying?.();
      applePendingFrames.delete(msg.id);
    }
  });

  function isAppleCdnHlsUrl(url) {
    if (!/\.m3u8(\?|$)/i.test(url)) return false;
    try {
      const host = new URL(url).hostname;
      return /(^|\.)apple\.com$|(^|\.)aaplimg\.com$|(^|\.)cdn-apple\.com$|(^|\.)mzstatic\.com$/i.test(host);
    } catch {
      return false;
    }
  }

  // Corner radius (px) the artwork is clipped to: the nearest ancestor with a
  // rounded corner. Firefox clips a cross-process <iframe> to a rounded box
  // without anti-aliasing (jagged corners), so the radius is handed to the
  // iframe page, which rounds its own <video> — that is ordinary, smoothly
  // anti-aliased content.
  function appleCornerRadius(el, fallback) {
    // What the eye sees is the LARGEST curve among the image itself and any
    // ancestor that really clips it (overflow != visible) — e.g. an 8px image
    // inside a 20px-rounded, overflow:hidden player shows a 20px corner.
    let best = 0, n = el, hops = 0;
    while (n && n !== document.documentElement && hops++ < 7) {
      const cs = getComputedStyle(n);
      const v = cs.borderTopLeftRadius || '';
      const r = v.endsWith('%') ? 0 : (parseFloat(v) || 0);
      const clips = n === el || cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
      if (clips && r > best) best = r;
      n = n.parentElement;
    }
    return best > 0 ? Math.min(best, 48) : fallback;
  }

  // The theme's own artwork radii (theme.css :root). These never change, unlike
  // the computed radius above, which can read 0 for a moment while YT Music is
  // still switching between the mini and full player.
  function appleThemeRadius(imgEl) {
    if (!document.documentElement.classList.contains('vivi-theme-on')) return 0;
    const bar = !!imgEl.closest('ytmusic-player-bar');
    const v = getComputedStyle(document.documentElement).getPropertyValue(bar ? '--radius-art' : '--radius-art-lg');
    return parseFloat(v) || (bar ? 8 : 20);
  }

  function appleRadiusFor(imgEl) {
    // "Full screen mode": the artwork is full-bleed against the screen edge, so
    // the overlay must not get the thumbnail's rounded corners (they would
    // show as dark wedges in the screen corners).
    if (document.documentElement.classList.contains('vivi-fs-mode') &&
        !imgEl.closest('ytmusic-player-bar') &&
        document.querySelector('ytmusic-player-page[player-fullscreened]:not([video-mode])')) {
      return 0;
    }
    return Math.max(appleCornerRadius(imgEl, 0), appleThemeRadius(imgEl));
  }

  // Re-check every overlay's radius. Called on a timer and after player-state
  // changes, because a radius read while the player is mid-transition (or
  // before YT Music has applied its classes) can be stale.
  function resyncAppleRadii() {
    document.querySelectorAll('.vivi-canvas-media[data-vivi-apple-overlay="1"]').forEach((el) => {
      const img = el.parentElement && el.parentElement.querySelector('img:not(.vivi-canvas-media)');
      if (img) applyAppleRadius(el, appleRadiusFor(img));
    });
  }

  // Give an Apple overlay the SAME rounded corners as the native thumbnail it
  // sits on. In Firefox the overlay's CSS `border-radius: inherit` picks up the
  // wrapper's radius (often 0 — YT Music rounds the <img> itself, not its
  // wrapper), so the artwork came out square. Copy the thumbnail's own radius
  // instead. +3px because the overlay overshoots its box by 1px on every side,
  // which would otherwise leave the corner arc ~1px outside the thumbnail's.
  // Rounded-rectangle alpha mask built from four corner gradients plus two
  // overlapping bars, so it scales with the element and needs no JS on resize.
  function appleCornerMask(R) {
    if (!(R > 0)) return 'none';
    const tile = `${R}px ${R}px`;
    const stops = `#000 ${R - 0.5}px, transparent ${R + 0.5}px`;
    const bar = `${R - 1}px`, cut = `${2 * R - 2}px`;
    return [
      `radial-gradient(circle at 100% 100%, ${stops}) 0 0 / ${tile} no-repeat`,
      `radial-gradient(circle at 0 100%, ${stops}) 100% 0 / ${tile} no-repeat`,
      `radial-gradient(circle at 100% 0, ${stops}) 0 100% / ${tile} no-repeat`,
      `radial-gradient(circle at 0 0, ${stops}) 100% 100% / ${tile} no-repeat`,
      `linear-gradient(#000, #000) 0 ${bar} / 100% calc(100% - ${cut}) no-repeat`,
      `linear-gradient(#000, #000) ${bar} 0 / calc(100% - ${cut}) 100% no-repeat`
    ].join(', ');
  }

  function applyAppleRadius(el, r) {
    r = Math.max(0, Math.round(r || 0));
    if (el.dataset.viviAppleRadius === String(r)) return;
    el.dataset.viviAppleRadius = String(r);
    if (el.tagName === 'IFRAME') {
      // Firefox clips an out-of-process <iframe> to a rounded box without
      // anti-aliasing (jagged) or not at all, and ignores rounding applied to
      // the <video> inside it. An alpha MASK is composited like any image, so
      // its edge is smooth. The iframe is 1px bigger than the thumbnail on every
      // side, so the arc is r+4: that keeps it just inside the thumbnail's own
      // corner instead of poking out of it.
      el.style.setProperty('border-radius', '0', 'important');
      el.style.setProperty('clip-path', 'none', 'important');
      const m = appleCornerMask(r > 0 ? r + 4 : 0);
      el.style.setProperty('-webkit-mask', m, 'important');
      el.style.setProperty('mask', m, 'important');
    } else {
      const px = (r > 0 ? r + 3 : 0) + 'px';
      el.style.setProperty('border-radius', px, 'important');
      el.style.setProperty('clip-path', r > 0 ? `inset(0 round ${px})` : 'none', 'important');
    }
    console.debug('[Vivi] Apple artwork corner radius →', r + 'px', el.dataset.viviAppleSlot || '');
    if (el.tagName === 'IFRAME') {
      const send = () => {
        try { el.contentWindow?.postMessage({ __viviAppleRadius: Number(el.dataset.viviAppleRadius) || 0 }, '*'); } catch (_) {}
      };
      send();
      el.addEventListener('load', send, { once: true });
    }
  }

  function makeAppleHlsIframe(url, className, fit, appleOverlay, onError, onPlaying, radius) {
    const frame = document.createElement('iframe');
    const id = `vivi-apple-${++appleCanvasFrameSeq}`;
    applePendingFrames.set(id, { onError, onPlaying });
    const r = Math.max(0, Math.round(radius || 0));
    const src = chrome.runtime.getURL(`src/apple-canvas-player.html?fit=${fit}&id=${encodeURIComponent(id)}&r=${r}#${encodeURIComponent(url)}`);
    frame.src = src;
    // Same colour scheme on the frame and its document keeps the frame's own
    // background genuinely transparent (a mismatch makes browsers paint it opaque).
    frame.style.colorScheme = 'light';
    frame.className = className;
    frame.setAttribute('frameborder', '0');
    frame.setAttribute('allow', 'autoplay');
    frame.style.border = 'none';
    frame.style.background = 'transparent';
    // Marks this element as "an iframe that reveals on a postMessage
    // 'playing' event", so createMainCanvasPlayer's reveal-scheduling knows
    // not to treat it like a plain <img> (which reveals on 'load' — wrong
    // signal for an iframe, since the iframe document loads almost
    // instantly, long before the video inside it has any frames decoded).
    frame.dataset.viviAppleAwaitsPlaying = '1';
    if (appleOverlay) frame.dataset.viviAppleOverlay = '1';
    frame.dataset.viviAppleFrameId = id;
    return frame;
  }

  function attachVideoSource(vid, url) {
    try { vid.__viviHls?.destroy(); } catch { /* no-op */ }
    vid.__viviHls = null;
    if (!url) return;

    const isHls = /\.m3u8(\?|$)/i.test(url);
    if (isHls && vid.canPlayType('application/vnd.apple.mpegurl')) {
      // Safari (and iOS WebKit-based browsers) play HLS natively — no
      // library needed, and in fact hls.js explicitly recommends deferring
      // to native support where it exists.
      vid.src = url;
      return;
    }
    if (isHls && window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({ enableWorker: true, maxBufferLength: 15 });
      // Fatal hls.js-level failures (bad manifest, network error mid-stream,
      // etc.) don't necessarily raise the native <video> 'error' event on
      // their own — funnel them into it so the existing "swap to static
      // image" fallback below fires the same way regardless of which layer
      // the failure happened at.
      hls.on(window.Hls.Events.ERROR, (_evt, data) => {
        if (data?.fatal) {
          // Logged so a future CDN-host surprise (Apple adding yet another
          // edge domain) shows up immediately in DevTools instead of just
          // silently falling back — check data.type/details/response.url
          // here first before assuming it's the same aaplimg.com/itunes.apple.com
          // permission gap this was written to fix.
          console.debug('[Vivi] Apple Canvas hls.js fatal error:', data.type, data.details, data.response?.url || url);
          vid.dispatchEvent(new Event('error'));
        }
      });
      hls.loadSource(url);
      hls.attachMedia(vid);
      vid.__viviHls = hls;
      return;
    }
    // Not HLS (a plain .mp4-style file), or hls.js isn't available/supported
    // for some reason — assigning it directly is exactly what already
    // worked for boidu.dev's resolved URLs.
    vid.src = url;
  }

  function makeMediaEl({ videoUrl, imageUrl, fallbackVideoUrl }, wrapper, options = {}) {
    const appleOverlay = options.appleOverlay === true;
    if (videoUrl && !imageOnlyMode) {
      const isMain = wrapper?.classList?.contains(MAIN_PLAYER_CLASS);
      const className = isMain ? 'vivi-canvas-player-media' : 'vivi-canvas-media';

      if (isAppleCdnHlsUrl(videoUrl)) {
        const fallbackToImage = () => {
          // Apple ships the clip in several renditions: try the other one first.
          if (fallbackVideoUrl && fallbackVideoUrl !== videoUrl) {
            const alt = makeMediaEl({ videoUrl: fallbackVideoUrl, imageUrl }, wrapper, options);
            if (alt) { alt.style.opacity = frame.style.opacity || '1'; frame.replaceWith(alt); return; }
          }
          if (imageUrl) {
            const img = makeMediaEl({ videoUrl: null, imageUrl }, wrapper, { appleOverlay });
            if (img) {
              img.style.opacity = frame.style.opacity || '1';
              frame.replaceWith(img);
            } else {
              frame.remove();
            }
          } else {
            frame.remove();
          }
        };
        // Main player uses 'cover' (not 'contain'): Apple's motion-artwork
        // source isn't guaranteed to be *exactly* 9:16, and our fixed-size
        // box's width/height are independently rounded to whole pixels
        // (see updateCanvasPlayerSize) — either alone is enough for
        // object-fit:contain to leave a thin unfilled sliver down one edge,
        // which read as a stray vertical "line" next to the frame border.
        // 'cover' guarantees the video fully fills the box with no gap,
        // at the cost of a negligible crop.
        const frame = makeAppleHlsIframe(videoUrl, className, 'cover', appleOverlay, fallbackToImage, () => {
          frame.dispatchEvent(new Event('vivi-apple-playing'));
        }, options.radius !== undefined ? options.radius : appleCornerRadius(wrapper, isMain ? 18 : 8));
        return frame;
      }

      const vid = document.createElement('video');
      if (document.hidden) vid.dataset.viviDeferredSrc = videoUrl;
      else attachVideoSource(vid, videoUrl);
      vid.autoplay = true;
      vid.loop = true;
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'auto';
      // No `crossorigin` here on purpose: this video is only ever displayed,
      // never sampled into a <canvas>/WebGL texture (Kawarp gets its own,
      // separate static imageUrl — see setBackgroundVar). A
      // crossorigin="anonymous" request is a *different* HTTP cache
      // partition than a plain one — so setting this forced a real network
      // re-fetch (and its slow TLS/range-request round trip) on every single
      // "cached" replay instead of reusing the browser's own disk cache,
      // which is what made Better Lyrics Shaders' identical video-src
      // approach feel instant while this felt like a 2-6s stall.
      vid.className = className;
      if (appleOverlay) vid.dataset.viviAppleOverlay = '1';
      // Only the dedicated Spotify Canvas should ever touch the global Canvas
      // sizing state. Apple Music artwork is a normal-thumbnail overlay and
      // must not toggle portrait/large page classes when its metadata arrives.
      if (isMain) {
        vid.addEventListener('loadedmetadata', () => {
          updateCanvasShapeClass(vid.videoWidth, vid.videoHeight);
        }, { once: true });
      }
      vid.addEventListener('canplay', () => {
        if (document.hidden) { vid.dataset.viviPausedForBackground = '1'; return; }
        vid.play().catch(() => {});
      }, { once: true });
      vid.addEventListener('error', () => {
        // Some Apple artwork URLs can expire or momentarily fail after playing.
        // Replace the media *in place* and preserve its overlay identity so the
        // fallback cannot leak onto the native thumbnail as an unmanaged image.
        try { vid.__viviHls?.destroy(); } catch (_) {}
        vid.__viviHls = null;
        if (imageUrl) {
          const img = makeMediaEl({ videoUrl: null, imageUrl }, wrapper, { appleOverlay });
          if (img) {
            img.style.opacity = vid.style.opacity || '1';
            vid.replaceWith(img);
          } else {
            vid.remove();
          }
        } else {
          vid.remove();
        }
      }, { once: true });
      return vid;
    }
    if (imageUrl) {
      const img = document.createElement('img');
      img.src = imageUrl;
      img.alt = '';
      img.className = wrapper?.classList?.contains(MAIN_PLAYER_CLASS)
        ? 'vivi-canvas-player-media'
        : 'vivi-canvas-media';
      img.setAttribute('aria-hidden', 'true');
      if (appleOverlay) img.dataset.viviAppleOverlay = '1';
      if (wrapper?.classList?.contains(MAIN_PLAYER_CLASS)) {
        img.addEventListener('load', () => {
          updateCanvasShapeClass(img.naturalWidth, img.naturalHeight);
        }, { once: true });
      }
      return img;
    }
    return null;
  }

  // Spotify Canvas is normally 9:16 portrait. We now use a dedicated player
  // element instead of resizing/wrapping YT Music's #song-image element.
  // That completely removes the host thumbnail's layout math from the Canvas.
  function updateCanvasShapeClass() {
    // Spotify Canvas is a portrait 9:16 asset. Never derive the player ratio
    // from the decoded media because the host page may return a poster/fallback
    // with a different ratio and that would reintroduce cropping.
    const ar = 9 / 16;
    document.documentElement.classList.add('vivi-canvas-portrait');
    document.documentElement.classList.remove('vivi-canvas-square');
    document.documentElement.style.setProperty('--vivi-canvas-ar', ar.toFixed(4));
    requestAnimationFrame(updateCanvasPlayerSize);
  }

  // Keep #song-media-window in the layout so it remains a reliable anchor for
  // the dedicated Canvas player. Only hide its visual artwork content.
  const NATIVE_ARTWORK_HIDE_SELECTORS = [
    'ytmusic-player #song-image',
    'ytmusic-player #song-image img',
    'ytmusic-player .ytmusic-player-thumbnail',
    'ytmusic-player ytmusic-thumbnail.ytmusic-player',
  ];

  function hideNativeArtwork() {
    const seen = new Set();
    const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
    if (mediaWindow) {
      if (!mediaWindow.dataset.viviCanvasWindowStyleSaved) {
        mediaWindow.dataset.viviCanvasWindowStyleSaved = '1';
        mediaWindow.dataset.viviCanvasWindowStyle = mediaWindow.getAttribute('style') || '';
      }
      // Preserve geometry for positioning, but make the native artwork surface invisible.
      mediaWindow.style.setProperty('background', 'transparent', 'important');
      mediaWindow.style.setProperty('background-image', 'none', 'important');
      mediaWindow.style.setProperty('overflow', 'visible', 'important');
    }
    for (const selector of NATIVE_ARTWORK_HIDE_SELECTORS) {
      document.querySelectorAll(selector).forEach(node => {
        if (seen.has(node)) return;
        seen.add(node);
        if (!node.dataset.viviNativeArtworkStyleSaved) {
          node.dataset.viviNativeArtworkStyleSaved = '1';
          node.dataset.viviNativeArtworkStyle = node.getAttribute('style') || '';
        }
        node.style.setProperty('display', 'none', 'important');
        node.style.setProperty('visibility', 'hidden', 'important');
        node.style.setProperty('opacity', '0', 'important');
        node.style.setProperty('pointer-events', 'none', 'important');
      });
    }
  }

  function restoreNativeArtwork() {
    const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
    if (mediaWindow?.dataset.viviCanvasWindowStyleSaved === '1') {
      const style = mediaWindow.dataset.viviCanvasWindowStyle || '';
      if (style) mediaWindow.setAttribute('style', style);
      else mediaWindow.removeAttribute('style');
      delete mediaWindow.dataset.viviCanvasWindowStyleSaved;
      delete mediaWindow.dataset.viviCanvasWindowStyle;
    }
    const seen = new Set();
    for (const selector of NATIVE_ARTWORK_HIDE_SELECTORS) {
      document.querySelectorAll(selector).forEach(node => {
        if (seen.has(node) || node.dataset.viviNativeArtworkStyleSaved !== '1') return;
        seen.add(node);
        const style = node.dataset.viviNativeArtworkStyle || '';
        if (style) node.setAttribute('style', style);
        else node.removeAttribute('style');
        delete node.dataset.viviNativeArtworkStyleSaved;
        delete node.dataset.viviNativeArtworkStyle;
      });
    }
  }

  // Defensive cleanup for track changes and source toggles. YouTube Music can
  // recreate its artwork nodes while a Canvas is active, which means a freshly
  // created node may not carry the data attributes we used to save its old style.
  // Only clear the exact hide signature that this extension applies, so native
  // YT Music layout styles are left untouched.
  function ensureNativeArtworkVisible() {
    restoreNativeArtwork();

    const candidates = new Set();
    for (const selector of NATIVE_ARTWORK_HIDE_SELECTORS) {
      document.querySelectorAll(selector).forEach(node => candidates.add(node));
    }

    for (const node of candidates) {
      const display = node.style.getPropertyValue('display');
      const visibility = node.style.getPropertyValue('visibility');
      const opacity = node.style.getPropertyValue('opacity');
      const pointerEvents = node.style.getPropertyValue('pointer-events');
      const looksExtensionHidden =
        display === 'none' &&
        visibility === 'hidden' &&
        opacity === '0' &&
        pointerEvents === 'none';

      if (looksExtensionHidden) {
        node.style.removeProperty('display');
        node.style.removeProperty('visibility');
        node.style.removeProperty('opacity');
        node.style.removeProperty('pointer-events');
      }
    }

    const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
    mediaWindow?.classList.remove('vivi-canvas-main-active');
    document.documentElement.classList.remove(
      'vivi-canvas-large', 'vivi-canvas-portrait', 'vivi-canvas-square'
    );
    document.documentElement.style.removeProperty('--vivi-canvas-ar');
  }

  function hideMainCanvasPlayer({ restoreArtwork = true } = {}) {
    document.querySelectorAll(`.${MAIN_PLAYER_CLASS}`).forEach(el => {
      el.style.visibility = 'hidden';
      el.style.opacity = '0';
      el.removeAttribute('data-vivi-visible');
      el.dataset.viviCanvasRouteHidden = '1';
    });
    if (restoreArtwork) restoreNativeArtwork();
    const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
    if (mediaWindow) mediaWindow.classList.remove('vivi-canvas-main-active');
    document.documentElement.classList.remove('vivi-canvas-large');
  }

  function showMainCanvasPlayer() {
    const player = document.querySelector(`.${MAIN_PLAYER_CLASS}`);
    // Never tie Canvas visibility to the native thumbnail's layout. The fixed
    // Canvas can be shown as soon as the full-player route is active and its
    // own media is ready.
    if (!player || !isMainPlayerPageActive() || document.hidden) return false;
    if (!isSongSurfaceConfirmed()) {
      player.style.visibility = 'hidden';
      player.style.opacity = '0';
      player.dataset.viviCanvasRouteHidden = '1';
      scheduleSongConfirmRetry();
      return false;
    }
    const media = player.querySelector('.vivi-canvas-player-media');
    const ready = !!media && (
      media.dataset.viviCanvasReady === '1' ||
      media.readyState >= 3 ||
      media.complete === true
    );
    // Never reveal the dedicated player before the new Canvas is actually ready.
    // A visible, media-less shell is the black rectangle seen during track changes.
    if (!ready) {
      player.style.visibility = 'hidden';
      player.style.opacity = '0';
      player.dataset.viviCanvasRouteHidden = '1';
      return false;
    }
    player.style.visibility = 'visible';
    player.style.opacity = '1';
    player.setAttribute('data-vivi-visible', '1');
    delete player.dataset.viviCanvasRouteHidden;
    const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
    if (mediaWindow) mediaWindow.classList.add('vivi-canvas-main-active');
    document.documentElement.classList.add('vivi-canvas-large', 'vivi-canvas-portrait');
    return true;
  }

  function removeMainCanvasPlayer() {
    document.querySelectorAll(`.${MAIN_PLAYER_CLASS}`).forEach(el => {
      el.querySelectorAll?.('video').forEach((v) => {
        try { v.__viviHls?.destroy(); } catch (_) {}
        v.__viviHls = null;
      });
      el.remove();
    });
    restoreNativeArtwork();
    const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
    if (mediaWindow) {
      mediaWindow.classList.remove('vivi-canvas-main-active');
      delete mediaWindow.dataset.viviCanvasAnchorLeft;
      delete mediaWindow.dataset.viviCanvasAnchorTop;
      delete mediaWindow.dataset.viviCanvasAnchorWidth;
      delete mediaWindow.dataset.viviCanvasAnchorHeight;
    }
    document.documentElement.classList.remove('vivi-canvas-portrait', 'vivi-canvas-square');
    document.documentElement.style.removeProperty('--vivi-canvas-ar');
  }

  function createMainCanvasPlayer({ videoUrl, imageUrl, token = canvasRenderToken, trackKey = currentTrackKey }) {
    const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
    const songImage = document.querySelector('ytmusic-player #song-image');
    // A hidden player may be created while the app is minimized so the Canvas
    // video can preload. It will be positioned and revealed when /watch opens.

    let player = document.querySelector(`.${MAIN_PLAYER_CLASS}`);
    if (!player) {
      player = document.createElement('div');
      player.className = MAIN_PLAYER_CLASS;
      player.setAttribute('aria-label', 'Canvas');
      document.body.appendChild(player);
    }

    // Keep the old native artwork visible until the new Canvas media is actually
    // ready. This removes the black/blank gap seen during track changes.
    player.style.visibility = 'hidden';
    player.style.opacity = '0';
    player.removeAttribute('data-vivi-visible');
    delete player.dataset.viviCanvasRouteHidden;

    if (mediaWindow) mediaWindow.classList.remove('vivi-canvas-main-active');
    restoreNativeArtwork();

    const oldMedia = player.querySelector('.vivi-canvas-player-media');
    const newMedia = makeMediaEl({ videoUrl, imageUrl }, player);
    if (!newMedia) return false;

    newMedia.style.opacity = '0';
    player.appendChild(newMedia);

    const reveal = () => {
      // Never allow a late media event from an older track to resurrect the
      // previous Canvas after the user has already changed songs.
      if (token !== canvasRenderToken || trackKey !== currentTrackKey || !player.isConnected) {
        newMedia.remove();
        return;
      }
      player.dataset.viviCanvasMediaReady = '1';
      newMedia.dataset.viviCanvasReady = '1';

      // While minimized, only preload the Canvas. When reopening, wait until
      // the mini -> full player transition has completely settled before
      // revealing or positioning it. This prevents the Canvas from following
      // the thumbnail as it grows and moves.
      if (!isMainPlayerPageActive()) return;

      const revealWhenStable = () => {
        if (token !== canvasRenderToken || trackKey !== currentTrackKey || !player.isConnected) {
          newMedia.remove();
          return;
        }
        // A background tab may have an unusable/collapsed native artwork window.
        // That must never block the independent Canvas player. Wait only for the
        // actual full-player route and the Canvas media itself.
        if (!isMainPlayerPageActive() || document.hidden) return;
        if (canvasExpandRevealPending) return;
        // Still unsure whether YT is showing a song or its black video surface:
        // keep the Canvas hidden; the retry re-runs the route sync, which reveals it.
        if (!isSongSurfaceConfirmed()) {
          scheduleSongConfirmRetry();
          return;
        }

        hideNativeArtwork();
        document.documentElement.classList.add('vivi-canvas-large', 'vivi-canvas-portrait');
        newMedia.style.opacity = '';
        newMedia.classList.add('vivi-canvas-player-crossfade');
        player.style.visibility = 'visible';
        player.style.opacity = '1';
        player.setAttribute('data-vivi-visible', '1');
        delete player.dataset.viviCanvasRouteHidden;

        // Set the fixed viewport position synchronously before the frame paints.
        updateCanvasPlayerSize();

        if (oldMedia && oldMedia !== newMedia) {
          oldMedia.classList.add('vivi-canvas-player-fadeout');
          setTimeout(() => oldMedia.remove(), 350);
        }
      };

      revealWhenStable();
    };

    if (newMedia.tagName === 'VIDEO') {
      newMedia.addEventListener('canplay', reveal, { once: true });
      newMedia.addEventListener('loadeddata', reveal, { once: true });
      if (newMedia.readyState >= 3) reveal();
      else setTimeout(() => { if (player.isConnected && newMedia.style.opacity === '0') reveal(); }, 1200);
    } else if (newMedia.dataset.viviAppleAwaitsPlaying === '1') {
      // Apple HLS iframe: the iframe document's own 'load' event fires
      // almost instantly (long before the video inside has any decoded
      // frames), so it must NOT be used as the reveal signal — that was the
      // cause of the black flash before playback actually started. Wait for
      // the real 'vivi-apple-playing' signal (dispatched once
      // apple-canvas-player.html posts back that the video is genuinely
      // playing), with a generous timeout as a safety net only.
      newMedia.addEventListener('vivi-apple-playing', reveal, { once: true });
      setTimeout(() => { if (player.isConnected && newMedia.style.opacity === '0') reveal(); }, 2500);
    } else {
      newMedia.addEventListener('load', reveal, { once: true });
      if (newMedia.complete) reveal();
      else setTimeout(() => { if (player.isConnected && newMedia.style.opacity === '0') reveal(); }, 900);
    }

    updateCanvasShapeClass();
    bindCanvasViewportUpdates();
    bindCanvasOverlayDimming();
    requestAnimationFrame(updateCanvasPlayerSize);
    return true;
  }

  function isFullPlayerLayoutStable() {
    // isMainPlayerPageActive() already confirms the /watch route AND the
    // player-page-open / player-page-ui-state / player-ui-state attributes
    // all agree the full player is genuinely open (not just minimized on
    // /watch). On top of that, during mini -> full navigation the attributes
    // can flip true before YT Music finishes moving the thumbnail into the
    // full artwork area, so also require the artwork slot to have actually
    // reached full size/position before treating the layout as stable.
    if (!isMainPlayerPageActive()) return false;

    const rect = document.querySelector('ytmusic-player #song-media-window')?.getBoundingClientRect();
    return !!rect && rect.width >= 160 && rect.height >= 160 &&
      rect.left > 80 && rect.left < window.innerWidth - 80 &&
      rect.top > 40 && rect.bottom < window.innerHeight;
  }

  // ── Keep native dialogs/dropdowns/search-suggestions above the Canvas ──
  // The Canvas video is a decorative overlay pinned at z-index:9999 (see
  // canvas.css) so it always sits above the normal page. But YouTube
  // Music's own dialogs ("Save to playlist", "Share", the account menu)
  // and the search-suggestions dropdown are painted at a lower z-index, so
  // without this they render visually *underneath* the Canvas box even
  // though pointer-events are already passed through to them. All of these
  // native panels share the same reflected "opened" boolean attribute, so a
  // single attribute observer is enough to catch every case.
  const BLOCKING_OVERLAY_SELECTOR = [
    'tp-yt-paper-dialog[opened]',
    'tp-yt-iron-dropdown[opened]',
    'ytmusic-search-box[opened]',
    'tp-yt-paper-menu-button[opened]',
  ].join(', ');

  let canvasOverlayObserver = null;
  let canvasOverlayCheckScheduled = false;

  function isBlockingOverlayOpen() {
    return !!document.querySelector(BLOCKING_OVERLAY_SELECTOR);
  }

  function syncCanvasOverlayDimming() {
    canvasOverlayCheckScheduled = false;
    const below = isBlockingOverlayOpen();
    document.querySelectorAll(`.${MAIN_PLAYER_CLASS}`).forEach(player => {
      player.classList.toggle('vivi-canvas-below-overlay', below);
    });
  }

  function scheduleCanvasOverlayCheck() {
    if (canvasOverlayCheckScheduled) return;
    canvasOverlayCheckScheduled = true;
    requestAnimationFrame(syncCanvasOverlayDimming);
  }

  function bindCanvasOverlayDimming() {
    if (canvasOverlayObserver) return;
    canvasOverlayObserver = new MutationObserver(scheduleCanvasOverlayCheck);
    canvasOverlayObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['opened'],
      subtree: true,
    });
    scheduleCanvasOverlayCheck();
  }

  function updateCanvasPlayerSize() {
    const player = document.querySelector(`.${MAIN_PLAYER_CLASS}`);
    // The Canvas is deliberately independent of YT Music's artwork geometry.
    // Do NOT wait for #song-media-window to be stable here: during background
    // playback YT Music may leave that element collapsed/stale, and blocking
    // this function leaves the fixed player with left/top unset (so it renders
    // partially off-screen until refresh). The only host state we need is that
    // the full player route is actually active.
    if (!player || !isMainPlayerPageActive() || document.hidden) return;

    // IMPORTANT: the dedicated Spotify Canvas player is intentionally NOT
    // positioned from #song-media-window / #song-image. YouTube Music can
    // rebuild or temporarily collapse those nodes while a background-tab
    // track change is happening. Using their rect as our anchor is what caused
    // the Canvas to jump to the side until a page refresh restored the layout.
    //
    // Instead, the Canvas has a stable desktop "artwork column" position that
    // is based only on the viewport. Track thumbnails may move/reflow however
    // they want; the Canvas does not follow them.
    const ar = 9 / 16;

    // Leave room for YT Music's top navigation and bottom player bar. These are
    // viewport-relative bounds, so a background-tab track update cannot poison
    // the Canvas position with stale thumbnail geometry.
    const safeTop = Math.max(84, Math.round(window.innerHeight * 0.085));
    const safeBottom = Math.min(
      window.innerHeight - 18,
      Math.max(safeTop + 260, window.innerHeight - 80)
    );
    const availableH = Math.max(260, safeBottom - safeTop);

    // Keep the Canvas large on desktop while giving narrower browser windows
    // enough room. Height is the primary limiter so the whole 9:16 frame stays
    // inside the player area.
    const maxW = Math.min(470, Math.max(240, window.innerWidth * 0.33));
    let h = Math.min(availableH, maxW / ar);
    // Round height to a whole pixel FIRST, then derive width from that
    // rounded height — not the other way around, and not independently.
    // Rounding w and h separately (the previous behavior) could leave the
    // box a fraction of a pixel off true 9:16, which combined with
    // object-fit:contain on the video inside was leaving a hairline unfilled
    // strip down one edge of the frame.
    h = Math.round(h);
    let w = Math.round(h * ar);

    // Stable horizontal pin: centered in YT Music's left artwork column, not
    // tied to whichever thumbnail node happens to exist for the current track.
    // The clamp prevents the Canvas from drifting too far right on ultrawide
    // monitors while remaining usable on smaller desktop windows.
    const centerX = Math.max(
      220,
      Math.min(window.innerWidth - w / 2 - 24, window.innerWidth * 0.28)
    );

    // Vertically center in the usable full-player region, with a small upward
    // bias matching YT Music's visual balance.
    const LIFT_PX = 24;
    let top = safeTop + Math.max(0, (availableH - h) / 2) - LIFT_PX;
    top = Math.max(safeTop, Math.min(top, safeBottom - h));

    player.style.width = `${Math.round(w)}px`;
    player.style.height = `${Math.round(h)}px`;
    player.style.aspectRatio = '9 / 16';
    player.style.left = `${Math.round(centerX)}px`;
    player.style.top = `${Math.round(top)}px`;
    player.style.setProperty('--vivi-player-width', `${Math.round(w)}px`);
    player.style.setProperty('--vivi-player-height', `${Math.round(h)}px`);
    player.style.setProperty('--vivi-player-ar', ar.toFixed(4));
  }

  let canvasViewportBound = false;
  function bindCanvasViewportUpdates() {
    if (canvasViewportBound) return;
    canvasViewportBound = true;
    const refresh = () => requestAnimationFrame(updateCanvasPlayerSize);
    window.addEventListener('resize', refresh, { passive: true });
    window.addEventListener('scroll', refresh, { passive: true });

    // When the tab/app is backgrounded, the browser throttles rendering and
    // YT Music's own layout can transiently report a collapsed or stale
    // #song-media-window rect. Nothing above ever re-fires in that case, so
    // the Canvas player was left sitting at whatever (possibly wrong)
    // position/size was last computed before backgrounding — only a full
    // page refresh reset it. Force a few staggered recomputes once the tab
    // becomes visible again so the geometry has time to settle back to its
    // real values.
    const refreshBurst = () => {
      [0, 60, 200, 500, 1000].forEach(delay => {
        setTimeout(() => requestAnimationFrame(updateCanvasPlayerSize), delay);
      });
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshBurst();
    });
    window.addEventListener('focus', refreshBurst, { passive: true });
    window.addEventListener('pageshow', refreshBurst, { passive: true });
  }

  function removeAllOverlays() {
    cleanupLegacyArtworkSlots();
    restoreAppleOverlayParents();
    document.querySelectorAll('.vivi-canvas-media').forEach(el => el.remove());
    removeMainCanvasPlayer();
    setCanvasActiveClass(false);
    document.documentElement.style.removeProperty('--vivi-canvas-ar');
  }

  function setCanvasActiveClass(active) {
    document.documentElement.classList.toggle('vivi-canvas-large', !!active);
    if (active) updateCanvasPlayerSize();
    if (!active) disablePlayerAutoHide();
  }

  // Kept for compatibility with the existing auto-hide behavior on the player bar.
  // The Canvas itself is no longer sized from the player-bar coordinates.
  let playerHideMouseHandler = null;
  function enablePlayerAutoHide() {
    if (playerHideMouseHandler) return;
    playerHideMouseHandler = (e) => {
      const nearBottom = window.innerHeight - e.clientY <= 90;
      document.documentElement.classList.toggle('vivi-player-peek', nearBottom);
    };
    window.addEventListener('mousemove', playerHideMouseHandler);
    document.documentElement.classList.add('vivi-player-autohide');
  }

  function disablePlayerAutoHide() {
    if (playerHideMouseHandler) {
      window.removeEventListener('mousemove', playerHideMouseHandler);
      playerHideMouseHandler = null;
    }
    document.documentElement.classList.remove('vivi-player-autohide', 'vivi-player-peek');
  }

  function swapOverlayMedia({ videoUrl, imageUrl }) {
    // Player-bar thumbnail overlay.
    document.querySelectorAll(`.${SLOT_CLASS}`).forEach(wrapper => {
      const oldMedia = wrapper.querySelector('.vivi-canvas-media');
      const newMedia = makeMediaEl({ videoUrl, imageUrl }, wrapper);
      if (!newMedia) { oldMedia?.remove(); return; }
      newMedia.style.opacity = '0';
      wrapper.appendChild(newMedia);
      const reveal = () => {
        newMedia.style.opacity = '';
        newMedia.classList.add('vivi-canvas-crossfade');
        if (oldMedia) { oldMedia.classList.add('vivi-canvas-fadeout'); setTimeout(() => oldMedia.remove(), 400); }
      };
      if (newMedia.tagName === 'VIDEO') { newMedia.addEventListener('canplay', reveal, { once: true }); setTimeout(reveal, 1000); }
      else if (newMedia.dataset.viviAppleAwaitsPlaying === '1') {
        newMedia.addEventListener('vivi-apple-playing', reveal, { once: true });
        setTimeout(reveal, 2500);
      }
      else { newMedia.addEventListener('load', reveal, { once: true }); setTimeout(reveal, 800); }
    });

  }

  function injectAppleArtwork({ videoUrl, imageUrl }, attempt = 0, token = canvasRenderToken, trackKey = currentTrackKey) {
    if (token !== canvasRenderToken || trackKey !== currentTrackKey) return;
    if (!appleCanvasEnabled || document.hidden || !(isMainPlayerPageActive() || isFullscreenPlayerView())) return;
    if (isRealMusicVideo()) return;

    setBackgroundVar(imageUrl);

    // No real motion-Canvas video for this track — only a static iTunes cover
    // fallback (or nothing). Don't overlay a static image over the native
    // thumbnail; leave YouTube Music's own artwork exactly as-is instead of
    // substituting a still photo that looks like it should be animated.
    // (setBackgroundVar above still runs — that's the separate ambient
    // background-tint feature, not the artwork overlay.)
    if (!videoUrl) {
      clearAppleOverlays();
      activeAppleArtwork = null;
      return;
    }

    // Apple artwork is never the dedicated Spotify 9:16 player. Keep the native
    // thumbnail intact and maintain a separate overlay above whichever thumbnail
    // node YT Music currently owns.
    cleanupLegacyArtworkSlots();
    removeMainCanvasPlayer();
    setCanvasActiveClass(false);

    const mainImg = document.querySelector(APPLE_MAIN_IMG_SELECTOR);
    const barImg = document.querySelector(APPLE_BAR_IMG_SELECTOR);
    if (!mainImg && !barImg) {
      if (attempt < 20) {
        setTimeout(() => injectAppleArtwork({ videoUrl, imageUrl }, attempt + 1, token, trackKey), 120);
      }
      return;
    }

    activeAppleArtwork = { videoUrl, imageUrl };
    startAppleOverlayObserver();
    if (mainImg) ensureAppleOverlayOnImage(mainImg, activeAppleArtwork);
    if (barImg) ensureAppleOverlayOnImage(barImg, activeAppleArtwork);
    scheduleAppleOverlaySync();
  }

  // Spotify Canvas uses the dedicated true-9:16 player. Apple Music-style
  // artwork must use the normal thumbnail overlay instead.
  function injectIntoPlayerThumbnails({ videoUrl, imageUrl }, attempt = 0, token = canvasRenderToken, trackKey = currentTrackKey) {
    if (token !== canvasRenderToken || trackKey !== currentTrackKey) return;
    if (!isMainPlayerPageActive()) return;
    setBackgroundVar(imageUrl);

    // Spotify Canvas uses a dedicated viewport-pinned player. Do not wait for,
    // measure, or depend on #song-media-window: YT Music can leave that native
    // artwork node collapsed/stale while a background tab changes tracks.
    document.querySelectorAll(`.${SLOT_CLASS}`).forEach(wrapper => wrapper.remove());
    document.querySelectorAll('.vivi-canvas-media').forEach(el => el.remove());

    const mainCreated = createMainCanvasPlayer({ videoUrl, imageUrl, token, trackKey });
    if (mainCreated) {
      document.querySelectorAll(`.${SLOT_CLASS}, .vivi-canvas-media`).forEach(el => el.remove());
      updateCanvasPlayerSize();
    }
    setCanvasActiveClass(false);
  }

  function fadeOutCurrentOverlay() {
    const minimized = !isMainPlayerPageActive();
    document.querySelectorAll('.vivi-canvas-media, .vivi-canvas-player-media').forEach(el => {
      el.classList.add(el.classList.contains('vivi-canvas-player-media')
        ? 'vivi-canvas-player-fadeout'
        : 'vivi-canvas-fadeout');
    });

    if (minimized) {
      // Keep the dedicated Canvas shell alive but hidden so the next track's
      // Canvas can preload during minimized playback. This removes the stale
      // visual immediately without forcing a re-fetch/rebuild on reopen.
      const player = document.querySelector(`.${MAIN_PLAYER_CLASS}`);
      player?.querySelectorAll('.vivi-canvas-player-media').forEach(el => el.remove());
      if (player) {
        player.style.visibility = 'hidden';
        player.style.opacity = '0';
        player.removeAttribute('data-vivi-visible');
        player.dataset.viviCanvasRouteHidden = '1';
        delete player.dataset.viviCanvasMediaReady;
      }
      restoreNativeArtwork();
      const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
      mediaWindow?.classList.remove('vivi-canvas-main-active');
    } else {
      removeMainCanvasPlayer();
    }

    cleanupLegacyArtworkSlots();
    restoreAppleOverlayParents();
    document.querySelectorAll('.vivi-canvas-media').forEach(el => el.remove());

    setBackgroundVar(null);
    setCanvasActiveClass(false);
    ensureNativeArtworkVisible();
  }

  function getVideoEl() {
    return document.querySelector('ytmusic-player video, video');
  }

  function getLikeButtonState() {
    const btn = document.querySelector(
      'ytmusic-like-button-renderer button[aria-label="Like"], ' +
      'ytmusic-like-button-renderer button[aria-pressed]'
    );
    if (!btn) return null;
    return btn.getAttribute('aria-pressed') === 'true';
  }

  function resetLastfmForNewTrack() {
    lastfmStartedAt = Math.floor(Date.now() / 1000);
    lastfmScrobbled = false;
    lastfmSentNowPlaying = false;
  }

  
  function resetListenbrainzForNewTrack() {
    listenbrainzScrobbled = false;
    listenbrainzSentNowPlaying = false;
  }

  function sendListenbrainzNowPlaying(track) {
    if (!listenbrainzSettings.listenbrainzEnabled || !listenbrainzSettings.listenbrainzSendNowPlaying) return;
    if (listenbrainzSentNowPlaying) return;
    listenbrainzSentNowPlaying = true;
    const video = getVideoEl();
    chrome.runtime.sendMessage({
      type: 'VIVI_LISTENBRAINZ_NOWPLAYING',
      track: { artist: track.artist, song: track.song, duration: video?.duration || undefined },
    }).catch(() => {});
  }

  function maybeScrobbleListenbrainz(track) {
    if (!listenbrainzSettings.listenbrainzEnabled || listenbrainzScrobbled) return;
    const video = getVideoEl();
    if (!video || !video.duration || Number.isNaN(video.duration)) return;

    const duration = video.duration;
    const elapsed = video.currentTime || 0;
    if (duration < (lastfmSettings.lastfmMinDurationSec || 30)) return;

    const percentThreshold = duration * ((lastfmSettings.lastfmDelayPercent || 50) / 100);
    const minutesThreshold = (lastfmSettings.lastfmDelayMinutes || 3) * 60;
    const threshold = Math.min(percentThreshold, minutesThreshold);

    if (elapsed >= threshold) {
      listenbrainzScrobbled = true;
      chrome.runtime.sendMessage({
        type: 'VIVI_LISTENBRAINZ_SCROBBLE',
        track: { artist: track.artist, song: track.song },
        timestamp: lastfmStartedAt,
      }).catch(() => {});
    }
  }

  function sendLastfmNowPlaying(track) {
    if (!lastfmSettings.lastfmEnabled || !lastfmSettings.lastfmSendNowPlaying) return;
    if (lastfmSentNowPlaying) return;
    lastfmSentNowPlaying = true;
    const video = getVideoEl();
    chrome.runtime.sendMessage({
      type: 'VIVI_LASTFM_NOWPLAYING',
      track: { artist: track.artist, song: track.song, duration: video?.duration || undefined },
    }).catch(() => {});
  }

  function maybeScrobble(track) {
    if (!lastfmSettings.lastfmEnabled || lastfmScrobbled) return;
    const video = getVideoEl();
    if (!video || !video.duration || Number.isNaN(video.duration)) return;

    const duration = video.duration;
    const elapsed = video.currentTime || 0;
    if (duration < lastfmSettings.lastfmMinDurationSec) return; // too short to count

    const percentThreshold = duration * (lastfmSettings.lastfmDelayPercent / 100);
    const minutesThreshold = lastfmSettings.lastfmDelayMinutes * 60;
    const threshold = Math.min(percentThreshold, minutesThreshold);

    if (elapsed >= threshold) {
      lastfmScrobbled = true;
      chrome.runtime.sendMessage({
        type: 'VIVI_LASTFM_SCROBBLE',
        track: { artist: track.artist, song: track.song },
        timestamp: lastfmStartedAt,
      }).catch(() => {});
    }
  }

  function watchLikeButton(track) {
    lastfmLikeObserver?.disconnect();
    if (!lastfmSettings.lastfmEnabled || !lastfmSettings.lastfmSendLikes) return;

    let lastState = getLikeButtonState();
    const target = document.querySelector('ytmusic-like-button-renderer');
    if (!target) return;

    lastfmLikeObserver = new MutationObserver(() => {
      const state = getLikeButtonState();
      if (state === null || state === lastState) return;
      lastState = state;
      chrome.runtime.sendMessage({
        type: 'VIVI_LASTFM_LOVE',
        track: { artist: track.artist, song: track.song },
        loved: state,
      }).catch(() => {});
    });
    lastfmLikeObserver.observe(target, { attributes: true, subtree: true, attributeFilter: ['aria-pressed'] });
  }


  async function fetchSpotifyCanvas(track) {
    if (!spotifyCanvasEnabled) return null;
    const key = `${track.artist}—${track.song}`;
    if (spotifyCanvasRequestKey === key) return currentSpotifyCanvasUrl;
    spotifyCanvasRequestKey = key;
    const mv = await window.__viviVideoCanvas?.(track); // vivi+ hook: the song's music video first (src/plus/video-canvas.js)
    if (mv) return spotifyCanvasRequestKey === key ? (currentSpotifyCanvasUrl = mv) : null;
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'VIVI_SPOTIFY_CANVAS',
        track: { song: track.song, artist: track.artist, videoId: track.videoId }
      });
      if (spotifyCanvasRequestKey !== key) return null;
      if (!response?.ok) {
        warn('Spotify Canvas request failed:', response?.error || 'No Canvas returned');
        return null;
      }
      currentSpotifyCanvasUrl = response.videoUrl || null;
      return currentSpotifyCanvasUrl;
    } catch (e) {
      warn('Spotify Canvas:', e?.message || e);
      return null;
    }
  }

  // ── Spotify Canvas behind the lyrics ──
  const LYRICS_CANVAS_ID = 'vivi-lyrics-canvas';

  async function fetchLyricsCanvas(track, key) {
    try {
      const mv = await window.__viviVideoCanvas?.(track); // vivi+ hook: the song's music video first
      if (mv) { if (key === currentTrackKey && canvasPlacement !== 'cover') setLyricsCanvas(mv); return; }
      const r = await chrome.runtime.sendMessage({
        type: 'VIVI_SPOTIFY_CANVAS',
        track: { song: track.song, artist: track.artist, videoId: track.videoId },
      });
      if (key !== currentTrackKey || canvasPlacement === 'cover') return;
      if (!r?.ok) { log('No Spotify Canvas for the lyrics background:', r?.error || 'none'); return; }
      setLyricsCanvas(r.videoUrl);
    } catch (e) {
      warn('Spotify Canvas (lyrics background):', e?.message || e);
    }
  }

  function setLyricsCanvas(url) {
    lyricsCanvasUrl = url || null;
    if (!lyricsCanvasUrl) {
      const old = document.getElementById(LYRICS_CANVAS_ID);
      if (old) {
        try { old.pause(); old.removeAttribute('src'); old.load(); } catch (_) {}
        old.remove();
      }
      document.documentElement.classList.remove('vivi-lyrics-canvas-visible');
      return;
    }
    placeLyricsCanvas();
  }

  // YT Music re-renders the side panel freely, so the video is (re)attached
  // and shown only while the full player's Lyrics tab is open.
  function placeLyricsCanvas() {
    if (!lyricsCanvasUrl) return;
    const host = document.querySelector('ytmusic-player-page #side-panel');
    let vid = document.getElementById(LYRICS_CANVAS_ID);
    if (host && (!vid || vid.parentElement !== host)) {
      if (!vid) {
        vid = document.createElement('video');
        vid.id = LYRICS_CANVAS_ID;
        vid.className = 'vivi-lyrics-canvas-media';
        vid.muted = true;
        vid.loop = true;
        vid.playsInline = true;
        vid.autoplay = true;
        vid.setAttribute('aria-hidden', 'true');
      }
      host.insertBefore(vid, host.firstChild);
    }
    if (!vid) return;
    if (vid.dataset.src !== lyricsCanvasUrl) {
      vid.dataset.src = lyricsCanvasUrl;
      vid.src = lyricsCanvasUrl;
    }
    const lyricsPanel = document.getElementById('vivi-lyrics-panel');
    const show = isMainPlayerPageActive() && (canvasPlacement === 'side'
      ? vid.parentElement?.offsetParent !== null
      : !!lyricsPanel && lyricsPanel.offsetParent !== null);
    document.documentElement.classList.toggle('vivi-lyrics-canvas-visible', show);
    // Plays only while it is visible and the song plays; pauses with the song.
    const shouldPlay = show && !document.hidden && getVideoEl()?.paused === false;
    if (shouldPlay && vid.paused) vid.play().catch(() => {});
    else if (!shouldPlay && !vid.paused) vid.pause();
  }
  setInterval(placeLyricsCanvas, 500);

  // Blur of the lyric lines around the active one (off / low / normal) and of
  // the Canvas behind the panel (px). Either may be undefined: keep the old.
  const LINE_BLUR = { off: 0, low: 0.4, normal: 1 };
  function applyBlurSettings(lineBlur, canvasBlurPx) {
    const root = document.documentElement.style;
    if (lineBlur in LINE_BLUR) root.setProperty('--vivi-line-blur', String(LINE_BLUR[lineBlur]));
    const px = Number(canvasBlurPx);
    if (canvasBlurPx != null && Number.isFinite(px)) root.setProperty('--vivi-canvas-blur', Math.max(0, Math.min(30, px)) + 'px');
  }

  // The dedicated Canvas player belongs only to the full player/watch page.
  // When YouTube Music is minimized or navigated back to Home, the global player
  // bar remains mounted, but the main player canvas must disappear completely.
  // In YouTube Music's fullscreen the player reports player-ui-state=FULLSCREEN,
  // which isMainPlayerPageActive() does not treat as "full player", so the
  // Apple Music artwork overlay used to be dropped on entering fullscreen.
  function isFullscreenPlayerView() {
    const path = window.location.pathname || '';
    if (path !== '/watch' && !path.startsWith('/watch/')) return false;
    return !!document.querySelector('ytmusic-player-page[player-fullscreened]');
  }

  function isMainPlayerPageActive() {
    const path = window.location.pathname || '';
    if (path !== '/watch' && !path.startsWith('/watch/')) return false;
    { const c = window.__viviLayoutCompat?.playerPageActive(); if (c !== undefined) return c; }

    // The /watch route stays active even after the player is minimized to
    // the mini-player bar (YT Music doesn't navigate away on minimize), so
    // the URL alone can't tell full-player-open apart from minimized.
    const appLayout = document.querySelector('ytmusic-app-layout[player-page-open], #layout[player-page-open]');
    const playerPage = document.querySelector('ytmusic-player-page[player-page-open]');
    if (!appLayout || !playerPage) return false;

    // `player-page-open` alone isn't enough either: YT Music keeps the player
    // page "open" (mounted/expanded) even after you collapse it to the mini
    // bar — it just flips `player-page-ui-state` away from FULL_PLAYER_VIEW
    // and `ytmusic-player`'s `player-ui-state` away from PLAYER_PAGE_OPEN/
    // FULL_PLAYER. Without checking these too, Kawarp/the Canvas kept
    // thinking the full player was showing while you were actually looking
    // at Home with the mini-player bar. Require both to confirm the full
    // player is genuinely the thing on screen.
    const pageState = playerPage.getAttribute('player-page-ui-state');
    if (pageState && pageState !== 'FULL_PLAYER_VIEW') return false;

    const playerState = document.querySelector('ytmusic-player')?.getAttribute('player-ui-state');
    if (playerState && !['PLAYER_PAGE_OPEN', 'FULL_PLAYER'].includes(playerState)) return false;

    return true;
  }

  // The Kawarp fluid background belongs only to the full player/watch page too —
  // it shouldn't bleed into Home/Explore/Library, which have their own shelves
  // and artwork the animated backdrop would otherwise compete with. This tracks
  // the user's actual toggle state separately so route changes can gate the
  // *effective* on/off state without losing what the person picked in settings.
  let kawarpUserEnabled = false; // off by default; the popup turns it on
  let eqUserEnabled = false;
  let discStyleEnabled = false;
  let discShineEnabled = true;
  let discArtworkResizeObserver = null;
  let discObservedArtwork = null;
  let discArmPlacementTimer = null;
  let playerTabIconsEnabled = true;
  let playerTabIconsObserver = null;
  let playerTabIconsContainer = null;

  const PLAYER_TAB_ICON_PATHS = {
    next: ['M4 6h2M9 6h11M4 12h2M9 12h11M4 18h2M9 18h11'],
    lyrics: ['M7 3.5h7l4 4v13H7z', 'M14 3.5v4h4M10 12h5M10 15.5h5'],
    comments: ['M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.6-3A7.5 7.5 0 1 1 20 11.5Z', 'M9 11.5h.01M12.5 11.5h.01M16 11.5h.01'],
    related: ['M5 4.5h10v12H5zM9 8.5h10v12H9z', 'M12 11.5h4M12 14.5h4'],
  };

  function playerTabIconKind(tab) {
    if (window.__viviTabs) return window.__viviTabs.kindOf(tab);
    const label = `${tab.getAttribute('aria-label') || ''} ${tab.querySelector('.tab-content')?.textContent || ''}`
      .toLowerCase().replace(/\s+/g, ' ').trim();
    if (label.includes('up next') || label.includes('queue')) return 'next';
    if (label.includes('lyric')) return 'lyrics';
    if (label.includes('comment')) return 'comments';
    if (label.includes('related')) return 'related';
    return null;
  }

  function createPlayerTabIcon(kind) {
    const wrapper = document.createElement('span');
    wrapper.className = 'vivi-player-tab-icon';
    wrapper.dataset.iconKind = kind;
    wrapper.setAttribute('aria-hidden', 'true');
    if (kind === 'lyrics') {
      const maskUrl = chrome.runtime.getURL('icons/apple-music-lyrics.png');
      wrapper.classList.add('vivi-player-tab-icon-image');
      wrapper.style.webkitMaskImage = `url("${maskUrl}")`;
      wrapper.style.maskImage = `url("${maskUrl}")`;
      return wrapper;
    }

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    PLAYER_TAB_ICON_PATHS[kind].forEach((d) => {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    });
    wrapper.appendChild(svg);
    return wrapper;
  }

  function decoratePlayerTabIcons() {
    const container = document.querySelector('ytmusic-player-page #tabsContainer');
    if (container !== playerTabIconsContainer) {
      playerTabIconsObserver?.disconnect();
      playerTabIconsObserver = null;
      playerTabIconsContainer = container;
      if (container && playerTabIconsEnabled) {
        playerTabIconsObserver = new MutationObserver(() => decoratePlayerTabIcons());
        // characterData: YT Music can fill a tab's label in place, after the
        // tab itself was added.
        playerTabIconsObserver.observe(container, { childList: true, subtree: true, characterData: true });
      }
    }
    if (!container || !playerTabIconsEnabled) return;
    container.querySelectorAll('tp-yt-paper-tab.ytmusic-player-page').forEach((tab) => {
      const tabContent = tab.querySelector('.tab-content');
      const kind = playerTabIconKind(tab);
      if (!tabContent || !kind || tab.dataset.viviPlayerTabIcon === kind) return;
      tab.querySelector('.vivi-player-tab-icon')?.remove();
      tabContent.appendChild(createPlayerTabIcon(kind));
      tab.dataset.viviPlayerTabIcon = kind;
    });
  }

  // Seen in Firefox (a song started from a library playlist): YT Music's tab
  // strip keeps its 4 tabs in data, but the repeater that draws them has drawn
  // none, so the row above "Playing from" is empty until a page refresh.
  // Asking that repeater to render again brings the tabs back. Its data and
  // render() live in the page's JS world (wrappedJSObject in Firefox); where
  // the content script can't reach them, this does nothing.
  function repairEmptyPlayerTabs() {
    if (document.hidden) return;
    const content = document.querySelector('ytmusic-player-page .tab-header-container #tabsContent');
    const repeat = content?.querySelector(':scope > dom-repeat');
    if (!repeat || content.querySelector('tp-yt-paper-tab')) return;
    try {
      const raw = repeat.wrappedJSObject || repeat;
      if (!(raw.items?.length > 0) || typeof raw.render !== 'function') return;
      raw.render();
      log('player tabs were empty; redrew', content.querySelectorAll('tp-yt-paper-tab').length, 'tabs');
    } catch (_) { /* page objects unavailable */ }
  }
  setInterval(repairEmptyPlayerTabs, 1000);

  // Language localization toggled (or the tab strip is otherwise re-read):
  // drop existing decorations and re-evaluate every tab with the new rules.
  document.addEventListener('vivi-localization-changed', () => {
    document.querySelectorAll('.vivi-player-tab-icon').forEach((icon) => icon.remove());
    document.querySelectorAll('[data-vivi-player-tab-icon]').forEach((tab) => delete tab.dataset.viviPlayerTabIcon);
    if (playerTabIconsEnabled) decoratePlayerTabIcons();
  });

  function applyPillPlayer(enabled) {
    document.documentElement.classList.toggle('vivi-pill-player', enabled !== false);
  }

  // "Full screen mode" (Appearance): reCover-style fullscreen layout, see
  // fullscreen-mode.css / fullscreen-mode.js. Off by default.
  function applyFullscreenMode(enabled) {
    window.__viviFullscreenMode?.set(enabled === true);
  }

  // "Auto-hide player bar" (Appearance): fades the bar out in fullscreen and
  // shows it when hovering the bottom edge. On by default.
  function applyFullscreenAutoHide(enabled) {
    window.__viviFullscreenMode?.setAutoHide(enabled !== false);
  }

  function applyPlayerTabIcons(enabled) {
    playerTabIconsEnabled = enabled !== false;
    document.documentElement.classList.toggle('vivi-player-tab-icons', playerTabIconsEnabled);
    if (playerTabIconsEnabled) {
      decoratePlayerTabIcons();
      return;
    }
    playerTabIconsObserver?.disconnect();
    playerTabIconsObserver = null;
    playerTabIconsContainer = null;
    document.querySelectorAll('.vivi-player-tab-icon').forEach((icon) => icon.remove());
    document.querySelectorAll('[data-vivi-player-tab-icon]').forEach((tab) => delete tab.dataset.viviPlayerTabIcon);
  }

  const DISC_BACKING_STYLE_PROPERTIES = [
    'background', 'background-image', 'box-shadow', 'border', 'border-radius', 'outline'
  ];

  function clearDiscBacking(artwork) {
    if (!artwork) return;
    const mediaWindow = artwork.closest('#song-media-window');
    let node = artwork;
    let hops = 0;
    while (node && hops++ < 6) {
      if (!node.dataset.viviDiscOriginalStyles) {
        const original = {};
        DISC_BACKING_STYLE_PROPERTIES.forEach((property) => {
          original[property] = {
            value: node.style.getPropertyValue(property),
            priority: node.style.getPropertyPriority(property),
          };
        });
        node.dataset.viviDiscOriginalStyles = JSON.stringify(original);
      }
      node.style.setProperty('background', 'transparent', 'important');
      node.style.setProperty('background-image', 'none', 'important');
      node.style.setProperty('box-shadow', 'none', 'important');
      node.style.setProperty('border', '0', 'important');
      node.style.setProperty('outline', 'none', 'important');
      if (node !== artwork) node.style.setProperty('border-radius', '0', 'important');
      if (node === mediaWindow || node === document.querySelector('ytmusic-player')) break;
      node = node.parentElement;
    }
  }

  function restoreDiscBacking() {
    document.querySelectorAll('[data-vivi-disc-original-styles]').forEach((node) => {
      let original = {};
      try { original = JSON.parse(node.dataset.viviDiscOriginalStyles || '{}'); } catch (_) {}
      DISC_BACKING_STYLE_PROPERTIES.forEach((property) => {
        const saved = original[property];
        if (saved?.value) node.style.setProperty(property, saved.value, saved.priority || '');
        else node.style.removeProperty(property);
      });
      delete node.dataset.viviDiscOriginalStyles;
    });
  }

  const DISC_ARM_SVG = `<svg class="vivi-arm-svg" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false"><defs><linearGradient id="viviArmTube" gradientUnits="userSpaceOnUse" x1="99" y1="0" x2="105" y2="0"><stop offset="0" stop-color="#6b6e7a"/><stop offset=".35" stop-color="#f4f5fa"/><stop offset=".6" stop-color="#b4b7c3"/><stop offset="1" stop-color="#3a3c47"/></linearGradient><radialGradient id="viviArmBase" cx=".38" cy=".32" r=".8"><stop offset="0" stop-color="#4a4c58"/><stop offset=".55" stop-color="#1b1c24"/><stop offset="1" stop-color="#08080c"/></radialGradient><radialGradient id="viviArmCap" cx=".35" cy=".3" r=".85"><stop offset="0" stop-color="#ffffff"/><stop offset=".45" stop-color="#b9bcc8"/><stop offset="1" stop-color="#4b4d59"/></radialGradient><linearGradient id="viviArmShell" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#14151c"/><stop offset=".45" stop-color="#4a4d5a"/><stop offset="1" stop-color="#101117"/></linearGradient><linearGradient id="viviArmWeight" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#15161d"/><stop offset=".4" stop-color="#5d606d"/><stop offset="1" stop-color="#14151b"/></linearGradient></defs><g transform="translate(102 94) scale(.78 -.78) translate(-102 -6)"><g class="vivi-arm-drift"><g class="vivi-arm-swing"><g transform="rotate(16.6 102 6)"><rect x="98.6" y="-14" width="6.8" height="17" rx="1.6" fill="url(#viviArmWeight)" stroke="#07070a" stroke-width=".4"/><rect x="98.6" y="-8" width="6.8" height=".7" fill="#000" opacity=".55"/><rect x="98.6" y="-5.5" width="6.8" height=".7" fill="#000" opacity=".55"/><path d="M102 6 L102 52 C102 63 97.5 68 94.5 73" fill="none" stroke="#07070a" stroke-opacity=".9" stroke-width="3.2" stroke-linecap="round"/><path d="M102 6 L102 52 C102 63 97.5 68 94.5 73" fill="none" stroke="url(#viviArmTube)" stroke-width="2.3" stroke-linecap="round"/><path d="M101.5 8 L101.5 51" fill="none" stroke="#fff" stroke-opacity=".55" stroke-width=".4" stroke-linecap="round"/><g transform="translate(94.5 73) rotate(27)"><rect x="-3.6" y="-2" width="7.2" height="9" rx="1.4" fill="url(#viviArmShell)" stroke="#05050a" stroke-width=".5"/><rect x="2.6" y="-1" width="4.6" height="1.5" rx=".7" fill="#b7bac6" stroke="#05050a" stroke-width=".3"/><rect x="-2.6" y="6.2" width="5.2" height="5.6" rx=".9" fill="#1a1b22" stroke="#05050a" stroke-width=".4"/><rect x="-2.1" y="6.9" width="4.2" height="1.1" rx=".5" fill="var(--vivi-arm-accent,#c88cff)"/><rect x="-1.5" y="8.6" width="3" height="2.4" rx=".5" fill="#c98a56"/></g></g><circle cx="102" cy="6" r="8.2" fill="#000" opacity=".35"/><circle cx="102" cy="6" r="7" fill="url(#viviArmBase)" stroke="#2c2d37" stroke-width=".5"/><circle cx="102" cy="6" r="5" fill="none" stroke="#8d909c" stroke-opacity=".5" stroke-width=".4"/><circle cx="102" cy="6" r="3.3" fill="url(#viviArmCap)" stroke="#16171d" stroke-width=".4"/><circle cx="102" cy="6" r="1.1" fill="#202129"/></g></g></g></svg>`;

  function cancelDiscArmPlacement() {
    if (discArmPlacementTimer) clearTimeout(discArmPlacementTimer);
    discArmPlacementTimer = null;
    stopDiscArmTracking();
    discArmLastBox = '';
    const root = document.documentElement;
    root.classList.remove('vivi-disc-arm-ready');
    root.classList.remove('vivi-disc-revealed');
  }

  let discArmLastBox = '';
  let discArmRaf = 0;

  function placeDiscArm(arm, bounds) {
    // The arm's SVG uses a 100-unit box equal to the disc size, so it only
    // needs to be laid over the artwork square.
    const box = `${bounds.left.toFixed(1)}|${bounds.top.toFixed(1)}|${bounds.width.toFixed(1)}`;
    if (box === discArmLastBox && arm.style.width) return;
    discArmLastBox = box;
    arm.style.left = `${bounds.left}px`;
    arm.style.top = `${bounds.top}px`;
    arm.style.width = `${bounds.width}px`;
    arm.style.height = `${bounds.width}px`;
  }

  // Keep the arm just underneath YouTube Music's top bar so the search
  // suggestions dropdown (and menus) draw over it instead of under it.
  function syncDiscArmLayer(arm) {
    let z = NaN;
    try {
      const nav = document.querySelector('ytmusic-nav-bar');
      if (nav) z = parseInt(getComputedStyle(nav).zIndex, 10);
    } catch (_) {}
    if (Number.isFinite(z) && z > 1) {
      arm.style.zIndex = String(z - 1);
      delete arm.dataset.viviLayerFallback;
    } else {
      // Couldn't read the top bar's layer: use a moderate layer and let CSS
      // hide the arm while the search box is active.
      arm.style.zIndex = '50';
      arm.dataset.viviLayerFallback = '1';
    }
  }

  // Follow the artwork every frame while the disc is shown. The layout can move
  // the artwork without resizing it (e.g. opening/closing the side menu), which
  // ResizeObserver never reports, so the arm used to trail behind the disc.
  function startDiscArmTracking() {
    if (discArmRaf) return;
    const tick = () => {
      discArmRaf = 0;
      const root = document.documentElement;
      if (!discStyleEnabled || document.hidden || !root.classList.contains('vivi-disc-revealed')) return;
      const art = document.querySelector('ytmusic-player #song-image');
      const arm = document.querySelector('.vivi-disc-tonearm');
      if (art && arm) {
        const b = art.getBoundingClientRect();
        if (b.width >= 260 && b.height >= 260) placeDiscArm(arm, b);
      }
      discArmRaf = requestAnimationFrame(tick);
    };
    discArmRaf = requestAnimationFrame(tick);
  }

  function stopDiscArmTracking() {
    if (discArmRaf) cancelAnimationFrame(discArmRaf);
    discArmRaf = 0;
  }

  // The disc and the tonearm are revealed together, only once YouTube Music's
  // expand animation has stopped moving the artwork. Until then the artwork is
  // kept invisible, so going mini -> full no longer shows a bare CD first and
  // then pops the arm in.
  function scheduleDiscArmPlacement(artwork, arm, bounds) {
    const root = document.documentElement;
    if (root.classList.contains('vivi-disc-revealed')) {
      placeDiscArm(arm, bounds);
      startDiscArmTracking();
      return;
    }
    if (discArmPlacementTimer) clearTimeout(discArmPlacementTimer);
    discArmPlacementTimer = setTimeout(() => {
      discArmPlacementTimer = null;
      const latestArtwork = document.querySelector('ytmusic-player #song-image');
      const latestBounds = latestArtwork?.getBoundingClientRect();
      if (!discStyleEnabled || latestArtwork !== artwork ||
          !isMainPlayerPageActive() || !latestBounds || latestBounds.width < 260 || latestBounds.height < 260) {
        syncDiscTonearm();
        return;
      }
      if (Math.abs(latestBounds.left - bounds.left) > 1.5 ||
          Math.abs(latestBounds.top - bounds.top) > 1.5 ||
          Math.abs(latestBounds.width - bounds.width) > 1.5) {
        scheduleDiscArmPlacement(artwork, arm, latestBounds);
        return;
      }
      placeDiscArm(arm, latestBounds);
      syncDiscArmLayer(arm);
      root.classList.add('vivi-disc-revealed');
      startDiscArmTracking();
      // Let the disc start fading in first, then bring the arm in.
      requestAnimationFrame(() => root.classList.add('vivi-disc-arm-ready'));
    }, 260);
  }

  function syncDiscTonearm() {
    const artwork = document.querySelector('ytmusic-player #song-image');
    const bounds = artwork?.getBoundingClientRect();
    // Deliberately NOT gated on document.hidden: tearing the disc down while
    // the tab is in the background made the plain square thumbnail flash for a
    // moment when switching back. Hidden tabs keep the disc state as-is.
    const fullPlayer = !!bounds && bounds.width >= 260 && bounds.height >= 260 &&
      isMainPlayerPageActive();
    document.documentElement.classList.toggle(
      'vivi-disc-full-player',
      discStyleEnabled && fullPlayer
    );
    if (discObservedArtwork !== artwork) {
      discArtworkResizeObserver?.disconnect();
      discArtworkResizeObserver = null;
      discObservedArtwork = artwork;
      if (artwork && discStyleEnabled && typeof ResizeObserver === 'function') {
        discArtworkResizeObserver = new ResizeObserver(() => syncDiscTonearm());
        discArtworkResizeObserver.observe(artwork);
      }
    }
    if (discStyleEnabled && artwork && fullPlayer) clearDiscBacking(artwork);
    else restoreDiscBacking();

    let arm = document.querySelector('.vivi-disc-tonearm');
    if (!discStyleEnabled || !artwork || !fullPlayer) {
      cancelDiscArmPlacement();
      arm?.remove();
      return;
    }
    if (!arm) {
      arm = document.createElement('span');
      arm.className = 'vivi-disc-tonearm';
      arm.setAttribute('aria-hidden', 'true');
      arm.innerHTML = DISC_ARM_SVG;
      syncDiscArmLayer(arm);
      document.body.appendChild(arm);
    }
    scheduleDiscArmPlacement(artwork, arm, bounds);
  }

  function updateDiscPlaybackState() {
    const video = getVideoEl();
    const playing = !!video && !video.paused && !video.ended;
    document.documentElement.classList.toggle('vivi-disc-playing', playing);
    syncDiscTonearm();
    syncCanvasWithSong(playing);
  }

  // Canvas videos (Apple animated art, Spotify Canvas) and the lyrics dancer
  // pause with the song and resume with it. While the tab is hidden,
  // updateBackgroundTabMode owns their playback instead.
  let canvasSongPlaying = true;
  function syncCanvasWithSong(playing) {
    if (document.hidden) return;
    const changed = playing !== canvasSongPlaying;
    canvasSongPlaying = playing;
    document.querySelectorAll('.vivi-canvas-media, .vivi-canvas-player-media, .vivi-lyrics-dancer').forEach((media) => {
      if (media.tagName === 'IFRAME') {
        // Pause is re-sent while paused so a frame created meanwhile stops too.
        if (!playing || changed) {
          try { media.contentWindow?.postMessage({ __viviAppleCanvasControl: playing ? 'resume' : 'pause' }, '*'); } catch (_) {}
        }
        return;
      }
      if (!playing) {
        if (!media.paused && !media.dataset.viviDeferredSrc) {
          media.dataset.viviPausedForSong = '1';
          try { media.pause(); } catch (_) {}
        }
      } else if (media.dataset.viviPausedForSong === '1') {
        delete media.dataset.viviPausedForSong;
        media.play?.().catch(() => {});
      }
    });
  }
  // Catches Canvas media that appear while the song is already paused.
  setInterval(() => {
    const video = getVideoEl();
    if (video && video.paused && !document.hidden) syncCanvasWithSong(false);
  }, 1000);

  function applyDiscShine(enabled) {
    discShineEnabled = enabled !== false;
    document.documentElement.classList.toggle('vivi-disc-no-shine', !discShineEnabled);
  }

  function applyDiscStyle(enabled) {
    discStyleEnabled = enabled === true;
    document.documentElement.classList.toggle('vivi-disc-style', discStyleEnabled);
    if (!discStyleEnabled) {
      discArtworkResizeObserver?.disconnect();
      discArtworkResizeObserver = null;
      discObservedArtwork = null;
      cancelDiscArmPlacement();
      document.querySelectorAll('.vivi-disc-tonearm').forEach((arm) => arm.remove());
      restoreDiscBacking();
    }
    updateDiscPlaybackState();
  }

  function updateKawarpVisibility() {
    const active = isMainPlayerPageActive() && !document.hidden;
    window.__viviKawarp?.setEnabled(kawarpUserEnabled && !resourceSaver && active);
    // Reuses the same detection this function already does for Kawarp
    // (including the immediate MutationObserver added above) so the EQ
    // toggle button disappears the instant the player is minimized too,
    // instead of staying visible over Home/Explore/etc.
    window.__viviEqualizer?.setAllowed(eqUserEnabled && !resourceSaver);
    window.__viviEqualizer?.setVisible(eqUserEnabled && !resourceSaver && active);
  }

  function updateBackgroundTabMode() {
    const hidden = document.hidden;
    document.documentElement.classList.toggle('vivi-background-tab', hidden);
    document.querySelectorAll('.vivi-canvas-media, .vivi-canvas-player-media, .vivi-lyrics-dancer').forEach((media) => {
      if (media.tagName === 'IFRAME') {
        try { media.contentWindow?.postMessage({ __viviAppleCanvasControl: hidden ? 'pause' : 'resume' }, '*'); } catch (_) {}
        return;
      }
      if (hidden) {
        if (media.dataset.viviDeferredSrc) return;
        if (!media.paused) media.dataset.viviPausedForBackground = '1';
        try { media.pause?.(); } catch (_) {}
      } else {
        const deferredSrc = media.dataset.viviDeferredSrc;
        if (deferredSrc) {
          delete media.dataset.viviDeferredSrc;
          attachVideoSource(media, deferredSrc);
        } else if (media.dataset.viviPausedForBackground === '1') {
          delete media.dataset.viviPausedForBackground;
          media.play?.().catch(() => {});
        }
      }
    });
    updateDiscPlaybackState();
    updateKawarpVisibility();
    if (!hidden && deferredCanvasTrack && !discStyleEnabled) {
      const track = deferredCanvasTrack;
      deferredCanvasTrack = null;
      currentTrackKey = null;
      handleTrackChange(track);
    } else if (!hidden && !discStyleEnabled) {
      if (currentSpotifyCanvasUrl && !document.querySelector('.vivi-canvas-player-media')) {
        injectSpotifyCanvas(currentSpotifyCanvasUrl, 0, canvasRenderToken, currentTrackKey);
      } else if (appleCanvasEnabled && currentVideoUrl && !document.querySelector('.vivi-canvas-media[data-vivi-apple-overlay="1"]')) {
        injectAppleArtwork({ videoUrl: currentVideoUrl, imageUrl: currentImageUrl }, 0, canvasRenderToken, currentTrackKey);
      }
    }
    syncMainCanvasToRoute();
  }

  // Delay Canvas reveal by ~1s specifically when reopening the full player
  // from YouTube Music's mini-player. YT Music flips its FULL_PLAYER_VIEW
  // state before the main player DOM has visually finished expanding; revealing
  // the Canvas immediately can make it appear a frame/beat before the player.
  let canvasExpandRevealTimer = null;
  let canvasWasFullPlayerActive = false;
  let canvasExpandRevealPending = false;
  let canvasFullPlayerStateInitialized = false;

  function scheduleCanvasRevealAfterExpand() {
    canvasExpandRevealPending = true;
    if (canvasExpandRevealTimer) clearTimeout(canvasExpandRevealTimer);

    const player = document.querySelector(`.${MAIN_PLAYER_CLASS}`);
    if (player) {
      player.style.visibility = 'hidden';
      player.style.opacity = '0';
      player.removeAttribute('data-vivi-visible');
      player.dataset.viviCanvasRouteHidden = '1';
    }

    canvasExpandRevealTimer = setTimeout(() => {
      canvasExpandRevealTimer = null;
      canvasExpandRevealPending = false;
      if (!document.hidden && isMainPlayerPageActive()) {
        const current = document.querySelector(`.${MAIN_PLAYER_CLASS}`);
        const media = current?.querySelector('.vivi-canvas-player-media');
        const ready = !!media && (
          media.dataset.viviCanvasReady === '1' ||
          media.readyState >= 3 ||
          media.complete === true
        );
        if (ready && currentSpotifyCanvasUrl) {
          hideNativeArtwork();
          if (media) media.style.opacity = '';
          showMainCanvasPlayer();
          requestAnimationFrame(updateCanvasPlayerSize);
        }
      }
    }, 1000);
  }

  // Drives the CSS that hides Home/playlist pages under the full player.
  // YT Music leaves `player-page-open` set after you collapse the player or
  // navigate back to Home, which kept #content visibility:hidden (blank Home).
  // This flag is set whenever the full player is NOT really covering the page,
  // and theme.css then forces the page visible again.
  function syncPlayerClosedFlag() {
    try {
      const path = window.location.pathname || '';
      let covering = path === '/watch' || path.startsWith('/watch/');
      if (covering) {
        const pp = document.querySelector('ytmusic-player-page');
        const ps = pp && pp.getAttribute('player-page-ui-state');
        if (ps && ps !== 'FULL_PLAYER_VIEW' && ps !== 'TABS_VIEW') covering = false;
        const us = document.querySelector('ytmusic-player')?.getAttribute('player-ui-state');
        if (us && !['PLAYER_PAGE_OPEN', 'FULL_PLAYER'].includes(us)) covering = false;
      }
      const root = document.documentElement;
      if (covering) root.removeAttribute('vivi-player-closed');
      else root.setAttribute('vivi-player-closed', '');
    } catch { /* no-op */ }
  }

  function syncMainCanvasToRoute() {
    syncDiscTonearm();
    if (playerTabIconsEnabled) decoratePlayerTabIcons();
    syncPlayerClosedFlag();
    const player = document.querySelector(`.${MAIN_PLAYER_CLASS}`);
    const active = isMainPlayerPageActive();

    // Detect the exact mini -> full transition. Only this transition gets the
    // 1-second Canvas reveal delay; normal track changes stay immediate.
    if (canvasFullPlayerStateInitialized && active && !canvasWasFullPlayerActive && player && currentSpotifyCanvasUrl) {
      scheduleCanvasRevealAfterExpand();
    }
    canvasWasFullPlayerActive = active;
    canvasFullPlayerStateInitialized = true;

    updateKawarpVisibility();
    if (!active) {
      if (canvasExpandRevealTimer) {
        clearTimeout(canvasExpandRevealTimer);
        canvasExpandRevealTimer = null;
      }
      canvasExpandRevealPending = false;
      if (player) {
        // Keep the ready Canvas in memory but hide it while the mini-player/Home
        // route is active. This makes reopening the full player seamless and
        // avoids flashing the static thumbnail before the Canvas is restored.
        hideMainCanvasPlayer({ restoreArtwork: true });
        document.querySelectorAll(`.${SLOT_CLASS}`).forEach(wrapper => wrapper.remove());
        document.querySelectorAll('.vivi-canvas-media').forEach(el => el.remove());
      }
      setCanvasActiveClass(false);
      return;
    }

    if (player && currentSpotifyCanvasUrl) {
      if (isRealMusicVideo()) {
        hideMainCanvasPlayer({ restoreArtwork: true });
        removeMainCanvasPlayer();
        setBackgroundVar(null);
        return;
      }
      // The Canvas is a viewport-pinned overlay. Never gate it on the native
      // artwork window's geometry; that window is exactly what becomes stale or
      // collapsed when YT Music advances tracks in a background tab.
      if (document.hidden) {
        hideMainCanvasPlayer({ restoreArtwork: true });
        return;
      }
      const media = player.querySelector('.vivi-canvas-player-media');

      // During a mini -> full reopen, keep the Canvas hidden for the scheduled
      // 1-second settle period even when its media is already cached/ready.
      if (canvasExpandRevealPending) {
        hideMainCanvasPlayer({ restoreArtwork: true });
        return;
      }

      // Don't draw over YT Music's black video surface while it is still
      // working out whether this track is a song or a video (slow networks).
      if (!isSongSurfaceConfirmed()) {
        hideMainCanvasPlayer({ restoreArtwork: true });
        scheduleSongConfirmRetry();
        return;
      }

      const ready = !!media && (
        media.dataset.viviCanvasReady === '1' ||
        media.readyState >= 3 ||
        media.complete === true
      );

      // While the new Canvas is loading, keep the normal YT Music artwork visible.
      // Do not apply Canvas mode or expose the player shell yet. This prevents both
      // the black rectangle and the previous track's Canvas from flashing.
      if (!ready) {
        hideMainCanvasPlayer({ restoreArtwork: true });
        return;
      }

      if (media) media.style.opacity = '';
      if (!showMainCanvasPlayer()) return;
      hideNativeArtwork();
      requestAnimationFrame(updateCanvasPlayerSize);
    }
  }

  function injectSpotifyCanvas(url, attempt = 0, token = canvasRenderToken, trackKey = currentTrackKey) {
    if (!url || imageOnlyMode || document.hidden) return;
    if (token !== canvasRenderToken || trackKey !== currentTrackKey) return;
    if (isRealMusicVideo()) return;
    if (!isMainPlayerPageActive()) {
      // Preload the Canvas in a hidden player while minimized. It will be reused
      // instantly when the full player page is opened.
      createMainCanvasPlayer({ videoUrl: url, imageUrl: null, token, trackKey });
      return;
    }
    // Do not wait for YT Music's thumbnail DOM. The Spotify Canvas player is
    // an independent fixed overlay and can be created as soon as the full
    // player state says it is open.
    injectIntoPlayerThumbnails({ videoUrl: url, imageUrl: null }, 0, token, trackKey);
  }

  // Hard-stop the currently displayed Canvas before YouTube Music has finished
  // updating its internal track state. Track detection is intentionally asynchronous
  // (the title/DOM can lag behind a click), so relying only on handleTrackChange()
  // allows the old Canvas to flash for a frame or two. This pre-emptive guard runs
  // during the pointer/click capture phase and invalidates every pending Canvas job.
  let canvasPreemptGuardBound = false;
  let canvasRecoverTimer = null;

  function hardStopCanvasForTrackTransition() {
    canvasRenderToken++;
    spotifyCanvasRequestKey = null;
    currentSpotifyCanvasUrl = null;

    // Stop playback immediately, remove the old media, and hide the dedicated shell.
    document.querySelectorAll(`.${MAIN_PLAYER_CLASS}`).forEach(player => {
      player.querySelectorAll('.vivi-canvas-player-media').forEach(media => {
        try { media.pause?.(); } catch (_) {}
        try { media.removeAttribute('src'); media.load?.(); } catch (_) {}
        media.remove();
      });
      player.style.visibility = 'hidden';
      player.style.opacity = '0';
      player.removeAttribute('data-vivi-visible');
      player.dataset.viviCanvasRouteHidden = '1';
      delete player.dataset.viviCanvasMediaReady;
    });

    // Remove any Apple-style animated overlay too, but keep the real YT Music
    // artwork node in place so the new track has a clean handoff frame.
    cleanupLegacyArtworkSlots();
    restoreAppleOverlayParents();
    document.querySelectorAll('.vivi-canvas-media').forEach(media => {
      try { media.pause?.(); } catch (_) {}
      media.remove();
    });

    restoreNativeArtwork();
    const mediaWindow = document.querySelector('ytmusic-player #song-media-window');
    mediaWindow?.classList.remove('vivi-canvas-main-active');

    document.documentElement.classList.remove('vivi-canvas-large', 'vivi-canvas-portrait', 'vivi-canvas-square');
    document.documentElement.style.removeProperty('--vivi-canvas-ar');
    setBackgroundVar(null);
  }

  function isLikelyTrackActivation(target) {
    if (!(target instanceof Element)) return false;

    const path = typeof target.closest === 'function' ? target.closest : null;

    // Queue/list rows are reliable track-change targets when the user clicks
    // the row itself. Do NOT treat the row's action/overflow buttons as a
    // track activation: those buttons open the menu used for "Play next",
    // "Add to queue", "Save to playlist", etc. Hard-stopping the Canvas
    // on that pointerdown makes the currently playing Canvas disappear even
    // though playback never changed.
    if (path) {
      const queueRow = target.closest([
        'ytmusic-player-queue-item',
        'ytmusic-responsive-list-item-renderer',
        'ytmusic-two-row-item-renderer',
        'ytmusic-item-section-renderer .ytmusic-two-row-item-renderer',
        'ytmusic-shelf-renderer ytmusic-responsive-list-item-renderer',
        'ytmusic-playlist-shelf-renderer ytmusic-responsive-list-item-renderer'
      ].join(', '));
      if (queueRow) {
        const actionButton = target.closest('button, yt-icon-button, yt-button-shape, [role=\"button\"]');
        if (!actionButton) return true;

        // Navigation controls inside a row can still legitimately switch the
        // track (for example a dedicated play/skip control). Action/menu
        // buttons must be ignored because they do not change the current track.
        const label = `${actionButton.getAttribute('aria-label') || ''} ${actionButton.getAttribute('title') || ''}`.toLowerCase();
        if (/(play|next|previous|prev|skip)/.test(label) &&
            !/(more|menu|overflow|add to|play next|queue|playlist|save)/.test(label)) {
          return true;
        }
        return false;
      }
    }

    // Direct links to a watch page are also definitive track activations.
    const link = target.closest?.('a[href]');
    if (link) {
      const href = link.getAttribute('href') || '';
      if (/\/watch(?:[/?#]|$)/.test(href)) return true;
    }

    // Next/previous and queue-related player controls switch the track without
    // changing the page route first.
    const button = target.closest?.('button, tp-yt-paper-button, yt-icon-button, [role="button"]');
    if (button) {
      const label = `${button.getAttribute('aria-label') || ''} ${button.getAttribute('title') || ''}`.toLowerCase();
      if (/(next|previous|prev|skip|next song|previous song)/.test(label)) return true;
    }

    return false;
  }

  function bindCanvasTrackTransitionGuard() {
    if (canvasPreemptGuardBound) return;
    canvasPreemptGuardBound = true;

    const preempt = (event) => {
      if (!document.querySelector(`.${MAIN_PLAYER_CLASS}`)) return;
      // Only a primary (left) click / touch / pen tap can start a song. A
      // right-click opens YouTube Music's context menu ("Play next", "Add to
      // queue", ...) and changes nothing, so it must never tear the Canvas
      // down — that was making the Canvas vanish and never come back.
      if (typeof event.button === 'number' && event.button !== 0) return;
      const target = event.composedPath?.().find(node => node instanceof Element) || event.target;
      if (!isLikelyTrackActivation(target)) return;
      const keyAtStop = currentTrackKey;
      hardStopCanvasForTrackTransition();

      // Safety net: we hid the Canvas expecting a new song. If, a moment later,
      // the same song is still the current one (click didn't start anything,
      // replay of the same track, ...), bring its Canvas back.
      clearTimeout(canvasRecoverTimer);
      canvasRecoverTimer = setTimeout(() => {
        try {
          const t = getCurrentTrack();
          if (!t || currentTrackKey !== keyAtStop) return;          // song really changed
          if (`${t.artist}—${t.song}` !== keyAtStop) return;
          if (document.querySelector(`.${MAIN_PLAYER_CLASS}[data-vivi-visible]`)) return;
          log('Canvas was hidden but the song did not change — restoring it');
          handleTrackChange(t, { recover: true });
        } catch (e) { warn('Canvas recovery failed', e?.message); }
      }, 2500);
    };

    // pointerdown fires before the click/default navigation and is early enough
    // to guarantee that the previous Canvas disappears before the new song starts.
    document.addEventListener('pointerdown', preempt, true);
    document.addEventListener('mousedown', preempt, true);

    // YouTube Music also emits route-navigation events before the final track DOM
    // settles. Treat watch navigation as a second hard-stop signal.
    window.addEventListener('yt-navigate-start', () => {
      if (document.querySelector(`.${MAIN_PLAYER_CLASS}`)) hardStopCanvasForTrackTransition();
    }, true);
  }


  // ───────────────────────── Mouse Wheel Volume (from the third app) ─────────────────────────
  let wheelVolumeEnabled = true;
  const WHEEL_VOLUME_STEP = 0.05;

  function initWheelVolume() {
    window.addEventListener('wheel', (e) => {
      if (!wheelVolumeEnabled) return;
      const target = e.target;
      const playerBar = target?.closest?.('ytmusic-player-bar');
      const playerArt = target?.closest?.('#player, #song-image, ytmusic-player, .song-media-window');
      const volSlider = target?.closest?.('.volume-slider, #sliderBar');

      if (!playerBar && !playerArt && !volSlider) return;

      if (!playerBar && !volSlider && target?.closest?.('#queue, #contents, #lyrics, .ytmusic-player-page-lyrics')) {
        if (!e.altKey && !e.ctrlKey) return;
      }

      const video = document.querySelector('video');
      if (!video) return;

      e.preventDefault();
      const delta = e.deltaY;
      if (delta === 0) return;

      const curVol = video.volume;
      const next = curVol + (delta < 0 ? WHEEL_VOLUME_STEP : -WHEEL_VOLUME_STEP);
      const clamped = Math.round(Math.min(1, Math.max(0, next)) * 100) / 100;
      video.volume = clamped;

      window.postMessage({
        ch: 'vivi-xfade',
        dir: 'in',
        type: 'set-volume',
        volume: clamped,
      }, window.location.origin);
    }, { passive: false });
  }

  // ───────────────────────── Apple Artist Hero Art & Palette (from the third app) ─────────────────────────
  let appleArtistArtEnabled = true;
  let currentAppleArtistArt = null;
  const appleArtistArtCache = new Map();   // artist -> pending/finished lookup

  async function applyAppleArtistArtForTrack(track) {
    if (!appleArtistArtEnabled || !track?.artist) return;
    const cleanArtist = window.__viviLyrics?.cleanArtistForLyrics?.(track.artist) || track.artist;
    try {
      if (!appleArtistArtCache.has(cleanArtist)) {
        appleArtistArtCache.set(cleanArtist, chrome.runtime.sendMessage({ type: 'VIVI_APPLE_ARTIST_ART', artist: cleanArtist }).catch(() => null));
      }
      const res = await appleArtistArtCache.get(cleanArtist);
      if (!res?.ok || !res.art) return;
      currentAppleArtistArt = res.art;

      const root = document.documentElement;
      if (res.art.background) root.style.setProperty('--vivi-apple-bg', res.art.background);
      if (res.art.accent) root.style.setProperty('--vivi-apple-accent', res.art.accent);
      if (res.art.keyColor) root.style.setProperty('--vivi-apple-key', res.art.keyColor);

      const playerBg = document.querySelector('ytmusic-player#player, #main-panel');
      if (playerBg && res.art.background) {
        playerBg.style.setProperty('--ytmusic-player-background-color', res.art.background);
      }
    } catch { /* context gone */ }
  }

  // ───────────────────────── Automix "Stats for Nerds" Overlay (from the third app) ─────────────────────────
  let nerdStatsEnabled = false;
  let nerdStatsEl = null;

  function createNerdStatsOverlay() {
    if (nerdStatsEl) return nerdStatsEl;
    const el = document.createElement('div');
    el.id = 'vivi-nerd-stats';
    el.style.cssText = `
      position: fixed;
      bottom: 84px;
      left: 16px;
      z-index: 999999;
      background: rgba(18, 18, 18, 0.88);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 8px;
      padding: 8px 12px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, monospace;
      font-size: 11px;
      line-height: 15px;
      color: rgba(255, 255, 255, 0.85);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6);
      pointer-events: none;
      display: none;
      max-width: 440px;
      font-variant-numeric: tabular-nums;
      text-shadow: 0 1px 3px rgba(0, 0, 0, 0.8);
    `;

    el.innerHTML = `
      <div id="vivi-nerd-stream" style="font-weight: 600; color: #fff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">Stream: Measuring...</div>
      <div id="vivi-nerd-automix" style="margin-top: 2px; color: #ff6599; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">Automix: Initializing...</div>
    `;

    document.body.appendChild(el);
    nerdStatsEl = el;
    return el;
  }

  function updateNerdStatsHUD() {
    if (!nerdStatsEnabled) {
      if (nerdStatsEl) nerdStatsEl.style.display = 'none';
      return;
    }

    const hud = createNerdStatsOverlay();
    hud.style.display = 'block';

    const streamEl = hud.querySelector('#vivi-nerd-stream');
    const automixEl = hud.querySelector('#vivi-nerd-automix');

    const video = document.querySelector('video');
    const track = getCurrentTrack();
    const g = window.__viviAudioGraph;
    const fmt = (t) => (isFinite(t) ? `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}` : '–');
    const parts = [track ? `${track.song || 'Unknown'} · ${track.artist || ''}` : 'No track'];
    if (video) parts.push(`${fmt(video.currentTime)} / ${fmt(video.duration)}`);
    parts.push(g?.ctx ? `Web Audio ${(g.ctx.sampleRate / 1000).toFixed(1)} kHz (${g.ctx.state})` : 'Web Audio off');
    if (streamEl) streamEl.textContent = parts.join(' | ');

    if (automixEl) {
      const xf = window.__viviCrossfade?.status?.();
      const automix = window.__viviAutomix;
      const engine = automix?.getLiveState?.() || {};
      if (!xf || !xf.seconds) {
        automixEl.textContent = 'Crossfade off (Audio playback → Crossfade)';
        automixEl.style.color = '#888';
      } else if (!automix?.isEnabled()) {
        automixEl.textContent = `Crossfade ${xf.seconds} s · Automix off${xf.live ? ' · mixing' : ''}`;
        automixEl.style.color = '#90caf9';
      } else {
        const m = xf.automix?.mix;
        const state = xf.automix?.state === 'idle' && m ? 'planned' : xf.automix?.state || 'idle';
        let text = `Automix · ${state}`;
        if (engine.bpm) text += ` · ${engine.bpm.toFixed(1)} BPM (grid ${(engine.conf || 0).toFixed(2)})`;
        if (m) text += ` · ${m.style || 'blend'}${m.bars ? ` ${m.bars} bars` : ''} / ${m.mixSec.toFixed(1)} s from ${fmt(m.startAt)}${m.rate && Math.abs(m.rate - 1) > 0.002 ? ` · next ×${m.rate.toFixed(3)}` : ''}`;
        if (m?.reason) text += ` · ${m.reason}`;
        if (state === 'fallback' && engine.reason) text += ` · ${engine.reason}`;
        if (xf.live) text += ' · mixing';
        automixEl.textContent = text;
        automixEl.style.color = xf.live ? '#00e676' : m ? '#ff6599' : state === 'fallback' ? '#ffb300' : '#90caf9';
      }
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.shiftKey && (e.key === 'D' || e.key === 'd') && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const active = document.activeElement;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return;
      nerdStatsEnabled = !nerdStatsEnabled;
      chrome.storage.local.set({ nerdStatsEnabled });
      updateNerdStatsHUD();
    }
  }, true);

  setInterval(() => {
    if (nerdStatsEnabled) updateNerdStatsHUD();
  }, 1000);

  async function handleTrackChange(track, { recover = false } = {}) {
    const key = `${track.artist}—${track.song}`;
    // recover = re-render the Canvas for the song that is already current,
    // without redoing lyrics / SponsorBlock work for it.
    if (key !== currentTrackKey && !recover) {
      window.__viviLyricsUI?.handleTrack(track);
      loadSponsorSegmentsForTrack(track).catch((e) => warn('SponsorBlock: track load failed', e?.message));
      applyAppleArtistArtForTrack(track);
    }
    if (key === currentTrackKey && !recover) return;
    currentTrackKey = key;
    canvasRenderToken++;
    const trackCanvasToken = canvasRenderToken;
    prefetchedForKey = null;
    spotifyCanvasRequestKey = null;
    currentSpotifyCanvasUrl = null;
    currentVideoUrl = null; currentImageUrl = null;
    setLyricsCanvas(null);

    // Clear whatever the previous track was showing right away, before either
    // artwork source has had a chance to respond — this is what stops the old
    // Canvas from lingering on screen after a skip. Immediately restore the
    // native YT Music thumbnail as the safe visual fallback for ordinary songs.
    fadeOutCurrentOverlay();
    ensureNativeArtworkVisible();

    if (key !== lastfmCurrentKey) {
      lastfmCurrentKey = key;
      resetLastfmForNewTrack();
      resetListenbrainzForNewTrack();
      watchLikeButton(track);
    }

    clearTimeout(retryTimer);

    // Track metadata and the lightweight Last.fm/lyrics paths still update in
    // the background, but defer Canvas lookup and media creation until the
    // user returns to this tab.
    if (document.hidden) {
      deferredCanvasTrack = track;
      return;
    }

    // Never overlay Canvas/animated-artwork on top of an actual music video —
    // only plain songs (art-track playback) should ever get one. Still update
    // the blurred page background from the video's own thumbnail (grabbed
    // straight off the player bar), or it's left showing whatever the
    // previous track looked like.
    if (isRealMusicVideo()) {
      log('Real music video detected — skipping Canvas overlay for', key);
      hideMainCanvasPlayer({ restoreArtwork: true });
      removeMainCanvasPlayer();
      setBackgroundVar(null);
      return;
    }

    // Try Spotify Canvas. Returns 'stop' if the caller should return immediately
    // (either it rendered something, or a real video was detected mid-fetch),
    // or 'miss' if there was nothing to show and the other source should be tried.
    async function attemptSpotify() {
      const spotifyCanvas = await fetchSpotifyCanvas(track);
      if (key !== currentTrackKey) return 'stop'; // track moved on again while we were waiting
      // Re-check here, not just at the top of this function: when the track
      // first changes, YT Music's player-bar stats line (views/likes vs.
      // plays) often hasn't rendered yet, so the earlier check can miss a
      // real video. By the time this fetch resolves the stats line has
      // reliably loaded, so this is the check that actually catches it.
      if (isRealMusicVideo()) {
        log('Real music video detected (post-fetch) — skipping Canvas overlay for', key);
        hideMainCanvasPlayer({ restoreArtwork: true });
        removeMainCanvasPlayer();
        setBackgroundVar(null);
        return 'stop';
      }
      if (spotifyCanvas) {
        injectSpotifyCanvas(spotifyCanvas, 0, trackCanvasToken, key);
        return 'stop';
      }
      return 'miss';
    }

    // Try Apple Music-style animated artwork. Same 'stop'/'miss' contract as
    // attemptSpotify above, except a miss here also means no retry has been
    // scheduled yet — the caller decides whether to schedule one, since that
    // should only happen once we know neither source is going to pan out.
    async function attemptApple() {
      if (isRealMusicVideo()) return 'stop';

      const cached = await readCache(key);
      if (key !== currentTrackKey) return 'stop';
      if (isRealMusicVideo()) return 'stop';
      if (cached) {
        const playable = resolvePlayableSource(cached);
        currentVideoUrl = playable.videoUrl;
        currentImageUrl = playable.imageUrl;
        injectAppleArtwork(playable, 0, trackCanvasToken, key);
        return 'stop';
      }

      // ensureAppleCached runs on its own connection, decoupled from track
      // changes, specifically so that skipping away doesn't
      // kill the download — it keeps running and caching in the background
      // even after we stop waiting on it here. We just decide, once it
      // resolves, whether it's still worth *displaying* (still the current
      // track) or was only ever going to end up cached for next time.
      const data = await ensureAppleCached(track, key);
      if (key !== currentTrackKey) return 'stop';
      if (data) {
        currentVideoUrl = data.videoUrl; currentImageUrl = data.imageUrl;
        injectAppleArtwork(data, 0, trackCanvasToken, key);
        return 'stop';
      }
      return 'miss';
    }

    // Is this track's Apple artwork URL already resolved (i.e. showing it
    // costs zero extra network round-trip beyond what the <video>/<img>
    // element itself needs to fetch)?
    function isAppleCacheReady(entry) {
      return !!(entry && (entry.videoUrl || entry.imageUrl));
    }

    // canvasPriority decides which source gets first refusal when a track has
    // both a Spotify Canvas and Apple Music-style artwork available: whichever
    // source is listed first below wins outright, and the other is only tried
    // if the first one comes up empty (or is turned off).
    //
    // Special case: when the user prefers Apple Music AND Spotify is also
    // enabled, Apple is only shown immediately if its URL is already
    // resolved and cached. If it isn't cached yet, Spotify Canvas plays
    // right away instead while Apple's artwork URL resolves in the
    // background — so this play isn't held up, but the *next* play of this
    // same song shows Apple Music's artwork instantly (cached URL + the
    // browser's own HTTP cache for the actual bytes).
    // Canvas behind lyrics: Spotify goes behind the lyrics, the cover only
    // ever gets Apple's animated art (or stays the normal cover).
    if (canvasPlacement !== 'cover' && spotifyCanvasEnabled && !imageOnlyMode) {
      fetchLyricsCanvas(track, key);
      if (appleCanvasEnabled) {
        const appleResult = await attemptApple();
        if (appleResult === 'stop') return;
        setBackgroundVar(null);
        scheduleRetry(track, key, 0);
      } else {
        setBackgroundVar(null);
      }
      return;
    }

    if (canvasPriority === 'apple' && appleCanvasEnabled && spotifyCanvasEnabled) {
      const cached = await readCache(key);
      if (key !== currentTrackKey) return;
      if (isAppleCacheReady(cached)) {
        const result = await attemptApple(); // cache hit path — instant
        if (result === 'stop') return;
      } else {
        ensureAppleCached(track, key); // fire-and-forget, doesn't block or display
        const spResult = await attemptSpotify();
        if (spResult === 'stop') return;
        // Spotify had nothing for this track either — fall back to Apple's
        // normal live fetch so something still shows for this first play.
        const appleResult = await attemptApple();
        if (appleResult === 'stop') return;
        setBackgroundVar(null);
        if (appleCanvasEnabled) scheduleRetry(track, key, 0);
      }
      return;
    }

    const order = canvasPriority === 'apple'
      ? [['apple', appleCanvasEnabled, attemptApple], ['spotify', spotifyCanvasEnabled, attemptSpotify]]
      : [['spotify', spotifyCanvasEnabled, attemptSpotify], ['apple', appleCanvasEnabled, attemptApple]];

    let appleMissed = false;
    for (const [name, sourceEnabled, attempt] of order) {
      if (!sourceEnabled) continue;
      const result = await attempt();
      if (result === 'stop') return;
      if (name === 'apple') appleMissed = true; // no cached/fetched artwork this round
    }

    // Neither enabled source had anything for this track. Only Apple Music's
    // artwork source has a retry/backoff loop (Spotify Canvas is a one-shot
    // lookup per track), so that's the one worth trying again shortly.
    setBackgroundVar(null);
    if (appleCanvasEnabled && appleMissed) scheduleRetry(track, key, 0);
  }

  function scheduleRetry(track, key, attempt) {
    if (attempt >= RETRY_DELAYS.length) return; // give up after the last backoff step
    retryTimer = setTimeout(async () => {
      if (currentTrackKey !== key) return; // track moved on, this retry is stale
      if (document.hidden) { deferredCanvasTrack = track; return; }
      if (!appleCanvasEnabled || currentSpotifyCanvasUrl) return; // source turned off / Spotify Canvas took over meanwhile
      const retry = await ensureAppleCached(track, key);
      if (currentTrackKey !== key) return;
      if (retry) {
        currentVideoUrl = retry.videoUrl; currentImageUrl = retry.imageUrl;
        injectAppleArtwork(retry, 0, canvasRenderToken, key);
      } else {
        scheduleRetry(track, key, attempt + 1); // back off further instead of hammering the API
      }
    }, RETRY_DELAYS[attempt]);
  }

  // ── Prefetch the next queued track's canvas ─────────────────────────────
  // YouTube Music renders the upcoming queue in a side panel. If it happens to be
  // present in the DOM (panel open, or "up next" mini list), we can read the next
  // item's title/artist and fetch+cache its canvas ahead of time — by the time
  // playback actually reaches that track, the fetch has usually already finished,
  // so the delay users see on skip/auto-advance disappears entirely.
  const NEXT_ITEM_SELECTOR = [
    '#queue-container ytmusic-player-queue-item',       // queue panel
    'ytmusic-player-queue ytmusic-player-queue-item',    // alt queue panel structure
    'ytmusic-tab-renderer ytmusic-player-queue-item',
  ].join(', ');

  let prefetchedForKey = null;

  function getNextQueuedTrack() {
    const items = document.querySelectorAll(NEXT_ITEM_SELECTOR);
    if (!items.length) return null;
    // The currently-playing row is marked selected/playing; the next track is
    // simply the following sibling in the list.
    let currentIdx = -1;
    for (let i = 0; i < items.length; i++) {
      const el = items[i];
      if (el.hasAttribute('selected') || el.getAttribute('aria-selected') === 'true' ||
          el.classList.contains('playing') || el.querySelector('[playing], .playing-indicator')) {
        currentIdx = i;
        break;
      }
    }
    // If we can't confidently tell which row is the one currently playing,
    // don't guess (items[0] is frequently the track that JUST started, not
    // the one coming up — the queue panel's "selected" highlight lags a beat
    // behind the title/player-bar update, so right after a track change this
    // branch used to misidentify the current track as "next" and prefetch it
    // under a differently-parsed key, silently shadowing the real cache
    // entry). Bail out and let the next poll tick try again once the
    // highlight has caught up.
    if (currentIdx < 0) return null;
    const next = items[currentIdx + 1];
    if (!next) return null;
    const titleEl  = next.querySelector('.song-title, yt-formatted-string.song-title, [class*="title"]');
    const artistEl = next.querySelector('.byline, yt-formatted-string.byline, [class*="byline"]');
    const song = titleEl?.textContent?.trim();
    const artist = bylineArtistText(artistEl); // same extraction getCurrentTrack() uses — keeps trackKeys identical
    if (!song || !artist) return null;
    return { song, artist };
  }

  async function prefetchNextTrack() {
    if (resourceSaver) return;
    const next = getNextQueuedTrack();
    if (!next) return;
    const key = `${next.artist}—${next.song}`;
    if (key === currentTrackKey || key === prefetchedForKey) return; // already current or already tried this round

    // Belt-and-suspenders against key-format drift between getCurrentTrack()
    // (player bar) and getNextQueuedTrack() (queue panel), which parse the
    // song/artist strings slightly differently and can produce non-identical
    // keys for what is actually the same song (see getNextQueuedTrack for
    // the highlight-lag race this guards against). A loose, normalized
    // compare against the *current* track catches that even if the exact
    // key strings don't match.
    const currentTrack = getCurrentTrack();
    if (currentTrack) {
      const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (norm(next.song) === norm(currentTrack.song) && norm(next.artist) === norm(currentTrack.artist)) {
        return;
      }
    }

    prefetchedForKey = key;

    const cached = await readCache(key);
    if (cached) return; // URL already resolved and cached

    ensureAppleCached(next, key); // fire-and-forget — shares dedupe with the live path, survives track changes
  }

  function poll() {
    syncMainCanvasToRoute();
    const track = getCurrentTrack();
    if (track) handleTrackChange(track);
    if (isMainPlayerPageActive() &&
        (currentVideoUrl || currentImageUrl || currentSpotifyCanvasUrl) &&
        !document.querySelector(`.${MAIN_PLAYER_CLASS}`)) {
      if (currentSpotifyCanvasUrl) injectSpotifyCanvas(currentSpotifyCanvasUrl);
      else if (appleCanvasEnabled) injectAppleArtwork({ videoUrl: currentVideoUrl, imageUrl: currentImageUrl });
    }
    if (track && lastfmSettings.lastfmEnabled) {
      sendLastfmNowPlaying(track);
      maybeScrobble(track);
    }
    if (track && listenbrainzSettings.listenbrainzEnabled) {
      sendListenbrainzNowPlaying(track);
      maybeScrobbleListenbrainz(track);
    }
    prefetchNextTrack();
  }

  let titleObserver = null;
  let playerBarTextObserver = null;
  let pollScheduled = false;

  // Coalesces bursts of DOM mutations (document.title firing, then the
  // player-bar's title/byline text catching up moments later, plus anything
  // else — a live playback-time text node, for instance) into at most one
  // poll() per animation frame, so being notified several times in quick
  // succession doesn't mean running poll() several times in quick succession.
  function schedulePoll() {
    if (pollScheduled) return;
    pollScheduled = true;
    requestAnimationFrame(() => {
      pollScheduled = false;
      poll();
    });
  }

  function startPolling() {
    clearInterval(pollTimer);
    // The safety-net poll now only needs to run often enough to catch things a mutation
    // observer might miss and to drive lastfm scrobble-progress checks — the actual
    // track-change reaction is event-driven below, so this can be much slower than before.
    pollTimer = setInterval(poll, POLL_INTERVAL);

    // YouTube Music updates document.title the moment a new track starts, before most
    // of the player-bar DOM has finished updating. Reacting to that immediately (instead
    // of waiting up to POLL_INTERVAL ms for the next tick) is what actually removes the
    // perceived delay before canvas fetching kicks in — but it also means the very first
    // poll() this triggers can still read the *previous* track's text off the player-bar
    // (title/byline haven't re-rendered yet), so handleTrackChange() sees an unchanged key
    // and does nothing. Without anything else watching those specific elements, the old
    // artwork was then left showing until the slow POLL_INTERVAL safety-net tick finally
    // caught the real change — several seconds of stale Canvas after a skip.
    //
    // Fixed by also observing the player-bar's title/byline text directly: that fires the
    // instant the DOM getCurrentTrack() actually reads from has caught up, closing the gap
    // to effectively zero instead of up to POLL_INTERVAL.
    if (!titleObserver) {
      const titleEl = document.querySelector('title');
      if (titleEl) {
        titleObserver = new MutationObserver(schedulePoll);
        titleObserver.observe(titleEl, { childList: true });
      }
    }
    if (!playerBarTextObserver) {
      const bar = getBarEl();
      if (bar) {
        playerBarTextObserver = new MutationObserver(schedulePoll);
        playerBarTextObserver.observe(bar, { characterData: true, childList: true, subtree: true });
      }
    }
    poll();
  }

  function watchBgEl() {
    const obs = new MutationObserver(() => {
      if (!document.getElementById(BG_ID)) {
        const inner = ensureBgEl();
        if (inner && (currentVideoUrl || currentImageUrl)) {
          setBackgroundVar(currentImageUrl);
        }
      }
    });
    obs.observe(document.documentElement, { childList: true, subtree: false });
  }

  function installRouteWatcher() {
    const rerun = () => {
      syncMainCanvasToRoute();
      setTimeout(() => poll(), 0);
    };

    window.addEventListener('popstate', rerun, { passive: true });
    window.addEventListener('hashchange', rerun, { passive: true });

    // YouTube Music is a SPA and commonly changes routes through history.pushState/replaceState.
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;
    if (!history.__viviCanvasRoutePatched) {
      history.__viviCanvasRoutePatched = true;
      history.pushState = function(...args) {
        const result = originalPushState.apply(this, args);
        rerun();
        return result;
      };
      history.replaceState = function(...args) {
        const result = originalReplaceState.apply(this, args);
        rerun();
        return result;
      };
    }

    // Route changes can occur through internal Polymer state without a history event.
    // History and player-state events handle normal SPA navigation. Keep a slower
    // safety poll for YTM's internal route changes that emit neither event.
    setInterval(() => syncMainCanvasToRoute(), 1500);
  }

  // Minimizing the full player (clicking the collapse chevron) doesn't change
  // the route or fire pushState/popstate — YT Music keeps you on /watch and
  // just flips player-page-open / player-page-ui-state / player-ui-state on
  // elements that are already mounted (see isMainPlayerPageActive() above).
  // Without reacting to that directly, syncMainCanvasToRoute() only ran on
  // the next 350ms safety-net tick, so the Kawarp fluid background (which
  // lives in the single global #vivi-bg-layer behind Home/Explore/etc, not
  // scoped to the player DOM) stayed visible/fading-out for a beat while the
  // person was already looking at Home with the mini-player bar. Observing
  // the exact attributes that flip on minimize lets us hide it immediately.
  let playerStateObserver = null;
  let playerStateCheckScheduled = false;

  // YouTube Music sizes the full-player artwork in JS and then only recomputes
  // it when the window resizes. Opening the player page (or the player bar
  // appearing for the first time) changes the available height *after* that
  // measurement has already run, which left the artwork a few pixels too tall —
  // visibly flush against the progress bar — until the page was reloaded.
  // Poking YT Music's own resize handler makes it re-measure right away. This is
  // a no-op when the geometry is already correct, so it's safe to fire often.
  let relayoutTimers = [];
  function nudgeNativePlayerRelayout() {
    relayoutTimers.forEach(clearTimeout);
    relayoutTimers = [0, 120, 400].map((delay) => setTimeout(() => {
      try {
        requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
      } catch { /* no-op */ }
    }, delay));
  }

  function schedulePlayerStateCheck() {
    if (playerStateCheckScheduled) return;
    playerStateCheckScheduled = true;
    requestAnimationFrame(() => {
      playerStateCheckScheduled = false;
      syncMainCanvasToRoute();
      nudgeNativePlayerRelayout();
      syncDiscTonearm();
    });
  }

  function bindPlayerStateObserver() {
    if (playerStateObserver) return;
    playerStateObserver = new MutationObserver(schedulePlayerStateCheck);
    playerStateObserver.observe(document.body, {
      attributes: true,
      subtree: true,
      attributeFilter: ['player-page-open', 'player-page-ui-state', 'player-ui-state'],
    });
    schedulePlayerStateCheck();
  }

  installRouteWatcher();
  bindPlayerStateObserver();
  primeMemCacheFromStorage();
  document.addEventListener('visibilitychange', updateBackgroundTabMode);
  document.addEventListener('play', updateDiscPlaybackState, true);
  document.addEventListener('playing', updateDiscPlaybackState, true);
  document.addEventListener('pause', updateDiscPlaybackState, true);
  document.addEventListener('ended', updateDiscPlaybackState, true);
  document.addEventListener('focusin', (e) => {
    if (e.target?.closest?.('ytmusic-search-box')) document.documentElement.classList.add('vivi-disc-search-active');
  }, true);
  document.addEventListener('focusout', (e) => {
    if (e.target?.closest?.('ytmusic-search-box')) document.documentElement.classList.remove('vivi-disc-search-active');
  }, true);
  window.addEventListener('resize', syncDiscTonearm, { passive: true });
  window.addEventListener('scroll', syncDiscTonearm, { passive: true, capture: true });
  updateBackgroundTabMode();

  chrome.storage.local.get({ ...LASTFM_DEFAULTS, ...LISTENBRAINZ_DEFAULTS }, (stored) => {
    listenbrainzSettings = { ...LISTENBRAINZ_DEFAULTS, ...stored };
    listenbrainzUserEnabled = listenbrainzSettings.listenbrainzEnabled === true;
    lastfmSettings = { ...LASTFM_DEFAULTS, ...stored };
    lastfmUserEnabled = lastfmSettings.lastfmEnabled === true;
    applyResourceSaverState();
  });

  chrome.storage.local.get({
    wheelVolumeEnabled: true, appleArtistArtEnabled: true, nerdStatsEnabled: false, enabled: true, themeEnabled: true, imageOnlyMode: false, spotifyCanvasEnabled: true, canvasPriority: 'apple', spotifyCanvasPlacement: 'cover', lyricsLineBlur: 'low', canvasBlurPx: 3, sponsorBlockEnabled: true,
    discStyleEnabled: false, discShineEnabled: true,
    playerTabIcons: true,
    kawarpEnabled: false, kawarpPauseWhenInactive: true, eqEnabled: false, resourceSaverEnabled: false,
    kawarpWarpIntensity: 1.0, kawarpBlurPasses: 6, kawarpAnimationSpeed: 4.15,
    kawarpTransitionDuration: 0, kawarpSaturation: 2.6, kawarpDithering: 0.034, kawarpOpacity: 1.0, kawarpBrightness: 0.5,
  }, ({
    wheelVolumeEnabled: wvEnabled, appleArtistArtEnabled: aaaEnabled, nerdStatsEnabled: nsEnabled, enabled, themeEnabled, imageOnlyMode: imgOnly, spotifyCanvasEnabled: spCanvas, canvasPriority: canvasPrio, spotifyCanvasPlacement: cPlace, lyricsLineBlur: lineBlur, canvasBlurPx: cBlur, sponsorBlockEnabled: sbEnabled,
    discStyleEnabled: discStyle, discShineEnabled: discShine,
    playerTabIcons: tabIcons,
    kawarpEnabled: kwEnabled, kawarpPauseWhenInactive: kwPause, eqEnabled: eqEnabled_, resourceSaverEnabled: rsEnabled,
    kawarpWarpIntensity, kawarpBlurPasses, kawarpAnimationSpeed, kawarpTransitionDuration, kawarpSaturation, kawarpDithering, kawarpOpacity, kawarpBrightness,
  }) => {
    bindCanvasTrackTransitionGuard();
    initWheelVolume();
    resourceSaver = rsEnabled === true;
    appleUserEnabled = enabled !== false && discStyle !== true;
    spotifyCanvasEnabled = spCanvas !== false && discStyle !== true;
    applyDiscShine(discShine);
    applyDiscStyle(discStyle);
    applyPlayerTabIcons(tabIcons);
    chrome.storage.local.get({ pillPlayerEnabled: true }, ({ pillPlayerEnabled }) => applyPillPlayer(pillPlayerEnabled));
    applyFullscreenMode(true); // Full screen mode is always on
    chrome.storage.local.get({ fullscreenAutoHideBar: true }, ({ fullscreenAutoHideBar }) => applyFullscreenAutoHide(fullscreenAutoHideBar));
    canvasPriority = canvasPrio === 'apple' ? 'apple' : 'spotify';
    canvasPlacement = ['lyrics', 'side'].includes(cPlace) ? cPlace : 'cover';
    applyBlurSettings(lineBlur, cBlur);
    sponsorUserEnabled = sbEnabled !== false;
    themeUserEnabled = themeEnabled;
    imageOnlyMode = imgOnly;
    applyTheme(themeEnabled);
    wheelVolumeEnabled = wvEnabled !== false;
    appleArtistArtEnabled = aaaEnabled !== false;
    nerdStatsEnabled = nsEnabled === true;
    updateNerdStatsHUD();
    window.__viviKawarp?.setOptions({
      warpIntensity: kawarpWarpIntensity,
      blurPasses: kawarpBlurPasses,
      animationSpeed: kawarpAnimationSpeed,
      transitionDuration: kawarpTransitionDuration,
      saturation: kawarpSaturation,
      dithering: kawarpDithering,
      opacity: kawarpOpacity,
      brightness: kawarpBrightness,
    });
    window.__viviKawarp?.setPauseWhenInactive(kwPause !== false);
    kawarpUserEnabled = kwEnabled === true;
    eqUserEnabled = eqEnabled_ === true;
    applyResourceSaverState();
    // Pre-create the background element immediately
    if (themeEnabled) ensureBgEl();
    watchBgEl();
    // The polling loop drives lyrics/last.fm/track-change detection as well as both
    // artwork sources, so it always starts — the two canvas toggles only gate which
    // artwork source(s) handleTrackChange is allowed to use, not the loop itself.
    if (getBarEl()) {
      startPolling();
    } else {
      const obs = new MutationObserver(() => {
        if (getBarEl()) { obs.disconnect(); startPolling(); }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
  });

  // ── Quick cache-status overlay (Alt+C) ─────────────────────────────────
  // A fast on-page shortcut so you don't have to open the popup just to
  // check "is this song's artwork cached?" — shows the current track's
  // cache state plus every other cached track, all pulled straight from
  // storage/memCache so it's cheap to open repeatedly.
  let cacheStatusOverlayEl = null;

  function injectCacheStatusStyles() {
    if (document.getElementById('vivi-cache-status-style')) return;
    const style = document.createElement('style');
    style.id = 'vivi-cache-status-style';
    style.textContent = `
      #vivi-cache-status-overlay {
        position: fixed; top: 16px; right: 16px; z-index: 2147483647;
        width: 300px; max-height: 70vh;
        background: rgba(10,10,13,0.96);
        backdrop-filter: blur(10px);
        border: 1px solid rgba(255,255,255,0.1);
        border-radius: 12px;
        box-shadow: 0 12px 40px rgba(0,0,0,0.55);
        color: #f2f2f5;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
        display: flex; flex-direction: column;
        overflow: hidden;
      }
      #vivi-cache-status-overlay .vcs-header {
        padding: 12px 14px; font-size: 12.5px; font-weight: 700;
        border-bottom: 1px solid rgba(255,255,255,0.08);
        display: flex; align-items: center; justify-content: space-between;
      }
      #vivi-cache-status-overlay .vcs-header span.vcs-hint {
        font-weight: 500; font-size: 10.5px; color: rgba(255,255,255,0.45);
      }
      #vivi-cache-status-overlay .vcs-current {
        padding: 10px 14px; border-bottom: 1px solid rgba(255,255,255,0.08);
        display: flex; align-items: center; gap: 8px;
      }
      #vivi-cache-status-overlay .vcs-dot {
        width: 8px; height: 8px; border-radius: 50%; flex: none;
        background: #ef4444;
      }
      #vivi-cache-status-overlay .vcs-dot.cached { background: #10b981; }
      #vivi-cache-status-overlay .vcs-current-text { min-width: 0; }
      #vivi-cache-status-overlay .vcs-current-title {
        font-size: 12px; font-weight: 600; white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis;
      }
      #vivi-cache-status-overlay .vcs-current-sub {
        font-size: 10.5px; color: rgba(255,255,255,0.5); margin-top: 1px;
      }
      #vivi-cache-status-overlay .vcs-list {
        overflow-y: auto; padding: 6px;
      }
      #vivi-cache-status-overlay .vcs-item {
        display: flex; align-items: center; gap: 8px;
        padding: 6px 8px; border-radius: 8px; font-size: 11.5px;
      }
      #vivi-cache-status-overlay .vcs-item:hover { background: rgba(255,255,255,0.06); }
      #vivi-cache-status-overlay .vcs-item-text {
        flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      #vivi-cache-status-overlay .vcs-item-artist { color: rgba(255,255,255,0.45); }
      #vivi-cache-status-overlay .vcs-badge {
        flex: none; font-size: 9px; font-weight: 700; letter-spacing: 0.03em;
        padding: 2px 6px; border-radius: 5px;
      }
      #vivi-cache-status-overlay .vcs-badge.canvas { background: rgba(91,108,245,0.18); color: #8b93f8; }
      #vivi-cache-status-overlay .vcs-badge.art { background: rgba(255,255,255,0.1); color: rgba(255,255,255,0.6); }
      #vivi-cache-status-overlay .vcs-badge.none { background: rgba(255,255,255,0.06); color: rgba(255,255,255,0.35); }
      #vivi-cache-status-overlay .vcs-dot.no-canvas { background: rgba(255,255,255,0.35); }
      #vivi-cache-status-overlay .vcs-empty {
        padding: 16px; text-align: center; font-size: 11.5px; color: rgba(255,255,255,0.4);
      }
    `;
    document.head.appendChild(style);
  }

  function trackKeyFor(track) {
    return track ? `${track.artist}—${track.song}` : null;
  }

  function getAllCacheEntriesSorted() {
    return new Promise((resolve) => {
      chrome.storage.local.get(null, (all) => {
        const entries = Object.entries(all || {})
          .filter(([k]) => k.startsWith(CACHE_PREFIX))
          .map(([, v]) => v)
          .filter(Boolean)
          .sort((a, b) => (b.cachedAt || 0) - (a.cachedAt || 0));
        resolve(entries);
      });
    });
  }

  function closeCacheStatusOverlay() {
    if (cacheStatusOverlayEl) {
      cacheStatusOverlayEl.remove();
      cacheStatusOverlayEl = null;
    }
    document.removeEventListener('keydown', onCacheStatusOverlayKeydown, true);
  }

  function onCacheStatusOverlayKeydown(e) {
    if (e.key === 'Escape') closeCacheStatusOverlay();
  }

  async function openCacheStatusOverlay() {
    injectCacheStatusStyles();

    const track = getCurrentTrack();
    const key = trackKeyFor(track);
    const currentEntry = key ? memCache[key] : null;
    // Three real states, not two: we may not have looked this track up yet
    // ("Not cached"), we looked it up and it has art/video ("Cached"), or we
    // looked it up and the API confirmed there's nothing for this song
    // ("No canvas") — that last one is a settled answer, not a pending one,
    // so it shouldn't be shown the same way as "not cached yet".
    const isCached = !!(currentEntry && (currentEntry.videoUrl || currentEntry.imageUrl));
    const isNoCanvas = !!(currentEntry && currentEntry.notFound);
    const entries = await getAllCacheEntriesSorted();

    const overlay = document.createElement('div');
    overlay.id = 'vivi-cache-status-overlay';

    const header = document.createElement('div');
    header.className = 'vcs-header';
    header.innerHTML = `<span>Cache status (${entries.length})</span><span class="vcs-hint">Alt+C / Esc to close</span>`;
    overlay.appendChild(header);

    const current = document.createElement('div');
    current.className = 'vcs-current';
    const dot = document.createElement('span');
    dot.className = 'vcs-dot' + (isCached ? ' cached' : '') + (isNoCanvas ? ' no-canvas' : '');
    const currentText = document.createElement('div');
    currentText.className = 'vcs-current-text';
    if (track) {
      const statusLabel = isCached ? 'Cached' : (isNoCanvas ? 'No canvas' : 'Not cached');
      currentText.innerHTML = `
        <div class="vcs-current-title">${escapeHtml(track.song)}</div>
        <div class="vcs-current-sub">${escapeHtml(track.artist)} — ${statusLabel}</div>
      `;
    } else {
      currentText.innerHTML = `<div class="vcs-current-title">No track playing</div>`;
    }
    current.appendChild(dot);
    current.appendChild(currentText);
    overlay.appendChild(current);

    const list = document.createElement('div');
    list.className = 'vcs-list';
    if (entries.length === 0) {
      list.innerHTML = '<div class="vcs-empty">No artwork cached yet</div>';
    } else {
      entries.slice(0, 200).forEach((entry) => {
        const item = document.createElement('div');
        item.className = 'vcs-item';
        const isCurrent = key && trackKeyFor({ song: entry.song, artist: entry.artist }) === key;
        const badgeClass = entry.videoUrl ? 'canvas' : (entry.imageUrl ? 'art' : 'none');
        const badgeLabel = entry.videoUrl ? 'CANVAS' : (entry.imageUrl ? 'ART' : 'NO CANVAS');
        item.innerHTML = `
          <span class="vcs-item-text">${escapeHtml(entry.song || '—')} <span class="vcs-item-artist">— ${escapeHtml(entry.artist || '—')}</span></span>
          <span class="vcs-badge ${badgeClass}">${badgeLabel}</span>
        `;
        if (isCurrent) item.style.background = 'rgba(16,185,129,0.1)';
        list.appendChild(item);
      });
    }
    overlay.appendChild(list);

    document.body.appendChild(overlay);
    cacheStatusOverlayEl = overlay;
    document.addEventListener('keydown', onCacheStatusOverlayKeydown, true);
  }

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  document.addEventListener('keydown', (e) => {
    // Alt+C — ignore while typing in an input/textarea/contenteditable so
    // it doesn't fire while the user is, say, editing the search box.
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'c' && e.key !== 'C') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;

    e.preventDefault();
    if (cacheStatusOverlayEl) {
      closeCacheStatusOverlay();
    } else {
      openCacheStatusOverlay();
    }
  }, true);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'VIVI_PING') {
      const track = getCurrentTrack();
      const key = track ? `${track.artist}—${track.song}` : null;
      const entry = key ? memCache[key] : null;
      sendResponse({
        track,
        cached: !!(entry && (entry.videoUrl || entry.imageUrl)),
        noCanvas: !!(entry && entry.notFound),
      });
      return true;
    }
    if (msg.type === 'VIVI_GET_CACHE_LIST') {
      // Entries are just a couple of URL strings each now, so the whole
      // list is cheap to send across the message boundary as-is.
      chrome.storage.local.get(null, (all) => {
        const entries = Object.entries(all)
          .filter(([k]) => k.startsWith(CACHE_PREFIX))
          .map(([, v]) => v);
        sendResponse({ entries });
      });
      return true;
    }
    if (msg.type === 'VIVI_CLEAR_CACHE') {
      clearArtworkCache().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === 'VIVI_EXPORT_CACHE') {
      // Keyed by trackKey (not an array) so a re-import can write entries
      // straight back under their original storage keys — same shape
      // Better Lyrics Shaders exports (getCacheEntries: { [cacheKey]: entry }).
      chrome.storage.local.get(null, (all) => {
        const entries = {};
        for (const [k, v] of Object.entries(all)) {
          if (k.startsWith(CACHE_PREFIX)) entries[k.slice(CACHE_PREFIX.length)] = v;
        }
        sendResponse({ entries });
      });
      return true;
    }
    if (msg.type === 'VIVI_IMPORT_CACHE') {
      const incoming = msg.entries && typeof msg.entries === 'object' ? msg.entries : {};
      const toStore = {};
      for (const [trackKey, entry] of Object.entries(incoming)) {
        if (!entry || (!entry.videoUrl && !entry.imageUrl)) continue; // skip malformed/empty rows
        toStore[cacheKeyFor(trackKey)] = entry;
      }
      const keys = Object.keys(toStore);
      if (keys.length === 0) { sendResponse({ imported: 0 }); return true; }
      chrome.storage.local.set(toStore, () => {
        if (chrome.runtime.lastError) { sendResponse({ imported: 0, error: chrome.runtime.lastError.message }); return; }
        for (const [k, v] of Object.entries(toStore)) memCache[k.slice(CACHE_PREFIX.length)] = v;
        chrome.runtime.sendMessage({ type: 'VIVI_CACHE_UPDATED' }).catch(() => {});
        sendResponse({ imported: keys.length });
      });
      return true;
    }
    if (msg.type === 'VIVI_SETTINGS') {
      // Both artwork-source toggles funnel through the same re-check: clear
      // whatever's showing, forget the current track so handleTrackChange treats
      // it as new, and immediately re-run it against the fresh flag values —
      // rather than waiting up to POLL_INTERVAL for the next safety-net tick.
      let reCheckCanvas = false;
      if ('enabled' in msg) {
        appleUserEnabled = msg.enabled !== false && !discStyleEnabled;
        appleCanvasEnabled = appleUserEnabled && !resourceSaver;
        reCheckCanvas = true;
      }
      if ('discShineEnabled' in msg) applyDiscShine(msg.discShineEnabled);
      if ('discStyleEnabled' in msg) {
        applyDiscStyle(msg.discStyleEnabled);
        if (discStyleEnabled) {
          deferredCanvasTrack = null;
          appleUserEnabled = false;
          appleCanvasEnabled = false;
          spotifyCanvasEnabled = false;
          reCheckCanvas = true;
        }
      }
      if ('themeEnabled' in msg) {
        themeUserEnabled = msg.themeEnabled;
        applyTheme(msg.themeEnabled);
      }
      if ('playerTabIcons' in msg) applyPlayerTabIcons(msg.playerTabIcons);
      if ('pillPlayerEnabled' in msg) applyPillPlayer(msg.pillPlayerEnabled);
      if ('fullscreenModeEnabled' in msg) applyFullscreenMode(true); // locked on
      if ('fullscreenAutoHideBar' in msg) applyFullscreenAutoHide(msg.fullscreenAutoHideBar);
      if ('layoutCompatEnabled' in msg) reCheckCanvas = true;
      if ('spotifyCanvasEnabled' in msg) {
        spotifyCanvasEnabled = msg.spotifyCanvasEnabled !== false && !discStyleEnabled;
        reCheckCanvas = true;
      }
      if ('lyricsLineBlur' in msg || 'canvasBlurPx' in msg) applyBlurSettings(msg.lyricsLineBlur, msg.canvasBlurPx);
      if ('spotifyCanvasPlacement' in msg) {
        canvasPlacement = ['lyrics', 'side'].includes(msg.spotifyCanvasPlacement) ? msg.spotifyCanvasPlacement : 'cover';
        setLyricsCanvas(null);
        reCheckCanvas = true;
      }
      if ('canvasPriority' in msg) {
        canvasPriority = msg.canvasPriority === 'apple' ? 'apple' : 'spotify';
        reCheckCanvas = true;
      }
      if ('resourceSaverEnabled' in msg) {
        resourceSaver = msg.resourceSaverEnabled === true;
        applyResourceSaverState();
        reCheckCanvas = true; // re-run artwork selection under the new rules
        const sbTrack = getCurrentTrack();
        if (sbTrack) loadSponsorSegmentsForTrack(sbTrack).catch((e) => warn('SponsorBlock: track load failed', e?.message));
      }
      if (reCheckCanvas) {
        const track = getCurrentTrack();
        fadeOutCurrentOverlay();
        ensureNativeArtworkVisible();
        currentTrackKey = null;
        spotifyCanvasRequestKey = null;
        currentSpotifyCanvasUrl = null;
        if (track) handleTrackChange(track);
        if (!pollTimer) startPolling();
      }
      
      if ('wheelVolumeEnabled' in msg) wheelVolumeEnabled = msg.wheelVolumeEnabled !== false;
      if ('appleArtistArtEnabled' in msg) {
        appleArtistArtEnabled = msg.appleArtistArtEnabled !== false;
        const track = getCurrentTrack();
        if (track && appleArtistArtEnabled) applyAppleArtistArtForTrack(track);
      }
      if ('nerdStatsEnabled' in msg) {
        nerdStatsEnabled = msg.nerdStatsEnabled === true;
        updateNerdStatsHUD();
      }

      if ('sponsorBlockEnabled' in msg) {
        sponsorUserEnabled = msg.sponsorBlockEnabled !== false;
        sponsorBlockEnabled = sponsorUserEnabled && !resourceSaver;
        const track = getCurrentTrack();
        if (track) loadSponsorSegmentsForTrack(track).catch((e) => warn('SponsorBlock: track load failed', e?.message));
      }
      if ('imageOnlyMode' in msg) {
        imageOnlyMode = msg.imageOnlyMode;
        // Re-render whatever's currently showing so the change is visible immediately
        // instead of waiting for the next track change.
        if (currentVideoUrl || currentImageUrl) {
          swapOverlayMedia({ videoUrl: currentVideoUrl, imageUrl: currentImageUrl });
        }
      }
      if ('kawarpEnabled' in msg) {
        kawarpUserEnabled = msg.kawarpEnabled === true;
        updateKawarpVisibility();
      }
      if ('eqEnabled' in msg) {
        eqUserEnabled = msg.eqEnabled === true;
        updateKawarpVisibility();
      }
      if ('kawarpPauseWhenInactive' in msg) {
        window.__viviKawarp?.setPauseWhenInactive(msg.kawarpPauseWhenInactive !== false);
      }
      {
        const kawarpOptMap = {
          kawarpWarpIntensity: 'warpIntensity',
          kawarpBlurPasses: 'blurPasses',
          kawarpAnimationSpeed: 'animationSpeed',
          kawarpTransitionDuration: 'transitionDuration',
          kawarpSaturation: 'saturation',
          kawarpDithering: 'dithering',
          kawarpOpacity: 'opacity',
          kawarpBrightness: 'brightness',
        };
        const liveOpts = {};
        let hasLiveOpts = false;
        Object.keys(kawarpOptMap).forEach((k) => {
          if (k in msg) {
            liveOpts[kawarpOptMap[k]] = msg[k];
            hasLiveOpts = true;
          }
        });
        if (hasLiveOpts) window.__viviKawarp?.setOptions(liveOpts);
      }
      Object.keys(LISTENBRAINZ_DEFAULTS).forEach((k) => {
        if (k in msg) listenbrainzSettings[k] = msg[k];
      });
      if ('listenbrainzEnabled' in msg) {
        listenbrainzUserEnabled = msg.listenbrainzEnabled === true;
        listenbrainzSettings.listenbrainzEnabled = listenbrainzUserEnabled && !resourceSaver;
      }
      Object.keys(LASTFM_DEFAULTS).forEach((k) => {
        if (k in msg) lastfmSettings[k] = msg[k];
      });
      if ('lastfmEnabled' in msg) {
        lastfmUserEnabled = msg.lastfmEnabled === true;
        lastfmSettings.lastfmEnabled = lastfmUserEnabled && !resourceSaver;
      }
      if (Object.keys(LASTFM_DEFAULTS).some((k) => k in msg)) {
        const track = getCurrentTrack();
        if (track) watchLikeButton(track);
      }
    }
  });
})();
