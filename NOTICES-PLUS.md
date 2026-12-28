# Third-party notices: Vivimusic Web+ additions

This fork is AGPL-3.0 as a whole (`LICENSE`). Upstream's own list of components is in
`THIRD_PARTY_NOTICES.md`, kept exactly as upstream ships it so merges stay clean. The parts below
were added in this fork and keep their own licences.

## Bundled files

| Component | Where | License | Copyright / source |
|---|---|---|---|
| Signalsmith Stretch v1.3.2 | `src/vendor/signalsmith-stretch.js` (modified: a copy-loop fix for multi-buffer loads, and changes close together both kept, marked in the file) | MIT | © 2022 Geraint Luff / Signalsmith Audio Ltd. https://github.com/Signalsmith-Audio/signalsmith-stretch |
| FireRedVAD audio event model | `src/vendor/automix/fireredvad_aed.onnx` (unmodified), its feature normalisation in `analysis.worker.js` | Apache-2.0 | © FireRedTeam. https://github.com/FireRedTeam/FireRedVAD |
| Beat This! `final0` model | `src/vendor/automix/beat_this_final0_q8.onnx` (int8 ONNX) | MIT | © 2024 Institute of Computational Perception, JKU Linz, Austria. https://github.com/CPJKU/beat_this |
| Hybrid Transformer Demucs (`htdemucs`), as ONNX pieces for the browser | not included: downloaded by `src/automix/split-host.js` when "Split voice and music" is turned on | MIT | © Meta Platforms, Inc. and affiliates. https://github.com/facebookresearch/demucs, ONNX export by monteslu, https://huggingface.co/monteslu/htdemucs-web-onnx |
| ONNX Runtime Web 1.31.1 | `src/vendor/automix/ort-wasm-simd-threaded.wasm`, `src/vendor/automix/ort-wasm-simd-threaded.asyncify.wasm`, `src/vendor/automix/ort.webgpu.bundle.min.mjs`, and its JavaScript in `analysis.worker.js` | MIT | © Microsoft Corporation. https://github.com/microsoft/onnxruntime |
| Essentia.js 0.1.3 | in `src/vendor/automix/analysis.worker.js` (modified: five embind functions replaced by equivalents without `Function()`) | AGPL-3.0 | © Music Technology Group, Universitat Pompeu Fabra. https://github.com/MTG/essentia.js |

`analysis.worker.js` is built from `worker-src/` in the repository, which also has the build note.

## Code this fork builds on

| Project | Used for | License | Source |
|---|---|---|---|
| AutoMix, © 2026 David Finnegan (heydavidf) | the base of Automix: `src/automix/*`, `worker-src/*` (ported and changed) | AGPL-3.0 | https://github.com/heydavidf/automix |
| Prism | the music video canvas: choosing the video, its best part and its loop (`src/plus/video-canvas-page.js`), the Best part button (`src/plus/best-part.js`), the canvas choices for one song (`src/plus/canvas-menu.js`, `src/plus/canvas-settings.js`); the word lists and title patterns for song versions (`src/plus/song-match.js`) | GPL-3.0 | https://github.com/Yigder/Prism |
| Metrolist | Spotify canvas lookup (`src/plus/bg-canvas.js`), which canvas sources are on and the quality choice (`src/plus/canvas-settings.js`), Apple artist picture and video (`src/plus/bg-plus.js`), which lyric lines are active, duet sides, gaps and LRC offset (`src/plus/lyrics-rules.js`) | GPL-3.0 | https://github.com/MetrolistGroup/Metrolist |
| YouLyPlus, © 2025 Ibra Al Tabian | where Metrolist's active lyric lines, duet sides and gaps come from (`src/plus/lyrics-rules.js`) | MIT (its versions before 2026-11-23) | https://github.com/ibratabian17/YouLyPlus |
| Morphe patches | how the audio is asked for (visitor ids, what a request holds): `src/yt-clients-page.js`; the order of the Apple catalog searches: `src/plus/bg-plus.js` | GPL-3.0 | https://github.com/MorpheApp/morphe-patches |
| Mornye | lyrics drawn slightly ahead of the audio: `src/plus/lyrics-ui-plus.js` | LGPL-3.0 | https://github.com/mornyeapp/Mornye |

## Licence texts

AGPL-3.0 is in `LICENSE`, GPL-3.0 in `LICENSE-GPL-3.0`, Apache-2.0 in section 4 of `THIRD_PARTY_NOTICES.md`. The MIT License, for each of these notices:

```
Copyright (c) 2022 Geraint Luff / Signalsmith Audio Ltd.
Copyright (c) 2024 Institute of Computational Perception, JKU Linz, Austria
Copyright (c) Microsoft Corporation
Copyright (c) 2025 Ibra Al Tabian

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
