'use strict';
// Test folders in Temp. Every test makes its folders here, so they all share
// the gdt- prefix and are always removed:
// - removeDir() retries for a few seconds: on Windows a just-closed app (and
//   its helper processes) can still hold files for a moment, and a single try
//   left empty folders behind.
// - Folders a test didn't remove itself (it failed, or threw first) go when
//   the test process exits.
// - sweepStale() removes test folders left by older runs that were killed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PREFIX = 'gdt-';
const made = new Set();
const keep = new Set();

function tempDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${PREFIX}${name}-`));
  made.add(dir);
  return dir;
}

function removeDir(dir, { quiet = false } = {}) {
  made.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    return true;
  } catch (e) {
    if (!quiet) console.warn(`  (couldn't remove ${dir}: ${e.code || e.message})`);
    return false;
  }
}

// Leave a folder in place on exit, to look into a failure. sweepStale() still
// removes it a day later.
function keepDir(dir) {
  made.delete(dir);
  keep.add(dir);
}

// Test folders older than maxHours (a killed run never removes its own).
// Recent ones are left alone: another test run may still be using them.
function sweepStale(maxHours = 24) {
  const tmp = os.tmpdir();
  const cutoff = Date.now() - maxHours * 3600e3;
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(tmp); } catch { return 0; }
  for (const n of names) {
    if (!n.startsWith(PREFIX)) continue;
    const dir = path.join(tmp, n);
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
    } catch { continue; }
    if (removeDir(dir, { quiet: true })) removed++;
  }
  return removed;
}

process.on('exit', () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* still in use */ }
  }
});

module.exports = { tempDir, removeDir, keepDir, sweepStale, PREFIX };
