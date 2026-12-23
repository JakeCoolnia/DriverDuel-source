// Memory-leak check: repeats a full round of using the results pages
// (expand drivers, open and hover frame-time graphs, switch benchmark,
// change weights, switch pages, collapse; Stutter Detection with a driver's and
// a watched game's graph, the Introduction) and measures, after a forced
// garbage collection, the window's JS heap, DOM nodes and event listeners,
// and the main process's heap. After warm-up they must stay flat.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launch, until, checker, measure, mainMemory, wait } from './cdp.mjs';
import { tempDir, removeDir } from '../tmpdir.cjs';

const { seed } = createRequire(import.meta.url)('../tools/seed.cjs');
const ROUNDS = Number(process.env.LEAK_ROUNDS || 20);
const WARM = 9; // rounds 1–10 warm up V8; judged from round 10 on

async function round(page) {
  await page.eval("document.querySelector('[data-page=\"leaderboard\"]').click(); return true;");
  for (const v of ['614.09', '621.24', '617.14']) {
    await page.eval(`document.querySelector('[data-expand="${v}"]').click(); return true;`);
  }
  await until(page, "return document.querySelectorAll('[data-graph-open]').length >= 12");
  for (const [v, b] of [['614.09', 'heaven@2560x1440'], ['621.24', 'furmark-gl@2560x1440'], ['617.14', 'superposition@2560x1440']]) {
    await page.eval(`document.querySelector('[data-graph-open="${v}"][data-bench="${b}"]').click(); return true;`);
    await until(page, `return document.querySelector('[data-graph="${v}"] .graph-card')`);
  }
  const boxes = await page.eval("return [...document.querySelectorAll('svg.chart')].map((s) => { s.scrollIntoView({ block: 'center' }); const b = s.getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; })");
  for (let i = 0; i < 40; i++) {
    const b = boxes[i % boxes.length];
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b[0] + ((i * 29) % 100) / 100 * b[2], y: b[1] + b[3] / 2 });
  }
  await page.eval("for (const b of document.querySelectorAll('[data-graph-close]')) b.click(); return true;");
  await page.eval("document.querySelector('[data-page=\"settings\"]').click(); document.querySelector('#w-p1Low').value = 60; document.querySelector('#w-avgFps').value = 20; document.querySelector('#save-weights').click(); return true;");
  await wait(300);
  await page.eval("document.querySelector('#reset-weights').click(); return true;");
  await wait(300);
  await page.eval("document.querySelector('[data-page=\"leaderboard\"]').click(); return true;");
  for (let i = 0; i < 10; i++) {
    const open = await page.eval("const d = document.querySelector('tr.detail'); if (d) d.previousElementSibling.click(); return !!d;");
    if (!open) break;
  }
  await page.eval("document.querySelector('.nav[data-page=\"stutters\"]').click(); return true;");
  await until(page, "return document.querySelector('#page-stutters tr.pick-row') && document.querySelector('#page-stutters tr.watch-row')");
  for (const [row, box] of [['tr.pick-row', '#stutter-drill'], ['tr.watch-row', '#watch-drill']]) {
    await page.eval(`document.querySelector('#page-stutters ${row}').click(); return true;`);
    await until(page, `return document.querySelector('${box} .graph-card')`);
    await page.eval(`document.querySelector('#page-stutters ${row}').click(); return true;`); // closed again
    await until(page, `return !document.querySelector('${box}').childElementCount`);
  }
  await page.eval("document.querySelector('.nav[data-page=\"intro\"]').click(); return true;");
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
  await wait(200);
}

export async function leaks() {
  const data = tempDir('leaks');
  seed(data);
  const app = await launch(data, { port: 9345, inspect: 9346 });
  const { page, main } = app;
  const c = checker('leaks');
  try {
    await until(page, "return document.querySelector('#page-leaderboard .best')", 20000);
    const samples = [];
    for (let i = 0; i < ROUNDS; i++) {
      await round(page);
      const r = await measure(page);
      const m = await mainMemory(main);
      samples.push({ ...r, mainHeapMB: m ? m.heapMB : NaN, rssMB: m ? m.rssMB : NaN });
    }
    const fmt = (s) => `heap ${s.heapMB.toFixed(2)} MB · ${s.nodes} nodes · ${s.listeners} listeners · main heap ${s.mainHeapMB.toFixed(2)} MB`;
    samples.forEach((s, i) => { if (i === 0 || i % 10 === 9 || i === samples.length - 1) console.log(`    round ${i + 1}: ${fmt(s)}`); });
    const warm = samples[WARM];
    const last = samples[samples.length - 1];
    await c.check(`window heap flat after warm-up (+${(last.heapMB - warm.heapMB).toFixed(2)} MB over ${ROUNDS - WARM - 1} rounds)`, async () => {
      assert.ok(last.heapMB - warm.heapMB < 0.5);
    });
    await c.check(`DOM nodes flat (${warm.nodes} → ${last.nodes})`, async () => {
      assert.ok(last.nodes - warm.nodes < 400);
    });
    await c.check(`event listeners flat (${warm.listeners} → ${last.listeners})`, async () => {
      assert.ok(last.listeners - warm.listeners <= 10);
    });
    await c.check(`main process heap flat (+${(last.mainHeapMB - warm.mainHeapMB).toFixed(2)} MB)`, async () => {
      assert.ok(Number.isFinite(last.mainHeapMB), 'main process not reachable');
      assert.ok(last.mainHeapMB - warm.mainHeapMB < 2);
    });
    await c.check('no errors in the window', async () => { assert.deepEqual(app.errors, []); });
  } finally {
    await app.close();
    removeDir(data);
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  process.exit(await leaks() ? 1 : 0);
}
