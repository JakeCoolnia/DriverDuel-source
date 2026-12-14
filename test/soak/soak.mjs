// Soak test: two things at once for a long time, memory sampled throughout.
//  A. The real test code running stress legs back to back against the fake
//     tools (command-line mode): the main process's private memory and
//     handles must level off, and no fake processes may pile up.
//  B. The window receiving a long test's worth of live updates (progress,
//     live FPS, log lines, new results) through the real IPC channels, with
//     a frame-time graph opened now and then: heap, DOM nodes and listeners
//     must level off.
// Growth is judged from the 25% mark to the end, and only for runs of 2 hours
// or more (shorter runs report numbers but don't judge them).
//   node test/soak/soak.mjs --minutes 120
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { electronPath, root, launch, until, measure, mainMemory, wait } from '../e2e/cdp.mjs';
import { buildBin, leftovers, fakeDataDir, fakeEnv } from '../fake/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { seed } = createRequire(import.meta.url)('../tools/seed.cjs');
const argMin = process.argv.indexOf('--minutes');
const MINUTES = argMin >= 0 ? Number(process.argv[argMin + 1]) : 120;
const JUDGE = MINUTES >= 120;
const outDir = path.join(here, 'output');
mkdirSync(outDir, { recursive: true });

function procInfo(pid) {
  const ps = `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { '{0}|{1}' -f [math]::Round($p.PrivateMemorySize64 / 1MB, 1), $p.HandleCount }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).stdout.trim();
  if (!r) return null;
  const [mb, handles] = r.split('|').map(Number);
  return { mb, handles };
}

function appPrivateMB(dataDir) {
  const q = dataDir.replace(/'/g, "''");
  const ps = `$p = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${q}*' }; [math]::Round((($p | Measure-Object -Property PrivatePageCount -Sum).Sum) / 1MB, 1)`;
  return Number(spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).stdout.trim());
}

// Growth per hour between the 25% mark and the end (least squares).
function slopePerHour(samples, key) {
  const pts = samples.slice(Math.floor(samples.length / 4)).filter((s) => Number.isFinite(s[key]));
  if (pts.length < 3) return NaN;
  const n = pts.length;
  const mx = pts.reduce((a, p) => a + p.min, 0) / n;
  const my = pts.reduce((a, p) => a + p[key], 0) / n;
  let num = 0;
  let den = 0;
  for (const p of pts) { num += (p.min - mx) * (p[key] - my); den += (p.min - mx) ** 2; }
  return den ? (num / den) * 60 : 0;
}

// --- A: stress legs against the fake tools -------------------------------------
async function soakMain(endAt, samples) {
  const bin = buildBin();
  const dir = fakeDataDir(bin, 'soak');
  // Three legs that together fill the time.
  const legS = Math.max(60, Math.floor((MINUTES * 60 - 60) / 3));
  const out = path.join(dir, 'out.jsonl');
  const p = spawn(electronPath, ['.', '--cli', '--data-dir', dir, '--out', out, '--stability', String(legS), '--stress-heaven'], { cwd: root, env: fakeEnv(bin, dir, 'normal'), stdio: 'ignore' });
  const exited = new Promise((r) => p.on('exit', r));
  const t0 = Date.now();
  let done = false;
  exited.then(() => { done = true; });
  while (!done && Date.now() < endAt + 120000) {
    const info = procInfo(p.pid);
    const fakes = leftovers(bin).length;
    if (info) samples.push({ min: (Date.now() - t0) / 60000, mb: info.mb, handles: info.handles, fakes });
    await Promise.race([wait(30000), exited]);
  }
  if (!done) spawnSync('taskkill.exe', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
  await wait(2000);
  const left = leftovers(bin);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'results.db'), { readOnly: true });
  const legs = db.prepare('SELECT result, ran_s FROM stability_legs').all();
  db.close();
  try { rmSync(dir, { recursive: true, force: true }); rmSync(bin, { recursive: true, force: true }); } catch { /* in use */ }
  return { legs, left };
}

// --- B: a long test's updates into the window ----------------------------------
async function soakWindow(endAt, samples) {
  const data = mkdtempSync(path.join(os.tmpdir(), 'gdt-soakwin-'));
  seed(data);
  const app = await launch(data, { port: 9351, inspect: 9352 });
  const { page, main } = app;
  await until(page, "return document.querySelector('#page-leaderboard .best')", 20000);
  // From the main process: the same channels a real test uses.
  const feed = `(() => {
    const { BrowserWindow } = process.mainModule.require('electron');
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    const t0 = Date.now();
    let n = 0;
    wc.send('run:progress', { at: Date.now(), phase: 'start', benches: [], stressLegS: 3600 });
    globalThis.__soak = setInterval(() => {
      n++;
      const el = Math.round((Date.now() - t0) / 1000);
      wc.send('run:progress', { at: Date.now(), phase: 'live', benchName: 'Soak', runIndex: 1, isWarmup: false, elapsedS: el, fps: 300 + (n % 7), recording: true, stats: { min: 290, avg: 301, max: 312 }, done: false });
      if (n % 2 === 0) wc.send('run:progress', { at: Date.now(), phase: 'stress', benchName: 'FurMark 2 (OpenGL) · 2560×1440', index: 1, count: 3, elapsedS: el % 3600, durationS: 3600, fps: 320, temp: 70, clock: 2790, power: 340, hitches: 0, problems: 0 });
      if (n % 2 === 0) wc.send('run:log', { at: Date.now(), message: 'Soak log line ' + n });
      if (n % 60 === 0) wc.send('run:result', { benchName: 'Soak', valid: true });
      if (n % 300 === 0) wc.send('run:stability', { result: 'pass' });
    }, 1000);
    return true;
  })()`;
  await main.send('Runtime.evaluate', { expression: feed, returnByValue: true });
  const t0 = Date.now();
  let i = 0;
  while (Date.now() < endAt) {
    await wait(60000);
    i++;
    // Every 5 minutes, look at results while the updates keep coming.
    if (i % 5 === 0) {
      await page.eval(`document.querySelector('[data-page="leaderboard"]').click();
        const r = document.querySelector('[data-expand="614.09"]'); if (!document.querySelector('[data-graph-open="614.09"]')) r.click(); return true;`);
      await until(page, "return document.querySelector('[data-graph-open=\"614.09\"]')");
      await page.eval("document.querySelector('[data-graph-open=\"614.09\"]').click(); return true;");
      await wait(1500);
      await page.eval("const c = document.querySelector('[data-graph-close]'); if (c) c.click(); document.querySelector('[data-expand=\"614.09\"]').click(); document.querySelector('[data-page=\"test\"]').click(); return true;");
    }
    const r = await measure(page);
    const m = await mainMemory(main);
    // Where the nodes are (2026-12-14: a 2 h soak grew 2600 nodes from minute 42
    // that a replay at 100× speed didn't): elements on each page, log lines, and
    // whether the window was hidden, unfocused, or had Windows accessibility on.
    const d = await page.eval(`const pages = {}; for (const p of document.querySelectorAll('[id^="page-"]')) pages[p.id.slice(5)] = p.getElementsByTagName('*').length;
      const log = document.getElementById('log');
      return { elements: document.getElementsByTagName('*').length, pages, logLines: log ? log.childElementCount : null, logs: document.querySelectorAll('.log').length, hidden: document.hidden, focus: document.hasFocus() };`);
    const ax = await main.send('Runtime.evaluate', { expression: "process.mainModule.require('electron').app.isAccessibilitySupportEnabled()", returnByValue: true });
    samples.push({ min: (Date.now() - t0) / 60000, heapMB: r.heapMB, nodes: r.nodes, listeners: r.listeners, mainHeapMB: m.heapMB, totalMB: appPrivateMB(data), ...d, accessibility: ax.result.value });
  }
  await main.send('Runtime.evaluate', { expression: 'clearInterval(globalThis.__soak)' });
  const errors = [...app.errors];
  await app.close();
  try { rmSync(data, { recursive: true, force: true }); } catch { /* in use */ }
  return { errors };
}

console.log(`Soak test: ${MINUTES} min${JUDGE ? '' : ' (under 2 h: numbers only, growth not judged)'}`);
const endAt = Date.now() + MINUTES * 60000;
const mainSamples = [];
const winSamples = [];
const [a, b] = await Promise.all([soakMain(endAt, mainSamples), soakWindow(endAt, winSamples)]);
writeFileSync(path.join(outDir, 'soak.json'), JSON.stringify({ minutes: MINUTES, main: mainSamples, window: winSamples, legs: a.legs }, null, 1));

const first = (arr) => arr[Math.floor(arr.length / 4)] || arr[0];
const last = (arr) => arr[arr.length - 1];
const checks = [];
const check = (label, ok, judged = true) => checks.push({ label, ok: ok || (!JUDGE && judged) });
const m0 = first(mainSamples);
const m1 = last(mainSamples);
const w0 = first(winSamples);
const w1 = last(winSamples);
const mainSlope = slopePerHour(mainSamples, 'mb');
const handleSlope = slopePerHour(mainSamples, 'handles');
check(`stress legs: ${a.legs.map((l) => `${l.result} ${Math.round(l.ran_s / 60)} min`).join(', ')}`, a.legs.length === 3 && a.legs.every((l) => l.result === 'pass'), false);
check(`test process memory ${m0.mb} → ${m1.mb} MB (${mainSlope.toFixed(1)} MB/h after warm-up)`, mainSlope < 10);
check(`test process handles ${m0.handles} → ${m1.handles} (${handleSlope.toFixed(0)}/h)`, handleSlope < 50);
check(`fake processes running at once: at most ${Math.max(...mainSamples.map((s) => s.fakes))}; left after: ${a.left.length}`, a.left.length === 0 && Math.max(...mainSamples.map((s) => s.fakes)) <= 12, false);
check(`window heap ${w0.heapMB.toFixed(2)} → ${w1.heapMB.toFixed(2)} MB (${slopePerHour(winSamples, 'heapMB').toFixed(2)} MB/h)`, slopePerHour(winSamples, 'heapMB') < 1);
// Nodes only from samples while the window was shown: hidden (minimized, or
// covered by a full-screen game), Chromium keeps removed log lines until it
// next draws, up to about 2 700 more nodes, and frees them when shown again
// (2026-12-14). Elements on the page are judged either way.
const seen = winSamples.slice(Math.floor(winSamples.length / 4)).filter((x) => !x.hidden);
const v0 = seen[0];
const v1 = seen[seen.length - 1];
check(`window elements ${w0.elements} → ${w1.elements} (log lines ${w0.logLines} → ${w1.logLines})`, w1.elements - w0.elements < 150);
if (seen.length >= 3) check(`window DOM nodes while shown ${v0.nodes} → ${v1.nodes}${winSamples.some((x) => x.accessibility) ? `, Windows accessibility on from minute ${Math.round(winSamples.find((x) => x.accessibility).min)}` : ''}`, v1.nodes - v0.nodes < 300);
else check(`window DOM nodes: not judged, the window was hidden in ${winSamples.length - seen.length} of the judged samples (covered or minimized)`, true, false);
check(`window listeners ${w0.listeners} → ${w1.listeners}`, w1.listeners - w0.listeners <= 10);
check(`main process heap ${w0.mainHeapMB.toFixed(1)} → ${w1.mainHeapMB.toFixed(1)} MB`, slopePerHour(winSamples, 'mainHeapMB') < 2);
check(`all app processes ${w0.totalMB} → ${w1.totalMB} MB (${slopePerHour(winSamples, 'totalMB').toFixed(1)} MB/h)`, slopePerHour(winSamples, 'totalMB') < 15);
check(`no errors in the window${b.errors.length ? `: ${b.errors.slice(0, 3).join(' / ')}` : ''}`, b.errors.length === 0, false);
for (const c of checks) console.log(`  ${c.ok ? '✓' : '✕'} ${c.label}`);
const failed = checks.filter((c) => !c.ok).length;
console.log(`soak: ${checks.length - failed} of ${checks.length} passed · samples in test/soak/output/soak.json`);
process.exit(failed ? 1 : 0);
