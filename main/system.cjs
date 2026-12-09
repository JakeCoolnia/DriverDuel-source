'use strict';

const os = require('node:os');
const { spawnSync } = require('node:child_process');

let cached;

// Windows build with its update number (e.g. 26300.7019). The update number
// changes with every monthly Windows update, which can shift results.
function windowsBuild() {
  if (cached !== undefined) return cached;
  const build = os.release().split('.')[2] || os.release();
  let ubr = null;
  try {
    const r = spawnSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', 'UBR'], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
    const m = /UBR\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(r.stdout || '');
    if (m) ubr = parseInt(m[1], 16);
  } catch { /* build number alone */ }
  cached = ubr === null ? String(build) : `${build}.${ubr}`;
  return cached;
}

module.exports = { windowsBuild };
