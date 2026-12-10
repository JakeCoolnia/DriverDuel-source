'use strict';
// Start clicked twice quickly: the second is refused at once, even while the
// first is still checking the driver, so two tests never run side by side.
const test = require('node:test');
const assert = require('node:assert');
const driver = require('../main/driver.cjs');

// A driver check that takes a moment and finds nothing (no real nvidia-smi).
driver.detectDriver = () => new Promise((r) => setTimeout(() => r(null), 50));
const { Runner } = require('../main/runner.cjs');
const { getBenchmark } = require('../main/benchmarks.cjs');

test('a second Start during the first one’s setup is refused, and a failed setup frees the runner', async () => {
  const tool = getBenchmark('furmark-gl').tool;
  const r = new Runner({ db: null, tools: { presentmon: { path: 'pm.exe' }, [tool]: { path: 'fm.exe' } } });
  const first = r.start(['furmark-gl'], {});
  await assert.rejects(r.start(['furmark-gl'], {}), /already running/);
  await assert.rejects(first, /Could not detect an NVIDIA driver/);
  assert.equal(r.active, false);
});
