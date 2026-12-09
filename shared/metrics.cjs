'use strict';

// Frame-time statistics. Input is frame times in milliseconds.
//
// 1% low / 0.1% low, two ways:
//  - percentile (main, used for the score): the 99th / 99.9th percentile
//    frame time converted to FPS, the way PresentMon / FrameView report it.
//  - average of worst (secondary): the mean of the slowest 1% / 0.1% of
//    frames converted to FPS, the way CapFrameX and many reviewers do.

function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return NaN;
  if (n === 1) return sortedAsc[0];
  const rank = (p / 100) * (n - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (rank - lo);
}

function mean(values) {
  if (values.length === 0) return NaN;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function median(values) {
  return percentile([...values].sort((a, b) => a - b), 50);
}

function worstAverage(sortedAsc, fraction) {
  const count = Math.max(1, Math.ceil(sortedAsc.length * fraction));
  return mean(sortedAsc.slice(sortedAsc.length - count));
}

const SPIKE_FACTOR = 2.5;
const HITCH_MS = 500;

function computeMetrics(frameTimesMs) {
  const ft = frameTimesMs.filter((v) => Number.isFinite(v) && v > 0);
  if (ft.length < 2) throw new Error('Not enough frames were captured to work out results.');
  const sorted = [...ft].sort((a, b) => a - b);
  const totalMs = ft.reduce((s, v) => s + v, 0);
  const med = percentile(sorted, 50);
  return {
    frames: ft.length,
    durationS: totalMs / 1000,
    avgFps: (ft.length * 1000) / totalMs,
    minFps: 1000 / sorted[sorted.length - 1],
    maxFps: 1000 / sorted[0],
    p1Low: 1000 / percentile(sorted, 99),
    p01Low: 1000 / percentile(sorted, 99.9),
    p1LowAvg: 1000 / worstAverage(sorted, 0.01),
    p01LowAvg: 1000 / worstAverage(sorted, 0.001),
    medianFrameMs: med,
    longestFrameMs: sorted[sorted.length - 1],
    spikes: ft.filter((v) => v > med * SPIKE_FACTOR).length,
    hitches: ft.filter((v) => v > HITCH_MS).length,
  };
}

// Run-to-run spread as a percentage of the median: (max - min) / median.
function spreadPct(values) {
  const v = values.filter(Number.isFinite);
  if (v.length < 2) return 0;
  const med = median(v);
  return med > 0 ? ((Math.max(...v) - Math.min(...v)) / med) * 100 : 0;
}

// --- PresentMon CSV -------------------------------------------------------

const FRAME_TIME_COLUMNS = ['MsBetweenPresents', 'FrameTime', 'MsBetweenAppStart'];

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

function parsePresentMonCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) return { frameTimes: [], application: null, runtime: null, presentMode: null, column: null };
  // Column names differ in case between PresentMon versions
  // (MsBetweenPresents in 1.x, msBetweenPresents in 2.x --v1_metrics).
  const header = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const find = (name) => header.indexOf(name.toLowerCase());
  const col = FRAME_TIME_COLUMNS.find((c) => find(c) >= 0);
  if (!col) throw new Error(`PresentMon output has no frame-time column (looked for ${FRAME_TIME_COLUMNS.join(', ')}).`);
  const idx = find(col);
  const swapIdx = find('SwapChainAddress');
  const appIdx = find('Application');
  const rtIdx = find('Runtime') >= 0 ? find('Runtime') : find('PresentRuntime');
  const modeIdx = find('PresentMode');

  // A process can have several swap chains (e.g. a launcher overlay); keep
  // the one that presented the most frames.
  const chains = new Map();
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i]);
    const v = Number(cells[idx]);
    if (!Number.isFinite(v) || v <= 0) continue;
    const key = swapIdx >= 0 ? cells[swapIdx] : 'all';
    let c = chains.get(key);
    if (!c) {
      c = { frameTimes: [], application: cells[appIdx] ?? null, runtime: cells[rtIdx] ?? null, presentMode: cells[modeIdx] ?? null };
      chains.set(key, c);
    }
    c.frameTimes.push(v);
  }
  let best = { frameTimes: [], application: null, runtime: null, presentMode: null };
  for (const c of chains.values()) if (c.frameTimes.length > best.frameTimes.length) best = c;
  return { ...best, column: col };
}

module.exports = { percentile, mean, median, computeMetrics, spreadPct, parsePresentMonCsv, splitCsvLine, SPIKE_FACTOR, HITCH_MS };
