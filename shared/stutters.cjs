'use strict';

// The Stutters list under the frame-time graph (1.0.9; decided with the user
// on 2026-12-20, see PLAN-1.0.9.md): every stutter of one driver on one
// benchmark, with when it happened, its likely cause, the clue behind it and,
// only where there's a simple fix, a tip. DriverDuel only suggests: it never
// changes a setting.
//
// Built on shared/smoothness.cjs: its labels (and the Stutters / min numbers)
// stay as they are. This adds what else happened on the PC at that moment,
// saved with each run (runClues), and the other driver's runs:
//   driver    a spot that's slow in this driver's runs, while the other driver
//             (same benchmark settings) is smooth there in every run; listed,
//             though Stutters / min counts repeated spots as benchmark scenes
//   window    another window became active within 1 s
//   event     a Windows event within 2 s (Windows Update, a Defender scan, a
//             driver or hardware report)
//   then smoothness.cjs's own: first-run, clock, game, gpu, unknown
//   clear     unknown, but the deep trace (a watch's) saw all of it and found nothing

const { LABEL_TEXT, SLOW_FACTOR, SIZE_RANK, groupSlow, splitBig } = require('./smoothness.cjs');

const SAME_SPOT_S = 0.5; // the same spot in another run (as smoothness.cjs)
const WINDOW_NEAR_S = 1;
const EVENT_NEAR_S = 2;
const BUSY_NEAR_S = 1;
const MAX_ROWS = 100; // a very uneven test lists its first 100 (a watch lists them all)

const exeBase = (n) => String(n || '').split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();

// --- What else happened during a run (saved with it) -------------------------

// Windows Update and Defender entries (eventlog.cjs activityEvents reads them):
// a Defender scan (about once a day here, 15-60 s) and an update's install run
// from their start entry to their end one; a download start is a moment.
const ACTIVITY = [
  { provider: 'Microsoft-Windows-WindowsUpdateClient', start: [43], end: [19, 20], point: [44], kind: 'update' },
  { provider: 'Microsoft-Windows-Windows Defender', start: [1000], end: [1001, 1002], point: [], kind: 'defender' },
];
const ACTIVITY_TEXT = {
  update: 'Windows Update was installing an update',
  'update-point': 'Windows Update started downloading an update',
  defender: 'A Microsoft Defender scan was running',
};
function classifyActivity(raw) {
  const out = [];
  for (const e of raw || []) {
    const id = Number(e.id);
    const a = ACTIVITY.find((x) => x.provider === e.provider && [...x.start, ...x.end, ...x.point].includes(id));
    if (a) out.push({ at: e.at, kind: a.kind, phase: a.start.includes(id) ? 'start' : a.end.includes(id) ? 'end' : 'point' });
  }
  return out.sort((x, y) => x.at - y.at);
}

// classifyActivity's entries as stretches of time [{ from, to, kind, text }]:
// a start without an end lasts until `until`.
function activitySpans(list, until) {
  const spans = [];
  const open = new Map();
  for (const e of list) {
    if (e.phase === 'point') spans.push({ from: e.at, to: e.at, kind: e.kind, text: ACTIVITY_TEXT[`${e.kind}-point`] || ACTIVITY_TEXT[e.kind] });
    else if (e.phase === 'start') { if (!open.has(e.kind)) open.set(e.kind, e.at); }
    else if (open.has(e.kind)) { spans.push({ from: open.get(e.kind), to: e.at, kind: e.kind, text: ACTIVITY_TEXT[e.kind] }); open.delete(e.kind); }
  }
  for (const [kind, from] of open) spans.push({ from, to: until, kind, text: ACTIVITY_TEXT[kind] });
  return spans;
}

/**
 * One run's clues, saved with it: from `start` to `end` (the counted part, app
 * clock ms), what the PC was doing. atS is seconds from `start`.
 *   timeline   the monitor's active-window changes [{ at, proc, label }]
 *   busy       the busiest other program each second [{ at, pct, proc, label }]
 *   events     stability events [{ at, kind, severity, message }] (KIND_LABELS words in `words`)
 *   activity   classifyActivity's entries, from a while before the run
 *              (a scan that started earlier may still be running)
 *   gpuUsers   other programs that used the GPU during the run [{ label }]
 */
function runClues({ start, end, exeName, selfNames = [], timeline = [], busy = [], events = [], activity = [], gpuUsers = [], words = {} }) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const atS = (at) => Math.round(((at - start) / 1000) * 10) / 10;
  const inRun = (at, pad = 0) => at >= start - pad * 1000 && at <= end + pad * 1000;
  const own = new Set([exeBase(exeName), ...selfNames.map(exeBase)]);
  const windows = [];
  for (const w of timeline) {
    if (!inRun(w.at, WINDOW_NEAR_S)) continue;
    // Back to the benchmark: the end of an interruption (the window clue is its start).
    windows.push({ atS: atS(w.at), proc: w.proc || '', label: w.label || w.proc || 'another program', back: own.has(exeBase(w.proc)) || undefined });
  }
  return {
    busy: busy.filter((b) => inRun(b.at)).map((b) => ({ atS: atS(b.at), pct: Math.round(b.pct), proc: b.proc, label: b.label || b.proc })),
    windows,
    events: [
      ...events.filter((e) => inRun(e.at, EVENT_NEAR_S)).map((e) => ({ atS: atS(e.at), kind: e.kind, severity: e.severity, text: words[e.kind] || e.kind })),
      ...activitySpans(activity, end).filter((x) => x.to >= start - EVENT_NEAR_S * 1000 && x.from <= end + EVENT_NEAR_S * 1000)
        .map((x) => ({ atS: atS(Math.max(x.from, start)), endS: x.to > x.from ? atS(Math.min(x.to, end)) : undefined, kind: x.kind, severity: 'info', text: x.text })),
    ].sort((a, b) => a.atS - b.atS),
    gpu: gpuUsers.map((g) => g.label).filter(Boolean).slice(0, 3),
  };
}

// --- The list ------------------------------------------------------------------

// Slow frames in a row (each starting within 0.5 s of the last one ending) as one.
const groupFrames = (frames) => groupSlow(frames).map((g) => asGroup(g.map((i) => frames[i])));
function asGroup(frames) {
  return {
    frames, atS: frames[0].atS, endS: frames.reduce((m, f) => Math.max(m, f.atS + f.ms / 1000), -Infinity),
    worst: frames.reduce((w, f) => (f.ms > w.ms ? f : w)),
  };
}

// Clues within pad seconds of a stutter (from t0 to t1); a clue with endS lasts that long.
const near = (list, t0, t1, pad) => (list || []).filter((x) => x.atS <= t1 + pad && (x.endS ?? x.atS) >= t0 - pad);
// GPU users are saved by label: leave Windows' own desktop out of "Close …".
const closable = (labels) => labels.filter((l) => !/^(dwm|Desktop Window Manager)$/i.test(l) && !SHELL_LABELS.has(l.toLowerCase()));
const closest = (list, t) => list.reduce((b, x) => (!b || Math.abs(x.atS - t) < Math.abs(b.atS - t) ? x : b), null);
function clockTip(reasons) {
  const r = String(reasons || '');
  if (/Thermal/i.test(r)) return 'The GPU hit its temperature limit: check the case airflow and that the GPU fans speed up under load.';
  if (/Power/i.test(r)) return 'The GPU hit its power limit: set Windows’ power mode to Best performance, and check the GPU’s power cables are pushed fully in.';
  if (/Hardware slowdown/i.test(r)) return 'The GPU slowed itself down (usually heat or power delivery): check temperatures and the power cables.';
  return null;
}

function eventTip(e) {
  if (e.kind === 'update') return 'Pause Windows Update while testing (Settings → Windows Update → Pause updates).';
  if (e.kind === 'defender') return 'Let the scan finish before testing, or test when no scan is due.';
  if (String(e.kind).startsWith('whea')) return 'Hardware errors often come from an unstable overclock or memory setting: test at stock settings.';
  if (e.severity === 'fail' || e.severity === 'warn') return 'The driver reported a problem then (see the test’s log). If it happens again on this driver, it may not be stable.';
  return null;
}

// Busy programs that are part of Windows, or that "Close it" doesn't fit
// (found in the 1.0.9 real test: the kernel's "System" at 10-13% of a core,
// and Windows Sandbox's vmmem). By process name, as the helper reports it.
const WINDOWS_OWN = {
  system: 'Windows itself (System)', registry: 'Windows itself (Registry)', memcompression: 'Windows’ memory compression',
  'memory compression': 'Windows’ memory compression', 'secure system': 'Windows itself (Secure System)', smss: 'Windows itself (smss)', csrss: 'Windows itself (csrss)',
  wininit: 'Windows itself (wininit)', services: 'Windows’ service manager', lsass: 'Windows’ sign-in service (lsass)',
  svchost: 'a Windows service (svchost)', dwm: 'Windows’ desktop (Desktop Window Manager)', audiodg: 'Windows audio',
  searchindexer: 'Windows Search indexing', wmiprvse: 'Windows Management Instrumentation',
  // Busy in real watches (2026-12-29), and their neighbours.
  taskhostw: 'Windows itself (taskhostw)', softlandingtask: 'Windows itself (softlandingtask)', xboxservice: 'Windows itself (GameInput)',
  sihost: 'Windows itself (sihost)', runtimebroker: 'Windows itself (RuntimeBroker)', ctfmon: 'Windows itself (ctfmon)',
};
// Windows' own desktop, taskbar, Start menu, search and pop-ups: never something to close (a real
// watch, 2026-12-29, said "Close Windows Explorer"). By process name, with the label it's given
// where that's another one.
const WINDOWS_SHELL = new Map([['explorer', 'Windows Explorer'], ['searchhost'], ['searchapp'], ['startmenuexperiencehost', 'Windows Start Experience Host'],
  ['shellexperiencehost', 'Windows Shell Experience Host'], ['shellhost'], ['applicationframehost', 'Application Frame Host'], ['textinputhost'],
  ['lockapp', 'LockApp.exe'], ['widgets']]);
const SHELL_LABELS = new Set([...WINDOWS_SHELL].flat().filter(Boolean).map((l) => l.toLowerCase()));
const isWindows = (proc) => { const p = String(proc || '').toLowerCase(); return !!WINDOWS_OWN[p] || WINDOWS_SHELL.has(p); };
const UPDATE_PROCS = new Set(['mousocoreworker', 'tiworker', 'trustedinstaller', 'wuauclt', 'usoclient', 'musnotification']);
const DEFENDER_PROCS = new Set(['msmpeng', 'mpdefendercoreservice', 'nissrv', 'mpcmdrun']);
// Games' anti-cheat: the game needs it running, so it gets no tip.
const ANTI_CHEAT = { beservice: 'BattlEye', bedaisy: 'BattlEye', easyanticheat: 'Easy Anti-Cheat', easyanticheat_eos: 'Easy Anti-Cheat', vgc: 'Riot Vanguard' };
/** A busy program's name for the list, and its tip (or null). */
function busyProgram(b) {
  const proc = String(b.proc || '').toLowerCase();
  if (UPDATE_PROCS.has(proc)) return { name: `Windows Update (${b.label})`, tip: eventTip({ kind: 'update' }) };
  if (DEFENDER_PROCS.has(proc)) return { name: `Microsoft Defender (${b.label})`, tip: 'Let Microsoft Defender finish before testing, or test when no scan is due.' };
  if (proc.startsWith('vmmem')) {
    const what = proc === 'vmmemwindowssandbox' ? 'Windows Sandbox' : proc === 'vmmemwsl' ? 'WSL' : 'a virtual machine';
    return { name: `${what} (vmmem)`, tip: `Close ${what === 'a virtual machine' ? 'virtual machines and emulators' : what} before testing.` };
  }
  // Windows compresses memory when it's nearly full (seen in a real watch, 2026-12-21).
  if (proc === 'memcompression' || proc === 'memory compression') return { name: WINDOWS_OWN[proc], tip: 'Windows was squeezing memory because it was nearly full: close programs you don’t need (browsers use a lot), or add RAM.' };
  if (WINDOWS_OWN[proc]) return { name: WINDOWS_OWN[proc], tip: null };
  if (WINDOWS_SHELL.has(proc)) return { name: `Windows itself (${b.label || b.proc})`, tip: null };
  const antiCheat = ANTI_CHEAT[proc] || (proc.endsWith('_be') ? 'BattlEye' : null); // BattlEye's own copy of the game's .exe (EscapeFromTarkov_BE)
  if (antiCheat) return { name: `${antiCheat} (the game’s anti-cheat)`, tip: null };
  return { name: b.label || b.proc, tip: `Close ${b.label || b.proc} before testing.` };
}

// Why the deep trace can't say nothing outside the game was found (deep.cjs heldBy, deepForRun).
const HELD = {
  write: 'the game wrote to a file it already had open, which may be the shader cache (shaders being built)',
  shaders: 'the game used the graphics driver’s shader cache near it (shaders being built), but not close enough to be sure',
  partly: 'deep tracing saw disk, driver or other programs’ work that could explain part of it, but not enough to name a cause',
  cut: 'too much was going on around it for deep tracing to keep all of it',
  uncovered: 'deep tracing didn’t have everything around it',
  lost: 'deep tracing missed part of what Windows did during this watch',
  smaller: 'deep tracing only found a cause for a smaller hitch next to it',
};

/**
 * One stutter: its label, why (the clue), and a tip (or null). base is
 * smoothness.cjs's label for its slowest frame. trace: what a watch's deep trace
 * says when it names no cause: { clear, held (a HELD key, or null) }. The result's
 * lastTip is a tip for when there's no better one (withDeep).
 */
function explain(g, clues, { otherGpu = [], frameGen = false, trace = null } = {}) {
  const w = g.worst;
  const t0 = g.atS;
  const t1 = g.endS;
  const switched = near((clues && clues.windows) || [], t0, t1, WINDOW_NEAR_S).filter((x) => !x.back);
  const programs = switched.filter((x) => exeBase(x.proc) !== 'idle'); // idle: no window was active
  if (programs.length) {
    const x = closest(programs, t0);
    if (WINDOWS_SHELL.has(exeBase(x.proc))) return { label: 'window', why: `the active window changed to a part of Windows, such as the desktop, taskbar or Start menu (${x.label})`, tip: null, lastTip: 'Don’t click or type anything until the test ends.' };
    return { label: 'window', why: `${x.label} became the active window`, tip: `Close ${x.label}, or don’t click or type anything until the test ends.` };
  }
  const events = near((clues && clues.events) || [], t0, t1, EVENT_NEAR_S);
  if (events.length) {
    const e = events.find((x) => x.severity === 'fail' || x.severity === 'warn') || closest(events, t0);
    return { label: 'event', why: e.text, tip: eventTip(e) };
  }
  const busyNear = near((clues && clues.busy) || [], t0, t1, BUSY_NEAR_S);
  // Before saying "nothing outside the game": the closest one that isn't just Windows itself.
  const notWindows = trace && trace.clear ? busyNear.filter((x) => busyProgram(x).tip || !isWindows(x.proc)) : [];
  const busy = closest(notWindows.length ? notWindows : busyNear, t0);
  const prog = busy ? busyProgram(busy) : null;
  const busyWhy = busy ? `${prog.name} was using ${busy.pct}% of a CPU core` : null;
  if (switched.length) return { label: 'window', why: ['no window was the active one around then', busyWhy].filter(Boolean).join('; '), tip: null };
  const gpuOthers = [...new Set([...((clues && clues.gpu) || []), ...otherGpu])];
  switch (w.label) {
    case 'first-run':
      return { label: 'first-run', why: 'only the first run had slow frames like this (shaders being built the first time)', tip: null };
    case 'clock':
      return { label: 'clock', why: `the GPU clock was ${Math.round(w.clock)} MHz, against its usual ${Math.round(w.usualClock)} MHz${w.reasons ? ` (${w.reasons})` : ''}`, tip: clockTip(w.reasons) };
    case 'game':
      return {
        label: 'game',
        why: [Number.isFinite(w.gpuBusy) ? `the GPU was busy only ${w.gpuBusy.toFixed(1)} ms of the ${w.ms.toFixed(1)} ms frame, waiting on the game or CPU` : 'the GPU sat idle, waiting on the game or CPU', busyWhy].filter(Boolean).join('; '),
        tip: prog ? prog.tip : null,
      };
    case 'gpu':
      return {
        label: 'gpu',
        why: [Number.isFinite(w.gpuBusy) ? `the GPU was busy ${w.gpuBusy.toFixed(1)} ms of the ${w.ms.toFixed(1)} ms frame` : 'the GPU was busy for most of the frame', gpuOthers.length ? `${gpuOthers.join(', ')} also used the GPU during this run` : null].filter(Boolean).join('; '),
        tip: closable(gpuOthers).length ? `Close ${closable(gpuOthers).join(' and ')} before testing.` : null,
      };
    default: {
      // A program with a tip, or the game's anti-cheat, was busy then, or another one
      // used the GPU (the trace can't see that): not "nothing".
      const others = trace ? closable(gpuOthers) : [];
      if (trace && trace.clear && !others.length && !notWindows.length) {
        return {
          label: 'clear',
          why: ['deep tracing saw no driver interrupts, slow disk, memory, shaders or other program taking the game’s CPU that explain it, so it’s most likely the game itself (it can’t see work on the graphics card, or the game waiting for another program)', busyWhy].filter(Boolean).join('; '),
          tip: null,
        };
      }
      const both = prog && others.length === 1 && others[0] === prog.name; // said once
      const inTheWay = trace ? [
        others.length ? `${both ? `${busyWhy}, and` : `${others.join(' and ')} used`} the graphics card during this watch, which deep tracing can’t rule out` : null,
        HELD[trace.held], both ? null : busyWhy,
      ].filter(Boolean) : [];
      return {
        label: 'unknown',
        why: inTheWay.length ? inTheWay.join('; ') : [w.side === null ? (frameGen ? 'GPU numbers aren’t used with frame generation (generated frames’ GPU numbers say nothing about the game)' : 'PresentMon gave no GPU numbers for this run') : 'the GPU was neither clearly busy nor clearly idle', busyWhy].filter(Boolean).join('; '),
        tip: prog ? prog.tip : null,
        ...(others.length ? { lastTip: `Close ${others.join(' and ')} before testing.` } : {}),
      };
    }
  }
}

// Deep tracing (1.1.0, shared/deep.cjs): its verdict on a stutter's frames
// (saved with the run, by each slow frame's time), the best one of the
// group's biggest frames: a cause Likely for a small hitch next to a big
// stutter says nothing about the stutter (seen in a real watch, 2026-12-21).
// A Likely cause replaces a cause that only goes by timing (GPU busy or idle,
// or not clear); otherwise it's added as more evidence.
const WEAK = new Set(['unknown', 'game', 'gpu']);
const RANKS = { likely: 2, possible: 1 };
const topFrames = (g) => { const top = biggest(g.frames); return g.frames.filter((f) => f.size === top); };
function deepOf(g, deep) {
  if (!deep || !Array.isArray(deep.byAt)) return null;
  let best = null;
  for (const f of topFrames(g)) {
    const hit = deep.byAt.find((x) => Math.abs(x.atS - f.atS) <= 0.002);
    const c = hit && hit.causes[0];
    if (c && (!best || RANKS[c.confidence] > RANKS[best.confidence] || (c.confidence === best.confidence && c.ms > best.ms))) best = c;
  }
  return best;
}
// Nothing outside the game explains this stutter (deep.cjs heldBy): so for
// each of its biggest frames, and no other frame of it has a cause either.
function deepClear(g, deep, clear) {
  return topFrames(g).every((f) => clear.has(f.atS)) && !g.frames.some((f) => deep.byAt.some((x) => Math.abs(x.atS - f.atS) <= 0.002));
}
// For explain(): null unless a watch's deep trace worked. held: each slow frame's reason, by
// its atS (null: a watch saved before these were).
function traceOf(g, deep, clear, held) {
  if (!clear) return null;
  if (deepClear(g, deep, clear)) return { clear: true, held: null };
  if (!held || deepOf(g, deep)) return { clear: false, held: null };
  const frame = topFrames(g).find((f) => !clear.has(f.atS));
  return { clear: false, held: frame ? held.get(frame.atS) || 'uncovered' : 'smaller' };
}
function withDeep({ lastTip = null, ...e }, g, deep) {
  const d = deepOf(g, deep);
  if (!d) return { ...e, tip: e.tip || lastTip };
  const said = `deep trace, ${d.confidence}: ${d.evidence}`;
  if (d.confidence === 'likely' && WEAK.has(e.label)) {
    return { label: 'deep', cause: d.cause, why: said, tip: d.tip, deep: { kind: d.kind, confidence: d.confidence } };
  }
  return { ...e, why: `${e.why}; ${said}`, tip: e.tip || d.tip || lastTip, deep: { kind: d.kind, confidence: d.confidence } };
}

const WORDS = {
  ...LABEL_TEXT,
  driver: 'This driver',
  window: 'Another window',
  event: 'Windows event',
  pacing: 'Uneven pacing',
  clear: 'Nothing outside the game found',
};
const marked = (f) => f.ms >= f.typicalMs * SLOW_FACTOR; // scene matching uses these (smoothness.cjs)
const biggest = (frames) => frames.reduce((b, f) => (SIZE_RANK[f.size] > SIZE_RANK[b] ? f.size : b), 'small');

/**
 * The list for one driver on one benchmark.
 *   runs   this driver's runs, labelled by smoothness.cjs labelRuns, each
 *          { id, runIndex, name ('run 2' or with its test), minutes, slow, clues }
 *   other  the other driver's runs on the same benchmark settings (or null):
 *          { version, runs: [{ minutes, slow }] }
 * Returns { rows, scenes: [{ atS, runs }], more, hasClues, small }; rows are
 * oldest run first, then by time (at most max: stutters before uneven pacing;
 * more: the stutters that didn't fit), each { n, runId, runIndex, run, atS, endS,
 * ms, typicalMs, frames, size, label, cause, why, tip }; a 'driver' row covers
 * a spot in several runs (runIds, run names joined); a 'pacing' row is a
 * stretch of uneven pacing (swings, maxSwingMs; ms is its length). Since
 * 1.1.0 only big stutters are rows: noticeable and small hitches are counted
 * (small, from labelRuns), not listed.
 */
function stutterList(runs, other = null, max = MAX_ROWS) {
  const rows = [];
  const scenes = [];
  // Repeated spots (smoothness.cjs's "scene"): a benchmark scene, unless only
  // this driver has it. Every run's scene frames, in time order; frames within
  // 0.5 s of the one before are the same spot.
  const frames = runs.flatMap((r) => r.slow.filter((f) => f.label === 'scene' && marked(f)).map((f) => ({ f, run: r }))).sort((x, y) => x.f.atS - y.f.atS);
  const spots = [];
  for (const x of frames) {
    const last = spots[spots.length - 1];
    if (last && x.f.atS - last.toS <= SAME_SPOT_S) { last.list.push(x); last.toS = x.f.atS; } else spots.push({ atS: x.f.atS, toS: x.f.atS, list: [x] });
  }
  const otherRuns = other && other.runs ? other.runs.filter((r) => r && Array.isArray(r.slow)) : [];
  for (const s of spots) {
    const inRuns = [...new Set(s.list.map((x) => x.run))].sort((p, q) => p.runIndex - q.runIndex);
    const covered = otherRuns.filter((r) => r.minutes * 60 > s.toS + 1);
    const smoothThere = covered.length >= 1 && covered.length === otherRuns.length
      && covered.every((r) => !r.slow.some((f) => marked(f) && f.atS >= s.atS - SAME_SPOT_S && f.atS <= s.toS + SAME_SPOT_S));
    if (!smoothThere) { scenes.push({ atS: s.atS, runs: inRuns.length }); continue; }
    const worst = s.list.reduce((m, x) => (x.f.ms > m.f.ms ? x : m));
    const own = worst.run.slow.filter((f) => f.label === 'scene' && f.atS >= s.atS - SAME_SPOT_S && f.atS <= s.toS + SAME_SPOT_S);
    const g = groupFrames(own).find((y) => y.frames.includes(worst.f));
    if (biggest(g.frames) !== 'big') continue; // a repeated small hitch: not a stutter
    rows.push({
      runId: worst.run.id, runIndex: worst.run.runIndex, runIds: inRuns.map((r) => r.id),
      run: inRuns.length === runs.length && runs.length > 1 ? `all ${runs.length} runs` : inRuns.map((r) => r.name).join(', '),
      atS: worst.f.atS, endS: g.endS, ms: worst.f.ms, typicalMs: worst.f.typicalMs, frames: g.frames.length,
      size: biggest(g.frames), label: 'driver',
      why: `at the same spot in ${inRuns.length} of this driver’s runs, while ${other.version} is smooth there in all ${otherRuns.length === 1 ? 'its run' : `${otherRuns.length} of its runs`}`,
      tip: 'Nothing to fix on the PC: this stutter comes with the driver.',
    });
  }
  // Everything else: one row per big stutter, and per stretch of uneven pacing, in each run.
  for (const r of runs) {
    const clear = r.deep && r.deep.ok && r.deep.clear ? new Set(r.deep.clear) : null; // null for benchmark runs
    const held = clear && r.deep.held ? new Map(Object.entries(r.deep.held).flatMap(([why, list]) => list.map((atS) => [atS, why]))) : null;
    for (const g of groupFrames(r.slow.filter((f) => f.label !== 'scene')).flatMap((x) => splitBig(x.frames).map(asGroup))) {
      if (!g.frames.some((f) => f.size === 'big')) continue;
      const e = withDeep(explain(g, r.clues, { frameGen: r.frameGen, trace: traceOf(g, r.deep, clear, held) }), g, r.deep);
      rows.push({ runId: r.id, runIndex: r.runIndex, run: r.name, atS: g.atS, endS: g.endS, ms: g.worst.ms, typicalMs: g.worst.typicalMs, frames: g.frames.length, size: 'big', ...e });
    }
    for (const p of r.pacing || []) {
      const len = p.endS - p.atS;
      rows.push({
        runId: r.id, runIndex: r.runIndex, run: r.name, atS: p.atS, endS: p.endS, ms: len * 1000, typicalMs: null, frames: p.swings,
        size: null, label: 'pacing', swings: p.swings, maxSwingMs: p.maxSwingMs,
        why: `frames swung fast-slow ${p.swings} times in ${len.toFixed(1)} s, by up to ${p.maxSwingMs.toFixed(1)} ms`,
        tip: null,
      });
    }
  }
  const order = new Map(runs.map((r, i) => [r.id, i]));
  rows.sort((a, b) => (order.get(a.runId) - order.get(b.runId)) || (a.atS - b.atS));
  const stutters = rows.filter((r) => r.label !== 'pacing');
  const listed = new Set([...stutters, ...rows.filter((r) => r.label === 'pacing')].slice(0, max));
  const shown = rows.filter((r) => listed.has(r)).map((x, i) => ({
    n: i + 1, ...x, atS: Math.round(x.atS * 100) / 100, endS: Math.round(x.endS * 100) / 100,
    ms: Math.round(x.ms * 10) / 10, typicalMs: x.typicalMs == null ? null : Math.round(x.typicalMs * 100) / 100, cause: x.cause || WORDS[x.label],
  }));
  const small = runs.reduce((n, r) => n + (r.small || 0), 0);
  return { rows: shown, more: Math.max(0, stutters.length - max), scenes, hasClues: runs.some((r) => r.clues), small, deep: runs.some((r) => r.deep && r.deep.ok) };
}

module.exports = { busyProgram, stutterList, runClues, classifyActivity, activitySpans, groupFrames, explain, WORDS };
