'use strict';
// 1.0.9: the Stutters list (shared/stutters.cjs) and the clues saved with each run.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { stutterList, runClues, classifyActivity, activitySpans, groupFrames, explain, busyProgram, WORDS } = require('../shared/stutters.cjs');
const { ResultsDb } = require('../main/db.cjs');
const { tempDir, removeDir } = require('./tmpdir.cjs');

// A labelled slow frame (as smoothness.cjs labelRuns gives them).
const slow = (atS, label, extra = {}) => ({ atS, ms: 40, typicalMs: 8, gpuBusy: label === 'game' ? 6 : 38, side: label === 'unknown' ? 'unknown' : label === 'game' ? 'game' : 'gpu', clock: 2700, usualClock: 2700, reasons: null, label, size: 'big', ...extra });
const run = (id, runIndex, frames, clues = null, minutes = 1) => ({ id, runIndex, name: `run ${runIndex}`, minutes, slow: frames, clues });

test('slow frames in a row are one stutter; apart, two', () => {
  const g = groupFrames([slow(10, 'gpu'), slow(10.2, 'gpu', { ms: 90 }), slow(20, 'gpu')]);
  assert.equal(g.length, 2);
  assert.equal(g[0].frames.length, 2);
  assert.equal(g[0].worst.ms, 90, 'the slowest frame stands for the stutter');
});

test('causes are checked in order: window, Windows event, then the 1.0.8 labels', () => {
  const clues = {
    windows: [{ atS: 10.5, label: 'Discord' }, { atS: 12, label: 'furmark', back: true }],
    events: [{ atS: 30, endS: 60, kind: 'defender', severity: 'info', text: 'A Microsoft Defender scan was running' }],
    busy: [{ atS: 80, pct: 45, label: 'Steam' }],
    gpu: ['Brave'],
  };
  const one = (f) => explain(groupFrames([f])[0], clues);
  assert.equal(one(slow(10, 'clock')).label, 'window', 'a window beats a clock drop');
  assert.match(one(slow(10, 'gpu')).tip, /Close Discord/);
  assert.equal(one(slow(12.5, 'gpu')).label, 'gpu', 'going back to the benchmark is not a new window');
  assert.equal(one(slow(45, 'gpu')).label, 'event', 'inside a scan that lasts a while');
  assert.match(one(slow(45, 'gpu')).tip, /scan/);
  assert.equal(one(slow(70, 'gpu')).label, 'gpu', 'after the scan ended (plus 2 s)');
  const game = one(slow(80.4, 'game'));
  assert.equal(game.label, 'game');
  assert.match(game.why, /Steam was using 45% of a CPU core/);
  assert.equal(game.tip, 'Close Steam before testing.');
  assert.equal(one(slow(100, 'game')).tip, null, 'no busy program, no tip');
  assert.match(one(slow(100, 'gpu')).why, /Brave also used the GPU/);
  assert.equal(one(slow(100, 'first-run')).tip, null);
});

test('parts of Windows are named, never something to close', () => {
  for (const [proc, label] of [['explorer', 'Windows Explorer'], ['SearchHost', 'SearchHost'], ['ShellHost.exe', 'ShellHost'], ['SearchApp', 'SearchApp'], ['StartMenuExperienceHost', 'Windows Start Experience Host'],
    ['ShellExperienceHost', 'Windows Shell Experience Host'], ['ApplicationFrameHost', 'Application Frame Host'], ['TextInputHost', 'TextInputHost'], ['LockApp', 'LockApp.exe'], ['Widgets', 'Widgets']]) {
    const e = explain(groupFrames([slow(5, 'gpu')])[0], { windows: [{ atS: 5, proc, label }] });
    assert.deepEqual([e.label, e.why, e.lastTip], ['window', `the active window changed to a part of Windows, such as the desktop, taskbar or Start menu (${label})`, 'Don’t click or type anything until the test ends.']);
    if (proc.endsWith('.exe')) continue;
    assert.deepEqual(busyProgram({ proc: proc.toLowerCase(), label }), { name: `Windows itself (${label})`, tip: null });
    assert.equal(explain(groupFrames([slow(5, 'gpu')])[0], { gpu: [label] }).tip, null, `${label} on the GPU`);
  }
  assert.equal(explain(groupFrames([slow(5, 'gpu')])[0], { gpu: ['OBS Studio', 'Windows Explorer'] }).tip, 'Close OBS Studio before testing.');
  // The closest window is the one named.
  const why = (f, ...w) => explain(groupFrames([f])[0], { windows: w.map(([atS, proc, label]) => ({ atS, proc, label })) }).why;
  assert.match(why(slow(5, 'gpu'), [4.1, 'explorer', 'Windows Explorer'], [5, 'discord', 'Discord']), /^Discord became/);
  assert.match(why(slow(5, 'gpu'), [5, 'discord', 'Discord'], [5.9, 'explorer', 'Windows Explorer']), /^Discord became/);
  // No window was active: not a program, but still said. A program that then took over is named.
  const idle = { atS: 5, proc: 'Idle', label: 'Idle' };
  const lost = explain(groupFrames([slow(5, 'gpu')])[0], { windows: [idle] }, { trace: { clear: true, held: null } });
  assert.deepEqual([lost.label, lost.why, lost.tip], ['window', 'no window was the active one around then', null]);
  const lostWith = (clues) => explain(groupFrames([slow(5, 'gpu')])[0], { windows: [idle], ...clues });
  assert.equal(lostWith({ events: [{ atS: 5, kind: 'tdr', severity: 'fail', text: 'driver restarted' }] }).why, 'driver restarted', 'a Windows event says more');
  assert.deepEqual([lostWith({ busy: [{ atS: 5, pct: 40, proc: 'discord', label: 'Discord' }] })].map((x) => [x.why, x.tip])[0], ['no window was the active one around then; Discord was using 40% of a CPU core', null]);
  assert.match(explain(groupFrames([slow(5, 'gpu')])[0], { windows: [idle, { atS: 5.3, proc: 'discord', label: 'Discord' }] }).why, /^Discord became the active window/);
  assert.match(explain(groupFrames([slow(5, 'gpu')])[0], { windows: [{ atS: 5, proc: 'discord', label: 'Discord' }] }).tip, /^Close Discord, or don’t click/);
});

test('how near a clue must be, which one is used, and what a likely deep cause replaces', () => {
  const ex = (f, clues) => explain(groupFrames([f])[0], clues);
  assert.equal(ex(slow(5, 'game'), { busy: [{ atS: 7, pct: 40, proc: 'discord', label: 'Discord' }] }).tip, null);
  assert.equal(ex(slow(5, 'gpu'), { events: [{ atS: 8, kind: 'update', severity: 'info', text: 'x' }] }).label, 'gpu');
  assert.match(ex(slow(5, 'gpu'), { events: [{ atS: 5, kind: 'update', severity: 'info', text: 'x' }, { atS: 6, kind: 'nvlddmkm-warn', severity: 'warn', text: 'NVIDIA driver warning' }] }).why, /^NVIDIA driver warning/);
  assert.equal(ex(slow(5, 'game', { ms: 1000 }), { busy: [{ atS: 5, pct: 40, proc: 'discord', label: 'Discord' }, { atS: 6, pct: 40, proc: 'explorer', label: 'Windows Explorer' }] }).tip, 'Close Discord before testing.');
  assert.equal(ex(slow(5, 'gpu'), { gpu: ['OBS Studio', 'Docker Desktop'] }).tip, 'Close OBS Studio and Docker Desktop before testing.');
  const row = (f, clues, confidence) => stutterList([{ ...run(1, 1, [f], clues), deep: { ok: true, stats: {}, byAt: [{ atS: 5, causes: [{ kind: 'dpc', confidence, cause: 'c', evidence: 'e', tip: 't', ms: 30 }] }] } }]).rows[0];
  assert.equal(row(slow(5, 'gpu'), {}, 'likely').cause, 'c');
  assert.equal(row(slow(5, 'gpu'), { events: [{ atS: 5, kind: 'nvlddmkm-warn', severity: 'warn', text: 'w' }] }, 'likely').label, 'event');
  assert.equal(row(slow(5, 'clock', { clock: 900 }), {}, 'likely').label, 'clock');
  assert.match(row(slow(5, 'gpu'), { windows: [{ atS: 5, proc: 'steamwebhelper', label: 'Steam' }] }, 'possible').tip, /^Close Steam/, 'its own tip first');
  const rc = (x) => runClues({ start: 1000, end: 61000, exeName: 'g.exe', ...x });
  assert.equal(rc({ selfNames: ['C:\\x\\DriverDuel.exe'], timeline: [{ at: 5000, proc: 'DriverDuel', label: 'DriverDuel' }] }).windows[0].back, true);
  assert.equal(rc({ timeline: [{ at: 400, proc: 'discord', label: 'Discord' }] }).windows.length, 1);
  assert.deepEqual(rc({ gpuUsers: [{ label: 'Brave' }, { label: 'Discord' }] }).gpu, ['Brave', 'Discord']);
});

test('clock drop tips go by the throttle reason; others get none', () => {
  const tip = (reasons) => explain(groupFrames([slow(5, 'clock', { clock: 1650, reasons })])[0], null).tip;
  assert.match(tip('Thermal limit (software)'), /temperature limit/);
  assert.match(tip('Power limit'), /power limit/);
  assert.match(tip('Hardware slowdown'), /slowed itself/);
  assert.equal(tip('Display clock'), null);
  assert.equal(tip(null), null);
});

test('a driver or hardware report gets a warning tip; a corrected hardware error mentions overclocks', () => {
  const ex = (e) => explain(groupFrames([slow(5, 'gpu')])[0], { events: [{ atS: 5.5, ...e }] });
  assert.match(ex({ kind: 'nvlddmkm-warn', severity: 'warn', text: 'NVIDIA driver warning' }).tip, /may not be stable/);
  assert.match(ex({ kind: 'whea-corrected', severity: 'warn', text: 'Hardware error (corrected)' }).tip, /stock settings/);
  assert.equal(ex({ kind: 'update', severity: 'info', text: 'x' }).label, 'event');
});

test('a spot slow in every run of this driver but smooth on the other is "This driver"', () => {
  const mine = [run(1, 1, [slow(18, 'scene'), slow(40, 'scene')]), run(2, 2, [slow(18.2, 'scene', { ms: 70 }), slow(40.1, 'scene')]), run(3, 3, [slow(17.9, 'scene'), slow(40, 'scene')])];
  // The other driver also slows at 40 s (the benchmark's own scene), never at 18 s.
  const other = { version: '621.12', runs: [{ minutes: 1, slow: [slow(40.2, 'scene')] }, { minutes: 1, slow: [slow(39.9, 'scene')] }] };
  const l = stutterList(mine, other);
  assert.equal(l.rows.length, 1);
  const r = l.rows[0];
  assert.equal(r.label, 'driver');
  assert.equal(r.cause, WORDS.driver);
  assert.equal(r.run, 'all 3 runs');
  assert.equal(r.runId, 2, 'the slowest one goes on the graph');
  assert.deepEqual(r.runIds, [1, 2, 3]);
  assert.match(r.why, /621\.12 is smooth there in all 2 of its runs/);
  assert.deepEqual(l.scenes.map((x) => [Math.round(x.atS), x.runs]), [[40, 3]]);
});

test('without another driver, or one too short to reach the spot, repeated spots stay benchmark scenes', () => {
  const mine = [run(1, 1, [slow(50, 'scene')]), run(2, 2, [slow(50, 'scene')])];
  assert.equal(stutterList(mine, null).rows.length, 0);
  assert.equal(stutterList(mine, { version: 'x', runs: [{ minutes: 0.5, slow: [] }] }).rows.length, 0, '30 s runs say nothing about 50 s');
  assert.equal(stutterList(mine, { version: 'x', runs: [{ minutes: 2, slow: [] }, { minutes: 0.5, slow: [] }] }).rows.length, 0, 'every run must reach the spot');
  assert.equal(stutterList(mine, { version: 'x', runs: [{ minutes: 2, slow: [] }] }).rows.length, 1);
});

test('rows: oldest run first, by time, numbered; old runs have no clues', () => {
  const l = stutterList([run(7, 1, [slow(30, 'gpu'), slow(5, 'unknown')]), run(8, 2, [slow(1, 'game')], { windows: [], events: [], busy: [] })], null);
  assert.deepEqual(l.rows.map((r) => [r.n, r.runId, r.atS]), [[1, 7, 5], [2, 7, 30], [3, 8, 1]]);
  assert.equal(l.hasClues, true);
  assert.equal(stutterList([run(7, 1, [slow(30, 'gpu')])], null).hasClues, false);
  const many = stutterList([run(1, 1, Array.from({ length: 150 }, (_, i) => slow(i, 'gpu')))], null);
  assert.equal(many.rows.length, 100);
  assert.equal(many.more, 50);
});

test('uneven pacing never pushes stutters out of the list, or counts as hidden stutters', () => {
  const pacing = Array.from({ length: 120 }, (_, i) => ({ atS: i, endS: i + 0.4, swings: 6, maxSwingMs: 9 }));
  const l = stutterList([{ ...run(1, 1, [slow(300, 'gpu'), slow(310, 'gpu')]), pacing }], null);
  assert.equal(l.rows.length, 100);
  assert.deepEqual(l.rows.filter((r) => r.label !== 'pacing').map((r) => [r.n, r.atS]), [[99, 300], [100, 310]]);
  assert.equal(l.more, 0);
});

test('Windows Update and Defender: starts and ends become stretches of time', () => {
  const raw = [
    { provider: 'Microsoft-Windows-Windows Defender', id: 1000, at: 1000 },
    { provider: 'Microsoft-Windows-Windows Defender', id: 1001, at: 31000 },
    { provider: 'Microsoft-Windows-WindowsUpdateClient', id: 44, at: 5000 },
    { provider: 'Microsoft-Windows-WindowsUpdateClient', id: 43, at: 40000 },
    { provider: 'Microsoft-Windows-WindowsUpdateClient', id: 99, at: 41000 },
    { provider: 'Other', id: 1000, at: 1 },
  ];
  const list = classifyActivity(raw);
  assert.equal(list.length, 4);
  const spans = activitySpans(list, 90000);
  assert.deepEqual(spans.map((x) => [x.kind, x.from, x.to]), [['update', 5000, 5000], ['defender', 1000, 31000], ['update', 40000, 90000]]);
  assert.match(spans[0].text, /started downloading/);
});

test('a run\'s clues: only its counted part, times from its start', () => {
  const start = 100000;
  const c = runClues({
    start, end: start + 60000, exeName: 'C:\\FurMark\\FurMark.exe', selfNames: ['C:\\x\\DriverDuel.exe'],
    timeline: [{ at: start - 30000, proc: 'explorer', label: 'Explorer' }, { at: start + 10000, proc: 'discord', label: 'Discord' }, { at: start + 11000, proc: 'furmark', label: 'FurMark' }],
    busy: [{ at: start - 2000, pct: 50, proc: 'a', label: 'A' }, { at: start + 20000, pct: 33.4, proc: 'steam', label: 'Steam' }],
    events: [{ at: start + 30000, kind: 'nvlddmkm-warn', severity: 'warn' }],
    activity: [{ at: start - 120000, kind: 'defender', phase: 'start' }, { at: start + 5000, kind: 'defender', phase: 'end' }],
    gpuUsers: [{ label: 'Brave' }],
    words: { 'nvlddmkm-warn': 'NVIDIA driver warning' },
  });
  assert.deepEqual(c.windows, [{ atS: 10, proc: 'discord', label: 'Discord', back: undefined }, { atS: 11, proc: 'furmark', label: 'FurMark', back: true }]);
  assert.deepEqual(c.busy, [{ atS: 20, pct: 33, proc: 'steam', label: 'Steam' }]);
  assert.deepEqual(c.events.map((e) => [e.atS, e.endS, e.kind, e.text]), [[0, 5, 'defender', 'A Microsoft Defender scan was running'], [30, undefined, 'nvlddmkm-warn', 'NVIDIA driver warning']]);
  assert.deepEqual(c.gpu, ['Brave']);
  assert.equal(runClues({ start: null, end: 1 }), null);
});

test('the results file keeps each run\'s clues, out of the run list', () => {
  const dir = tempDir('v109');
  const db = new ResultsDb(path.join(dir, 'results.db'));
  try {
    const s = db.startSession('621.47', 'RTX 5080');
    const base = { sessionId: s, driverVersion: '621.47', benchName: 'FurMark', benchKey: 'furmark', runIndex: 1, isWarmup: false, valid: true, startedAt: Date.now(), avgFps: 100 };
    const a = db.insertRun({ ...base, clues: { busy: [{ atS: 1, pct: 20, proc: 'x', label: 'X' }], windows: [], events: [], gpu: [] } });
    const b = db.insertRun({ ...base, runIndex: 2 });
    assert.equal(db.runClues(a).busy[0].label, 'X');
    assert.equal(db.runClues(b), null, 'none saved');
    assert.equal('clues' in db.getRun(a), false, 'not in the run list');
  } finally {
    db.db.close();
    removeDir(dir);
  }
});

test('a spot is one spot even when one run\'s slow frames there start earlier (found on the screenshots)', () => {
  // Run 3 slows at 0.0 s and 0.4 s (one stutter starting at 0.0), run 2 at 0.8 s:
  // the same spot, in 2 runs, listed once.
  const mine = [run(1, 1, []), run(2, 2, [slow(0.8, 'scene')]), run(3, 3, [slow(0, 'scene'), slow(0.4, 'scene', { ms: 90 })])];
  const l = stutterList(mine, { version: '610.47', runs: [{ minutes: 1, slow: [] }] });
  assert.equal(l.rows.length, 1);
  assert.equal(l.rows[0].run, 'run 2, run 3');
  assert.equal(l.rows[0].atS, 0.4, 'at its slowest frame');
  assert.match(l.rows[0].why, /^at the same spot in 2 of this driver’s runs/);
});

test('busy programs that are part of Windows get a plain name, and no "Close" tip (found in the real test)', () => {
  assert.deepEqual(busyProgram({ proc: 'system', label: 'system' }), { name: 'Windows itself (System)', tip: null });
  assert.equal(busyProgram({ proc: 'svchost', label: 'Host Process for Windows Services' }).tip, null);
  assert.match(busyProgram({ proc: 'mousocoreworker', label: 'MoUSO Core Worker Process' }).name, /^Windows Update \(MoUSO/);
  assert.match(busyProgram({ proc: 'mousocoreworker', label: 'x' }).tip, /Pause updates/);
  assert.match(busyProgram({ proc: 'msmpeng', label: 'Antimalware Service Executable' }).tip, /Defender finish/);
  assert.deepEqual(busyProgram({ proc: 'vmmemwindowssandbox', label: 'vmmemwindowssandbox' }), { name: 'Windows Sandbox (vmmem)', tip: 'Close Windows Sandbox before testing.' });
  assert.equal(busyProgram({ proc: 'processgovernor', label: 'Process Lasso Core Engine' }).tip, 'Close Process Lasso Core Engine before testing.');
  // In a stutter's reasons too.
  const g = { atS: 10, endS: 10, frames: [], worst: { ms: 20, typicalMs: 4, label: 'game', gpuBusy: 3 } };
  const e = explain(g, { busy: [{ atS: 10.2, pct: 12, proc: 'system', label: 'system' }] });
  assert.match(e.why, /Windows itself \(System\) was using 12% of a CPU core/);
  assert.equal(e.tip, null);
  const d = explain({ ...g, worst: { ...g.worst, label: 'gpu', gpuBusy: 19 } }, { gpu: ['Desktop Window Manager'] });
  assert.equal(d.tip, null);
});

test('a test copy never asks Windows about notifications (that alone takes over the Start menu shortcut)', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../main/main.cjs'), 'utf8');
  const uses = [...src.matchAll(/Notification\.isSupported\(\)|new Notification\(/g)].map((m) => m.index);
  const check = src.indexOf('isInstalledCopy(process.execPath');
  assert.ok(check > 0 && uses.length >= 2);
  for (const i of uses) assert.ok(i > check, 'every Notification call comes after the installed-copy check');
});
