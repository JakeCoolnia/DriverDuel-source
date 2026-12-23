// Stress while a test runs (fake tools, so no real benchmark starts): Start and
// Stop spammed, pages switched hundreds of times mid-run, and the window
// reloaded during a test. Afterwards nothing is left running, no test is stuck
// "running", and a full test still finishes and counts.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { launch, until, checker, wait } from './cdp.mjs';
import { buildBin, fakeDataDir, fakeEnv, leftovers } from '../fake/harness.mjs';
import { removeDir } from '../tmpdir.cjs';

const { ResultsDb } = createRequire(import.meta.url)('../../main/db.cjs');

const running = "return !!document.querySelector('#stop-test')";
const idle = "const b = document.querySelector('#start-test'); return !!b && !b.disabled && b.textContent.includes('Start test')";
const recording = "return /Recording/i.test(document.querySelector('#live')?.textContent || '')";

export async function teststress() {
  const bin = buildBin();
  const c = checker('teststress');
  const data = fakeDataDir(bin, 'teststress');
  const db = new ResultsDb(path.join(data, 'results.db'));
  db.setSetting('selectedBenchmarks', ['furmark-gl']);
  db.setSetting('runDurationS', 10);
  db.setSetting('warmupDurationS', 0);
  db.setSetting('minRuns', 1);
  db.setSetting('stabilityPreset', 'off');
  db.close();
  // Nothing else using the GPU (a file instead of the real reading, so a video
  // playing on this PC doesn't hold the ready check).
  writeFileSync(path.join(data, 'foreground.json'), '[]');
  const app = await launch(data, { port: 9359, args: ['--fake-foreground', path.join(data, 'foreground.json'), '--pretend-admin'], env: fakeEnv(bin, data, 'normal') });
  const { page } = app;
  const click = (sel) => page.eval(`const e = document.querySelector(${JSON.stringify(sel)}); if (e) e.click(); return !!e;`);
  try {
    await until(page, "return document.querySelector('[data-page=\"test\"]')", 20000, 'the window');
    await click('[data-page="test"]');
    await until(page, idle, 20000, 'Start test');

    await c.check('Start and Stop clicked 15 times in a row: ends stopped, nothing left running', async () => {
      for (let i = 0; i < 15; i++) {
        await click('#start-test');
        await wait(120 + (i % 4) * 150);
        await click('#stop-test');
        await page.eval('window.gdt.cancelTest(); return true;');
      }
      // A Start clicked last may still be in its 3 s ready check (no Stop yet):
      // let it start, then stop it.
      await wait(5000);
      await click('#stop-test');
      await page.eval('window.gdt.cancelTest(); return true;');
      await until(page, idle, 30000, 'the test to stop');
      await wait(3000);
      assert.equal(await page.eval(running), false);
      assert.deepEqual(leftovers(bin).filter((p) => !/nvidia-smi/.test(p.cmd)).map((p) => p.cmd), []);
    });

    await c.check('no test is left marked as running', async () => {
      const r = new ResultsDb(path.join(data, 'results.db'));
      const stuck = r.db.prepare("SELECT id, status FROM sessions WHERE status = 'running'").all();
      r.close();
      assert.deepEqual(stuck, []);
    });

    await c.check('300 page switches while a test records, then the live view is still right', async () => {
      await click('#start-test');
      await until(page, recording, 30000, 'recording');
      await page.eval(`const pages = ['leaderboard', 'test', 'drivers', 'settings', 'stutters', 'intro'];
        for (let i = 0; i < 300; i++) document.querySelector('.nav[data-page="' + pages[i % pages.length] + '"]').click(); return true;`);
      await click('[data-page="test"]');
      assert.equal(await page.eval("return document.querySelectorAll('.page.active').length"), 1);
      await until(page, recording, 5000, 'recording still shown');
    });

    await c.check('the window reloaded mid-test picks the running test back up', async () => {
      await page.eval('location.reload(); return true;');
      await wait(1500);
      await until(page, "return document.querySelector('[data-page=\"test\"]')", 20000, 'the window again');
      await click('[data-page="test"]');
      await until(page, running, 10000, 'Stop shown for the running test');
    });

    await c.check('that test still finishes and its run counts', async () => {
      await until(page, idle, 90000, 'the test to finish');
      const r = new ResultsDb(path.join(data, 'results.db'));
      const last = r.db.prepare('SELECT status FROM sessions ORDER BY id DESC LIMIT 1').get();
      const runs = r.db.prepare('SELECT valid, error FROM runs WHERE session_id = (SELECT MAX(id) FROM sessions)').all();
      r.close();
      assert.equal(last.status, 'done');
      assert.ok(runs.some((x) => x.valid), runs.map((x) => x.error).join(' / '));
    });

    await c.check('no errors in the window', () => assert.deepEqual(app.errors.filter((e) => !/reload|Inspected target navigated/i.test(e)), []));
  } finally {
    await app.close();
    await wait(1000);
    for (const d of [data, bin]) {
      removeDir(d);
    }
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  process.exit(await teststress() ? 1 : 0);
}
