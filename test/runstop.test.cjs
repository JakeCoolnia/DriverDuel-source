'use strict';
// Starting, stopping and crashes (1.1.0's review): Stop at awkward moments, a
// results file that can't be written, a crash during a benchmark, and the
// driver folder's checks. No program is really started.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

// Every program the app would start: a stand-in that closes at once.
cp.spawn = () => {
  const c = new EventEmitter();
  Object.assign(c, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write() {}, end() {}, on() {} }, kill() {}, pid: undefined });
  c.stdout.setEncoding = c.stderr.setEncoding = () => {};
  setImmediate(() => { c.emit('exit', 0); c.emit('close', 0); });
  return c;
};
const proc = require('../main/proc.cjs');
const asked = []; // the paths in each signature check
let hold = null; // when set, the next check waits for it
proc.powershell = async (script) => {
  const paths = [...script.split('foreach')[1].split('{')[0].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  asked.push(paths);
  const h = hold;
  hold = null;
  await h;
  return { code: 0, stderr: '', stdout: JSON.stringify(paths.map((p) => ({ Path: p, Status: 'Valid', Signer: 'CN=NVIDIA Corporation, O=NVIDIA', ProductVersion: null }))) };
};
proc.run = async () => ({ code: 0, stdout: '', stderr: '' });
const driver = require('../main/driver.cjs');
const { scanFolder, classify } = driver;
let onDetect = () => {};
driver.detectDriver = async () => { onDetect(); return { version: '617.14', gpuName: 'RTX' }; };
const { Runner } = require('../main/runner.cjs');
const { Service } = require('../main/service.cjs');
const { ResultsDb } = require('../main/db.cjs');
const { FrameLog } = require('../shared/framelog.cjs');
const { tempDir } = require('./tmpdir.cjs');

const monitor = () => ({ timeline: [], busy: [], stopped: 0, focus() {}, front: async () => 'already', idle: async () => null, gpuSnapshot: async () => null, watchCpu() {}, skipPid() {}, stop() { this.stopped++; } });
function runner(db) {
  const tool = (p) => ({ path: p });
  const r = new Runner({ db, tools: { presentmon: tool('C:\\x\\pm.exe'), furmark: tool('C:\\x\\furmark.exe') } });
  r.mon = monitor();
  r.startMonitor = () => r.mon;
  r.readEvents = async () => [];
  r.readActivity = async () => [];
  r.ends = [];
  r.on('progress', (p) => { if (p.phase === 'end') r.ends.push(p); });
  onDetect = () => {};
  return r;
}
const openDb = () => new ResultsDb(path.join(tempDir('runstop'), 'results.db'));
const ONE = { warmupDurationS: 0, runDurationS: 10, minRuns: 1, maxRuns: 1, cooldownS: 0 };

test('live FPS: a second counts only once all its frames are in', () => {
  const f = new FrameLog();
  // 100 FPS, handed over a second at a time, about a second late.
  for (let s = 0; s < 5; s++) {
    for (let i = 0; i < 100; i++) f.push(s * 1000 + i * 10, 10, 'main');
    const live = f.liveStats(0, (s + 2) * 1000 - 100);
    if (live && live.min !== null) assert.equal(live.min, 100, `second ${s}: lowest ${live.min}`);
  }
  assert.equal(f.liveStats(0, 6000).min, 100);
});

test('Stop during the driver check before a run: the benchmark never opens', async () => {
  const db = openDb();
  const r = runner(db);
  let opened = 0;
  r.driveProgram = async () => { opened++; throw new Error('opened'); };
  let n = 0;
  onDetect = () => { if (++n === 2) r.cancel(); }; // 1: the test's start, 2: before the run
  const res = await r.start(['furmark-gl'], ONE);
  assert.equal(res.status, 'cancelled');
  assert.equal(opened, 0);
  db.close();
});

test('Stop during a run ends its deep trace', async () => {
  const db = openDb();
  const r = runner(db);
  let stopped = 0;
  r.driveProgram = async (_b, ctx) => { ctx.tracer = { stop: async () => { stopped++; } }; r.cancel(); return { exitCode: 0 }; };
  const res = await r.start(['furmark-gl'], ONE);
  assert.equal(res.status, 'cancelled');
  assert.equal(stopped, 1);
  db.close();
});

test('a results file that can’t be written never leaves the app “running”', async () => {
  const db = openDb();
  const r = runner(db);
  r.driveProgram = async () => { r.cancel(); return { exitCode: 0 }; };
  const real = db.startSession;
  db.startSession = () => { throw new Error('database is locked'); };
  await assert.rejects(r.start(['furmark-gl'], ONE), /database is locked/);
  assert.equal(r.active, false);
  assert.equal(r.mon.stopped, 1, 'its helper is closed');
  db.startSession = real;
  db.endSession = () => { throw new Error('disk full'); };
  await r.start(['furmark-gl'], ONE);
  assert.equal(r.active, false);
  assert.equal(r.ends.length, 1, 'the window is told it ended');
  db.close();
});

const crashAt = (at, kind = 'unexpected-restart', severity = 'fail') => ({ at, kind, severity, source: 'Kernel-Power', eventId: 41, message: 'x' });
function service() {
  const dir = tempDir('runstop-svc');
  return new Service({ dataDir: dir, appToolsDir: dir, defaultResolution: { width: 2560, height: 1440, refreshHz: 240 } });
}

test('a PC crash during a benchmark counts against its driver; an app that just closed doesn’t', async () => {
  const svc = service();
  const id = svc.db.startSession('617.14', 'RTX');
  svc.db.addLog(id, Date.now(), 'FurMark: run 1');
  let events = [crashAt(Date.now()), crashAt(Date.now(), 'whea-corrected', 'warn')];
  svc.readEvents = async () => events;
  assert.deepEqual((await svc.recoverUnfinished()).map((x) => [x.driverVersion, x.crashed]), [['617.14', true]]);
  assert.deepEqual(svc.db.listStabilityEvents('617.14').map((e) => [e.kind, e.sessionId]), [['unexpected-restart', id]], 'only the crash itself');
  assert.equal(svc.stabilityMap().get('617.14'), 'fail');
  svc.db.startSession('621.24', 'RTX');
  events = [];
  assert.deepEqual(await svc.recoverUnfinished(), []);
  assert.equal(svc.db.listSessions().at(-1).status, 'interrupted');
  assert.deepEqual(await svc.recoverUnfinished(), [], 'nothing left for the next start');
  svc.db.close();
});

test('a PC crash isn’t forgotten when the app closes, or the Event Log can’t be read, before it’s found', async () => {
  const svc = service();
  svc.db.startSession('617.14', 'RTX');
  let asked = null;
  const reading = new Promise((r) => { asked = r; });
  svc.readEvents = () => { asked(); return new Promise(() => {}); }; // closed while reading
  svc.recoverUnfinished();
  await reading;
  svc.readEvents = async () => { throw new Error('unreadable'); };
  assert.deepEqual(await svc.recoverUnfinished(), []);
  svc.readEvents = async () => [crashAt(Date.now())];
  assert.deepEqual((await svc.recoverUnfinished()).map((x) => x.driverVersion), ['617.14']);
  assert.equal(svc.stabilityMap().get('617.14'), 'fail');
  assert.equal(svc.db.listSessions()[0].status, 'interrupted');
  svc.db.close();
});

test('choosing another driver folder while the first is being checked: the new one’s drivers are listed', async () => {
  const svc = service();
  const [a, b] = ['617.14', '621.24'].map((v) => {
    const dir = tempDir('runstop-two');
    fs.writeFileSync(path.join(dir, `${v}-desktop.exe`), 'x');
    return dir;
  });
  let release = null;
  hold = new Promise((r) => { release = r; });
  svc.updateSettings({ driverFolder: a });
  const first = svc.scanDrivers();
  while (hold) await new Promise((r) => setImmediate(r)); // until its check has begun
  svc.updateSettings({ driverFolder: b });
  assert.equal((await svc.scanDrivers()).folder, b);
  release();
  assert.equal((await first).folder, b);
  assert.deepEqual(svc.folderVersions(), ['621.24']);
  svc.db.close();
});

test('closing the app mid stress test ends the leg, so a later power cut isn’t the driver’s', async () => {
  const svc = service();
  const id = svc.db.startSession('617.14', 'RTX');
  svc.db.startStabilityLeg({ sessionId: id, driverVersion: '617.14', benchKey: 'furmark-gl@2560x1440', benchName: 'FurMark', preset: 'quick', plannedS: 600, startedAt: Date.now() });
  svc.closeOpenTests();
  svc.readEvents = async () => [crashAt(Date.now())];
  assert.deepEqual(await svc.recoverUnfinished(), []);
  const [leg] = svc.db.listStabilityLegs('617.14');
  assert.deepEqual([leg.result, leg.note], ['cancelled', 'The app was closed']);
  assert.notEqual(svc.stabilityMap().get('617.14'), 'fail');
  svc.db.close();
});

test('who signed a file, in one word', () => {
  assert.equal(classify('Valid', 'CN=NVIDIA Corporation'), 'nvidia');
  assert.equal(classify('Valid', 'CN=Microsoft Windows Hardware Compatibility Publisher'), 'whql');
  assert.equal(classify('Valid', 'CN=Someone'), 'other');
  assert.equal(classify('Valid', null), 'other');
  assert.equal(classify('NotSigned', null), 'unsigned');
  assert.equal(classify('HashMismatch', 'CN=NVIDIA Corporation'), 'broken');
  assert.equal(classify('UnknownError', null), 'unknown');
});

test('driver folder: a big one is checked in batches, and files are checked again once 7-Zip is there', async () => {
  const dir = tempDir('runstop-folder');
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(dir, `tool${i}.exe`), 'x');
  fs.writeFileSync(path.join(dir, '617.14-desktop-win11.exe'), 'x');
  const db = openDb();
  asked.length = 0;
  const scan = (sevenZip, isBusy) => new Promise((resolve) => {
    let res = null;
    scanFolder(dir, db, sevenZip, (e) => setImmediate(() => resolve({ ...res, sig: { ...e } })), isBusy).then((r) => { res = r; });
  });
  const first = await scan(null);
  assert.deepEqual(asked.map((a) => a.length), [50, 50, 21]);
  assert.deepEqual(first.drivers.map((d) => [d.version, d.fileSig]), [['617.14', 'nvidia']]);
  assert.equal(first.skipped, 120);
  assert.deepEqual([first.sig.driverSig, first.sig.driverSigner], ['not-checked', '7-Zip not found']);
  // 7-Zip installed since: looked at again, but only once the test has ended.
  let busy = true;
  const alive = setInterval(() => {}, 100);
  setTimeout(() => { busy = false; }, 500);
  const t0 = Date.now();
  const again = await scan('C:\\x\\7z.exe', () => busy);
  clearInterval(alive);
  assert.notEqual(again.sig.driverSigner, '7-Zip not found');
  assert.ok(Date.now() - t0 >= 4000, 'waited while busy');
  assert.equal(asked.length, 3, 'the files themselves aren’t checked twice');
  db.close();
});

test('two counted runs that match need no third: FurMark and Heaven only, not a retest or a longer set', async () => {
  const db = openDb();
  const r = runner(db);
  let results = [];
  r.runOnce = async (_b, base) => ({ ...base, valid: true, ...results.shift() });
  const run = async (id, list, settings = {}, item = undefined) => {
    results = list.map(([avgFps, p1Low, p01Low]) => ({ avgFps, p1Low, p01Low }));
    const had = results.length;
    const { getBenchmark } = require('../main/benchmarks.cjs');
    r.cooldown = r.leftAlone = async () => {};
    await r.runBenchmark(getBenchmark(id), 1, { version: '617.14' }, { width: 2560, height: 1440, warmupDurationS: 0, runDurationS: 10, minRuns: 3, maxRuns: 5, noisyPct: 3, cooldownS: 0, ...settings }, item);
    return had - results.length;
  };
  const same = [[100, 80, 60], [100.5, 80.4, 61], [100, 80, 60], [100, 80, 60], [100, 80, 60], [100, 80, 60], [100, 80, 60]];
  assert.equal(await run('furmark-gl', same), 2);
  assert.equal(await run('heaven', same), 2);
  assert.equal(await run('superposition', same), 3);
  assert.equal(await run('furmark-gl', same, { minRuns: 5 }), 5, 'more counted runs asked for');
  assert.equal(await run('furmark-gl', same, {}, { width: 2560, height: 1440, set: undefined }), 3, 'a retest');
  const off = (k, by) => same.map((x, i) => x.map((v, j) => (i === 1 && j === k ? v * by : v)));
  assert.equal(await run('furmark-gl', off(0, 1.012)), 3, 'average 1.7% apart');
  assert.equal(await run('furmark-gl', off(1, 1.012)), 3, '1% low 1.7% apart');
  assert.equal(await run('furmark-gl', off(2, 1.03)), 3, '0.1% low 4.7% apart');
  db.close();
});
