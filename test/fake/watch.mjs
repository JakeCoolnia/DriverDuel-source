// Watch a game (1.1.0) against a fake game and fake PresentMon: waiting for
// an .exe to start, following it by pid, the game closing, Stop, a game that
// draws nothing, and nothing left running afterwards. Uses the real helper
// (main/foreground.cjs) to find the game by its path. Needs no admin rights.
//
//   node test/fake/watch.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildBin, leftovers } from './harness.mjs';
import { tempDir, removeDir, sweepStale } from '../tmpdir.cjs';
import steady from '../../main/clock.cjs';

const require = createRequire(import.meta.url);
sweepStale();

const bin = buildBin();
const results = [];
let failed = 0;

// Stands in for the deep tracer (a real trace needs admin): told is what it was asked to keep;
// it can't be told anything in its first deafMs. dpc(): driver interrupts it recorded.
const fakeTracer = (told, deafMs = 0, dpc = () => []) => (_opts, since = Date.now()) => ({
  pid: 1, target() {}, started: new Promise((r) => setTimeout(() => r({ ok: true }), 1000)), stop: async () => {},
  keep: async (from, to, core) => { told.push([from, to, ...core]); return Date.now() - since > deafMs; },
  dump: async () => ({ dpc: dpc(), isr: [], cs: [], disk: [], hf: [], sc: [], gap: [], cut: [], stats: { 'events lost': 0, 'buffers lost': 0, dropped: 0 }, names: {} }),
});

function setup(scenario, gameS, startTracer) {
  const dir = tempDir(`watch-${scenario}`);
  const state = path.join(dir, 'state');
  mkdirSync(state, { recursive: true });
  Object.assign(process.env, { FAKE_SCENARIO: scenario, FAKE_STATE: state, FAKE_NODE: process.execPath, FAKE_GAME_S: String(gameS), PATH: `${bin};${process.env.PATH}` });
  const { ResultsDb } = require('../../main/db.cjs');
  const { Watcher } = require('../../main/watch.cjs');
  const db = new ResultsDb(path.join(dir, 'results.db'));
  const w = new Watcher({
    db, tools: () => ({ presentmon: { path: path.join(bin, 'presentmon.exe') } }), refreshHz: () => 60,
    readActivity: async () => [], readEvents: async () => [], detect: async () => ({ version: '617.14', gpuName: 'Fake GPU' }), startTracer,
  });
  const states = [];
  w.on('state', (s) => states.push(s));
  const ended = new Promise((r) => w.once('end', r));
  return { dir, db, w, states, ended };
}

const game = () => spawn(path.join(bin, 'fakegame.exe'), [], { stdio: 'ignore', env: process.env });

async function check(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  } catch (err) {
    failed++;
    results.push(`FAIL ${name}: ${err.stack || err.message}`);
  }
  console.log(results[results.length - 1]);
}

await check('waits for the .exe, watches it, ends when it closes', async () => {
  const told = [];
  const { dir, db, w, states, ended } = setup('watch-game', 26, fakeTracer(told, 0, () => {
    // A driver kept a CPU busy all through the first big one.
    const [, , a, b] = told.find(([, , from, to]) => to - from > 50);
    return [{ at: b, ms: b - a, module: 'Netwtw14.sys' }];
  }));
  const exe = path.join(bin, 'fakegame.exe');
  const s0 = await w.start({ path: exe });
  assert.equal(s0.phase, 'waiting');
  assert.ok(w.busy);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(w.state().phase, 'waiting', 'still waiting: the game isn’t running');
  game();
  const e = await ended;
  assert.equal(e.error, null, e.error);
  assert.equal(e.endedHow, 'closed');
  assert.ok(states.some((s) => s.phase === 'watching' && s.fps > 200), `live FPS shown: ${JSON.stringify(states.map((s) => [s.phase, s.fps, s.elapsedS]))}`);
  const live = Math.max(...states.map((s) => s.stutters || 0));
  assert.ok(live >= 3, `live stutter count ${live}`);
  const [row] = db.listWatches();
  assert.equal(row.name, 'fakegame');
  assert.equal(row.exe, 'fakegame.exe');
  assert.equal(row.driverVersion, '617.14');
  assert.equal(row.endedHow, 'closed');
  assert.equal(row.detectV, 2);
  assert.equal(row.pauses.length, 1, JSON.stringify(row.pauses));
  assert.ok(row.pauses[0].ms > 2400 && row.pauses[0].ms < 2700);
  assert.ok(row.durationS > 18 && row.durationS < 26, `played ${row.durationS} s (pause left out)`);
  assert.ok(row.avgFps > 250 && row.avgFps < 350, `avg ${row.avgFps}`);
  const data = db.watchData(row.id);
  assert.ok(data.frameTimes.length > 4000);
  assert.ok(data.clues && Array.isArray(data.clues.windows || []), 'clues saved');
  // The service's numbers: three big stutters, the pacing stretch.
  const { Service } = require('../../main/service.cjs');
  db.close();
  const svc = new Service({ dataDir: dir, appToolsDir: bin, defaultResolution: { width: 2560, height: 1440, refreshHz: 60 } });
  const [sum] = svc.watchList();
  assert.equal(sum.smooth.stutters, 3, JSON.stringify(sum.smooth));
  const g = svc.watchGraph(row.id);
  assert.equal(g.smooth.slow.length, 3);
  // Each was told to the tracer as it happened: the first has its cause, and the trace can vouch for the others.
  assert.ok(told.length >= 3 && told.every(([from, to, a, b]) => from < a - 900 && to > b + 400 && b > a), JSON.stringify(told));
  assert.equal(data.deep.clear.filter((s) => g.smooth.slow.some((f) => f.t === s)).length, 2, JSON.stringify([data.deep, g.smooth.slow, told]));
  assert.match(data.deep.byAt.find((x) => Math.abs(x.atS - g.smooth.slow[0].t) < 0.002)?.causes[0].cause || '', /Netwtw14/, JSON.stringify([data.deep, g.smooth.slow, told]));
  assert.ok(g.stutters.rows.some((r) => r.label === 'pacing'), `pacing row: ${g.stutters.rows.map((r) => r.label).join(', ')}`);
  assert.equal(g.watch.pauses.length, 1);
  assert.ok(svc.deleteWatch(row.id));
  assert.equal(svc.watchList().length, 0);
  svc.db.close();
  removeDir(dir);
});

await check('frame generation: spotted, and judged by when frames reached the screen', async () => {
  const { dir, db, w, ended } = setup('watch-framegen', 14, fakeTracer([], 7000));
  game();
  await w.start({ path: path.join(bin, 'fakegame.exe') });
  const e = await ended;
  assert.equal(e.error, null, e.error);
  const [row] = db.listWatches();
  assert.equal(row.frameGen, true);
  assert.ok(row.avgFps > 400 && row.avgFps < 480, `avg ${row.avgFps} (generated frames included)`);
  const data = db.watchData(row.id);
  assert.ok(data.frameTimes.filter((v) => v < 1).length === 0, 'screen times, not the 0.2 ms hand-overs');
  const { Service } = require('../../main/service.cjs');
  db.close();
  const svc = new Service({ dataDir: dir, appToolsDir: bin, defaultResolution: { width: 2560, height: 1440, refreshHz: 60 } });
  const [sum] = svc.watchList();
  assert.equal(sum.smooth.stutters, 2, JSON.stringify(sum.smooth));
  // The tracer couldn't be told about the first (5 s), so it only vouches for the second (9 s).
  assert.deepEqual(data.deep.clear.map((s) => Math.round(s)), [9], JSON.stringify([data.deep, sum.smooth]));
  assert.equal(sum.smooth.smallPerMin, 0, JSON.stringify(sum.smooth));
  assert.equal(sum.smooth.pacingPerMin, 0, JSON.stringify(sum.smooth));
  assert.ok(sum.smooth.lostMsPerMin < 1000, `time lost ${sum.smooth.lostMsPerMin} ms/min`);
  svc.db.close();
  removeDir(dir);
});

await check('follows a running game by pid; Stop ends and saves it', async () => {
  const { dir, db, w, ended } = setup('normal', 60);
  const g = game();
  await new Promise((r) => setTimeout(r, 1500));
  await w.start({ pid: g.pid, path: path.join(bin, 'fakegame.exe'), name: 'Fake Game' });
  assert.equal(w.state().phase, 'watching');
  await assert.rejects(w.start({ pid: g.pid }), /already running/);
  await new Promise((r) => setTimeout(r, 6000));
  // Frames are timed by Windows' own counter, not by when they were handed over.
  assert.ok(Math.abs(w.cur.clock.offset() - (steady.now() - Number(process.hrtime.bigint()) / 1e6)) < 1, `frame clock ${w.cur.clock.offset()}`);
  assert.ok(w.stop());
  const e = await ended;
  assert.equal(e.error, null, e.error);
  assert.equal(e.endedHow, 'stopped');
  const [row] = db.listWatches();
  assert.equal(row.name, 'Fake Game');
  assert.equal(row.endedHow, 'stopped');
  assert.ok(row.durationS > 3);
  assert.equal(w.busy, false);
  g.kill();
  await w.shutdown();
  db.close();
  removeDir(dir);
});

await check('Cancel while waiting saves nothing', async () => {
  const { dir, db, w, ended } = setup('normal', 5);
  await w.start({ path: path.join(bin, 'fakegame.exe') });
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(w.stop());
  const e = await ended;
  assert.equal(e.watch, null);
  assert.equal(e.error, null);
  assert.equal(db.listWatches().length, 0);
  assert.equal(w.busy, false);
  await w.shutdown();
  db.close();
  removeDir(dir);
});

await check('a game that draws nothing: an error, nothing saved', async () => {
  const { dir, db, w, ended } = setup('watch-noframes', 5);
  const g = game();
  await new Promise((r) => setTimeout(r, 1000));
  await w.start({ pid: g.pid, path: path.join(bin, 'fakegame.exe'), name: 'Quiet' });
  const e = await ended;
  assert.match(e.error || '', /no frames/);
  assert.equal(db.listWatches().length, 0);
  await w.shutdown();
  db.close();
  removeDir(dir);
});

await check('a new swap chain part-way: the watch says how much was left out', async () => {
  const { dir, db, w, ended } = setup('watch-restart', 16);
  const g = game();
  await w.start({ pid: g.pid, path: path.join(bin, 'fakegame.exe'), name: 'Restarted' });
  const e = await ended;
  assert.equal(e.error, null, e.error);
  const [row] = db.listWatches();
  assert.ok(row.leftOutPct > 15 && row.leftOutPct < 45, `left out ${row.leftOutPct}%`);
  await w.shutdown();
  db.close();
  removeDir(dir);
});

await check('PresentMon can’t start: its own error, not a hint about the game', async () => {
  const { dir, db, w, ended } = setup('no-admin', 5);
  const g = game();
  await w.start({ pid: g.pid, path: path.join(bin, 'fakegame.exe'), name: 'Quiet' });
  const e = await ended;
  assert.match(e.error || '', /PresentMon needs admin rights/);
  await w.shutdown();
  db.close();
  removeDir(dir);
});

await check('a test can’t start while a game is watched, and the other way round', async () => {
  const { dir, db, ended } = setup('normal', 60);
  db.close();
  const { Service } = require('../../main/service.cjs');
  const svc = new Service({ dataDir: dir, appToolsDir: bin, defaultResolution: { width: 2560, height: 1440, refreshHz: 60 } });
  svc.tools = { ...svc.tools, presentmon: { path: path.join(bin, 'presentmon.exe') } };
  const g = game();
  await new Promise((r) => setTimeout(r, 1000));
  await svc.watcher.start({ pid: g.pid, path: path.join(bin, 'fakegame.exe'), name: 'Fake' });
  await assert.rejects(svc.runner.start(['furmark-gl'], {}), /being watched/);
  svc.watcher.stop();
  await new Promise((r) => svc.watcher.once('end', r));
  svc.runner.active = true;
  await assert.rejects(svc.watcher.start({ pid: g.pid }), /test is running/);
  svc.runner.active = false;
  g.kill();
  await svc.watcher.shutdown();
  svc.db.close();
  void ended;
  removeDir(dir);
});

await new Promise((r) => setTimeout(r, 1500));
const left = leftovers(bin);
if (left.length) { failed++; console.log(`FAIL left running: ${left.map((l) => l.cmd).join(' | ')}`); }
console.log(`\n${results.length - failed + (left.length ? 1 : 0)}/${results.length} passed${left.length ? ', but processes were left running' : ''}`);
process.exit(failed ? 1 : 0);
