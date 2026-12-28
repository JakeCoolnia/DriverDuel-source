'use strict';

const { spawn } = require('node:child_process');
const { run } = require('./proc.cjs');

const SESSION = 'DriverDuel';
// Every trace session name the app uses, and the ones it used as GPU Driver
// Tester, so a session left over from an older version is still cleaned up.
const SESSIONS = [SESSION, `${SESSION}Stress`, `${SESSION}Run`, `${SESSION}Watch`, `${SESSION}Trace`, 'GpuDriverTester', 'GpuDriverTesterStress', 'GpuDriverTesterRun'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Stream frames live. Used for every run: it gives the live FPS view, lets a
 * run start and stop on the benchmark's own markers, and catches hangs as
 * they happen. Calls onFrame(frameTimeMs, swapChain, how, shownAtMs, newestMs,
 * gpuBusyMs, gpuWaitMs, displayMs) per
 * frame, where `how` is presentKey() of the frame (how it reached the screen)
 * and shownAtMs when it was shown, in ms since the recording started
 * (PresentMon's TimeInMs, or 1.x TimeInSeconds; null without either; with
 * qpcFreq, the ticks per second of Windows' performance counter, in ms by that
 * counter instead: TimeInQPC), and
 * gpuBusyMs / gpuWaitMs NaN when PresentMon doesn't give them (displayMs, the
 * time since the last frame reached the screen, too). PresentMon hands
 * frames over in batches: newestMs is the newest shownAtMs of the batch the
 * frame came in (see frameClock). Needs admin rights (ETW tracing).
 *
 * Follows one process by pid and ends by itself when that process exits.
 */
// How each frame reached the screen, as PresentMon reports it. Joined with
// '|' into one key per frame: PresentMode|Runtime|SyncInterval|AllowsTearing.
// Each entry lists the column's names: 1.x metrics, then 2.x.
const HOW_COLUMNS = [['presentmode'], ['runtime', 'presentruntime'], ['syncinterval'], ['allowstearing']];

// PresentMon 2.x metrics (its default since 1.0.8; the app used --v1_metrics
// before). Checked on a real 2.4.0 capture on 2026-12-18: frame times are the
// same as 1.x's, and these columns are added. Column names as 2.4.0 writes them,
// which differ from its readme (TimeInMs, not CPUStartTime; no DisplayedTime).
//   MsGPUBusy  time the GPU was working on the frame
//   MsGPUWait  time the GPU sat idle during the frame (waiting on the game/CPU)
// MsCPUBusy is left out: for OpenGL and Vulkan it's the whole frame, as their
// drivers wait outside the Present call, so it can't tell CPU from GPU.
const GPU_BUSY = 'msgpubusy';
const GPU_WAIT = 'msgpuwait';

// Column index by any of its names, or -1.
function columnOf(cells, names) {
  return cells.findIndex((h) => names.includes(h.trim().toLowerCase()));
}

/**
 * The most common way frames reached the screen, from a Map of key → count.
 * presentMode e.g. "Hardware: Independent Flip" (straight to the screen) or
 * "Composed: Flip" (through Windows' desktop compositor).
 */
function summarizePresent(hows) {
  if (!hows || hows.size === 0) return null;
  let key = null;
  let best = 0;
  let total = 0;
  for (const [k, n] of hows) {
    total += n;
    if (n > best) { best = n; key = k; }
  }
  const [presentMode, runtime, sync, tearing] = key.split('|');
  const syncN = sync === '' ? NaN : Number(sync);
  return {
    presentMode: presentMode || null,
    runtime: runtime || null,
    syncInterval: Number.isFinite(syncN) && syncN >= 0 ? syncN : null,
    tearing: tearing === '' || tearing === undefined ? null : tearing !== '0',
    share: best / total,
  };
}

// "Hardware: Independent Flip (DXGI, sync interval 0, tearing allowed)".
function describePresent(p) {
  if (!p || !p.presentMode) return null;
  const bits = [];
  if (p.runtime) bits.push(p.runtime === 'Other' ? 'OpenGL/Vulkan' : p.runtime);
  if (p.syncInterval !== null && p.syncInterval !== undefined) bits.push(`sync interval ${p.syncInterval}`);
  if (p.tearing !== null && p.tearing !== undefined) bits.push(p.tearing ? 'tearing allowed' : 'no tearing');
  if (p.share < 0.9) bits.push(`${Math.round(p.share * 100)}% of frames`);
  return bits.length ? `${p.presentMode} (${bits.join(', ')})` : p.presentMode;
}

/**
 * Reads PresentMon's CSV as it streams in (chunks may end mid-line) and calls
 * onFrame (see stream) per frame, a batch at a time. Columns are found by name
 * in the header, so 1.x and 2.x metrics both work.
 */
function csvParser(onFrame, qpcFreq = null) {
  let buf = '';
  let col = -1;
  let scCol = -1;
  let timeCol = -1;
  let timeScale = 1000; // 1.x: TimeInSeconds; 2.x: TimeInMs
  let busyCol = -1;
  let waitCol = -1;
  let displayCol = -1;
  let howCols = null;
  let lastHow = '';
  const chains = new Map(); // one string per swap chain, not one per frame
  return {
    get hasHeader() { return col >= 0; },
    get hasGpu() { return busyCol >= 0 && waitCol >= 0; },
    feed(d) {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      const batch = [];
      for (const line of lines) {
        if (!line) continue;
        const cells = line.split(',');
        if (col < 0) {
          col = cells.findIndex((h) => /^(msbetweenpresents|frametime)$/i.test(h.trim()));
          scCol = cells.findIndex((h) => /^swapchainaddress$/i.test(h.trim()));
          timeCol = columnOf(cells, qpcFreq ? ['timeinqpc'] : ['timeinms']);
          if (timeCol >= 0) timeScale = qpcFreq ? 1000 / qpcFreq : 1;
          else timeCol = columnOf(cells, ['timeinseconds']);
          busyCol = columnOf(cells, [GPU_BUSY]);
          waitCol = columnOf(cells, [GPU_WAIT]);
          // 2.x: time since the last frame reached the screen (generated frames too; NA if never shown).
          displayCol = columnOf(cells, ['msbetweendisplaychange']);
          howCols = HOW_COLUMNS.map((names) => columnOf(cells, names));
          continue;
        }
        const v = Number(cells[col]);
        if (!(Number.isFinite(v) && v > 0)) continue;
        let how = howCols.map((i) => (i >= 0 ? (cells[i] || '').trim() : '')).join('|');
        if (how === lastHow) how = lastHow; // one string for a whole run of the same mode
        else lastHow = how;
        const shown = timeCol >= 0 ? Number(cells[timeCol]) : NaN;
        // NA (a frame never shown, or GPU tracking off) becomes NaN.
        const busy = busyCol >= 0 ? Number(cells[busyCol]) : NaN;
        const wait = waitCol >= 0 ? Number(cells[waitCol]) : NaN;
        const display = displayCol >= 0 ? Number(cells[displayCol]) : NaN;
        const sc = scCol >= 0 ? cells[scCol] : '';
        if (!chains.has(sc)) chains.set(sc, sc);
        batch.push([v, chains.get(sc), how === '|||' ? '' : how, Number.isFinite(shown) ? shown * timeScale : null, busy, wait, display]);
      }
      let newest = null;
      for (const f of batch) if (f[3] !== null && !(f[3] <= newest)) newest = f[3];
      for (const f of batch) onFrame(f[0], f[1], f[2], f[3], newest, f[4], f[5], f[6]);
    },
  };
}

// Whether this PresentMon can time frames by Windows' performance counter (2.3.1 or
// newer; older 2.x take the option too, but have no such column).
// Its --qpc_time_ms can't be used: 2.4.0 then gives ms since the recording
// started, in a column it calls TimeInSeconds (a real watch, 2026-12-28).
async function hasQpc(presentmon) {
  const r = await run(presentmon, ['--help'], { timeoutMs: 5000 });
  return /--qpc_time\b/.test(`${r.stdout}${r.stderr}`);
}

function stream({ presentmon, pid, onFrame, onSpawn, session = `${SESSION}Stress`, qpcFreq = null }) {
  const child = spawn(presentmon, [
    '--process_id', String(pid),
    '--terminate_on_proc_exit',
    '--output_stdout',
    '--no_console_stats',
    '--stop_existing_session',
    '--session_name', session,
    ...(qpcFreq ? ['--qpc_time'] : []),
  ], { windowsHide: true });
  if (onSpawn) onSpawn(child);
  const parser = csvParser(onFrame, qpcFreq);
  let stderr = '';
  child.stdout.on('data', (d) => parser.feed(d));
  child.stderr.on('data', (d) => { stderr += d; });
  let exited = false;
  const done = new Promise((resolve) => {
    child.on('error', (err) => { exited = true; resolve({ code: -1, error: err.message }); });
    child.on('close', (code) => {
      exited = true;
      const msg = stderr.trim();
      let error = null;
      if (!parser.hasHeader) error = /access|denied|elevat|administrator|privilege/i.test(msg) ? 'PresentMon needs admin rights. Restart the app as administrator.' : (msg || 'PresentMon produced no output');
      resolve({ code, error });
    });
  });
  return { child, done, session, presentmon, get exited() { return exited; } };
}

/**
 * Stop a stream cleanly. A force-closed PresentMon leaves its trace session
 * running in Windows, and leftover sessions make later recordings lose
 * frames. So: ask PresentMon to end its own session first, and only
 * force-close it (then remove the session) if it doesn't go.
 */
async function endStream(handle, waitMs = 5000) {
  if (!handle) return null;
  if (!handle.exited) {
    terminateSession(handle.presentmon, handle.session);
    const r = await Promise.race([handle.done, sleep(waitMs).then(() => null)]);
    if (r) return r;
    try { process.kill(handle.child.pid); } catch { /* already gone */ }
    await run('taskkill.exe', ['/PID', String(handle.child.pid), '/T', '/F'], { timeoutMs: 10000 });
  }
  const r = await Promise.race([handle.done, sleep(2000).then(() => null)]);
  await removeSession(handle.session);
  return r;
}

// These run as separate programs without blocking the app (its window
// froze while they ran).
function terminateSession(presentmon, name) {
  if (!presentmon) return Promise.resolve();
  return run(presentmon, ['--terminate_existing_session', '--session_name', name], { timeoutMs: 10000 });
}

// Remove a trace session directly (works when its PresentMon is gone).
function removeSession(name) {
  return run('logman.exe', ['stop', name, '-ets'], { timeoutMs: 10000 });
}

// Clear every session the app may have left behind (after a crash, or from
// older versions that force-closed PresentMon). Safe when there are none.
function cleanupSessions(presentmon) {
  return Promise.all(SESSIONS.map(async (name) => {
    await terminateSession(presentmon, name);
    await removeSession(name);
  }));
}

module.exports = { stream, hasQpc, csvParser, endStream, cleanupSessions, summarizePresent, describePresent };
