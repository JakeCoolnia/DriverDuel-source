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

test('a program that had closed is not something to close', () => {
  const d = empty();
  d.cs.push({ at: 1005, ms: 25, pid: 4321 });
  const [a] = deepCauses(d, W);
  assert.deepEqual([a.kind, a.cause, a.tip], ['cpu', 'CPU taken: process 4321', null]);
  d.names[4321] = 'steam';
  assert.match(deepCauses(d, W)[0].tip, /Close steam/);
});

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
  d.gap.push({ at: 1020, ms: 7 }, { at: 1012, ms: 2 }); // the 2 ms one: idle cores, not a pause
  const c = deepCauses(d, { ...W, vram: { used: 15800, total: 16303 } });
  assert.deepEqual(c.map((x) => [x.kind, x.confidence]), [['shaders', 'likely'], ['memory', 'likely'], ['firmware', 'possible'], ['vram', 'possible']]);
  assert.match(c.find((x) => x.kind === 'vram').evidence, /97% full \(15\.4 of 15\.9 GB\)/);
  assert.match(c.find((x) => x.kind === 'vram').tip, /^Close other programs that use video memory .* lower texture quality/);
  assert.match(c.find((x) => x.kind === 'shaders').tip, /goes away next time/);
  assert.deepEqual(deepCauses(empty(), { ...W, vram: { used: 8000, total: 16000 } }), []);
});

test('a firmware pause must fill a fifth of the stutter: a long freeze with a short silence in it isn’t one', () => {
  const d = empty();
  d.gap.push({ at: 1300, ms: 7.5 }); // the real watch, 2026-12-22: 7.5 ms quiet in a 1.5 s freeze
  assert.deepEqual(deepCauses(d, { from: 1000, to: 2504, extraMs: 1502, gamePid: 50 }), []);
  const c = deepCauses(d, { from: 1298, to: 1310, extraMs: 10, gamePid: 50 });
  assert.deepEqual(c.map((x) => [x.kind, x.confidence, x.ms]), [['firmware', 'possible', 7.5]]);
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

test('a long watch: records found by time, edges included, and quick with a full trace', () => {
  // Records crossing the stutter's edges: a DPC ending after it, another program
  // on the CPU from long before it, among many that are nowhere near.
  const d = empty();
  for (let i = 0; i < 50000; i++) d.dpc.push({ at: 5000 + i * 20, ms: 0.05, module: 'ndis.sys' });
  d.dpc.push({ at: 1050, ms: 30, module: 'netwtw14.sys' }); // 1020–1050: 20 ms inside
  d.cs.push({ at: 1, ms: 1030, pid: 77 }); // 1–1031: 31 ms inside
  d.cs.push({ at: 2000, ms: 5, pid: 78 });
  const got = deepCauses(d, W).map((c) => `${c.confidence} ${c.cause}`);
  assert.deepEqual(got, ['likely CPU taken: process 77', 'likely Driver interrupts: netwtw14.sys (the Wi-Fi driver)']);

  // A long watch: 500,000 records (the tracer's most) and 13,000 slow frames.
  // Reading every record for every frame took minutes on the main process, so
  // DriverDuel stopped responding while saving a watch (found 2026-12-21).
  const big = empty();
  const len = 30 * 60000;
  for (let i = 0; i < 250000; i++) big.dpc.push({ at: (i * 7919) % len, ms: 0.1, module: 'nvlddmkm.sys' });
  for (let i = 0; i < 250000; i++) big.cs.push({ at: (i * 104729) % len, ms: 0.5, pid: 9 });
  const slow = Array.from({ length: 13000 }, (_, i) => ({ atS: i * 0.138, ms: 20, typicalMs: 7 }));
  const t = Date.now();
  const r = deepForRun(big, { slow, zeroAt: 0, gamePid: 1 });
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
});

test('a stutter’s deep cause comes from its big frames, not a small hitch next to it', () => {
  const d = empty();
  d.dpc.push({ at: 5000 + 10060 + 6, ms: 4, module: 'nvlddmkm.sys' }); // fills a small 8 ms hitch just after the stutter
  const slow = [{ atS: 10, ms: 60, typicalMs: 4, size: 'big' }, { atS: 10.06, ms: 8, typicalMs: 4, size: 'small' }];
  const deep = deepForRun(d, { slow, zeroAt: 5000, gamePid: 50 });
  assert.deepEqual(deep.byAt.map((x) => [x.atS, x.causes[0].confidence]), [[10.06, 'likely']]);
  const f = (atS, ms, size) => ({ atS, ms, typicalMs: 4, label: 'game', size, side: 'cpu', gpuBusy: 1 });
  const runs = [{ id: 1, runIndex: 1, name: 'this watch', minutes: 1, slow: [f(10, 60, 'big'), f(10.06, 8, 'small')], small: 1, pacing: [], clues: { windows: [], events: [], busy: [], gpu: [] }, deep }];
  const [row] = stutterList(runs).rows;
  assert.equal(row.label, 'game');
  assert.ok(!/deep trace/.test(row.why), row.why);
});

test('a slow frame without a cause says what kept the trace from ruling everything out', () => {
  const ok = { 'events lost': 0, 'buffers lost': 0, dropped: 0 };
  const held = (records = {}, { stats = ok, covered = () => true, more = {} } = {}) => {
    const r = deepForRun({ dpc: [], disk: [], ...records, stats }, { slow: [{ atS: 10, ms: 60, typicalMs: 5 }], zeroAt: 0, gamePid: 7, covered, ...more });
    return [r.clear, r.held];
  };
  const small = Array.from({ length: 6 }, (_, i) => ({ at: 10009 + i * 9, ms: 9, module: `d${i}.sys` }));
  assert.deepEqual(held(), [[10], {}]);
  assert.deepEqual(held({ fw: [{ at: 10010, file: null }] }), [[], { write: [10] }]);
  assert.deepEqual(held({ dpc: small }), [[], { partly: [10] }]);
  assert.deepEqual(held({ sc: [{ at: 9920, kind: 'write' }] }), [[], { shaders: [10] }]);
  assert.deepEqual(held({ cut: [{ from: 10000, to: 10060, ms: 15, near: 0 }] }), [[], { cut: [10] }]);
  assert.deepEqual(held({ dpc: small, cut: [{ from: 10000, to: 10060, ms: 15, near: 0 }] }), [[], { partly: [10] }], 'what it saw before what it didn’t');
  assert.deepEqual(held({}, { stats: { ...ok, 'events lost': 1 } }), [[], { lost: [10] }]);
  assert.deepEqual(held({ dpc: [{ at: 10030, ms: 8, module: 'a.sys' }], cut: [{ from: 10000, to: 10060, ms: 5, near: 0 }] }), [[], { cut: [10] }], 'seen and cut, added up');
  assert.deepEqual(held({ sc: [{ at: 9920, kind: 'write' }], fw: [{ at: 10010, file: null }] }), [[], { shaders: [10] }], 'the known one first');
  const two = [10, 20].map((atS) => ({ atS, ms: 60, typicalMs: 5 }));
  assert.deepEqual(held({ fw: [{ at: 10010, file: null }, { at: 20010, file: null }] }, { more: { slow: two } }), [[], { write: [10, 20] }]);
  assert.deepEqual(held({}, { covered: () => false }), [[], {}]);
  // Each slow frame can be placed by its own time: 50 ms of driver work lines up only then.
  const far = { dpc: [{ at: 10555, ms: 50, module: 'x.sys' }] };
  const place = (more) => deepForRun({ ...far, stats: ok }, { slow: [{ atS: 10, ms: 60, typicalMs: 5 }], zeroAt: 0, covered: () => true, ...more }).byAt.length;
  assert.equal(place({}), 0);
  assert.equal(place({ startOf: () => 10500 }), 1);
});

test('nothing outside the game: only when all the trace holds, added up, couldn’t explain the stutter', () => {
  const ok = { 'events lost': 0, 'buffers lost': 0, dropped: 0 };
  // A 60 ms frame (usually 5 ms) from 10,000 to 10,060 ms.
  const clear = (records = {}, { stats = ok, covered = () => true, vram = null } = {}) => deepForRun(
    { dpc: [], isr: [], cs: [], disk: [], hf: [], sc: [], gap: [], cut: [], names: {}, ...records, stats },
    { slow: [{ atS: 10, ms: 60, typicalMs: 5 }], zeroAt: 0, gamePid: 7, vramAt: () => vram, flags: 'full', covered },
  ).clear;
  const six = (fn) => Array.from({ length: 6 }, (_, i) => fn(i));
  assert.deepEqual(clear(), [10]);
  // The PC's usual small interrupts, on every core, all the time.
  assert.deepEqual(clear({ dpc: Array.from({ length: 400 }, (_, i) => ({ at: 9500 + i * 3, ms: 0.07, module: 'dxgkrnl.sys' })) }), [10]);
  assert.deepEqual(clear({ cs: [{ at: 10000, ms: 40, pid: 7 }] }), [10], 'the game’s own threads');
  for (const [why, records, more] of [
    ['many drivers, a little each', { dpc: six((i) => ({ at: 10009 + i * 9, ms: 9, module: `d${i}.sys` })) }],
    ['many programs, a little each', { cs: six((i) => ({ at: 10000 + i * 9, ms: 9, pid: 100 + i })) }],
    ['disk reads one after another', { disk: six((i) => ({ at: 10010 + i * 10, ms: 10, pid: 7, bytes: 1 })) }],
    ['short disk reads that add up', { sd: six((i) => ({ at: 10009 + i * 9, ms: 8 })) }],
    ['a write to a file open before the trace', { fw: [{ at: 9930, file: null }] }],
    ['and one more, to a file Windows named', { fw: [{ at: 9930, file: 'log.txt' }, { at: 9940, file: null }] }],
    ['a read that ended long after', { disk: [{ at: 16000, ms: 6000, pid: 7, bytes: 1 }] }],
    ['a slow disk access by Windows', { disk: [{ at: 10050, ms: 45, pid: 4, bytes: 1 }] }],
    ['a cause up to 0.1 s off', { dpc: [{ at: 9950, ms: 40, module: 'Netwtw14.sys' }] }],
    ['shaders just before', { sc: [{ at: 9930, kind: 'open' }] }],
    ['shaders just after', { sc: [{ at: 10130, kind: 'open' }] }],
    ['an unnamed write just after', { fw: [{ at: 10130, file: null }] }],
    ['records cut near it', { cut: [{ from: 10000, to: 10060, ms: 15, near: 99 }] }],
    ['cut near it, just after', { cut: [{ from: 9990, to: 10050, ms: 15, near: 105 }] }],
    ['cut near it, just before', { cut: [{ from: 10010, to: 10070, ms: 15, near: 105 }] }],
    ['cut from a long freeze that began well before', { cut: [{ from: 8000, to: 9950, ms: 15, near: 0 }] }],
    ['cut from inside it, and from inside a longer one around it', { cut: [{ from: 10000, to: 10060, ms: 15, near: 0 }, { from: 9800, to: 10300, ms: 15, near: 0 }] }],
    ['video memory full', {}, { vram: { used: 99, total: 100 } }],
    ['not covered', {}, { covered: () => false }],
    ['events lost', {}, { stats: { ...ok, 'events lost': 1 } }],
    ['buffers lost', {}, { stats: { ...ok, 'buffers lost': 1 } }],
    ['records dropped', {}, { stats: { ...ok, dropped: 1 } }],
    ['the trace had ended (no lost counts)', {}, { stats: { dropped: 0 } }],
    ['events it couldn’t read', {}, { stats: { ...ok, 'callback errors: X': 1 } }],
  ]) assert.deepEqual(clear(records, more), [], why);
  assert.deepEqual(clear({ fw: [{ at: 9930, file: 'log.txt' }] }), [10], 'a file that isn’t the shader cache');
  // A busy game: something is cut beside nearly every slow frame (a real watch, 2026-12-28), but not from what's looked at.
  assert.deepEqual(clear({ cut: [{ from: 10000, to: 10060, ms: 15, near: 101 }, { from: 9950, to: 9970, ms: 15, near: 100 }] }), [10], 'cut further out');
  assert.deepEqual(clear({ cut: [{ from: 12000, to: 12060, ms: 15 }] }), [10], 'cut around another stutter');
  assert.equal(deepForRun({ dpc: [], stats: ok }, { slow: [{ atS: 1, ms: 60, typicalMs: 5 }], zeroAt: 0 }).clear, undefined, 'a benchmark run’s lighter trace never says so');
});
