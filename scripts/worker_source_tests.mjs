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
// the singing model's front end and curve against spec/automix/singing-cases.json
async function singing() {
  Object.assign(globalThis, { self: globalThis, __dirname: fileURLToPath(new URL('./', VENDOR)) });   // (the shipped libraries look for them)
  const { VOCAL_MEAN } = await import(SRC + 'cmvn.ts');
  const M = await import(SRC + 'models.ts');
  const { InferenceSession, Tensor, env } = await import('onnxruntime-web/wasm');
  const bytes = (f) => readFileSync(new URL('../src/vendor/automix/' + f, import.meta.url));
  const C = JSON.parse(readFileSync(new URL('../spec/automix/singing-cases.json', import.meta.url), 'utf8'));
  let s = 7;
  const x = Float32Array.from({ length: 16000 }, (_, i) => {
    const t = i / 16000, ph = 2 * Math.PI * 220 * t + 3 * Math.sin(2 * Math.PI * 5.5 * t);
    s = Number((BigInt(s) * 1103515245n + 12345n) & 0x7fffffffn);
    let v = 0.02 * (s / 0x7fffffff * 2 - 1);
    for (let k = 1; k <= 8; k++) v += 0.2 / k * Math.sin(k * ph);
    return i < 14400 ? v : 0;
  });
  const { values, frames } = M.vocalFeatures(x), n = VOCAL_MEAN.length;
  const far = (want, got, at) => Math.max(...Object.entries(want).flatMap(([f, row]) => row.map((v, k) => Math.abs(v - got[f * at + k]))));
  env.wasm.wasmBinary = bytes('ort-wasm-simd-threaded.wasm');
  const model = await InferenceSession.create(bytes('fireredvad_aed.onnx'), { executionProviders: ['wasm'] });
  const probs = (await model.run({ feat: new Tensor('float32', values, [1, frames, n]) })).probs.data;
  const curve = M.sungCurve(Float32Array.from(C.curve.probs.flat()), 4);
  // an answer that is not a number is not sung
  const nan = Math.max(...M.sungCurve(new Float32Array(300).fill(NaN), 4)) === 0;
  // 44.1 kHz to 16 kHz: a tone in the band comes through as it is, one above 8 kHz not at all
  const tone = (hz, sr, len) => Float32Array.from({ length: len }, (_, i) => Math.sin(2 * Math.PI * hz * i / sr));
  const mid = (a) => a.subarray(2000, 14000), want = mid(tone(5000, 16000, 16000));
  const kept = Math.max(...mid(M.to16k(tone(5000, 44100, 44100))).map((v, i) => Math.abs(v - want[i])));
  const cut = Math.max(...mid(M.to16k(tone(9000, 44100, 44100))).map(Math.abs));
  return { frames: frames - C.frames, features: far(C.features, values, n), probs: far(C.probs, probs, 3), curve: Math.max(...C.curve.values.map((v, i) => Math.abs(v - curve[i]))), kept, cut, nan };
}
if (side === 'singing') {
  process.send(await singing(), () => process.exit(0));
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
  const near = sung.frames === 0 && sung.features < 0.001 && sung.probs < 0.01 && sung.curve < 1e-4 && sung.kept < 1e-3 && sung.cut < 1e-3 && sung.nan;
  if (!near) bad++;
  console.log(`${near ? 'ok  ' : 'FAIL'} the singing model against singing-cases.json: features off by ${sung.features.toFixed(5)}, outputs ${sung.probs.toFixed(5)}, curve ${sung.curve.toFixed(6)}, resampler ${sung.kept.toExponential(1)} / ${sung.cut.toExponential(1)}`);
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
