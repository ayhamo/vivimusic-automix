# The analysis worker's source

`src/vendor/automix/analysis.worker.js` is these files in one bundle, together with essentia.js 0.1.3
and onnxruntime-web 1.31.1. The extension ships only the bundle.

| File | What it does |
|---|---|
| `analysis.worker.ts` | takes a song, answers with its analysis |
| `models.ts` | the two models: Beat This! for beats, Open-Unmix for the sung parts |
| `beatgrid.ts` | a constant beat grid from beat times, and where bar one is |
| `energy.ts`, `camelot.ts` | energy curve, intro and outro; the key's wheel position |
| `types.ts`, `essentia.d.ts` | types |
| `vite.config.mjs` | builds the bundle |

## Changed from AutoMix

- `fitGrid` finds the beat period on which the beat times line up best. AutoMix numbered them one by one, so a gap in the beat broke the fit.
- The rhythm step runs twice, on the first 100 s and on the last 120 s, each with its own grid.
- Essentia's confidence is read against 3.5, its documented "excellent", not against its maximum of 5.32.
- Beat This! replaces both grids where it finds beats, and Open-Unmix adds the vocal curves.

## Building

In a copy of this folder, so nothing is installed in the repo:

```bash
npm install --ignore-scripts vite@8 essentia.js@0.1.3 onnxruntime-web@1.31.1
npx vite build
```

1. Copy `dist/analysis.worker.js` to `src/vendor/automix/`. It is one file, with no `import` or `export` left in it.
2. Copy `node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm` there too. The two must come from the same version.

`vite.config.mjs` also replaces five functions of essentia.js that call `Function()`, which an extension page may not do. The build stops if one is missing or a call is left.

The minifier picks new names on every build, so a new bundle can differ from the shipped one in its text. Check the behaviour instead:

```bash
node scripts/worker_source_tests.mjs
```

It runs this source and the shipped worker on the same two songs and compares every number.
