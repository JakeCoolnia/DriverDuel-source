'use strict';

// The fixes after the first real test (driver 617.14, 2026-12-08): a
// benchmark that never draws is given up on quickly, capped runs don't mix
// into the scores, and stress FPS per second is counted properly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, removeDir } = require('./tmpdir.cjs');
const { DatabaseSync } = require('node:sqlite');
const { ResultsDb } = require('../main/db.cjs');
const { smoothSeries, worstSecond } = require('../shared/stability.cjs');
const { buildLeaderboard } = require('../shared/scoring.cjs');
const { representativeRun } = require('../shared/frametimes.cjs');
const { driftBetweenSessions } = require('../shared/drift.cjs');
const { capReasons, programLogReason, programStartFailed, SCREEN_RETRY_S, NO_DRAW_S } = require('../main/runner.cjs');
const { HEAVEN, getBenchmark } = require('../main/benchmarks.cjs');
const { legForDisplay } = require('../main/service.cjs');

const run = (o) => ({ isWarmup: false, valid: true, benchKey: 'fm', benchName: 'FurMark', sessionId: 1, runIndex: 1, startedAt: 1, avgFps: 320, p1Low: 300, p01Low: 280, minFps: 1, maxFps: 400, p1LowAvg: 290, p01LowAvg: 270, capped: false, ...o });

// --- stress FPS per second ---------------------------------------------------------

test('older stress legs: bursts are evened out, a real hang still shows', () => {
  // Real stretch from 617.14's OpenGL stress test (seconds 488–503), no frame over 500 ms.
  const burst = [236, 242, 237, 20, 458, 0, 477, 241, 16, 0, 462, 478, 0, 237, 238, 476, 237, 240, 238, 241];
  const smooth = smoothSeries(burst, { noLongFrames: true });
  assert.ok(smooth.slice(4, -4).every((v) => v > 200 && v < 280), JSON.stringify(smooth));
  // A real 10-second hang still shows as a deep dip.
  const hang = [...Array(30).fill(240), ...Array(10).fill(0), ...Array(30).fill(240)];
  assert.ok(worstSecond(smoothSeries(hang)) <= 80);
  // A second with no frames and none doubled nearby: the recording lost it.
  // Filled in only when no frame took over 500 ms.
  const lost = [...Array(30).fill(240), 0, ...Array(30).fill(240)];
  assert.ok(smoothSeries(lost, { noLongFrames: true }).every((v) => v === 240));
  assert.ok(Math.min(...smoothSeries(lost)) < 240);
});

test('worst second skips loading, the last partial second and seconds without a recording', () => {
  assert.equal(worstSecond([0, 0, 10, 10, 10, 240, 236, null, 238, 12], 5), 236);
  assert.equal(worstSecond([240, 240], 5), null);
  assert.equal(worstSecond([null, null, null, null, null, null, null, 5], 5), null);
});

test('worst second: settling counts from the first frame (FurMark fills video memory first)', () => {
  // Real 2026-12-18 leg: 15 s with no frames, a half-filled first second (16), then 35–39.
  const furmark = [...Array(15).fill(null), 16, 38, 38, 37, 37, 38, 35, 38, 36, 37, 38];
  assert.equal(worstSecond(furmark, 0, 5), 35);
  assert.equal(worstSecond(furmark, 5), 16, 'the old rule counted from the start');
  // Heaven: its 30 s of loading still decide when there's less before the first frame.
  const heaven = [null, null, null, null, 0, 0, 0, 101, 93, ...Array(25).fill(200), 180, 200, 190];
  assert.equal(worstSecond(heaven, 30, 5), 180);
});

test('stress legs: exact series shown as they are; older ones as 15-second averages, worst second unknown', () => {
  const series = [0, 0, 74, ...Array(30).fill(237), 0, 478, ...Array(30).fill(237), 120];
  const old = legForDisplay({ benchKey: 'furmark-gl@2560x1440', seriesExact: 0, hitches: 0, minSecondFps: null }, series);
  assert.equal(old.seriesExact, false);
  assert.equal(old.minSecondFps, null);
  assert.ok(old.fpsSeries.slice(8, -5).every((v) => v > 220 && v < 260), JSON.stringify(old.fpsSeries));
  const exact = legForDisplay({ benchKey: 'furmark-gl@2560x1440', seriesExact: 1, minSecondFps: 231 }, [0, 74, 237, 231, 237]);
  assert.deepEqual(exact.fpsSeries, [0, 74, 237, 231, 237]);
  assert.equal(exact.minSecondFps, 231);
  // Heaven loads for 30 s, so its loading seconds don't count.
  const heaven = legForDisplay({ benchKey: 'heaven@2560x1440', seriesExact: 1, minSecondFps: null }, [...Array(30).fill(3), ...Array(20).fill(150), 2]);
  assert.equal(heaven.minSecondFps, 150);
});

// --- capped runs ---------------------------------------------------------------------

test('capped runs are kept apart from uncapped runs and not scored', () => {
  const runs = [
    run({ driverVersion: '617.14', avgFps: 322, p1Low: 310 }),
    run({ driverVersion: '617.14', avgFps: 318, p1Low: 287 }),
    run({ driverVersion: '617.14', avgFps: 237, p1Low: 224, capped: true, warning: 'FPS looks capped (GPU load was only 69%).' }),
  ];
  const lb = buildLeaderboard({ runs });
  const b = lb.rows[0].benches[0];
  assert.equal(b.runs, 2);
  assert.equal(b.cappedRuns, 1);
  assert.equal(b.cappedStats.runs, 1);
  assert.equal(b.cappedStats.median.avgFps, 237);
  assert.equal(b.capped, false);
  assert.equal(lb.rows[0].totalRuns, 2);
  assert.equal(lb.rows[0].cappedRuns, 1);
  assert.equal(lb.rows[0].capped, false);
  assert.equal(b.median.avgFps, 320);
  assert.deepEqual(b.warnings, []);
});

test('a benchmark with only capped runs isn’t scored; its capped numbers are kept apart', () => {
  const runs = [
    run({ driverVersion: '617.14', benchKey: 'vk', benchName: 'Vulkan', avgFps: 237, capped: true, warning: 'FPS looks capped.' }),
    run({ driverVersion: '617.14', benchKey: 'vk', benchName: 'Vulkan', avgFps: 237.1, capped: true, warning: 'FPS looks capped.' }),
  ];
  const row = buildLeaderboard({ runs }).rows[0];
  assert.equal(row.benches[0].runs, 0);
  assert.equal(row.benches[0].capped, true);
  assert.equal(row.benches[0].cappedRuns, 2);
  assert.equal(row.benches[0].cappedStats.median.avgFps, 237.05);
  assert.equal(row.benches[0].notScored, 'capped');
  assert.ok(Number.isNaN(row.benches[0].median.avgFps));
  assert.ok(Number.isNaN(row.score));
  assert.equal(row.capped, true);
});

test('capped runs never compare with uncapped ones, either way round', () => {
  const runs = [
    // Baseline 617.14: OpenGL uncapped, Vulkan only capped.
    run({ driverVersion: '617.14', startedAt: 1, benchKey: 'gl', benchName: 'GL', avgFps: 320, p1Low: 300 }),
    run({ driverVersion: '617.14', startedAt: 2, benchKey: 'vk', benchName: 'VK', avgFps: 237, p1Low: 224, capped: true }),
    // 620.02: OpenGL only capped, Vulkan uncapped.
    run({ driverVersion: '620.02', startedAt: 3, benchKey: 'gl', benchName: 'GL', avgFps: 237, p1Low: 225, capped: true }),
    run({ driverVersion: '620.02', startedAt: 4, benchKey: 'vk', benchName: 'VK', avgFps: 300, p1Low: 290 }),
    // 621.24: everything capped.
    run({ driverVersion: '621.24', startedAt: 5, benchKey: 'gl', benchName: 'GL', avgFps: 237, p1Low: 225, capped: true }),
  ];
  const lb = buildLeaderboard({ runs, baseline: '617.14' });
  const row = (v) => lb.rows.find((r) => r.version === v);
  const bench = (v, k) => row(v).benches.find((b) => b.key === k);
  assert.equal(bench('620.02', 'gl').notScored, 'capped');
  assert.equal(bench('620.02', 'vk').notScored, 'base-capped');
  assert.equal(row('620.02').status, 'no-shared');
  assert.equal(row('621.24').status, 'capped-only');
  assert.ok(Number.isNaN(row('621.24').score));
  assert.equal(row('617.14').score, 100);
  assert.equal(bench('617.14', 'vk').notScored, 'capped');
});

test('the suggested baseline is the first driver with uncapped runs', () => {
  const runs = [
    run({ driverVersion: '610.00', startedAt: 1, capped: true }),
    run({ driverVersion: '617.14', startedAt: 2 }),
  ];
  assert.equal(buildLeaderboard({ runs }).baseline, '617.14');
  assert.equal(buildLeaderboard({ runs: runs.slice(0, 1) }).baseline, '610.00');
});

test('a warning that isn’t about a cap doesn’t mark the driver capped', () => {
  const runs = [run({ driverVersion: '617.14', warning: 'PresentMon measured 200 FPS but Heaven reported 240 (17% apart).' })];
  const row = buildLeaderboard({ runs }).rows[0];
  assert.equal(row.capped, false);
  assert.equal(row.benches[0].warnings.length, 1);
});

test('frame-time graph and drift check use uncapped runs when there are any', () => {
  const runs = [
    run({ id: 1, driverVersion: '617.14', p1Low: 300, capped: false }),
    run({ id: 2, driverVersion: '617.14', p1Low: 224, capped: true }),
    run({ id: 3, driverVersion: '617.14', p1Low: 222, capped: true }),
  ];
  assert.equal(representativeRun(runs).id, 1);
  assert.equal(representativeRun(runs.slice(1)).capped, true);
  // A capped retest of the same driver isn't drift.
  const drift = driftBetweenSessions([
    run({ driverVersion: '617.14', sessionId: 1, startedAt: 1, avgFps: 320, p1Low: 300 }),
    run({ driverVersion: '617.14', sessionId: 1, startedAt: 2, avgFps: 321, p1Low: 301 }),
    run({ driverVersion: '617.14', sessionId: 2, startedAt: 3, avgFps: 237, p1Low: 224, capped: true }),
    run({ driverVersion: '617.14', sessionId: 2, startedAt: 4, avgFps: 237, p1Low: 225, capped: true }),
  ]);
  assert.deepEqual(drift, []);
});

test('cap reasons: low GPU load and FPS stuck at the refresh rate', () => {
  assert.deepEqual(capReasons({ avgFps: 322, utilAvg: 97 }, 240), []);
  const r = capReasons({ avgFps: 236.9, utilAvg: 76 }, 240);
  assert.equal(r.length, 2);
  assert.match(r[0], /76%/);
});

test('low GPU load is a cap only when frames bunch at a limit', () => {
  const { heldBackNote, framesAtFloor } = require('../main/runner.cjs');
  let seed = 1;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  // V-Sync / frame limiter at 200 FPS: frames sit at 5 ms.
  const limited = Array.from({ length: 2000 }, () => 5 + (rand() - 0.5) * 0.1);
  // Heaven in OpenGL: 120–300 FPS as the scene changes.
  const spread = Array.from({ length: 2000 }, () => 3.3 + rand() * 5);
  assert.ok(framesAtFloor(limited) > 0.9);
  assert.ok(framesAtFloor(spread) < 0.3);
  assert.match(capReasons({ avgFps: 200, utilAvg: 80, frameTimes: limited }, 240)[0], /GPU load was only 80%/);
  assert.equal(heldBackNote({ avgFps: 200, utilAvg: 80, frameTimes: limited }, 'X'), null);
  assert.deepEqual(capReasons({ avgFps: 194, utilAvg: 88, frameTimes: spread }, 240), []);
  assert.match(heldBackNote({ avgFps: 194, utilAvg: 88, frameTimes: spread }, 'Heaven'), /^ℹ Heaven: GPU load averaged 88%, but FPS wasn’t held at a limit/);
  assert.equal(heldBackNote({ avgFps: 300, utilAvg: 97, frameTimes: spread }, 'X'), null, 'full load: no note');
});

test('database: older runs get the capped flag from their warning; older legs are marked not exact', () => {
  const dir = tempDir('fix');
  const file = path.join(dir, 'r.db');
  let db = new ResultsDb(file);
  const sid = db.startSession('617.14', 'GPU', '26300.9974');
  db.insertRun(run({ sessionId: sid, driverVersion: '617.14', warning: null }));
  db.insertRun(run({ sessionId: sid, driverVersion: '617.14', warning: 'FPS looks capped (GPU load was only 69%). Turn off V-Sync.' }));
  db.insertRun(run({ sessionId: sid, driverVersion: '617.14', warning: 'PresentMon measured 200 FPS but Heaven reported 240.' }));
  const leg = db.startStabilityLeg({ sessionId: sid, driverVersion: '617.14', benchKey: 'furmark-gl@2560x1440', benchName: 'FurMark', preset: 'quick', plannedS: 60, startedAt: 1 });
  db.endStabilityLeg(leg, { endedAt: 2, ranS: 60, result: 'pass', fpsSeries: [237, 0, 478] });
  db.close();
  // Make it look like a database from before these columns.
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE runs DROP COLUMN capped; ALTER TABLE stability_legs DROP COLUMN series_exact;');
  raw.close();

  db = new ResultsDb(file);
  assert.deepEqual(db.listRuns().map((r) => r.capped), [false, true, false]);
  const [l] = db.listStabilityLegs();
  assert.equal(l.seriesExact, null);
  // New legs and runs store the flags.
  const leg2 = db.startStabilityLeg({ sessionId: sid, driverVersion: '617.14', benchKey: 'furmark-gl@2560x1440', benchName: 'FurMark', preset: 'quick', plannedS: 60, startedAt: 3 });
  db.endStabilityLeg(leg2, { endedAt: 4, ranS: 60, result: 'pass', fpsSeries: [237, null, 238], seriesExact: true });
  assert.equal(db.listStabilityLegs().find((x) => x.id === leg2).seriesExact, 1);
  assert.deepEqual(db.fpsSeries(leg2), [237, null, 238]);
  const rid = db.insertRun(run({ sessionId: sid, driverVersion: '617.14', capped: true }));
  assert.equal(db.getRun(rid).capped, true);
  db.close();
  removeDir(dir);
});

// --- a benchmark that never draws --------------------------------------------------

test('never-drew limit: a minute, plus loading time for Heaven', () => {
  assert.equal(NO_DRAW_S, 60);
  assert.equal(HEAVEN.loadS, 30);
  assert.equal(getBenchmark('superposition').loadS, undefined);
});

// Heaven's log as on 2026-12-08, its lines timed `at` (a Date).
function heavenLog(at, extra = '') {
  const t = at.toTimeString().slice(0, 8);
  return `<html><head><title>Unigine log file</title>
<style type="text/css">
.e { background-color: #ff9933; color: #1a242a; }
</style></head><body><h1>Unigine log file</h1>${extra}
<div class="m">${t} Loading "dxgi.dll"...</div>
<div class="m">${t} Set 2560x1440 fullscreen video mode</div>
<div class="e">${t} Direct3D11 error: 0x087A0001</div>
<div class="e">${t} D3D11AppWindow::create_context(): CreateSwapChain(): failed</div>
<div class="e">${t} Engine::video_restart(): can't set 2560x1440 fullscreen video mode</div>
</body></html>`;
}

test('Heaven’s own log says why it couldn’t start (real log from 2026-12-08)', () => {
  const dir = tempDir('heaven');
  const exe = path.join(dir, 'Heaven.exe');
  fs.writeFileSync(path.join(dir, 'log.html'), heavenLog(new Date()));
  const why = programLogReason(HEAVEN, exe, Date.now() - 1000);
  assert.match(why, /^Engine::video_restart\(\): can't set 2560x1440 fullscreen video mode · Direct3D11 error: 0x087A0001$/);
  // A log from an earlier run isn't this run's reason.
  assert.equal(programLogReason(HEAVEN, exe, Date.now() + 60000), null);
  // Benchmarks without a log, or no log file: nothing.
  assert.equal(programLogReason(getBenchmark('superposition'), exe, 0), null);
  fs.rmSync(path.join(dir, 'log.html'));
  assert.equal(programLogReason(HEAVEN, exe, 0), null);
  removeDir(dir);
});

test('A failed start is read from Heaven’s log, only this launch’s lines (2026-12-09)', () => {
  const dir = tempDir('heaven');
  const exe = path.join(dir, 'Heaven.exe');
  const file = path.join(dir, 'log.html');
  // "Covered or still switching" (0x087A0001): failed, and worth one more try.
  fs.writeFileSync(file, heavenLog(new Date()));
  assert.deepEqual(programStartFailed(HEAVEN, exe, Date.now() - 1000), { screenBusy: true });
  // Another reason it can't set the mode: failed, but not the busy screen.
  fs.writeFileSync(file, `<div class="m">${new Date().toTimeString().slice(0, 8)} Set 2560x1440 windowed video mode</div>
<div class="e">${new Date().toTimeString().slice(0, 8)} Engine::video_restart(): can't set 2560x1440 windowed video mode</div>`);
  assert.deepEqual(programStartFailed(HEAVEN, exe, Date.now() - 1000), { screenBusy: false });
  // Lines from an earlier launch kept in the same file don't count.
  fs.writeFileSync(file, heavenLog(new Date(Date.now() - 10 * 60000), ''));
  fs.utimesSync(file, new Date(), new Date());
  assert.equal(programStartFailed(HEAVEN, exe, Date.now() - 1000), null);
  assert.equal(programLogReason(HEAVEN, exe, Date.now() - 1000), null);
  // A normal start: nothing.
  fs.writeFileSync(file, `<div class="m">${new Date().toTimeString().slice(0, 8)} Set 2560x1440 fullscreen video mode</div>`);
  assert.equal(programStartFailed(HEAVEN, exe, Date.now() - 1000), null);
  // Benchmarks without a start-failure check: nothing.
  assert.equal(programStartFailed(getBenchmark('superposition'), exe, 0), null);
  removeDir(dir);
});

test('A full-screen benchmark rests longer after the last program closed', async () => {
  assert.equal(HEAVEN.relaunchS, 15);
  assert.equal(getBenchmark('superposition').relaunchS, 15);
  assert.equal(getBenchmark('furmark-gl').relaunchS, undefined);
  const { Runner } = require('../main/runner.cjs');
  const waited = async (bench, restedMs) => {
    const r = Object.create(Runner.prototype);
    r.wakers = new Set();
    r.lastClosedAt = Date.now() - restedMs;
    const t0 = Date.now();
    await r.cooldown({ cooldownS: 0.05 }, bench);
    return Date.now() - t0;
  };
  assert.ok(await waited(null, 0) < 200, 'a FurMark-style rest is the usual one');
  assert.ok(await waited({ relaunchS: 0.4 }, 0) >= 350, 'full screen waits its own, longer rest');
  assert.ok(await waited({ relaunchS: 0.4 }, 1000) < 50, 'no wait when it already rested that long');
  assert.equal(SCREEN_RETRY_S, 20);
});

test('Stop cuts a rest short', async () => {
  const { Runner } = require('../main/runner.cjs');
  const r = new Runner({ db: null, tools: {} });
  r.active = true;
  const t0 = Date.now();
  const resting = r.rest(5000);
  setTimeout(() => r.cancel(), 50);
  await resting;
  assert.ok(Date.now() - t0 < 1000, `ended after ${Date.now() - t0} ms`);
  assert.equal(r.wakers.size, 0);
  // Once stopped, a new rest doesn't wait at all.
  const t1 = Date.now();
  await r.rest(5000);
  assert.ok(Date.now() - t1 < 50);
});

// How frames reached the screen, to tell a compositor cap from a V-Sync one.
const { summarizePresent, describePresent } = require('../main/presentmon.cjs');
const { presentHint } = require('../main/runner.cjs');
const { FrameLog } = require('../shared/framelog.cjs');

test('present mode: the most common way frames reached the screen, in plain words', () => {
  const hows = new Map([['Hardware: Independent Flip|DXGI|0|1', 900], ['Composed: Flip|DXGI|0|0', 100]]);
  const p = summarizePresent(hows);
  assert.deepEqual(p, { presentMode: 'Hardware: Independent Flip', runtime: 'DXGI', syncInterval: 0, tearing: true, share: 0.9 });
  assert.equal(describePresent(p), 'Hardware: Independent Flip (DXGI, sync interval 0, tearing allowed)');
  // OpenGL and Vulkan show as runtime "Other" with sync interval -1 (unknown).
  const gl = summarizePresent(new Map([['Hardware: Legacy Flip|Other|-1|0', 10], ['Composed: Flip|Other|-1|0', 8]]));
  assert.equal(gl.syncInterval, null);
  assert.equal(describePresent(gl), 'Hardware: Legacy Flip (OpenGL/Vulkan, no tearing, 56% of frames)');
  // A PresentMon without these columns: nothing to say.
  assert.equal(summarizePresent(new Map()), null);
  assert.equal(describePresent(null), null);
  assert.equal(describePresent(summarizePresent(new Map([['Composed: Flip|||', 5]]))), 'Composed: Flip');
});

test('frame log: present mode of the main window only, inside the measured part', () => {
  const log = new FrameLog();
  for (let i = 0; i < 10; i++) log.push(i * 10, 4, 'A', i < 8 ? 'Hardware: Independent Flip|DXGI|0|1' : 'Composed: Flip|DXGI|0|0');
  log.push(55, 4, 'overlay', 'Composed: Flip|DXGI|1|0');
  const { hows } = log.window(0, 75);
  assert.deepEqual([...hows], [['Hardware: Independent Flip|DXGI|0|1', 8]]);
});

test('capped warning says how frames reached the screen and what that points to', () => {
  const composed = summarizePresent(new Map([['Composed: Flip|DXGI|0|0', 1]]));
  const hint = presentHint(composed, 'Hardware: Independent Flip (DXGI, sync interval 0, tearing allowed)');
  assert.match(hint, /^Frames reached the screen as Composed: Flip \(DXGI, sync interval 0, no tearing\); earlier uncapped runs used Hardware: Independent Flip/);
  assert.match(hint, /desktop compositor/);
  const direct = summarizePresent(new Map([['Hardware: Legacy Flip|Other|-1|0', 1]]));
  const same = describePresent(direct);
  assert.match(presentHint(direct, same), /, the same as earlier uncapped runs\. That path goes straight to the screen, so the limit came from V-Sync or a frame limit/);
  assert.equal(presentHint(null, null), '');
});

// Which program had the active window during a run.
const fgw = require('../main/foreground.cjs');

test('active window: time other programs had it, inside the measured part only', () => {
  const tl = [
    { at: 0, pid: 5, proc: 'furmark', label: 'FurMark' },
    { at: 10000, pid: 7, proc: 'brave', label: 'Brave Browser' },
    { at: 40000, pid: 0, proc: '', label: '' }, // no active window: not counted
    { at: 41000, pid: 9, proc: 'claude', label: 'Claude' },
    { at: 43000, pid: 5, proc: 'FurMark', label: 'FurMark' }, // case doesn't matter
  ];
  assert.deepEqual(fgw.awayTime(tl, 'furmark.exe', 5000, 60000), [{ label: 'Brave Browser', ms: 30000 }, { label: 'Claude', ms: 2000 }]);
  assert.deepEqual(fgw.awayTime(tl, 'furmark.exe', 15000, 20000), [{ label: 'Brave Browser', ms: 5000 }]);
  assert.deepEqual(fgw.awayTime(tl, 'furmark.exe', 50000, 60000), []);
  assert.deepEqual(fgw.awayTime([], 'furmark.exe', 0, 1000), []);
  assert.deepEqual(fgw.awayTime(null, 'furmark.exe', 0, 1000), []);
});

test('active window: said in plain words, short blips left out', () => {
  assert.equal(fgw.describeAway([]), null);
  assert.equal(fgw.describeAway([{ label: 'Claude', ms: 400 }]), null);
  assert.equal(fgw.describeAway([{ label: 'Brave Browser', ms: 48200 }]), 'Brave Browser was the active window for 48 s of this run, not the benchmark.');
  assert.equal(fgw.describeAway([{ label: 'Brave Browser', ms: 95000 }, { label: 'Claude', ms: 3000 }, { label: 'Explorer', ms: 200 }]),
    'Other programs were the active window for 1 min 38 s of this run, not the benchmark (Brave Browser 1 min 35 s, Claude 3 s).');
  assert.equal(fgw.exeBase('C:/Program Files/Geeks3D/FurMark2_x64/FurMark.exe'), 'furmark');
});

test('test hook: the benchmark is active and alone on the GPU, except as scheduled', async () => {
  const m = fgw.fakeMonitor([{ watch: 2, label: 'Brave Browser' }, { gpu: 2, label: 'Brave Browser', proc: 'brave', engine: 'videodecode', ms: 8000 }]);
  const focus = [];
  m.focus('furmark.exe', (r) => focus.push(r));
  const a1 = await m.gpuSnapshot();
  const a2 = await m.gpuSnapshot(true);
  const t1 = m.timeline[0].at;
  m.focus('furmark.exe', (r) => focus.push(r));
  const b1 = await m.gpuSnapshot();
  const b2 = await m.gpuSnapshot(true);
  await new Promise((r) => setImmediate(r));
  // Launch 1: nothing else. Launch 2: Brave active, and 8 s of video decoding.
  assert.equal(fgw.awayTime(m.timeline, 'furmark.exe', t1, m.timeline[1].at).length, 0);
  assert.deepEqual(fgw.awayTime(m.timeline, 'furmark.exe', m.timeline[1].at, m.timeline[1].at + 10000), [{ label: 'Brave Browser', ms: 10000 }]);
  assert.deepEqual(focus, ['already', 'False']);
  assert.deepEqual(fgw.gpuUse(a1, a2, { exeName: 'furmark.exe' }), []);
  assert.deepEqual(fgw.gpuUse(b1, b2, { exeName: 'furmark.exe' }), [{ label: 'Brave Browser', ms: 8000, kind: 'video playback' }]);
});

const gpuSnap = (at, procs) => ({ at, procs: new Map(procs.map(([pid, proc, label, eng]) => [pid, { proc, label, eng }])) });

test('other programs’ GPU use: what changed between two snapshots, Windows and the benchmark left out', () => {
  const before = gpuSnap(0, [
    [10, 'brave', 'Brave Browser', { '3d': 50_000_000, videodecode: 10_000_000, copy: 1_000_000 }],
    [11, 'dwm', 'Desktop Window Manager', { '3d': 90_000_000 }],
    [12, 'furmark', 'FurMark', { '3d': 1 }],
    [13, 'obs64', 'OBS Studio', { videoencode: 5_000_000 }],
  ]);
  const after = gpuSnap(60000, [
    [10, 'brave', 'Brave Browser', { '3d': 70_000_000, videodecode: 60_000_000, copy: 2_000_000 }], // +2 s 3D, +5 s decoding, +0.1 s copy
    [11, 'dwm', 'Desktop Window Manager', { '3d': 990_000_000 }], // Windows: left out
    [12, 'furmark', 'FurMark', { '3d': 590_000_000 }], // the benchmark: left out
    [13, 'obs64', 'OBS Studio', { videoencode: 5_000_000 }], // nothing new
    [14, 'electron', 'DriverDuel', { '3d': 30_000_000 }], // the app itself
    [15, 'game', '', { '3d': 9_000_000 }], // started during the run: all of it counts (0.9 s, under the minimum)
  ]);
  const list = fgw.gpuUse(before, after, { exeName: 'FurMark.exe', selfNames: ['C:/x/electron.exe'] });
  assert.deepEqual(list, [{ label: 'Brave Browser', ms: 7100, kind: 'video playback' }]);
  assert.deepEqual(fgw.gpuUse(before, after, { exeName: 'furmark.exe', selfNames: ['electron'], minMs: 500 }).map((x) => x.label), ['Brave Browser', 'game']);
  assert.deepEqual(fgw.gpuUse(null, after, { exeName: 'furmark.exe' }), []);
});

test('other programs’ GPU use in plain words', () => {
  assert.equal(fgw.describeGpu([]), null);
  assert.equal(fgw.describeGpu([{ label: 'Brave Browser', ms: 7100, kind: 'video playback' }]),
    'Brave Browser used the GPU for 7 s (video playback) during this run, besides the benchmark. That takes GPU time from the benchmark and can lower its results; close it before testing.');
  assert.equal(fgw.describeGpu([{ label: 'Brave Browser', ms: 7100, kind: 'video playback' }, { label: 'OBS Studio', ms: 65000, kind: 'video recording' }], 'leg'),
    'Other programs used the GPU during this leg, besides the benchmark: Brave Browser 7 s (video playback), OBS Studio 1 min 5 s (video recording). That takes GPU time from the benchmark and can lower its results; close them before testing.');
});

test('live FPS stats carry on from the last call and match working them out from scratch', () => {
  const scratch = (f, from, now) => {
    const { frameTimes } = f.window(from, now);
    if (!frameTimes.length) return null;
    let min = Infinity;
    let max = 0;
    for (let s = from; s + 1000 <= now; s += 1000) {
      const n = f.indexAt(s + 1000) - f.indexAt(s);
      min = Math.min(min, n);
      max = Math.max(max, n);
    }
    return { avg: (frameTimes.length * 1000) / frameTimes.reduce((a, x) => a + x, 0), min: Number.isFinite(min) ? min : null, max: max || null };
  };
  const f = new FrameLog();
  let t = 1000;
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let step = 0; step < 40; step++) {
    // A second of frames, sometimes with an overlay's frames mixed in.
    const n = 200 + Math.floor(rand() * 150);
    for (let i = 0; i < n; i++) { const ft = 1000 / n; t += ft; f.push(t, ft, rand() < 0.05 ? 'overlay' : 'main'); }
    const live = f.liveStats(3000, t);
    const want = scratch(f, 3000, t);
    if (want === null) assert.equal(live, null);
    else {
      assert.ok(Math.abs(live.avg - want.avg) < 1e-9, `avg at step ${step}`);
      assert.equal(live.min, want.min);
      assert.equal(live.max, want.max);
    }
  }
  // A new start (the next run's measured part) starts over.
  assert.deepEqual(f.liveStats(t - 5000, t), scratch(f, t - 5000, t));
  assert.equal(f.liveStats(t + 10, t + 20), null);
});

test('timing is only logged when a step took longer than usual', () => {
  const { slowTiming } = require('../main/runner.cjs');
  // A normal run on the developer's PC: nothing to say.
  assert.equal(slowTiming({ firstFrameS: 3.1, recordingStopS: 2.1, eventLogS: 2.4, eventWaitS: 2 }), null);
  assert.equal(slowTiming({ firstFrameS: null, recordingStopS: 2.1 }), null);
  assert.equal(slowTiming(null), null);
  assert.equal(slowTiming({ firstFrameS: 12.4, recordingStopS: 2.1, eventLogS: 2.4, eventWaitS: 2 }),
    'took longer than usual: first frame 12.4 s after launch (usually under 10 s)');
  const all = slowTiming({ firstFrameS: 11, recordingStopS: 9.5, eventLogS: 6.1, eventWaitS: 3 });
  assert.match(all, /first frame 11\.0 s.*; frame recording stopped 9\.5 s after the benchmark closed \(usually about 2 s\); the Event Log check took 6\.1 s \(usually about 3\.5 s, 3 s of it waiting/);
  // A stress leg waits 3 s for the Event Log, so 4.4 s is still normal there.
  assert.equal(slowTiming({ eventLogS: 4.4, eventWaitS: 3 }), null);
});

test('the last log line says how the test ended', () => {
  const { endLine } = require('../main/runner.cjs');
  assert.equal(endLine({ status: 'done', ranS: 518, counted: 6, stress: null }), 'Test finished · 8 min 38 s · 6 counted runs');
  assert.equal(endLine({ status: 'done', ranS: 1900, counted: 1, stress: 'warn' }), 'Test finished · 31 min 40 s · 1 counted run · stress test passed with warnings');
  assert.equal(endLine({ status: 'cancelled', ranS: 15, counted: null, stress: null }), 'Test stopped by you · 15 s');
  assert.equal(endLine({ status: 'failed', ranS: 600, counted: 6, stress: 'fail' }), 'Test failed · 10 min · 6 counted runs · stress test failed');
  assert.equal(endLine({ status: 'invalid', ranS: 120, counted: 2, stress: null }), 'Test not counted (the driver changed) · 2 min · 2 counted runs');
});

test('a quick test shortens FurMark runs and the warm-up, never lengthens them', () => {
  const { runLengths } = require('../main/service.cjs');
  assert.deepEqual(runLengths({ testLength: 'standard', runDurationS: 60, warmupDurationS: 30 }), { runDurationS: 60, warmupDurationS: 30 });
  assert.deepEqual(runLengths({ testLength: 'quick', runDurationS: 60, warmupDurationS: 30 }), { runDurationS: 30, warmupDurationS: 20 });
  assert.deepEqual(runLengths({ testLength: 'quick', runDurationS: 20, warmupDurationS: 0 }), { runDurationS: 20, warmupDurationS: 0 });
});

test('updater: off in the development copy and in an installed copy with no update server', async () => {
  const { createUpdater } = require('../main/updater.cjs');
  const app = (isPackaged) => ({ isPackaged, getVersion: () => '1.0.0' });
  const dev = createUpdater({ app: app(false), isBusy: () => false, send: () => {} });
  assert.equal(dev.state().status, 'dev');
  await assert.rejects(dev.check(), /installed app/);
  assert.throws(() => dev.install(), /No update is ready/);
  // Installed, but built without a publish target: no app-update.yml next to it.
  const off = createUpdater({ app: app(true), isBusy: () => false, send: () => {} });
  assert.equal(off.state().status, 'off');
  assert.equal(off.configured, false);
  await assert.rejects(off.check(), /no update server/);
  off.start(); // does nothing, sets no timers
});

test('desktop shortcut runs the installed exe, or Electron with the app folder while developing', () => {
  const { launchTarget } = require('../main/shortcut.cjs');
  assert.deepEqual(launchTarget({ execPath: 'C:/Apps/DriverDuel/DriverDuel.exe', isPackaged: true, appPath: 'x' }),
    { target: 'C:/Apps/DriverDuel/DriverDuel.exe', args: '', workDir: 'C:/Apps/DriverDuel' });
  assert.deepEqual(launchTarget({ execPath: 'C:/dev/electron.exe', isPackaged: false, appPath: 'C:/dev/app' }),
    { target: 'C:/dev/electron.exe', args: '"C:/dev/app"', workDir: 'C:/dev/app' });
});

test('before a full-screen benchmark: the app’s own window comes to the front (Heaven failed with Claude active, 2026-12-13)', async () => {
  const { Runner } = require('../main/runner.cjs');
  const heaven = { name: 'Unigine Heaven 4.0', fullScreen: true };
  const furmark = { name: 'FurMark 2 (OpenGL)' };
  const run = async (answer, label = 'Claude') => {
    const r = new Runner({ db: null, tools: {} });
    const logs = [];
    const asked = [];
    r.log = (m) => logs.push(m);
    r.monitor = { timeline: [{ at: 1, pid: 2, proc: 'claude', label }], idleMs: async () => 60000, front: async (pid) => { asked.push(pid); return answer; } };
    await r.leftAlone(heaven, 'Heaven');
    await r.leftAlone(furmark, 'FurMark');
    return { logs, asked };
  };
  let x = await run('True');
  assert.deepEqual(x.asked, [process.pid], 'only for the full-screen benchmark, with the app’s own process');
  assert.deepEqual(x.logs, ['Brought DriverDuel to the front, so Unigine Heaven 4.0 can open full screen.']);
  x = await run('False');
  assert.deepEqual(x.logs, ['⚠ Couldn’t bring DriverDuel to the front (Claude stayed active), so Unigine Heaven 4.0 may not be able to open full screen.'.replace('’', "'")]);
  for (const quiet of ['already', 'none', null]) assert.deepEqual((await run(quiet)).logs, [], `${quiet}: nothing to say`);
  // The test hook: brings the app forward only if another program was active.
  const m = fgw.fakeMonitor([{ inUse: 1, label: 'Claude', forS: 1 }]);
  assert.equal(await m.front(), 'already');
  await m.idleMs();
  assert.equal(await m.front(), 'True');
  assert.equal(m.timeline[m.timeline.length - 1].label, 'DriverDuel');
});
