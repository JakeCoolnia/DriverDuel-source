'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fromWindowsDriverVersion, parseVersionFromFilename, compareVersions, normalizeVersion } = require('../shared/version.cjs');

test('Windows driver version -> NVIDIA version', () => {
  assert.equal(fromWindowsDriverVersion('32.0.16.2124'), '621.24');
  assert.equal(fromWindowsDriverVersion('32.0.15.9144'), '591.44');
  assert.equal(fromWindowsDriverVersion('31.0.15.6094'), '560.94');
  assert.equal(fromWindowsDriverVersion('32.0.16.0010'), '600.10');
  assert.equal(fromWindowsDriverVersion('junk'), null);
  // Not NVIDIA's: Windows' own basic driver (seen in Windows Sandbox, where the card isn't there).
  assert.equal(fromWindowsDriverVersion('10.0.26100.1150'), null);
  assert.equal(fromWindowsDriverVersion('10.0.26100.1'), null);
  assert.equal(fromWindowsDriverVersion('31.0.101.1150'), null);
});

test('version from installer file names', () => {
  assert.equal(parseVersionFromFilename('626.10-desktop-win10-win11-64bit-international-dch-whql.exe'), '626.10');
  assert.equal(parseVersionFromFilename('C:\\Drivers\\NVIDIA 621.24 hotfix.exe'), '621.24');
  assert.equal(parseVersionFromFilename('GeForce_Hotfix_v625.98.exe'), '625.98');
  assert.equal(parseVersionFromFilename('DDU v18.0.9.1.exe'), null);
  assert.equal(parseVersionFromFilename('setup.exe'), null);
});

test('normalize and compare', () => {
  assert.equal(normalizeVersion(' 621.24 '), '621.24');
  assert.equal(normalizeVersion('626.10.0.0'), '626.10');
  assert.ok(compareVersions('626.10', '621.24') > 0);
  assert.ok(compareVersions('621.09', '621.24') < 0);
  assert.equal(compareVersions('621.24', '621.24'), 0);
});
