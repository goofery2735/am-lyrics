# am-lyrics

Lyrics for more songs inside Apple Music for Windows. It replaces the lyrics view in Apple Music's side panel and in the full-screen player (Ctrl+Shift+F) with its own.

> **You need [Windhawk](https://windhawk.net/) for this to work.** It is a free tool for modding Windows programs, and am-lyrics runs through it. Get it from [windhawk.net](https://windhawk.net/) first, then follow [Install](#install).

![am-lyrics in Apple Music's full-screen player: Japanese lyrics filling in as they are sung, with the romanised reading under each line](images/fullscreen.webp)

## How is it better than Apple Music's own lyrics?

Apple Music's own lyrics are already good when Apple has them: words fill in as they are sung, the active line swells, background vocals and duets are shown, tapping a line jumps there, and some songs get a pronunciation line and translations. am-lyrics looks and behaves much the same, so on songs where Apple's lyrics are fine you will not see a big change. The differences:

- **Lyrics where Apple has none.** Many songs have no lyrics in Apple Music, or only lyrics without timing, which do not follow the song. am-lyrics uses Apple's own word-by-word lyrics when Apple Music has saved them, and otherwise asks lrc.red, LyricsPlus (which collects lyrics from Spotify, Deezer and others) and LRCLIB, and uses the best timed version it finds (word by word when available, else line by line).
- **Romanisation on Japanese, Korean and Mandarin songs.** Apple shows pronunciation only for songs it has prepared it for. am-lyrics makes its own reading for any lyrics in those languages, including lyrics from the other sources. Cantonese songs get no made-up pinyin when the lyrics say, or show by their characters, that they are Cantonese.
- **Full-screen lyrics for those songs too.** Apple's full-screen player greys out its Lyrics button and centres the cover when Apple has no lyrics. When am-lyrics finds some, the button works and the lyrics open beside the cover as usual. When nobody has any, the same spot says so instead of disappearing.
- **Late lyrics are corrected.** Apple's line-by-line lyrics run late on some songs, by a second on a few. When every other timing of that recording on LRCLIB says so, am-lyrics moves the lines earlier. If one of them agrees with Apple, nothing is moved.
- **Adlibs in small type.** Many lyrics write adlibs into the line in brackets. They are shown small under the line, like marked background vocals. A line that is only brackets stays as it is.
- **Lyrics with the times typed into the text.** A few songs reach Apple with `[02:24.50]` written in front of every line, and Apple shows them just like that. am-lyrics reads the times, so these follow the song too.
- **Bigger full-screen lyrics.** In the full-screen player the text is larger with more space between lines.

### QoL improvements

- **The lyric fill no longer jumps to the end of words.** In Apple's lyrics the highlight can skip ahead and finish a word early. Here it moves through each word letter by letter, for as long as the word is sung (on songs with word-by-word timing).
- **Better blur than Apple's.** Lines that are not being sung are softly blurred, more the further they are from the current one, and everything turns sharp while you scroll.
- **Rounder cover corners.** The cover in the full-screen player has slightly rounder corners.

### What it does not do (yet)

- **Translations.** Apple's translations are not shown.
- **Perfect coverage.** Some songs have lyrics nowhere, and then it shows none either. When only another recording's lyrics exist (the studio version for a live one), the words are shown without timing.

It runs inside Apple Music through Windhawk. Nothing else needs to run in the background.

## Install

You need Windows 10 or 11 on a normal (x64) PC, Apple Music from the Microsoft Store, and [Windhawk](https://windhawk.net/). ARM PCs (Snapdragon) are not supported yet.

1. **Install [Windhawk](https://windhawk.net/)** if you do not have it yet. The mod does not work without it.
2. [**Download am-lyrics.zip**](https://github.com/goofery2735/am-lyrics/releases/latest/download/am-lyrics.zip) and unzip it anywhere.
3. Double-click **SETUP.bat**. It builds the mod from the source code in this folder with Windhawk's own compiler (about 30 seconds, so nothing ready-made has to be trusted), installs it and opens Windhawk. If Apple Music or Windhawk is missing, it opens the page to get it, and you run SETUP.bat again afterwards.
4. In Windhawk, one time only:
   1. Click **Create a New Mod**.
   2. Select everything in the editor (Ctrl+A) and paste (Ctrl+V). SETUP.bat already copied the mod's code for you.
   3. Click **Compile Mod**, then **Exit Editing Mode**.
5. Open Apple Music, play a song and open the lyrics.

To update, download the zip again and run SETUP.bat again. Apple Music picks up the update by itself within a few seconds, with no restart. Step 4 is only needed again when the Windhawk part's version changed (the `@version` line at the top of `loader/amlyrics-loader.wh.cpp`, now 1.4): then click **Edit** on the mod in Windhawk instead of creating a new one, paste, and compile.

To remove it, open Windhawk and delete the mod (Apple's own lyrics come back). Then delete the folder `C:\Users\Public\AMLyrics`, and the mod's web cache in `%LOCALAPPDATA%\Packages\AppleInc.AppleMusicWin_nzyj5cx40ttqa\LocalCache\Local\AMLyrics`.

## Notes

- **Where lyrics come from.** Apple Music's own lyrics are used first: while the lyrics view is open, Apple Music saves them on your PC, and the mod reads that file. If it has no word-by-word lyrics from that file, or the file is not there yet, it asks lrc.red, LyricsPlus and LRCLIB, sending the song's title, artist, album and length. For line-by-line lyrics from Apple it also asks LRCLIB for other timings of the song, by title and artist, to see if Apple's run late. If the lyrics page itself cannot start or crashes, Apple's own lyrics stay or come back. When a song's title is shown in Latin letters but the lyrics site lists it in Japanese, Korean or Chinese, it looks up the original title with Apple's public iTunes search, sending the title and artist. To find out which song a saved Apple lyrics file belongs to, it asks Apple's public iTunes lookup (itunes.apple.com) with the Apple song numbers of the saved lyrics files and a country code. Nothing else leaves your PC.
- **Files.** Everything lives in `C:\Users\Public\AMLyrics` (more exactly `%PUBLIC%\AMLyrics`). SETUP.bat makes that folder yours and locks it so only you, Windows and administrators can change it, because Apple Music loads code from it. The Windhawk part refuses to load the mod if another account on the PC owns it or is allowed to change it.
- **Log.** If something looks wrong, `C:\Users\Public\AMLyrics\amlyrics.log` says what the mod saw.
- This is an unofficial mod. It is not made or supported by Apple.

## For developers

- `src/amlyrics.cpp` is the mod's code inside Apple Music. It places a web view over Apple's lyrics view, reads the song and its position from Windows' media controls, reads Apple Music's sound level to time song starts and seeks, and answers the page's requests. SETUP.bat builds it; while working on it, `sh build.sh` (Git Bash) builds it with the same compiler and flags straight into the live folder, and a running Apple Music reloads it.
- `loader/amlyrics-loader.wh.cpp` is the Windhawk mod. It only loads `amlyrics.dll` and swaps in new builds.
- `page/` is the lyrics page, served inside Apple Music as `https://amlyrics.local/`. `page/shared/` is generated: it is copied from the author's Apple Music Remote project (not public) by `sync-page.py`, see `NOTE-lyrics-sync.md`. Without that project you can still edit everything in `page/`, including `page/shared/` (ignore its "do not edit" header and do not run `sync-page.py`), then run SETUP.bat to install it.
- `python -I test/run.py` tests the lyrics page in a hidden Chrome or Edge, with a pretend Apple Music and pretend lyrics sites.
- Touch `C:\Users\Public\AMLyrics\dump.flag` to write Apple Music's window layout to `tree-<window>.txt`.

## Credits

- Lyrics: [lrc.red](https://lrc.red), [LyricsPlus](https://lyricsplus.binimum.org) (collects from Apple Music, Spotify, Deezer and its own users), [LRCLIB](https://lrclib.net).
- Romanisation: [kuromoji](https://github.com/takuyaa/kuromoji.js) (Apache-2.0), [WanaKana](https://github.com/WaniKani/WanaKana) (MIT), [pinyin-pro](https://github.com/zh-lx/pinyin-pro) (MIT). Their licenses are in `page/vendor`.
- Fonts: Bricolage Grotesque and Hanken Grotesk (SIL Open Font License, in `page/fonts`).
- [Windhawk](https://windhawk.net/) by Michael Maltsev.

## License

MIT, see `LICENSE`. The bundled libraries and fonts keep their own licenses.
