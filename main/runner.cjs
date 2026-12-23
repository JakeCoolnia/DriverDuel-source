'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { computeMetrics, spreadPct } = require('../shared/metrics.cjs');
const { getBenchmark, runPlan, testItems, stepSeconds } = require('./benchmarks.cjs');
const { FrameLog, frameClock } = require('../shared/framelog.cjs');
const { methodOf } = require('../shared/method.cjs');
const { analyzeRun, DETECT_VERSION } = require('../shared/smoothness.cjs');
const { detectStart, describeStart } = require('../shared/startdetect.cjs');
const { Eta } = require('../shared/eta.cjs');
const { detectDriver } = require('./driver.cjs');
const { FLAGS: TRACE_FLAGS } = require('./tracer.cjs');
const { deepForRun } = require('../shared/deep.cjs');
const presentmon = require('./presentmon.cjs');
const foreground = require('./foreground.cjs');
const { startSampler } = require('./telemetry.cjs');
const { killTree, powershell, processLassoRunning } = require('./proc.cjs');
const steady = require('./clock.cjs');
const { stabilityEvents, activityEvents } = require('./eventlog.cjs');
const { runClues } = require('../shared/stutters.cjs');
const { legResult, worstSecond, PRESETS, KIND_LABELS, HANG_SECONDS, HITCH_MS } = require('../shared/stability.cjs');

// Stress legs, in order. Heaven (looped) is added when that option is on.
const STRESS_LEGS = ['furmark-gl', 'furmark-vk'];
function stressLegs(s) {
  return s.stressHeaven ? [...STRESS_LEGS, 'heaven'] : STRESS_LEGS;
}

const DEFAULTS = {
  width: 2560,
  height: 1440,
  runDurationS: 60,
  warmupDurationS: 30,
  settleS: 5, // skipped at the start of every run (loading, clocks ramping)
  minRuns: 3,
  maxRuns: 5,
  noisyPct: 3,
  cooldownS: 5,
};

// Two counted runs this close need no third: 32 of 38 saved sets of three would
// have stopped here, moving the score by at most 0.3%. Not for Superposition, a
// retest, or a different number of counted runs in Settings.
function matching(a, b) {
  const within = (k, pct) => spreadPct([a[k], b[k]]) <= pct;
  return within('avgFps', 1) && within('p1Low', 1) && within('p01Low', 3);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// After a benchmark closes, PresentMon (following its process) ends by itself,
// but can take a while to notice. Every frame that counts came at least a
// second before the close, so it's given this long, then ended cleanly.
const PM_GRACE_MS = 2000;

// A frame cap (V-Sync, G-SYNC + Reflex, a frame limiter) hides driver
// differences: every driver hits the same number. Benchmarks here are meant
// to load the GPU fully, so low GPU load or FPS stuck at the monitor's
// refresh rate means something is capping it.
const MIN_GPU_LOAD = 90;
function capReasons(run, refreshHz) {
  let atRefresh = refreshHz && Number.isFinite(run.avgFps) && Math.abs(run.avgFps - refreshHz) / refreshHz < 0.015;
  // An average that merely lands on the refresh rate isn't a cap: under a cap
  // almost no frame comes faster than one refresh.
  if (atRefresh && run.frameTimes && run.frameTimes.length) {
    const interval = (1000 / refreshHz) * 0.95;
    let fast = 0;
    for (const f of run.frameTimes) if (f < interval) fast++;
    if (fast / run.frameTimes.length > 0.1) atRefresh = false;
  }
  const lowLoad = Number.isFinite(run.utilAvg) && run.utilAvg < MIN_GPU_LOAD && !heldBack(run);
  const reasons = [];
  if (lowLoad) reasons.push(`GPU load was only ${Math.round(run.utilAvg)}%`);
  if (atRefresh) reasons.push(`FPS sat at your monitor's ${Math.round(refreshHz)} Hz`);
  return reasons;
}
// Under a cap the GPU waits for the limit, so most frames bunch at the fastest
// frame time (real 240 Hz cap and fake cap: ~100%). Held back by the CPU or the
// driver instead, frame times spread with the scene (Heaven in OpenGL at 88%
// GPU load: 15%; uncapped Superposition: 55%). Share of frames within 8% of
// the fast end (10th percentile).
const CAP_BUNCH = 0.6;
function framesAtFloor(frameTimes) {
  const sorted = Float64Array.from(frameTimes).sort();
  const floor = sorted[Math.floor(sorted.length * 0.1)];
  let n = 0;
  for (const f of frameTimes) if (f >= floor * 0.92 && f <= floor * 1.08) n++;
  return n / frameTimes.length;
}
// Low GPU load without frames bunching at a limit: not capped.
function heldBack(run) {
  return Number.isFinite(run.utilAvg) && run.utilAvg < MIN_GPU_LOAD
    && !!(run.frameTimes && run.frameTimes.length >= 100) && framesAtFloor(run.frameTimes) < CAP_BUNCH;
}
function heldBackNote(run, name) {
  return heldBack(run)
    ? `ℹ ${name}: GPU load averaged ${Math.round(run.utilAvg)}%, but FPS wasn’t held at a limit (frame times vary with the scene), so the CPU or the driver held it back in places. The run counts; here differences between drivers include driver overhead.`
    : null;
}
function capWarning(run, refreshHz, hint = '') {
  const reasons = capReasons(run, refreshHz);
  if (reasons.length === 0) return null;
  return `FPS looks capped (${reasons.join(', ')}). Turn off V-Sync and frame limiters for testing, or every driver will score the same.${hint ? ` ${hint}` : ''}`;
}

// What PresentMon saw about a capped run: how its frames reached the screen,
// against the last uncapped run of the same benchmark. Composed modes go
// through Windows' desktop compositor; Hardware modes go straight to the screen.
function presentHint(present, before) {
  const now = presentmon.describePresent(present);
  if (!now) return '';
  let text = `Frames reached the screen as ${now}`;
  if (before && before !== now) text += `; earlier uncapped runs used ${before}`;
  else if (before) text += ', the same as earlier uncapped runs';
  text += '.';
  if (/^Composed: Flip/i.test(present.presentMode)) {
    text += ' That path goes through Windows’ desktop compositor, which holds FPS to the refresh rate, so the test window didn’t have the screen to itself (an overlay, notification or other window on top).';
  } else if (/^Hardware/i.test(present.presentMode)) {
    text += ' That path goes straight to the screen, so the limit came from V-Sync or a frame limit (in the driver settings, the program or a tool like RTSS) rather than from Windows.';
  }
  return text;
}

// Another window active this long during a run or stress leg is worth a warning, capped or not.
const AWAY_WARN_MS = 5000;
// Windows Update and Defender entries are read from this long before a run:
// a scan or install that started earlier may still be going.
const ACTIVITY_LOOKBACK_MS = 10 * 60 * 1000;

// A benchmark that hasn't drawn a single frame this long after it started
// (plus its loading time) isn't going to. Seen when the screen was off: a
// full-screen program can't open, sits there, and was only stopped after its
// 10-minute limit.
const NO_DRAW_S = 60;

// After a full-screen program couldn't open the screen ("covered or still
// switching"), the pause before its one more try.
const SCREEN_RETRY_S = 20;

// Windows won't hand the screen to a program that's starting while you're
// using another window (seen 2026-12-09: a message typed in another app while
// Heaven relaunched, and it couldn't open full screen). So a full-screen
// benchmark starts once nobody has touched the keyboard or mouse for
// QUIET_S, waiting up to QUIET_MAX_S. Not needed when the app's own window is
// the active one (you just pressed Start): what it starts may take the screen.
const QUIET_S = 10;
const QUIET_MAX_S = 300;

// The lines of a program's own log written since it was started. Lines that
// start with a time (Heaven's do) from before then are left out, in case the
// log keeps an earlier launch's lines.
function programLogLines(bench, toolPath, sinceMs) {
  if (!bench.logFile) return [];
  try {
    const file = path.join(path.dirname(toolPath), bench.logFile);
    if (fs.statSync(file).mtimeMs < sinceMs - 2000) return [];
    const since = new Date(sinceMs - 2000);
    const sinceSec = since.getHours() * 3600 + since.getMinutes() * 60 + since.getSeconds();
    const out = [];
    for (const raw of fs.readFileSync(file, 'utf8').replace(/<[^>]*>/g, '\n').split(/\r?\n/)) {
      const l = raw.trim();
      if (!l) continue;
      const m = /^(\d\d):(\d\d):(\d\d)\s+/.exec(l);
      // Earlier than the start means more than 12 hours later (past midnight).
      if (m && (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) - sinceSec + 86400) % 86400 > 43200) continue;
      out.push(m ? l.slice(m[0].length) : l);
    }
    return out;
  } catch {
    return [];
  }
}

// When a line of a program's own log (hh:mm:ss stamps) said `re` during this
// run, as a time in ms (to the second), or null.
function programLogLineAt(bench, toolPath, sinceMs, re) {
  if (!bench.logFile) return null;
  try {
    const file = path.join(path.dirname(toolPath), bench.logFile);
    if (fs.statSync(file).mtimeMs < sinceMs) return null;
    const day = new Date(sinceMs);
    for (const raw of fs.readFileSync(file, 'utf8').replace(/<[^>]*>/g, '\n').split(/\r?\n/)) {
      const m = /^\s*(\d\d):(\d\d):(\d\d)\s+(.*)$/.exec(raw);
      if (!m || !re.test(m[4])) continue;
      let at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(m[1]), Number(m[2]), Number(m[3])).getTime();
      if (at < sinceMs - 12 * 3600 * 1000) at += 86400 * 1000; // past midnight
      if (at >= sinceMs - 2000) return at;
    }
  } catch { /* no log */ }
  return null;
}

// The useful lines of a program's own log, if it wrote one during this run.
function programLogReason(bench, toolPath, sinceMs) {
  const lines = programLogLines(bench, toolPath, sinceMs)
    .filter((l) => /error|fail|can't|cannot|unable/i.test(l) && !/[{}]/.test(l));
  // Plain-words lines ("can't set … video mode") first, codes after.
  const plain = (l) => (/can't|cannot|unable/i.test(l) ? 0 : 1);
  lines.sort((a, b) => plain(a) - plain(b));
  return lines.length ? lines.slice(0, 2).join(' · ').slice(0, 240) : null;
}

// Has the program logged that it gave up opening the screen? Then it won't
// draw, and there's no need to wait out the never-drew limit.
function programStartFailed(bench, toolPath, sinceMs) {
  if (!bench.startFail) return null;
  const lines = programLogLines(bench, toolPath, sinceMs);
  if (!lines.some((l) => bench.startFail.test(l))) return null;
  return { screenBusy: !!bench.screenBusy && lines.some((l) => bench.screenBusy.test(l)) };
}

// The steps around a run, only when one took longer than usual (on the
// developer's PC: first frame 3.1 s, recording stop 2.1 s, Event Log 2.4 s).
// "took longer than usual: first frame 12.4 s after launch (usually under 10 s)"
// The first frame is compared with the same benchmark's earlier runs on this PC
// (usualS): slow only past 1.5× that. With none yet, the limit is limitS (a
// FurMark video memory load takes about 1 s per GB to fill) or 10 s.
const SLOW = { firstFrameS: 10, recordingStopS: 3, eventLogExtraS: 2, usualTimes: 1.5 };
function slowTiming(t, { usualS = null, limitS = SLOW.firstFrameS } = {}) {
  if (!t) return null;
  const parts = [];
  const limit = usualS != null ? Math.max(SLOW.firstFrameS, usualS * SLOW.usualTimes) : limitS;
  if (Number.isFinite(t.firstFrameS) && t.firstFrameS > limit) {
    parts.push(`first frame ${t.firstFrameS.toFixed(1)} s after launch (usually ${usualS != null ? `about ${usualS.toFixed(1)}` : `under ${limit}`} s)`);
  }
  if (Number.isFinite(t.recordingStopS) && t.recordingStopS > SLOW.recordingStopS) {
    parts.push(`frame recording stopped ${t.recordingStopS.toFixed(1)} s after the benchmark closed (usually about 2 s)`);
  }
  const wait = t.eventWaitS || 0;
  if (Number.isFinite(t.eventLogS) && t.eventLogS > wait + SLOW.eventLogExtraS) {
    parts.push(`the Event Log check took ${t.eventLogS.toFixed(1)} s (usually about ${wait + 0.5} s, ${wait} s of it waiting for Windows to write its entries)`);
  }
  return parts.length ? `took longer than usual: ${parts.join('; ')}` : null;
}

// Last log line of a test: "Test finished · 8 min 38 s · 6 counted runs · stress test passed".
const END_WORDS = {
  done: 'Test finished', failed: 'Test failed', cancelled: 'Test stopped by you', stopped: 'Test stopped',
  invalid: 'Test not counted (the driver changed)', error: 'Test ended with an error',
};
const STRESS_WORDS = { pass: 'passed', warn: 'passed with warnings', fail: 'failed', error: 'couldn’t finish' };
function endLine({ status, ranS, counted, stress }) {
  const parts = [END_WORDS[status] || `Test ${status}`, fmtDuration(ranS)];
  if (counted !== null) parts.push(`${counted} counted run${counted === 1 ? '' : 's'}`);
  if (stress) parts.push(`stress test ${STRESS_WORDS[stress] || stress}`);
  return parts.join(' · ');
}

class DriverChangedError extends Error {}
class CancelledError extends Error {}
class CappedError extends Error {}

class Runner extends EventEmitter {
  constructor({ db, tools }) {
    super();
    this.db = db;
    this.tools = tools;
    this.active = false;
    this.cancelled = false;
    this.children = new Set();
    this.wakers = new Set(); // pauses in progress, ended early by Stop
    this.eta = null; // the whole test's time-left estimate, while one runs
    this.sleeps = []; // when the PC went to sleep during this test (see noteSleep)
    this.readEvents = stabilityEvents; // swappable in tests
    this.readActivity = activityEvents; // swappable in tests (Windows Update, Defender scans)
    this.startMonitor = foreground.startMonitor; // swappable in tests
    this.gpuPath = Promise.resolve([]); // set by the service once found
    this.uncappedHow = new Map();
    this.loggedHow = new Map();
  }

  // Each line is also saved with the test it belongs to (Leaderboard → driver → Tests → Log).
  log(message) {
    const at = Date.now();
    if (this.logSession) {
      try { this.db.addLog(this.logSession, at, message); } catch { /* the line still shows */ }
    }
    this.emit('log', { at, message });
  }

  progress(p) {
    const at = Date.now();
    this.emit('progress', this.eta ? { at, eta: this.eta.snapshot(at), ...p } : { at, ...p });
  }

  // The whole test's time-left estimate (see shared/eta.cjs): planned at the
  // start, a step begins before its rest and ends when its run is done.
  planEta(benches, s, stressLegS) {
    const eta = new Eta();
    for (const [i, b] of benches.entries()) {
      // A FurMark run's length is fixed; the rest of its time (and all of a
      // self-timed benchmark's) is learned from the steps already done.
      const step = (lengthS) => ({ group: i, kind: b.id, fixedS: b.kind === 'automatic' ? lengthS : 0, extraS: stepSeconds(b, s, 0) });
      if (s.warmupDurationS !== 0 && i === 0) eta.add(step(s.warmupDurationS));
      for (let r = 0; r < s.minRuns; r++) eta.add(step(s.runDurationS), { template: r === 0 });
    }
    if (stressLegS) {
      // A stress leg runs its set length, plus its rest and about 10 s of setup and checks.
      for (const b of stressLegs(s).map(getBenchmark)) eta.add({ group: 'stress', kind: `stress:${b.id}`, fixedS: stressLegS, extraS: Math.max(s.cooldownS, b.relaunchS || 0) + 10 });
    }
    return eta;
  }

  etaStep(how, group) {
    if (!this.eta) return;
    if (how === 'begin') this.eta.begin(group);
    else if (how === 'end') this.eta.end();
    else this.eta.drop(group);
    this.progress({ phase: 'eta' });
  }

  // Returns a promise: every trace session is gone (closing the app waits for it).
  cancel() {
    if (!this.active) return Promise.resolve();
    this.cancelled = true;
    this.log('Stopping…');
    for (const wake of this.wakers) wake(); // each removes itself, which a Set allows mid-loop
    for (const c of this.children) killTree(c.pid);
    return this.tools.presentmon ? presentmon.cleanupSessions(this.tools.presentmon.path).catch(() => {}) : Promise.resolve();
  }

  checkCancelled() {
    if (this.cancelled) throw new CancelledError('Stopped');
  }

  /**
   * Run a test session on the installed driver.
   * @param {Array<string|object>} picks benchmark ids (each runs once per saved set of
   *   settings) or items { id, set, width?, height? } (Retest: exactly those settings)
   * @param {object} settings partial DEFAULTS
   */
  async start(picks, settings = {}) {
    if (this.active) throw new Error('A test is already running.');
    if (this.watching && this.watching()) throw new Error('A game is being watched (Stutter Detection). Stop the watch first.');
    const s = { ...DEFAULTS, ...settings };
    const items = testItems(picks, s);
    const benches = items.map((it) => getBenchmark(it.id));
    const stressLegS = stressLegSeconds(s);
    if (benches.length === 0 && !stressLegS) throw new Error('Pick at least one benchmark or a stability test.');
    if (!this.tools.presentmon) throw new Error('PresentMon was not found. Set its location in Settings.');
    for (const b of [...benches, ...(stressLegS ? stressLegs(s).map(getBenchmark) : [])]) {
      if (!this.tools[b.tool]) throw new Error(`${b.name} needs ${b.tool}, which was not found. Set its location in Settings.`);
    }

    // Claimed before anything is awaited, so a second Start clicked meanwhile
    // can't begin a test alongside this one (Stop during setup still counts).
    this.active = true;
    this.cancelled = false;
    steady.resync();
    let driver;
    try {
      driver = await detectDriver();
      if (!driver) throw new Error('Could not detect an NVIDIA driver.');
    } catch (err) {
      this.active = false;
      throw err;
    }
    this.sleeps = [];
    this.uncappedSeen = false;
    this.warmedUp = false; // one warm-up per test (see runBenchmark)
    // Per benchmark: how frames reached the screen in its last uncapped run,
    // and what was last logged, to show what changed when FPS gets capped.
    this.uncappedHow = new Map();
    this.loggedHow = new Map();
    const lasso = processLassoRunning();
    let sessionId;
    this.monitor = null;
    try {
      // Trace sessions left by a crash or an older version make recordings lose frames.
      await presentmon.cleanupSessions(this.tools.presentmon.path);
      // Active window and other programs' GPU use, for the whole test.
      this.monitor = this.startMonitor();
      sessionId = this.db.startSession(driver.version, driver.gpuName, this.osBuild || null);
    } catch (err) {
      if (this.monitor) this.monitor.stop();
      this.active = false;
      throw err;
    }
    this.logSession = sessionId;
    this.log(`Testing driver ${driver.version} on ${driver.gpuName}`);
    if (await lasso) this.log('ℹ Process Lasso is running. Its ProBalance can lower a benchmark’s priority when it uses a lot of CPU, which would lower its results. Add FurMark, Heaven and Superposition to its exclusions (the app doesn’t change its settings).');
    const plan = { sessionId, driver, settings: s, benches: benches.map((b) => b.id), stressLegS };
    this.eta = this.planEta(benches, s, stressLegS);
    this.progress({ phase: 'start', ...plan });

    let status = 'done';
    let note = null;
    this.countedOk = 0;
    const testStartedAt = steady.now();
    let stressResult = null;
    try {
      for (const [i, bench] of benches.entries()) {
        this.checkCancelled();
        await this.runBenchmark(bench, sessionId, driver, s, items[i], i);
        this.etaStep('drop', i);
      }
      if (benches.length > 0 && this.countedOk === 0) {
        status = 'failed';
        note = 'No benchmark run finished cleanly. Check the log for why.';
      }
      if (stressLegS) {
        const result = await this.runStability(sessionId, driver, s, stressLegS);
        stressResult = result;
        if (result === 'fail') { status = 'failed'; note = 'Stability test failed'; }
      }
    } catch (err) {
      if (err instanceof CancelledError) {
        status = 'cancelled';
        note = 'Stopped by you';
      } else if (err instanceof CappedError) {
        status = 'stopped';
        note = err.message;
      } else if (err instanceof DriverChangedError) {
        status = 'invalid';
        note = err.message;
        this.db.invalidateSession(sessionId, err.message);
      } else {
        status = 'error';
        note = err.message;
      }
      this.log(note);
    } finally {
      // A results file that can't be written (disk full) mustn't leave the app "running".
      try {
        if (status !== 'invalid') this.db.endSession(sessionId, status, note);
      } catch (err) {
        this.log(`Couldn’t save how the test ended: ${err.message}`);
      }
      const summary = endLine({ status, ranS: (steady.now() - testStartedAt) / 1000, counted: benches.length ? this.countedOk : null, stress: stressResult });
      this.log(summary);
      this.logSession = null;
      this.monitor.stop();
      this.active = false;
      this.eta = null;
      // summary and driverVersion: for the "Test finished" notification (main.cjs).
      this.progress({ phase: 'end', status, note, sessionId, driverVersion: driver.version, summary });
    }
    return { sessionId, status, note };
  }

  // The PC is going to sleep (main.cjs keeps it awake during a test, but
  // sleep can still be forced: the power button, closing a laptop lid). A run
  // or stress leg it interrupted doesn't count: its frames stopped for a
  // reason that isn't the driver's.
  noteSleep(at = steady.now()) {
    if (!this.active) return;
    this.sleeps.push(at);
    this.log('The PC went to sleep during the test. The run it interrupted won’t count.');
  }

  sleptSince(from) {
    return this.sleeps.some((t) => t >= from);
  }

  // The rest between runs counts from when the benchmark closed, so the
  // bookkeeping after a run (stopping PresentMon, the Event Log check) happens
  // during it instead of adding to it.
  // A full-screen benchmark rests longer (bench.relaunchS): its last close
  // switched the monitor's mode, and opening full screen again too soon fails.
  async cooldown(s, bench = null) {
    const rested = this.lastClosedAt ? steady.now() - this.lastClosedAt : 0;
    const left = Math.max(s.cooldownS, (bench && bench.relaunchS) || 0) * 1000 - rested;
    if (left > 0) await this.rest(left);
  }

  // Before a full-screen benchmark opens: wait until the PC is left alone,
  // then bring the app's own window to the front (takeScreen).
  async leftAlone(bench, name) {
    if (!bench.fullScreen || !this.monitor || !this.monitor.idleMs) return;
    await this.waitAlone(name);
    await this.takeScreen(bench);
  }

  async waitAlone(name) {
    const t0 = steady.now();
    let told = false;
    for (;;) {
      this.checkCancelled();
      const idle = await this.monitor.idleMs();
      if (idle === null || idle >= QUIET_S * 1000) break;
      const tl = this.monitor.timeline;
      const active = tl.length ? tl[tl.length - 1] : null;
      if (active && active.pid === process.pid) break;
      if (steady.now() - t0 >= QUIET_MAX_S * 1000) {
        this.log(`${name}: the PC is still being used after ${Math.round(QUIET_MAX_S / 60)} minutes, so it's starting anyway.`);
        return;
      }
      if (!told) {
        told = true;
        this.log(`${name}: waiting for the PC to be left alone${active && active.label ? ` (${active.label} is in use)` : ''}. It opens full screen, which Windows doesn't allow while another window is being used. It starts ${QUIET_S} s after the last key press or mouse move.`);
      }
      await this.rest(Math.max(500, QUIET_S * 1000 - idle));
    }
    if (told) this.log(`${name}: the PC was left alone, starting.`);
  }

  // Windows only lets a program that is starting take the screen from the
  // program that started it, or while its starter has the active window. So
  // if another window (Claude, a browser) is active, the app's own window comes
  // to the front first, and the benchmark it opens next can go full screen.
  // Found on 2026-12-13: Heaven failed twice with Claude active, even though
  // nobody was using the PC. (On the command line there's no window to bring.)
  async takeScreen(bench) {
    if (!this.monitor.front) return;
    const r = await this.monitor.front(process.pid);
    if (r === 'True') this.log(`Brought DriverDuel to the front, so ${bench.name} can open full screen.`);
    else if (r === 'False') {
      const tl = this.monitor.timeline || [];
      const now = tl.length ? tl[tl.length - 1].label : '';
      this.log(`⚠ Couldn't bring DriverDuel to the front${now ? ` (${now} stayed active)` : ''}, so ${bench.name} may not be able to open full screen.`);
    }
  }

  // A pause that Stop cuts short (the rests above, the pause before a retry).
  rest(ms) {
    if (this.cancelled) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.wakers.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      this.wakers.add(done);
    });
  }

  async runBenchmark(bench, sessionId, driver, settings, item = { set: undefined }, group = 0) {
    // This benchmark's own resolution and settings (Run test page), or exactly
    // those of an earlier result (Retest).
    const plan = runPlan(bench, item.width ? { ...settings, width: item.width, height: item.height } : settings, item.set);
    const s = { ...settings, width: plan.width, height: plan.height, opts: plan.opts };
    const name = plan.label;
    const base = { sessionId, driverVersion: driver.version, benchKey: plan.key, benchName: name };

    const neverDrew = () => this.log(`${name}: skipped, because it never started drawing. Trying it again would only fail the same way.`);
    // Couldn't open full screen because the screen was covered or still
    // switching: one more try per benchmark, after a pause, before giving up.
    let retried = false;
    const launch = async (meta, durationS) => {
      this.etaStep('begin', group);
      try {
        await this.cooldown(s, bench);
        await this.leftAlone(bench, name);
        this.checkCancelled();
        const r = await this.runOnce(bench, meta, s, durationS);
        if (!r.noDraw || !r.screenBusy || retried) return r;
        retried = true;
        const pauseS = s.screenRetryS ?? SCREEN_RETRY_S;
        this.log(`${name}: couldn't open full screen (another window was in use, or the screen was still switching). Waiting ${pauseS} s, then trying once more.`);
        await this.rest(pauseS * 1000);
        await this.leftAlone(bench, name);
        this.checkCancelled();
        return await this.runOnce(bench, meta, s, durationS);
      } finally {
        this.etaStep('end');
      }
    };
    // One warm-up per test, before the first benchmark that draws: after it
    // the GPU is warm, and on real tests every later warm-up came within 0.3%
    // of its own counted runs (only a cold GPU's first runs differ). A warm-up
    // length of 0 skips it (command-line testing only).
    if (s.warmupDurationS !== 0 && !this.warmedUp) {
      this.log(`${name}: warm-up run (not counted)`);
      const w = await launch({ ...base, runIndex: 0, isWarmup: true }, s.warmupDurationS);
      if (w.noDraw) return neverDrew();
      this.warmedUp = true;
    } else if (s.warmupDurationS !== 0) {
      this.log(`${name}: no warm-up, the graphics card is already warm from the benchmark before it`);
    }

    const good = [];
    let attempts = 0;
    let failsInARow = 0;
    const maxAttempts = s.maxRuns + 2;
    while (attempts < maxAttempts) {
      if (good.length === 2 && s.minRuns === DEFAULTS.minRuns && bench.id !== 'superposition' && !item.width && matching(good[0], good[1])) {
        this.log(`${name}: the first two runs match, so no third is needed`);
        break;
      }
      if (good.length >= s.minRuns) {
        const spread = Math.max(spreadPct(good.map((r) => r.avgFps)), spreadPct(good.map((r) => r.p1Low)));
        if (spread <= s.noisyPct || good.length >= s.maxRuns) {
          if (spread > s.noisyPct) this.log(`${name}: runs still differ by ${spread.toFixed(1)}%, marked noisy`);
          break;
        }
        this.log(`${name}: runs differ by ${spread.toFixed(1)}%, adding a run`);
      }
      attempts++;
      const r = await launch({ ...base, runIndex: good.length + 1, isWarmup: false }, s.runDurationS);
      if (r.noDraw) return neverDrew();
      if (r.valid) {
        good.push(r);
        this.countedOk++;
        this.warmedUp = true;
        failsInARow = 0;
      } else if (++failsInARow >= 2) {
        this.log(`${name}: failed twice in a row, skipping it`);
        break;
      }
    }
  }

  async runOnce(bench, base, s, durationS) {
    this.checkCancelled();
    const now = await detectDriver();
    if (!now || now.version !== base.driverVersion) {
      throw new DriverChangedError(`The driver changed from ${base.driverVersion} to ${now ? now.version : 'none'} during the test. This session's results won't count.`);
    }
    this.checkCancelled(); // Stop pressed during that check: nothing is opened

    const label = base.isWarmup ? 'warm-up' : `run ${base.runIndex}`;
    const startedAt = steady.now();
    // Filled in by driveProgram: frames, and when the measured part starts and ends.
    const ctx = { frames: new FrameLog(), clock: frameClock(), start: null, end: null, lastFrameAt: null };
    this.progress({ phase: 'run', benchName: base.benchName, runIndex: base.runIndex, isWarmup: base.isWarmup, kind: bench.kind, durationS: bench.kind === 'automatic' ? durationS : null });
    const sampler = startSampler();
    ctx.sampler = sampler;
    const ticker = setInterval(() => this.liveTick(bench, base, ctx, startedAt), 1000);
    // The busiest other program each second, for the Stutters list (shared/stutters.cjs).
    const toolPath = this.tools[bench.tool] ? this.tools[bench.tool].path : null;
    const ownPrograms = [toolPath, this.tools.presentmon && this.tools.presentmon.path, process.execPath, 'nvidia-smi'].filter(Boolean);
    const busyFrom = this.monitor && this.monitor.busy ? this.monitor.busy.length : 0;
    if (this.monitor && this.monitor.watchCpu) this.monitor.watchCpu(ownPrograms);
    let out;
    try {
      out = await this.driveProgram(bench, ctx, s, durationS);
    } catch (err) {
      if (ctx.tracer) await ctx.tracer.stop();
      throw err;
    } finally {
      clearInterval(ticker);
      if (this.monitor && this.monitor.watchCpu) this.monitor.watchCpu(null);
    }
    const telemetry = sampler.stop({ from: ctx.start || 0, to: ctx.end || Infinity });
    if (this.cancelled && ctx.tracer) await ctx.tracer.stop(); // no trace left running after Stop
    this.checkCancelled();

    const run = { ...base, startedAt, source: 'presentmon', exitCode: out.exitCode, ...telemetry, toolResult: out.ownResult ? out.ownResult.text : null };
    if (out.start) Object.assign(run, { startSignalS: out.start.signalS, startWaitS: out.start.waitS, startHow: out.start.how });
    run.method = methodOf(run);
    if (out.timing && Number.isFinite(out.timing.firstFrameS)) run.firstFrameS = out.timing.firstFrameS;
    // Before this run is saved: how long this benchmark usually takes to start.
    const usualFirstS = this.db.usualFirstFrame ? this.db.usualFirstFrame(base.benchKey) : null;
    delete run.samples;

    let error = out.error || null;
    if (this.sleptSince(startedAt)) error = 'The PC went to sleep during this run, so it doesn’t count.';
    let present = null;
    if (!error && ctx.start && ctx.end) {
      const { frameTimes, gpuBusy, gpuWait, others, hows } = ctx.frames.window(ctx.start, ctx.end);
      present = presentmon.summarizePresent(hows);
      if (present) {
        run.presentMode = presentmon.describePresent(present);
        run.runtime = present.runtime;
      }
      try {
        if (frameTimes.length < 100) throw new Error(`Only ${frameTimes.length} frames were recorded. Was the benchmark minimized?`);
        Object.assign(run, computeMetrics(frameTimes));
        run.frameTimes = frameTimes;
        Object.assign(run, this.smoothness(frameTimes, gpuBusy, gpuWait, sampler.clockSeries(ctx.start, ctx.end)));
        if (s.refreshHz > 0) run.refreshHz = s.refreshHz; // sizes stutters in screen refreshes (1.1.0)
        if (ctx.tracer) run.deep = await this.deepOfRun(ctx, run.slowFrames, frameTimes, sampler);
        if (others > frameTimes.length * 0.05) this.log(`${others} frames from another window (an overlay?) were left out.`);
      } catch (err) {
        error = err.message;
      }
    } else if (!error) {
      error = 'The measured part of the benchmark was never found.';
    }
    delete run.medianFrameMs;

    let becameCapped = null;
    if (!error) {
      const reasons = capReasons(run, s.refreshHz);
      run.capped = reasons.length > 0;
      const held = heldBackNote(run, base.benchName);
      if (held) this.log(held);
      // Other programs that had the active window during the measured part.
      const awayList = foreground.awayTime(out.foreground, out.exeName, ctx.start, ctx.end);
      const away = foreground.describeAway(awayList);
      const awayMs = awayList.reduce((t, x) => t + x.ms, 0);
      const awayHint = away ? `${away} A full-screen benchmark loses the screen while another window is active.` : '';
      const hint = run.capped ? [awayHint, presentHint(present, this.uncappedHow.get(base.benchName))].filter(Boolean).join(' ') : '';
      if (!run.capped && awayMs >= AWAY_WARN_MS) out.warnings = [...(out.warnings || []), `${awayHint} Don’t click or type anything until the test ends.`];
      else if (!run.capped && away) this.log(`${base.benchName}: ${away}`);
      // Capped now, but not earlier in this test: something changed part-way
      // (another window became active, the monitor went off, V-Sync came on).
      // Nothing from here on would compare, so stop instead of carrying on.
      if (run.capped && this.uncappedSeen) {
        const when = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        error = `FPS became capped (${reasons.join(', ')}) after earlier runs in this test weren't. This run doesn't count.`;
        becameCapped = `FPS became capped at ${when} (${reasons.join(', ')}), part-way through the test, so it stopped there. Runs before that still count. Another window becoming active (a click on the other monitor, or a program taking focus), the monitor turning off, or V-Sync or a frame limiter coming on all do this. Don’t click or type anything until the test ends, then test again.${hint ? ` ${hint}` : ''}`;
      }
      const warnings = [capWarning(run, s.refreshHz, hint), ...(out.warnings || []), this.otherGpuUse(out.gpuBefore, out.gpuAfter, out.exeName, 'run')];
      // Unigine counts frames the same way PresentMon does, so a big gap means
      // the wrong window was recorded.
      if (bench.kind === 'self-timed' && out.ownResult && out.ownResult.avgFps > 0) {
        const gap = Math.abs(run.avgFps - out.ownResult.avgFps) / out.ownResult.avgFps * 100;
        if (gap > 10) warnings.push(`PresentMon measured ${run.avgFps.toFixed(1)} FPS but ${bench.name} reported ${out.ownResult.avgFps.toFixed(1)} (${gap.toFixed(0)}% apart).`);
      }
      if (bench.settingsCheck && out.ownResult && out.ownResult.raw) {
        const off = bench.settingsCheck(out.ownResult.raw, s.opts);
        if (off) warnings.push(off);
      }
      run.warning = warnings.filter(Boolean).join(' ') || null;
    }

    // Anything the driver or Windows logged during the run.
    let events = [];
    const eventsFrom = steady.now();
    // Windows Update and Defender scans, read alongside (from a while before
    // the run: a scan that started earlier may still be going).
    const activity = this.readActivity(startedAt - ACTIVITY_LOOKBACK_MS, eventsFrom + 2000).catch(() => []);
    try {
      events = await this.events(startedAt, steady.now() + 2000, [out.exeName]);
    } catch (err) {
      this.log(`Couldn't read the Event Log: ${err.message}`);
    }
    if (!error && ctx.start && ctx.end) {
      const gpuUsers = out.gpuBefore && out.gpuAfter
        ? foreground.gpuUse(out.gpuBefore, out.gpuAfter, { exeName: out.exeName, selfNames: [process.execPath], minMs: Math.max(1000, 0.02 * (out.gpuAfter.at - out.gpuBefore.at)) })
        : [];
      run.clues = runClues({
        start: ctx.start, end: ctx.end, exeName: out.exeName, selfNames: ownPrograms,
        timeline: out.foreground || [], busy: this.monitor && this.monitor.busy ? this.monitor.busy.slice(busyFrom) : [],
        events, activity: await activity, gpuUsers, words: KIND_LABELS,
      });
    }
    if (out.timing) Object.assign(out.timing, { eventLogS: (steady.now() - eventsFrom) / 1000, eventWaitS: 2 });
    if (out.hang) events.push(out.hang);
    const failEvent = events.find((e) => e.severity === 'fail');
    if (failEvent && !error) error = `${KIND_LABELS[failEvent.kind]} during this run. It doesn't count, and the driver is marked as failing stability.`;

    if (ctx.tracer) { await ctx.tracer.stop(); ctx.tracer = null; } // no trace left running, whatever happened
    run.valid = !error;
    run.error = error;
    if (run.valid && !run.capped) {
      this.uncappedSeen = true;
      if (run.presentMode) this.uncappedHow.set(base.benchName, run.presentMode);
    }
    run.id = this.db.insertRun(run);
    if (events.length) this.db.insertStabilityEvents(events.map((e) => ({ ...e, sessionId: base.sessionId, driverVersion: base.driverVersion, perfRunId: run.id })));
    for (const e of events) this.logEvent(e);

    if (error) this.log(`${base.benchName} ${label}: failed: ${error}`);
    else this.log(`${base.benchName} ${label}: avg ${run.avgFps.toFixed(1)} · 1% low ${run.p1Low.toFixed(1)} · 0.1% low ${run.p01Low.toFixed(1)} FPS`);
    if (run.toolResult) this.log(run.toolResult);
    if (out.start && !error) this.log(`${base.benchName} ${label}: ${out.start.text}.`);
    const vramGb = Number(s.opts && s.opts.vram) || 0;
    const slow = slowTiming(out.timing, { usualS: usualFirstS, limitS: SLOW.firstFrameS + vramGb });
    if (slow) this.log(`${base.benchName} ${label} ${slow}`);
    if (run.presentMode && this.loggedHow.get(base.benchName) !== run.presentMode) {
      this.loggedHow.set(base.benchName, run.presentMode);
      this.log(`${base.benchName}: frames reached the screen as ${run.presentMode}`);
    }
    if (run.warning) this.log(`⚠ ${run.warning}`);
    const { frameTimes: _ft, slowFrames: _slow, clues: _clues, ...summary } = run;
    this.emit('run', summary);
    if (becameCapped) throw new CappedError(becameCapped);
    run.noDraw = !!out.noDraw;
    run.screenBusy = !!out.screenBusy;
    return run;
  }

  // Live FPS, once a second, for the Run test page.
  liveTick(bench, base, ctx, startedAt) {
    const t = steady.now();
    const recording = !!(ctx.start && t >= ctx.start && !ctx.end);
    const stats = ctx.start && t >= ctx.start ? ctx.frames.liveStats(ctx.start, ctx.end || t) : null;
    this.progress({
      phase: 'live', benchName: base.benchName, runIndex: base.runIndex, isWarmup: base.isWarmup,
      elapsedS: Math.round((t - startedAt) / 1000), fps: ctx.frames.count ? ctx.frames.fpsAt(t) : null,
      recording, stats, done: !!ctx.end,
    });
  }

  // FurMark (fixed length) and the Unigine benchmarks (their own sequence).
  async driveProgram(bench, ctx, s, durationS) {
    const toolPath = this.tools[bench.tool].path;
    const exeName = path.basename(toolPath);
    // FurMark runs a little longer than the set length, so the whole set length
    // can be counted from the detected start.
    const runS = durationS + (bench.headroomS || 0);
    const args = bench.buildArgs({ width: s.width, height: s.height, durationS: runS, opts: s.opts, engineConfig: this.engineConfigFor(bench, toolPath) });
    const spawnedAt = steady.now();
    const child = spawn(toolPath, args, { cwd: path.dirname(toolPath), windowsHide: false });
    this.children.add(child);
    let stdout = '';
    let markStart = null;
    let markEnd = null;
    child.stdout.on('data', (d) => {
      stdout += d;
      if (bench.kind !== 'self-timed') { stdout = ''; return; }
      if (!markStart && bench.startMarker.test(stdout)) markStart = steady.now();
      if (markStart && !markEnd && bench.endMarker.test(stdout)) markEnd = steady.now();
    });
    child.stderr.on('data', () => {});

    const limitS = bench.kind === 'self-timed' ? bench.maxRunS + 120 : runS + 45;
    let exitedAt = null;
    const exited = new Promise((resolve) => {
      const timer = setTimeout(() => { killTree(child.pid); resolve({ code: null, timedOut: true }); }, limitS * 1000);
      child.on('error', (err) => { clearTimeout(timer); exitedAt = steady.now(); resolve({ code: -1, error: err }); });
      child.on('exit', (code) => { clearTimeout(timer); exitedAt = steady.now(); resolve({ code }); });
    });
    // Deep tracing (1.1.0): the lighter set, and only when it's turned on for tests.
    if (this.deepTests && this.deepTests() && this.makeTracer) {
      ctx.tracer = this.makeTracer({ flags: TRACE_FLAGS[this.deepFlags || 'light'] });
      ctx.tracer.target(child.pid);
      ctx.pid = child.pid;
      if (this.monitor && this.monitor.skipPid) this.monitor.skipPid(ctx.tracer.pid);
    }
    const rec = this.startStream({
      pid: child.pid, session: 'DriverDuelRun',
      // Frames go in at the time they were shown, not when PresentMon handed
      // them over (it does that in batches); lastFrameAt is when one last came.
      onFrame: (ft, sc, how, shownMs, newestMs, gpuBusy, gpuWait) => { const now = steady.now(); ctx.frames.push(ctx.clock(shownMs, now, newestMs), ft, sc, how, gpuBusy, gpuWait, NaN, shownMs); ctx.lastFrameAt = now; },
    });
    this.monitor.focus(exeName, (r) => this.logFocus(bench.name, r));
    // Other programs' GPU time: counted from the first frame (after loading)
    // to the close, read only at those two moments.
    let gpuBefore = null;

    // Mark the measured part as it happens, so the live view knows, and catch hangs.
    let hang = null;
    let noDraw = false;
    let startFailed = null; // its log said it couldn't open the screen
    let logCheckedAt = spawnedAt;
    let liveSignal = null; // Heaven: when its log said the scene loaded
    const noDrawS = (s.noDrawS || NO_DRAW_S) + (bench.loadS || 0);
    const stall = { restartedAt: null, droppedS: 0 };
    const watch = setInterval(() => {
      const t = steady.now();
      if (!gpuBefore && ctx.frames.count && t - ctx.frames.t[0] >= (bench.loadS || 0) * 1000) gpuBefore = this.monitor.gpuSnapshot(false);
      // Before the first frame, its log every 2 s: a failed start shows there in seconds.
      if (!ctx.frames.count && !exitedAt && !noDraw && bench.startFail && t - logCheckedAt >= 2000) {
        logCheckedAt = t;
        startFailed = programStartFailed(bench, toolPath, spawnedAt);
        if (startFailed) {
          noDraw = true;
          this.log(`✕ ${bench.name} couldn't open the screen (its log says so). Stopping it.`);
          killTree(child.pid);
        }
      }
      if (!ctx.frames.count && !exitedAt && !noDraw && t - spawnedAt > noDrawS * 1000) {
        noDraw = true;
        this.log(`✕ ${bench.name} hasn't drawn anything in ${noDrawS} s. Stopping it.`);
        killTree(child.pid);
      }
      // The counted part starts when the benchmark's own signal and steady frames
      // agree. For Heaven this is only for the live view (from its log); the
      // real start is worked out at the end.
      if (bench.liveStartLine && !liveSignal && ctx.frames.count && t - logCheckedAt >= 2000) {
        logCheckedAt = t;
        liveSignal = programLogLineAt(bench, toolPath, spawnedAt, bench.liveStartLine);
      }
      const signal = bench.kind === 'automatic' ? (ctx.frames.count ? ctx.frames.t[0] : null) : bench.markersAtExit ? liveSignal : markStart;
      if (!ctx.start && signal) {
        ctx.detect = detectStart(ctx.frames, signal, { now: t, resumeFrom: ctx.detect && ctx.detect.resumeFrom, maxWaitS: bench.startWaitS });
        if (!ctx.detect.pending) {
          ctx.start = ctx.detect.startAt;
          if (bench.kind === 'automatic') ctx.plannedEnd = ctx.start + durationS * 1000;
        }
      }
      const measuring = ctx.start && t >= ctx.start && !markEnd && !exitedAt;
      if (measuring && !hang && ctx.lastFrameAt) {
        const verdict = this.checkStall(rec, ctx.sampler, ctx.lastFrameAt, t, stall);
        if (verdict === 'hang') {
          hang = { kind: 'hang', severity: 'fail', at: t, source: 'PresentMon', eventId: 0, message: `No new frames for ${Math.round((t - ctx.lastFrameAt) / 1000)} s ${stall.why}` };
          this.log(`✕ Hang: no new frames for ${Math.round((t - ctx.lastFrameAt) / 1000)} seconds ${stall.why}. Stopping ${bench.name}.`);
          killTree(child.pid);
        }
      }
    }, 500);

    const exit = await exited;
    this.lastClosedAt = exitedAt || steady.now();
    clearInterval(watch);
    const gpuAfter = gpuBefore ? this.monitor.gpuSnapshot(true) : null;
    const pmDone = await rec.stop(PM_GRACE_MS);
    // Where the time between runs goes (the run log shows it).
    const timing = {
      firstFrameS: ctx.frames.count ? (ctx.frames.t[0] - spawnedAt) / 1000 : null,
      recordingStopS: (steady.now() - this.lastClosedAt) / 1000,
    };
    this.children.delete(child);

    let error = null;
    if (exit.error) error = `Could not start ${bench.name}: ${exit.error.message}`;
    else if (hang) error = 'The benchmark stopped drawing frames (hang).';
    else if (noDraw) {
      const why = programLogReason(bench, toolPath, spawnedAt);
      const after = startFailed ? Math.max(1, Math.round((this.lastClosedAt - spawnedAt) / 1000)) : noDrawS;
      // Which program had the active window when it tried (not the benchmark itself).
      const tl = this.monitor.timeline || [];
      const active = tl.length ? tl[tl.length - 1] : null;
      const other = active && foreground.exeBase(active.proc) !== foreground.exeBase(exeName) && active.label ? ` ${active.label} was the active window.` : '';
      error = `${bench.name} never started drawing, so it was stopped after ${after} s. Usually the screen was off or locked, or another window was being used, so it couldn't open full screen.${other} Keep the monitor on and don't use the PC until the test ends.${why ? ` Its log says: “${why}”` : ''}`;
    }
    else if (exit.timedOut) error = `${bench.name} didn't close on its own and was stopped.`;
    else if (!(bench.okExitCodes || [0]).includes(exit.code)) error = `${bench.name} closed with error code ${exit.code}.`;
    else if (ctx.frames.count === 0) error = (pmDone && pmDone.error) || 'PresentMon saw no frames. Is the app running as administrator?';

    // The start again over all the frames (live it could only see so far).
    let signalAt = null;
    if (bench.kind === 'automatic' && ctx.frames.count) signalAt = ctx.frames.t[0];
    if (bench.kind === 'automatic' && signalAt && !error) {
      ctx.detect = detectStart(ctx.frames, signalAt, { maxWaitS: bench.startWaitS });
      ctx.start = ctx.detect.startAt;
      ctx.plannedEnd = ctx.start + durationS * 1000;
      ctx.end = Math.min(ctx.plannedEnd, (exitedAt || steady.now()) - 1000);
      const shortS = (ctx.plannedEnd - ctx.end) / 1000;
      if (shortS >= 1) this.log(`${bench.name}: the counted part ended ${shortS.toFixed(0)} s short of the set length, because it took long to steady.`);
    }
    if (bench.kind === 'self-timed' && !error) {
      if (!bench.startMarker.test(stdout)) error = `${bench.name} closed without starting its benchmark.`;
      else if (!bench.endMarker.test(stdout)) error = `${bench.name} closed before its benchmark finished.`;
      else if (bench.markersAtExit) {
        // Heaven quits right after its run: the run is the last N seconds of frames.
        const ownS = bench.ownDurationS(stdout);
        if (!ownS) error = `${bench.name} didn't say how long its run was.`;
        else {
          ctx.end = ctx.frames.lastAt - 300;
          signalAt = ctx.end - ownS * 1000;
        }
      } else {
        ctx.end = markEnd;
        signalAt = markStart;
      }
      if (signalAt) {
        ctx.detect = detectStart(ctx.frames, signalAt, { maxWaitS: bench.startWaitS });
        ctx.start = ctx.detect.startAt;
      }
    }
    // Launch → signal → steady, for the run log and the saved run.
    const start = ctx.detect && Number.isFinite(ctx.detect.startAt) && signalAt
      ? { signalS: (signalAt - spawnedAt) / 1000, waitS: ctx.detect.waitS, how: ctx.detect.how, text: describeStart(ctx.detect) }
      : null;
    // Heaven's and Superposition's scenes change, so a run with a piece missing
    // is a different run (and its start is worked out back from its end).
    if (!error && stall.droppedS && bench.kind === 'self-timed') {
      error = `Frame recording dropped out for about ${Math.round(stall.droppedS)} s, so part of this run is missing. It doesn’t count.`;
    }
    const warnings = [];
    if (stall.droppedS) warnings.push(`Frame recording dropped out for about ${Math.round(stall.droppedS)} s while the benchmark kept running, so this run measured a little less.`);
    const ownResult = bench.ownResult ? bench.ownResult(stdout) : null;
    return { exitCode: exit.code, error, exeName, ownResult, hang, warnings, noDraw, screenBusy: !!(startFailed && startFailed.screenBusy), foreground: this.monitor.timeline, gpuBefore: await gpuBefore, gpuAfter: await gpuAfter, timing, start };
  }

  // Other programs that used the GPU between two snapshots, in words (or null).
  // Small amounts don't count: under a second, or under 2% of the time.
  otherGpuUse(before, after, exeName, what) {
    if (!before || !after) return null;
    const list = foreground.gpuUse(before, after, { exeName, selfNames: [process.execPath], minMs: Math.max(1000, 0.02 * (after.at - before.at)) });
    return foreground.describeGpu(list, what);
  }

  // The benchmark's window was brought to the front when it opened (or couldn't be).
  // Smoothness of one run (shared/smoothness.cjs): saved with the run, and its
  // slow frames get their labels later, across the test's runs. Never stops a run.
  // Deep tracing's verdict on a run's slow frames (shared/deep.cjs), or why there's none.
  async deepOfRun(ctx, slow, frameTimes, sampler) {
    try {
      const s = await ctx.tracer.started;
      if (!s || !s.ok) return { ok: false, error: (s && s.error) || 'Deep tracing didn’t start.' };
      const dump = await ctx.tracer.dump();
      if (!dump) return { ok: false, error: 'Deep tracing stopped early.' };
      const first = ctx.frames.indexAt ? ctx.frames.indexAt(ctx.start) : 0;
      // Timed with the frame clock's final guess (see watch.cjs traceZero).
      const off = ctx.clock.offset();
      const shown = ctx.frames.shown[first];
      const zeroAt = (off != null && Number.isFinite(shown) ? shown + off : (ctx.frames.t[first] ?? ctx.start)) - frameTimes[0];
      return deepForRun(dump, { slow: slow || [], zeroAt, gamePid: ctx.pid, vramAt: (at) => sampler.vramAt(at), flags: this.deepFlags || 'light' });
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  smoothness(frameTimes, gpuBusy, gpuWait, clockSamples) {
    try {
      const a = analyzeRun(frameTimes, { gpuBusy, gpuWait, clockSamples });
      return a ? { steadyPct: a.steadyPct, slowFrames: a.slow, smoothGpu: a.hasGpu, pacing: a.pacing, detectV: DETECT_VERSION } : {};
    } catch (err) {
      this.log(`Couldn’t check how smooth this run was: ${err.message}`);
      return {};
    }
  }

  logFocus(name, result) {
    if (result === 'True') this.log(`Brought ${name} to the front.`);
    else if (result === 'False') {
      const tl = this.monitor ? this.monitor.timeline : [];
      const now = tl.length ? tl[tl.length - 1].label : '';
      this.log(`⚠ Couldn't bring ${name} to the front${now ? `; ${now} stayed active` : ''}.`);
    }
  }

  // Heaven rewrites its settings file when it quits. Give it a fresh copy in
  // the app's folder each run, so its install folder is never changed and the
  // settings never drift. Heaven only takes paths relative to its bin folder.
  engineConfigFor(bench, toolPath) {
    if (bench.id !== 'heaven' || !this.workDir) return null;
    try {
      const dir = path.join(this.workDir, 'heaven');
      fs.mkdirSync(dir, { recursive: true });
      const cfg = path.join(dir, 'heaven_4.0.cfg');
      fs.copyFileSync(path.join(__dirname, '..', 'resources', 'heaven_4.0.cfg'), cfg);
      const rel = path.relative(path.dirname(toolPath), cfg);
      // Another drive: Heaven can't reach it, so it uses its own file.
      return path.isAbsolute(rel) ? null : rel.replace(/\\/g, '/');
    } catch {
      return null;
    }
  }

  /**
   * PresentMon frame stream that can be restarted. If its output stops while
   * the GPU is still busy, the recording dropped out (the program is still
   * drawing): restart it instead of calling it a hang.
   */
  startStream(opts) {
    const self = this;
    const rec = {
      pm: null,
      start() {
        rec.pm = presentmon.stream({ ...opts, presentmon: self.tools.presentmon.path, onSpawn: (c) => self.children.add(c) });
      },
      async restart() {
        const old = rec.pm;
        await presentmon.endStream(old);
        self.children.delete(old.child);
        rec.start();
      },
      // Following a pid, PresentMon ends by itself when the program closes:
      // give it waitMs, then end it cleanly.
      async stop(waitMs) {
        const natural = await Promise.race([rec.pm.done, sleep(waitMs).then(() => null)]);
        const r = natural || await presentmon.endStream(rec.pm);
        self.children.delete(rec.pm.child);
        return r;
      },
    };
    rec.start();
    return rec;
  }

  /**
   * No new frames for HANG_SECONDS. Returns 'hang', 'restarted' or null.
   * A frozen program leaves the GPU idle; if the GPU stayed busy, PresentMon
   * lost track instead, so restart it once. Still nothing 10 s after that: hang.
   */
  checkStall(rec, sampler, lastFrameAt, now, stall) {
    if (now - lastFrameAt <= HANG_SECONDS * 1000) return null;
    const restartedSinceFrame = stall.restartedAt && stall.restartedAt > lastFrameAt;
    if (restartedSinceFrame && now - stall.restartedAt <= HANG_SECONDS * 1000) return null;
    const load = sampler ? sampler.loadBetween(lastFrameAt + 1000, now) : null;
    if (!restartedSinceFrame && load !== null && load >= 50) {
      this.log(`No frames seen for ${Math.round((now - lastFrameAt) / 1000)} s but the GPU is still ${Math.round(load)}% busy: frame recording dropped out. Restarting it.`);
      rec.restart();
      stall.restartedAt = now;
      stall.droppedS += (now - lastFrameAt) / 1000;
      return 'restarted';
    }
    stall.why = restartedSinceFrame ? 'even after restarting the frame recording' : (load === null ? 'and GPU load couldn\'t be read' : 'and the GPU went idle');
    return 'hang';
  }

  logEvent(e) {
    const mark = { fail: '✕', warn: '⚠', info: 'ℹ' }[e.severity] || '•';
    this.log(`${mark} ${KIND_LABELS[e.kind] || e.kind}${e.message ? `: ${e.message}` : ''}`);
  }

  // Wait a moment so Windows finishes writing events, then read them.
  async events(fromMs, toMs, exeNames) {
    const wait = toMs - steady.now();
    if (wait > 0) await sleep(wait);
    return this.readEvents(fromMs - 1000, toMs, exeNames, await this.gpuPath);
  }

  // --- Stability -------------------------------------------------------------

  async runStability(sessionId, driver, s, legS) {
    const legs = stressLegs(s).map(getBenchmark);
    this.log(`Stability test: ${legs.length} × ${fmtDuration(legS)}`);
    let worst = 'pass';
    const order = ['pass', 'warn', 'cancelled', 'error', 'fail'];
    for (let i = 0; i < legs.length; i++) {
      // Rest first, also after the last benchmark (a full-screen leg rests longer).
      this.etaStep('begin', 'stress');
      let result;
      try {
        await this.cooldown(s, legs[i]);
        await this.leftAlone(legs[i], `Stress ${i + 1}/${legs.length}: ${legs[i].name}`);
        this.checkCancelled();
        result = await this.runStressLeg(legs[i], { sessionId, driver, s, legS, index: i + 1, count: legs.length });
      } finally {
        this.etaStep('end');
      }
      if (order.indexOf(result) > order.indexOf(worst)) worst = result;
      if (result === 'cancelled') throw new CancelledError('Stopped');
      if (result === 'fail') {
        this.log('Stability test failed, skipping the rest of it.');
        break;
      }
    }
    this.etaStep('drop', 'stress');
    this.log(`Stability result: ${worst}`);
    return worst;
  }

  async runStressLeg(bench, { sessionId, driver, s: settings, legS, index, count }) {
    const plan = runPlan(bench, settings);
    const s = { ...settings, width: plan.width, height: plan.height, opts: plan.opts };
    const now = await detectDriver();
    if (!now || now.version !== driver.version) {
      throw new DriverChangedError(`The driver changed from ${driver.version} to ${now ? now.version : 'none'} during the test. This session's results won't count.`);
    }
    this.checkCancelled();
    const name = plan.label;
    const toolPath = this.tools[bench.tool].path;
    const startedAt = steady.now();
    const legId = this.db.startStabilityLeg({
      sessionId, driverVersion: driver.version, benchKey: plan.key, benchName: name,
      preset: s.stabilityPreset || 'custom', plannedS: legS, startedAt,
    });
    this.log(`Stress ${index}/${count}: ${name} for ${fmtDuration(legS)}`);

    const local = []; // events seen by the app itself (hang, long frames, early exit)
    let frames = 0;
    let hitches = 0;
    const hows = new Map();
    // How frames reached the screen once loading was over: logged a few
    // seconds in, at the start of the leg, and again at the end only if it
    // changed (it used to be logged only at the end, after 30 min).
    const settledHows = new Map();
    let settledAt = null;
    let shownHow = null;
    let lastFrameAt = null;
    let firstFrameAt = null;
    let hang = false;
    let setupError = null;
    // Frames per second of the leg, counted by the frames' own timing.
    // PresentMon reports frames in bursts, so counting by arrival drew a
    // second with none next to one with twice as many. Seconds the recording
    // missed (it dropped out) stay empty, shown as gaps; seconds a slow frame
    // spanned count as 0.
    const perSecond = [];
    const clock = { ms: null };
    const countFrame = (t, ft) => {
      const wall = t - startedAt;
      if (clock.ms === null) clock.ms = wall - ft;
      const before = clock.ms;
      clock.ms += ft;
      // Far behind the real time: frames were missed. Pick up from now.
      if (wall - clock.ms > 1500) clock.ms = wall;
      else for (let k = Math.max(0, Math.floor(before / 1000) + 1); k < Math.floor(clock.ms / 1000); k++) perSecond[k] = perSecond[k] || 0;
      const sec = Math.max(0, Math.floor(clock.ms / 1000));
      perSecond[sec] = (perSecond[sec] || 0) + 1;
    };

    const args = bench.stressArgs
      ? bench.stressArgs({ width: s.width, height: s.height, opts: s.opts, engineConfig: this.engineConfigFor(bench, toolPath) })
      : bench.buildArgs({ width: s.width, height: s.height, durationS: legS, opts: s.opts });
    const child = spawn(toolPath, args, { cwd: path.dirname(toolPath), windowsHide: false });
    this.children.add(child);
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});
    let exitedAt = null;
    // A looping program (Heaven) never stops by itself: close it when the time is up.
    const plannedStop = bench.stressArgs ? setTimeout(() => killTree(child.pid), legS * 1000) : null;
    const exited = new Promise((resolve) => {
      const timer = setTimeout(() => { killTree(child.pid); resolve({ code: null, timedOut: true }); }, (legS + 60) * 1000);
      child.on('error', (err) => { clearTimeout(timer); exitedAt = steady.now(); resolve({ code: -1, error: err }); });
      child.on('exit', (code) => { clearTimeout(timer); exitedAt = steady.now(); resolve({ code }); });
    });

    const sampler = startSampler();
    const stall = { restartedAt: null, droppedS: 0 };
    const rec = this.startStream({
      pid: child.pid,
      onFrame: (ft, _sc, how) => {
        const t = steady.now();
        lastFrameAt = t;
        if (firstFrameAt === null) firstFrameAt = t;
        if (how) hows.set(how, (hows.get(how) || 0) + 1);
        frames++;
        countFrame(t, ft);
        // Loading (Heaven builds its world for several seconds, FurMark fills
        // video memory before its first frame) isn't a hitch.
        const settled = t - startedAt > (bench.loadS || 0) * 1000 && t - firstFrameAt > s.settleS * 1000;
        if (settled) {
          if (settledAt === null) settledAt = t;
          if (how) settledHows.set(how, (settledHows.get(how) || 0) + 1);
        }
        if (ft > HITCH_MS && settled) {
          hitches++;
          // One event per long frame is plenty; cap so a bad run can't flood the log.
          if (hitches <= 20) local.push({ kind: 'hitch', severity: 'warn', at: t, source: 'PresentMon', eventId: 0, message: `${Math.round(ft)} ms frame` });
        }
      },
    });
    this.monitor.focus(path.basename(toolPath), (r) => this.logFocus(bench.name, r));
    // Other programs' GPU time over the leg, after loading (see driveProgram).
    let gpuBefore = null;
    const gpuTimer = setTimeout(() => { gpuBefore = this.monitor.gpuSnapshot(false); }, Math.max(s.settleS, bench.loadS || 0) * 1000);

    // Test hook (command-line only): freeze the program to check hang detection.
    if (s.debugFreezeAfterS) {
      setTimeout(() => {
        if (exitedAt) return;
        this.log(`Test: freezing ${bench.name} to check hang detection`);
        powershell(`Add-Type -Name P -Namespace W -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);'; $p = Get-Process -Id ${Number(child.pid)}; [W.P]::NtSuspendProcess($p.Handle) | Out-Null`);
      }, s.debugFreezeAfterS * 1000);
    }

    const watchdog = setInterval(() => {
      const t = steady.now();
      const elapsed = (t - startedAt) / 1000;
      if (exitedAt || this.cancelled) return;
      if (shownHow === null && settledAt !== null && t - settledAt >= 3000) {
        shownHow = presentmon.describePresent(presentmon.summarizePresent(settledHows)) || '';
        if (shownHow) this.log(`Stress ${index}/${count}: frames reach the screen as ${shownHow}`);
      }
      if (lastFrameAt === null && elapsed > 45) {
        const why = programLogReason(bench, toolPath, startedAt);
        setupError = why
          ? `${bench.name} never started drawing. Usually the screen was off, locked or covered by another window, so it couldn't open full screen. Its log says: “${why}”`
          : 'No frames were seen. PresentMon may not be able to see this program.';
        killTree(child.pid);
      } else if (lastFrameAt !== null && !hang && this.checkStall(rec, sampler, lastFrameAt, t, stall) === 'hang') {
        hang = true;
        local.push({ kind: 'hang', severity: 'fail', at: t, source: 'PresentMon', eventId: 0, message: `No new frames for ${Math.round((t - lastFrameAt) / 1000)} s ${stall.why}` });
        this.log(`✕ Hang: no new frames for ${Math.round((t - lastFrameAt) / 1000)} seconds ${stall.why}. Stopping this leg.`);
        killTree(child.pid);
      }
      if (Math.floor(elapsed) % 2 === 0) {
        const last = sampler.latest();
        // The last whole second of frames seen so far.
        const sec = clock.ms === null ? -1 : Math.floor(clock.ms / 1000) - 1;
        this.progress({
          phase: 'stress', benchName: name, index, count, elapsedS: Math.round(elapsed), durationS: legS,
          fps: sec >= 0 ? perSecond[sec] ?? null : null, temp: last ? last.temp : null, clock: last ? last.clock : null,
          power: last ? last.power : null, hitches, problems: local.filter((e) => e.severity === 'fail').length,
        });
      }
    }, 1000);

    const exit = await exited;
    clearInterval(watchdog);
    clearTimeout(gpuTimer);
    const gpuAfter = gpuBefore ? this.monitor.gpuSnapshot(true) : null;
    if (plannedStop) clearTimeout(plannedStop);
    const telemetry = sampler.stop();
    this.lastClosedAt = exitedAt || steady.now();
    const pmDone = (await rec.stop(PM_GRACE_MS)) || { code: null };
    const legTiming = { firstFrameS: firstFrameAt ? (firstFrameAt - startedAt) / 1000 : null, recordingStopS: (steady.now() - this.lastClosedAt) / 1000 };
    this.children.delete(child);
    // At the end only if it wasn't logged at the start (a short leg), or it changed since.
    const how = presentmon.describePresent(presentmon.summarizePresent(settledHows.size ? settledHows : hows));
    if (how && !shownHow) this.log(`Stress ${index}/${count}: frames reached the screen as ${how}`);
    else if (how && how !== shownHow) this.log(`Stress ${index}/${count}: over the whole leg, frames reached the screen as ${how} (at the start: ${shownHow})`);
    const otherGpu = this.otherGpuUse(await gpuBefore, await gpuAfter, path.basename(toolPath), 'leg');
    if (otherGpu) this.log(`⚠ Stress ${index}/${count}: ${otherGpu}`);
    const awayList = foreground.awayTime(this.monitor.timeline, path.basename(toolPath), startedAt + Math.max(s.settleS, bench.loadS || 0) * 1000, exitedAt || steady.now());
    const away = foreground.describeAway(awayList);
    const awayMs = awayList.reduce((t, x) => t + x.ms, 0);
    if (away) this.log(`${awayMs >= AWAY_WARN_MS ? '⚠ ' : ''}Stress ${index}/${count}: ${away.replace('of this run', 'of this leg')}`);
    if (stall.droppedS) this.log(`Frame recording dropped out for about ${Math.round(stall.droppedS)} s during this leg (the program kept running).`);

    const endedAt = exitedAt || steady.now();
    const ranS = (endedAt - startedAt) / 1000;
    const cancelled = this.cancelled;
    if (!cancelled && !hang && !setupError) {
      if (exit.error) setupError = `Could not start ${bench.name}: ${exit.error.message}`;
      else if (exit.timedOut) setupError = `${bench.name} didn't close on its own and was stopped.`;
      else if (lastFrameAt === null) setupError = pmDone.error || 'No frames were seen.';
      else if (ranS < legS - 5) {
        local.push({ kind: 'exit-early', severity: 'fail', at: endedAt, source: 'app', eventId: 0, message: `Closed after ${fmtDuration(ranS)} of ${fmtDuration(legS)} (exit code ${exit.code})` });
      }
    }

    let logged = null;
    const eventsFrom = steady.now();
    for (let tries = 0; !logged && tries < 2; tries++) {
      try {
        logged = await this.events(startedAt, endedAt + 3000, [path.basename(toolPath)]);
      } catch (err) {
        this.log(`Couldn't read the Event Log: ${err.message}`);
      }
    }
    const unread = !logged;
    logged ||= [];
    Object.assign(legTiming, { eventLogS: (steady.now() - eventsFrom) / 1000, eventWaitS: 3 });
    let events = [...local, ...logged].sort((a, b) => a.at - b.at);
    // Asleep, frames stop and the leg ends early: not the driver's doing.
    if (this.sleptSince(startedAt)) {
      setupError = 'The PC went to sleep during this leg, so it doesn’t count.';
      events = events.filter((e) => e.source !== 'app');
    }
    let result = legResult(events, { cancelled, error: setupError });
    // Driver resets and errors show in the Event Log: unread, it can't be a clean pass.
    if (unread && result === 'pass') result = 'warn';
    // Empty slots are seconds without a recording (before the first frame, or a dropout): null.
    const series = Array.from(perSecond.slice(0, Math.ceil(ranS)), (v) => (v === undefined ? null : v));
    this.db.endStabilityLeg(legId, {
      endedAt, ranS, result, note: setupError || (cancelled ? 'Stopped by you' : unread ? 'Windows’ Event Log couldn’t be read, so driver errors may have been missed' : null), frames, hitches, hangs: hang ? 1 : 0,
      avgFps: frames && ranS ? frames / ranS : null, minSecondFps: worstSecond(series, bench.loadS || 0, s.settleS),
      tempMax: telemetry && telemetry.tempMax, clockAvg: telemetry && telemetry.gpuClockAvg, powerAvg: telemetry && telemetry.powerAvg,
      throttle: telemetry && telemetry.throttle, fpsSeries: series, seriesExact: true,
    });
    if (events.length) this.db.insertStabilityEvents(events.map((e) => ({ ...e, sessionId, driverVersion: driver.version, legId })));
    for (const e of logged) this.logEvent(e);
    if (setupError) this.log(`Stress ${index}/${count} couldn't finish: ${setupError}`);
    const infos = events.filter((e) => e.severity === 'info').length;
    this.log(`Stress ${index}/${count}: ${result} · ran ${fmtDuration(ranS)} · ${hitches} long frame${hitches === 1 ? '' : 's'} · ${events.filter((e) => e.severity === 'fail').length} problem(s)${infos ? ` · ${infos} not counted (other devices)` : ''}`);
    const slow = slowTiming(legTiming, { limitS: SLOW.firstFrameS + (Number(s.opts && s.opts.vram) || 0) });
    if (slow) this.log(`Stress ${index}/${count} ${slow}`);
    this.emit('stability', { legId, result, driverVersion: driver.version });
    return result;
  }
}

function fmtDuration(s) {
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return m ? `${m} min${sec ? ` ${sec} s` : ''}` : `${sec} s`;
}

// Seconds per stress leg: a preset, or stabilityLegS for a custom length.
function stressLegSeconds(s) {
  if (s.stabilityLegS) return Number(s.stabilityLegS);
  const p = PRESETS[s.stabilityPreset];
  return p ? p.legMinutes * 60 : 0;
}

module.exports = { Runner, DEFAULTS, slowTiming, endLine, capWarning, capReasons, heldBackNote, framesAtFloor, presentHint, programLogReason, programLogLines, programStartFailed, SCREEN_RETRY_S, QUIET_S, QUIET_MAX_S, stressLegSeconds, stressLegs, STRESS_LEGS, NO_DRAW_S };
