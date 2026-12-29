/* Vivimusic Web+ — automix/split.worker.js  (a module Worker of the hidden analysis frame, split-host.js)
 *
 * Runs htdemucs on the graphics card: 7.8 s of 44.1 kHz stereo in, drums, bass, the rest and the
 * voice out. The model takes the sound and its spectrum and gives back a spectrum and a sound per
 * part, whose sum is the part; the spectrum and its way back are worked out here. It comes in 21
 * pieces run one after another, so the page can draw between them.
 */
import * as ort from '../vendor/automix/ort.webgpu.bundle.min.mjs';

const SEG = 343980, N = 4096, HOP = 1024, BINS = 2048, FRAMES = 336, PAD = 1536;
const STEMS = ['drums', 'bass', 'other', 'vocals'];
// The first piece's levelling loses its precision on the graphics card (the model's own instructions)
const ON_CPU = ['/ReduceMean', '/Sub', '/Pow', '/ReduceMean_1', '/Clip', '/Sqrt', '/Add', '/Div',
  '/ReduceMean_2', '/Sub_1', '/Pow_1', '/ReduceMean_3', '/Clip_1', '/Sqrt_1', '/Add_1', '/Div_1'];

const hann = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
const NORM = 1 / Math.sqrt(N);
// each stage's cosines and sines in the order it reads them
const TURNS = [];
for (let half = 1; half < N; half <<= 1) TURNS.push([Math.cos, Math.sin].map((f) => Float64Array.from({ length: half }, (_, k) => f((2 * Math.PI * (k * (N / 2 / half))) / N))));
const rev = Uint16Array.from({ length: N }, (_, i) => { let r = 0; for (let b = 0; b < 12; b++) r |= ((i >> b) & 1) << (11 - b); return r; });

// In place; sign -1 forward, +1 back
function fft(re, im, sign) {
  for (let i = 0; i < N; i++) {
    const j = rev[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (const [cosT, sinT] of TURNS) {
    const half = cosT.length;
    for (let o = 0; o < N; o += 2 * half) {
      for (let k = 0; k < half; k++) {
        const i = o + k, j = i + half, c = cosT[k], s = sign * sinT[k], x = re[j], y = im[j], a = x * c - y * s, b = x * s + y * c, u = re[i], v = im[i];
        re[j] = u - a; im[j] = v - b; re[i] = u + a; im[i] = v + b;
      }
    }
  }
}
const reflect = (i, n) => { while (i < 0 || i >= n) i = i < 0 ? -i : 2 * (n - 1) - i; return i; };
// The sample each place of the frames reads: the sound is mirrored past its ends
const FROM = Int32Array.from({ length: FRAMES * HOP + N }, (_, i) => reflect(reflect(i + 2 * HOP - N / 2, FRAMES * HOP + 2 * PAD) - PAD, SEG));

// Both channels' spectrum in one transform (left as the real part, right as the imaginary one)
function spectrum(ch) {
  const Z = BINS * FRAMES, out = new Float32Array(4 * Z), re = new Float64Array(N), im = new Float64Array(N), [l, r] = ch;
  for (let t = 0; t < FRAMES; t++) {
    for (let i = 0; i < N; i++) {
      const p = FROM[t * HOP + i];
      re[i] = l[p] * hann[i]; im[i] = r[p] * hann[i];
    }
    fft(re, im, -1);
    for (let k = 0, i = t; k < BINS; k++, i += FRAMES) {
      const m = (N - k) % N;
      out[i] = ((re[k] + re[m]) / 2) * NORM; out[Z + i] = ((im[k] - im[m]) / 2) * NORM;
      out[2 * Z + i] = ((im[k] + im[m]) / 2) * NORM; out[3 * Z + i] = ((re[m] - re[k]) / 2) * NORM;
    }
  }
  return out;
}
const OUT = HOP * (FRAMES + 3) + N;
const weight = new Float64Array(OUT);
for (let t = 0; t < FRAMES + 4; t++) for (let i = 0; i < N; i++) weight[t * HOP + i] += hann[i] * hann[i];
function sound(x, o) {
  const Z = BINS * FRAMES, L = new Float64Array(OUT), R = new Float64Array(OUT), re = new Float64Array(N), im = new Float64Array(N);
  for (let t = 0; t < FRAMES; t++) {
    re.fill(0); im.fill(0);
    for (let k = 0, i = o + t; k < BINS; k++, i += FRAMES) {
      const a = x[i], b = k ? x[Z + i] : 0, c = x[2 * Z + i], d = k ? x[3 * Z + i] : 0;
      re[k] += a - d; im[k] += b + c;
      if (k) { re[N - k] += a + d; im[N - k] += c - b; }
    }
    fft(re, im, 1);
    const p = (t + 2) * HOP;
    for (let i = 0; i < N; i++) { L[p + i] += re[i] * hann[i] * NORM; R[p + i] += im[i] * hann[i] * NORM; }
  }
  const q = N / 2 + PAD, l = new Float32Array(SEG), r = new Float32Array(SEG);
  for (let i = 0; i < SEG; i++) { l[i] = L[q + i] / weight[q + i]; r[i] = R[q + i] / weight[q + i]; }
  return [l, r];
}

let sessions = null;
async function load(pieces) {
  ort.env.wasm.wasmPaths = { wasm: new URL('../vendor/automix/ort-wasm-simd-threaded.asyncify.wasm', import.meta.url).href };
  ort.env.wasm.numThreads = 1;
  const made = [];
  for (const [i, p] of pieces.entries()) {
    made.push(await ort.InferenceSession.create(new Uint8Array(p.bytes), {
      executionProviders: [i ? 'webgpu' : { name: 'webgpu', forceCpuNodeNames: ON_CPU }],
      graphOptimizationLevel: 'all', preferredOutputLocation: p.cpu ? 'cpu' : 'gpu-buffer',
    }));
  }
  sessions = made;
}
const read = (t) => (t.location === 'cpu' ? t.data : t.getData());

// 7.8 s of the song -> the two channels of each part asked for
async function one(ch, need) {
  const mix = new Float32Array(2 * SEG);
  mix.set(ch[0]); mix.set(ch[1], SEG);
  const have = { mix: new ort.Tensor('float32', mix, [1, 2, SEG]), mag: new ort.Tensor('float32', spectrum(ch), [1, 4, BINS, FRAMES]) };
  try {
    for (const s of sessions) Object.assign(have, await s.run(Object.fromEntries(s.inputNames.map((k) => [k, have[k]]))));
    const x = await read(have.x), xt = await read(have.xt);
    return need.map((k) => {
      const s = STEMS.indexOf(k), r = sound(x, s * 4 * BINS * FRAMES);
      for (let c = 0; c < 2; c++) for (let i = 0, o = (s * 2 + c) * SEG; i < SEG; i++) r[c][i] += xt[o + i];
      return r;
    });
  } finally { for (const t of Object.values(have)) t.dispose?.(); }
}
// Any length: 7.8 s at a time, a quarter overlapping, the last one ending with the sound
async function split(ch, need) {
  const n = ch[0].length, over = SEG >> 2, out = need.map(() => [new Float32Array(n), new Float32Array(n)]), sum = new Float32Array(n);
  for (let s = 0; ; s = Math.min(s + SEG - over, n - SEG)) {
    const r = await one(ch.map((x) => { const y = new Float32Array(SEG); y.set(x.subarray(s, s + SEG)); return y; }), need);
    const m = Math.min(SEG, n - s);
    for (let i = 0; i < m; i++) {
      const w = Math.min(1, (i + 1) / over, (SEG - i) / over);
      sum[s + i] += w;
      for (let q = 0; q < need.length; q++) for (let c = 0; c < 2; c++) out[q][c][s + i] += r[q][c][i] * w;
    }
    if (s + SEG >= n) break;
  }
  for (const q of out) for (const x of q) for (let i = 0; i < n; i++) x[i] /= sum[i];
  return Object.fromEntries(need.map((k, i) => [k, out[i]]));
}

onmessage = async ({ data: d }) => {
  try {
    if (d.type === 'load') { await load(d.pieces); postMessage({ ok: true }); return; }
    const stems = await split(d.ch, d.need || STEMS);
    postMessage({ stems }, Object.values(stems).flat().map((x) => x.buffer));
  } catch (e) { postMessage({ error: String(e?.message || e) }); }
};
