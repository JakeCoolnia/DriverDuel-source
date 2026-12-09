'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeMetrics, percentile, spreadPct, parsePresentMonCsv } = require('../shared/metrics.cjs');

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('steady 10 ms frames give 100 FPS everywhere', () => {
  const m = computeMetrics(Array(1000).fill(10));
  close(m.avgFps, 100);
  close(m.minFps, 100);
  close(m.maxFps, 100);
  close(m.p1Low, 100);
  close(m.p01Low, 100);
  close(m.p1LowAvg, 100);
  assert.equal(m.frames, 1000);
  assert.equal(m.spikes, 0);
});

test('1% lows: percentile vs average of worst', () => {
  // 990 frames at 10 ms, 10 frames at 20..29 ms (the slowest 1%).
  const ft = [...Array(990).fill(10), 20, 21, 22, 23, 24, 25, 26, 27, 28, 29];
  const m = computeMetrics(ft);
  const sorted = [...ft].sort((a, b) => a - b);
  close(m.p1Low, 1000 / percentile(sorted, 99));
  // Average of the 10 slowest = 24.5 ms -> 40.82 FPS
  close(m.p1LowAvg, 1000 / 24.5);
  close(m.minFps, 1000 / 29);
  close(m.maxFps, 100);
  close(m.avgFps, 1000 / ((990 * 10 + 245) / 1000));
  // Average-of-worst is always the harsher (lower) number.
  assert.ok(m.p1LowAvg <= m.p1Low);
  assert.ok(m.p01Low <= m.p1Low);
});

test('spikes and hitches are counted', () => {
  const m = computeMetrics([...Array(100).fill(10), 30, 600]);
  assert.equal(m.spikes, 2);
  assert.equal(m.hitches, 1);
  close(m.longestFrameMs, 600);
});

test('bad values are dropped and too few frames throw', () => {
  const m = computeMetrics([10, NaN, -1, 0, 10, Infinity]);
  assert.equal(m.frames, 2);
  assert.throws(() => computeMetrics([10]));
});

test('spread is (max - min) / median', () => {
  close(spreadPct([100, 102, 98]), 4);
  assert.equal(spreadPct([100]), 0);
});

test('PresentMon v1 CSV: picks the busiest swap chain', () => {
  const csv = [
    'Application,ProcessID,SwapChainAddress,Runtime,SyncInterval,PresentFlags,Dropped,TimeInSeconds,MsInPresentAPI,MsBetweenPresents,AllowsTearing,PresentMode',
    'furmark.exe,100,0xA,DXGI,0,512,0,0.1,0.2,4.0,1,Hardware: Independent Flip',
    'furmark.exe,100,0xA,DXGI,0,512,0,0.2,0.2,5.0,1,Hardware: Independent Flip',
    'furmark.exe,100,0xB,Other,0,0,0,0.2,0.2,16.6,0,Composed: Copy with GPU GDI',
    'furmark.exe,100,0xA,DXGI,0,512,0,0.3,0.2,NA,1,Hardware: Independent Flip',
    'furmark.exe,100,0xA,DXGI,0,512,0,0.4,0.2,6.0,1,Hardware: Independent Flip',
    '',
  ].join('\r\n');
  const r = parsePresentMonCsv(csv);
  assert.deepEqual(r.frameTimes, [4, 5, 6]);
  assert.equal(r.runtime, 'DXGI');
  assert.equal(r.presentMode, 'Hardware: Independent Flip');
  assert.equal(r.column, 'MsBetweenPresents');
});

test('PresentMon v2 CSV with FrameTime column and quoted names', () => {
  const csv = 'Application,ProcessID,SwapChainAddress,PresentRuntime,FrameTime\n"my, game.exe",5,0x1,DXGI,8.5\n"my, game.exe",5,0x1,DXGI,9.5\n';
  const r = parsePresentMonCsv(csv);
  assert.deepEqual(r.frameTimes, [8.5, 9.5]);
  assert.equal(r.application, 'my, game.exe');
});

test('PresentMon 2.4 --v1_metrics header (lower-case ms columns, OpenGL "Other" runtime)', () => {
  const csv = [
    'Application,ProcessID,SwapChainAddress,Runtime,SyncInterval,PresentFlags,Dropped,TimeInSeconds,msInPresentAPI,msBetweenPresents,AllowsTearing,PresentMode,msUntilRenderComplete,msUntilDisplayed,msBetweenDisplayChange,msFlipDelay,msUntilRenderStart,msGPUActive,msSinceInput',
    'furmark.exe,16448,0x0000000000000000,Other,0,0,0,5.00680200000000,0.00000000000000,4.13830000000000,1,Hardware: Legacy Flip,13.28880000000000,17.45340000000000,4.17010000000000,0.00000000000000,9.13190000000000,4.15240000000000,0.00000000000000',
    'furmark.exe,16448,0x0000000000000000,Other,0,0,0,5.01094870000000,0.00000000000000,4.14670000000000,1,Hardware: Legacy Flip,13.31210000000000,17.48960000000000,4.18290000000000,0.00000000000000,9.14210000000000,4.16560000000000,0.00000000000000',
  ].join('\r\n');
  const r = parsePresentMonCsv(csv);
  assert.deepEqual(r.frameTimes, [4.1383, 4.1467]);
  assert.equal(r.runtime, 'Other');
  assert.equal(r.presentMode, 'Hardware: Legacy Flip');
});

test('CSV without a frame-time column throws a clear error', () => {
  assert.throws(() => parsePresentMonCsv('A,B\n1,2\n'), /frame-time column/);
});
