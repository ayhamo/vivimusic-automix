/* Vivimusic Web+ — plus/song-match.js (MAIN world, before ytm-page.js; node for tests)
 *
 * The Spotify transfer: which YouTube Music search result is the wanted song, if any is. A playlist is
 * written to the user's account, so a song that only looks alike (a cover, a live take, another part) is
 * reported as not found instead. It takes the same artist, the same name, the same version and about
 * the same length; the album settles what those leave open. The word lists and title patterns for the
 * versions of a song are adapted from Prism's (GPL-3.0).
 *
 * globalThis.__viviSongMatch = { rows, pick, queries, songTitle, plainText }
 */
(() => {
  'use strict';

  // ── text as it is compared ──
  // spellings of one letter that both services mix
  const SPELLED = { ı: 'i', ß: 'ss', ø: 'o', ς: 'σ', ё: 'е', ة: 'ه', ى: 'ي', ـ: '' };
  const unified = (s) => String(s || '').slice(0, 500).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
    .replace(/&/g, ' and ').replace(/[ıßøςёةىـ]/g, (c) => SPELLED[c]).replace(/[[【「『〈《〔]/g, '(').replace(/[\]】」』〉》〕]/g, ')');
  // Lower case, no punctuation ("AC/DC" is "acdc", "Don't" is "dont"), Latin, Greek, Arabic and Hebrew letters
  // without their marks. Other scripts keep them: they tell words apart there.
  function plainText(s) {
    let out = '', gap = false, bareLetter = false;
    for (const c of unified(s).normalize('NFD')) {
      if (/\p{Mn}/u.test(c)) { if (!bareLetter) out += c; }
      else if (/\p{Mc}/u.test(c)) out += c;
      else if (/[\p{L}\p{Nd}]/u.test(c)) {
        if (gap && out) out += ' ';
        gap = false; bareLetter = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}]/u.test(c); out += c;
      } else if (/[\s\p{Pd}]/u.test(c)) gap = true;
    }
    return out.normalize('NFC');
  }

  // ── a title taken apart ──
  const GUESTS = /\s*\((?:feat|ft|featuring|with)\b\.?[^)]*\)/g;
  const OPEN_GUESTS = /\s(?:feat|ft|featuring)\b\.?\s.*?(?=\s[-–—]\s|\s*\(|$)/;   // "Alpha feat. Guest"
  const PART = /[\s,:]*\b(?:part|pt)\b\.?\s*(\p{Nd}+|[ivx]+)(?=\s*(?:$|[),:]|[-–—]\s|\())/gu;   // "Alpha, Pt. 2"
  const BRACKETS = /\s*\([^)]*\)/g;
  const ENDING = /\s+[-–—]\s+.*$/;
  const YEAR = /\b(?:19|20)\d\d\b/;
  const ROMAN = new Map(['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'].map((w, i) => [w, String(i + 1)]));
  const REMASTER = ['remaster', 'remastered', 'remasterizado', 'remasterise'];
  // ("mix" alone is missing on purpose: an "Original Mix" is the song itself)
  const VERSIONS = {
    live: ['live', 'en vivo', 'ao vivo', 'en directo', 'concert'],
    acoustic: ['acoustic', 'acustico', 'acoustique', 'akustik', 'stripped'],
    demo: ['demo'],
    remix: ['remix', 'rmx', 'vip mix', 'rework', 'flip'],
    edit: ['edit'],
    extended: ['extended', 'club mix'],
    instrumental: ['instrumental'],
    unplugged: ['unplugged'],
    acapella: ['acapella', 'a cappella'],
    orchestral: ['orchestral', 'symphonic'],
    rerecorded: ['taylors version', 'rerecorded', 're recorded'],
    'sped up': ['sped up', 'speed up', 'nightcore'],
    slowed: ['slowed', 'reverb'],
    karaoke: ['karaoke', 'made famous'],
    cover: ['cover'],
    tribute: ['tribute'],
    '8d': ['8d'],
  };
  // what brackets say without making it another song
  const PLAIN = new Set([...Object.values(VERSIONS).flat(), ...REMASTER].flatMap((p) => p.split(' ')).concat(('version edition original album single explicit '
    + 'clean mono stereo deluxe bonus track radio mix official oficial officiel hd hq 4k audio video music mv lyric lyrics visualizer the from vault at in').split(' ')));
  const says = (notes, phrases) => phrases.some((p) => notes.some((n) => ` ${n} `.includes(` ${p} `)));

  /** credits: the title's artists, which tell "(with Guest)" from "(With Me)" and "Artist - Alpha" from "Alpha - Live". */
  function songTitle(title, credits = []) {
    const own = namesOf(credits);
    const isOwn = (s) => [...namesOf([s])].some((n) => own.has(n));
    const said = [];   // part numbers
    let text = unified(title).replace(GUESTS, (g) => (/^\s*\(with\b/.test(g) && !isOwn(guestOf(g)) ? g : ''))
      .replace(OPEN_GUESTS, '').replace(PART, (_, n) => { said.push(ROMAN.get(n) || String(Number(n) || n)); return ''; });
    const lead = /^(.+?)\s[-–—]\s(?=\S)/.exec(text);
    if (lead && own.has(plainName(lead[1]))) text = text.slice(lead[0].length);
    const bare = text.replace(BRACKETS, '');
    const notes = [...(text.match(BRACKETS) || []), ...(bare.match(ENDING) || [])].map(plainText);
    const words = notes.filter((n) => !n.startsWith('from ')).flatMap((n) => n.split(' '));
    const remaster = says(notes, REMASTER);
    return {
      name: plainText(bare.replace(ENDING, '')) || plainText(title) || unified(title).trim(),
      // read from the notes only, so "Live Forever" isn't live
      // ("Unplugged" says live too; a radio edit is apart, some call the song itself that)
      versions: Object.keys(VERSIONS).filter((v) => v !== 'edit' && says(notes, v === 'live' ? [...VERSIONS.live, ...VERSIONS.unplugged] : VERSIONS[v])).join(),
      edit: says(notes, VERSIONS.edit),
      remaster,
      remasterYear: remaster ? notes.map((n) => YEAR.exec(n)?.[0]).find(Boolean) || '' : '',
      // "(Part 1)" and "(Part 2)" are two songs; a year is about the release
      parts: [...new Set([...said, ...words.filter((w) => ROMAN.has(w) || (/^\p{Nd}+$/u.test(w) && !/^(?:19|20)\d\d$/.test(w))).map((w) => ROMAN.get(w) || w)])].sort().join(),
      // "삐그덕 (seesaw)" and "春が灯り - When Spring Glows" have two names
      others: notes.filter((n) => n && !n.split(' ').every((w) => PLAIN.has(w) || /^\p{Nd}+$/u.test(w))),
      unknown: [...new Set(words.filter((w) => w && !PLAIN.has(w) && !/^\p{Nd}+$/u.test(w)))],
    };
  }

  // ── artists ──
  const GUEST_WORDS = /\s+(?:feat\.?|ft\.?|featuring)\s+|\s*;\s*/i;
  const NAME_BREAK = /\s*(?:,|&|•|\s+x\s+|\s+and\s+)\s*/i;
  const short = (s) => String(s).slice(0, 500).replace(/\s+/g, ' ');
  const plainName = (n) => plainText(short(n).replace(/ - Topic$/i, '')).replace(/^the /, '').replace(/ /g, '');
  // every name a credit may mean: whole ("Earth, Wind & Fire" is one), and its parts
  const namesOf = (credits) => new Set(credits.flatMap((c) => [c, ...short(c).split(GUEST_WORDS).flatMap((p) => [p, ...p.split(NAME_BREAK)])]).map(plainName).filter(Boolean));
  const guestOf = (g) => g.replace(/^\s*\(?(?:feat|ft|featuring|with)\b\.?\s*|\)$/g, '');
  const guestsOf = (title) => [...(unified(title).match(GUESTS) || []), OPEN_GUESTS.exec(unified(title).replace(GUESTS, ''))?.[0]].filter(Boolean).map(guestOf);
  // a credit's own names, without taking "Earth, Wind & Fire" apart
  const wholeNames = (credits) => new Set(credits.flatMap((c) => short(c).split(GUEST_WORDS)).map(plainName).filter(Boolean));
  const creditsOf = (t) => (t.artists?.length ? t.artists : [t.artist]).filter(Boolean);

  // ── a search answer's rows ──
  // ("3:45", "3.45" in some languages, Arabic, Persian and Indic digits)
  const digits = (s) => s.replace(/[٠-٩۰-۹०-९০-৯]/g, (c) => c.charCodeAt(0) - [0x9e6, 0x966, 0x6f0, 0x660].find((z) => c.charCodeAt(0) >= z));
  const seconds = (s) => (/^\d+(?:[:.]\d\d)+$/.test(digits(s)) ? digits(s).split(/[:.]/).reduce((a, x) => a * 60 + Number(x), 0) : 0);
  function row(r) {
    if (/GREY_OUT/.test(r.musicItemRendererDisplayPolicy || '')) return null;   // can't be played
    const cols = (r.flexColumns || []).map((c) => c?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []);
    const watch = r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint
      || (cols[0] || []).map((x) => x?.navigationEndpoint?.watchEndpoint).find((w) => w?.videoId);
    const videoId = r.playlistItemData?.videoId || watch?.videoId;
    if (!videoId) return null;
    const artists = [], loose = [];
    let album = '', length = 0;
    // the second column is "Artist & Artist • Album • 3:45"; an artist without a page has no link
    let group = 0;
    for (const x of cols[1] || []) {
      const text = String(x?.text || ''), id = x?.navigationEndpoint?.browseEndpoint?.browseId || '';
      if (text.trim() === '•') { group++; continue; }
      if (id.startsWith('MPRE')) album = text;
      else if (id) artists.push(text);
      else if (seconds(text)) length = seconds(text);
      else if (!group && text.trim() && !/^\s.*\s$/.test(text)) loose.push(text);   // (" & ", " und " stand between two)
    }
    const type = watch?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType || '';
    return {
      videoId, album,
      title: (cols[0] || []).map((x) => x?.text || '').join(''),
      artists: [...artists, ...loose.map((x) => x.replace(/^[\s,&]+|[\s,&]+$/g, '')).filter(Boolean)],
      durationMs: length * 1000,
      video: !!type && type !== 'MUSIC_VIDEO_TYPE_ATV',
      explicit: (r.badges || []).some((b) => b?.musicInlineBadgeRenderer?.icon?.iconType === 'MUSIC_EXPLICIT_BADGE'),
    };
  }
  function rows(data) {
    const out = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      const r = n.musicResponsiveListItemRenderer;
      if (r) { const x = row(r); if (x) out.push(x); return; }
      Object.values(n).forEach(walk);
    };
    walk(data?.contents);
    return out;
  }

  // ── the judgement ──
  // YouTube Music rounds to seconds, and a release can carry a second or two more silence
  const SAME_MS = 3000, NEAR_MS = 10000, SAME_SECOND_MS = 1000;
  const letters = (s) => /\p{L}/u.test(s), latin = (s) => /\p{Script=Latin}/u.test(s);
  const otherScript = (a, b) => letters(a) && letters(b) && latin(a) !== latin(b);
  const joined = (s) => s.replace(/ /g, '');   // "Ob-La-Di" and "Ob La Di"
  const alike = (a, b) => !!a && joined(a) === joined(b);
  const shared = (a, b) => [...a].some((x) => b.has(x));

  /**
   * The row that is `wanted` ({ song, artist | artists, album, durationMs, explicit }), or null when none is.
   * guess: the first row may be it although neither its name nor its artist can be read (another script).
   */
  function pick(wanted, found, guess = false) {
    const credits = creditsOf(wanted), t = songTitle(wanted.song, credits);
    if (!t.name) return null;
    const guests = guestsOf(wanted.song), album = songTitle(wanted.album || '').name;
    const whole = wholeNames([...credits, ...guests]), parts = namesOf([...credits, ...guests]), main = wholeNames(credits.slice(0, 1));
    let best = null;
    found.forEach((r, at) => {
      const f = songTitle(r.title, r.artists);
      const off = wanted.durationMs > 0 && r.durationMs > 0 ? Math.abs(wanted.durationMs - r.durationMs) : null;
      const sameLength = off !== null && off <= SAME_MS;
      const rowAlbum = songTitle(r.album || '').name, sameAlbum = alike(rowAlbum, album);
      const sameName = alike(f.name, t.name);
      const alsoNamed = !sameName && (f.others.some((n) => alike(n, t.name)) || t.others.some((n) => alike(n, f.name)));
      // a guest that only the row's title names proves nothing: a cover repeats the title
      const surely = shared(wholeNames(r.artists), whole) || shared(wholeNames(guestsOf(r.title)), main);
      const sameArtist = surely || shared(namesOf(r.artists), parts);
      if (f.versions !== t.versions || (f.parts && t.parts && f.parts !== t.parts)) return;
      if (off !== null && off > NEAR_MS) return;
      // two concerts, two remixers, two movements: both titles say something, and nothing of it is the same
      const words = (x, y) => new Set(x.unknown.filter((w) => !y.name.split(' ').includes(w)));
      const saysT = words(t, f), saysF = words(f, t);
      const apart = saysT.size && saysF.size && !shared(saysT, saysF) && !otherScript([...saysT].join(), [...saysF].join());
      if (apart && !alsoNamed && (t.versions || off === null || off > SAME_SECOND_MS)) return;
      if (sameName && sameArtist) {
        // a word only one title has may name another song, half an artist another artist: only the length can tell
        const known = new Set([t.name, f.name, ...[...credits, ...r.artists].map(plainText)].flatMap((n) => n.split(' ')));
        const extra = [...saysT, ...saysF].some((w) => !known.has(w) && !(saysT.has(w) && saysF.has(w)));
        const unclear = extra || !surely || f.parts !== t.parts || f.edit !== t.edit || (t.versions && (off !== null || f.others.join() !== t.others.join()));
        if (unclear && !sameLength) return;
      } else {
        // the same recording under its other name, in another script, or under the artist's other name
        if (!sameLength) return;
        const nameScript = otherScript(f.name, t.name), artistScript = otherScript(r.artists.join(), credits.join());
        const nameFits = sameName || alsoNamed, first = at === 0 && !r.video && off <= SAME_SECOND_MS;
        // (a single's album is only the song's name again: a cover's has it too)
        const albumTells = sameAlbum && !alike(album, t.name) && !alike(rowAlbum, f.name);
        if (!(nameFits && (sameArtist || artistScript))
          && !(nameFits && !r.video && albumTells)
          && !(sameArtist && !r.video && sameAlbum && nameScript)
          && !(nameScript && first && (sameArtist || (guess && artistScript)))) return;
      }
      const nameReads = sameName || alsoNamed;
      // smaller is better, the first difference decides; the search's own order comes last
      const rank = [
        sameName && sameArtist ? 0 : nameReads ? 1 : 2,
        f.others.join() === t.others.join() ? 0 : 1,
        sameLength ? 0 : 1,
        r.video ? 1 : 0,
        f.remaster === t.remaster && f.remasterYear === t.remasterYear ? 0 : 1,
        f.parts === t.parts ? 0 : 1,
        f.edit === t.edit ? 0 : 1,
        sameAlbum ? 0 : 1,
        wanted.explicit === undefined || r.explicit === !!wanted.explicit ? 0 : 1,
        nameReads ? 0 : at,   // a name that can't be read: the search knows better than the length
        off === null ? NEAR_MS : off,
        at,
      ];
      const first = best ? rank.findIndex((x, i) => x !== best.rank[i]) : -1;
      if (!best || (first >= 0 && rank[first] < best.rank[first])) best = { row: r, rank };
    });
    return best?.row || null;
  }

  /** What to search for, one after the other until something fits. */
  function queries(t) {
    const main = creditsOf(t)[0] || '';
    const all = [`${t.artist || main} ${t.song}`, `${songTitle(t.song, creditsOf(t)).name} ${main}`].map((q) => q.trim().replace(/\s+/g, ' '));
    return [...new Map(all.map((q) => [q.toLowerCase(), q])).values()];
  }

  globalThis.__viviSongMatch = { rows, pick, queries, songTitle, plainText };
})();
