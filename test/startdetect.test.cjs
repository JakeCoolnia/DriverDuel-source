'use strict';
// Where a run's counted part starts: the benchmark's own signal, then steady frames.
const test = require('node:test');
const assert = require('node:assert');
const { FrameLog, frameClock } = require('../shared/framelog.cjs');
const { detectStart, steadyAt, describeStart } = require('../shared/startdetect.cjs');

// Frames from `from` to `to` (ms) at `ms` per frame, optionally changed by f(t).
function add(log, from, to, ms, { how = 'Hardware: Legacy Flip', sc = 'main', f = null } = {}) {
  for (let t = from; t < to;) {
    const ft = f ? f(t, ms) : ms;
    t += ft;
    log.push(t, ft, sc, how);
  }
}

test('steady frames right after the signal: counted from the signal', () => {
  const log = new FrameLog();
  add(log, 0, 20000, 4);
  const d = detectStart(log, 0);
  assert.equal(d.how, 'steady');
  assert.equal(d.startAt, 0);
  assert.match(describeStart(d), /0\.0 s after its start signal/);
});

test('a loading screen after the signal is skipped', () => {
  const log = new FrameLog();
  add(log, 0, 4000, 4, { f: (t) => (Math.floor(t / 300) % 2 ? 4 : 40) }); // loading: long frames every 0.3 s
  add(log, 4000, 20000, 4);
  const d = detectStart(log, 0);
  assert.equal(d.how, 'steady');
  assert.ok(d.startAt >= 3750 && d.startAt <= 4250, `started at ${d.startAt}`);
});

test('a stutter at the start pushes the start past it', () => {
  const log = new FrameLog();
  add(log, 0, 1000, 4);
  log.push(1080, 80, 'main', 'Hardware: Legacy Flip'); // one 80 ms hitch at 1 s
  add(log, 1080, 20000, 4);
  const d = detectStart(log, 0);
  assert.equal(d.how, 'steady');
  assert.ok(d.startAt > 1000 && d.startAt <= 1250, `started at ${d.startAt}`);
});

test('switching to full screen (a new present mode) isn’t steady until it settles', () => {
  const log = new FrameLog();
  add(log, 0, 2000, 4, { how: 'Composed: Flip' });
  add(log, 2000, 20000, 4);
  const d = detectStart(log, 0);
  assert.ok(d.startAt >= 2000 && d.startAt <= 2250, `started at ${d.startAt}`);
});

test('frame rate still climbing (clocks ramping) isn’t steady', () => {
  const log = new FrameLog();
  // 8 ms → 4 ms over the first 6 s, then flat.
  add(log, 0, 20000, 4, { f: (t) => (t < 6000 ? 8 - (4 * t) / 6000 : 4) });
  const d = detectStart(log, 0);
  assert.equal(d.how, 'steady');
  assert.ok(d.startAt >= 3000, `started at ${d.startAt}, before the ramp eased`);
});

test('frames that never steady fall back to the signal plus 5 s', () => {
  const log = new FrameLog();
  add(log, 0, 40000, 4, { f: (t) => (Math.floor(t / 400) % 3 === 0 ? 30 : 4) });
  const d = detectStart(log, 1000);
  assert.equal(d.how, 'fallback');
  assert.equal(d.startAt, 6000);
  assert.match(describeStart(d), /never steadied within 20 s/);
});

test('a late signal: nothing before it counts', () => {
  const log = new FrameLog();
  add(log, 0, 30000, 4);
  assert.equal(detectStart(log, 12000).startAt, 12000);
});

test('live: undecided until there are enough frames, then resumes where it stopped', () => {
  const log = new FrameLog();
  add(log, 0, 2000, 4, { f: (t) => (Math.floor(t / 300) % 2 ? 4 : 40) });
  let d = detectStart(log, 0, { now: 2000 });
  assert.equal(d.pending, true);
  assert.equal(d.startAt, null);
  add(log, 2000, 9000, 4);
  d = detectStart(log, 0, { now: 9000, resumeFrom: d.resumeFrom });
  assert.equal(d.how, 'steady');
  assert.ok(d.startAt >= 1750 && d.startAt <= 2250, `started at ${d.startAt}`);
});

test('a shorter wait (FurMark) falls back sooner', () => {
  const log = new FrameLog();
  add(log, 0, 40000, 4, { f: (t) => (Math.floor(t / 400) % 3 === 0 ? 30 : 4) });
  const d = detectStart(log, 0, { maxWaitS: 10 });
  assert.equal(d.how, 'fallback');
  assert.match(describeStart(d), /within 10 s/);
});

test('an overlay presenting alongside doesn’t spoil steadiness; a gap does', () => {
  // The benchmark at 250 FPS and an overlay at 10 FPS with long frames, in time order.
  const events = [];
  for (let t = 4; t < 6000; t += 4) events.push([t, 4, 'main', 'Hardware: Legacy Flip']);
  for (let t = 50; t < 6000; t += 100) events.push([t + 0.5, 100, 'overlay', 'Composed: Flip']);
  events.sort((a, b) => a[0] - b[0]);
  const log = new FrameLog();
  for (const e of events) log.push(...e);
  assert.equal(steadyAt(log, 0), true);
  const gap = new FrameLog();
  add(gap, 0, 1000, 4);
  add(gap, 1800, 6000, 4);
  assert.equal(steadyAt(gap, 0), false);
});

// PresentMon hands frames over in batches (on 2026-12-12 more than half a
// second apart). 1.0.5 used the arrival time, so every real run fell back.
function batched(batchMs, { withTime = true, delay = 30 } = {}) {
  const log = new FrameLog();
  const clock = frameClock();
  const T0 = 1_000_000; // Date.now() when PresentMon's recording started
  const frames = [];
  for (let shown = 0; shown < 20000;) {
    const ft = 4 + (shown % 7) * 0.05;
    shown += ft;
    frames.push({ shown, ft, batch: Math.ceil(shown / batchMs) });
  }
  const newest = new Map();
  for (const f of frames) newest.set(f.batch, f.shown);
  for (const f of frames) {
    const arrived = T0 + f.batch * batchMs + delay;
    log.push(clock(withTime ? f.shown : null, arrived, withTime ? newest.get(f.batch) : null), f.ft, 'main', 'Hardware: Legacy Flip');
  }
  return { log, T0 };
}

test('frames handed over in 1 s batches still count as steady, by their own time', () => {
  const { log } = batched(1000);
  const d = detectStart(log, log.t[0]);
  assert.equal(d.how, 'steady');
  assert.ok(d.waitS < 1, `waited ${d.waitS} s`);
});

test('by arrival alone, batches look unsteady (why 1.0.5 always fell back)', () => {
  const { log } = batched(1000, { withTime: false });
  assert.equal(detectStart(log, log.t[0]).how, 'fallback');
});

test('frame clock: shown times on the PC clock, never after arrival, never backwards', () => {
  const clock = frameClock();
  assert.equal(clock(0, 1000), 1000); // the first frame sets the gap: 1000 ms
  assert.equal(clock(500, 1300), 1300); // arrived 800 ms after it was shown: the better gap
  assert.equal(clock(600, 1500), 1400); // a batch: shown at 600, so 600 + 800, not its arrival
  assert.equal(clock(700, 1500), 1500);
  assert.equal(clock(null, 2100), 2100); // no time from PresentMon: the arrival
  assert.equal(clock(800, 1550), 2100); // never backwards
});

test('the first batch keeps its spacing: the signal (first frame) isn’t moved late', () => {
  const { log, T0 } = batched(1000, { delay: 50 });
  // First frame shown at ~4 ms; its batch arrived 50 ms after its newest frame.
  assert.ok(Math.abs(log.t[0] - (T0 + 4 + 50)) < 2, `first frame at ${log.t[0] - T0}`);
  assert.ok(Math.abs(log.t[200] - log.t[0] - 200 * 4.15) < 20, 'frames of the first batch are spread out, not stacked');
});

test('a real batched run: start, length and frames match what was shown', () => {
  const { log, T0 } = batched(1500, { delay: 200 });
  // The first batch's last frame arrived 200 ms after it was shown, so times are
  // at most 200 ms (+ one batch's spread at the very start) off the truth.
  assert.ok(Math.abs(log.t[log.count - 1] - (T0 + 20000)) < 250, `last at ${log.t[log.count - 1] - T0}`);
  const w = log.window(log.t[0] + 5000, log.t[0] + 15000);
  assert.ok(Math.abs(w.frameTimes.reduce((a, b) => a + b, 0) - 10000) < 20);
});
