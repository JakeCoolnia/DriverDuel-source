'use strict';

// How a run's counted part was found, as a number that goes up whenever the
// app changes it, so results counted one way aren't silently compared with
// results counted another:
//   1  from 5 s after the benchmark's start signal (every run before 1.0.6,
//      and the fallback since)
//   2  from once frames were steady after the signal (1.0.6)
// Found on 2026-12-13: on the same driver, Heaven's average FPS came out
// about 1.3% lower counted the newer way (its first seconds are slower and are
// now counted); the lows didn't move.

const { median, spreadPct } = require('./metrics.cjs');
const { compareVersions } = require('./version.cjs');
const { MIN_NOISE_PCT, DEFAULT_WEIGHTS } = require('./scoring.cjs');

const METHOD_NOW = 2;
const methodOf = (r) => (Number.isFinite(r.method) ? r.method : r.startHow === 'steady' ? 2 : 1);
const METRIC_WORDS = { avgFps: 'average FPS', p1Low: '1% lows', p01Low: '0.1% lows' };

/**
 * Benchmarks whose drivers were measured different ways, where it shows in
 * the numbers. For each benchmark (counted, uncapped runs only):
 *   older   drivers with no run counted the newest way
 *   mixed   drivers with runs counted both ways (their numbers blend the two)
 *   shift   how the older way's numbers differ from the newest way's on the
 *           drivers that have both: the scored metric that moved the most,
 *           { metric, words, pct } (pct > 0: older way higher), or null if no
 *           driver has both yet
 * A benchmark is listed only if more than one driver has run it, and, when
 * the shift is known, only if some scored metric moved by more than its own
 * run-to-run noise (half its spread, at least 0.5%, as the leaderboard's tie).
 * @returns {{ key, name, older: string[], mixed: string[], shift }[]}
 */
function methodCheck(runs, weights = DEFAULT_WEIGHTS) {
  const metrics = Object.keys(weights).filter((m) => weights[m] > 0);
  const benches = new Map();
  for (const r of runs) {
    if (r.isWarmup || !r.valid || r.capped) continue;
    if (!benches.has(r.benchKey)) benches.set(r.benchKey, { name: r.benchName, drivers: new Map() });
    const drivers = benches.get(r.benchKey).drivers;
    if (!drivers.has(r.driverVersion)) drivers.set(r.driverVersion, new Map());
    const byMethod = drivers.get(r.driverVersion);
    const m = methodOf(r);
    if (!byMethod.has(m)) byMethod.set(m, []);
    byMethod.get(m).push(r);
  }
  const out = [];
  for (const [key, b] of benches) {
    if (b.drivers.size < 2) continue;
    const newest = Math.max(...[...b.drivers.values()].flatMap((d) => [...d.keys()]));
    const older = [];
    const mixed = [];
    const moved = new Map(metrics.map((m) => [m, []])); // metric → [{ pct, noise }] per driver with both
    for (const [version, d] of b.drivers) {
      if (!d.has(newest)) { older.push(version); continue; }
      if (d.size === 1) continue;
      mixed.push(version);
      const now = d.get(newest);
      const before = [...d].filter(([m]) => m !== newest).flatMap(([, rs]) => rs);
      for (const m of metrics) {
        const a = now.map((r) => r[m]).filter(Number.isFinite);
        const c = before.map((r) => r[m]).filter(Number.isFinite);
        if (!a.length || !c.length || !(median(a) > 0)) continue;
        moved.get(m).push({ pct: (median(c) / median(a) - 1) * 100, noise: Math.max(spreadPct(a) / 2, spreadPct(c) / 2, MIN_NOISE_PCT) });
      }
    }
    if (!older.length && !mixed.length) continue;
    let shift = null;
    let matters = true;
    const known = metrics.filter((m) => moved.get(m).length);
    if (known.length) {
      const avg = (xs, k) => xs.reduce((t, x) => t + x[k], 0) / xs.length;
      const per = known.map((m) => ({ metric: m, pct: avg(moved.get(m), 'pct'), noise: avg(moved.get(m), 'noise') }));
      const over = per.filter((x) => Math.abs(x.pct) > x.noise).sort((x, y) => Math.abs(y.pct) - Math.abs(x.pct));
      matters = over.length > 0;
      if (matters) shift = { metric: over[0].metric, words: METRIC_WORDS[over[0].metric] || over[0].metric, pct: over[0].pct };
    }
    if (!matters) continue;
    const byVersion = (x, y) => compareVersions(x, y);
    out.push({ key, name: b.name, older: older.sort(byVersion), mixed: mixed.sort(byVersion), shift });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

const list = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// The leaderboard's note about them (plain text), or '' if there's nothing to
// say. Benchmarks with the same drivers affected share one sentence.
function methodNote(checks) {
  if (!checks.length) return '';
  const groups = new Map();
  for (const m of checks) {
    const k = `${m.older}|${m.mixed}`;
    if (!groups.has(k)) groups.set(k, { ...m, names: [] });
    groups.get(k).names.push(m.name);
  }
  const parts = [...groups.values()].map((g) => {
    const who = [];
    if (g.older.length) who.push(`${list(g.older)} ${g.older.length === 1 ? 'was' : 'were'} measured only the older way`);
    if (g.mixed.length) who.push(`${list(g.mixed)} ${g.mixed.length === 1 ? 'has' : 'have'} runs measured both ways`);
    return `On ${list(g.names)}, ${who.join(', and ')}.`;
  });
  for (const m of checks) {
    if (m.shift) parts.push(`The older way gives ${m.shift.words} about ${Math.abs(m.shift.pct).toFixed(1)}% ${m.shift.pct > 0 ? 'higher' : 'lower'} on ${m.name}.`);
  }
  // New runs add to the old ones rather than replacing them, so a driver
  // measured only the older way needs testing again AND its older test left out.
  if (checks.some((m) => m.older.length)) parts.push('To compare fairly, test the drivers measured only the older way again (Retest unsure benchmarks does the installed one), then leave out their older tests.');
  if (checks.some((m) => m.mixed.length)) parts.push(`${checks.some((m) => m.older.length) ? 'For' : 'To compare fairly, for'} drivers with runs measured both ways, leave out their older tests.`);
  return `Some results were measured differently: since 1.0.6, DriverDuel counts each run from once frames are steady instead of 5 seconds after the benchmark starts. ${parts.join(' ')}`;
}

// A driver's mark on one benchmark in its details: [label, tooltip].
const METHOD_MARKS = {
  older: ['measured the older way', 'Every run here was counted the older way (before 1.0.6), unlike other drivers’ runs. To compare fairly, test it again, then leave out its older test.'],
  mixed: ['measured both ways', 'Some runs here were counted the older way (before 1.0.6). Leave out the older test to compare fairly.'],
};

// Under Retest unsure benchmarks, when it includes benchmarks measured the older way.
const RETEST_AFTER = 'Benchmarks measured the older way: after retesting, leave out their older test (Leaderboard → driver → Tests), or the new runs blend with the old.';

module.exports = { METHOD_NOW, METHOD_MARKS, RETEST_AFTER, methodOf, methodCheck, methodNote };
