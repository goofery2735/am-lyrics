// The mod's own side of the lyrics page: everything the shared lyrics component
// (shared/lyrics-component.js, copied from the Remote) needs, without the PC host.
//  - The song and its position come from Apple Music itself: the DLL reads Windows' media
//    session inside Apple Music and posts each reading here ("media" messages).
//  - The clock below turns those once-a-second whole-second readings into a smooth
//    position. It is a port of the Remote host's Smtc.cs clock (see ../NOTE-lyrics-sync.md:
//    a fix to one belongs in the other).
//  - Lyrics come from lyrics-fetch.js (the host's Lyrics.cs, ported).
"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const nowMs = () => performance.now();
  const nowS = () => performance.now() / 1000;
  const TIMING = Object.freeze({ WORD: "word", LINE: "line", PLAIN: "plain", NONE: "none" });
  const CMD = Object.freeze({ SEEK: "seek", SEEK_ANCHOR: "seekAnchor" });
  const webview = window.chrome?.webview;
  const post = (message) => { try { webview?.postMessage(message); } catch (e) { /* page closing */ } };
  // A time the DLL stamped (ms since 1970) on this page's own clock, in seconds.
  const fromEpoch = (ms) => (ms - (Date.now() - performance.now())) / 1000;

  // ------------------------------------------------------------------ log (to amlyrics.log)

  const RLOG = (() => {
    let windowStart = 0, sent = 0;
    return {
      add(kind, message) {
        const now = nowMs();
        if (now - windowStart > 10000) { windowStart = now; sent = 0; }
        if (++sent > 40) return;
        post({ type: "log", text: `${kind}: ${message}` });
      },
    };
  })();
  window.addEventListener("error", (e) => RLOG.add("error", `${e.message} at ${(e.filename || "").split("/").pop()}:${e.lineno}`));
  window.addEventListener("unhandledrejection", (e) => RLOG.add("error", String(e.reason?.stack || e.reason)));

  // Same as stepSpring in client/app.js (closed-form spring step).
  function stepSpring(x, v, preset, t) {
    const w0 = (Math.PI * 2) / preset.response;
    const z = preset.ratio;
    if (z >= 1) {
      const b = v + w0 * x;
      const e = Math.exp(-w0 * t);
      return [(x + b * t) * e, (b - w0 * (x + b * t)) * e];
    }
    const a = z * w0;
    const wd = w0 * Math.sqrt(1 - z * z);
    const b = (v + a * x) / wd;
    const e = Math.exp(-a * t);
    const c = Math.cos(wd * t);
    const s = Math.sin(wd * t);
    return [e * (x * c + b * s), e * (v * c - (a * b + wd * x) * s)];
  }

  // ------------------------------------------------------------------ clock (port of Smtc.cs)
  //
  // Apple Music reports its position in whole seconds, about once a second, so a report of
  // "104" means "somewhere from 104.0 up to 105.0". The real position minus the clock is one
  // fixed number while a song plays, and every report narrows the range it can be in. Each
  // once-a-second report is also one tick old (ReportLag), measured on this PC. After a
  // seek, skip or resume the position is held until Apple Music's own sound comes back
  // (the sound gate). The Smtc.cs comments explain every step and its measurements.

  const REPORT_LAG = 0.96;
  const GATE_SILENCE = 0.0001, GATE_SOUND = 0.0005, GATE_NO_GAP = 0.4, GATE_DEADLINE = 3.5;
  // A jump or a resume is back within a second. Not heard by then, the sound was missed: go on
  // with the estimate rather than leave the lyrics standing still.
  const GATE_DEADLINE_SHORT = 1.2;
  const normRate = (r) => (Number.isFinite(r) && r > 0 && r <= 4 ? r : 1);

  class RateClock {
    constructor(origin) { this.segments = [{ at: origin, seconds: 0, rate: 1 }]; }
    get rate() { return this.segments[this.segments.length - 1].rate; }
    at(t) {
      let segment = this.segments[0];
      for (let i = this.segments.length - 1; i >= 0; i--) if (this.segments[i].at <= t) { segment = this.segments[i]; break; }
      return segment.seconds + (t - segment.at) * segment.rate;
    }
    setRate(rate, t) {
      rate = normRate(rate);
      if (Math.abs(rate - this.rate) < 1e-7) return false;
      this.segments.push({ at: t, seconds: this.at(t), rate });
      if (this.segments.length > 128) this.segments.splice(0, 64);
      return true;
    }
  }

  const clock = {
    playing: false, positionS: 0, stamp: nowS(), duration: 0, rate: 1,
    rateClock: new RateClock(nowS()),
    offsetLow: 0, offsetHigh: 0, offsetKnown: false, heldPosition: -1,
    reportPosition: -1, reportStamp: -1, clockWasPlaying: false, clockSettledLogged: false,
    clockAnchor: NaN, resumeReportsAfter: -Infinity, startAnchorClaimed: false,
    awaitingTrackTimeline: false, trackTransitionAt: 0, provisionalStart: false, zeroStamp: -Infinity,
    rev: 0, seekId: null, seekGuard: false, seekZeroPending: false, seekAppliedAt: 0, seekReportsAfter: 0, seekExpiresAt: 0,
    gateArmed: false, gateFrom: 0, gateKind: "", gateArmedAt: 0, gateSilent: false, gateId: 0, gateTrackReleaseAt: -Infinity, lastPeakAt: 0,
    seekLatency: 0.2, resumeLatency: 0.1, learnKind: null, learnRaw: 0, learnAt: 0,

    get lead() { return REPORT_LAG * this.rate; },
    cs(t) { return this.rateClock.at(t); },
    mid() { return (this.offsetLow + this.offsetHigh) / 2; },

    position(now) {
      let value;
      if (this.playing && this.gateArmed) value = this.gateFrom;
      else if (this.awaitingTrackTimeline) value = this.playing ? Math.max(0, this.cs(now) - this.cs(this.trackTransitionAt)) : 0;
      else if (this.playing && this.offsetKnown) value = this.cs(now) + this.mid() + this.lead;
      else if (!this.playing && this.heldPosition >= 0) value = this.heldPosition;
      else {
        value = this.positionS;
        if (this.playing) value += this.cs(now) - this.cs(this.stamp) + this.lead;
      }
      if (this.duration > 0) value = Math.min(value, this.duration);
      return Math.max(0, value);
    },

    // ---- sound gate
    armGate(kind, from, at) {
      this.gateArmed = true;
      this.gateFrom = Math.max(0, from);
      this.gateKind = kind;
      this.gateArmedAt = at;
      this.gateSilent = false;
      this.lastPeakAt = nowS();
      const id = ++this.gateId;
      this.rev++;
      post({ type: "listen", ms: Math.round((GATE_DEADLINE + 0.3) * 1000) });
      // The DLL sends sound readings every 15 ms while listening. If none come, give up
      // on the gate rather than holding the lyrics still.
      const watchdog = () => {
        if (id !== this.gateId || !this.gateArmed) return;
        if (nowS() - this.lastPeakAt > 0.3) { this.finishGate(this.dropGate("no sound readings from the DLL")); return; }
        setTimeout(watchdog, 250);
      };
      setTimeout(watchdog, 250);
    },
    onPeak(peak, at) {
      this.lastPeakAt = nowS();
      if (!this.gateArmed) return;
      if (!this.playing) { this.gateArmed = false; return; }
      const elapsed = at - this.gateArmedAt;
      let outcome = null;
      if (Number.isNaN(peak)) {
        if (elapsed > GATE_NO_GAP) outcome = this.dropGate(`cannot hear Apple Music after ${elapsed.toFixed(2)}s`);
      } else if (peak < GATE_SILENCE) this.gateSilent = true;
      else if (peak > GATE_SOUND && this.gateSilent) outcome = this.releaseGate(at, elapsed);
      else if (!this.gateSilent && elapsed > GATE_NO_GAP) outcome = this.dropGate(`no gap in the sound after ${elapsed.toFixed(2)}s, kept the estimate`);
      if (outcome === null && elapsed > (this.gateKind === "track" ? GATE_DEADLINE : GATE_DEADLINE_SHORT)) outcome = this.dropGate(`still quiet after ${elapsed.toFixed(2)}s, kept the estimate`);
      if (outcome !== null) this.finishGate(outcome);
    },
    finishGate(outcome) {
      RLOG.add("clock", outcome);
      publish();
    },
    dropGate(why) {
      this.gateArmed = false;
      this.rev++;
      return `sound gate (${this.gateKind}): ${why}`;
    },
    releaseGate(onset, elapsed) {
      this.gateArmed = false;
      const offset = this.gateFrom - this.cs(onset) - this.lead;
      this.offsetLow = offset - 0.15;
      this.offsetHigh = offset + 0.15;
      this.offsetKnown = true;
      this.provisionalStart = false;
      this.awaitingTrackTimeline = false;
      this.learnKind = null;
      this.heldPosition = -1;
      this.clockWasPlaying = true;
      this.clockSettledLogged = false;
      this.resumeReportsAfter = onset + REPORT_LAG + 0.3;
      if (this.gateKind === "track") this.gateTrackReleaseAt = onset;
      this.rev++;
      return `sound gate (${this.gateKind}) released after ${elapsed.toFixed(2)}s at ${this.gateFrom.toFixed(1)}s`;
    },

    setPlaybackRate(rate, at) {
      const oldLead = this.lead;
      if (!this.rateClock.setRate(rate, at)) return;
      this.rate = this.rateClock.rate;
      // Preserve the displayed point when the report-lag compensation changes.
      const shift = oldLead - this.lead;
      this.offsetLow += shift;
      this.offsetHigh += shift;
      if (!Number.isNaN(this.clockAnchor)) this.clockAnchor += shift;
      this.resumeReportsAfter = at + REPORT_LAG + 0.3;
      this.clockSettledLogged = false;
      this.rev++;
    },

    // Apple Music has jumped to `seconds` at `appliedAt` (a line pressed, or our own seek).
    anchorSeek(seconds, appliedAt, seekId) {
      seconds = Math.max(0, seconds);
      const offset = seconds - this.cs(appliedAt) - this.lead;
      if (this.playing) {
        const landed = offset - this.seekLatency;
        this.offsetLow = landed - 0.25;
        this.offsetHigh = landed + 0.25;
        this.startLearning("seek", offset, appliedAt);
      } else {
        this.offsetLow = offset - 0.06;
        this.offsetHigh = offset + 0.06;
        this.learnKind = null;
      }
      this.offsetKnown = this.playing;
      this.heldPosition = this.playing ? -1 : seconds;
      this.clockWasPlaying = this.playing;
      this.clockAnchor = NaN;
      this.clockSettledLogged = false;
      this.provisionalStart = false;
      this.awaitingTrackTimeline = false;
      this.zeroStamp = -Infinity;
      this.resumeReportsAfter = -Infinity;
      this.seekGuard = true;
      this.seekZeroPending = seconds < 1;
      this.seekAppliedAt = appliedAt;
      this.seekReportsAfter = appliedAt + REPORT_LAG + 0.3;
      this.seekExpiresAt = appliedAt + 3;
      this.seekId = seekId ?? null;
      this.rev++;
      if (this.playing) this.armGate("seek", seconds, appliedAt);
    },

    holdSeekAnchor(seconds, stamp, playing, fresh, whole, now) {
      if (playing !== this.clockWasPlaying) {
        const held = this.clockWasPlaying && this.offsetKnown ? this.cs(now) + this.mid() + this.lead : Math.max(0, this.heldPosition);
        if (playing) {
          const offset = held - this.cs(now) - this.lead;
          this.offsetLow = offset - 0.06;
          this.offsetHigh = offset + 0.06;
          this.heldPosition = -1;
          this.seekReportsAfter = now + REPORT_LAG + 0.3;
        } else this.heldPosition = held;
        this.offsetKnown = playing;
        this.clockWasPlaying = playing;
        this.rev++;
      }
      const low = seconds - this.cs(stamp) - 0.02;
      const high = seconds - this.cs(stamp) + (whole ? 1 : 0) + 0.02;
      const compatible = playing ? Math.max(this.offsetLow, low) <= Math.min(this.offsetHigh, high)
        : this.heldPosition >= seconds - 0.02 && this.heldPosition <= seconds + (whole ? 1 : 0) + 0.02;
      if (fresh && stamp > this.seekAppliedAt && (!playing || stamp >= this.seekReportsAfter) && compatible) {
        this.seekGuard = false;
        return false;
      }
      if (now < this.seekExpiresAt) return true;
      this.seekGuard = false;
      if (!playing) { this.rev++; return false; }
      // A failed or outside seek must eventually follow the actual player.
      this.offsetKnown = false;
      this.heldPosition = -1;
      this.rev++;
      return false;
    },

    startLearning(kind, rawOffset, at) {
      this.learnKind = kind;
      this.learnRaw = rawOffset;
      this.learnAt = at;
    },
    finishLearning(exact, now) {
      if (this.learnKind === null) return;
      const kind = this.learnKind;
      this.learnKind = null;
      if (now - this.learnAt > 60) return;
      const delay = this.learnRaw - exact;
      if (delay < -0.3 || delay > 1.2) { RLOG.add("clock", `${kind} delay ${delay.toFixed(2)}s ignored`); return; }
      if (kind === "seek") this.seekLatency = clamp(this.seekLatency * 0.6 + delay * 0.4, 0, 0.8);
      else this.resumeLatency = clamp(this.resumeLatency * 0.6 + delay * 0.4, 0, 0.8);
      RLOG.add("clock", `${kind} landed ${delay.toFixed(2)}s after the command; now expecting seek ${this.seekLatency.toFixed(2)}s, play ${this.resumeLatency.toFixed(2)}s`);
    },

    // A song starting reports 0, and usually 0 again 1.2 to 2 s later; the first 0 is fresh,
    // the repeat is a tick old.
    startAnchor(d, stamp, trackChanged) {
      const sinceZero = stamp - this.zeroStamp;
      const repeat = sinceZero > 0.4 && sinceZero < 3.5;
      if (sinceZero > 0 || this.zeroStamp === -Infinity) this.zeroStamp = stamp;
      if (repeat) {
        this.offsetLow = d + 0.16 * this.rate;
        this.offsetHigh = d + 0.40 * this.rate;
        this.provisionalStart = false;
      } else {
        this.offsetLow = d - this.lead - 0.4 * this.rate;
        this.offsetHigh = d - this.lead;
        this.provisionalStart = true;
      }
      if (!repeat || !this.offsetKnown || Math.abs(d - this.clockAnchor) > 0.01) {
        this.clockSettledLogged = false;
        this.rev++;
      }
      this.offsetKnown = true;
      this.clockAnchor = repeat ? d : d - 1.25 * this.rate;
      this.startAnchorClaimed = trackChanged;
    },

    // One reading of Apple Music's position: seconds, its raw 100 ns ticks (for "is it a
    // whole second" and "is it new"), when Windows stamped it, and whether it plays.
    update(seconds, ticks, stamp, stampKey, playing, trackChanged) {
      const SLACK = 0.02;
      const now = nowS();
      const hadReport = this.reportPosition >= 0;
      const fresh = ticks !== this.reportPosition || stampKey !== this.reportStamp;
      if (trackChanged) { this.seekGuard = false; this.seekZeroPending = false; this.seekId = null; this.learnKind = null; }
      // A new title for a song whose 0 was already seen must not throw that start away.
      const precedingStart = this.offsetKnown && !this.startAnchorClaimed && !Number.isNaN(this.clockAnchor) && seconds < 5;
      if (trackChanged && !precedingStart) {
        this.offsetKnown = false;
        this.heldPosition = -1;
        this.clockSettledLogged = false;
        this.clockAnchor = NaN;
        this.provisionalStart = false;
        this.zeroStamp = -Infinity;
        // The title can arrive before the new timeline: do not publish the previous song's
        // minute mark as the new song's starting position.
        if (hadReport && !fresh && seconds > 5) {
          this.awaitingTrackTimeline = true;
          this.trackTransitionAt = now;
        }
      }
      if (trackChanged && precedingStart) this.startAnchorClaimed = true;
      if (trackChanged && playing && !precedingStart) this.armGate("track", 0, now);
      else if (trackChanged) { this.gateArmed = false; this.gateId++; }

      if (this.awaitingTrackTimeline) {
        if (!fresh) { this.clockWasPlaying = playing; return; }
        this.awaitingTrackTimeline = false;
        this.offsetKnown = false;
      }
      this.reportPosition = ticks;
      this.reportStamp = stampKey;
      const whole = ticks % 10000000 === 0;
      if (this.seekGuard && this.holdSeekAnchor(seconds, stamp, playing, fresh, whole, now)) return;
      if (seconds > 0) this.seekZeroPending = false;

      if (!playing) {
        if (this.clockWasPlaying) {
          // Just paused: keep the best guess of where the music stopped.
          const guess = this.offsetKnown ? this.cs(now) + this.mid() + this.lead : NaN;
          this.heldPosition = !fresh && !Number.isNaN(guess) ? guess : !whole ? seconds
            : Number.isNaN(guess) ? seconds + 0.5 : clamp(guess, seconds, seconds + 1);
        } else if (fresh) {
          // Moved while paused (a seek): nothing better than the middle of the second.
          if (!whole || this.heldPosition < seconds || this.heldPosition > seconds + 1)
            this.heldPosition = whole ? seconds + 0.5 : seconds;
        }
        this.offsetKnown = false;
        this.clockWasPlaying = false;
        return;
      }

      const d = seconds - this.cs(stamp);
      const low = d - SLACK;
      const high = (whole ? d + 1 : d) + SLACK;
      if (!this.clockWasPlaying && this.heldPosition < 0 && !fresh && hadReport) this.heldPosition = whole ? seconds + 0.5 : seconds;
      if (!this.clockWasPlaying && this.heldPosition >= 0 && fresh && whole && Math.abs(this.heldPosition - (seconds + 0.5)) < 3)
        this.heldPosition = clamp(this.heldPosition, seconds, seconds + 1);
      const resuming = !this.clockWasPlaying && this.heldPosition >= 0 && this.heldPosition >= seconds - SLACK && this.heldPosition <= seconds + 1 + SLACK;

      // The song's start was already pinned to its first sound; the repeat 0 is older news.
      if (ticks === 0 && !this.gateArmed && now - this.gateTrackReleaseAt < 3.5) {
        this.heldPosition = -1;
        this.clockWasPlaying = true;
        return;
      }
      if (!resuming && !this.seekZeroPending && ticks === 0 && (fresh || !this.offsetKnown)) {
        this.startAnchor(d, stamp, trackChanged);
      } else if (resuming) {
        // Resumed from a pause: carry on from where the music was held, anchored to now.
        const carried = this.heldPosition - this.lead - this.cs(now);
        const resumeAt = carried - this.resumeLatency;
        this.offsetLow = resumeAt - 0.25;
        this.offsetHigh = resumeAt + 0.25;
        this.startLearning("resume", carried, now);
        this.offsetKnown = true;
        this.provisionalStart = false;
        this.resumeReportsAfter = now + REPORT_LAG + 0.3;
        this.rev++;
        this.armGate("resume", ticks === 0 ? 0 : this.heldPosition, now);
      } else if (!this.offsetKnown) {
        this.offsetLow = low;
        this.offsetHigh = high;
        this.offsetKnown = true;
        this.provisionalStart = false;
        this.rev++;
      } else if (fresh && this.provisionalStart && Math.max(this.offsetLow, low) > Math.min(this.offsetHigh, high)) {
        // The song was already further in than its single 0 suggested.
        this.offsetLow = low;
        this.offsetHigh = high;
        this.provisionalStart = false;
        this.rev++;
      } else if (fresh) {
        this.provisionalStart = false;
        // Just after a resume the timeline can still describe the paused position.
        const reportDrift = d + 0.5 - this.mid();
        if (stamp < this.resumeReportsAfter && Math.abs(reportDrift) < 2.5) {
          this.heldPosition = -1;
          this.clockWasPlaying = true;
          return;
        }
        const newLow = Math.max(this.offsetLow, low);
        const newHigh = Math.min(this.offsetHigh, high);
        if (newLow <= newHigh) {
          if (Math.abs((newLow + newHigh) - (this.offsetLow + this.offsetHigh)) / 2 > 0.05) this.rev++;
          this.offsetLow = newLow;
          this.offsetHigh = newHigh;
        } else if (newLow - newHigh < 0.12) {
          // Reports wobble by a few hundredths of a second; meet in the middle.
          const mid = (newLow + newHigh) / 2;
          this.offsetLow = mid - 0.01;
          this.offsetHigh = mid + 0.01;
        } else {
          // The position jumped (a seek, or the song restarted): start over.
          RLOG.add("clock", `jump of ${(d - this.mid()).toFixed(2)}s at ${seconds.toFixed(0)}s`);
          this.offsetLow = low;
          this.offsetHigh = high;
          this.clockSettledLogged = false;
          this.clockAnchor = NaN;
          this.rev++;
        }
      }
      if (!this.clockSettledLogged && this.offsetHigh - this.offsetLow < 0.1) {
        this.clockSettledLogged = true;
        const exact = this.mid();
        RLOG.add("clock", `exact at ${seconds.toFixed(0)}s, ${(exact - d).toFixed(2)}s past the report`);
        this.finishLearning(exact, now);
      }
      this.heldPosition = -1;
      this.clockWasPlaying = true;
    },
  };

  // ------------------------------------------------------------------ Apple Music's media session

  const media = { connected: false, status: "Closed", track: null, trackKey: "", last: null };

  function hashText(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return (h >>> 0).toString(16);
  }

  // One reading from the DLL. Same order as the host: title first, then the clock.
  function onMedia(m, repeat = false) {
    if (!m.ok) {
      media.connected = false;
      media.status = "Closed";
      clock.playing = false;
      clock.duration = 0;
      clock.update(0, 0, nowS(), "closed", false, true);
      media.last = null;
      media.track = null;
      media.trackKey = "";
      return;
    }
    media.connected = true;
    media.status = m.status;
    clock.setPlaybackRate(normRate(m.rate), nowS());
    clock.playing = m.status === "Playing";
    clock.positionS = m.posTicks / 1e7;
    clock.stamp = m.stampMs > 0 ? fromEpoch(m.stampMs) : nowS();
    const duration = m.durTicks / 1e7;
    if (duration > 0) clock.duration = duration;
    const key = `${m.title}\u001f${m.artist}\u001f${m.album}`;
    const trackChanged = !repeat && m.hasProps && key !== media.trackKey;
    clock.update(clock.positionS, m.posTicks, clock.stamp, m.stampMs, clock.playing, trackChanged);
    if (trackChanged) {
      media.trackKey = key;
      if (!(duration > 0)) clock.duration = 0;
      // Between songs Apple Music reports the placeholder title "Not Playing" with no artist.
      media.track = !m.artist?.trim() && (m.title || "").trim().toLowerCase() === "not playing" ? null
        : { id: "smtc:" + hashText(key), title: m.title || "", artist: m.artist || "", album: m.album || "", duration: clock.duration };
    } else if (media.track && clock.duration > 0 && Math.abs(media.track.duration - clock.duration) > 1) {
      media.track.duration = clock.duration;
    }
    media.last = m;
  }

  // ------------------------------------------------------------------ what the component sees

  const state = {
    data: null, panel: null, seeking: false, receivedAt: 0, lastStateAt: 0,
    clock: { base: 0, at: 0, duration: 0, playing: false, rate: 1, trackId: "" },
    pendingSeek: null, pendingPlay: null, wsOpen: true,
  };

  function effectivePlaying(s) {
    return !!s.playing;
  }

  function playbackRate(s) {
    const rate = Number(s?.playbackRate);
    return Number.isFinite(rate) && rate > 0 && rate <= 4 ? rate : 1;
  }

  function pendingSeekPosition(p, now, playing, rate) {
    const at = p.predictAt ?? p.at;
    const previousRate = p.predictRate ?? rate;
    const wasPlaying = p.predictPlaying ?? playing;
    p.predictPos = (p.predictPos ?? p.target) + (wasPlaying ? Math.max(0, now - at) / 1000 * previousRate : 0);
    p.predictAt = now;
    p.predictRate = rate;
    p.predictPlaying = playing;
    return p.predictPos;
  }

  let component = null;

  // The Remote host sends this as its "state" message; here it is built in place, so it
  // reaches the lyrics with no network delay at all. The seek bookkeeping is the same as
  // render() in client/app.js.
  function publish() {
    if (!component) return;
    const now = nowMs();
    const s = {
      connected: media.connected, playing: clock.playing, status: media.status,
      position: clock.position(nowS()), playbackRate: clock.rate, clockRev: clock.rev,
      buffering: clock.playing && clock.gateArmed, seekAcks: true, seekId: clock.seekId,
      duration: clock.duration, track: media.track, sentAt: new Date().toISOString(),
    };
    state.data = s;
    state.receivedAt = now;
    state.lastStateAt = now;
    const duration = Number(s.duration) || 0;
    const trackId = s.track?.id || "";
    const rate = playbackRate(s);
    const moving = s.playing && !s.buffering;
    let position = Number(s.position) || 0;
    let clockDuration = duration;
    const previous = state.clock;
    const sameTrack = !!previous && previous.trackId === trackId;
    const predicted = sameTrack ? (previous.playing ? previous.base + (now - previous.at) / 1000 * (previous.rate || 1) : previous.base) : position;
    if (state.pendingSeek) {
      const p = state.pendingSeek;
      const expected = Math.min(p.duration || duration, pendingSeekPosition(p, now, false, rate));
      if ((p.trackId && p.trackId !== trackId) || now - p.at > 5000 || s.seekId === p.id) {
        state.pendingSeek = null;
        component.LYR.clock.valid = false;
        component.LYR.clock.wasSeeking = false;
      } else {
        position = expected;
        clockDuration = p.duration || duration;
      }
    } else if (sameTrack && (previous.rate || 1) === rate) {
      const drift = position - predicted;
      if (Math.abs(drift) > 2.5) position = Number(s.position) || 0;
      else if (moving && previous.playing && Math.abs(drift) > 0.35) position = predicted + drift * 0.10;
      else position = predicted;
    }
    state.clock = { base: position, at: now, duration: clockDuration, playing: moving, rate, trackId };
    component.noteLyricClock(s, now);
    component.syncLyrics();
  }

  // The tap on a line: Apple Music jumps there itself (the DLL presses Apple's own line),
  // and the clock is anchored to that moment, as the host does for the Remote.
  function startPendingSeek(target, duration) {
    const id = `seek:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
    const trackId = state.data?.track?.id || "";
    const rate = playbackRate(state.data);
    state.pendingSeek = { id, trackId, target, duration, at: nowMs(), predictRate: rate, predictPlaying: false };
    state.clock = { base: target, at: nowMs(), duration, playing: false, rate, trackId };
    component.LYR.clock.valid = false;
    component.LYR.clock.wasSeeking = true;
    return id;
  }

  state.anchorSeekToSeconds = (seconds) => {
    const duration = state.clock.duration || Number(state.data?.duration) || 0;
    if (!duration) return false;
    const target = clamp(seconds, 0, duration);
    const id = startPendingSeek(target, duration);
    return send({ cmd: CMD.SEEK_ANCHOR, value: target, id });
  };

  // Lyrics Apple Music does not have (from a website): no line of Apple's to press, so the
  // DLL moves Apple's own progress bar instead.
  const seeks = new Map();
  state.seekToSeconds = (seconds) => {
    const duration = state.clock.duration || Number(state.data?.duration) || 0;
    if (!duration) return false;
    const target = clamp(seconds, 0, duration);
    const id = startPendingSeek(target, duration);
    seeks.clear();  // only the latest tap counts
    seeks.set(id, target);
    post({ type: "seekTo", id, fraction: target / duration });
    return true;
  };

  function send(command) {
    if (command.cmd === CMD.SEEK_ANCHOR) {
      clock.anchorSeek(command.value, nowS(), command.id);
      RLOG.add("seek", `anchored to Apple's own jump at ${command.value.toFixed(2)}s`);
      publish();
    }
    return true;
  }

  async function api(path) {
    const url = new URL(path, location.origin);
    if (url.pathname !== "/api/lyrics") throw new Error(`Request failed (404)`);
    const p = url.searchParams;
    return window.AmlLyricsFetch.get(p.get("title"), p.get("artist"), p.get("album"), Number(p.get("duration")));
  }

  // ------------------------------------------------------------------ Apple's saved lyric files

  let requestId = 0;
  const waiting = new Map();
  function ask(message, timeoutMs = 5000) {
    const id = ++requestId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { waiting.delete(id); resolve(null); }, timeoutMs);
      waiting.set(id, (answer) => { clearTimeout(timer); resolve(answer); });
      post({ ...message, id });
    });
  }
  let fileList = null;
  const bridge = {
    async appleFiles() {
      if (!fileList || Date.now() - fileList.at > 1500) {
        const answer = await ask({ type: "appleFiles" });
        fileList = { at: Date.now(), files: Array.isArray(answer?.files) ? answer.files : [] };
      }
      return fileList.files;
    },
    async appleFile(path) {
      const answer = await ask({ type: "appleFile", path });
      return typeof answer?.json === "string" ? answer.json : null;
    },
  };

  // ------------------------------------------------------------------ messages from the DLL

  webview?.addEventListener("message", (event) => {
    const m = event.data;
    if (!m || typeof m !== "object") return;
    if (m.type === "media") {
      onMedia(m);
      publish();
    } else if (m.type === "peak") {
      clock.onPeak(m.v < 0 ? NaN : m.v, fromEpoch(m.at));
    } else if (m.type === "appleFilesChanged") {
      // Apple Music just saved a lyric file; it may be this song's.
      fileList = null;
      component?.LYR.poke?.();
    } else if (m.type === "seekDone") {
      const target = seeks.get(m.id);
      seeks.delete(m.id);
      if (target === undefined) return;  // an older tap, already replaced
      if (m.ok) clock.anchorSeek(target, fromEpoch(m.at), m.id);
      else {
        RLOG.add("seek", "Apple's progress bar could not be moved");
        // The song never jumped: go straight back to where it really is.
        if (state.pendingSeek?.id === m.id) {
          state.pendingSeek = null;
          state.clock.trackId = null;
          component.LYR.clock.valid = false;
          component.LYR.clock.wasSeeking = false;
        }
      }
      publish();
    } else if ((m.type === "appleFiles" || m.type === "appleFile") && waiting.has(m.id)) {
      const resolve = waiting.get(m.id);
      waiting.delete(m.id);
      resolve(m);
    }
  });

  // Tells the DLL whether there are lyrics to show: it opens the full-screen player's lyrics
  // side for songs Apple has none for.
  let toldStatus = "";
  function tellStatus() {
    const status = component?.LYR.status || "";
    if (!status || status === toldStatus) return;
    toldStatus = status;
    post({ type: "lyrics", status });
  }

  // ------------------------------------------------------------------ start

  function boot() {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    component = window.AmlLyricsComponent({
      $, clamp, nowMs, IOS: false, EMBED: true, RLOG, haptic() {}, stepSpring, reducedMotion: reduced,
      MB: { touch() {} }, TIMING, state, api, baseUrl: () => location.origin, send, effectivePlaying, playbackRate,
      PAD: { on: false },
    });
    window.AmlLyricsFetch.setup({
      log: (text) => RLOG.add("fetch", text),
      changed: () => component.LYR.poke?.(),
      bridge,
    });
    state.panel = "lyrics";
    component.initLyrics();
    component.openLyrics();
    post({ type: "hello" });
    // The host sends the Remote a state every 250 ms; the same pace here keeps the
    // component's clock smoothing as it is tuned. Each beat also re-reads the last report,
    // as the host does, so time-outs in the clock (the seek guard) run.
    setInterval(() => {
      if (media.last) onMedia(media.last, true);
      publish();
      tellStatus();
    }, 250);
  }

  if (!webview) document.body.textContent = "This page only runs inside Apple Music (am-lyrics).";
  else if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
