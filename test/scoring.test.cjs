'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLeaderboard } = require('../shared/scoring.cjs');

let t0 = 1000;
function run(driverVersion, benchKey, m, extra = {}) {
  return {
    driverVersion, benchKey, benchName: benchKey, isWarmup: false, valid: true, startedAt: t0++,
    minFps: m.avg * 0.6, avgFps: m.avg, maxFps: m.avg * 1.3,
    p1Low: m.p1, p1LowAvg: m.p1 * 0.95, p01Low: m.p01, p01LowAvg: m.p01 * 0.9,
    ...extra,
  };
}
const three = (v, key, m) => [run(v, key, m), run(v, key, m), run(v, key, m)];

test('no runs: empty leaderboard, folder drivers need a test', () => {
  const lb = buildLeaderboard({ runs: [], knownVersions: ['626.10'] });
  assert.equal(lb.baseline, null);
  assert.equal(lb.best, null);
  assert.equal(lb.rows.length, 1);
  assert.equal(lb.rows[0].status, 'needs-test');
});

test('first tested driver is the suggested baseline', () => {
  const runs = [...three('621.24', 'fm', { avg: 200, p1: 150, p01: 120 }), ...three('626.10', 'fm', { avg: 200, p1: 150, p01: 120 })];
  const lb = buildLeaderboard({ runs });
  assert.equal(lb.baseline, '621.24');
  assert.equal(lb.suggested, true);
});

test('chosen baseline wins; untested choice falls back to suggestion', () => {
  const runs = [...three('621.24', 'fm', { avg: 200, p1: 150, p01: 120 }), ...three('626.10', 'fm', { avg: 210, p1: 160, p01: 125 })];
  assert.equal(buildLeaderboard({ runs, baseline: '626.10' }).baseline, '626.10');
  const lb = buildLeaderboard({ runs, baseline: '999.99' });
  assert.equal(lb.baseline, '621.24');
  assert.equal(lb.suggested, true);
});

test('score weights 1% lows 50 / avg 30 / 0.1% lows 20', () => {
  const runs = [
    ...three('600.00', 'fm', { avg: 100, p1: 100, p01: 100 }),
    ...three('610.00', 'fm', { avg: 100, p1: 110, p01: 100 }), // +10% 1% low only
    ...three('620.00', 'fm', { avg: 110, p1: 100, p01: 100 }), // +10% avg only
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  const byV = Object.fromEntries(lb.rows.map((r) => [r.version, r]));
  assert.ok(Math.abs(byV['610.00'].score - 105) < 1e-9);
  assert.ok(Math.abs(byV['620.00'].score - 103) < 1e-9);
  assert.equal(byV['600.00'].score, 100);
  assert.deepEqual(lb.rows.map((r) => r.version), ['610.00', '620.00', '600.00']);
  assert.equal(lb.best.version, '610.00');
  assert.equal(byV['610.00'].deltas.p1Low.tie, false);
});

test('min and max FPS never change the score', () => {
  const runs = [
    ...three('600.00', 'fm', { avg: 100, p1: 100, p01: 100 }),
    ...[1, 2, 3].map(() => run('610.00', 'fm', { avg: 100, p1: 100, p01: 100 }, { minFps: 1, maxFps: 9999 })),
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  const r = lb.rows.find((x) => x.version === '610.00');
  assert.ok(Math.abs(r.score - 100) < 1e-9);
});

test('differences inside run-to-run noise are a tie', () => {
  const runs = [
    run('600.00', 'fm', { avg: 100, p1: 100, p01: 100 }), run('600.00', 'fm', { avg: 104, p1: 104, p01: 104 }), run('600.00', 'fm', { avg: 98, p1: 98, p01: 98 }),
    ...three('610.00', 'fm', { avg: 101, p1: 101.5, p01: 101 }),
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  const r = lb.rows.find((x) => x.version === '610.00');
  assert.equal(r.tie, true);
  assert.equal(r.deltas.p1Low.tie, true);
});

test('noisy flag when counted runs differ by more than 3%', () => {
  const runs = [run('600.00', 'fm', { avg: 100, p1: 100, p01: 100 }), run('600.00', 'fm', { avg: 105, p1: 100, p01: 100 }), run('600.00', 'fm', { avg: 100, p1: 100, p01: 100 })];
  const lb = buildLeaderboard({ runs });
  assert.equal(lb.rows[0].benches[0].noisy, true);
});

test('warm-ups and failed runs are ignored', () => {
  const runs = [
    ...three('600.00', 'fm', { avg: 100, p1: 100, p01: 100 }),
    run('610.00', 'fm', { avg: 500, p1: 500, p01: 500 }, { isWarmup: true }),
    run('610.00', 'fm', { avg: 500, p1: 500, p01: 500 }, { valid: false }),
    run('610.00', 'fm', { avg: 100, p1: 100, p01: 100 }),
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  const r = lb.rows.find((x) => x.version === '610.00');
  assert.equal(r.totalRuns, 1);
  assert.ok(Math.abs(r.score - 100) < 1e-9);
});

test('only benchmarks shared with the baseline are compared; each counts equally', () => {
  const runs = [
    ...three('600.00', 'a', { avg: 100, p1: 100, p01: 100 }),
    ...three('600.00', 'b', { avg: 50, p1: 50, p01: 50 }),
    ...three('610.00', 'a', { avg: 110, p1: 110, p01: 110 }), // +10%
    ...three('610.00', 'b', { avg: 50, p1: 50, p01: 50 }),    // 0%
    ...three('610.00', 'c', { avg: 999, p1: 999, p01: 999 }), // baseline never ran c
    ...three('620.00', 'c', { avg: 100, p1: 100, p01: 100 }),
  ];
  const lb = buildLeaderboard({ runs, baseline: '600.00' });
  const r610 = lb.rows.find((x) => x.version === '610.00');
  assert.equal(r610.sharedBenches, 2);
  assert.ok(Math.abs(r610.score - 105) < 1e-9);
  const r620 = lb.rows.find((x) => x.version === '620.00');
  assert.equal(r620.status, 'no-shared');
  assert.equal(r620.rank, null);
});

test('a driver that failed stability cannot be best', () => {
  const runs = [...three('600.00', 'fm', { avg: 100, p1: 100, p01: 100 }), ...three('610.00', 'fm', { avg: 120, p1: 120, p01: 120 })];
  const lb = buildLeaderboard({ runs, baseline: '600.00', stability: { '610.00': 'fail' } });
  assert.equal(lb.rows[0].version, '610.00');
  assert.equal(lb.best, null); // only one driver left in the running
  const lb2 = buildLeaderboard({ runs: [...runs, ...three('620.00', 'fm', { avg: 105, p1: 105, p01: 105 })], baseline: '600.00', stability: { '610.00': 'fail' } });
  assert.equal(lb2.best.version, '620.00');
});

test('switching baseline recalculates without re-running', () => {
  const runs = [...three('600.00', 'fm', { avg: 100, p1: 100, p01: 100 }), ...three('610.00', 'fm', { avg: 110, p1: 110, p01: 110 })];
  const a = buildLeaderboard({ runs, baseline: '600.00' });
  const b = buildLeaderboard({ runs, baseline: '610.00' });
  assert.ok(Math.abs(a.rows.find((r) => r.version === '610.00').score - 110) < 1e-9);
  assert.ok(Math.abs(b.rows.find((r) => r.version === '600.00').score - (100 / 110) * 100) < 1e-9);
});
