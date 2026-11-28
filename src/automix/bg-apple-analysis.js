/* Vivimusic Web+ — automix/bg-apple-analysis.js (background script)
 *
 * Apple Music's own audio analysis for a YouTube Music song (spec/automix/apple-analysis.md rule 2):
 * the song found on Apple (ISRC first, else a search ranked by the addon track matcher), then
 * amp-api's audio-analysis for it. Uses the web player token and ampGet of src/apple-canvas.js
 * (bg-plus.js's version, with its token refresh).
 *
 *   VIVI_APPLE_ANALYSIS { track: { videoId, title, artist, album?, durationSec?, isrc? } }
 *     -> { ok: true, id, durationSec, attrs } | { ok: false, why }
 */
(() => {
  'use strict';
  const STOREFRONT = 'us';
  const KEEP = 200;              // answers kept by video id (this background's life)
  const answers = new Map();

  const keep = (videoId, ans) => {
    answers.delete(videoId); answers.set(videoId, ans);
    while (answers.size > KEEP) answers.delete(answers.keys().next().value);
    return ans;
  };

  const asRow = (d) => ({
    id: d.id, title: d.attributes?.name || '', artist: d.attributes?.artistName || '', album: d.attributes?.albumName || '',
    durationSec: (d.attributes?.durationInMillis || 0) / 1000, isExplicit: d.attributes?.contentRating === 'explicit', isrc: d.attributes?.isrc || '',
  });

  async function findSong(track) {
    const target = { title: track.title || '', artist: track.artist || '', album: track.album || '', durationSec: Number(track.durationSec) || null };
    if (track.isrc) {
      const r = await ampGet(`/v1/catalog/${STOREFRONT}/songs`, { 'filter[isrc]': String(track.isrc).toUpperCase() });
      const rows = (r?.data || []).map(asRow);
      if (rows.length) return target.durationSec ? rows.sort((a, b) => Math.abs(a.durationSec - target.durationSec) - Math.abs(b.durationSec - target.durationSec))[0] : rows[0];
    }
    if (!target.title) return null;
    const term = `${target.title} ${target.artist}`.trim();
    const r = await ampGet(`/v1/catalog/${STOREFRONT}/search`, { term, types: 'songs', limit: 10 });
    if (r == null) throw new Error('search request failed');   // (a failed request is not "not on Apple Music": not kept, tried again)
    const rows = (r?.results?.songs?.data || []).map(asRow);
    const M = globalThis.__viviTrackMatcher;
    return rows.length && M ? M.best(rows, target) || null : null;
  }

  async function analysisFor(track) {
    const videoId = String(track?.videoId || '');
    if (!videoId) return { ok: false, why: 'no video id' };
    if (answers.has(videoId)) return answers.get(videoId);
    let song;
    try { song = await findSong(track); } catch (e) { return { ok: false, why: 'Apple lookup failed: ' + (e?.message || e) }; }
    if (!song) return keep(videoId, { ok: false, why: 'not on Apple Music' });
    const r = await ampGet(`/v1/catalog/${STOREFRONT}/audio-analysis`, { ids: song.id }).catch(() => null);
    if (r == null) return { ok: false, why: 'Apple analysis request failed' };   // not kept: a network failure is tried again
    const attrs = (r.data || []).find((d) => d.id === song.id)?.attributes;
    if (!attrs) return keep(videoId, { ok: false, why: `Apple has no analysis for ${song.id}` });
    return keep(videoId, { ok: true, id: song.id, durationSec: song.durationSec, title: song.title, artist: song.artist, attrs });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== 'VIVI_APPLE_ANALYSIS') return undefined;
    analysisFor(msg.track || {}).then(sendResponse, (e) => sendResponse({ ok: false, why: String(e?.message || e) }));
    return true;
  });
})();
