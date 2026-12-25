// The mod's own lyrics lookup, run in the page so the mod needs no PC host. A port of the
// Remote host's Lyrics.cs: Apple Music's own saved lyric files (read through the DLL), then
// lrc.red and LyricsPlus (Apple's word-timed lyrics) and LRCLIB (line by line).
// Shared logic: a fix here belongs in host/AppleMusicRemote/Lyrics.cs too, and the other way
// round (see ../NOTE-lyrics-sync.md). Left out on purpose: the host's Apple Music web
// lookup with keys pasted in its tray (the mod sits in Apple's lyrics view, so Apple's own
// saved file for the song is there anyway).
"use strict";

window.AmlLyricsFetch = (() => {
  const TIMING = { WORD: "word", LINE: "line", PLAIN: "plain", NONE: "none" };
  const TT = "http://www.w3.org/ns/ttml";
  const TTM = "http://www.w3.org/ns/ttml#metadata";
  const XMLNS = "http://www.w3.org/XML/1998/namespace";

  let log = () => {};
  let notifyChanged = () => {};
  // Set by standalone.js: appleFiles() -> [{ path, written (ms), id, length (s) }],
  // appleFile(path) -> the file's text or null.
  let bridge = null;

  const round3 = (v) => Math.round(v * 1000) / 1000;

  // ------------------------------------------------------------------ text

  const isWs = (c) => /\s/u.test(c);
  const isLetterOrDigit = (c) => /[\p{L}\p{Nd}]/u.test(c);
  const isHangul = (c) => c >= "가" && c <= "힣";

  function norm(text) {
    let out = "";
    for (const c of String(text ?? "").normalize("NFKC").toLowerCase()) if (isLetterOrDigit(c)) out += c;
    return out;
  }

  // "Song (feat. Someone) [Remastered]" -> "Song": other catalogues word these extras differently.
  function baseTitle(title) {
    let s = title.replace(/\s*[([][^)\]]*\b(?:feat|featuring|ft|with|remaster(?:ed)?|version|ver|edit|explicit|clean|bonus|deluxe)\b[^)\]]*[)\]]/gi, "");
    s = s.replace(/\s+[([]?(feat\.?|ft\.)\s.*$/i, "");
    return s.trim().length > 0 ? s.trim() : title;
  }

  // Windows reports some songs as "Artist — Album" with no album of its own.
  function splitAlbum(artist, album) {
    const at = artist.indexOf(" — ");
    if (at < 0) return [artist, album];
    return [artist.slice(0, at), album && album.trim() ? album : artist.slice(at + 3)];
  }

  function albumBase(album) {
    for (const suffix of [" - Single", " - EP"])
      if (album.toLowerCase().endsWith(suffix.toLowerCase())) album = album.slice(0, -suffix.length);
    return album;
  }

  function firstArtist(artist) {
    let text = artist || "";
    for (const separator of [" & ", ", ", " feat", " x ", " X ", " and "]) {
      const at = text.toLowerCase().indexOf(separator.toLowerCase());
      if (at > 0) text = text.slice(0, at);
    }
    return text.trim();
  }

  const isLatinTitle = (title) => ![...title].some((c) => /\p{L}/u.test(c) && c.codePointAt(0) > 0x24f);

  function titleMatches(want, got) {
    const a = norm(want), b = norm(got);
    if (!a || !b) return false;
    if (a === b) return true;
    const c = norm(baseTitle(want)), d = norm(baseTitle(got));
    return c.length > 0 && c === d;
  }

  // True when one name sits inside the other as whole words: "Eve" is in "Eve & Gwen Stefani" but not
  // in "Steve Lacy". Spacing and dots may differ ("AC/DC", "ACDC"). Chinese, Japanese and Korean
  // names have no spaces to go by, so there any overlap counts.
  function nameInside(whole, part) {
    const wanted = norm(part);
    if (!wanted) return false;
    if (/[\u1100-\u11ff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(wanted)) return norm(whole).includes(wanted);
    const words = String(whole ?? "").split(/[^\p{L}\p{N}]+/u).map(norm).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      let run = "";
      for (let j = i; j < words.length && run.length < wanted.length; j++) run += words[j];
      if (run === wanted) return true;
    }
    return false;
  }

  function artistMatches(want, got) {
    if (!norm(want) || !norm(got) || norm(want) === norm(got)) return true;
    return nameInside(want, got) || nameInside(got, want) || nameInside(got, firstArtist(want));
  }

  // A different cut of the same song (live, acoustic, extended) has different timing.
  const durationMatches = (want, got) => want <= 0 || got <= 0 || Math.abs(want - got) <= 3.5;
  // What the extras in a title say about the recording: "Song (Acoustic Version)" -> acoustic.
  const CUTS = ["live", "acoustic", "unplugged", "remix", "instrumental", "karaoke", "demo", "extended", "sped up", "slowed",
    "nightcore", "piano", "orchestral", "stripped", "radio edit", "taylor's version"];
  const LANGUAGES = ["japanese", "korean", "english", "chinese", "mandarin", "cantonese", "spanish", "french", "german", "italian", "portuguese"];
  function extras(title, words) {
    const parts = [...String(title || "").toLowerCase().replace(/\u2019/g, "'").matchAll(/[([]([^)\]]*)[)\]]|\s-\s(.*)$/g)].map((m) => m[1] ?? m[2]).join(" | ");
    return words.filter((word) => new RegExp(`\\b${word}\\b`).test(parts)).join();
  }
  // "Song (Japanese Version)" and "Song" have different words, not just different timing.
  const sameLanguage = (want, got) => extras(want, LANGUAGES) === extras(got, LANGUAGES);
  // True when the timing cannot be trusted: the lengths are far apart, or the titles name
  // different recordings and the lengths do not say otherwise.
  function otherCut(wantTitle, wantLength, gotTitle, gotLength) {
    const known = wantLength > 0 && gotLength > 0;
    if (known && durationMatches(wantLength, gotLength)) return false;
    return extras(wantTitle, CUTS) !== extras(gotTitle, CUTS) || (known && Math.abs(wantLength - gotLength) > 12);
  }
  // The words of another recording of the song are still right; its timing is not.
  function untime(dto) {
    if (!dto || dto.timing === TIMING.NONE) return dto;
    dto.timing = TIMING.PLAIN;
    dto.duet = false;
    dto.lines = dto.lines.filter((l) => l.text)
      .map((l) => (l.rom?.text ? { t: 0, e: 0, text: l.text, rom: { t: 0, e: 0, text: l.rom.text } } : { t: 0, e: 0, text: l.text }));
    return dto;
  }
  const albumKey = (album) => norm(albumBase(album));
  function albumMatches(want, got) {
    const a = albumKey(want), b = albumKey(got);
    return a.length > 0 && b.length > 0 && (a === b || a.includes(b) || b.includes(a));
  }

  // ------------------------------------------------------------------ TTML (Apple's format)

  function parseTime(raw) {
    if (raw == null || !String(raw).trim()) return NaN;
    const text = String(raw).trim().replace(/s+$/, "");
    let total = 0;
    for (const part of text.split(":")) {
      if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(part)) return NaN;
      const value = Number(part);
      if (!Number.isFinite(value)) return NaN;
      total = total * 60 + value;
    }
    return total;
  }

  const role = (e) => e.getAttributeNS(TTM, "role") || "";
  const skipped = (e) => role(e) === "x-translation" || role(e) === "x-roman";
  const isTt = (node, name) => node.nodeType === 1 && node.namespaceURI === TT && node.localName === name;
  const isText = (node) => node.nodeType === 3 || node.nodeType === 4;
  const squash = (text) => text.replace(/\s+/gu, " ").trim();

  function visibleText(p) {
    let out = "";
    const walk = (node) => {
      if (isText(node)) out += node.nodeValue;
      else if (node.nodeType === 1) {
        if (skipped(node) || role(node) === "x-bg") return;
        if (isTt(node, "br")) { out += " "; return; }
        for (const child of node.childNodes) walk(child);
      }
    };
    for (const node of p.childNodes) walk(node);
    return out;
  }

  // Pieces with no white space between them are syllables of one word: j marks the join.
  function collectWords(parent, main, bg, inBg) {
    for (const node of parent.childNodes) {
      if (isText(node)) {
        // White space between two timed pieces means a new word starts.
        const list = inBg ? bg : main;
        const value = node.nodeValue;
        if (list.length > 0 && value.length > 0 && isWs(value[0])) delete list[list.length - 1].j;
        else if (list.length > 0 && value.trim().length > 0) {
          // Loose text between spans (rare): keep it with the previous piece.
          list[list.length - 1].x += value.trimEnd();
          if (isWs(value[value.length - 1])) delete list[list.length - 1].j;
        }
        continue;
      }
      if (!isTt(node, "span") || skipped(node)) continue;
      const childBg = inBg || role(node) === "x-bg";
      const begin = parseTime(node.getAttribute("begin"));
      const hasTimedChildren = [...node.children].some((c) => isTt(c, "span") && c.hasAttribute("begin"));
      if (hasTimedChildren || Number.isNaN(begin)) {
        const list = childBg ? bg : main;
        // A container ends the word before it.
        if (list.length > 0) delete list[list.length - 1].j;
        collectWords(node, main, bg, childBg);
        if (list.length > 0) delete list[list.length - 1].j;
        continue;
      }
      const value = node.textContent;
      if (value.trim().length === 0) continue;
      const end = parseTime(node.getAttribute("end"));
      const word = { t: begin, e: Number.isNaN(end) ? begin + 0.3 : Math.max(end, begin), x: value.trim() };
      // Assume joined until white space proves otherwise.
      if (!isWs(value[value.length - 1])) word.j = true;
      (childBg ? bg : main).push(word);
    }
    if (!inBg && main.length > 0) delete main[main.length - 1].j;
    if (bg.length > 0) delete bg[bg.length - 1].j;
  }

  function join(words) {
    let out = "";
    for (const word of words) out += word.x + (word.j === true ? "" : " ");
    return out.trim();
  }

  // Apple writes background vocals as "(ooh, yeah)"; the small type already says that.
  function trimBrackets(words) {
    if (!words.length) return;
    if (words[0].x.startsWith("(")) words[0].x = words[0].x.slice(1);
    const last = words[words.length - 1];
    if (last.x.endsWith(")")) last.x = last.x.slice(0, -1);
    for (let i = words.length - 1; i >= 0; i--) if (!words[i].x) words.splice(i, 1);
  }

  // Some songs reach Apple as an .lrc text pasted in as plain words: "[02:24.66]..." with the
  // time in front of every line, the singer's name on a line of its own ("楠：") and the
  // credits on top. Returns the timed lines, or null for ordinary untimed lyrics.
  function parseStamped(plain) {
    const all = parseLrc(plain.join("\n"), 0);
    if (all.length < 5 || all.length < plain.length * 0.6) return null;
    // "[offset:500]" means every line comes half a second sooner.
    const sooner = Number(/^\[offset:\s*([+-]?\d+)\]/im.exec(plain.join("\n"))?.[1] || 0) / 1000;
    if (sooner) for (const line of all) { line.t = Math.max(0, round3(line.t - sooner)); line.e = Math.max(0, round3(line.e - sooner)); }
    // The title, then "words: someone", "music: someone" and so on, before anyone sings.
    const isCredit = (text) => /^[^:：]{1,12}[:：]\s*\S/u.test(text);
    const top = isCredit(all[0].text) ? 0 : 1;
    let first = top;
    while (first < all.length && isCredit(all[first].text)) first++;
    if (first - top >= 2) all.splice(0, first);
    const label = (text) => /^([^\s:：]{1,8})[:：]$/u.exec(text)?.[1];
    const together = /^(?:合|齐|齊|合唱|all|both|together)$/i;
    const singers = [...new Set(all.map((l) => label(l.text)).filter((name) => name && !together.test(name)))];
    const lines = [];
    let side = 0;
    for (const line of all) {
      const name = label(line.text);
      if (name) { side = singers.length > 1 && !together.test(name) ? singers.indexOf(name) % 2 : 0; continue; }
      if (side) line.side = 1;
      lines.push(line);
    }
    return lines.length ? lines : null;
  }

  function parseTtml(ttml) {
    if (!ttml) return null;
    const doc = new DOMParser().parseFromString(ttml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length || !doc.documentElement) {
      log("lyrics: TTML lyrics parse failed");
      return null;
    }
    const all = [...doc.getElementsByTagName("*")];

    // Which singer goes on which side: the first person heard is on the left and a
    // second person is on the right. Groups ("everyone") stay on the left.
    const persons = new Set();
    for (const agent of doc.getElementsByTagNameNS(TTM, "agent")) {
      if (agent.hasAttributeNS(XMLNS, "id") && (agent.getAttribute("type") ?? "person") === "person")
        persons.add(agent.getAttributeNS(XMLNS, "id"));
    }
    const sides = new Map();

    // Apple ships a Latin-letter version of Japanese, Chinese and Korean lines in the
    // file's header, keyed by line.
    const roman = new Map();
    const lang = (e) => e.getAttributeNS(XMLNS, "lang") || "";
    const latin = all.filter((e) => e.localName === "transliteration" && lang(e).toLowerCase().includes("-latn"))
      .sort((a, b) => (lang(a).toLowerCase().includes("jyutping") ? 1 : 0) - (lang(b).toLowerCase().includes("jyutping") ? 1 : 0))[0];
    if (latin) {
      for (const text of latin.children) {
        if (text.localName !== "text" || !text.hasAttribute("for")) continue;
        const romanMain = [], romanBg = [];
        collectWords(text, romanMain, romanBg, false);
        if (romanMain.length) {
          roman.set(text.getAttribute("for"), { t: romanMain[0].t, e: romanMain[romanMain.length - 1].e, text: join(romanMain), words: romanMain });
        } else {
          const flat = squash(visibleText(text));
          if (flat) roman.set(text.getAttribute("for"), { t: 0, e: 0, text: flat });
        }
      }
    }

    const dto = { timing: TIMING.NONE, duet: false, local: false, lines: [] };
    if (lang(doc.documentElement)) dto.language = lang(doc.documentElement);
    let anyWords = false, anyTimed = false;
    const plain = [];
    for (const p of doc.getElementsByTagNameNS(TT, "p")) {
      const begin = parseTime(p.getAttribute("begin"));
      const end = parseTime(p.getAttribute("end"));
      if (Number.isNaN(begin)) {
        const text = squash(visibleText(p));
        if (text) plain.push(text);
        continue;
      }
      anyTimed = true;
      const line = { t: begin, e: Number.isNaN(end) ? begin : end, text: "" };
      let agentId = p.hasAttributeNS(TTM, "agent") ? p.getAttributeNS(TTM, "agent") : null;
      for (let up = p.parentElement; agentId === null && up; up = up.parentElement)
        if (up.hasAttributeNS(TTM, "agent")) agentId = up.getAttributeNS(TTM, "agent");
      if (agentId !== null && persons.has(agentId)) {
        let side = sides.get(agentId);
        if (side === undefined) { side = sides.size % 2; sides.set(agentId, side); }
        if (side === 1) line.side = 1;
      }
      const main = [], bg = [];
      collectWords(p, main, bg, false);
      if (main.length) {
        anyWords = true;
        line.words = main;
        line.text = join(main);
      } else {
        line.text = squash(visibleText(p));
      }
      if (bg.length) {
        trimBrackets(bg);
        if (bg.length) line.bg = { t: bg[0].t, e: bg[bg.length - 1].e, text: join(bg), words: bg };
      }
      if (!line.text && !line.bg) continue;
      const key = [...p.attributes].find((a) => a.localName === "key")?.value;
      // A line that is already in Latin letters needs no second copy.
      const rom = key !== undefined ? roman.get(key) : undefined;
      if (rom && norm(rom.text) !== norm(line.text)) line.rom = rom;
      dto.lines.push(line);
    }

    if (!anyTimed) {
      if (!plain.length) return null;
      const stamped = parseStamped(plain);
      dto.timing = stamped ? TIMING.LINE : TIMING.PLAIN;
      dto.lines = stamped ?? plain.map((text) => ({ t: 0, e: 0, text }));
      dto.duet = dto.lines.some((l) => l.side === 1);
    } else {
      dto.lines.sort((a, b) => a.t - b.t);
      dto.timing = anyWords ? TIMING.WORD : TIMING.LINE;
      dto.duet = sides.size > 1 && dto.lines.some((l) => l.side === 1) && dto.lines.some((l) => l.side !== 1);
      if (!dto.duet) for (const l of dto.lines) delete l.side;
    }
    const writers = [...new Set(all.filter((e) => e.localName === "songwriter").map((e) => e.textContent.trim()).filter(Boolean))];
    if (writers.length) dto.writers = writers;
    return dto.lines.length ? dto : null;
  }

  // Some lyric files write their line breaks as the two characters "\n" (as words of
  // their own, or inside a line's text), which squashed a whole verse into one line.
  // Split those into real lines.
  const isLiteralBreak = (s) => ["\\n", "/n", "\\r\\n"].includes(s.trim());

  function packStragglers(words) {
    // Walk back from the end: a short word lasting several seconds is placed just
    // before the word after it, keeping at most 0.5 s of its length.
    for (let i = words.length - 2; i >= 0; i--) {
      const w = words[i], next = words[i + 1];
      if (w.x.length > 6 || (w.e - w.t <= 2.5 && next.t - w.e <= 2.5)) continue;
      w.e = next.t;
      w.t = next.t - 0.5;
    }
  }

  function fixLiteralBreaks(dto) {
    if (!dto.lines.some((l) => l.text.includes("\\n") || (l.words || []).some((w) => isLiteralBreak(w.x)))) return dto;
    const lines = [];
    for (const line of dto.lines) {
      if (line.words?.length) {
        let piece = [];
        const flush = () => {
          if (!piece.length) return;
          delete piece[piece.length - 1].j;
          packStragglers(piece);
          const out = { t: piece[0].t, e: piece[piece.length - 1].e, text: join(piece), words: piece };
          if (line.side !== undefined) out.side = line.side;
          lines.push(out);
          piece = [];
        };
        for (const w of line.words) {
          if (isLiteralBreak(w.x)) { flush(); continue; }
          piece.push(w);
        }
        flush();
        if (lines.length && line.bg) lines[lines.length - 1].bg = line.bg;
      } else if (line.text.includes("\\n")) {
        const parts = line.text.split("\\n").map((p) => p.trim()).filter(Boolean);
        if (!parts.length) continue;
        const total = parts.reduce((sum, p) => sum + p.length, 0);
        const span = Math.max(0, line.e - line.t);
        let at = line.t;
        for (const p of parts) {
          const length = span * p.length / Math.max(1, total);
          const out = { t: at, e: at + length, text: p };
          if (line.side !== undefined) out.side = line.side;
          lines.push(out);
          at += length;
        }
      } else lines.push(line);
    }
    dto.lines = lines;
    return dto;
  }

  // ------------------------------------------------------------------ Korean, romanised by rule
  //
  // Hangul spells out its own sounds, so a line can be romanised from its letters when the
  // lyric file brings no Latin version of its own (Revised Romanisation letter values, a
  // final consonant carried over to a following vowel; close rather than perfect).
  const KO_INITIAL = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
  const KO_MEDIAL = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"];
  const KO_FINAL = ["", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"];
  const KO_FINAL_LINKED = ["", "g", "kk", "ks", "n", "nj", "n", "d", "r", "lg", "lm", "lb", "ls", "lt", "lp", "r", "m", "b", "ps", "s", "ss", "ng", "j", "ch", "k", "t", "p", ""];
  const opensWithVowel = (c) => !!c && isHangul(c) && Math.floor((c.charCodeAt(0) - 0xac00) / 588) === 11;

  function romaniseKorean(text, vowelFollows = false) {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (!isHangul(c)) { out += c; continue; }
      const index = c.charCodeAt(0) - 0xac00;
      const final = index % 28;
      out += KO_INITIAL[Math.floor(index / 588)] + KO_MEDIAL[Math.floor(index / 28) % 21];
      if (final === 0) continue;
      // A following syllable that opens with a vowel takes this consonant with it.
      const linked = i + 1 < text.length ? opensWithVowel(text[i + 1]) : vowelFollows;
      out += linked ? KO_FINAL_LINKED[final] : KO_FINAL[final];
    }
    return out;
  }

  function romaniseKoreanLine(line) {
    if (![...line.text].some(isHangul)) return null;
    if (!line.words?.length) return { t: line.t, e: line.e, text: romaniseKorean(line.text) };
    const words = line.words.map((word, i) => {
      // Pieces of one word are joined, so the next piece decides how this one ends.
      const next = word.j === true && i + 1 < line.words.length ? line.words[i + 1].x : "";
      const out = { t: word.t, e: word.e, x: romaniseKorean(word.x, opensWithVowel(next[0])) };
      if (word.j === true) out.j = true;
      return out;
    });
    return { t: line.t, e: line.e, text: join(words), words };
  }

  // Rough sung-syllable count of original text: kana one each (small ya/yu/yo and vowels
  // merge into the one before), kanji about two, Latin about one per two letters.
  function sourceSyllables(text) {
    let n = 0;
    for (const c of text) {
      if ("ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ".includes(c)) continue;
      const code = c.codePointAt(0);
      if ((code >= 0x3041 && code <= 0x30ff) || isHangul(c)) n += 1;
      else if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) n += 2;
      else if (isLetterOrDigit(c)) n += code < 0x250 ? 0.5 : 1;
    }
    return n;
  }

  // Syllables (morae) in a romanised word: one per vowel, a syllabic n, a doubled consonant.
  function latinSyllables(token) {
    const s = token.toLowerCase();
    const vowel = (c) => "aeiouāēīōūâêîôû".includes(c);
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i], next = i + 1 < s.length ? s[i + 1] : "";
      if (vowel(c)) n++;
      else if (c === "n" && !vowel(next) && next !== "y" && i > 0) n++;
      else if (/\p{L}/u.test(c) && c === next && c !== "n") n++;
      else if (/\p{Nd}/u.test(c)) n++;
    }
    return n;
  }

  // Romaji, pinyin and the like often arrive as one untimed line: spread its words over the
  // sung line by syllable share.
  function spreadRomanText(line, romText) {
    const source = line.words.filter((w) => w.e > w.t).map((w) => ({ t: w.t, e: w.e, weight: sourceSyllables(w.x) })).filter((w) => w.weight > 0);
    const total = source.reduce((sum, w) => sum + w.weight, 0);
    if (total <= 0) return null;
    const tokens = romText.split(/\s+/u).filter(Boolean);
    if (!tokens.length) return null;
    const weights = tokens.map((t) => Math.max(1, latinSyllables(t)));
    const romTotal = weights.reduce((a, b) => a + b, 0);
    const timeAt = (share) => {
      const target = share * total;
      let before = 0;
      for (const w of source) {
        if (target <= before + w.weight) return w.t + (w.e - w.t) * Math.min(1, Math.max(0, (target - before) / w.weight));
        before += w.weight;
      }
      return source[source.length - 1].e;
    };
    const words = [];
    let done = 0;
    for (let i = 0; i < tokens.length; i++) {
      const start = timeAt(done / romTotal);
      done += weights[i];
      words.push({ t: round3(start), e: round3(timeAt(done / romTotal)), x: tokens[i] });
    }
    return { t: words[0].t, e: words[words.length - 1].e, text: join(words), words };
  }

  // Apple spaces its Korean romanisation one syllable at a time; each Korean piece takes one
  // token per Hangul syllable plus one per Latin word inside it. Null when counts differ.
  function timeRomanText(line, romText) {
    const tokens = [];
    for (const raw of romText.split(/\s+/u).filter(Boolean)) {
      if (![...raw].some(isLetterOrDigit) && tokens.length) tokens[tokens.length - 1] += raw;
      else tokens.push(raw);
    }
    const words = [];
    let at = 0;
    for (let i = 0; i < line.words.length; i++) {
      const word = line.words[i];
      let need = 0, inLatin = false;
      for (const c of word.x) {
        if (isHangul(c)) { need++; inLatin = false; }
        else if (isLetterOrDigit(c)) { if (!inLatin) need++; inLatin = true; }
        else inLatin = false;
      }
      if (need === 0) continue;
      if (at + need > tokens.length) return null;
      const x = tokens.slice(at, at + need).join(" ");
      at += need;
      const next = i + 1 < line.words.length ? line.words[i + 1].x : "";
      const out = { t: word.t, e: word.e, x };
      if (word.j === true && ![...word.x].some(isHangul) && ![...next].some(isHangul)) out.j = true;
      words.push(out);
    }
    if (at !== tokens.length || !words.length) return null;
    return { t: line.t, e: line.e, text: join(words), words };
  }

  function addKoreanRomanisation(lyrics) {
    for (const line of lyrics.lines) {
      if (!line.rom) { const rom = romaniseKoreanLine(line); if (rom) line.rom = rom; continue; }
      // Apple sometimes ships Korean romanisation as one untimed line: borrow the Korean words' times.
      if (line.words?.length && !line.rom.words?.length && [...line.text].some(isHangul))
        line.rom = timeRomanText(line, line.rom.text) ?? romaniseKoreanLine(line) ?? line.rom;
    }
  }

  function timeUntimedRomanisation(lyrics) {
    if (lyrics.timing !== TIMING.WORD) return;
    const fix = (line) => {
      const rom = line.rom;
      if (!rom || rom.words?.length || !line.words?.length || !rom.text?.trim()) return;
      line.rom = spreadRomanText(line, rom.text) ?? rom;
    };
    for (const line of lyrics.lines) {
      fix(line);
      if (line.bg) fix(line.bg);
    }
  }

  // ------------------------------------------------------------------ choosing between answers

  const rank = (timing) => ({ word: 3, line: 2, plain: 1 })[timing] || 0;
  function quality(dto) {
    const source = dto.source || "";
    return rank(dto.timing) * 10 + (source === "Apple Music" ? 3 : /lrc\.red/i.test(source) ? 2 : /LyricsPlus/i.test(source) ? 1 : 0);
  }
  const hasLyrics = (value) => !!value && value.timing !== TIMING.NONE && value.lines.length > 0;
  function preferLyrics(current, candidate) {
    if (!hasLyrics(candidate)) return false;
    if (!hasLyrics(current)) return true;
    if (rank(candidate.timing) !== rank(current.timing)) return rank(candidate.timing) > rank(current.timing);
    if (!!candidate.local !== !!current.local) return !candidate.local;
    return quality(candidate) > quality(current);
  }
  // The same words at the same times: not worth swapping one for the other mid-song.
  function sameLyrics(a, b) {
    if (a.timing !== b.timing || !a.lines.length || !b.lines.length) return false;
    const words = (dto) => norm(dto.lines.map((l) => l.text).join(""));
    const near = (x, y) => Math.abs(x.t - y.t) < 0.5;
    return near(a.lines[0], b.lines[0]) && near(a.lines[a.lines.length - 1], b.lines[b.lines.length - 1]) && words(a) === words(b);
  }

  // ------------------------------------------------------------------ web plumbing

  const str = (o, name) => (o && typeof o === "object" && typeof o[name] === "string" ? o[name] : "");
  const num = (o, name) => (o && typeof o === "object" && typeof o[name] === "number" ? o[name] : 0);

  // null: the site answered and has nothing. Throws when it gave no proper answer (offline,
  // too slow, broken, too many requests), so that is never mistaken for "no lyrics exist".
  async function getText(url, timeoutSeconds = 10, signal) {
    const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
    const host = new URL(url).host;
    let response, text;
    try {
      response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, credentials: "omit" });
      text = response.ok ? await response.text() : "";
    } catch (e) {
      throw new Error(`${host} did not answer (${e.name})`);
    }
    if (response.status >= 500 || [403, 408, 429].includes(response.status)) throw new Error(`${host} answered ${response.status}`);
    // Lyrics are small. Anything huge is not lyrics.
    return response.ok && text.length <= 2000000 ? text : null;
  }

  async function getJson(url, timeoutSeconds = 10, signal) {
    const text = await getText(url, timeoutSeconds, signal);
    if (text === null) return null;
    try { return JSON.parse(text); } catch (e) { throw new Error(`the answer from ${new URL(url).host} was unreadable`); }
  }
  // For extra help only: without it the lookup goes on.
  const tryJson = (...args) => getJson(...args).catch((e) => { log("lyrics: " + e.message); return null; });

  const q = encodeURIComponent;
  const seconds = (duration) => String(Math.round(duration));

  // ------------------------------------------------------------------ lrc.red (Apple TTML)

  async function askLrcRed(query, signal) {
    const doc = await getJson("https://lrc.red/api/v1?" + query, 10, signal);
    const rows = [];
    if (!doc || !Array.isArray(doc.results)) return rows;
    for (const row of doc.results) {
      const link = str(row, "lyricsUrl"), timing = str(row, "timing_type");
      if (!/^https:\/\//i.test(link) || timing === TIMING.NONE) continue;
      rows.push({ title: str(row, "track_name"), artist: str(row, "artist_name"), album: str(row, "album_name"), duration: num(row, "duration"), timing, url: link });
    }
    return rows;
  }

  // The same song's titles in the Japanese, Korean and Taiwanese stores, for a song the
  // home store shows in Latin letters. Empty when the store does not know the song.
  async function originalTitles(title, artist, album, duration, signal) {
    const found = await tryJson(`https://itunes.apple.com/search?entity=song&limit=25&country=${q(region || "US")}&term=${q(title + " " + firstArtist(artist))}`, 5, signal);
    const rows = (Array.isArray(found?.results) ? found.results : [])
      .filter((r) => titleMatches(title, str(r, "trackName")) && artistMatches(artist, str(r, "artistName")))
      .map((r) => ({ id: num(r, "trackId"), album: albumMatches(album, str(r, "collectionName")), off: duration > 0 ? Math.abs(num(r, "trackTimeMillis") / 1000 - duration) : 0 }))
      .filter((r) => r.id > 0 && (r.album || r.off <= 4))
      .sort((a, b) => b.album - a.album || a.off - b.off);
    if (!rows.length) return [];
    const answers = await Promise.all(["JP", "KR", "TW"].map((c) => tryJson(`https://itunes.apple.com/lookup?id=${rows[0].id}&country=${c}`, 5, signal)));
    return [...new Set(answers.map((d) => str(d?.results?.[0] ?? {}, "trackName")).filter((n) => n && !isLatinTitle(n)))];
  }

  async function fromLrcRed(title, artist, album, duration, signal) {
    let pick = null;
    const length = duration > 0 ? `&duration=${seconds(duration)}` : "";
    // Songs on the album itself come first: the album tells versions of one title apart.
    if (album) {
      const onAlbum = (await askLrcRed(`artist=${q(firstArtist(artist))}&album=${q(album)}${length}`, signal))
        .filter((r) => albumMatches(album, r.album) && artistMatches(artist, r.artist));
      const cut = (r) => otherCut(title, duration, r.title, r.duration);
      pick = onAlbum.filter((r) => titleMatches(title, r.title) && sameLanguage(title, r.title))
        .sort((a, b) => cut(a) - cut(b) || (b.timing === TIMING.WORD) - (a.timing === TIMING.WORD)
          || (duration > 0 ? Math.abs(a.duration - duration) - Math.abs(b.duration - duration) : 0))[0] ?? null;
      const otherScript = pick ? [] : onAlbum.filter((r) => isLatinTitle(title) !== isLatinTitle(r.title));
      if (otherScript.length) {
        // The album is there, but its titles are written in another script ("Yoru ni kakeru"
        // is listed as its Japanese title). The store knows the song under both.
        const names = isLatinTitle(title) ? await originalTitles(title, artist, album, duration, signal) : [];
        pick = otherScript.find((r) => names.some((n) => titleMatches(n, r.title))) ?? null;
        if (!pick && !names.length && duration > 0) {
          // Last resort: the length, only when a single song on the album comes close.
          // "Yoru ni kakeru" (258 s, listed as 261) once took the lyrics of its 259 s neighbour.
          const near = otherScript.filter((r) => r.duration > 0 && Math.abs(r.duration - duration) <= 5);
          if (near.length === 1 && Math.abs(near[0].duration - duration) <= 1.2) pick = near[0];
        }
      }
    }
    if (!pick) {
      const attempts = [[title, artist]];
      const loose = [baseTitle(title), firstArtist(artist)];
      if (loose[0] !== title || loose[1] !== artist) attempts.push(loose);
      for (const [askTitle, askArtist] of attempts) {
        let bestScore = -Infinity;
        for (const row of await askLrcRed(`track=${q(askTitle)}&artist=${q(askArtist)}${length}`, signal)) {
          if (!titleMatches(title, row.title) || !artistMatches(artist, row.artist) || !sameLanguage(title, row.title)) continue;
          // Another recording comes last: only its words can be used (see untime).
          const score = (otherCut(title, duration, row.title, row.duration) ? -50 : 0) + (row.timing === TIMING.WORD ? 10 : 0) + (norm(row.title) === norm(title) ? 4 : 0)
            + (albumMatches(album, row.album) ? 15 : 0)
            + (duration > 0 && row.duration > 0 && durationMatches(duration, row.duration) ? 20 + 3.5 - Math.abs(duration - row.duration) : 0);
          if (score > bestScore) { bestScore = score; pick = row; }
        }
        if (pick) break;
      }
    }
    if (!pick) return null;
    const parsed = parseTtml(await getText(pick.url, 10, signal));
    if (!parsed) return null;
    parsed.source = "Apple Music (lrc.red)";
    // A title in another script says nothing about the cut, so only its length counts then.
    return otherCut(title, duration, titleMatches(title, pick.title) ? pick.title : title, pick.duration) ? untime(parsed) : parsed;
  }

  // ------------------------------------------------------------------ LyricsPlus (Apple, Musixmatch)

  // How the singers sign their songs at home: "Mao Buyi, Mika Nakashima" -> "Mao Buyi, 中島美嘉".
  // The store's artist page keeps the Latin name, but the songs in the home store do not. Empty
  // when nobody is written differently there.
  async function homeArtist(artist) {
    const names = artist.split(/\s*[,&、]\s*/u).filter(Boolean).slice(0, 3);
    const home = await Promise.all(names.map(async (name) => {
      if (!isLatinTitle(name)) return name;
      const found = await tryJson(`https://itunes.apple.com/search?entity=musicArtist&limit=5&country=${q(region || "US")}&term=${q(name)}`, 5);
      const id = num((Array.isArray(found?.results) ? found.results : []).find((r) => norm(str(r, "artistName")) === norm(name)), "artistId");
      if (!id) return name;
      const lists = await Promise.all(["JP", "KR", "TW"].map((c) => tryJson(`https://itunes.apple.com/lookup?id=${id}&entity=song&limit=5&country=${c}`, 5)));
      const signed = lists.flatMap((d) => (Array.isArray(d?.results) ? d.results : []))
        .filter((r) => num(r, "artistId") === id).map((r) => str(r, "artistName"))
        .find((n) => n && !isLatinTitle(n) && !/[,&、]/u.test(n));
      return signed ? signed.replace(/\s+/gu, "") : name;
    }));
    const joined = home.join(", ");
    return joined === names.join(", ") ? "" : joined;
  }

  // It knows many Japanese, Korean and Chinese songs only by the names used at home: nothing
  // for "Yoru ni Kakeru", Apple's word timing for "夜に駆ける". With nothing word by word, ask again with the song's own title, then with the singers' own names.
  // That can take longer than the other sources get; the page takes it over when it arrives.
  async function fromLyricsPlus(title, artist, album, duration, signal) {
    let found = await askLyricsPlus(title, artist, album, duration, signal);
    if (found?.timing === TIMING.WORD) return found;
    const tryAs = async (name, by) => {
      const other = await askLyricsPlus(name, by, "", duration).catch((e) => { log("lyrics: " + e.message); return null; });
      if (other && (!found || rank(other.timing) > rank(found.timing))) found = other;
      return found?.timing === TIMING.WORD;
    };
    const latin = isLatinTitle(title);
    const titles = latin ? await originalTitles(title, artist, album, duration) : [title];
    if (!titles.length) return found;
    if (latin) for (const name of titles) if (await tryAs(name, artist)) return found;
    const by = await homeArtist(artist);
    if (by) for (const name of titles) if (await tryAs(name, by)) return found;
    return found;
  }

  async function askLyricsPlus(title, artist, album, duration, signal) {
    // Without QQ Music: each of its lines is a little early or late in its own way, and it puts
    // credits among the words.
    let query = `title=${q(title)}&artist=${q(artist)}&source=apple,lyricsplus,deezer,musixmatch-word,musixmatch`;
    if (album) query += `&album=${q(album)}`;
    if (duration > 0) query += `&duration=${seconds(duration)}`;
    const doc = await getJson("https://lyricsplus.binimum.org/v2/lyrics/get?" + query, 8, signal);
    if (!doc || !Array.isArray(doc.lyrics)) return null;
    const meta = doc.metadata && typeof doc.metadata === "object" ? doc.metadata : null;
    // This service answers with its closest guess, so check it is the same song.
    const gotTitle = str(meta, "title");
    if (gotTitle && (!titleMatches(title, gotTitle) || !sameLanguage(title, gotTitle))) return null;
    const names = Array.isArray(meta?.artists) ? meta.artists.map((a) => (typeof a === "string" ? a : str(a, "name"))).join(", ") : str(meta, "artist");
    if (names && !artistMatches(artist, names)) return null;
    // It does not always say who sings or how long the song is. A line starting after our song
    // has ended also gives another song away.
    const total = meta?.totalDuration;
    const gotLength = typeof total === "number" ? (total > 10000 ? total / 1000 : total) : parseTime(total) || 0;
    const lastStart = doc.lyrics.reduce((last, row) => Math.max(last, num(row, "time") / 1000), 0);
    if (duration > 0 && lastStart > duration + 3) return null;
    // Same title but no proof of the artist, and the length is off: more likely another song.
    if (!names && duration > 0 && gotLength > 0 && !durationMatches(duration, gotLength)) return null;
    const persons = new Set();
    if (meta?.agents && typeof meta.agents === "object")
      for (const [name, agent] of Object.entries(meta.agents)) if (["person", ""].includes(str(agent, "type"))) persons.add(name);
    const sides = new Map();
    const dto = { timing: TIMING.NONE, duet: false, local: false, source: "LyricsPlus", lines: [] };
    const source = meta ? str(meta, "source") : "";
    if (/\bqq\b/i.test(source)) return null;
    if (/apple/i.test(source)) dto.source = "Apple Music (LyricsPlus)";
    else if (source) dto.source = source + " (LyricsPlus)";
    if (str(meta, "language")) dto.language = str(meta, "language");
    // Nothing to check it by: shown, but looked up again next time instead of being saved.
    if (!names && !(duration > 0 && gotLength > 0)) dto.unsure = true;
    let anyWords = false;
    const wordType = str(doc, "type") === "Word";
    for (const row of doc.lyrics) {
      const start = num(row, "time") / 1000;
      const line = { t: start, e: start + num(row, "duration") / 1000, text: squash(str(row, "text")) };
      const singer = row?.element && typeof row.element === "object" ? str(row.element, "singer") : "";
      if (singer && persons.has(singer)) {
        let side = sides.get(singer);
        if (side === undefined) { side = sides.size % 2; sides.set(singer, side); }
        if (side === 1) line.side = 1;
      }
      if (Array.isArray(row?.syllabus)) {
        const main = [], bg = [];
        for (const s of row.syllabus) {
          const raw = str(s, "text");
          if (!raw.trim()) continue;
          const t = num(s, "time") / 1000;
          const word = { t, e: t + Math.max(0, num(s, "duration") / 1000), x: raw.trim() };
          if (!isWs(raw[raw.length - 1])) word.j = true;
          (s.isBackground === true ? bg : main).push(word);
        }
        if (main.length) delete main[main.length - 1].j;
        if (bg.length) delete bg[bg.length - 1].j;
        if (main.length && wordType) {
          anyWords = true;
          line.words = main;
          line.text = join(main);
        }
        if (bg.length) {
          trimBrackets(bg);
          if (bg.length) line.bg = { t: bg[0].t, e: bg[bg.length - 1].e, text: join(bg), words: bg };
        }
      }
      if (!line.text && !line.bg) continue;
      dto.lines.push(line);
    }
    if (!dto.lines.length) return null;
    const timed = dto.lines.some((l) => l.t > 0 || l.e > 0);
    dto.timing = !timed ? TIMING.PLAIN : anyWords ? TIMING.WORD : TIMING.LINE;
    dto.duet = sides.size > 1 && dto.lines.some((l) => l.side === 1) && dto.lines.some((l) => l.side !== 1);
    if (!dto.duet) for (const l of dto.lines) delete l.side;
    if (Array.isArray(meta?.songWriters)) {
      const writers = meta.songWriters.filter((w) => typeof w === "string" && w);
      if (writers.length) dto.writers = writers;
    }
    return otherCut(title, duration, gotTitle || title, gotLength) ? untime(dto) : dto;
  }

  // ------------------------------------------------------------------ LRCLIB (line by line)

  // The timed lines of an .lrc text. The last one ends with the song.
  function parseLrc(synced, duration) {
    const lines = [];
    for (const raw of synced.split(/\r?\n/)) {
      // A repeated line can carry all its times at once: [00:10.00][01:20.00]text
      const match = /^\s*((?:\[\d+:\d+(?:\.\d+)?\]\s*)+)(.*)$/.exec(raw);
      if (!match) continue;
      for (const [, minutes, secs] of match[1].matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g))
        lines.push({ t: Number(minutes) * 60 + Number(secs), e: 0, text: match[2].trim() });
    }
    lines.sort((a, b) => a.t - b.t);
    // A line lasts until the next one starts. Empty lines only mark a pause.
    for (let i = 0; i < lines.length; i++)
      lines[i].e = i + 1 < lines.length ? lines[i + 1].t : (duration > 0 ? duration : lines[i].t + 5);
    return lines.filter((l) => l.text.length > 0);
  }

  async function fromLrcLib(title, artist, album, duration, signal) {
    // A transcription in Latin letters of a Japanese, Korean or Chinese song is a different
    // thing from its lyrics; when both exist, the song's own script wins.
    const ownScript = (text) => [...text].some((c) => c.codePointAt(0) >= 0x370);
    let pick = null;
    const found = await getJson(`https://lrclib.net/api/search?track_name=${q(baseTitle(title))}&artist_name=${q(firstArtist(artist))}`, 10, signal);
    if (Array.isArray(found)) {
      let bestScore = -Infinity;
      for (const row of found) {
        const gotDuration = num(row, "duration");
        if (!titleMatches(title, str(row, "trackName")) || !artistMatches(artist, str(row, "artistName"))
          || !sameLanguage(title, str(row, "trackName"))) continue;
        const timed = str(row, "syncedLyrics");
        const text = timed || str(row, "plainLyrics");
        if (!text) continue;
        const score = (otherCut(title, duration, str(row, "trackName"), gotDuration) ? -50 : 0) + (timed ? 10 : 0) + (ownScript(text) ? 6 : 0)
          + (duration > 0 && gotDuration > 0 && durationMatches(duration, gotDuration) ? 20 + 3.5 - Math.abs(duration - gotDuration) : 0);
        if (score > bestScore) { bestScore = score; pick = row; }
      }
    }
    if (!pick && duration > 0) {
      const exact = await getJson(`https://lrclib.net/api/get?track_name=${q(title)}&artist_name=${q(artist)}`
        + (album ? `&album_name=${q(album)}` : "") + `&duration=${seconds(duration)}`, 10, signal);
      if (exact && typeof exact === "object" && !Array.isArray(exact) && "id" in exact) pick = exact;
    }
    if (!pick) return null;
    const dto = { timing: TIMING.NONE, duet: false, local: false, source: "LRCLIB", lines: [] };
    const synced = str(pick, "syncedLyrics");
    if (synced) {
      dto.lines = parseLrc(synced, duration);
      if (dto.lines.length) {
        dto.timing = TIMING.LINE;
        return otherCut(title, duration, str(pick, "trackName") || title, num(pick, "duration")) ? untime(dto) : dto;
      }
    }
    const plainText = str(pick, "plainLyrics");
    if (!plainText) return null;
    dto.lines = plainText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((text) => ({ t: 0, e: 0, text }));
    dto.timing = TIMING.PLAIN;
    return dto.lines.length ? dto : null;
  }

  // ------------------------------------------------------------------ Apple Music's own files
  //
  // While its lyrics view is open, Apple Music downloads each song's lyrics and Windows keeps
  // the answer as a file; the DLL lists and reads them. A file names its song only by
  // Apple's catalogue number, so the store is asked once which song each number is.

  const IDS_KEY = "aml.appleIds";
  let appleIds = {};
  try { appleIds = JSON.parse(localStorage.getItem(IDS_KEY) || "{}") || {}; } catch (e) { appleIds = {}; }
  let backoffUntil = 0;
  let resolving = false;
  const region = (() => { try { return new Intl.Locale(navigator.language).maximize().region || ""; } catch (e) { return ""; } })();

  function saveAppleIds() {
    try { localStorage.setItem(IDS_KEY, JSON.stringify(appleIds)); } catch (e) { /* full: the ids are looked up again */ }
  }

  // Asks the store about up to 100 numbers at once: the home store first, then others for
  // the rest (a release sold only in Japan is unknown elsewhere). Numbers no store knows are
  // asked again after 10 minutes; after a failed request everything waits a minute.
  // Returns how many were learned.
  async function resolveBatch(ids) {
    let left = ids, learned = 0;
    for (const country of [...new Set([region, "US", "JP", "KR"].filter(Boolean))]) {
      let doc;
      try {
        const response = await fetch(`https://itunes.apple.com/lookup?id=${left.map(q).join(",")}&country=${q(country)}`, { signal: AbortSignal.timeout(15000), credentials: "omit" });
        if (response.status === 403 || response.status === 429) throw new Error("the store asked to slow down");
        doc = response.ok ? await response.json() : null;
      } catch (e) {
        log(`lyrics: store lookup for ${left.length} Apple ids failed (${e.message}), waiting a minute`);
        backoffUntil = Date.now() + 60000;
        saveAppleIds();
        return learned;
      }
      for (const row of Array.isArray(doc?.results) ? doc.results : []) {
        const id = String(row?.trackId ?? "");
        if (!str(row, "trackName") || !left.includes(id)) continue;
        appleIds[id] = { title: str(row, "trackName"), artist: str(row, "artistName"), album: str(row, "collectionName"), duration: num(row, "trackTimeMillis") / 1000, known: true, triedAt: Date.now() };
        learned++;
      }
      left = left.filter((id) => !appleIds[id]?.known);
      if (!left.length) break;
    }
    for (const id of left) appleIds[id] = { title: "", artist: "", album: "", duration: 0, known: false, triedAt: Date.now() };
    saveAppleIds();
    return learned;
  }

  // Works through all unknown numbers, those as long as the playing song first, then the
  // newest. Batches go a few seconds apart, so the store's lookup limit is never reached.
  // Tells the page when some are learned.
  async function resolveAppleIds(files, duration) {
    if (resolving) return;
    resolving = true;
    try {
      const stale = (e) => !e || (!e.known && Date.now() - e.triedAt > 600000);
      const fits = (f) => (duration > 0 && f.length > 0 && Math.abs(f.length - duration) <= 2.5 ? 1 : 0);
      const ids = [...new Set([...files].sort((a, b) => fits(b) - fits(a) || b.written - a.written).map((f) => f.id))].filter((id) => stale(appleIds[id]));
      for (let i = 0; i < ids.length && Date.now() >= backoffUntil; i += 100) {
        if (i) await new Promise((r) => setTimeout(r, 4000));
        const learned = await resolveBatch(ids.slice(i, i + 100));
        log(`lyrics: ${learned} of ${Math.min(100, ids.length - i)} saved Apple lyrics identified, ${Math.max(0, ids.length - i - 100)} to go`);
        if (learned) notifyChanged();
      }
    } finally {
      resolving = false;
    }
  }

  function appleTtml(json) {
    try {
      const data = JSON.parse(json)?.data;
      const attributes = Array.isArray(data) && data.length ? data[0]?.attributes : null;
      return str(attributes, "ttmlLocalizations") || str(attributes, "ttml");
    } catch (e) {
      return "";
    }
  }

  async function fromAppleMusic(title, artist, album, duration) {
    if (!bridge) return null;
    const files = await bridge.appleFiles();
    if (!files.length) return null;
    // Identifying an unknown number needs the network: do it in the background.
    void resolveAppleIds(files, duration);
    let best = null, bestScore = -Infinity, bestTitle = "", bestLength = 0;
    const unknown = [];
    const now = Date.now();
    for (const file of files) {
      const entry = appleIds[file.id];
      if (!entry) continue;
      if (!entry.known) {
        // The store could not name it. Still usable if it was saved just now and runs exactly
        // as long as the song that is playing.
        if (duration > 0 && file.length > 0 && Math.abs(file.length - duration) <= 2.5 && now - file.written < 240000) unknown.push(file);
        continue;
      }
      if (!titleMatches(title, entry.title) || !artistMatches(artist, entry.artist) || !sameLanguage(title, entry.title)) continue;
      // Same title on another album can be another language version: when both albums are
      // known and differ, skip the file (the web lookups, which know the album, cover it).
      const albumKnown = album.length > 0 && !!entry.album;
      const sameAlbum = albumKnown && albumMatches(album, entry.album);
      if (albumKnown && !sameAlbum) continue;
      const length = file.length > 0 ? file.length : entry.duration;
      const score = (duration > 0 && length > 0 && durationMatches(duration, length) ? 20 : 0) + (sameAlbum ? 30 : 0)
        + (norm(entry.title) === norm(title) ? 4 : 0) + (file.written - now) / 86400000 / 1000;
      if (score > bestScore) { bestScore = score; best = file; bestTitle = entry.title; bestLength = length; }
    }
    // Named by the store and as long as the song: this is what Apple itself shows, so no
    // website is needed. Anything less certain only fills in (local: true).
    const sure = !!best && durationMatches(duration, bestLength);
    if (!best && new Set(unknown.map((f) => f.id)).size === 1) best = unknown[0];
    if (!best) return null;
    const dto = parseTtml(appleTtml(await bridge.appleFile(best.path) || ""));
    if (!dto) return null;
    fixLiteralBreaks(dto);
    dto.source = "Apple Music";
    dto.local = !sure;
    return bestTitle && otherCut(title, duration, bestTitle, bestLength) ? untime(dto) : dto;
  }

  async function localFallback(title, artist, album, duration) {
    try { return await fromAppleMusic(title, artist, album, duration); } catch (e) {
      log("lyrics: Apple Music file read failed: " + e.message);
      return null;
    }
  }

  // ------------------------------------------------------------------ the lookup

  // All sources start together. Returns the first useful answer, then lets slower ones
  // improve the saved copy (improved() is told). With no lyrics, silent says how many of the
  // sources gave no proper answer.
  async function fetchAll(title, artist, album, duration, improved) {
    let best = null, bestPriority = Infinity;
    const consider = (candidate, priority) => {
      if (!candidate?.lines?.length) return false;
      candidate = fixLiteralBreaks(candidate);
      if (best && (rank(candidate.timing) < rank(best.timing) || (rank(candidate.timing) === rank(best.timing) && priority >= bestPriority))) return false;
      best = candidate;
      bestPriority = priority;
      return true;
    };
    const budget = new AbortController();
    const budgetTimer = setTimeout(() => budget.abort(), 12000);
    const start = (source, priority) => {
      const entry = { priority };
      entry.promise = source(title, artist, album, duration, budget.signal)
        .catch((e) => { log("lyrics: source failed: " + e.message); entry.failed = true; return null; })
        .then((value) => { entry.value = value; return entry; });
      return entry;
    };
    const all = [start(fromLrcRed, 0), start(fromLyricsPlus, 1), start(fromLrcLib, 2)];
    let pending = all;
    const GRACE = {};
    let grace = new Promise((resolve) => budget.signal.addEventListener("abort", () => resolve(GRACE), { once: true }));
    while (pending.length) {
      const done = await Promise.race([...pending.map((p) => p.promise), grace]);
      if (done === GRACE) break;
      pending = pending.filter((p) => p !== done);
      consider(done.value, done.priority);
      if (best?.timing === TIMING.WORD && bestPriority <= 0) break;
      if (best) grace = new Promise((resolve) => setTimeout(() => resolve(GRACE), best.timing === TIMING.WORD ? 300 : 900));
    }
    const silent = all.filter((entry) => entry.failed || pending.includes(entry)).length;
    const first = best ?? { timing: TIMING.NONE, duet: false, local: false, lines: [] };
    (async () => {
      try {
        while (pending.length) {
          const done = await Promise.race(pending.map((p) => p.promise));
          pending = pending.filter((p) => p !== done);
          if (consider(done.value, done.priority) && best) improved(best);
        }
      } catch (e) {
        log("lyrics: background upgrade failed: " + e.message);
      } finally {
        clearTimeout(budgetTimer);
      }
    })();
    return { found: first, silent, sources: all.length };
  }

  // Remembered answers: in memory, and on disk (this web view's own storage) so a song
  // played again needs no lookup. Word-timed lyrics are final; anything less is looked up
  // again after a week.
  const memory = new Map();
  const inflight = new Map();
  const DISK = "aml.lyr.";
  const DISK_INDEX = "aml.lyr.index";
  const DISK_MAX = 60;
  const MATCHER = 7; // raise when a matching fix makes saved answers doubtful

  function readDisk(key) {
    try {
      const dto = JSON.parse(localStorage.getItem(DISK + key) || "null");
      if (!dto?.lines?.length) return null;
      if (dto.timing !== TIMING.WORD && Date.now() - (dto.savedAt || 0) > 7 * 86400000) return null;
      // Older versions could save another song's lyrics, from any source: look those up again.
      // So are answers without word timing (more places are asked for it since) and QQ Music's
      // (no longer used).
      if (dto.matcher !== MATCHER && !(dto.matcher >= 3 && dto.timing === TIMING.WORD && !/^QQ/.test(dto.source || ""))) return null;
      return fixLiteralBreaks(dto);
    } catch (e) {
      return null;
    }
  }

  function writeDisk(key, dto) {
    let index = [];
    try { index = JSON.parse(localStorage.getItem(DISK_INDEX) || "[]"); } catch (e) { index = []; }
    index = index.filter((k) => k !== key);
    index.push(key);
    const text = JSON.stringify(dto);
    for (;;) {
      while (index.length > DISK_MAX) localStorage.removeItem(DISK + index.shift());
      try {
        localStorage.setItem(DISK + key, text);
        localStorage.setItem(DISK_INDEX, JSON.stringify(index));
        return;
      } catch (e) {
        // Storage full: drop the oldest song and try again.
        if (index.length <= 1) return;
        localStorage.removeItem(DISK + index.shift());
      }
    }
  }

  function rememberFetched(key, found, notify) {
    const now = Date.now();
    const current = memory.get(key);
    // Never lose timing detail. At equal detail the web lookup wins over the app's file.
    if (current && now < current.until && !preferLyrics(current.value, found)) return;
    found.savedAt = now;
    found.matcher = MATCHER;
    if (memory.size > 200) memory.clear();
    memory.set(key, { until: now + (found.local ? 30000 : found.timing === TIMING.NONE ? 180000 : 21600000), value: found });
    if (found.timing !== TIMING.NONE && !found.unsure) writeDisk(key, found);
    // Better, but not certain enough to save: forget the lesser saved answer, or it would come
    // back after a restart and keep this one from being asked for.
    else if (found.unsure) try { localStorage.removeItem(DISK + key); } catch (e) { /* nothing saved */ }
    if (notify) notifyChanged();
  }

  async function getCore(title, artist, album, duration) {
    [artist, album] = splitAlbum(artist, album);
    title = title.trim();
    artist = artist.trim();
    album = (album || "").trim();
    if (!title) return { timing: TIMING.NONE, duet: false, local: false, lines: [] };
    // The album is part of the key: an album of English versions can hold songs with the
    // same title, artist and length as the originals, and must not share their lyrics.
    const ak = albumKey(album);
    const key = `${norm(title)}|${norm(artist)}|${Math.round(duration / 4)}` + (ak ? "|" + ak : "");
    // Apple's own file first. The very first listing can take a while: then the websites are
    // asked meanwhile.
    const localJob = localFallback(title, artist, album, duration);
    const localSoon = () => Promise.race([localJob, new Promise((resolve) => setTimeout(resolve, 1200, null))]);
    // Certain, word by word, and not what we have already: nothing on the web beats it.
    const settles = (local, have) => !!local && !local.local && local.timing === TIMING.WORD
      && !(have && (have.source === local.source || sameLyrics(have, local)));
    const hit = memory.get(key);
    if (hit && Date.now() < hit.until) {
      const local = await localSoon();
      if (!settles(local, hit.value) && (hit.value.timing === TIMING.WORD || !local || !preferLyrics(hit.value, local))) return hit.value;
      rememberFetched(key, local, false);
      return local;
    }
    if (inflight.has(key)) return inflight.get(key);
    const job = (async () => {
      try {
        let saved = readDisk(key);
        const early = await localSoon();
        if (settles(early, saved)) {
          rememberFetched(key, early, false);
          log(`lyrics: '${title}' | '${artist}' | ${Math.round(duration)}s -> word from Apple's own file (${early.lines.length} lines)`);
          return early;
        }
        if (saved && !saved.local) {
          if (saved.timing !== TIMING.WORD && early && preferLyrics(saved, early)) saved = early;
          rememberFetched(key, saved, false);
          return saved;
        }
        const web = await fetchAll(title, artist, album, duration, (improved) => rememberFetched(key, improved, true));
        let found = web.found;
        if (saved && preferLyrics(found, saved)) found = saved;
        const local = await localJob;
        if (local && (settles(local, found) || preferLyrics(found, local))) found = local;
        if (!hasLyrics(found) && web.silent > 0) {
          // Not "no lyrics": some sites could not be asked. Nothing is remembered, so the
          // page's next try really asks again.
          log(`lyrics: '${title}' | '${artist}' | nothing found, ${web.silent} of ${web.sources} sources gave no answer`);
          if (web.silent === web.sources) throw new Error("No lyrics source answered");
          return found;
        }
        rememberFetched(key, found, false);
        log(`lyrics: '${title}' | '${artist}' | ${Math.round(duration)}s -> ${found.timing} from ${found.source || "nowhere"} (${found.lines.length} lines)`);
        return found;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, job);
    return job;
  }

  // ------------------------------------------------------------------ lining up with Apple

  // Lyrics from elsewhere can be timed well but all early or late by the
  // same amount. Apple's own file says when each line really starts, so the two are matched by
  // their line starts. Returns the seconds to add to `lines` (0 when they agree already), or
  // null when no single amount explains the difference.
  const ALIGN_MAX = 10, ALIGN_MIN = 0.15;
  function lineOffset(lines, apple) {
    const usable = (list) => list.filter((l) => l.text && l.t > 0);
    const mine = usable(lines), theirs = usable(apple);
    const settle = (value) => (Math.abs(value) < ALIGN_MIN ? 0 : round3(value));
    const middle = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];

    // By text: the same line, the same number of times in both, each with its own partner.
    const byText = (list) => {
      const map = new Map();
      for (const l of list) { const key = norm(l.text); if (key) map.set(key, [...(map.get(key) || []), l.t]); }
      return map;
    };
    const known = byText(theirs);
    const gaps = [];
    for (const [key, times] of byText(mine)) {
      const others = known.get(key);
      if (others?.length === times.length) times.forEach((t, i) => gaps.push(others[i] - t));
    }
    if (gaps.length >= 4) {
      const offset = middle(gaps);
      const agree = gaps.filter((gap) => Math.abs(gap - offset) <= 0.4);
      return agree.length >= gaps.length * 0.6 && Math.abs(offset) <= ALIGN_MAX ? settle(middle(agree)) : null;
    }

    // By rhythm, for the same words written differently (simplified and traditional Chinese):
    // the shift that puts the most line starts on top of each other, if it clearly wins.
    if (Math.min(mine.length, theirs.length) < 10) return null;
    const hits = (offset) => {
      const found = [];
      let j = 0;
      for (const l of mine) {
        const t = l.t + offset;
        while (j + 1 < theirs.length && Math.abs(theirs[j + 1].t - t) <= Math.abs(theirs[j].t - t)) j++;
        if (Math.abs(theirs[j].t - t) <= 0.25) found.push(theirs[j].t - l.t);
      }
      return found;
    };
    const steps = [];
    for (let i = -ALIGN_MAX * 10; i <= ALIGN_MAX * 10; i++) steps.push({ offset: i / 10, found: hits(i / 10) });
    const best = steps.reduce((a, b) => (b.found.length > a.found.length ? b : a));
    const rival = Math.max(0, ...steps.filter((s) => Math.abs(s.offset - best.offset) > 0.6).map((s) => s.found.length));
    if (best.found.length < Math.min(mine.length, theirs.length) * 0.7 || best.found.length < rival * 1.5) return null;
    return settle(middle(best.found));
  }

  function shiftLyrics(lyrics, by) {
    const move = (item) => {
      if (!item) return;
      if (item.t || item.e) { item.t = Math.max(0, round3(item.t + by)); item.e = Math.max(0, round3(item.e + by)); }
      item.words?.forEach(move);
      move(item.bg);
      move(item.rom);
    };
    lyrics.lines.forEach(move);
    lyrics.aligned = by;
  }

  async function alignWithApple(lyrics, title, artist, album, duration) {
    if ((lyrics.timing !== TIMING.WORD && lyrics.timing !== TIMING.LINE) || lyrics.source === "Apple Music") return;
    [artist, album] = splitAlbum(artist, album);
    const job = localFallback(title.trim(), artist.trim(), (album || "").trim(), duration);
    const apple = await Promise.race([job, new Promise((resolve) => setTimeout(resolve, 1200, null))]);
    // Only a file that is surely this very recording, with times of its own.
    if (!apple || apple.local || (apple.timing !== TIMING.WORD && apple.timing !== TIMING.LINE)) return;
    // When Apple starts each line, so the page can tell where the song is as Apple moves on.
    lyrics.appleLines = apple.lines.filter((l) => l.text).map((l) => ({ t: l.t, text: l.text }));
    const by = lineOffset(lyrics.lines, apple.lines);
    if (!by) return;
    shiftLyrics(lyrics, by);
    log(`lyrics: '${title}' from ${lyrics.source}: moved ${by > 0 ? "+" : ""}${by.toFixed(2)}s to line up with Apple's lines`);
  }

  // ------------------------------------------------------------------ late Apple lines
  //
  // Apple's line by line files run late on some songs, all lines by about the same amount
  // ("Hello Alone" by a second). LRCLIB holds copies timed by other people. When every copy of
  // this recording says Apple is late, the lines are moved earlier by the smallest of their
  // answers, so they never end up early. One copy that disagrees, and nothing is moved.
  const LATE_MIN = 0.3, LATE_MAX = 2;
  const lateAnswers = new Map();

  async function measureLate(lines, title, artist, album, duration) {
    const own = new Set(lines.map((l) => norm(l.text)).filter(Boolean));
    const answers = new Map();
    const ask = async (name, by) => {
      const rows = await getJson(`https://lrclib.net/api/search?track_name=${q(name)}` + (by ? `&artist_name=${q(by)}` : ""), 10);
      for (const row of Array.isArray(rows) ? rows : []) {
        const synced = str(row, "syncedLyrics"), length = num(row, "duration");
        if (!synced || answers.has(synced) || !(Math.abs(length - duration) <= 1.5)) continue;
        const copy = parseLrc(synced, duration);
        // Singers are often written differently there, so the words show it is the same song.
        const shared = new Set(copy.map((l) => norm(l.text)).filter((text) => own.has(text))).size;
        if (shared < 4 || shared < own.size / 2) continue;
        const by = lineOffset(lines, copy);
        if (by !== null) answers.set(synced, by);
      }
    };
    await Promise.all([ask(baseTitle(title), ""), ask(baseTitle(title), firstArtist(artist))]);
    if (!answers.size && isLatinTitle(title) && lines.some((l) => !isLatinTitle(l.text)))
      for (const name of await originalTitles(title, artist, album, duration)) await ask(name, "");
    const all = [...answers.values()];
    const least = all.length ? Math.max(...all) : 0;
    return least <= -LATE_MIN && least >= -LATE_MAX ? { by: least, copies: all.length } : { by: 0, copies: all.length };
  }

  async function fixLateLines(lyrics, title, artist, album, duration) {
    if (lyrics.timing !== TIMING.LINE || !/^Apple Music/.test(lyrics.source || "") || !(duration > 0)) return;
    [artist, album] = splitAlbum(artist, album);
    const key = [title, artist, album, Math.round(duration), lyrics.source].join("|");
    if (!lateAnswers.has(key)) {
      if (lateAnswers.size > 50) lateAnswers.clear();
      lateAnswers.set(key, measureLate(structuredClone(lyrics.lines), title.trim(), artist.trim(), (album || "").trim(), duration).then((late) => {
        if (late.by) log(`lyrics: '${title}' from ${lyrics.source}: Apple's lines run late, moved ${late.by.toFixed(2)}s (${late.copies} other timings agree)`);
        return late;
      }).catch(() => { lateAnswers.delete(key); return null; }));
    }
    // Not known in time: the page asks again a moment later.
    const late = await Promise.race([lateAnswers.get(key), new Promise((resolve) => setTimeout(resolve, 1200, null))]);
    if (!late?.by) return;
    // Apple itself still starts its lines at its own times, which is what the clock goes by.
    lyrics.appleLines ??= lyrics.lines.filter((l) => l.text).map((l) => ({ t: l.t, text: l.text }));
    shiftLyrics(lyrics, late.by);
  }

  // What /api/lyrics answers in the Remote: the lyrics lined up with Apple's, plus Korean
  // romanisation and timed romanisation, on a copy (the remembered one stays as fetched).
  async function get(title, artist, album, duration) {
    const query = [String(title || ""), String(artist || ""), String(album || ""), Number(duration) || 0];
    const lyrics = structuredClone(await getCore(...query));
    await alignWithApple(lyrics, ...query);
    await fixLateLines(lyrics, ...query);
    addKoreanRomanisation(lyrics);
    timeUntimedRomanisation(lyrics);
    return lyrics;
  }

  return {
    get,
    setup(options) {
      log = options.log || log;
      notifyChanged = options.changed || notifyChanged;
      bridge = options.bridge || bridge;
    },
  };
})();
