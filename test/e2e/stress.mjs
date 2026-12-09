// Stress test: a big results database (30 drivers) and rapid, overlapping
// clicks — expand/collapse, page switches, frame-time graphs opened before
// the last one loaded, baseline and weight changes in a burst — then checks
// the window ended up consistent and threw nothing.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { launch, until, checker, wait } from './cdp.mjs';

const { seed } = createRequire(import.meta.url)('../tools/seed.cjs');

export async function stress() {
  const data = mkdtempSync(path.join(os.tmpdir(), 'gdt-stress-'));
  const t = Date.now();
  seed(data, { drivers: 30, runs: 5, frameCount: 18000 });
  console.log(`  (seeded 30 drivers × 4 benchmarks × 5 runs × 18 000 frames in ${((Date.now() - t) / 1000).toFixed(1)} s)`);
  const app = await launch(data, { port: 9344 });
  const { page } = app;
  const c = checker('stress');
  try {
    await until(page, "return document.querySelectorAll('tr[data-expand]').length === 30", 30000, '30 rows');

    await c.check('300 rapid expand/collapse clicks', async () => {
      await page.eval(`
        for (let i = 0; i < 300; i++) {
          const rows = document.querySelectorAll('tr[data-expand]');
          rows[(i * 7) % rows.length].click();
        }
        return true;`);
      await wait(1500);
      const open = await page.eval("return document.querySelectorAll('tr.detail').length");
      assert.ok(open <= 30);
    });

    await c.check('collapse everything leaves no detail rows behind', async () => {
      await page.eval("for (const r of document.querySelectorAll('tr[data-expand]')) if (r.nextElementSibling && r.nextElementSibling.classList.contains('detail')) r.click(); return true;");
      await wait(500);
      // Clicking re-renders, so loop until none is open.
      for (let i = 0; i < 40; i++) {
        const left = await page.eval("const d = document.querySelector('tr.detail'); if (d) d.previousElementSibling.click(); return !!d;");
        if (!left) break;
      }
      assert.equal(await page.eval("return document.querySelectorAll('tr.detail').length"), 0);
    });

    await c.check('120 page switches', async () => {
      await page.eval(`const pages = ['leaderboard', 'test', 'drivers', 'settings'];
        for (let i = 0; i < 120; i++) document.querySelector('[data-page="' + pages[i % 4] + '"]').click(); return true;`);
      assert.equal(await page.eval("return document.querySelectorAll('.page.active').length"), 1);
      await page.eval("document.querySelector('[data-page=\"leaderboard\"]').click(); return true;");
    });

    await c.check('60 frame-time graphs opened back to back on 3 drivers: at most one graph per driver', async () => {
      await page.eval(`for (const v of ['614.09', '621.24', '617.14']) document.querySelector('[data-expand="' + v + '"]').click(); return true;`);
      await until(page, "return document.querySelectorAll('[data-graph-open]').length >= 12");
      await page.eval(`
        const benches = ['furmark-gl@2560x1440', 'furmark-vk@2560x1440', 'heaven@2560x1440', 'superposition@2560x1440'];
        const vs = ['614.09', '621.24', '617.14'];
        for (let i = 0; i < 60; i++) {
          const b = document.querySelector('[data-graph-open="' + vs[i % 3] + '"][data-bench="' + benches[(i * 5) % 4] + '"]');
          if (b) b.click();
        }
        return true;`);
      await wait(4000);
      const cards = await page.eval("return [...document.querySelectorAll('.graph-card')].map((g) => g.closest('[data-graph]').dataset.graph + '|' + g.querySelector('h2').textContent)");
      assert.ok(cards.length <= 3, cards.join(' / '));
      for (const v of ['614.09', '621.24', '617.14']) assert.ok(cards.filter((x) => x.startsWith(v)).length <= 1, v);
    });

    await c.check('hovering charts 300 times keeps one tooltip element', async () => {
      const boxes = await page.eval("return [...document.querySelectorAll('svg.chart')].slice(0, 6).map((s) => { s.scrollIntoView({ block: 'center' }); const b = s.getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; })");
      for (let i = 0; i < 300; i++) {
        const b = boxes[i % boxes.length];
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b[0] + ((i * 37) % 100) / 100 * b[2], y: b[1] + b[3] / 2 });
      }
      assert.equal(await page.eval("return document.querySelectorAll('.chart-tip').length"), 1);
    });

    await c.check('30 baseline changes in a burst end on the last one picked', async () => {
      await page.eval(`
        const s = document.querySelector('#baseline');
        const opts = [...s.options].filter((o) => !o.disabled).map((o) => o.value);
        for (let i = 0; i < 30; i++) { s.value = opts[(i * 11) % opts.length]; s.dispatchEvent(new Event('change')); }
        window.__lastBase = s.value; return true;`);
      await wait(4000);
      const want = await page.eval('return window.__lastBase');
      const got = await page.eval("return document.querySelector('#baseline').value");
      const app = await page.eval('return (await window.gdt.state()).settings.baseline');
      assert.equal(app, want, 'saved baseline');
      assert.equal(got, want, 'shown baseline');
    });

    await c.check('20 weight saves in a burst end on the last weights', async () => {
      await page.eval(`
        document.querySelector('[data-page="settings"]').click();
        const sets = [[60, 20, 20], [40, 40, 20], [30, 30, 40], [50, 30, 20], [70, 20, 10]];
        for (let i = 0; i < 20; i++) {
          const w = sets[i % sets.length];
          document.querySelector('#w-p1Low').value = w[0]; document.querySelector('#w-avgFps').value = w[1]; document.querySelector('#w-p01Low').value = w[2];
          document.querySelector('#save-weights').click();
        }
        return true;`);
      await wait(4000);
      const w = await page.eval('return (await window.gdt.state()).settings.weights');
      assert.deepEqual([w.p1Low, w.avgFps, w.p01Low].map((x) => Math.round(x * 100)), [70, 20, 10]);
      await page.eval("document.querySelector('[data-page=\"leaderboard\"]').click(); return true;");
      await until(page, "return /70% 1% low, 20% average, 10% 0\\.1% low/.test(document.querySelector('#page-leaderboard .sub').textContent)", 5000);
    });

    await c.check('50 redraws keep one chart per benchmark in "By benchmark"', async () => {
      await page.eval(`
        for (let i = 0; i < 50; i++) document.querySelector('tr[data-expand]').click();
        return true;`);
      const keys = await page.eval("const lb = await window.gdt.leaderboard(); return new Set(lb.rows.flatMap((r) => (r.benches || []).filter((b) => !b.capped).map((b) => b.key))).size");
      assert.equal(await page.eval("return document.querySelectorAll('[data-bench-chart] .chart-bars').length"), keys);
      assert.equal(await page.eval("return document.querySelector('[data-bench-chart] .chart-bars').querySelectorAll('.mark').length"), 30);
    });

    await c.check('no errors in the window', async () => {
      assert.deepEqual(app.errors, []);
    });
  } finally {
    await app.close();
    try { rmSync(data, { recursive: true, force: true }); } catch { /* in use */ }
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  process.exit(await stress() ? 1 : 0);
}
