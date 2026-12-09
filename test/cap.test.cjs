'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { capWarning } = require('../main/runner.cjs');

test('low GPU load at refresh rate is flagged as capped (real run: 239.8 FPS, 67% load, 240 Hz)', () => {
  const w = capWarning({ avgFps: 239.8, utilAvg: 67.4 }, 240);
  assert.match(w, /GPU load was only 67%/);
  assert.match(w, /240 Hz/);
});

test('full GPU load above refresh rate is fine', () => {
  assert.equal(capWarning({ avgFps: 293, utilAvg: 99 }, 240), null);
});

test('FPS at refresh rate alone is flagged; unknown refresh is ignored', () => {
  assert.match(capWarning({ avgFps: 143.5, utilAvg: 98 }, 144), /144 Hz/);
  assert.equal(capWarning({ avgFps: 143.5, utilAvg: 98 }, null), null);
});
