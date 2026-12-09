'use strict';

// Drift check. Drivers are compared across days or weeks, but other things on
// the PC change too (Windows updates, background apps, dust and heat). If the
// baseline's numbers move, comparisons with it stop being fair. So:
//  - remind the user to re-test the baseline when its results get old, or
//    Windows has been updated since it was tested, and
//  - compare a driver's latest session with its earlier ones and flag a change
//    bigger than run-to-run noise.

const { median, spreadPct } = require('./metrics.cjs');

const DEFAULT_REMIND_DAYS = 14;
const REMIND_CHOICES = [0, 7, 14, 30]; // 0 = off
const MIN_DRIFT_PCT = 2;
const DAY = 86400000;

function counted(runs) {
  return runs.filter((r) => r.valid && !r.isWarmup);
}

/**
 * Results that moved between sessions of the same driver.
 * Latest session vs all earlier ones, per benchmark.
 */
function driftBetweenSessions(runs) {
  const groups = new Map(); // version|benchKey -> Map(sessionId -> runs)
  for (const r of counted(runs)) {
    const k = `${r.driverVersion}|${r.benchKey}`;
    if (!groups.has(k)) groups.set(k, new Map());
    const g = groups.get(k);
    if (!g.has(r.sessionId)) g.set(r.sessionId, []);
    g.get(r.sessionId).push(r);
  }
  const out = [];
  for (const g of groups.values()) {
    // Capped runs only count when there's nothing else (the same rule as the scores).
    if ([...g.values()].flat().some((r) => !r.capped)) {
      for (const [id, list] of g) {
        const kept = list.filter((r) => !r.capped);
        if (kept.length) g.set(id, kept); else g.delete(id);
      }
    }
    if (g.size < 2) continue;
    const sessions = [...g.values()].sort((a, b) => lastAt(a) - lastAt(b));
    const latest = sessions[sessions.length - 1];
    const earlier = sessions.slice(0, -1).flat();
    const pct = {};
    let worst = 0;
    let noise = MIN_DRIFT_PCT;
    for (const m of ['p1Low', 'avgFps']) {
      const a = median(earlier.map((r) => r[m]));
      const b = median(latest.map((r) => r[m]));
      pct[m] = a > 0 ? (b / a - 1) * 100 : NaN;
      noise = Math.max(noise, spreadPct(earlier.map((r) => r[m])) / 2, spreadPct(latest.map((r) => r[m])) / 2);
      if (Math.abs(pct[m]) > Math.abs(worst)) worst = pct[m];
    }
    if (!(Math.abs(worst) > noise)) continue;
    const first = earlier[0];
    out.push({
      version: first.driverVersion, benchKey: first.benchKey, benchName: first.benchName, pct, worst, noise,
      earlierAt: lastAt(earlier), latestAt: lastAt(latest), latestSession: latest[0].sessionId,
    });
  }
  return out.sort((a, b) => Math.abs(b.worst) - Math.abs(a.worst));
}

function lastAt(runs) {
  return runs.reduce((m, r) => Math.max(m, r.startedAt), 0);
}

/**
 * @param {object} o
 * @param {Array} o.runs           all runs
 * @param {Array} [o.sessions]     [{id, osBuild}]
 * @param {string|null} o.baseline the leaderboard's baseline version
 * @param {number} o.now
 * @param {number} [o.remindDays]  0 turns the reminder off
 * @param {string|null} [o.osBuild] Windows build now
 * @param {number|null} [o.snoozedUntil]
 */
function driftCheck({ runs, sessions = [], baseline, now, remindDays = DEFAULT_REMIND_DAYS, osBuild = null, snoozedUntil = null }) {
  const drifts = driftBetweenSessions(runs);
  let reminder = null;
  const c = counted(runs);
  const baseRuns = baseline ? c.filter((r) => r.driverVersion === baseline) : [];
  if (remindDays > 0 && baseRuns.length && !(snoozedUntil && now < snoozedUntil)) {
    const baseLast = baseRuns.reduce((a, r) => (r.startedAt > a.startedAt ? r : a));
    // Only worth it once other drivers are being compared with old numbers.
    const newer = new Set(c.filter((r) => r.driverVersion !== baseline && r.startedAt > baseLast.startedAt).map((r) => r.driverVersion));
    const days = (now - baseLast.startedAt) / DAY;
    const reasons = [];
    if (days >= remindDays) reasons.push('age');
    const sess = sessions.find((s) => s.id === baseLast.sessionId);
    const thenBuild = sess && sess.osBuild;
    if (osBuild && thenBuild && osBuild !== thenBuild) reasons.push('windows');
    if (newer.size > 0 && reasons.length) {
      reminder = { version: baseline, lastAt: baseLast.startedAt, days: Math.floor(days), reasons, newerDrivers: newer.size, osBuildThen: thenBuild || null, osBuildNow: osBuild };
    }
  }
  return { reminder, drifts };
}

function normalizeRemindDays(v) {
  const n = Number(v);
  return REMIND_CHOICES.includes(n) ? n : DEFAULT_REMIND_DAYS;
}

module.exports = { driftCheck, driftBetweenSessions, normalizeRemindDays, DEFAULT_REMIND_DAYS, REMIND_CHOICES, MIN_DRIFT_PCT };
