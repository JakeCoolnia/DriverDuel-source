'use strict';

// 1.1.0: better detection (rules from Stuttometer, PLAN-1.1.0.md).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { analyzeRun, labelRuns, slowRule, isSlow, sizeOf, findPacing, typicalFrames, DETECT_VERSION } = require('../shared/smoothness.cjs');

const HZ240 = 1000 / 240;
const HZ144 = 1000 / 144;
const HZ60 = 1000 / 60;
function steadyRun(seconds, ms = 4, seed = 1) {
  let r = seed;
  const rand = () => { r = (r * 1664525 + 1013904223) >>> 0; return r / 4294967296; };
  const n = Math.round((seconds * 1000) / ms);
  return Array.from({ length: n }, () => ms * (0.98 + rand() * 0.04));
}
function slowAt(ft, atS, ms) {
  let t = 0;
  for (let i = 0; i < ft.length; i++) { if (t >= atS * 1000) { ft[i] = ms; return i; } t += ft[i]; }
  return -1;
}
const close = (a, b, d = 0.01) => Math.abs(a - b) <= d;

test('slow-frame rule scales with frame rate: 1.4× and 1.5 ms at 240 FPS, 2× and 4 ms at 60 FPS', () => {
  const r240 = slowRule(HZ240);
  assert.ok(close(r240.factor, 1.4) && close(r240.minMs, 1.5));
  const r60 = slowRule(HZ60);
  assert.ok(close(r60.factor, 2) && close(r60.minMs, 4));
  const r144 = slowRule(HZ144);
  assert.ok(r144.factor > 1.4 && r144.factor < 2, `144: ${r144.factor}`);
  // Beyond the ends it stays at the end values.
  assert.ok(close(slowRule(2).factor, 1.4) && close(slowRule(2).minMs, 1.5));
  assert.ok(close(slowRule(40).factor, 2) && close(slowRule(40).minMs, 4));
  // Both parts must hold.
  assert.equal(isSlow(6, 4), true, '1.5× and 2 ms longer at 250 FPS');
  assert.equal(isSlow(5.4, 4), false, 'under 1.4×');
  assert.equal(isSlow(30, 16.7), false, 'under 2× at 60 FPS');
  assert.equal(isSlow(34, 16.7), true);
  assert.equal(isSlow(2.4, 1.6), false, '1.5× but only 0.8 ms longer');
});

test('size in screen refreshes: big = 3× and 3 refreshes, noticeable = 1.5 refreshes, else small', () => {
  assert.equal(sizeOf(12.6, 4, HZ240), 'big');
  assert.equal(sizeOf(12, 4, HZ240), 'noticeable', '3× but under 3 refreshes (12.5 ms)');
  assert.equal(sizeOf(10.6, 4.1, HZ240), 'noticeable', 'the 1.0.9 Heaven stutters: 2.5 refreshes');
  assert.equal(sizeOf(6, 4, HZ240), 'small');
  assert.equal(sizeOf(20, 4, HZ60), 'small', 'a 60 Hz screen hides more (1.5 refreshes = 25 ms)');
  assert.equal(sizeOf(26, 4, HZ60), 'noticeable');
  assert.equal(sizeOf(51, 16.7, HZ60), 'big');
  assert.equal(sizeOf(51, 16.7, null), 'big', 'unknown refresh rate: 60 Hz');
  assert.equal(sizeOf(26, 4, undefined), 'noticeable');
});

test('a step to a heavier scene is not a hitch; a lone long frame is', () => {
  // 5 s at 4 ms, then 5 s at 7 ms (1.75×): the typical frame lags behind the change.
  const ft = [...Array(1250).fill(4), ...Array(714).fill(7)];
  const a = analyzeRun(ft);
  assert.equal(a.slow.length, 0, a.slow.map((s) => `${s.atS}:${s.ms}/${s.typicalMs.toFixed(1)}`).join(' '));
  ft[400] = 7;
  assert.equal(analyzeRun(ft).slow.length, 1);
  // A 2.5× frame counts even inside a run of slow ones (a long hitch).
  const burst = steadyRun(10);
  for (let k = 0; k < 6; k++) burst[1000 + k] = 30;
  assert.equal(analyzeRun(burst).slow.length, 6);
});

test('uneven pacing: 5 or more fast-slow swings; steady frames and a single hitch are not', () => {
  const ft = steadyRun(10);
  const { typical, end } = typicalFrames(ft);
  assert.deepEqual(findPacing(ft, typical, end), []);
  // Alternating 3 ms / 6 ms (a 4.5 ms average) for 0.3 s from 4 s.
  const j = steadyRun(10);
  let t = 0;
  let k = 0;
  for (let i = 0; i < j.length; i++) { if (t >= 4000 && t < 4300) j[i] = k++ % 2 ? 6 : 3; t += j[i]; }
  const a = analyzeRun(j);
  assert.equal(a.pacing.length, 1);
  assert.ok(a.pacing[0].atS > 3.9 && a.pacing[0].atS < 4.1, `from ${a.pacing[0].atS}`);
  assert.ok(a.pacing[0].endS > 4.2 && a.pacing[0].endS < 4.4, `to ${a.pacing[0].endS}`);
  assert.ok(a.pacing[0].swings >= 30, `${a.pacing[0].swings} swings`);
  assert.ok(a.pacing[0].maxSwingMs >= 2.9);
  // One long frame: up and back down is 2 swings, not uneven pacing.
  const one = steadyRun(10);
  slowAt(one, 5, 30);
  assert.deepEqual(analyzeRun(one).pacing, []);
  // A few separate slightly slow frames close together (each up and back
  // down, 0.2 s apart): small hitches, not frames flipping fast-slow (found by
  // the fake-tools run, 2026-12-21).
  const few = steadyRun(10);
  t = 0;
  const marks = [3000, 3200, 3400, 3600, 3800];
  for (let i = 0; i < few.length; i++) { if (marks.length && t >= marks[0]) { marks.shift(); few[i] *= 1.6; } t += few[i]; }
  assert.deepEqual(analyzeRun(few).pacing, []);
  // Two stretches more than 0.5 s apart are two.
  const two = steadyRun(10);
  t = 0; k = 0;
  for (let i = 0; i < two.length; i++) { if ((t >= 2000 && t < 2200) || (t >= 6000 && t < 6200)) two[i] = k++ % 2 ? 6 : 3; t += two[i]; }
  assert.equal(analyzeRun(two).pacing.length, 2);
});

test('labels: stutters (big), small hitches, uneven pacing away from slow frames, time lost', () => {
  const ft = steadyRun(60, 4, 3);
  slowAt(ft, 10, 30); // big: 7.5×, 7 refreshes
  slowAt(ft, 20, 10); // noticeable: 2.5×, 2.4 refreshes
  slowAt(ft, 30, 5.8); // small (under 1.5 refreshes: 6.25 ms)
  let t = 0;
  let k = 0;
  for (let i = 0; i < ft.length; i++) { if (t >= 40000 && t < 40300) ft[i] = k++ % 2 ? 6 : 3; t += ft[i]; }
  // Pacing right next to the big stutter doesn't count on its own.
  t = 0; k = 0;
  for (let i = 0; i < ft.length; i++) { if (t >= 10050 && t < 10300) ft[i] = k++ % 2 ? 6 : 3; t += ft[i]; }
  const [r] = labelRuns([{ index: 1, refreshMs: HZ240, analysis: analyzeRun(ft) }]);
  assert.equal(r.stutters, 1);
  assert.ok(close(r.stuttersPerMin, 1, 0.05));
  assert.equal(r.small, 2);
  assert.equal(r.pacing.length, 1);
  assert.ok(r.pacing[0].atS > 39.9 && r.pacing[0].atS < 40.1);
  assert.ok(close(r.pacingPerMin, 1, 0.05));
  // Time lost: 26 + 6 + 1.8 ms over the typical 4 ms frames, plus the pacing's own slow frames.
  assert.ok(r.lostMsPerMin > 33 && r.lostMsPerMin < 60, `lost ${r.lostMsPerMin}`);
  assert.equal(r.counts.unknown, 1, 'causes table: big frames only');
  assert.deepEqual([30, 10, 5.8].map((ms) => r.slow.find((s) => s.ms === ms).size), ['big', 'noticeable', 'small']);
  assert.equal(r.refreshMs, HZ240);
  // On a 60 Hz screen the same run has no big stutter.
  const [r60] = labelRuns([{ index: 1, refreshMs: HZ60, analysis: analyzeRun(ft) }]);
  assert.equal(r60.stutters, 0);
  assert.equal(r60.small, 3);
});

test('benchmark scenes still match on 2.5× frames only, so chance small hitches stay hitches', () => {
  const runs = [1, 2, 3].map((index) => {
    const ft = steadyRun(20, 4, index);
    slowAt(ft, 8 + index * 0.1, 40); // the scene cut, every run
    slowAt(ft, 14 + index * 0.1, 6.5); // small ones at the same spot by chance
    return { index, refreshMs: HZ240, analysis: analyzeRun(ft) };
  });
  const out = labelRuns(runs);
  for (const r of out) {
    assert.equal(r.slow.find((s) => s.ms === 40).label, 'scene');
    assert.notEqual(r.slow.find((s) => s.ms === 6.5).label, 'scene');
    assert.equal(r.stutters, 0);
    assert.equal(r.small, 1);
    assert.equal(r.counts.scene, 1);
  }
});

test('results file and service: refresh rate and pacing saved; older runs worked out again once, keeping their GPU numbers', async () => {
  const { ResultsDb } = require('../main/db.cjs');
  const { Service } = require('../main/service.cjs');
  const { computeMetrics } = require('../shared/metrics.cjs');
  const { tempDir, removeDir } = require('./tmpdir.cjs');
  const path = require('node:path');
  const dir = tempDir('v110svc');
  const db = new ResultsDb(path.join(dir, 'results.db'));
  const sid = db.startSession('621.47', 'RTX 5080');
  const base = { sessionId: sid, driverVersion: '621.47', benchKey: 'heaven@2560x1440', benchName: 'Heaven', isWarmup: false, valid: true, capped: false };
  // A 1.0.9 run: slow frames by the 2.5× rule, with GPU numbers; no pacing, no rule version, no refresh rate.
  const ft = steadyRun(40, 4, 9);
  slowAt(ft, 10, 30);
  slowAt(ft, 20, 7);
  const old = analyzeRun(ft).slow.filter((s) => s.ms >= 2.5 * s.typicalMs).map((s) => ({ ...s, gpuBusy: 2, side: 'game', clock: 3100, usualClock: 3150 }));
  const oldId = db.insertRun({ ...base, runIndex: 1, startedAt: 1, ...computeMetrics(ft), frameTimes: ft, steadyPct: 99, slowFrames: old, smoothGpu: true });
  // A 1.1.0 run.
  const ft2 = steadyRun(40, 4, 10);
  slowAt(ft2, 15, 30);
  const a2 = analyzeRun(ft2);
  const newId = db.insertRun({ ...base, runIndex: 2, startedAt: 2, ...computeMetrics(ft2), frameTimes: ft2, steadyPct: a2.steadyPct, slowFrames: a2.slow, smoothGpu: false, pacing: a2.pacing, detectV: DETECT_VERSION, refreshHz: 240 });
  db.close();
  let svc;
  try {
    svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 144 } });
    const ready = new Promise((resolve) => { svc.onSmoothReady = resolve; });
    svc.leaderboard();
    await ready;
    const runs = svc.scoringRuns();
    const back = runs.find((r) => r.id === oldId);
    assert.equal(back.detectV, DETECT_VERSION, 'worked out again and saved');
    const slow = svc.db.slowFrames(oldId);
    assert.equal(slow.length, 2, 'the 7 ms one is slow now');
    assert.equal(slow.find((s) => s.ms === 30).side, 'game', 'GPU numbers kept');
    assert.equal(slow.find((s) => s.ms === 7).side, null, 'none saved for it');
    assert.deepEqual(svc.db.pacing(oldId), []);
    assert.equal(runs.find((r) => r.id === newId).refreshHz, 240);
    const s = svc.smoothRuns(svc.scoredRuns(runs, '621.47', 'heaven@2560x1440'), true);
    assert.equal(s[0].refreshGuessed, true, 'older run: the screen now (144 Hz)');
    assert.ok(close(s[0].refreshMs, HZ144));
    assert.equal(s[1].refreshGuessed, false);
    assert.ok(close(s[1].refreshMs, HZ240));
    const sum = svc.smoothSummary(svc.scoredRuns(runs, '621.47', 'heaven@2560x1440'), true);
    assert.ok(['smallPerMin', 'pacingPerMin', 'lostMsPerMin'].every((k) => Number.isFinite(sum[k])), JSON.stringify(sum));
    const g = svc.frameGraph({ version: '621.47', benchKey: 'heaven@2560x1440', runId: newId });
    assert.equal(g.smooth.refreshHz, 240);
    assert.equal(g.smooth.refreshGuessed, false);
    assert.ok(g.smooth.slow.every((m) => m.ms >= 12.5), 'only big frames are marked');
  } finally {
    if (svc) svc.db.close();
    removeDir(dir);
  }
});

test('stutter list: big stutters and uneven pacing are rows with a size; smaller hitches are one count', () => {
  const { stutterList } = require('../shared/stutters.cjs');
  const f = (atS, ms, size, label = 'unknown') => ({ atS, ms, typicalMs: 4, gpuBusy: null, side: null, clock: null, usualClock: null, reasons: null, label, size });
  const runs = [
    { id: 1, runIndex: 1, name: 'run 1', minutes: 1, small: 2, slow: [f(5, 30, 'big'), f(5.1, 7, 'noticeable'), f(12, 7, 'noticeable'), f(20, 5.8, 'small')], pacing: [{ atS: 30, endS: 31.2, swings: 14, maxSwingMs: 3 }] },
    { id: 2, runIndex: 2, name: 'run 2', minutes: 1, small: 1, slow: [f(40, 6, 'small')], pacing: [] },
  ];
  const out = stutterList(runs);
  assert.deepEqual(out.rows.map((r) => [r.runIndex, r.atS, r.label, r.size]), [[1, 5, 'unknown', 'big'], [1, 30, 'pacing', null]]);
  assert.equal(out.rows[0].frames, 2, 'the hitch next to it is part of the stutter');
  assert.equal(out.rows[1].cause, 'Uneven pacing');
  assert.match(out.rows[1].why, /swung fast-slow 14 times in 1\.2 s, by up to 3\.0 ms/);
  assert.equal(out.rows[1].tip, null);
  assert.equal(out.small, 3);
});

test('stutter list: a This-driver spot ignores the other driver’s small hitches there', () => {
  const { stutterList } = require('../shared/stutters.cjs');
  const f = (atS, ms, size, label) => ({ atS, ms, typicalMs: 4, gpuBusy: null, side: null, clock: null, usualClock: null, reasons: null, label, size });
  const runs = [1, 2].map((i) => ({ id: i, runIndex: i, name: `run ${i}`, minutes: 1, slow: [f(10 + i * 0.1, 30, 'big', 'scene')], pacing: [] }));
  const smoothish = { version: '600.01', runs: [{ minutes: 1, slow: [f(10.1, 6, 'small', 'unknown')] }, { minutes: 1, slow: [] }] };
  const out = stutterList(runs, smoothish);
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].label, 'driver');
  assert.equal(out.rows[0].size, 'big');
  const bumpy = { version: '600.01', runs: [{ minutes: 1, slow: [f(10.1, 20, 'big', 'unknown')] }, { minutes: 1, slow: [] }] };
  assert.equal(stutterList(runs, bumpy).rows.length, 0, 'the other driver stutters there too: a benchmark scene');
});

test('stutter list: a spot only this driver has is listed only when it’s big', () => {
  const { stutterList } = require('../shared/stutters.cjs');
  const f = (atS, ms, size) => ({ atS, ms, typicalMs: 3, gpuBusy: null, side: null, clock: null, usualClock: null, reasons: null, label: 'scene', size });
  const runs = [1, 2].map((i) => ({ id: i, runIndex: i, name: `run ${i}`, minutes: 1, slow: [f(10 + i * 0.1, 8, 'noticeable')], pacing: [] }));
  const out = stutterList(runs, { version: '600.01', runs: [{ minutes: 1, slow: [] }] });
  assert.equal(out.rows.length, 0);
  assert.equal(out.scenes.length, 0);
});

// --- Watch a game (1.1.0) ---------------------------------------------------
const { ResultsDb } = require('../main/db.cjs');
const path = require('node:path');
const tmpDirs = require('./tmpdir.cjs');
const made = [];
const tmp = () => { const d = tmpDirs.tempDir('v110w'); made.push(d); return d; };
require('node:test').after(() => { for (const d of made) tmpDirs.removeDir(d); });

test('watch: pauses of 2 s or more are left out of the numbers and listed', () => {
  const { analyzeRun } = require('../shared/smoothness.cjs');
  const ft = Array.from({ length: 6000 }, (_, i) => 4 + (i % 7) * 0.05);
  ft[2000] = 3500; // a loading screen
  ft[4000] = 30; // a stutter
  const a = analyzeRun(ft, { pauseMs: 2000 });
  assert.deepEqual(a.pauses.map((p) => p.ms), [3500]);
  assert.ok(a.slow.some((f) => f.ms === 30));
  assert.ok(!a.slow.some((f) => f.ms === 3500));
  const all = ft.reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(a.minutes * 60000 - (all - 3500)) < 1, 'minutes without the pause');
  assert.equal(analyzeRun(ft).pauses, undefined, 'benchmarks have no pauses key');
});

test('watch: the FPS line skips pauses but keeps their time', () => {
  const { fpsOverTime } = require('../shared/frametimes.cjs');
  const ft = [...Array(500).fill(10), 3000, ...Array(500).fill(10)];
  const g = fpsOverTime(ft, { pauseMs: 2000 });
  assert.ok(g.fps.every((v) => v > 90 && v < 110), JSON.stringify(g.fps));
  assert.ok(g.t[g.t.length - 1] > 12.9, 'time runs on through the pause');
  assert.ok(Math.min(...fpsOverTime(ft).fps) < 5, 'without pauseMs it dips');
});

test('watch: the live count catches big stutters only, once each, and resets after a pause', () => {
  const { liveCounter } = require('../main/watch.cjs');
  const c = liveCounter(1000 / 240);
  for (let i = 0; i < 1000; i++) c.add(4.2);
  c.add(14); // 3.3× but only 3.4 refreshes at 240 Hz: big
  for (let i = 0; i < 300; i++) c.add(4.2);
  c.add(8); // small
  c.add(40); c.add(40); // one stutter: within 0.5 s of each other
  for (let i = 0; i < 300; i++) c.add(4.2);
  c.add(2500); // a pause
  c.add(30); // just after a pause: no middle yet, not counted
  for (let i = 0; i < 300; i++) c.add(4.2);
  assert.equal(c.count, 2);
  const c60 = liveCounter(1000 / 60);
  for (let i = 0; i < 500; i++) c60.add(4.2);
  c60.add(40); // 3 refreshes at 60 Hz are 50 ms
  assert.equal(c60.count, 0);
});

test('watch: the notification', () => {
  const { watchNotice, toastXml, linkPage } = require('../shared/notify.cjs');
  const n = watchNotice({ name: 'Arc Raiders', endedHow: 'closed', sum: { stutters: 12, withTip: 3 }, durationS: 2700 });
  assert.deepEqual(n, { title: 'Watch finished · Arc Raiders', body: '12 stutters, 3 with a fix tip · 45 min', link: 'driverduel://stutters' });
  assert.equal(watchNotice({ name: 'X', endedHow: 'closed', sum: { stutters: 0, withTip: 0 }, durationS: 20 }).body, '0 stutters · 1 min');
  assert.match(watchNotice({ name: 'X', endedHow: 'limit', sum: { stutters: 1, withTip: 0 }, durationS: 14400 }).body, /^Stopped after 4 hours.*\n1 stutter · 240 min$/);
  assert.deepEqual(watchNotice({ name: 'X', error: 'X drew no frames while watched. If it opened through a launcher…' }), { title: 'Watch ended · X', body: 'X drew no frames while watched.', link: 'driverduel://stutters' });
  assert.equal(watchNotice({ name: 'X', endedHow: 'cancelled', sum: null }), null, 'cancelled while waiting: none');
  assert.match(toastXml(n), /launch="driverduel:\/\/stutters"/);
  assert.match(toastXml({ title: 'a', body: 'b' }), /launch="driverduel:\/\/test"/);
  assert.equal(linkPage('driverduel://stutters/'), 'stutters');
  assert.equal(linkPage('DriverDuel://Test'), 'test');
  assert.equal(linkPage('driverduel://other'), null);
  assert.equal(linkPage('--data-dir'), null);
});

test('watch: saved, listed without its frames, read back, deleted', () => {
  const dir = tmp();
  const db = new ResultsDb(path.join(dir, 'r.db'));
  const ft = Array.from({ length: 3000 }, () => 4.1);
  const id = db.insertWatch({ startedAt: 5, name: 'G', exe: 'g.exe', frameTimes: ft, slowFrames: [{ atS: 1, ms: 30, typicalMs: 4, side: 'gpu' }], pacing: [], pauses: [{ atS: 2, ms: 2100 }], clues: { busy: [] }, smoothGpu: true, durationS: 12.3, detectV: 2 });
  const [w] = db.listWatches();
  assert.equal(w.id, id);
  assert.equal(w.frameTimes, undefined);
  assert.equal(w.smoothGpu, true);
  assert.deepEqual(w.pauses, [{ atS: 2, ms: 2100 }]);
  const d = db.watchData(id);
  assert.equal(d.frameTimes.length, 3000);
  assert.ok(Math.abs(d.frameTimes[0] - 4.1) < 1e-5);
  assert.equal(d.slowFrames[0].ms, 30);
  assert.deepEqual(d.clues, { busy: [] });
  assert.ok(db.deleteWatch(id));
  assert.equal(db.getWatch(id), null);
  assert.equal(db.watchData(id), null);
  db.close();
});

test('watch: a long one lists every stutter, and counts them all in What to fix', () => {
  const dir = tmp();
  const { Service } = require('../main/service.cjs');
  const svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
  const at = Array.from({ length: 150 }, (_, i) => 2 + i * 3); // one every 3 s, for 7.5 minutes
  svc.db.insertWatch({ startedAt: 1, name: 'G', frameTimes: Array(1000).fill(4), slowFrames: at.map((s) => ({ atS: s, ms: 40, typicalMs: 4 })), pacing: [], pauses: [], durationS: 455, steadyPct: 95, smoothGpu: false, refreshHz: 240, detectV: 2,
    clues: { busy: at.map((s) => ({ atS: s, pct: 40, proc: 'discord', label: 'Discord' })), windows: [], events: [], gpu: [] } });
  const [sum] = svc.watchList();
  const g = svc.watchGraph(sum.id);
  assert.equal(g.stutters.rows.length, 150);
  assert.equal(g.stutters.more, 0);
  assert.deepEqual(g.fixes.map((x) => [x.tip, x.stutters]), [['Close Discord while you play.', 150]]);
  assert.equal(sum.smooth.withTip, 150);
  svc.db.close();
});

test('watch: says so when deep tracing ran out of room, or didn’t run', () => {
  const dir = tmp();
  const { Service } = require('../main/service.cjs');
  const svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
  const note = (deep) => {
    const id = svc.db.insertWatch({ startedAt: 1, name: 'G', frameTimes: Array(1000).fill(4), slowFrames: [{ atS: 2, ms: 40, typicalMs: 4 }], pacing: [], pauses: [], durationS: 60, steadyPct: 95, smoothGpu: false, refreshHz: 240, detectV: 2, clues: { busy: [], windows: [], events: [], gpu: [] }, deep });
    return svc.watchGraph(id).stutters.deepNote;
  };
  assert.match(note({ ok: true, stats: { dropped: 33946 }, byAt: [] }), /ran out of room, so some of them may be missing their cause/);
  assert.equal(note({ ok: true, stats: { dropped: 0 }, byAt: [] }), null);
  assert.match(note({ ok: true, stats: { dropped: 5 }, byAt: [], guessed: true }), /ran out of room/);
  assert.match(note({ ok: true, stats: { dropped: 0 }, byAt: [], guessed: true }), /Version 2\.3\.1 or newer can\.$/);
  assert.equal(note({ ok: false, error: 'Deep tracing stopped early.' }), 'No causes from deep tracing: Deep tracing stopped early.');
  assert.equal(note(null), null);
  svc.db.close();
});

test('watch: a stutter the deep trace saw all of and can’t explain says nothing outside the game was found', () => {
  const { stutterList } = require('../shared/stutters.cjs');
  const f = { atS: 10, ms: 40, typicalMs: 2.5, label: 'unknown', size: 'big', side: null };
  const full = { ok: true, flags: 'full', stats: {}, byAt: [], clear: [10] };
  const row = (deep, { busy = [], gpu = [], slow = [f] } = {}) => stutterList([{ id: 1, runIndex: 1, name: 'this watch', minutes: 1, slow, small: 0, pacing: [], clues: { windows: [], events: [], busy, gpu }, deep, frameGen: true }]).rows[0];
  const r = row(full);
  assert.deepEqual([r.label, r.cause, r.tip], ['clear', 'Nothing outside the game found', null]);
  assert.match(r.why, /^deep tracing saw no .* most likely the game itself \(it can’t see/);
  const busy = (proc, label = proc) => ({ busy: [{ atS: 10, pct: 15, proc, label }] });
  const own = row(full, busy('system'));
  assert.equal(own.label, 'clear', 'Windows’ own work, which took no CPU from the game');
  assert.equal(row(full, busy('explorer', 'Windows Explorer')).label, 'clear', 'its desktop too');
  // Windows was the closest, but a program was busy too: it's the one named (a real watch, 2026-12-29).
  for (const [proc, label] of [['steamwebhelper', 'Steam'], ['beservice', 'BEService']]) {
    const two = row(full, { busy: [{ atS: 10, pct: 12, proc: 'system', label: 'System' }, { atS: 10.8, pct: 14, proc, label }] });
    assert.deepEqual([two.label, two.why.endsWith(' was using 14% of a CPU core')], ['unknown', true], label);
  }
  assert.equal(row(full, { gpu: ['Windows Explorer'] }).label, 'clear');
  // A deep cause's own tip comes before the one for switching away.
  const switched = (byAt) => { const x = stutterList([{ id: 1, runIndex: 1, name: 'run 1', minutes: 1, slow: [f], small: 0, pacing: [], clues: { windows: [{ atS: 10, proc: 'explorer', label: 'Windows Explorer' }], events: [], busy: [], gpu: [] }, deep: { ok: true, stats: {}, byAt } }]).rows[0]; return [x.label, x.tip]; };
  assert.deepEqual(switched([]), ['window', 'Don’t click or type anything until the test ends.']);
  assert.deepEqual(switched([{ atS: 10, causes: [{ kind: 'cpu', confidence: 'likely', cause: 'c', evidence: 'e', tip: 'Close Discord before testing.', ms: 30 }] }]), ['window', 'Close Discord before testing.']);
  assert.match(own.why, /; Windows itself \(System\) was using 15% of a CPU core$/, 'but still said');
  assert.equal(row(full, { gpu: ['dwm'] }).label, 'clear', 'the desktop always uses some GPU');
  const small = { ...f, atS: 10.1, ms: 9, size: 'small' };
  assert.equal(row(full, { slow: [f, small] }).label, 'clear', 'only its big frames must be covered');
  // Anything else worth saying, or a trace that can't vouch for it: still unknown.
  assert.match(row(full, busy('discord', 'Discord')).tip, /Close Discord/);
  for (const [why, deep, more] of [
    ['a program to close', full, busy('discord', 'Discord')], ['nearly full memory', full, busy('memory compression')], ['anti-cheat', full, busy('beservice')],
    ['another program on the GPU', full, { gpu: ['OBS Studio'] }],
    ['no trace', null], ['it failed', { ok: false, error: 'x' }], ['a watch or run saved without the list', { ...full, clear: undefined }], ['not on the list', { ...full, clear: [11] }],
    ['a possible cause', { ...full, byAt: [{ atS: 10, causes: [{ kind: 'vram', confidence: 'possible', cause: 'Video memory full', evidence: 'e', tip: 't', ms: 0 }] }] }],
    ['a cause for a smaller frame of it', { ...full, byAt: [{ atS: 10.1, causes: [{ kind: 'dpc', confidence: 'likely', cause: 'c', evidence: 'e', tip: 't', ms: 9 }] }] }, { slow: [f, small] }],
    ['only one of its big frames', full, { slow: [f, { ...f, atS: 10.2 }] }],
  ]) assert.equal(row(deep, more).cause, 'Unknown', why);
  // Unknown says what kept it from being sure, and what to try.
  const why = (deep, more) => { const x = row({ held: {}, ...deep }, more); return [x.why, x.tip]; };
  const none = { ...full, clear: [] };
  assert.deepEqual(why(full, { gpu: ['OBS Studio', 'dwm'] }), ['OBS Studio used the graphics card during this watch, which deep tracing can’t rule out', 'Close OBS Studio before testing.']);
  assert.deepEqual(why(full, { ...busy('ts3client', 'TeamSpeak'), gpu: ['TeamSpeak'] }), ['TeamSpeak was using 15% of a CPU core, and the graphics card during this watch, which deep tracing can’t rule out', 'Close TeamSpeak before testing.']);
  assert.match(why({ ...none, held: { write: [10] } }, busy('beservice'))[0], /^the game wrote to a file it already had open, .*; BattlEye .* was using 15%/);
  for (const [k, said] of [['write', /shader cache/], ['shaders', /not close enough/], ['partly', /not enough to name a cause/], ['cut', /too much was going on/], ['lost', /missed part/]]) assert.match(why({ ...none, held: { [k]: [10] } })[0], said, k);
  assert.match(why(none)[0], /^deep tracing didn’t have everything around it$/);
  assert.match(why({ ...full, byAt: [{ atS: 10.1, causes: [{ kind: 'dpc', confidence: 'likely', cause: 'c', evidence: 'e', tip: 't', ms: 9 }] }] }, { slow: [f, small] })[0], /only found a cause for a smaller hitch/);
  assert.match(why({ ...none, byAt: [{ atS: 10, causes: [{ kind: 'vram', confidence: 'possible', cause: 'c', evidence: 'full', tip: 't', ms: 0 }] }] })[0], /^GPU numbers aren’t used .*; deep trace, possible: full$/);
  assert.match(why(full, { ...busy('ts3client', 'TeamSpeak'), gpu: ['TeamSpeak', 'OBS Studio'] })[0], /^TeamSpeak and OBS Studio used the graphics card/);
  assert.deepEqual(why(full, { ...busy('ts3client', 'TeamSpeak'), gpu: ['OBS Studio'] }), ['OBS Studio used the graphics card during this watch, which deep tracing can’t rule out; TeamSpeak was using 15% of a CPU core', 'Close TeamSpeak before testing.']);
  assert.match(why({ ...none, held: { write: [10] } }, { gpu: ['OBS Studio'] })[0], /^OBS Studio used .*; the game wrote to a file/);
  assert.equal(why(full, { gpu: ['OBS Studio', 'Discord'] })[1], 'Close OBS Studio and Discord before testing.');
  const both = stutterList([{ id: 1, runIndex: 1, name: 'this watch', minutes: 1, slow: [f, { ...f, atS: 20 }], small: 0, pacing: [], clues: null, deep: { ...none, held: { write: [10, 20] } }, frameGen: true }]).rows;
  assert.equal(both.filter((x) => /shader cache/.test(x.why)).length, 2, 'every stutter has its own reason');
  assert.equal(row(null, { gpu: ['OBS Studio'] }).tip, null, 'no deep trace: no such tip');
  const other = row({ ...none, byAt: [{ atS: 10, causes: [{ kind: 'dpc', confidence: 'likely', cause: 'c', evidence: 'e', tip: null, ms: 30 }] }] }, busy('discord', 'Discord'));
  assert.deepEqual([other.cause, other.tip], ['c', null], 'a known cause without a tip gets no other program’s');
  // A cause's own tip, never one about a program that isn't it.
  const cause = (confidence, tip) => row({ ...none, held: {}, byAt: [{ atS: 10, causes: [{ kind: 'dpc', confidence, cause: 'c', evidence: 'e', tip, ms: 30 }] }] }, { gpu: ['OBS Studio'] }).tip;
  assert.deepEqual([cause('likely', null), cause('likely', 't'), cause('possible', 't'), cause('possible', null)], [null, 't', 't', 'Close OBS Studio before testing.']);
  assert.ok(!('lastTip' in row(full, { gpu: ['OBS Studio'] })));
  assert.match(row(none).why, /^GPU numbers aren’t used/, 'a watch saved before the reasons were');
  assert.match(row(null, { gpu: ['OBS Studio'] }).why, /^GPU numbers aren’t used/, 'without a deep trace, as before');
  assert.equal(row(full, { slow: [{ ...f, label: 'clock', clock: 900, usualClock: 2700 }] }).label, 'clock');
  // One long rough stretch: thousands of slow frames in one stutter, worked out at once.
  const rough = Array.from({ length: 18000 }, (_, i) => ({ ...f, atS: i / 10 }));
  const t0 = performance.now();
  row({ ...full, clear: rough.map((x) => x.atS) }, { slow: rough });
  assert.ok(performance.now() - t0 < 2000, `took ${Math.round(performance.now() - t0)} ms`);
});

test('watch: each slow frame is placed in the trace by its own time', () => {
  const { slowStarts } = require('../main/watch.cjs');
  const { analyzeRun } = require('../shared/smoothness.cjs');
  // On the screen every 4 ms, one 60 ms and one 80 ms late; handed over a little unevenly, and 17 ms after the added-up times.
  const frameTimes = Array.from({ length: 3000 }, (_, i) => (i === 1000 ? 60 : i === 2000 ? 80 : 4 + (i % 3) * 0.01));
  let t = 0;
  const shown = frameTimes.map((ms, i) => (t += ms) + 17 + (i % 2));
  const { slow } = analyzeRun(frameTimes, { pauseMs: 2000 });
  assert.equal(slow.length, 2);
  const starts = slowStarts({ frameTimes, shown }, 5000, slow);
  assert.deepEqual([...starts], [1000, 2000].map((i, k) => [slow[k].atS, shown[i] + 5000 - frameTimes[i]]));
  // An earlier frame as long, in a slow scene, isn't it.
  const scene = [...Array(100).fill(40), ...Array(1000).fill(4), 40, ...Array(1000).fill(4)];
  let sum = 0;
  assert.deepEqual([...slowStarts({ frameTimes: scene, shown: scene.map((ms) => (sum += ms)) }, 0, [{ atS: 8, ms: 40 }])], [[8, 8000]]);
  assert.equal(slowStarts({ frameTimes, shown: shown.map(() => NaN) }, 5000, slow).get(slow[0].atS), null, 'no times from PresentMon');
});

test('watch: which slow frames the deep trace can vouch for', () => {
  const { coverage } = require('../main/watch.cjs');
  const kept = [[9000, 9040], [1000, 1040], [5000, 5020]]; // in any order
  const at = (from, ms, start = 0) => coverage(kept, start)(from, from + ms);
  assert.equal(at(1000, 40), true);
  assert.equal(at(9080, 40), true, 'timed live a little off');
  assert.equal(at(1150, 40), false, 'another stutter’s records, not its own');
  assert.equal(at(5000, 400), false, 'the tracer was told of a shorter one');
  assert.equal(at(3000, 40), false, 'the tracer was never told');
  assert.equal(at(1000, 40, 950), false, 'the trace had only just started');
  assert.equal(at(NaN, 40), false, 'no time from PresentMon');
});

test('watch: the graph’s marks and causes table say what the list says', () => {
  const dir = tmp();
  const { Service } = require('../main/service.cjs');
  const svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
  const id = svc.db.insertWatch({ startedAt: 1, name: 'G', frameTimes: Array(1000).fill(4), slowFrames: [2.017, 20.123].map((atS) => ({ atS, ms: 40, typicalMs: 4 })), pacing: [], pauses: [], durationS: 60, steadyPct: 95, smoothGpu: false, refreshHz: 240, detectV: 2, frameGen: true,
    clues: { busy: [{ atS: 20, pct: 40, proc: 'discord', label: 'Discord' }], windows: [], events: [], gpu: [] }, deep: { ok: true, flags: 'full', stats: {}, byAt: [], clear: [2.017, 20.123] } });
  const g = svc.watchGraph(id);
  assert.deepEqual(g.stutters.rows.map((r) => r.cause), ['Nothing outside the game found', 'Unknown']);
  assert.deepEqual(g.smooth.slow.map((x) => [x.label, x.cause]), [['clear', 'Nothing outside the game found'], ['unknown', 'Unknown']]);
  assert.deepEqual(g.smooth.slow.map((x) => x.detail), g.stutters.rows.map((x) => x.why));
  assert.deepEqual(g.fixes.map((x) => [x.cause, x.stutters]), [[null, 1]], 'the list says Unknown: not called its likely cause');
  svc.db.close();
});

test('watch: switching to the desktop or Start menu is said, with nothing to close', () => {
  const dir = tmp();
  const { Service } = require('../main/service.cjs');
  const svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
  const id = svc.db.insertWatch({ startedAt: 1, name: 'G', frameTimes: Array(4000).fill(4), slowFrames: [2, 12].map((atS) => ({ atS, ms: 40, typicalMs: 4, side: null })), pacing: [], pauses: [], durationS: 16, steadyPct: 95, smoothGpu: false, refreshHz: 240, detectV: 2,
    clues: { busy: [], windows: [{ atS: 2, proc: 'SearchHost', label: 'SearchHost' }, { atS: 12, proc: 'steamwebhelper', label: 'Steam' }], events: [], gpu: [] }, deep: null });
  const g = svc.watchGraph(id);
  assert.deepEqual(g.stutters.rows.map((r) => [r.cause, r.tip]), [['Another window', null], ['Another window', 'Close Steam, or turn off its pop-ups while you play.']]);
  assert.match(g.stutters.rows[0].why, /part of Windows, such as the desktop, taskbar or Start menu \(SearchHost\)$/);
  assert.equal(g.fixes.length, 1);
  assert.equal(svc.watchList()[0].smooth.withTip, 1);
  svc.db.close();
});

test('watch: marks for a window or Windows event say what the list says, and no tip talks about a test', () => {
  const dir = tmp();
  const { Service } = require('../main/service.cjs');
  const svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
  const at = [2, 6, 12, 18, 24, 30];
  const id = svc.db.insertWatch({ startedAt: 1, name: 'G', frameTimes: Array(9000).fill(4), slowFrames: at.map((atS) => ({ atS, ms: 40, typicalMs: 4, side: atS === 2 || atS === 6 ? 'gpu' : null })), pacing: [], pauses: [], durationS: 36, steadyPct: 95, smoothGpu: true, refreshHz: 240, detectV: 2,
    clues: { gpu: [], windows: [{ atS: 2, proc: 'discord', label: 'Discord' }], busy: [{ atS: 24, pct: 40, proc: 'msmpeng', label: 'Antimalware Service Executable' }],
      events: [{ atS: 6, kind: 'update', severity: 'info', text: 'Windows Update' }, { atS: 12, kind: 'defender', severity: 'info', text: 'Defender scan' }, { atS: 18, kind: 'nvlddmkm-warn', severity: 'warn', text: 'NVIDIA driver warning' }] },
    deep: { ok: true, stats: {}, byAt: [{ atS: 30, causes: [{ kind: 'dpc', confidence: 'likely', cause: 'Driver interrupts', evidence: 'e', tip: 'Close them and test again.', ms: 30 }] }] } });
  const g = svc.watchGraph(id);
  assert.equal(g.stutters.rows[5].tip, 'Close them and play again.');
  assert.deepEqual(g.stutters.rows.map((r) => r.label), ['window', 'event', 'event', 'event', 'unknown', 'deep']);
  assert.deepEqual(g.smooth.slow.map((x) => x.cause), g.stutters.rows.map((r) => r.cause));
  assert.deepEqual(g.smooth.slow.slice(0, 5).map((x) => x.detail), g.stutters.rows.slice(0, 5).map((r) => r.why));
  assert.deepEqual(g.stutters.rows.slice(1, 5).map((r) => r.tip), [
    'Pause Windows Update while you play (Settings → Windows Update → Pause updates).',
    'Let the scan finish before you play, or play when no scan is due.',
    'The driver reported a problem then. If it happens again on this driver, it may not be stable.',
    'Let Microsoft Defender finish before you play, or play when no scan is due.']);
  svc.db.close();
});

test('watch: a fix names its cause as soon as one of its stutters has one', () => {
  const dir = tmp();
  const { Service } = require('../main/service.cjs');
  const svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
  const id = svc.db.insertWatch({ startedAt: 1, name: 'G', frameTimes: Array(4000).fill(4), slowFrames: [{ atS: 2, ms: 40, typicalMs: 4, side: null }, { atS: 12, ms: 40, typicalMs: 4, side: 'game', gpuBusy: 1 }], pacing: [], pauses: [], durationS: 16, steadyPct: 95, smoothGpu: true, refreshHz: 240, detectV: 2,
    clues: { busy: [2, 12].map((atS) => ({ atS, pct: 40, proc: 'discord', label: 'Discord' })), windows: [], events: [], gpu: [] }, deep: null });
  const g = svc.watchGraph(id);
  assert.deepEqual(g.fixes.map((x) => [x.cause, x.stutters]), [[g.stutters.rows[1].cause, 2]]);
  assert.notEqual(g.stutters.rows[1].cause, 'Unknown');
  svc.db.close();
});

test('watch: its list and tips are said for a game; no benchmark labels', () => {
  const dir = tmp();
  const { Service } = require('../main/service.cjs');
  const svc = new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
  const { analyzeRun } = require('../shared/smoothness.cjs');
  const ft = Array.from({ length: 20000 }, (_, i) => 4.2 + (i % 5) * 0.04);
  ft[3000] = 40; ft[9000] = 45;
  const a = analyzeRun(ft, { pauseMs: 2000 });
  const id = svc.db.insertWatch({ startedAt: 1, name: 'G', frameTimes: ft, slowFrames: a.slow, pacing: a.pacing, pauses: a.pauses, durationS: a.minutes * 60, steadyPct: a.steadyPct, smoothGpu: false, refreshHz: 240, detectV: 2,
    clues: { busy: [{ atS: a.slow[0].atS, pct: 40, proc: 'discord', label: 'Discord' }], windows: [{ atS: a.slow[1].atS - 0.1, proc: 'steamwebhelper', label: 'Steam' }], events: [], gpu: [] } });
  const g = svc.watchGraph(id);
  assert.equal(g.smooth.stutters, 2);
  assert.deepEqual(g.stutters.rows.map((r) => r.tip), ['Close Discord while you play.', 'Close Steam, or turn off its pop-ups while you play.']);
  assert.ok(g.stutters.rows.every((r) => !['scene', 'first-run', 'driver'].includes(r.label)));
  assert.equal(g.fixes.length, 2);
  const [sum] = svc.watchList();
  assert.equal(sum.smooth.withTip, 2);
  svc.db.close();
});

test('watch: frame generation is spotted, and then frames are judged by when they reached the screen', () => {
  const { frameGenOn, screenFrames } = require('../main/watch.cjs');
  const { csvParser } = require('../main/presentmon.cjs');
  // Real Tarkov with DLSS frame generation (2026-12-21): hand-overs 0.2 then 4 ms.
  const pairs = Array.from({ length: 2000 }, (_, i) => (i % 2 ? 4.0 : 0.2));
  assert.equal(frameGenOn(pairs), true);
  assert.equal(frameGenOn(Array.from({ length: 2000 }, (_, i) => (i % 4 === 3 ? 4.0 : 0.2))), true, '4× (multi frame generation)');
  // Without it: an even game, a busy one swinging 2–9 ms, a 1500 FPS menu.
  assert.equal(frameGenOn(Array.from({ length: 2000 }, () => 2.8)), false);
  assert.equal(frameGenOn(Array.from({ length: 2000 }, (_, i) => 2 + (i * 7919 % 70) / 10)), false);
  assert.equal(frameGenOn(Array.from({ length: 2000 }, (_, i) => 0.6 + (i % 3) * 0.05)), false);
  // PresentMon's MsBetweenDisplayChange, NA for a frame never shown.
  const got = [];
  const p = csvParser((...a) => got.push(a[7]));
  p.feed('Application,ProcessID,SwapChainAddress,PresentMode,TimeInMs,MsBetweenPresents,MsBetweenDisplayChange,MsGPUBusy,MsGPUWait\n');
  p.feed('t.exe,1,0x1,Hardware: Independent Flip,10.0,0.2,2.1,1,0\nt.exe,1,0x1,Hardware: Independent Flip,14.0,4.0,NA,1,0\n');
  assert.equal(got[0], 2.1);
  assert.ok(Number.isNaN(got[1]));
  // The screen's times, frames never shown left out, GPU busy/idle left out.
  const w = { frameTimes: pairs, gpuBusy: pairs.map(() => 1), gpuWait: pairs.map(() => 0), display: pairs.map((_, i) => (i === 5 ? NaN : 2.1)), shown: pairs.map((_, i) => i * 2.1) };
  const s = screenFrames(w);
  assert.equal(s.frameTimes.length, 1999);
  assert.ok(s.frameTimes.every((v) => v === 2.1));
  assert.ok(s.gpuBusy.every(Number.isNaN));
  assert.equal(screenFrames({ ...w, display: pairs.map(() => NaN) }), null, 'no screen times: none');
});

test('watch: the deep trace is told live to keep what’s around each slow frame', () => {
  const { liveCounter } = require('../main/watch.cjs');
  const seen = [];
  const c = liveCounter(1000 / 240, (at, ms) => seen.push([at, ms]));
  let at = 0;
  const add = (ms) => { at += ms; c.add(ms, at); };
  for (let i = 0; i < 500; i++) add(4.2);
  add(9); // 2.1× and 2.2 refreshes: kept (a small hitch to the saved watch, but cheap to keep)
  for (let i = 0; i < 100; i++) add(4.2);
  add(7); // under 2×: not
  for (let i = 0; i < 100; i++) add(4.2);
  add(60); // a stutter
  assert.deepEqual(seen.map(([, ms]) => ms), [9, 60]);
  assert.equal(seen[1][0], at, 'with the time it reached the screen');
});

test('watch: frame generation is saved as on, not detected, or not known (spotted, but no screen times)', async () => {
  const { Watcher } = require('../main/watch.cjs');
  const { FrameLog } = require('../shared/framelog.cjs');
  const { ResultsDb: Db } = require('../main/db.cjs');
  const db = new Db(path.join(tmp(), 'r.db'));
  const watcher = new Watcher({ db, tools: () => ({}), readActivity: async () => [], readEvents: async () => [] });
  const save = async (hand, display) => {
    const frames = new FrameLog();
    let at = 0;
    for (let i = 0; i < 4000; i++) { at += hand(i); frames.push(at, hand(i), '0x1', 'Hardware: Independent Flip', 1, 0, display, at); }
    const c = { start: 0, startedAt: 1, name: 'G', exe: 'g.exe', own: [], busyFrom: 0, frames, driver: Promise.resolve(null), sampler: { clockSeries: () => [], stop: () => null, vramAt: () => null } };
    return db.getWatch((await watcher.save(c, at, 'closed')).id).frameGen;
  };
  const pair = (i) => (i % 2 ? 4 : 0.2);
  assert.equal(await save(pair, 2.1), true);
  assert.equal(await save(() => 4, 4), false);
  assert.equal(await save(pair, NaN), null, 'never saved as off');
  db.close();
});

test('watch: busy programs from a real watch named right (memory compression, anti-cheat), and GPU numbers with frame generation', () => {
  const { busyProgram, stutterList } = require('../shared/stutters.cjs');
  const { describeSlow } = require('../shared/smoothness.cjs');
  // Windows calls it "Memory Compression": busy when memory is nearly full.
  const mc = busyProgram({ proc: 'memory compression', label: 'memory compression' });
  assert.equal(mc.name, 'Windows’ memory compression');
  assert.match(mc.tip, /nearly full: close programs/);
  assert.deepEqual(busyProgram({ proc: 'beservice', label: 'beservice' }), { name: 'BattlEye (the game’s anti-cheat)', tip: null });
  for (const proc of ['taskhostw', 'softlandingtask', 'xboxservice', 'sihost', 'runtimebroker', 'ctfmon', 'easyanticheat', 'vgc']) assert.equal(busyProgram({ proc, label: proc }).tip, null, proc);
  for (const proc of ['adobe', 'app_beta']) assert.equal(busyProgram({ proc, label: 'App' }).tip, 'Close App before testing.', proc);
  assert.equal(busyProgram({ proc: 'vmmemwsl', label: 'vmmemwsl' }).tip, 'Close WSL before testing.');
  assert.deepEqual(busyProgram({ proc: 'escapefromtarkov_be', label: 'EscapeFromTarkov_BE' }), { name: 'BattlEye (the game’s anti-cheat)', tip: null });
  assert.equal(busyProgram({ proc: 'easyanticheat_eos', label: 'EasyAntiCheat' }).tip, null);
  // A watch with frame generation has no GPU numbers on purpose.
  const f = { atS: 10, ms: 40, typicalMs: 2.5, label: 'unknown', size: 'big', side: null };
  const run = (frameGen) => [{ id: 1, runIndex: 1, name: 'this watch', minutes: 1, slow: [f], small: 0, pacing: [], clues: { windows: [], events: [], busy: [], gpu: [] }, frameGen }];
  assert.match(stutterList(run(true)).rows[0].why, /^GPU numbers aren’t used with frame generation/);
  assert.match(stutterList(run(false)).rows[0].why, /^PresentMon gave no GPU numbers/);
  assert.match(describeSlow(f, 0, true)[1], /frame generation/);
});

test('the busy-program check skips DriverDuel’s own processes (the deep tracer) by process id', { skip: process.platform !== 'win32' }, async () => {
  const { spawn } = require('node:child_process');
  const { startMonitor } = require('../main/foreground.cjs');
  const spin = () => spawn(process.execPath, ['-e', 'const t = Date.now() + 30000; while (Date.now() < t);'], { stdio: 'ignore' });
  const mine = spin(); // stands in for the tracer: busy, and not by its name
  const other = spin();
  const m = startMonitor();
  try {
    m.watchCpu(['nothing-to-skip']);
    m.skipPid(mine.pid);
    // The helper compiles first (a few seconds), then checks once a second.
    // Only the busiest program is named: any busier one on this PC is skipped too.
    const skipped = new Set([mine.pid, other.pid]);
    for (let i = 0; i < 40 && !m.busy.some((b) => b.pid === other.pid); i++) {
      await new Promise((r) => setTimeout(r, 500));
      for (const { pid } of m.busy) if (!skipped.has(pid)) { skipped.add(pid); m.skipPid(pid); }
    }
    await new Promise((r) => setTimeout(r, 3000));
    const pids = new Set(m.busy.map((b) => b.pid));
    assert.ok(pids.has(other.pid), `the other busy program is named: ${JSON.stringify(m.busy.slice(-3))}`);
    assert.ok(!pids.has(mine.pid), 'the skipped one never is');
  } finally {
    m.stop();
    mine.kill();
    other.kill();
  }
});

test('watch: slow frames line up with the deep trace even when PresentMon’s first batch came late', () => {
  const { FrameLog, frameClock } = require('../shared/framelog.cjs');
  const { traceZero } = require('../main/watch.cjs');
  // A frame every 4 ms; PresentMon's time + 10 s is the app's clock. The first
  // batch (the first second) arrives 1.5 s late, the rest 20 ms after their newest frame.
  const log = new FrameLog();
  const clock = frameClock();
  for (let b = 0; b < 60; b++) {
    const shown = Array.from({ length: 250 }, (_, k) => 4 + (b * 250 + k) * 4);
    const newest = shown[shown.length - 1];
    const arrived = 10000 + newest + (b === 0 ? 1500 : 20);
    for (const ms of shown) log.push(clock(ms, arrived, newest), 4, 'sc', '', NaN, NaN, 4, ms);
  }
  const w = log.window(-Infinity, Infinity);
  assert.ok(Math.abs(traceZero(w, clock, log.t[0]) - 10000) < 25, `zero at ${traceZero(w, clock, log.t[0])}, not 10000`);
  // Frame generation: only the frames that reached the screen count, timed the same way.
  const { screenFrames } = require('../main/watch.cjs');
  const fg = screenFrames({ ...w, display: w.display.map((v, i) => (i === 0 ? NaN : v)) });
  assert.equal(fg.shown[0], 8);
  assert.ok(Math.abs(traceZero(fg, clock, log.t[0]) - 10004) < 25);
});

test('watch: with Windows’ own counter, every frame is timed right from the first; times that don’t agree with it aren’t used', () => {
  const { frameClock } = require('../shared/framelog.cjs');
  // PresentMon's time + 10 s is the app's clock; every batch arrives 600 ms or more late.
  const late = [1500, 600, 700];
  const shown = (clock, by = 0) => late.map((ms, i) => clock(1000 * i + by, 10000 + 1000 * i + ms, 1000 * i + by) - 10000);
  assert.deepEqual(shown(frameClock()), [1500, 1600, 2600], 'guessed: 0.6 s late or more');
  const exact = frameClock(10000);
  assert.deepEqual(shown(exact), [0, 1000, 2000]);
  assert.equal(exact.offset(), 10000);
  // Not Windows' counter after all (hours off, or from the future): by arrival, and never a guess from them.
  for (const wrong of [frameClock(10000 - 7.2e6), frameClock(10000 + 5000)]) {
    assert.deepEqual(shown(wrong), [1500, 1600, 2700]);
    assert.equal(wrong.offset(), null);
    assert.equal(wrong.exact(), false);
  }
});

test('PresentMon’s frame times by Windows’ counter are read from its own column', () => {
  const { csvParser } = require('../main/presentmon.cjs');
  // Lines from real PresentMon 2.4.0 captures (2026-12-28), a 10 MHz counter. Windows' desktop: MsBetweenPresents, then the time.
  const head = (time, cpuStart) => `Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,${time},MsBetweenSimulationStart,MsBetweenPresents,MsBetweenDisplayChange,MsInPresentAPI,MsRenderPresentLatency,MsUntilDisplayed,${cpuStart},MsBetweenAppStart,MsCPUBusy,MsCPUWait,MsGPULatency,MsGPUTime,MsGPUBusy,MsGPUWait,MsAnimationError,AnimationTime,MsFlipDelay,MsAllInputToPhotonLatency,MsClickToPhotonLatency`;
  const ticks = [head('TimeInQPC', 'CPUStartQPC'),
    'dwm.exe,2436,0x100000000,Other,-1,0,0,Hardware: Legacy Flip,307766885179,NA,4.17670000000000,4.16750000000000,0.00000000000000,0.18010000000000,7.8719,307766843412,4.1767,4.1767,0.0000,0.0668,4.2900,0.3327,3.9573,NA,10.2740,NA,NA,NA',
    'dwm.exe,2436,0x100000000,Other,-1,0,0,Hardware: Legacy Flip,307766926634,NA,4.14550000000000,4.17360000000000,0.00000000000000,0.07350000000000,7.9000,307766885179,4.1455,4.1455,0.0000,0.1801,4.0389,0.2297,3.8092,0.0031,14.4507,NA,NA,NA', ''].join('\r\n');
  const read = (text, freq) => { const got = []; csvParser((ft, _sc, _how, shownMs, newestMs) => got.push([ft, shownMs, newestMs]), freq).feed(text); return got; };
  assert.deepEqual(read(ticks, 1e7), [[4.1767, 30776688.5179, 30776692.6634], [4.1455, 30776692.6634, 30776692.6634]]);
  // Another PC's counter: the same ticks are another time.
  assert.ok(Math.abs(read(ticks, 14318180)[0][1] - (307766885179 / 14318180) * 1000) < 1e-6);
  // --qpc_time_ms isn't used: under "TimeInSeconds" it gives ms since the recording started.
  const { frameClock } = require('../shared/framelog.cjs');
  const ms = [head('TimeInSeconds', 'CPUStartQPCTimeInMs'),
    'dwm.exe,2436,0x100000000,Other,-1,0,0,Hardware: Legacy Flip,8.9303,NA,4.13100000000000,4.16910000000000,0.00000000000000,0.02110000000000,7.7990,30772588.8885,4.1310,4.1310,0.0000,0.0579,4.0942,0.1856,3.9086,NA,4.7993,NA,NA,NA', ''].join('\r\n');
  const clock = frameClock(1e12);
  clock(read(ms, 1e7)[0][1], 1e12 + 30772900);
  assert.equal(clock.offset(), null, 'never taken for the counter');
});

test('watch: with guessed frame times the deep trace vouches for nothing', async () => {
  const { Watcher } = require('../main/watch.cjs');
  const { frameClock } = require('../shared/framelog.cjs');
  const dump = { dpc: [], isr: [], cs: [], disk: [], hf: [], sc: [], gap: [], stats: { 'events lost': 0, 'buffers lost': 0, dropped: 0 }, names: {} };
  const frameTimes = Array.from({ length: 3000 }, (_, i) => (i === 2000 ? 60 : 4));
  let t = 0;
  const w = { frameTimes, shown: frameTimes.map((ms) => (t += ms)) };
  const result = (exact, late = 0, before = Infinity) => {
    const clock = frameClock(exact);
    clock(w.shown[0], 10000 + w.shown[0] + 600); // handed over 0.6 s late
    const from = 8000 + late + clock.offset();
    const c = { tracer: { dump: async (o) => { assert.deepEqual(o, { end: true }, 'ended first, for the open files’ names'); return dump; }, stop: async () => {} }, deepStart: Promise.resolve({ ok: true }), deepFrom: from - before, clock, frames: { t: [0] }, kept: [[from, from + 60]], vram: () => null, pid: 7 };
    return Watcher.prototype.deepResult.call({}, c, { slow: [{ atS: 8, ms: 60, typicalMs: 4 }] }, w);
  };
  assert.deepEqual((await result(10000)).clear, [8]);
  assert.equal((await result(10000)).guessed, undefined);
  // 0.3 s of frames went missing before it: still placed by its own time.
  for (let i = 1000; i < w.shown.length; i++) w.shown[i] += 300;
  assert.deepEqual((await result(10000, 300)).clear, [8]);
  assert.deepEqual((await result(10000, 0)).clear, [], 'the tracer kept another moment');
  for (let i = 1000; i < w.shown.length; i++) w.shown[i] -= 300;
  assert.deepEqual((await result(10000, 0, 50)).clear, [], 'the trace had only just started');
  const own = w.shown[2000];
  w.shown[2000] = NaN;
  assert.deepEqual((await result(10000)).clear, [8], 'no time of its own: placed by the added-up ones');
  w.shown[2000] = own;
  const guessed = await result(null);
  assert.deepEqual([guessed.clear, guessed.guessed], [undefined, true]);
  // PresentMon's times weren't Windows' counter: said, not left as stutters without a cause.
  const none = await result(10000 - 7.2e6);
  assert.equal(none.ok, false);
  assert.match(none.error, /couldn’t be matched/);
});

test('watch: the live FPS doesn’t drop to 0 between batches timed exactly', () => {
  const { FrameLog } = require('../shared/framelog.cjs');
  const log = new FrameLog();
  for (let ms = 5; ms <= 3000; ms += 5) log.push(ms, 5);
  assert.equal(log.fpsAt(5700, 4000), 200, 'the newest frame 2.7 s old, the next batch due');
  assert.equal(log.fpsAt(7100, 4000), 0, 'stopped');
});
