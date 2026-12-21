'use strict';

const { spawn } = require('node:child_process');
const { lowerPriority } = require('./proc.cjs');
const steady = require('./clock.cjs');

// NVML clock event (throttle) reasons. GPU idle is ignored.
const REASONS = {
  0x2: 'App clock limit',
  0x4: 'Power limit',
  0x8: 'Hardware slowdown',
  0x10: 'Sync boost',
  0x20: 'Thermal limit (software)',
  0x40: 'Thermal limit (hardware)',
  0x80: 'Power brake',
  0x100: 'Display clock',
};

function decodeReasons(mask) {
  const out = [];
  for (const [bit, name] of Object.entries(REASONS)) if (mask & Number(bit)) out.push(name);
  return out;
}

function num(s) {
  const v = Number(String(s).trim());
  return Number.isFinite(v) ? v : NaN;
}

// Samples GPU clock, temperature, power, load and throttle reasons every
// 500 ms while a benchmark runs.
function startSampler() {
  const samples = [];
  let buf = '';
  const child = spawn('nvidia-smi.exe', [
    '--query-gpu=clocks.gr,temperature.gpu,power.draw,utilization.gpu,clocks_event_reasons.active,memory.used,memory.total',
    '--format=csv,noheader,nounits', '-lms', '500',
  ], { windowsHide: true });
  lowerPriority(child.pid);
  child.on('error', () => { /* telemetry is optional */ });
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      const [clock, temp, power, util, reasons, memUsed, memTotal] = line.split(',');
      if (clock === undefined) continue;
      samples.push({ at: steady.now(), clock: num(clock), temp: num(temp), power: num(power), util: num(util), reasons: parseInt(String(reasons).trim(), 16) || 0, memUsed: num(memUsed), memTotal: num(memTotal) });
    }
  });

  return {
    latest() {
      return samples.length ? samples[samples.length - 1] : null;
    },
    // Video memory in use (MiB) at a moment, from the nearest sample within 1 s: { used, total } or null.
    vramAt(at) {
      let best = null;
      for (const s of samples) if (Number.isFinite(s.memUsed) && s.memTotal > 0 && Math.abs(s.at - at) <= 1000 && (!best || Math.abs(s.at - at) < Math.abs(best.at - at))) best = s;
      return best ? { used: best.memUsed, total: best.memTotal } : null;
    },
    // Average GPU load between two moments (null if no samples).
    loadBetween(from, to) {
      const v = samples.filter((x) => x.at >= from && x.at <= to && Number.isFinite(x.util)).map((x) => x.util);
      return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null;
    },
    // The GPU clock through a part of the run, for the smoothness check:
    // [{ atS (seconds from `from`), clock, reasons }], busy samples only.
    clockSeries(from, to) {
      return samples.filter((s) => s.at >= from && s.at <= to && s.util >= 50 && Number.isFinite(s.clock))
        .map((s) => ({ atS: (s.at - from) / 1000, clock: s.clock, reasons: decodeReasons(s.reasons).join(', ') || null }));
    },
    // Summary of the samples between `from` and `to` (default: all of them).
    stop({ from = 0, to = Infinity } = {}) {
      child.kill();
      const inWindow = samples.filter((s) => s.at >= from && s.at <= to);
      const pool = inWindow.length > 0 ? inWindow : samples;
      // Only samples where the GPU was busy describe the benchmark.
      const busy = pool.filter((s) => s.util >= 50);
      const use = busy.length > 0 ? busy : pool;
      if (use.length === 0) return null;
      const avg = (k) => {
        const v = use.map((s) => s[k]).filter(Number.isFinite);
        return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
      };
      const reasonSet = new Set();
      for (const s of use) for (const r of decodeReasons(s.reasons)) reasonSet.add(r);
      return {
        gpuClockAvg: avg('clock'),
        gpuClockMin: Math.min(...use.map((s) => s.clock).filter(Number.isFinite)),
        tempMax: Math.max(...pool.map((s) => s.temp).filter(Number.isFinite)),
        powerAvg: avg('power'),
        utilAvg: avg('util'),
        throttle: [...reasonSet].join(', ') || null,
        samples: use.length,
      };
    },
  };
}

module.exports = { startSampler, decodeReasons };
