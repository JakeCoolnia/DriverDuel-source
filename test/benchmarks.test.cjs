'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, removeDir } = require('./tmpdir.cjs');
const { FrameLog } = require('../shared/framelog.cjs');
const { parseHeavenResult, parseSuperpositionResult } = require('../shared/unigine.cjs');
const { BENCHMARKS, getBenchmark, benchKey, benchLabel } = require('../main/benchmarks.cjs');
const { capWarning, stressLegs } = require('../main/runner.cjs');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

test('frame log: cuts out a time window from the main swap chain only', () => {
  const log = new FrameLog();
  for (let i = 0; i < 100; i++) {
    log.push(1000 + i * 10, 10, 'game');
    if (i === 50) log.push(1505, 50, 'overlay');
  }
  const w = log.window(1200, 1700);
  assert.equal(w.frameTimes.length, 50);
  assert.ok(w.frameTimes.every((f) => f === 10));
  assert.equal(w.others, 1);
});

test('frame log: live FPS and per-second min/avg/max', () => {
  const log = new FrameLog();
  // 2 s at 100 FPS, then 1 s at 50 FPS.
  let t = 0;
  for (let i = 0; i < 200; i++) log.push((t += 10), 10, 'a');
  for (let i = 0; i < 50; i++) log.push((t += 20), 20, 'a');
  assert.equal(log.fpsAt(3000), 50);
  const st = log.liveStats(0, 3000.5); // the last frame lands exactly on 3000 ms
  assert.equal(st.min, 50);
  assert.equal(st.max, 100);
  assert.ok(Math.abs(st.avg - 250 / 3) < 0.01);
});

test('frame log: live FPS is right however long ago the last batch came, and 0 once frames stop', () => {
  const log = new FrameLog();
  for (let i = 1; i <= 600; i++) log.push(i * 5, 5, 'a'); // 200 FPS up to 3000 ms
  for (const now of [3000, 3100, 3900, 4200]) assert.equal(log.fpsAt(now), 200, `at ${now}`);
  assert.equal(log.fpsAt(6000), 0);
});

test('Heaven: reads its own result from the PHORONIX output', () => {
  const out = 'Loading "heaven/heaven.world" 4694ms\nPhoronix running\nPhoronix finished\nTime:\t260.491\nFrames:\t60486\nFPS:\t232.2\nUnigine~# quit\n';
  assert.deepEqual(parseHeavenResult(out), { avgFps: 232.2, frames: 60486, seconds: 260.491 });
  const h = getBenchmark('heaven');
  assert.ok(h.startMarker.test(out) && h.endMarker.test(out));
  assert.equal(parseHeavenResult('no result'), null);
});

test('Superposition: decodes the result block it prints (real output, 720p High)', () => {
  const out = `Benchmark running\nUnigine~# show_gpu 1\nBenchmark stopped\nBenchmark results:\n${fixture('superposition-result.txt')}`;
  const r = parseSuperpositionResult(out);
  assert.equal(r.score, 800);
  assert.ok(Math.abs(r.avgFps - 237.14) < 0.01);
  assert.ok(Math.abs(r.minFps - 220.36) < 0.01);
  assert.ok(Math.abs(r.maxFps - 252.31) < 0.01);
  assert.equal(r.shaders, 'High');
  assert.equal(r.resolution, '1280x720');
});

test('benchmark list: FurMark and Unigine only, each with what its kind needs', () => {
  assert.deepEqual(BENCHMARKS.map((b) => b.id), ['furmark-gl', 'furmark-vk', 'heaven', 'superposition']);
  for (const b of BENCHMARKS) {
    assert.ok(['automatic', 'self-timed'].includes(b.kind), b.id);
    if (b.kind === 'self-timed') assert.ok(b.startMarker && b.endMarker && b.maxRunS && b.buildArgs, b.id);
  }
  const args = getBenchmark('heaven').buildArgs({ width: 2560, height: 1440 });
  assert.ok(args.join(' ').includes('-video_width 2560 -video_height 1440'));
  assert.ok(args.join(' ').includes('PHORONIX,RELEASE,QUALITY_ULTRA,TESSELLATION_EXTREME'));
  assert.ok(!getBenchmark('heaven').stressArgs({ width: 1, height: 1 }).join(' ').includes('PHORONIX'));
});

test('result keys keep resolutions apart and match older results', () => {
  assert.equal(benchKey(getBenchmark('furmark-gl'), 2560, 1440), 'furmark-gl@2560x1440');
  assert.equal(benchLabel(getBenchmark('heaven'), 2560, 1440), 'Unigine Heaven 4.0 · 2560×1440');
});

test('low GPU load or FPS stuck at the refresh rate is flagged as capped', () => {
  assert.match(capWarning({ utilAvg: 55, avgFps: 180 }, 240), /capped/);
  assert.match(capWarning({ utilAvg: 98, avgFps: 239.8 }, 240), /capped/);
  assert.equal(capWarning({ utilAvg: 98, avgFps: 180 }, 240), null);
});

test('an average that lands on the refresh rate is not a cap if frames beat it', () => {
  // Real case: Heaven averaged 241 FPS on a 240 Hz screen, but 43% of frames were faster than a refresh.
  const free = Array.from({ length: 1000 }, (_, i) => (i % 2 ? 3.2 : 5.1));
  assert.equal(capWarning({ utilAvg: 98, avgFps: 240.5, frameTimes: free }, 240), null);
  const capped = Array.from({ length: 1000 }, () => 4.17);
  assert.match(capWarning({ utilAvg: 98, avgFps: 239.8, frameTimes: capped }, 240), /capped/);
});

test('stress legs: Heaven joins only when asked', () => {
  assert.deepEqual(stressLegs({}), ['furmark-gl', 'furmark-vk']);
  assert.deepEqual(stressLegs({ stressHeaven: true }), ['furmark-gl', 'furmark-vk', 'heaven']);
});

test('stall check: busy GPU means recording dropped (restart once), idle GPU means hang', () => {
  const { Runner } = require('../main/runner.cjs');
  const r = new Runner({ db: null, tools: {} });
  const rec = { restarts: 0, restart() { this.restarts++; } };
  const busy = { loadBetween: () => 97 };
  const idle = { loadBetween: () => 2 };
  // Frames 5 s ago: nothing to do yet.
  assert.equal(r.checkStall(rec, busy, 10000, 15000, { restartedAt: null, droppedS: 0 }), null);
  // 12 s without frames, GPU idle: hang.
  assert.equal(r.checkStall(rec, idle, 10000, 22000, { restartedAt: null, droppedS: 0 }), 'hang');
  // 12 s without frames, GPU busy: restart, then wait; still nothing 10 s later: hang.
  const stall = { restartedAt: null, droppedS: 0 };
  assert.equal(r.checkStall(rec, busy, 10000, 22000, stall), 'restarted');
  assert.equal(rec.restarts, 1);
  assert.equal(r.checkStall(rec, busy, 10000, 28000, stall), null);
  assert.equal(r.checkStall(rec, busy, 10000, 33000, stall), 'hang');
  // No telemetry at all: can't tell, so it's a hang.
  assert.equal(r.checkStall(rec, null, 10000, 22000, { restartedAt: null, droppedS: 0 }), 'hang');
});

test('Heaven gets its own settings file, given relative to its bin folder', () => {
  const { Runner } = require('../main/runner.cjs');
  const r = new Runner({ db: null, tools: {} });
  r.workDir = tempDir('heaven');
  const bin = path.join(path.parse(r.workDir).root, 'Program Files (x86)', 'Unigine', 'Heaven Benchmark 4.0', 'bin');
  const rel = r.engineConfigFor(getBenchmark('heaven'), path.join(bin, 'Heaven.exe'));
  assert.ok(rel.startsWith('../'));
  assert.ok(!rel.includes(String.fromCharCode(92)), 'forward slashes only');
  assert.equal(fs.readFileSync(path.resolve(bin, rel), 'utf8').length, 852);
  assert.equal(r.engineConfigFor(getBenchmark('superposition'), path.join(bin, 'x.exe')), null);
  removeDir(r.workDir);
});
