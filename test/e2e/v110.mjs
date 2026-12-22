// 1.1.0 in the window, on the demo data: the Stutter Detection page (sidebar
// item under Leaderboard, overview per driver and benchmark, What to fix, the
// picked one's graph and full Stutters list, the keyboard). In the demo data
// the third driver stutters in Heaven while Discord was busy (test/tools/seed.cjs).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { launch, until, checker, wait } from './cdp.mjs';
import { tempDir, removeDir } from '../tmpdir.cjs';

const req = createRequire(import.meta.url);
const { seed, BENCHES } = req('../tools/seed.cjs');

export async function v110() {
  const c = checker('v110');
  const data = tempDir('110');
  const { versions } = seed(data, { drift: false });
  const stuttery = versions[2];
  const app = await launch(data, { port: 9375 });
  const ev = (code) => app.page.eval(code);
  const page = "document.querySelector('#page-stutters')";
  const drill = "document.querySelector('#stutter-drill')";
  const loaded = async () => (await app.page.send('Page.getResourceTree')).frameTree.resources.map((r) => r.url.split('/').pop());
  try {
    await until(app.page, "return document.querySelector('#page-leaderboard .best')", 20000, 'the leaderboard');

    await c.check('the sidebar has Stutter Detection right under Leaderboard; its code isn’t loaded at start', async () => {
      const nav = await ev("return [...document.querySelectorAll('.nav')].map((n) => n.textContent.trim())");
      assert.deepEqual(nav.slice(0, 2), ['Leaderboard', 'Stutter Detection']);
      assert.ok(!(await loaded()).includes('stutterpage.js'));
    });

    await ev("document.querySelector('[data-page=stutters]').click(); return true;");
    await until(app.page, `return ${page}.querySelector('.fixes')`, 15000, 'the page');

    await c.check('overview: a row per driver and benchmark, the baseline marked, its numbers filled in', async () => {
      const rows = await ev(`return [...${page}.querySelectorAll('tr.pick-row')].map((tr) => [...tr.cells].map((td) => td.textContent.replace(/\\s+/g, ' ').trim()))`);
      assert.equal(rows.length, versions.length * BENCHES.length);
      assert.equal(rows.filter((r) => /Baseline/.test(r[0])).length, BENCHES.length);
      const heaven = rows.find((r) => r[0] === stuttery && /Heaven/.test(r[1]));
      assert.ok(Number(heaven[2]) > 1, `stutters/min ${heaven[2]}`);
      assert.match(heaven[5], /ms\/min$/);
      assert.equal(heaven[6], '3');
      assert.ok(rows.every((r) => !r.includes('…')), 'nothing still pending');
      assert.ok((await loaded()).includes('stutterpage.js'));
    });

    await c.check('What to fix: tips grouped, most stutters first, each with where it happened', async () => {
      const items = await ev(`return [...${page}.querySelectorAll('.fixes li')].map((li) => li.innerText.replace(/\\s+/g, ' ').trim())`);
      assert.match(items[0], /^Close Discord before testing\. 3 stutters · likely cause: a busy program /);
      assert.match(items[0], new RegExp(`${stuttery.replace('.', '\\.')} · Unigine Heaven 4\\.0 · 2560×1440 \\(3\\)`));
      assert.match(items[1], /^Close Steam, or don’t click or type anything until the test ends\. 1 stutter · likely cause: Another window/);
    });

    await c.check('a What to fix link opens that driver and benchmark below: graph and every stutter, with sizes', async () => {
      await ev(`${page}.querySelector('.fixes [data-version]').click(); return true;`);
      await until(app.page, `return ${drill}.querySelector('table.stutters')`, 15000, 'the Stutters list');
      assert.match(await ev(`return ${page}.querySelector('tr.pick-row.active').textContent`), /Heaven/);
      const head = await ev(`return [...${drill}.querySelectorAll('table.stutters th')].map((th) => th.textContent)`);
      assert.deepEqual(head, ['#', 'Run', 'At', 'Frame', 'Size', 'Likely cause', 'Why we think so', 'Fix tip']);
      const rows = await ev(`return [...${drill}.querySelectorAll('tr.stutter-row')].map((tr) => [...tr.cells].map((td) => td.textContent.replace(/\\s+/g, ' ').trim()))`);
      assert.equal(rows.filter((r) => r[4] === 'Big').length, 4);
      assert.ok(rows.some((r) => r[7] === 'Close Discord before testing.'));
      assert.match(await ev(`return ${drill}.querySelector('h3:last-of-type + p').textContent`), /Time lost: [\d.]+ ms\/min/);
      assert.ok(await ev(`return ${drill}.querySelectorAll('.chart text.pin').length`) >= 1, 'numbered on the graph');
    });

    await c.check('a stutter row shows that run on the graph', async () => {
      await ev(`${drill}.querySelector('[data-stutter="2"]').click(); return true;`);
      await until(app.page, `return ${drill}.querySelector('tr.stutter-row.active[data-stutter="2"]')`, 10000, 'row 2 picked');
      assert.equal(await ev(`return ${drill}.querySelector('.chart text.pin.active').textContent`), '2');
    });

    await c.check('keyboard: Enter on an overview row opens it, again closes it', async () => {
      const key = `const tr = [...${page}.querySelectorAll('tr.pick-row')].find((r) => r.textContent.includes('FurMark 2 (Vulkan)')); tr.focus(); tr.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true;`;
      await ev(key);
      await until(app.page, `return ${drill}.querySelector('.graph-card h2') && ${drill}.querySelector('.graph-card h2').textContent.includes('Vulkan')`, 15000, 'Vulkan open');
      await ev(key);
      await until(app.page, `return !${drill}.childElementCount && !${page}.querySelector('tr.pick-row.active')`, 10000, 'closed');
    });

    await c.check('Close on the graph closes it', async () => {
      await ev(`[...${page}.querySelectorAll('tr.pick-row')][0].click(); return true;`);
      await until(app.page, `return ${drill}.querySelector('[data-graph-close]')`, 15000, 'open');
      await ev(`${drill}.querySelector('[data-graph-close]').click(); return true;`);
      await until(app.page, `return !${drill}.childElementCount`, 10000, 'closed');
    });

    // --- Watch a game ---
    const wdrill = "document.querySelector('#watch-drill')";
    await c.check('Watch a game: the card explains it; the watched game is listed apart, with its numbers', async () => {
      const card = await ev("return document.querySelector('#watch-card').innerText");
      assert.match(card, /Watch a game/);
      assert.match(card, /nothing is added to the game and its memory is never read/);
      const rows = await ev(`return [...${page}.querySelectorAll('tr.watch-row')].map((tr) => [...tr.cells].map((td) => td.textContent.replace(/\\s+/g, ' ').trim()))`);
      assert.equal(rows.length, 1);
      assert.equal(rows[0][0], 'Demo Game');
      assert.equal(rows[0][2], versions[versions.length - 1]);
      assert.equal(rows[0][3], 'Not detected');
      assert.equal(rows[0][4], '3 min');
      assert.ok(Number(rows[0][6]) > 1, `stutters/min ${rows[0][6]}`);
      assert.match(rows[0][9], /ms\/min$/);
      // Never on the leaderboard.
      assert.ok(!(await ev("return document.querySelector('#page-leaderboard').textContent")).includes('Demo Game'));
    });

    await c.check('a watched game opens below: graph, pauses left out, its tips said for playing, no Run column', async () => {
      await ev(`${page}.querySelector('tr.watch-row').click(); return true;`);
      await until(app.page, `return ${wdrill}.querySelector('table.stutters')`, 15000, 'the watch’s Stutters list');
      const text = await ev(`return ${wdrill}.innerText`);
      assert.match(text, /Watched · Demo Game/);
      assert.match(text, /1 pause of 2 s or more/);
      assert.match(text, /What to fix\s+Suggestions only/);
      assert.match(text, /Close Discord while you play\./);
      // Deep tracing's verdict on the 40 ms stutter: the Wi-Fi driver, likely.
      assert.match(text, /Driver interrupts: Netwtw14\.sys \(the Wi-Fi driver\)\s+Deep trace, likely: Netwtw14\.sys kept a CPU busy with driver interrupts for 21 ms/);
      assert.match(text, /Update the Wi-Fi driver from the PC or card maker/);
      assert.match(text, /Deep tracing was on/);
      const head = await ev(`return [...${wdrill}.querySelectorAll('table.stutters th')].map((th) => th.textContent)`);
      assert.deepEqual(head, ['#', 'At', 'Frame', 'Size', 'Likely cause', 'Why we think so', 'Fix tip']);
      const big = await ev(`return [...${wdrill}.querySelectorAll('tr.stutter-row')].filter((tr) => tr.cells[3].textContent === 'Big').length`);
      assert.equal(big, 4);
      await ev(`${wdrill}.querySelector('[data-stutter="3"]').click(); return true;`);
      await until(app.page, `return ${wdrill}.querySelector('tr.stutter-row.active[data-stutter="3"]')`, 10000, 'row 3 picked');
    });

    await c.check('frame generation: on, not detected or not known, said in the list and on the opened watch', async () => {
      const shown = `return [${page}.querySelector('tr.watch-row').cells[3].textContent, (${wdrill}.querySelector('[data-frame-gen] .badge') || {}).textContent]`;
      assert.deepEqual(await ev(shown), ['Not detected', 'Frame generation: Not detected']);
      const set = async (v, text) => {
        const db = new DatabaseSync(path.join(data, 'results.db'));
        db.prepare('UPDATE watches SET frame_gen = ?').run(v);
        db.close();
        await ev("document.querySelector('.nav[data-page=\"leaderboard\"]').click(); document.querySelector('.nav[data-page=\"stutters\"]').click(); return true;");
        await until(app.page, `return (${wdrill}.querySelector('[data-frame-gen]') || { textContent: '' }).textContent.startsWith('Frame generation: ${text} ')`, 15000, text);
        assert.deepEqual(await ev(shown), [text, `Frame generation: ${text}`]);
      };
      await set(1, 'On');
      assert.match(await ev(`return ${wdrill}.querySelector('[data-frame-gen]').textContent`), /the FPS includes the generated ones/);
      await set(null, 'Not known');
      await set(0, 'Not detected');
    });

    await c.check('Choose a game lists open windows (read only) and Cancel goes back', async () => {
      await ev("document.querySelector('[data-watch-choose]').click(); return true;");
      await until(app.page, "return document.querySelector('[data-watch-browse]') && !document.querySelector('#watch-card').textContent.includes('Looking for')", 15000, 'the list');
      const own = await ev("return [...document.querySelectorAll('.game-pick b')].map((b) => b.textContent)");
      assert.ok(!own.some((n) => /^(DriverDuel|electron)$/i.test(n)), `not itself: ${own.join(', ')}`);
      await ev("document.querySelector('[data-watch-cancel]').click(); return true;");
      await until(app.page, "return document.querySelector('[data-watch-choose]')", 5000, 'back');
    });

    await c.check('Delete removes a watch (after asking)', async () => {
      await ev(`window.confirm = () => true; ${page}.querySelector('[data-watch-delete]').click(); return true;`);
      await until(app.page, `return !${page}.querySelector('tr.watch-row') && !${wdrill}.childElementCount`, 10000, 'deleted');
      assert.ok(await ev(`return ${page}.querySelector('tr.pick-row')`), 'benchmarks still there');
    });

    await c.check('the leaderboard still works after coming back', async () => {
      await ev("document.querySelector('[data-page=leaderboard]').click(); return true;");
      await until(app.page, "return document.querySelector('#page-leaderboard.active .best')", 10000, 'leaderboard');
    });

    await wait(300);
    await c.check('no errors in the window', () => assert.deepEqual(app.errors, []));
  } finally {
    await app.close();
    removeDir(data);
  }
  return c.done();
}
