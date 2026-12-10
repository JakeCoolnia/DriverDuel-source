// Benchmark settings: each benchmark's Settings button opens its choices;
// a changed choice is saved, shown as "Custom settings", reaches the benchmark's
// command line and saves results under their own name. Runs against the fake tools.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { until, checker, wait } from './cdp.mjs';
import { buildBin } from '../fake/harness.mjs';
import { open } from './ready.mjs';

const { ResultsDb } = createRequire(import.meta.url)('../../main/db.cjs');

export async function benchsettings() {
  const bin = buildBin();
  const c = checker('benchsettings');
  const ev = (page, code) => page.eval(code);
  const q = (sel) => JSON.stringify(sel);
  let data;
  try {
    const opened = await open(bin, 'bench-settings', [], 9355);
    data = opened.data;
    const { page } = opened.app;
    try {
      await c.check('every benchmark has a Settings button, closed at first', async () => {
        assert.equal(await ev(page, "return document.querySelectorAll('[data-bench-settings]').length"), 4);
        assert.equal(await ev(page, "return document.querySelectorAll('.bench-settings').length"), 0);
      });
      await c.check('Settings opens the choices with the defaults picked', async () => {
        await ev(page, `document.querySelector('[data-bench-settings="furmark-gl"]').click(); return true;`);
        await until(page, "return document.querySelector('.bench-settings')", 3000, 'the settings panel');
        assert.equal(await ev(page, `return document.querySelector(${q('[data-bench-opt="furmark-gl"][data-key="msaa"]')}).value`), 'default');
        assert.match(await ev(page, "return document.querySelector('.bench-settings').textContent"), /Results are saved as FurMark 2 \(OpenGL\) · \d+×\d+\./);
        assert.equal(await ev(page, "return document.querySelector('[data-bench-reset]').disabled"), true);
      });
      await c.check('a changed choice is saved and marked Custom settings', async () => {
        await ev(page, `const s = document.querySelector(${q('[data-bench-opt="furmark-gl"][data-key="msaa"]')}); s.value = '4'; s.dispatchEvent(new Event('change')); return true;`);
        await until(page, "return /Custom settings/.test(document.querySelector('#page-test').textContent)", 5000, 'the Custom settings badge');
        assert.match(await ev(page, "return document.querySelector('.bench-settings').textContent"), /saved as FurMark 2 \(OpenGL\) · \d+×\d+ · 4× MSAA/);
        assert.deepEqual(await ev(page, 'return window.gdt.state().then((s) => s.settings.benchSettings)'), { 'furmark-gl': [{ msaa: '4' }] });
      });
      await c.check('Reset to defaults clears it', async () => {
        await ev(page, "document.querySelector('[data-bench-reset]').click(); return true;");
        await until(page, "return !/Custom settings/.test(document.querySelector('#page-test').textContent)", 5000, 'the badge to go');
        assert.deepEqual(await ev(page, 'return window.gdt.state().then((s) => s.settings.benchSettings)'), {});
      });
      await c.check('the test runs with the changed settings and saves them under their own name', async () => {
        await ev(page, `const s = document.querySelector(${q('[data-bench-opt="furmark-gl"][data-key="msaa"]')}); s.value = '4'; s.dispatchEvent(new Event('change')); return true;`);
        await until(page, "return /Custom settings/.test(document.querySelector('#page-test').textContent)", 5000, 'the badge');
        await ev(page, `const s = document.querySelector(${q('[data-bench-opt="furmark-gl"][data-key="res"]')}); s.value = '1920x1080'; s.dispatchEvent(new Event('change')); return true;`);
        await until(page, `return document.querySelector(${q('[data-bench-opt="furmark-gl"][data-key="res"]')})?.value === '1920x1080'`, 5000, 'the resolution');
        // Short runs: the length doesn't matter here, and each FurMark run adds 12 s.
        await ev(page, 'return window.gdt.updateSettings({ runDurationS: 10 }).then(() => true)');
        await ev(page, "document.querySelector('#start-test').click(); return true;");
        await until(page, "return /Recording/i.test(document.querySelector('#live')?.textContent || '')", 30000, 'the run to start');
        assert.equal(await ev(page, `return document.querySelector(${q('[data-bench-opt="furmark-gl"][data-key="msaa"]')})?.disabled ?? true`), true, 'choices are locked while running');
        // The whole test's bar: shown while it runs, with the time left, and filling up.
        assert.equal(await ev(page, "return document.querySelector('#total').hidden"), false, 'whole-test bar shown');
        assert.match(await ev(page, "return document.querySelector('#total-left').textContent"), /^(About (\d+ min|\d+ h \d\d min) left · done around \d{1,2}:\d\d|Under a minute left)/);
        await until(page, "return /scaleX\\(0\\.(0*[1-9])/.test(document.querySelector('#total-bar').style.transform)", 15000, 'the whole-test bar to move');
        await until(page, "return !!document.querySelector('#start-test') && !document.querySelector('#start-test').disabled", 300000, 'the test to finish');
        assert.equal(await ev(page, "return document.querySelector('#total').hidden"), true, 'whole-test bar hidden after the test');
        const log = readFileSync(path.join(data, 'state', 'fake.log'), 'utf8');
        assert.match(log, /furmark furmark-gl for \d+s at 1920x1080 msaa 4/);
        assert.doesNotMatch(log, /furmark furmark-gl for \d+s at (?!1920x1080 msaa 4)/);
        const db = new ResultsDb(path.join(data, 'results.db'));
        const keys = [...new Set(db.listRuns().map((r) => `${r.benchKey} | ${r.benchName}`))];
        db.close();
        assert.deepEqual(keys, ['furmark-gl@1920x1080~msaa=4 | FurMark 2 (OpenGL) · 1920×1080 · 4× MSAA']);
      });
      await c.check('Add another set starts as a copy that runs once, until it differs', async () => {
        await ev(page, `document.querySelector('[data-bench-add="furmark-gl"]').click(); return true;`);
        await until(page, `return document.querySelectorAll('[data-bench-opt="furmark-gl"][data-key="msaa"]').length === 2`, 5000, 'a second set');
        assert.match(await ev(page, "return document.querySelector('.bench-settings').textContent"), /The same as set 1, so it runs once/);
        await ev(page, `const s = document.querySelector('[data-bench-opt="furmark-gl"][data-set="1"][data-key="msaa"]'); s.value = 'default'; s.dispatchEvent(new Event('change')); return true;`);
        await until(page, "return /2 sets of settings/.test(document.querySelector('#page-test').textContent)", 5000, 'the 2 sets badge');
        assert.deepEqual(await ev(page, 'return window.gdt.state().then((s) => s.settings.benchSettings)'), { 'furmark-gl': [{ res: '1920x1080', msaa: '4' }, { res: '1920x1080' }] });
        assert.match(await ev(page, "return document.querySelector('.bench-summary').textContent"), /Once per set: 1920×1080 · 4× MSAA \| 1920×1080/);
      });
      await c.check('the test runs the benchmark once per set, each saved under its own name', async () => {
        await ev(page, 'return window.gdt.updateSettings({ runDurationS: 10 }).then(() => true)');
        await ev(page, "document.querySelector('#start-test').click(); return true;");
        await until(page, "return /Recording/i.test(document.querySelector('#live')?.textContent || '')", 30000, 'the run to start');
        await until(page, "return !!document.querySelector('#start-test') && !document.querySelector('#start-test').disabled", 300000, 'the test to finish');
        const log = readFileSync(path.join(data, 'state', 'fake.log'), 'utf8');
        assert.match(log, /furmark furmark-gl for 22s at 1920x1080\n/);
        assert.match(log, /furmark furmark-gl for 22s at 1920x1080 msaa 4/);
        const db = new ResultsDb(path.join(data, 'results.db'));
        const keys = [...new Set(db.listRuns().filter((r) => r.sessionId === 2 && !r.isWarmup).map((r) => r.benchKey))];
        db.close();
        assert.deepEqual(keys, ['furmark-gl@1920x1080~msaa=4', 'furmark-gl@1920x1080']);
      });
      await c.check('no errors in the window', () => assert.deepEqual(opened.app.errors, []));
    } finally {
      await opened.app.close();
    }
  } finally {
    await wait(1000);
    for (const d of [data, bin].filter(Boolean)) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* in use */ }
    }
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replaceAll('\\', '/')}`) process.exitCode = (await benchsettings()) ? 1 : 0;
