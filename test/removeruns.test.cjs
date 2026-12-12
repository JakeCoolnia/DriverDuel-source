'use strict';
// Leaving out a run (kept and listed, not in the scores or charts) and deleting
// runs or whole tests for good.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ResultsDb } = require('../main/db.cjs');
const { Service } = require('../main/service.cjs');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdt-remove-'));
  const db = new ResultsDb(path.join(dir, 'r.db'));
  const add = (session, i, fps) => db.insertRun({
    sessionId: session, driverVersion: '600.00', benchKey: 'a', benchName: 'A', runIndex: i, isWarmup: false, valid: true,
    startedAt: Date.now() + i, avgFps: fps, p1Low: fps * 0.9, p01Low: fps * 0.8, frameTimes: [10, 10, 11],
  });
  const t1 = db.startSession('600.00', 'GPU');
  const r = [add(t1, 1, 100), add(t1, 2, 101), add(t1, 3, 40)]; // run 3: something else was using the PC
  const t2 = db.startSession('600.00', 'GPU');
  const r2 = [add(t2, 1, 99)];
  // The service's own methods, on this database (no tools, no PC checks).
  const svc = Object.assign(Object.create(Service.prototype), { db });
  const done = () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { db, svc, t1, t2, r, r2, done };
}

test('a left-out run stays listed but isn’t counted; counting it again brings it back', () => {
  const { db, svc, r, r2, t1, done } = setup();
  assert.equal(svc.setRunLeftOut(r[2], true), true);
  assert.deepEqual(svc.scoringRuns().map((x) => x.id).sort(), [r[0], r[1], ...r2].sort());
  const listed = svc.runsFor('600.00');
  assert.equal(listed.length, 4, 'still listed');
  assert.equal(listed.find((x) => x.id === r[2]).leftOut, true);
  assert.equal(db.frameTimes(r[2]).length, 3, 'its frames are kept');
  assert.equal(svc.testsFor('600.00').find((t) => t.id === t1).counted, 2);
  svc.setRunLeftOut(r[2], false);
  assert.equal(svc.scoringRuns().length, 4);
  assert.equal(svc.setRunLeftOut(9999, true), false);
  done();
});

test('deleting a run removes it and its frames; a stability event during it is kept', () => {
  const { db, svc, r, done } = setup();
  db.insertStabilityEvents([{ driverVersion: '600.00', perfRunId: r[2], at: Date.now(), kind: 'tdr', severity: 'fail', message: 'driver reset' }]);
  assert.equal(svc.deleteRun(r[2]), true);
  assert.equal(db.getRun(r[2]), null);
  assert.deepEqual(db.frameTimes(r[2]), []);
  const ev = db.listStabilityEvents('600.00');
  assert.equal(ev.length, 1, 'the crash still counts against the driver');
  assert.equal(ev[0].perfRunId, null);
  assert.equal(svc.deleteRun(r[2]), false, 'already gone');
  done();
});

test('deleting a test removes its runs and the test, and leaves other tests alone', () => {
  const { db, svc, t1, t2, r2, done } = setup();
  assert.equal(svc.deleteTest(t1), 3);
  assert.deepEqual(db.listRuns().map((x) => x.id), r2);
  assert.deepEqual(db.listSessions().map((s) => s.id), [t2]);
  done();
});

test('a test that also ran a stability test keeps its stability results', () => {
  const { db, svc, t1, done } = setup();
  db.startStabilityLeg({ sessionId: t1, driverVersion: '600.00', benchKey: 'furmark-gl', benchName: 'FurMark', preset: 'quick', plannedS: 600, startedAt: Date.now() });
  svc.deleteTest(t1);
  assert.equal(db.listRuns().filter((x) => x.sessionId === t1).length, 0);
  assert.ok(db.listSessions().some((s) => s.id === t1), 'the test stays for its stability legs');
  assert.equal(db.listStabilityLegs('600.00').length, 1);
  done();
});
