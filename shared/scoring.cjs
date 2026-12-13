'use strict';

const { median, spreadPct } = require('./metrics.cjs');
const { compareVersions } = require('./version.cjs');

// Score weights. Min / max FPS are shown but never scored.
const DEFAULT_WEIGHTS = { p1Low: 0.5, avgFps: 0.3, p01Low: 0.2 };
const WEIGHT_KEYS = Object.keys(DEFAULT_WEIGHTS);

/**
 * Score weights from a setting: percentages (50/30/20) or fractions. Returns
 * fractions that add up to 1, or the defaults if the input isn't usable.
 */
function normalizeWeights(w) {
  if (!w || typeof w !== 'object') return { ...DEFAULT_WEIGHTS };
  const vals = WEIGHT_KEYS.map((k) => Number(w[k]));
  if (vals.some((v) => !Number.isFinite(v) || v < 0)) return { ...DEFAULT_WEIGHTS };
  const sum = vals.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return { ...DEFAULT_WEIGHTS };
  return Object.fromEntries(WEIGHT_KEYS.map((k, i) => [k, vals[i] / sum]));
}
const DISPLAY_METRICS = ['minFps', 'avgFps', 'maxFps', 'p1Low', 'p1LowAvg', 'p01Low', 'p01LowAvg'];
const NOISY_SPREAD_PCT = 3;
const MIN_NOISE_PCT = 0.5;

// Runs that count toward results: not warm-ups, finished cleanly.
function countedRuns(runs) {
  return runs.filter((r) => !r.isWarmup && r.valid);
}

// Median, spread and range of a set of runs, per metric.
function runStats(runs) {
  const out = { median: {}, spread: {}, range: {} };
  for (const m of DISPLAY_METRICS) {
    const vals = runs.map((r) => r[m]);
    const ok = vals.filter(Number.isFinite);
    out.median[m] = ok.length ? median(ok) : NaN;
    out.spread[m] = spreadPct(vals);
    out.range[m] = ok.length ? { min: Math.min(...ok), max: Math.max(...ok) } : null;
  }
  return out;
}

// driver -> benchKey -> summary of its counted runs. Capped runs are kept
// apart from uncapped ones: they can't show driver differences, so only
// uncapped runs are scored. Capped runs get their own numbers, shown only.
function summarize(runs) {
  const byDriver = new Map();
  for (const r of countedRuns(runs)) {
    if (!byDriver.has(r.driverVersion)) byDriver.set(r.driverVersion, new Map());
    const benches = byDriver.get(r.driverVersion);
    if (!benches.has(r.benchKey)) benches.set(r.benchKey, { key: r.benchKey, name: r.benchName, runs: [] });
    benches.get(r.benchKey).runs.push(r);
  }
  for (const benches of byDriver.values()) {
    for (const b of benches.values()) {
      const capped = b.runs.filter((r) => r.capped);
      b.runs = b.runs.filter((r) => !r.capped);
      // Only capped runs: nothing to score until it's tested uncapped.
      b.capped = b.runs.length === 0;
      b.cappedRuns = capped.length;
      b.cappedStats = capped.length
        ? { runs: capped.length, ...runStats(capped), warnings: [...new Set(capped.map((r) => r.warning).filter(Boolean))] }
        : null;
      Object.assign(b, runStats(b.runs));
      b.noisy = b.runs.length >= 2 && (b.spread.avgFps > NOISY_SPREAD_PCT || b.spread.p1Low > NOISY_SPREAD_PCT);
      b.warnings = [...new Set(b.runs.map((r) => r.warning).filter(Boolean))];
    }
  }
  return byDriver;
}

// Driver tested first (earliest counted uncapped run, or earliest counted
// run if every run was capped): the suggested baseline.
function firstTestedVersion(runs) {
  let first = null;
  const counted = countedRuns(runs);
  const uncapped = counted.filter((r) => !r.capped);
  for (const r of uncapped.length ? uncapped : counted) {
    if (!first || r.startedAt < first.startedAt) first = r;
  }
  return first ? first.driverVersion : null;
}

function compareBench(drv, base, weights) {
  const deltas = {};
  let benchScore = 0;
  let weightSum = 0;
  let weightedNoise = 0;
  for (const m of DISPLAY_METRICS) {
    const d = drv.median[m];
    const b = base.median[m];
    const delta = b > 0 ? (d / b - 1) * 100 : NaN;
    // Half the run-to-run spread of either driver is the noise floor.
    const noise = Math.max(drv.spread[m] / 2, base.spread[m] / 2, MIN_NOISE_PCT);
    deltas[m] = { pct: delta, noise, tie: Math.abs(delta) <= noise };
  }
  for (const [m, w] of Object.entries(weights)) {
    if (!(base.median[m] > 0)) continue;
    benchScore += w * (drv.median[m] / base.median[m]);
    weightedNoise += w * deltas[m].noise;
    weightSum += w;
  }
  return {
    deltas,
    score: weightSum > 0 ? (benchScore / weightSum) * 100 : NaN,
    noise: weightSum > 0 ? weightedNoise / weightSum : MIN_NOISE_PCT,
  };
}

/**
 * Build the leaderboard.
 * @param {object} o
 * @param {Array} o.runs           run records (camelCase, see db.cjs)
 * @param {string|null} o.baseline chosen baseline version (null = suggest first tested)
 * @param {object} [o.weights]
 * @param {Map|object} [o.stability] version -> 'untested' | 'pass' | 'warn' | 'fail'
 * @param {string[]} [o.knownVersions] versions from the driver folder (shown as "needs 1 test")
 */
function buildLeaderboard({ runs, baseline = null, weights = DEFAULT_WEIGHTS, stability = {}, knownVersions = [] }) {
  weights = normalizeWeights(weights);
  const stab = stability instanceof Map ? stability : new Map(Object.entries(stability));
  const summary = summarize(runs);
  const tested = [...summary.keys()].sort((a, b) => compareVersions(b, a));

  let baseVersion = baseline && summary.has(baseline) ? baseline : null;
  const suggested = !baseVersion;
  if (!baseVersion) baseVersion = firstTestedVersion(runs);

  const rows = [];
  const base = baseVersion ? summary.get(baseVersion) : null;

  for (const version of tested) {
    const benches = summary.get(version);
    const row = {
      version,
      status: version === baseVersion ? 'baseline' : 'tested',
      stability: stab.get(version) || 'untested',
      benches: [],
      score: NaN,
      noise: MIN_NOISE_PCT,
      tie: false,
      deltas: {},
      sharedBenches: 0,
      totalRuns: 0,
      cappedRuns: 0,
    };
    for (const b of benches.values()) {
      row.totalRuns += b.runs.length;
      row.cappedRuns += b.cappedRuns;
      const baseBench = base ? base.get(b.key) : null;
      // Why a benchmark isn't scored: only capped runs here or on the baseline, or not run on the baseline.
      const notScored = b.capped ? 'capped' : !baseBench ? 'no-base' : baseBench.capped ? 'base-capped' : null;
      const cmp = notScored ? null : compareBench(b, baseBench, weights);
      row.benches.push({
        key: b.key, name: b.name, runs: b.runs.length, median: b.median, spread: b.spread, range: b.range, noisy: b.noisy, warnings: b.warnings,
        capped: b.capped, cappedRuns: b.cappedRuns, cappedStats: b.cappedStats, notScored,
        deltas: cmp ? cmp.deltas : null, score: cmp ? cmp.score : NaN, noise: cmp ? cmp.noise : null,
      });
    }
    row.benches.sort((a, b) => a.name.localeCompare(b.name));
    row.capped = row.benches.some((b) => b.capped);
    rows.push(row);
  }

  // Every ranked driver is scored on the same benchmarks: the ones they all have.
  const ranking = rankingSet(rows);
  for (const row of rows) {
    const { version } = row;
    for (const b of row.benches) b.ranked = Number.isFinite(b.score) && ranking.keys.has(b.key);
    if (ranking.left.includes(row)) row.status = 'incomplete';
    const shared = row.status === 'incomplete' ? [] : row.benches.filter((b) => b.ranked);
    row.sharedBenches = shared.length;
    if (shared.length > 0) {
      // Every benchmark counts equally.
      row.score = shared.reduce((s, b) => s + b.score, 0) / shared.length;
      row.noise = shared.reduce((s, b) => s + b.noise, 0) / shared.length;
      row.tie = version !== baseVersion && Math.abs(row.score - 100) <= row.noise;
      for (const m of DISPLAY_METRICS) {
        const pct = shared.reduce((s, b) => s + b.deltas[m].pct, 0) / shared.length;
        const noise = shared.reduce((s, b) => s + b.deltas[m].noise, 0) / shared.length;
        row.deltas[m] = { pct, noise, tie: Math.abs(pct) <= noise };
      }
    } else if (version !== baseVersion && row.status !== 'incomplete') {
      row.status = row.benches.every((b) => b.capped) ? 'capped-only' : 'no-shared';
    }
  }

  rows.sort((a, b) => {
    const as = Number.isFinite(a.score) ? a.score : -Infinity;
    const bs = Number.isFinite(b.score) ? b.score : -Infinity;
    return bs - as || compareVersions(b.version, a.version);
  });
  let rank = 0;
  for (const r of rows) r.rank = Number.isFinite(r.score) ? ++rank : null;

  for (const v of knownVersions) {
    if (!summary.has(v) && !rows.some((r) => r.version === v)) {
      rows.push({ version: v, status: 'needs-test', stability: stab.get(v) || 'untested', benches: [], score: NaN, rank: null, deltas: {}, sharedBenches: 0, totalRuns: 0 });
    }
  }

  // Best driver: top score among drivers that did not fail stability.
  const contenders = rows.filter((r) => Number.isFinite(r.score) && r.stability !== 'fail');
  const top = contenders[0] || null;
  let best = null;
  if (top && contenders.length > 1) {
    const closest = contenders.slice(1).find((r) => Math.abs(top.score - r.score) <= Math.max(top.noise, r.noise));
    best = { version: top.version, score: top.score, deltas: top.deltas, stability: top.stability, isBaseline: top.status === 'baseline', tooCloseWith: closest ? closest.version : null };
  }

  return { baseline: baseVersion, suggested, tested, rows, best, weights, ranking: rankingSummary(rows, ranking) };
}

/**
 * The benchmarks worth retesting on one driver (the installed one): those
 * whose runs disagree (noisy), and, if it's too close to call against another
 * driver (or tied with the baseline), the ranked benchmarks where the two are
 * within noise of each other (all of its ranked ones if none is on its own).
 * More runs narrow the noise, which can settle it, but only this driver's own:
 * where the other driver's runs are the noisier ones, they're listed in
 * elsewhere instead (retest that driver, or leave out its noisy test). Where
 * both are as steady as the score counts, it's a real tie: nothing to retest.
 * @returns {{ retest: { key, name, why: string[], vs }[], elsewhere: { version, names: string[] }|null }}
 */
function unsureBenches(lb, version) {
  const none = { retest: [], elsewhere: null };
  const row = lb.rows.find((r) => r.version === version);
  if (!row || !row.benches) return none;
  const ranked = row.benches.filter((b) => b.ranked);
  const out = new Map();
  const add = (b, why, vs = null) => {
    if (!out.has(b.key)) out.set(b.key, { key: b.key, name: b.name, why: [], vs: null });
    const x = out.get(b.key);
    if (!x.why.includes(why)) x.why.push(why);
    if (vs) x.vs = vs;
  };
  for (const b of ranked) if (b.noisy) add(b, 'noisy');
  // Who it's too close to call against.
  let other = null;
  const best = lb.best;
  if (best && best.tooCloseWith && (best.version === version || best.tooCloseWith === version)) other = best.version === version ? best.tooCloseWith : best.version;
  else if (row.tie) other = lb.baseline;
  const otherRow = other ? lb.rows.find((r) => r.version === other) : null;
  const elsewhere = [];
  if (otherRow) {
    const twin = (b) => otherRow.benches.find((x) => x.key === b.key && x.ranked);
    const close = ranked.filter((b) => twin(b) && Math.abs(b.score - twin(b).score) <= Math.max(b.noise, twin(b).noise));
    for (const b of close.length ? close : ranked.filter(twin)) {
      // At the smallest noise counted (MIN_NOISE_PCT) more runs can't narrow it: a real tie.
      if (b.noise >= twin(b).noise && b.noise > MIN_NOISE_PCT) add(b, 'close', other);
      else if (twin(b).noise > b.noise && !out.has(b.key)) elsewhere.push(b.name);
    }
  }
  return { retest: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)), elsewhere: elsewhere.length ? { version: other, names: elsewhere } : null };
}

// Scored benchmarks of one driver (uncapped, and run on the baseline too).
const scoredKeys = (row) => new Set(row.benches.filter((b) => Number.isFinite(b.score)).map((b) => b.key));

/**
 * The benchmarks every driver is ranked on: the ones all of them have. If
 * there's none, the driver with the fewest is left out of the ranking (never
 * the baseline) until there is. Without this, a driver tested on one extra
 * benchmark (or one fewer) would be ranked on a different average than the rest.
 */
function rankingSet(rows) {
  let pool = rows.filter((r) => scoredKeys(r).size > 0);
  const left = [];
  for (;;) {
    if (pool.length === 0) return { keys: new Set(), left };
    const keys = pool.map(scoredKeys).reduce((a, k) => new Set([...a].filter((x) => k.has(x))));
    if (keys.size > 0) return { keys, left };
    const drop = pool.filter((r) => r.status !== 'baseline')
      .sort((a, b) => scoredKeys(a).size - scoredKeys(b).size || compareVersions(a.version, b.version))[0];
    if (!drop) return { keys, left };
    left.push(drop);
    pool = pool.filter((r) => r !== drop);
  }
}

// What the window says about it: the benchmarks ranked on, and those left out with the drivers that lack them.
function rankingSummary(rows, ranking) {
  const names = new Map();
  for (const r of rows) for (const b of r.benches) if (Number.isFinite(b.score)) names.set(b.key, b.name);
  const scoredRows = rows.filter((r) => r.status !== 'incomplete' && scoredKeys(r).size > 0);
  const left = [...names.keys()].filter((k) => !ranking.keys.has(k)).sort((a, b) => names.get(a).localeCompare(names.get(b))).map((k) => ({
    key: k, name: names.get(k), missingOn: scoredRows.filter((r) => !scoredKeys(r).has(k)).map((r) => r.version),
  }));
  return {
    on: [...ranking.keys].map((k) => ({ key: k, name: names.get(k) })).sort((a, b) => a.name.localeCompare(b.name)),
    left,
    incomplete: ranking.left.map((r) => ({ version: r.version, has: [...scoredKeys(r)].map((k) => names.get(k)).sort() })),
  };
}

module.exports = { MIN_NOISE_PCT, unsureBenches, buildLeaderboard, summarize, firstTestedVersion, normalizeWeights, DEFAULT_WEIGHTS, WEIGHT_KEYS, DISPLAY_METRICS, NOISY_SPREAD_PCT };
