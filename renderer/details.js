// What an open driver on the Leaderboard shows below its benchmarks: stability
// tests, tests (leave out, delete, log) and runs. Loaded the first time a
// driver opens (app.js bindLeaderboard), so the window starts with less code.
import { state, api, esc, fmt, icon, renderLeaderboard, renderTest, renderDrivers, refreshState, bindGraphButtons, stabilityBadge, fmtClock, say } from './app.js';

const LEG_RESULT = {
  pass: ['good', 'Passed'], warn: ['warn', 'Warning'], fail: ['bad', 'Failed'], cancelled: ['', 'Stopped'],
  interrupted: ['', 'Interrupted'], error: ['warn', 'Couldn’t finish'], running: ['info', 'Running'],
};
const KIND_LABELS = {
  tdr: 'Driver stopped responding and recovered', nvlddmkm: 'NVIDIA driver error', 'nvlddmkm-warn': 'NVIDIA driver warning',
  'gpu-hang': 'GPU hang (Windows wrote a hang dump)', bugcheck: 'Blue screen', 'unexpected-restart': 'PC restarted or shut down unexpectedly',
  'whea-fatal': 'Hardware error on the graphics card’s PCIe link (uncorrected)', 'whea-corrected': 'Hardware error on the graphics card’s PCIe link (corrected)',
  'whea-other': 'Hardware error on another device (not counted)', 'app-crash': 'Test program crashed',
  'exit-early': 'Test program closed early', hang: 'Hang: no new frames', hitch: 'Long frame (over 500 ms)',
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

export async function loadStabilityInto(version) {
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
  const SEV = { fail: ['bad', 'Failed'], warn: ['warn', 'Warning'], info: ['', 'Info'] };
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
export async function loadTestsInto(version) {
  const el = document.querySelector(`[data-tests="${CSS.escape(version)}"]`);
  if (!el) return;
  const tests = await api.testsForDriver(version);
  if (!el.isConnected) return;
  if (!tests.length) { el.textContent = ''; return; }
  el.className = '';
  const STATUS = { done: '', cancelled: 'stopped by you', stopped: 'stopped', failed: 'failed', error: 'error', invalid: 'driver changed, not counted', running: state.running ? 'running' : 'interrupted: the app or PC closed', interrupted: 'interrupted: the app or PC closed' };
  el.innerHTML = `<h2 style="margin-top:16px">Tests</h2><div class="small faint" style="margin:-4px 0 8px">Leave out a test that ran with something else using the PC. Its runs stay saved and listed, but don’t count toward the scores or charts; you can count it again any time. Delete removes its runs for good.</div>
    <table><thead><tr><th>When</th><th>Benchmarks</th><th class="num">Counted runs</th><th></th></tr></thead><tbody>${tests.map((t) => `<tr class="${t.excluded ? 'dim' : ''}" data-test-row="${t.id}">
      <td>${esc(new Date(t.startedAt).toLocaleString())}${STATUS[t.status] ? ` <span class="faint small">${esc(STATUS[t.status])}</span>` : ''}</td>
      <td class="small">${t.benches.map(esc).join(', ') || `<span class="faint">${t.legs ? 'Stability test' : 'No counted runs'}</span>`}</td>
      <td class="num">${t.counted}${t.capped ? ` <span class="faint small">+${t.capped} capped</span>` : ''}</td>
      <td style="text-align:right">${t.excluded ? '<span class="badge warn">Left out</span> ' : ''}${t.logLines ? `<button class="btn small quiet ${state.openLog === t.id ? 'on' : ''}" data-log-open="${t.id}">Log</button>` : '<span class="faint small" title="Saved from 1.0.7 on">no log</span>'} ${!t.benches.length ? '' : `<button class="btn small" data-exclude-test="${t.id}" data-excluded="${t.excluded ? 1 : 0}" ${state.running ? 'disabled' : ''}>${t.excluded ? 'Count again' : 'Leave out'}</button>`} ${t.benches.length || !t.legs ? delBtn('test', t.id) : ''}</td></tr>`).join('')}</tbody></table><div data-log-panel></div>`;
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
  renderDrivers();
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

export async function loadRunsInto(version) {
  const el = document.querySelector(`[data-runs="${CSS.escape(version)}"]`);
  if (!el) return;
  const all = (await api.runsForDriver(version)).filter((x) => !x.isWarmup);
  // Capped runs are listed apart from the rest: they aren't scored.
  const n = state.allRuns.has(version) ? Infinity : 12;
  const uncapped = all.filter((x) => !x.capped);
  const runs = uncapped.slice(-n).reverse();
  const allCapped = all.filter((x) => x.capped);
  const capped = allCapped.slice(-n).reverse();
  if (runs.length === 0 && capped.length === 0) { el.textContent = ''; return; }
  el.className = '';
  el.innerHTML = (runs.length ? runsTable(n === Infinity ? 'All runs' : 'Latest runs', runs, version, 'Leave out a run to drop it from the scores and charts; it stays listed here with its numbers and graph.') : '')
    + (capped.length ? runsTable('Capped runs', capped, version, 'Frame-capped (low GPU load or FPS stuck at your refresh rate), so kept apart and not scored.') : '')
    + (Math.max(uncapped.length, allCapped.length) > 12 ? `<button class="btn small" data-all-runs style="margin-top:8px">${n === Infinity ? 'Show the latest 12' : `Show all ${uncapped.length + allCapped.length} runs`}</button>` : '');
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
