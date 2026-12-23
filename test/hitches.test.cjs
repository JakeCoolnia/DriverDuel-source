'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { labelRuns } = require('../shared/smoothness.cjs');
const { stutterList } = require('../shared/stutters.cjs');

const frame = (atS, ms) => ({ atS, ms, typicalMs: 8, gpuBusy: null, side: null, clock: null, usualClock: null, reasons: null });
const label = (slow, pacing = []) => labelRuns([{ index: 1, refreshMs: 1000 / 60, analysis: { slow, pacing, minutes: 1, steadyPct: 90, hasGpu: false } }])[0];

test('big stutters over 0.5 s apart count separately, though small slow frames chain them; the list agrees', () => {
  const r = label([frame(1, 100), frame(1.4, 13), frame(1.8, 13), frame(2.2, 120), frame(2.3, 60), frame(2.6, 30)]);
  assert.equal(r.stutters, 2);
  // A row starts at its first slow frame.
  const { rows } = stutterList([{ id: 1, runIndex: 1, name: 'run 1', ...r }]);
  assert.deepEqual(rows.map((x) => [x.atS, x.ms, x.frames]), [[1, 100, 2], [1.8, 120, 4]]);
});

test('big frames within 0.5 s of each other are still one stutter', () => {
  assert.equal(label([frame(1, 100), frame(1.5, 100), frame(1.9, 100)]).stutters, 1);
});

test('one very long rough stretch does not break the count', () => {
  const slow = Array.from({ length: 200000 }, (_, i) => frame(i * 0.03, 30));
  assert.equal(label(slow, [{ atS: 1, endS: 2, swings: 9, maxSwingMs: 9 }]).pacing.length, 0);
});
