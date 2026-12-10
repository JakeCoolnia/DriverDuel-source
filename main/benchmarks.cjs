'use strict';

// Benchmark adapters. Each one says how to launch a test, which tool it
// needs, and how the app knows when the measured part starts and ends.
//
// kind:
//   'automatic'  runs for a set time from the command line (FurMark)
//   'self-timed' starts from the command line, runs its own fixed sequence,
//                prints start/end markers and quits (Unigine Heaven, Superposition)

const { parseHeavenResult, parseSuperpositionResult } = require('../shared/unigine.cjs');

// --- Settings per benchmark -----------------------------------------------
// Each benchmark lists the settings you can change on the Run test page. The
// first choice is the default (what every earlier test used), so results from
// before these settings existed keep their names. A changed setting gives the
// results their own entry, never compared with other settings.
// short: how it's written in the results name ("" = left out).

const RESOLUTION = {
  key: 'res', label: 'Resolution',
  choices: [
    { value: 'test', label: 'Test setting' },
    { value: '1920x1080', label: '1920 × 1080' },
    { value: '2560x1440', label: '2560 × 1440' },
    { value: '3440x1440', label: '3440 × 1440' },
    { value: '3840x2160', label: '3840 × 2160' },
  ],
};
const onOff = (key, label, on = true) => ({
  key, label,
  choices: on
    ? [{ value: 'on', label: 'On', short: '' }, { value: 'off', label: 'Off', short: `no ${label.toLowerCase()}` }]
    : [{ value: 'off', label: 'Off', short: '' }, { value: 'on', label: 'On', short: label.toLowerCase() }],
});

const FURMARK_OPTIONS = (demo) => [
  RESOLUTION,
  {
    key: 'msaa', label: 'Anti-aliasing (MSAA)',
    choices: [
      { value: 'default', label: 'FurMark default', short: '' },
      { value: '1', label: 'Off', short: 'no AA' },
      { value: '2', label: '2×', short: '2× MSAA' },
      { value: '4', label: '4×', short: '4× MSAA' },
      { value: '8', label: '8×', short: '8× MSAA' },
    ],
  },
  {
    key: 'vram', label: 'Extra video memory load',
    choices: [{ value: '0', label: 'None', short: '' }, ...[2, 4, 6, 8, 10, 12].map((g) => ({ value: String(g), label: `${g} GB`, short: `${g} GB VRAM load` }))],
  },
  ...(demo === 'furmark-gl' ? [onOff('dxt5', 'Compressed textures (DXT5)', false)] : []),
];

const HEAVEN_OPTIONS = [
  RESOLUTION,
  {
    key: 'api', label: 'API',
    choices: [
      { value: 'direct3d11', label: 'DirectX 11', short: '' },
      { value: 'direct3d9', label: 'DirectX 9', short: 'DX9' },
      { value: 'opengl', label: 'OpenGL', short: 'OpenGL' },
    ],
  },
  {
    key: 'quality', label: 'Quality',
    choices: [
      { value: 'ULTRA', label: 'Ultra', short: '' },
      { value: 'HIGH', label: 'High', short: 'High quality' },
      { value: 'MEDIUM', label: 'Medium', short: 'Medium quality' },
      { value: 'LOW', label: 'Low', short: 'Low quality' },
    ],
  },
  {
    key: 'tess', label: 'Tessellation',
    choices: [
      { value: 'EXTREME', label: 'Extreme', short: '' },
      { value: 'NORMAL', label: 'Normal', short: 'Normal tessellation' },
      { value: 'MODERATE', label: 'Moderate', short: 'Moderate tessellation' },
      { value: 'DISABLED', label: 'Off', short: 'no tessellation' },
    ],
  },
  {
    key: 'aa', label: 'Anti-aliasing',
    choices: [
      { value: '3', label: '8×', short: '' },
      { value: '2', label: '4×', short: '4× AA' },
      { value: '1', label: '2×', short: '2× AA' },
      { value: '0', label: 'Off', short: 'no AA' },
    ],
  },
];

const SUPERPOSITION_OPTIONS = [
  RESOLUTION,
  {
    key: 'api', label: 'API',
    choices: [{ value: 'direct3d11', label: 'DirectX 11', short: '' }, { value: 'opengl', label: 'OpenGL', short: 'OpenGL' }],
  },
  {
    key: 'shaders', label: 'Shaders',
    choices: [
      { value: '3', label: 'Extreme', short: '' },
      { value: '2', label: 'High', short: 'High shaders' },
      { value: '1', label: 'Medium', short: 'Medium shaders' },
      { value: '0', label: 'Low', short: 'Low shaders' },
    ],
  },
  {
    key: 'textures', label: 'Textures',
    choices: [
      { value: '2', label: 'High', short: '' },
      { value: '1', label: 'Medium', short: 'Medium textures' },
      { value: '0', label: 'Low', short: 'Low textures' },
    ],
  },
  onOff('dof', 'Depth of field'),
  onOff('mblur', 'Motion blur'),
];

// What Superposition reported against what was asked for. Its labels:
// Render "DirectX"/"OpenGL", Shaders "Extreme", Textures "high", DOF/Motion blur "enabled"/"disabled".
function superpositionMismatch(r, opts) {
  const want = resolveOptions(SUPERPOSITION, opts);
  const name = (key, value) => SUPERPOSITION_OPTIONS.find((o) => o.key === key).choices.find((c) => c.value === value).label;
  const off = [];
  const same = (got, expected) => got == null || String(got).toLowerCase() === String(expected).toLowerCase();
  if (!same(r.render, want.api === 'opengl' ? 'OpenGL' : 'DirectX')) off.push(`API ${r.render} (asked for ${name('api', want.api)})`);
  if (!same(r.shaders, name('shaders', want.shaders))) off.push(`${r.shaders} shaders (asked for ${name('shaders', want.shaders)})`);
  if (!same(r.textures, name('textures', want.textures))) off.push(`${r.textures} textures (asked for ${name('textures', want.textures)})`);
  if (!same(r.dof, want.dof === 'off' ? 'disabled' : 'enabled')) off.push(`depth of field ${r.dof}`);
  if (!same(r.motionBlur, want.mblur === 'off' ? 'disabled' : 'enabled')) off.push(`motion blur ${r.motionBlur}`);
  return off.length ? `Superposition ran with ${off.join(', ')}, so the results may not match the settings in their name.` : null;
}

// Your saved choices for one benchmark, with anything unknown or missing set to the default.
function resolveOptions(bench, saved) {
  const out = {};
  for (const o of bench.options || []) {
    const v = saved && saved[o.key] != null ? String(saved[o.key]) : null;
    out[o.key] = o.choices.some((c) => c.value === v) ? v : o.choices[0].value;
  }
  return out;
}

// Up to this many sets of settings per benchmark; a test runs the benchmark once per set.
const MAX_SETS = 4;

// A benchmark's saved sets of settings (only what differs from the defaults):
// at least one, the defaults if nothing is saved. Older saves held one set, not a list.
function benchSets(bench, s) {
  const v = s && s.benchSettings && s.benchSettings[bench.id];
  if (Array.isArray(v) && v.length) return v.slice(0, MAX_SETS);
  return [v && typeof v === 'object' && !Array.isArray(v) ? v : {}];
}

// Everything one benchmark run needs: resolution, settings, results name and key.
// set: one of benchSets(); the first if not given.
function runPlan(bench, s, set = benchSets(bench, s)[0]) {
  const opts = resolveOptions(bench, set);
  let width = s.width;
  let height = s.height;
  if (opts.res && opts.res !== 'test') [width, height] = opts.res.split('x').map(Number);
  const changed = (bench.options || []).filter((o) => o.key !== 'res' && opts[o.key] !== o.choices[0].value);
  const tag = changed.map((o) => `${o.key}=${opts[o.key]}`).join(',');
  const words = changed.map((o) => o.choices.find((c) => c.value === opts[o.key]).short).filter(Boolean);
  return {
    width, height, opts,
    key: `${bench.id}@${width}x${height}${tag ? `~${tag}` : ''}`,
    label: [`${bench.name} · ${width}×${height}`, ...words].join(' · '),
  };
}

// "DirectX 11 · Ultra · Extreme tessellation · 8× AA": every setting, for the Run test page.
function settingsSummary(bench, opts) {
  return (bench.options || []).filter((o) => o.key !== 'res').map((o) => {
    const c = o.choices.find((x) => x.value === opts[o.key]);
    return o.choices.length === 2 && /^(On|Off)$/.test(c.label) ? `${o.label} ${c.label.toLowerCase()}` : `${o.label}: ${c.label}`;
  }).join(' · ');
}

// Keep only known benchmarks, settings and choices (from the window, so checked).
// Each benchmark gets a list of sets (a new set starts as a copy, so repeats are
// kept here and run once, see testItems); a lone default set isn't saved.
function normalizeBenchSettings(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const b of BENCHMARKS) {
    const v = value[b.id];
    if (!v || typeof v !== 'object') continue;
    const sets = [];
    for (const set of (Array.isArray(v) ? v : [v]).slice(0, MAX_SETS)) {
      if (!set || typeof set !== 'object' || Array.isArray(set)) continue;
      const r = resolveOptions(b, set);
      const kept = Object.fromEntries(Object.entries(r).filter(([k, x]) => x !== b.options.find((o) => o.key === k).choices[0].value));
      sets.push(kept);
    }
    if (sets.length > 1 || (sets.length === 1 && Object.keys(sets[0]).length)) out[b.id] = sets;
  }
  return out;
}

/**
 * What a test runs: one item per benchmark and set of settings.
 * @param {Array<string|object>} picks benchmark ids (every saved set of each) or items from keyToItem
 */
function testItems(picks, s) {
  const items = [];
  for (const p of picks) {
    const bench = getBenchmark(typeof p === 'string' ? p : p && p.id);
    if (!bench) continue;
    const add = (it) => {
      const key = runPlan(bench, it.width ? { ...s, width: it.width, height: it.height } : s, it.set).key;
      if (!items.some((x) => x.key === key)) items.push({ ...it, key });
    };
    if (typeof p === 'string') for (const set of benchSets(bench, s)) add({ id: bench.id, set });
    else add({ id: bench.id, set: p.set || {}, width: p.width, height: p.height });
  }
  // Two sets that come out the same run once.
  return items.map(({ key: _key, ...it }) => it);
}

/**
 * The item that reproduces a results key exactly ("heaven@1920x1080~api=opengl"),
 * or null if the key can't be reproduced (an unknown benchmark or choice).
 */
function keyToItem(key) {
  const [head, tag = ''] = String(key).split('~');
  const [id, size = ''] = head.split('@');
  const bench = getBenchmark(id);
  const [width, height] = size.split('x').map(Number);
  if (!bench || !(width > 0) || !(height > 0)) return null;
  const set = Object.fromEntries(tag ? tag.split(',').map((kv) => kv.split('=')) : []);
  const item = { id, set, width, height };
  return runPlan(bench, { width, height }, set).key === key ? item : null;
}

const FURMARK = [
  { id: 'furmark-gl', name: 'FurMark 2 (OpenGL)', demo: 'furmark-gl' },
  { id: 'furmark-vk', name: 'FurMark 2 (Vulkan)', demo: 'furmark-vk' },
].map((d) => ({
  id: d.id,
  name: d.name,
  tool: 'furmark',
  kind: 'automatic',
  description: 'Fur donut stress scene. Fixed workload, very repeatable.',
  options: FURMARK_OPTIONS(d.demo),
  // FurMark 2 exits with code 1 after a normal timed benchmark.
  okExitCodes: [0, 1],
  // No start signal of its own (its first frame is one) and no loading screen,
  // so steady frames are given less time to appear; it runs headroomS longer
  // than the set length so the whole set length is counted after the start.
  startWaitS: 10,
  headroomS: 12,
  // Seconds a run takes besides its set length and the rest before it (start,
  // first frame, stopping the recording, the Event Log check; measured
  // 2026-12-08), for the time-left estimate.
  etaS: 7,
  // FurMark quits by itself after --max-time seconds.
  buildArgs: ({ width, height, durationS, opts = {} }) => [
    '--demo', d.demo,
    '--benchmark',
    '--width', String(width),
    '--height', String(height),
    '--fullscreen',
    '--vsync', '0',
    '--max-time', String(durationS),
    '--no-score-box',
    ...(opts.msaa && opts.msaa !== 'default' ? ['--msaa', opts.msaa] : []),
    ...(opts.vram && opts.vram !== '0' ? ['--furmark-vram-test-gb', opts.vram] : []),
    ...(opts.dxt5 === 'on' ? ['--furmark-dxt5'] : []),
  ],
}));

// Heaven's launcher builds this same command line. PHORONIX makes it run the
// timed benchmark once and quit, printing its own result.
// engineConfig: Heaven rewrites this file when it quits, so the app passes
// its own copy and Heaven's install folder is never touched.
function heavenArgs({ width, height, engineConfig, opts = {} }, { timed = true } = {}) {
  const o = { api: 'direct3d11', quality: 'ULTRA', tess: 'EXTREME', aa: '3', ...opts };
  return [
    '-data_path', '../',
    '-sound_app', 'null',
    '-engine_config', engineConfig || '../data/heaven_4.0.cfg',
    '-system_script', 'heaven/unigine.cpp',
    '-video_app', o.api,
    '-video_multisample', o.aa, // 0 off, 1 2×, 2 4×, 3 8×
    '-video_fullscreen', '1',
    '-video_mode', '-1',
    '-video_width', String(width),
    '-video_height', String(height),
    '-extern_define', `${timed ? 'PHORONIX,' : ''}RELEASE,QUALITY_${o.quality},TESSELLATION_${o.tess}`,
    '-extern_plugin', 'GPUMonitor',
  ];
}

const HEAVEN = {
  id: 'heaven',
  name: 'Unigine Heaven 4.0',
  tool: 'heaven',
  kind: 'self-timed',
  description: 'Tessellated village fly-through. About 4½ minutes per run.',
  options: HEAVEN_OPTIONS,
  buildArgs: (o) => heavenArgs(o),
  startMarker: /^Phoronix running/m,
  endMarker: /^Phoronix finished/m,
  // Its log line when the scene has loaded: the live view's start signal (the
  // real one, its own run length counted back from its end, comes at exit).
  liveStartLine: /Loading "heaven\/heaven\.world"/,
  // Heaven holds back its text output until it quits, so its markers can't be
  // seen live. It quits right after its run and says how long the run was, so
  // the measured part is that many seconds before its last frame.
  markersAtExit: true,
  ownDurationS(stdout) {
    const r = parseHeavenResult(stdout);
    return r && r.seconds ? r.seconds : null;
  },
  maxRunS: 600,
  // Seconds a whole run takes, the rest before it not included (measured
  // 2026-12-09), for the time-left estimate.
  etaS: 268,
  ownResult(stdout) {
    const r = parseHeavenResult(stdout);
    return r ? { avgFps: r.avgFps, text: `Heaven's own result: ${r.avgFps} FPS average` } : null;
  },
  // Looped (no PHORONIX define, it plays forever) for the stress test.
  stressArgs: (o) => heavenArgs(o, { timed: false }),
  // Seconds of loading at the start of a stress leg; long frames then don't count.
  loadS: 30,
  // Heaven's own log (bin\log.html): says why it couldn't start, e.g. "can't set 2560x1440 fullscreen video mode".
  logFile: 'log.html',
  // Lines in that log that mean it gave up opening the screen: stopped at once
  // instead of after the never-drew limit. 0x087A0001 is Windows saying the
  // screen is covered or still switching (seen 2026-12-09, relaunched 1 s
  // after the warm-up closed), which is worth one more try after a pause.
  startFail: /can't set .*video mode|CreateSwapChain\(\): failed/i,
  screenBusy: /0x087A0001|can't set .*fullscreen/i,
  // Full screen: the monitor switches modes when it closes, so the next launch
  // waits at least this long after the last one closed.
  relaunchS: 15,
  fullScreen: true,
};

// The free edition can't use superposition_cli.exe (Pro only), but
// superposition.exe takes the same options its launcher passes.
const SUPERPOSITION = {
  id: 'superposition',
  name: 'Unigine Superposition',
  tool: 'superposition',
  kind: 'self-timed',
  description: 'Heavy shader lab scene. About 3 minutes per run.',
  options: SUPERPOSITION_OPTIONS,
  buildArgs: ({ width, height, opts = {} }) => [
    '-preset', '0',
    '-video_app', opts.api || 'direct3d11',
    '-shaders_quality', opts.shaders || '3',
    '-textures_quality', opts.textures || '2',
    '-dof', opts.dof === 'off' ? '0' : '1',
    '-motion_blur', opts.mblur === 'off' ? '0' : '1',
    '-video_vsync', '0',
    '-video_mode', '-1',
    '-console_command', 'world_load superposition/superposition && render_manager_create_textures 1',
    '-project_name', 'Superposition',
    '-video_fullscreen', '1',
    '-video_width', String(width),
    '-video_height', String(height),
    '-extern_plugin', 'GPUMonitor',
    '-mode', '2',
    '-sound', '0',
    '-tooltips', '1',
  ],
  startMarker: /^Benchmark running/m,
  endMarker: /^Benchmark stopped/m,
  maxRunS: 480,
  etaS: 188, // as Heaven's (measured 2026-12-08)
  relaunchS: 15, // full screen, as Heaven
  fullScreen: true,
  ownResult(stdout) {
    const r = parseSuperpositionResult(stdout);
    if (!r) return null;
    return { avgFps: r.avgFps, raw: r, text: `Superposition's own result: ${r.avgFps.toFixed(1)} FPS average${r.shaders ? ` (${r.shaders} shaders)` : ''}` };
  },
  // Superposition says which settings it ran with: a setting that didn't take is a warning.
  settingsCheck: (r, opts = {}) => superpositionMismatch(r, opts),
};

const BENCHMARKS = [...FURMARK, HEAVEN, SUPERPOSITION];

// Results from different resolutions are never compared with each other.
function benchKey(bench, width, height) {
  return `${bench.id}@${width}x${height}`;
}

function benchLabel(bench, width, height) {
  return `${bench.name} · ${width}×${height}`;
}

function getBenchmark(id) {
  return BENCHMARKS.find((b) => b.id === id) || null;
}

// Seconds one launch takes (rest before it included), as the whole test's
// time-left estimate starts out (runner planEta, shared/eta.cjs).
function stepSeconds(bench, s, lengthS) {
  const restS = Math.max(s.cooldownS ?? 5, bench.relaunchS || 0);
  return (bench.kind === 'automatic' ? lengthS + (bench.headroomS || 0) : 0) + restS + (bench.etaS || 0);
}

// Rough minutes for one benchmark's counted runs (the fewest), for the time estimate.
function estimateMinutes(bench, s) {
  return ((s.minRuns || 3) * stepSeconds(bench, s, s.runDurationS)) / 60;
}

// The test's one warm-up, when this benchmark runs first.
function warmupMinutes(bench, s) {
  return s.warmupDurationS !== 0 ? stepSeconds(bench, s, s.warmupDurationS) / 60 : 0;
}

module.exports = { BENCHMARKS, getBenchmark, benchKey, benchLabel, estimateMinutes, warmupMinutes, stepSeconds, HEAVEN, SUPERPOSITION, superpositionMismatch, runPlan, resolveOptions, settingsSummary, normalizeBenchSettings, benchSets, testItems, keyToItem, MAX_SETS };
