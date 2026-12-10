// Retest unsure benchmarks and leaving a test out, in the window with the fake
// tools (the fake nvidia-smi reports driver 617.14). 617.14 has a noisy FurMark
// OpenGL result and a FurMark Vulkan result made noisy by one bad test: leaving
// that test out settles Vulkan, and Retest then reruns only OpenGL.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { launch, until, checker, wait } from './cdp.mjs';
import { buildBin, fakeDataDir, fakeEnv } from '../fake/harness.mjs';

const { ResultsDb } = createRequire(import.meta.url)('../../main/db.cjs');

const GL = 'furmark-gl@2560x1440';
const VK = 'furmark-vk@2560x1440';

function seed(dir) {
  const db = new ResultsDb(path.join(dir, 'results.db'));
  let at = Date.UTC(2026, 11, 1, 12);
  const test = (version, runs) => {
    const sid = db.startSession(version, 'NVIDIA GeForce RTX 5080');
    runs.forEach(([key, fps], i) => db.insertRun({
      sessionId: sid, driverVersion: version, benchKey: key, benchName: key === GL ? 'FurMark 2 (OpenGL) · 2560×1440' : 'FurMark 2 (Vulkan) · 2560×1440',
      runIndex: i % 3 + 1, isWarmup: false, valid: true, startedAt: (at += 60000), capped: false, utilAvg: 99,
      frames: 18000, avgFps: fps, p1Low: fps * 0.95, p01Low: fps * 0.9, p1LowAvg: fps * 0.94, p01LowAvg: fps * 0.88, minFps: fps * 0.8, maxFps: fps * 1.1,
    }));
    db.endSession(sid, 'done');
    return sid;
  };
  test('600.00', [[GL, 300], [GL, 300], [GL, 300], [VK, 280], [VK, 280], [VK, 280]]);
  test('617.14', [[GL, 290], [GL, 305], [GL, 318], [VK, 281], [VK, 280], [VK, 281]]);
  const bad = test('617.14', [[VK, 250], [VK, 252], [VK, 251]]); // something else was using the PC
  db.setSetting('baseline', '600.00');
  db.setSetting('selectedBenchmarks', ['furmark-gl', 'furmark-vk']);
  db.setSetting('runDurationS', 10);
  db.setSetting('warmupDurationS', 0);
  db.setSetting('stabilityPreset', 'off');
  db.close();
  return bad;
}

export async function retest() {
  const bin = buildBin();
  const c = checker('retest');
  const data = fakeDataDir(bin, 'retest');
  const bad = seed(data);
  // Nothing else using the GPU (a file instead of the real reading, so a video
  // playing on this PC doesn't hold the ready check).
  writeFileSync(path.join(data, 'foreground.json'), '[]');
  const app = await launch(data, { port: 9365, args: ['--fake-foreground', path.join(data, 'foreground.json'), '--pretend-admin'], env: fakeEnv(bin, data, 'normal') });
  const { page } = app;
  const ev = (code) => page.eval(code);
  const text = (sel) => ev(`return document.querySelector(${JSON.stringify(sel)})?.textContent.replace(/\\s+/g, ' ').trim() ?? null`);
  const goto = async (p) => { await ev(`document.querySelector('[data-page="${p}"]').click(); return true;`); await wait(400); };
  try {
    await until(page, "return document.querySelector('[data-page=\"test\"]')", 20000, 'the window');
    await c.check('the Run test page lists the unsure benchmarks on the installed driver', async () => {
      await goto('test');
      await until(page, "return document.querySelector('#retest')", 15000, 'the Retest section');
      const t = await text('#retest-card');
      assert.match(t, /On 617\.14: FurMark 2 \(OpenGL\) · 2560×1440 \(its runs disagree[^)]*\), FurMark 2 \(Vulkan\) · 2560×1440 \(its runs disagree[^)]*\)\./);
      assert.match(t, /About \d+ min/);
    });
    await c.check('the driver’s Tests list leaves a test out, and back in', async () => {
      await goto('leaderboard');
      await ev("document.querySelector('[data-expand=\"617.14\"]').click(); return true;");
      await until(page, `return document.querySelector('[data-exclude-test="${bad}"]')`, 10000, 'the Tests list');
      assert.equal(await ev("return document.querySelectorAll('[data-tests] tbody tr').length"), 2);
      await ev(`document.querySelector('[data-exclude-test="${bad}"]').click(); return true;`);
      await until(page, `return document.querySelector('[data-exclude-test="${bad}"]')?.textContent === 'Count again'`, 10000, 'Count again');
      assert.match(await text(`[data-test-row="${bad}"]`), /Left out/);
      // Vulkan isn't noisy any more once the bad test is left out.
      const vk = await ev("return [...document.querySelectorAll('tr.detail tbody tr')].map((r) => r.textContent.replace(/\\s+/g, ' ')).find((r) => r.includes('FurMark 2 (Vulkan)'))");
      assert.doesNotMatch(vk, /noisy/);
      await until(page, "return [...document.querySelectorAll('[data-runs] .badge')].some((b) => b.textContent === 'Left out')", 10000, 'Left out in the runs list');
    });
    await c.check('Retest then only lists what is still unsure', async () => {
      await goto('test');
      await until(page, "return document.querySelector('#retest')", 15000, 'the Retest section');
      const t = await text('#retest-card');
      assert.match(t, /FurMark 2 \(OpenGL\)/);
      assert.doesNotMatch(t, /FurMark 2 \(Vulkan\)/);
    });
    await c.check('Retest these reruns only that benchmark, with its own settings', async () => {
      await ev("document.querySelector('#retest').click(); return true;");
      await until(page, "return /Recording/i.test(document.querySelector('#live')?.textContent || '')", 30000, 'the retest to start');
      await until(page, "return !!document.querySelector('#start-test') && !document.querySelector('#start-test').disabled", 240000, 'the retest to finish');
      const log = readFileSync(path.join(data, 'state', 'fake.log'), 'utf8');
      assert.match(log, /furmark furmark-gl for 22s at 2560x1440/);
      assert.doesNotMatch(log, /furmark furmark-vk/);
      const db = new ResultsDb(path.join(data, 'results.db'));
      const last = Math.max(...db.listSessions().map((s) => s.id));
      const keys = [...new Set(db.listRuns().filter((r) => r.sessionId === last && !r.isWarmup).map((r) => r.benchKey))];
      db.close();
      assert.deepEqual(keys, [GL]);
    });
    await c.check('Count again puts the test back', async () => {
      await goto('leaderboard');
      if (!(await ev(`return !!document.querySelector('[data-exclude-test="${bad}"]')`))) await ev("document.querySelector('[data-expand=\"617.14\"]').click(); return true;");
      await until(page, `return document.querySelector('[data-exclude-test="${bad}"]')`, 10000, 'the Tests list');
      await ev(`document.querySelector('[data-exclude-test="${bad}"]').click(); return true;`);
      await until(page, `return document.querySelector('[data-exclude-test="${bad}"]')?.textContent === 'Leave out'`, 10000, 'Leave out');
    });
    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));
  } finally {
    await app.close();
    await wait(1000);
    for (const d of [data, bin]) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* in use */ }
    }
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) process.exitCode = (await retest()) ? 1 : 0;
