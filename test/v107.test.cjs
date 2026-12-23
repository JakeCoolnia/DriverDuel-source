'use strict';
// 1.0.7: how each run was measured (and the note when drivers differ), saved
// test logs, What's new, and the test-finished notification's words.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, removeDir } = require('./tmpdir.cjs');
const { DatabaseSync } = require('node:sqlite');
const { ResultsDb } = require('../main/db.cjs');
const { Service } = require('../main/service.cjs');
const { methodOf, methodCheck, methodNote } = require('../shared/method.cjs');
const { parseChangelog, whatsNew } = require('../shared/whatsnew.cjs');
const { endNotice, logText, toastXml, isShowTestLink } = require('../shared/notify.cjs');

function tmp() {
  const dir = tempDir('107');
  return { dir, file: path.join(dir, 'r.db'), done: () => removeDir(dir) };
}

// Counted runs of one benchmark: { version, method, avg, p1, p01 }.
let nextAt = 1;
const run = (version, method, avg, p1 = avg * 0.7, p01 = avg * 0.6, key = 'heaven@2560x1440') => ({
  driverVersion: version, benchKey: key, benchName: key === 'heaven@2560x1440' ? 'Heaven' : 'FurMark', isWarmup: false, valid: true, capped: false,
  method, avgFps: avg, p1Low: p1, p01Low: p01, startedAt: nextAt++,
});

test('method: from the stored number, or from how the start was found (older runs)', () => {
  assert.equal(methodOf({ method: 2 }), 2);
  assert.equal(methodOf({ method: 1, startHow: 'steady' }), 1);
  assert.equal(methodOf({ startHow: 'steady' }), 2);
  assert.equal(methodOf({ startHow: 'fallback' }), 1);
  assert.equal(methodOf({}), 1);
});

test('an older database gets the method column, filled in from start_how', () => {
  const t = tmp();
  let db = new ResultsDb(t.file);
  const sid = db.startSession('621.35', 'GPU');
  const base = { sessionId: sid, driverVersion: '621.35', benchKey: 'a', benchName: 'A', runIndex: 1, isWarmup: false, valid: true, startedAt: 1, avgFps: 100 };
  db.insertRun({ ...base, startHow: 'steady' });
  db.insertRun({ ...base, startHow: 'fallback' });
  db.insertRun({ ...base });
  db.close();
  const raw = new DatabaseSync(t.file);
  raw.exec('ALTER TABLE runs DROP COLUMN method; ALTER TABLE runs DROP COLUMN first_frame_s; DROP TABLE session_logs;');
  raw.close();
  db = new ResultsDb(t.file);
  assert.deepEqual(db.listRuns().map((r) => r.method), [2, 1, 1]);
  assert.deepEqual(db.listSessions().map((s) => s.logLines), [0], 'the log table is back, empty');
  assert.deepEqual(db.listRuns().map((r) => r.firstFrameS), [null, null, null], 'first-frame column added, empty');
  db.close();
  t.done();
});

test('a 1.0.9 database gets 1.1.0’s watched games and stutter columns, and keeps its runs', () => {
  const t = tmp();
  let db = new ResultsDb(t.file);
  const sid = db.startSession('621.35', 'GPU');
  db.insertRun({ sessionId: sid, driverVersion: '621.35', benchKey: 'a', benchName: 'A', runIndex: 1, isWarmup: false, valid: true, startedAt: 1, avgFps: 100 });
  db.close();
  const raw = new DatabaseSync(t.file);
  raw.exec(`DROP TABLE watches; ${['pacing', 'detect_v', 'refresh_hz', 'deep'].map((c) => `ALTER TABLE runs DROP COLUMN ${c};`).join(' ')}`);
  raw.close();
  db = new ResultsDb(t.file);
  assert.deepEqual(db.listRuns().map((r) => r.avgFps), [100]);
  db.insertRun({ sessionId: sid, driverVersion: '621.35', benchKey: 'a', benchName: 'A', runIndex: 2, isWarmup: false, valid: true, startedAt: 2, avgFps: 101, pacing: [], detectV: 2, refreshHz: 240, deep: { ok: true, byAt: [] } });
  db.insertWatch({ startedAt: 3, name: 'G', frameTimes: [4, 4], slowFrames: [], pacing: [], pauses: [], frameGen: true, leftOutPct: 12 });
  assert.deepEqual(db.listWatches().map((w) => [w.name, w.frameGen, w.leftOutPct]), [['G', true, 12]]);
  db.close();
  t.done();
});

test('measured differently: listed where the shift is bigger than run-to-run noise', () => {
  // Heaven: 621.35 has both ways; the older way is ~1.4% higher on average, the lows
  // the same (as measured on 2026-12-13), runs within 0.2%.
  const h = (v, m, a) => run(v, m, a, 174, 140);
  const runs = [
    h('621.35', 1, 267.6), h('621.35', 1, 267.9), h('621.35', 2, 264.0), h('621.35', 2, 264.2),
    h('617.14', 1, 265.0), h('617.14', 1, 265.3),
    h('621.12', 2, 263.0), h('621.12', 2, 263.1),
  ];
  const [m, ...rest] = methodCheck(runs);
  assert.equal(rest.length, 0);
  assert.equal(m.key, 'heaven@2560x1440');
  assert.deepEqual(m.older, ['617.14']);
  assert.deepEqual(m.mixed, ['621.35']);
  assert.equal(m.shift.metric, 'avgFps');
  assert.ok(Math.abs(m.shift.pct - 1.4) < 0.1, `shift ${m.shift.pct}`);
  const note = methodNote([m]);
  assert.match(note, /On Heaven, 617\.14 was measured only the older way, and 621\.35 has runs measured both ways\. The older way gives average FPS about 1\.4% higher on Heaven\./);
  // The same drivers on several benchmarks: one sentence.
  const two = methodNote([{ ...m, shift: null }, { ...m, name: 'FurMark', shift: null }]);
  assert.match(two, /On Heaven and FurMark, 617\.14 was measured only the older way, and 621\.35 has runs measured both ways\. To compare fairly, test the drivers measured only the older way again \(Retest unsure benchmarks does the installed one\), then leave out their older tests\. For drivers with runs measured both ways, leave out their older tests\.$/);
  assert.match(methodNote([{ ...m, older: [] }]), / To compare fairly, for drivers with runs measured both ways, leave out their older tests\.$/);
  assert.doesNotMatch(methodNote([{ ...m, mixed: [] }]), /both ways/);
});

test('measured differently: not listed when the shift is within noise, or only one driver ran it', () => {
  // FurMark: both ways agree within its spread.
  const fm = (v, m, a) => run(v, m, a, a * 0.93, a * 0.9, 'fm');
  assert.deepEqual(methodCheck([fm('621.35', 1, 36.9), fm('621.35', 1, 36.6), fm('621.35', 2, 36.7), fm('621.35', 2, 36.8), fm('617.14', 1, 36.5)]), []);
  assert.deepEqual(methodCheck([run('621.35', 1, 267), run('621.35', 2, 264)]), [], 'one driver: nothing to compare');
  // Every driver measured the same (older) way: nothing to say.
  assert.deepEqual(methodCheck([run('621.35', 1, 267), run('617.14', 1, 265)]), []);
  // No driver has both yet: listed, shift unknown.
  const [m] = methodCheck([run('621.35', 2, 264), run('617.14', 1, 265)]);
  assert.deepEqual([m.older, m.mixed, m.shift], [['617.14'], [], null]);
  assert.equal(methodNote([]), '');
  // Warm-ups, failed and capped runs are ignored.
  assert.deepEqual(methodCheck([run('621.35', 2, 264), { ...run('617.14', 1, 265), isWarmup: true }, { ...run('617.14', 1, 265), capped: true }]), []);
});

function svcWith(rows) {
  const t = tmp();
  const db = new ResultsDb(t.file);
  const sid = db.startSession('600.00', 'GPU');
  for (const r of rows) db.insertRun({ sessionId: sid, runIndex: 1, ...r });
  const svc = Object.assign(Object.create(Service.prototype), { db, tools: {}, folderVersions: () => [], osBuild: null, defaultResolution: { width: 2560, height: 1440 } });
  return { svc, db, done: () => { db.close(); t.done(); } };
}

test('the leaderboard carries the note and marks the drivers’ benchmarks', () => {
  const { svc, done } = svcWith([
    run('621.35', 1, 267.6), run('621.35', 1, 267.9), run('621.35', 2, 264.0), run('621.35', 2, 264.2),
    run('617.14', 1, 265.0), run('617.14', 1, 265.3), run('621.12', 2, 263.0), run('621.12', 2, 263.1),
  ]);
  const lb = svc.leaderboard();
  assert.match(lb.methodNote, /^Some results were measured differently/);
  const mark = (v) => lb.rows.find((r) => r.version === v).benches[0].method;
  assert.equal(mark('617.14')[0], 'measured the older way');
  assert.equal(mark('621.35')[0], 'measured both ways');
  assert.equal(mark('621.12'), undefined);
  done();
});

test('Retest unsure benchmarks includes those measured only the older way on this driver', () => {
  const { svc, done } = svcWith([run('621.35', 2, 264.0), run('621.35', 2, 264.1), run('617.14', 1, 265.0), run('617.14', 1, 265.1)]);
  svc.tools = { heaven: { path: 'x' } };
  svc.settings = () => ({ baseline: null, weights: null });
  svc.testSettings = () => ({});
  const plan = svc.retestPlan('617.14');
  assert.equal(plan.benches.length, 1);
  assert.deepEqual(plan.benches[0].why, ['older']);
  assert.match(plan.after, /after retesting, leave out their older test/);
  assert.equal(svc.retestPlan('621.35'), null, 'its own runs are the newer way');
  done();
});

test('a test’s log is saved line by line, listed, and deleted with the test', () => {
  const t = tmp();
  const db = new ResultsDb(t.file);
  const a = db.startSession('600.00', 'GPU');
  const b = db.startSession('600.00', 'GPU');
  db.addLog(a, 1, 'Testing driver 600.00');
  db.addLog(a, 2, 'Run 1 · 100 FPS');
  db.addLog(b, 3, 'Testing again');
  assert.deepEqual(db.sessionLog(a), [{ at: 1, message: 'Testing driver 600.00' }, { at: 2, message: 'Run 1 · 100 FPS' }]);
  assert.deepEqual(db.listSessions().map((s) => s.logLines), [2, 1]);
  assert.deepEqual(db.lastSessionLog(), { id: b, lines: [{ at: 3, message: 'Testing again' }] });
  db.setSessionExcluded(a, true);
  assert.equal(db.sessionLog(a).length, 2, 'leaving a test out keeps its log');
  db.deleteSession(a);
  assert.deepEqual(db.sessionLog(a), []);
  db.close();
  t.done();
});

test('the runner saves every line it logs to the running test, and nothing outside one', () => {
  const { Runner } = require('../main/runner.cjs');
  const saved = [];
  const r = new Runner({ db: { addLog: (id, at, m) => saved.push([id, m]) }, tools: {} });
  const shown = [];
  r.on('log', (l) => shown.push(l.message));
  r.log('before');
  r.logSession = 7;
  r.log('during');
  r.logSession = null;
  r.log('after');
  assert.deepEqual(shown, ['before', 'during', 'after']);
  assert.deepEqual(saved, [[7, 'during']]);
  // A database error never stops the line showing.
  const r2 = new Runner({ db: { addLog: () => { throw new Error('locked'); } }, tools: {} });
  r2.logSession = 1;
  const seen = [];
  r2.on('log', (l) => seen.push(l.message));
  r2.log('still shown');
  assert.deepEqual(seen, ['still shown']);
});

test('first frame: each run saves it; the usual time is the median of the benchmark’s last 10 good runs', () => {
  const t = tmp();
  const db = new ResultsDb(t.file);
  const sid = db.startSession('621.47', 'GPU');
  const base = { sessionId: sid, driverVersion: '621.47', benchName: 'FurMark', runIndex: 1, isWarmup: false, valid: true, startedAt: 1, avgFps: 34 };
  const key = 'furmark-gl@2560x1440~msaa=8,vram=12';
  assert.equal(db.usualFirstFrame(key), null, 'nothing yet');
  db.insertRun({ ...base, benchKey: key, firstFrameS: 13.8 });
  assert.equal(db.usualFirstFrame(key), 13.8);
  db.insertRun({ ...base, benchKey: key, firstFrameS: 13.2 });
  assert.equal(db.usualFirstFrame(key), 13.5, 'two runs: halfway');
  db.insertRun({ ...base, benchKey: key, firstFrameS: 60, valid: false, error: 'hang' });
  db.insertRun({ ...base, benchKey: key });
  db.insertRun({ ...base, benchKey: 'heaven@2560x1440', firstFrameS: 8 });
  assert.equal(db.usualFirstFrame(key), 13.5, 'failed runs, runs without it and other benchmarks don’t count');
  for (let i = 0; i < 10; i++) db.insertRun({ ...base, benchKey: key, firstFrameS: 20 + i });
  assert.equal(db.usualFirstFrame(key), 24.5, 'only the last 10');
  assert.equal(db.listRuns().find((r) => r.benchKey === 'heaven@2560x1440').firstFrameS, 8);
  db.close();
  t.done();
});

test('took longer than usual: against this benchmark’s usual first frame, or its video memory load', () => {
  const { slowTiming } = require('../main/runner.cjs');
  const furmark = (s) => ({ firstFrameS: s, recordingStopS: 2, eventLogS: 2.4, eventWaitS: 2 });
  // FurMark with 12 GB of video memory load on the user's PC: 13.2–16.2 s, every run.
  assert.equal(slowTiming(furmark(13.8), { usualS: 13.5 }), null);
  assert.equal(slowTiming(furmark(16.2), { usualS: 13.5 }), null);
  assert.equal(slowTiming(furmark(21), { usualS: 13.5 }), 'took longer than usual: first frame 21.0 s after launch (usually about 13.5 s)');
  // No earlier runs: 10 s, plus 1 s per GB of video memory load.
  assert.equal(slowTiming(furmark(13.8), { limitS: 22 }), null);
  assert.equal(slowTiming(furmark(23), { limitS: 22 }), 'took longer than usual: first frame 23.0 s after launch (usually under 22 s)');
  // A quick benchmark never warns under 10 s, however quick it usually is.
  assert.equal(slowTiming(furmark(9), { usualS: 3 }), null);
  assert.match(slowTiming(furmark(11), { usualS: 3 }), /first frame 11\.0 s after launch \(usually about 3\.0 s\)/);
});

test('log text: a heading, then time and message per line', () => {
  const text = logText([{ at: 0, message: 'a' }, { at: 1000, message: 'b' }], { driverVersion: '621.35', startedAt: 0 });
  const lines = text.split('\n');
  assert.match(lines[0], /^DriverDuel test on driver 621\.35, /);
  assert.equal(lines[1], '');
  assert.match(lines[2], /  a$/);
  assert.match(lines[3], /  b$/);
});

test('the changelog has this version’s notes, and every release so far', () => {
  const root = path.join(__dirname, '..');
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const entries = parseChangelog(fs.readFileSync(path.join(root, 'resources', 'changelog.md'), 'utf8'));
  assert.equal(entries[0].version, version, 'newest first, and it is this version');
  assert.deepEqual(entries.map((e) => e.version).slice(-4), ['1.0.6', '1.0.5', '1.0.4', '1.0.3']);
  for (const e of entries) assert.ok(e.lines.length > 0, `${e.version} has notes`);
});

test('What’s new: skipped versions newest first; nothing on a fresh install or once seen', () => {
  const entries = parseChangelog('# x\n\n## 1.0.9\n\n- nine\n\n## 1.0.8\n- eight\n## 1.0.7\n- seven\n## 1.0.6\n- six\n');
  assert.deepEqual(entries.map((e) => [e.version, e.lines]), [['1.0.9', ['- nine']], ['1.0.8', ['- eight']], ['1.0.7', ['- seven']], ['1.0.6', ['- six']]]);
  const v = (o) => whatsNew(entries, o).entries.map((e) => e.version);
  assert.deepEqual(v({ current: '1.0.9', seen: '1.0.7' }), ['1.0.9', '1.0.8']);
  assert.deepEqual(v({ current: '1.0.8', seen: '1.0.7' }), ['1.0.8'], 'never a version newer than this one');
  assert.deepEqual(v({ current: '1.0.9', seen: '1.0.9' }), []);
  assert.deepEqual(v({ current: '1.0.7', seen: null, hasResults: false }), [], 'fresh install');
  assert.deepEqual(v({ current: '1.0.7', seen: null, hasResults: true }), ['1.0.7'], 'updated from 1.0.6 or older');
  assert.equal(whatsNew(entries, { current: '1.0.9', seen: '1.0.7' }).seen, '1.0.9');
});

test('What’s new through the service: shown until Got it; a fresh install remembers its version at once', () => {
  const t = tmp();
  const db = new ResultsDb(t.file);
  const svc = Object.assign(Object.create(Service.prototype), { db, version: '1.0.7' });
  assert.deepEqual(svc.whatsNew().entries, [], 'fresh install');
  assert.equal(db.getSetting('whatsNewSeen'), '1.0.7');
  db.setSetting('whatsNewSeen', null);
  db.startSession('600.00', 'GPU'); // results from an older version
  assert.deepEqual(svc.whatsNew().entries.map((e) => e.version), ['1.0.7']);
  assert.deepEqual(svc.whatsNew().entries.map((e) => e.version), ['1.0.7'], 'still there until Got it');
  assert.deepEqual(svc.whatsNew({ seen: true }).entries, []);
  assert.deepEqual(svc.whatsNew().entries, []);
  assert.deepEqual(svc.whatsNew({ all: true }).entries.map((e) => e.version), ['1.0.7'], 'Settings → Updates shows it again');
  db.close();
  t.done();
});

test('build/notes.cjs writes the release notes from the changelog', () => {
  const { execFileSync } = require('node:child_process');
  const root = path.join(__dirname, '..');
  const file = path.join(root, 'build', 'release-notes.md');
  const before = fs.readFileSync(file, 'utf8');
  try {
    execFileSync(process.execPath, [path.join(root, 'build', 'notes.cjs')], { stdio: 'pipe' });
    const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const entry = parseChangelog(fs.readFileSync(path.join(root, 'resources', 'changelog.md'), 'utf8')).find((e) => e.version === version);
    assert.equal(fs.readFileSync(file, 'utf8'), `${entry.lines.join('\n')}\n`);
  } finally {
    fs.writeFileSync(file, before);
  }
});

test('notification words: the result when it finished, the reason when it didn’t', () => {
  assert.deepEqual(endNotice({ status: 'done', driverVersion: '621.35', summary: 'Test finished · 47 min · 12 counted runs · stress test passed' }),
    { title: 'Test finished · 621.35', body: '47 min · 12 counted runs · stress test passed' });
  const stopped = endNotice({ status: 'stopped', driverVersion: '621.35', note: 'FPS became capped part-way through the test, so it stopped there. Turn off V-Sync.', summary: 'Test stopped · 12 min · 4 counted runs' });
  assert.equal(stopped.title, 'Test stopped · 621.35');
  assert.equal(stopped.body, 'FPS became capped part-way through the test, so it stopped there.\n12 min · 4 counted runs');
  assert.equal(endNotice({ status: 'cancelled', note: 'Stopped by you', summary: 'Test stopped by you · 1 min' }).body, '1 min', 'no reason needed');
  assert.equal(endNotice({ status: 'error', note: 'x'.repeat(300), summary: 'Test ended with an error · 1 min' }).body.split('\n')[0].length, 158);
});

test('clicking the notification opens driverduel://test, and only that link shows Run test', () => {
  const xml = toastXml({ title: 'Test stopped · 621.35', body: 'FPS <capped> & "held" at 2\u2019s.\n12 min · 4 counted runs' });
  assert.equal(xml, '<toast activationType="protocol" launch="driverduel://test"><visual><binding template="ToastGeneric">'
    + '<text>Test stopped · 621.35</text><text>FPS &lt;capped&gt; &amp; &quot;held&quot; at 2’s.</text><text>12 min · 4 counted runs</text></binding></visual></toast>');
  assert.equal((toastXml({ title: 'Test finished · 1', body: '' }).match(/<text>/g) || []).length, 1, 'no empty lines');
  for (const ok of ['driverduel://test', 'driverduel://test/', 'DriverDuel://Test']) assert.equal(isShowTestLink(ok), true, ok);
  for (const no of ['driverduel://test/../x', 'driverduel://other', '--data-dir', 'x driverduel://test', undefined, null]) assert.equal(isShowTestLink(no), false, String(no));
});

test('the installer registers driverduel:// for the installed copy, and the uninstaller removes it', () => {
  const nsh = fs.readFileSync(path.join(__dirname, '..', 'build', 'installer.nsh'), 'utf8');
  assert.match(nsh, /!macro customInstall[\s\S]*WriteRegStr HKCU "Software\\Classes\\driverduel" "URL Protocol" ""[\s\S]*shell\\open\\command" "" '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" "%1"'[\s\S]*!macroend/);
  assert.match(nsh, /!macro customUnInstall[\s\S]*DeleteRegKey HKCU "Software\\Classes\\driverduel"[\s\S]*!macroend/);
});

// Windows' time sync moved the PC's clock back 5 s mid stress leg (2026-12-14 soak).
test('the test clock ignores jumps in the PC clock until a new test lines it up again', () => {
  const steady = require('../main/clock.cjs');
  const real = Date.now;
  try {
    steady.resync();
    const a = steady.now();
    assert.ok(Math.abs(a - real()) < 50, 'starts on the PC clock');
    Date.now = () => real() - 5000; // clock set back 5 s
    const b = steady.now();
    assert.ok(b >= a && b - a < 50, `kept counting: ${b - a} ms`);
    Date.now = () => real() + 3600000; // an hour forward
    assert.ok(steady.now() - a < 50, 'no hour-long jump');
    steady.resync(); // the next test starts
    assert.ok(Math.abs(steady.now() - Date.now()) < 50, 'lined up again');
  } finally {
    Date.now = real;
    steady.resync();
  }
});

test('every duration in the test code uses the steady clock (log and progress times stay on the PC clock)', () => {
  for (const f of ['runner.cjs', 'telemetry.cjs', 'foreground.cjs']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'main', f), 'utf8');
    const wall = src.split('\n').filter((l) => l.includes('Date.now()'));
    if (f === 'runner.cjs') assert.deepEqual(wall.map((l) => l.trim()), ['const at = Date.now();', 'const at = Date.now();']);
    else assert.deepEqual(wall, [], f);
  }
});
