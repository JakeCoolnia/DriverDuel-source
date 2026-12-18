'use strict';

// How smooth a run was, and the likely cause of each stutter (1.0.8; decided
// with the user on 2026-12-18, see PLAN-1.0.8.md).
//
// - Typical frame: the median frame time of the surrounding second (±0.5 s).
//   Against the whole run's median, a benchmark whose FPS changes from scene to
//   scene looked unsteady (Heaven: 76.9% against 98.8%).
// - Steady frames: within 20% of the typical frame.
// - Slow frame: longer than 2.5× the typical frame. A stutter is one or more
//   slow frames in a row (within 0.5 s of each other), not at a benchmark scene.
// - Cause, one label each, picked in this order:
//     scene      a slow frame at the same spot (±0.5 s) in another run: the
//                benchmark's own scene cut, not counted as a stutter
//     first-run  only the first run has them (shaders being built)
//     clock      the GPU clock was 10% or more below its usual speed then
//     gpu        the GPU was busy for 80% or more of the frame
//     game       the GPU sat idle for 40% or more of the frame, waiting on the
//                game/CPU (PresentMon's CPU busy can't be used: for OpenGL and
//                Vulkan it's always the whole frame)
//     unknown    none of these, or no GPU numbers (older PresentMon)

const WINDOW_MS = 500;
const STEADY_WITHIN = 0.2;
const SLOW_FACTOR = 2.5;
const GPU_BUSY_SHARE = 0.8;
const GPU_IDLE_SHARE = 0.4;
const CLOCK_DROP = 0.9;
const CLOCK_NEAR_S = 0.75;
const SAME_SPOT_S = 0.5;
const SAME_STUTTER_S = 0.5;
const LABELS = ['scene', 'first-run', 'clock', 'gpu', 'game', 'unknown'];

function insertSorted(a, v) {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < v) lo = m + 1; else hi = m; }
  a.splice(lo, 0, v);
}
function removeSorted(a, v) {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < v) lo = m + 1; else hi = m; }
  a.splice(lo, 1);
}
const medianOf = (sorted) => (sorted.length % 2 ? sorted[sorted.length >> 1] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);

/**
 * Typical frame time around each frame: the median of the frames shown within
 * ±0.5 s of it. Frames are shown one after another, so frame i ends at the sum
 * of the frame times up to it. A sorted window keeps this quick on 80 000 frames.
 */
function typicalFrames(ft) {
  const n = ft.length;
  const end = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) { sum += ft[i]; end[i] = sum; }
  const out = new Float64Array(n);
  const win = [];
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i++) {
    while (hi < n && end[hi] <= end[i] + WINDOW_MS) insertSorted(win, ft[hi++]);
    while (end[lo] < end[i] - WINDOW_MS) removeSorted(win, ft[lo++]);
    out[i] = medianOf(win);
  }
  return { typical: out, end };
}

// The GPU's side of a slow frame from PresentMon's numbers (null without them).
function gpuSide(ft, busy, wait) {
  if (!Number.isFinite(busy) || !(ft > 0)) return null;
  if (busy >= ft * GPU_BUSY_SHARE) return 'gpu';
  if (Number.isFinite(wait) && wait >= ft * GPU_IDLE_SHARE) return 'game';
  return 'unknown';
}

/**
 * One run's frames (its counted part). clockSamples: GPU clock readings over
 * the run, [{ atS, clock, reasons }] with atS in seconds from the run's start.
 * Returns { steadyPct, minutes, slow: [{ atS, ms, typicalMs, gpuBusy, side, clock, usualClock, reasons }], hasGpu }.
 */
function analyzeRun(frameTimes, { gpuBusy = [], gpuWait = [], clockSamples = [] } = {}) {
  const ft = frameTimes.filter((v) => Number.isFinite(v) && v > 0);
  if (ft.length !== frameTimes.length) throw new Error('frame times must all be positive numbers');
  if (ft.length < 2) return null;
  const { typical, end } = typicalFrames(ft);
  const clocks = clockSamples.filter((c) => Number.isFinite(c.clock) && c.clock > 0);
  const usualClock = clocks.length ? medianOf(clocks.map((c) => c.clock).sort((a, b) => a - b)) : null;
  let steady = 0;
  let withGpu = 0;
  const slow = [];
  for (let i = 0; i < ft.length; i++) {
    if (Math.abs(ft[i] - typical[i]) <= typical[i] * STEADY_WITHIN) steady++;
    if (Number.isFinite(gpuBusy[i])) withGpu++;
    if (ft[i] <= typical[i] * SLOW_FACTOR) continue;
    const atS = (end[i] - ft[i]) / 1000; // when the frame started
    let near = null;
    for (const c of clocks) if (Math.abs(c.atS - atS) <= CLOCK_NEAR_S && (!near || Math.abs(c.atS - atS) < Math.abs(near.atS - atS))) near = c;
    slow.push({
      atS: Math.round(atS * 1000) / 1000,
      ms: ft[i],
      typicalMs: typical[i],
      gpuBusy: Number.isFinite(gpuBusy[i]) ? gpuBusy[i] : null,
      side: gpuSide(ft[i], gpuBusy[i], gpuWait[i]),
      clock: near ? near.clock : null,
      usualClock,
      reasons: near && near.reasons ? near.reasons : null,
    });
  }
  return { steadyPct: (steady / ft.length) * 100, minutes: end[ft.length - 1] / 60000, slow, hasGpu: withGpu > ft.length / 2 };
}

/**
 * Stutters among slow frames (not benchmark scenes): slow frames in a row, each
 * starting within 0.5 s of the one before it ending, are one stutter (decided
 * with the user on 2026-12-18: one hitch is one stutter, however many frames).
 */
function countStutters(slow) {
  const s = [...slow].sort((a, b) => a.atS - b.atS);
  let n = 0;
  let prevEnd = -Infinity;
  for (const f of s) {
    if (f.atS - prevEnd > SAME_STUTTER_S) n++;
    prevEnd = Math.max(prevEnd, f.atS + f.ms / 1000);
  }
  return n;
}

const clockDropped = (s) => Number.isFinite(s.clock) && Number.isFinite(s.usualClock) && s.clock < s.usualClock * CLOCK_DROP;

/**
 * Labels every slow frame of one benchmark's runs on one driver (needs them
 * all: the benchmark-scene and first-run labels compare runs). runs: [{ index,
 * test?, analysis }] with analysis from analyzeRun; index is the run's number in
 * its test. A slow frame at the same spot in any other run is a benchmark scene;
 * the first-run check compares the runs of each test. Returns per run { index,
 * test, slow (each with .label), stutters (slow frames not at a benchmark scene),
 * stuttersPerMin, steadyPct, hasGpu, counts by label }.
 */
function labelRuns(runs) {
  const ok = runs.filter((r) => r.analysis);
  const multi = ok.length >= 2;
  const matched = ok.map((r) => r.analysis.slow.map((s) => multi && ok.some((o) => o !== r && o.analysis.slow.some((x) => Math.abs(x.atS - s.atS) <= SAME_SPOT_S))));
  // First run only: a test's earliest run has 3 or more unmatched slow frames,
  // and at least 3× as many as that test's later runs have on average.
  const firstRuns = new Set(); // positions in ok of runs whose slow frames are first-run ones
  const unmatched = (i) => matched[i].filter((m) => !m).length;
  for (const test of new Set(ok.map((r) => r.test))) {
    const order = ok.map((r, i) => i).filter((i) => ok[i].test === test).sort((a, b) => ok[a].index - ok[b].index);
    if (order.length < 2) continue;
    const first = unmatched(order[0]);
    const later = order.slice(1).reduce((s, i) => s + unmatched(i), 0) / (order.length - 1);
    if (first >= 3 && first >= 3 * later) firstRuns.add(order[0]);
  }
  return ok.map((r, ri) => {
    const slow = r.analysis.slow.map((s, si) => {
      let label;
      if (matched[ri][si]) label = 'scene';
      else if (firstRuns.has(ri)) label = 'first-run';
      else if (clockDropped(s)) label = 'clock';
      else label = s.side === 'gpu' || s.side === 'game' ? s.side : 'unknown';
      return { ...s, label };
    });
    const counts = Object.fromEntries(LABELS.map((l) => [l, slow.filter((s) => s.label === l).length]));
    const stutters = countStutters(slow.filter((s) => s.label !== 'scene'));
    return {
      index: r.index, test: r.test, slow, counts, stutters,
      stuttersPerMin: r.analysis.minutes > 0 ? stutters / r.analysis.minutes : null,
      steadyPct: r.analysis.steadyPct,
      hasGpu: !!r.analysis.hasGpu,
    };
  });
}

// Middle value (null for none): a driver's smoothness on a benchmark is its runs' median.
function median(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? medianOf(v) : null;
}

// What each label means, as the window says it ("likely cause": strong clues, not proof).
const LABEL_TEXT = {
  scene: 'Benchmark scene',
  'first-run': 'First run only',
  clock: 'Clock drop',
  gpu: 'GPU',
  game: 'Game/CPU',
  unknown: 'Unknown',
};

/**
 * One slow frame in words: [cause, detail]. Used for hover text and the list.
 */
function describeSlow(s, others = 0) {
  const detail = {
    scene: `at the same spot in ${others > 1 ? 'other runs' : 'another run'} too, so it’s the benchmark’s own (not counted)`,
    'first-run': 'only the first run had slow frames like this (shaders being built the first time)',
    clock: `the GPU clock was ${Math.round(s.clock)} MHz then, against its usual ${Math.round(s.usualClock)} MHz${s.reasons ? ` (${s.reasons})` : ''}`,
    gpu: Number.isFinite(s.gpuBusy) ? `the GPU was busy ${s.gpuBusy.toFixed(1)} ms of the ${s.ms.toFixed(1)} ms frame` : 'the GPU was busy for most of the frame',
    game: Number.isFinite(s.gpuBusy) ? `the GPU was busy only ${s.gpuBusy.toFixed(1)} ms of the ${s.ms.toFixed(1)} ms frame, waiting on the game or CPU` : 'the GPU sat idle waiting on the game or CPU',
    unknown: s.side === null ? 'PresentMon gave no GPU numbers for this run' : 'the GPU was neither clearly busy nor clearly idle',
  }[s.label];
  return [LABEL_TEXT[s.label], detail];
}

module.exports = { analyzeRun, labelRuns, countStutters, describeSlow, median, typicalFrames, gpuSide, LABELS, LABEL_TEXT, SLOW_FACTOR, STEADY_WITHIN };
