// The frame-time graph under a driver in the leaderboard, and its Stutters
// list (1.0.9). Loaded the first time a graph opens (app.js loadGraphInto),
// so the window starts with less code.
import { barChart, lineChart, hideTip, SERIES } from './charts.js';
import { state, api, esc, fmt, icon, BAR_METRICS, signed, smoothCells, STUTTER_TIP, STEADY_TIP, renderLeaderboard } from './app.js';

export async function loadGraphInto(version) {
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
      pins: stutterPins(g, sel),
      ariaLabel: 'FPS over the run',
    })}
    ${both.some((x) => x.smooth) ? causesTable(both, name) : ''}
    ${g.stutters ? stuttersSection(g.stutters, sel) : ''}
  </div>`;
  bindStutters(el, version, sel);
  if (sel.focus) {
    const chart = el.querySelector('.chart-line');
    if (chart) chart.scrollIntoView({ block: 'nearest' });
  }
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


// --- Stutters (shared/stutters.cjs builds the list) ---

// The list's numbers for the run on the graph; a "this driver" row covers a spot in several runs.
function stutterPins(g, sel) {
  if (!g.stutters) return [];
  return g.stutters.rows
    .filter((r) => r.runId === g.run.id || (r.runIds && r.runIds.includes(g.run.id)))
    .map((r) => ({ t: r.atS, n: r.n, active: sel.focus === r.n }));
}

const CAUSE_CLASS = { driver: 'cause-driver' };

function stuttersSection(st, sel) {
  const runsText = (n) => plural(n, 'counted run');
  let body;
  if (!st.rows.length) {
    body = `<p class="small muted">No stutters on ${esc(st.version)} in this benchmark’s ${esc(runsText(st.runs))}.</p>`;
  } else {
    const rows = st.rows.map((r) => {
      const frame = `${r.ms >= 100 ? Math.round(r.ms) : r.ms.toFixed(1)} ms<span class="faint"> (usual ${r.typicalMs.toFixed(1)})</span>${r.frames > 1 ? `<br><span class="faint">${r.frames} slow frames</span>` : ''}`;
      return `<tr class="clickable stutter-row${sel.focus === r.n ? ' active' : ''}" data-stutter="${r.n}" data-run="${r.runId}" tabindex="0" title="Show it on the graph">
        <td class="num">${r.n}</td><td>${runCell(r.run)}</td><td class="num">${clockText(r.atS)}</td><td class="num">${frame}</td>
        <td class="${CAUSE_CLASS[r.label] || ''}">${esc(r.cause)}</td><td class="small muted">${esc(capital(r.why))}.</td><td class="small">${r.tip ? esc(r.tip) : '<span class="faint">—</span>'}</td></tr>`;
    }).join('');
    body = `<table class="compact stutters"><thead><tr><th class="num">#</th><th>Run</th><th class="num">At</th><th class="num">Frame</th><th>Likely cause</th><th>Why we think so</th><th>Fix tip</th></tr></thead><tbody>${rows}</tbody></table>`;
    if (st.more > 0) body += `<p class="small faint">And ${plural(st.more, 'more stutter')}: the first ${st.rows.length} are listed.</p>`;
  }
  const notes = [];
  if (st.scenes.length) {
    const spots = st.scenes.map((x) => `${clockText(x.atS)}${x.runs > 1 ? ` (${x.runs} runs)` : ''}`).join(', ');
    notes.push(`<details class="small muted scenes"><summary>${esc(plural(st.scenes.length, 'benchmark scene change'))}, not counted</summary>Slow at the same spot in other runs${st.other ? ` and on ${esc(st.other)}` : ''}, so they’re the benchmark’s own: ${esc(spots)}.</details>`);
  }
  if (!st.hasClues) notes.push('<p class="small faint">These runs are from before DriverDuel 1.0.9, so they have no clues about other windows, Windows events or busy programs.</p>');
  else if (!st.other) notes.push('<p class="small faint">“This driver” needs another driver tested on the same benchmark settings to compare with (the baseline).</p>');
  return `<h3>Stutters</h3><p class="small faint">Every stutter of ${esc(st.version)} on this benchmark, across its ${esc(runsText(st.runs))}. Click one to see it on the graph. Likely causes are strong clues, not proof, and tips are only suggestions: DriverDuel never changes a setting.</p>${body}${notes.join('')}`;
}

// "run 1 (18 Dec, 7:55 pm)": the date on a faint line of its own.
function runCell(text) {
  const m = /^(.*?) \((.*)\)$/.exec(text);
  return m ? `${esc(m[1])}<br><span class="small faint">${esc(m[2])}</span>` : esc(text);
}

const capital = (t) => (t ? t[0].toUpperCase() + t.slice(1) : '');

function bindStutters(el, version, sel) {
  el.querySelectorAll('[data-stutter]').forEach((tr) => {
    const go = () => {
      state.graphs.set(version, { benchKey: sel.benchKey, runId: Number(tr.dataset.run), focus: Number(tr.dataset.stutter) });
      hideTip();
      renderLeaderboard();
    };
    tr.onclick = (e) => { e.stopPropagation(); go(); };
    tr.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
  });
}
