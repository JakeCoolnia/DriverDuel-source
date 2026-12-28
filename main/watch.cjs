'use strict';

// Watch a game (1.1.0, decided with the user on 2026-12-21, see
// PLAN-1.1.0.md): hunts stutters in any game while you play, like
// Stuttometer. PresentMon follows the game's frames through Windows' own event
// tracing: nothing is added to the game and its memory is never read (the
// helper names programs from their .exe files on disk), so it's safe with
// anti-cheat. Nothing shows over the game; a notification comes at the end.
// Ends when the game closes or you press Stop. Each watch is saved on its own
// (never on the leaderboard) with the same clues as a benchmark run.

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const presentmon = require('./presentmon.cjs');
const foreground = require('./foreground.cjs');
const { startSampler } = require('./telemetry.cjs');
const { stabilityEvents, activityEvents } = require('./eventlog.cjs');
const { detectDriver } = require('./driver.cjs');
const steady = require('./clock.cjs');
const { FrameLog, frameClock } = require('../shared/framelog.cjs');
const { computeMetrics } = require('../shared/metrics.cjs');
const { analyzeRun, DETECT_VERSION } = require('../shared/smoothness.cjs');
const { runClues } = require('../shared/stutters.cjs');
const { KIND_LABELS } = require('../shared/stability.cjs');
const { startTracer, FLAGS } = require('./tracer.cjs');
const { deepForRun } = require('../shared/deep.cjs');

const SESSION = 'DriverDuelWatch';
const PAUSE_MS = 2000; // no frame for this long: a loading screen or pause, not a stutter
const MAX_S = 4 * 3600; // a watch stops by itself after 4 hours (about 3.5 MB of frames at 240 FPS)
const MIN_FRAMES = 100;
const FIND_EVERY_MS = 1000;
const HELPER_IDLE_MS = 120000; // the window list's helper closes after 2 minutes unused
const ACTIVITY_LOOKBACK_MS = 10 * 60 * 1000;
// Windows' own windows, never a game.
const NOT_GAMES = new Set(['explorer', 'textinputhost', 'applicationframehost', 'shellexperiencehost', 'searchhost', 'searchapp',
  'startmenuexperiencehost', 'lockapp', 'systemsettings', 'shellhost', 'widgets', 'nvidia overlay', 'nvidia app', 'presentmon']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Deep tracing keeps the last 15 s of records, and those around each stutter
// for good (told live, see keepNear): a long watch can't fill it up.
const TRACE_HOLD_MS = 15000;
const KEEP_BEFORE_MS = 1000;
const KEEP_AFTER_MS = 500;

/**
 * Frame generation (DLSS or FSR frame generation, NVIDIA Smooth Motion): the
 * game hands a generated frame over right next to each of its own, so the
 * time between hand-overs swings short-long (about 0.2 then 4 ms, seen in a
 * real watch on 2026-12-21) and every other frame looks twice as long. Seen
 * as a quarter or more of the frames under 1 ms and under a quarter of the
 * average frame; without it that's rare, even at 1000 FPS. A kind that
 * spaces its frames evenly isn't spotted, so the window says "Not detected",
 * never "off".
 */
function frameGenOn(frameTimes) {
  if (!frameTimes.length) return false;
  const mean = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
  const short = frameTimes.filter((v) => v < 1 && v < mean / 4).length;
  return short >= frameTimes.length / 4;
}

/**
 * With frame generation, smoothness is judged by when frames reached the
 * screen (what you see; decided with the user on 2026-12-21). GPU busy/idle
 * time is left out: a generated frame's says nothing about the game.
 * null if PresentMon gave no screen times.
 */
function screenFrames(w) {
  const on = w.display.map((v, i) => (v > 0 ? i : -1)).filter((i) => i >= 0);
  if (on.length < MIN_FRAMES) return null;
  const frameTimes = on.map((i) => w.display[i]);
  return { frameTimes, shown: on.map((i) => w.shown[i]), gpuBusy: frameTimes.map(() => NaN), gpuWait: frameTimes.map(() => NaN) };
}

/**
 * When frame time zero of w (a FrameLog window) was, on the app's clock, for
 * the deep trace. Without exact times from PresentMon (hasQpc), frames are
 * timed live with frameClock's guess at the time,
 * which can be a second or more late at first; zero is timed with its final
 * guess, so slow frames late in a long watch still line up with the records
 * kept around them (a real 22-minute watch, 2026-12-22, found deep causes
 * only in its first minutes).
 */
function traceZero(w, clock, firstAt) {
  const off = clock && clock.offset ? clock.offset() : null;
  const shown = w.shown ? w.shown[0] : NaN;
  return (off != null && Number.isFinite(shown) ? shown + off : firstAt) - w.frameTimes[0];
}

/**
 * Each slow frame's own start, on the app's clock (Map by its atS). Added-up frame
 * times drift from it: with frame generation they're the times between frames on
 * the screen, which put every slow frame 17 ms early in a real watch (2026-12-28).
 */
function slowStarts(w, offset, slow) {
  const starts = new Map();
  let t = 0;
  let k = 0;
  for (let i = 0; i < w.frameTimes.length && k < slow.length; i++) {
    const ms = w.frameTimes[i];
    if (ms === slow[k].ms && Math.abs(t / 1000 - slow[k].atS) < 0.002) starts.set(slow[k++].atS, Number.isFinite(w.shown[i]) ? w.shown[i] + offset - ms : null);
    t += ms;
  }
  return starts;
}

/**
 * Whether the deep trace kept everything around a slow frame: covered(from, to)
 * for shared/deep.cjs. kept: [start, end] of each slow frame the tracer was told
 * about, in the trace's clock; one must be this frame, give or take CLOCK_SLACK_MS
 * (the records kept are those nearest it). startedAt: when the trace had started.
 */
const CLOCK_SLACK_MS = 100;
function coverage(kept, startedAt) {
  const spans = [...kept].sort((x, y) => x[0] - y[0]);
  return (from, to) => {
    if (from - CLOCK_SLACK_MS < startedAt) return false;
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (spans[mid][0] < from - CLOCK_SLACK_MS) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < spans.length && spans[i][0] <= from + CLOCK_SLACK_MS; i++) if (Math.abs(spans[i][1] - to) <= CLOCK_SLACK_MS) return true;
    return false;
  };
}

/**
 * Counts stutters while a game runs, for the live line only (the saved watch
 * is worked out from every frame afterwards, by shared/smoothness.cjs): a
 * frame at least 3× the middle of the last second's frames and at least 3
 * screen refreshes long, at least 0.5 s after the last one. onSlow(at, ms) is
 * called for every frame at least 2× the middle and 2 refreshes long (more
 * than the saved watch will call stutters), to keep the deep trace around it.
 */
function liveCounter(refreshMs, onSlow = null) {
  const recent = [];
  let sum = 0;
  let mid = null;
  let sinceMid = 0;
  let lastAt = -Infinity;
  let t = 0;
  let count = 0;
  return {
    get count() { return count; },
    add(ms, at = null) {
      t += ms;
      if (ms >= PAUSE_MS) { recent.length = 0; sum = 0; mid = null; return; }
      if (onSlow && mid !== null && ms >= 2 * mid && ms >= 2 * refreshMs) onSlow(at, ms);
      if (mid !== null && ms >= 3 * mid && ms >= 3 * refreshMs && t - ms - lastAt > 500) { count++; lastAt = t; }
      recent.push(ms);
      sum += ms;
      while (sum > 1000 && recent.length > 1) sum -= recent.shift();
      if (++sinceMid >= 32 || mid === null) {
        sinceMid = 0;
        const s = [...recent].sort((a, b) => a - b);
        mid = s[Math.floor(s.length / 2)];
      }
    },
  };
}

class Watcher extends EventEmitter {
  /**
   * opts: { db, tools (getter: the app's found tools), isTestRunning (),
   * refreshHz (), startMonitor?, readActivity?, readEvents?, detect? }
   */
  constructor(opts) {
    super();
    this.db = opts.db;
    this.tools = opts.tools;
    this.isTestRunning = opts.isTestRunning || (() => false);
    this.refreshHz = opts.refreshHz || (() => 60);
    this.startMonitor = opts.startMonitor || foreground.startMonitor; // swappable in tests
    this.readActivity = opts.readActivity || activityEvents;
    this.readEvents = opts.readEvents || stabilityEvents;
    this.detect = opts.detect || detectDriver;
    this.startTracer = opts.startTracer === undefined ? startTracer : opts.startTracer; // null: no deep tracing
    this.saveTrace = null; // test hook: a file to save a watch's trace to
    this.monitor = null;
    this.idleTimer = null;
    this.cur = null; // the watch in progress
  }

  get busy() { return !!this.cur; }

  // What the window shows: idle, waiting for the game to start, watching, or saving.
  state() {
    const c = this.cur;
    if (!c) return { phase: 'idle' };
    const now = steady.now();
    return {
      phase: c.phase, name: c.name,
      elapsedS: c.start ? Math.round((now - c.start) / 1000) : 0,
      fps: c.frames ? c.frames.fpsAt(now, 4000) : null,
      stutters: c.live ? c.live.count : 0,
    };
  }

  // The helper (main/foreground.cjs), kept while the window list is in use or a watch runs.
  helper() {
    clearTimeout(this.idleTimer);
    if (!this.monitor || this.monitor.gone) this.monitor = this.startMonitor();
    if (!this.cur) {
      this.idleTimer = setTimeout(() => { if (!this.cur) this.closeHelper(); }, HELPER_IDLE_MS);
      if (this.idleTimer.unref) this.idleTimer.unref();
    }
    return this.monitor;
  }

  closeHelper() {
    clearTimeout(this.idleTimer);
    if (this.monitor) this.monitor.stop();
    this.monitor = null;
  }

  /** Programs with a window open now, games first by name: [{ pid, name, title, path }]. */
  async candidates() {
    const list = await this.helper().windows();
    const own = new Set([process.pid]);
    const seen = new Set();
    return list
      .filter((w) => !own.has(w.pid) && w.path && !NOT_GAMES.has(String(w.proc).toLowerCase()) && !NOT_GAMES.has(String(w.label).toLowerCase()))
      .filter((w) => path.resolve(w.path) !== path.resolve(process.execPath))
      .map((w) => ({ pid: w.pid, name: w.label || w.proc, title: w.title, path: w.path }))
      .filter((w) => { const k = w.path.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Starts a watch: { pid, path, name } from the window list, or { path } of
   * an .exe picked by hand (waits for it to start). Returns once it's waiting
   * or watching; 'end' is emitted when it's over.
   */
  async start({ pid = null, path: exePath = null, name = null } = {}) {
    if (this.cur) throw new Error('A watch is already running.');
    if (this.isTestRunning()) throw new Error('A test is running. Watch a game once it has finished.');
    const tools = this.tools();
    if (!tools.presentmon) throw new Error('PresentMon was not found. Set its location in Settings.');
    if (!pid && !exePath) throw new Error('Pick a game.');
    const exe = exePath ? path.basename(exePath) : null;
    const c = this.cur = { phase: pid ? 'watching' : 'waiting', name: name || (exe ? exe.replace(/\.exe$/i, '') : 'the game'), exe, path: exePath, stopped: false, wake: null };
    this.helper();
    this.emit('state', this.state());
    if (pid) {
      try {
        await this.begin(c, pid);
      } catch (err) {
        // Nothing left running: the GPU sampler and the deep trace stop too.
        if (c.sampler) { try { c.sampler.stop(); } catch { /* gone */ } }
        if (c.tracer) await c.tracer.stop();
        this.cur = null;
        throw err;
      }
      return this.state();
    }
    // Waits for the .exe to start, then watches it. Windows names a program by
    // its real path, so one picked through a linked folder is looked for there too.
    let real = null;
    try { real = fs.realpathSync.native(exePath); } catch { /* gone, or no access */ }
    (async () => {
      let found = null;
      while (!c.stopped && !found) {
        let pids = await this.helper().find(exePath);
        if (!pids.length && real && real !== exePath) pids = await this.helper().find(real);
        if (pids.length) found = Math.min(...pids);
        else await new Promise((r) => { c.wake = r; setTimeout(r, FIND_EVERY_MS); });
      }
      if (c.stopped) { this.finish(c, null); return; }
      try {
        await this.begin(c, found);
      } catch (err) {
        this.finish(c, null, err.message);
      }
    })();
    return this.state();
  }

  async begin(c, pid) {
    const tools = this.tools();
    steady.resync(); // no test runs during a watch
    c.phase = 'watching';
    c.pid = pid;
    // A trace session left by a crash or an older version makes recordings lose frames.
    // Asked to time frames by Windows' own counter, as the deep trace is: guessed, the
    // time was 0.6 s off for the first 9 minutes of a real watch (2026-12-23), so the
    // trace kept the records nearest the wrong moment.
    const [qpc] = await Promise.all([presentmon.hasQpc(tools.presentmon.path), presentmon.cleanupSessions(tools.presentmon.path)]);
    const monitor = this.helper();
    c.driver = this.detect().catch(() => null);
    c.sampler = startSampler();
    // Deep tracing: Windows' kernel events while the game runs (needs admin).
    if (this.startTracer) {
      c.tracer = this.startTracer({ flags: FLAGS.full, holdMs: TRACE_HOLD_MS });
      c.tracer.target(pid);
      c.deepStart = c.tracer.started.then((s) => { c.deepFrom = steady.now(); return s; });
    }
    c.own = [c.path || c.exe, tools.presentmon.path, process.execPath, 'nvidia-smi'].filter(Boolean);
    c.busyFrom = monitor.busy ? monitor.busy.length : 0;
    if (monitor.watchCpu) monitor.watchCpu(c.own);
    if (c.tracer && monitor.skipPid) monitor.skipPid(c.tracer.pid);
    c.gpuBefore = await Promise.race([monitor.gpuSnapshot(true), sleep(15000).then(() => null)]);
    if (c.stopped) { // Stop pressed while this was starting: nothing to save
      if (monitor.watchCpu) monitor.watchCpu(null);
      await this.finish(c, null);
      return;
    }
    c.frames = new FrameLog();
    const qpcFreq = qpc ? monitor.freq : null;
    c.clock = frameClock(qpcFreq ? steady.now() - Number(process.hrtime.bigint()) / 1e6 : null); // hrtime reads the same counter
    const tracer = c.tracer;
    c.kept = [];
    c.live = liveCounter(1000 / (this.refreshHz() || 60), tracer ? async (at, ms) => {
      // Told in time: the tracer holds records for TRACE_HOLD_MS.
      if (await tracer.keep(at - ms - KEEP_BEFORE_MS, at + KEEP_AFTER_MS, [at - ms, at]) && steady.now() - at < TRACE_HOLD_MS / 2) c.kept.push([at - ms, at]);
    } : null);
    c.start = steady.now();
    c.startedAt = Date.now();
    c.pm = presentmon.stream({
      presentmon: tools.presentmon.path, pid, session: SESSION, qpcFreq,
      onFrame: (ft, sc, how, shownMs, newestMs, gpuBusy, gpuWait, display) => {
        const at = c.clock(shownMs, steady.now(), newestMs);
        c.frames.push(at, ft, sc, how, gpuBusy, gpuWait, display, shownMs);
        // What reached the screen, when PresentMon says (frame generation hands frames over in pairs).
        c.live.add(display > 0 ? display : ft, at);
      },
    });
    c.ticker = setInterval(() => this.emit('state', this.state()), 1000);
    c.limit = setTimeout(() => this.stop('limit'), MAX_S * 1000);
    if (c.limit.unref) c.limit.unref();
    this.emit('state', this.state());
    // The game closing ends PresentMon by itself; Stop ends it in finish()
    // (which runs once, whichever comes first).
    c.pm.done.then(() => this.finish(c, 'closed'));
  }

  // Stop: ends the watch (saved, if there were frames).
  stop(how = 'stopped') {
    const c = this.cur;
    if (!c || c.stopped) return false;
    c.stopped = true;
    c.endedHow = how;
    if (c.wake) c.wake();
    if (c.pm) this.finish(c, how);
    return true;
  }

  async finish(c, endedHow, error = null) {
    if (c.finishing) return;
    c.finishing = true;
    clearInterval(c.ticker);
    clearTimeout(c.limit);
    let result = null;
    try {
      if (c.pm) {
        c.phase = 'saving';
        this.emit('state', this.state());
        const end = steady.now();
        const pm = await presentmon.endStream(c.pm);
        if (this.monitor && this.monitor.watchCpu) this.monitor.watchCpu(null);
        if (!c.frames.count && pm && pm.error && pm.code) throw new Error(pm.error); // PresentMon's fault, not the game's
        result = await this.save(c, end, endedHow || c.endedHow || 'stopped');
      }
    } catch (err) {
      error = err.message;
    } finally {
      if (c.sampler) { try { c.sampler.stop(); } catch { /* gone */ } }
      if (c.tracer) { await c.tracer.stop(); c.tracer = null; }
      this.cur = null;
      this.helper(); // closes later, unless the window list is used again
    }
    this.emit('state', this.state());
    this.emit('end', { name: c.name, endedHow: endedHow || 'cancelled', error, watch: result });
  }

  async save(c, end, endedHow) {
    const all = c.frames.window(c.start - 1000, end + 1000);
    const paired = frameGenOn(all.frameTimes);
    const screen = paired ? screenFrames(all) : null;
    const w = screen || all;
    if (w.frameTimes.length < MIN_FRAMES) {
      throw new Error(`${c.name} drew ${w.frameTimes.length ? 'only a few frames' : 'no frames'} while watched${endedHow === 'closed' ? ' and closed' : ''}. If it opened through a launcher, start the game first, then pick its window from the list.`);
    }
    const monitor = this.monitor;
    const lastAt = c.frames.lastAt || end;
    const firstAt = traceZero(w, c.clock, c.frames.t[0]); // slow frames' atS counts from here
    const a = analyzeRun(w.frameTimes, { gpuBusy: w.gpuBusy, gpuWait: w.gpuWait, clockSamples: c.sampler.clockSeries(firstAt, lastAt), pauseMs: PAUSE_MS });
    const sampler = c.sampler;
    c.vram = (at) => sampler.vramAt(at);
    const telemetry = sampler.stop({ from: firstAt, to: lastAt });
    c.sampler = null;
    const counted = w.frameTimes.filter((v) => v < PAUSE_MS);
    const m = computeMetrics(counted);
    const gpuAfter = monitor ? await Promise.race([monitor.gpuSnapshot(true), sleep(15000).then(() => null)]) : null;
    const gpuUsers = c.gpuBefore && gpuAfter
      ? foreground.gpuUse(c.gpuBefore, gpuAfter, { exeName: c.exe, selfNames: [process.execPath], minMs: Math.max(1000, 0.02 * (gpuAfter.at - c.gpuBefore.at)) })
      : [];
    const [activity, events] = await Promise.all([
      this.readActivity(c.start - ACTIVITY_LOOKBACK_MS, lastAt + 2000).catch(() => []),
      this.readEvents(c.start - 1000, lastAt + 2000, [c.exe].filter(Boolean)).catch(() => []),
    ]);
    const clues = runClues({
      start: firstAt, end: lastAt, exeName: c.exe || c.name, selfNames: c.own,
      timeline: monitor ? monitor.timeline : [], busy: monitor && monitor.busy ? monitor.busy.slice(c.busyFrom) : [],
      events, activity, gpuUsers, words: KIND_LABELS,
    });
    // Frames from the game's other windows or displays (it can start a new one
    // part-way, as when its graphics settings change): not in the numbers.
    const leftOutPct = (all.others / (all.others + all.frameTimes.length)) * 100;
    const driver = await c.driver;
    const present = presentmon.describePresent(presentmon.summarizePresent(all.hows));
    const watch = {
      startedAt: c.startedAt, endedAt: Date.now(), exe: c.exe || null, name: c.name,
      driverVersion: driver ? driver.version : null, gpuName: driver ? driver.gpuName : null, endedHow,
      durationS: a ? a.minutes * 60 : null, frames: counted.length, avgFps: m.avgFps, p1Low: m.p1Low, p01Low: m.p01Low,
      steadyPct: a ? a.steadyPct : null, smoothGpu: a ? a.hasGpu : false, refreshHz: this.refreshHz() || null, presentMode: present,
      detectV: DETECT_VERSION, frameTimes: w.frameTimes, slowFrames: a ? a.slow : [], pacing: a ? a.pacing : [], pauses: a ? a.pauses : [],
      clues, leftOutPct, frameGen: paired && !screen ? null : paired, // null: spotted, but with no screen times to judge it by
    };
    if (telemetry && Number.isFinite(telemetry.tempMax)) watch.tempMax = telemetry.tempMax;
    watch.deep = await this.deepResult(c, a, w);
    watch.id = this.db.insertWatch(watch);
    return watch;
  }

  // The deep trace's verdict on each slow frame, or why there's none.
  async deepResult(c, a, w) {
    if (!c.tracer) return null;
    try {
      const s = await c.deepStart;
      if (!s || !s.ok) return { ok: false, error: (s && s.error) || 'Deep tracing didn’t start.' };
      const dump = await c.tracer.dump({ end: true });
      if (!dump) return { ok: false, error: 'Deep tracing stopped early.' };
      const zeroAt = traceZero(w, c.clock, c.frames.t[0]);
      const slow = a ? a.slow : [];
      if (c.clock.offset() === null) return { ok: false, error: 'PresentMon’s frame times couldn’t be matched to the trace. It needs PresentMon 2.3.1 or newer.' };
      const starts = slowStarts(w, c.clock.offset(), slow);
      const startOf = (f) => starts.get(f.atS) ?? zeroAt + f.atS * 1000;
      if (this.saveTrace) fs.writeFileSync(this.saveTrace, JSON.stringify({ dump, slow, zeroAt, starts: slow.map(startOf), gamePid: c.pid, vram: slow.map((f) => c.vram(startOf(f) + f.ms)), kept: c.kept, shown: w.shown, frameTimes: w.frameTimes, offset: c.clock.offset(), exact: c.clock.exact(), deepFrom: c.deepFrom }));
      const exact = c.clock.exact(); // guessed times can be 0.6 s off
      const deep = deepForRun(dump, { slow, startOf, gamePid: c.pid, vramAt: (at) => c.vram(at), flags: 'full', covered: exact ? coverage(c.kept, c.deepFrom) : null });
      return exact ? deep : { ...deep, guessed: true };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      await c.tracer.stop();
      c.tracer = null;
    }
  }

  // On quit: no watch left running, no trace session left behind.
  async shutdown() {
    const c = this.cur;
    if (c) {
      c.stopped = true;
      if (c.wake) c.wake();
      clearInterval(c.ticker);
      clearTimeout(c.limit);
      if (c.pm) await presentmon.endStream(c.pm, 2000);
      if (c.sampler) { try { c.sampler.stop(); } catch { /* gone */ } }
      if (c.tracer) await c.tracer.stop();
      this.cur = null;
    }
    this.closeHelper();
  }
}

module.exports = { Watcher, liveCounter, frameGenOn, screenFrames, traceZero, slowStarts, coverage, SESSION, PAUSE_MS };
