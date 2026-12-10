'use strict';

// Where a run's counted part starts. Two things have to agree:
//  1. the benchmark's own signal (Superposition's "Benchmark running", Heaven's
//     own run length counted back from its end, FurMark's first frame), and
//  2. steady frames after it: STEADY_S seconds in a row in one present mode,
//     with no frame over SPIKE_X times the typical one, no gap in the frames,
//     and the frame rate no longer climbing (clocks and caches warmed up).
// The counted part starts where that steady stretch begins. If nothing is
// steady within maxWaitS of the signal, it falls back to the old rule: the
// signal plus FALLBACK_S.

const STEADY_S = 3;
const SPIKE_X = 3;
const FALLBACK_S = 5;
const MAX_WAIT_S = 20;
const GAP_MS = 500; // a pause this long between frames isn't steady
const DRIFT = 0.05; // the two halves of the stretch within 5% of each other
const STEP_MS = 250; // how finely the start is searched

// Median of a numeric array (a copy is sorted).
function median(v) {
  const s = v.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Is [from, from + steadyS) steady? frames: a FrameLog (shared/framelog.cjs).
 * Only the main swap chain counts, as in the scoring.
 */
function steadyAt(frames, from, { steadyS = STEADY_S, spikeX = SPIKE_X } = {}) {
  const to = from + steadyS * 1000;
  const a = frames.indexAt(from);
  const b = frames.indexAt(to);
  if (b - a < steadyS * 10) return false; // fewer than 10 FPS isn't a running benchmark
  // The main swap chain in this stretch.
  const counts = new Map();
  for (let i = a; i < b; i++) counts.set(frames.sc[i], (counts.get(frames.sc[i]) || 0) + 1);
  let main = null;
  for (const [sc, n] of counts) if (main === null || n > counts.get(main)) main = sc;
  const ft = [];
  let how = null;
  let prevT = from;
  for (let i = a; i < b; i++) {
    if (frames.sc[i] !== main) continue;
    if (frames.t[i] - prevT > GAP_MS) return false;
    prevT = frames.t[i];
    if (how === null) how = frames.how[i];
    else if (frames.how[i] !== how) return false; // still switching to full screen
    ft.push(frames.ft[i]);
  }
  if (to - prevT > GAP_MS || ft.length < steadyS * 10) return false;
  const typical = median(ft);
  if (!(typical > 0) || ft.some((x) => x > spikeX * typical)) return false;
  // Not still speeding up or slowing down: compare the two halves' average frame time.
  const half = ft.length >> 1;
  const avg = (v) => v.reduce((t, x) => t + x, 0) / v.length;
  const first = avg(ft.slice(0, half));
  const second = avg(ft.slice(half));
  return Math.abs(first - second) / second <= DRIFT;
}

/**
 * The counted part's start, given the benchmark's signal (ms, same clock as
 * the frames). `now`: how far the frames go (live) — while there aren't
 * enough frames yet to decide, the result is { startAt: null, pending: true,
 * resumeFrom }: pass resumeFrom back next time so the stretches already found
 * unsteady aren't checked again.
 * Result: { startAt, how: 'steady' | 'fallback', signalAt, waitS, maxWaitS }.
 */
function detectStart(frames, signalAt, { now = Infinity, resumeFrom = null, maxWaitS = MAX_WAIT_S, fallbackS = FALLBACK_S, steadyS = STEADY_S, spikeX = SPIKE_X } = {}) {
  if (!Number.isFinite(signalAt)) return { startAt: null, pending: true, resumeFrom: null };
  const end = Math.min(now, frames.lastAt ?? -Infinity);
  const lastFrom = signalAt + maxWaitS * 1000;
  const base = { signalAt, maxWaitS };
  for (let from = Math.max(signalAt, resumeFrom ?? signalAt); from <= lastFrom; from += STEP_MS) {
    if (from + steadyS * 1000 > end) {
      // Not enough frames yet to judge this stretch.
      if (now !== Infinity) return { ...base, startAt: null, pending: true, resumeFrom: from };
      break;
    }
    if (steadyAt(frames, from, { steadyS, spikeX })) return { ...base, startAt: from, how: 'steady', waitS: (from - signalAt) / 1000 };
  }
  return { ...base, startAt: signalAt + fallbackS * 1000, how: 'fallback', waitS: fallbackS };
}

// The run log's words for it.
function describeStart(d) {
  if (!d || !Number.isFinite(d.startAt)) return null;
  return d.how === 'steady'
    ? `counted from ${d.waitS.toFixed(1)} s after its start signal, once frames were steady`
    : `frames never steadied within ${d.maxWaitS} s of its start signal, so counted from ${d.waitS} s after it`;
}

module.exports = { detectStart, steadyAt, describeStart, median, STEADY_S, SPIKE_X, FALLBACK_S, MAX_WAIT_S };
