'use strict';

const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS installers (
  path TEXT PRIMARY KEY, size INTEGER, mtime INTEGER, version TEXT,
  file_sig TEXT, file_signer TEXT, file_sig_status TEXT,
  driver_sig TEXT, driver_signer TEXT, scanned_at INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, driver_version TEXT NOT NULL, gpu_name TEXT,
  started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL DEFAULT 'running',
  note TEXT, os_build TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sessions(id),
  driver_version TEXT NOT NULL, bench_key TEXT NOT NULL, bench_name TEXT NOT NULL,
  run_index INTEGER NOT NULL, is_warmup INTEGER NOT NULL, valid INTEGER NOT NULL,
  started_at INTEGER NOT NULL, error TEXT, source TEXT,
  frames INTEGER, duration_s REAL, avg_fps REAL, min_fps REAL, max_fps REAL,
  p1_low REAL, p01_low REAL, p1_low_avg REAL, p01_low_avg REAL,
  spikes INTEGER, hitches INTEGER, longest_frame_ms REAL,
  runtime TEXT, present_mode TEXT, exit_code INTEGER,
  gpu_clock_avg REAL, gpu_clock_min REAL, temp_max REAL, power_avg REAL, util_avg REAL, throttle TEXT,
  warning TEXT,
  tool_result TEXT,
  frame_times BLOB,
  capped INTEGER
);
CREATE INDEX IF NOT EXISTS runs_driver ON runs(driver_version, bench_key);
CREATE TABLE IF NOT EXISTS stability_legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sessions(id),
  driver_version TEXT NOT NULL, bench_key TEXT NOT NULL, bench_name TEXT NOT NULL, preset TEXT,
  planned_s REAL NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, ran_s REAL,
  result TEXT NOT NULL DEFAULT 'running', note TEXT,
  frames INTEGER, hitches INTEGER, hangs INTEGER, avg_fps REAL, min_second_fps REAL,
  temp_max REAL, clock_avg REAL, power_avg REAL, throttle TEXT, fps_series TEXT, series_exact INTEGER
);
CREATE TABLE IF NOT EXISTS stability_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, driver_version TEXT NOT NULL,
  leg_id INTEGER REFERENCES stability_legs(id), perf_run_id INTEGER REFERENCES runs(id),
  at INTEGER NOT NULL, kind TEXT NOT NULL, severity TEXT NOT NULL, source TEXT, event_id INTEGER, message TEXT
);
CREATE INDEX IF NOT EXISTS stability_events_driver ON stability_events(driver_version);
CREATE TABLE IF NOT EXISTS session_logs (session_id INTEGER NOT NULL, at INTEGER NOT NULL, message TEXT NOT NULL);
-- Watch a game (1.1.0): one row per watch, never on the leaderboard.
CREATE TABLE IF NOT EXISTS watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, ended_at INTEGER, exe TEXT, name TEXT,
  driver_version TEXT, gpu_name TEXT, ended_how TEXT, duration_s REAL, frames INTEGER,
  avg_fps REAL, p1_low REAL, p01_low REAL, steady_pct REAL, smooth_gpu INTEGER, refresh_hz REAL, present_mode TEXT, detect_v INTEGER, temp_max REAL, frame_gen INTEGER,
  pauses TEXT, slow_frames TEXT, pacing TEXT, clues TEXT, deep TEXT, frame_times BLOB
);
CREATE INDEX IF NOT EXISTS session_logs_session ON session_logs(session_id);
`;

const RUN_COLUMNS = {
  sessionId: 'session_id', driverVersion: 'driver_version', benchKey: 'bench_key', benchName: 'bench_name',
  runIndex: 'run_index', isWarmup: 'is_warmup', valid: 'valid', startedAt: 'started_at', error: 'error', source: 'source',
  frames: 'frames', durationS: 'duration_s', avgFps: 'avg_fps', minFps: 'min_fps', maxFps: 'max_fps',
  p1Low: 'p1_low', p01Low: 'p01_low', p1LowAvg: 'p1_low_avg', p01LowAvg: 'p01_low_avg',
  spikes: 'spikes', hitches: 'hitches', longestFrameMs: 'longest_frame_ms',
  runtime: 'runtime', presentMode: 'present_mode', exitCode: 'exit_code',
  gpuClockAvg: 'gpu_clock_avg', gpuClockMin: 'gpu_clock_min', tempMax: 'temp_max', powerAvg: 'power_avg', utilAvg: 'util_avg', throttle: 'throttle',
  warning: 'warning',
  toolResult: 'tool_result',
  frameTimes: 'frame_times',
  capped: 'capped',
  // Where the counted part started (shared/startdetect.cjs): seconds from launch
  // to the benchmark's start signal, seconds from there to steady frames, and how.
  startSignalS: 'start_signal_s', startWaitS: 'start_wait_s', startHow: 'start_how',
  // A run you left out (Leaderboard → driver → runs): kept and listed, but not
  // in the scores, the charts or the frame-time graphs.
  leftOut: 'left_out',
  // How the counted part was found (shared/method.cjs): 1 = 5 s after the start
  // signal (before 1.0.6, and its fallback), 2 = once frames were steady.
  method: 'method',
  // Seconds from launch to the benchmark's first frame (the "took longer than
  // usual" check compares it with this benchmark's earlier runs).
  firstFrameS: 'first_frame_s',
  // Smoothness (shared/smoothness.cjs, 1.0.8): % of frames within 20% of the
  // surrounding second's typical frame, the slow frames with what was seen at
  // each (labelled later, across the test's runs), and whether PresentMon gave
  // GPU busy numbers.
  steadyPct: 'steady_pct',
  slowFrames: 'slow_frames',
  smoothGpu: 'smooth_gpu',
  // What else happened on the PC during the counted part (1.0.9, for the
  // Stutters list): { busy, windows, events }, each [{ atS, ... }] with atS in
  // seconds from the counted part's start. See runner.cjs runClues.
  clues: 'clues',
  // 1.1.0 (shared/smoothness.cjs): stretches of uneven pacing [{ atS, endS,
  // swings, maxSwingMs }], which slow-frame rules the saved slow frames follow
  // (DETECT_VERSION; empty = 1.0.8's 2.5× rule, worked out again once), and the
  // screen's refresh rate during the run (empty for older runs).
  pacing: 'pacing',
  detectV: 'detect_v',
  refreshHz: 'refresh_hz',
  // 1.1.0 deep tracing (shared/deep.cjs deepForRun): its verdict on each slow
  // frame, or { ok: false, error } when it couldn't run; empty when it was off.
  deep: 'deep',
};

// Read only when asked for (frameTimes, slowFrames, runClues), never in the run list.
const BIG_COLUMNS = ['frameTimes', 'slowFrames', 'clues', 'pacing', 'deep'];

// Slow frames are saved as compact rows: [atS, ms, typicalMs, gpuBusy, side, clock, usualClock, reasons].
const SIDES = [null, 'gpu', 'game', 'unknown'];
function packSlow(list) {
  if (!Array.isArray(list)) return null;
  const r1 = (v, d) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
  return JSON.stringify(list.map((s) => [r1(s.atS, 3), r1(s.ms, 2), r1(s.typicalMs, 3), r1(s.gpuBusy, 2), Math.max(0, SIDES.indexOf(s.side)), r1(s.clock, 0), r1(s.usualClock, 0), s.reasons || null]));
}
function unpackSlow(text) {
  if (!text) return null;
  try {
    return JSON.parse(text).map(([atS, ms, typicalMs, gpuBusy, side, clock, usualClock, reasons]) => ({ atS, ms, typicalMs, gpuBusy, side: SIDES[side] || null, clock, usualClock, reasons }));
  } catch { return null; }
}

// Watch a game (1.1.0): camelCase → column. JSON columns are parsed on the way out.
const WATCH_COLUMNS = {
  startedAt: 'started_at', endedAt: 'ended_at', exe: 'exe', name: 'name', driverVersion: 'driver_version', gpuName: 'gpu_name',
  endedHow: 'ended_how', durationS: 'duration_s', frames: 'frames', avgFps: 'avg_fps', p1Low: 'p1_low', p01Low: 'p01_low',
  steadyPct: 'steady_pct', smoothGpu: 'smooth_gpu', refreshHz: 'refresh_hz', presentMode: 'present_mode', detectV: 'detect_v', tempMax: 'temp_max',
  frameTimes: 'frame_times', slowFrames: 'slow_frames', pacing: 'pacing', pauses: 'pauses', clues: 'clues', deep: 'deep',
  // Frame generation was on: frameTimes are the times between frames reaching the screen. null: not known.
  frameGen: 'frame_gen',
  leftOutPct: 'left_out_pct',
};
const WATCH_BIG = ['frameTimes', 'slowFrames', 'pacing', 'clues', 'deep'];
const WATCH_JSON = ['pacing', 'pauses', 'clues', 'deep'];
function parseJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

// Columns added after the first release of a table.
const MIGRATIONS = [
  ['runs', 'warning', 'TEXT'], ['runs', 'tool_result', 'TEXT'], ['sessions', 'os_build', 'TEXT'],
  // Runs from before the flag: capped if their warning said so.
  ['runs', 'capped', 'INTEGER', "UPDATE runs SET capped = CASE WHEN warning LIKE 'FPS looks capped%' THEN 1 ELSE 0 END"],
  // Stress legs from before 2026-12-08 counted frames by when they were reported (see smoothSeries).
  ['stability_legs', 'series_exact', 'INTEGER'],
  // A test you left out of the results (Leaderboard → driver → Tests): its runs are kept but don't count.
  ['sessions', 'excluded', 'INTEGER'],
  ['runs', 'start_signal_s', 'REAL'], ['runs', 'start_wait_s', 'REAL'], ['runs', 'start_how', 'TEXT'],
  ['runs', 'left_out', 'INTEGER'],
  ['runs', 'method', 'INTEGER', "UPDATE runs SET method = CASE WHEN start_how = 'steady' THEN 2 ELSE 1 END"],
  ['runs', 'first_frame_s', 'REAL'],
  ['runs', 'steady_pct', 'REAL'], ['runs', 'slow_frames', 'TEXT'], ['runs', 'smooth_gpu', 'INTEGER'],
  ['runs', 'clues', 'TEXT'],
  ['runs', 'pacing', 'TEXT'], ['runs', 'detect_v', 'INTEGER'], ['runs', 'refresh_hz', 'REAL'], ['runs', 'deep', 'TEXT'],
  ['watches', 'frame_gen', 'INTEGER'], ['watches', 'left_out_pct', 'REAL'],
];

function toBlob(frameTimes) {
  if (!frameTimes || frameTimes.length === 0) return null;
  return new Uint8Array(Float32Array.from(frameTimes).buffer);
}

class ResultsDb {
  constructor(file) {
    this.db = new DatabaseSync(file, { timeout: 1000 }); // another program holding the file for a moment (a backup) isn't an error
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    for (const [table, col, type, backfill] of MIGRATIONS) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      if (cols.includes(col)) continue;
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
      if (backfill) this.db.exec(backfill);
    }
  }

  close() { this.db.close(); }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }

  setSetting(key, value) {
    if (value === null || value === undefined) this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  // --- installers (driver folder checklist cache) ---
  getInstaller(path) {
    return this.db.prepare('SELECT * FROM installers WHERE path = ?').get(path) || null;
  }

  upsertInstaller(i) {
    this.db.prepare(`INSERT INTO installers (path, size, mtime, version, file_sig, file_signer, file_sig_status, driver_sig, driver_signer, scanned_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, version = excluded.version,
        file_sig = excluded.file_sig, file_signer = excluded.file_signer, file_sig_status = excluded.file_sig_status,
        driver_sig = excluded.driver_sig, driver_signer = excluded.driver_signer, scanned_at = excluded.scanned_at`)
      .run(i.path, i.size, i.mtime, i.version, i.fileSig, i.fileSigner, i.fileSigStatus, i.driverSig, i.driverSigner, Date.now());
  }

  // --- sessions ---
  startSession(driverVersion, gpuName, osBuild = null) {
    const r = this.db.prepare('INSERT INTO sessions (driver_version, gpu_name, started_at, os_build) VALUES (?, ?, ?, ?)').run(driverVersion, gpuName, Date.now(), osBuild);
    return Number(r.lastInsertRowid);
  }

  listSessions() {
    return this.db.prepare(`SELECT id, driver_version AS driverVersion, gpu_name AS gpuName, started_at AS startedAt, ended_at AS endedAt, status, note, os_build AS osBuild, COALESCE(excluded, 0) AS excluded,
      (SELECT COUNT(*) FROM session_logs l WHERE l.session_id = sessions.id) AS logLines FROM sessions ORDER BY started_at`).all()
      .map((s) => ({ ...s, excluded: !!s.excluded }));
  }

  // How long this benchmark (with these settings) usually takes to draw its
  // first frame on this PC: the median of its last 10 good runs, or null.
  usualFirstFrame(benchKey) {
    const v = this.db.prepare('SELECT first_frame_s AS s FROM runs WHERE bench_key = ? AND valid = 1 AND first_frame_s IS NOT NULL ORDER BY id DESC LIMIT 10')
      .all(benchKey).map((r) => r.s).sort((a, b) => a - b);
    if (!v.length) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  }

  // --- a test's log: every line, as shown on the Run test page ---
  addLog(sessionId, at, message) {
    this.db.prepare('INSERT INTO session_logs (session_id, at, message) VALUES (?, ?, ?)').run(sessionId, at, String(message));
  }

  sessionLog(sessionId) {
    return this.db.prepare('SELECT at, message FROM session_logs WHERE session_id = ? ORDER BY rowid').all(sessionId).map((l) => ({ ...l }));
  }

  // The newest test that has a saved log: { id, lines } or null.
  lastSessionLog() {
    const row = this.db.prepare('SELECT session_id AS id FROM session_logs ORDER BY rowid DESC LIMIT 1').get();
    return row ? { id: row.id, lines: this.sessionLog(row.id) } : null;
  }

  setSessionExcluded(id, excluded) {
    return this.db.prepare('UPDATE sessions SET excluded = ? WHERE id = ?').run(excluded ? 1 : 0, id).changes > 0;
  }

  endSession(id, status, note = null) {
    this.db.prepare('UPDATE sessions SET ended_at = ?, status = ?, note = ? WHERE id = ?').run(Date.now(), status, note, id);
  }

  // A session whose driver changed part-way: none of its runs count.
  invalidateSession(id, reason) {
    this.db.prepare('UPDATE runs SET valid = 0, error = COALESCE(error, ?) WHERE session_id = ?').run(reason, id);
    this.endSession(id, 'invalid', reason);
  }

  // --- runs ---
  insertRun(run) {
    const cols = Object.keys(RUN_COLUMNS).filter((k) => run[k] !== undefined);
    const values = cols.map((k) => {
      if (k === 'frameTimes') return toBlob(run[k]);
      if (k === 'slowFrames') return packSlow(run[k]);
      if (k === 'clues' || k === 'pacing' || k === 'deep') return run[k] ? JSON.stringify(run[k]) : null;
      if (typeof run[k] === 'boolean') return run[k] ? 1 : 0;
      return run[k];
    });
    const sql = `INSERT INTO runs (${cols.map((k) => RUN_COLUMNS[k]).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
    return Number(this.db.prepare(sql).run(...values).lastInsertRowid);
  }

  /**
   * All runs (or one) without raw frame times or slow frames, camelCase.
   * All runs are read once and kept until the results file changes: columns
   * stored after a run's frame times (added in later versions) make SQLite
   * walk the frame times' pages to reach them, about 50 µs a run. Each call
   * gets its own copies, so callers can change them freely.
   */
  listRuns(id = null) {
    if (id !== null) return this.readRuns(id);
    // Rows inserted, changed or deleted through this connection (the app's only one).
    const stamp = this.db.prepare('SELECT total_changes() AS n').get().n;
    if (!this.runsCache || this.runsCache.stamp !== stamp) this.runsCache = { stamp, rows: this.readRuns(null) };
    return this.runsCache.rows.map((r) => ({ ...r }));
  }

  readRuns(id) {
    const cols = Object.entries(RUN_COLUMNS).filter(([k]) => !BIG_COLUMNS.includes(k));
    const sql = `SELECT id, ${cols.map(([, c]) => c).join(', ')} FROM runs ${id === null ? '' : 'WHERE id = ?'} ORDER BY started_at`;
    const rows = id === null ? this.db.prepare(sql).all() : this.db.prepare(sql).all(id);
    return rows.map((row) => {
      const out = { id: row.id };
      for (const [k, c] of cols) out[k] = row[c];
      out.isWarmup = !!out.isWarmup;
      out.valid = !!out.valid;
      out.capped = !!out.capped;
      out.leftOut = !!out.leftOut;
      out.smoothGpu = !!out.smoothGpu;
      return out;
    });
  }

  // Smoothness for a run from before 1.0.8, worked out later from its saved frame times.
  setSmoothness(runId, { steadyPct, slowFrames, smoothGpu, pacing = null, detectV = null }) {
    this.db.prepare('UPDATE runs SET steady_pct = ?, slow_frames = ?, smooth_gpu = ?, pacing = ?, detect_v = ? WHERE id = ?')
      .run(steadyPct, packSlow(slowFrames), smoothGpu ? 1 : 0, pacing ? JSON.stringify(pacing) : null, detectV, runId);
  }

  // A run's clues (see RUN_COLUMNS), or null for runs from before 1.0.9.
  runClues(runId) {
    const row = this.db.prepare('SELECT clues FROM runs WHERE id = ?').get(runId);
    if (!row || !row.clues) return null;
    try { return JSON.parse(row.clues); } catch { return null; }
  }

  // A run's deep-tracing result (see RUN_COLUMNS), or null.
  runDeep(runId) {
    const row = this.db.prepare('SELECT deep FROM runs WHERE id = ?').get(runId);
    if (!row || !row.deep) return null;
    try { return JSON.parse(row.deep); } catch { return null; }
  }

  // A run's slow frames as saved (unlabelled), or null for runs from before 1.0.8.
  slowFrames(runId) {
    const row = this.db.prepare('SELECT slow_frames FROM runs WHERE id = ?').get(runId);
    return row ? unpackSlow(row.slow_frames) : null;
  }

  // A run's stretches of uneven pacing as saved, or null (before 1.1.0).
  pacing(runId) {
    const row = this.db.prepare('SELECT pacing FROM runs WHERE id = ?').get(runId);
    if (!row || !row.pacing) return null;
    try { return JSON.parse(row.pacing); } catch { return null; }
  }

  getRun(runId) {
    return this.listRuns(runId)[0] || null;
  }

  setRunLeftOut(id, leftOut) {
    return this.db.prepare('UPDATE runs SET left_out = ? WHERE id = ?').run(leftOut ? 1 : 0, id).changes > 0;
  }

  /**
   * Deletes runs for good, frame times included. A stability event during one
   * (say the driver crashed) is kept, as it still says how the driver did.
   */
  deleteRuns(ids) {
    const del = this.db.prepare('DELETE FROM runs WHERE id = ?');
    const unlink = this.db.prepare('UPDATE stability_events SET perf_run_id = NULL WHERE perf_run_id = ?');
    let n = 0;
    this.db.exec('BEGIN');
    try {
      for (const id of ids) { unlink.run(id); n += Number(del.run(id).changes); }
      this.db.exec('COMMIT');
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
    return n;
  }

  // A test's benchmark runs, and the test itself unless a stability test ran in it.
  deleteSession(id) {
    const ids = this.db.prepare('SELECT id FROM runs WHERE session_id = ?').all(id).map((r) => r.id);
    const n = this.deleteRuns(ids);
    const legs = this.db.prepare('SELECT COUNT(*) AS n FROM stability_legs WHERE session_id = ?').get(id).n;
    if (!legs) {
      this.db.prepare('DELETE FROM session_logs WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    }
    return n;
  }

  frameTimes(runId) {
    const row = this.db.prepare('SELECT frame_times FROM runs WHERE id = ?').get(runId);
    if (!row || !row.frame_times) return [];
    const buf = row.frame_times;
    return Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
  }

  // --- Watch a game (1.1.0) ---
  insertWatch(w) {
    const cols = Object.keys(WATCH_COLUMNS).filter((k) => w[k] !== undefined);
    const values = cols.map((k) => {
      if (k === 'frameTimes') return toBlob(w[k]);
      if (k === 'slowFrames') return packSlow(w[k]);
      if (WATCH_JSON.includes(k)) return w[k] ? JSON.stringify(w[k]) : null;
      if (typeof w[k] === 'boolean') return w[k] ? 1 : 0;
      return w[k];
    });
    const sql = `INSERT INTO watches (${cols.map((k) => WATCH_COLUMNS[k]).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
    return Number(this.db.prepare(sql).run(...values).lastInsertRowid);
  }

  // Every watch (or one), newest first, without frame times and other long
  // columns. Kept until something in the database changes, here (as listRuns)
  // or through another connection.
  listWatches(id = null) {
    if (id !== null) return this.readWatches(id);
    const stamp = `${this.db.prepare('SELECT total_changes() AS n').get().n} ${this.db.prepare('PRAGMA data_version').get().data_version}`;
    if (!this.watchesCache || this.watchesCache.stamp !== stamp) this.watchesCache = { stamp, rows: this.readWatches(null) };
    return this.watchesCache.rows.map((w) => ({ ...w }));
  }

  readWatches(id) {
    const cols = Object.entries(WATCH_COLUMNS).filter(([k]) => !WATCH_BIG.includes(k));
    const sql = `SELECT id, ${cols.map(([, c]) => c).join(', ')} FROM watches ${id === null ? '' : 'WHERE id = ?'} ORDER BY started_at DESC`;
    const rows = id === null ? this.db.prepare(sql).all() : this.db.prepare(sql).all(id);
    return rows.map((row) => {
      const out = { id: row.id };
      for (const [k, c] of cols) out[k] = WATCH_JSON.includes(k) ? parseJson(row[c]) : row[c];
      out.smoothGpu = !!out.smoothGpu;
      out.frameGen = out.frameGen === null ? null : !!out.frameGen;
      return out;
    });
  }

  getWatch(id) {
    return this.listWatches(Number(id))[0] || null;
  }

  // A watch's long columns: frameTimes (empty with frames: false), slowFrames, pacing, clues, deep.
  watchData(id, { frames = true } = {}) {
    const row = this.db.prepare(`SELECT ${frames ? 'frame_times, ' : ''}slow_frames, pacing, clues, deep FROM watches WHERE id = ?`).get(Number(id));
    if (!row) return null;
    const buf = row.frame_times;
    return {
      frameTimes: buf ? Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)) : [],
      slowFrames: unpackSlow(row.slow_frames) || [],
      pacing: parseJson(row.pacing) || [],
      clues: parseJson(row.clues),
      deep: parseJson(row.deep),
    };
  }

  deleteWatch(id) {
    return this.db.prepare('DELETE FROM watches WHERE id = ?').run(Number(id)).changes > 0;
  }

  // --- stability ---
  startStabilityLeg(l) {
    const r = this.db.prepare(`INSERT INTO stability_legs (session_id, driver_version, bench_key, bench_name, preset, planned_s, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(l.sessionId, l.driverVersion, l.benchKey, l.benchName, l.preset, l.plannedS, l.startedAt);
    return Number(r.lastInsertRowid);
  }

  endStabilityLeg(id, r) {
    const n = (v) => (v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? null : v);
    this.db.prepare(`UPDATE stability_legs SET ended_at = ?, ran_s = ?, result = ?, note = ?, frames = ?, hitches = ?, hangs = ?,
      avg_fps = ?, min_second_fps = ?, temp_max = ?, clock_avg = ?, power_avg = ?, throttle = ?, fps_series = ?, series_exact = ? WHERE id = ?`)
      .run(n(r.endedAt), n(r.ranS), r.result, n(r.note), n(r.frames), n(r.hitches), n(r.hangs), n(r.avgFps), n(r.minSecondFps),
        n(r.tempMax), n(r.clockAvg), n(r.powerAvg), n(r.throttle), r.fpsSeries ? JSON.stringify(r.fpsSeries) : null, r.seriesExact ? 1 : 0, id);
  }

  insertStabilityEvents(events) {
    const stmt = this.db.prepare(`INSERT INTO stability_events (session_id, driver_version, leg_id, perf_run_id, at, kind, severity, source, event_id, message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const e of events) {
      stmt.run(e.sessionId ?? null, e.driverVersion, e.legId ?? null, e.perfRunId ?? null, Math.round(e.at), e.kind, e.severity, e.source ?? null, e.eventId ?? null, e.message ?? null);
    }
  }

  listStabilityLegs(version = null) {
    const sql = `SELECT id, session_id AS sessionId, driver_version AS driverVersion, bench_key AS benchKey, bench_name AS benchName, preset,
      planned_s AS plannedS, started_at AS startedAt, ended_at AS endedAt, ran_s AS ranS, result, note, frames, hitches, hangs,
      avg_fps AS avgFps, min_second_fps AS minSecondFps, temp_max AS tempMax, clock_avg AS clockAvg, power_avg AS powerAvg, throttle,
      series_exact AS seriesExact
      FROM stability_legs ${version ? 'WHERE driver_version = ?' : ''} ORDER BY started_at`;
    return version ? this.db.prepare(sql).all(version) : this.db.prepare(sql).all();
  }

  fpsSeries(legId) {
    const row = this.db.prepare('SELECT fps_series FROM stability_legs WHERE id = ?').get(legId);
    return row && row.fps_series ? JSON.parse(row.fps_series) : [];
  }

  listStabilityEvents(version = null) {
    const sql = `SELECT id, session_id AS sessionId, driver_version AS driverVersion, leg_id AS legId, perf_run_id AS perfRunId, at, kind, severity,
      source, event_id AS eventId, message FROM stability_events ${version ? 'WHERE driver_version = ?' : ''} ORDER BY at`;
    return version ? this.db.prepare(sql).all(version) : this.db.prepare(sql).all();
  }

  // Legs and sessions left "running" by an app that closed or a PC that crashed.
  unfinishedLegs() {
    return this.listStabilityLegs().filter((l) => l.result === 'running');
  }

  // One test, or all of them.
  markUnfinishedSessions(id = null) {
    this.db.prepare("UPDATE sessions SET status = 'interrupted', ended_at = COALESCE(ended_at, started_at) WHERE status = 'running' AND (? IS NULL OR id = ?)").run(id, id);
  }
}

module.exports = { ResultsDb };
