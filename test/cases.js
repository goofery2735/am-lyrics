"use strict";
(async () => {
  const results = [];
  const test = async (name, run) => {
    T.reset();
    try { await run(); results.push({ name, ok: true }); } catch (e) { results.push({ name, ok: false, error: String(e.stack || e) }); }
  };
  const is = (got, want, what = "value") => { if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`); };
  const until = async (what, check, ms = 9000) => {
    for (const end = performance.now() + ms; performance.now() < end;) { if (check()) return; await new Promise((r) => setTimeout(r, 30)); }
    throw new Error("never happened: " + what);
  };
  const get = (...args) => AmlLyricsFetch.get(...args);
  const text = (r) => r.lines.map((l) => l.text).join("|");
  const plus = (words, metadata, at = 10000) => () => ({ json: { type: "Word", metadata, lyrics: [{ time: at, duration: 2000, text: words, syllabus: [{ time: at, duration: 900, text: words }] }] } });
  const ttml = (words, lang = "en") => `<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="${lang}"><body dur="3:20"><div><p begin="10.0" end="12.0"><span begin="10.0" end="12.0">${words}</span></p></div></body></tt>`;
  const lrcRed = (rows) => (url) => url.pathname.startsWith("/file/") ? { text: rows[+url.pathname.slice(6)].ttml }
    : { json: { results: rows.map((r, i) => ({ track_name: r.title, artist_name: r.artist, album_name: r.album || "", duration: r.duration, timing_type: "word", lyricsUrl: `https://lrc.red/file/${i}` })) } };
  const lrclib = (rows) => (url) => url.pathname === "/api/search" ? { json: rows } : { status: 404, json: {} };
  const apple = (id, title, artist, length, words, album = "") => {
    T.files.push({ path: "C:\\" + id, written: Date.now(), id, length, json: JSON.stringify({ data: [{ id, attributes: { ttml: ttml(words) } }] }) });
    const stores = T.sites["itunes.apple.com"], row = { trackId: +id, trackName: title, artistName: artist, collectionName: album, trackTimeMillis: length * 1000 };
    T.sites["itunes.apple.com"] = stores || (() => ({ json: { results: [row] } }));
  };

  await test("another artist's song with the same title is refused", async () => {
    T.sites["lyricsplus.binimum.org"] = plus("wrong", { title: "Hello", artist: "Lionel Richie" });
    is((await get("Hello", "Adele", "", 295)).timing, "none", "timing");
  });
  await test("a name inside another name is not the same artist", async () => {
    T.sites["lyricsplus.binimum.org"] = plus("wrong", { title: "Hello6", artist: "Eve" });
    is((await get("Hello6", "Steve Lacy", "", 295)).timing, "none", "timing");
  });
  await test("the same artist spelled or credited differently is accepted", async () => {
    const pairs = [["AC/DC", "ACDC"], ["Eve", "Eve & Gwen Stefani"], ["NewJeans", "New Jeans"], ["Tyler, The Creator", "Tyler"], ["宇多田ヒカル", "宇多田ヒカル Utada"]];
    for (const [i, [mine, theirs]] of pairs.entries()) {
      T.sites["lyricsplus.binimum.org"] = plus("right", { title: "Hello7" + i, artist: theirs });
      is(text(await get("Hello7" + i, mine, "", 295)), "right", mine);
    }
  });
  await test("same title, no artist given, other length: refused", async () => {
    T.sites["lyricsplus.binimum.org"] = plus("wrong", { title: "Hello2", totalDuration: "4:11.0" });
    is((await get("Hello2", "Adele", "", 295)).timing, "none", "timing");
  });
  await test("lyrics that run past the end of the song are refused", async () => {
    T.sites["lyricsplus.binimum.org"] = plus("wrong", { title: "Hello3" }, 250000);
    is((await get("Hello3", "Adele", "", 200)).timing, "none", "timing");
  });
  await test("the right song is still accepted, with its language", async () => {
    T.sites["lyricsplus.binimum.org"] = plus("right", { title: "Hello4", language: "yue", totalDuration: "4:55.0" });
    const r = await get("Hello4", "Adele", "", 295);
    is(text(r), "right"); is(r.timing, "word", "timing"); is(r.language, "yue", "language");
  });
  await test("an answer nothing can confirm is shown but not saved", async () => {
    T.sites["lyricsplus.binimum.org"] = plus("maybe", { title: "Hello5" });
    is(text(await get("Hello5", "Adele", "", 295)), "maybe");
    is(Object.keys(localStorage).some((k) => k.includes("hello5")), false, "saved");
  });
  await test("the studio cut's timing is not used on an acoustic version", async () => {
    T.sites["lrc.red"] = lrcRed([{ title: "Song A", artist: "X", duration: 200, ttml: ttml("words") }]);
    const r = await get("Song A (Acoustic Version)", "X", "", 240);
    is(r.timing, "plain", "timing"); is(text(r), "words");
  });
  await test("the cut with the right length wins", async () => {
    T.sites["lrc.red"] = lrcRed([{ title: "Song B", artist: "X", duration: 200, ttml: ttml("studio") }, { title: "Song B (Acoustic Version)", artist: "X", duration: 240, ttml: ttml("acoustic") }]);
    const r = await get("Song B (Acoustic Version)", "X", "", 240);
    is(r.timing, "word", "timing"); is(text(r), "acoustic");
  });
  await test("a small length difference keeps the timing", async () => {
    T.sites["lrc.red"] = lrcRed([{ title: "Song C", artist: "X", duration: 206, ttml: ttml("fine") }]);
    is((await get("Song C", "X", "", 200)).timing, "word", "timing");
  });
  await test("a Japanese version does not get the original's words", async () => {
    T.sites["lrc.red"] = lrcRed([{ title: "Song D", artist: "X", duration: 200, ttml: ttml("korean words") }]);
    is((await get("Song D (Japanese Version)", "X", "", 200)).timing, "none", "timing");
  });
  await test("'(Meditation)' is part of the name, '(feat. Y)' is not", async () => {
    T.sites["lrc.red"] = lrcRed([{ title: "Song E", artist: "X", duration: 200, ttml: ttml("e") }]);
    is((await get("Song E (Meditation)", "X", "", 200)).timing, "none", "meditation");
    is((await get("Song E (feat. Y)", "X", "", 200)).timing, "word", "feat");
  });
  await test("repeated LRC lines appear at each of their times", async () => {
    T.sites["lrclib.net"] = lrclib([{ trackName: "Song F", artistName: "X", duration: 200, syncedLyrics: "[00:10.00][01:20.00]chorus\n[00:30.50]verse" }]);
    const r = await get("Song F", "X", "", 200);
    is(r.lines.map((l) => `${l.t}${l.text}`).join(), "10chorus,30.5verse,80chorus");
  });
  await test("Apple's own file is used first, without asking a lyrics site", async () => {
    apple("901", "Song G", "X", 200, "from apple");
    await get("Song G", "X", "", 200);  // the first look learns which song the file is
    await until("file identified", () => localStorage.getItem("aml.appleIds")?.includes('"901"'));
    T.asked = [];
    T.sites["lrc.red"] = lrcRed([{ title: "Song G", artist: "X", duration: 203, ttml: ttml("from web") }]);
    const r = await get("Song G", "X", "Other Key", 203);
    is(text(r), "from apple"); is(r.source, "Apple Music", "source");
    is(T.asked.filter((u) => !u.includes("itunes")).length, 0, "sites asked");
  });
  await test("offline is an error, is not remembered, and works once back online", async () => {
    for (const host of ["lrc.red", "lyricsplus.binimum.org", "lrclib.net"]) T.sites[host] = () => "offline";
    let failed = false;
    try { await get("Song H", "X", "", 200); } catch (e) { failed = true; }
    is(failed, true, "failed");
    T.sites = { "lrc.red": lrcRed([{ title: "Song H", artist: "X", duration: 200, ttml: ttml("back") }]) };
    is(text(await get("Song H", "X", "", 200)), "back");
  });
  await test("one broken site: no lyrics is not remembered", async () => {
    T.sites["lyricsplus.binimum.org"] = () => ({ status: 525, json: {} });
    is((await get("Song I", "X", "", 200)).timing, "none", "timing");
    T.asked = [];
    await get("Song I", "X", "", 200);
    is(T.asked.length > 0, true, "asked again");
  });
  await test("lyrics saved by older versions are looked up again", async () => {
    localStorage.setItem("aml.lyr.songj|x|50", JSON.stringify({ timing: "word", source: "LyricsPlus", matcher: 2, savedAt: Date.now(), lines: [{ t: 1, e: 2, text: "old" }] }));
    is((await get("Song J", "X", "", 200)).timing, "none", "timing");
  });

  // The whole page, driven the way the DLL does it.
  const media = (title, artist, pos, dur, status = "Playing") => T.tell({ type: "media", ok: true, hasProps: true, title, artist, album: "", status, posTicks: pos * 1e7, stampMs: Date.now(), durTicks: dur * 1e7, rate: 1 });
  const body = () => document.getElementById("lyricsBody").textContent;
  const state = () => document.getElementById("lyricsState").textContent;
  const romaji = () => [...document.querySelectorAll(".ly-rom")].map((n) => n.textContent).join(" ").trim();
  await test("the page says hello, which is what hides Apple's lyrics", () => until("hello", () => T.posted.some((m) => m.type === "hello")));
  await test("offline shows the error, then recovers by itself", async () => {
    for (const host of ["lrc.red", "lyricsplus.binimum.org", "lrclib.net"]) T.sites[host] = () => "offline";
    media("Song K", "X", 5, 200);
    await until("error text", () => state().includes("Couldn't get the lyrics"));
    T.sites = { "lrc.red": lrcRed([{ title: "Song K", artist: "X", duration: 200, ttml: ttml("recovered") }]) };
    await until("lyrics", () => body().includes("recovered"), 12000);
  });
  await test("Earlier/Later stays in place when Apple reports the next line", async () => {
    localStorage.setItem("amr.lyricsOffset", "0.5");
    try {
      T.sites["lrc.red"] = lrcRed([{ title: "Song Off", artist: "X", duration: 200, ttml: ttml("one") }]);
      media("Song Off", "X", 10, 200, "Paused");
      await until("lyrics", () => body().includes("0.5s earlier"));
      const before = T.component.lyricPosition(performance.now());
      T.tell({ type: "appleLine", text: "one" });
      const after = T.component.lyricPosition(performance.now());
      if (Math.abs(after - 10.5) > 0.2) throw new Error(`the line starts at 10 s, set 0.5 s earlier: got ${after} (before ${before})`);
    } finally { localStorage.removeItem("amr.lyricsOffset"); }
  });
  await test("a seek Apple refuses does not leave the lyrics at the tapped line", async () => {
    T.sites["lrclib.net"] = lrclib([{ trackName: "Song L", artistName: "X", duration: 200, syncedLyrics: "[00:10.00]one\n[02:30.00]far away" }]);
    media("Song L", "X", 11, 200, "Paused");
    await until("lyrics", () => body().includes("far away"));
    T.posted.length = 0;
    const line = [...document.querySelectorAll(".ly-line")].find((n) => n.textContent.includes("far away"));
    const spot = line.getBoundingClientRect();
    for (const type of ["pointerdown", "pointerup"])
      line.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1, button: 0, clientX: spot.x + 20, clientY: spot.y + 10 }));
    T.tell({ type: "seekMiss" });
    await until("seek asked", () => T.posted.some((m) => m.type === "seekTo"));
    T.tell({ type: "seekDone", id: T.posted.find((m) => m.type === "seekTo").id, ok: false, at: Date.now() });
    await until("back at line one", () => document.querySelector(".ly-line.on")?.textContent.includes("one"), 2500);
  });
  await test("Japanese and Mandarin get a reading, Cantonese does not get pinyin", async () => {
    const play = async (title, words, lang) => {
      T.sites = { "lrc.red": lrcRed([{ title, artist: "X", duration: 200, ttml: ttml(words, lang) }]) };
      media(title, "X", 5, 200);
      await until(title, () => body().includes(words));
    };
    await play("Song M", "夜に駆ける", "ja");
    await until("romaji", () => /kake/.test(romaji()), 25000);
    await play("Song N", "我愛你", "zh-Hant");
    await until("pinyin", () => /w.\s+.i\s+n/.test(romaji()));
    await play("Song O", "佢哋唔知", "zh-Hant");
    await new Promise((r) => setTimeout(r, 1500));
    is(romaji(), "", "reading by its characters");
    await play("Song P", "我愛你嗎", "yue-Hant");
    await new Promise((r) => setTimeout(r, 1500));
    is(romaji(), "", "reading by its language");
  });
  await fetch("/results", { method: "POST", body: JSON.stringify(results) });
})();
