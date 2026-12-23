'use strict';

// How smooth a run was, and the likely cause of each stutter (1.0.8; decided
// with the user on 2026-12-18, see PLAN-1.0.8.md).
//
// - Typical frame: the median frame time of the surrounding second (±0.5 s).
//   Against the whole run's median, a benchmark whose FPS changes from scene to
//   scene looked unsteady (Heaven: 76.9% against 98.8%).
// - Steady frames: within 20% of the typical frame.
// - Slow frame (1.1.0, rules from Stuttometer, decided with the user on
//   2026-12-21, see PLAN-1.1.0.md): longer than the typical frame by a factor
//   that scales with frame rate (1.4× at 240 FPS up to 2× at 60 FPS) AND by a
//   minimum in ms (30% of the typical frame, 1.5 to 4 ms). Slow frames within
//   0.5 s of each other are one hitch. A frame under 2.5× must also stand out
//   from the 4 frames either side (a step to a heavier scene isn't a hitch); its size is its slowest frame's:
//     big         ≥ 3× the typical frame AND ≥ 3 screen refreshes: a stutter
//                 (Stutters / min)
//     noticeable  ≥ 1.5 screen refreshes
//     small       the rest
//   Noticeable and small hitches count in Small hitches / min. Sizes are worked
//   out when shown (labelRuns), so an older run's guessed refresh rate is never
//   saved. 1.0.8/1.0.9 used one rule: 2.5× the typical frame.
// - Uneven pacing: frames swinging fast-slow-fast-slow by at least half a
//   typical frame, each within 3 frames of the last (back to back, not a few
//   separate hitches), 5 swings or more, ending after 0.5 s without a swing (at
//   most 5 s a stretch). Not counted next to a noticeable or big hitch (part
//   of it); small slow frames inside a stretch are the pacing, not hitches.
// - Time lost: the extra time slow frames (not benchmark scenes) took over
//   their typical frame.
// - Cause, one label each, picked in this order:
//     scene      a hitch at the same spot (±0.5 s) as another run's, where
//                both have a frame 2.5× the typical one (1.0.8's rule, kept so
//                chance small hitches don't look like scene cuts): the
//                benchmark's own scene cut, not counted
//     first-run  only the first run has them (shaders being built)
//     clock      the GPU clock was 10% or more below its usual speed then
//     gpu        the GPU was busy for 80% or more of the frame
//     game       the GPU sat idle for 40% or more of the frame, waiting on the
//                game/CPU (PresentMon's CPU busy can't be used: for OpenGL and
//                Vulkan it's always the whole frame)
//     unknown    none of these, or no GPU numbers (older PresentMon)

const WINDOW_MS = 500;
const STEADY_WITHIN = 0.2;
const SLOW_FACTOR = 2.5; // scene matching (and 1.0.8's slow frame)
const FAST_MS = 1000 / 240; // the slow-frame factor and minimum scale between these
const SLOW_MS = 1000 / 60;
const BIG_FACTOR = 3;
const BIG_REFRESHES = 3;
const NOTICEABLE_REFRESHES = 1.5;
const DEFAULT_REFRESH_MS = 1000 / 60; // no refresh rate known
const SWING_SHARE = 0.5;
const PACING_MIN_SWINGS = 5;
const PACING_GAP_MS = 500;
const PACING_NEAR_FRAMES = 3; // a swing back this many frames later at most: frames flipping, not separate hitches
const PACING_MAX_MS = 5000;
const DETECT_VERSION = 2; // saved with each run: 2 = 1.1.0's slow frames and pacing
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
/**
 * pauseMs (Watch a game): a frame this long or longer is a pause (a loading
 * screen, the game in the background), not a stutter: it's left out of the
 * slow frames, steady share, uneven pacing and minutes, and listed in pauses
 * [{ atS, ms }]. Benchmark runs have none (a 2 s frame there is a stutter).
 */
function analyzeRun(frameTimes, { gpuBusy = [], gpuWait = [], clockSamples = [], pauseMs = Infinity } = {}) {
  const ft = frameTimes.filter((v) => Number.isFinite(v) && v > 0);
  if (ft.length !== frameTimes.length) throw new Error('frame times must all be positive numbers');
  if (ft.length < 2) return null;
  const { typical, end } = typicalFrames(ft);
  const clocks = clockSamples.filter((c) => Number.isFinite(c.clock) && c.clock > 0);
  const usualClock = clocks.length ? medianOf(clocks.map((c) => c.clock).sort((a, b) => a - b)) : null;
  let steady = 0;
  let withGpu = 0;
  const slow = [];
  const pauses = [];
  let pausedMs = 0;
  let ci = 0; // slow frames and clock readings are both in time order
  for (let i = 0; i < ft.length; i++) {
    if (ft[i] >= pauseMs) {
      pauses.push({ atS: Math.round(end[i] - ft[i]) / 1000, ms: Math.round(ft[i]) });
      pausedMs += ft[i];
      continue;
    }
    if (Math.abs(ft[i] - typical[i]) <= typical[i] * STEADY_WITHIN) steady++;
    if (Number.isFinite(gpuBusy[i])) withGpu++;
    if (!isSlow(ft[i], typical[i]) || (ft[i] < typical[i] * SLOW_FACTOR && !isSlow(ft[i], nearMedian(ft, i)))) continue;
    const atS = (end[i] - ft[i]) / 1000; // when the frame started
    let near = null;
    while (ci < clocks.length && atS - clocks[ci].atS > CLOCK_NEAR_S) ci++;
    for (let k = ci; k < clocks.length && clocks[k].atS - atS <= CLOCK_NEAR_S; k++) if (!near || Math.abs(clocks[k].atS - atS) < Math.abs(near.atS - atS)) near = clocks[k];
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
  const counted = ft.length - pauses.length;
  if (counted < 2) return null;
  const out = { steadyPct: (steady / counted) * 100, minutes: (end[ft.length - 1] - pausedMs) / 60000, slow, pacing: findPacing(ft, typical, end, pauseMs), hasGpu: withGpu > counted / 2 };
  if (Number.isFinite(pauseMs)) out.pauses = pauses;
  return out;
}

/** The slow-frame rule's factor and minimum for a typical frame of t ms. */
function slowRule(t) {
  const c = Math.min(Math.max(t, FAST_MS), SLOW_MS);
  const f = (c - FAST_MS) / (SLOW_MS - FAST_MS);
  return { factor: 1.4 + f * 0.6, minMs: Math.min(Math.max(t * 0.3, 1.5), 4) };
}
function isSlow(ms, t) {
  const r = slowRule(t);
  return ms >= t * r.factor && ms - t >= r.minMs;
}

// The middle of the 4 frames either side of frame i. A frame under 2.5× its
// typical one must also stand out from these: when a benchmark moves to a
// heavier scene, its first frames at the new speed are not hitches (the
// typical frame, a median over a second, lags behind the change).
function nearMedian(ft, i) {
  const v = [];
  for (let k = Math.max(0, i - 4); k <= Math.min(ft.length - 1, i + 4); k++) if (k !== i) v.push(ft[k]);
  return medianOf(v.sort((a, b) => a - b));
}

/** A slow frame's size: 'big', 'noticeable' or 'small' (refreshMs: the screen's refresh interval). */
function sizeOf(ms, typicalMs, refreshMs) {
  const r = refreshMs > 0 ? refreshMs : DEFAULT_REFRESH_MS;
  if (ms >= typicalMs * BIG_FACTOR && ms + 0.05 >= r * BIG_REFRESHES) return 'big';
  if (ms + 0.05 >= r * NOTICEABLE_REFRESHES) return 'noticeable';
  return 'small';
}
const SIZE_RANK = { small: 0, noticeable: 1, big: 2 };

/**
 * Stretches of uneven pacing: [{ atS, endS, swings, maxSwingMs }]. A swing is
 * a frame at least half a typical frame longer or shorter than the one before,
 * the other way from the swing before it, and within PACING_NEAR_FRAMES of it.
 */
function findPacing(ft, typical, end, pauseMs = Infinity) {
  const out = [];
  let swings = 0;
  let startMs = 0;
  let lastMs = -Infinity;
  let maxSwing = 0;
  let lastDelta = 0;
  let lastIdx = 0;
  const close = () => {
    if (swings >= PACING_MIN_SWINGS) out.push({ atS: Math.round(startMs) / 1000, endS: Math.round(lastMs) / 1000, swings, maxSwingMs: Math.round(maxSwing * 100) / 100 });
    swings = 0;
    maxSwing = 0;
  };
  for (let i = 1; i < ft.length; i++) {
    if (ft[i] >= pauseMs || ft[i - 1] >= pauseMs) { close(); lastDelta = 0; continue; } // a pause ends a stretch
    const d = ft[i] - ft[i - 1];
    if (Math.abs(d) < typical[i] * SWING_SHARE) continue;
    if (lastDelta && Math.sign(d) !== Math.sign(lastDelta) && i - lastIdx > PACING_NEAR_FRAMES) close();
    else if (lastDelta && Math.sign(d) !== Math.sign(lastDelta)) {
      const t = end[i] - ft[i];
      if (swings && (t - lastMs >= PACING_GAP_MS || t - startMs >= PACING_MAX_MS)) close();
      if (!swings) startMs = end[i - 1] - ft[i - 1];
      swings++;
      lastMs = end[i];
      maxSwing = Math.max(maxSwing, Math.abs(d));
    }
    lastDelta = d;
    lastIdx = i;
  }
  close();
  return out;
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

// Slow frames within 0.5 s of each other: one hitch. Returns lists of indexes into slow (sorted by time).
function groupSlow(slow) {
  const order = slow.map((f, i) => i).sort((x, y) => slow[x].atS - slow[y].atS);
  const groups = [];
  let prevEnd = -Infinity;
  for (const i of order) {
    const f = slow[i];
    if (!groups.length || f.atS - prevEnd > SAME_STUTTER_S) groups.push([]);
    groups[groups.length - 1].push(i);
    prevEnd = Math.max(prevEnd, f.atS + f.ms / 1000);
  }
  return groups;
}

/**
 * One hitch's frames (in time order, each with its size) as its stutters: big
 * frames more than 0.5 s apart are separate stutters even when smaller slow
 * frames in between chain them together (decided with the user on 2026-12-23).
 * The smaller frames go with the closest one. Returns lists of frames.
 */
function splitBig(frames) {
  const parts = [];
  for (const f of frames) {
    if (f.size !== 'big') continue;
    const last = parts[parts.length - 1];
    const endS = f.atS + f.ms / 1000;
    if (last && f.atS - last.endS <= SAME_STUTTER_S) last.endS = Math.max(last.endS, endS);
    else parts.push({ atS: f.atS, endS, frames: [] });
  }
  if (parts.length < 2) return [frames];
  const away = (p, f) => Math.max(p.atS - f.atS, f.atS - p.endS, 0);
  let k = 0;
  for (const f of frames) {
    while (k + 1 < parts.length && away(parts[k + 1], f) < away(parts[k], f)) k++;
    parts[k].frames.push(f);
  }
  return parts.map((p) => p.frames);
}

/**
 * Labels every slow frame of one benchmark's runs on one driver (needs them
 * all: the benchmark-scene and first-run labels compare runs). runs: [{ index,
 * test?, analysis, refreshMs? }] with analysis from analyzeRun; index is the
 * run's number in its test; refreshMs the screen's refresh interval (60 Hz if
 * unknown). A hitch with a 2.5× frame at the same spot as another run's 2.5×
 * frame is a benchmark scene; the first-run check compares the runs of each
 * test. Returns per run { index, test, slow (each with .label and .size),
 * counts (big frames by label), stutters, stuttersPerMin, small, smallPerMin,
 * pacing (stretches away from slow frames), pacingPerMin, lostMsPerMin,
 * steadyPct, hasGpu, refreshMs }.
 */
function labelRuns(runs) {
  const ok = runs.filter((r) => r.analysis);
  const multi = ok.length >= 2;
  const marked = (r) => r.analysis.slow.filter((s) => s.ms >= s.typicalMs * SLOW_FACTOR);
  const scenePoints = ok.map(marked);
  const groups = ok.map((r) => groupSlow(r.analysis.slow));
  const sceneGroup = ok.map((r, ri) => groups[ri].map((g) => multi && g.some((i) => {
    const s = r.analysis.slow[i];
    return s.ms >= s.typicalMs * SLOW_FACTOR && scenePoints.some((pts, oi) => oi !== ri && pts.some((x) => Math.abs(x.atS - s.atS) <= SAME_SPOT_S));
  })));
  // First run only: a test's run 1 (not a later one, when run 1 is left out) has 3 or more 2.5× frames away from
  // benchmark scenes, and at least 3× as many as that test's later runs have on average.
  const firstRuns = new Set();
  const unmatched = (ri) => groups[ri].reduce((n, g, gi) => n + (sceneGroup[ri][gi] ? 0 : g.filter((i) => { const s = ok[ri].analysis.slow[i]; return s.ms >= s.typicalMs * SLOW_FACTOR; }).length), 0);
  for (const test of new Set(ok.map((r) => r.test))) {
    const order = ok.map((r, i) => i).filter((i) => ok[i].test === test).sort((x, y) => ok[x].index - ok[y].index);
    if (order.length < 2 || ok[order[0]].index !== 1) continue;
    const first = unmatched(order[0]);
    const later = order.slice(1).reduce((n, i) => n + unmatched(i), 0) / (order.length - 1);
    if (first >= 3 && first >= 3 * later) firstRuns.add(order[0]);
  }
  return ok.map((r, ri) => {
    const refreshMs = r.refreshMs > 0 ? r.refreshMs : null;
    const slow = r.analysis.slow.map((s) => ({ ...s, size: sizeOf(s.ms, s.typicalMs, refreshMs) }));
    let stutters = 0;
    let small = 0;
    let lostMs = 0;
    // Uneven pacing next to a noticeable or big hitch (or a scene cut) is part
    // of it; a stretch with only small slow frames in it is uneven pacing, and
    // those frames aren't counted again as small hitches.
    const ends = groups[ri].map((g) => g.reduce((m, i) => Math.max(m, slow[i].atS + slow[i].ms / 1000), -Infinity));
    const near = (p, g, gi) => p.atS <= ends[gi] + SAME_SPOT_S && p.endS >= slow[g[0]].atS - SAME_SPOT_S;
    const pacing = (r.analysis.pacing || []).filter((p) => !groups[ri].some((g, gi) => near(p, g, gi) && (sceneGroup[ri][gi] || g.some((i) => slow[i].size !== 'small'))));
    groups[ri].forEach((g, gi) => {
      const scene = sceneGroup[ri][gi];
      for (const i of g) {
        const s = slow[i];
        if (scene) s.label = 'scene';
        else if (firstRuns.has(ri)) s.label = 'first-run';
        else if (clockDropped(s)) s.label = 'clock';
        else s.label = s.side === 'gpu' || s.side === 'game' ? s.side : 'unknown';
        if (!scene) lostMs += Math.max(0, s.ms - s.typicalMs);
      }
      if (scene) return;
      if (g.some((i) => slow[i].size === 'big')) stutters += splitBig(g.map((i) => slow[i])).length;
      else if (!pacing.some((p) => near(p, g, gi))) small++;
    });
    const counts = Object.fromEntries(LABELS.map((l) => [l, slow.filter((s) => s.size === 'big' && s.label === l).length]));
    const min = r.analysis.minutes;
    const per = (n) => (min > 0 ? n / min : null);
    return {
      index: r.index, test: r.test, slow, counts, stutters, stuttersPerMin: per(stutters),
      small, smallPerMin: per(small), pacing, pacingPerMin: per(pacing.length), lostMsPerMin: per(lostMs),
      steadyPct: r.analysis.steadyPct,
      hasGpu: !!r.analysis.hasGpu,
      refreshMs,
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
function describeSlow(s, others = 0, frameGen = false) {
  const detail = {
    scene: `at the same spot in ${others > 1 ? 'other runs' : 'another run'} too, so it’s the benchmark’s own (not counted)`,
    'first-run': 'only the first run had slow frames like this (shaders being built the first time)',
    clock: `the GPU clock was ${Math.round(s.clock)} MHz then, against its usual ${Math.round(s.usualClock)} MHz${s.reasons ? ` (${s.reasons})` : ''}`,
    gpu: Number.isFinite(s.gpuBusy) ? `the GPU was busy ${s.gpuBusy.toFixed(1)} ms of the ${s.ms.toFixed(1)} ms frame` : 'the GPU was busy for most of the frame',
    game: Number.isFinite(s.gpuBusy) ? `the GPU was busy only ${s.gpuBusy.toFixed(1)} ms of the ${s.ms.toFixed(1)} ms frame, waiting on the game or CPU` : 'the GPU sat idle waiting on the game or CPU',
    unknown: s.side === null ? (frameGen ? 'GPU numbers aren’t used with frame generation (generated frames’ GPU numbers say nothing about the game)' : 'PresentMon gave no GPU numbers for this run') : 'the GPU was neither clearly busy nor clearly idle',
  }[s.label];
  return [LABEL_TEXT[s.label], detail];
}

module.exports = { analyzeRun, labelRuns, countStutters, describeSlow, median, typicalFrames, gpuSide, slowRule, isSlow, sizeOf, findPacing, groupSlow, splitBig, LABELS, LABEL_TEXT, SLOW_FACTOR, STEADY_WITHIN, SIZE_RANK, DETECT_VERSION };
