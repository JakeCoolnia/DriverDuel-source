// Screenshot comparisons of every page and the step 4 charts, on fixed demo
// data, so a layout break shows up as a failed test with a diff image.
//
//   node test/visual/visual.mjs            compare (fails if a shot changed by more than 0.6%)
//   node test/visual/visual.mjs --update   save new reference shots after a deliberate change
// Reference shots: test/visual/baseline/ · this run and diffs: test/visual/output/
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, until, screenshot, wait, electronPath } from '../e2e/cdp.mjs';
import { tempDir, removeDir } from '../tmpdir.cjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const UPDATE = process.argv.includes('--update');
const LIMIT = 0.006;
const baseDir = path.join(here, 'baseline');
const outDir = path.join(here, 'output');
const { seed } = createRequire(import.meta.url)('../tools/seed.cjs');
const { ResultsDb } = createRequire(import.meta.url)('../../main/db.cjs');
// Shots of pages that show this PC itself: the tools it has installed, and on
// Run test also its NVIDIA driver and whether the app runs as admin. GitHub's
// test machines have no tools, no NVIDIA card and run as admin, so there these
// are taken but not compared (settings-missing-tools still is).
const PC_SPECIFIC = /^(run-test|small-test|settings|run-test-missing-tools|fullscreen-run-test|theme-\w+-(run-test|settings))$/;
const onCi = !!process.env.CI;

// A fixed resolution: by default it's the monitor's, which differs between PCs.
// A saved log for 614.09's test (fixed times, so the shots match every time).
const LOG = ['Testing driver 614.09 on NVIDIA GeForce RTX 5080', 'Warming up: FurMark 2 (OpenGL) · 2560×1440 for 60 s',
  'FurMark 2 (OpenGL) · 2560×1440 run 1: counted from 0.4 s after its start signal, once frames were steady', 'Run 1 · 36.7 FPS average · 34.3 1% low',
  'FurMark 2 (OpenGL) · 2560×1440 run 2: counted from 0.5 s after its start signal, once frames were steady', 'Run 2 · 36.6 FPS average · 34.2 1% low',
  'Left alone, starting Unigine Heaven 4.0 · 2560×1440', 'Brought DriverDuel to the front, so Unigine Heaven 4.0 can open full screen.',
  'Test finished · 47 min · 12 counted runs · stress test passed'];
function addLog(dir) {
  const db = new ResultsDb(path.join(dir, 'results.db'));
  const s = db.listSessions().find((x) => x.driverVersion === '614.09');
  LOG.forEach((m, i) => db.addLog(s.id, s.startedAt + i * 61000, m));
  db.close();
}

function pinResolution(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new ResultsDb(path.join(dir, 'results.db'));
  db.setSetting('width', 2560);
  db.setSetting('height', 1440);
  db.close();
}

export async function visual({ update = UPDATE } = {}) {
  mkdirSync(baseDir, { recursive: true });
  removeDir(outDir);
  mkdirSync(outDir, { recursive: true });
  const data = tempDir('visual');
  seed(data);
  pinResolution(data);
  addLog(data);
  const app = await launch(data, { port: 9343 });
  const { page } = app;
  const shots = [];
  const shoot = async (name) => {
    await wait(250);
    const file = path.join(outDir, `${name}.png`);
    writeFileSync(file, await screenshot(page));
    shots.push(name);
  };
  const go = (p) => page.eval(`document.querySelector('[data-page="${p}"]').click(); document.querySelector('.page.active').style.marginTop = ''; document.querySelector('main').scrollTop = 0; return true;`);
  // What's above can be part of a pixel taller on another PC (its tools, admin or not),
  // which rounds some lines 1 px lower: the part is taken off, so the shot starts on a whole pixel.
  const scrollTo = (sel) => page.eval(`const e = document.querySelector(${JSON.stringify(sel)}), p = e.closest('.page');
    p.style.marginTop = '';
    e.scrollIntoView({ block: 'start' });
    const top = e.getBoundingClientRect().top;
    p.style.marginTop = (parseFloat(getComputedStyle(p).marginTop) - (top - Math.round(top))) + 'px';
    return true;`);
  try {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
    // Dates and times show in the PC's own time zone and language: the same on every PC here.
    await page.send('Emulation.setTimezoneOverride', { timezoneId: process.env.VISUAL_TZ || 'Australia/Sydney' });
    await page.send('Emulation.setLocaleOverride', { locale: 'en-US' });
    await page.eval("const s = document.createElement('style'); s.textContent = '*{transition:none!important;animation:none!important;caret-color:transparent!important}'; document.head.appendChild(s); return true;");
    await until(page, "return document.querySelector('#page-leaderboard .best')", 20000);
    // The PC’s own mouse can be over the window: away from the charts, or a pop-up is in the picture.
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
    await shoot('leaderboard');
    await scrollTo('.bench-charts');
    await shoot('by-benchmark');
    await page.eval("document.querySelector('[data-expand=\"614.09\"]').click(); return true;");
    await until(page, "return document.querySelector('[data-graph-open=\"614.09\"][data-bench=\"heaven@2560x1440\"]')");
    await page.eval("document.querySelector('[data-graph-open=\"614.09\"][data-bench=\"heaven@2560x1440\"]').click(); return true;");
    await until(page, "return document.querySelector('[data-graph=\"614.09\"] .graph-card')");
    await until(page, "return document.querySelector('[data-stability=\"614.09\"] h2')");
    await scrollTo('[data-expand="614.09"] + tr.detail');
    await shoot('driver-detail');
    // Its runs, each with Leave out and Delete.
    await until(page, "return document.querySelector('[data-runs=\"614.09\"] [data-run-row]')");
    await scrollTo('[data-runs="614.09"]');
    await shoot('driver-runs');
    // Its test's saved log (Tests → Log).
    await page.eval("document.querySelector('[data-tests=\"614.09\"] [data-log-open]').click(); return true;");
    await until(page, "return document.querySelector('.saved-log div')");
    await scrollTo('[data-tests="614.09"]');
    await shoot('test-log');
    await page.eval("document.querySelector('[data-log-close]').click(); return true;");
    await scrollTo('[data-graph="614.09"] .graph-card');
    await shoot('frame-times');
    const r = await page.eval("const b = document.querySelector('[data-graph=\"614.09\"] svg.chart-line').getBoundingClientRect(); return [b.left + b.width * 0.42, b.top + b.height * 0.6];");
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r[0], y: r[1] });
    await shoot('frame-times-hover');
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
    // The frame-time card's one-line stutter summary (1.1.0), then the Stutter
    // Detection page: the overview, a driver and benchmark opened from What to
    // fix with one stutter picked (the graph marks it), and a watched game.
    await scrollTo('[data-graph="614.09"] .stutter-summary');
    await shoot('stutter-summary');
    await go('stutters');
    await until(page, "return document.querySelector('#page-stutters .fixes')", 15000);
    await shoot('stutter-detection');
    await page.eval("document.querySelector('#page-stutters .fixes [data-version]').click(); return true;");
    await until(page, "return document.querySelector('#stutter-drill table.stutters')", 15000);
    await page.eval("document.querySelector('#stutter-drill [data-stutter=\"1\"]').click(); return true;");
    await until(page, "return document.querySelector('#stutter-drill tr.stutter-row.active')");
    await scrollTo('#stutter-drill table.stutters');
    await shoot('stutters');
    await scrollTo('#stutter-drill svg.chart-line');
    await shoot('stutters-graph');
    await page.eval("document.querySelector('#page-stutters tr.watch-row').click(); return true;");
    await until(page, "return document.querySelector('#watch-drill table.stutters')", 15000);
    await scrollTo('#watch-drill .graph-card');
    await shoot('watch-graph');
    await scrollTo('#watch-drill table.stutters');
    await shoot('watch-stutters');
    await go('intro');
    await until(page, "return document.querySelector('#page-intro [data-intro]')");
    await shoot('introduction');
    await scrollTo('[data-intro="folder"]');
    await shoot('introduction-end');
    await go('test');
    await shoot('run-test');
    await go('drivers');
    await shoot('driver-folder');
    await go('settings');
    await shoot('settings');
    await scrollTo('#w-p1Low');
    // The page ends before this field gets to the top: always 208 px down instead.
    await page.eval("document.querySelector('main').scrollBy(0, Math.round(document.querySelector('#w-p1Low').getBoundingClientRect().top) - 208); return true;");
    await shoot('settings-score');
    // What's new, as after an update (Settings → Updates shows it again).
    await page.eval("document.querySelector('#whatsnew-show').click(); return true;");
    await until(page, "return document.querySelector('#page-leaderboard.active #whatsnew')");
    await page.eval("document.querySelector('.page.active').style.marginTop = ''; document.querySelector('main').scrollTop = 0; return true;");
    await shoot('whats-new');
    await page.eval("document.querySelector('#whatsnew-ok').click(); return true;");
    // Full screen on a 2560 × 1440 monitor: pages centred, four charts 2 × 2,
    // Start lined up with the page’s right edge.
    await page.send('Emulation.setDeviceMetricsOverride', { width: 2560, height: 1440, deviceScaleFactor: 1, mobile: false });
    await go('leaderboard');
    await scrollTo('.bench-charts');
    await shoot('fullscreen-leaderboard');
    await go('test');
    await shoot('fullscreen-run-test');
    const geo = await page.eval(`const r = (s) => document.querySelector(s).getBoundingClientRect();
      const m = r('main'), p = r('#page-test'), go = r('#actionbar'), ch = [...document.querySelectorAll('#page-leaderboard .bench-charts > *')];
      return { centred: Math.abs((p.left - m.left) - (m.right - p.right)) < 20, pageW: p.width, startLinedUp: Math.abs(go.right - p.right) < 1 };`);
    for (const [k, v] of Object.entries(geo)) if (v === false) throw new Error(`full screen layout: ${k} is false (${JSON.stringify(geo)})`);
    if (geo.pageW !== 1480) throw new Error(`full screen: page is ${geo.pageW} px wide, not 1480`);
    // The smallest window (one column): nothing cut off or wider than the window.
    // There and at the default size, Start stays in view wherever the page is.
    for (const [width, height] of [[980, 640], [1280, 840]]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      for (const p of ['leaderboard', 'test', 'stutters', 'intro', 'drivers', 'settings']) {
        await go(p);
        await wait(200);
        const wide = await page.eval("return [...document.querySelectorAll('main, .page.active .card, .page.active .table-card')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => `${e.tagName}.${e.className} ${e.scrollWidth} > ${e.clientWidth}`)");
        if (wide.length) throw new Error(`${width} × ${height}, ${p}: wider than its space: ${wide.join(', ')}`);
        if (width === 980 && p !== 'intro' && p !== 'settings') await shoot(`small-${p}`);
      }
      await go('test');
      // The stability dropdown stays beside its text, however long the text is (all three stress tests on).
      const beside = await page.eval("const s = document.querySelector('#stab-preset'), t = s.previousElementSibling, was = t.firstElementChild.textContent; t.firstElementChild.textContent = 'Runs after the benchmarks: FurMark OpenGL, then Vulkan, then Unigine Heaven looped, back to back. '.repeat(2); const ok = s.getBoundingClientRect().left >= t.getBoundingClientRect().right; t.firstElementChild.textContent = was; return ok;");
      if (!beside) throw new Error(`${width} × ${height}: the stability dropdown dropped below its text`);
      for (const y of [0, 300, 99999]) {
        const b = await page.eval(`document.querySelector('main').scrollTop = ${y}; const r = document.querySelector('#start-test').getBoundingClientRect(); return [r.top, r.bottom];`);
        if (b[0] < 0 || b[1] > height) throw new Error(`${width} × ${height}: Start is out of view at scroll ${y} (${b.map(Math.round)})`);
      }
    }
    // Every page in each theme, picked the way you would (Settings → Appearance).
    for (const [theme, accent] of [['light', 'blue'], ['midnight', 'teal'], ['graphite', 'violet']]) {
      await go('settings');
      await page.eval(`document.querySelector('[data-theme-pick="${theme}"]').click(); return true;`);
      await until(page, `return document.documentElement.dataset.theme === '${theme}'`, 5000);
      await page.eval(`document.querySelector('[data-accent-pick="${accent}"]').click(); return true;`);
      await until(page, `return document.documentElement.dataset.accent === '${accent}'`, 5000);
      await go('leaderboard');
      await shoot(`theme-${theme}`);
      await scrollTo('.bench-charts');
      await shoot(`theme-${theme}-charts`);
      await scrollTo('[data-graph="614.09"] .graph-card');
      await shoot(`theme-${theme}-frame-times`);
      await go('stutters');
      await until(page, "return document.querySelector('#page-stutters .fixes')", 15000);
      await wait(300);
      await page.eval("document.querySelector('main').scrollTop = 0; return true;");
      await shoot(`theme-${theme}-stutter-detection`);
      await go('intro');
      await shoot(`theme-${theme}-introduction`);
      await go('test');
      await shoot(`theme-${theme}-run-test`);
      await go('drivers');
      await shoot(`theme-${theme}-driver-folder`);
      await go('settings');
      await shoot(`theme-${theme}-settings`);
    }
  } finally {
    await app.close();
    removeDir(data);
  }

  // A PC with none of the tools installed: Download and Choose… on both pages.
  const bare = tempDir('visual-bare');
  mkdirSync(path.join(bare, 'pf', 'x86'), { recursive: true });
  pinResolution(path.join(bare, 'app'));
  const app2 = await launch(path.join(bare, 'app'), { port: 9343, args: ['--program-files', path.join(bare, 'pf')] });
  try {
    const p2 = app2.page;
    await p2.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
    await p2.eval("const s = document.createElement('style'); s.textContent = '*{transition:none!important;animation:none!important;caret-color:transparent!important}'; document.head.appendChild(s); return true;");
    await until(p2, "return document.querySelector('#page-settings [data-download]')", 20000);
    const shoot2 = async (name) => { await wait(250); writeFileSync(path.join(outDir, `${name}.png`), await screenshot(p2)); shots.push(name); };
    await p2.eval("document.querySelector('[data-page=\"test\"]').click(); document.querySelector('main').scrollTop = 0; return true;");
    await shoot2('run-test-missing-tools');
    await p2.eval("document.querySelector('[data-page=\"settings\"]').click(); document.querySelector('main').scrollTop = 0; return true;");
    await shoot2('settings-missing-tools');
  } finally {
    await app2.close();
    removeDir(bare);
  }

  if (update) {
    for (const n of shots) copyFileSync(path.join(outDir, `${n}.png`), path.join(baseDir, `${n}.png`));
    console.log(`visual: saved ${shots.length} reference screenshots`);
    return 0;
  }
  const skipped = onCi ? shots.filter((n) => PC_SPECIFIC.test(n)) : [];
  if (skipped.length) console.log(`  (not compared on GitHub, they show this PC's tools: ${skipped.join(', ')})`);
  const pairs = shots.filter((n) => !skipped.includes(n) && existsSync(path.join(baseDir, `${n}.png`)))
    .map((n) => ({ name: n, a: path.join(baseDir, `${n}.png`), b: path.join(outDir, `${n}.png`), diff: path.join(outDir, `${n}.diff.png`) }));
  const missing = shots.filter((n) => !existsSync(path.join(baseDir, `${n}.png`)));
  const list = path.join(outDir, 'pairs.json');
  writeFileSync(list, JSON.stringify(pairs));
  spawnSync(electronPath, [path.join(here, 'imgdiff.cjs'), list], { stdio: 'ignore' });
  const res = JSON.parse(readFileSync(`${list}.out`, 'utf8'));
  let failed = 0;
  for (const x of res) {
    const ok = x.share <= LIMIT;
    if (!ok) failed++;
    console.log(`  ${ok ? '✓' : '✕'} ${x.name}: ${(x.share * 100).toFixed(2)}% of pixels changed${ok ? '' : ` (see output/${x.name}.diff.png)`}`);
  }
  for (const n of missing) { failed++; console.log(`  ✕ ${n}: no reference shot (run with --update)`); }
  console.log(`visual: ${res.length - failed + missing.length} of ${shots.length - skipped.length} match`);
  return failed;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  process.exit(await visual() ? 1 : 0);
}
