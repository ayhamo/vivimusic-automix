// The analysis worker's source (worker-src/) against the worker the extension ships
// (src/vendor/automix/analysis.worker.js): both analyse the same synthetic songs and must answer the
// same to the last digit. The source runs on the shipped file's own copies of essentia.js and ONNX
// Runtime, so nothing is installed.  node scripts/worker_source_tests.mjs   (Node 23.6+)
import { registerHooks } from 'node:module';
import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyse } from './analysis_worker.mjs';

const VENDOR = new URL('../src/vendor/automix/analysis.worker.js', import.meta.url);
const SRC = new URL('../worker-src/', import.meta.url).href;
const PACKAGES = {
  'essentia.js/dist/essentia-wasm.es.js': 'export { EssentiaWASM } from "shipped:libs";',
  'essentia.js/dist/essentia.js-core.es.js': 'export { Essentia as default } from "shipped:libs";',
  'onnxruntime-web/wasm': 'export { InferenceSession, Tensor, env } from "shipped:libs";',
};
// the shipped file with its two libraries exported; the bundler picks new names for them on every build
function shippedLibs() {
  const js = readFileSync(VENDOR, 'utf8');
  const name = (re) => { const m = re.exec(js); if (!m) throw new Error(`analysis.worker.js: no ${re}`); return m[1]; };
  const wasm = name(/([\w$]+)\.onRuntimeInitialized=\(\)=>/);
  const names = {
    EssentiaWASM: wasm,
    Essentia: name(new RegExp(`new ([\\w$]+)\\(${wasm.replace(/\$/g, '\\$&')}\\)`)),
    InferenceSession: name(/\bInferenceSession:\(\)=>([\w$]+)/),
    Tensor: name(/\bTensor:\(\)=>([\w$]+)/),
    env: name(/\benv:\(\)=>([\w$]+)/),
  };
  return `${js}\nexport { ${Object.entries(names).map(([k, v]) => `${v} as ${k}`).join(', ')} };\n`;
}
registerHooks({
  resolve(spec, ctx, next) {
    if (PACKAGES[spec]) return { url: 'package:' + spec, shortCircuit: true };
    if (spec === 'shipped:libs') return { url: spec, shortCircuit: true };
    if (spec.startsWith('./') && ctx.parentURL?.startsWith(SRC)) return next(spec + '.ts', ctx);
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url.startsWith('package:')) return { format: 'module', source: PACKAGES[url.slice(8)], shortCircuit: true };
    if (url === 'shipped:libs') return { format: 'module', source: shippedLibs(), shortCircuit: true };
    return next(url, ctx);
  },
});

const SR = 44100;
function song(sec, bpm, { from = 0, to = sec, tone = 110 } = {}) {
  let seed = 7;
  const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x3fffffff) - 1;
  const left = new Float32Array(sec * SR), right = new Float32Array(sec * SR), beat = 60 / bpm;
  for (let i = 0; i < left.length; i++) {
    const t = i / SR, k = Math.floor(t / beat), p = t - k * beat, on = t >= from && t < to;
    const kick = on ? Math.exp(-p * 18) * Math.sin(2 * Math.PI * (50 * p + 6 * (1 - Math.exp(-p * 30)))) * (k % 4 ? 0.55 : 0.8) : 0;
    const hatAt = p - beat / 2, hat = on && hatAt > 0 ? Math.exp(-hatAt * 90) * noise() * 0.2 : 0;
    const pad = 0.12 * (Math.sin(2 * Math.PI * tone * t) + Math.sin(2 * Math.PI * tone * 1.2 * t) + Math.sin(2 * Math.PI * tone * 1.5 * t));
    left[i] = kick + hat + pad; right[i] = kick - hat + pad * 0.8;
  }
  const mono22 = new Float32Array(Math.floor(left.length / 2));
  for (let i = 0; i < mono22.length; i++) mono22[i] = (left[2 * i] + right[2 * i] + left[2 * i + 1] + right[2 * i + 1]) / 4;
  return [left, right, mono22];
}
const SONGS = {
  'steady, 124 BPM': [70, 124],
  'a beatless last minute, so the window before it is read': [180, 118, { to: 119, tone: 146.8 }],
};

// each side in a process of its own, at the same time
const side = process.argv[2];
// the singing model's curve and resampler
async function singing() {
  Object.assign(globalThis, { self: globalThis, __dirname: fileURLToPath(new URL('./', VENDOR)) });   // (the shipped libraries look for them)
  const M = await import(SRC + 'models.ts');
  // an answer that is not a number is not sung
  const nan = Math.max(...M.sungCurve(new Float32Array(300).fill(NaN), 4)) === 0;
  // 44.1 kHz to 16 kHz: a tone in the band comes through as it is, one above 8 kHz not at all
  const tone = (hz, sr, len) => Float32Array.from({ length: len }, (_, i) => Math.sin(2 * Math.PI * hz * i / sr));
  const mid = (a) => a.subarray(2000, 14000), want = mid(tone(5000, 16000, 16000));
  const kept = Math.max(...mid(M.to16k(tone(5000, 44100, 44100))).map((v, i) => Math.abs(v - want[i])));
  const cut = Math.max(...mid(M.to16k(tone(9000, 44100, 44100))).map(Math.abs));
  return { kept, cut, nan };
}
// a beat model that loads and then fails: the song says so, and the next song loads the model again
async function failing() {
  const { InferenceSession } = await import('shipped:libs'), out = [], names = { inputNames: ['x'], outputNames: ['beat', 'down'] };
  let made = 0;
  InferenceSession.create = async () => (++made === 1 ? { ...names, run: async () => { throw new Error('no memory'); } }
    : { ...names, run: async ({ x }) => { const none = { data: new Float32Array(x.dims[1]).fill(-9) }; return { beat: none, down: none }; } });
  globalThis.postMessage = (m) => out.push(m);
  console.warn = () => {};
  await import(SRC + 'analysis.worker.ts');
  const ask = async (fileKey, more) => {
    const [left, , mono22] = song(12, 120);
    self.onmessage({ data: { fileKey, samples: left, sampleRate: SR, beatWindows: [{ offsetSec: 0, pcm: mono22 }], ...more } });
    while (!out.some((m) => m.fileKey === fileKey)) await new Promise((r) => setTimeout(r, 20));
    return out.find((m) => m.fileKey === fileKey).result;
  };
  const a = await ask('a'), b = await ask('b', { haveKey: true });
  return a?.noBeatModel === true && a.keyName && b && !('noBeatModel' in b) && made === 2 && b.keyName === null && b.camelot === null && b.bpm === a.bpm;
}
if (side === 'singing') {
  const sung = await singing();
  process.send({ ...sung, failed: await failing() }, () => process.exit(0));
} else if (side) {
  const out = {};
  for (const k in SONGS) out[k] = await analyse(k, ...song(...SONGS[k]), side === 'source' ? SRC + 'analysis.worker.ts' : undefined);
  process.send(out, () => process.exit(0));
} else {
  const run = (s) => new Promise((resolve, reject) => {
    const c = fork(fileURLToPath(import.meta.url), [s]);
    c.on('message', resolve); c.on('exit', (code) => reject(new Error(`${s}: exit ${code}`)));
  });
  const [shipped, source, sung] = await Promise.all([run('shipped'), run('source'), run('singing')]);
  let bad = 0;
  const near = sung.kept < 1e-3 && sung.cut < 1e-3 && sung.nan;
  if (!near) bad++;
  console.log(`${near ? 'ok  ' : 'FAIL'} the singing model: not a number is not sung, resampler ${sung.kept.toExponential(1)} / ${sung.cut.toExponential(1)}`);
  if (!sung.failed) bad++;
  console.log(`${sung.failed ? 'ok  ' : 'FAIL'} a beat model that fails while it runs: the song is marked, the next one loads it again; a key the host has is not looked for`);
  for (const k in SONGS) {
    const x = shipped[k], a = JSON.stringify(x), b = JSON.stringify(source[k]);
    // the models and essentia must really have answered, or two empty results would pass
    const full = x.headBeats?.beats.length > 50 && x.tailBeats && x.vocals.length > 1 && x.keyName;
    if (a !== b || !full) bad++;
    console.log(`${a === b && full ? 'ok  ' : 'FAIL'} ${k}: ${x.bpm?.toFixed(2)} BPM, ${x.headBeats?.beats.length ?? 0} + ${x.tailBeats?.beats.length ?? 0} beats, ${x.vocals.length} vocal windows, ${a.length} characters${a === b ? ' equal' : ' DIFFERENT'}`);
  }
  console.log(bad ? `${bad} failed` : 'the source and the shipped worker agree');
  process.exit(bad ? 1 : 0);
}
