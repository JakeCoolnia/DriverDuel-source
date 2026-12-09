'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ResultsDb } = require('../main/db.cjs');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdt-db-'));
  return { db: new ResultsDb(path.join(dir, 'r.db')), dir };
}

test('settings round-trip', () => {
  const { db, dir } = tmpDb();
  db.setSetting('baseline', '621.24');
  db.setSetting('selectedBenchmarks', ['a', 'b']);
  assert.equal(db.getSetting('baseline'), '621.24');
  assert.deepEqual(db.getSetting('selectedBenchmarks'), ['a', 'b']);
  db.setSetting('baseline', null);
  assert.equal(db.getSetting('baseline', 'x'), 'x');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('runs keep their metrics and raw frame times', () => {
  const { db, dir } = tmpDb();
  const sid = db.startSession('621.24', 'RTX 5080');
  const id = db.insertRun({
    sessionId: sid, driverVersion: '621.24', benchKey: 'fm@2560x1440', benchName: 'FurMark', runIndex: 1,
    isWarmup: false, valid: true, startedAt: Date.now(), avgFps: 250.5, p1Low: 200, frameTimes: [4, 4.5, 5],
  });
  const runs = db.listRuns();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].avgFps, 250.5);
  assert.equal(runs[0].isWarmup, false);
  assert.equal(runs[0].valid, true);
  assert.deepEqual(db.frameTimes(id), [4, 4.5, 5]);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a session whose driver changed has none of its runs counted', () => {
  const { db, dir } = tmpDb();
  const sid = db.startSession('621.24', 'RTX 5080');
  db.insertRun({ sessionId: sid, driverVersion: '621.24', benchKey: 'k', benchName: 'k', runIndex: 1, isWarmup: false, valid: true, startedAt: 1 });
  db.invalidateSession(sid, 'Driver changed');
  const [r] = db.listRuns();
  assert.equal(r.valid, false);
  assert.equal(r.error, 'Driver changed');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
