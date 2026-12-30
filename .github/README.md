<div align="center">

<img src="../icons/icon128.png" alt="Vivimusic Web+" width="96" height="96" />

# Vivimusic Web+

**YouTube Music with Automix: beatmatched blends and loop mixes between songs, on top of Vivimusic Web's synced lyrics, Canvas artwork, crossfade and scrobbling.**

Firefox and Edge / Chrome · Manifest V3 · based on Vivimusic Web 11.5.0

</div>

---

Vivimusic Web is made by **[Archimetrix](https://github.com/Archimetrix/VIVIMUSIC_WEB)**, and most of this code is theirs: the theme, Apple and Spotify Canvas, lyrics, the popup, Last.fm, the playlist transfer and the crossfade core. This fork adds a Firefox port, Automix, addon playback and a set of fixes. The code it builds on is credited in [`NOTICES-PLUS.md`](../NOTICES-PLUS.md). Upstream's own README, describing the base features, is [`readme.md`](../readme.md).

## What this fork adds

### Automix
- **Whole songs downloaded early.** As soon as a song plays, the current and the next song in the queue are downloaded and analysed in the background: tempo, key, beat grid (Beat This!), intro and outro, and the sung parts.
- **Blend.** Where the two songs fit best near the end, the next song comes in time-stretched to the current tempo, locked to the beat. The playing song keeps its bass until the next song's bass starts, and afterwards the new song glides back to its own tempo.
- **Loop mix.** When both songs have clean instrumental bars (judged from synced lyrics, or from a vocal model when there are none), the old song loops 4/2/1 bars while the new one enters, and the tempo ramps across.
- **When the beats can't be matched.** Some pairs get a filter mix. For the others, the song plays to its ending and the next starts at full volume, as radio does; a quiet opening plays under that ending. A plain crossfade is only used when nothing better is possible.
- **Blend length.** Auto picks 4 or 8 bars per pair, where the two songs meet best; or set "Up to 4 / 8 / 16 / 32 bars" yourself.
- **Analysis cache.** Each song is analysed once. The Audio playback card shows how many are saved and has a **Clear** button.
- A toast shows each mix (bars, length, BPM) and "Blend finished". A pause, seek, skip or ad during a mix stops it cleanly.
- **Automix v2.** Tempos up to 12% apart glide to meet. Other pairs can get an echo out in the next song's beat, and Auto can use the editor's tools too, such as an echo on the exit or a loop under the next song's entry.
- **Overview and transition editor.** Shows the coming mix with both songs' waveforms and lets you change it per pair: presets, lanes, drawn curves, beat match, length and window. Mix files (up to 5 MB) import and export your edits.
- **Split voice and music** (off by default). Splits songs into voice, drums and music, so a saved mix can loop the voice or the drums alone.
- **Apple Music's analysis.** For songs Apple Music has, its own beat grid and key replace the models, so a song is ready in about 5 s.
- **Best Mix order** reorders the coming songs for the best transitions and keeps your saved mixes together, and **Analyse the queue** analyses a whole playlist ahead of time.

### Addons
- **Your own addons as the source.** Add an addon link (with your own token) in the popup's **Addons** card. When an addon has the playing song, its copy, lossless or Hi-Res when it has one, is lined up against YouTube's audio and takes over. YouTube's player still controls playback and the queue, and its sound comes back if the copy doesn't line up.
- HLS and DASH streams are put together into one file. Played songs are kept in a local cache (up to 2 GB, your choice), so a replay needs no download.
- A quality badge on the artwork shows what is playing; click it to ask your addons again.
- Off by default. Needs Crossfade and Automix on.

### Firefox and Edge / Chrome
- Runs in Firefox 142+ (event-page background, Firefox's header handling) and in Edge / Chrome from the same code.
- Releases come from a workflow, started by hand, that merges upstream's GitHub and AMO releases, then checks, builds and signs.

### Fixes and smaller additions
- Crossfade on manual skip without double skips or replayed audio; full audio capture.
- ListenBrainz scrobbling actually works, with its own popup card.
- Lyrics: provider priority honoured, extra providers, a refresh button next to the Lyrics tab, right-to-left layout for Arabic and Hebrew, correct timing after ads.
- Canvas and artwork: pause with the song, sturdier Apple animated-art lookups, failed lookups no longer cached, a choice of where the Spotify Canvas plays.
- Spotify Connect and Disconnect fixed (Disconnect no longer logs you out of Spotify).
- **Prefer music-only version** (off by default): switches music videos to their song version, in place in the queue. When YouTube Music has no pair for a video, the extension finds the song itself.
- Title cleaner, mouse-wheel volume, a Stats for Nerds HUD (Shift+D), and no donation links in the popup.
- Firefox: storage reads that retry, a CSP-safe analysis worker.
- Update check points at this fork's releases.

## Install

Get the zips from this repo's **Releases**.

**Firefox.** Upload `vivimusic-automix-<version>-firefox.zip` at [addons.mozilla.org → Developer Hub](https://addons.mozilla.org/en-US/developers/addons) → Vivimusic Web+ → Upload New Version (self-distributed). Install the signed `.xpi` it gives back. Firefox keeps your settings across versions because the add-on id stays `vivimusic-automix@ayhamo`.

**Edge / Chrome.** Unzip `vivimusic-automix-<version>-edge-chrome.zip`. Open `edge://extensions` (or `chrome://extensions`), turn on Developer mode, then Load unpacked → the folder. To update, replace the folder's contents and press Reload.

**Crossfade** and Automix are on by default. To change them, open the popup → **Audio playback**.

## Staying in sync with upstream

`.github/workflows/fork-sync-release.yml` runs when started by hand. Inside the runner it merges upstream's newest GitHub release and AMO Firefox build and checks the merged code. Then it publishes both zips as a release, with an AMO-signed `.xpi` when the repo has AMO API keys. When a merge needs a person, the run fails and nothing is published.

## Building

```bash
python scripts/build_zip.py
```

This builds `vivimusic-automix-firefox.zip` and `vivimusic-automix-edge-chrome.zip` in the repo root.

## Credits

- [Archimetrix](https://github.com/Archimetrix/VIVIMUSIC_WEB): Vivimusic Web
- Upstream's bundled components: [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)

Added in this fork (licence texts in [`NOTICES-PLUS.md`](../NOTICES-PLUS.md)):

- [Prism](https://github.com/Yigder/Prism) (GPL-3.0): music video canvas, best part, canvas choices for one song, word lists and title patterns for song versions
- [Metrolist](https://github.com/MetrolistGroup/Metrolist) (GPL-3.0): Spotify canvas lookup, canvas sources on or off and quality, Apple artist pictures and videos, lyrics timing and duet sides
- [YouLyPlus](https://github.com/ibratabian17/YouLyPlus) (MIT): the lyrics timing and duet sides Metrolist builds on
- [Morphe patches](https://github.com/MorpheApp/morphe-patches) (GPL-3.0): how the audio is asked for, order of the Apple catalog searches
- [Mornye](https://github.com/mornyeapp/Mornye) (LGPL-3.0): lyrics drawn slightly ahead of the audio
- [AutoMix](https://github.com/heydavidf/automix) by heydavidf (AGPL-3.0): the base of Automix
- Song analysis: [Beat This!](https://github.com/CPJKU/beat_this) and [ONNX Runtime](https://github.com/microsoft/onnxruntime) (MIT), [FireRedVAD](https://github.com/FireRedTeam/FireRedVAD) (Apache-2.0), [Essentia](https://github.com/MTG/essentia.js) (AGPL-3.0)
- [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch) (MIT)
