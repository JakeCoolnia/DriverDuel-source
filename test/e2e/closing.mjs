// Starting and closing at awkward moments (fake tools, so no real benchmark
// starts): a test refused because a game is being watched, the window closed
// in the middle of a test and of a watch, and a damaged results file.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { electronPath, launch, root, until, checker, wait } from './cdp.mjs';
import { buildBin, fakeDataDir, fakeEnv, leftovers } from '../fake/harness.mjs';
import { removeDir, tempDir } from '../tmpdir.cjs';

const { ResultsDb } = createRequire(import.meta.url)('../../main/db.cjs');

const idle = "const b = document.querySelector('#start-test'); return !!b && !b.disabled && b.textContent.includes('Start test')";
const recording = "return /Recording/i.test(document.querySelector('#live')?.textContent || '')";

export async function closing() {
  const bin = buildBin();
  const c = checker('closing');
  const dirs = [bin];
  const open = async (name, scenario, env = {}, settings = {}) => {
    const data = fakeDataDir(bin, name);
    dirs.push(data);
    const db = new ResultsDb(path.join(data, 'results.db'));
    db.setSetting('selectedBenchmarks', ['furmark-gl']);
    db.setSetting('runDurationS', 30);
    db.setSetting('warmupDurationS', 0);
    db.setSetting('minRuns', 1);
    db.setSetting('stabilityPreset', 'off');
    for (const [k, v] of Object.entries(settings)) db.setSetting(k, v);
    db.close();
    writeFileSync(path.join(data, 'foreground.json'), '[]');
    const app = await launch(data, { port: 9383, args: ['--fake-foreground', path.join(data, 'foreground.json'), '--pretend-admin'], env: { ...fakeEnv(bin, data, scenario), ...env } });
    app.env = { ...process.env, ...fakeEnv(bin, data, scenario), ...env };
    app.click = (sel) => app.page.eval(`const e = document.querySelector(${JSON.stringify(sel)}); if (e) e.click(); return !!e;`);
    await until(app.page, "return document.querySelector('[data-page=\"test\"]')", 20000, 'the window');
    await app.click('[data-page="test"]');
    await until(app.page, idle, 20000, 'Start test');
    return { app, data };
  };
  // Closes the window as a person does; resolves with the seconds until the app is gone.
  const closeWindow = async (app) => {
    const t0 = Date.now();
    const gone = new Promise((r) => { app.proc.once('exit', () => r(true)); setTimeout(() => r(false), 25000); });
    app.page.send('Page.close').catch(() => {});
    const ok = await gone;
    if (!ok) await app.close();
    assert.ok(ok, 'the app never closed');
    return (Date.now() - t0) / 1000;
  };
  const tools = () => leftovers(bin).map((p) => p.cmd);
  const read = (data, fn) => { const db = new ResultsDb(path.join(data, 'results.db')); try { return fn(db); } finally { db.close(); } };

  let game = null;
  try {
    const { app, data } = await open('closing', 'normal');
    await c.check('Start while a game is being watched: says why, and Start test comes back', async () => {
      await app.page.eval(`await window.gdt.watchStart({ path: ${JSON.stringify(path.join(bin, 'fakegame.exe'))} }); return true;`);
      await app.click('#start-test');
      await until(app.page, "return /being watched/.test(document.querySelector('#page-test').textContent)", 20000, 'the reason');
      await until(app.page, idle, 5000, 'Start test again');
      await app.page.eval('await window.gdt.watchStop(); return true;');
      await until(app.page, "return (await window.gdt.watchState()).phase === 'idle'", 5000, 'the watch to stop');
    });
    await c.check('closing the window mid-test: the test is saved as stopped and nothing is left running', async () => {
      await app.click('#start-test');
      await until(app.page, recording, 30000, 'recording');
      const s = await closeWindow(app);
      assert.ok(s < 15, `took ${s} s to close`);
      assert.deepEqual(tools(), []);
      assert.deepEqual(read(data, (db) => db.listSessions().map((x) => x.status)), ['cancelled']);
      const log = read(data, (db) => db.lastSessionLog().lines.map((l) => l.message));
      assert.ok(log.includes('Stopped by you'), log.join(' / '));
      assert.ok(!log.some((m) => /short of the set length/.test(m)), log.join(' / '));
    });
    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));

    const w = await open('closing-watch', 'watch-game', { FAKE_GAME_S: '60' });
    await c.check('closing the window mid-watch: the watch is saved and nothing is left running', async () => {
      const exe = path.join(bin, 'fakegame.exe');
      game = spawn(exe, [], { stdio: 'ignore', env: { ...fakeEnv(bin, w.data, 'watch-game'), FAKE_GAME_S: '60' } });
      await wait(1000);
      await w.app.page.eval(`await window.gdt.watchStart({ pid: ${game.pid}, path: ${JSON.stringify(exe)}, name: 'Fake Game' }); return true;`);
      await wait(8000);
      await closeWindow(w.app);
      const [saved, ...rest] = read(w.data, (db) => db.listWatches());
      assert.equal(rest.length, 0);
      assert.equal(saved?.name, 'Fake Game');
      assert.ok(saved.durationS > 3, `${saved.durationS} s saved`);
      assert.deepEqual(tools().filter((t) => !/fakegame/.test(t)), []);
    });

    await c.check('opened again while a test is still being saved: it opens again after closing', async () => {
      const again = await open('closing-again', 'normal', {}, { selectedBenchmarks: [], stabilityPreset: 'quick' });
      await again.app.click('#start-test');
      await until(again.app.page, "return /Stress 1.*FPS/.test(document.querySelector('#run-status')?.textContent || '')", 40000, 'the stress test');
      const gone = new Promise((r) => { again.app.proc.once('exit', () => r(true)); setTimeout(() => r(false), 25000); });
      again.app.page.send('Page.close').catch(() => {});
      await wait(300);
      const second = spawn(electronPath, again.app.proc.spawnargs.slice(1), { cwd: root, stdio: 'ignore', env: again.app.env });
      const handed = await new Promise((r) => { second.once('exit', () => r(true)); setTimeout(() => r(false), 15000); });
      if (!handed) second.kill();
      assert.ok(handed, 'the second one never handed over');
      assert.equal(again.app.proc.exitCode, null, 'the first one was still closing');
      assert.ok(await gone, 'the first one never closed');
      let page = null;
      for (let i = 0; i < 60 && !page; i++) {
        await wait(250);
        try { page = (await (await fetch('http://127.0.0.1:9383/json')).json()).find((t) => t.type === 'page'); } catch { /* starting */ }
      }
      assert.ok(page, 'no window opened');
      await fetch(`http://127.0.0.1:9383/json/close/${page.id}`);
      await wait(1500);
    });

    await c.check('a damaged results file: the app says which file and closes, instead of running with no window', async () => {
      const dir = tempDir('closing-damaged');
      dirs.push(dir);
      const file = path.join(dir, 'results.db');
      writeFileSync(file, 'this is not a database, '.repeat(400));
      const p = spawn(electronPath, ['.', '--data-dir', dir, '--smoke-test', path.join(dir, 'smoke.json')], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      const code = await new Promise((r) => { p.once('exit', r); setTimeout(() => r('still running'), 20000); });
      if (code === 'still running') p.kill();
      assert.equal(code, 1);
      assert.ok(err.includes(file), err);
      assert.match(err, /not a database/);
    });
  } finally {
    if (game) game.kill();
    await wait(1500);
    for (const d of dirs.reverse()) removeDir(d);
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) process.exitCode = (await closing()) ? 1 : 0;
