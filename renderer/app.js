import { barChart, lineChart, bindChartHover, hideTip, SERIES, METRIC_COLORS } from './charts.js';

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
  runTimer: null,
  log: [],
  logFrom: null,        // { startedAt }: the log shown is the last test's, saved
  whatsNew: null,       // { entries } for the leaderboard's card
  openLog: null,        // test whose saved log is open
  graphs: new Map(),    // driver version -> { benchKey, runId } of the open frame-time graph
  allRuns: new Set(),   // drivers whose every run is listed, not just the latest 12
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
// Line icons, 16 × 16, drawn in the text colour (.ic in styles.css).
const ICONS = {
  board: 'M2 14h12M4 14V9M8 14V3.5M12 14V7',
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
const NAV_ICONS = { leaderboard: 'board', test: 'test', drivers: 'folder', settings: 'sliders' };
document.querySelectorAll('.nav').forEach((n) => n.insertAdjacentHTML('afterbegin', icon(NAV_ICONS[n.dataset.page])));

const fmtTime = (s) => {
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

function deltaCell(d) {
  if (!d || !Number.isFinite(d.pct)) return '<span class="faint">—</span>';
  if (d.tie) return `<span class="tie" title="Within run-to-run noise (±${d.noise.toFixed(1)}%)">tie</span>`;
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
  whql: ['good', '✓ WHQL (Microsoft)'],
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
  if (s === 'pass') return '<span class="badge good">Pass</span>';
  if (s === 'warn') return '<span class="badge warn">Warning</span>';
  if (s === 'fail') return '<span class="badge bad">Fail</span>';
  return '<span class="badge" title="No finished stability test yet">Not tested</span>';
}

const LEG_RESULT = {
  pass: ['good', 'Pass'], warn: ['warn', 'Warning'], fail: ['bad', 'Fail'], cancelled: ['', 'Stopped'],
  interrupted: ['', 'Interrupted'], error: ['warn', 'Couldn’t finish'], running: ['info', 'Running'],
};
const KIND_LABELS = {
  tdr: 'Driver stopped responding and recovered', nvlddmkm: 'NVIDIA driver error', 'nvlddmkm-warn': 'NVIDIA driver warning',
  'gpu-hang': 'GPU hang (Windows wrote a hang dump)', bugcheck: 'Blue screen', 'unexpected-restart': 'PC restarted or shut down unexpectedly',
  'whea-fatal': 'Hardware error on the graphics card’s PCIe link (uncorrected)', 'whea-corrected': 'Hardware error on the graphics card’s PCIe link (corrected)',
  'whea-other': 'Hardware error on another device (not counted)', 'app-crash': 'Test program crashed',
  'exit-early': 'Test program closed early', hang: 'Hang: no new frames', hitch: 'Long frame (over 500 ms)',
};
const fmtClock = (s) => {
  if (!Number.isFinite(s)) return '—';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.round(s % 60)).padStart(2, '0')}`;
};

// Seconds the recording missed (null) leave a gap in the line.
function sparkline(series, label = 'FPS over time') {
  if (!series || series.length < 2) return '';
  const w = 160;
  const h = 28;
  const max = Math.max(...series.filter(Number.isFinite), 1);
  const lines = [];
  let pts = [];
  series.forEach((v, i) => {
    if (!Number.isFinite(v)) { if (pts.length) lines.push(pts); pts = []; return; }
    pts.push([(i / (series.length - 1)) * w, h - (v / max) * (h - 2) - 1].map((n) => n.toFixed(1)));
  });
  if (pts.length) lines.push(pts);
  const marks = lines.map((p) => (p.length === 1
    ? `<circle cx="${p[0][0]}" cy="${p[0][1]}" r="0.8" fill="var(--accent)"/>`
    : `<polyline points="${p.map((x) => x.join(',')).join(' ')}" fill="none" stroke="var(--accent)" stroke-width="1.2"/>`)).join('');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}"><title>${esc(label)}</title>${marks}</svg>`;
}

function folderEntry(version) {
  return state.folder ? state.folder.drivers.find((d) => d.version === version) : null;
}

// --- data ---
async function refreshState() {
  state.app = await api.state();
  state.running = state.app.running;
  const { driver, elevated } = state.app;
  applyLook(state.app.settings);
  $('#gpu-name').textContent = driver ? driver.gpuName : 'No NVIDIA GPU found';
  $('#driver-pill').innerHTML = `${icon('chip')}<span>${driver ? `Installed driver: ${esc(driver.version)}` : 'No NVIDIA driver found'}</span>`;
  const admin = $('#admin-pill');
  admin.innerHTML = `${icon('shield')}<span>${elevated ? 'Running as admin' : 'Not running as admin'}</span>`;
  admin.className = `admin-pill ${elevated ? 'ok' : 'no'}`;
}

async function refreshLeaderboard() {
  state.lb = await api.leaderboard();
}
const rerank = async () => { await refreshState(); await refreshLeaderboard(); renderLeaderboard(); };

async function refreshFolder() {
  try {
    state.folder = await api.scanDrivers();
  } catch (err) {
    state.folder = { folder: state.app.settings.driverFolder, drivers: [], skipped: 0, error: err.message };
  }
}

async function refreshAll() {
  await refreshState();
  await refreshFolder();
  await refreshLeaderboard();
  render();
}

// --- pages ---
function render() {
  renderLeaderboard();
  renderTest();
  renderDrivers();
  renderSettings();
}

function renderLeaderboard() {
  const el = $('#page-leaderboard');
  const lb = state.lb;
  if (!lb) { el.innerHTML = ''; return; }
  const testedCount = lb.tested.length;
  const folderCount = state.folder ? state.folder.drivers.length : 0;

  const options = testedCount === 0 ? '' : lb.rows.map((r) => {
    const ok = r.status !== 'needs-test';
    const label = ok ? r.version : `${r.version} (needs 1 test)`;
    return `<option value="${esc(r.version)}" ${r.version === lb.baseline ? 'selected' : ''} ${ok ? '' : 'disabled'}>${esc(label)}</option>`;
  }).join('');

  let html = whatsNewCard() + `<div class="row-between"><div><h1>Leaderboard</h1>
    <p class="sub">${testedCount} driver${testedCount === 1 ? '' : 's'} tested · ${folderCount} in your folder · score = ${weightsText(lb.weights)}</p></div>
    <div class="small muted">Baseline&nbsp; <select id="baseline" ${testedCount ? '' : 'disabled'}>${options || '<option>Test a driver first</option>'}</select>
    ${lb.suggested && lb.baseline ? '<span class="faint">&nbsp;suggested</span>' : ''}</div></div>`;

  const hasStabilityOnly = lb.rows.some((r) => r.stability !== 'untested');
  if (testedCount === 0 && !hasStabilityOnly) {
    html += `<div class="card empty"><h2>No results yet</h2><p>Install a driver, then run a test. Its results show up here.</p>
      <button class="btn primary" data-goto="test">Run a test</button></div>`;
    el.innerHTML = html;
    bindLeaderboard();
    return;
  }
  if (testedCount === 0) {
    html += `<div class="banner info"><span>No benchmark results yet, only stability tests. Run benchmarks to start ranking drivers.</span><button class="btn" data-goto="test">Run a test</button></div>`;
  }

  const crashed = (state.app.recovered || []).filter((x) => x.crashed);
  if (crashed.length) {
    html += `<div class="banner bad"><span>Your PC crashed or restarted during a stress test on driver ${[...new Set(crashed.map((x) => x.driverVersion))].map(esc).join(', ')}. That driver is marked as failing stability.</span></div>`;
  }
  const capped = lb.rows.filter((r) => r.capped).map((r) => r.version);
  if (capped.length) {
    html += `<div class="banner warn"><span>${capped.map(esc).join(', ')} ${capped.length === 1 ? 'has' : 'have'} benchmarks with only frame-capped runs (low GPU load or FPS stuck at your refresh rate). Capped runs can’t show driver differences, so they’re kept apart and not scored. Turn off V-Sync and frame limiters, then test again.</span></div>`;
  }
  html += driftBanners(lb);
  html += rankingBanner(lb);
  if (lb.methodNote) html += `<div class="banner info" data-methods><span>${esc(lb.methodNote)}</span></div>`;

  if (lb.best) {
    const b = lb.best;
    const p1 = b.deltas.p1Low;
    let line;
    if (b.isBaseline) line = 'Your baseline is ahead of every other driver tested.';
    else if (p1 && Number.isFinite(p1.pct)) line = `${p1.tie ? 'Same 1% lows (within noise)' : `${p1.pct > 0 ? '+' : '−'}${Math.abs(p1.pct).toFixed(1)}% 1% lows`} vs baseline ${esc(lb.baseline)}`;
    else line = '';
    const close = b.tooCloseWith ? ` · within noise of ${esc(b.tooCloseWith)}, too close to call` : '';
    html += `<div class="card best"><div>
      <span class="badge info">Best driver</span>
      <div class="version">${esc(b.version)}</div>
      <div class="small muted">${line}${close} · stability ${({ untested: 'not tested yet', pass: 'passed', warn: 'passed with warnings' })[b.stability] || esc(b.stability)}</div></div>
      <div><div class="small muted" style="text-align:right">Score</div><div class="score">${fmt(b.score)}</div></div></div>`;
  } else if (testedCount === 1) {
    html += `<div class="banner info"><span>One driver tested. Test another driver to start comparing.</span><button class="btn" data-goto="test">Run a test</button></div>`;
  }

  html += `<div class="table-card"><table><thead><tr>
    <th style="width:40px">#</th><th>Driver</th><th class="num">Score</th><th class="num">1% low</th><th class="num">Avg FPS</th><th class="num">0.1% low</th><th>Stability</th><th class="num">Runs</th>
    </tr></thead><tbody>`;
  for (const r of lb.rows) {
    const f = folderEntry(r.version);
    const tags = [];
    if (r.status === 'baseline') tags.push('<span class="badge info">Baseline</span>');
    if (state.app.driver && state.app.driver.version === r.version) tags.push('<span class="badge">Installed</span>');
    if (f) tags.push(sigBadge(FILE_SIG, f.fileSig, f.fileSigner));
    if (r.capped) tags.push('<span class="badge warn" title="At least one benchmark has only frame-capped runs, which aren’t scored">capped?</span>');
    const drifted = driftsFor(lb, r.version);
    if (drifted.length) tags.push(`<span class="badge warn" title="${esc(drifted.map(driftLine).join('\n'))}">drifted</span>`);
    if (r.status === 'needs-test') {
      const hasStab = r.stability !== 'untested' || state.expanded.has(r.version);
      html += `<tr class="dim ${hasStab ? 'clickable' : ''}" ${hasStab ? `data-expand="${esc(r.version)}"` : ''}><td>–</td><td>${esc(r.version)} &nbsp;${tags.join(' ')}</td>
        <td class="num" colspan="4"><span class="badge">Needs 1 benchmark test</span></td><td>${stabilityBadge(r.stability)}</td><td class="num">0</td></tr>`;
      if (state.expanded.has(r.version)) html += `<tr class="detail"><td colspan="8"><div data-stability="${esc(r.version)}" class="small faint">Loading stability…</div></td></tr>`;
      continue;
    }
    const open = state.expanded.has(r.version);
    const scoreText = r.status === 'incomplete' ? `<span class="faint" title="${esc(incompleteTip(lb, r.version))}">not ranked</span>`
      : r.status === 'no-shared' ? '<span class="faint" title="No benchmark in common with the baseline">no shared tests</span>'
      : r.status === 'capped-only' ? '<span class="faint" title="Every run was frame-capped, so there is nothing to score. Test again with V-Sync and frame limiters off.">capped only</span>' : (r.tie ? `${fmt(r.score)} <span class="tie small">tie</span>` : fmt(r.score));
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
  html += '</tbody></table></div><p class="small faint">Click a driver to see every benchmark and its frame times. Min and max FPS are shown but not scored. Numbers in brackets are the average-of-worst version of the 1% and 0.1% lows.</p>';
  html += byBenchmark(lb);
  el.innerHTML = html;
  bindLeaderboard();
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
  return `<div class="banner info" data-ranking><span>${text} Run the missing benchmarks with the same settings to compare on all of them.</span></div>`;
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
const STUTTER_TIP = 'Hitches each minute: frames that took over 2.5× as long as the frames around them, with slow frames in a row counted once. Slow frames at the same spot in other runs are the benchmark’s own scene changes and aren’t counted. Lower is smoother.';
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
      ${b.noisy ? '<span class="badge warn" title="Runs differed by more than 3%">noisy</span>' : ''}
      ${b.method ? `<span class="badge" title="${esc(b.method[1])}">${esc(b.method[0])}</span>` : ''}
      ${!b.capped && b.warnings && b.warnings.length ? `<span class="badge warn" title="${esc(b.warnings.join('\n'))}">check</span>` : ''}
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
  html += '</tbody></table>';
  html += `<div data-graph="${esc(r.version)}">${state.graphs.has(r.version) ? '<div class="small faint" style="margin-top:10px">Loading frame times…</div>' : ''}</div>`;
  for (const d of driftsFor(state.lb, r.version)) html += `<div class="small" style="margin-top:8px;color:var(--warn)">⚠ ${esc(driftLine(d))}</div>`;
  html += `<div class="small faint" style="margin-top:10px" data-stability="${esc(r.version)}">Loading stability…</div>`;
  html += `<div class="small faint" style="margin-top:10px" data-tests="${esc(r.version)}">Loading tests…</div>`;
  html += `<div class="small faint" style="margin-top:10px" data-runs="${esc(r.version)}">Loading runs…</div>`;
  return html;
}

async function loadStabilityInto(version) {
  const el = document.querySelector(`[data-stability="${CSS.escape(version)}"]`);
  if (!el) return;
  const st = await api.stabilityForDriver(version);
  el.className = '';
  const legs = [...st.legs].reverse().slice(0, 10);
  let html = `<h2 style="margin-top:16px">Stability ${stabilityBadge(st.status)}</h2>`;
  if (legs.length === 0) {
    html += '<div class="small muted">No stress test yet. Pick a stability test on the Run test page.</div>';
  } else {
    html += `<table><thead><tr><th>When</th><th>Stress test</th><th class="num">Ran</th><th class="num">Avg FPS</th><th class="num">Worst second</th>
      <th class="num">Max temp</th><th class="num">Long frames</th><th>FPS over time</th><th>Result</th></tr></thead><tbody>${legs.map((l) => {
      const [cls, label] = LEG_RESULT[l.result] || ['', l.result];
      return `<tr><td>${esc(new Date(l.startedAt).toLocaleString())}</td><td>${esc(l.benchName)}${l.preset ? ` <span class="faint">${esc(l.preset)}</span>` : ''}</td>
        <td class="num">${fmtClock(l.ranS)} / ${fmtClock(l.plannedS)}</td><td class="num">${fmt(l.avgFps)}</td><td class="num"${l.seriesExact ? '' : ' title="Not known: this test was recorded before per-second counts were exact"'}>${fmt(l.minSecondFps, 0)}${l.seriesExact ? '' : '<span class="faint">*</span>'}</td>
        <td class="num">${l.tempMax ? `${Math.round(l.tempMax)}°C` : '—'}</td><td class="num">${l.hitches ?? '—'}</td><td>${sparkline(l.fpsSeries, l.seriesExact ? 'FPS each second' : 'FPS, 15-second averages (older test)')}</td>
        <td><span class="badge ${cls}" title="${esc(l.note || '')}">${esc(label)}</span></td></tr>`;
    }).join('')}</tbody></table>`;
    if (legs.some((l) => !l.seriesExact)) html += '<div class="small faint" style="margin-top:6px">* Tested before per-second counts were exact (8 December 2026), so FPS over time shows 15-second averages and the worst second isn’t known. Tests from now on show both exactly.</div>';
  }
  const events = [...st.events].reverse().slice(0, 30);
  const SEV = { fail: ['bad', 'Fail'], warn: ['warn', 'Warning'], info: ['', 'Info'] };
  if (events.length) {
    html += `<h2>Events logged</h2><table><thead><tr><th>When</th><th>What</th><th>During</th><th>Details</th></tr></thead><tbody>${events.map((e) => `<tr>
      <td>${esc(new Date(e.at).toLocaleString())}</td>
      <td><span class="badge ${(SEV[e.severity] || SEV.info)[0]}">${(SEV[e.severity] || SEV.info)[1]}</span> ${esc(KIND_LABELS[e.kind] || e.kind)}</td>
      <td class="small">${e.legId ? 'Stress test' : e.perfRunId ? 'Benchmark run' : '—'}</td>
      <td class="small muted">${esc(e.message || '')}${e.eventId ? ` <span class="faint">(${esc(e.source)} ${e.eventId})</span>` : ''}</td></tr>`).join('')}</tbody></table>`;
  }
  el.innerHTML = html;
}

// The driver's benchmark tests: Log, Leave out / Count again, Delete.
async function loadTestsInto(version) {
  const el = document.querySelector(`[data-tests="${CSS.escape(version)}"]`);
  if (!el) return;
  const tests = await api.testsForDriver(version);
  if (!el.isConnected) return;
  if (!tests.length) { el.textContent = ''; return; }
  el.className = '';
  const STATUS = { done: '', cancelled: 'stopped by you', stopped: 'stopped', failed: 'failed', error: 'error', invalid: 'driver changed, not counted', running: 'running' };
  el.innerHTML = `<h2 style="margin-top:16px">Tests</h2><div class="small faint" style="margin:-4px 0 8px">Leave out a test that ran with something else using the PC. Its runs stay saved and listed, but don’t count toward the scores or charts; you can count it again any time. Delete removes its runs for good.</div>
    <table><thead><tr><th>When</th><th>Benchmarks</th><th class="num">Counted runs</th><th></th></tr></thead><tbody>${tests.map((t) => `<tr class="${t.excluded ? 'dim' : ''}" data-test-row="${t.id}">
      <td>${esc(new Date(t.startedAt).toLocaleString())}${STATUS[t.status] ? ` <span class="faint small">${esc(STATUS[t.status])}</span>` : ''}</td>
      <td class="small">${t.benches.map(esc).join(', ')}</td>
      <td class="num">${t.counted}${t.capped ? ` <span class="faint small">+${t.capped} capped</span>` : ''}</td>
      <td style="text-align:right">${t.excluded ? '<span class="badge warn">Left out</span> ' : ''}${t.logLines ? `<button class="btn small quiet ${state.openLog === t.id ? 'on' : ''}" data-log-open="${t.id}">Log</button>` : '<span class="faint small" title="Saved from 1.0.7 on">no log</span>'} <button class="btn small" data-exclude-test="${t.id}" data-excluded="${t.excluded ? 1 : 0}" ${state.running ? 'disabled' : ''}>${t.excluded ? 'Count again' : 'Leave out'}</button> ${delBtn('test', t.id)}</td></tr>`).join('')}</tbody></table><div data-log-panel></div>`;
  el.querySelectorAll('[data-log-open]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); const id = Number(b.dataset.logOpen); state.openLog = state.openLog === id ? null : id; loadTestsInto(version); };
  });
  if (tests.some((t) => t.id === state.openLog)) showLog(el.querySelector('[data-log-panel]'), state.openLog, version);
  el.querySelectorAll('[data-exclude-test]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); changed(api.setTestExcluded(Number(b.dataset.excludeTest), b.dataset.excluded !== '1')); };
  });
  bindDelete(el);
}

// A test's saved log: Copy, Save as text.
async function showLog(panel, id, version) {
  const t = await api.testLog(id);
  if (!t || !panel.isConnected) return;
  panel.innerHTML = `<div class="row-between" style="margin-top:12px"><h2>Log · ${esc(new Date(t.startedAt).toLocaleString())}</h2>
    <span><button class="btn small" data-log-copy>Copy</button> <button class="btn small" data-log-save>Save as text…</button> <button class="btn small quiet" data-log-close>${icon('close')}Close</button></span></div>
    <div class="log saved-log">${t.lines.map((l) => `<div>${esc(new Date(l.at).toLocaleTimeString())}  ${esc(l.message)}</div>`).join('')}</div><div class="small" data-log-msg></div>`;
  const msg = panel.querySelector('[data-log-msg]');
  panel.querySelector('[data-log-copy]').onclick = async () => { if (await api.copyLog(id)) say(msg, 'Copied.', true); };
  panel.querySelector('[data-log-save]').onclick = async () => { if (await api.saveLog(id)) say(msg, 'Saved.', true); };
  panel.querySelector('[data-log-close]').onclick = () => { state.openLog = null; loadTestsInto(version); };
}

// After leaving out, counting again or deleting: scores and charts change.
async function changed(p) {
  await p;
  state.lb = await api.leaderboard();
  renderLeaderboard();
  refreshState().then(renderTest);
}

// Delete asks once more on the button itself ("Delete for good?").
const delBtn = (kind, id, cls = 'small') => `<button class="btn ${cls} danger" data-del="${kind}" data-id="${id}" ${state.running ? 'disabled' : ''}>Delete</button>`;
function bindDelete(root) {
  root.querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      if (!b.dataset.armed) {
        b.dataset.armed = 1;
        b.textContent = 'Delete for good?';
        setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = 'Delete'; } }, 4000);
        return;
      }
      changed(b.dataset.del === 'test' ? api.deleteTest(Number(b.dataset.id)) : api.deleteRun(Number(b.dataset.id)));
    };
  });
}

async function loadRunsInto(version) {
  const el = document.querySelector(`[data-runs="${CSS.escape(version)}"]`);
  if (!el) return;
  const all = (await api.runsForDriver(version)).filter((x) => !x.isWarmup);
  // Capped runs are listed apart from the rest: they aren't scored.
  const n = state.allRuns.has(version) ? Infinity : 12;
  const uncapped = all.filter((x) => !x.capped);
  const runs = uncapped.slice(-n).reverse();
  const capped = all.filter((x) => x.capped).slice(-n).reverse();
  if (runs.length === 0 && capped.length === 0) { el.textContent = ''; return; }
  el.className = '';
  el.innerHTML = (runs.length ? runsTable(n === Infinity ? 'All runs' : 'Latest runs', runs, version, 'Leave out a run to drop it from the scores and charts; it stays listed here with its numbers and graph.') : '')
    + (uncapped.length > 12 ? `<button class="btn small" data-all-runs style="margin-top:8px">${n === Infinity ? 'Show the latest 12' : `Show all ${uncapped.length} runs`}</button>` : '')
    + (capped.length ? runsTable('Capped runs', capped, version, 'Frame-capped (low GPU load or FPS stuck at your refresh rate), so kept apart and not scored.') : '');
  bindGraphButtons(el);
  bindDelete(el);
  const more = el.querySelector('[data-all-runs]');
  if (more) more.onclick = (e) => { e.stopPropagation(); if (!state.allRuns.delete(version)) state.allRuns.add(version); loadRunsInto(version); };
  el.querySelectorAll('[data-leave-run]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); changed(api.setRunLeftOut(Number(b.dataset.leaveRun), b.dataset.on !== '1')); };
  });
}

function runsTable(title, runs, version, note = '') {
  return `<h2 style="margin-top:16px">${esc(title)}</h2>${note ? `<div class="small faint" style="margin:-4px 0 8px">${esc(note)}</div>` : ''}<table><thead><tr><th>When</th><th>Benchmark</th><th class="num">Avg</th><th class="num">1% low</th>
    <th class="num">GPU clock</th><th class="num">Max temp</th><th class="num">Power</th><th>Limits hit</th><th>Result</th><th></th></tr></thead><tbody>${runs.map((x) => `<tr class="${x.leftOut ? 'dim' : ''}" data-run-row="${x.id}">
    <td>${esc(new Date(x.startedAt).toLocaleString())}</td><td>${esc(x.benchName)}${x.toolResult ? `<div class="small faint">${esc(x.toolResult)}</div>` : ''}${x.warning ? `<div class="small" style="color:var(--warn)">⚠ ${esc(x.warning)}</div>` : ''}</td>
    <td class="num">${fmt(x.avgFps)}</td><td class="num">${fmt(x.p1Low)}</td>
    <td class="num">${x.gpuClockAvg ? `${Math.round(x.gpuClockAvg)} MHz` : '—'}</td>
    <td class="num">${x.tempMax ? `${Math.round(x.tempMax)}°C` : '—'}</td>
    <td class="num">${x.powerAvg ? `${Math.round(x.powerAvg)} W` : '—'}</td>
    <td class="small">${esc(x.throttle || '—')}</td>
    <td>${x.excluded || x.leftOut ? `<span class="badge warn" title="${x.leftOut ? 'Not in the scores or charts' : 'Its test is left out of the results'}">Left out</span>` : ''}${x.valid ? (x.capped ? '<span class="badge warn">Capped</span>' : '<span class="badge good">OK</span>') : `<span class="badge bad" title="${esc(x.error || '')}">Not counted</span>`}
    ${x.valid && x.frames ? `<button class="btn small link" data-graph-run="${x.id}" data-version="${esc(version)}" data-bench="${esc(x.benchKey)}">Graph</button>` : ''}</td>
    <td class="acts">${x.valid ? `<button class="btn link" data-leave-run="${x.id}" data-on="${x.leftOut ? 1 : 0}" ${state.running ? 'disabled' : ''}>${x.leftOut ? 'Count again' : 'Leave out'}</button>` : ''}${delBtn('run', x.id, 'link')}</td></tr>`).join('')}</tbody></table>`;
}

function bindLeaderboard() {
  const ok = $('#whatsnew-ok');
  if (ok) ok.onclick = () => { state.whatsNew = null; api.whatsNew({ seen: true }); renderLeaderboard(); };
  const sel = $('#baseline');
  if (sel) sel.onchange = async () => {
    await api.updateSettings({ baseline: sel.value });
    await refreshState();
    await refreshLeaderboard();
    renderLeaderboard();
  };
  document.querySelectorAll('[data-expand]').forEach((tr) => {
    tr.onclick = () => {
      const v = tr.dataset.expand;
      if (state.expanded.has(v)) state.expanded.delete(v); else state.expanded.add(v);
      renderLeaderboard();
    };
  });
  for (const v of state.expanded) { loadTestsInto(v); loadRunsInto(v); loadStabilityInto(v); loadGraphInto(v); }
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
    html += `<div class="banner info"><span><b>Drift check:</b> re-test your baseline ${esc(rem.version)}: ${why.join(', and ')}. ${rem.newerDrivers} newer driver${rem.newerDrivers === 1 ? ' is' : 's are'} being compared with those results. Install ${esc(rem.version)} again yourself and run the same benchmarks; if its numbers moved, something other than the driver changed.</span>
      <button class="btn" data-snooze>Remind me in a week</button></div>`;
  }
  const base = driftsFor(lb, lb.baseline);
  if (base.length) {
    const worst = base.map((d) => d.worst);
    const lo = Math.min(...worst.map(Math.abs));
    const hi = Math.max(...worst.map(Math.abs));
    const dir = worst.filter((w) => w < 0).length >= worst.length / 2 ? 'lower' : 'higher';
    const range = lo.toFixed(0) === hi.toFixed(0) ? `${hi.toFixed(0)}%` : `${lo.toFixed(0)}–${hi.toFixed(0)}%`;
    html += `<div class="banner warn"><span><b>Your baseline ${esc(lb.baseline)} drifted:</b> in its latest test (${esc(new Date(Math.max(...base.map((d) => d.latestAt))).toLocaleDateString())}) it scored ${range} ${dir} than before on ${base.length} benchmark${base.length === 1 ? '' : 's'}, with the same driver. Something else on the PC changed, so drivers tested before then may not compare fairly. Re-test them, or open ${esc(lb.baseline)} below for details.</span></div>`;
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
  return `<h2 style="margin-top:26px">By benchmark</h2>
    <p class="small faint">Median of each driver’s counted runs, best score first. Longer is better. Bars start at zero, so drivers that look the same are within a few percent; the right-hand column gives the exact 1% low difference${anyBase ? ', and the dashed line marks the baseline’s 1% low' : ''}. Hover a driver for every number.</p>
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
      note = d.tie ? 'tie on 1% low' : `${signed(d.pct)} 1% low`;
      if (!d.tie) noteClass = d.pct > 0 ? 'up' : 'down';
    }
    const tip = [`${r.version}${isBase ? ' (baseline)' : ''} · ${b.runs} counted run${b.runs === 1 ? '' : 's'}`];
    for (const [m, label] of BAR_METRICS) {
      const rg = b.range && b.range[m];
      const spread = rg && Number.isFinite(rg.min) && rg.max > rg.min ? ` (runs ${fmt(rg.min)}–${fmt(rg.max)})` : '';
      const dm = !isBase && b.deltas && b.deltas[m] && Number.isFinite(b.deltas[m].pct) ? (b.deltas[m].tie ? ' · tie' : ` · ${signed(b.deltas[m].pct)}`) : '';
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
      width: 450, // half the page: drawn at the size it's shown, so text stays full size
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

async function loadGraphInto(version) {
  const sel = state.graphs.get(version);
  const el = document.querySelector(`[data-graph="${CSS.escape(version)}"]`);
  if (!sel || !el) return;
  let g;
  try {
    g = await api.frameGraph({ version, benchKey: sel.benchKey, runId: sel.runId });
  } catch (err) {
    el.innerHTML = `<div class="small down">Couldn’t load frame times: ${esc(err.message)}</div>`;
    return;
  }
  if (!el.isConnected || state.graphs.get(version) !== sel) return;
  if (!g) { el.innerHTML = '<div class="small faint" style="margin-top:10px">No counted run with saved frame times.</div>'; return; }
  const both = g.baseline ? [g, g.baseline] : [g];
  const name = (x) => `${x.run.version}${x === g.baseline ? ' (baseline)' : ''}`;
  const runText = (x) => `run ${x.run.runIndex} · ${new Date(x.run.startedAt).toLocaleString()}`;
  const compare = g.baseline ? barChart({
    groups: BAR_METRICS.map(([m, label]) => {
      const a = g.run[m];
      const bv = g.baseline.run[m];
      const pct = Number.isFinite(a) && bv > 0 ? ((a - bv) / bv) * 100 : NaN;
      return {
        label, bars: [{ value: a, color: SERIES[0] }, { value: bv, color: SERIES[1] }],
        note: Number.isFinite(pct) ? `${signed(pct)} vs baseline` : '', noteClass: !Number.isFinite(pct) || Math.abs(pct) < 0.5 ? 'faint' : pct > 0 ? 'up' : 'down',
        tip: [label, `${name(g)}: ${fmt(a)} FPS`, `${name(g.baseline)}: ${fmt(bv)} FPS`],
      };
    }),
    legend: both.map((x, i) => ({ name: name(x), color: SERIES[i] })),
    ariaLabel: 'This run compared with the baseline run',
  }) : '';
  el.innerHTML = `<div class="graph-card">
    <div class="row-between"><h2 style="margin:0">Frame times · ${esc(g.run.benchName)}</h2><button class="btn small quiet" data-graph-close="${esc(version)}">${icon('close')}Close</button></div>
    <p class="small faint" style="margin:4px 0 10px">${esc(name(g))}: ${esc(runText(g))}${sel.runId == null ? ' (the run closest to its median 1% low)' : ''}${g.baseline ? ` · compared with ${esc(name(g.baseline))}: ${esc(runText(g.baseline))}` : ''}</p>
    <table class="compact"><thead><tr><th>Driver</th><th class="num">Avg</th><th class="num">1% low</th><th class="num">0.1% low</th><th class="num">Min</th><th class="num">Max</th><th class="num">Slowest<br>frame</th><th class="num" title="Frames that took over 2.5× as long as the run’s typical frame, scene changes included">Spikes</th><th class="num" title="${esc(STUTTER_TIP)}">Stutters<br>/ min</th><th class="num" title="${esc(STEADY_TIP)}">Steady</th><th class="num">Frames</th></tr></thead><tbody>
    ${both.map((x, i) => `<tr><td><i class="key" style="background:${SERIES[i]}"></i>${esc(name(x))}</td><td class="num">${fmt(x.run.avgFps)}</td><td class="num">${fmt(x.run.p1Low)}</td><td class="num">${fmt(x.run.p01Low)}</td>
      <td class="num">${fmt(x.run.minFps)}</td><td class="num">${fmt(x.run.maxFps)}</td><td class="num">${fmt(x.run.longestFrameMs)} ms</td><td class="num">${x.run.spikes ?? '—'}</td>${smoothCells(x.smooth)}<td class="num">${x.run.frames ?? '—'}</td></tr>`).join('')}</tbody></table>
    ${compare ? `<h3>Compared with the baseline</h3><p class="small faint">Longer is better. Bars start at zero; the right-hand column gives the difference.</p>${compare}` : ''}
    <h3>FPS over the run</h3><p class="small faint">Each point is the average FPS over ${g.fps.stepS === 1 ? 'one second' : `${g.fps.stepS} seconds`}. The dashed lines are each run’s 1% low: the FPS its slowest 1% of frames ran at. The further a line sits below its curve, the more uneven the frames. The marks under the lines are slow frames. Hover for the slowest frame at each point and the likely cause of a stutter.</p>
    <div class="graph-legend">${both.map((x, i) => smoothLine(x, name(x), i)).join('')}</div>
    ${lineChart({
      names: false, // each driver is named in its line above
      series: both.map((x) => ({ name: name(x), x: x.fps.t, y: x.fps.fps, slowMs: x.fps.slowMs, slow: x.smooth ? x.smooth.slow : null })),
      hrefs: both.map((x, i) => ({ y: x.run.p1Low, series: i, label: `1% low ${fmt(x.run.p1Low, 0)}` })),
      ariaLabel: 'FPS over the run',
    })}
    ${both.some((x) => x.smooth) ? causesTable(both, name) : ''}
  </div>`;
  const close = el.querySelector('[data-graph-close]');
  close.onclick = (e) => { e.stopPropagation(); state.graphs.delete(version); hideTip(); renderLeaderboard(); };
}

const clockText = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Per driver: its stutters and slow frames at the benchmark's own scenes.
function smoothLine(x, who, i) {
  const s = x.smooth;
  const key = `<i class="key" style="background:${SERIES[i]}"></i>`;
  if (!s) return `<p class="small muted stall-line">${key}${esc(who)}</p>`;
  if (!s.slow.length) return `<p class="small muted stall-line">${key}${esc(who)}: no slow frames (none took over 2.5× as long as the frames around it).</p>`;
  const bits = [];
  bits.push(s.stutters ? plural(s.stutters, 'stutter') : 'no stutters');
  if (s.counts.scene) bits.push(`${plural(s.counts.scene, 'slow frame')} at the benchmark’s own scene changes, not counted`);
  return `<p class="small muted stall-line">${key}${esc(who)}: ${esc(bits.join('; '))}.</p>`;
}

// C: the likely cause of each driver's slow frames, one line per label it has.
const CAUSE_ORDER = ['scene', 'first-run', 'clock', 'gpu', 'game', 'unknown'];
function causesTable(both, name) {
  let rows = '';
  const notes = [];
  both.forEach((x, i) => {
    const s = x.smooth;
    if (!s) return;
    const key = `<i class="key" style="background:${SERIES[i]}"></i>`;
    if (!s.slow.length) {
      rows += `<tr><td>${key}${esc(name(x))}</td><td colspan="3" class="faint">No slow frames</td></tr>`;
      return;
    }
    for (const label of CAUSE_ORDER) {
      const list = s.slow.filter((f) => f.label === label);
      if (!list.length) continue;
      let detail;
      if (label === 'scene') detail = 'Not counted. Other runs slow down at these spots too.';
      else {
        // Up to three examples, each from a different second (the slowest frame in it).
        const bySecond = new Map();
        for (const f of list) {
          const k = clockText(f.t);
          if (!bySecond.has(k) || f.ms > bySecond.get(k).ms) bySecond.set(k, f);
        }
        const shown = [...bySecond].slice(0, 3).map(([at, f]) => `At ${at}, ${f.ms.toFixed(1)} ms against a typical ${f.typicalMs.toFixed(1)} ms: ${f.detail}.`);
        const rest = list.length - shown.length;
        detail = shown.join(' ') + (rest > 0 ? ` And ${plural(rest, 'more slow frame')} (hover the marks on the chart).` : '');
      }
      rows += `<tr><td>${key}${esc(name(x))}</td><td>${label === 'scene' ? 'Benchmark scene' : esc(list[0].cause)}</td><td class="num">${list.length}</td><td class="small muted">${esc(detail)}</td></tr>`;
    }
    if (!s.hasGpu) notes.push(name(x));
  });
  const note = notes.length
    ? `<p class="small faint">${esc(notes.join(' and '))}: recorded without GPU busy numbers (a run from before DriverDuel 1.0.8), so its causes go by timing only.</p>`
    : '';
  return `<h3>Likely causes of slow frames</h3><p class="small faint">Strong clues, not proof. Each slow frame gets one label, checked in this order: benchmark scene, first run only, clock drop, GPU, game/CPU.</p>
    <table class="compact causes"><thead><tr><th>Driver</th><th>Likely cause</th><th class="num">Slow frames</th><th>Details</th></tr></thead><tbody>${rows}</tbody></table>${note}`;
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

async function rescanTools(report) {
  const before = missingTools();
  const r = await api.rescanTools();
  if (r.changed) await refreshState();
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
      const st = await api.chooseTool(b.dataset.tool);
      if (st) { state.app = st; render(); }
    };
  });
  root.querySelectorAll('[data-rescan]').forEach((b) => {
    b.onclick = async () => { b.disabled = true; await rescanTools(true); };
  });
}

// Look for tools again when you come back to the window.
let rescanBusy = false;
window.addEventListener('focus', async () => {
  if (rescanBusy || !state.app || state.running || missingTools().length === 0) return;
  rescanBusy = true;
  try { await rescanTools(false); } finally { rescanBusy = false; }
});

const toolName = (key) => (state.app && state.app.toolDownloads && state.app.toolDownloads[key] ? state.app.toolDownloads[key].name : key);

function benchRow(b, s) {
  const checked = s.selectedBenchmarks.includes(b.id) && b.available;
  const open = state.benchOpen === b.id;
  const what = b.sets.length === 1
    ? `${b.resultsName.split(' · ').slice(1, 2).join('')} · ${b.summary}`
    : `Once per set: ${b.sets.filter((x) => !x.sameAs).map((x) => setName(b, x)).join(' | ')}`;
  let html = `<div class="bench-item ${b.available ? '' : 'off'} ${checked ? 'checked' : ''}"><div class="bench-head">
    <label><input type="checkbox" data-bench="${esc(b.id)}" ${checked ? 'checked' : ''} ${b.available && !state.running ? '' : 'disabled'}>
    <div style="min-width:0"><div class="name">${esc(b.name)}${b.sets.length > 1 ? ` <span class="badge info" title="Runs once per set of settings, each kept apart">${b.sets.filter((x) => !x.sameAs).length} sets of settings</span>` : b.changed ? ' <span class="badge info" title="Its settings differ from the defaults, so its results are kept apart">Custom settings</span>' : ''}</div>
    <div class="small bench-summary" title="${esc(`${b.description}\n${what}`)}"><span class="muted">${esc(b.description)}</span> <span class="faint">· ${esc(what)}</span></div>
    ${b.available ? '' : `<div class="small tool-missing"><span class="down">${esc(toolName(b.tool))} isn’t installed.</span> ${toolButtons(b.tool)}</div>`}</div></label>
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

  let html = '<h1>Run test</h1><p class="sub">Install a driver yourself, then test it here. The app never installs or removes drivers.</p>';
  if (!a.elevated) {
    html += `<div class="banner warn"><span>Frame capture (PresentMon) needs admin rights. Restart the app as admin to run tests.</span><button class="btn" id="restart-admin">Restart as admin</button></div>`;
  }
  if (state.sessionWarning) {
    html += `<div class="banner warn"><span>${esc(state.sessionWarning)}</span></div>`;
  }
  if (!a.tools.presentmon) {
    html += `<div class="banner bad"><span>PresentMon wasn’t found. It records the frames for every test. ${esc(a.toolDownloads.presentmon.how)}</span><span class="nowrap">${toolButtons('presentmon')}</span></div>`;
  }

  html += `<div class="card summary"><div><div class="label-sm">Detected driver</div>
    <div class="big-version">${d ? esc(d.version) : 'None'}</div>
    <div class="small muted">${d ? esc(d.gpuName) : 'No NVIDIA GPU found'}</div>
    <div class="tags">${f ? `<span class="badge">In your folder</span>${sigBadge(FILE_SIG, f.fileSig, f.fileSigner)}` : '<span class="badge">Not in your folder</span>'}
    ${testedRuns ? `<span class="badge info">${testedRuns} run${testedRuns === 1 ? '' : 's'} already · new runs add to them</span>` : '<span class="badge">Not tested yet</span>'}</div></div>
    <div><div class="row-between" style="margin-bottom:8px"><div class="label-sm" style="margin:0">Test settings</div><button class="btn small quiet" data-goto="settings">${icon('sliders')}Change</button></div>
    <div class="kv">
    <span class="muted">Resolution</span><span>${s.width} × ${s.height}</span>
    <span class="muted">Test length</span><span><select id="test-length" ${state.running ? 'disabled' : ''}><option value="standard" ${s.testLength === 'quick' ? '' : 'selected'}>Standard</option><option value="quick" ${s.testLength === 'quick' ? 'selected' : ''}>Quick (shorter FurMark runs)</option></select></span>
    <span class="muted">Runs</span><span>${s.minRuns} counted per benchmark, up to ${s.maxRuns} if noisy</span>
    <span class="muted">Run length</span><span>FurMark ${a.lengths.runDurationS} s · Heaven and Superposition their own fixed run</span>
    <span class="muted">Warm-up</span><span>${a.lengths.warmupDurationS ? `once, at the start (${a.lengths.warmupDurationS} s FurMark)` : 'none'} · first 5 s of each run skipped</span></div></div></div>`;

  html += '<h2>Benchmarks</h2><div class="bench-list">';
  for (const b of a.benchmarks) html += benchRow(b, s);
  html += '</div>';

  const legCount = s.stressHeaven && a.tools.heaven ? 3 : 2;
  const presetOpts = [['off', 'Off'], ...Object.entries(a.presets).map(([k, p]) => [k, `${p.label} · ${legCount} × ${p.legMinutes} min`])]
    .map(([k, label]) => `<option value="${k}" ${s.stabilityPreset === k ? 'selected' : ''}>${esc(label)}</option>`).join('');
  html += `<h2>Stability test</h2><div class="card row-between" style="align-items:flex-start"><div style="max-width:680px">
    <div>Runs after the benchmarks: FurMark OpenGL, then Vulkan${s.stressHeaven ? ', then Unigine Heaven looped' : ''}, back to back.</div>
    ${a.tools.heaven ? `<label class="small" style="display:block;margin-top:6px"><input type="checkbox" id="stress-heaven" ${s.stressHeaven ? 'checked' : ''} ${state.running ? 'disabled' : ''}> Also stress with Unigine Heaven (looped, DirectX 11): a game-like load that FurMark doesn’t cover</label>` : ''}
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
  if (busy) {
    const one = (u) => `<b>${esc(u.label)}</b> (${u.kind ? `${esc(u.kind)}, ` : ''}${u.pct}% of the GPU)`;
    html += `<div class="banner warn" id="ready-busy" style="margin:14px 0 0"><div>${busy.length === 1 ? `${one(busy[0])} is` : `${busy.map(one).join(', ')} are`} using the GPU right now.
      That takes GPU time from the benchmarks and lowers their results. Close ${busy.length === 1 ? 'it' : 'them'}, then check again.</div>
      <div style="display:flex;gap:8px;flex-shrink:0"><button class="btn" id="ready-again">Check again</button><button class="btn" id="ready-anyway">Start anyway</button><button class="btn" id="ready-cancel">Cancel</button></div></div>`;
  }
  html += retestHtml(a, canStart && !checking && !busy);
  const eta = etaNow();
  html += `<div class="card" style="margin-top:16px"><div id="total" ${eta ? '' : 'hidden'}><div class="row-between small"><b>Whole test</b><span id="total-left" class="muted">${eta ? esc(eta.text) : ''}</span></div>
    <div class="progress total"><div id="total-bar"></div></div></div><div id="run-status" class="small">${esc(progressText())}</div>
    <div class="progress"><div id="run-bar"></div></div><div id="live">${liveHtml()}</div></div>
    <h2>Log${state.logFrom ? ` <span class="faint small">· the last test, ${esc(new Date(state.logFrom.startedAt).toLocaleString())}</span>` : ""}</h2><div class="log" id="log">${state.log.map((l) => `<div>${esc(new Date(l.at).toLocaleTimeString())}  ${esc(l.message)}</div>`).join('')}</div>`;
  // The bar sits outside the page, at the bottom of the window (styles.css).
  $('#actionbar').innerHTML = `<div class="est"><b id="bar-left">${state.running ? esc(eta ? eta.text : 'Running…') : `About ${fmtTime(benchS + stressS)}`}</b>
    <span class="small muted">${state.running ? 'Don’t use the PC until it ends: no typing or clicking anywhere, Claude included.' : 'Don’t use the PC while it runs: no typing or clicking anywhere.'}</span></div>
    ${state.running ? `<button class="btn danger big" id="stop-test">${icon('stop')}Stop</button>` : `<button class="btn primary big" id="start-test" ${canStart && !checking && !busy ? '' : 'disabled'}>${icon('play')}${checking ? 'Checking the PC…' : 'Start test'}</button>`}`;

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
    if (check) {
      // Programs using the GPU lower the results: list them before starting.
      state.ready = 'checking';
      renderTest();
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
    try {
      if (retest) await api.startRetest(); else await api.startTest(ids);
      state.running = true;
    } catch (err) {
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
  let html = `<h1>Driver folder</h1><p class="sub">A checklist of the driver installers you’ve downloaded. The app only reads them for their version and signature. It never runs them.</p>
    <div class="card row-between" style="margin-bottom:18px"><div><div class="small muted">Folder</div><div class="mono small">${folder ? esc(folder) : 'None chosen'}</div></div>
    <div><button class="btn" id="choose-folder">${folder ? 'Change folder' : 'Choose folder'}</button> ${folder ? '<button class="btn" id="rescan">Rescan</button>' : ''}</div></div>`;
  if (f && f.error) html += `<div class="banner bad">${esc(f.error)}</div>`;

  if (!folder) {
    html += '<div class="card empty"><p>Choose the folder where you keep downloaded NVIDIA driver installers.</p></div>';
  } else if (!f || f.drivers.length === 0) {
    html += '<div class="card empty"><p>No driver installers found in this folder. Files need a version like 626.10 in their name or properties.</p></div>';
  } else {
    const tested = new Map((state.lb ? state.lb.rows : []).map((r) => [r.version, r]));
    html += `<div class="table-card"><table><thead><tr><th>Version</th><th>File</th><th>Installer</th><th>Driver files</th><th>Status</th><th></th></tr></thead><tbody>`;
    for (const d of f.drivers) {
      const t = tested.get(d.version);
      const installed = a.driver && a.driver.version === d.version;
      let status;
      if (t && t.totalRuns > 0) status = `<span class="badge good">✓ Tested (${t.totalRuns} runs)</span>`;
      else if (installed) status = '<span class="badge info">▶ Installed now · not tested</span>';
      else status = '<span class="badge">To do</span>';
      if (t && t.status === 'baseline') status += ' <span class="badge info">Baseline</span>';
      html += `<tr><td><b>${esc(d.version)}</b></td><td class="small mono" title="${esc(d.path)}">${esc(d.path.split(/[\\/]/).pop())}</td>
        <td>${sigBadge(FILE_SIG, d.fileSig, d.fileSigner)}</td><td>${sigBadge(DRIVER_SIG, d.driverSig, d.driverSigner)}</td><td>${status}</td>
        <td>${installed ? '<button class="btn small" data-goto="test">Test this driver</button>' : ''}</td></tr>`;
    }
    html += '</tbody></table></div>';
    if (f.skipped) html += `<p class="small faint">${f.skipped} other program${f.skipped === 1 ? '' : 's'} in the folder had no driver version and ${f.skipped === 1 ? 'was' : 'were'} left out.</p>`;
    const notInFolder = (state.lb ? state.lb.tested : []).filter((v) => !f.drivers.some((d) => d.version === v));
    if (notInFolder.length) html += `<p class="small faint">Tested but not in this folder: ${notInFolder.map(esc).join(', ')}</p>`;
  }
  el.innerHTML = html;
  $('#choose-folder').onclick = async () => {
    const res = await api.chooseDriverFolder();
    if (res) { state.folder = res; await refreshState(); await refreshLeaderboard(); render(); }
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
  if (w) w.onclick = async () => { state.whatsNew = await api.whatsNew({ all: true }); renderLeaderboard(); showPage('leaderboard'); };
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
  ['dark', 'Dark', '#0f1113', '#171a1d', '#2a2f35'],
  ['midnight', 'Midnight', '#000', '#0a0b0d', '#1f2328'],
  ['graphite', 'Graphite', '#1b1d20', '#232629', '#3a3f45'],
  ['light', 'Light', '#f3f4f6', '#fff', '#dde1e6'],
];
const ACCENT_PICKS = [['blue', 'Blue', '#4fb3ff'], ['teal', 'Teal', '#2dd4bf'], ['violet', 'Violet', '#a78bfa'], ['amber', 'Amber', '#f5b84a']];

function appearanceHtml(s) {
  return `<h2>Appearance</h2><div class="card"><div class="label-sm">Theme</div><div class="themes">${THEME_PICKS.map(([k, label, bg, side, line]) => `<button class="theme-pick ${s.theme === k ? 'on' : ''}" data-theme-pick="${k}" aria-pressed="${s.theme === k}">
      <span class="swatch" style="background:${bg}"><i style="background:${side}"></i><span><b style="background:${line};width:70%"></b><b style="background:var(--accent);width:45%"></b><b style="background:${line};width:85%"></b></span></span>
      <span class="small">${label}</span></button>`).join('')}</div>
    <div class="label-sm" style="margin-top:16px">Highlight colour</div><div class="accents">${ACCENT_PICKS.map(([k, label, c]) => `<button class="accent-pick ${s.accent === k ? 'on' : ''}" data-accent-pick="${k}" style="background:${c}" title="${label}" aria-label="${label}" aria-pressed="${s.accent === k}"></button>`).join('')}</div>
    <div class="small faint" style="margin-top:10px">Chart colours follow the theme and were checked for colour blindness and contrast on each.</div></div>`;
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
  el.innerHTML = `<h1>Settings</h1><p class="sub">Changes apply to the next test.</p>
    ${appearanceHtml(s)}
    <div class="section-head"><h2>Tools</h2><button class="btn" data-rescan>${icon('refresh')}Check again</button></div>
    <p class="small faint" style="margin-top:-4px">Download opens the tool’s official page in your browser; the app never downloads or installs anything itself. After installing, press Check again (the app also looks again whenever you come back to this window).${state.toolMsg ? ` <span id="tool-msg" class="muted">${esc(state.toolMsg)}</span>` : ''}</p>
    <div class="card">
      ${tool('presentmon', 'PresentMon', 'Records every frame for FPS and 1% lows. Needs admin rights.')}
      ${tool('furmark', 'FurMark 2', 'Automatic benchmark and stress test.')}
      ${tool('heaven', 'Unigine Heaven 4.0', 'Automatic benchmark (its own fixed run). Optional looped stress test.')}
      ${tool('superposition', 'Unigine Superposition', 'Automatic benchmark (its own fixed run). The free edition works.')}
      ${tool('sevenZip', '7-Zip', 'Reads driver files inside installers for the signature check. Optional.')}
    </div>
    <h2>Test settings</h2><div class="card"><div class="fields">
      <div class="field"><label>Width</label><input type="number" min="640" step="1" id="s-width" value="${s.width}"></div>
      <div class="field"><label>Height</label><input type="number" min="480" step="1" id="s-height" value="${s.height}"></div>
      <div class="field"><label>Run length (seconds)</label><input type="number" min="15" max="600" step="5" id="s-run" value="${s.runDurationS}"></div>
      <div class="field"><label>Warm-up length (seconds)</label><input type="number" min="10" max="300" step="5" id="s-warm" value="${s.warmupDurationS}"></div>
      <div class="field"><label>Counted runs</label><input type="number" min="1" max="10" step="1" id="s-min" value="${s.minRuns}"></div>
      <div class="field"><label>Max runs if noisy</label><input type="number" min="1" max="10" step="1" id="s-max" value="${s.maxRuns}"></div>
    </div><div class="row-between" style="margin-top:14px"><span class="small faint">Resolution and run lengths apply to FurMark; Heaven and Superposition use the resolution with their own fixed run. Results at different resolutions are kept apart and never compared.</span>
    <button class="btn primary" id="save-settings">Save</button></div><div id="settings-msg" class="small" style="margin-top:8px"></div></div>
    <h2>Score</h2><div class="card"><div class="fields">
      ${METRICS.map(([m, label]) => `<div class="field"><label for="w-${m}">${label} (%)</label><input type="number" min="0" max="100" step="5" id="w-${m}" data-weight="${m}" value="${Math.round(s.weights[m] * 100)}"></div>`).join('')}
      <div class="field"><label>Total</label><div id="w-total" class="weight-total"></div></div>
    </div><div class="row-between" style="margin-top:14px"><span class="small faint">How much each number counts toward a driver’s score. Changing this re-ranks every driver straight away; nothing needs testing again. Min and max FPS are never scored.</span>
    <span><button class="btn" id="reset-weights">Reset to ${weightsText(a.defaultWeights)}</button> <button class="btn primary" id="save-weights">Save</button></span></div><div id="weights-msg" class="small" style="margin-top:8px"></div></div>
    <h2>Drift check</h2><div class="card row-between"><div style="max-width:700px" class="small muted">Results from different days are only fair to compare if nothing else on the PC changed. The leaderboard reminds you to re-test your baseline driver when its results get old or Windows has been updated since, and flags any driver whose numbers moved between its tests by more than run-to-run noise. Windows build now: ${esc(a.osBuild || 'unknown')}.</div>
    <label class="small">Remind after&nbsp; <select id="drift-days">${a.remindChoices.map((d) => `<option value="${d}" ${s.driftRemindDays === d ? 'selected' : ''}>${d === 0 ? 'Off' : `${d} days`}</option>`).join('')}</select></label></div>
    <h2>Notifications</h2><div class="card"><label class="small"><input type="checkbox" id="notify-finish" ${s.notifyOnFinish ? 'checked' : ''}> Notify me when a test finishes</label>
    <div class="small faint" style="margin-top:6px">With the result, or why it stopped. Click it to see the log.</div></div>
    <h2>Updates</h2><div class="card row-between" id="updater-card">${updaterHtml()}</div>
    ${a.packaged ? '' : `<h2>Desktop shortcut</h2><div class="card row-between" id="shortcut-card">${shortcutHtml()}</div>`}`;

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
    if (patch.maxRuns < patch.minRuns) patch.maxRuns = patch.minRuns;
    await saveSettings(patch);
    say(msg, 'Saved', true);
    renderTest();
  };
}

function showPage(name) {
  document.querySelectorAll('.nav').forEach((n) => n.classList.toggle('active', n.dataset.page === name));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
}

// --- events ---
document.querySelectorAll('.nav').forEach((n) => { n.onclick = () => { hideTip(); showPage(n.dataset.page); }; });
bindChartHover($('#page-leaderboard'));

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
});
api.onStability(async () => {
  await refreshLeaderboard();
  renderLeaderboard();
});
api.onLeaderboardChanged(async () => {
  await refreshLeaderboard();
  renderLeaderboard();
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
  // After a restart: the last test's saved log, and what's new.
  const last = await api.lastLog();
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
