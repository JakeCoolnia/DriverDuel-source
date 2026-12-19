'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { powershell } = require('./proc.cjs');
const { classifyEvents } = require('../shared/stability.cjs');
const { classifyActivity } = require('../shared/stutters.cjs');

const SYSTEM_PROVIDERS = ['Display', 'nvlddmkm', 'Microsoft-Windows-WHEA-Logger', 'Microsoft-Windows-WER-SystemErrorReporting', 'Microsoft-Windows-Kernel-Power', 'EventLog'];
const APP_PROVIDERS = ['Application Error'];
const WATCHDOG_DIR = path.join(process.env.SystemRoot || 'C:\\Windows', 'LiveKernelReports', 'WATCHDOG');

// Windows writes a WATCHDOG dump when the GPU hangs (live kernel events
// 141 / 117). Needs admin rights to read; without them, returns [].
function watchdogDumps(fromMs, toMs) {
  let names = [];
  try { names = fs.readdirSync(WATCHDOG_DIR); } catch { return []; }
  const out = [];
  for (const n of names) {
    try {
      const st = fs.statSync(path.join(WATCHDOG_DIR, n));
      const at = st.birthtimeMs || st.mtimeMs;
      if (st.isFile() && at >= fromMs && at <= toMs) {
        out.push({ kind: 'gpu-hang', severity: 'fail', at, source: 'LiveKernelReports', eventId: 0, message: `GPU hang dump written: ${n}` });
      }
    } catch { /* ignore */ }
  }
  return out;
}

/**
 * Read raw Windows events between two times (ms since epoch).
 * Returns [{ at, provider, id, level, message }].
 */
async function readEvents(fromMs, toMs) {
  const list = (a) => a.map((p) => `'${p}'`).join(',');
  const script = `
$from = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(fromMs)}).LocalDateTime
$to = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.ceil(toMs)}).LocalDateTime
$sys = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; StartTime = $from; EndTime = $to } -ErrorAction SilentlyContinue | Where-Object { $_.ProviderName -in @(${list(SYSTEM_PROVIDERS)}) })
$app = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $from; EndTime = $to } -ErrorAction SilentlyContinue | Where-Object { $_.ProviderName -in @(${list(APP_PROVIDERS)}) })
$r = foreach ($e in ($sys + $app)) {
  $m = $null; try { $m = $e.FormatDescription() } catch { }
  if (-not $m) { $m = (@($e.Properties | Select-Object -First 3 | ForEach-Object { [string]$_.Value }) -join ' ').Trim() }
  if (-not $m) { $m = '' }
  [pscustomobject]@{ at = ([DateTimeOffset]$e.TimeCreated).ToUnixTimeMilliseconds(); provider = $e.ProviderName; id = $e.Id; level = [int]$e.Level; message = $m.Substring(0, [Math]::Min(1200, $m.Length)) }
}
ConvertTo-Json -InputObject @($r) -Compress -Depth 3`;
  const res = await powershell(script, { timeoutMs: 120000 });
  if (res.code !== 0) throw new Error(`Could not read the Event Log: ${res.stderr.trim().split(/\r?\n/)[0]}`);
  const text = res.stdout.trim();
  return text ? JSON.parse(text) : [];
}

// Classified stability events between two times.
// gpuPath: the card's PCIe path (gpupath.cjs); hardware errors elsewhere are info only.
async function stabilityEvents(fromMs, toMs, exeNames, gpuPath = null) {
  const events = classifyEvents(await readEvents(fromMs, toMs), exeNames, gpuPath);
  return [...events, ...watchdogDumps(fromMs, toMs)].sort((a, b) => a.at - b.at);
}

/**
 * Windows Update and Microsoft Defender scan entries between two times, for the
 * Stutters list (shared/stutters.cjs): [{ at, kind, text }]. Never fails: an
 * unreadable log gives [].
 */
async function activityEvents(fromMs, toMs) {
  const script = `
$from = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(fromMs)}).LocalDateTime
$to = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.ceil(toMs)}).LocalDateTime
$wu = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-WindowsUpdateClient'; StartTime = $from; EndTime = $to } -ErrorAction SilentlyContinue)
$df = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-Windows Defender/Operational'; Id = 1000,1001,1002; StartTime = $from; EndTime = $to } -ErrorAction SilentlyContinue)
$r = foreach ($e in ($wu + $df)) { [pscustomobject]@{ at = ([DateTimeOffset]$e.TimeCreated).ToUnixTimeMilliseconds(); provider = $e.ProviderName; id = $e.Id } }
ConvertTo-Json -InputObject @($r) -Compress -Depth 2`;
  try {
    const res = await powershell(script, { timeoutMs: 60000 });
    const text = res.code === 0 ? res.stdout.trim() : '';
    return classifyActivity(text ? JSON.parse(text) : []);
  } catch {
    return [];
  }
}

module.exports = { readEvents, stabilityEvents, watchdogDumps, activityEvents };
