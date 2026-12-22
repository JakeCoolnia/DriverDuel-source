// Charts as SVG strings, plus one delegated hover handler per page.
// SERIES: this driver, the baseline. METRIC_COLORS: Average, 1% low, 0.1% low
// (one blue, light to dark). Text always uses the text colours.

// Colours come from the theme (styles.css), so they're written as style, not attributes.
export const SERIES = ['var(--c-s1)', 'var(--c-s2)'];
export const METRIC_COLORS = { avgFps: 'var(--c-avg)', p1Low: 'var(--c-p1)', p01Low: 'var(--c-p01)' };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r1 = (v) => Math.round(v * 10) / 10;

// "Nice" tick values between lo and hi.
export function niceTicks(lo, hi, count = 5) {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  // A range too small to step through (or not a number) gets a single tick.
  if (!(step > 0) || !Number.isFinite(lo) || (hi - lo) / step > 1000) return [lo];
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

// Ticks from 0 to the first nice tick at or above hi: the longest bar ends inside.
function zeroAxis(hi) {
  let ticks = niceTicks(0, hi, 5);
  const step = ticks.length > 1 ? ticks[1] - ticks[0] : hi || 1;
  if (ticks[ticks.length - 1] < hi) ticks = [...ticks, +(ticks[ticks.length - 1] + step).toFixed(10)];
  return { ticks, max: ticks[ticks.length - 1] || 1 };
}

function fmtNum(v) {
  if (!Number.isFinite(v)) return '—';
  return Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1);
}

// Axis ticks: whole numbers without a decimal point.
const fmtTick = (v) => (Number.isInteger(v) ? String(v) : fmtNum(v));

// A horizontal bar from x0, rounded at its data end only.
function hbar(x0, y, w, h, color) {
  if (!(w > 0)) return '';
  const r = Math.min(3, w / 2, h / 2);
  return `<path d="M${r1(x0)},${r1(y)}h${r1(w - r)}a${r},${r} 0 0 1 ${r},${r}v${r1(h - 2 * r)}a${r},${r} 0 0 1 -${r},${r}h${r1(-(w - r))}z" style="fill:${color}"/>`;
}

/**
 * Grouped horizontal bars, all starting at zero, so their lengths compare
 * honestly. Each bar is labelled with its value; a note column on the right
 * says how the group compares (e.g. "+3.2% 1% low").
 * groups: [{ label, sub?, strong?, bars: [{ value, color }], note?, noteClass?, tip: [title, ...lines] }]
 * legend: [{ name, color }] · ref: { value, label } draws a dashed line across every group.
 */
export function barChart({ groups, legend = [], ref = null, ariaLabel = 'Bar chart', width = 760 }) {
  const vals = groups.flatMap((g) => g.bars.map((b) => b.value)).filter(Number.isFinite);
  if (vals.length === 0) return '<div class="small faint">No results to chart yet.</div>';
  const W = width; // drawn this many pixels wide, scaled to fit
  const left = W < 600 ? 72 : 112; // narrower beside a side panel
  const right = W < 600 ? 100 : 132;
  const top = ref ? 20 : 6;
  const barH = 9;
  const gap = 3;
  const pad = 9;
  const nb = Math.max(...groups.map((g) => g.bars.length));
  const gh = nb * (barH + gap) - gap + 2 * pad;
  const plotW = W - left - right - 34; // room for the value after the longest bar
  const H = top + groups.length * gh + 24;
  const axis = zeroAxis(Math.max(...vals, ref && Number.isFinite(ref.value) ? ref.value : 0));
  const x = (v) => left + (Math.max(0, v) / axis.max) * plotW;
  const bottom = top + groups.length * gh;
  let svg = `<svg class="chart chart-bars" viewBox="0 0 ${W} ${H}" width="100%" style="max-width:${W * 1.25}px" role="img" aria-label="${esc(ariaLabel)}">`;
  for (const t of axis.ticks) {
    svg += `<line x1="${r1(x(t))}" x2="${r1(x(t))}" y1="${top}" y2="${bottom}" class="grid"/><text x="${r1(x(t))}" y="${H - 8}" class="tick" text-anchor="middle">${esc(fmtTick(t))}</text>`;
  }
  svg += `<text x="${r1(x(axis.max)) + 20}" y="${H - 8}" class="tick">FPS</text>`;
  groups.forEach((g, gi) => {
    const y0 = top + gi * gh;
    const mid = y0 + gh / 2;
    svg += `<g class="mark" tabindex="0" data-tip="${esc(JSON.stringify(g.tip || [g.label]))}">`;
    svg += `<rect x="0" y="${y0}" width="${W}" height="${gh}" class="hit"/>`;
    if (gi > 0) svg += `<line x1="0" x2="${W}" y1="${y0}" y2="${y0}" class="sep"/>`;
    const ly = g.sub ? mid - 1 : mid + 4;
    svg += `<text x="${left - 12}" y="${ly}" class="${g.strong ? 'label strong' : 'label'}" text-anchor="end">${esc(g.label)}</text>`;
    if (g.sub) svg += `<text x="${left - 12}" y="${mid + 13}" class="tick" text-anchor="end">${esc(g.sub)}</text>`;
    g.bars.forEach((b, bi) => {
      const by = y0 + pad + bi * (barH + gap);
      if (!Number.isFinite(b.value)) {
        svg += `<text x="${left + 4}" y="${by + barH - 1}" class="tick">no result</text>`;
        return;
      }
      svg += hbar(left, by, x(b.value) - left, barH, b.color);
      svg += `<text x="${r1(x(b.value)) + 6}" y="${by + barH - 0.5}" class="val">${esc(fmtNum(b.value))}</text>`;
    });
    if (g.note) svg += `<text x="${W - 4}" y="${mid + 4}" class="note ${esc(g.noteClass || '')}" text-anchor="end">${esc(g.note)}</text>`;
    svg += '</g>';
  });
  svg += `<line x1="${left}" x2="${left}" y1="${top}" y2="${bottom}" class="axis"/>`;
  if (ref && Number.isFinite(ref.value)) {
    svg += `<line x1="${r1(x(ref.value))}" x2="${r1(x(ref.value))}" y1="${top - 4}" y2="${bottom}" class="ref dashed"/>`;
    svg += `<text x="${r1(x(ref.value))}" y="${top - 8}" class="tick" text-anchor="middle">${esc(ref.label)}</text>`;
  }
  svg += '</svg>';
  const leg = legend.length > 1
    ? `<div class="legend">${legend.map((l) => `<span><i class="sw" style="background:${l.color}"></i>${esc(l.name)}</span>`).join('')}</div>`
    : '';
  return `${leg}${svg}`;
}

/**
 * FPS over time with a crosshair. series: [{ name, x: [], y: [], slowMs?: [], slow?: [] }]
 * (colours by position; slowMs is the slowest frame per point, for the hover
 * readout; slow: the run's slow frames { t, ms, label, cause, detail }, marked
 * under the lines: grey dot = benchmark scene, triangle = stutter). hrefs: [{ y, label, series }], dashed
 * level lines in the series' colour, labelled at the right edge. pins: the
 * Stutters list's numbers for the first series' stutters [{ t, n, active }];
 * the active one also gets a line through the chart.
 */
export function lineChart({ series, hrefs = [], pins = [], yUnit = 'FPS', height = 230, ariaLabel = 'Chart', names = true }) {
  const W = 760;
  const H = height;
  const m = { l: 48, r: 108, t: 24, b: 28 };
  const all = series.flatMap((s) => s.y).filter(Number.isFinite);
  if (all.length === 0) return '<div class="small faint">No frame data saved for this run.</div>';
  const xs = series.flatMap((s) => s.x);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const axis = zeroAxis(Math.max(...all, ...hrefs.map((h) => h.y).filter(Number.isFinite)) * 1.04);
  const yMin = 0;
  const yMax = axis.max;
  const sx = (v) => m.l + ((v - x0) / ((x1 - x0) || 1)) * (W - m.l - m.r);
  const sy = (v) => H - m.b - ((Math.min(v, yMax) - yMin) / ((yMax - yMin) || 1)) * (H - m.t - m.b);
  const data = { yUnit, x0, x1, yMin, yMax, W, H, m, series: series.map((s) => ({ name: s.name, x: s.x, y: s.y, slowMs: s.slowMs || null, slow: s.slow || null })) };
  let svg = `<svg class="chart chart-line" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${esc(ariaLabel)}" data-chart="${esc(JSON.stringify(data))}">`;
  for (const t of axis.ticks) {
    svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${r1(sy(t))}" y2="${r1(sy(t))}" class="grid"/><text x="${m.l - 8}" y="${r1(sy(t)) + 4}" class="tick" text-anchor="end">${esc(fmtTick(t))}</text>`;
  }
  svg += `<text x="${m.l - 8}" y="${m.t - 12}" class="tick" text-anchor="end">${esc(yUnit)}</text>`;
  for (const t of niceTicks(x0, x1, 6).filter((v) => v >= x0 && v <= x1)) {
    svg += `<text x="${r1(sx(t))}" y="${H - 8}" class="tick" text-anchor="middle">${esc(fmtTick(t))} s</text>`;
  }
  svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" class="axis"/>`;
  // Baseline first, so this driver's line is drawn on top.
  [...series.keys()].reverse().forEach((si) => {
    const s = series[si];
    const pts = s.x.map((xv, i) => (Number.isFinite(s.y[i]) ? `${r1(sx(xv))},${r1(sy(s.y[i]))}` : null)).filter(Boolean).join(' ');
    svg += `<polyline points="${pts}" fill="none" style="stroke:${SERIES[si]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  });
  // Level lines, labelled at the right; labels that would overlap are pushed apart.
  const placed = hrefs.filter((h) => Number.isFinite(h.y)).map((h) => ({ ...h, ly: sy(h.y) + 4 })).sort((a, b) => a.ly - b.ly);
  for (let i = 1; i < placed.length; i++) if (placed[i].ly - placed[i - 1].ly < 13) placed[i].ly = placed[i - 1].ly + 13;
  for (const h of placed) {
    const color = SERIES[h.series] || 'var(--ref)';
    svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${r1(sy(h.y))}" y2="${r1(sy(h.y))}" style="stroke:${color}" class="level"/>`;
    svg += `<line x1="${W - m.r}" x2="${W - m.r + 6}" y1="${r1(sy(h.y))}" y2="${r1(h.ly - 4)}" style="stroke:${color}" class="level"/>`;
    svg += `<text x="${W - m.r + 9}" y="${r1(h.ly)}" class="val">${esc(h.label)}</text>`;
  }
  // Slow frames: one row of marks per series, just above the time axis.
  // Benchmark-scene ones are small grey dots (drawn first, so a stutter's mark sits on top).
  const kinds = new Set();
  series.forEach((s, si) => {
    const y = H - m.b - 7 - si * 11;
    // Uneven pacing (1.1.0): a short bar along the marks row, over its stretch.
    for (const p of (s.pacing || []).filter((q) => q.endS >= x0 && q.atS <= x1)) {
      const a = sx(Math.max(p.atS, x0));
      const b = Math.max(a + 6, sx(Math.min(p.endS, x1)));
      kinds.add('pacing');
      svg += `<rect x="${r1(a)}" y="${y - 2}" width="${r1(b - a)}" height="4" rx="2" class="pacing-mark" style="fill:${SERIES[si]}"/>`;
    }
    const marks = (s.slow || []).filter((f) => f.t >= x0 && f.t <= x1).sort((a, b) => (a.label === 'scene' ? 0 : 1) - (b.label === 'scene' ? 0 : 1));
    for (const f of marks) {
      const x = r1(sx(f.t));
      const scene = f.label === 'scene';
      kinds.add(scene ? 'scene' : 'stutter');
      svg += scene
        ? `<circle cx="${x}" cy="${y}" r="2.5" class="slow-scene"/>`
        : `<path d="M${x} ${y - 4}L${r1(x + 4.5)} ${y + 4}L${r1(x - 4.5)} ${y + 4}Z" class="stall-mark" style="stroke:${SERIES[si]};fill:${SERIES[si]}"/>`;
    }
  });
  // The Stutters list's numbers over the first series' marks (crowded ones
  // skipped; never the active one, which also gets a line through the chart).
  const pinY = H - m.b - 15 - (series.length - 1) * 11;
  let lastX = -Infinity;
  for (const p of pins.filter((q) => q.t >= x0 && q.t <= x1).sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || a.t - b.t)) {
    const x = r1(sx(p.t));
    if (p.active) svg += `<line x1="${x}" x2="${x}" y1="${m.t}" y2="${H - m.b}" class="pin-line"/>`;
    else if (Math.abs(x - lastX) < 16) continue;
    else lastX = x;
    svg += `<text x="${x}" y="${pinY}" class="pin${p.active ? ' active' : ''}" text-anchor="middle">${esc(String(p.n))}</text>`;
  }
  svg += `<line class="crosshair" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" visibility="hidden"/>`;
  svg += '<g class="cross-dots"></g></svg>';
  const stallKeys = [
    ['scene', '<svg width="10" height="10" aria-hidden="true"><circle cx="5" cy="5" r="2.5" class="slow-scene"/></svg>', 'slow frame at the benchmark’s own scene change (other runs too)'],
    ['stutter', '<svg width="11" height="10" aria-hidden="true"><path d="M5.5 1L10 9H1Z" fill="currentColor" stroke="currentColor"/></svg>', 'stutter (hover for its likely cause)'],
    ['pacing', '<svg width="14" height="10" aria-hidden="true"><rect x="1" y="3" width="12" height="4" rx="2" fill="currentColor"/></svg>', 'uneven pacing'],
  ].filter(([k]) => kinds.has(k)).map(([, icon, text]) => `<span class="stall-key">${icon}${text}</span>`).join('');
  const legend = series.length > 1 || stallKeys
    ? `<div class="legend">${series.length > 1 && names ? series.map((s, i) => `<span><i style="background:${SERIES[i]}"></i>${esc(s.name)}</span>`).join('') : ''}${hrefs.length && series.length > 1 ? '<span><i class="dash"></i>1% low of each run</span>' : ''}${stallKeys}</div>`
    : '';
  return `${legend}${svg}`;
}

// --- hover ---

let tipEl = null;
function tip() {
  if (!tipEl) {
    tipEl = document.createElement('div');
    tipEl.className = 'chart-tip';
    tipEl.hidden = true;
    document.body.appendChild(tipEl);
  }
  return tipEl;
}

// rows: [{ value, label, color? }]. Text goes in with textContent.
function showTip(clientX, clientY, title, rows) {
  const t = tip();
  t.replaceChildren();
  if (title) {
    const h = document.createElement('div');
    h.className = 'tip-title';
    h.textContent = title;
    t.appendChild(h);
  }
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'tip-row';
    if (r.color) {
      const k = document.createElement('i');
      k.style.background = r.color;
      row.appendChild(k);
    }
    const v = document.createElement('b');
    v.textContent = r.value;
    row.appendChild(v);
    if (r.label) {
      const l = document.createElement('span');
      l.textContent = r.label;
      row.appendChild(l);
    }
    t.appendChild(row);
  }
  t.hidden = false;
  const w = t.offsetWidth;
  const h = t.offsetHeight;
  let x = clientX + 14;
  let y = clientY + 14;
  if (x + w > window.innerWidth - 8) x = clientX - w - 14;
  if (y + h > window.innerHeight - 8) y = clientY - h - 14;
  t.style.left = `${Math.max(4, x)}px`;
  t.style.top = `${Math.max(4, y)}px`;
}

export function hideTip() {
  if (tipEl) tipEl.hidden = true;
  if (lastSvg) clearCross(lastSvg);
  lastSvg = null;
}

const parsed = new WeakMap();
let lastSvg = null;

function chartData(svg) {
  let d = parsed.get(svg);
  if (!d) {
    d = JSON.parse(svg.dataset.chart);
    parsed.set(svg, d);
  }
  return d;
}

function nearest(xs, v) {
  let lo = 0;
  let hi = xs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(xs[lo - 1] - v) < Math.abs(xs[lo] - v)) lo--;
  return lo;
}

function clearCross(svg) {
  const c = svg.querySelector('.crosshair');
  if (c) c.setAttribute('visibility', 'hidden');
  const g = svg.querySelector('.cross-dots');
  if (g) g.replaceChildren();
}

function lineHover(svg, e) {
  const d = chartData(svg);
  const box = svg.getBoundingClientRect();
  const vx = ((e.clientX - box.left) / box.width) * d.W;
  if (vx < d.m.l || vx > d.W - d.m.r) { hideTip(); return; }
  const xv = d.x0 + ((vx - d.m.l) / (d.W - d.m.l - d.m.r)) * (d.x1 - d.x0);
  const sx = (v) => d.m.l + ((v - d.x0) / ((d.x1 - d.x0) || 1)) * (d.W - d.m.l - d.m.r);
  const sy = (v) => d.H - d.m.b - ((Math.min(v, d.yMax) - d.yMin) / ((d.yMax - d.yMin) || 1)) * (d.H - d.m.t - d.m.b);
  const rows = [];
  const g = svg.querySelector('.cross-dots');
  g.replaceChildren();
  let snapX = null;
  d.series.forEach((s, si) => {
    if (!s.x.length) return;
    const i = nearest(s.x, xv);
    if (snapX === null) snapX = s.x[i];
    const y = s.y[i];
    const note = s.slowMs && Number.isFinite(s.slowMs[i]) ? ` · slowest frame ${s.slowMs[i].toFixed(1)} ms` : '';
    rows.push({ value: `${y.toFixed(0)} ${d.yUnit}`, label: `${s.name}${note}`, color: SERIES[si] });
    const step = s.x.length > 1 ? (s.x[s.x.length - 1] - s.x[0]) / (s.x.length - 1) : 1;
    // Slow frames near this point: each stutter with its likely cause (up to
    // three, slowest first), then how many were at the benchmark's own scenes.
    const near = (s.slow || []).filter((f) => f.t > s.x[i] - step * 1.5 && f.t <= s.x[i] + step * 0.5);
    const stutters = near.filter((f) => f.label !== 'scene').sort((a, b) => b.ms - a.ms);
    for (const f of stutters.slice(0, 3)) rows.push({ value: `${f.ms.toFixed(1)}\u00a0ms`, label: `Stutter, likely cause ${f.cause}: ${f.detail}`, color: SERIES[si] });
    if (stutters.length > 3) rows.push({ value: `+${stutters.length - 3}`, label: 'more stutters here', color: SERIES[si] });
    const scenes = near.filter((f) => f.label === 'scene');
    if (scenes.length) {
      const worst = Math.max(...scenes.map((f) => f.ms));
      rows.push({ value: `${worst.toFixed(1)}\u00a0ms`, label: `${scenes.length === 1 ? 'Slow frame' : `${scenes.length} slow frames`} at the benchmark’s own scene change (in other runs too, not counted)`, color: SERIES[si] });
    }
    const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    dot.setAttribute('cx', sx(s.x[i]));
    dot.setAttribute('cy', sy(y));
    dot.setAttribute('r', '4');
    dot.setAttribute('fill', SERIES[si]);
    dot.setAttribute('class', 'ring');
    g.appendChild(dot);
  });
  if (snapX === null) { hideTip(); return; }
  const c = svg.querySelector('.crosshair');
  c.setAttribute('x1', sx(snapX));
  c.setAttribute('x2', sx(snapX));
  c.setAttribute('visibility', 'visible');
  showTip(e.clientX, e.clientY, `${snapX.toFixed(1)} s into the run`, rows);
}

function markTip(el, clientX, clientY) {
  let lines;
  try { lines = JSON.parse(el.dataset.tip); } catch { return; }
  const [title, ...rest] = lines;
  showTip(clientX, clientY, title, rest.map((v) => ({ value: v })));
}

/** Attach once per page root. */
export function bindChartHover(root) {
  root.addEventListener('pointermove', (e) => {
    const svg = e.target.closest && e.target.closest('svg.chart-line');
    if (svg) {
      if (lastSvg && lastSvg !== svg) clearCross(lastSvg);
      lastSvg = svg;
      lineHover(svg, e);
      return;
    }
    const mark = e.target.closest && e.target.closest('[data-tip]');
    if (mark) { markTip(mark, e.clientX, e.clientY); return; }
    hideTip();
  });
  root.addEventListener('pointerleave', hideTip);
  root.addEventListener('focusin', (e) => {
    const mark = e.target.closest && e.target.closest('[data-tip]');
    if (!mark) return;
    const b = mark.getBoundingClientRect();
    markTip(mark, b.left + b.width / 2, b.top + b.height);
  });
  root.addEventListener('focusout', hideTip);
}
