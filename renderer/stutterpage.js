// The Stutter Detection page (1.1.0, decided with the user on 2026-12-21,
// see PLAN-1.1.0.md): Watch a game (hunt stutters while you play) and the
// watched games, then an overview row per driver and benchmark, the What to
// fix box, and the picked one's graph with its full Stutters list. Loaded the
// first time the page opens (app.js renderStutters).
import { state, api, esc, fmt, fmtRate, icon, notice, showPage } from './app.js';
import { hideTip } from './charts.js';
import { drawGraph, fetchGraph, frameGenBadge, lostText, lengthText } from './graph.js';

let token = 0;
// Watch a game: the live state from the main process, the game list while
// choosing, and the last watch's outcome (shown until the next one starts).
const watch = { live: { phase: 'idle' }, picking: null, ended: null, error: null, list: [] };

export async function renderStutterPage() {
  const el = document.querySelector('#page-stutters');
  const my = ++token;
  let ov;
  try {
    [ov, watch.list, watch.live] = await Promise.all([api.stutterOverview(), api.watchList(), api.watchState()]);
  } catch (err) {
    if (my === token) el.innerHTML = `<h1>Stutter Detection</h1>${notice('bad', 'Couldn’t load stutters', esc(err.message))}`;
    return;
  }
  if (my !== token) return;
  // Kept when you come back: scrolled to where you were.
  const main = document.querySelector('main');
  const keep = el.classList.contains('active') && el.childElementCount ? main.scrollTop : null;
  el.innerHTML = pageHtml(ov);
  bind(el, ov);
  if (keep != null) main.scrollTop = keep;
  drill(el);
}

// Leaderboard order (ranked drivers first, as there), then benchmark name.
function ordered(rows) {
  const rank = new Map(((state.lb && state.lb.rows) || []).map((r, i) => [r.version, i]));
  const at = (v) => (rank.has(v) ? rank.get(v) : 1e6);
  return [...rows].sort((a, b) => at(a.version) - at(b.version) || a.version.localeCompare(b.version) || a.benchName.localeCompare(b.benchName));
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const isSel = (r) => state.stutterSel && state.stutterSel.version === r.version && state.stutterSel.benchKey === r.benchKey;

function pageHtml(ov) {
  // The graphs open under both columns, at full width.
  const page = (benchmarks, side = '') => `<h1>Stutter Detection</h1>
    <p class="sub">Find stutters in a game while you play, and see which driver runs most smoothly.</p>
    <div class="cols"><div class="main"><div id="watch-list">${watchList()}</div><h2>Benchmarks</h2>${benchmarks}</div>
    <aside class="side"><div id="watch-card">${watchCard()}</div>${side}</aside></div><div id="watch-drill"></div><div id="stutter-drill"></div>`;
  if (!ov.rows.length) {
    return page(`<div class="card empty"><h2>No results yet</h2><p>Every benchmark run is checked for stutters, and they show up here.</p>
      <button class="btn primary" data-goto-page="test">Run a test</button></div>`);
  }
  const pending = ov.pending ? notice('info', 'Checking older runs for stutters', 'They show up here in a moment.') : '';
  const rows = ordered(ov.rows).map((r) => {
    const s = r.smooth;
    const cell = (v) => `<td class="num">${s ? v : '<span class="faint">…</span>'}</td>`;
    return `<tr class="clickable pick-row${isSel(r) ? ' active' : ''}" tabindex="0" data-version="${esc(r.version)}" data-bench="${esc(r.benchKey)}" title="Show its graph and every stutter">
      <td>${esc(r.version)}${r.baseline ? ' <span class="badge info">Baseline</span>' : ''}</td><td>${esc(r.benchName)}</td>
      ${cell(s && fmtRate(s.stuttersPerMin))}${cell(s && fmtRate(s.smallPerMin))}${cell(s && fmtRate(s.pacingPerMin))}${cell(s && lostText(s.lostMsPerMin))}<td class="num">${r.runs}</td></tr>`;
  }).join('');
  const table = `<div class="table-card"><table><thead><tr><th>Driver</th><th>Benchmark</th>
    <th class="num" title="Frames at least 3× as long as the frames around them and at least 3 screen refreshes long. Slow frames in a row count once; the benchmark’s own scene changes don’t count.">Stutters<br>/ min</th>
    <th class="num" title="Slow frames too short to be a stutter: under 3 screen refreshes, or under 3× the frames around them.">Small hitches<br>/ min</th>
    <th class="num" title="Stretches where frames swing fast-slow-fast-slow by at least half a normal frame (5 swings or more), away from stutters.">Uneven pacing<br>/ min</th>
    <th class="num" title="The extra time stutters and smaller hitches took over the frames around them.">Time<br>lost</th><th class="num">Runs</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="small muted">Lower is smoother. Select a row for its graph and every stutter. Sizes go by your screen’s refresh rate (${Math.round(ov.refreshHz)} Hz${ov.refreshGuessed ? ', a guess for runs from before DriverDuel saved it' : ''}).</p>`;
  return page(pending + table, fixesCard(ov));
}

// Tips grouped by what to do, most stutters first; only causes with a simple fix.
function fixesCard(ov) {
  let body;
  if (!ov.fixes.length) {
    body = '<p class="small muted" style="margin:0">Nothing simple to fix: no stutter had a cause you can change on the PC (or there were no stutters).</p>';
  } else {
    body = `<ul class="fixes">${ov.fixes.map((f) => `<li><div><b>${esc(f.tip)}</b></div>
      <div class="small muted">${esc(plural(f.stutters, 'stutter'))} · likely cause: ${esc(f.cause)}</div>
      <div class="where small">${f.where.map((w) => `<button class="btn small link" data-version="${esc(w.version)}" data-bench="${esc(w.benchKey)}">${esc(w.version)} · ${esc(w.benchName)} (${w.stutters})</button>`).join('')}</div></li>`).join('')}</ul>`;
  }
  return `<div class="card late"><h2>What to fix</h2>
    <p class="small muted">Suggestions only. DriverDuel never changes a setting.</p>${body}</div>`;
}

function bind(el, ov) {
  const pick = (version, benchKey) => {
    const cur = state.stutterSel;
    state.stutterSel = cur && cur.version === version && cur.benchKey === benchKey ? null : { version, benchKey, runId: null, focus: null };
    hideTip();
    el.querySelectorAll('tr.pick-row').forEach((tr) => tr.classList.toggle('active', isSel({ version: tr.dataset.version, benchKey: tr.dataset.bench })));
    drill(el, true);
  };
  el.querySelectorAll('tr.pick-row').forEach((tr) => {
    tr.onclick = () => pick(tr.dataset.version, tr.dataset.bench);
    tr.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(tr.dataset.version, tr.dataset.bench); } };
  });
  el.querySelectorAll('.fixes [data-version]').forEach((b) => {
    b.onclick = () => {
      state.stutterSel = { version: b.dataset.version, benchKey: b.dataset.bench, runId: null, focus: null };
      el.querySelectorAll('tr.pick-row').forEach((tr) => tr.classList.toggle('active', isSel({ version: tr.dataset.version, benchKey: tr.dataset.bench })));
      drill(el, true);
    };
  });
  const go = el.querySelector('[data-goto-page]');
  if (go) go.onclick = () => showPage(go.dataset.gotoPage);
  if (state.stutterSel && !ov.rows.some(isSel)) state.stutterSel = null; // its runs were removed
  bindWatchCard(el);
  bindWatchList(el);
  if (state.watchSel && !watch.list.some((w) => w.id === state.watchSel)) state.watchSel = null;
  watchDrill(el);
}

// --- Watch a game ------------------------------------------------------------

const WATCH_ABOUT = 'Play as normal while DriverDuel records every frame, then see each stutter and its likely cause. It ends when you close the game or press Stop.';
const WATCH_HOW = 'Frames are recorded through Windows’ own event tracing, like a frame counter: nothing is added to the game and its memory is never read. Pauses of 2 seconds or more (loading screens, menus, the game in the background) aren’t counted. A notification comes when it ends.';

function gameButton(g, i) {
  const pic = g.icon ? `<img src="${esc(g.icon)}" alt="" width="32" height="32">` : `<span class="game-icon">${icon('pulse')}</span>`;
  return `<button class="game-pick" data-game="${i}" title="${esc(g.path || '')}">${pic}<span><b>${esc(g.name)}</b>${g.title && g.title !== g.name ? `<span class="small faint">${esc(g.title)}</span>` : ''}</span></button>`;
}

function watchCard() {
  const l = watch.live;
  let body;
  if (l.phase === 'waiting') {
    body = `<div class="row-between"><p style="margin:0"><span class="live-dot"></span>Waiting for <b>${esc(l.name)}</b> to start. Start the game now: watching begins when it opens.</p><button class="btn" data-watch-stop>${icon('close')}Cancel</button></div>`;
  } else if (l.phase === 'watching') {
    body = `<div class="row-between"><p style="margin:0" data-watch-live>${liveText(l)}</p><button class="btn" data-watch-stop>Stop</button></div>
      <p class="small faint" style="margin:8px 0 0">Play as normal. The live count is a rough one; the full check runs on every frame when the watch ends.</p>`;
  } else if (l.phase === 'saving') {
    body = `<p style="margin:0"><span class="live-dot"></span>Checking every frame of <b>${esc(l.name)}</b> and saving the watch…</p>`;
  } else if (watch.picking) {
    const list = watch.picking.list;
    const games = list === 'loading' ? '<p class="small faint">Looking for open windows…</p>'
      : list.length ? `<div class="game-list">${list.map(gameButton).join('')}</div>` : '<p class="small muted">No game window is open. Start your game, then refresh, or browse for its .exe.</p>';
    body = `<p class="small muted" style="margin-top:0">Pick the game from the programs with a window open now, or browse for its .exe and start the game after.</p>${games}
      <div class="row-gap" style="margin-top:12px"><button class="btn" data-watch-browse>Browse for the .exe…</button><button class="btn quiet" data-watch-refresh>Refresh</button><button class="btn quiet" data-watch-cancel>Cancel</button></div>`;
  } else {
    const busy = state.running; // a test running
    body = `<p class="small muted" style="margin-top:0">${esc(WATCH_ABOUT)}</p>
      <button class="btn primary" data-watch-choose${busy ? ' disabled title="A test is running"' : ''}>${icon('pulse')}Choose a game</button>
      <details class="more" style="margin-top:12px"><summary>How it works</summary><div class="small muted">${esc(WATCH_HOW)}</div></details>`;
  }
  const note = watch.error ? `<p class="small down" style="margin-bottom:0">${esc(watch.error)}</p>`
    : watch.ended ? `<p class="small up" style="margin-bottom:0">${esc(watch.ended)}</p>` : '';
  return `<div class="card"><h2>Watch a game</h2>${body}${l.phase === 'idle' ? note : ''}</div>`;
}

function liveText(l) {
  const bits = [lengthText(l.elapsedS), l.fps ? `${fmt(l.fps, 0)} FPS` : null, plural(l.stutters, 'stutter')].filter(Boolean);
  return `<span class="live-dot on"></span>Watching <b>${esc(l.name)}</b> · ${esc(bits.join(' · '))}`;
}

function watchList() {
  if (!watch.list.length) return '';
  const rows = watch.list.map((w) => {
    const s = w.smooth;
    const cell = (v) => `<td class="num">${s ? v : '—'}</td>`;
    return `<tr class="clickable watch-row${state.watchSel === w.id ? ' active' : ''}" tabindex="0" data-watch="${w.id}" title="Show its graph and every stutter">
      <td>${esc(w.name)}</td><td class="small">${esc(new Date(w.startedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }))}</td><td>${esc(w.driverVersion || '—')}</td><td>${frameGenBadge(w.frameGen)}</td>
      <td class="num">${esc(lengthText(w.durationS))}</td><td class="num">${fmt(w.avgFps, 0)}</td>${cell(s && fmtRate(s.stuttersPerMin))}${cell(s && fmtRate(s.smallPerMin))}${cell(s && fmtRate(s.pacingPerMin))}${cell(s && lostText(s.lostMsPerMin))}
      <td class="num"><button class="btn small quiet" data-watch-delete="${w.id}" title="Delete this watch">Delete</button></td></tr>`;
  }).join('');
  return `<h2>Watched games</h2><div class="table-card"><table><thead><tr><th>Game</th><th>When</th><th>Driver</th><th>Frame gen</th><th class="num">Played</th><th class="num">Avg FPS</th>
    <th class="num">Stutters<br>/ min</th><th class="num">Small hitches<br>/ min</th><th class="num">Uneven pacing<br>/ min</th><th class="num">Time<br>lost</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="small muted">Select a game for its graph and every stutter. Games are never on the leaderboard, because no two sessions are the same.</p>`;
}

function redrawCard() {
  const box = document.querySelector('#watch-card');
  if (!box) return;
  box.innerHTML = watchCard();
  bindWatchCard(box);
}

async function choose() {
  watch.error = null;
  watch.ended = null;
  watch.picking = { list: 'loading' };
  redrawCard();
  let list;
  try { list = await api.watchCandidates(); } catch (err) { list = []; watch.error = err.message; }
  if (watch.picking) { watch.picking.list = list; redrawCard(); }
}

async function startWatch(q) {
  watch.picking = null;
  watch.error = null;
  try {
    watch.live = await api.watchStart(q);
  } catch (err) {
    watch.error = err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    watch.live = await api.watchState(); // not watching after all
  }
  redrawCard();
}

function bindWatchCard(root) {
  const on = (sel, fn) => { const b = root.querySelector(sel); if (b) b.onclick = fn; };
  on('[data-watch-choose]', choose);
  on('[data-watch-refresh]', choose);
  on('[data-watch-cancel]', () => { watch.picking = null; redrawCard(); });
  on('[data-watch-stop]', () => api.watchStop());
  on('[data-watch-browse]', async () => {
    const g = await api.watchBrowse();
    if (g) startWatch({ path: g.path, name: g.name });
  });
  root.querySelectorAll('[data-game]').forEach((b) => {
    b.onclick = () => {
      const g = watch.picking && watch.picking.list[Number(b.dataset.game)];
      if (g) startWatch({ pid: g.pid, path: g.path, name: g.name });
    };
  });
}

function bindWatchList(el) {
  el.querySelectorAll('tr.watch-row').forEach((tr) => {
    const pick = () => {
      const id = Number(tr.dataset.watch);
      state.watchSel = state.watchSel === id ? null : id;
      state.watchFocus = null;
      hideTip();
      el.querySelectorAll('tr.watch-row').forEach((x) => x.classList.toggle('active', Number(x.dataset.watch) === state.watchSel));
      watchDrill(el, true);
    };
    tr.onclick = pick;
    tr.onkeydown = (e) => { if (e.target === tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(); } };
  });
  el.querySelectorAll('[data-watch-delete]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const id = Number(b.dataset.watchDelete);
      const w = watch.list.find((x) => x.id === id);
      if (!w || !confirm(`Delete the watch of ${w.name}? This can’t be undone.`)) return;
      await api.watchDelete(id);
      if (state.watchSel === id) state.watchSel = null;
      renderStutterPage();
    };
  });
}

async function watchDrill(el, scroll = false) {
  const box = el.querySelector('#watch-drill');
  const id = state.watchSel;
  if (!box) return;
  if (!id) { box.innerHTML = ''; return; }
  if (!box.childElementCount) box.innerHTML = '<div class="small faint" style="margin-top:16px">Loading frame times…</div>';
  let g;
  try { g = await api.watchGraph(id); } catch (err) { box.innerHTML = `<div class="small down">Couldn’t load frame times: ${esc(err.message)}</div>`; return; }
  if (state.watchSel !== id || !box.isConnected) return;
  if (!g) { box.innerHTML = ''; return; }
  const leftOut = g.watch.leftOutPct > 5
    ? notice('info', `${fmt(g.watch.leftOutPct, 0)}% of the frames aren’t included`, 'The game drew them in another window, or started a new one part-way (changing its graphics settings can do that). Only the one with the most frames is checked.') : '';
  const draw = () => {
    drawGraph(box, g, { runId: g.run.id, focus: state.watchFocus || null }, {
      list: true,
      close: () => { state.watchSel = null; hideTip(); el.querySelectorAll('tr.watch-row.active').forEach((tr) => tr.classList.remove('active')); box.innerHTML = ''; },
      pick: (next) => { state.watchFocus = next.focus; hideTip(); draw(); }, // the same watch: nothing to load again
    });
    box.insertAdjacentHTML('afterbegin', leftOut);
  };
  draw();
  if (scroll) box.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

// Live updates from the main process, whichever page is showing.
api.onWatchState((s) => {
  const was = watch.live.phase;
  watch.live = s;
  if (s.phase !== 'idle') { watch.ended = null; watch.error = null; }
  // Each second while watching: only the live line changes (the Stop button stays put under the mouse).
  const line = s.phase === 'watching' && was === 'watching' && document.querySelector('#watch-card [data-watch-live]');
  if (line) line.innerHTML = liveText(s);
  else redrawCard();
});
api.onWatchEnd((e) => {
  watch.error = e.error || null;
  watch.ended = e.error ? null : e.id ? `Saved the watch of ${e.name}: its graph and every stutter are below.` : null;
  if (e.id) { state.watchSel = e.id; state.watchFocus = null; }
  if (document.querySelector('#page-stutters.active')) renderStutterPage();
  else redrawCard();
});

// The picked driver and benchmark: the graph and its full Stutters list.
async function drill(el, scroll = false) {
  const box = el.querySelector('#stutter-drill');
  const sel = state.stutterSel;
  if (!box) return;
  if (!sel) { box.innerHTML = ''; return; }
  if (!box.childElementCount) box.innerHTML = '<div class="small faint" style="margin-top:16px">Loading frame times…</div>';
  const g = await fetchGraph(box, sel);
  if (g === undefined || state.stutterSel !== sel || !box.isConnected) return;
  drawGraph(box, g, sel, {
    list: true,
    close: () => { state.stutterSel = null; hideTip(); el.querySelectorAll('tr.pick-row.active').forEach((tr) => tr.classList.remove('active')); box.innerHTML = ''; },
    pick: (next) => { state.stutterSel = next; hideTip(); drill(el); },
  });
  if (scroll) box.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
