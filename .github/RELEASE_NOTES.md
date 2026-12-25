## New

- **Smarter Automix:** it now chooses where a mix starts, where the next song comes in and how long it lasts all at once, from the loudness, bass and singing of both songs. More songs get a real beat-matched mix instead of a quick cut, and the two singers overlap less.
- **Clashing keys:** when the keys of two songs don't fit, Automix keeps their loud parts apart.
- **Better singing detection:** a new, smaller model finds where a song is sung, and it was right more often in our tests. Songs you already analysed keep their beats and keys. Only the sung parts are found again, in a few seconds, the next time they play.
- **Two singers at once:** when both songs would sing over a plain crossfade, Automix muffles the old one first.
- **Best Mix:** it can now put songs with very different deep bass next to each other, since Automix can blend them.

## Changed

- Crossfade and Automix are on by default. If you already chose a setting, it stays.
- On Auto, a mix is 4 or 8 bars long. You can still set 16 or 32 yourself.
- The kicks of both songs line up in more mixes.
- When two lyrics sources are equally well synced, Better Lyrics now comes before Unison. If you already have an order saved, it stays.
- The **Apple Artist Art & Palette** switch is gone. YouTube Music no longer reads the colour it set, so it did nothing.
- ONNX Runtime, which runs the song analysis, is now 1.31.1.

## Fixed

- **Slow loading:** a mix no longer goes silent when YouTube is slow to load the next song. It keeps playing for up to 20 seconds, and you can still pause or seek meanwhile.
- **Downloads:** long songs on a slow connection download in one go, and a download that is too slow isn't started over and over.
- **Transition editor:** the first change you draw keeps the mix where it is, Undo covers every change, and a field left open no longer edits the next pair of songs.
- **Sound output at 44.1 kHz:** Automix lines up the kicks of two songs again.
- **Lyrics:** lines with only music notes show as an instrumental gap, an offset set back to 0 stays 0, and translations stay on Japanese lines.
- **Addons:** one that says it is busy is left alone for as long as it asks, up to a minute.
