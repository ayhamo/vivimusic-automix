// Names and lyrics in other scripts than Latin: names compared for lrc.red and Apple's covers, the storage keys per
// song, Korean read aloud, and KuGou's and QQ Music's "no singing" text. No network.
//
//   node --test scripts/other_scripts_tests.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const between = (s, from, to) => { const a = s.indexOf(from), b = s.indexOf(to, a + from.length); assert.ok(a >= 0 && b > a, `${from} .. ${to}`); return s.slice(a, b); };

const lrc = vm.createContext({ console, chrome: { runtime: { onMessage: { addListener() {} } } }, setTimeout, clearTimeout, AbortController });
vm.runInContext(src('lrcred.js') + '\nthis.t = { norm: lrcredNorm, artistOk: lrcredArtistOk, score: lrcredScore, resolve: resolveIsrcs };', lrc);
const L = lrc.t;
const apple = vm.createContext({});
vm.runInContext(between(src('apple-canvas.js'), 'function normalizeForComparison', 'const BLACKLIST_WORDS') + '\nthis.t = { norm: normalizeForComparison, match: artistMatches };', apple);
const A = apple.t;

test('names keep the letters of every script, and Latin accents still go', () => {
  for (const norm of [L.norm, A.norm]) {
    assert.equal(norm('Beyoncé – Déjà Vu!'), 'beyonce deja vu');
    assert.equal(norm('ガラス'), 'ガラス');
    assert.equal(norm('한국 노래'), '한국 노래');
    assert.equal(norm('ｶﾞﾗｽ'), 'ガラス');
    assert.equal(norm('أغنية، جديدة'), 'أغنية جديدة');
    assert.equal(norm('Песня №1'), 'песня no1');
    assert.notEqual(norm('かき'), norm('がぎ'));
    assert.equal(norm('!!!'), '!!!');
    assert.equal(norm(''), '');
    assert.notEqual(norm('❤️'), norm('✌️'));
  }
  assert.equal(L.norm('ガラス (Live)'), 'ガラス');
});

test('lrc.red: two different titles are not the same song', () => {
  const t = { song: '青い空', artist: '山田', duration: 200 };
  assert.ok(L.score(t, '青い空', '山田', 200) >= 30);
  assert.ok(L.score(t, '赤い花', '山田', 200) <= 0);
  assert.ok(L.score({ ...t, song: '' }, '', '山田', 200) <= 0, 'two empty titles');
  assert.ok(L.score(t, '青い空', '鈴木', 200) < L.score(t, '青い空', '山田', 200), 'the artist whose name fits comes first');
  assert.equal(L.score(t, '青い空', '鈴木', 210), -Infinity);
  assert.ok(L.score({ ...t, artist: '周杰倫' }, '青い空', '周杰伦', 201) > 0, 'one artist, traditional and simplified');
  assert.equal(L.score({ song: 'Rain', artist: 'Ann', duration: 200 }, 'Rain', 'Bob', 200), -Infinity);
  assert.ok(L.score({ song: 'Rain', artist: 'Ann', duration: 200 }, 'Rain', 'Ann', 200) >= 30);
});

test('lrc.red: an artist written in another script needs the same title and length', () => {
  const t = { song: 'Lemon', artist: '山田', duration: 200 };
  assert.ok(L.score(t, 'Lemon', 'Yamada', 201) > 0);
  assert.equal(L.score(t, 'Lemon', 'Yamada', 215), -Infinity);
  assert.equal(L.score(t, 'Lemon Tree', 'Yamada', 200), -Infinity);
  assert.equal(L.score({ ...t, duration: null }, 'Lemon', 'Yamada', 200), -Infinity, 'no length to go by');
});

test('lrc.red: the codes of one song are not given to another of the same length', async () => {
  const songs = { 青い空: 'JPAA02500001', 赤い花: 'JPAA02500002' };
  lrc.ampGet = async (_p, q) => ({ results: { songs: { data: Object.entries(songs).filter(([n]) => q.term.includes(n)).map(([name, isrc]) => ({ attributes: { name, isrc, artistName: '山田', durationInMillis: 200000 } })) } } });
  assert.deepEqual([...await L.resolve({ song: '青い空', artist: '山田', duration: 200 })], ['JPAA02500001']);
  assert.deepEqual([...await L.resolve({ song: '赤い花', artist: '山田', duration: 200 })], ['JPAA02500002']);
});

test('Apple covers: an artist of any script matches itself only', () => {
  for (const n of ['米津玄師', '아이유', 'فيروز', 'Кино', 'Beyoncé']) assert.equal(A.match(n, n), true, n);
  assert.equal(A.match('米津玄師', '宇多田'), false);
  assert.equal(A.match('아이유, Suga', 'Suga & 아이유'), true);
  assert.equal(A.match('Jay Chou 周杰倫', 'Jay Chou'), true);
  assert.equal(A.match('BTS', 'BTS (방탄소년단)'), true);
  assert.equal(A.match('Jay Chou 周杰倫', 'Jolin Tsai 蔡依林'), false);
  assert.equal(A.match('', ''), false);
});

test('Saved per song: other scripts get their own key, Latin names keep theirs', () => {
  const ctx = vm.createContext({});
  vm.runInContext("const OFFSET_DB_PFX = 'o_', EXCLUDED_DB_PFX = 'x_';" + between(src('lyrics-ui.js'), '  function songDbKey', '\n  function loadOffset')
    + between(src('lyrics-ui.js'), '  function excludedDbKey', '\n  function loadExcludedProviders') + '\nthis.t = { offsetDbKey, excludedDbKey };', ctx);
  const { excludedDbKey: x, offsetDbKey: o } = ctx.t;
  assert.notEqual(x({ artist: '山田', song: '青い空' }), x({ artist: '鈴木', song: '赤い花' }));
  assert.notEqual(o({ artist: '山田', song: '青い空' }, 'LRCLIB'), o({ artist: '鈴木', song: '赤い花' }, 'LRCLIB'));
  const old = (raw) => raw.replace(/[^a-z0-9]/gi, '_').slice(0, 110);
  for (const [artist, song] of [['Beyoncé', 'Déjà Vu'], ['Sigur Rós', 'Hoppípolla (Live) – 2'], ["Israel Kamakawiwoʻole", 'E Ala Ē']]) {
    assert.equal(x({ artist, song }), 'x_' + old(`${artist}—${song}`));
    assert.equal(o({ artist, song }, 'LRCLIB'), 'o_' + old(`${artist}—${song}—LRCLIB`));
  }
});

test('Korean: ㅎ before ㅅ is silent', () => {
  const w = { addEventListener() {} }, ctx = vm.createContext({ window: w, console });
  w.window = w;
  vm.runInContext(src('romanize.js'), ctx);
  const say = (s) => ctx.window.__viviRoman._internals.romanizeHangulRun(s).join('');
  assert.equal(say('좋습니다'), 'joseumnida');
  assert.equal(say('많습니다'), 'manseumnida');
  assert.equal(say('싫습니다'), 'silseumnida');
  assert.equal(say('좋다'), 'jota');
  assert.equal(say('좋아'), 'joa');
  assert.equal(say('못해'), 'motae');
});

test('"Pure music, please enjoy" is no lyrics; a song that sings those words is', () => {
  const ctx = vm.createContext({}); ctx.window = ctx; ctx.globalThis = ctx;
  vm.runInContext(src('plus/lyrics-rules.js'), ctx);
  const sung = (...t) => ctx.__viviLyricsRules.sungOnly({ mode: 'line', lines: t.map((text) => ({ text })) });
  assert.equal(sung('纯音乐，请欣赏'), null);
  assert.equal(sung('純音樂，請欣賞'), null);
  assert.equal(sung('此歌曲为没有填词的纯音乐，请您欣赏'), null);
  assert.equal(sung('作曲：山田', '', '纯音乐，请欣赏'), null);
  assert.equal(sung('Croatian Rhapsody - Maksim', '作曲 Maksim', '纯音乐，请欣赏'), null);
  assert.equal(sung('纯音乐，请欣赏', '我爱你').lines.length, 2);
  assert.equal(sung('一', '二', '三', '纯音乐，请欣赏').lines.length, 4);
  assert.equal(sung('我爱纯音乐').lines.length, 1);
});
