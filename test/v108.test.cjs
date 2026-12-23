'use strict';
// 1.0.8: smoothness and stutter causes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { csvParser } = require('../main/presentmon.cjs');
const { FrameLog } = require('../shared/framelog.cjs');
const { analyzeRun, labelRuns, typicalFrames, gpuSide } = require('../shared/smoothness.cjs');

// A steady run: frames of `ms` with a little jitter (repeatable).
const HZ240 = 1000 / 240; // the user's screen: stutters are sized in its refreshes (1.1.0)
function steadyRun(seconds, ms = 4, seed = 1) {
  let r = seed;
  const rand = () => { r = (r * 1664525 + 1013904223) >>> 0; return r / 4294967296; };
  const n = Math.round((seconds * 1000) / ms);
  return Array.from({ length: n }, () => ms * (0.95 + rand() * 0.1));
}
// Put a slow frame of `ms` at about `atS` seconds into a run of frame times.
function slowAt(ft, atS, ms) {
  let t = 0;
  for (let i = 0; i < ft.length; i++) { if (t >= atS * 1000) { ft[i] = ms; return i; } t += ft[i]; }
  return -1;
}

// Lines from a real PresentMon 2.4.0 capture (2026-12-18, its default 2.x
// metrics): FurMark (OpenGL, "Other" runtime) and Heaven (DXGI, windowed).
const V2_HEAD = 'Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,TimeInMs,MsBetweenSimulationStart,MsBetweenPresents,MsBetweenDisplayChange,MsInPresentAPI,MsRenderPresentLatency,MsUntilDisplayed,CPUStartTimeInMs,MsBetweenAppStart,MsCPUBusy,MsCPUWait,MsGPULatency,MsGPUTime,MsGPUBusy,MsGPUWait,MsAnimationError,AnimationTime,MsFlipDelay,MsAllInputToPhotonLatency,MsClickToPhotonLatency';
const FURMARK = [
  'furmark.exe,5700,0x0,Other,0,0,1,Hardware: Legacy Flip,793.5461,NA,354.54759999999999,33.35980000000000,0.00000000000000,0.69700000000000,30.2306,438.9985,354.5476,354.5476,0.0000,9.4694,345.7752,6.5097,339.2655,-32.4856,438.9985,NA,NA,NA',
  'furmark.exe,5700,0x0,Other,0,0,1,Hardware: Legacy Flip,813.9468,NA,20.40070000000000,50.86680000000000,0.00000000000000,60.29770000000000,60.6967,793.5461,20.4007,20.4007,0.0000,18.5397,62.1587,3.3936,58.7651,303.6808,793.5461,NA,NA,NA',
];
const HEAVEN = [
  'Heaven.exe,19128,0x2F452510,DXGI,0,0,0,Composed: Copy with GPU GDI,5079.8523,NA,33.76990000000000,33.35880000000000,0.09930000000000,0.50470000000000,22.0221,5046.3844,33.5672,33.4679,0.0993,0.0027,33.9699,0.2378,33.7321,4558.6407,5046.3844,NA,NA,NA',
  'Heaven.exe,19128,0x2F452510,DXGI,0,0,0,Composed: Copy with GPU GDI,21756.0634,NA,5.42480000000000,16.69130000000000,3.19770000000000,8.02140000000000,28.7672,21754.3899,4.8712,1.6735,3.1977,5.5754,4.8378,4.8378,0.0000,-1.3957,21754.3899,NA,NA,NA',
  // Never shown (composed, faster than the screen): display columns are NA.
  'Heaven.exe,19128,0x2F452510,DXGI,0,0,0,Composed: Copy with GPU GDI,21761.1075,NA,5.04410000000000,NA,2.99350000000000,8.24930000000000,NA,21759.2611,4.8399,1.8464,2.9935,5.4499,5.2720,5.2720,0.0000,NA,NA,NA,NA,NA',
];

function parse(text, chunk = Infinity) {
  const frames = [];
  const p = csvParser((ft, sc, how, shownMs, newestMs, busy, wait) => frames.push({ ft, sc, how, shownMs, newestMs, busy, wait }));
  for (let i = 0; i < text.length; i += chunk) p.feed(text.slice(i, i + chunk));
  return { frames, p };
}

test('PresentMon 2.x columns: frame time, shown time in ms, GPU busy and wait', () => {
  const { frames, p } = parse([V2_HEAD, ...FURMARK, ...HEAVEN, ''].join('\r\n'));
  assert.ok(p.hasHeader && p.hasGpu);
  assert.equal(frames.length, 5);
  assert.equal(frames[1].ft, 20.4007);
  assert.equal(frames[1].shownMs, 813.9468, 'TimeInMs is already in ms');
  assert.equal(frames[1].busy, 3.3936);
  assert.equal(frames[1].wait, 58.7651);
  assert.equal(frames[1].how, 'Hardware: Legacy Flip|Other|0|1', 'PresentRuntime is the runtime');
  // Heaven's slow loading frame: the GPU sat idle nearly all of it.
  assert.equal(frames[2].busy, 0.2378);
  assert.equal(frames[2].wait, 33.7321);
  assert.equal(frames[4].ft, 5.0441, 'a frame never shown still counts');
});

test('PresentMon 2.x: lines split across chunks read the same', () => {
  const text = [V2_HEAD, ...FURMARK, ...HEAVEN, ''].join('\n');
  // newestMs is the newest frame of each batch, so it depends on the chunks by design.
  const strip = (fs) => fs.map(({ newestMs: _n, ...f }) => f);
  assert.deepEqual(strip(parse(text, 7).frames), strip(parse(text).frames));
});

test('PresentMon 1.x columns still work, without GPU numbers', () => {
  const head = 'Application,ProcessID,SwapChainAddress,Runtime,SyncInterval,PresentFlags,Dropped,TimeInSeconds,msInPresentAPI,msBetweenPresents,AllowsTearing,PresentMode';
  const line = 'furmark.exe,5700,0x0000000000000000,Other,0,0,0,0.81394680000000,0.00000000000000,20.40070000000000,1,Hardware: Legacy Flip';
  const { frames, p } = parse(`${head}\n${line}\n`);
  assert.ok(p.hasHeader && !p.hasGpu);
  assert.equal(frames[0].ft, 20.4007);
  assert.ok(Math.abs(frames[0].shownMs - 813.9468) < 1e-6, 'TimeInSeconds in ms');
  assert.ok(Number.isNaN(frames[0].busy) && Number.isNaN(frames[0].wait));
  assert.equal(frames[0].how, 'Hardware: Legacy Flip|Other|0|1');
});

test('the frame log keeps GPU busy and wait with each frame of the main window', () => {
  const log = new FrameLog();
  log.push(0, 10, 'A', '', 9.5, 0.5);
  log.push(10, 10, 'B', '', 1, 9); // an overlay: left out
  log.push(20, 30, 'A', '', 2, 28);
  log.push(30, 10, 'A'); // no GPU numbers
  const w = log.window(0, 40);
  assert.deepEqual(w.frameTimes, [10, 30, 10]);
  assert.deepEqual(w.gpuBusy.slice(0, 2), [9.5, 2]);
  assert.deepEqual(w.gpuWait.slice(0, 2), [0.5, 28]);
  assert.ok(Number.isNaN(w.gpuBusy[2]));
});

// --- smoothness -----------------------------------------------------------------

test('typical frame is the median of the surrounding second, so scene changes are not stutters', () => {
  // 5 s at 4 ms, then 5 s at 7 ms (a heavier scene): every frame is steady.
  const ft = [...Array(1250).fill(4), ...Array(714).fill(7)];
  const { typical } = typicalFrames(ft);
  assert.equal(typical[100], 4);
  assert.equal(typical[1900], 7);
  const a = analyzeRun(ft);
  assert.ok(a.steadyPct > 95, `steady ${a.steadyPct}`);
  assert.equal(a.slow.length, 0);
});

test('steady frames are within 20% of the typical frame; slow ones follow 1.1.0’s rule', () => {
  const ft = steadyRun(10);
  for (let i = 0; i < ft.length; i += 10) ft[i] = 4 * 1.5; // 10% of frames 50% long
  slowAt(ft, 5, 20); // one 20 ms stutter
  const a = analyzeRun(ft);
  assert.ok(a.steadyPct > 88 && a.steadyPct < 91, `steady ${a.steadyPct}`);
  // 1.1.0: at 250 FPS a frame 1.4× its neighbours and 1.5 ms longer is slow
  // (a small hitch), so the 50%-long frames are slow too; the stutter is the 20 ms one.
  assert.ok(a.slow.length > 200, `${a.slow.length} slow`);
  const big = a.slow.filter((f) => f.ms >= 3 * f.typicalMs);
  assert.equal(big.length, 1);
  assert.ok(Math.abs(big[0].atS - 5) < 0.01, `at ${big[0].atS}`);
  assert.equal(big[0].ms, 20);
  assert.ok(Math.abs(big[0].typicalMs - 4) < 0.3);
  assert.ok(Math.abs(a.minutes - 10 / 60) < 0.01);
});

test('GPU side of a slow frame from PresentMon numbers (real Heaven frames)', () => {
  assert.equal(gpuSide(33.77, 0.2378, 33.7321), 'game', 'GPU sat idle: waiting on the game');
  assert.equal(gpuSide(20, 19, 1), 'gpu');
  assert.equal(gpuSide(20, 12, 4), 'unknown', 'in between');
  assert.equal(gpuSide(20, NaN, NaN), null, 'no GPU numbers');
});

test('slow frames carry the GPU numbers and the clock at that moment', () => {
  const ft = steadyRun(10);
  const busy = ft.map((v) => v * 0.97);
  const wait = ft.map((v) => v * 0.03);
  const i = slowAt(ft, 4, 30);
  busy[i] = 3; wait[i] = 27; // GPU idle: the game held it up
  const j = slowAt(ft, 7, 30);
  busy[j] = 29; wait[j] = 1; // GPU busy the whole time
  const clockSamples = Array.from({ length: 20 }, (_, k) => ({ atS: k * 0.5, clock: k === 14 ? 2400 : 3200, reasons: k === 14 ? 'Power limit' : null }));
  const a = analyzeRun(ft, { gpuBusy: busy, gpuWait: wait, clockSamples });
  assert.ok(a.hasGpu);
  assert.deepEqual(a.slow.map((s) => s.side), ['game', 'gpu']);
  assert.equal(a.slow[0].usualClock, 3200);
  assert.equal(a.slow[1].clock, 2400);
  assert.equal(a.slow[1].reasons, 'Power limit');
});

test('labels: same spot in another run = benchmark scene, then clock, GPU, game, unknown', () => {
  const runs = [1, 2, 3].map((index) => {
    const ft = steadyRun(20, 4, index);
    const busy = ft.map((v) => v * 0.97);
    const wait = ft.map((v) => v * 0.03);
    slowAt(ft, 10 + index * 0.1, 40); // the benchmark's scene cut: every run, ±0.2 s
    if (index === 2) { const k = slowAt(ft, 3, 25); busy[k] = 24; wait[k] = 1; } // GPU
    if (index === 3) { const k = slowAt(ft, 15, 25); busy[k] = 2; wait[k] = 23; } // game
    if (index === 1) slowAt(ft, 6, 25); // at the clock drop
    return { index, refreshMs: HZ240, analysis: analyzeRun(ft, { gpuBusy: busy, gpuWait: wait, clockSamples: [{ atS: 6, clock: 2500 }, { atS: 1, clock: 3200 }, { atS: 2, clock: 3200 }] }) };
  });
  const out = labelRuns(runs);
  assert.deepEqual(out.map((r) => r.slow.map((s) => s.label)), [['clock', 'scene'], ['gpu', 'scene'], ['scene', 'game']]);
  assert.deepEqual(out.map((r) => r.stutters), [1, 1, 1], 'scene cuts are not stutters');
  assert.ok(out.every((r) => r.counts.scene === 1));
  assert.ok(Math.abs(out[0].stuttersPerMin - 3) < 0.1, 'one stutter in 20 s');
});

test('labels: only the first run stuttering = shaders being built (first run only)', () => {
  const runs = [1, 2, 3].map((index) => {
    const ft = steadyRun(20, 4, index);
    if (index === 1) for (const s of [2, 4, 7, 11]) slowAt(ft, s, 30);
    if (index === 3) slowAt(ft, 16, 30); // a random one later on
    return { index, analysis: analyzeRun(ft) };
  });
  const out = labelRuns(runs);
  assert.deepEqual(out[0].slow.map((s) => s.label), ['first-run', 'first-run', 'first-run', 'first-run']);
  assert.deepEqual(out[2].slow.map((s) => s.label), ['unknown'], 'no GPU numbers: unknown');
  // Without a clear difference it's not a first-run pattern.
  const even = labelRuns([1, 2].map((index) => {
    const ft = steadyRun(20, 4, index);
    for (const s of index === 1 ? [2, 5, 9] : [3, 13]) slowAt(ft, s, 30);
    return { index, analysis: analyzeRun(ft) };
  }));
  assert.ok(even[0].slow.every((s) => s.label === 'unknown'));
});

test('first run only: never said of run 2 when run 1 was left out', () => {
  const runs = [2, 3].map((index) => {
    const ft = steadyRun(20, 4, index);
    if (index === 2) for (const s of [2, 4, 7, 11]) slowAt(ft, s, 30);
    return { index, analysis: analyzeRun(ft) };
  });
  assert.deepEqual(labelRuns(runs)[0].slow.map((s) => s.label), ['unknown', 'unknown', 'unknown', 'unknown']);
});

test('each slow frame gets the clock reading nearest to it, within 0.75 s', () => {
  const ft = steadyRun(60, 4, 1);
  for (const s of [3, 3.1, 20, 41.3, 55]) slowAt(ft, s, 40);
  // A reading every 0.5 s, none from 18 to 22 s; the clock value is its time.
  const clockSamples = Array.from({ length: 120 }, (_, i) => ({ atS: i / 2 + 0.01, clock: 1000 + i, reasons: null })).filter((c) => c.atS < 18 || c.atS > 22);
  const { slow } = analyzeRun(ft, { clockSamples });
  assert.equal(slow.length, 5);
  for (const f of slow) {
    const near = clockSamples.filter((c) => Math.abs(c.atS - f.atS) <= 0.75).sort((a, b) => Math.abs(a.atS - f.atS) - Math.abs(b.atS - f.atS))[0];
    assert.equal(f.clock, near ? near.clock : null, `at ${f.atS} s`);
  }
  assert.equal(slow[2].clock, null);
});

test('one run alone: no benchmark-scene or first-run labels', () => {
  const ft = steadyRun(10);
  slowAt(ft, 5, 30);
  const [r] = labelRuns([{ index: 1, refreshMs: HZ240, analysis: analyzeRun(ft) }]);
  assert.equal(r.slow[0].label, 'unknown');
  assert.equal(r.stutters, 1);
});

test('a long Heaven-sized run is analysed quickly', () => {
  const ft = steadyRun(280, 3.6); // about 78 000 frames
  const t0 = performance.now();
  analyzeRun(ft);
  const ms = performance.now() - t0;
  assert.ok(ms < 1500, `${Math.round(ms)} ms`);
});

test('results file: smoothness saved with the run, slow frames read back; old runs have none', () => {
  const { ResultsDb } = require('../main/db.cjs');
  const { tempDir, removeDir } = require('./tmpdir.cjs');
  const path = require('node:path');
  const dir = tempDir('v108db');
  const db = new ResultsDb(path.join(dir, 'r.db'));
  try {
    const sid = db.startSession('621.47', 'RTX 5080');
    const base = { sessionId: sid, driverVersion: '621.47', benchKey: 'heaven', benchName: 'Heaven', runIndex: 1, isWarmup: false, valid: true, startedAt: 1 };
    const slow = [{ atS: 32.0123, ms: 33.7699, typicalMs: 4.8, gpuBusy: 0.2378, side: 'game', clock: 3105, usualClock: 3120, reasons: null },
      { atS: 50, ms: 20, typicalMs: 5, gpuBusy: null, side: null, clock: null, usualClock: null, reasons: 'Power limit' }];
    const id = db.insertRun({ ...base, steadyPct: 98.8, slowFrames: slow, smoothGpu: true });
    const old = db.insertRun({ ...base, runIndex: 2 });
    const r = db.getRun(id);
    assert.equal(r.steadyPct, 98.8);
    assert.equal(r.smoothGpu, true);
    assert.equal(r.slowFrames, undefined, 'not in the run list (can be long)');
    const back = db.slowFrames(id);
    assert.equal(back.length, 2);
    assert.deepEqual(back[0], { atS: 32.012, ms: 33.77, typicalMs: 4.8, gpuBusy: 0.24, side: 'game', clock: 3105, usualClock: 3120, reasons: null });
    assert.equal(back[1].side, null);
    assert.equal(back[1].reasons, 'Power limit');
    assert.equal(db.slowFrames(old), null);
    assert.equal(db.getRun(old).steadyPct, null);
    assert.equal(db.getRun(old).smoothGpu, false);
  } finally {
    db.close();
    removeDir(dir);
  }
});

test('each likely cause is said in words', () => {
  const { describeSlow } = require('../shared/smoothness.cjs');
  const base = { atS: 10, ms: 34, typicalMs: 5, gpuBusy: 0.24, side: 'game', clock: 2400, usualClock: 3100, reasons: 'Power limit' };
  assert.deepEqual(describeSlow({ ...base, label: 'scene' }, 2), ['Benchmark scene', 'at the same spot in other runs too, so it’s the benchmark’s own (not counted)']);
  assert.equal(describeSlow({ ...base, label: 'first-run' })[0], 'First run only');
  assert.equal(describeSlow({ ...base, label: 'clock' })[1], 'the GPU clock was 2400 MHz then, against its usual 3100 MHz (Power limit)');
  assert.equal(describeSlow({ ...base, label: 'game' })[1], 'the GPU was busy only 0.2 ms of the 34.0 ms frame, waiting on the game or CPU');
  assert.equal(describeSlow({ ...base, gpuBusy: 33, side: 'gpu', label: 'gpu' })[1], 'the GPU was busy 33.0 ms of the 34.0 ms frame');
  assert.equal(describeSlow({ ...base, gpuBusy: null, side: null, label: 'unknown' })[1], 'PresentMon gave no GPU numbers for this run');
  assert.equal(describeSlow({ ...base, gpuBusy: 20, side: 'unknown', label: 'unknown' })[1], 'the GPU was neither clearly busy nor clearly idle');
});

test('first run only is checked within each test, scene cuts across all runs', () => {
  const runs = [];
  for (const test of [1, 2]) {
    for (const index of [1, 2, 3]) {
      const ft = steadyRun(20, 4, test * 10 + index);
      if (test === 2 && index === 1) for (const s of [2, 5, 9]) slowAt(ft, s, 30); // only test 2's first run
      if (test === 1 && index === 2) slowAt(ft, 14, 30); // the same spot as...
      if (test === 2 && index === 3) slowAt(ft, 14.2, 30); // ...this one in the other test
      runs.push({ index, test, analysis: analyzeRun(ft) });
    }
  }
  const out = labelRuns(runs);
  assert.deepEqual(out[3].slow.map((s) => s.label), ['first-run', 'first-run', 'first-run']);
  assert.deepEqual(out[1].slow.map((s) => s.label), ['scene']);
  assert.deepEqual(out[5].slow.map((s) => s.label), ['scene']);
  assert.equal(out[0].slow.length, 0);
});

test('service: old runs get smoothness from their saved frame times in the background, once; each benchmark shows the median', async () => {
  const { ResultsDb } = require('../main/db.cjs');
  const { tempDir, removeDir } = require('./tmpdir.cjs');
  const { computeMetrics } = require('../shared/metrics.cjs');
  const path = require('node:path');
  const { Service } = require('../main/service.cjs');
  const dir = tempDir('v108svc');
  const file = path.join(dir, 'results.db');
  const db = new ResultsDb(file);
  const sid = db.startSession('600.01', 'RTX 5080');
  const stutterAt = [[5], [5, 12, 20, 27], [5, 33]]; // 5 s: in every run (the benchmark's own)
  stutterAt.forEach((at, i) => {
    const ft = steadyRun(40, 4, i + 1);
    for (const s of at) slowAt(ft, s, 40);
    // Saved the way 1.0.7 saved runs: frame times, no smoothness.
    db.insertRun({ sessionId: sid, driverVersion: '600.01', benchKey: 'heaven@2560x1440', benchName: 'Heaven', runIndex: i + 1, isWarmup: false, valid: true, startedAt: 1000 + i, capped: false, ...computeMetrics(ft), frameTimes: ft });
  });
  db.close();
  let svc;
  try {
    svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
    // The leaderboard doesn't wait: "—" first, then the window is told to show it.
    const ready = new Promise((resolve) => { svc.onSmoothReady = resolve; });
    const first = svc.leaderboard().rows.find((r) => r.version === '600.01').benches[0];
    assert.equal(first.smooth, null);
    await ready;
    assert.ok(svc.leaderboard().rows.find((r) => r.version === '600.01').benches[0].smooth.runs === 3);
    const runs = svc.scoringRuns();
    const sum = svc.smoothSummary(svc.scoredRuns(runs, '600.01', 'heaven@2560x1440'));
    assert.equal(sum.runs, 3);
    // Stutters: 0, 3 and 1 in 40 s each = 0, 4.5, 1.5 a minute; median 1.5.
    assert.ok(Math.abs(sum.stuttersPerMin - 1.5) < 0.05, `stutters/min ${sum.stuttersPerMin}`);
    assert.ok(sum.steadyPct > 95);
    // Saved, so the next start doesn't work it out again.
    const again = svc.db.listRuns();
    assert.ok(again.every((r) => Number.isFinite(r.steadyPct) && r.smoothGpu === false));
    assert.equal(svc.db.slowFrames(again[1].id).length, 4);
    const g = svc.frameGraph({ version: '600.01', benchKey: 'heaven@2560x1440', runId: again[1].id });
    assert.equal(g.smooth.stutters, 3);
    assert.deepEqual(g.smooth.slow.map((s) => s.label), ['scene', 'unknown', 'unknown', 'unknown']);
    assert.equal(g.smooth.slow[1].cause, 'Unknown');
    assert.match(g.smooth.slow[1].detail, /no GPU numbers/);
  } finally {
    if (svc) svc.db.close();
    removeDir(dir);
  }
});

test('slow frames in a row are one stutter (decided 2026-12-18)', () => {
  const { countStutters } = require('../shared/smoothness.cjs');
  const f = (atS, ms = 40) => ({ atS, ms });
  assert.equal(countStutters([]), 0);
  // A hitch of 70 slow frames back to back: one stutter.
  const burst = Array.from({ length: 70 }, (_, i) => f(5 + i * 0.08, 80));
  assert.equal(countStutters(burst), 1);
  // Within 0.5 s of the last one ending: the same stutter; further apart: a new one.
  assert.equal(countStutters([f(10), f(10.4), f(10.9)]), 1);
  assert.equal(countStutters([f(10), f(10.6)]), 2);
  assert.equal(countStutters([f(20), f(10)]), 2, 'order doesn’t matter');
  // Through a test's labels: a burst counts once in stutters, each frame in its cause's count.
  const ft = steadyRun(60, 4, 7);
  for (let i = 0; i < 10; i++) slowAt(ft, 30 + i * 0.05, 30);
  slowAt(ft, 45, 30);
  const [r] = labelRuns([{ index: 1, refreshMs: HZ240, analysis: analyzeRun(ft) }]);
  assert.equal(r.slow.length, 11);
  assert.equal(r.counts.unknown, 11);
  assert.equal(r.stutters, 2);
  assert.ok(Math.abs(r.stuttersPerMin - 2) < 0.05);
});

test('the run list is kept until the results file changes, and callers get their own copies', () => {
  const { ResultsDb } = require('../main/db.cjs');
  const { tempDir, removeDir } = require('./tmpdir.cjs');
  const path = require('node:path');
  const dir = tempDir('dd-runs-cache-');
  const db = new ResultsDb(path.join(dir, 'results.db'));
  try {
    const sid = db.startSession('621.47', 'GPU');
    const base = { sessionId: sid, driverVersion: '621.47', benchKey: 'k', benchName: 'K', isWarmup: false, valid: true, source: 'presentmon' };
    const a = db.insertRun({ ...base, runIndex: 1, startedAt: 1, avgFps: 100 });
    assert.equal(db.listRuns().length, 1);
    // A caller changing what it got doesn't change the next caller's list.
    db.listRuns()[0].avgFps = 1;
    assert.equal(db.listRuns()[0].avgFps, 100);
    // Every kind of write shows at once.
    db.insertRun({ ...base, runIndex: 2, startedAt: 2, avgFps: 90 });
    assert.equal(db.listRuns().length, 2);
    db.setRunLeftOut(a, true);
    assert.equal(db.listRuns()[0].leftOut, true);
    db.setSmoothness(a, { steadyPct: 97.5, slowFrames: [], smoothGpu: false });
    assert.equal(db.listRuns()[0].steadyPct, 97.5);
    db.invalidateSession(sid, 'driver changed');
    assert.ok(db.listRuns().every((r) => !r.valid));
    db.deleteRuns([a]);
    assert.deepEqual(db.listRuns().map((r) => r.runIndex), [2]);
    assert.equal(db.getRun(a), null);
  } finally {
    db.db.close();
    removeDir(dir);
  }
});

test('only the installed copy shows notifications (a test copy would take over the Start menu shortcut)', () => {
  const { isInstalledCopy } = require('../shared/notify.cjs');
  const files = new Set(['C:\\Users\\me\\AppData\\Local\\Programs\\DriverDuel\\Uninstall DriverDuel.exe']);
  const exists = (p) => files.has(p);
  assert.equal(isInstalledCopy('C:\\Users\\me\\AppData\\Local\\Programs\\DriverDuel\\DriverDuel.exe', exists), true, 'installed');
  assert.equal(isInstalledCopy('C:\\src\\gpu-driver-tester\\release\\win-unpacked\\DriverDuel.exe', exists), false, 'unpacked build');
  assert.equal(isInstalledCopy('C:\\src\\gpu-driver-tester\\node_modules\\electron\\dist\\electron.exe', exists), false, 'development');
  for (const odd of ['', 'DriverDuel.exe', '\\DriverDuel.exe', undefined, null]) assert.equal(isInstalledCopy(odd, exists), false, String(odd));
  // The real check, against this PC: the test runner (node.exe) has no uninstaller beside it.
  assert.equal(isInstalledCopy(process.execPath, require('node:fs').existsSync), false);
});
