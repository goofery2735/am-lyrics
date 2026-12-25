"use strict";
(async () => {
  const results = [];
  // run.py opens the page once per part, all at the same time. Tests in one part may build on
  // each other, tests in different parts must not.
  const only = Number(new URLSearchParams(location.search).get("part")) || 0;
  let part = 1;
  const test = async (name, run) => {
    if (only && part !== only) return;
    T.reset();
    try { await run(); results.push({ name, ok: true }); } catch (e) { results.push({ name, ok: false, error: String(e.stack || e) }); }
  };
  const is = (got, want, what = "value") => { if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`); };
  const until = async (what, check, ms = 9000) => {
    for (const end = performance.now() + ms; performance.now() < end;) { if (check()) return; await new Promise((r) => setTimeout(r, 30)); }
    throw new Error("never happened: " + what);
  };
  const $body = document.getElementById("lyricsBody");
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
  await test("times and singers written into untimed Apple lyrics are read", async () => {
    const file = (rows) => `<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="en"><body><div>${rows.map((r) => `<p>${r}</p>`).join("")}</div></body></tt>`;
    const play = (title, rows) => { T.sites["lrc.red"] = lrcRed([{ title, artist: "X", duration: 200, ttml: file(rows) }]); return get(title, "X", "", 200); };
    const r = await play("Stamped", ["[ti:Song]", "[offset:0]", "[00:00.00]Song (Live)", "[00:01.00]词：甲", "[00:02.00]曲：乙/丙", "[00:20.00]楠：", "[00:20.20]first", "[00:25.00]郑：", "[00:25.10]second", "[00:30.00]合：", "[00:30.50]他说：third", "[00:35.00]fourth"]);
    is(r.timing, "line", "timing");
    is(r.lines.map((l) => `${l.t}-${l.e}${l.side ? "R" : ""} ${l.text}`).join("|"), "20.2-25 first|25.1-30R second|30.5-35 他说：third|35-40 fourth");
    is(r.duet, true, "duet");
    const plain = await play("Unstamped", ["one", "two: three", "four", "five", "six"]);
    is(`${plain.timing} ${plain.lines.length} ${plain.duet}`, "plain 5 false");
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
  part = 2;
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
      apple("950", "Song Off", "X", 200, "one");
      await get("Song Off", "X", "", 200);
      await until("file identified", () => localStorage.getItem("aml.appleIds")?.includes('"950"'));
      media("Song Off", "X", 10, 200, "Paused");
      await until("lyrics", () => body().includes("0.5s earlier"));
      const before = T.component.lyricPosition(performance.now());
      T.tell({ type: "appleLine", text: "one" });
      const after = T.component.lyricPosition(performance.now());
      if (Math.abs(after - 10.5) > 0.2) throw new Error(`the line starts at 10 s, set 0.5 s earlier: got ${after} (before ${before})`);
    } finally { localStorage.removeItem("amr.lyricsOffset"); }
  });
  await test("Apple starting a line sets the clock by Apple's own time for it, never by other lyrics'", async () => {
    T.sites["lrc.red"] = lrcRed([{ title: "Song Clock", artist: "X", duration: 200, ttml: ttml("one").replaceAll("10.0", "9.6") }]);
    media("Song Clock", "X", 11, 200, "Paused");
    await until("lyrics", () => T.component.LYR.data?.lines[0].t === 9.6);
    const data = T.component.LYR.data, where = () => T.component.lyricPosition(performance.now());
    const before = where();
    T.tell({ type: "appleLine", text: "one" });
    if (Math.abs(where() - before) > 0.01) throw new Error("the clock followed lyrics that are not Apple's");
    data.appleLines = [{ t: 10, text: "one" }];
    T.tell({ type: "appleLine", text: "one" });
    if (Math.abs(where() - 10) > 0.01) throw new Error(`wanted 10, got ${where()}`);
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
  await test("adlibs in brackets become small ones, whole bracket lines stay", async () => {
    const show = (lines, timing = "line") => {
      const data = { source: "Test", timing, lines: lines.map((l, i) => ({ t: 10 + i * 3, e: 12 + i * 3, ...(typeof l === "string" ? { text: l } : l) })) };
      T.component.setLyrics(data);
      return data.lines.map((l) => l.text + (l.bg ? ` [${l.bg.text}]` : ""));
    };
    const cases = [
      ["Pop a bean (Pop it, pop it)", "Pop a bean [Pop it, pop it]"],
      ["Pussy **** (Pussy ****), I'm on that lean (I'm on that lean)", "Pussy ****, I'm on that lean [Pussy ****, I'm on that lean]"],
      ["(Yeah) I'm on it", "I'm on it [Yeah]"],
      ["Go (what?) now (hey)", "Go now [what? hey]"],
      ["愛してる（愛してる）", "愛してる [愛してる]"],
      ...["(Pop it, pop it)", "(Ooh) (yeah)", "(Ooh), (yeah)", "(be)cause of the word(s)", "運命(さだめ)の人", "Hey now (x2)", "Oh (no closing", "no opening) here", "plain"].map((t) => [t, t]),
    ];
    is(show(cases.map((c) => c[0])).join("\n"), cases.map((c) => c[1]).join("\n"));
    is(document.querySelectorAll(".ly-bg").length, 5, "small lines drawn");
    // Word by word: every word keeps its own time, split syllables stay joined.
    const w = (x, t, j) => ({ x, t, e: t + 0.4, ...(j ? { j: true } : {}) });
    const words = [w("Pop", 10), w("it", 10.5), w("(Pop", 11), w("it,", 11.5), w("ba", 12, true), w("by),", 12.5), w("now", 13)];
    const data = { source: "Test", timing: "word", lines: [{ t: 10, e: 13.4, text: "Pop it (Pop it, baby), now", words }] };
    T.component.setLyrics(data);
    T.component.setLyrics(data);  // drawn again (a setting changed): nothing is split twice
    const line = data.lines[0];
    is(line.words.map((x) => x.x + "@" + x.t).join(" "), "Pop@10 it,@10.5 now@13", "main words");
    is(line.bg.words.map((x) => x.x + "@" + x.t + (x.j ? "+" : "")).join(" "), "Pop@11 it,@11.5 ba@12+ by@12.5", "adlib words");
    is(`${line.text}|${line.bg.text}|${line.bg.t}|${line.bg.e}`, "Pop it, now|Pop it, baby|11|12.9");
    is(line.full, "Pop it (Pop it, baby), now", "what Apple calls the line");
  });
  await test("an adlib at the end of a line stays until it has been sung", async () => {
    const w = (x, t, e) => ({ x, t, e });
    media("Song End", "X", 11, 200, "Paused");
    await until("the song", () => T.component.LYR.key);
    await new Promise((r) => setTimeout(r, 300));
    T.component.setLyrics({ source: "Test", timing: "word", lines: [
      { t: 10, e: 13, text: "Pop it (pop it)", words: [w("Pop", 10, 11), w("it", 11, 12), w("(pop", 12, 12.5), w("it)", 12.5, 13)] },
      { t: 13, e: 16, text: "next one", words: [w("next", 13, 14), w("one", 14, 16)] }, { t: 16, e: 18, text: "last", words: [w("last", 16, 18)] }] });
    const line = (n) => [...document.querySelectorAll(".ly-line:not(.dots)")][n].classList;
    const at = async (pos) => { media("Song End", "X", pos, 200, "Paused"); await new Promise((r) => setTimeout(r, 250)); };
    await at(12.3);
    is(line(0).contains("bg-show"), true, "shown while sung");
    await at(12.92);
    await until("the next line lit up", () => line(1).contains("on"), 3000);
    is(line(0).contains("bg-show") && line(0).contains("bg-open"), true, "still there in its last moment");
    await at(13.1);
    await until("folded away once over", () => !line(0).contains("bg-show") && !line(0).contains("bg-open"), 3000);
  });
  part = 3;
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
  await test("a Mandarin and Japanese duet gets each line read in its own language", async () => {
    const lines = ["像誰踢飛的易拉罐", "一日三餐 奔波憂煩", "君が勇気なく眠り朝を迎えても", "但你的心會是藉著風的船", "大切に魔法をかけにゆくよ", "Your smile will be here"];
    T.sites = { "lrclib.net": lrclib([{ trackName: "Duet", artistName: "X", duration: 200, syncedLyrics: lines.map((l, i) => `[00:${10 + i * 5}.00] ${l}`).join("\n") }]) };
    media("Duet", "X", 5, 200);
    await until("lyrics", () => body().includes(lines[0]));
    await until("pinyin", () => /xiàng/.test(romaji()), 25000);
    const read = romaji();
    if (/[\u3040-\u30ff\u3400-\u9fff]/.test(read)) throw new Error("unread characters: " + read);
    if (!/sān cān/.test(read) || !/yuuki/.test(read) || !/taisetsu/.test(read)) throw new Error(read);
    if (/smile/.test(read)) throw new Error("English line romanised: " + read);
  });
  await test("an English line gets no romanised copy even when Apple sends one", async () => {
    const p = (n, words) => `<p begin="${n * 5}.0" end="${n * 5 + 4}.0" itunes:key="L${n}"><span begin="${n * 5}.0" end="${n * 5 + 4}.0">${words}</span></p>`;
    const roman = `<iTunesMetadata xmlns="http://music.apple.com/lyric-ttml-internal"><transliterations><transliteration xml:lang="ja-Latn"><text for="L2">ai shiteru</text><text for="L3">Ha ha; friend</text></transliteration></transliterations></iTunesMetadata>`;
    const file = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xml:lang="ja"><head><metadata>${roman}</metadata></head><body dur="3:20"><div>${p(2, "愛してる")}${p(3, "Ha ha friends")}</div></body></tt>`;
    T.sites = { "lrc.red": lrcRed([{ title: "Song Q", artist: "X", duration: 200, ttml: file }]) };
    media("Song Q", "X", 5, 200);
    await until("lyrics", () => body().includes("愛してる") && /shiteru/.test(romaji()));
    if (/friend/.test(romaji())) throw new Error(romaji());
  });
  await test("a song listed only under its Japanese title is found", async () => {
    const own = "ハイパーベンチレイション";
    T.sites["itunes.apple.com"] = (url) => ({ json: { results: url.pathname === "/search" || url.searchParams.get("country") === "TW"
      ? [{ trackId: 5, trackName: url.pathname === "/search" ? "Song S" : own, artistName: "X", trackTimeMillis: 200000 }] : [] } });
    T.sites["lyricsplus.binimum.org"] = (url) => url.searchParams.get("title") === own ? plus("found it", { source: "Musixmatch", title: own })() : { status: 404, json: {} };
    T.sites["lrc.red"] = lrcRed([]);
    const r = await get("Song S", "X", "", 200);
    is(text(r), "found it"); is(r.timing, "word", "timing");
    T.sites["lyricsplus.binimum.org"] = () => plus("another song", { source: "Musixmatch", title: "Twilight" })();
    is((await get("Song T", "X", "", 200)).timing, "none", "another song's words");
  });
  await test("a singer listed only under their Japanese name is found", async () => {
    T.sites["itunes.apple.com"] = (url) => ({ json: { results: url.pathname === "/search" ? (url.searchParams.get("entity") === "musicArtist" ? [{ artistId: 9, artistName: "Mika N" }] : [])
      : [{ artistId: 9, artistName: "Mika N" }, { artistId: 8, artistName: "別人" }, { artistId: 9, artistName: "NANA & 中島 美嘉" }, { artistId: 9, artistName: "中島 美嘉" }] } });
    T.sites["lyricsplus.binimum.org"] = (url) => url.searchParams.get("artist") === "毛不易, 中島美嘉" ? plus("found her", { source: "Musixmatch" })() : { status: 404, json: {} };
    T.sites["lrclib.net"] = lrclib([{ trackName: "别处的你 Another me", artistName: "毛不易", duration: 200, syncedLyrics: "[00:10.00] found her" }]);
    await get("别处的你 Another me", "毛不易, Mika N", "", 200);
    for (let i = 0; i < 40 && (await get("别处的你 Another me", "毛不易, Mika N", "", 200)).timing !== "word"; i++) await new Promise((f) => setTimeout(f, 100));
    const r = await get("别处的你 Another me", "毛不易, Mika N", "", 200);
    is(text(r), "found her"); is(r.timing, "word", "timing");
    is(Object.keys(localStorage).some((k) => k.startsWith("aml.lyr.") && (localStorage.getItem(k) || "").includes("LRCLIB") && k.includes("别处的你")), false, "lesser answer kept");
  });
  await test("QQ Music is neither asked for nor accepted", async () => {
    T.sites["lyricsplus.binimum.org"] = () => plus("finicky", { source: "QQ Music", title: "Song U", totalDuration: "3:20.0" })();
    T.sites["lrclib.net"] = lrclib([{ trackName: "Song U", artistName: "X", duration: 200, syncedLyrics: "[00:10.00] steady" }]);
    const r = await get("Song U", "X", "", 200);
    is(text(r), "steady");
    const asked = T.asked.filter((u) => u.includes("lyricsplus")).map((u) => new URL(u).searchParams.get("source"));
    if (!asked.length || asked.some((s) => !s || /qq/i.test(s))) throw new Error(JSON.stringify(asked));
  });
  await test("other lyrics are moved onto Apple's line starts", async () => {
    const starts = [10, 16, 21, 29, 34, 41], texts = ["one", "two", "three", "four", "five", "six"].map((w) => "line " + w);
    const p = (t, words) => `<p begin="${t}.0" end="${t + 3}.0">${words}</p>`;
    apple("777001", "Song R", "X", 200, "unused");
    T.files[0].json = JSON.stringify({ data: [{ id: "777001", attributes: { ttml: `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Line" xml:lang="en"><body dur="3:20"><div>${starts.map((t, i) => p(t, texts[i])).join("")}</div></body></tt>` } }] });
    T.sites["lyricsplus.binimum.org"] = () => ({ json: { type: "Word", metadata: { source: "Musixmatch", title: "Song R", totalDuration: "3:20.0" }, lyrics: starts.map((t, i) => ({ time: t * 1000 + 1400 + (i % 2) * 100, duration: 2000, text: texts[i], syllabus: [{ time: t * 1000 + 1400 + (i % 2) * 100, duration: 900, text: texts[i] }] })) } });
    let r;
    for (let i = 0; i < 40; i++) { r = await get("Song R", "X", "", 200); if (r.aligned) break; await new Promise((f) => setTimeout(f, 100)); }
    is(r.timing, "word", "timing");
    if (Math.abs(r.lines[1].t - 16) > 0.11 || Math.abs(r.lines[1].words[0].t - r.lines[1].t) > 0.001) throw new Error(JSON.stringify(r.lines[1]));
    is(r.appleLines?.map((l) => l.t).join(), starts.join(), "Apple's starts beside them");
    const again = await get("Song R", "X", "", 200);
    is(again.lines[1].t, r.lines[1].t, "not moved twice");
  });
  part = 2;
  await test("Apple's late lines are moved earlier, only when every other timing says so", async () => {
    const starts = [10, 16, 21, 29, 34, 41], words = ["one", "two", "three", "four", "five", "six"].map((w) => "late " + w);
    const lines = starts.map((t, i) => `<p begin="${t}.0" end="${t + 3}.0">${words[i]}</p>`).join("");
    const file = `<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="en"><body dur="3:20"><div>${lines}</div></body></tt>`;
    const copy = (late, artist, duration = 200) => ({ artistName: artist, duration, syncedLyrics: starts.map((t, i) => `[00:${(t - late).toFixed(2).padStart(5, "0")}]${words[i]}`).join("\n") });
    const play = async (title, copies) => {
      T.reset();
      T.sites["lrc.red"] = lrcRed([{ title, artist: "X", duration: 200, ttml: file }]);
      T.sites["lrclib.net"] = lrclib(copies.map((c) => ({ trackName: title, ...c })));
      const r = await get(title, "X", "", 200);
      is(r.source, "Apple Music (lrc.red)", "source");
      return r.lines[1].t;
    };
    is(await play("Late A", [copy(1, "someone else")]), 15, "one copy, singer written differently");
    is(await play("Late B", [copy(1, "X"), copy(0.6, "Y")]), 15.4, "the smallest answer");
    is(await play("Late C", [copy(1, "X"), copy(0, "Y")]), 16, "one copy agrees with Apple");
    is(await play("Late D", [copy(1, "X", 206)]), 16, "another recording");
    is(await play("Late E", [copy(-1, "X")]), 16, "Apple early");
    is(await play("Late F", []), 16, "nothing to go by");
  });
  await test("Apple's lyrics saved during the first search show at once, with no \"no lyrics\" before", async () => {
    const slowly = (json) => async () => { await new Promise((r) => setTimeout(r, 800)); return { json }; };
    T.sites["lrc.red"] = slowly({ results: [] });
    T.sites["lyricsplus.binimum.org"] = slowly({ results: [] });
    T.sites["lrclib.net"] = slowly([]);
    media("Song V", "X", 1, 200);
    const start = performance.now();
    await new Promise((r) => setTimeout(r, 400));
    apple("777002", "Song V", "X", 200, "from Apple");
    T.tell({ type: "appleFilesChanged" });
    const seen = new Set();
    await until("Apple's lyrics on the page", () => { seen.add(T.component.LYR.status); return T.component.LYR.data?.lines?.[0]?.text === "from Apple"; }, 12000);
    const took = performance.now() - start;
    if (took > 3500 || seen.has("none")) throw new Error(`after ${Math.round(took)} ms, seen ${[...seen]}`);
  });
  await test("Apple's own word-by-word lyrics are not looked up again", async () => {
    await new Promise((r) => setTimeout(r, 300));
    const looked = () => T.posted.filter((m) => m.type === "appleFiles").length;
    const before = looked();
    await new Promise((r) => setTimeout(r, 2600));
    is(looked(), before, "lookups");
  });
  await test("nothing is drawn while paused, and it wakes up on play", async () => {
    let frames = 0;
    const real = window.requestAnimationFrame;
    window.requestAnimationFrame = (f) => { frames++; return real(f); };
    const count = async (ms) => { frames = 0; await new Promise((r) => setTimeout(r, ms)); return frames; };
    try {
      media("Song V", "X", 9, 200, "Paused");
      // A last timing correction may still glide into place for about a second after a pause.
      let since = performance.now();
      await until("the drawing to stop", () => { if (!$body.classList.contains("resting")) since = performance.now(); return performance.now() - since > 700; }, 6000);
      const paused = await count(1000);
      media("Song V", "X", 9, 200);
      await until("the drawing to start", () => !$body.classList.contains("resting"), 1500);
      const playing = await count(1000);
      if (paused > 8 || playing < 25) throw new Error(`${paused} frames paused, ${playing} playing`);
    } finally { window.requestAnimationFrame = real; }
  });
  await test("a song with no lyrics anywhere still says so", async () => {
    media("Song W", "X", 1, 200);
    await until("no lyrics", () => T.component.LYR.status === "none", 6000);
  });
  await fetch(`/results?part=${only}`, { method: "POST", body: JSON.stringify(results) });
})();
