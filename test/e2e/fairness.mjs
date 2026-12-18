// Fair ranking and stalls, in the window: drivers ranked on the benchmarks
// they all have (with a banner saying which), and a run pulled down by stalls
// only it had (a note with a Graph button, marks on the chart).
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { launch, until, checker, wait } from './cdp.mjs';
import { tempDir, removeDir } from '../tmpdir.cjs';

const { ResultsDb } = createRequire(import.meta.url)('../../main/db.cjs');

// 60 s at about `fps`, with an 80 ms frame at each of `stallsAt` seconds.
function frames(fps, stallsAt = [], seed = 1) {
  const ft = [];
  let t = 0;
  const left = [...stallsAt];
  let s = seed;
  while (t < 60000) {
    s = (s * 16807) % 2147483647;
    const f = left.length && t >= left[0] * 1000 ? (left.shift(), 80) : (1000 / fps) * (0.97 + (s / 2147483647) * 0.06);
    ft.push(f);
    t += f;
  }
  return ft;
}

function seed(dir) {
  const db = new ResultsDb(path.join(dir, 'results.db'));
  let at = Date.UTC(2026, 11, 1, 12);
  const add = (version, key, fps, stallSets) => {
    const sid = db.startSession(version, 'NVIDIA GeForce RTX 5080');
    stallSets.forEach((stalls, i) => {
      const ft = frames(fps, stalls, i + 7);
      const sorted = [...ft].sort((a, b) => a - b);
      const pct = (p) => sorted[Math.floor((p / 100) * (sorted.length - 1))];
      db.insertRun({
        sessionId: sid, driverVersion: version, benchKey: key, benchName: key === 'extra@2560x1440' ? 'Extra · 2560×1440' : `Bench ${key[0].toUpperCase()} · 2560×1440`,
        runIndex: i + 1, isWarmup: false, valid: true, startedAt: (at += 60000), capped: false, utilAvg: 99,
        frames: ft.length, avgFps: (ft.length * 1000) / ft.reduce((a, b) => a + b, 0), p1Low: 1000 / pct(99), p01Low: 1000 / pct(99.9),
        p1LowAvg: 1000 / pct(99), p01LowAvg: 1000 / pct(99.9), minFps: 1000 / sorted.at(-1), maxFps: 1000 / sorted[0], longestFrameMs: sorted.at(-1), spikes: 0, frameTimes: ft,
      });
    });
  };
  const clean = [[], [], []];
  add('600.00', 'a@2560x1440', 300, clean);
  add('600.00', 'b@2560x1440', 200, clean);
  add('600.00', 'extra@2560x1440', 100, clean);
  // Run 2 here stalls 70 times the other runs don't: its 0.1% low falls far below theirs.
  add('610.00', 'a@2560x1440', 306, [[], Array.from({ length: 70 }, (_, i) => 5 + i * 0.7), []]);
  add('610.00', 'b@2560x1440', 204, clean);
  add('610.00', 'extra@2560x1440', 160, clean);
  add('620.00', 'a@2560x1440', 303, clean);
  add('620.00', 'b@2560x1440', 202, clean);
  db.setSetting('baseline', '600.00');
  db.close();
}

export async function fairness() {
  const c = checker('fairness');
  const dir = tempDir('fair');
  seed(dir);
  const app = await launch(dir, { port: 9363 });
  const { page } = app;
  const text = (sel) => page.eval(`return document.querySelector(${JSON.stringify(sel)})?.textContent.replace(/\\s+/g, ' ').trim() ?? null`);
  try {
    await until(page, "return document.querySelector('[data-expand=\"610.00\"]')", 20000, 'the leaderboard');
    await c.check('the banner says which benchmarks drivers are ranked on, and what is left out', async () => {
      const t = await text('[data-ranking]');
      assert.match(t, /Drivers are ranked on the 2 benchmarks they all have: Bench A · 2560×1440 and Bench B · 2560×1440\./);
      assert.match(t, /Extra · 2560×1440 isn’t in the ranking: 620\.00 hasn’t run it\./);
    });
    await c.check('a driver’s extra benchmark doesn’t lift its rank', async () => {
      const order = await page.eval("return [...document.querySelectorAll('#page-leaderboard tbody tr[data-expand]')].map((r) => r.dataset.expand)");
      // 610.00 is 2% ahead on A and B but 60% ahead on Extra: ranked on A and B only, it's level with 620.00's 1–1.5%.
      assert.equal(order.at(-1), '600.00');
      const score = await text('tr[data-expand="610.00"] .score-cell');
      assert.ok(Number.parseFloat(score) < 110, `score ${score} would be ~120 with Extra counted`);
    });
    await c.check('the extra benchmark shows its result, marked not ranked', async () => {
      await page.eval("document.querySelector('[data-expand=\"610.00\"]').click(); return true;");
      await until(page, "return document.querySelector('tr.note-row')", 10000, 'the driver details');
      const rows = await page.eval("return [...document.querySelectorAll('tr.detail tbody tr')].map((r) => r.textContent.replace(/\\s+/g, ' '))");
      assert.ok(rows.some((r) => /Extra · 2560×1440.*not ranked/.test(r)), rows.join('\n'));
    });
    await c.check('a run with stalls only it had gets a note and a Graph button', async () => {
      const t = await text('tr.note-row');
      assert.match(t, /In run 2, the 0\.1% low \([\d.]+\) is well below the other runs’ \(\d+(–\d+)?\)\. It had \d+ stalls the other runs didn’t \(at 0:05, 0:05, 0:06, 0:07 …, up to 80 ms\)/);
      assert.match(t, /The score uses the median of the runs, so this one run doesn’t change it\./);
      assert.match(t, /Graph of run 2/);
    });
    await c.check('the graph marks the slow frames only this run had as stutters', async () => {
      await page.eval("document.querySelector('tr.note-row [data-graph-run]').click(); return true;");
      await until(page, "return document.querySelector('[data-graph=\"610.00\"] svg.chart-line')", 10000, 'the chart');
      const marks = await page.eval("return document.querySelectorAll('[data-graph=\"610.00\"] svg.chart-line path.stall-mark').length");
      assert.ok(marks > 10, `stutter marks: ${marks}`);
      const t = await text('[data-graph="610.00"]');
      // 70 single slow frames, each on its own (bursts counting once is in test/v108.test.cjs).
      const stutters = Number((/610\.00: (\d+) stutters?\./.exec(t) || [])[1]);
      const slowFrames = Number((/Unknown\s*(\d+)/.exec(await text('[data-graph="610.00"] table.causes')) || [])[1]);
      assert.ok(stutters === 70 && slowFrames === 70, `${stutters} stutters from ${slowFrames} slow frames`);
      assert.doesNotMatch(t, /benchmark’s own scene/, 'nothing at the same spot in the other runs');
      assert.match(await text('[data-graph="610.00"] table.causes'), /Unknown\s*\d+\s*At 0:05, 80\.0 ms against a typical [\d.]+ ms: PresentMon gave no GPU numbers for this run\. At 0:06/);
      assert.match(await page.eval("return [...document.querySelectorAll('[data-graph=\"610.00\"] .legend')].map((l) => l.textContent).join(' ')"), /stutter \(hover for its likely cause\)/);
    });
    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));
  } finally {
    await app.close();
    await wait(800);
    removeDir(dir);
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) process.exitCode = (await fairness()) ? 1 : 0;
