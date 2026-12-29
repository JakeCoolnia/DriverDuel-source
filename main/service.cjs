'use strict';

// Everything the window (or the command-line mode) can ask for.

const fs = require('node:fs');
const path = require('node:path');
const { ResultsDb } = require('./db.cjs');
const { locateAll, TOOL_DOWNLOADS } = require('./tools.cjs');
const { detectDriver, scanFolder } = require('./driver.cjs');
const { isElevated } = require('./proc.cjs');
const { Runner, DEFAULTS } = require('./runner.cjs');
const { BENCHMARKS, estimateMinutes, warmupMinutes, getBenchmark, runPlan, settingsSummary, normalizeBenchSettings, benchSets, testItems, keyToItem, MAX_SETS } = require('./benchmarks.cjs');
const { buildLeaderboard, unsureBenches, firstTestedVersion, normalizeWeights, DEFAULT_WEIGHTS, WEIGHT_KEYS } = require('../shared/scoring.cjs');
const { fpsOverTime, representativeRun } = require('../shared/frametimes.cjs');
const { methodCheck, methodNote, METHOD_MARKS, RETEST_AFTER } = require('../shared/method.cjs');
const { parseChangelog, whatsNew } = require('../shared/whatsnew.cjs');
const { findStalls, compareStalls, stallHits, stallNote } = require('../shared/stalls.cjs');
const { analyzeRun, labelRuns, describeSlow, median, DETECT_VERSION } = require('../shared/smoothness.cjs');
const { Watcher, PAUSE_MS } = require('./watch.cjs');
const { startTracer } = require('./tracer.cjs');
const { deepAt } = require('../shared/deep.cjs');
// A chart mark (and the causes table) says what the Stutters list says: a
// likely cause from deep tracing replaces a timing-only label.
const WEAK_LABELS = new Set(['unknown', 'game', 'gpu']);
function deepMark(f, atS, deep) {
  const c = deepAt(deep, atS);
  const top = c && c[0];
  if (top && top.confidence === 'likely' && WEAK_LABELS.has(f.label)) {
    f.label = 'deep';
    f.cause = top.cause;
    f.detail = `deep trace: ${top.evidence}`;
  }
  return f;
}
// Deep tracing in DriverDuel's own benchmark tests (the light set): on, as
// its cost couldn't be seen in the scores (FurMark GL on the user's PC,
// 2026-12-21, 9 runs each way: average −0.02%, 1% low +0.04%, 0.1% low
// −0.44%, all inside the runs' own spread).
const DEEP_IN_TESTS = true;
const { stutterList } = require('../shared/stutters.cjs');
const { driftCheck, normalizeRemindDays, REMIND_CHOICES } = require('../shared/drift.cjs');
const { windowsBuild } = require('./system.cjs');
const { driverStability, smoothSeries, worstSecond, PRESETS } = require('../shared/stability.cjs');
const { stabilityEvents } = require('./eventlog.cjs');
const { gpuPciePath } = require('./gpupath.cjs');
const foreground = require('./foreground.cjs');

// Quick test: shorter FurMark runs and warm-up (Heaven and Superposition run
// their own fixed length either way). Real runs agree within 0.1%, so 30 s runs
// still rank drivers; standard runs give the lows more frames.
const QUICK = { runDurationS: 30, warmupDurationS: 20 };

// Ready check: sample GPU use for 3 s; list programs using 5% or more of it.
const READY_WINDOW_MS = 3000;
const READY_MIN_SHARE = 0.05;

const SETTING_KEYS = ['width', 'height', 'runDurationS', 'warmupDurationS', 'minRuns', 'maxRuns', 'presentmonPath', 'furmarkPath', 'sevenZipPath', 'heavenPath', 'superpositionPath', 'driverFolder', 'baseline', 'selectedBenchmarks', 'stabilityPreset', 'stressHeaven', 'weights', 'driftRemindDays', 'driftSnoozedUntil', 'testLength', 'benchSettings', 'theme', 'accent', 'installUpdatesOnClose', 'notifyOnFinish', 'whatsNewSeen'];

// Looks (Settings → Appearance): the first of each is the default.
const THEMES = ['dark', 'midnight', 'graphite', 'light'];
const ACCENTS = ['blue', 'teal', 'violet', 'amber'];

// After a crash, Windows logs the blue screen / unexpected restart when it
// boots again, which can be well after the test window.
const CRASH_LOOKAHEAD_MS = 6 * 3600 * 1000;

// Smoothness for runs from before 1.0.8 (smoothOf): starts once the window is
// up, in slices short enough that the window never waits on it.
const SMOOTH_START_MS = 1500;
const SMOOTH_SLICE_MS = 40;
// "18 Dec, 7:42 pm" for naming a run's test; one formatter, as making one per run is slow.
const RUN_WHEN = new Intl.DateTimeFormat([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

// The benchmark fix tips, said for a game (Watch a game): "Close Discord
// before testing." → "Close Discord while you play.". null: one that only fits a test.
function playTip(tip) {
  if (tip.startsWith('Don’t click or type')) return null; // switching away from a game is yours to do
  return tip
    .replace(/ before testing\./, ' while you play.')
    .replace(/ finish before testing,/, ' finish before you play,')
    .replace(/ \(see the test’s log\)/, '')
    .replace(/ and test again\./, ' and play again.')
    .replace(/ while testing /, ' while you play ')
    .replace(/, or test when no scan is due\./, ', or play when no scan is due.')
    .replace(/don’t click or type anything until the test ends\./, 'turn off its pop-ups while you play.');
}

class Service {
  constructor({ dataDir, appToolsDir, defaultResolution }) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new ResultsDb(path.join(dataDir, 'results.db'));
    this.appToolsDir = appToolsDir;
    this.defaultResolution = defaultResolution || { width: DEFAULTS.width, height: DEFAULTS.height };
    this.elevated = isElevated();
    this.reallyElevated = this.elevated; // --pretend-admin changes elevated, not this
    this.tools = locateAll(this.settings(), appToolsDir);
    this.runner = new Runner({ db: this.db, tools: this.tools });
    this.runner.workDir = dataDir; // Heaven gets its settings file here
    this.osBuild = windowsBuild();
    this.runner.osBuild = this.osBuild;
    // The card's PCIe path decides which hardware errors count.
    // Found in the background (PowerShell takes a second or two): the window
    // doesn't wait for it, and a test waits only if it starts that early.
    this.gpuPath = gpuPciePath().catch(() => []);
    this.gpuPathFound = null;
    this.gpuPath.then((p) => { this.gpuPathFound = p; });
    this.runner.gpuPath = this.gpuPath;
    this.folder = null;
    this.readEvents = stabilityEvents; // swappable in tests
    // Watch a game (1.1.0): never at the same time as a test.
    this.watcher = new Watcher({
      db: this.db, tools: () => this.tools, isTestRunning: () => this.runner.active,
      refreshHz: () => this.defaultResolution.refreshHz || 60,
    });
    this.runner.watching = () => this.watcher.busy;
    // Deep tracing in benchmark runs (see DEEP_IN_TESTS).
    this.runner.makeTracer = startTracer;
    // Only with real admin rights (a kernel trace needs them); test copies that
    // pretend to be admin go without, so their runs don't each say it didn't run.
    this.runner.deepTests = () => DEEP_IN_TESTS && this.reallyElevated;
  }

  // A test or a game watch is running.
  busy() {
    return this.runner.active || this.watcher.busy;
  }

  settings() {
    const s = {};
    for (const k of SETTING_KEYS) s[k] = this.db.getSetting(k, null);
    if (!s.width || !s.height) Object.assign(s, { width: this.defaultResolution.width, height: this.defaultResolution.height });
    s.refreshHz = this.defaultResolution.refreshHz || null; // detected, not a setting
    for (const k of ['runDurationS', 'warmupDurationS', 'minRuns', 'maxRuns']) if (s[k] == null) s[k] = DEFAULTS[k];
    if (s.stabilityPreset !== 'off' && !PRESETS[s.stabilityPreset]) s.stabilityPreset = 'standard';
    if (!Array.isArray(s.selectedBenchmarks)) s.selectedBenchmarks = BENCHMARKS.map((b) => b.id);
    // Drop ids of benchmarks that no longer exist (the game benchmarks were removed).
    s.selectedBenchmarks = s.selectedBenchmarks.filter((id) => BENCHMARKS.some((b) => b.id === id));
    s.stressHeaven = s.stressHeaven === true;
    s.installUpdatesOnClose = s.installUpdatesOnClose !== false; // on unless turned off
    s.notifyOnFinish = s.notifyOnFinish !== false;
    s.testLength = s.testLength === 'quick' ? 'quick' : 'standard';
    if (!THEMES.includes(s.theme)) s.theme = THEMES[0];
    if (!ACCENTS.includes(s.accent)) s.accent = ACCENTS[0];
    s.benchSettings = normalizeBenchSettings(s.benchSettings);
    s.weights = normalizeWeights(s.weights);
    s.driftRemindDays = normalizeRemindDays(s.driftRemindDays ?? undefined);
    return s;
  }

  updateSettings(patch) {
    for (const [k, v] of Object.entries(patch || {})) {
      if (!SETTING_KEYS.includes(k)) continue;
      let val = v === '' ? null : v;
      // Weights are kept as percentages; anything unusable resets them.
      if (k === 'weights' && val !== null) {
        const w = normalizeWeights(val);
        val = Object.fromEntries(WEIGHT_KEYS.map((m) => [m, Math.round(w[m] * 1000) / 10]));
      }
      if (k === 'driftRemindDays' && val !== null) val = normalizeRemindDays(val);
      if (k === 'benchSettings') val = normalizeBenchSettings(val);
      if ((k === 'theme' && !THEMES.includes(val)) || (k === 'accent' && !ACCENTS.includes(val))) val = null;
      if (k === 'driftSnoozedUntil' && val !== null && !Number.isFinite(Number(val))) val = null;
      if (k === 'installUpdatesOnClose' || k === 'notifyOnFinish') val = val !== false;
      this.db.setSetting(k, val);
    }
    // Tool paths may have changed.
    Object.assign(this.tools, locateAll(this.settings(), this.appToolsDir));
    return this.settings();
  }

  /**
   * Look for the tools again (after you install one). Only checks files, so
   * it's cheap enough to run whenever the window comes back into focus.
   * @returns {{ changed: boolean }}
   */
  rescanTools() {
    const before = JSON.stringify(this.tools);
    Object.assign(this.tools, locateAll(this.settings(), this.appToolsDir));
    return { changed: JSON.stringify(this.tools) !== before };
  }

  async state() {
    const driver = await detectDriver();
    // Settings are read once here (each read is ~20 database lookups).
    const settings = this.settings();
    const ts = this.testSettings(settings);
    const full = { ...DEFAULTS, ...ts };
    return {
      driver,
      retest: this.runner.active ? null : this.retestPlan(driver && driver.version, settings),
      elevated: this.elevated,
      tools: this.tools,
      toolDownloads: TOOL_DOWNLOADS,
      settings,
      lengths: runLengths(settings), // run and warm-up length the next test uses
      benchmarks: BENCHMARKS.map((b) => ({
        id: b.id, name: b.name, tool: b.tool, kind: b.kind, description: b.description,
        available: !!this.tools[b.tool], minutes: estimateMinutes(b, full) * testItems([b.id], ts).length, warmupMinutes: warmupMinutes(b, full),
        ...benchView(b, ts),
      })),
      running: this.runner.active,
      packaged: !!this.packaged, // the installed app (set by main)
      version: this.version || null,
      defaultWeights: DEFAULT_WEIGHTS,
      remindChoices: REMIND_CHOICES,
      osBuild: this.osBuild,
      presets: PRESETS,
      gpuPath: this.gpuPathFound, // null while still looking
      recovered: this.recovered || [],
    };
  }

  async scanDrivers(onUpdate) {
    const folder = this.settings().driverFolder;
    if (!folder) return { folder: null, drivers: [], skipped: 0 };
    // The slow checks inside each installer wait while a test or watch runs.
    let found = null;
    let failed = null;
    try {
      found = await scanFolder(folder, this.db, this.tools.sevenZip && this.tools.sevenZip.path, onUpdate, () => this.busy());
    } catch (err) { failed = err; }
    // Another folder was chosen meanwhile: this answer isn't about it.
    if (this.settings().driverFolder !== folder) return this.scanDrivers(onUpdate);
    if (failed) throw failed;
    this.folder = found;
    return found;
  }

  folderVersions() {
    return this.folder ? [...new Set(this.folder.drivers.map((d) => d.version))] : [];
  }

  stabilityMap() {
    return driverStability(this.db.listStabilityLegs(), this.db.listStabilityEvents());
  }

  leaderboard() {
    const s = this.settings();
    const stability = this.stabilityMap();
    // Drivers with only a stability test still get a row.
    const known = [...new Set([...this.folderVersions(), ...stability.keys()])];
    const runs = this.scoringRuns();
    const sessions = this.db.listSessions();
    const lb = buildLeaderboard({ runs, baseline: s.baseline, knownVersions: known, stability, weights: s.weights });
    // Drivers with no results yet still open, for the log of a test that failed.
    const logged = new Set(sessions.filter((x) => x.logLines).map((x) => x.driverVersion));
    for (const row of lb.rows) if (row.status === 'needs-test') row.logged = logged.has(row.version);
    // A run whose 0.1% low is far below the others': say whether stalls only it had explain it.
    for (const row of lb.rows) {
      for (const b of row.benches || []) {
        if (!b.capped) b.smooth = this.smoothSummary(this.scoredRuns(runs, row.version, b.key));
        if (!(b.runs >= 2 && b.spread && b.spread.p01Low > 10)) continue;
        const sr = this.stallRuns(this.scoredRuns(runs, row.version, b.key));
        b.stallNote = stallNote(sr);
        b.stallRuns = stallHits(sr).map((h) => ({ id: h.r.id, label: h.r.label }));
      }
    }
    // Drivers measured different ways (shared/method.cjs): a note, and a mark on each benchmark.
    lb.methods = methodCheck(runs, lb.weights);
    lb.methodNote = methodNote(lb.methods);
    for (const n of lb.methods) {
      for (const row of lb.rows) {
        const b = (row.benches || []).find((x) => x.key === n.key);
        const how = b && (n.older.includes(row.version) ? 'older' : n.mixed.includes(row.version) ? 'mixed' : null);
        if (how) b.method = METHOD_MARKS[how];
      }
    }
    lb.drift = driftCheck({
      runs, sessions, baseline: lb.baseline, now: Date.now(),
      remindDays: s.driftRemindDays, osBuild: this.osBuild, snoozedUntil: s.driftSnoozedUntil,
    });
    return lb;
  }

  /**
   * FPS-over-time graph for one run (or the run that best stands for a driver on
   * one benchmark), with the baseline's matching run to compare against.
   */
  frameGraph({ version, benchKey, runId = null }) {
    const runs = this.scoringRuns();
    // A run picked by hand may be from a left-out test: it still opens.
    let run = runId != null ? this.db.getRun(Number(runId)) : null;
    if (!run) run = representativeRun(runs.filter((r) => r.driverVersion === version && r.benchKey === benchKey));
    if (!run) return null;
    const pack = (r) => {
      const ft = this.db.frameTimes(r.id);
      const deep = this.db.runDeep(r.id);
      const group = this.scoredRuns(runs, r.driverVersion, r.benchKey);
      const inGroup = group.some((x) => x.id === r.id);
      const smooth = (inGroup ? this.smoothRuns(group, true).find((x) => x && x.id === r.id) : this.smoothRuns([r], true)[0]) || null;
      return {
        smooth: smooth && { steadyPct: smooth.steadyPct, stuttersPerMin: smooth.stuttersPerMin, stutters: smooth.stutters, counts: smooth.counts, hasGpu: smooth.hasGpu,
          small: smooth.small, smallPerMin: smooth.smallPerMin, pacing: smooth.pacing, pacingPerMin: smooth.pacingPerMin, lostMsPerMin: smooth.lostMsPerMin,
          refreshHz: smooth.refreshMs ? Math.round(1000 / smooth.refreshMs) : null, refreshGuessed: !!smooth.refreshGuessed,
          // Scene cuts (Heaven has ~120 a run) need no words: the window says those itself.
          // Marked on the chart: big ones only (stutters and benchmark scene
          // cuts); the many small hitches are a count, not marks.
          slow: smooth.slow.filter((s) => s.size === 'big').map((s) => {
            const f = { t: s.atS, ms: +s.ms.toFixed(1), typicalMs: +s.typicalMs.toFixed(2), label: s.label };
            if (s.label !== 'scene') [f.cause, f.detail] = describeSlow(s, group.length - 1);
            return deepMark(f, s.atS, deep);
          }) },
        run: { id: r.id, version: r.driverVersion, benchKey: r.benchKey, benchName: r.benchName, runIndex: r.runIndex, startedAt: r.startedAt,
          avgFps: r.avgFps, p1Low: r.p1Low, p01Low: r.p01Low, minFps: r.minFps, maxFps: r.maxFps, longestFrameMs: r.longestFrameMs, frames: r.frames, spikes: r.spikes },
        fps: fpsOverTime(ft),
      };
    };
    const main = pack(run);
    const baseline = this.leaderboardBaseline(runs);
    let base = null;
    if (baseline && baseline !== run.driverVersion) {
      const b = representativeRun(runs.filter((r) => r.driverVersion === baseline && r.benchKey === run.benchKey));
      if (b) base = pack(b);
    }
    main.stutters = this.stutters(run, runs, base ? baseline : null);
    return { ...main, baseline: base };
  }

  /**
   * The Stutters list (shared/stutters.cjs) for this run's driver on its
   * benchmark: all its counted runs (or just this run, if it's left out), and
   * the baseline's runs on the same benchmark settings to compare spots with.
   */
  stutters(run, runs, otherVersion, max) {
    const group = this.scoredRuns(runs, run.driverVersion, run.benchKey);
    const list = group.some((x) => x.id === run.id) ? group : [run];
    const tests = new Set(list.map((r) => r.sessionId)).size;
    const name = (r) => (tests > 1 ? `run ${r.runIndex} (${RUN_WHEN.format(new Date(r.startedAt))})` : `run ${r.runIndex}`);
    const minutes = (r) => { const a = this.smoothOf(r, true); return a ? a.minutes : 0; };
    const smooth = this.smoothRuns(list, true);
    const mine = list.map((r, i) => smooth[i] && { id: r.id, runIndex: r.runIndex, name: name(r), minutes: minutes(r), slow: smooth[i].slow, small: smooth[i].small, pacing: smooth[i].pacing, clues: this.db.runClues(r.id), deep: this.db.runDeep(r.id) }).filter(Boolean);
    if (!mine.length) return null;
    let other = null;
    if (otherVersion) {
      const og = this.scoredRuns(runs, otherVersion, run.benchKey);
      const os = this.smoothRuns(og, true);
      const oruns = og.map((r, i) => os[i] && { minutes: minutes(r), slow: os[i].slow }).filter(Boolean);
      if (oruns.length) other = { version: otherVersion, runs: oruns };
    }
    return {
      ...stutterList(mine, other, max), runs: mine.length, version: run.driverVersion, other: other ? other.version : null,
      lostMsPerMin: median(smooth.filter(Boolean).map((x) => x.lostMsPerMin)), // as the overview
    };
  }

  /**
   * The Stutter Detection page (1.1.0): one row per driver and benchmark
   * (counted, uncapped runs), and the What to fix box: fix tips across every
   * stutter, grouped, most stutters first. Uses only runs whose smoothness is
   * worked out already, so it never holds up the window; pending says some
   * aren't yet (the window is told when they are, as for the leaderboard).
   */
  stutterOverview() {
    this.labelCache = new Map();
    try {
      return this.stutterOverviewNow();
    } finally {
      this.labelCache = null;
    }
  }

  stutterOverviewNow() {
    const runs = this.scoringRuns();
    const baseline = this.leaderboardBaseline(runs);
    const pairs = new Map();
    for (const r of runs) {
      if (!r.valid || r.isWarmup || r.capped) continue;
      const k = `${r.driverVersion}\n${r.benchKey}`;
      if (!pairs.has(k)) pairs.set(k, { version: r.driverVersion, benchKey: r.benchKey, benchName: r.benchName });
    }
    const ready = (version, benchKey) => {
      const group = this.scoredRuns(runs, version, benchKey);
      const s = this.smoothRuns(group);
      return s.some(Boolean) ? { group, s } : null;
    };
    const rows = [];
    const fixes = new Map();
    let pending = false;
    let guessed = false;
    for (const p of pairs.values()) {
      const mine = ready(p.version, p.benchKey);
      if (!mine) { pending = true; rows.push({ ...p, runs: this.scoredRuns(runs, p.version, p.benchKey).length, smooth: null }); continue; }
      const s = mine.s.filter(Boolean);
      guessed ||= s.some((x) => x.refreshGuessed);
      const med = (k) => median(s.map((x) => x[k]));
      const other = baseline && baseline !== p.version && ready(baseline, p.benchKey) ? baseline : null;
      const list = this.stutters(mine.group[mine.group.length - 1], runs, other, Infinity); // all of them: the fixes are counted from it
      const rows0 = list ? list.rows : [];
      const tipped = rows0.filter((x) => x.tip && x.label !== 'driver' && x.label !== 'pacing');
      rows.push({
        ...p, runs: s.length, baseline: p.version === baseline,
        smooth: { stuttersPerMin: med('stuttersPerMin'), smallPerMin: med('smallPerMin'), pacingPerMin: med('pacingPerMin'), lostMsPerMin: med('lostMsPerMin'), steadyPct: med('steadyPct') },
        stutters: rows0.filter((x) => x.label !== 'pacing').length,
      });
      for (const x of tipped) {
        // Without GPU numbers the tip still comes from a busy program: say that, not “Unknown”.
        if (!fixes.has(x.tip)) fixes.set(x.tip, { tip: x.tip, cause: x.label === 'unknown' ? 'a busy program' : x.cause, stutters: 0, where: new Map() });
        const f = fixes.get(x.tip);
        f.stutters++;
        const w = `${p.version}\n${p.benchKey}`;
        if (!f.where.has(w)) f.where.set(w, { version: p.version, benchKey: p.benchKey, benchName: p.benchName, stutters: 0 });
        f.where.get(w).stutters++;
      }
    }
    const fixList = [...fixes.values()].sort((a, b) => b.stutters - a.stutters || a.tip.localeCompare(b.tip))
      .map((f) => ({ ...f, where: [...f.where.values()].sort((a, b) => b.stutters - a.stutters) }));
    return { rows, fixes: fixList, baseline, pending, refreshGuessed: guessed, refreshHz: this.refreshOf({}).hz };
  }

  // --- Watch a game (1.1.0) ---

  // A watch labelled like a run (shared/smoothness.cjs labelRuns): one run on
  // its own, so no benchmark-scene or first-run labels.
  watchSmooth(w, data) {
    if (!data || !Number.isFinite(w.durationS)) return null;
    const analysis = { steadyPct: w.steadyPct, minutes: w.durationS / 60, slow: data.slowFrames, pacing: data.pacing, hasGpu: w.smoothGpu };
    return labelRuns([{ index: 1, analysis, refreshMs: 1000 / (w.refreshHz || this.refreshOf({}).hz) }])[0];
  }

  // Watched games, newest first, with their numbers (kept: a watch never changes).
  watchList() {
    if (!this.watchSums) this.watchSums = new Map();
    return this.db.listWatches().map((w) => {
      if (!this.watchSums.has(w.id)) {
        const d = this.db.watchData(w.id, { frames: false });
        const s = this.watchSmooth(w, d);
        const list = s ? this.watchStutters(w, s, d) : null;
        this.watchSums.set(w.id, s && {
          stuttersPerMin: s.stuttersPerMin, smallPerMin: s.smallPerMin, pacingPerMin: s.pacingPerMin, lostMsPerMin: s.lostMsPerMin, steadyPct: s.steadyPct,
          stutters: s.stutters, withTip: list ? list.rows.filter((x) => x.tip && x.label !== 'pacing').length : 0,
        });
      }
      return { ...w, smooth: this.watchSums.get(w.id) };
    });
  }

  watchStutters(w, s, d) {
    const mine = [{ id: w.id, runIndex: 1, name: 'this watch', minutes: w.durationS / 60, slow: s.slow, small: s.small, pacing: s.pacing, clues: d.clues, deep: d.deep, frameGen: w.frameGen }];
    const list = stutterList(mine, null, Infinity); // all of them: the fixes are counted from it
    for (const r of list.rows) if (r.tip) r.tip = playTip(r.tip);
    let deepNote = null;
    if (d.deep && !d.deep.ok) deepNote = `No causes from deep tracing: ${d.deep.error}`;
    else if (d.deep && d.deep.stats && d.deep.stats.dropped > 0) deepNote = 'This watch had so many stutters that deep tracing ran out of room, so some of them may be missing their cause.';
    else if (d.deep && d.deep.guessed) deepNote = 'This PresentMon can’t say exactly when each frame was, so deep tracing can miss causes and can’t rule any out. Version 2.3.1 or newer can.';
    return { ...list, runs: 1, version: w.name, other: null, watch: true, deepNote, lostMsPerMin: s.lostMsPerMin };
  }

  // One watch's graph and stutter list, shaped like frameGraph's.
  watchGraph(id) {
    const w = this.db.getWatch(id);
    if (!w) return null;
    const data = this.db.watchData(w.id);
    const s = this.watchSmooth(w, data);
    const stutters = s ? this.watchStutters(w, s, data) : null;
    const fixes = new Map();
    for (const x of stutters ? stutters.rows : []) {
      if (!x.tip || x.label === 'pacing') continue;
      if (!fixes.has(x.tip)) fixes.set(x.tip, { tip: x.tip, cause: null, stutters: 0 }); // null: only Unknown ones
      const f = fixes.get(x.tip);
      if (x.label !== 'unknown') f.cause ??= x.cause;
      f.stutters++;
    }
    const ft = data ? data.frameTimes : [];
    return {
      watch: { ...w, pauses: w.pauses || [] },
      run: { id: w.id, version: w.driverVersion || '—', benchKey: null, benchName: w.name, runIndex: 1, startedAt: w.startedAt,
        avgFps: w.avgFps, p1Low: w.p1Low, p01Low: w.p01Low, minFps: null, maxFps: null, longestFrameMs: null, frames: w.frames, spikes: null },
      fps: fpsOverTime(ft, { pauseMs: PAUSE_MS }), // pauses take their time, so the stutter marks line up
      smooth: s && { steadyPct: s.steadyPct, stuttersPerMin: s.stuttersPerMin, stutters: s.stutters, counts: s.counts, hasGpu: s.hasGpu,
        small: s.small, smallPerMin: s.smallPerMin, pacing: s.pacing, pacingPerMin: s.pacingPerMin, lostMsPerMin: s.lostMsPerMin,
        refreshHz: w.refreshHz || null, refreshGuessed: false,
        slow: s.slow.filter((f) => f.size === 'big').map((f) => {
          const out = { t: f.atS, ms: +f.ms.toFixed(1), typicalMs: +f.typicalMs.toFixed(2), label: f.label };
          [out.cause, out.detail] = describeSlow(f, 0, w.frameGen);
          const row = stutters.rows.find((x) => (x.label === 'window' || x.label === 'event' || (f.label === 'unknown' && (x.label === 'clear' || x.label === 'unknown'))) && f.atS >= x.atS - 0.01 && f.atS <= x.endS + 0.01);
          if (row) Object.assign(out, { label: row.label, cause: row.cause, detail: row.why });
          return deepMark(out, f.atS, data && data.deep);
        }) },
      stutters,
      fixes: [...fixes.values()].sort((a, b) => b.stutters - a.stutters),
      baseline: null,
    };
  }

  deleteWatch(id) {
    if (this.watchSums) this.watchSums.delete(Number(id));
    return this.db.deleteWatch(id);
  }

  // The runs the scores use for one driver and benchmark: counted and uncapped.
  scoredRuns(runs, version, benchKey) {
    return runs.filter((r) => r.driverVersion === version && r.benchKey === benchKey && r.valid && !r.isWarmup && !r.capped)
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  // Each run's stalls, marked with whether the other runs had them at the same point.
  // Runs never change once saved, so their stalls are worked out once.
  stallRuns(runs) {
    if (!this.stallCache) this.stallCache = new Map();
    const lists = runs.map((r) => {
      if (!this.stallCache.has(r.id)) this.stallCache.set(r.id, findStalls(this.db.frameTimes(r.id)));
      return this.stallCache.get(r.id);
    });
    const marked = compareStalls(lists);
    // Runs from more than one test: name the test too, as "run 1" alone could be any of them.
    const tests = new Set(runs.map((r) => r.sessionId)).size;
    const when = (r) => RUN_WHEN.format(new Date(r.startedAt));
    return runs.map((r, i) => ({
      id: r.id, runIndex: r.runIndex, p01Low: r.p01Low, stalls: marked[i],
      label: tests > 1 ? `run ${r.runIndex} of the test on ${when(r)}` : `run ${r.runIndex}`,
    }));
  }

  /**
   * One run's smoothness (shared/smoothness.cjs analyzeRun's shape), or null
   * without saved frame times. Runs from before 1.0.8 get it worked out from
   * their frame times once and saved (no GPU numbers, so their causes go by
   * timing): right away with `now`, else in the background (null until then),
   * so a big results file doesn't hold up the leaderboard.
   */
  smoothOf(r, now = false) {
    if (!this.smoothCache) this.smoothCache = new Map();
    if (this.smoothCache.has(r.id)) return this.smoothCache.get(r.id);
    let a = null;
    const slow = Number.isFinite(r.steadyPct) ? this.db.slowFrames(r.id) : null;
    if (slow && Number.isFinite(r.durationS) && r.detectV >= DETECT_VERSION) {
      a = { steadyPct: r.steadyPct, minutes: r.durationS / 60, slow, pacing: this.db.pacing(r.id) || [], hasGpu: r.smoothGpu };
    } else if (!now) {
      this.queueSmooth(r.id);
      return null;
    } else {
      const ft = this.db.frameTimes(r.id);
      a = ft && ft.length >= 2 ? analyzeRun(Array.from(ft)) : null;
      if (a) {
        // Worked out again from the frame times (1.1.0's rules, or a run from
        // before 1.0.8). What was seen at each slow frame (GPU busy, clock) was
        // saved only for the 1.0.8/1.0.9 rule's slow frames: kept where the same
        // frame is slow now; the rest have none (timing only).
        const seen = slow || [];
        const usualClock = (seen.find((x) => Number.isFinite(x.usualClock)) || {}).usualClock ?? null;
        a.slow = a.slow.map((f) => {
          const o = seen.find((x) => Math.abs(x.atS - f.atS) <= 0.002);
          return o ? { ...f, gpuBusy: o.gpuBusy, side: o.side, clock: o.clock, usualClock: o.usualClock, reasons: o.reasons } : { ...f, usualClock };
        });
        a.hasGpu = !!(slow && r.smoothGpu);
        this.db.setSmoothness(r.id, { steadyPct: a.steadyPct, slowFrames: a.slow, smoothGpu: a.hasGpu, pacing: a.pacing, detectV: DETECT_VERSION });
      } else if (slow && Number.isFinite(r.durationS)) {
        a = { steadyPct: r.steadyPct, minutes: r.durationS / 60, slow, pacing: [], hasGpu: r.smoothGpu };
      }
    }
    this.smoothCache.set(r.id, a);
    return a;
  }

  // Old runs waiting for their smoothness: worked out a few at a time (never
  // during a test), then onSmoothReady tells the window to show them.
  queueSmooth(id) {
    if (!this.smoothQueue) this.smoothQueue = new Set();
    this.smoothQueue.add(id);
    if (!this.smoothTimer) this.smoothNext(SMOOTH_START_MS);
  }

  // The next slice; never keeps the app open on its own.
  smoothNext(ms) {
    this.smoothTimer = setTimeout(() => this.workSmooth(), ms);
    if (this.smoothTimer.unref) this.smoothTimer.unref();
  }

  workSmooth() {
    if (this.runner && this.runner.active) { this.smoothNext(5000); return; }
    const until = Date.now() + SMOOTH_SLICE_MS;
    try {
      for (const id of this.smoothQueue) {
        this.smoothQueue.delete(id);
        const r = this.db.getRun(id);
        if (r) this.smoothOf(r, true);
        if (Date.now() > until) break;
      }
    } catch {
      // The results file was closed (the app is quitting): the rest waits for next time.
      this.smoothQueue.clear();
      this.smoothTimer = null;
      return;
    }
    if (this.smoothQueue.size) { this.smoothNext(0); return; }
    this.smoothTimer = null;
    if (this.onSmoothReady) this.onSmoothReady();
  }

  // The runs' smoothness, with each slow frame's likely cause (compared across
  // them); null for a run without it (yet). Not ready for every run: all null.
  smoothRuns(runs, now = false) {
    const each = runs.map((r) => this.smoothOf(r, now));
    if (each.some((a, i) => !a && !this.smoothCache.has(runs[i].id))) return runs.map(() => null);
    // During one Stutter Detection overview the same runs are labelled once
    // (it asks for the baseline's runs once per driver); not kept after it,
    // as every run's slow frames would stay in memory. Callers only read.
    if (!this.labelCache) return this.labelRunsNow(runs, each);
    const key = runs.map((r) => r.id).join(',');
    if (!this.labelCache.has(key)) this.labelCache.set(key, this.labelRunsNow(runs, each));
    return this.labelCache.get(key);
  }

  labelRunsNow(runs, each) {
    const labelled = labelRuns(runs.map((r, i) => ({ index: r.runIndex, test: r.sessionId, analysis: each[i], refreshMs: 1000 / this.refreshOf(r).hz })));
    let k = 0;
    return runs.map((r, i) => (each[i] ? { id: r.id, ...labelled[k++], refreshGuessed: this.refreshOf(r).guessed } : null));
  }

  /**
   * The screen's refresh rate during a run, for sizing its stutters: saved with
   * runs from 1.1.0 on; older runs use the screen's rate now (a guess), or
   * 60 Hz if that's unknown too.
   */
  refreshOf(r) {
    if (r.refreshHz > 0) return { hz: r.refreshHz, guessed: false };
    const now = this.defaultResolution && this.defaultResolution.refreshHz;
    return { hz: now > 0 ? now : 60, guessed: true };
  }

  // A driver's smoothness on one benchmark: the median of its counted runs.
  smoothSummary(runs, now = false) {
    const s = this.smoothRuns(runs, now).filter(Boolean);
    if (!s.length) return null;
    return {
      runs: s.length,
      stuttersPerMin: median(s.map((x) => x.stuttersPerMin)),
      steadyPct: median(s.map((x) => x.steadyPct)),
      smallPerMin: median(s.map((x) => x.smallPerMin)),
      pacingPerMin: median(s.map((x) => x.pacingPerMin)),
      lostMsPerMin: median(s.map((x) => x.lostMsPerMin)),
    };
  }

  // Same rule as the leaderboard: the chosen baseline if it has results, else the first driver tested.
  leaderboardBaseline(runs) {
    const chosen = this.settings().baseline;
    if (chosen && runs.some((r) => r.driverVersion === chosen && r.valid && !r.isWarmup)) return chosen;
    return firstTestedVersion(runs);
  }

  // Runs that count: all but those you left out, on their own or with their test.
  scoringRuns() {
    const out = new Set(this.db.listSessions().filter((s) => s.excluded).map((s) => s.id));
    return this.db.listRuns().filter((r) => !out.has(r.sessionId) && !r.leftOut);
  }

  runsFor(version) {
    const out = new Set(this.db.listSessions().filter((s) => s.excluded).map((s) => s.id));
    return this.db.listRuns().filter((r) => r.driverVersion === version).map((r) => ({ ...r, excluded: out.has(r.sessionId) }));
  }

  /**
   * The tests of one driver, newest first, for its Tests list: when, what ran,
   * how many runs counted, and whether it's left out. A stability test on its
   * own, or a test that never got to a counted run, is there for its log.
   */
  testsFor(version) {
    const runs = this.db.listRuns().filter((r) => r.driverVersion === version && !r.isWarmup);
    const legs = new Set(this.db.listStabilityLegs(version).map((l) => l.sessionId));
    return this.db.listSessions().filter((s) => s.driverVersion === version)
      .map((s) => {
        const mine = runs.filter((r) => r.sessionId === s.id);
        return {
          id: s.id, startedAt: s.startedAt, status: s.status, note: s.note, excluded: s.excluded,
          benches: [...new Set(mine.map((r) => r.benchName))],
          counted: mine.filter((r) => r.valid && !r.capped && !r.leftOut).length,
          capped: mine.filter((r) => r.valid && r.capped).length,
          logLines: s.logLines, legs: legs.has(s.id),
        };
      })
      .filter((t) => t.benches.length || t.logLines)
      .reverse();
  }

  // A test's saved log, with what its heading needs.
  testLog(id) {
    const s = this.db.listSessions().find((x) => x.id === Number(id));
    return s ? { id: s.id, driverVersion: s.driverVersion, startedAt: s.startedAt, lines: this.db.sessionLog(s.id) } : null;
  }

  lastLog() {
    return this.db.lastSessionLog();
  }

  /**
   * What's new since the version you last saw notes for (resources/changelog.md):
   * { entries: [{ version, lines }] }, newest first. seen = true remembers this
   * version (Got it); all = true gives this version's notes whatever was seen.
   */
  whatsNew({ seen = false, all = false } = {}) {
    let entries = [];
    try { entries = parseChangelog(fs.readFileSync(path.join(__dirname, '..', 'resources', 'changelog.md'), 'utf8')); } catch { /* no notes */ }
    const current = this.version || '0.0.0';
    if (all) return { entries: entries.filter((e) => e.version === current) };
    const r = whatsNew(entries, { current, seen: this.db.getSetting('whatsNewSeen', null), hasResults: this.db.listSessions().length > 0 });
    // A fresh install remembers its version straight away, so it never shows these.
    if (seen || r.entries.length === 0) this.db.setSetting('whatsNewSeen', r.seen);
    return { entries: seen ? [] : r.entries };
  }

  setTestExcluded(id, excluded) {
    return this.db.setSessionExcluded(Number(id), !!excluded);
  }

  setRunLeftOut(id, leftOut) {
    return this.db.setRunLeftOut(Number(id), !!leftOut);
  }

  deleteRun(id) {
    return this.db.deleteRuns([Number(id)]) > 0;
  }

  deleteTest(id) {
    return this.db.deleteSession(Number(id));
  }

  stabilityFor(version) {
    return {
      status: this.stabilityMap().get(version) || 'untested',
      legs: this.db.listStabilityLegs(version).map((l) => legForDisplay(l, this.db.fpsSeries(l.id))),
      events: this.db.listStabilityEvents(version),
    };
  }

  /**
   * The app is being closed during a test: its stress leg and session are ended
   * at once, so a crash or power cut later on is never put down to them. (A
   * real crash never gets here.) The runner's own ending, if it still gets to
   * it, replaces this.
   */
  closeOpenTests() {
    try {
      for (const l of this.db.unfinishedLegs()) this.db.endStabilityLeg(l.id, { endedAt: Date.now(), ranS: null, result: 'cancelled', note: 'The app was closed' });
      this.db.markUnfinishedSessions();
    } catch { /* the results file can't be written: closing goes on */ }
  }

  /**
   * Close out tests left running when the app closed or the PC crashed.
   * A blue screen or unexpected restart after the test started fails it, in a
   * stress leg or during (or between) the benchmarks. Each stays unfinished
   * until the Event Log has been read, so closing the app before that (or a
   * failed read) leaves it for the next start.
   */
  async recoverUnfinished() {
    const legs = this.db.unfinishedLegs();
    const unfinished = this.db.listSessions().filter((s) => s.status === 'running');
    const others = unfinished.filter((s) => !legs.some((l) => l.sessionId === s.id));
    for (const s of unfinished) if (!others.includes(s)) this.db.markUnfinishedSessions(s.id);
    const recovered = [];
    for (const s of others) {
      const lines = this.db.sessionLog(s.id);
      const lastAt = lines.length ? lines[lines.length - 1].at : s.startedAt;
      let events = [];
      try {
        events = (await this.readEvents(s.startedAt, Math.min(Date.now(), lastAt + CRASH_LOOKAHEAD_MS), [], await this.gpuPath))
          .filter((e) => e.kind === 'bugcheck' || e.kind === 'unexpected-restart');
      } catch { continue; /* Event Log unreadable: tried again at the next start */ }
      this.db.markUnfinishedSessions(s.id);
      if (!events.length) continue;
      this.db.insertStabilityEvents(events.map((e) => ({ ...e, sessionId: s.id, driverVersion: s.driverVersion })));
      recovered.push({ legId: null, driverVersion: s.driverVersion, crashed: true });
    }
    for (const leg of legs) {
      const windowEnd = leg.startedAt + leg.plannedS * 1000 + 60000;
      let events = [];
      try {
        const all = await this.readEvents(leg.startedAt, Math.min(Date.now(), leg.startedAt + leg.plannedS * 1000 + CRASH_LOOKAHEAD_MS), [], await this.gpuPath);
        events = all.filter((e) => e.at <= windowEnd || e.kind === 'bugcheck' || e.kind === 'unexpected-restart');
      } catch { /* Event Log unreadable: still close the leg */ }
      const crashed = events.some((e) => e.severity === 'fail');
      this.db.endStabilityLeg(leg.id, {
        endedAt: null, ranS: null, result: crashed ? 'fail' : 'interrupted',
        note: crashed ? 'The PC crashed or restarted during this stress test' : 'The app closed before this stress test finished',
      });
      if (events.length) this.db.insertStabilityEvents(events.map((e) => ({ ...e, sessionId: leg.sessionId, driverVersion: leg.driverVersion, legId: leg.id })));
      recovered.push({ legId: leg.id, driverVersion: leg.driverVersion, crashed });
    }
    return recovered;
  }

  testSettings(s = this.settings()) {
    return {
      width: s.width, height: s.height, ...runLengths(s),
      minRuns: s.minRuns, maxRuns: s.maxRuns, refreshHz: s.refreshHz,
      stabilityPreset: s.stabilityPreset === 'off' ? null : s.stabilityPreset,
      stressHeaven: s.stressHeaven,
      benchSettings: s.benchSettings,
    };
  }

  // Before a test: which programs are using the GPU right now (3 s sample).
  // Each one takes GPU time from the benchmarks and lowers their results.
  async readyCheck() {
    const monitor = this.runner.startMonitor();
    try {
      // The first sample waits for the helper to start, so time the window from its answer.
      const before = await monitor.gpuSnapshot(false);
      if (!before) return { gpuUsers: [], checked: false };
      const from = Date.now();
      await new Promise((r) => setTimeout(r, READY_WINDOW_MS));
      const spanMs = Date.now() - from;
      const after = await monitor.gpuSnapshot(true);
      if (!after) return { gpuUsers: [], checked: false };
      const gpuUsers = foreground.gpuUse(before, after, { selfNames: [process.execPath], minMs: READY_MIN_SHARE * spanMs })
        .map((u) => ({ label: u.label, kind: u.kind, pct: Math.min(100, Math.round((100 * u.ms) / spanMs)) }));
      return { gpuUsers, checked: true };
    } finally {
      monitor.stop();
    }
  }

  /**
   * Retest unsure benchmarks on the installed driver: each with exactly the
   * settings and resolution of its results, so the new runs add to them.
   * @returns {{ version, benches: { key, name, why, vs, item }[], minutes, elsewhere }|null}
   */
  retestPlan(version, s = this.settings()) {
    if (!version) return null;
    const runs = this.scoringRuns();
    const lb = buildLeaderboard({ runs, baseline: s.baseline, weights: s.weights });
    const u = unsureBenches(lb, version);
    // Measured only the older way on this driver, while others have newer runs.
    for (const n of methodCheck(runs, lb.weights)) {
      if (!n.older.includes(version)) continue;
      const x = u.retest.find((b) => b.key === n.key);
      if (x) x.why.push('older');
      else u.retest.push({ key: n.key, name: n.name, why: ['older'], vs: null });
    }
    u.retest.sort((a, b) => a.name.localeCompare(b.name));
    const ts = { ...DEFAULTS, ...this.testSettings(s) };
    const benches = u.retest.map((b) => ({ ...b, item: keyToItem(b.key) }))
      .filter((b) => b.item && this.tools[getBenchmark(b.item.id).tool]);
    if (!benches.length && !u.elsewhere) return null;
    return {
      version, benches, elsewhere: u.elsewhere,
      after: benches.some((b) => b.why.includes('older')) ? RETEST_AFTER : null,
      minutes: benches.reduce((t, b) => t + estimateMinutes(getBenchmark(b.item.id), ts), 0) + (benches.length ? warmupMinutes(getBenchmark(benches[0].item.id), ts) : 0),
    };
  }

  async startRetest() {
    const driver = await detectDriver();
    const plan = this.retestPlan(driver && driver.version);
    if (!plan || !plan.benches.length) throw new Error('Nothing to retest on this driver.');
    // Benchmarks only: the stability test isn't part of a retest.
    return this.runner.start(plan.benches.map((b) => b.item), { ...this.testSettings(), stabilityPreset: null });
  }

  startTest(benchmarkIds) {
    this.db.setSetting('selectedBenchmarks', benchmarkIds);
    // Don't await: progress arrives through runner events.
    return this.runner.start(benchmarkIds, this.testSettings());
  }
}

// A benchmark's settings for the Run test page: the choices, and per set of
// settings what's picked and the name its results get.
function benchView(bench, s) {
  const sets = benchSets(bench, s).map((set) => {
    const plan = runPlan(bench, s, set);
    return { picked: plan.opts, summary: settingsSummary(bench, plan.opts), resultsName: plan.label, key: plan.key };
  });
  // A set that comes out the same as an earlier one runs once.
  sets.forEach((x, i) => { const first = sets.findIndex((y) => y.key === x.key); x.sameAs = first < i ? first + 1 : null; });
  return {
    options: (bench.options || []).map((o) => ({ key: o.key, label: o.label, choices: o.choices.map((c) => ({ value: c.value, label: c.label })) })),
    sets,
    maxSets: MAX_SETS,
    picked: sets[0].picked,
    changed: !!(s.benchSettings && s.benchSettings[bench.id]),
    summary: sets[0].summary,
    resultsName: sets[0].resultsName,
  };
}

// Run and warm-up length for a test: your settings, or shorter for a quick test.
function runLengths(s) {
  if (s.testLength !== 'quick') return { runDurationS: s.runDurationS, warmupDurationS: s.warmupDurationS };
  return {
    runDurationS: Math.min(s.runDurationS, QUICK.runDurationS),
    warmupDurationS: s.warmupDurationS === 0 ? 0 : Math.min(s.warmupDurationS, QUICK.warmupDurationS),
  };
}

// Older legs' per-second counts can't be trusted (see smoothSeries): show them
// as 15-second averages, with no worst second.
function legForDisplay(leg, raw) {
  const exact = !!leg.seriesExact;
  if (!exact) {
    return { ...leg, seriesExact: false, fpsSeries: smoothSeries(raw, { noLongFrames: leg.hitches === 0 }), minSecondFps: null };
  }
  // Worked out again from the saved seconds, so legs saved before 1.0.8 (which
  // counted FurMark's half-loaded first second) show their real lowest too.
  const bench = getBenchmark(String(leg.benchKey).split('@')[0]);
  const fromSeries = worstSecond(raw, (bench && bench.loadS) || 0, DEFAULTS.settleS);
  const minSecondFps = fromSeries !== null ? fromSeries : (Number.isFinite(leg.minSecondFps) ? leg.minSecondFps : null);
  return { ...leg, seriesExact: true, fpsSeries: raw, minSecondFps };
}

module.exports = { Service, legForDisplay, runLengths };
