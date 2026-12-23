// The pages keep up with what changes (1.1.0's review): typed Settings, each
// page's scroll position, the baseline, a driver installed while the app is
// open, and tests with no counted runs. Demo data, with a fake nvidia-smi that
// says another driver is installed after its third answer.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { launch, until, checker, wait } from './cdp.mjs';
import { buildBin, fakeEnv } from '../fake/harness.mjs';
import { removeDir, tempDir } from '../tmpdir.cjs';

const req = createRequire(import.meta.url);
const { seed } = req('../tools/seed.cjs');
const { ResultsDb } = req('../../main/db.cjs');

export async function pages() {
  const c = checker('pages');
  const bin = buildBin();
  const data = tempDir('pages');
  const { versions } = seed(data, { drift: false });
  const folder = path.join(data, 'drivers');
  mkdirSync(folder);
  for (const v of ['621.35', ...versions]) writeFileSync(path.join(folder, `${v}-desktop.exe`), 'x');
  const db = new ResultsDb(path.join(data, 'results.db'));
  db.setSetting('driverFolder', folder);
  // 621.35: a stability test and one the app closed in the middle of, both with a log, and no runs.
  for (const [status, line] of [['done', 'Stress 1/2: passed'], ['interrupted', 'Warming up']]) {
    const id = db.startSession('621.35', 'GPU');
    db.addLog(id, Date.now(), line);
    if (status === 'done') {
      const leg = db.startStabilityLeg({ sessionId: id, driverVersion: '621.35', benchKey: 'k', benchName: 'FurMark', preset: 'quick', plannedS: 300, startedAt: Date.now() });
      db.endStabilityLeg(leg, { endedAt: Date.now(), ranS: 299.7, result: 'pass' });
    }
    db.endSession(id, status);
  }
  // 14 capped runs, more than the 12 listed at first.
  const capped = db.startSession(versions[1], 'GPU');
  for (let i = 1; i <= 14; i++) db.insertRun({ sessionId: capped, driverVersion: versions[1], benchKey: 'cap', benchName: 'Capped bench', runIndex: i, isWarmup: false, valid: true, capped: true, startedAt: 1000 + i, avgFps: 240, p1Low: 230, p01Low: 220 });
  db.endSession(capped, 'done');
  db.close();
  const app = await launch(data, { port: 9387, env: fakeEnv(bin, data, 'driver-change') });
  const { page } = app;
  const ev = (code) => page.eval(code);
  const go = (p) => ev(`document.querySelector('.nav[data-page="${p}"]').click(); return true;`);
  const text = (sel) => ev(`return document.querySelector(${JSON.stringify(sel)})?.textContent.replace(/\\s+/g, ' ') ?? ''`);
  try {
    await until(page, "return document.querySelectorAll('#page-drivers tbody tr').length > 3", 40000, 'the driver folder');

    await c.check('a driver installed while the app is open shows on coming back to it', async () => {
      assert.match(await text('#driver-pill'), /617\.14/);
      await until(page, "window.dispatchEvent(new Event('focus')); return document.querySelector('#driver-pill').textContent.includes('621.24')", 10000, 'the new driver');
      await until(page, "return document.querySelector('#page-test .big-version').textContent === '621.24'", 5000, 'Run test');
    });

    await c.check('a screen changed while the app is open shows on coming back to it', async () => {
      await ev("await window.gdt.updateSettings({ width: 1600, height: 900 }); return true;");
      await until(page, "window.dispatchEvent(new Event('focus')); return /1600 × 900/.test(document.querySelector('#page-test').textContent) && document.querySelector('#s-width').value === '1600'", 10000, 'the new size');
    });

    await c.check('Settings: unsaved numbers stay when a theme is picked; Reset weights still resets', async () => {
      await go('settings');
      await ev("document.querySelector('#s-width').value = 1920; document.querySelector('#w-p1Low').value = 70; document.querySelector('[data-theme-pick=\"midnight\"], [data-theme-pick]:not(.on)').click(); return true;");
      await until(page, "return document.querySelector('#s-width').defaultValue !== '1920' && document.querySelector('.theme-pick.on').dataset.themePick !== 'dark'", 5000, 'the theme');
      assert.deepEqual(await ev("return [document.querySelector('#s-width').value, document.querySelector('#w-p1Low').value]"), ['1920', '70']);
      await ev("document.querySelector('#reset-weights').click(); return true;");
      await until(page, "return /default weights/.test(document.querySelector('#weights-msg').textContent)", 5000, 'the reset');
      assert.deepEqual(await ev("return [document.querySelector('#s-width').value, document.querySelector('#w-p1Low').value, document.querySelector('#w-total').textContent]"), ['1920', '50', '100%']);
    });

    await c.check('Settings: Save shows on Run test at once, and Most runs shows what was saved', async () => {
      await ev("document.querySelector('#s-height').value = 1080; document.querySelector('#s-run').value = 45; document.querySelector('#s-min').value = 6; document.querySelector('#s-max').value = 4; document.querySelector('#save-settings').click(); return true;");
      await until(page, "return /FurMark 45 seconds/.test(document.querySelector('#page-test').textContent)", 5000, 'the new run length');
      assert.match(await text('#page-test'), /1920 × 1080/);
      assert.equal(await ev("return document.querySelector('#s-max').value"), '6');
    });

    await c.check('What’s new, from Settings, is in view on a leaderboard left scrolled down', async () => {
      await go('leaderboard');
      await ev("document.querySelector('main').scrollTop = 200; return true;");
      assert.ok(await ev("return document.querySelector('main').scrollTop") > 100);
      await go('settings');
      await ev("document.querySelector('#whatsnew-show').click(); return true;");
      await until(page, "return document.querySelector('#page-leaderboard').classList.contains('active')", 5000, 'the leaderboard');
      assert.equal(await ev("return document.querySelector('main').scrollTop"), 0);
    });

    await c.check('each page keeps its own scroll position', async () => {
      const at = () => ev("return document.querySelector('main').scrollTop");
      await go('settings');
      await ev("document.querySelector('main').scrollTop = 300; return true;");
      const settings = await at();
      assert.ok(settings > 100, `scrolled to ${settings}`);
      await go('intro');
      assert.equal(await at(), 0);
      await go('settings');
      assert.equal(await at(), settings);
    });

    await c.check('changing the baseline shows in the Driver folder', async () => {
      const badge = (v) => ev(`return [...document.querySelectorAll('#page-drivers tbody tr')].find((r) => r.textContent.includes('${v}')).textContent.includes('Baseline')`);
      await go('leaderboard');
      const now = await ev("return document.querySelector('#baseline').value || document.querySelector('#baseline option:checked').value");
      const next = versions.find((v) => v !== now);
      assert.equal(await badge(next), false);
      await ev(`const s = document.querySelector('#baseline'); s.value = '${next}'; s.dispatchEvent(new Event('change')); return true;`);
      await until(page, `return [...document.querySelectorAll('#page-drivers tbody tr')].find((r) => r.textContent.includes('${next}')).textContent.includes('Baseline')`, 5000, 'the badge');
    });

    await c.check('a driver with no results opens: its stability test and a test cut short, each with its log', async () => {
      await ev("document.querySelector('tr[data-expand=\"621.35\"]').click(); return true;");
      await until(page, "return document.querySelectorAll('[data-tests=\"621.35\"] [data-test-row]').length === 2", 10000, 'its tests');
      const rows = await ev("return [...document.querySelectorAll('[data-test-row]')].map((r) => r.textContent.replace(/\\s+/g, ' '))");
      assert.match(rows[0], /interrupted: the app or PC closed.*No counted runs.*Log.*Delete/);
      assert.match(rows[1], /Stability test/);
      assert.doesNotMatch(rows[1], /Delete|Leave out/);
      assert.match(await text('[data-stability="621.35"]'), /5:00 \/ 5:00/);
      await ev("document.querySelectorAll('[data-test-row]')[1].querySelector('[data-log-open]').click(); return true;");
      await until(page, "return /Stress 1\\/2: passed/.test(document.querySelector('.saved-log')?.textContent || '')", 5000, 'the log');
      await ev("document.querySelector('tr[data-expand=\"621.35\"]').click(); return true;");
    });

    await c.check('every capped run can be listed', async () => {
      const v = versions[1];
      const list = `[...document.querySelectorAll('[data-runs="${v}"] [data-run-row]')].filter((r) => r.textContent.includes('Capped bench')).length`;
      await ev(`document.querySelector('tr[data-expand="${v}"]').click(); return true;`);
      await until(page, `return ${list} === 12`, 10000, 'the latest 12');
      await ev(`document.querySelector('[data-runs="${v}"] [data-all-runs]').click(); return true;`);
      await until(page, `return ${list} === 14`, 5000, 'all 14');
    });

    await c.check('deleting the run on the graph says another run is shown', async () => {
      const v = versions[1];
      const g = `document.querySelector('[data-graph="${v}"] .graph-card')`;
      const id = await ev(`const b = document.querySelector('[data-runs="${v}"] [data-graph-run]'); b.click(); return b.dataset.graphRun;`);
      await until(page, `return ${g}`, 10000, 'the graph');
      assert.doesNotMatch(await ev(`return ${g}.textContent`), /the run closest to its median/);
      for (let i = 0; i < 2; i++) await ev(`document.querySelector('[data-del="run"][data-id="${id}"]').click(); return true;`);
      await until(page, `return /the run closest to its median/.test(${g}?.textContent || '')`, 10000, 'the note');
    });

    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));

    await c.check('a first test that failed: the app opens on the leaderboard, with that test’s log', async () => {
      const fresh = tempDir('pages-first');
      const first = new ResultsDb(path.join(fresh, 'results.db'));
      const id = first.startSession('621.35', 'GPU');
      first.addLog(id, Date.now(), 'The benchmark never drew anything');
      first.endSession(id, 'failed');
      first.setSetting('driverFolder', folder);
      first.close();
      const a = await launch(fresh, { port: 9388, env: fakeEnv(bin, fresh, 'normal') });
      try {
        await until(a.page, "return document.querySelector('tr[data-expand=\"621.35\"]')", 30000, 'its row');
        assert.equal(await a.page.eval("return document.querySelector('#page-leaderboard').classList.contains('active')"), true);
        assert.deepEqual(a.errors, []);
      } finally {
        await a.close();
        await wait(800);
        removeDir(fresh);
      }
    });
  } finally {
    await app.close();
    await wait(800);
    removeDir(data);
    removeDir(bin);
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) process.exitCode = (await pages()) ? 1 : 0;
