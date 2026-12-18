'use strict';
// Test folders in Temp are always removed: by the test, when the test process
// exits, or by a later run when an older one was killed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, removeDir, sweepStale } = require('./tmpdir.cjs');

test('tempDir makes a gdt- folder in Temp and removeDir removes it', () => {
  const dir = tempDir('tmpcheck');
  assert.match(path.basename(dir), /^gdt-tmpcheck-/);
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'b', 'x.txt'), 'x');
  assert.equal(removeDir(dir), true);
  assert.ok(!fs.existsSync(dir));
});

test('folders a test left behind go when its process exits, kept ones stay', () => {
  const lib = JSON.stringify(path.join(__dirname, 'tmpdir.cjs'));
  const code = `const t = require(${lib}); const a = t.tempDir('tmpexit'); const b = t.tempDir('tmpkeep'); t.keepDir(b);
    require('node:fs').writeFileSync(a + '/f.txt', 'f'); console.log(a + '|' + b); process.exit(1);`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  const [left, kept] = r.stdout.trim().split('|');
  assert.ok(left && !fs.existsSync(left), 'removed on exit');
  assert.ok(fs.existsSync(kept), 'kept to look into');
  removeDir(kept);
});

test('sweepStale removes old test folders and leaves recent ones', () => {
  const old = tempDir('tmpold');
  const fresh = tempDir('tmpfresh');
  const twoDaysAgo = new Date(Date.now() - 48 * 3600e3);
  fs.utimesSync(old, twoDaysAgo, twoDaysAgo);
  sweepStale(24);
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(fresh));
  removeDir(fresh);
});
