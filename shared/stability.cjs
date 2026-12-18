'use strict';

// What counts as a stability failure.
//
//  FAIL  driver reset (Display 4101), nvlddmkm error, GPU hang reported by
//        Windows (LiveKernelEvent 141 / 117), blue screen, unexpected
//        restart, fatal hardware (WHEA) error, the test program crashing or
//        closing early, a hang (no new frames for 10+ seconds)
//  WARN  corrected hardware (WHEA) errors, nvlddmkm warnings, a single frame
//        longer than 500 ms
//  INFO  (shown, never counted) hardware errors from any device that isn't
//        on the graphics card's PCIe path, e.g. a SATA controller on the
//        chipset
//  not counted: heat or power throttling (recorded, not the driver's fault)
//
// Hardware errors only count against a driver when they come from the card
// itself, its other functions (HDMI audio) or the PCIe ports between it and
// the CPU. If that path couldn't be found, every hardware error counts.

const HANG_SECONDS = 10;
const HITCH_MS = 500;

const KIND_LABELS = {
  tdr: 'Driver stopped responding and recovered',
  nvlddmkm: 'NVIDIA driver error',
  'nvlddmkm-warn': 'NVIDIA driver warning',
  'gpu-hang': 'GPU hang reported by Windows',
  bugcheck: 'Blue screen',
  'unexpected-restart': 'PC restarted or shut down unexpectedly',
  'whea-fatal': 'Hardware error (uncorrected)',
  'whea-corrected': 'Hardware error (corrected)',
  'whea-other': 'Hardware error on another device (not counted)',
  'app-crash': 'Test program crashed',
  'exit-early': 'Test program closed early',
  hang: 'Hang: no new frames',
  hitch: 'Long frame (over 500 ms)',
};

// Device named in a WHEA event message, e.g.
//   Primary Bus:Device:Function: 0x0:0x1C:0x1
//   Primary Device Name:PCI\VEN_8086&DEV_7AB9&SUBSYS_86941043&REV_11
function wheaDevice(message) {
  const msg = String(message || '');
  const name = msg.match(/Primary Device Name:\s*(PCI\\\S+)/i);
  const bdf = msg.match(/Primary Bus:Device:Function:\s*0x([0-9a-f]+):0x([0-9a-f]+):0x([0-9a-f]+)/i);
  if (!name && !bdf) return null;
  return {
    hardwareId: name ? name[1].toUpperCase() : null,
    bus: bdf ? parseInt(bdf[1], 16) : null,
    device: bdf ? parseInt(bdf[2], 16) : null,
    function: bdf ? parseInt(bdf[3], 16) : null,
  };
}

// Is this device on the graphics card's PCIe path?
function onGpuPath(dev, gpuPath) {
  if (!dev) return false;
  return gpuPath.some((p) => {
    const sameId = dev.hardwareId && p.hardwareId ? dev.hardwareId === p.hardwareId : true;
    const haveBdf = dev.bus !== null && p.bus !== null;
    const sameBdf = haveBdf ? dev.bus === p.bus && dev.device === p.device && dev.function === p.function : true;
    return sameId && sameBdf && (dev.hardwareId || haveBdf);
  });
}

// Level: 1 critical, 2 error, 3 warning, 4 information.
// gpuPath: from gpupath.cjs. Empty or missing = unknown, every hardware error counts.
function classifyEvent(e, exeNames = [], gpuPath = null) {
  const p = e.provider;
  const id = Number(e.id);
  const level = Number(e.level);
  const msg = String(e.message || '');
  if (p === 'Display' && id === 4101) return { kind: 'tdr', severity: 'fail' };
  if (/^nvlddmkm$/i.test(p)) {
    if (level === 1 || level === 2) return { kind: 'nvlddmkm', severity: 'fail' };
    if (level === 3) return { kind: 'nvlddmkm-warn', severity: 'warn' };
    return null;
  }
  if (p === 'Microsoft-Windows-WER-SystemErrorReporting' && id === 1001) return { kind: 'bugcheck', severity: 'fail' };
  if (p === 'Microsoft-Windows-Kernel-Power' && id === 41) return { kind: 'unexpected-restart', severity: 'fail' };
  if (p === 'EventLog' && id === 6008) return { kind: 'unexpected-restart', severity: 'fail' };
  if (p === 'Microsoft-Windows-WHEA-Logger') {
    if (level > 3) return null;
    if (gpuPath && gpuPath.length > 0 && !onGpuPath(wheaDevice(msg), gpuPath)) {
      // An uncorrected error elsewhere still crashes the PC, which fails the
      // test through the blue screen / restart events.
      return { kind: 'whea-other', severity: 'info' };
    }
    if (level === 1 || level === 2) return { kind: 'whea-fatal', severity: 'fail' };
    if (level === 3) return { kind: 'whea-corrected', severity: 'warn' };
    return null;
  }
  // Windows Error Reporting's LiveKernelEvent entries are NOT used: Windows
  // re-logs old reports hundreds of times a day, so their time says nothing
  // about when a hang happened. GPU hangs come from new WATCHDOG dump files
  // instead (eventlog.cjs).
  if (p === 'Application Error' && id === 1000) {
    const lower = msg.toLowerCase();
    if (exeNames.some((n) => lower.includes(n.toLowerCase()))) return { kind: 'app-crash', severity: 'fail' };
  }
  return null;
}

function classifyEvents(events, exeNames, gpuPath = null) {
  const out = [];
  const seen = new Set();
  for (const e of events) {
    const c = classifyEvent(e, exeNames, gpuPath);
    if (!c) continue;
    // Windows often logs the same problem twice in the same second.
    const key = `${c.kind}|${e.id}|${Math.floor(e.at / 1000)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // nvlddmkm messages end in dozens of raw numbers; keep the readable part.
    let message = String(e.message || '').replace(/[‎‏‪-‮]/g, '').split(/\r?\n/)[0].replace(/(?<!:)(\s+\d+){6,}.*$/, '').slice(0, 300);
    if (p0(e) === 'Microsoft-Windows-WHEA-Logger') {
      const dev = wheaDevice(e.message);
      if (dev) message += ` (${dev.hardwareId ? dev.hardwareId.replace(/&SUBSYS.*$/, '') : 'device'}${dev.bus !== null ? ` at ${dev.bus}:${dev.device.toString(16).toUpperCase()}.${dev.function}` : ''})`;
    }
    out.push({ ...c, at: e.at, source: e.provider, eventId: Number(e.id), message });
  }
  return out;
}

const p0 = (e) => e.provider;

// Result of one stress leg from its events. Info events never count.
function legResult(events, { cancelled = false, error = null } = {}) {
  if (events.some((e) => e.severity === 'fail')) return 'fail';
  if (cancelled) return 'cancelled';
  if (error) return 'error';
  if (events.some((e) => e.severity === 'warn')) return 'warn';
  return 'pass';
}

/**
 * Stability status of each driver.
 *  fail      any failure event, from a stress test or during a benchmark
 *  warn      finished a stress test, only warnings
 *  pass      finished a stress test with nothing logged
 *  untested  no finished stress test (cancelled / interrupted ones don't count)
 * @param {Array} legs   stability legs { driverVersion, result }
 * @param {Array} events stability events { driverVersion, severity }
 */
function driverStability(legs, events) {
  const out = new Map();
  const versions = new Set([...legs.map((l) => l.driverVersion), ...events.map((e) => e.driverVersion)]);
  for (const v of versions) {
    const ev = events.filter((e) => e.driverVersion === v);
    const done = legs.filter((l) => l.driverVersion === v && ['pass', 'warn', 'fail'].includes(l.result));
    if (ev.some((e) => e.severity === 'fail') || done.some((l) => l.result === 'fail')) out.set(v, 'fail');
    else if (done.length === 0) out.set(v, 'untested');
    else if (ev.some((e) => e.severity === 'warn') || done.some((l) => l.result === 'warn')) out.set(v, 'warn');
    else out.set(v, 'pass');
  }
  return out;
}

// Stress presets: minutes per leg. Two legs: FurMark OpenGL then Vulkan
// (plus looped Heaven when that option is on).
const PRESETS = {
  quick: { label: 'Quick', legMinutes: 10 },
  standard: { label: 'Standard', legMinutes: 30 },
  long: { label: 'Long', legMinutes: 60 },
};

// --- Stress FPS per second -------------------------------------------------------
//
// Legs tested before 2026-12-08 counted frames by when PresentMon reported
// them. It reports in bursts (spread over several seconds) and now and then
// loses a second's worth, so their per-second counts jump between 0 and twice
// the real rate, and no single second can be trusted. They're shown as
// 15-second averages: a real hang (10 s or more without frames) still shows
// as a deep dip.
// If no frame in the leg took over 500 ms, a second with no frames at all
// can't be real (it would need a 1-second frame). Most of those have their
// frames in a doubled second nearby; where the seconds around one are short
// of frames instead, the recording lost them, and it's filled in with the
// usual count first. Newer legs count frames by their own timing.

function smoothSeries(series, { width = 15, noLongFrames = false } = {}) {
  const v = (series || []).map((x) => (Number.isFinite(x) ? x : 0));
  const half = Math.floor(width / 2);
  if (noLongFrames) {
    const pos = v.filter((x) => x > 0).sort((a, b) => a - b);
    const m = pos.length ? pos[pos.length >> 1] : 0;
    for (let i = 0; i < v.length; i++) {
      if (v[i] > 0 || !m) continue;
      const from = Math.max(0, i - half);
      const to = Math.min(v.length, i + half + 1);
      let sum = 0;
      let doubled = false;
      for (let k = from; k < to; k++) { sum += v[k]; if (v[k] > m * 1.5) doubled = true; }
      if (!doubled && sum < (to - from - 0.8) * m) v[i] = m;
    }
  }
  return v.map((_, i) => {
    const from = Math.max(0, i - half);
    const to = Math.min(v.length, i + half + 1);
    let sum = 0;
    for (let k = from; k < to; k++) sum += v[k];
    return Math.round(sum / (to - from));
  });
}

/**
 * Lowest FPS in any whole second, skipping the first skipS seconds (loading),
 * the first settleS seconds after the first frame (clocks ramping, and a
 * partial first second) and the last, partial second. Seconds without a
 * recording (null) are left out. null if there's nothing to go on.
 *
 * settleS counts from the first frame: FurMark draws nothing while it fills
 * video memory (about 15 s with a 12 GB load), and its half-filled first
 * second showed as the leg's lowest (16 FPS against a real 35).
 */
function worstSecond(series, skipS = 5, settleS = 0) {
  const s = series || [];
  const first = s.findIndex(Number.isFinite);
  if (first < 0) return null;
  const v = s.slice(Math.max(skipS, first + settleS), -1).filter(Number.isFinite);
  return v.length ? Math.min(...v) : null;
}

module.exports = { classifyEvent, classifyEvents, wheaDevice, onGpuPath, legResult, driverStability, smoothSeries, worstSecond, PRESETS, KIND_LABELS, HANG_SECONDS, HITCH_MS };
