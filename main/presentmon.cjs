'use strict';

const { spawn } = require('node:child_process');
const { run } = require('./proc.cjs');

const SESSION = 'DriverDuel';
// Every trace session name the app uses, and the ones it used as GPU Driver
// Tester, so a session left over from an older version is still cleaned up.
const SESSIONS = [SESSION, `${SESSION}Stress`, `${SESSION}Run`, 'GpuDriverTester', 'GpuDriverTesterStress', 'GpuDriverTesterRun'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Stream frames live. Used for every run: it gives the live FPS view, lets a
 * run start and stop on the benchmark's own markers, and catches hangs as
 * they happen. Calls onFrame(frameTimeMs, swapChain, how, shownAtMs) per
 * frame, where `how` is presentKey() of the frame (how it reached the screen)
 * and shownAtMs when it was shown, in ms since the recording started
 * (PresentMon's TimeInSeconds; null without that column). PresentMon hands
 * frames over in batches: newestMs is the newest shownAtMs of the batch the
 * frame came in (see frameClock). Needs admin rights (ETW tracing).
 *
 * Follows one process by pid and ends by itself when that process exits.
 */
// How each frame reached the screen, as PresentMon reports it. Joined with
// '|' into one key per frame: PresentMode|Runtime|SyncInterval|AllowsTearing.
const HOW_COLUMNS = ['presentmode', 'runtime', 'syncinterval', 'allowstearing'];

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

function stream({ presentmon, pid, onFrame, onSpawn, session = `${SESSION}Stress` }) {
  const child = spawn(presentmon, [
    '--process_id', String(pid),
    '--terminate_on_proc_exit',
    '--output_stdout',
    '--v1_metrics',
    '--no_console_stats',
    '--stop_existing_session',
    '--session_name', session,
  ], { windowsHide: true });
  if (onSpawn) onSpawn(child);
  let buf = '';
  let col = -1;
  let scCol = -1;
  let timeCol = -1;
  let howCols = null;
  let lastHow = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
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
        timeCol = cells.findIndex((h) => /^timeinseconds$/i.test(h.trim()));
        howCols = HOW_COLUMNS.map((name) => cells.findIndex((h) => h.trim().toLowerCase() === name));
        continue;
      }
      const v = Number(cells[col]);
      if (!(Number.isFinite(v) && v > 0)) continue;
      let how = howCols.map((i) => (i >= 0 ? (cells[i] || '').trim() : '')).join('|');
      if (how === lastHow) how = lastHow; // one string for a whole run of the same mode
      else lastHow = how;
      const shownS = timeCol >= 0 ? Number(cells[timeCol]) : NaN;
      batch.push([v, scCol >= 0 ? cells[scCol] : '', how === '|||' ? '' : how, Number.isFinite(shownS) ? shownS * 1000 : null]);
    }
    let newest = null;
    for (const f of batch) if (f[3] !== null && !(f[3] <= newest)) newest = f[3];
    for (const f of batch) onFrame(f[0], f[1], f[2], f[3], newest);
  });
  child.stderr.on('data', (d) => { stderr += d; });
  let exited = false;
  const done = new Promise((resolve) => {
    child.on('error', (err) => { exited = true; resolve({ code: -1, error: err.message }); });
    child.on('close', (code) => {
      exited = true;
      const msg = stderr.trim();
      let error = null;
      if (col < 0) error = /access|denied|elevat|administrator|privilege/i.test(msg) ? 'PresentMon needs admin rights. Restart the app as administrator.' : (msg || 'PresentMon produced no output');
      resolve({ code, error, lostEvents: /events were lost/i.test(msg) });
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

module.exports = { stream, endStream, cleanupSessions, summarizePresent, describePresent, SESSIONS };
