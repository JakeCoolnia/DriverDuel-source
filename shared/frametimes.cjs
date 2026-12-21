'use strict';

// Frame-time graph data, made small enough to send to the window. A 60 s run
// at 300 FPS has 18 000 frames; the graph needs one point a second.

const { percentile } = require('./metrics.cjs');

/**
 * FPS over the run: the average FPS of each step of time (1 s for most runs,
 * 0.5 s for short ones, longer steps past 10 minutes so there are never more
 * than 600 points), plus the slowest frame in that step for the hover readout.
 * A frame belongs to the step it finishes in. pauseMs (Watch a game): frames
 * at least this long (loading screens, menus) take their time on the graph
 * but don't pull its FPS down; the steps they cover are left out.
 * @returns {{ t: number[], fps: number[], slowMs: number[], stepS: number, durationS: number }}
 */
function fpsOverTime(frameTimes, { pauseMs = Infinity } = {}) {
  const ft = (frameTimes || []).filter((v) => Number.isFinite(v) && v > 0);
  const total = ft.reduce((s, v) => s + v, 0);
  const empty = { t: [], fps: [], slowMs: [], stepS: 1, durationS: 0 };
  if (ft.length === 0 || total <= 0) return empty;
  const durationS = total / 1000;
  const stepS = durationS <= 30 ? 0.5 : Math.max(1, Math.ceil(durationS / 600));
  const stepMs = stepS * 1000;
  const t = [];
  const fps = [];
  const slowMs = [];
  let at = 0;
  let i = 0;
  for (let end = stepMs; i < ft.length; end += stepMs) {
    let sum = 0;
    let count = 0;
    let slow = 0;
    while (i < ft.length && at + ft[i] <= end + 1e-9) {
      at += ft[i];
      if (ft[i] >= pauseMs) { i++; continue; }
      sum += ft[i];
      if (ft[i] > slow) slow = ft[i];
      count++;
      i++;
    }
    // A frame longer than a step leaves steps with no frames: those count as
    // the long frame's own rate when it lands, not as gaps.
    if (count === 0) continue;
    t.push(+(at / 1000).toFixed(3));
    fps.push(+((count * 1000) / sum).toFixed(2));
    slowMs.push(+slow.toFixed(2));
  }
  return { t, fps, slowMs, stepS, durationS };
}

/**
 * The run that best stands for a driver's result on one benchmark: the
 * counted run whose 1% low is closest to the median of its runs. Capped runs
 * only when there's nothing else (the same rule as the scores).
 */
function representativeRun(runs) {
  let counted = runs.filter((r) => r.valid && !r.isWarmup && Number.isFinite(r.p1Low));
  if (counted.length === 0) return null;
  if (counted.some((r) => !r.capped)) counted = counted.filter((r) => !r.capped);
  const sorted = counted.map((r) => r.p1Low).sort((a, b) => a - b);
  const med = percentile(sorted, 50);
  let best = counted[0];
  for (const r of counted) {
    const d = Math.abs(r.p1Low - med);
    const bd = Math.abs(best.p1Low - med);
    if (d < bd || (d === bd && r.startedAt > best.startedAt)) best = r;
  }
  return best;
}

module.exports = { fpsOverTime, representativeRun };
