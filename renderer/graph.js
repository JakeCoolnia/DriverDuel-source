// The frame-time graph, under a driver in the leaderboard (with a one-line
// stutter summary) and on the Stutter Detection page (with the full Stutters
// list, 1.0.9/1.1.0). Loaded the first time a graph opens (app.js
// loadGraphInto, stutterpage.js), so the window starts with less code.
import { barChart, lineChart, hideTip, SERIES } from './charts.js';
import { state, api, esc, fmt, icon, BAR_METRICS, signed, smoothCells, STUTTER_TIP, STEADY_TIP, renderLeaderboard, openStutters } from './app.js';

export async function loadGraphInto(version) {
  const sel = state.graphs.get(version);
  const el = document.querySelector(`[data-graph="${CSS.escape(version)}"]`);
  if (!sel || !el) return;
  const g = await fetchGraph(el, { version, benchKey: sel.benchKey, runId: sel.runId });
  if (g === undefined || !el.isConnected || state.graphs.get(version) !== sel) return;
  drawGraph(el, g, sel, {
    list: false,
    close: () => { state.graphs.delete(version); hideTip(); renderLeaderboard(); },
    pick: (next) => { state.graphs.set(version, next); hideTip(); renderLeaderboard(); },
  });
}

// The graph's data, or undefined after saying why there's none.
export async function fetchGraph(el, q) {
  try {
    const g = await api.frameGraph(q);
    if (!g && el.isConnected) el.innerHTML = '<div class="small faint" style="margin-top:10px">No counted run with saved frame times.</div>';
    return g || undefined;
  } catch (err) {
    if (el.isConnected) el.innerHTML = `<div class="small down">Couldn’t load frame times: ${esc(err.message)}</div>`;
    return undefined;
  }
}

/**
 * Draws a graph into el. how: { list (the full Stutters list, or a one-line
 * summary with a button to the Stutter Detection page), close(), pick(sel)
 * (a stutter row was clicked: show that run with the stutter in focus) }.
 */
export function drawGraph(el, g, sel, how) {
  const version = g.run.version;
  const both = g.baseline ? [g, g.baseline] : [g];
  const name = (x) => (x.watch ? x.watch.name : `${x.run.version}${x === g.baseline ? ' (baseline)' : ''}`);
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
  // A watched game (Stutter Detection → Watch a game) has one "run": the watch.
  const w = g.watch;
  const sub = w
    ? `${w.driverVersion ? `Driver ${esc(w.driverVersion)} · ` : ''}${esc(new Date(w.startedAt).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }))} · ${esc(lengthText(w.durationS))} played${w.pauses.length ? ` · ${esc(plural(w.pauses.length, 'pause'))} of 2 s or more (loading screens, menus, the game in the background) left out` : ''}${w.endedHow === 'limit' ? ' · stopped after 4 hours' : ''}`
    : `${esc(name(g))}: ${esc(runText(g))}${sel.runId !== g.run.id ? ' (the run closest to its median 1% low)' : ''}${g.baseline ? ` · compared with ${esc(name(g.baseline))}: ${esc(runText(g.baseline))}` : ''}`;
  const table = w ? watchTable(g) : `<table class="compact"><thead><tr><th>Driver</th><th class="num">Avg</th><th class="num">1% low</th><th class="num">0.1% low</th><th class="num">Min</th><th class="num">Max</th><th class="num">Slowest<br>frame</th><th class="num" title="Frames that took over 2.5× as long as the run’s typical frame, scene changes included">Spikes</th><th class="num" title="${esc(STUTTER_TIP)}">Stutters<br>/ min</th><th class="num" title="${esc(STEADY_TIP)}">Steady</th><th class="num" title="${esc(LOST_TIP)}">Time<br>lost</th><th class="num">Frames</th></tr></thead><tbody>
    ${both.map((x, i) => `<tr><td><i class="key" style="background:${SERIES[i]}"></i>${esc(name(x))}</td><td class="num">${fmt(x.run.avgFps)}</td><td class="num">${fmt(x.run.p1Low)}</td><td class="num">${fmt(x.run.p01Low)}</td>
      <td class="num">${fmt(x.run.minFps)}</td><td class="num">${fmt(x.run.maxFps)}</td><td class="num">${fmt(x.run.longestFrameMs)} ms</td><td class="num">${x.run.spikes ?? '—'}</td>${smoothCells(x.smooth)}<td class="num">${x.smooth ? lostText(x.smooth.lostMsPerMin) : '—'}</td><td class="num">${x.run.frames ?? '—'}</td></tr>`).join('')}</tbody></table>`;
  el.innerHTML = `<div class="graph-card">
    <div class="row-between"><h2 style="margin:0">${w ? 'Watched' : 'Frame times'} · ${esc(g.run.benchName)}</h2><button class="btn small quiet" data-graph-close>${icon('close')}Close</button></div>
    <p class="small faint" style="margin:4px 0 10px">${sub}</p>
    ${w ? frameGenLine(w.frameGen) : ''}
    ${table}
    ${compare ? `<h3>Compared with the baseline</h3><p class="small faint">Longer is better. Bars start at zero; the right-hand column gives the difference.</p>${compare}` : ''}
    <h3>FPS over the ${w ? 'game' : 'run'}</h3><p class="small faint">Each point is the average FPS over ${g.fps.stepS === 1 ? 'one second' : `${g.fps.stepS} seconds`}. The dashed ${w ? 'line is the' : 'lines are each run’s'} 1% low: the FPS ${w ? 'the' : 'its'} slowest 1% of frames ran at. The further a line sits below its curve, the more uneven the frames. The marks under the lines are stutters${w ? '' : ' and the benchmark’s scene changes'} (the many smaller hitches are counted, not marked). Hover for the slowest frame at each point and the likely cause of a stutter.</p>
    <div class="graph-legend">${both.map((x, i) => smoothLine(x, name(x), i)).join('')}</div>
    ${lineChart({
      names: false, // each driver is named in its line above
      series: both.map((x) => ({ name: name(x), x: x.fps.t, y: x.fps.fps, slowMs: x.fps.slowMs, slow: x.smooth ? x.smooth.slow : null, pacing: x.smooth ? x.smooth.pacing : null })),
      hrefs: both.map((x, i) => ({ y: x.run.p1Low, series: i, label: `1% low ${fmt(x.run.p1Low, 0)}` })),
      pins: how.list ? stutterPins(g, sel) : [],
      ariaLabel: 'FPS over the run',
    })}
    ${both.some((x) => x.smooth) ? causesTable(both, name) : ''}
    ${refreshNote(both)}
    ${w ? watchFixes(g.fixes) : ''}
    ${g.stutters ? (how.list ? stuttersSection(g.stutters, sel) : stutterSummary(g.stutters)) : ''}
  </div>`;
  bindStutters(el, sel, how);
  const open = el.querySelector('[data-stutters-open]');
  if (open) open.onclick = (e) => { e.stopPropagation(); hideTip(); openStutters(version, g.run.benchKey); };
  if (sel.focus) {
    const chart = el.querySelector('.chart-line');
    if (chart) chart.scrollIntoView({ block: 'nearest' });
  }
  const close = el.querySelector('[data-graph-close]');
  close.onclick = (e) => { e.stopPropagation(); how.close(); };
}

const clockText = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// A watch's length, e.g. "45 min", "1 h 12 min", "40 s".
const lengthText = (sec) => {
  if (!Number.isFinite(sec)) return '—';
  if (sec < 60) return `${Math.round(sec)} s`;
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
export { lengthText };

// Whether a watched game had frame generation on. "Not detected" rather than
// "off": only frames handed over in close pairs can be spotted (main/watch.cjs).
const FRAME_GEN = {
  on: ['On', 'info', 'Frames are timed by when they reached the screen, and the FPS includes the generated ones.'],
  off: ['Not detected', '', 'No sign of generated frames. A kind that hands its frames over evenly spaced can’t be told apart from normal ones.'],
  unknown: ['Not known', '', 'DriverDuel couldn’t tell for this watch.'],
};
const frameGenOf = (v) => FRAME_GEN[v == null ? 'unknown' : v ? 'on' : 'off'];
export function frameGenBadge(v) {
  const [text, cls, tip] = frameGenOf(v);
  return `<span class="badge ${cls}" title="${esc(tip)}">${text}</span>`;
}
function frameGenLine(v) {
  const [text, cls, tip] = frameGenOf(v);
  return `<p class="small muted" style="margin:0 0 12px" data-frame-gen><span class="badge ${cls}">Frame generation: ${text}</span> ${esc(tip)}</p>`;
}

// A watched game's numbers: one row, no Min/Max/Spikes (a game has no fixed run).
function watchTable(g) {
  const w = g.watch;
  return `<table class="compact"><thead><tr><th>Game</th><th class="num">Avg</th><th class="num">1% low</th><th class="num">0.1% low</th><th class="num" title="${esc(STUTTER_TIP)}">Stutters<br>/ min</th><th class="num" title="${esc(STEADY_TIP)}">Steady</th><th class="num" title="${esc(LOST_TIP)}">Time<br>lost</th><th class="num">Frames</th><th>Shown by</th></tr></thead><tbody>
    <tr><td><i class="key" style="background:${SERIES[0]}"></i>${esc(w.name)}</td><td class="num">${fmt(w.avgFps)}</td><td class="num">${fmt(w.p1Low)}</td><td class="num">${fmt(w.p01Low)}</td>${smoothCells(g.smooth)}<td class="num">${g.smooth ? lostText(g.smooth.lostMsPerMin) : '—'}</td><td class="num">${w.frames ?? '—'}</td><td class="small">${esc(w.presentMode || '—')}</td></tr></tbody></table>`;
}

// A watch's "What to fix": its tips, most stutters first.
function watchFixes(fixes) {
  if (!fixes || !fixes.length) return '';
  return `<h3>What to fix</h3><p class="small faint">Suggestions only: DriverDuel never changes a setting.</p><ul class="fixes">${fixes.map((f) => `<li><div><b>${esc(f.tip)}</b></div><div class="small muted">${esc(plural(f.stutters, 'stutter'))} · likely cause: ${esc(f.cause)}</div></li>`).join('')}</ul>`;
}

const LOST_TIP = 'Time lost: the extra time stutters and smaller hitches took over the frames around them, in milliseconds per minute (benchmark scene changes left out). Lower is smoother.';
export const lostText = (v) => (Number.isFinite(v) ? `${v < 0.05 ? '0' : v.toFixed(v < 10 ? 1 : 0)} ms/min` : '—');

// Per driver: its stutters, smaller hitches, uneven pacing and slow frames at the benchmark's own scenes.
function smoothLine(x, who, i) {
  const s = x.smooth;
  const key = `<i class="key" style="background:${SERIES[i]}"></i>`;
  if (!s) return `<p class="small muted stall-line">${key}${esc(who)}</p>`;
  const bits = [];
  bits.push(s.stutters ? plural(s.stutters, 'stutter') : 'no stutters');
  if (s.small) bits.push(plural(s.small, 'small hitch', 'small hitches'));
  if (s.pacing && s.pacing.length) bits.push(`${plural(s.pacing.length, 'stretch', 'stretches')} of uneven pacing`);
  if (s.counts.scene) bits.push(`${plural(s.counts.scene, 'slow frame')} at the benchmark’s own scene changes, not counted`);
  return `<p class="small muted stall-line">${key}${esc(who)}: ${esc(bits.join('; '))}.</p>`;
}

// Sizes go by the screen's refresh rate; runs from before 1.1.0 didn't save it.
function refreshNote(both) {
  const g = both.find((x) => x.smooth && x.smooth.refreshGuessed);
  if (!g) return '';
  return `<p class="small faint">Stutter sizes use your screen’s refresh rate now (${g.smooth.refreshHz} Hz, a guess): ${both.length > 1 ? 'a run here' : 'this run'} is from before DriverDuel saved it with each run.</p>`;
}

// C: the likely cause of each driver's stutters, one line per label it has.
const CAUSE_ORDER = ['scene', 'first-run', 'deep', 'clock', 'gpu', 'game', 'unknown'];
function causesTable(both, name) {
  let rows = '';
  const notes = [];
  both.forEach((x, i) => {
    const s = x.smooth;
    if (!s) return;
    const key = `<i class="key" style="background:${SERIES[i]}"></i>`;
    if (!s.slow.length) {
      rows += `<tr><td>${key}${esc(name(x))}</td><td colspan="3" class="faint">No stutters</td></tr>`;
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
  const w = both[0].watch;
  const why = w?.frameGen ? 'GPU numbers aren’t used with frame generation'
    : `no GPU numbers (${w ? 'older PresentMon, or a game it can’t measure' : 'a run before 1.0.8'})`;
  const note = notes.length
    ? `<p class="small faint">${esc(notes.join(' and '))}: ${why}, so causes go by timing only.</p>`
    : '';
  return `<h3>Likely causes of slow frames</h3><p class="small faint">Strong clues, not proof. The stutters’ slow frames (the marks on the chart), each with one label, checked in this order: ${w ? '' : 'benchmark scene, first run only, '}${both.some((x) => x.smooth?.slow.some((f) => f.label === 'deep')) ? 'deep trace (likely), ' : ''}clock drop, GPU, game/CPU.</p>
    <table class="compact causes"><thead><tr><th>Driver</th><th>Likely cause</th><th class="num">Slow frames</th><th>Details</th></tr></thead><tbody>${rows}</tbody></table>${note}`;
}

// --- Stutters (shared/stutters.cjs builds the list) ---

// Driver details: one line, and the way to the full list.
function stutterSummary(st) {
  const n = st.rows.filter((r) => r.label !== 'pacing').length + (st.more || 0);
  const tips = st.rows.filter((r) => r.tip && r.label !== 'driver').length;
  const bits = [n ? `${plural(n, 'stutter')}${tips ? `, ${tips} with a fix tip` : ''}` : 'No stutters'];
  if (st.small) bits.push(plural(st.small, 'small hitch', 'small hitches'));
  const pacing = st.rows.filter((r) => r.label === 'pacing').length;
  if (pacing) bits.push(`${plural(pacing, 'stretch', 'stretches')} of uneven pacing`);
  return `<div class="row-between stutter-summary"><p class="small muted" style="margin:0">${esc(bits.join(' · '))} on ${esc(st.version)} in this benchmark’s ${esc(plural(st.runs, 'counted run'))}.</p>
    <button class="btn small" data-stutters-open>Open in Stutter Detection</button></div>`;
}

// The list's numbers for the run on the graph; a "this driver" row covers a spot in several runs.
function stutterPins(g, sel) {
  if (!g.stutters) return [];
  return g.stutters.rows
    .filter((r) => r.runId === g.run.id || (r.runIds && r.runIds.includes(g.run.id)))
    .map((r) => ({ t: r.atS, n: r.n, active: sel.focus === r.n }));
}

const CAUSE_CLASS = { driver: 'cause-driver', pacing: 'cause-pacing' };
const SIZE_TEXT = { big: 'Big', noticeable: 'Noticeable', small: 'Small' };
const SIZE_TIP = 'In screen refreshes, so it says what you’d see: Big is at least 3 refreshes long and 3× the frames around it (a stutter). Uneven pacing has no size.';

function frameCell(r) {
  if (r.label === 'pacing') return `${(r.ms / 1000).toFixed(1)} s<br><span class="faint">${r.swings} swings</span>`;
  const ms = r.ms >= 100 ? Math.round(r.ms) : r.ms.toFixed(1);
  return `${ms} ms<span class="faint"> (usual ${r.typicalMs.toFixed(1)})</span>${r.frames > 1 ? `<br><span class="faint">${r.frames} slow frames</span>` : ''}`;
}

function stuttersSection(st, sel) {
  const runsText = (n) => plural(n, 'counted run');
  const w = st.watch; // a watched game: one "run", no benchmark scenes, no other driver
  let body;
  if (!st.rows.length) {
    body = w ? '<p class="small muted">No stutters while this game was watched.</p>' : `<p class="small muted">No stutters on ${esc(st.version)} in this benchmark’s ${esc(runsText(st.runs))}.</p>`;
  } else {
    const rows = st.rows.map((r) => `<tr class="clickable stutter-row${sel.focus === r.n ? ' active' : ''}" data-stutter="${r.n}" data-run="${r.runId}" tabindex="0" title="Show it on the graph">
        <td class="num">${r.n}</td>${w ? '' : `<td>${runCell(r.run)}</td>`}<td class="num">${clockText(r.atS)}</td><td class="num">${frameCell(r)}</td><td>${r.size ? esc(SIZE_TEXT[r.size]) : '<span class="faint">—</span>'}</td>
        <td class="${CAUSE_CLASS[r.label] || ''}">${esc(r.cause)}</td><td class="small muted">${esc(capital(r.why))}.</td><td class="small">${r.tip ? esc(r.tip) : '<span class="faint">—</span>'}</td></tr>`).join('');
    body = `<table class="compact stutters${w ? " one" : ""}"><thead><tr><th class="num">#</th>${w ? '' : '<th>Run</th>'}<th class="num">At</th><th class="num">Frame</th><th title="${esc(SIZE_TIP)}">Size</th><th>Likely cause</th><th>Why we think so</th><th>Fix tip</th></tr></thead><tbody>${rows}</tbody></table>`;
    if (st.more > 0) body += `<p class="small faint">And ${plural(st.more, 'more stutter')}: the first ${st.rows.length} are listed.</p>`;
  }
  const notes = [];
  if (st.small) notes.push(`<p class="small muted">And ${esc(plural(st.small, 'small hitch', 'small hitches'))}: slow frames too short to list one by one (under 3 screen refreshes, or under 3× the frames around them).</p>`);
  if (st.scenes.length) {
    const spots = st.scenes.map((x) => `${clockText(x.atS)}${x.runs > 1 ? ` (${x.runs} runs)` : ''}`).join(', ');
    notes.push(`<details class="small muted scenes"><summary>${esc(plural(st.scenes.length, 'benchmark scene change'))}, not counted</summary>Slow at the same spot in other runs${st.other ? ` and on ${esc(st.other)}` : ''}, so they’re the benchmark’s own: ${esc(spots)}.</details>`);
  }
  if (st.deepError) notes.push(`<p class="small faint">Deep tracing didn’t run: ${esc(st.deepError)}</p>`);
  else if (st.deep) notes.push('<p class="small faint">Deep tracing was on: causes marked “deep trace” come from Windows’ own kernel events (driver interrupts, which program had the CPU, disk, memory and shader building). Likely means it explains at least half of the stutter’s extra time; possible, a smaller part.</p>');
  if (w) { /* nothing to compare with, and a watch always has clues */ } else if (!st.hasClues) notes.push('<p class="small faint">These runs are from before DriverDuel 1.0.9, so they have no clues about other windows, Windows events or busy programs.</p>');
  else if (!st.other) notes.push('<p class="small faint">“This driver” needs another driver tested on the same benchmark settings to compare with (the baseline).</p>');
  const lost = Number.isFinite(st.lostMsPerMin) ? ` Time lost: ${esc(lostText(st.lostMsPerMin))}.` : '';
  const intro = w ? 'Every stutter while the game was watched (pauses of 2 s or more left out).' : `Every stutter of ${esc(st.version)} on this benchmark, across its ${esc(runsText(st.runs))}.`;
  return `<h3>Stutters</h3><p class="small faint">${intro}${lost} Click one to see it on the graph. Likely causes are strong clues, not proof, and tips are only suggestions: DriverDuel never changes a setting.</p>${body}${notes.join('')}`;
}

// "run 1 (18 Dec, 7:55 pm)": the date on a faint line of its own.
function runCell(text) {
  const m = /^(.*?) \((.*)\)$/.exec(text);
  return m ? `${esc(m[1])}<br><span class="small faint">${esc(m[2])}</span>` : esc(text);
}

const capital = (t) => (t ? t[0].toUpperCase() + t.slice(1) : '');

function bindStutters(el, sel, how) {
  el.querySelectorAll('[data-stutter]').forEach((tr) => {
    const go = () => how.pick({ ...sel, runId: Number(tr.dataset.run), focus: Number(tr.dataset.stutter) });
    tr.onclick = (e) => { e.stopPropagation(); go(); };
    tr.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
  });
}
