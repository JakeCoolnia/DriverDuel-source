'use strict';

// Deep tracing's causes (1.1.0, shared/deep.cjs): what the kernel trace saw
// during a stutter, as Likely or Possible, with the evidence and a tip.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { deepCauses, deepForRun, driverKind } = require('../shared/deep.cjs');
const { stutterList } = require('../shared/stutters.cjs');

const empty = () => ({ dpc: [], isr: [], cs: [], disk: [], hf: [], sc: [], gap: [], stats: {}, names: {} });
// A 40 ms stutter from 1000 to 1040 ms where frames usually take 7 ms: 33 ms extra.
const W = { from: 1000, to: 1040, extraMs: 33, gamePid: 50 };

test('driver interrupts: likely when they fill half the extra time, possible for a fifth; by driver file, with its kind and tip', () => {
  const d = empty();
  d.dpc.push({ at: 1020, ms: 12, module: 'Netwtw14.sys' }, { at: 1030, ms: 6, module: 'Netwtw14.sys' });
  d.isr.push({ at: 1035, ms: 8, module: 'nvlddmkm.sys' });
  d.dpc.push({ at: 1500, ms: 30, module: 'storport.sys' }); // after the stutter
  const [a, b, ...rest] = deepCauses(d, W);
  assert.equal(rest.length, 0);
  assert.deepEqual([a.kind, a.confidence, a.cause], ['dpc', 'likely', 'Driver interrupts: Netwtw14.sys (the Wi-Fi driver)']);
  assert.match(a.evidence, /^Netwtw14\.sys kept a CPU busy with driver interrupts for 18 ms of this stutter \(2 of them, the longest 12 ms\)$/);
  assert.match(a.tip, /Wi-Fi driver/);
  assert.deepEqual([b.confidence, b.cause], ['possible', 'Driver interrupts: nvlddmkm.sys (the NVIDIA graphics driver)']);
  // Partly inside the stutter: only that part counts.
  const p = empty();
  p.dpc.push({ at: 1010, ms: 20, module: 'acpi.sys' }); // 990..1010: 10 ms inside
  assert.equal(deepCauses(p, W)[0].confidence, 'possible');
  assert.equal(deepCauses(p, W)[0].ms, 10);
});

test('another program on the game’s CPU; Windows’ own programs named, the game itself never', () => {
  const d = empty();
  d.cs.push({ at: 1002, ms: 20, pid: 900 }, { at: 1025, ms: 8, pid: 901 }, { at: 1001, ms: 30, pid: 50 });
  d.names = { 900: 'Discord', 901: 'MsMpEng' };
  const c = deepCauses(d, W);
  assert.deepEqual(c.map((x) => [x.kind, x.confidence, x.cause]), [['cpu', 'likely', 'CPU taken: Discord'], ['cpu', 'possible', 'CPU taken: Microsoft Defender (MsMpEng)']]);
  assert.equal(c[0].tip, 'Close Discord before testing.');
  assert.match(c[0].evidence, /^Discord ran on the game’s CPU for 20 ms/);
});

test('disk: the game’s own slow read; another program’s very slow access is possible', () => {
  const d = empty();
  d.disk.push({ at: 1038, ms: 120, pid: 50, bytes: 65536, write: false, disk: 0 });
  assert.deepEqual(deepCauses(d, W).map((x) => [x.kind, x.confidence]), [['disk', 'likely']]);
  assert.match(deepCauses(d, W)[0].evidence, /the game waited 120 ms for a disk read \(64 KB\)/);
  const o = empty();
  o.disk.push({ at: 1030, ms: 80, pid: 7, bytes: 4096, write: true, disk: 0 }, { at: 1030, ms: 20, pid: 8, bytes: 4096, write: true, disk: 0 });
  o.names = { 7: 'OneDrive' };
  const c = deepCauses(o, W);
  assert.deepEqual(c.map((x) => [x.kind, x.confidence]), [['disk', 'possible']]);
  assert.match(c[0].evidence, /^OneDrive waited 80 ms/);
});

test('memory, shaders, full video memory and firmware pauses', () => {
  const d = empty();
  d.hf.push({ at: 1010, ms: 9 }, { at: 1030, ms: 9 });
  d.sc.push({ at: 1012, kind: 'write', detail: '8192' });
  d.gap.push({ at: 1020, ms: 6 }, { at: 1012, ms: 2 }); // the 2 ms one: idle cores, not a pause
  const c = deepCauses(d, { ...W, vram: { used: 15800, total: 16303 } });
  assert.deepEqual(c.map((x) => [x.kind, x.confidence]), [['shaders', 'likely'], ['memory', 'likely'], ['firmware', 'possible'], ['vram', 'possible']]);
  assert.match(c.find((x) => x.kind === 'vram').evidence, /97% full \(15\.4 of 15\.9 GB\)/);
  assert.match(c.find((x) => x.kind === 'shaders').tip, /goes away next time/);
  assert.deepEqual(deepCauses(empty(), { ...W, vram: { used: 8000, total: 16000 } }), []);
});

test('driver kinds: known ones named; unknown ones get a general tip', () => {
  assert.equal(driverKind('USBXHCI.SYS').name, 'a USB device');
  assert.equal(driverKind('rt640x64.sys').name, 'the network driver');
  assert.equal(driverKind('stornvme.sys').name, 'the storage driver');
  assert.deepEqual(driverKind('foo.sys'), { name: null, tip: 'Update or remove the program or device that installed foo.sys.' });
  assert.deepEqual(driverKind('?'), { name: null, tip: null });
});

test('a run’s verdicts by slow frame, and the Stutters list: a likely cause replaces a timing-only one; others add evidence', () => {
  const d = empty();
  d.dpc.push({ at: 5000 + 10050, ms: 30, module: 'Netwtw14.sys' }); // during the stutter at 10.0 s
  d.cs.push({ at: 5000 + 20005, ms: 9, pid: 900 }); // a smaller part of the one at 20.0 s
  d.names = { 900: 'Discord' };
  const slow = [{ atS: 10, ms: 45, typicalMs: 7 }, { atS: 20, ms: 40, typicalMs: 7 }, { atS: 30, ms: 41, typicalMs: 7 }];
  const deep = deepForRun(d, { slow, zeroAt: 5000, gamePid: 50, flags: 'full' });
  assert.equal(deep.ok, true);
  assert.deepEqual(deep.byAt.map((x) => [x.atS, x.causes[0].kind, x.causes[0].confidence]), [[10, 'dpc', 'likely'], [20, 'cpu', 'possible']]);
  const label = (atS, ms, l) => ({ atS, ms, typicalMs: 7, label: l, size: 'big', side: l === 'game' ? 'cpu' : 'gpu', gpuBusy: 3 });
  const runs = [{ id: 1, runIndex: 1, name: 'this watch', minutes: 1, slow: [label(10, 45, 'game'), label(20, 40, 'game'), label(30, 41, 'gpu')], small: 0, pacing: [], clues: { windows: [], events: [], busy: [], gpu: [] }, deep }];
  const st = stutterList(runs);
  assert.equal(st.deep, true);
  const [a, b, c] = st.rows;
  assert.equal(a.cause, 'Driver interrupts: Netwtw14.sys (the Wi-Fi driver)');
  assert.match(a.why, /^deep trace, likely: Netwtw14\.sys kept a CPU busy/);
  assert.match(a.tip, /Wi-Fi/);
  assert.equal(b.label, 'game', 'only possible: the timing label stays');
  assert.match(b.why, /; deep trace, possible: Discord ran on the game’s CPU for 9 ms/);
  assert.equal(b.tip, 'Close Discord before testing.');
  assert.equal(c.label, 'gpu');
  assert.ok(!/deep trace/.test(c.why));
  // Without admin: saved as not run, and the list says nothing about deep causes.
  assert.equal(stutterList([{ ...runs[0], deep: { ok: false, error: 'x' } }]).deep, false);
});
