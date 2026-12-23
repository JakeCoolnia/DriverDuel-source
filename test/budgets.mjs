// Speed, size and memory limits. The build fails if one is exceeded.
// Measured on a big results database (30 drivers × 4 benchmarks × 5 runs,
// 18 000 frames each), so a normal one is far below them.
//   node test/budgets.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, until, checker, measure, mainMemory, wait } from './e2e/cdp.mjs';
import { buildBin, fakeDataDir, fakeEnv } from './fake/harness.mjs';
import { tempDir, removeDir } from './tmpdir.cjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const { seed } = createRequire(import.meta.url)('./tools/seed.cjs');
const { ResultsDb } = createRequire(import.meta.url)('../main/db.cjs');
const BUDGET = JSON.parse(readFileSync(path.join(here, 'budgets.json'), 'utf8'));

function appMemoryMB(dataDir) {
  const q = dataDir.replace(/'/g, "''");
  const ps = `$p = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${q}*' }; [math]::Round((($p | Measure-Object -Property PrivatePageCount -Sum).Sum) / 1MB, 1)`;
  return Number(spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).stdout.trim());
}

export async function budgets() {
  const c = checker('budgets');
  const kb = (files) => files.reduce((t, f) => t + statSync(path.join(root, f)).size, 0) / 1024;
  const rendererKB = kb(['renderer/app.js', 'renderer/charts.js', 'renderer/styles.css', 'renderer/index.html']);
  await c.check(`window code ${rendererKB.toFixed(1)} KB (limit ${BUDGET.rendererKB} KB)`, () => assert.ok(rendererKB <= BUDGET.rendererKB));
  // Loaded when a frame-time graph first opens (renderer/graph.js), not at start.
  const graphKB = kb(['renderer/graph.js']);
  await c.check(`frame-time graph code ${graphKB.toFixed(1)} KB (limit ${BUDGET.graphCodeKB} KB)`, () => assert.ok(graphKB <= BUDGET.graphCodeKB));
  // Loaded when a driver on the Leaderboard first opens (renderer/details.js).
  const detailsKB = kb(['renderer/details.js']);
  await c.check(`driver details code ${detailsKB.toFixed(1)} KB (limit ${BUDGET.detailsKB} KB)`, () => assert.ok(detailsKB <= BUDGET.detailsKB));
  // Loaded when Stutter Detection first opens (renderer/stutterpage.js).
  const pageKB = kb(['renderer/stutterpage.js']);
  await c.check(`Stutter Detection page code ${pageKB.toFixed(1)} KB (limit ${BUDGET.stutterPageKB} KB)`, () => assert.ok(pageKB <= BUDGET.stutterPageKB));

  const data = tempDir('budget');
  // Saved like runs from before 1.0.8: the start must not wait while their smoothness is worked out.
  seed(data, { drivers: 30, runs: 5, frameCount: 18000, smooth: false });
  const dbMB = statSync(path.join(data, 'results.db')).size / 1048576;
  const t0 = Date.now();
  const app = await launch(data, { port: 9347, inspect: 9348 });
  const { page, main } = app;
  try {
    await until(page, "return document.querySelectorAll('tr[data-expand]').length === 30", 30000);
    const startMs = Date.now() - t0;
    await c.check(`start to a full leaderboard: ${startMs} ms (limit ${BUDGET.startupMs} ms, ${dbMB.toFixed(0)} MB database)`, () => assert.ok(startMs <= BUDGET.startupMs));

    const lbMs = await page.eval('const ts = []; for (let i = 0; i < 5; i++) { const t = performance.now(); await window.gdt.leaderboard(); ts.push(performance.now() - t); } ts.sort((a, b) => a - b); return Math.round(ts[2]);');
    await c.check(`leaderboard with 30 drivers: ${lbMs} ms (limit ${BUDGET.leaderboardMs} ms)`, () => assert.ok(lbMs <= BUDGET.leaderboardMs));

    const g = await page.eval(`const ts = []; let size = 0;
      for (let i = 0; i < 5; i++) { const t = performance.now(); const g = await window.gdt.frameGraph({ version: '614.09', benchKey: 'heaven@2560x1440' }); ts.push(performance.now() - t); size = JSON.stringify(g).length; }
      ts.sort((a, b) => a - b); return { ms: Math.round(ts[2]), kb: Math.round(size / 1024) };`);
    await c.check(`frame-time graph: ${g.ms} ms (limit ${BUDGET.frameGraphMs} ms)`, () => assert.ok(g.ms <= BUDGET.frameGraphMs));
    await c.check(`frame-time graph data: ${g.kb} KB (limit ${BUDGET.frameGraphKB} KB)`, () => assert.ok(g.kb <= BUDGET.frameGraphKB));

    // Every driver and benchmark, with each one's stutter list for What to fix
    // (once the older runs' smoothness is worked out: the page waits for that).
    await until(page, 'return window.gdt.stutterOverview().then((o) => !o.pending)', 60000, 'smoothness worked out');
    const ovMs = await page.eval('const ts = []; for (let i = 0; i < 5; i++) { const t = performance.now(); await window.gdt.stutterOverview(); ts.push(performance.now() - t); } ts.sort((a, b) => a - b); return Math.round(ts[2]);');
    await c.check(`Stutter Detection overview, 30 drivers: ${ovMs} ms (limit ${BUDGET.stutterOverviewMs} ms)`, () => assert.ok(ovMs <= BUDGET.stutterOverviewMs));

    const renderMs = await page.eval(`
      for (const v of ['614.09', '621.24', '617.14']) document.querySelector('[data-expand="' + v + '"]').click();
      const t = performance.now();
      document.querySelector('[data-expand="610.47"]').click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return Math.round(performance.now() - t);`);
    await c.check(`re-drawing the leaderboard with drivers open: ${renderMs} ms (limit ${BUDGET.renderMs} ms)`, () => assert.ok(renderMs <= BUDGET.renderMs));

    for (const [v, b] of [['614.09', 'heaven@2560x1440'], ['621.24', 'furmark-gl@2560x1440'], ['617.14', 'superposition@2560x1440']]) {
      await page.eval(`document.querySelector('[data-graph-open="${v}"][data-bench="${b}"]').click(); return true;`);
      await until(page, `return document.querySelector('[data-graph="${v}"] .graph-card')`);
    }
    await wait(1500);
    const r = await measure(page);
    const m = await mainMemory(main);
    await c.check(`window JS heap with 3 graphs open: ${r.heapMB.toFixed(1)} MB (limit ${BUDGET.rendererHeapMB} MB)`, () => assert.ok(r.heapMB <= BUDGET.rendererHeapMB));
    await c.check(`main process JS heap: ${m.heapMB.toFixed(1)} MB (limit ${BUDGET.mainHeapMB} MB)`, () => assert.ok(m.heapMB <= BUDGET.mainHeapMB));
    const total = appMemoryMB(data);
    await c.check(`all app processes, private memory: ${total} MB (limit ${BUDGET.totalPrivateMB} MB)`, () => assert.ok(total > 0 && total <= BUDGET.totalPrivateMB));
    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));
  } finally {
    await app.close();
    removeDir(data);
  }
  await whileTesting(c);
  return c.done();
}

// CPU time (seconds) of the app's own processes: not the fake tools, and not
// PowerShell (the Event Log check between runs).
function appCpuS(dataDir) {
  const q = dataDir.replace(/'/g, "''");
  const ps = `$p = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${q}*' -and $_.CommandLine -notlike '*fake.cjs*' -and $_.Name -ne 'powershell.exe' }; (($p | ForEach-Object { $_.KernelModeTime + $_.UserModeTime }) | Measure-Object -Sum).Sum / 1e7`;
  return Number(spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).stdout.trim());
}

// The app runs next to the benchmark, so anything it does then can show up in
// the results: a FurMark run against the fake tools, with the Run test page
// showing live FPS, must leave the CPU alone.
async function whileTesting(c) {
  const bin = buildBin();
  const data = fakeDataDir(bin, 'budget-run');
  const db = new ResultsDb(path.join(data, 'results.db'));
  db.setSetting('runDurationS', 120);
  db.setSetting('warmupDurationS', 0);
  db.setSetting('stabilityPreset', 'off');
  db.close();
  writeFileSync(path.join(data, 'foreground.json'), '[]');
  const app = await launch(data, { port: 9349, args: ['--fake-foreground', path.join(data, 'foreground.json'), '--pretend-admin'], env: fakeEnv(bin, data, 'normal') });
  const { page } = app;
  try {
    await until(page, "return document.querySelector('[data-page=\"test\"]')", 20000);
    await page.eval("document.querySelector('[data-page=\"test\"]').click(); window.gdt.startTest(['furmark-gl']); return true;");
    await until(page, "return /Recording/i.test(document.querySelector('#live')?.textContent || '')", 30000, 'the run to start recording');
    const metrics = async () => Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map((x) => [x.name, x.value]));
    const cpu0 = appCpuS(data);
    const m0 = await metrics();
    const t0 = Date.now();
    await wait(30000);
    const cpu1 = appCpuS(data);
    const m1 = await metrics();
    const s = (Date.now() - t0) / 1000;
    const cpuPct = ((cpu1 - cpu0) / s) * 100;
    const layoutsPerS = (m1.LayoutCount - m0.LayoutCount) / s;
    await c.check(`app CPU while a benchmark runs: ${cpuPct.toFixed(2)}% of one core (limit ${BUDGET.runCpuPct}%)`, () => assert.ok(cpu0 > 0 && cpu1 > 0 && cpuPct <= BUDGET.runCpuPct, `CPU seconds read: ${cpu0}, ${cpu1}`));
    await c.check(`window layouts while a benchmark runs: ${layoutsPerS.toFixed(1)}/s (limit ${BUDGET.runLayoutsPerS}/s)`, () => assert.ok(layoutsPerS <= BUDGET.runLayoutsPerS));
    await page.eval('window.gdt.cancelTest(); return true;');
    await wait(3000);
    await c.check('no errors in the window during the run', () => assert.deepEqual(app.errors, []));
  } finally {
    await app.close();
    await wait(1000);
    removeDir(data); removeDir(bin);
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  process.exit(await budgets() ? 1 : 0);
}
