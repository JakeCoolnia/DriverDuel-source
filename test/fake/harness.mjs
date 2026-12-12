// Builds the fake tools and sets up a data folder that uses them.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { ResultsDb } = createRequire(import.meta.url)('../../main/db.cjs');
const CSC = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const TOOLS = ['presentmon', 'furmark', 'heaven', 'superposition', 'nvidia-smi'];

// Compiles stub.cs once and copies it under every tool's name.
export function buildBin() {
  const bin = mkdtempSync(path.join(os.tmpdir(), 'gdt-fakebin-'));
  const stub = path.join(bin, 'stub.exe');
  const r = spawnSync(CSC, ['-nologo', '-optimize', `-out:${stub}`, path.join(here, 'stub.cs')], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`Couldn't build the fake tools: ${r.stdout}${r.stderr}`);
  for (const t of TOOLS) copyFileSync(stub, path.join(bin, `${t}.exe`));
  copyFileSync(path.join(here, 'fake.cjs'), path.join(bin, 'fake.cjs'));
  return bin;
}

// Processes started from the fake folder, or fake scripts, still running.
export function leftovers(bin) {
  const q = bin.replace(/'/g, "''");
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.ExecutablePath -like '${q}*' -or $_.ExecutablePath -like '*gdt-fake-*heaven-bin*' -or $_.CommandLine -like '*${q}*fake.cjs*' -or $_.CommandLine -like '*heaven-bin*fake.cjs*') } | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.CommandLine }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => ({ pid: Number(l.split('|')[0]), cmd: l.slice(l.indexOf('|') + 1).replace(bin, '<bin>') }));
}

// A data folder whose settings point every tool at the fakes.
export function fakeDataDir(bin, name) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `gdt-fake-${name}-`));
  const db = new ResultsDb(path.join(dir, 'results.db'));
  db.setSetting('presentmonPath', path.join(bin, 'presentmon.exe'));
  db.setSetting('furmarkPath', path.join(bin, 'furmark.exe'));
  // Heaven gets a folder of its own: it writes its log (log.html) next to
  // itself, and scenarios running side by side mustn't read each other's.
  const heaven = path.join(dir, 'heaven-bin');
  mkdirSync(heaven);
  for (const f of ['heaven.exe', 'fake.cjs']) copyFileSync(path.join(bin, f), path.join(heaven, f));
  db.setSetting('heavenPath', path.join(heaven, 'heaven.exe'));
  db.setSetting('superpositionPath', path.join(bin, 'superposition.exe'));
  // A fixed resolution: by default it's the monitor's, which differs between PCs
  // (GitHub's test machines have a small virtual screen).
  db.setSetting('width', 2560);
  db.setSetting('height', 1440);
  db.close();
  return dir;
}

// Environment for the app so it finds the fakes (nvidia-smi through PATH).
export function fakeEnv(bin, dir, scenario) {
  return {
    ...process.env, FAKE_SCENARIO: scenario, FAKE_STATE: path.join(dir, 'state'), FAKE_NODE: process.execPath,
    PATH: `${bin};${process.env.PATH}`,
  };
}
