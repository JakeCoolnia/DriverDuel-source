'use strict';

const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

// Run a program and collect its output. Never uses a shell.
function run(file, args, { timeoutMs = 60000, cwd, env } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawn(file, args, { cwd, env, windowsHide: true });
    const timer = setTimeout(() => {
      if (!done) child.kill();
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err.message), error: err });
    });
    child.on('close', (code) => {
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// Windows PowerShell 5.1. When the app is started from a PowerShell 7
// terminal, PSModulePath points at PowerShell 7 modules and 5.1 can't load
// its own (Get-AuthenticodeSignature fails). Let 5.1 rebuild the default.
function powershell(script, opts = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  // UTF-8 output, so non-English file names and event text survive.
  const utf8 = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ';
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', utf8 + script], { ...opts, env });
}

// Quote a value for use inside a single-quoted PowerShell string.
function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function isElevated() {
  // Each only succeeds with admin rights. "net session" also needs Windows'
  // Server service, which some people turn off; "fltmc" doesn't.
  return [['net.exe', ['session']], ['fltmc.exe', []]]
    .some(([exe, args]) => spawnSync(exe, args, { windowsHide: true, stdio: 'ignore' }).status === 0);
}

// Force-close a program and everything it started. Doesn't wait (the window
// froze for a moment per program while taskkill ran); resolves when it's done.
function killTree(pid) {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    const c = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    c.on('error', () => resolve());
    c.on('close', () => resolve());
  });
}

// The app's own helpers (telemetry, the window/GPU watcher) run below normal
// priority, so a benchmark always gets the CPU first. Not PresentMon: if it
// falls behind, frames go missing.
function lowerPriority(pid) {
  try { os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* gone, or not allowed */ }
}

// Process Lasso's ProBalance can lower the priority of a program it decides
// is hogging the CPU, and a benchmark can look like one.
async function processLassoRunning() {
  const r = await run('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeoutMs: 15000 });
  return /^"(ProcessGovernor|ProcessLasso)\.exe"/im.test(r.stdout || '');
}

module.exports = { run, powershell, psQuote, isElevated, killTree, lowerPriority, processLassoRunning };
