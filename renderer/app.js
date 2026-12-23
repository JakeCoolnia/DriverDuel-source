import { barChart, bindChartHover, hideTip, METRIC_COLORS } from './charts.js';

const api = window.gdt;

const state = {
  app: null,          // from api.state()
  lb: null,           // leaderboard
  folder: null,       // driver folder scan
  expanded: new Set(),
  running: false,
  ready: null,        // ready check before a test: 'checking', or its result
  shortcut: null,     // desktop shortcut: { exists, admin }
  shortcutMsg: null,
  updater: null,      // update state from the main process
  updaterMsg: null,
  benchOpen: null,    // benchmark whose settings are open on the Run test page
  readyRetest: false, // the ready check is for a retest, not the ticked benchmarks
  progress: null,
  live: null,
  eta: null,          // { startedAt, endAt } of the running test, from the main process
  log: [],
  logFrom: null,        // { startedAt }: the log shown is the last test's, saved
  whatsNew: null,       // { entries } for the leaderboard's card
  openLog: null,        // test whose saved log is open
  graphs: new Map(),    // driver version -> { benchKey, runId } of the open frame-time graph
  allRuns: new Set(),   // drivers whose every run is listed, not just the latest 12
  stutterSel: null,     // Stutter Detection: { version, benchKey, runId, focus } open below the overview
};

const METRICS = [['p1Low', '1% low'], ['avgFps', 'Average FPS'], ['p01Low', '0.1% low']];
// Chart order: biggest number first.
const BAR_METRICS = [['avgFps', 'Average'], ['p1Low', '1% low'], ['p01Low', '0.1% low']];
const pct = (w) => `${Math.round(w * 100)}%`;
const weightsText = (w) => `${pct(w.p1Low)} 1% low, ${pct(w.avgFps)} average, ${pct(w.p01Low)} 0.1% low`;
const signed = (v) => `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`;
const DAY = 86400000;

// --- helpers ---
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
// Saves settings and keeps the returned copy.
const saveSettings = async (patch) => (state.app.settings = await api.updateSettings(patch));
// Without Electron's "Error invoking remote method …" prefix.
const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const say = (el, text, ok = false) => { el.textContent = text; el.className = `small ${ok ? 'up' : 'down'}`; };
// A notice: a short title, one plain sentence, maybe a button.
const notice = (kind, title, text, btn = '', attr = '') => `<div class="banner ${kind}" ${attr}><div><b>${title}</b>${text ? `<div>${text}</div>` : ''}</div>${btn}</div>`;
const details = (html) => `<details class="more"><summary>Details</summary>${html}</details>`;
// Line icons, 16 × 16, drawn in the text colour (.ic in styles.css).
const ICONS = {
  info: 'M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 1 0 0-12.5ZM8 7.25V11M8 4.9V5',
  board: 'M2 14h12M4 14V9M8 14V3.5M12 14V7',
  pulse: 'M1.5 8.5h3l1.75-5 3.5 9 1.75-4h3',
  test: 'M8 1.75a6.25 6.25 0 1 0 0 12.5a6.25 6.25 0 1 0 0-12.5ZM6.6 5.4v5.2l4.1-2.6Z',
  folder: 'M1.75 4.25a1 1 0 0 1 1-1h3.1l1.5 1.5h5.9a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z',
  sliders: 'M2 4.5h7.5M12.5 4.5H14M2 11.5h1.5M6.5 11.5H14M11 3v3M5 10v3',
  play: 'M5 3.2v9.6l7.6-4.8Z',
  stop: 'M4.5 4.5h7v7h-7Z',
  graph: 'M1.75 12.25l3.5-4.25 3 2.5 5.5-6.75',
  close: 'M4 4l8 8M12 4l-8 8',
  refresh: 'M13.25 8a5.25 5.25 0 1 1-1.54-3.71M13.25 2.5v3h-3',
  plus: 'M8 3v10M3 8h10',
  download: 'M8 2.5v8M4.75 7.25 8 10.5l3.25-3.25M2.75 13.25h10.5',
  chip: 'M4.5 4.5h7v7h-7ZM6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14',
  shield: 'M8 1.75l5 2v4.1c0 3.1-2.1 5.3-5 6.4-2.9-1.1-5-3.3-5-6.4V3.75Z',
};
const icon = (name) => `<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;

// Theme and highlight colour, also remembered here so the window opens in them.
function applyLook(look) {
  if (!look) return;
  document.documentElement.dataset.theme = look.theme || 'dark';
  document.documentElement.dataset.accent = look.accent || 'blue';
  try { localStorage.setItem('look', JSON.stringify({ theme: look.theme, accent: look.accent })); } catch { /* not saved */ }
}
try { applyLook(JSON.parse(localStorage.getItem('look') || 'null')); } catch { /* defaults */ }
const NAV_ICONS = { intro: 'info', leaderboard: 'board', stutters: 'pulse', test: 'test', drivers: 'folder', settings: 'sliders' };
document.querySelectorAll('.nav').forEach((n) => n.insertAdjacentHTML('afterbegin', icon(NAV_ICONS[n.dataset.page])));

const fmtTime = (s) => {
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

function deltaCell(d) {
  if (!d || !Number.isFinite(d.pct)) return '<span class="faint">—</span>';
  if (d.tie) return `<span class="tie" title="The difference is within the normal variation between runs (±${d.noise.toFixed(1)}%)">Same</span>`;
  const cls = d.pct > 0 ? 'up' : 'down';
  return `<span class="${cls}">${d.pct > 0 ? '+' : '−'}${Math.abs(d.pct).toFixed(1)}%</span>`;
}

const FILE_SIG = {
  nvidia: ['good', '✓ Signed by NVIDIA'],
  whql: ['good', '✓ WHQL'],
  other: ['warn', '⚠ Signed (other)'],
  unsigned: ['bad', '✕ Unsigned'],
  broken: ['bad', '✕ Signature broken'],
  unknown: ['warn', '? Can’t verify'],
};
const DRIVER_SIG = {
  nvidia: ['good', '✓ NVIDIA'],
  whql: ['good', '✓ Microsoft'],
  other: ['warn', '⚠ Other signer'],
  unsigned: ['bad', '✕ Unsigned'],
  broken: ['bad', '✕ Broken'],
  unknown: ['warn', '? Can’t verify'],
  checking: ['', 'Checking…'],
  'not-found': ['', '— none found'],
  'not-checked': ['', '— not checked'],
};

function sigBadge(map, label, signer) {
  const [cls, text] = map[label] || ['', label || '—'];
  return `<span class="badge ${cls}" title="${esc(signer || '')}">${esc(text)}</span>`;
}

function stabilityBadge(s) {
  if (s === 'pass') return '<span class="badge good">Passed</span>';
  if (s === 'warn') return '<span class="badge warn">Warning</span>';
  if (s === 'fail') return '<span class="badge bad">Failed</span>';
  return '<span class="badge" title="No finished stability test yet">Not tested</span>';
}

const fmtClock = (s) => {
  if (!Number.isFinite(s)) return '—';
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

function folderEntry(version) {
  return state.folder ? state.folder.drivers.find((d) => d.version === version) : null;
}

// --- data ---
async function refreshState() {
  state.app = await api.state();
  state.running = state.app.running;
  const { driver, elevated } = state.app;
  applyLook(state.app.settings);
  $('#driver-pill').title = driver ? driver.gpuName : 'No NVIDIA GPU found';
  $('#driver-pill').innerHTML = `${icon('chip')}<span>${driver ? `Installed driver: ${esc(driver.version)}` : 'No NVIDIA driver found'}</span>`;
  const admin = $('#admin-pill');
  admin.innerHTML = `${icon('shield')}<span>${elevated ? 'Running as admin' : 'Not running as admin'}</span>`;
  admin.className = `admin-pill ${elevated ? 'ok' : 'no'}`;
}

async function refreshLeaderboard() {
  state.lb = await api.leaderboard();
}
// The baseline or the weights changed: the retest card and the Driver folder show them too.
const rerank = async () => { await refreshState(); await refreshLeaderboard(); renderLeaderboard(); renderTest(); renderDrivers(); };

async function refreshFolder() {
  try {
    state.folder = await api.scanDrivers();
  } catch (err) {
    state.folder = { folder: state.app.settings.driverFolder, drivers: [], skipped: 0, error: err.message };
  }
}

async function refreshAll() {
  await refreshState();
  // Checking who signed a new driver file takes seconds: everything else shows first.
  const folder = refreshFolder();
  await refreshLeaderboard();
  render();
  folder.then(refreshLeaderboard).then(render);
}

// --- pages ---
function render() {
  renderLeaderboard();
  renderTest();
  renderDrivers();
  renderSettings();
}

function renderLeaderboard() {
  hideTip(); // its chart is about to be redrawn
  const el = $('#page-leaderboard');
  const lb = state.lb;
  if (!lb) { el.innerHTML = ''; return; }
  const testedCount = lb.tested.length;

  const options = testedCount === 0 ? '' : lb.rows.map((r) => {
    const ok = r.status !== 'needs-test';
    const label = ok ? r.version : `${r.version} (needs 1 test)`;
    return `<option value="${esc(r.version)}" ${r.version === lb.baseline ? 'selected' : ''} ${ok ? '' : 'disabled'}>${esc(label)}</option>`;
  }).join('');

  const w = lb.weights;
  let html = whatsNewCard() + `<div class="row-between"><div><h1>Leaderboard</h1>
    <p class="sub">${testedCount} driver${testedCount === 1 ? '' : 's'} tested. Scores combine the 1% low (${pct(w.p1Low)}), average (${pct(w.avgFps)}) and 0.1% low (${pct(w.p01Low)}).</p></div>
    <label class="small muted">Compare with&nbsp; <select id="baseline" ${testedCount ? '' : 'disabled'}>${options || '<option>Test a driver first</option>'}</select></label></div>`;

  const hasStabilityOnly = lb.rows.some((r) => r.stability !== 'untested' || r.logged);
  if (testedCount === 0 && !hasStabilityOnly) {
    html += `<div class="card empty"><h2>No results yet</h2><p>Install a driver, then run a test. Its results show up here.</p>
      <button class="btn primary" data-goto="test">Run a test</button></div>`;
    el.innerHTML = html;
    bindLeaderboard();
    return;
  }
  // The side panel: the best driver, then anything to know about the results.
  let side = '';
  const run = '<button class="btn" data-goto="test">Run a test</button>';
  const crashed = (state.app.recovered || []).filter((x) => x.crashed);
  if (crashed.length) side += notice('bad', 'Your PC crashed during a test', `It crashed or restarted while testing driver ${[...new Set(crashed.map((x) => x.driverVersion))].map(esc).join(', ')}, which is now marked as failed.`);
  if (lb.best) side += bestCard(lb);
  else if (testedCount === 1) side += notice('info', 'One driver tested', 'Test another driver to start comparing.', run);
  else if (testedCount === 0) side += notice('info', 'No benchmark results yet', 'Run the benchmarks to start ranking drivers.', run);
  side += driftBanners(lb) + rankingBanner(lb);
  const capped = lb.rows.filter((r) => r.capped).map((r) => r.version);
  if (capped.length) side += notice('warn', 'Some runs had an FPS limit', `${capped.map(esc).join(', ')} ${capped.length === 1 ? 'has' : 'have'} benchmarks where every run was capped. Capped runs can’t show a difference between drivers, so they aren’t scored. Turn off V-Sync and any FPS limit, then test again.`);
  if (lb.methodNote) {
    const [title, ...rest] = lb.methodNote.split(': ');
    side += notice('info', esc(title), details(esc(rest.join(': '))), '', 'data-methods');
  }

  // An open driver needs the room: the side panel goes under the table.
  html += `<div class="cols ${state.expanded.size ? 'wide' : ''}"><div class="main"><div class="table-card"><table><thead><tr>
    <th style="width:36px">#</th><th>Driver</th><th class="num">Score</th><th class="num">1% low</th><th class="num">Average</th><th class="num">0.1% low</th><th>Stability</th><th class="num">Runs</th>
    </tr></thead><tbody>`;
  for (const r of lb.rows) {
    const f = folderEntry(r.version);
    const tags = [];
    if (r.status === 'baseline') tags.push('<span class="badge info">Baseline</span>');
    if (state.app.driver && state.app.driver.version === r.version) tags.push('<span class="badge">Installed</span>');
    if (f && !['nvidia', 'whql'].includes(f.fileSig)) tags.push(sigBadge(FILE_SIG, f.fileSig, f.fileSigner));
    if (r.capped) tags.push('<span class="badge warn" title="At least one benchmark has only frame-capped runs, which aren’t scored">Capped</span>');
    const drifted = driftsFor(lb, r.version);
    if (drifted.length) tags.push(`<span class="badge warn" title="${esc(drifted.map(driftLine).join('\n'))}">Changed</span>`);
    if (r.status === 'needs-test') {
      const opens = r.stability !== 'untested' || r.logged || state.expanded.has(r.version);
      html += `<tr class="dim ${opens ? 'clickable' : ''}" ${opens ? `data-expand="${esc(r.version)}"` : ''}><td>–</td><td>${esc(r.version)} &nbsp;${tags.join(' ')}</td>
        <td class="num" colspan="4"><span class="badge">Needs 1 benchmark test</span></td><td>${stabilityBadge(r.stability)}</td><td class="num">0</td></tr>`;
      if (state.expanded.has(r.version)) html += `<tr class="detail"><td colspan="8"><div data-stability="${esc(r.version)}" class="small faint">Loading stability…</div><div data-tests="${esc(r.version)}" class="small faint">Loading tests…</div></td></tr>`;
      continue;
    }
    const open = state.expanded.has(r.version);
    const scoreText = r.status === 'incomplete' ? `<span class="faint" title="${esc(incompleteTip(lb, r.version))}">Not ranked</span>`
      : r.status === 'no-shared' ? '<span class="faint" title="No benchmark in common with the baseline">No shared tests</span>'
      : r.status === 'capped-only' ? '<span class="faint" title="Every run was frame-capped, so there is nothing to score. Test again with V-Sync and frame limiters off.">Capped only</span>'
      : r.tie ? `<span class="tie" title="Too close to the baseline to call: within the normal variation between runs">${fmt(r.score)}</span>` : fmt(r.score);
    html += `<tr class="clickable" data-expand="${esc(r.version)}">
      <td>${r.rank ?? '–'}</td>
      <td><span class="chev">${open ? '▾' : '▸'}</span> ${esc(r.version)} &nbsp;${tags.join(' ')}</td>
      <td class="num score-cell">${scoreText}</td>
      <td class="num">${r.status === 'baseline' ? '—' : deltaCell(r.deltas.p1Low)}</td>
      <td class="num">${r.status === 'baseline' ? '—' : deltaCell(r.deltas.avgFps)}</td>
      <td class="num">${r.status === 'baseline' ? '—' : deltaCell(r.deltas.p01Low)}</td>
      <td>${stabilityBadge(r.stability)}</td>
      <td class="num">${r.totalRuns}${r.cappedRuns ? ` <span class="faint small" title="Frame-capped runs, kept apart and not scored">+${r.cappedRuns} capped</span>` : ''}</td></tr>`;
    if (open) html += `<tr class="detail"><td colspan="8">${driverDetail(r)}</td></tr>`;
  }
  html += `</tbody></table></div><p class="small muted">Percentages are against the baseline. Select a driver to see every benchmark.</p></div>
    <aside class="side">${side}</aside><div class="rest">${byBenchmark(lb)}</div></div>`;
  el.innerHTML = html;
  bindLeaderboard();
}

function bestCard(lb) {
  const b = lb.best;
  const p1 = b.deltas.p1Low;
  const tile = (label, value, sub, cls = '') => `<div><span>${label}</span><b class="${cls}">${value}</b><span>${sub}</span></div>`;
  const stab = { pass: ['Passed', 'No crashes or errors', 'up'], warn: ['Warning', 'Select it for details'], fail: ['Failed', 'Select it for details', 'down'] }[b.stability] || ['Not tested', 'No stability test yet'];
  return `<div class="card best"><div class="label-sm">Best driver</div><div class="version">${esc(b.version)}</div>
    <div class="small muted">${b.tooCloseWith ? `Too close to call with ${esc(b.tooCloseWith)}` : b.isBaseline ? 'Your baseline, ahead of every other driver' : `Of ${lb.tested.length} tested`}</div>
    <div class="kpis">${tile('Score', fmt(b.score), 'Baseline is 100')}${!b.isBaseline && p1 && Number.isFinite(p1.pct) ? tile('1% low', p1.tie ? 'Same' : signed(p1.pct), `Against ${esc(lb.baseline)}`, p1.tie ? '' : p1.pct > 0 ? 'up' : 'down') : ''}${tile('Stability', ...stab)}</div></div>`;
}

// What changed since the notes you last saw (resources/changelog.md).
function whatsNewCard() {
  const w = state.whatsNew;
  if (!w || !w.entries.length) return '';
  return `<div class="card whatsnew" id="whatsnew"><div class="row-between"><h2>What’s new in DriverDuel ${esc(w.entries[0].version)}</h2><button class="btn" id="whatsnew-ok">Got it</button></div>
    ${w.entries.map((e, i) => `${i ? `<div class="label-sm">${esc(e.version)}</div>` : ''}<ul>${e.lines.map((l) => `<li>${esc(l.replace(/^- /, ''))}</li>`).join('')}</ul>`).join('')}</div>`;
}

// Drivers are ranked on the benchmarks they all have: which, and what's left out.
function rankingBanner(lb) {
  const rk = lb.ranking;
  if (!rk || (rk.left.length === 0 && rk.incomplete.length === 0)) return '';
  const list = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
  let text = rk.on.length
    ? `Drivers are ranked on the ${rk.on.length === 1 ? 'one benchmark' : `${rk.on.length} benchmarks`} they all have: ${esc(list(rk.on.map((b) => b.name)))}.`
    : 'No benchmark has been run on every driver yet.';
  for (const b of rk.left) {
    text += b.missingOn.length
      ? ` <b>${esc(b.name)}</b> isn’t in the ranking: ${esc(list(b.missingOn))} ${b.missingOn.length === 1 ? 'hasn’t' : 'haven’t'} run it.`
      : ` <b>${esc(b.name)}</b> isn’t in the ranking.`;
  }
  for (const d of rk.incomplete) text += ` <b>${esc(d.version)}</b> isn’t ranked: it has no benchmark in common with every other driver (it has ${esc(list(d.has))}).`;
  return notice('info', 'Some drivers are missing benchmarks', details(`${text} Run the missing benchmarks with the same settings to compare on all of them.`), '', 'data-ranking');
}

function incompleteTip(lb, version) {
  const d = lb.ranking && lb.ranking.incomplete.find((x) => x.version === version);
  return d ? `No benchmark in common with every other driver. It has: ${d.has.join(', ')}.` : 'Not ranked';
}

// Runs, min / avg / max, lows (with their averages), spread, smoothness.
function statCells({ runs, median: m, spread, smooth }) {
  const td = (v, alt) => `<td class="num">${fmt(v)}${alt === undefined ? '' : ` <span class="alt">(${fmt(alt)})</span>`}</td>`;
  return `<td class="num">${runs}</td>${td(m.minFps)}${td(m.avgFps)}${td(m.maxFps)}${td(m.p1Low, m.p1LowAvg)}${td(m.p01Low, m.p01LowAvg)}<td class="num">${fmt(spread.avgFps)}%</td>${smoothCells(smooth)}`;
}

// Smoothness (1.0.8): stutters a minute (slow frames, leaving out the
// benchmark's own scene cuts) and the share of steady frames.
const STUTTER_TIP = 'Stutters each minute: frames at least 3× as long as the frames around them and at least 3 screen refreshes long, so you’d see them; slow frames in a row count once. Slow frames at the same spot in other runs are the benchmark’s own scene changes and aren’t counted. Smaller hitches are on the Stutter Detection page. Lower is smoother.';
const STEADY_TIP = 'Share of frames within 20% of the frames around them (the surrounding second). Higher is smoother.';
const fmtRate = (v) => (Number.isFinite(v) ? (v === 0 ? '0' : v < 0.01 ? '<0.01' : v.toFixed(v < 10 ? 2 : 1)) : '—');
const fmtSteady = (v) => (Number.isFinite(v) ? `${v >= 99.95 && v < 100 ? '99.9' : v.toFixed(1)}%` : '—');
function smoothCells(s) {
  return `<td class="num">${s ? fmtRate(s.stuttersPerMin) : '—'}</td><td class="num">${s ? fmtSteady(s.steadyPct) : '—'}</td>`;
}

function driverDetail(r) {
  let html = `<table><thead><tr><th>Benchmark</th><th class="num">Runs</th><th class="num">Min</th><th class="num">Avg</th><th class="num">Max</th>
    <th class="num">1% low</th><th class="num">0.1% low</th><th class="num">Spread</th><th class="num" title="${esc(STUTTER_TIP)}">Stutters<br>/ min</th><th class="num" title="${esc(STEADY_TIP)}">Steady</th><th class="num">vs baseline</th><th></th></tr></thead><tbody>`;
  const NOT_SCORED = {
    capped: ['only capped runs', 'Every run was frame-capped. Test again with V-Sync and frame limiters off.'],
    'base-capped': ['baseline only capped', 'The baseline’s runs of this benchmark were all frame-capped, so there is nothing to compare with.'],
    'no-base': ['not run on baseline', 'The baseline hasn’t run this benchmark.'],
  };
  for (const b of r.benches) {
    const open = state.graphs.get(r.version);
    const on = open && open.benchKey === b.key && open.runId == null;
    const ns = NOT_SCORED[b.notScored];
    const vs = r.status === 'baseline' && !b.capped ? '<span class="faint">baseline</span>'
      : Number.isFinite(b.score) ? `${fmt(b.score)} · ${deltaCell(b.deltas.p1Low)}${b.ranked ? '' : ' <span class="faint small" title="Not every driver has run this benchmark, so it isn’t in the ranking. It’s shown here only.">not ranked</span>'}`
        : `<span class="faint" title="${esc(ns ? ns[1] : '')}">${esc(ns ? ns[0] : '—')}</span>`;
    html += `<tr><td>${esc(b.name)}
      ${b.noisy ? '<span class="badge warn" title="Runs differed by more than 3%">Results vary</span>' : ''}
      ${b.method ? `<span class="badge" title="${esc(b.method[1])}">${esc(b.method[0])}</span>` : ''}
      ${!b.capped && b.warnings && b.warnings.length ? `<span class="badge warn" title="${esc(b.warnings.join('\n'))}">Check</span>` : ''}
      </td>`;
    html += b.capped
      ? '<td class="num">0</td><td class="small faint" colspan="8">No uncapped runs yet</td>'
      : statCells(b);
    html += `<td class="num">${vs}</td><td style="text-align:right"><button class="btn small quiet ${on ? 'on' : ''}" data-graph-open="${esc(r.version)}" data-bench="${esc(b.key)}" aria-pressed="${on}">${icon('graph')}Frame times</button></td></tr>`;
    // A run pulled down by stalls only it had, with its graph.
    if (b.stallNote) {
      html += `<tr class="note-row"><td colspan="12" class="small"><span style="color:var(--warn)">⚠ ${esc(b.stallNote)}</span>
        ${(b.stallRuns || []).map((x) => `<button class="btn small link" data-graph-run="${x.id}" data-version="${esc(r.version)}" data-bench="${esc(b.key)}">Graph of ${esc(x.label)}</button>`).join(' ')}</td></tr>`;
    }
    // Capped runs: their own row, never mixed into the numbers above.
    const c = b.cappedStats;
    if (c) {
      html += `<tr class="capped-row"><td><span class="badge warn" title="${esc(c.warnings.join('\n'))}">capped</span> <span class="small faint">kept apart, not scored</span></td>
${statCells(c)}<td class="num"><span class="faint">—</span></td><td></td></tr>`;
    }
  }
  html += '</tbody></table><p class="small faint">Min and max FPS are never scored. Numbers in brackets are the average of the slowest frames, another way to measure the lows.</p>';
  html += `<div data-graph="${esc(r.version)}">${state.graphs.has(r.version) ? '<div class="small faint" style="margin-top:10px">Loading frame times…</div>' : ''}</div>`;
  for (const d of driftsFor(state.lb, r.version)) html += `<div class="small" style="margin-top:8px;color:var(--warn)">⚠ ${esc(driftLine(d))}</div>`;
  html += `<div class="small faint" style="margin-top:10px" data-stability="${esc(r.version)}">Loading stability…</div>`;
  html += `<div class="small faint" style="margin-top:10px" data-tests="${esc(r.version)}">Loading tests…</div>`;
  html += `<div class="small faint" style="margin-top:10px" data-runs="${esc(r.version)}">Loading runs…</div>`;
  return html;
}

function bindLeaderboard() {
  const ok = $('#whatsnew-ok');
  if (ok) ok.onclick = () => { state.whatsNew = null; api.whatsNew({ seen: true }); renderLeaderboard(); };
  const sel = $('#baseline');
  if (sel) sel.onchange = async () => {
    await api.updateSettings({ baseline: sel.value });
    await rerank();
  };
  document.querySelectorAll('[data-expand]').forEach((tr) => {
    tr.onclick = () => {
      const v = tr.dataset.expand;
      if (state.expanded.has(v)) state.expanded.delete(v); else state.expanded.add(v);
      renderLeaderboard();
    };
  });
  // An open driver's stability tests, tests and runs (details.js), loaded the first time one opens.
  if (state.expanded.size) import('./details.js').then((m) => { for (const v of state.expanded) { m.loadTestsInto(v); m.loadRunsInto(v); m.loadStabilityInto(v); } });
  for (const v of state.expanded) loadGraphInto(v);
  bindGraphButtons(document.querySelector('#page-leaderboard'));
  document.querySelectorAll('[data-snooze]').forEach((b) => {
    b.onclick = async () => {
      await api.updateSettings({ driftSnoozedUntil: Date.now() + 7 * DAY });
      await refreshState();
      await refreshLeaderboard();
      renderLeaderboard();
    };
  });
  bindGoto();
}

// --- drift ---

function driftsFor(lb, version) {
  return lb && lb.drift ? lb.drift.drifts.filter((d) => d.version === version) : [];
}

function driftLine(d) {
  const parts = METRICS.filter(([m]) => m !== 'p01Low' && Number.isFinite(d.pct[m])).map(([m, label]) => `${label} ${signed(d.pct[m])}`);
  return `${d.benchName}: ${parts.join(', ')} in its latest test (${new Date(d.latestAt).toLocaleDateString()}) compared with its earlier runs (noise ±${d.noise.toFixed(1)}%).`;
}

function driftBanners(lb) {
  const dr = lb.drift;
  if (!dr) return '';
  let html = '';
  const rem = dr.reminder;
  if (rem) {
    const why = [];
    if (rem.reasons.includes('age')) why.push(`its results are ${rem.days} days old`);
    if (rem.reasons.includes('windows')) why.push(`Windows was updated since (build ${esc(rem.osBuildThen)} → ${esc(rem.osBuildNow)})`);
    const s = `${why.join(' and ')}.`;
    html += notice('info', `Test your baseline ${esc(rem.version)} again`, `${s[0].toUpperCase()}${s.slice(1)} ${rem.newerDrivers} newer driver${rem.newerDrivers === 1 ? ' is' : 's are'} compared with ${rem.newerDrivers === 1 ? 'it' : 'them'}. Install ${esc(rem.version)} yourself and run the same benchmarks: if its results have moved, something other than the driver has changed.`, '<button class="btn" data-snooze>Remind me in a week</button>');
  }
  const base = driftsFor(lb, lb.baseline);
  if (base.length) {
    const worst = base.map((d) => d.worst);
    const lo = Math.min(...worst.map(Math.abs));
    const hi = Math.max(...worst.map(Math.abs));
    const dir = worst.filter((w) => w < 0).length >= worst.length / 2 ? 'lower' : 'higher';
    const range = lo.toFixed(0) === hi.toFixed(0) ? `${hi.toFixed(0)}%` : `${lo.toFixed(0)}–${hi.toFixed(0)}%`;
    html += notice('warn', 'Your baseline driver’s results have changed', `${esc(lb.baseline)} scored ${range} ${dir} on ${base.length} benchmark${base.length === 1 ? '' : 's'} in its latest test (${esc(new Date(Math.max(...base.map((d) => d.latestAt))).toLocaleDateString())}), so something else on this PC has changed. Test your drivers again to compare them fairly.`);
  }
  return html;
}

// --- by benchmark ---

// One chart per benchmark (each set of benchmark settings is its own).
function byBenchmark(lb) {
  const rows = lb.rows.filter((r) => r.benches && r.benches.length);
  if (rows.length === 0) return '';
  const keys = new Map();
  for (const r of rows) for (const b of r.benches) if (!b.capped && !keys.has(b.key)) keys.set(b.key, b.name);
  if (keys.size === 0) return '';
  const sorted = [...keys].sort((a, b) => a[1].localeCompare(b[1]));
  const charts = sorted.map(([key, name]) => benchChart(rows, key, name));
  const anyBase = charts.some((c) => c.hasBase);
  return `<h2>By benchmark</h2>
    <p class="small muted">Each driver’s typical run. Longer bars are better${anyBase ? ', and the dashed line is the baseline’s 1% low' : ''}. Point at a driver for every number.</p>
    <div class="legend">${BAR_METRICS.map(([m, label]) => `<span><i class="sw" style="background:${METRIC_COLORS[m]}"></i>${label}</span>`).join('')}</div>
    <div class="bench-charts">${charts.map((c) => c.html).join('')}</div>`;
}

function benchChart(rows, key, name) {
  // Uncapped runs only (capped ones are in the driver's details).
  const withBench = rows.map((r) => ({ r, b: r.benches.find((x) => x.key === key) })).filter((x) => x.b && !x.b.capped);
  const baseRow = withBench.find((x) => x.r.status === 'baseline');
  const groups = withBench.map(({ r, b }) => {
    const isBase = r.status === 'baseline';
    const d = b.deltas && b.deltas.p1Low;
    let note = '';
    let noteClass = 'faint';
    if (isBase) note = 'baseline';
    else if (d && Number.isFinite(d.pct)) {
      note = d.tie ? 'Same 1% low' : `${signed(d.pct)} 1% low`;
      if (!d.tie) noteClass = d.pct > 0 ? 'up' : 'down';
    }
    const tip = [`${r.version}${isBase ? ' (baseline)' : ''} · ${b.runs} counted run${b.runs === 1 ? '' : 's'}`];
    for (const [m, label] of BAR_METRICS) {
      const rg = b.range && b.range[m];
      const spread = rg && Number.isFinite(rg.min) && rg.max > rg.min ? ` (runs ${fmt(rg.min)}–${fmt(rg.max)})` : '';
      const dm = !isBase && b.deltas && b.deltas[m] && Number.isFinite(b.deltas[m].pct) ? (b.deltas[m].tie ? ' · same' : ` · ${signed(b.deltas[m].pct)}`) : '';
      tip.push(`${label}: ${fmt(b.median[m])} FPS${spread}${dm}`);
    }
    return {
      label: r.version, sub: isBase ? 'baseline' : `${b.runs} run${b.runs === 1 ? '' : 's'}`, strong: isBase,
      bars: BAR_METRICS.map(([m]) => ({ value: b.median[m], color: METRIC_COLORS[m] })),
      note, noteClass, tip,
    };
  });
  const baseP1 = baseRow ? baseRow.b.median.p1Low : NaN;
  const only = withBench.length === 1 ? `<span class="small faint">Only ${esc(withBench[0].r.version)} so far: test another driver on it to compare.</span>` : '';
  return {
    hasBase: Number.isFinite(baseP1),
    html: `<div class="card chart-card" data-bench-chart="${esc(key)}"><div class="row-between"><h3>${esc(name)}</h3>${only}</div>${barChart({
      groups,
      width: 380, // half the main column: drawn at the size it's shown, so text stays full size
      ref: Number.isFinite(baseP1) ? { value: baseP1, label: `baseline 1% low ${fmt(baseP1, 0)}` } : null,
      ariaLabel: `${name}: average, 1% low and 0.1% low FPS per driver`,
    })}</div>`,
  };
}

// --- frame-time graphs ---

function bindGraphButtons(root) {
  if (!root) return;
  root.querySelectorAll('[data-graph-open]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const v = b.dataset.graphOpen;
      const cur = state.graphs.get(v);
      if (cur && cur.benchKey === b.dataset.bench && cur.runId == null) state.graphs.delete(v);
      else state.graphs.set(v, { benchKey: b.dataset.bench, runId: null });
      renderLeaderboard();
    };
  });
  root.querySelectorAll('[data-graph-run]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      state.graphs.set(b.dataset.version, { benchKey: b.dataset.bench, runId: Number(b.dataset.graphRun) });
      renderLeaderboard();
      const box = document.querySelector(`[data-graph="${CSS.escape(b.dataset.version)}"]`);
      if (box) box.scrollIntoView({ block: 'nearest' });
    };
  });
}

// The frame-time graph and its Stutters list (graph.js), loaded the first time one opens.
let graphCode = null;
async function loadGraphInto(version) {
  if (!state.graphs.has(version)) return;
  graphCode ||= import('./graph.js');
  (await graphCode).loadGraphInto(version);
}

function bindGoto() {
  document.querySelectorAll('[data-goto]').forEach((b) => { b.onclick = () => showPage(b.dataset.goto); });
}

// --- getting the tools ---
// Missing tools: Download (their official page, in your browser) and Choose….

function toolButtons(key, size = 'small') {
  return `<button class="btn ${size}" data-download="${esc(key)}">${icon('download')}Download</button> <button class="btn ${size}" data-tool="${esc(key)}">Choose…</button>`;
}

const missingTools = () => {
  const a = state.app;
  return a ? Object.keys(a.toolDownloads || {}).filter((k) => !a.tools[k]) : [];
};

// 7-Zip was just found: the installers it was needed for are checked now.
function sevenZipFound(before) {
  if (before.includes('sevenZip') && state.app.tools.sevenZip) refreshFolder().then(renderDrivers);
}

async function rescanTools(report) {
  const before = missingTools();
  const r = await api.rescanTools();
  if (r.changed) await refreshState();
  sevenZipFound(before);
  if (report) {
    const found = before.filter((k) => state.app.tools[k]).map((k) => state.app.toolDownloads[k].name);
    const still = missingTools().map((k) => state.app.toolDownloads[k].name);
    state.toolMsg = found.length ? `Found ${found.join(', ')}.${still.length ? ` Still missing: ${still.join(', ')}.` : ''}`
      : still.length ? `Still missing: ${still.join(', ')}. If you installed it somewhere else, use Choose….` : 'Every tool is found.';
  }
  if (r.changed || report) render();
}

function bindToolButtons(root) {
  root.querySelectorAll('[data-download]').forEach((b) => {
    b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); api.openToolDownload(b.dataset.download); };
  });
  root.querySelectorAll('[data-tool]').forEach((b) => {
    b.onclick = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const before = missingTools();
      const st = await api.chooseTool(b.dataset.tool);
      if (st) { state.app = st; sevenZipFound(before); render(); }
    };
  });
  root.querySelectorAll('[data-rescan]').forEach((b) => {
    b.onclick = async () => { b.disabled = true; await rescanTools(true); };
  });
}

// Coming back to the window: look for missing tools again, and for a driver
// or screen change since (not while a game is watched).
let rescanBusy = false;
window.addEventListener('focus', async () => {
  if (rescanBusy || !state.app || state.running) return;
  rescanBusy = true;
  try {
    if (missingTools().length) await rescanTools(false);
    if ((await api.watchState()).phase !== 'idle') return;
    const seen = (a) => [a.driver?.version, a.settings.width, a.settings.height].join();
    if (state.running || seen(await api.state()) === seen(state.app)) return;
    await refreshState();
    renderLeaderboard();
    renderTest();
    renderDrivers();
    renderSettings();
  } finally { rescanBusy = false; }
});

const toolName = (key) => (state.app && state.app.toolDownloads && state.app.toolDownloads[key] ? state.app.toolDownloads[key].name : key);

function benchRow(b, s) {
  const checked = s.selectedBenchmarks.includes(b.id) && b.available;
  const open = state.benchOpen === b.id;
  const what = b.sets.length === 1
    ? `${b.resultsName.split(' · ').slice(1, 2).join('')} · ${b.changed ? b.summary : 'Default settings'}`
    : `Once per set: ${b.sets.filter((x) => !x.sameAs).map((x) => setName(b, x)).join(' | ')}`;
  let html = `<div class="bench-item ${b.available ? '' : 'off'} ${open ? 'open' : ''}">
    <label><input type="checkbox" data-bench="${esc(b.id)}" ${checked ? 'checked' : ''} ${b.available && !state.running ? '' : 'disabled'}>
    <div style="min-width:0"><div class="name">${esc(b.name)}${b.sets.length > 1 ? ` <span class="badge info" title="Runs once per set of settings, each kept apart">${b.sets.filter((x) => !x.sameAs).length} sets of settings</span>` : b.changed ? ' <span class="badge info" title="Its settings differ from the defaults, so its results are kept apart">Custom settings</span>' : ''}</div>
    <div class="small muted">${esc(b.description)}</div>
    ${b.available ? '' : `<div class="small tool-missing"><span class="down">${esc(toolName(b.tool))} isn’t installed.</span> ${toolButtons(b.tool)}</div>`}</div></label>
    <div class="bench-foot"><span class="small muted bench-summary" title="${esc(b.summary)}">${esc(what)}</span>
    <button class="btn small quiet ${open ? 'on' : ''}" data-bench-settings="${esc(b.id)}" aria-expanded="${open}">${icon('sliders')}${open ? 'Done' : 'Settings'}</button></div>`;
  if (open) {
    const dis = state.running ? 'disabled' : '';
    const many = b.sets.length > 1;
    html += `<div class="bench-settings">${b.sets.map((set, si) => `<div class="bench-set" data-set-block="${si}">
      ${many ? `<div class="row-between bench-set-head"><b class="small">Set ${si + 1}</b><button class="btn small link" data-bench-remove="${esc(b.id)}" data-set="${si}" ${dis}>Remove</button></div>` : ''}
      <div class="fields">${b.options.map((o) => `<div class="field"><label for="bo-${esc(b.id)}-${si}-${esc(o.key)}">${esc(o.label)}</label>
      <select id="bo-${esc(b.id)}-${si}-${esc(o.key)}" data-bench-opt="${esc(b.id)}" data-set="${si}" data-key="${esc(o.key)}" ${dis}>${o.choices.map((c) => `<option value="${esc(c.value)}" ${set.picked[o.key] === c.value ? 'selected' : ''}>${esc(c.label)}${c === o.choices[0] && o.key !== 'res' ? ' (default)' : ''}</option>`).join('')}</select></div>`).join('')}</div>
      <div class="small muted" style="margin-top:8px">${set.sameAs ? `<span style="color:var(--warn)">The same as set ${set.sameAs}, so it runs once. Change a setting to make it different.</span>` : `Results are saved as <b>${esc(set.resultsName)}</b>.`}</div></div>`).join('')}
      <div class="small muted" style="margin-top:10px">Changing a setting starts a separate entry, so results with different settings are never compared.${many ? ' The test runs this benchmark once per set.' : ''}</div>
      <div class="row-between" style="margin-top:10px"><button class="btn small" data-bench-add="${esc(b.id)}" ${b.sets.length < b.maxSets && !state.running ? '' : 'disabled'} title="Run this benchmark again in the same test with other settings">${icon('plus')}Add another set of settings</button>
      <button class="btn small" data-bench-reset="${esc(b.id)}" ${b.changed && !state.running ? '' : 'disabled'}>Reset to defaults</button></div></div>`;
  }
  return `${html}</div>`;
}

// Retest unsure benchmarks on the installed driver, each with its own settings.
function retestHtml(a, canStart) {
  const r = a.retest;
  if (!r || state.running) return '';
  const WHY = { noisy: 'its runs disagree', close: 'too close to call', older: 'measured the older way' };
  let html = '<h2>Retest unsure benchmarks</h2><div class="card" id="retest-card">';
  if (r.benches.length) {
    html += `<div class="row-between"><div><div>On ${esc(r.version)}: ${r.benches.map((b) => `<b>${esc(b.name)}</b> <span class="muted small">(${b.why.map((w) => (w === 'close' && b.vs ? `too close to call with ${esc(b.vs)}` : WHY[w])).join(', ')})</span>`).join(', ')}.</div>
      <div class="small muted" style="margin-top:4px">Runs them again with the same settings, adding to the results they have, so the noise narrows. About ${fmtTime(r.minutes * 60)}, benchmarks only.${r.after ? ` ${esc(r.after)}` : ''}</div></div>
      <button class="btn" id="retest" ${canStart ? '' : 'disabled'}>Retest these</button></div>`;
  }
  if (r.elsewhere) {
    const list = r.elsewhere.names.map(esc).join(' and ');
    html += `<div class="small muted" ${r.benches.length ? 'style="margin-top:10px"' : ''}>${list} ${r.elsewhere.names.length === 1 ? 'is' : 'are'} too close to call because <b>${esc(r.elsewhere.version)}</b>’s runs disagree, not this driver’s, so retesting this driver won’t settle ${r.elsewhere.names.length === 1 ? 'it' : 'them'}. Install ${esc(r.elsewhere.version)} and retest it, or leave out its noisy test (Leaderboard → ${esc(r.elsewhere.version)} → Tests).</div>`;
  }
  return `${html}</div>`;
}

// A set's results name, without the benchmark's: "2560×1440 · OpenGL".
function setName(b, set) {
  return set.resultsName.startsWith(`${b.name} · `) ? set.resultsName.slice(b.name.length + 3) : set.resultsName;
}

// Save a benchmark's settings (only what differs from the defaults).
async function saveBenchSettings(id, values) {
  const all = { ...state.app.settings.benchSettings };
  if (values) all[id] = values; else delete all[id];
  await saveSettings({ benchSettings: all });
  await refreshState();
  renderTest();
}

function renderTest() {
  const el = $('#page-test');
  const a = state.app;
  if (!a) return;
  const s = a.settings;
  const d = a.driver;
  const f = d ? folderEntry(d.version) : null;
  const testedRuns = d && state.lb ? (state.lb.rows.find((r) => r.version === d.version) || {}).totalRuns || 0 : 0;

  let html = '<h1>Run test</h1><p class="sub">Install a driver, then test it here. DriverDuel never installs or removes drivers.</p>';
  if (!a.elevated) html += notice('warn', 'DriverDuel isn’t running as admin', 'Recording frames needs admin rights. Restart as admin to run tests.', '<button class="btn" id="restart-admin">Restart as admin</button>');
  if (state.sessionWarning) html += notice('warn', 'Check this test', esc(state.sessionWarning));
  if (!a.tools.presentmon) html += notice('bad', 'PresentMon wasn’t found', `Every test needs it to record frames. ${esc(a.toolDownloads.presentmon.how)}`, `<span class="nowrap">${toolButtons('presentmon')}</span>`);

  html += '<div class="cols"><div class="main"><h2>Benchmarks</h2><div class="bench-list">';
  for (const b of a.benchmarks) html += benchRow(b, s);
  html += '</div>';

  const legCount = s.stressHeaven && a.tools.heaven ? 3 : 2;
  const presetOpts = [['off', 'Off'], ...Object.entries(a.presets).map(([k, p]) => [k, `${p.label} · ${legCount} × ${p.legMinutes} min`])]
    .map(([k, label]) => `<option value="${k}" ${s.stabilityPreset === k ? 'selected' : ''}>${esc(label)}</option>`).join('');
  html += `<h2>Stability test</h2><div class="card row-between" style="align-items:flex-start;flex-wrap:nowrap"><div style="max-width:680px">
    <div>Runs after the benchmarks: FurMark OpenGL, then Vulkan${s.stressHeaven ? ', then Unigine Heaven looped' : ''}, back to back.</div>
    ${a.tools.heaven ? `<label class="small" style="display:block;margin-top:6px"><input type="checkbox" id="stress-heaven" ${s.stressHeaven ? 'checked' : ''} ${state.running ? 'disabled' : ''}> Also run Unigine Heaven in a loop (DirectX 11), which is closer to a game than FurMark</label>` : ''}
    <details class="more"><summary>What counts as a failure</summary><div class="small muted"><b>Fails</b> on driver resets, NVIDIA driver errors, GPU hangs, blue screens, crashes, or no new frames for 10+ seconds.
    <b>Warns</b> on corrected hardware errors and single frames over 500 ms. Hardware errors only count when they come from the graphics card’s own PCIe link${a.gpuPath && a.gpuPath.length === 0 ? ' (link not found, so every hardware error counts)' : ''}; errors from other devices are listed but don’t count. Heat or power throttling is recorded but isn’t a failure.</div></details></div>
    <select id="stab-preset" ${state.running ? 'disabled' : ''}>${presetOpts}</select></div>`;

  const chosen = a.benchmarks.filter((b) => s.selectedBenchmarks.includes(b.id) && b.available);
  const count = chosen.length;
  // One warm-up per test, before the first benchmark.
  const benchS = chosen.reduce((t, b) => t + b.minutes * 60, 0) + (count ? chosen[0].warmupMinutes * 60 : 0);
  const stressS = s.stabilityPreset !== 'off' && a.presets[s.stabilityPreset] ? a.presets[s.stabilityPreset].legMinutes * 60 * legCount + 40 : 0;
  const canStart = a.elevated && a.tools.presentmon && d && (count > 0 || stressS > 0);
  const checking = state.ready === 'checking';
  const busy = !state.running && state.ready && state.ready.gpuUsers && state.ready.gpuUsers.length ? state.ready.gpuUsers : null;
  html += retestHtml(a, canStart && !checking && !busy);
  const eta = etaNow();
  html += `<div class="card" style="margin-top:16px"><div id="total" ${eta ? '' : 'hidden'}><div class="row-between small"><b>Whole test</b><span id="total-left" class="muted">${eta ? esc(eta.text) : ''}</span></div>
    <div class="progress total"><div id="total-bar"></div></div></div><div id="run-status" class="small">${esc(progressText())}</div>
    <div class="progress" ${state.running ? '' : 'hidden'}><div id="run-bar"></div></div><div id="live">${liveHtml()}</div></div>
    <h2>Log${state.logFrom ? ` <span class="faint small">· the last test, ${esc(new Date(state.logFrom.startedAt).toLocaleString())}</span>` : ''}</h2><div class="log" id="log">${state.log.map((l) => `<div>${esc(new Date(l.at).toLocaleTimeString())}  ${esc(l.message)}</div>`).join('')}</div></div>`;

  // The side panel: the driver, the settings, and Start (always in view).
  const seconds = (n) => `${n} seconds`;
  html += `<aside class="side"><div class="card"><div class="label-sm">Detected driver</div>
    <div class="big-version">${d ? esc(d.version) : 'None'}</div>
    <div class="small muted">${d ? esc(d.gpuName) : 'No NVIDIA GPU found'}</div>
    <div class="tags">${f ? `<span class="badge">In your folder</span>${sigBadge(FILE_SIG, f.fileSig, f.fileSigner)}` : `<span class="badge">${s.driverFolder && !state.folder ? 'Checking your folder…' : 'Not in your folder'}</span>`}
    ${testedRuns ? `<span class="badge info" title="New runs add to them">${testedRuns} run${testedRuns === 1 ? '' : 's'} already</span>` : '<span class="badge">Not tested yet</span>'}</div></div>
    <div class="card"><div class="row-between" style="margin-bottom:8px"><span class="small muted">Test settings</span><button class="btn small quiet" data-goto="settings">${icon('sliders')}Change</button></div>
    <dl class="kv"><dt>Resolution</dt><dd>${s.width} × ${s.height}</dd>
    <dt>Test length</dt><dd><select id="test-length" ${state.running ? 'disabled' : ''}><option value="standard" ${s.testLength === 'quick' ? '' : 'selected'}>Standard</option><option value="quick" ${s.testLength === 'quick' ? 'selected' : ''}>Quick (shorter FurMark runs)</option></select></dd>
    <dt>Runs</dt><dd>${s.minRuns} per benchmark${s.minRuns === 3 ? ' (FurMark and Heaven stop at 2 that match)' : ''}${s.maxRuns > s.minRuns ? `, up to ${s.maxRuns} if results vary` : ''}</dd>
    <dt>Run length</dt><dd>FurMark ${seconds(a.lengths.runDurationS)}, the others run in full</dd>
    <dt>Warm-up</dt><dd>${a.lengths.warmupDurationS ? `${seconds(a.lengths.warmupDurationS)}, once at the start` : 'None'}</dd></dl></div>
    <div class="card go late" id="actionbar">`;
  if (busy) {
    const one = (u) => `<b>${esc(u.label)}</b> (${u.kind ? `${esc(u.kind)}, ` : ''}${u.pct}% of the GPU)`;
    html += `<div id="ready-busy" class="small" style="margin-bottom:14px">${busy.length === 1 ? `${one(busy[0])} is` : `${busy.map(one).join(', ')} are`} using the GPU right now, which lowers the results. Close ${busy.length === 1 ? 'it' : 'them'}, then check again.
      <div class="row-gap" style="margin-top:10px"><button class="btn small" id="ready-again">Check again</button><button class="btn small" id="ready-anyway">Start anyway</button><button class="btn small" id="ready-cancel">Cancel</button></div></div>`;
  }
  html += `<div class="est">${state.running ? '' : '<span>Time needed</span>'}<b id="bar-left">${state.running ? esc(eta ? eta.text : 'Running…') : `About ${fmtTime(benchS + stressS)}`}</b></div>
    ${state.running ? `<button class="btn danger big" id="stop-test">${icon('stop')}Stop</button>` : `<button class="btn primary big" id="start-test" ${canStart && !checking && !busy ? '' : 'disabled'}>${icon('play')}${checking ? 'Checking the PC…' : 'Start test'}</button>`}
    <p class="small muted">Leave the mouse and keyboard alone until it ends${state.running ? ', and don’t let Claude or other apps use them' : ''}.</p></div></aside></div>`;

  el.innerHTML = html;
  const logEl = $('#log');
  logEl.scrollTop = logEl.scrollHeight;

  el.querySelectorAll('[data-bench]').forEach((cb) => {
    cb.onchange = async () => {
      const ids = [...el.querySelectorAll('[data-bench]:checked')].map((x) => x.dataset.bench);
      await saveSettings({ selectedBenchmarks: ids });
      renderTest();
    };
  });
  const sh = $('#stress-heaven');
  if (sh) sh.onchange = async () => {
    await saveSettings({ stressHeaven: sh.checked });
    renderTest();
  };
  el.querySelectorAll('[data-bench-settings]').forEach((btn) => {
    btn.onclick = () => { state.benchOpen = state.benchOpen === btn.dataset.benchSettings ? null : btn.dataset.benchSettings; renderTest(); };
  });
  // Every set of one benchmark, as shown (set number → its choices).
  const setsOf = (id) => {
    const sets = [];
    for (const x of el.querySelectorAll(`[data-bench-opt="${CSS.escape(id)}"]`)) {
      const i = Number(x.dataset.set);
      (sets[i] ||= {})[x.dataset.key] = x.value;
    }
    return sets.filter(Boolean);
  };
  el.querySelectorAll('[data-bench-opt]').forEach((sel) => {
    sel.onchange = () => saveBenchSettings(sel.dataset.benchOpt, setsOf(sel.dataset.benchOpt));
  });
  // A new set starts as a copy of the last one, ready to change.
  el.querySelectorAll('[data-bench-add]').forEach((btn) => {
    btn.onclick = () => { const sets = setsOf(btn.dataset.benchAdd); saveBenchSettings(btn.dataset.benchAdd, [...sets, { ...sets.at(-1) }]); };
  });
  el.querySelectorAll('[data-bench-remove]').forEach((btn) => {
    btn.onclick = () => saveBenchSettings(btn.dataset.benchRemove, setsOf(btn.dataset.benchRemove).filter((_, i) => i !== Number(btn.dataset.set)));
  });
  el.querySelectorAll('[data-bench-reset]').forEach((btn) => { btn.onclick = () => saveBenchSettings(btn.dataset.benchReset, null); });
  const tl = $('#test-length');
  if (tl) tl.onchange = async () => {
    await saveSettings({ testLength: tl.value });
    await refreshState();
    renderTest();
  };
  const preset = $('#stab-preset');
  if (preset) preset.onchange = async () => {
    await saveSettings({ stabilityPreset: preset.value });
    renderTest();
  };
  // retest: the unsure benchmarks instead of the ticked ones.
  const begin = async (check, retest = state.readyRetest) => {
    state.readyRetest = retest;
    const ids = [...el.querySelectorAll('[data-bench]:checked')].map((x) => x.dataset.bench);
    state.ready = 'checking';
    renderTest();
    await refreshState().catch(() => {}); // the screen may have changed since
    if (check) {
      // Programs using the GPU lower the results: list them before starting.
      let r = null;
      try { r = await api.readyCheck(); } catch { /* start without it */ }
      if (r && r.gpuUsers.length) {
        state.ready = r;
        renderTest();
        return;
      }
    }
    state.ready = null;
    state.log = [];
    state.logFrom = null;
    state.sessionWarning = null;
    state.readyRetest = false;
    // Before asking: if the test is refused, its 'end' (which clears this) can come first.
    state.running = true;
    renderTest();
    try {
      if (retest) await api.startRetest(); else await api.startTest(ids);
    } catch (err) {
      state.running = false;
      addLog(errText(err));
    }
    renderTest();
  };
  const start = $('#start-test');
  if (start) start.onclick = () => begin(true, false);
  const retestBtn = $('#retest');
  if (retestBtn) retestBtn.onclick = () => begin(true, true);
  const again = $('#ready-again');
  if (again) again.onclick = () => begin(true);
  const anyway = $('#ready-anyway');
  if (anyway) anyway.onclick = () => begin(false);
  const cancelReady = $('#ready-cancel');
  if (cancelReady) cancelReady.onclick = () => { state.ready = null; state.readyRetest = false; renderTest(); };
  const stop = $('#stop-test');
  if (stop) stop.onclick = () => api.cancelTest();
  const ra = $('#restart-admin');
  if (ra) ra.onclick = async () => {
    const ok = await api.restartAsAdmin();
    if (!ok) addLog('Admin prompt was declined.');
  };
  bindGoto();
  bindToolButtons(el);
  updateProgressBar();
}

function progressText() {
  const p = state.progress;
  if (!state.running) return p && p.phase === 'end' ? `Last test: ${p.status}${p.note ? ` · ${p.note}` : ''}` : 'Ready.';
  if (p && p.phase === 'stress') {
    const parts = [`Stress ${p.index}/${p.count} · ${p.benchName}`, `${fmtClock(p.elapsedS)} / ${fmtClock(p.durationS)}`];
    if (Number.isFinite(p.fps)) parts.push(`${p.fps} FPS`);
    if (Number.isFinite(p.temp)) parts.push(`${Math.round(p.temp)}°C`);
    if (Number.isFinite(p.clock)) parts.push(`${Math.round(p.clock)} MHz`);
    if (Number.isFinite(p.power)) parts.push(`${Math.round(p.power)} W`);
    parts.push(`${p.hitches} long frame${p.hitches === 1 ? '' : 's'}`);
    if (p.problems) parts.push(`${p.problems} problem${p.problems === 1 ? '' : 's'}`);
    return parts.join(' · ');
  }
  if (!p || p.phase !== 'run') return 'Starting…';
  return `${p.benchName} · ${p.isWarmup ? 'warm-up (not counted)' : `run ${p.runIndex}`}${p.durationS ? ` · ${p.durationS} s` : ''}`;
}

// Live FPS: now, and min / average / max of the measured part so far.
function liveHtml() {
  const l = state.live;
  if (!state.running || !l) return '';
  const fmt = (v) => (Number.isFinite(v) ? Math.round(v) : '–');
  let status;
  if (l.done) status = '<span class="badge">Finished, working out results…</span>';
  else if (l.recording) status = '<span class="badge good">● Recording</span>';
  else status = '<span class="badge">Loading, not recorded yet</span>';
  const st = l.stats || {};
  return `<div class="live">${status}
    <div class="live-row"><div><div class="live-big">${fmt(l.fps)}</div><div class="small muted">FPS now</div></div>
    <div><div class="live-num">${fmt(st.min)}</div><div class="small muted">Min</div></div>
    <div><div class="live-num">${fmt(st.avg)}</div><div class="small muted">Average</div></div>
    <div><div class="live-num">${fmt(st.max)}</div><div class="small muted">Max</div></div></div>
    <div class="small muted">Min and max are per-second counts, shown only, never scored.</div></div>`;
}

function updateLive() {
  const el = $('#live');
  if (el) el.innerHTML = liveHtml();
}

// The whole test's progress and time left (estimated in the main process).
function etaNow(now = Date.now()) {
  const e = state.eta;
  if (!state.running || !e) return null;
  const total = e.endAt - e.startedAt;
  const frac = total > 0 ? Math.min(1, Math.max(0, (now - e.startedAt) / total)) : 0;
  const leftS = Math.max(0, (e.endAt - now) / 1000);
  if (leftS < 60) return { frac, text: 'Under a minute left' };
  const m = Math.ceil(leftS / 60);
  const left = m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
  return { frac, text: `About ${left} left · done around ${new Date(e.endAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` };
}

function updateTotalBar() {
  const box = $('#total');
  if (!box) return;
  const eta = etaNow();
  if (box.hidden !== !eta) box.hidden = !eta;
  if (!eta) return;
  const t = `scaleX(${eta.frac.toFixed(3)})`;
  const bar = $('#total-bar');
  if (bar.style.transform !== t) bar.style.transform = t;
  for (const txt of [$('#total-left'), $('#bar-left')]) if (txt && txt.textContent !== eta.text) txt.textContent = eta.text;
}

function updateProgressBar() {
  updateTotalBar();
  const bar = $('#run-bar');
  if (!bar) return;
  const p = state.progress;
  let frac = 0;
  if (state.running && p && (p.phase === 'run' || p.phase === 'stress') && p.durationS) {
    const elapsed = p.phase === 'stress' ? p.elapsedS + (Date.now() - p.at) / 1000 : (Date.now() - p.at) / 1000;
    frac = Math.min(1, Math.max(0, elapsed / p.durationS));
  }
  const t = `scaleX(${frac.toFixed(3)})`;
  if (bar.style.transform !== t) bar.style.transform = t;
}

// Only the last LOG_LINES lines.
const LOG_LINES = 1000;
function addLog(message) {
  state.log.push({ at: Date.now(), message });
  if (state.log.length > LOG_LINES) state.log.splice(0, state.log.length - LOG_LINES);
  const logEl = $('#log');
  if (logEl) {
    const div = document.createElement('div');
    div.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
    logEl.appendChild(div);
    while (logEl.childElementCount > LOG_LINES) logEl.firstElementChild.remove();
    logEl.scrollTop = logEl.scrollHeight;
  }
}

function renderDrivers() {
  const el = $('#page-drivers');
  const a = state.app;
  if (!a) return;
  const f = state.folder;
  const folder = a.settings.driverFolder;
  let html = `<h1>Driver folder</h1><p class="sub">The driver installers you’ve downloaded, and which ones still need a test. DriverDuel only reads them and never runs them.</p>`;
  if (f && f.error) html += notice('bad', 'Couldn’t read the folder', esc(f.error));
  html += '<div class="cols"><div class="main">';
  let progress = '';

  if (!folder) {
    html += '<div class="card empty"><h2>No folder chosen</h2><p>Choose the folder where you keep your NVIDIA driver installers.</p></div>';
  } else if (!f) {
    html += '<div class="card empty"><h2>Checking the folder…</h2><p>New driver installers take a few seconds each.</p></div>';
  } else if (f.drivers.length === 0) {
    html += '<div class="card empty"><h2>No driver installers found</h2><p>Files need a version like 626.10 in their name or properties.</p></div>';
  } else {
    const tested = new Map((state.lb ? state.lb.rows : []).map((r) => [r.version, r]));
    html += `<div class="table-card"><table><thead><tr><th>Version</th><th>File</th><th>Signed by</th><th>Driver signed by</th><th>Status</th><th></th></tr></thead><tbody>`;
    const done = (v) => tested.has(v) && tested.get(v).totalRuns > 0;
    const all = [...new Set(f.drivers.map((d) => d.version))];
    const todo = all.filter((v) => !done(v));
    const now = a.driver && todo.includes(a.driver.version) ? a.driver.version : null;
    const next = todo.find((v) => v !== now);
    progress = `<div class="card"><div class="row-between"><span class="small muted">Drivers tested</span><b>${all.length - todo.length} of ${all.length}</b></div>
      <div class="progress"><div style="transform:scaleX(${(1 - todo.length / all.length).toFixed(3)})"></div></div>
      <div class="small muted">${[now ? `${esc(now)} is installed and ready to test.` : '', next ? `${now ? 'After that, install' : 'Install'} ${esc(next)}${now ? '' : ' next, then test it'}.` : ''].join(' ').trim() || 'Every driver in this folder is tested.'}</div></div>`;
    for (const d of f.drivers) {
      const t = tested.get(d.version);
      const installed = a.driver && a.driver.version === d.version;
      let status;
      if (t && t.totalRuns > 0) status = `<span class="badge good">Tested · ${t.totalRuns} runs</span>`;
      else if (installed) status = '<span class="badge info">Installed · ready to test</span>';
      else status = '<span class="badge">Not tested</span>';
      if (t && t.status === 'baseline') status += ' <span class="badge info">Baseline</span>';
      html += `<tr><td><b>${esc(d.version)}</b></td><td class="small mono" title="${esc(d.path)}">${esc(d.path.split(/[\\/]/).pop())}</td>
        <td>${sigBadge({ ...FILE_SIG, nvidia: DRIVER_SIG.nvidia }, d.fileSig, d.fileSigner)}</td><td>${sigBadge(DRIVER_SIG, d.driverSig, d.driverSigner)}</td><td>${status}</td>
        <td>${installed ? '<button class="btn small" data-goto="test">Test this driver</button>' : ''}</td></tr>`;
    }
    html += '</tbody></table></div>';
    if (f.skipped) html += `<p class="small faint">${f.skipped} other program${f.skipped === 1 ? '' : 's'} in the folder had no driver version and ${f.skipped === 1 ? 'was' : 'were'} left out.</p>`;
    const notInFolder = (state.lb ? state.lb.tested : []).filter((v) => !f.drivers.some((d) => d.version === v));
    if (notInFolder.length) html += `<p class="small faint">Tested but not in this folder: ${notInFolder.map(esc).join(', ')}</p>`;
  }
  html += `</div><aside class="side">${progress}<div class="card"><div class="label-sm">Folder</div><div class="mono small" style="word-break:break-word">${folder ? esc(folder) : 'None chosen'}</div>
    <div class="row-gap" style="margin-top:12px"><button class="btn" id="choose-folder">${folder ? 'Change folder' : 'Choose folder'}</button>${folder ? '<button class="btn" id="rescan">Rescan</button>' : ''}</div></div></aside></div>`;
  el.innerHTML = html;
  $('#choose-folder').onclick = async () => {
    try {
      const res = await api.chooseDriverFolder();
      if (!res) return;
      state.folder = res;
    } catch { await refreshFolder(); } // the check failed: the page says why
    await refreshState();
    await refreshLeaderboard();
    render();
  };
  const rescan = $('#rescan');
  if (rescan) rescan.onclick = async () => { rescan.disabled = true; await refreshFolder(); await refreshLeaderboard(); render(); };
  bindGoto();
}

// Updates: downloaded in the background, installed on close or with Restart to update.
function updaterHtml() {
  const u = state.updater || { status: 'off' };
  const onClose = state.app?.settings.installUpdatesOnClose !== false;
  const v = esc(u.current || state.app?.version || '');
  const busy = state.running ? 'disabled title="Not while a test is running"' : '';
  let button = `<button class="btn" id="update-check" ${busy}>Check now</button>`;
  let text;
  switch (u.status) {
    case 'dev': text = `Version ${v} (development copy). Updates work in the installed app.`; break;
    case 'off': text = `Version ${v}. This copy has no update server set up yet, so it can’t update itself. To update, run the newer installer; your results are kept.`; break;
    case 'checking': text = `Version ${v}. Checking for updates…`; break;
    case 'downloading': text = `Version ${v}. Downloading ${esc(u.version || 'the update')}… ${u.percent ?? 0}%`; break;
    case 'ready':
      text = `Version ${esc(u.version)} is downloaded. ${onClose ? 'It installs silently when you close DriverDuel, or ' : ''}Restart to update installs it now and opens the app again (Windows asks for admin as usual).`;
      button = `<button class="btn primary" id="update-install" ${busy}>Restart to update</button>`;
      break;
    case 'error': text = `Version ${v}. Couldn’t check for updates: ${esc(u.message || 'unknown error')}`; break;
    default: text = `Version ${v}. ${u.status === 'none' ? 'Up to date. ' : ''}Updates download in the background (never during a test)${onClose ? ' and install silently when you close DriverDuel.' : '; you choose when to restart and install them.'}`;
  }
  if (['dev', 'off', 'checking', 'downloading'].includes(u.status)) button = '';
  const toggle = u.status === 'dev' || u.status === 'off' ? '' : `<label class="small" style="display:block;margin-top:8px"><input type="checkbox" id="update-on-close" ${onClose ? 'checked' : ''}> Install updates when DriverDuel closes</label>`;
  return `<div style="max-width:700px" class="small muted">${text} <button class="btn link small" id="whatsnew-show">What’s new in ${esc(state.app?.version || '')}</button>${state.updaterMsg ? ` <span class="down">${esc(state.updaterMsg)}</span>` : ''}${toggle}</div>${button}`;
}

function bindUpdater() {
  const run = (fn) => async () => {
    state.updaterMsg = null;
    try { await fn(); } catch (err) { state.updaterMsg = errText(err); }
    showUpdater();
  };
  const c = $('#update-check');
  if (c) c.onclick = run(() => api.checkUpdates());
  const i = $('#update-install');
  if (i) i.onclick = run(() => api.installUpdate());
  const t = $('#update-on-close');
  if (t) t.onchange = run(() => saveSettings({ installUpdatesOnClose: t.checked }));
  const w = $('#whatsnew-show');
  if (w) w.onclick = async () => { state.whatsNew = await api.whatsNew({ all: true }); renderLeaderboard(); showPage('leaderboard'); $('main').scrollTop = 0; };
}

function showUpdater() {
  const card = $('#updater-card');
  if (card) { card.innerHTML = updaterHtml(); bindUpdater(); }
  const pill = $('#update-pill');
  const ready = state.updater && state.updater.status === 'ready';
  pill.hidden = !ready;
  pill.textContent = ready ? `Update ${state.updater.version} ready` : '';
}

// Desktop shortcut that opens the app as admin (development copies).
function shortcutHtml() {
  const sc = state.shortcut;
  const text = '<div style="max-width:700px" class="small muted">Opens the app as admin straight away, so you don’t need Restart as admin before a test. Windows still asks (UAC) every time you open it.'
    + (sc && sc.exists ? ` <span class="${sc.admin ? 'up' : 'down'}">${sc.admin ? 'It’s on your desktop.' : 'There’s one on your desktop, but it doesn’t open as admin. Make it again.'}</span>` : '')
    + (state.shortcutMsg ? ` <span class="down">${esc(state.shortcutMsg)}</span>` : '') + '</div>';
  const label = sc && sc.exists ? 'Make it again' : 'Add desktop shortcut';
  return `${text}<button class="btn" id="add-shortcut" ${sc ? '' : 'disabled'}>${label}</button>`;
}

function bindShortcut() {
  const b = $('#add-shortcut');
  if (b) b.onclick = async () => {
    b.disabled = true;
    state.shortcutMsg = null;
    try {
      await api.addShortcut();
    } catch (err) {
      state.shortcutMsg = errText(err);
    }
    await loadShortcut();
  };
}

async function loadShortcut() {
  try { state.shortcut = await api.shortcutStatus(); } catch { state.shortcut = { exists: false, admin: false }; }
  const card = $('#shortcut-card');
  if (card) { card.innerHTML = shortcutHtml(); bindShortcut(); }
}

// Settings → Appearance. The previews are fixed colours.
const THEME_PICKS = [
  ['dark', 'Dark', '#0c0e11', '#14171b', '#262b32'],
  ['midnight', 'Midnight', '#000', '#0a0b0d', '#1f2328'],
  ['graphite', 'Graphite', '#1b1d20', '#232629', '#3a3f45'],
  ['light', 'Light', '#f3f4f6', '#fff', '#dde1e6'],
];
const ACCENT_PICKS = [['blue', 'Blue', '#4fb3ff'], ['teal', 'Teal', '#2dd4bf'], ['violet', 'Violet', '#a78bfa'], ['amber', 'Amber', '#f5b84a']];

function appearanceHtml(s) {
  return `<div class="card"><div class="label-sm">Theme</div><div class="themes">${THEME_PICKS.map(([k, label, bg, side, line]) => `<button class="theme-pick ${s.theme === k ? 'on' : ''}" data-theme-pick="${k}" aria-pressed="${s.theme === k}">
      <span class="swatch" style="background:${bg}"><i style="background:${side}"></i><span><b style="background:${line};width:70%"></b><b style="background:var(--accent);width:45%"></b><b style="background:${line};width:85%"></b></span></span>
      <span class="small">${label}</span></button>`).join('')}</div>
    <div class="label-sm" style="margin-top:16px">Highlight colour</div><div class="accents">${ACCENT_PICKS.map(([k, label, c]) => `<button class="accent-pick ${s.accent === k ? 'on' : ''}" data-accent-pick="${k}" style="background:${c}" title="${label}" aria-label="${label}" aria-pressed="${s.accent === k}"></button>`).join('')}</div></div>`;
}

function renderSettings() {
  const el = $('#page-settings');
  const a = state.app;
  if (!a) return;
  const s = a.settings;
  const tool = (key, name, why) => {
    const t = a.tools[key];
    const how = !t && a.toolDownloads[key] ? `<div class="small tool-how">${esc(a.toolDownloads[key].how)}</div>` : '';
    return `<div class="tool-row"><div><div>${name} ${t ? '<span class="badge good">Found</span>' : '<span class="badge bad">Not found</span>'}</div>
      <div class="small muted">${why}</div>${t ? `<div class="path">${esc(t.path)}</div>` : how}</div>
      <span class="nowrap">${t ? `<button class="btn" data-tool="${key}">Choose…</button>` : toolButtons(key, '')}</span></div>`;
  };
  const sections = [
    ['Appearance', appearanceHtml(s)],
    ['Tools', `<p class="small muted">Download opens the tool’s official page in your browser. DriverDuel never downloads or installs anything itself. After installing a tool, press Check again.${state.toolMsg ? ` <b id="tool-msg">${esc(state.toolMsg)}</b>` : ''}</p>
    <div class="card">
      ${tool('presentmon', 'PresentMon', 'Records every frame. Every test needs it, and it needs admin rights.')}
      ${tool('furmark', 'FurMark 2', 'Benchmark and stability test.')}
      ${tool('heaven', 'Unigine Heaven 4.0', 'Benchmark, and an optional part of the stability test.')}
      ${tool('superposition', 'Unigine Superposition', 'Benchmark. The free edition works.')}
      ${tool('sevenZip', '7-Zip', 'Optional. Checks who signed the driver inside each installer.')}
    </div>`, `<button class="btn" data-rescan>${icon('refresh')}Check again</button>`],
    ['Test settings', `<div class="card"><div class="fields">
      <div class="field"><label>Width</label><input type="number" min="640" step="1" id="s-width" value="${s.width}"></div>
      <div class="field"><label>Height</label><input type="number" min="480" step="1" id="s-height" value="${s.height}"></div>
      <div class="field"><label>Run length (seconds)</label><input type="number" min="15" max="600" step="5" id="s-run" value="${s.runDurationS}"></div>
      <div class="field"><label>Warm-up (seconds)</label><input type="number" min="10" max="300" step="5" id="s-warm" value="${s.warmupDurationS}"></div>
      <div class="field"><label>Counted runs</label><input type="number" min="1" max="10" step="1" id="s-min" value="${s.minRuns}"></div>
      <div class="field"><label>Most runs if results vary</label><input type="number" min="1" max="10" step="1" id="s-max" value="${s.maxRuns}"></div>
    </div><p class="small muted">Run length is for FurMark. Heaven and Superposition use this resolution but always run in full. Results at different resolutions are never compared.</p>
    <button class="btn primary" id="save-settings">Save</button><div id="settings-msg" class="small" style="margin-top:8px"></div></div>`],
    ['Score', `<div class="card"><div class="fields">
      ${METRICS.map(([m, label]) => `<div class="field"><label for="w-${m}">${label} (%)</label><input type="number" min="0" max="100" step="5" id="w-${m}" data-weight="${m}" value="${Math.round(s.weights[m] * 100)}"></div>`).join('')}
      <div class="field"><label>Total</label><div id="w-total" class="weight-total"></div></div>
    </div><p class="small muted">How much each number counts toward a driver’s score. Saving ranks every driver again without a new test. Min and max FPS never count.</p>
    <div class="row-gap"><button class="btn primary" id="save-weights">Save</button><button class="btn" id="reset-weights">Reset to ${weightsText(a.defaultWeights)}</button></div><div id="weights-msg" class="small" style="margin-top:8px"></div></div>`],
    ['Results check', `<div class="card"><p class="small muted" style="margin-top:0">Results from different days only compare fairly if nothing else on the PC has changed. DriverDuel reminds you to test your baseline again when its results get old or Windows is updated, and marks any driver whose results have changed between tests. Windows build now: ${esc(a.osBuild || 'unknown')}.</p>
    <label class="small">Remind me after&nbsp; <select id="drift-days">${a.remindChoices.map((d) => `<option value="${d}" ${s.driftRemindDays === d ? 'selected' : ''}>${d === 0 ? 'Off' : `${d} days`}</option>`).join('')}</select></label></div>`],
    ['Notifications', `<div class="card"><label class="small"><input type="checkbox" id="notify-finish" ${s.notifyOnFinish ? 'checked' : ''}> Tell me when a test finishes</label>
    <div class="small muted" style="margin-top:6px">Shows the result, or why the test stopped. Click it to see the log.</div></div>`],
    ['Updates', `<div class="card row-between" id="updater-card">${updaterHtml()}</div>`],
  ];
  if (!a.packaged) sections.push(['Desktop shortcut', `<div class="card row-between" id="shortcut-card">${shortcutHtml()}</div>`]);
  // Numbers typed but not saved yet stay through a redraw (a theme picked, a tool found).
  const typed = [...el.querySelectorAll('input[type=number]')].filter((i) => i.value !== i.defaultValue).map((i) => [i.id, i.value]);
  el.innerHTML = `<h1>Settings</h1><p class="sub">Changes apply to your next test.</p>
    <div class="set-cols"><nav class="set-nav">${sections.map(([name]) => `<button>${name}</button>`).join('')}</nav>
    <div>${sections.map(([name, body, btn = '']) => `<section class="set"><div class="section-head"><h2>${name}</h2>${btn}</div>${body}</section>`).join('')}</div></div>`;

  for (const [id, v] of typed) $(`#${id}`).value = v;

  // The list on the left: jumps to a section, and marks the one you're at.
  const main = $('main');
  const names = [...el.querySelectorAll('.set-nav button')];
  const parts = [...el.querySelectorAll('.set')];
  const mark = (i) => names.forEach((b, n) => b.classList.toggle('on', n === i));
  let jumped = false;
  names.forEach((b, i) => { b.onclick = () => { const y = main.scrollTop; parts[i].scrollIntoView(); jumped = main.scrollTop !== y; mark(i); }; });
  main.onscroll = () => {
    if (!el.classList.contains('active')) return;
    if (jumped) { jumped = false; return; }
    mark(Math.max(0, parts.findLastIndex((p) => p.getBoundingClientRect().top < 120)));
  };
  mark(0);
  main.onscroll();

  bindToolButtons(el);
  bindShortcut();
  bindUpdater();
  const look = async (patch) => {
    await saveSettings(patch);
    applyLook(state.app.settings);
    renderSettings();
  };
  el.querySelectorAll('[data-theme-pick]').forEach((b) => { b.onclick = () => look({ theme: b.dataset.themePick }); });
  el.querySelectorAll('[data-accent-pick]').forEach((b) => { b.onclick = () => look({ accent: b.dataset.accentPick }); });
  if (!a.packaged && !state.shortcut) loadShortcut();
  const weightInputs = [...el.querySelectorAll('[data-weight]')];
  const total = () => weightInputs.reduce((t, i) => t + (Number(i.value) || 0), 0);
  const showTotal = () => {
    const t = total();
    const tEl = $('#w-total');
    tEl.textContent = `${t}%`;
    tEl.className = `weight-total ${t === 100 ? 'up' : 'down'}`;
  };
  weightInputs.forEach((i) => { i.oninput = showTotal; });
  showTotal();
  $('#save-weights').onclick = async () => {
    const msg = $('#weights-msg');
    const w = Object.fromEntries(weightInputs.map((i) => [i.dataset.weight, Number(i.value)]));
    if (Object.values(w).some((v) => !Number.isFinite(v) || v < 0 || v > 100)) return say(msg, 'Each weight needs to be between 0 and 100.');
    if (total() !== 100) return say(msg, `The weights add up to ${total()}%. Make them add up to 100%.`);
    await saveSettings({ weights: w });
    await rerank();
    say(msg, 'Saved. The leaderboard has been re-ranked.', true);
  };
  $('#reset-weights').onclick = async () => {
    await saveSettings({ weights: null });
    await rerank();
    weightInputs.forEach((i) => { i.value = i.defaultValue; }); // typed weights aren't kept
    renderSettings();
    say($('#weights-msg'), 'Back to the default weights.', true);
  };
  $('#notify-finish').onchange = (e) => saveSettings({ notifyOnFinish: e.target.checked });
  const dd = $('#drift-days');
  dd.onchange = async () => {
    await saveSettings({ driftRemindDays: Number(dd.value), driftSnoozedUntil: null });
    await refreshLeaderboard();
    renderLeaderboard();
  };
  $('#save-settings').onclick = async () => {
    const n = (id) => Math.round(Number($(id).value));
    const patch = { width: n('#s-width'), height: n('#s-height'), runDurationS: n('#s-run'), warmupDurationS: n('#s-warm'), minRuns: n('#s-min'), maxRuns: n('#s-max') };
    const msg = $('#settings-msg');
    if (Object.values(patch).some((v) => !Number.isFinite(v) || v <= 0)) return say(msg, 'Fill in every field with a number.');
    if (patch.runDurationS < 15) return say(msg, 'Runs need to be at least 15 seconds.');
    if (patch.maxRuns < patch.minRuns) $('#s-max').value = patch.maxRuns = patch.minRuns;
    await saveSettings(patch);
    say(msg, 'Saved', true);
    await refreshState(); // the lengths and times the next test uses
    renderTest();
  };
}

// Each page comes back where you left it.
const scrolled = {};
function showPage(name) {
  const main = $('main');
  const from = $('.page.active').id;
  scrolled[from] = main.scrollTop;
  document.querySelectorAll('.nav').forEach((n) => n.classList.toggle('active', n.dataset.page === name));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  if (from !== `page-${name}`) main.scrollTop = scrolled[`page-${name}`] || 0;
  if (name === 'stutters') renderStutters();
  if (name === 'intro') import('./intro.js').then((m) => m.renderIntro()); // loaded the first time it opens
}

// The Stutter Detection page (stutterpage.js), loaded the first time it opens;
// worked out again only while it's showing.
let stutterCode = null;
async function renderStutters() {
  if (!$('#page-stutters').classList.contains('active')) return;
  stutterCode ||= import('./stutterpage.js');
  (await stutterCode).renderStutterPage();
}

// Driver details' “Open in Stutter Detection”.
function openStutters(version, benchKey) {
  state.stutterSel = { version, benchKey, runId: null, focus: null };
  showPage('stutters');
  document.querySelector('main').scrollTop = 0;
}

// --- events ---
// Scrolling moves the chart away from the pointer. (Tabbing to a bar scrolls to it: its numbers stay.)
$('main').addEventListener('scroll', () => { if (!$('.chart:focus-visible, .chart :focus-visible')) hideTip(); }, { passive: true });
document.querySelectorAll('.nav').forEach((n) => { n.onclick = () => { hideTip(); showPage(n.dataset.page); }; });
bindChartHover($('#page-leaderboard'));
bindChartHover($('#page-stutters'));

api.onLog((l) => addLog(l.message));
api.onShowPage((name) => showPage(name));
api.onUpdater((u) => { state.updater = u; showUpdater(); });
api.updaterState().then((u) => { state.updater = u; showUpdater(); }).catch(() => {});
api.onProgress(async (p) => {
  if (p.eta) state.eta = p.eta;
  if (p.phase === 'eta') {
    updateTotalBar();
    return;
  }
  if (p.phase === 'live') {
    state.live = p;
    updateLive();
    return;
  }
  state.progress = p;
  if (p.phase === 'run' || p.phase === 'stress' || p.phase === 'end') state.live = null;
  if (p.phase === 'start') state.running = true;
  if (p.phase === 'end') {
    state.running = false;
    state.eta = null;
    // New results change what's worth retesting.
    await Promise.all([refreshLeaderboard(), refreshState().catch(() => {})]);
    renderLeaderboard();
    renderDrivers();
    renderTest();
    renderStutters();
    return;
  }
  const st = $('#run-status');
  if (st) st.textContent = progressText();
  if (p.phase === 'start') renderTest();
});
api.onRunResult(async (r) => {
  if (r.warning && !state.sessionWarning) {
    state.sessionWarning = r.warning;
    renderTest();
  }
  await refreshLeaderboard();
  renderLeaderboard();
  renderStutters();
});
api.onStability(async () => {
  await refreshLeaderboard();
  renderLeaderboard();
});
api.onLeaderboardChanged(async () => {
  await Promise.all([refreshState(), refreshLeaderboard()]);
  renderLeaderboard();
  renderStutters();
});
api.onGpuPath((p) => {
  if (!state.app) return;
  state.app.gpuPath = p;
  renderTest();
});
api.onDriverSig((e) => {
  if (!state.folder) return;
  const d = state.folder.drivers.find((x) => x.path === e.path);
  if (d) Object.assign(d, e);
  renderDrivers();
});
setInterval(() => { if (!document.hidden) updateProgressBar(); }, 1000);

refreshAll().then(async () => {
  // Nothing tested or watched yet: the guides first (unless another page was opened already).
  const last = await api.lastLog();
  const none = !last && !state.lb.tested.length && state.lb.rows.every((r) => r.stability === 'untested') && !(await api.watchList()).length;
  if (none && $('#page-leaderboard').classList.contains('active')) showPage('intro');
  // After a restart: the last test's saved log, and what's new.
  if (last && !state.log.length && !state.running) {
    state.log = last.lines.slice(-LOG_LINES);
    state.logFrom = { startedAt: last.lines[0] && last.lines[0].at };
    renderTest();
  }
  state.whatsNew = await api.whatsNew();
  if (state.whatsNew.entries.length) renderLeaderboard();
}).catch((err) => {
  document.querySelector('main').innerHTML = `<div class="banner bad">Couldn’t start: ${esc(err.message)}</div>`;
});

// For graph.js, details.js, stutterpage.js and intro.js (loaded later; the same module, so the same state).
export { state, api, esc, fmt, icon, notice, BAR_METRICS, signed, smoothCells, fmtRate, STUTTER_TIP, STEADY_TIP, renderLeaderboard, renderTest, renderDrivers, refreshState, bindGraphButtons, stabilityBadge, fmtClock, say, openStutters, showPage, weightsText };
