// Vivimusic Web+: the lyrics rules (spec/lyrics/lyrics.md) as pure functions, for the lyrics panel
// (src/plus/lyrics-ui-plus.js) and scripts/lyrics_cases_tests.mjs. Times in ms.
// activeLines, sides, gaps and the reading of an LRC file's offset are adapted from Metrolist (GPL-3.0);
// the first three go back to YouLyPlus (MIT).
'use strict';

(() => {
  /** §2.1: lines change this far ahead of the voice (500 + 160). */
  const LEAD_MS = 660;
  /** §2.2: overlaps shorter than this are timing noise, not two voices (LINE_OVERLAP_MIN_MS). */
  const OVERLAP_MIN_MS = 250;

  /**
   * The lines active at [pos] (§2.1-2.2):
   * a line is active from position + lead reaching its start; it ends at its end, or when the next line is active by
   * the same rule. A line starting while another is still active (a duet) uses the shorter overlap lead,
   * max(250, lead - 150) word-synced or max(250, lead - 250) line-synced, and both are active. An overlap under 250 is
   * trimmed. lines: [{ start, end }] in order; opts: { wordSynced, leadMs (0: "lyrics by real timing") }.
   * Answers the active lines' indices, in order.
   */
  const activeLines = (lines, pos, opts) => activeAt(trimmed(lines), pos, opts);
  /** The lines' times with the short overlaps trimmed: the same at every position, so the panel keeps them per song. */
  function trimmed(lines) {
    return (Array.isArray(lines) ? lines : []).map((l, i, all) => {
      const next = all[i + 1];
      let end = Number(l.end);
      if (next && end > next.start && end - next.start < OVERLAP_MIN_MS) end = Number(next.start);
      return { start: Number(l.start), end };
    });
  }
  /** activeLines on lines already trimmed. */
  function activeAt(items, pos, opts = {}) {
    const lead = opts.leadMs ?? LEAD_MS;
    const predictive = pos + lead;
    const overlapTime = pos + (lead > 0 ? Math.max(OVERLAP_MIN_MS, lead - (opts.wordSynced ? 150 : 250)) : 0);
    const out = [];
    let maxEnd = -Infinity;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const startCheck = out.length && it.start < maxEnd ? overlapTime : predictive;
      if (it.start > startCheck && it.start > predictive) break;
      const next = items[i + 1];
      const endCheck = next && next.start < it.end ? overlapTime
        : next && predictive >= next.start ? predictive
          : pos;
      if (startCheck >= it.start && endCheck < it.end) {
        out.push(i);
        if (it.end > maxEnd) maxEnd = it.end;
      }
    }
    return out;
  }

  /**
   * §3.1-3.2: the offsets add up; the lyrics run at the player's position plus the offset (a positive one shows them
   * earlier), and a seek by lyrics goes to the lyric's time minus the offset, never below 0.
   */
  function offsetOf(songMs, globalMs, playerMs, lyricMs) {
    const offset = (Number(songMs) || 0) + (Number(globalMs) || 0);
    const lyrics = playerMs + offset;
    return { offset, lyrics, seekTo: Math.max(0, (lyricMs ?? lyrics) - offset) };
  }

  /**
   * The sides of a duet (§5.2): ids per line (null: no
   * singer), types { id: 'person' | 'group' | 'other' } (else from the id: v1000 / g… a group, v2000 / o… other),
   * respect: the sides setting. Answers 'left' | 'right' | 'center' per line.
   */
  function sides(ids, types = {}, respect = true) {
    const out = [];
    let left = true, last = null, right = 0, total = 0;
    for (const id of ids) {
      let a = 'center';
      if (id != null) {
        const t = types[id];
        const type = t === 'group' ? 'group' : t === 'other' ? 'other' : t ? 'person'
          : id === 'v1000' || id.startsWith('g') ? 'group' : id === 'v2000' || id.startsWith('o') ? 'other' : 'person';
        if (type !== 'group' && respect) {
          if (last == null) left = type !== 'other';
          else if (id !== last) left = !left;
          last = id;
          a = left ? 'left' : 'right';
        }
      }
      if (a !== 'center') { total++; if (a === 'right') right++; }
      out.push(a);
    }
    if (respect && total > 0 && right / total >= 0.85) return out.map((a) => (a === 'left' ? 'right' : a === 'right' ? 'left' : a));
    return out;
  }

  /** §6.1: a gap is this long or more without a line (LYRICS_GAP_MIN_MS); §6.2: shown this far ahead (HIGHLIGHT_LOOK_AHEAD_MS). */
  const GAP_MIN_MS = 7000, GAP_AHEAD_MS = 190;

  /**
   * The instrumental gaps (§6.1): an intro from 0 to the first line - 800 when that
   * line starts at 7000 or later; between lines, from the latest end so far + 310 to the next start - 800, when they
   * are 7000 or more apart. lines: [{ start, end }] in order. Answers [[start, end], ...] with each gap's line index
   * after it ([start, end, before]). A line with timed words starts at its first word when that is earlier than
   * its tag (words with end > start).
   */
  const lineStart = (l) => {
    const w = Array.isArray(l.words) ? l.words.filter((x) => x.end > x.start).map((x) => x.start) : [];
    return w.length ? Math.min(l.start, ...w) : l.start;
  };
  function gaps(lines) {
    const list = Array.isArray(lines) ? lines : [];
    const out = [];
    if (list.length && lineStart(list[0]) >= GAP_MIN_MS) out.push([0, lineStart(list[0]) - 800, 0]);
    let lastEnd = null;
    list.forEach((l, i) => {
      const s = lineStart(l);
      if (lastEnd != null && s - lastEnd >= GAP_MIN_MS) out.push([lastEnd + 310, s - 800, i]);
      lastEnd = Math.max(lastEnd ?? 0, l.end);
    });
    return out;
  }

  /**
   * An LRC file's own [offset:+/-N] (§3.5): the last such tag on a line of its own, in ms,
   * taken from every line and word time, none below 0 (the LRC standard: a positive offset shows the lyrics earlier).
   * A leading BOM doesn't hide a first-line tag.
   * result: a parsed { mode, lines } (lines [{ start, end, words? }]); answers it shifted, or as it was.
   */
  const LRC_OFFSET_RE = /^[ \t]*\[offset:[ \t]*([+-]?\d+)[ \t]*\][ \t]*\r?$/gim;
  function lrcOffsetMs(text) {
    const all = [...String(text ?? '').replace(/^﻿/, '').matchAll(LRC_OFFSET_RE)];
    const n = all.length ? parseInt(all[all.length - 1][1], 10) : 0;
    return Number.isFinite(n) ? n : 0;
  }
  function withLrcOffset(result, text) {
    const off = lrcOffsetMs(text);
    if (!off || !result || !Array.isArray(result.lines)) return result;
    // lyrics.md §3.5: the LRC standard, a positive offset shows the lyrics earlier
    const t = (x) => (Number.isFinite(x) ? Math.max(0, x - off) : x);
    const span = (o) => ({ ...o, start: t(o.start), end: t(o.end) });
    return {
      ...result,
      lines: result.lines.map((l) => ({
        ...span(l),
        ...(Array.isArray(l.words) ? { words: l.words.map((w) => ({ ...span(w), ...(Array.isArray(w.syllables) ? { syllables: w.syllables.map(span) } : {}) })) } : {}),
      })),
    };
  }

  /**
   * A line of notes or marks alone ("♪", no letter or digit in any script) is not sung (§11.9): left out, so
   * the instrumental gap shows there. An answer { mode, lines } with no other line is no lyrics (null), and so
   * is one that only says the song has no singing.
   */
  const isSung = (l) => /[\p{L}\p{N}]/u.test(String(l?.text ?? '') + (Array.isArray(l?.words) ? l.words.map((w) => w.text).join('') : ''));
  // KuGou's and QQ Music's text for a song without singing: "Pure music, please enjoy"
  const NO_SINGING = /^[(（[【]?(?:[此本该該]歌曲[为為])?(?:[没沒]有填[词詞]的)?(?:[纯純]音[乐樂])[\s,，、。.]*[请請][您你]?欣[赏賞][\s。.!！~～]*[)）\]】]?$/;
  const lineText = (l) => String(l?.text || (Array.isArray(l?.words) ? l.words.map((w) => w.text).join('') : '')).trim();
  // (alone, or after credits like "作曲：…" and at most two other lines: the title, the artist)
  function saysNoSinging(result) {
    const texts = (Array.isArray(result?.lines) ? result.lines : []).filter(isSung).map(lineText);
    return NO_SINGING.test(texts.at(-1) ?? '') && texts.slice(0, -1).filter((t) => !/[:：]/.test(t)).length <= 2;
  }
  function sungOnly(result) {
    if (!result || !Array.isArray(result.lines)) return result;
    const lines = result.lines.filter(isSung);
    return !lines.length || saysNoSinging(result) ? null : lines.length === result.lines.length ? result : { ...result, lines };
  }

  // ── an LRCLIB search answers with anything alike: which row is the song (lyrics.md §11.10) ──
  const plain = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const baseTitle = (s) => plain(String(s ?? '').replace(/\s*[([][^)\]]*[)\]]/g, ' ').replace(/\s+-\s+[^-]*\b(remaster(ed)?|version|edit|mix)\b.*$/i, '')) || plain(s);
  const OTHER_TAKE = /\b(live|remix|acoustic|instrumental|karaoke|cover|demo|unplugged|sped up|speed up|slowed|nightcore)\b/g;
  const sameTitle = (row, song, raw) => {
    if (plain(row) !== plain(song) && baseTitle(row) !== baseTitle(song)) return false;
    const has = ` ${plain(raw || song)} `;
    return (plain(row).match(OTHER_TAKE) ?? []).every((w) => has.includes(` ${w} `));   // a live cut or a remix only for one
  };
  const artistNames = (s) => String(s ?? '').split(/\s*[,&+;•/]\s*|\s+(?:feat\.?|ft\.?|featuring|with|and|x)\s+/i).map(plain).filter(Boolean);
  const sameArtist = (row, want) => {
    const a = artistNames(row), b = artistNames(want);
    return (!!plain(row) && plain(row) === plain(want)) || a.some((x) => b.includes(x));
  };
  const wordsOf = (r) => new Set(plain(r.plainLyrics || String(r.syncedLyrics ?? '').replace(/\[[^\]]*\]/g, ' ')).split(' ').filter(Boolean));
  const sameText = (a, b) => {
    const x = wordsOf(a), y = wordsOf(b), both = [...x].filter((w) => y.has(w)).length;
    return both >= 0.5 * Math.min(x.size, y.size);
  };
  const TIMED_SEC = 10, TITLE_ONLY_SEC = 3, PLAIN_PART = 0.4;
  /**
   * The row of an LRCLIB search that is the track { song, artist, rawSong?, rawArtist?, duration? }: the same title
   * and one of its artists; without an artist (the last try, by the title alone) the same title within 3 s,
   * and none when the search holds other songs of that title (a cover, with the same words, is no other song).
   * { row, timed }: timed false when its length is over 10 s off, so only its plain text fits. null: none is the song.
   */
  function pickLrclib(rows, track) {
    const sec = Number(track?.duration) || 0, artist = plain(track?.artist) ? track.artist : null;
    if (!Array.isArray(rows) || (!artist && !sec)) return null;
    const off = (r) => (sec ? Math.abs((Number(r.duration) || 0) - sec) : 0);
    const fits = rows.filter((r) => r && (r.syncedLyrics || r.plainLyrics || r.instrumental) && sameTitle(r.trackName, track.song, track.rawSong)
      && (artist ? sameArtist(r.artistName, artist) && off(r) <= Math.max(TIMED_SEC, sec * PLAIN_PART) : off(r) <= TITLE_ONLY_SEC));
    const rank = (r) => [artist || sameArtist(r.artistName, track.rawArtist) ? 0 : 1, off(r) <= TIMED_SEC ? 0 : 1, r.syncedLyrics ? 0 : r.plainLyrics ? 1 : 2, off(r)];
    let best = null;
    for (const r of fits) {
      if (!best) { best = r; continue; }
      const a = rank(r), b = rank(best), i = a.findIndex((x, k) => x !== b[k]);
      if (i >= 0 && a[i] < b[i]) best = r;
    }
    if (best && !artist && !sameArtist(best.artistName, track.rawArtist)
      && rows.some((r) => r && (r.syncedLyrics || r.plainLyrics) && sameTitle(r.trackName, track.song, track.rawSong) && !sameText(r, best))) return null;
    return best && { row: best, timed: off(best) <= TIMED_SEC };
  }

  /** How long a "too many requests" answer asks to wait, in ms: its Retry-After (seconds or a date), else a minute; at most an hour. */
  function retryAfterMs(header, now = Date.now()) {
    const s = String(header ?? '').trim();
    const ms = /^\d+$/.test(s) ? Number(s) * 1000 : s ? Date.parse(s) - now : NaN;
    return ms > 0 ? Math.min(ms, 3600e3) : 60e3;
  }

  const api = { LEAD_MS, activeLines, trimmed, activeAt, offsetOf, sides, gaps, GAP_AHEAD_MS, lrcOffsetMs, withLrcOffset, sungOnly, saysNoSinging, pickLrclib, retryAfterMs };
  globalThis.__viviLyricsRules = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
