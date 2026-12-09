// Ready check: Start test first samples GPU use for 3 s. A program using the
// GPU (here a fake Brave playing video) is listed with Check again, Start
// anyway and Cancel; with nothing using the GPU the test starts at once.
// Runs against the fake tools, so no real benchmark starts.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { launch, until, checker, wait } from './cdp.mjs';
import { buildBin, fakeDataDir, fakeEnv } from '../fake/harness.mjs';

const { ResultsDb } = createRequire(import.meta.url)('../../main/db.cjs');

export async function open(bin, name, schedule, port) {
  const data = fakeDataDir(bin, name);
  const db = new ResultsDb(path.join(data, 'results.db'));
  db.setSetting('selectedBenchmarks', ['furmark-gl']);
  db.setSetting('runDurationS', 60);
  db.setSetting('warmupDurationS', 0);
  db.setSetting('stabilityPreset', 'off');
  db.close();
  writeFileSync(path.join(data, 'foreground.json'), JSON.stringify(schedule));
  const app = await launch(data, { port, args: ['--fake-foreground', path.join(data, 'foreground.json'), '--pretend-admin'], env: fakeEnv(bin, data, 'normal') });
  await until(app.page, "return document.querySelector('[data-page=\"test\"]')", 20000, 'the window');
  await app.page.eval("document.querySelector('[data-page=\"test\"]').click(); return true;");
  await until(app.page, "const b = document.querySelector('#start-test'); return b && !b.disabled", 20000, 'Start test');
  return { app, data };
}

export async function ready() {
  const bin = buildBin();
  const c = checker('ready');
  const text = (page, sel) => page.eval(`const e = document.querySelector(${JSON.stringify(sel)}); return e ? e.textContent : null;`);
  const click = (page, sel) => page.eval(`document.querySelector(${JSON.stringify(sel)}).click(); return true;`);
  const recording = "return /Recording/i.test(document.querySelector('#live')?.textContent || '')";
  const dirs = [];
  try {
    // Brave uses 600 ms of video decoding in the 3 s check: about 20% of the GPU.
    const busy = await open(bin, 'ready-busy', [{ gpu: 0, label: 'Brave Browser', proc: 'brave', engine: 'videodecode', ms: 600 }], 9351);
    dirs.push(busy.data);
    const { page } = busy.app;
    try {
      await c.check('Start test checks the PC first', async () => {
        await click(page, '#start-test');
        await until(page, "return document.querySelector('#start-test')?.textContent === 'Checking the PC…'", 3000, 'the checking label');
        assert.equal(await page.eval("return document.querySelector('#start-test').disabled"), true);
      });
      await c.check('a program using the GPU is listed, and the test waits', async () => {
        await until(page, "return document.querySelector('#ready-busy')", 15000, 'the GPU-use banner');
        const t = await text(page, '#ready-busy');
        assert.match(t, /Brave Browser \(video playback, 2\d% of the GPU\) is using the GPU right now/);
        assert.match(t, /Close it, then check again/);
        assert.equal(await page.eval("return document.querySelector('#start-test').disabled"), true);
        await wait(1500);
        assert.equal(await page.eval(recording), false);
      });
      await c.check('Cancel hides it and doesn’t start', async () => {
        await click(page, '#ready-cancel');
        assert.equal(await page.eval("return !!document.querySelector('#ready-busy')"), false);
        assert.equal(await page.eval("return document.querySelector('#start-test').disabled"), false);
      });
      await c.check('Check again checks again', async () => {
        await click(page, '#start-test');
        await until(page, "return document.querySelector('#ready-busy')", 15000, 'the banner');
        await click(page, '#ready-again');
        await until(page, "return document.querySelector('#start-test')?.textContent === 'Checking the PC…'", 3000, 'checking again');
        await until(page, "return document.querySelector('#ready-busy')", 15000, 'the banner again');
      });
      await c.check('Start anyway starts the test', async () => {
        await click(page, '#ready-anyway');
        await until(page, recording, 30000, 'the run to start recording');
        assert.equal(await page.eval("return !!document.querySelector('#ready-busy')"), false);
        await page.eval('window.gdt.cancelTest(); return true;');
        await until(page, "return !!document.querySelector('#start-test')", 20000, 'the test to stop');
      });
      await c.check('no errors in the window', () => assert.deepEqual(busy.app.errors, []));
    } finally {
      await busy.app.close();
    }

    const quiet = await open(bin, 'ready-quiet', [], 9353);
    dirs.push(quiet.data);
    try {
      await c.check('with nothing using the GPU, Start test starts after the check', async () => {
        const t0 = Date.now();
        await click(quiet.app.page, '#start-test');
        await until(quiet.app.page, recording, 30000, 'the run to start recording');
        assert.equal(await quiet.app.page.eval("return !!document.querySelector('#ready-busy')"), false);
        assert.ok(Date.now() - t0 >= 3000, 'the 3 s check ran');
        await quiet.app.page.eval('window.gdt.cancelTest(); return true;');
        await wait(3000);
      });
      await c.check('no errors in the window', () => assert.deepEqual(quiet.app.errors, []));
    } finally {
      await quiet.app.close();
    }
  } finally {
    await wait(1000);
    for (const d of [...dirs, bin]) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* in use */ }
    }
  }
  return c.done();
}
