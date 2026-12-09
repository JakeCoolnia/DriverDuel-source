'use strict';
// The results folder moves from %APPDATA%\GPU Driver Tester to %APPDATA%\DriverDuel
// once, and never leaves results behind.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pickDataDir } = require('../main/datadir.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gdt-datadir-'));
const withResults = (dir) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'results.db'), 'db'); };

test('first start moves the old folder, with everything in it', () => {
  const appData = tmp();
  const old = path.join(appData, 'GPU Driver Tester');
  withResults(old);
  fs.writeFileSync(path.join(old, 'results.db-wal'), 'wal');
  const logs = [];
  const dir = pickDataDir(appData, { log: (m) => logs.push(m) });
  assert.equal(dir, path.join(appData, 'DriverDuel'));
  assert.equal(fs.readFileSync(path.join(dir, 'results.db'), 'utf8'), 'db');
  assert.ok(fs.existsSync(path.join(dir, 'results.db-wal')));
  assert.ok(!fs.existsSync(old));
  assert.match(logs[0], /Moved your results/);
});

test('later starts and new installs just use DriverDuel', () => {
  const appData = tmp();
  assert.equal(pickDataDir(appData), path.join(appData, 'DriverDuel')); // nothing yet
  withResults(path.join(appData, 'DriverDuel'));
  fs.mkdirSync(path.join(appData, 'GPU Driver Tester')); // a stray old folder is left alone
  assert.equal(pickDataDir(appData), path.join(appData, 'DriverDuel'));
  assert.ok(fs.existsSync(path.join(appData, 'GPU Driver Tester')));
});

test('if the old folder can’t be moved yet, it is used where it is', () => {
  const appData = tmp();
  const old = path.join(appData, 'GPU Driver Tester');
  withResults(old);
  const fsx = { ...fs, renameSync: () => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } };
  const logs = [];
  assert.equal(pickDataDir(appData, { fsx, log: (m) => logs.push(m) }), old);
  assert.match(logs[0], /EBUSY/);
  assert.equal(pickDataDir(appData), path.join(appData, 'DriverDuel')); // next start: moved
});

test('an empty DriverDuel folder never hides the old results', () => {
  const appData = tmp();
  const old = path.join(appData, 'GPU Driver Tester');
  withResults(old);
  fs.mkdirSync(path.join(appData, 'DriverDuel'));
  assert.equal(pickDataDir(appData), old);
  assert.ok(fs.existsSync(path.join(old, 'results.db')));
});
