'use strict';

// Drivers ranked on the same benchmarks, and stalls that only one run had.

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLeaderboard } = require('../shared/scoring.cjs');
const { findStalls, compareStalls, stallNote } = require('../shared/stalls.cjs');

let n = 0;
const run = (v, key, fps, o = {}) => ({
  id: ++n, isWarmup: false, valid: true, capped: false, driverVersion: v, benchKey: key, benchName: key.toUpperCase(), sessionId: 1, runIndex: 1, startedAt: n,
  avgFps: fps, p1Low: fps * 0.9, p01Low: fps * 0.8, minFps: 1, maxFps: fps * 1.2, p1LowAvg: fps * 0.85, p01LowAvg: fps * 0.75, ...o,
});
const three = (v, key, fps) => [run(v, key, fps), run(v, key, fps), run(v, key, fps)];

test('every driver is ranked on the benchmarks they all have', () => {
  const runs = [
    ...three('600.00', 'a', 100), ...three('600.00', 'b', 100), ...three('600.00', 'extra', 100),
    ...three('610.00', 'a', 102), ...three('610.00', 'b', 102), ...three('610.00', 'extra', 150), // great on the extra one
    ...three('620.00', 'a', 104), ...three('620.00', 'b', 104), // never ran it
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  const row = (v) => lb.rows.find((r) => r.version === v);
  // Without this, 610.00 would rank first on its extra benchmark.
  assert.deepEqual(lb.rows.map((r) => r.version), ['620.00', '610.00', '600.00']);
  assert.equal(row('610.00').sharedBenches, 2);
  assert.ok(Math.abs(row('610.00').score - 102) < 0.01);
  const extra = row('610.00').benches.find((b) => b.key === 'extra');
  assert.equal(extra.ranked, false);
  assert.ok(extra.score > 140, 'still shown');
  assert.deepEqual(lb.ranking.on.map((b) => b.key), ['a', 'b']);
  assert.deepEqual(lb.ranking.left, [{ key: 'extra', name: 'EXTRA', missingOn: ['620.00'] }]);
  assert.deepEqual(lb.ranking.incomplete, []);
});

test('the same benchmarks everywhere: nothing changes and nothing is said', () => {
  const runs = [...three('600.00', 'a', 100), ...three('610.00', 'a', 103)];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  assert.ok(Math.abs(lb.rows[0].score - 103) < 0.01);
  assert.deepEqual(lb.ranking.left, []);
  assert.ok(lb.rows.every((r) => r.benches.every((b) => b.ranked)));
});

test('a driver with nothing in common with the rest is left out, never the baseline', () => {
  const runs = [
    ...three('600.00', 'a', 100), ...three('600.00', 'b', 100),
    ...three('610.00', 'a', 101), ...three('610.00', 'b', 101),
    ...three('620.00', 'b', 120),
    ...three('630.00', 'a', 130),
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  const row = (v) => lb.rows.find((r) => r.version === v);
  // 620 and 630 share nothing: the one with the fewest (a tie, so the older) goes first,
  // then the other still has 'a' with everyone left.
  assert.equal(row('620.00').status, 'incomplete');
  assert.equal(row('620.00').rank, null);
  assert.equal(Number.isNaN(row('620.00').score), true);
  assert.equal(row('630.00').rank, 1);
  assert.deepEqual(lb.ranking.incomplete, [{ version: '620.00', has: ['B'] }]);
  assert.deepEqual(lb.ranking.on.map((b) => b.key), ['a']);
  assert.equal(row('600.00').status, 'baseline');
});

// --- stalls -------------------------------------------------------------------

// 60 s at 200 FPS, with slow frames added at the given seconds.
function frames(stallsAt, ms = 80) {
  const ft = [];
  let t = 0;
  const left = [...stallsAt];
  while (t < 60000) {
    if (left.length && t >= left[0] * 1000) { ft.push(ms); t += ms; left.shift(); continue; }
    ft.push(5);
    t += 5;
  }
  return ft;
}

test('stalls: slow frames are found, and close ones are one stall', () => {
  const s = findStalls(frames([10, 10.2, 30]));
  assert.equal(s.length, 2);
  assert.deepEqual([s[0].frames, Math.round(s[0].t), s[0].worstMs], [2, 10, 80]);
  assert.equal(Math.round(s[1].t), 30);
  assert.deepEqual(findStalls(frames([])), []);
  // 14 ms at a 5 ms typical frame: under the 3× and +12 ms bar.
  assert.deepEqual(findStalls(frames([20], 14)), []);
  assert.deepEqual(findStalls([]), []);
});

test('stalls: the same point in other runs is part of the benchmark; one run only is a one-off', () => {
  const [a, b, c] = compareStalls([findStalls(frames([10, 30])), findStalls(frames([10.8, 45])), findStalls(frames([10]))]);
  assert.deepEqual(a.map((s) => [Math.round(s.t), s.inOthers, s.oneOff]), [[10, 2, false], [30, 0, true]]);
  assert.deepEqual(b.map((s) => [Math.round(s.t), s.inOthers, s.oneOff]), [[11, 2, false], [45, 0, true]]);
  assert.equal(c[0].others, 2);
  assert.deepEqual(compareStalls([findStalls(frames([5]))])[0][0].oneOff, false, 'one run alone: nothing to compare');
});

test('stall note: only for a run whose 0.1% low is well below the others because of its own stalls', () => {
  const lists = compareStalls([findStalls(frames([10])), findStalls(frames([10])), findStalls(frames([10, 41, 52]))]);
  const runs = [{ runIndex: 1, p01Low: 150, stalls: lists[0] }, { runIndex: 2, p01Low: 140, stalls: lists[1] }, { runIndex: 3, p01Low: 26.6, stalls: lists[2] }];
  assert.equal(stallNote(runs), 'In run 3, the 0.1% low (26.6) is well below the other runs’ (140–150). It had 2 stalls the other runs didn’t (at 0:41, 0:52, up to 80 ms), so most likely something else on the PC interrupted it. The score uses the median of the runs, so this one run doesn’t change it.');
  // Two runs: the median is their average, so it does matter.
  assert.match(stallNote([runs[0], runs[2]].map((r, i) => ({ ...r, stalls: compareStalls([lists[0], lists[2]])[i] }))), /Test this driver again/);
  // Low, but the stalls are the benchmark's own (every run has them): no note.
  const same = compareStalls([findStalls(frames([10])), findStalls(frames([10])), findStalls(frames([10]))]);
  assert.equal(stallNote(runs.map((r, i) => ({ ...r, stalls: same[i] }))), null);
  assert.equal(stallNote([runs[0]]), null);
});

// --- retest unsure benchmarks ---------------------------------------------------

const { unsureBenches } = require('../shared/scoring.cjs');
const spread = (v, key, fps, pcts) => pcts.map((p) => run(v, key, fps * (1 + p / 100)));

test('retest: noisy benchmarks and close calls this driver’s own runs make unsure', () => {
  const runs = [
    ...three('600.00', 'a', 100), ...three('600.00', 'b', 100),
    // 610: steady on a, noisy on b; level with 600 overall.
    ...spread('610.00', 'a', 100.2, [0, 0.1, -0.1]), ...spread('610.00', 'b', 100, [-4, 0, 4]),
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  const u = unsureBenches(lb, '610.00');
  // a: steady on both drivers, a real tie; b: this driver's runs disagree.
  assert.deepEqual(u.retest.map((b) => [b.key, b.why]), [['b', ['noisy', 'close']]]);
  assert.equal(u.retest[0].vs, '600.00');
  assert.equal(u.elsewhere, null);
});

test('retest: when the other driver’s runs are the noisy ones, say so instead', () => {
  const runs = [
    ...three('600.00', 'a', 100),
    ...spread('610.00', 'a', 100, [-15, 0, 15]), // very noisy, so too close to call with the baseline
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  assert.equal(lb.best.tooCloseWith != null || lb.rows.find((r) => r.version === '610.00').tie, true);
  const onBaseline = unsureBenches(lb, '600.00');
  assert.deepEqual(onBaseline.retest, []);
  assert.deepEqual(onBaseline.elsewhere, { version: '610.00', names: ['A'] });
  assert.deepEqual(unsureBenches(lb, '610.00').retest.map((b) => b.why), [['noisy', 'close']]);
  assert.deepEqual(unsureBenches(lb, '999.99'), { retest: [], elsewhere: null });
});

test('retest: a clear result needs nothing', () => {
  const lb = buildLeaderboard({ runs: [...three('600.00', 'a', 100), ...three('610.00', 'a', 110)], baseline: '600.00' });
  assert.deepEqual(unsureBenches(lb, '610.00'), { retest: [], elsewhere: null });
});

// --- leaving a test out -------------------------------------------------------------

test('a test can be left out and counted again; older databases get the column', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { ResultsDb } = require('../main/db.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdt-excl-'));
  const db = new ResultsDb(path.join(dir, 'r.db'));
  const a = db.startSession('600.00', 'GPU');
  const b = db.startSession('600.00', 'GPU');
  assert.deepEqual(db.listSessions().map((s) => s.excluded), [false, false]);
  assert.equal(db.setSessionExcluded(b, true), true);
  assert.deepEqual(db.listSessions().map((s) => [s.id, s.excluded]), [[a, false], [b, true]]);
  db.setSessionExcluded(b, false);
  assert.equal(db.listSessions()[1].excluded, false);
  assert.equal(db.setSessionExcluded(999, true), false);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('retest: two steady drivers within the smallest noise are a real tie, nothing to retest', () => {
  const runs = [...three('600.00', 'a', 100), ...spread('610.00', 'a', 100.2, [0, 0.2, -0.2])];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  assert.equal(lb.rows.find((r) => r.version === '610.00').tie, true);
  assert.deepEqual(unsureBenches(lb, '610.00'), { retest: [], elsewhere: null });
});
