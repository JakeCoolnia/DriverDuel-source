'use strict';

// A desktop shortcut that opens the app as admin (Windows still asks with UAC
// each time). Made only when you press "Add desktop shortcut" in Settings.

const fs = require('node:fs');
const path = require('node:path');
const { powershell, psQuote } = require('./proc.cjs');

const NAME = 'DriverDuel.lnk';
// .lnk header: LinkFlags at offset 0x14; bit 0x2000 (byte 0x15, bit 0x20) is
// "run as administrator", the same box as Properties → Advanced in Explorer.
const RUN_AS_ADMIN_BYTE = 0x15;
const RUN_AS_ADMIN_BIT = 0x20;

// What the shortcut runs: the packaged app, or Electron with this folder while developing.
function launchTarget({ execPath, isPackaged, appPath }) {
  return isPackaged
    ? { target: execPath, args: '', workDir: path.dirname(execPath) }
    : { target: execPath, args: `"${appPath}"`, workDir: appPath };
}

async function desktopDir() {
  const r = await powershell("[Environment]::GetFolderPath('Desktop')", { timeoutMs: 15000 });
  const dir = r.stdout.trim();
  if (r.code !== 0 || !dir) throw new Error('Couldn’t find your desktop folder.');
  return dir;
}

async function shortcutPath(dir) {
  return path.join(dir || (await desktopDir()), NAME);
}

function hasAdminFlag(file) {
  try {
    const b = fs.readFileSync(file);
    return b.length > RUN_AS_ADMIN_BYTE && (b[RUN_AS_ADMIN_BYTE] & RUN_AS_ADMIN_BIT) !== 0;
  } catch {
    return false;
  }
}

// Make (or replace) the shortcut, then set its run-as-admin flag.
async function createShortcut(launch, dir) {
  const file = await shortcutPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { target, args, workDir } = launchTarget(launch);
  const script = `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psQuote(file)});
    $s.TargetPath = ${psQuote(target)}; $s.Arguments = ${psQuote(args)}; $s.WorkingDirectory = ${psQuote(workDir)};
    $s.IconLocation = ${psQuote(`${target},0`)}; $s.Description = 'DriverDuel (opens as admin)'; $s.Save()`;
  const r = await powershell(script, { timeoutMs: 30000 });
  if (r.code !== 0 || !fs.existsSync(file)) throw new Error(`Couldn’t make the shortcut: ${(r.stderr || '').trim() || `exit code ${r.code}`}`);
  const b = fs.readFileSync(file);
  b[RUN_AS_ADMIN_BYTE] |= RUN_AS_ADMIN_BIT;
  fs.writeFileSync(file, b);
  return { path: file, admin: hasAdminFlag(file) };
}

async function shortcutStatus(dir) {
  const file = await shortcutPath(dir);
  return { path: file, exists: fs.existsSync(file), admin: hasAdminFlag(file) };
}

module.exports = { createShortcut, shortcutStatus, launchTarget, hasAdminFlag, NAME };
