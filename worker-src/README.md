# The analysis worker's source

`src/vendor/automix/analysis.worker.js` is these files in one bundle, together with essentia.js 0.1.3
and onnxruntime-web 1.30.0. The extension ships only the bundle.

| File | What it does |
|---|---|
| `analysis.worker.ts` | takes a song, answers with its analysis |
| `models.ts` | the two models: Beat This! for beats, Open-Unmix for the sung parts |
| `beatgrid.ts` | a constant beat grid from beat times, and where bar one is |
| `energy.ts`, `camelot.ts` | energy curve, intro and outro; the key's wheel position |
| `types.ts`, `essentia.d.ts` | types |

## Changed from AutoMix

- `fitGrid` finds the beat period on which the beat times line up best. AutoMix numbered them one by one, so a gap in the beat broke the fit.
- The rhythm step runs twice, on the first 100 s and on the last 120 s, each with its own grid.
- Essentia's confidence is read against 3.5, its documented "excellent", not against its maximum of 5.32.
- Beat This! replaces both grids where it finds beats, and Open-Unmix adds the vocal curves.

## Building

1. Bundle `analysis.worker.ts` into one file (no `import` or `export` left in it) with essentia.js 0.1.3 and onnxruntime-web 1.30.0. The shipped file was made with Vite 8.
2. In the bundle, replace the five embind functions of essentia.js that call `Function()`, which an extension page may not do. `README_CUSTOM.md`, fix 7, names them.
3. Copy `ort-wasm-simd-threaded.wasm` from the same onnxruntime-web package to `src/vendor/automix/`.

The minifier picks new names on every build, so a new bundle differs from the shipped one in its text. Check the behaviour instead:

```bash
node scripts/worker_source_tests.mjs
```

It runs this source and the shipped worker on the same two songs and compares every number. After a new build, update the library names in that script.
