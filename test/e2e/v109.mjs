// 1.0.9 in the window, on the demo data: the Stutters list (since 1.1.0 on
// the Stutter Detection page, a line and a button under a driver's frame-time
// graph), a stutter only that driver has ("This driver"), one with a window
// clue and its tip, and clicking a row to see it on the graph. The graph's
// code loads only when a graph opens.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { launch, until, checker, wait } from './cdp.mjs';
import { tempDir, removeDir } from '../tmpdir.cjs';

const req = createRequire(import.meta.url);
const { seed } = req('../tools/seed.cjs');
const { ResultsDb } = req('../../main/db.cjs');
const { DETECT_VERSION } = req('../../shared/smoothness.cjs');

const BENCH = 'heaven@2560x1440';
const slow = (atS, side, ms = 60) => ({ atS, ms, typicalMs: 4.2, gpuBusy: side === 'game' ? 3 : 55, side, clock: 2790, usualClock: 2790, reasons: null });

export async function v109() {
  const c = checker('v109');
  const data = tempDir('109');
  const { versions } = seed(data, { drift: false });
  const [base, mine] = versions; // the first driver tested is the baseline
  const db = new ResultsDb(path.join(data, 'results.db'));
  const runs = (v) => db.listRuns().filter((r) => r.driverVersion === v && r.benchKey === BENCH && !r.isWarmup).sort((a, b) => a.runIndex - b.runIndex);
  // This driver slows at 0:30 in every run; the baseline never does. Run 2
  // also stutters at 0:45, as Discord took the focus.
  runs(mine).forEach((r) => db.setSmoothness(r.id, { steadyPct: 99, slowFrames: [slow(30 + r.runIndex * 0.05, 'gpu'), ...(r.runIndex === 2 ? [slow(45, 'game', 80)] : [])], smoothGpu: true, pacing: [], detectV: DETECT_VERSION }));
  runs(base).forEach((r) => db.setSmoothness(r.id, { steadyPct: 99.5, slowFrames: [], smoothGpu: true, pacing: [], detectV: DETECT_VERSION }));
  const two = runs(mine).find((r) => r.runIndex === 2);
  db.db.prepare('UPDATE runs SET clues = ? WHERE id = ?').run(JSON.stringify({ busy: [], windows: [{ atS: 44.6, proc: 'discord', label: 'Discord' }], events: [], gpu: [] }), two.id);
  db.close();

  const app = await launch(data, { port: 9373 });
  const ev = (code) => app.page.eval(code);
  const graph = "document.querySelector('#stutter-drill')";
  const details = `document.querySelector('[data-graph="${mine}"]')`;
  // The window's loaded files, from Chromium (local files don't show in resource timing).
  const loaded = async () => (await app.page.send('Page.getResourceTree')).frameTree.resources.map((r) => r.url.split('/').pop());
  try {
    await until(app.page, "return document.querySelector('#page-leaderboard .best')", 20000, 'the leaderboard');

    await c.check('the graph’s code isn’t loaded at start', async () => {
      const files = await loaded();
      assert.ok(files.includes('charts.js'), files.join(', '));
      assert.ok(!files.includes('graph.js'), files.join(', '));
    });

    await ev(`document.querySelector('[data-expand="${mine}"]').click(); return true;`);
    await until(app.page, `return document.querySelector('[data-graph-open="${mine}"][data-bench="${BENCH}"]')`);
    await ev(`document.querySelector('[data-graph-open="${mine}"][data-bench="${BENCH}"]').click(); return true;`);
    await until(app.page, `return ${details} && ${details}.querySelector('.stutter-summary')`, 15000, 'the stutter line');

    await c.check('driver details: one line about its stutters, and a button to Stutter Detection', async () => {
      assert.match(await ev(`return ${details}.querySelector('.stutter-summary p').textContent`), /^2 stutters, 1 with a fix tip on /);
      assert.equal(await ev(`return ${details}.querySelectorAll('table.stutters').length`), 0);
      await ev(`${details}.querySelector('[data-stutters-open]').click(); return true;`);
      await until(app.page, `return document.querySelector('#page-stutters.active') && ${graph} && ${graph}.querySelector('table.stutters')`, 15000, 'the Stutters list');
      assert.match(await ev("return document.querySelector('#page-stutters tr.pick-row.active').textContent"), new RegExp(mine.replace('.', '\\.')));
    });

    const rows = () => ev(`return [...${graph}.querySelectorAll('tr.stutter-row')].map((tr) => [...tr.cells].map((td) => td.textContent.replace(/\\s+/g, ' ').trim()))`);
    await c.check('Stutters: a spot only this driver has, listed once for all its runs, with no fix to make on the PC', async () => {
      const r = (await rows())[0];
      assert.deepEqual(r.slice(0, 3), ['1', 'all 3 runs', '0:30']);
      assert.equal(r[4], 'Big');
      assert.equal(r[5], 'This driver');
      assert.match(r[6], new RegExp(`while ${base.replace('.', '\\.')} is smooth there in all 3 of its runs`));
      assert.equal(r[7], 'Nothing to fix on the PC: this stutter comes with the driver.');
    });

    await c.check('Stutters: another window taking focus, with a tip naming it', async () => {
      const r = (await rows())[1];
      assert.deepEqual(r.slice(0, 3), ['2', 'run 2', '0:45']);
      assert.match(r[3], /^80\.0 ms \(usual 4\.2\)$/);
      assert.equal(r[4], 'Big');
      assert.equal(r[5], 'Another window');
      assert.equal(r[6], 'Discord became the active window.');
      assert.equal(r[7], 'Close Discord, or don’t click or type anything until the test ends.');
      assert.equal((await rows()).length, 2);
    });

    await c.check('the graph’s code loaded when the graph opened', async () => {
      assert.ok((await loaded()).includes('graph.js'));
    });

    await c.check('clicking a row shows that run on the graph, its stutter marked and numbered', async () => {
      await ev(`${graph}.querySelector('[data-stutter="2"]').click(); return true;`);
      await until(app.page, `return ${graph}.querySelector('tr.stutter-row.active[data-stutter="2"]')`, 10000, 'row 2 picked');
      assert.match(await ev(`return ${graph}.querySelector('.graph-card > p').textContent`), /: run 2 ·/);
      assert.equal(await ev(`return ${graph}.querySelector('.chart text.pin.active').textContent`), '2');
      assert.equal(await ev(`return ${graph}.querySelectorAll('.chart .pin-line').length`), 1);
    });

    await c.check('a row picks with the keyboard too', async () => {
      await ev(`const tr = ${graph}.querySelector('[data-stutter="1"]'); tr.focus(); tr.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true;`);
      await until(app.page, `return ${graph}.querySelector('tr.stutter-row.active[data-stutter="1"]')`, 10000, 'row 1 picked');
    });

    await c.check('the baseline’s own graph has no “This driver” rows for this spot', async () => {
      const st = await ev(`return window.gdt.frameGraph({ version: '${base}', benchKey: '${BENCH}' }).then((g) => g.stutters)`);
      assert.equal(st.rows.length, 0);
      assert.equal(st.other, null, 'the baseline has no other driver to compare with');
    });

    await wait(300);
    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));
  } finally {
    await app.close();
    removeDir(data);
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) process.exitCode = (await v109()) ? 1 : 0;
