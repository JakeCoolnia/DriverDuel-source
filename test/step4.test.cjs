'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fpsOverTime, representativeRun } = require('../shared/frametimes.cjs');
const { driftCheck, driftBetweenSessions, normalizeRemindDays } = require('../shared/drift.cjs');
const { buildLeaderboard, normalizeWeights, DEFAULT_WEIGHTS } = require('../shared/scoring.cjs');
const { ResultsDb } = require('../main/db.cjs');

const DAY = 86400000;

// --- frame-time graph data -----------------------------------------------------

test('FPS over time: one point a second, each the average FPS of its frames', () => {
  // 60 s at 200 FPS, with one 80 ms stutter at about 20 s.
  const ft = Array(12000).fill(5);
  ft[4000] = 80;
  const s = fpsOverTime(ft);
  assert.equal(s.stepS, 1);
  assert.ok(s.t.length >= 59 && s.t.length <= 61);
  assert.ok(Math.abs(s.durationS - (11999 * 5 + 80) / 1000) < 1e-9);
  // Steady seconds read 200 FPS; the stutter's second reads lower and keeps its slowest frame.
  assert.ok(s.fps.filter((v) => Math.abs(v - 200) < 0.01).length >= s.fps.length - 2);
  const k = s.slowMs.indexOf(80);
  assert.ok(k >= 0);
  assert.ok(s.fps[k] < 200);
  // Times run forward and end at the end of the run.
  for (let i = 1; i < s.t.length; i++) assert.ok(s.t[i] > s.t[i - 1]);
  assert.ok(Math.abs(s.t[s.t.length - 1] - s.durationS) < 0.01);
});

test('FPS over time: short runs get half-second steps, long ones never pass 600 points', () => {
  assert.equal(fpsOverTime(Array(2000).fill(10)).stepS, 0.5); // 20 s
  const long = fpsOverTime(Array(150000).fill(10)); // 1500 s
  assert.equal(long.stepS, 3);
  assert.ok(long.t.length <= 600);
});

test('FPS over time: empty, tiny and bad input', () => {
  assert.deepEqual(fpsOverTime([]).t, []);
  assert.deepEqual(fpsOverTime(null).t, []);
  assert.equal(fpsOverTime([16.7, NaN, -1, 16.7]).t.length, 1);
  // One very long frame covering several steps doesn't make empty points.
  const s = fpsOverTime([...Array(100).fill(10), 3000, ...Array(100).fill(10)]);
  assert.ok(s.fps.every(Number.isFinite));
  assert.equal(Math.max(...s.slowMs), 3000);
  assert.ok(Math.min(...s.fps) < 1);
});

test('representative run: the counted run closest to the median 1% low', () => {
  const runs = [
    { id: 1, valid: true, isWarmup: false, p1Low: 100, startedAt: 1 },
    { id: 2, valid: true, isWarmup: false, p1Low: 110, startedAt: 2 },
    { id: 3, valid: true, isWarmup: false, p1Low: 140, startedAt: 3 },
    { id: 4, valid: true, isWarmup: true, p1Low: 110, startedAt: 4 },
    { id: 5, valid: false, isWarmup: false, p1Low: 110, startedAt: 5 },
  ];
  assert.equal(representativeRun(runs).id, 2);
  assert.equal(representativeRun([]), null);
  assert.equal(representativeRun(runs.slice(3)), null);
});

// --- weights -------------------------------------------------------------------

test('weights: percentages or fractions, always adding up to 1', () => {
  assert.deepEqual(normalizeWeights({ p1Low: 50, avgFps: 30, p01Low: 20 }), { p1Low: 0.5, avgFps: 0.3, p01Low: 0.2 });
  const w = normalizeWeights({ p1Low: 1, avgFps: 1, p01Low: 2 });
  assert.equal(w.p01Low, 0.5);
  for (const bad of [null, 'x', {}, { p1Low: -1, avgFps: 50, p01Low: 51 }, { p1Low: 0, avgFps: 0, p01Low: 0 }, { p1Low: 'a', avgFps: 1, p01Low: 1 }]) {
    assert.deepEqual(normalizeWeights(bad), DEFAULT_WEIGHTS);
  }
});

let t0 = 1000;
function run(driverVersion, benchKey, m, extra = {}) {
  return {
    driverVersion, benchKey, benchName: benchKey, isWarmup: false, valid: true, startedAt: t0++, sessionId: 1,
    minFps: m.avg * 0.6, avgFps: m.avg, maxFps: m.avg * 1.3, p1Low: m.p1, p1LowAvg: m.p1, p01Low: m.p01, p01LowAvg: m.p01, ...extra,
  };
}
const three = (v, key, m, extra) => [run(v, key, m, extra), run(v, key, m, extra), run(v, key, m, extra)];

test('weights change the ranking: all-in on average FPS flips the order', () => {
  const runs = [
    ...three('600.00', 'fm', { avg: 100, p1: 100, p01: 100 }),
    ...three('610.00', 'fm', { avg: 95, p1: 110, p01: 100 }), // better lows, lower average
  ];
  const def = buildLeaderboard({ runs, baseline: '600.00' });
  assert.equal(def.rows[0].version, '610.00');
  const avgOnly = buildLeaderboard({ runs, baseline: '600.00', weights: { p1Low: 0, avgFps: 100, p01Low: 0 } });
  assert.equal(avgOnly.rows[0].version, '600.00');
  assert.ok(Math.abs(avgOnly.rows.find((r) => r.version === '610.00').score - 95) < 1e-9);
  assert.deepEqual(avgOnly.weights, { p1Low: 0, avgFps: 1, p01Low: 0 });
});

test('leaderboard benches carry each metric’s run range for the charts', () => {
  const runs = [run('600.00', 'fm', { avg: 100, p1: 90, p01: 80 }), run('600.00', 'fm', { avg: 104, p1: 92, p01: 81 }), run('600.00', 'fm', { avg: 102, p1: 91, p01: 79 })];
  const b = buildLeaderboard({ runs }).rows[0].benches[0];
  assert.deepEqual(b.range.avgFps, { min: 100, max: 104 });
  assert.deepEqual(b.range.p01Low, { min: 79, max: 81 });
});

// --- drift ----------------------------------------------------------------------

test('drift: a driver whose latest session moved more than noise is flagged', () => {
  const runs = [
    ...three('600.00', 'fm', { avg: 100, p1: 90, p01: 80 }, { sessionId: 1 }),
    ...three('600.00', 'fm', { avg: 99.5, p1: 85, p01: 80 }, { sessionId: 2 }), // 1% lows −5.6%
    ...three('610.00', 'fm', { avg: 100, p1: 90, p01: 80 }, { sessionId: 3 }),
    ...three('610.00', 'fm', { avg: 100.5, p1: 90.5, p01: 80 }, { sessionId: 4 }), // within 2%
  ];
  const d = driftBetweenSessions(runs);
  assert.equal(d.length, 1);
  assert.equal(d[0].version, '600.00');
  assert.ok(Math.abs(d[0].pct.p1Low - (85 / 90 - 1) * 100) < 1e-9);
  assert.equal(d[0].latestSession, 2);
});

test('drift: noisy runs raise the bar for calling it drift', () => {
  const runs = [
    run('600.00', 'fm', { avg: 100, p1: 80, p01: 70 }, { sessionId: 1 }),
    run('600.00', 'fm', { avg: 100, p1: 100, p01: 70 }, { sessionId: 1 }), // 22% spread
    run('600.00', 'fm', { avg: 100, p1: 85, p01: 70 }, { sessionId: 2 }), // −5.6% vs median 90, inside ±11%
  ];
  assert.equal(driftBetweenSessions(runs).length, 0);
});

test('drift reminder: old baseline with newer drivers tested, Windows updated, snooze, off', () => {
  const now = Date.UTC(2026, 11, 8);
  const runs = [
    ...three('600.00', 'fm', { avg: 100, p1: 90, p01: 80 }, { sessionId: 1, startedAt: now - 20 * DAY }),
    ...three('610.00', 'fm', { avg: 100, p1: 90, p01: 80 }, { sessionId: 2, startedAt: now - 2 * DAY }),
  ];
  const sessions = [{ id: 1, osBuild: '26300.7000' }, { id: 2, osBuild: '26300.7000' }];
  const r = driftCheck({ runs, sessions, baseline: '600.00', now, remindDays: 14, osBuild: '26300.7000' }).reminder;
  assert.equal(r.version, '600.00');
  assert.deepEqual(r.reasons, ['age']);
  assert.equal(r.days, 20);
  assert.equal(r.newerDrivers, 1);
  // Not old yet, but Windows changed since.
  const w = driftCheck({ runs, sessions, baseline: '600.00', now, remindDays: 30, osBuild: '26300.7100' }).reminder;
  assert.deepEqual(w.reasons, ['windows']);
  assert.equal(w.osBuildThen, '26300.7000');
  // Snoozed, switched off, or nothing newer to compare: no reminder.
  assert.equal(driftCheck({ runs, sessions, baseline: '600.00', now, remindDays: 14, snoozedUntil: now + DAY }).reminder, null);
  assert.equal(driftCheck({ runs, sessions, baseline: '600.00', now, remindDays: 0, osBuild: '1' }).reminder, null);
  assert.equal(driftCheck({ runs: runs.slice(0, 3), sessions, baseline: '600.00', now, remindDays: 14 }).reminder, null);
  assert.equal(driftCheck({ runs, sessions, baseline: null, now }).reminder, null);
});

test('drift reminder choices: only offered values, else 14 days', () => {
  assert.equal(normalizeRemindDays(0), 0);
  assert.equal(normalizeRemindDays('30'), 30);
  assert.equal(normalizeRemindDays(3), 14);
  assert.equal(normalizeRemindDays(undefined), 14);
});

// --- database ------------------------------------------------------------------

test('database: sessions keep the Windows build; older databases get the column', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdt-db4-'));
  const file = path.join(dir, 'r.db');
  // An older database without os_build.
  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, driver_version TEXT NOT NULL, gpu_name TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL DEFAULT 'running', note TEXT)");
  old.exec("INSERT INTO sessions (driver_version, started_at) VALUES ('600.00', 1)");
  old.close();
  const db = new ResultsDb(file);
  const id = db.startSession('610.00', 'GPU', '26300.7019');
  const list = db.listSessions();
  assert.equal(list.length, 2);
  assert.equal(list[0].osBuild, null);
  assert.equal(list.find((s) => s.id === id).osBuild, '26300.7019');
  const runId = db.insertRun({ sessionId: id, driverVersion: '610.00', benchKey: 'fm', benchName: 'fm', runIndex: 1, isWarmup: false, valid: true, startedAt: 5, avgFps: 100, frameTimes: [10, 10.5] });
  assert.equal(db.getRun(runId).avgFps, 100);
  assert.equal(db.getRun(999), null);
  assert.deepEqual(db.frameTimes(runId), [10, 10.5]);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
