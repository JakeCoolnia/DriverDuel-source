'use strict';

// Stalls: moments where frames took far longer than usual. A stall at the
// same point in every run is part of the benchmark (Heaven loading its next
// scene). One in a single run came from the PC (a background task, a driver
// hiccup), and it can pull that run's 0.1% low far down.

const { percentile } = require('./metrics.cjs');

const STALL_FACTOR = 3;     // a frame at least 3× as long as a typical one
const STALL_EXTRA_MS = 12;  // and at least 12 ms longer
const JOIN_S = 0.5;         // slow frames this close together are one stall
const SAME_PLACE_S = 1.5;   // stalls this close in two runs are at the same point
const LOW_DROP = 0.1;       // a run's 0.1% low this far below the others' is worth explaining

/**
 * @returns {{ t: number, worstMs: number, frames: number }[]} t: seconds into the run when it began
 */
function findStalls(frameTimes) {
  const ft = (frameTimes || []).filter((v) => Number.isFinite(v) && v > 0);
  if (ft.length < 2) return [];
  const med = percentile(Float64Array.from(ft).sort(), 50);
  const limit = Math.max(med * STALL_FACTOR, med + STALL_EXTRA_MS);
  const out = [];
  let at = 0;
  let cur = null;
  for (const f of ft) {
    const start = at / 1000;
    at += f;
    if (f < limit) continue;
    if (cur && start - cur.end <= JOIN_S) {
      cur.end = at / 1000;
      cur.frames++;
      cur.worstMs = Math.max(cur.worstMs, f);
    } else {
      cur = { t: start, end: at / 1000, frames: 1, worstMs: f };
      out.push(cur);
    }
  }
  return out.map((x) => ({ t: +x.t.toFixed(2), worstMs: +x.worstMs.toFixed(1), frames: x.frames }));
}

/**
 * For each run's stalls, how many of the other runs have one at the same point.
 * @param {Array<Array>} lists stalls per run
 * @returns {Array<Array>} the same stalls plus { others, inOthers, oneOff }
 */
function compareStalls(lists) {
  return lists.map((list, i) => {
    const others = lists.filter((_, j) => j !== i);
    return list.map((s) => {
      const inOthers = others.filter((o) => o.some((x) => Math.abs(x.t - s.t) <= SAME_PLACE_S)).length;
      return { ...s, others: others.length, inOthers, oneOff: others.length > 0 && inOthers === 0 };
    });
  });
}

const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/**
 * Runs whose 0.1% low is well below the others' because of stalls only they had.
 * @param {{ id?: number, runIndex: number, label?: string, p01Low: number, stalls: Array }[]} runs stalls from compareStalls; label names the run ("run 2 of the test on 8 Dec, 2:05 PM")
 * @returns {{ r: object, others: number[], oneOff: Array }[]}
 */
function stallHits(runs) {
  if (runs.length < 2) return [];
  const hit = [];
  for (const r of runs) {
    const others = runs.filter((x) => x !== r).map((x) => x.p01Low).filter(Number.isFinite);
    if (!others.length || !Number.isFinite(r.p01Low)) continue;
    const ref = percentile(others.sort((a, b) => a - b), 50);
    const oneOff = (r.stalls || []).filter((s) => s.oneOff);
    if (ref > 0 && r.p01Low < ref * (1 - LOW_DROP) && oneOff.length) hit.push({ r, others, oneOff });
  }
  return hit;
}

// The same, said in words (null if there's nothing to say).
function stallNote(runs) {
  const hit = stallHits(runs);
  if (!hit.length) return null;
  const parts = hit.map(({ r, others, oneOff }) => {
    const lo = Math.min(...others);
    const hi = Math.max(...others);
    const range = Math.round(lo) === Math.round(hi) ? `${Math.round(lo)}` : `${Math.round(lo)}–${Math.round(hi)}`;
    const when = oneOff.slice(0, 4).map((s) => clock(s.t)).join(', ') + (oneOff.length > 4 ? ' …' : '');
    const worst = Math.max(...oneOff.map((s) => s.worstMs));
    return `In ${r.label || `run ${r.runIndex}`}, the 0.1% low (${r.p01Low.toFixed(1)}) is well below the other ${others.length === 1 ? 'run’s' : 'runs’'} (${range}). It had ${oneOff.length === 1 ? 'a stall' : `${oneOff.length} stalls`} the other runs didn’t (at ${when}, up to ${Math.round(worst)} ms), so most likely something else on the PC interrupted it.`;
  });
  const settled = runs.length >= 3 && hit.length === 1
    ? ' The score uses the median of the runs, so this one run doesn’t change it.'
    : ' Test this driver again to be sure of its 0.1% low.';
  return parts.join(' ') + settled;
}

module.exports = { findStalls, compareStalls, stallHits, stallNote, STALL_FACTOR, STALL_EXTRA_MS, SAME_PLACE_S };
