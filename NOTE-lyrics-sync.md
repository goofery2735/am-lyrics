# Keep the two lyrics in step

There are two lyrics players, and they should behave the same:

- **The Remote** (phone, iPad, browser): `apple-music-remote/client/app.js` + `client/styles.css`, fed by the PC host.
- **am-lyrics** (inside Apple Music itself): `am-lyrics/page/` (its own project folder, `projects\am-lyrics`, beside `projects\apple-music-remote`), fed by `amlyrics.dll`. Since 2026-12-18 it
  runs on its own: no PC host, no Remote needed.

**When you change the lyrics in one, make the same change in the other.** What that means depends on
which part you touched. Paths are from the `projects` folder:

| You changed | Also do this |
|---|---|
| The lyrics display: anything between the `BEGIN/END shared lyrics component` markers in `apple-music-remote/client/app.js` or `client/styles.css` (animation, scrolling, swell, timing smoothing, tap to seek, romanisation) | Run `python -I am-lyrics/sync-page.py`. It copies that part into `am-lyrics/page/shared/` and puts the page live in Apple Music. Never edit `page/shared/` by hand: the next sync overwrites it. |
| Finding lyrics: `apple-music-remote/host/AppleMusicRemote/Lyrics.cs` (sources, matching, TTML reading, Korean romanisation) | Make the same change in `am-lyrics/page/lyrics-fetch.js` (a JavaScript port of it), then run `sync-page.py`. And the other way round. |
| The song clock: `apple-music-remote/host/AppleMusicRemote/Smtc.cs` (`UpdateClock`, `AnchorSeek`, the sound gate, `ReportLag`) | Make the same change in the clock in `am-lyrics/page/standalone.js`, then run `sync-page.py`. And the other way round. |
| `render()`'s seek bookkeeping in `apple-music-remote/client/app.js` (outside the markers) | Same change in `publish()` in `am-lyrics/page/standalone.js`. |
| `page/standalone.js`, `page/lyrics-fetch.js`, `page/mod.css`, `page/index.html` | Run `sync-page.py` to put them live. |
| `src/amlyrics.cpp` | Run `sh am-lyrics/build.sh`. Apple Music swaps the DLL in by itself. |

`python -I am-lyrics/sync-page.py --check` tells you whether the mod's copy is behind the Remote.

`sync-page.py` also refreshes the file time of the live `amlyrics.dll`. An open lyrics page keeps
running its old scripts, and the loader swapping the DLL is what opens it afresh.

If the lyrics component starts using something new from the rest of `app.js`, `sync-page.py` stops
and names it. Add it to `ENV` in `sync-page.py` and give the mod's version in `boot()` in
`page/standalone.js`.

## What is not shared on purpose

- The mod has no Apple Music web lookup with pasted keys (the host's `AppleLyricsApi.cs`). It sits
  in Apple's own lyrics view, so Apple Music saves its lyrics for the song anyway, and the mod reads
  that file.
- The Remote's `?embed=lyrics` mode still exists in `client/`, but the mod no longer loads it.
