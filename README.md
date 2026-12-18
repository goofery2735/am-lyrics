# am-lyrics

Better lyrics inside Apple Music for Windows. It replaces the lyrics view in Apple Music's side panel and in the full-screen player (Ctrl+Shift+F) with smoother lyrics, word by word where the lyrics have word timing:

- Each word fills in as it is sung, and the active line swells gently.
- It finds lyrics for songs Apple has none for (from lrc.red, LyricsPlus and LRCLIB).
- Romanisation for Japanese, Korean and Chinese, shown under the line.
- Tap a line to jump there.
- It stays in time even when the song is sped up or slowed down.

It runs inside Apple Music through [Windhawk](https://windhawk.net/), a free tool for modding Windows programs. Nothing else needs to run in the background.

## Install

You need Windows 10 or 11, Apple Music from the Microsoft Store, and Windhawk.

1. Download this project: the green **Code** button, then **Download ZIP**. Unzip it anywhere.
2. Double-click **SETUP.bat**. It installs the mod and opens Windhawk. If Apple Music or Windhawk is missing, it opens the page to get it, and you run SETUP.bat again afterwards.
3. In Windhawk, one time only:
   1. Click **Create a New Mod**.
   2. Select everything in the editor (Ctrl+A) and paste (Ctrl+V). SETUP.bat already copied the mod's code for you.
   3. Click **Compile Mod**, then **Exit Editing Mode**.
4. Open Apple Music, play a song and open the lyrics.

To update, download the new version and run SETUP.bat again. Apple Music picks up the update by itself within a few seconds, with no restart. You only repeat step 3 if the release notes say the Windhawk part changed.

To remove it, open Windhawk and delete the mod (Apple's own lyrics come back), then delete the folder `C:\Users\Public\AMLyrics`.

## Notes

- **Where lyrics come from.** Apple Music's own lyrics are used first: while the lyrics view is open, Apple Music saves them on your PC, and the mod reads that file. For other songs it asks lrc.red, LyricsPlus and LRCLIB, sending the song's title, artist and album. Nothing else leaves your PC.
- **Files.** Everything lives in `C:\Users\Public\AMLyrics` (more exactly `%PUBLIC%\AMLyrics`). SETUP.bat locks that folder so only you, Windows and administrators can change it, because Apple Music loads code from it.
- **Log.** If something looks wrong, `C:\Users\Public\AMLyrics\amlyrics.log` says what the mod saw.
- **Apple Music Labs.** If you also use Apple Music Labs to change playback speed, the lyrics follow the speed it sets.
- This is an unofficial mod. It is not made or supported by Apple.

## For developers

- `src/amlyrics.cpp` is the mod's code inside Apple Music. It places a web view over Apple's lyrics view, reads the song and its position from Windows' media controls, reads Apple Music's sound level to time song starts and seeks, and answers the page's requests. Build it with `sh build.sh` (Git Bash). It uses Windhawk's own compiler, so nothing else is needed. The build lands in `dist/` and in the live folder, and a running Apple Music reloads it.
- `loader/amlyrics-loader.wh.cpp` is the Windhawk mod. It only loads `amlyrics.dll` and swaps in new builds.
- `page/` is the lyrics page, served inside Apple Music as `https://amlyrics.local/`. `page/shared/` is generated from the Apple Music Remote project's lyrics code by `sync-page.py`; see `NOTE-lyrics-sync.md`. Without that project beside this one, edit the page directly and run SETUP.bat to install it.
- Touch `C:\Users\Public\AMLyrics\dump.flag` to write Apple Music's window layout to `tree-<window>.txt`.

## Credits

- Lyrics: [lrc.red](https://lrc.red), [LyricsPlus](https://lyricsplus.binimum.org), [LRCLIB](https://lrclib.net).
- Romanisation: [kuromoji](https://github.com/takuyaa/kuromoji.js) (Apache-2.0), [WanaKana](https://github.com/WaniKani/WanaKana) (MIT), [pinyin-pro](https://github.com/zh-lx/pinyin-pro) (MIT). Their licenses are in `page/vendor`.
- Fonts: Bricolage Grotesque and Hanken Grotesk (SIL Open Font License, in `page/fonts`).
- [Windhawk](https://windhawk.net/) by Michael Maltsev.

## License

MIT, see `LICENSE`. The bundled libraries and fonts keep their own licenses.
