'use strict';

// Demo results for tests and screenshots: node test/tools/seed.cjs <dataDir> [options]
//   --drivers N   how many drivers (default 4)
//   --runs N      counted runs per benchmark (default 3)
//   --frames N    frames per run (default 12000)
//   --no-drift    don't add a second, drifted test of the baseline
// Dates are fixed (November–December 2026) so screenshots stay the same.

const fs = require('node:fs');
const path = require('node:path');
const { ResultsDb } = require('../../main/db.cjs');
const { computeMetrics } = require('../../shared/metrics.cjs');
const { analyzeRun } = require('../../shared/smoothness.cjs');

const DAY = 86400000;
const START = Date.UTC(2026, 10, 18, 9, 0, 0);

const BENCHES = [
  { key: 'furmark-gl@2560x1440', name: 'FurMark 2 (OpenGL) · 2560×1440', fps: 323 },
  { key: 'furmark-vk@2560x1440', name: 'FurMark 2 (Vulkan) · 2560×1440', fps: 331 },
  { key: 'heaven@2560x1440', name: 'Unigine Heaven 4.0 · 2560×1440', fps: 241 },
  { key: 'superposition@2560x1440', name: 'Unigine Superposition · 2560×1440', fps: 94.6 },
];
const BASE_VERSIONS = ['610.47', '614.09', '617.14', '621.24'];
// Per driver: average FPS factor, 1% low factor, stutter rate.
const PROFILES = [[1, 1, 1], [1.012, 1.035, 0.7], [0.995, 0.97, 1.6], [1.006, 1.01, 0.9]];

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

function frames(n, fps, lowFactor, stutter, seed) {
  const r = rng(seed);
  const base = 1000 / fps;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let ft = base * (0.9 + r() * 0.2);
    // Slow frames (about 2%) set the 1% low; rare stutters the 0.1% low.
    if (r() < 0.02) ft = base * (1.3 + r() * 0.3) / lowFactor;
    if (r() < 0.003 * stutter) ft = base * (2 + r() * 0.8) / lowFactor;
    out[i] = ft;
  }
  return out;
}

// whatsNewSeen: the version whose notes were last shown (null: the What's new card shows).
const APP_VERSION = require('../../package.json').version;
function seed(dataDir, { drivers = 4, runs = 3, frameCount = 12000, drift = true, whatsNewSeen = APP_VERSION, smooth = true } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'results.db');
  for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
  const db = new ResultsDb(file);
  const versions = Array.from({ length: drivers }, (_, i) => BASE_VERSIONS[i] || `${622 + i}.${String(10 + i).padStart(2, '0')}`);
  let seedN = 1;
  const addSession = (version, at, osBuild, factor = 1) => {
    const id = db.startSession(version, 'NVIDIA GeForce RTX 5080', osBuild);
    db.db.prepare('UPDATE sessions SET started_at = ?, ended_at = ?, status = ? WHERE id = ?').run(at, at + 3600000, 'done', id);
    const vi = versions.indexOf(version);
    const [avgF, lowF, stutter] = PROFILES[vi % PROFILES.length];
    let t = at;
    for (const b of BENCHES) {
      for (let k = 0; k <= runs; k++) {
        const isWarmup = k === 0;
        const ft = frames(isWarmup ? 2000 : frameCount, b.fps * avgF * (1 + ((vi * 7 + k) % 5 - 2) * 0.002), lowF * factor, stutter / factor, seedN++);
        const m = computeMetrics(ft);
        delete m.medianFrameMs;
        // Saved like a 1.0.8 run (smooth: false saves it like an older run, whose
        // smoothness the app works out in the background).
        if (smooth && !isWarmup) {
          const a = analyzeRun(ft);
          Object.assign(m, { steadyPct: a.steadyPct, slowFrames: a.slow, smoothGpu: false });
        }
        db.insertRun({
          sessionId: id, driverVersion: version, benchKey: b.key, benchName: b.name, runIndex: k, isWarmup, valid: true,
          startedAt: t, source: 'presentmon', exitCode: 0, ...m, frameTimes: isWarmup ? null : ft,
          gpuClockAvg: 2790 + vi * 5, gpuClockMin: 2700, tempMax: 66 + k, powerAvg: 338 + vi, utilAvg: 99, throttle: 'Power limit',
          toolResult: b.key.startsWith('heaven') ? `Heaven's own result: ${(m.avgFps * 0.996).toFixed(1)} FPS average` : null,
        });
        t += 70000;
      }
    }
    return id;
  };

  versions.forEach((v, i) => {
    const at = START + i * 4 * DAY;
    const sid = addSession(v, at, i < 2 ? '26300.7000' : '26300.7171');
    // Stability: pass on most, a failed stress test on the third driver.
    const legs = [['furmark-gl@2560x1440', 'FurMark 2 (OpenGL) · 2560×1440'], ['furmark-vk@2560x1440', 'FurMark 2 (Vulkan) · 2560×1440']];
    legs.forEach(([key, name], li) => {
      const startedAt = at + 2 * 3600000 + li * 610000;
      const legId = db.startStabilityLeg({ sessionId: sid, driverVersion: v, benchKey: key, benchName: name, preset: 'quick', plannedS: 600, startedAt });
      const fail = i === 2 && li === 1;
      const r = rng(i * 10 + li);
      const series = Array.from({ length: fail ? 412 : 600 }, (_, s) => Math.round(320 + r() * 12 - (s < 5 ? 200 : 0)));
      db.endStabilityLeg(legId, {
        endedAt: startedAt + series.length * 1000, ranS: series.length, result: fail ? 'fail' : 'pass', note: null,
        frames: series.reduce((a, b) => a + b, 0), hitches: fail ? 2 : 0, hangs: 0, avgFps: 322, minSecondFps: 318,
        tempMax: 71, clockAvg: 2780, powerAvg: 342, throttle: 'Power limit', fpsSeries: series, seriesExact: true,
      });
      if (fail) {
        db.insertStabilityEvents([{ sessionId: sid, driverVersion: v, legId, at: startedAt + 412000, kind: 'tdr', severity: 'fail', source: 'Display', eventId: 4101, message: 'Display driver nvlddmkm stopped responding and has successfully recovered.' }]);
      }
    });
  });
  if (whatsNewSeen) db.setSetting('whatsNewSeen', whatsNewSeen);
  if (drift) {
    // The baseline tested again later, on a newer Windows build: its lows dropped.
    addSession(versions[0], START + (drivers * 4 + 2) * DAY, '26300.7171', 0.93);
  }
  db.close();
  return { file, versions };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? Number(args[i + 1]) : d; };
  if (!args[0] || args[0].startsWith('--')) {
    console.error('Usage: node test/tools/seed.cjs <dataDir> [--drivers N] [--runs N] [--frames N] [--no-drift]');
    process.exit(2);
  }
  const t = Date.now();
  const r = seed(args[0], { drivers: opt('--drivers', 4), runs: opt('--runs', 3), frameCount: opt('--frames', 12000), drift: !args.includes('--no-drift') });
  console.log(`Seeded ${r.versions.length} drivers into ${r.file} in ${Date.now() - t} ms`);
}

module.exports = { seed, BENCHES };
