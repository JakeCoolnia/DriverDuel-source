// Leaving out and deleting runs and tests, in the window, on the demo data
// (614.09: one test of 12 runs; 610.47: 24 runs over two tests).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { launch, until, checker, wait } from './cdp.mjs';

const req = createRequire(import.meta.url);
const { seed } = req('../tools/seed.cjs');
const { ResultsDb } = req('../../main/db.cjs');

export async function removeruns() {
  const c = checker('removeruns');
  const data = mkdtempSync(path.join(os.tmpdir(), 'gdt-remove-'));
  seed(data);
  const app = await launch(data, { port: 9369 });
  const { page } = app;
  const ev = (code) => page.eval(code);
  const runsCol = (v) => ev(`return document.querySelector('[data-expand="${v}"]')?.querySelector('td:last-child')?.textContent.trim() ?? null`);
  const dbRuns = (v) => { const db = new ResultsDb(path.join(data, 'results.db')); try { return db.listRuns().filter((r) => r.driverVersion === v && !r.isWarmup); } finally { db.close(); } };
  const open = async (v) => {
    if (!(await ev(`return !!document.querySelector('[data-runs="${v}"] [data-run-row]')`))) await ev(`document.querySelector('[data-expand="${v}"]').click(); return true;`);
    await until(page, `return document.querySelector('[data-runs="${v}"] [data-run-row]')`, 10000, `${v}'s runs`);
  };
  try {
    await until(page, "return document.querySelector('#page-leaderboard .best')", 20000, 'the leaderboard');
    const firstRun = async () => ev("return Number(document.querySelector('[data-runs=\"614.09\"] [data-run-row]').dataset.runRow)");

    await c.check('Leave out: the run stays listed, dimmed, and stops counting', async () => {
      await open('614.09');
      assert.equal(await runsCol('614.09'), '12');
      const id = await firstRun();
      await ev(`document.querySelector('[data-leave-run="${id}"]').click(); return true;`);
      await until(page, `return document.querySelector('[data-leave-run="${id}"]')?.textContent === 'Count again'`, 10000, 'Count again');
      assert.equal(await ev(`return document.querySelector('[data-run-row="${id}"]').classList.contains('dim')`), true);
      assert.match(await ev(`return document.querySelector('[data-run-row="${id}"]').textContent`), /Left out/);
      assert.equal(await runsCol('614.09'), '11');
      assert.equal(dbRuns('614.09').length, 12, 'nothing deleted');
    });

    await c.check('Count again puts it back', async () => {
      const id = await firstRun();
      await ev(`document.querySelector('[data-leave-run="${id}"]').click(); return true;`);
      await until(page, `return document.querySelector('[data-leave-run="${id}"]')?.textContent === 'Leave out'`, 10000, 'Leave out');
      assert.equal(await runsCol('614.09'), '12');
    });

    await c.check('Delete asks once more, and lets go if you don’t confirm', async () => {
      const id = await firstRun();
      await ev(`document.querySelector('[data-run-row="${id}"] [data-del]').click(); return true;`);
      assert.equal(await ev(`return document.querySelector('[data-run-row="${id}"] [data-del]').textContent`), 'Delete for good?');
      await wait(800);
      assert.equal(dbRuns('614.09').length, 12, 'not deleted on the first click');
      await until(page, `return document.querySelector('[data-run-row="${id}"] [data-del]')?.textContent === 'Delete'`, 6000, 'the button to reset');
    });

    await c.check('Delete, confirmed: the run is gone from the list, the counts and the database', async () => {
      const id = await firstRun();
      await ev(`document.querySelector('[data-run-row="${id}"] [data-del]').click(); return true;`);
      await ev(`document.querySelector('[data-run-row="${id}"] [data-del]').click(); return true;`);
      await until(page, `return !document.querySelector('[data-run-row="${id}"]') && document.querySelector('[data-runs="614.09"] [data-run-row]')`, 10000, 'the run to go');
      assert.equal(await runsCol('614.09'), '11');
      assert.equal(dbRuns('614.09').some((r) => r.id === id), false);
    });

    await c.check('Show all lists every run, not just the latest 12', async () => {
      await open('610.47');
      assert.equal(await ev("return document.querySelectorAll('[data-runs=\"610.47\"] [data-run-row]').length"), 12);
      await ev("document.querySelector('[data-runs=\"610.47\"] [data-all-runs]').click(); return true;");
      await until(page, "return document.querySelectorAll('[data-runs=\"610.47\"] [data-run-row]').length === 24", 10000, 'all 24 runs');
    });

    await c.check('Deleting a whole test removes its runs; the driver keeps its stability results', async () => {
      await open('614.09');
      await until(page, "return document.querySelector('[data-tests=\"614.09\"] [data-del=\"test\"]')", 10000, 'the Tests list');
      await ev("document.querySelector('[data-tests=\"614.09\"] [data-del=\"test\"]').click(); return true;");
      await ev("document.querySelector('[data-tests=\"614.09\"] [data-del=\"test\"]').click(); return true;");
      await until(page, "return !document.querySelector('[data-runs=\"614.09\"] [data-run-row]')", 10000, 'its runs to go');
      assert.equal(dbRuns('614.09').length, 0);
      // 614.09 also passed a stability test: it stays on the leaderboard for that.
      assert.match(await ev("return document.querySelector('[data-expand=\"614.09\"]').textContent"), /Pass/);
      assert.equal(dbRuns('610.47').length, 24, 'other drivers untouched');
    });

    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));
  } finally {
    await app.close();
    await wait(500);
    try { rmSync(data, { recursive: true, force: true }); } catch { /* in use */ }
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) process.exitCode = (await removeruns()) ? 1 : 0;
