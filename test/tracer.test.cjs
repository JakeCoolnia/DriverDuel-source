'use strict';

// Deep tracing (1.1.0): the tracer (main/tracer.cs) reads kernel events the
// same way whether Windows sends them or a test makes them up, so made-up
// events check what it keeps, without admin. Starting a real trace needs
// admin: without it, it must say so and leave nothing behind.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startTracer, parseDump, FLAGS } = require('../main/tracer.cjs');

const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt.asUintN(64, typeof v === 'bigint' ? v : BigInt(Math.round(v)))); return b; };
const u8 = (v) => Buffer.from([v]);
const wstr = (s) => Buffer.from(`${s}\0`, 'utf16le');
const hex = (...parts) => Buffer.concat(parts).toString('hex');

const P = { PERFINFO: 'ce1dbfb4', THREAD: '3d6fa8d1', PAGEFAULT: '3d6fa8d3', DISKIO: '3d6fa8d4', IMAGE: '2cb15d1d', FILEIO: '90cbdc39' };

test('without admin, a real trace says it needs admin', { skip: process.platform !== 'win32' }, async () => {
  const t = startTracer({ flags: FLAGS.full });
  const s = await t.started;
  await t.stop();
  if (s.ok) return; // running as admin: nothing to check here
  assert.equal(s.code, 5);
  assert.match(s.error, /needs DriverDuel to run as admin/);
});

test('what the tracer keeps from kernel events', { skip: process.platform !== 'win32' }, async () => {
  const t = startTracer({ flags: 0 });
  assert.deepEqual(await t.started, { ok: true, idle: true });
  const tick = (ms) => Math.round((ms * t.freq) / 1000);
  const GAME = 4242, OTHER = 777, GT = 100, OT = 200;
  // Kernel drivers (process 0) and threads, as the trace's start lists them.
  t.inject(P.IMAGE, 3, 3, { hex: hex(u64(0xfffff80010000000n), u64(0x200000), u32(0), Buffer.alloc(36), wstr('\\SystemRoot\\System32\\drivers\\nvlddmkm.sys')) });
  t.inject(P.IMAGE, 3, 3, { hex: hex(u64(0xfffff80020000000n), u64(0x100000), u32(0), Buffer.alloc(36), wstr('\\SystemRoot\\System32\\drivers\\Netwtw14.sys')) });
  t.inject(P.IMAGE, 3, 3, { hex: hex(u64(0x7ff600000000n), u64(0x100000), u32(GAME), Buffer.alloc(36), wstr('C:\\Game\\game.exe')) });
  t.inject(P.THREAD, 3, 3, { hex: hex(u32(GAME), u32(GT)) });
  t.inject(P.THREAD, 3, 3, { hex: hex(u32(OTHER), u32(OT)) });
  t.target(GAME);
  // A 2.5 ms DPC in the Wi-Fi driver ending at 1000 ms; a short one (kept out); an ISR in the GPU driver.
  t.inject(P.PERFINFO, 68, 2, { ticks: tick(1000), hex: hex(u64(tick(997.5)), u64(0xfffff80020001234n)) });
  t.inject(P.PERFINFO, 68, 2, { ticks: tick(1001), hex: hex(u64(tick(1000.99)), u64(0xfffff80020001234n)) });
  t.inject(P.PERFINFO, 67, 2, { ticks: tick(1002), hex: hex(u64(tick(1001.9)), u64(0xfffff80010000100n), u8(1), Buffer.alloc(3)) });
  // The game's thread preempted (Ready) by another program's for 4 ms; then waiting (not kept).
  const cs = (next, prev, state) => hex(u32(next), u32(prev), u8(8), u8(8), u8(0), u8(0), u8(0), u8(0), u8(state), u8(0), u32(0), u32(0));
  t.inject(P.THREAD, 36, 2, { ticks: tick(2000), hex: cs(OT, GT, 1) });
  t.inject(P.THREAD, 36, 2, { ticks: tick(2004), hex: cs(GT, OT, 5) });
  t.inject(P.THREAD, 36, 2, { ticks: tick(2010), hex: cs(OT, GT, 5) });
  t.inject(P.THREAD, 36, 2, { ticks: tick(2030), hex: cs(GT, OT, 5) });
  // A 120 ms disk read by the game; a 3 ms one (kept out).
  const disk = (lat, tid) => hex(u32(1), u32(0), u32(65536), u32(0), u64(0), u64(0), u64(0), u64(tick(lat)), u32(tid), u32(0));
  t.inject(P.DISKIO, 10, 3, { ticks: tick(3000), hex: disk(120, GT) });
  t.inject(P.DISKIO, 10, 3, { ticks: tick(3001), hex: disk(3, GT) });
  // The game's hard fault (6 ms), another program's (kept out).
  t.inject(P.PAGEFAULT, 32, 2, { ticks: tick(4000), hex: hex(u64(tick(3994)), u64(0), u64(0), u64(0), u32(GT), u32(4096)) });
  t.inject(P.PAGEFAULT, 32, 2, { ticks: tick(4000), hex: hex(u64(tick(3990)), u64(0), u64(0), u64(0), u32(OT), u32(4096)) });
  // The game opens and writes to NVIDIA's shader cache; and to its own save file (kept out).
  const create = (fo, p) => hex(u64(1), u64(fo), u32(GT), u32(0), u32(0), u32(0), wstr(p));
  t.inject(P.FILEIO, 64, 3, { ticks: tick(5000), tid: GT, hex: create(0xabc, 'C:\\Users\\x\\AppData\\Local\\NVIDIA\\DXCache\\c7f1a2.toc') });
  t.inject(P.FILEIO, 64, 3, { ticks: tick(5001), tid: GT, hex: create(0xdef, 'C:\\Users\\x\\Saved Games\\save1.dat') });
  const write = (fo) => hex(u64(0), u64(1), u64(fo), u64(0), u32(GT), u32(8192), u32(0));
  t.inject(P.FILEIO, 68, 3, { ticks: tick(5100), hex: write(0xabc) });
  t.inject(P.FILEIO, 68, 3, { ticks: tick(5101), hex: write(0xdef) });
  // The cache file closed, its number goes to another file: writing that isn't building shaders.
  t.inject(P.FILEIO, 64, 3, { ticks: tick(5110), tid: GT, hex: create(0xabc, 'C:\\Users\\x\\Saved Games\\save2.dat') });
  t.inject(P.FILEIO, 68, 3, { ticks: tick(5111), hex: write(0xabc) });
  // Events through to 7 s, then a 6 ms silence on the whole PC, then more (a 2 ms one at 7.1 s is left out).
  for (let ms = 5200; ms < 7000; ms += 0.1) t.inject(P.THREAD, 99, 2, { ticks: tick(ms), hex: '00' });
  for (let ms = 7006; ms < 7100; ms += 0.1) t.inject(P.THREAD, 99, 2, { ticks: tick(ms), hex: '00' });
  for (let ms = 7102; ms < 7150; ms += 0.1) t.inject(P.THREAD, 99, 2, { ticks: tick(ms), hex: '00' });

  const d = await t.dump();
  await t.stop();
  const off = d.dpc.length ? d.dpc[0].at - 1000 : 0; // the trace's start, in the app's clock
  const rel = (x) => +(x.at - off).toFixed(1);
  assert.deepEqual(d.dpc.map((x) => [rel(x), x.ms, x.module]), [[1000, 2.5, 'Netwtw14.sys']]);
  assert.deepEqual(d.isr.map((x) => [rel(x), x.ms, x.module]), [[1002, 0.1, 'nvlddmkm.sys']]);
  assert.deepEqual(d.cs.map((x) => [rel(x), x.ms, x.pid]), [[2000, 4, OTHER]]);
  assert.deepEqual(d.disk.map((x) => [rel(x), x.ms, x.pid, x.write]), [[3000, 120, GAME, false]]);
  assert.deepEqual(d.hf.map((x) => [rel(x), x.ms]), [[4000, 6]]);
  assert.deepEqual(d.sc.map((x) => [rel(x), x.kind]), [[5000, 'open'], [5100, 'write']]);
  assert.ok(d.gap.some((g) => Math.abs(rel(g) - 7000) < 0.5 && g.ms >= 5.5 && g.ms <= 6.25) && !d.gap.some((g) => rel(g) > 7050), JSON.stringify(d.gap.map((g) => [rel(g), g.ms])));
  assert.equal(d.stats.drivers, 2);
  assert.ok(d.stats.events > 19400, `every event counted: ${d.stats.events}`);
  assert.equal(d.stats.dropped, 0);
  assert.ok(Math.abs(off - Date.now()) < 120000, 'lined up with the app’s clock');
});

test('a dump in the app’s clock', () => {
  const d = parseDump(['dpc\t10.5\t1.25\tndis.sys', 'gap\t20\t2', 'disk\t30\t55\t\t4096\tw\t0', 'name\t77\tsteam', 'stat\tdropped\t0'], 1000);
  assert.deepEqual(d.dpc, [{ at: 1010.5, ms: 1.25, module: 'ndis.sys' }]);
  assert.deepEqual(d.gap, [{ at: 1020, ms: 2 }]);
  assert.deepEqual(d.disk, [{ at: 1030, ms: 55, pid: null, bytes: 4096, write: true, disk: 0 }]);
  assert.equal(d.names['77'], 'steam');
});

test('a long watch: the tracer holds the last seconds, and keeps the records around each stutter for good', { skip: process.platform !== 'win32' }, async () => {
  const t = startTracer({ flags: 0, holdMs: 1000 });
  assert.deepEqual(await t.started, { ok: true, idle: true });
  const tick = (ms) => Math.round((ms * t.freq) / 1000);
  t.inject(P.IMAGE, 3, 3, { hex: hex(u64(0xfffff80010000000n), u64(0x200000), u32(0), Buffer.alloc(36), wstr('\\SystemRoot\\System32\\drivers\\nvlddmkm.sys')) });
  const dpc = (ms) => t.inject(P.PERFINFO, 68, 2, { ticks: tick(ms), hex: hex(u64(tick(ms - 1)), u64(0xfffff80010000100n)) });
  dpc(1000);
  const first = await t.dump();
  const app = (ms) => first.dpc[0].at - 1000 + ms; // a trace time in the app's clock
  dpc(2000);
  dpc(3000);
  await t.keep(app(2990), app(3010)); // a stutter seen just after it happened
  dpc(4000);
  await t.keep(app(4990), app(5010)); // and one whose records come after
  dpc(5000);
  dpc(6000);
  dpc(9000); // the last second: held, not yet told
  const d = await t.dump();
  await t.stop();
  assert.deepEqual(d.dpc.map((x) => Math.round(x.at - app(0))), [3000, 5000, 9000], 'older records not kept are gone');
  assert.equal(d.stats['kept windows'], 2);
});

test('a long watch: each stutter keeps at most 200 records, those nearest its slow frame, so a busy spot can’t use them all up', { skip: process.platform !== 'win32' }, async () => {
  const t = startTracer({ flags: 0, holdMs: 1000 });
  assert.deepEqual(await t.started, { ok: true, idle: true });
  const tick = (ms) => Math.round((ms * t.freq) / 1000);
  t.inject(P.IMAGE, 3, 3, { hex: hex(u64(0xfffff80010000000n), u64(0x200000), u32(0), Buffer.alloc(36), wstr('\\SystemRoot\\System32\\drivers\\nvlddmkm.sys')) });
  const dpc = (ms) => t.inject(P.PERFINFO, 68, 2, { ticks: tick(ms), hex: hex(u64(tick(ms - 1)), u64(0xfffff80010000100n)) });
  dpc(1000);
  const first = await t.dump();
  const app = (ms) => first.dpc[0].at - 1000 + ms;
  // A loading screen: a record every 2 ms; the slow frame is 2400–2500 ms.
  for (let ms = 2000; ms < 2300; ms += 2) dpc(ms); // before the stutter is seen: held
  await t.keep(app(1999), app(3000), [app(2400), app(2500)]);
  for (let ms = 2300; ms < 3000; ms += 2) dpc(ms); // after: straight into the window
  const open = await t.dump(); // not settled yet: what it would keep so far
  dpc(5000); // the window settles (held for 1 s after it ends)
  const d = await t.dump();
  await t.stop();
  const kept = (x) => x.dpc.map((r) => Math.round(r.at - app(0))).filter((ms) => ms >= 2000 && ms < 3000);
  for (const x of [open, d]) {
    const ms = kept(x);
    assert.equal(ms.length, 200, `200 kept of 500: ${ms.length}, ${ms[0]}–${ms[ms.length - 1]}, trimmed ${x.stats.trimmed}, all ${x.dpc.length}`);
    for (let m = 2400; m <= 2500; m += 2) assert.ok(ms.includes(m), `the slow frame’s own records (${m})`);
    // The other 149, nearest first: about 75 each side, 2 ms apart.
    assert.ok(Math.min(...ms) >= 2250 && Math.max(...ms) <= 2650, `the rest nearest it: ${Math.min(...ms)}–${Math.max(...ms)}`);
    assert.equal(x.stats.trimmed, 300);
  }
});

test('a very stuttery watch: once 200,000 records are kept, each stutter keeps its nearest 40 and none is dropped', { skip: process.platform !== 'win32' }, async () => {
  const t = startTracer({ flags: 0, holdMs: 500 });
  assert.deepEqual(await t.started, { ok: true, idle: true });
  const tick = (ms) => Math.round((ms * t.freq) / 1000);
  t.inject(P.IMAGE, 3, 3, { hex: hex(u64(0xfffff80010000000n), u64(0x200000), u32(0), Buffer.alloc(36), wstr('\\SystemRoot\\System32\\drivers\\nvlddmkm.sys')) });
  t.inject(P.THREAD, 3, 3, { hex: hex(u32(4242), u32(100)) });
  t.target(4242);
  const dpc = (at, ms = 0.1) => t.inject(P.PERFINFO, 68, 2, { ticks: tick(at), hex: hex(u64(tick(at - ms)), u64(0xfffff80010000100n)) });
  dpc(1000);
  const first = await t.dump();
  const app = (ms) => first.dpc[0].at - 1000 + ms;
  // 1,010 stutters, one every 2 s, each with 250 records around it.
  const stutters = 1010;
  for (let i = 1; i <= stutters; i++) {
    const at = i * 2000;
    for (let k = 0; k < 250; k++) dpc(at + k * 2);
    await t.keep(app(at - 1), app(at + 500), [app(at + 200), app(at + 220)]);
  }
  // One more, full of tiny interrupts: what explains it only reaches into it, from before (the
  // game's thread off the CPU for 60 ms) and past its end (a 30 ms interrupt).
  const z = (stutters + 1) * 2000;
  const cs = (next, prev, state) => hex(u32(next), u32(prev), u8(8), u8(8), u8(0), u8(0), u8(0), u8(0), u8(state), u8(0), u32(0), u32(0));
  t.inject(P.THREAD, 36, 2, { ticks: tick(z + 198), hex: cs(200, 100, 1) });
  for (let k = 0; k < 90; k++) dpc(z + 200.5 + k);
  t.inject(P.THREAD, 36, 2, { ticks: tick(z + 258), hex: cs(100, 200, 5) });
  dpc(z + 302, 30);
  await t.keep(app(z - 1), app(z + 500), [app(z + 200), app(z + 300)]);
  dpc(z + 5000); // the last one settles
  const d = await t.dump();
  await t.stop();
  const kept = (i) => d.dpc.map((x) => Math.round(x.at - app(i * 2000))).filter((ms) => ms >= 0 && ms < 500);
  assert.equal(d.stats.dropped, 0);
  assert.equal(kept(1).length, 200);
  const last = kept(stutters);
  assert.equal(last.length, 40);
  for (let m = 200; m <= 220; m += 2) assert.ok(last.includes(m), `the slow frame’s own records (${m})`);
  assert.ok(Math.min(...last) >= 165 && Math.max(...last) <= 255, `the rest nearest it: ${Math.min(...last)}–${Math.max(...last)}`);
  assert.equal(kept(stutters + 1).length + d.cs.length, 40);
  assert.deepEqual(d.cs.map((x) => Math.round(x.ms)), [60], 'the game’s thread off the CPU');
  assert.ok(d.dpc.some((x) => Math.round(x.ms) === 30), 'the long interrupt');
});

test('a long freeze: its longest records are kept, wherever in it they are, and the shader cache’s', { skip: process.platform !== 'win32' }, async () => {
  const t = startTracer({ flags: 0, holdMs: 1000 });
  assert.deepEqual(await t.started, { ok: true, idle: true });
  const tick = (ms) => Math.round((ms * t.freq) / 1000);
  const GAME = 4242, GT = 100;
  t.inject(P.IMAGE, 3, 3, { hex: hex(u64(0xfffff80010000000n), u64(0x200000), u32(0), Buffer.alloc(36), wstr('\\SystemRoot\\System32\\drivers\\nvlddmkm.sys')) });
  t.inject(P.THREAD, 3, 3, { hex: hex(u32(GAME), u32(GT)) });
  t.target(GAME);
  const dpc = (at, ms) => t.inject(P.PERFINFO, 68, 2, { ticks: tick(at), hex: hex(u64(tick(at - ms)), u64(0xfffff80010000100n)) });
  dpc(1000, 1);
  const first = await t.dump();
  const app = (ms) => first.dpc[0].at - 1000 + ms;
  await t.keep(app(1500), app(4000), [app(2000), app(3500)]); // a 1.5 s freeze
  for (let ms = 2000; ms < 3300; ms += 2) dpc(ms, 0.1); // 650 small interrupts first
  const create = hex(u64(1), u64(0xabc), u32(GT), u32(0), u32(0), u32(0), wstr('C:\\Users\\x\\AppData\\Local\\NVIDIA\\DXCache\\c7f1a2.toc'));
  t.inject(P.FILEIO, 64, 3, { ticks: tick(3350), tid: GT, hex: create });
  t.inject(P.DISKIO, 10, 3, { ticks: tick(3400), hex: hex(u32(1), u32(0), u32(65536), u32(0), u64(0), u64(0), u64(0), u64(tick(900)), u32(GT), u32(0)) });
  dpc(3450, 30);
  const d = await t.dump();
  await t.stop();
  assert.deepEqual(d.disk.map((x) => [Math.round(x.at - app(0)), x.ms]), [[3400, 900]], 'the slow read near its end');
  assert.ok(d.dpc.some((x) => x.ms === 30), 'the long interrupt near its end');
  assert.deepEqual(d.sc.map((x) => x.kind), ['open'], 'the shader cache');
  assert.equal(d.stats.trimmed, 453); // 653 records, 200 kept
});

test('two stutters close together: each keeps its own records, though the first one’s time covers the second', { skip: process.platform !== 'win32' }, async () => {
  const t = startTracer({ flags: 0, holdMs: 2000 });
  assert.deepEqual(await t.started, { ok: true, idle: true });
  const tick = (ms) => Math.round((ms * t.freq) / 1000);
  t.inject(P.IMAGE, 3, 3, { hex: hex(u64(0xfffff80010000000n), u64(0x200000), u32(0), Buffer.alloc(36), wstr('\\SystemRoot\\System32\\drivers\\nvlddmkm.sys')) });
  const dpc = (at, ms = 0.1) => t.inject(P.PERFINFO, 68, 2, { ticks: tick(at), hex: hex(u64(tick(at - ms)), u64(0xfffff80010000100n)) });
  dpc(1000);
  const first = await t.dump();
  const app = (ms) => first.dpc[0].at - 1000 + ms;
  // Freezes at 2000–2100 and 2400–2450 ms, a record every ms, and a long interrupt in the second.
  for (let ms = 1500; ms < 2600; ms++) dpc(ms, ms === 2430 ? 20 : 0.1);
  await t.keep(app(1400), app(2600), [app(2000), app(2100)]); // both seen late, the first one first
  await t.keep(app(1400), app(2950), [app(2400), app(2450)]);
  const open = await t.dump(); // not settled yet
  dpc(6000); // both settle
  const d = await t.dump();
  await t.stop();
  for (const x of [open, d]) {
    const got = x.dpc.map((r) => Math.round(r.at - app(0))).filter((ms) => ms >= 1500 && ms < 2600);
    assert.equal(new Set(got).size, got.length, 'no record twice');
    assert.equal(got.filter((ms) => ms >= 2000 && ms <= 2100).length, 101, 'the first one’s own');
    assert.equal(got.filter((ms) => ms >= 2400 && ms <= 2450).length, 51, 'the second one’s own');
    assert.ok(x.dpc.some((r) => r.ms === 20), 'the interrupt that explains the second');
    assert.equal(x.stats.trimmed, 1100 - got.length);
  }
});

test('the heartbeat wakes about every millisecond while a watch is traced, and only when asked', { skip: process.platform !== 'win32' }, async () => {
  assert.equal(!!(FLAGS.light & 0x10), false, 'benchmarks (the light set) go without');
  const t = startTracer({ flags: 0, heartbeat: true });
  await t.started;
  const a = await t.dump();
  await new Promise((r) => setTimeout(r, 1500));
  const b = await t.dump();
  await t.stop();
  const n = b.stats.heartbeats - a.stats.heartbeats;
  assert.ok(n > 500 && n < 2500, `${n} heartbeats in 1.5 s`);
  const q = startTracer({ flags: 0 });
  await q.started;
  const c = await q.dump();
  await q.stop();
  assert.equal(c.stats.heartbeats, undefined);
});
