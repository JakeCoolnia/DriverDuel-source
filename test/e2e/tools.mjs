// Getting the tools: on a PC with none of them installed, every missing tool
// offers Download (its official page, opened in the browser; stubbed here so
// no browser opens) and Choose…, and the app finds a tool once it's installed,
// by Check again or by coming back to the window.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { launch, until, checker, wait, root } from './cdp.mjs';

export async function tools() {
  const data = mkdtempSync(path.join(os.tmpdir(), 'gdt-e2e-tools-'));
  // Empty Program Files folders, so nothing is found.
  const pf = path.join(data, 'pf');
  const pf86 = path.join(pf, 'x86');
  mkdirSync(pf86, { recursive: true });
  const app = await launch(path.join(data, 'app'), { port: 9347, inspect: 9348, args: ['--program-files', pf] });
  const { page, main } = app;
  const c = checker('tools');
  const text = (sel) => page.eval(`const e = document.querySelector(${JSON.stringify(sel)}); return e ? e.textContent : null;`);
  const mainEval = async (expression) => (await main.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
  const touch = (file) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, ''); };

  try {
    await until(page, "return document.querySelector('#page-settings .tool-row')", 20000, 'settings');
    // Record the pages Download would open instead of opening a browser.
    assert.equal(await mainEval(`(() => { const { shell } = process.mainModule.require('electron'); globalThis.__opened = []; shell.openExternal = (u) => { globalThis.__opened.push(u); return Promise.resolve(); }; return true; })()`), true);

    await c.check('settings: every missing tool has Download, Choose… and how to install it', async () => {
      assert.equal(await page.eval("return document.querySelectorAll('#page-settings .badge.bad').length"), 5);
      assert.equal(await page.eval("return document.querySelectorAll('#page-settings [data-download]').length"), 5);
      assert.equal(await page.eval("return document.querySelectorAll('#page-settings .tool-row [data-tool]').length"), 5);
      assert.match(await text('#page-settings'), /PresentMon-2\.x\.x-x64\.exe \(not the \.msi\)/);
      assert.match(await text('#page-settings'), /never downloads or installs anything itself/);
    });

    await c.check('run test: PresentMon banner and each benchmark offer Download', async () => {
      assert.match(await text('#page-test .banner.bad'), /PresentMon wasn’t found/);
      assert.equal(await page.eval("return document.querySelectorAll('#page-test .banner.bad [data-download=\"presentmon\"]').length"), 1);
      const missing = await page.eval("return [...document.querySelectorAll('#page-test .tool-missing')].map((m) => m.textContent)");
      assert.equal(missing.length, 4);
      assert.ok(missing.some((m) => /FurMark 2 isn’t installed/.test(m)));
      assert.ok(missing.some((m) => /Unigine Superposition isn’t installed/.test(m)));
    });

    await c.check('Download opens only the official page, in the browser', async () => {
      await page.eval("document.querySelector('[data-page=\"settings\"]').click(); for (const k of ['presentmon', 'furmark', 'heaven', 'superposition', 'sevenZip']) document.querySelector(`#page-settings [data-download=\"${k}\"]`).click(); return true;");
      await wait(300);
      assert.deepEqual(await mainEval('globalThis.__opened'), [
        'https://github.com/GameTechDev/PresentMon/releases',
        'https://www.geeks3d.com/furmark/downloads/',
        'https://benchmark.unigine.com/heaven',
        'https://benchmark.unigine.com/superposition',
        'https://www.7-zip.org/download.html',
      ]);
      // Anything else is refused.
      assert.equal(await page.eval("return window.gdt.openToolDownload('https://example.com')"), false);
      assert.equal(await page.eval("return window.gdt.openToolDownload('__proto__')"), false);
      assert.equal((await mainEval('globalThis.__opened')).length, 5);
      // The page itself stays put.
      assert.match(await page.eval('return location.href'), /index\.html$/);
    });

    await c.check('Check again finds a tool installed after the app started', async () => {
      touch(path.join(pf, 'Geeks3D', 'FurMark2_x64', 'furmark.exe'));
      await page.eval("document.querySelector('[data-rescan]').click(); return true;");
      await until(page, "return /Found FurMark 2/.test(document.querySelector('#page-settings').textContent)", 5000);
      assert.equal(await page.eval("return document.querySelectorAll('#page-settings .badge.bad').length"), 4);
      assert.match(await text('#tool-msg'), /Still missing: PresentMon, Unigine Heaven 4\.0, Unigine Superposition, 7-Zip/);
      // The FurMark benchmarks can be ticked now.
      assert.equal(await page.eval("return document.querySelectorAll('#page-test .tool-missing').length"), 2);
    });

    await c.check('Add desktop shortcut makes one that opens as admin (in the test folder)', async () => {
      const lnk = path.join(data, 'app', 'desktop', 'DriverDuel.lnk');
      await until(page, "const b = document.querySelector('#add-shortcut'); return b && !b.disabled && b.textContent === 'Add desktop shortcut'", 10000, 'the shortcut button');
      await page.eval("document.querySelector('#add-shortcut').click(); return true;");
      await until(page, "return /It’s on your desktop/.test(document.querySelector('#shortcut-card').textContent)", 30000, 'the shortcut');
      assert.equal(await text('#add-shortcut'), 'Make it again');
      assert.ok(existsSync(lnk), 'shortcut file');
      assert.equal(readFileSync(lnk)[0x15] & 0x20, 0x20, 'run-as-admin flag');
      // It runs Electron with this app's folder.
      const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', `$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}'); $s.TargetPath + '|' + $s.Arguments`], { encoding: 'utf8' });
      // (Whatever the folder is called: GitHub's checkout is named after the repository.)
      const m = /^(.+electron\.exe)\|"(.+)"$/i.exec(r.stdout.trim());
      assert.ok(m, r.stdout.trim());
      assert.equal(path.resolve(m[2]).toLowerCase(), path.resolve(root).toLowerCase());
    });

    await c.check('coming back to the window finds it too', async () => {
      touch(path.join(pf86, 'Unigine', 'Heaven Benchmark 4.0', 'bin', 'Heaven.exe'));
      await page.eval("window.dispatchEvent(new Event('focus')); return true;");
      await until(page, "return document.querySelectorAll('#page-settings .badge.bad').length === 3", 5000);
      assert.equal(await page.eval("return document.querySelectorAll('#page-test .tool-missing').length"), 1);
    });

    await c.check('no errors in the window', async () => {
      assert.deepEqual(app.errors, []);
    });
  } finally {
    await app.close();
    rmSync(data, { recursive: true, force: true });
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  process.exit(await tools() ? 1 : 0);
}
