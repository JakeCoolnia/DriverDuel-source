// Step 4 features, driven in a real window on demo data:
// per-benchmark charts, frame-time graphs, editable weights, drift check.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { launch, until, checker, wait } from './cdp.mjs';
import { tempDir, removeDir } from '../tmpdir.cjs';

const { seed } = createRequire(import.meta.url)('../tools/seed.cjs');

export async function features() {
  const data = tempDir('e2e');
  seed(data);
  const app = await launch(data, { port: 9341 });
  const { page } = app;
  const c = checker('features');
  const click = (sel) => page.eval(`document.querySelector(${JSON.stringify(sel)}).click(); return true;`);
  const text = (sel) => page.eval(`const e = document.querySelector(${JSON.stringify(sel)}); return e ? e.textContent : null;`);
  const hover = async (sel, fx = 0.5, fy = 0.5) => {
    // Moved again until the tooltip shows, as a hand would: a late scroll or redraw while the
    // app starts, or this PC's own mouse over the window, takes it away. Null if it never shows.
    for (let i = 0; i < 20; i++) {
      const r = await page.eval(`const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [b.left, b.top, b.width, b.height];`);
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r[0] + r[2] * fx + (i % 2), y: r[1] + r[3] * fy });
      await wait(80);
      const t = await tipText();
      if (t) return t;
    }
    return null;
  };
  const tipText = () => page.eval("const t = document.querySelector('.chart-tip'); return t && !t.hidden ? t.textContent : null;");

  try {
    await until(page, "return document.querySelector('#page-leaderboard .best')", 20000, 'leaderboard');

    await c.check('leaderboard shows 4 drivers, the score weights and a best driver', async () => {
      assert.equal(await page.eval("return document.querySelectorAll('tr[data-expand]').length"), 4);
      assert.match(await text('#page-leaderboard .sub'), /1% low \(50%\), average \(30%\) and 0\.1% low \(20%\)/);
    });

    await c.check('a baseline whose results have changed gets a notice and a badge', async () => {
      const banners = await page.eval("return [...document.querySelectorAll('#page-leaderboard .banner')].map((b) => b.textContent).join('|')");
      assert.match(banners, /Your baseline driver’s results have changed/);
      assert.match(banners, /610\.47 scored \d+(–\d+)?% lower on 4 benchmarks in its latest test/);
      assert.equal(await page.eval("return [...document.querySelectorAll('tr[data-expand] .badge')].filter((b) => b.textContent === 'Changed').length"), 1);
    });

    await c.check('by benchmark: one bar chart per benchmark, a row per driver, three bars each from zero', async () => {
      assert.equal(await page.eval("return document.querySelectorAll('[data-bench-chart] .chart-bars').length"), 4);
      assert.equal(await page.eval("return document.querySelector('#bench-key')"), null);
      assert.equal(await page.eval("return document.querySelectorAll('.bench-charts > :first-child .chart-bars .mark').length"), 4);
      assert.equal(await page.eval("return document.querySelectorAll('.bench-charts > :first-child .chart-bars .mark path').length"), 12);
      // Every bar starts on the same zero line.
      assert.equal(await page.eval("return new Set([...document.querySelectorAll('.bench-charts > :first-child .chart-bars .mark path')].map((p) => p.getAttribute('d').split(',')[0])).size"), 1);
      assert.equal(await page.eval("return document.querySelectorAll('.bench-charts > :first-child .chart-bars .ref.dashed').length"), 1);
      assert.equal(await page.eval("return document.querySelector('.bench-charts > :first-child .chart-bars text.strong').textContent"), '610.47');
      const notes = await page.eval("return [...document.querySelectorAll('.bench-charts > :first-child .chart-bars text.note')].map((t) => t.textContent)");
      assert.equal(notes.length, 4);
      assert.ok(notes.includes('baseline'));
      assert.ok(notes.some((n) => /^[+−]\d+\.\d% 1% low$|^Same 1% low$/.test(n)));
      assert.match(await text('#page-leaderboard .legend'), /Average.*1% low.*0\.1% low/);
    });

    await c.check('by benchmark: each chart is titled and drawn for its own benchmark', async () => {
      const titles = await page.eval("return [...document.querySelectorAll('[data-bench-chart] h3')].map((h) => h.textContent)");
      assert.deepEqual(titles, ['FurMark 2 (OpenGL) · 2560×1440', 'FurMark 2 (Vulkan) · 2560×1440', 'Unigine Heaven 4.0 · 2560×1440', 'Unigine Superposition · 2560×1440']);
      const keys = await page.eval("return [...document.querySelectorAll('[data-bench-chart]')].map((d) => d.dataset.benchChart)");
      assert.deepEqual(keys, ['furmark-gl@2560x1440', 'furmark-vk@2560x1440', 'heaven@2560x1440', 'superposition@2560x1440']);
      const drawn = await page.eval("return [...document.querySelectorAll('[data-bench-chart] .chart-bars')].map((c) => c.outerHTML)");
      assert.equal(new Set(drawn).size, 4);
    });

    await c.check('by benchmark: hovering a driver shows all three numbers, run range and difference', async () => {
      await page.eval("document.querySelector('.chart-bars .mark').scrollIntoView({ block: 'center' }); return true;");
      const t = await hover('.chart-bars .mark .hit', 0.6, 0.5);
      assert.ok(t, 'no tooltip');
      assert.match(t, /counted runs/);
      assert.match(t, /Average: [\d.]+ FPS/);
      assert.match(t, /1% low: [\d.]+ FPS \(runs .+–/);
      assert.match(t, /0\.1% low: [\d.]+ FPS/);
      // Scrolling away takes the tooltip with it.
      await page.eval("document.querySelector('main').scrollTop = 0; return true;");
      await wait(100);
      assert.equal(await tipText(), null);
      await page.eval("document.querySelector('.chart-bars .mark').scrollIntoView({ block: 'center' }); return true;");
      await wait(100);
    });

    await c.check('keyboard focus on a driver shows the same tooltip', async () => {
      // Focused even when another test's window is in front (without focus, no focus events).
      await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      await page.eval("document.querySelectorAll('.chart-bars .mark')[1].focus(); return true;");
      await wait(50);
      assert.match(await tipText() || '', /FPS/);
      await page.eval('document.activeElement.blur(); return true;');
      await page.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    });

    await c.check('frame times: opens for a benchmark with this driver and the baseline', async () => {
      await page.eval("document.querySelector('[data-expand=\"614.09\"]').click(); return true;");
      await until(page, "return document.querySelector('[data-graph-open=\"614.09\"]')");
      await page.eval("document.querySelector('[data-graph-open=\"614.09\"][data-bench=\"heaven@2560x1440\"]').click(); return true;");
      await until(page, "return document.querySelector('[data-graph=\"614.09\"] .graph-card')");
      assert.equal(await page.eval("return document.querySelectorAll('[data-graph=\"614.09\"] svg.chart-line').length"), 1);
      assert.equal(await page.eval("return document.querySelectorAll('[data-graph=\"614.09\"] svg.chart-bars').length"), 1);
      assert.match(await text('[data-graph="614.09"] table.compact:not(.causes):not(.stutters) thead'), /Spikes.*Stutters\s*\/ min.*Steady/s);
      assert.equal(await page.eval("return document.querySelectorAll('[data-graph=\"614.09\"] table.compact:not(.causes):not(.stutters) tbody tr').length"), 2);
      // The likely causes of slow frames, for each driver (1.0.8).
      assert.match(await text('[data-graph="614.09"] table.causes'), /Likely cause/);
      assert.match(await text('[data-graph="614.09"]'), /Likely causes of slow frames/);
      const head = await text('[data-graph="614.09"] .graph-card');
      assert.match(head, /Unigine Heaven/);
      assert.match(head, /compared with 610\.47 \(baseline\)/);
      assert.match(head, /closest to its median 1% low/);
    });

    await c.check('frame times: crosshair tooltip lists both drivers', async () => {
      await page.eval("document.querySelector('[data-graph=\"614.09\"] svg.chart-line').scrollIntoView({ block: 'center' }); return true;");
      const t = await hover('[data-graph="614.09"] svg.chart-line', 0.5, 0.5);
      assert.ok(t, 'no tooltip');
      assert.match(t, /s into the run/);
      assert.match(t, /614\.09/);
      assert.match(t, /610\.47 \(baseline\)/);
      assert.match(t, /\d+ FPS/);
      assert.match(t, /slowest frame [\d.]+ ms/);
      assert.equal(await page.eval("return document.querySelector('[data-graph=\"614.09\"] .crosshair').getAttribute('visibility')"), 'visible');
      assert.equal(await page.eval("return document.querySelectorAll('[data-graph=\"614.09\"] .cross-dots circle').length"), 2);
    });

    await c.check('frame times: 1% low lines match the table; comparison bars give the difference', async () => {
      const g = '[data-graph="614.09"]';
      assert.equal(await page.eval(`return document.querySelectorAll('${g} svg.chart-line line.level').length`), 4); // line + label leader, per driver
      const labels = await page.eval(`return [...document.querySelectorAll('${g} svg.chart-line text.val')].map((t) => t.textContent)`);
      const table = await page.eval(`return [...document.querySelectorAll('${g} table.compact:not(.causes):not(.stutters) tbody tr')].map((r) => Math.round(Number(r.children[2].textContent)))`);
      assert.deepEqual(labels.sort(), table.map((v) => `1% low ${v}`).sort());
      // The FPS axis starts at zero.
      assert.equal(await page.eval(`return JSON.parse(document.querySelector('${g} svg.chart-line').dataset.chart).yMin`), 0);
      const notes = await page.eval(`return [...document.querySelectorAll('${g} svg.chart-bars text.note')].map((t) => t.textContent)`);
      assert.equal(notes.length, 3);
      assert.ok(notes.every((n) => /^[+−]\d+\.\d% vs baseline$/.test(n)), notes.join(' | '));
    });

    await c.check('frame times: a single run from "Latest runs" opens its own graph', async () => {
      await until(page, "return document.querySelector('[data-runs=\"614.09\"] [data-graph-run]')");
      const runId = await page.eval("const b = document.querySelector('[data-runs=\"614.09\"] [data-graph-run]'); b.click(); return b.dataset.graphRun;");
      await until(page, "return document.querySelector('[data-graph=\"614.09\"] .graph-card') && !/closest to its median/.test(document.querySelector('[data-graph=\"614.09\"] .graph-card').textContent)");
      assert.ok(Number(runId) > 0);
    });

    await c.check('frame times: Close removes the graph and its tooltip', async () => {
      await click('[data-graph-close]');
      await wait(100);
      assert.equal(await page.eval("return document.querySelector('.graph-card')"), null);
      assert.equal(await tipText(), null);
    });

    await c.check('the baseline’s own frame times have no second line', async () => {
      await page.eval("document.querySelector('[data-expand=\"610.47\"]').click(); return true;");
      await until(page, "return document.querySelector('[data-graph-open=\"610.47\"]')");
      await page.eval("document.querySelector('[data-graph-open=\"610.47\"]').click(); return true;");
      await until(page, "return document.querySelector('[data-graph=\"610.47\"] .graph-card')");
      // One line, and no key of drivers (the legend, if any, only explains the slow-frame marks).
      assert.equal(await page.eval("return document.querySelectorAll('[data-graph=\"610.47\"] svg.chart-line polyline').length"), 1);
      assert.doesNotMatch(await page.eval("return [...document.querySelectorAll('[data-graph=\"610.47\"] .legend')].map((l) => l.textContent).join(' ')"), /1% low of each run|baseline/);
      assert.equal(await page.eval("return document.querySelectorAll('[data-graph=\"610.47\"] table.compact:not(.causes):not(.stutters) tbody tr').length"), 1);
      assert.match(await text('[data-graph="610.47"]'), /FurMark 2 \(OpenGL\)/);
    });

    await c.check('driver detail lists the drift per benchmark', async () => {
      const t = await text('[data-expand="610.47"] + tr.detail');
      assert.match(t, /in its latest test/);
    });

    // --- weights ---
    const setWeights = (a, b, d) => page.eval(`
      document.querySelector('[data-page="settings"]').click();
      document.querySelector('#w-p1Low').value = ${a}; document.querySelector('#w-avgFps').value = ${b}; document.querySelector('#w-p01Low').value = ${d};
      document.querySelector('#w-p1Low').dispatchEvent(new Event('input'));
      document.querySelector('#save-weights').click(); return true;`);

    await c.check('weights: a total that isn’t 100% is refused', async () => {
      await setWeights(50, 30, 30);
      await until(page, "return /add up to 110%/.test(document.querySelector('#weights-msg').textContent)");
      assert.equal(await text('#w-total'), '110%');
    });

    await c.check('weights: 100% average FPS re-ranks the leaderboard at once', async () => {
      const before = await page.eval("return [...document.querySelectorAll('tr[data-expand]')].map((r) => r.dataset.expand).join(',')");
      await setWeights(0, 100, 0);
      await until(page, "return /re-ranked/.test(document.querySelector('#weights-msg').textContent)");
      assert.match(await text('#page-leaderboard .sub'), /1% low \(0%\), average \(100%\) and 0\.1% low \(0%\)/);
      const after = await page.eval("return [...document.querySelectorAll('tr[data-expand]')].map((r) => r.dataset.expand).join(',')");
      const scores = await page.eval("return [...document.querySelectorAll('tr[data-expand] .score-cell')].map((s) => parseFloat(s.textContent))");
      // Pure average-FPS scores are small changes around 100.
      assert.ok(scores.every((s) => s > 95 && s < 105), scores.join(','));
      assert.notEqual(after, '', before);
    });

    await c.check('weights: survive a restart of the window (saved)', async () => {
      await page.eval('location.reload(); return true;');
      await until(page, "return document.querySelector('#page-leaderboard .sub')", 20000);
      assert.match(await text('#page-leaderboard .sub'), /average \(100%\)/);
      assert.equal(await page.eval("return document.querySelector('#w-avgFps').value"), '100');
    });

    await c.check('weights: Reset goes back to 50 / 30 / 20', async () => {
      await page.eval("document.querySelector('[data-page=\"settings\"]').click(); document.querySelector('#reset-weights').click(); return true;");
      await until(page, "return /default weights/.test(document.querySelector('#weights-msg').textContent)");
      assert.match(await text('#page-leaderboard .sub'), /1% low \(50%\), average \(30%\) and 0\.1% low \(20%\)/);
      assert.equal(await page.eval("return document.querySelector('#w-p1Low').value"), '50');
    });

    // --- drift reminder ---
    await c.check('drift reminder: an old baseline with newer drivers asks for a re-test', async () => {
      await page.eval("document.querySelector('[data-page=\"leaderboard\"]').click(); const s = document.querySelector('#baseline'); s.value = '614.09'; s.dispatchEvent(new Event('change')); return true;");
      await until(page, "return /Test your baseline 614\\.09 again/.test(document.querySelector('#page-leaderboard').textContent)");
      const t = await text('#page-leaderboard .banner.info');
      assert.match(t, /days old/);
      assert.match(t, /3 newer drivers/); // 617.14, 621.24 and the re-test of 610.47
    });

    await c.check('drift reminder: "Remind me in a week" hides it', async () => {
      await click('[data-snooze]');
      await until(page, "return !/Test your baseline 614\\.09 again/.test(document.querySelector('#page-leaderboard').textContent)");
    });

    await c.check('drift reminder: setting it Off keeps it hidden; 7 days clears the snooze', async () => {
      await page.eval("const s = document.querySelector('#drift-days'); s.value = '0'; s.dispatchEvent(new Event('change')); return true;");
      await wait(300);
      assert.equal(await page.eval("return /Test your baseline 614\\.09 again/.test(document.querySelector('#page-leaderboard').textContent)"), false);
      await page.eval("const s = document.querySelector('#drift-days'); s.value = '7'; s.dispatchEvent(new Event('change')); return true;");
      await until(page, "return /Test your baseline 614\\.09 again/.test(document.querySelector('#page-leaderboard').textContent)");
    });

    await c.check('no errors in the window', async () => {
      assert.deepEqual(app.errors, []);
    });
  } finally {
    await app.close();
    removeDir(data);
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  process.exit(await features() ? 1 : 0);
}
