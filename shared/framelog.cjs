'use strict';

// Every frame PresentMon streams, with the time it was shown (frameClock). A
// run records continuously and cuts out the benchmark part afterwards, using
// markers the benchmark gives (its own log, its results file, or a fixed length).

class FrameLog {
  constructor() {
    this.t = [];
    this.ft = [];
    this.sc = [];
    this.how = [];
    this.gpuBusy = [];
    this.gpuWait = [];
    this.display = [];
    this.shown = [];
  }

  // `how`: how the frame reached the screen (presentmon.cjs presentKey).
  // gpuBusy / gpuWait: ms the GPU worked on / sat idle during the frame (NaN if unknown).
  // displayMs: time since the last frame reached the screen (NaN if unknown or never shown).
  // shownMs: PresentMon's own time for the frame (frameClock's captureMs; NaN if unknown).
  push(at, frameMs, swapChain = '', how = '', gpuBusy = NaN, gpuWait = NaN, displayMs = NaN, shownMs = NaN) {
    this.t.push(at);
    this.ft.push(frameMs);
    this.sc.push(swapChain);
    this.how.push(how);
    this.gpuBusy.push(gpuBusy);
    this.gpuWait.push(gpuWait);
    this.display.push(displayMs);
    this.shown.push(shownMs);
  }

  get count() {
    return this.t.length;
  }

  get lastAt() {
    return this.t.length ? this.t[this.t.length - 1] : null;
  }

  // Index of the first frame at or after time `at`.
  indexAt(at) {
    let lo = 0;
    let hi = this.t.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.t[mid] < at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Frame times between two moments. Only the swap chain with the most frames
   * counts: overlays and launchers can present too, and mixing them in would
   * wreck the lows.
   */
  window(from, to) {
    const a = this.indexAt(from);
    const b = this.indexAt(to);
    const counts = new Map();
    for (let i = a; i < b; i++) counts.set(this.sc[i], (counts.get(this.sc[i]) || 0) + 1);
    let main = null;
    let best = -1;
    for (const [sc, n] of counts) if (n > best) { best = n; main = sc; }
    const out = [];
    const gpuBusy = [];
    const gpuWait = [];
    const display = [];
    const shown = [];
    const hows = new Map();
    for (let i = a; i < b; i++) {
      if (this.sc[i] !== main) continue;
      out.push(this.ft[i]);
      gpuBusy.push(this.gpuBusy[i]);
      gpuWait.push(this.gpuWait[i]);
      display.push(this.display[i]);
      shown.push(this.shown[i]);
      if (this.how[i]) hows.set(this.how[i], (hows.get(this.how[i]) || 0) + 1);
    }
    return { frameTimes: out, gpuBusy, gpuWait, display, shown, others: (b - a) - out.length, hows };
  }

  // The live FPS number: frames in the last second handed over. PresentMon does
  // that in batches about a second apart, so up to `now` most of them could be
  // missing still. No frames for quietMs: they stopped, and it drops to 0.
  fpsAt(now, quietMs = 2500) {
    const end = now - this.lastAt < quietMs ? Math.min(now, this.lastAt) : now;
    return this.indexAt(end + 1e-6) - this.indexAt(end - 1000 + 1e-6);
  }

  /**
   * Min / average / max FPS over a stretch, by whole seconds, for the live
   * view. Called every second with the same start: it carries on from the
   * last call instead of going over the whole run again (Heaven's runs reach
   * 80 000 frames).
   */
  liveStats(from, now) {
    // Before the start there's nothing yet, and its first frame isn't known.
    if (!(now > from)) return null;
    let c = this.live;
    const b = this.indexAt(now);
    if (!c || c.from !== from || b < c.i) {
      c = this.live = { from, i: this.indexAt(from), bySc: new Map(), sec: from, min: Infinity, max: 0 };
    }
    for (; c.i < b; c.i++) {
      let e = c.bySc.get(this.sc[c.i]);
      if (!e) c.bySc.set(this.sc[c.i], (e = { n: 0, total: 0 }));
      e.n++;
      e.total += this.ft[c.i];
    }
    // A second counts once a later frame is in: PresentMon hands frames over
    // about a second late, and counted before that it looked nearly empty.
    for (; c.sec + 1000 <= Math.min(now, this.lastAt ?? -Infinity); c.sec += 1000) {
      const n = this.indexAt(c.sec + 1000) - this.indexAt(c.sec);
      if (n < c.min) c.min = n;
      if (n > c.max) c.max = n;
    }
    // Only the window with the most frames counts, as in window().
    let main = null;
    for (const e of c.bySc.values()) if (!main || e.n > main.n) main = e;
    if (!main) return null;
    return { avg: (main.n * 1000) / main.total, min: Number.isFinite(c.min) ? c.min : null, max: c.max || null };
  }
}

/**
 * Puts PresentMon's own frame times (ms since its recording started) on this
 * PC's clock (Date.now()). PresentMon hands frames over in batches, often a
 * second or more apart, so when a frame arrives says little about when it was
 * shown: by arrival, a perfectly smooth run looks like bursts with pauses.
 * The gap between the two clocks is taken as the smallest delay seen so far:
 * that of the newest frame in each batch (newestMs), which arrived soonest
 * after it was shown, so every frame of a batch is timed with it, the first
 * batch included. Times never go backwards and are never later than the
 * arrival. Without PresentMon's time (captureMs not a number) the arrival
 * time is used.
 * One clock per recording: call frameClock() again for the next.
 *
 * exact: the gap itself, if PresentMon was asked to time frames by Windows'
 * performance counter (watches). Used if the first batch agrees with it (it
 * arrived within a minute of being shown); if not, its times aren't what was asked
 * for, and nothing is worked out from them: the arrival time is used.
 */
function frameClock(exact = null) {
  let offset = null;
  let known = null; // whether exact is right: seen with the first frame
  let last = -Infinity;
  const clock = (captureMs, arrivedAt, newestMs = captureMs) => {
    let t = arrivedAt;
    if (Number.isFinite(captureMs)) {
      const delay = arrivedAt - Math.max(captureMs, Number.isFinite(newestMs) ? newestMs : captureMs);
      known ??= exact !== null && delay - exact > -50 && delay - exact < 60000;
      if (known) offset = exact;
      else if (exact === null && (offset === null || delay < offset)) offset = delay;
      if (offset !== null) t = captureMs + offset;
    }
    if (t < last) t = last;
    last = t;
    return t;
  };
  // The gap as now known (null before any frame, or if it can't be). Frames timed earlier used a
  // bigger one, as much as a second or more until a batch came quickly:
  // captureMs + offset() is a frame's time by the best guess.
  clock.offset = () => offset;
  clock.exact = () => known === true;
  return clock;
}

module.exports = { FrameLog, frameClock };
