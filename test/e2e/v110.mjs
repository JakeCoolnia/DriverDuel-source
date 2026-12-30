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
const { ResultsDb } = req('../../main/db.cjs');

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

    await c.check('it opens on the Leaderboard once there are results; the sidebar’s order; code for Stutter Detection, the Introduction and driver details isn’t loaded at start', async () => {
      await wait(500);
      assert.equal(await ev("return document.querySelector('.page.active').id"), 'page-leaderboard');
      const nav = await ev("return [...document.querySelectorAll('.nav')].map((n) => n.textContent.trim())");
      assert.deepEqual(nav, ['Introduction', 'Run test', 'Leaderboard', 'Stutter Detection', 'Driver folder', 'Settings']);
      const code = await loaded();
      assert.ok(!['stutterpage.js', 'intro.js', 'details.js', 'graph.js'].some((f) => code.includes(f)));
    });

    await c.check('Introduction: its four guides, naming buttons and labels that are really on the pages', async () => {
      const intro = "document.querySelector('#page-intro')";
      await ev("document.querySelector('.nav[data-page=intro]').click(); return true;");
      await until(app.page, `return ${intro}.querySelectorAll('[data-intro]').length === 4`, 10000, 'the page');
      const text = await ev(`return ${intro}.innerText`);
      assert.ok(!/undefined|NaN|null/.test(text), text);
      assert.match(text, /up to 4 sets/);
      assert.match(text, /\(now 50% 1% low, 30% average, 20% 0\.1% low\)/);
      const has = { test: ['Detected driver', 'Start test', 'Test length', 'Quick', 'Stability test', 'Settings'], settings: ['Tools', 'Check again', 'Test settings', 'Score', 'Save'], drivers: ['Choose folder'], leaderboard: ['Baseline', 'Compare with'] };
      for (const [p, names] of Object.entries(has)) {
        const there = await ev(`return document.querySelector('#page-${p}').textContent`);
        for (const n of names) {
          assert.ok(text.includes(n), `the Introduction says ${n}`);
          assert.ok(there.includes(n), `${n} is on the ${p} page`);
        }
      }
      // Its buttons open the pages, from the top.
      for (const p of ['test', 'settings', 'drivers', 'leaderboard', 'stutters']) {
        await ev(`document.querySelector('.nav[data-page=intro]').click(); document.querySelector('main').scrollTop = 900; ${intro}.querySelector('[data-intro-goto="${p}"]').click(); return true;`);
        assert.deepEqual(await ev("return [document.querySelector('.page.active').id, document.querySelector('main').scrollTop]"), [`page-${p}`, 0]);
      }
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
      const card = await ev("document.querySelector('#watch-card details').open = true; return document.querySelector('#watch-card').innerText");
      assert.match(card, /Watch a game/);
      assert.match(card, /nothing is added to the game and its memory is never read/);
      assert.match(card, /Choose a game/); // the Introduction names it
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

    await c.check('a watch whose frames weren’t all counted says so; a few are nothing to mention', async () => {
      const note = `return (${wdrill}.firstElementChild || { textContent: '' }).textContent.includes('of the frames aren’t included')`;
      for (const [pct, said] of [[30, true], [2, false]]) {
        const db = new DatabaseSync(path.join(data, 'results.db'));
        db.prepare('UPDATE watches SET left_out_pct = ?').run(pct);
        db.close();
        await ev("document.querySelector('.nav[data-page=\"leaderboard\"]').click(); document.querySelector('.nav[data-page=\"stutters\"]').click(); return true;");
        await until(app.page, said ? note : `return ${wdrill}.childElementCount && !(() => { ${note} })()`, 15000, `${pct}%`);
      }
    });

    await c.check('a stutter with nothing outside the game to explain it says so, in the list and the causes table', async () => {
      const db = new DatabaseSync(path.join(data, 'results.db'));
      const { deep: before } = db.prepare('SELECT deep FROM watches').get();
      const save = (deep) => db.prepare('UPDATE watches SET deep = ?').run(deep);
      const reopen = () => ev("document.querySelector('.nav[data-page=\"leaderboard\"]').click(); document.querySelector('.nav[data-page=\"stutters\"]').click(); return true;");
      const said = (table) => `[...${wdrill}.querySelectorAll('table.${table} td')].some((td) => td.textContent === 'Nothing outside the game found')`;
      const slow = await ev(`return (await window.gdt.watchGraph(Number(${page}.querySelector('tr.watch-row').dataset.watch))).smooth.slow.map((f) => f.t)`);
      save(JSON.stringify({ ...JSON.parse(before), clear: slow }));
      await reopen();
      await until(app.page, `return ${said('stutters')} && ${said('causes')}`, 15000, 'the new wording');
      save(before);
      db.close();
      await reopen();
      await until(app.page, `return ${wdrill}.querySelector('table.stutters') && !${said('stutters')}`, 15000, 'the old wording');
    });

    await c.check('the causes table has a line for each deep tracing cause, with its own count and details', async () => {
      const db = new DatabaseSync(path.join(data, 'results.db'));
      const { deep: before } = db.prepare('SELECT deep FROM watches').get();
      const save = (deep) => db.prepare('UPDATE watches SET deep = ?').run(deep);
      const reopen = () => ev("document.querySelector('.nav[data-page=\"leaderboard\"]').click(); document.querySelector('.nav[data-page=\"stutters\"]').click(); return true;");
      const rows = `[...${wdrill}.querySelectorAll('table.causes tbody tr')].map((tr) => [tr.cells[1].textContent, tr.cells[2].textContent, tr.cells[3].textContent])`;
      const slow = await ev(`return (await window.gdt.watchGraph(Number(${page}.querySelector('tr.watch-row').dataset.watch))).smooth.slow.map((f) => f.t)`);
      const cause = (atS, name) => ({ atS, causes: [{ kind: 'disk', confidence: 'likely', cause: name, evidence: `saw ${name}`, tip: null, ms: 30 }] });
      save(JSON.stringify({ ...JSON.parse(before), byAt: [cause(slow[0], 'Slow disk'), cause(slow[1], 'Memory read from disk'), cause(slow[2], 'Slow disk')] }));
      await reopen();
      await until(app.page, `return ${rows}.some((r) => r[0] === 'Slow disk')`, 15000, 'the new causes');
      const got = await ev(`return ${rows}`);
      assert.deepEqual(got.map((r) => r.slice(0, 2)), [['Slow disk', '2'], ['Memory read from disk', '1'], ['Unknown', String(slow.length - 3)]]);
      assert.deepEqual(got.slice(0, 2).map((r) => [r[2].split('saw Slow disk').length - 1, r[2].split('saw Memory read from disk').length - 1]), [[2, 0], [0, 1]]);
      save(before);
      db.close();
      await reopen();
      await until(app.page, `return ${wdrill}.querySelector('table.causes') && !${rows}.some((r) => r[0] === 'Slow disk')`, 15000, 'the old causes');
    });

    await c.check('frame generation: on, not detected or not known, said in the list and on the opened watch', async () => {
      const shown = `return [${page}.querySelector('tr.watch-row').cells[3].textContent, (${wdrill}.querySelector('[data-frame-gen] .badge') || {}).textContent]`;
      assert.deepEqual(await ev(shown), ['Not detected', 'Frame generation: Not detected']);
      const set = async (v, text, gpu = 1) => {
        const db = new DatabaseSync(path.join(data, 'results.db'));
        db.prepare('UPDATE watches SET frame_gen = ?, smooth_gpu = ?').run(v, gpu);
        db.close();
        await ev("document.querySelector('.nav[data-page=\"leaderboard\"]').click(); document.querySelector('.nav[data-page=\"stutters\"]').click(); return true;");
        await until(app.page, `return (${wdrill}.querySelector('[data-frame-gen]') || { textContent: '' }).textContent.startsWith('Frame generation: ${text} ')`, 15000, text);
        assert.deepEqual(await ev(shown), [text, `Frame generation: ${text}`]);
      };
      const gpuNote = `return [...${wdrill}.querySelectorAll('p')].map((p) => p.textContent).find((t) => t.includes('causes go by timing only')) || ''`;
      await set(1, 'On', 0);
      assert.match(await ev(gpuNote), /: GPU numbers aren’t used with frame generation, so causes/);
      assert.match(await ev(`return ${wdrill}.querySelector('[data-frame-gen]').textContent`), /the FPS includes the generated ones/);
      await set(null, 'Not known', 0);
      assert.match(await ev(gpuNote), /: no GPU numbers \(older PresentMon/);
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

  // With nothing saved yet, the guides come first.
  const opens = async (setup, args = []) => {
    const dir = tempDir('110-new');
    const db = new ResultsDb(path.join(dir, 'results.db'));
    if (setup) setup(db);
    db.close();
    const a = await launch(dir, { port: 9377, args });
    try {
      await until(a.page, "return document.querySelector('#page-settings h1')", 20000, 'the pages');
      await wait(1000);
      const at = await a.page.eval("return [document.querySelector('.page.active').id, document.querySelector('.nav.active').textContent.trim(), document.querySelectorAll('[data-intro]').length]");
      assert.deepEqual(a.errors, []);
      return at;
    } finally {
      await a.close();
      removeDir(dir);
    }
  };
  await c.check('with no results yet it opens on the Introduction', async () => assert.deepEqual(await opens(), ['page-intro', 'Introduction', 4]));
  await c.check('with only a watched game it opens on the Leaderboard', async () => {
    const watched = (db) => db.insertWatch({ startedAt: 5, name: 'G', exe: 'g.exe', frameTimes: [4, 4], slowFrames: [], pacing: [], pauses: [], durationS: 12, detectV: 2 });
    assert.deepEqual((await opens(watched)).slice(0, 2), ['page-leaderboard', 'Leaderboard']);
  });
  await c.check('opened from a notification it stays on that page', async () => assert.equal((await opens(null, ['driverduel://stutters']))[0], 'page-stutters'));
  return c.done();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) process.exitCode = (await v110()) ? 1 : 0;
