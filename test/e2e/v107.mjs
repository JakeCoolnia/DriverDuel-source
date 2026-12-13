// 1.0.7 in the window, on the demo data: What's new, saved test logs (driver
// details and the Run test page after a restart), the "measured differently"
// note and marks, the notification setting, and the driverduel://test link a
// notification click opens.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { launch, until, checker, wait, electronPath, root } from './cdp.mjs';

const req = createRequire(import.meta.url);
const { seed } = req('../tools/seed.cjs');
const { ResultsDb } = req('../../main/db.cjs');
const { version } = req('../../package.json');

export async function v107() {
  const c = checker('v107');
  const data = mkdtempSync(path.join(os.tmpdir(), 'gdt-107-'));
  // An older copy updated to this one: results, and no notes seen yet.
  const { versions } = seed(data, { whatsNewSeen: null });
  const file = path.join(data, 'results.db');
  const db = new ResultsDb(file);
  const [logged, unlogged] = db.listSessions().filter((s) => s.driverVersion === versions[1]).map((s) => s.id).concat(db.listSessions().filter((s) => s.driverVersion === versions[2]).map((s) => s.id));
  db.addLog(logged, Date.now() - 5000, `Testing driver ${versions[1]}`);
  db.addLog(logged, Date.now() - 4000, 'Run 1 · <b>not markup</b>');
  db.addLog(logged, Date.now() - 3000, 'Test finished · 47 min · 12 counted runs');
  // The newest driver measured the 1.0.6 way, the rest the older way.
  db.db.prepare('UPDATE runs SET method = 2 WHERE driver_version = ?').run(versions[versions.length - 1]);
  db.close();
  const setting = (k) => { const d = new ResultsDb(file); try { return d.getSetting(k); } finally { d.close(); } };

  let app = await launch(data, { port: 9371 });
  let ev = (code) => app.page.eval(code);
  try {
    await until(app.page, "return document.querySelector('#page-leaderboard .best')", 20000, 'the leaderboard');

    await c.check('What’s new: a card at the top of the leaderboard with this version’s notes', async () => {
      await until(app.page, "return document.querySelector('#whatsnew')", 10000, 'the card');
      assert.equal(await ev("return document.querySelector('#page-leaderboard').firstElementChild.id"), 'whatsnew');
      assert.match(await ev("return document.querySelector('#whatsnew h2').textContent"), new RegExp(`What’s new in DriverDuel ${version.replace(/\./g, '\\.')}`));
      assert.ok(await ev("return document.querySelectorAll('#whatsnew li').length") >= 3);
    });

    await c.check('Got it hides it and remembers this version', async () => {
      await ev("document.querySelector('#whatsnew-ok').click(); return true;");
      await until(app.page, "return !document.querySelector('#whatsnew')", 5000, 'the card to go');
      await wait(300);
      assert.equal(setting('whatsNewSeen'), version);
    });

    await c.check('Settings → Updates shows it again', async () => {
      await ev("document.querySelector('[data-page=\"settings\"]').click(); return true;");
      await until(app.page, "return document.querySelector('#whatsnew-show')", 5000, 'the link');
      await ev("document.querySelector('#whatsnew-show').click(); return true;");
      await until(app.page, "return document.querySelector('#page-leaderboard.active #whatsnew')", 5000, 'the card on the leaderboard');
      await ev("document.querySelector('#whatsnew-ok').click(); return true;");
    });

    await c.check('measured differently: a note naming the drivers, and a mark on their benchmarks', async () => {
      const note = await until(app.page, "return document.querySelector('[data-methods]')?.textContent", 5000, 'the note');
      assert.match(note, /Some results were measured differently/);
      assert.match(note, new RegExp(`${versions[0].replace('.', '\\.')}.*measured only the older way`));
      await ev(`document.querySelector('[data-expand="${versions[0]}"]').click(); return true;`);
      const marks = await until(app.page, `return [...document.querySelectorAll('[data-expand="${versions[0]}"] + tr .badge')].map((b) => b.textContent).filter((t) => t.startsWith('measured')).length`, 10000, 'the marks');
      assert.ok(marks >= 1, `marks: ${marks}`);
      await ev(`document.querySelector('[data-expand="${versions[0]}"]').click(); return true;`);
    });

    await c.check('a test’s saved log opens in driver details, as text, with Copy', async () => {
      await ev(`document.querySelector('[data-expand="${versions[1]}"]').click(); return true;`);
      await until(app.page, `return document.querySelector('[data-log-open="${logged}"]')`, 10000, 'the Log button');
      await ev(`document.querySelector('[data-log-open="${logged}"]').click(); return true;`);
      const text = await until(app.page, "return document.querySelector('.saved-log')?.textContent", 10000, 'the log');
      assert.match(text, /Testing driver/);
      assert.match(text, /<b>not markup<\/b>/, 'shown as text');
      assert.equal(await ev("return document.querySelectorAll('.saved-log div').length"), 3);
      await ev("document.querySelector('[data-log-copy]').click(); return true;");
      await until(app.page, "return document.querySelector('[data-log-msg]')?.textContent === 'Copied.'", 5000, 'Copied.');
      await ev("document.querySelector('[data-log-close]').click(); return true;");
      await until(app.page, "return !document.querySelector('.saved-log')", 5000, 'the log to close');
    });

    await c.check('a test from before 1.0.7 says it has no log', async () => {
      await ev(`document.querySelector('[data-expand="${versions[2]}"]').click(); return true;`);
      await until(app.page, `return document.querySelector('[data-tests="${versions[2]}"] [data-test-row="${unlogged}"]')`, 10000, 'its tests');
      assert.match(await ev(`return document.querySelector('[data-test-row="${unlogged}"]').textContent`), /no log/);
    });

    await c.check('Run test page: the last test’s log after a restart', async () => {
      const log = await until(app.page, "return document.querySelector('#log')?.textContent", 5000, 'the log');
      assert.match(log, /Test finished · 47 min/);
      assert.match(await ev("return document.querySelector('#log').previousElementSibling.textContent"), /the last test/);
    });

    await c.check('Settings → Notifications: on by default, and turning it off is saved', async () => {
      await ev("document.querySelector('[data-page=\"settings\"]').click(); return true;");
      assert.equal(await ev("return document.querySelector('#notify-finish').checked"), true);
      await ev("const b = document.querySelector('#notify-finish'); b.click(); return true;");
      await wait(400);
      assert.equal(setting('notifyOnFinish'), false);
    });

    const active = "return document.querySelector('.page.active').id";
    await c.check('a notification click (driverduel://test, a second copy): the open window shows Run test, the copy closes', async () => {
      await ev("document.querySelector('[data-page=\"leaderboard\"]').click(); return true;");
      const second = spawn(electronPath, ['.', '--data-dir', data, 'driverduel://test'], { cwd: root, stdio: 'ignore' });
      const code = await new Promise((r) => { const t = setTimeout(() => r('still running'), 20000); second.on('exit', (c2) => { clearTimeout(t); r(c2); }); });
      assert.equal(code, 0, 'the second copy closed');
      await until(app.page, `${active} === 'page-test'`, 5000, 'Run test shown');
    });

    await c.check('a second copy without the link leaves the page alone', async () => {
      await ev("document.querySelector('[data-page=\"drivers\"]').click(); return true;");
      const second = spawn(electronPath, ['.', '--data-dir', data, 'driverduel://other'], { cwd: root, stdio: 'ignore' });
      await new Promise((r) => second.on('exit', r));
      await wait(800);
      assert.equal(await ev(active), 'page-drivers');
    });

    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));

    // Opened again: no card (already seen).
    await app.close();
    app = await launch(data, { port: 9371 });
    ev = (code) => app.page.eval(code);
    await c.check('opened again: no What’s new card', async () => {
      await until(app.page, "return document.querySelector('#page-leaderboard .best')", 20000, 'the leaderboard');
      await wait(800);
      assert.equal(await ev("return !!document.querySelector('#whatsnew')"), false);
    });

    // Started by a notification click with no window open: opens on Run test.
    await app.close();
    app = await launch(data, { port: 9371, args: ['driverduel://test'] });
    ev = (code) => app.page.eval(code);
    await c.check('started by the link: opens on Run test', async () => {
      await until(app.page, "return document.querySelector('#page-leaderboard .best')", 20000, 'the window');
      await until(app.page, "return document.querySelector('.page.active').id === 'page-test'", 5000, 'Run test shown');
      assert.deepEqual(app.errors, []);
    });
  } finally {
    await app.close();
    await wait(500);
    try { rmSync(data, { recursive: true, force: true }); } catch { /* in use */ }
  }
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) process.exitCode = (await v107()) ? 1 : 0;
