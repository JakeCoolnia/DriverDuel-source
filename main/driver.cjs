'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, powershell, psQuote } = require('./proc.cjs');
const { fromWindowsDriverVersion, parseVersionFromFilename, normalizeVersion, compareVersions } = require('../shared/version.cjs');

// --- Installed driver -----------------------------------------------------

async function detectDriver() {
  const smi = await run('nvidia-smi.exe', ['--query-gpu=name,driver_version', '--format=csv,noheader'], { timeoutMs: 15000 });
  if (smi.code === 0) {
    const [name, version] = smi.stdout.split(/\r?\n/)[0].split(',').map((s) => s.trim());
    const v = normalizeVersion(version);
    if (v) return { gpuName: name, version: v, source: 'nvidia-smi' };
  }
  const ps = await powershell(
    "Get-CimInstance Win32_VideoController | Where-Object { $_.Name -match 'NVIDIA' } | Select-Object -First 1 Name, DriverVersion | ConvertTo-Json -Compress",
    { timeoutMs: 20000 },
  );
  if (ps.code === 0 && ps.stdout.trim()) {
    const o = JSON.parse(ps.stdout);
    const v = fromWindowsDriverVersion(o.DriverVersion);
    if (v) return { gpuName: o.Name, version: v, source: 'windows' };
  }
  return null;
}

// --- Signatures -------------------------------------------------------------

// Signature labels shown in the checklist.
//  nvidia   signed by NVIDIA
//  whql     driver files signed by Microsoft's hardware program (WHQL)
//  other    valid signature from someone else
//  unsigned no signature
//  broken   signed, but the file was changed after signing
//  unknown  signature present but Windows couldn't verify it
function classify(status, signer) {
  if (status === 'Valid') {
    if (/NVIDIA/i.test(signer || '')) return 'nvidia';
    if (/Microsoft Windows Hardware Compatibility Publisher/i.test(signer || '')) return 'whql';
    return 'other';
  }
  if (status === 'NotSigned') return 'unsigned';
  if (status === 'HashMismatch') return 'broken';
  return 'unknown';
}

function signerName(subject) {
  if (!subject) return null;
  const m = String(subject).match(/CN="?([^",]+)"?/);
  return m ? m[1] : subject;
}

const SIG_BATCH = 50; // files per check
const NO_7ZIP = '7-Zip not found';

async function signatures(files) {
  if (files.length === 0) return [];
  const list = files.map(psQuote).join(',');
  const script = `$r = foreach ($p in @(${list})) {
    $s = Get-AuthenticodeSignature -LiteralPath $p
    $v = (Get-Item -LiteralPath $p).VersionInfo.ProductVersion
    [pscustomobject]@{ Path = $p; Status = [string]$s.Status; Signer = $(if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null }); ProductVersion = $v }
  }
  ConvertTo-Json -InputObject @($r) -Compress`;
  const res = await powershell(script, { timeoutMs: 60000 + files.length * 20000 });
  if (res.code !== 0 || !res.stdout.trim()) throw new Error(`Signature check failed: ${res.stderr.trim() || res.stdout.trim()}`);
  const parsed = JSON.parse(res.stdout);
  if (parsed.some((o) => !o.Status) && res.stderr.trim()) throw new Error(`Signature check failed: ${res.stderr.trim().split(/\r?\n/)[0]}`);
  return parsed.map((o) => ({
    path: o.Path, status: o.Status, signer: signerName(o.Signer), label: classify(o.Status, o.Signer), productVersion: o.ProductVersion,
  }));
}

// Read (never run) the driver catalogs inside an NVIDIA package with 7-Zip
// and check their signatures. Catalogs vouch for every driver file.
async function driverFileSignature(installer, sevenZip) {
  if (!sevenZip) return { label: 'not-checked', signer: NO_7ZIP };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gdt-cat-'));
  try {
    const x = await run(sevenZip, ['e', installer, `-o${tmp}`, 'Display.Driver\\*.cat', '-y', '-bso0', '-bsp0'], { timeoutMs: 180000 });
    const cats = fs.readdirSync(tmp).filter((f) => f.toLowerCase().endsWith('.cat')).map((f) => path.join(tmp, f));
    if (cats.length === 0) {
      return { label: 'not-found', signer: x.code === 0 ? 'No driver catalogs in package' : 'Could not read package' };
    }
    const sigs = await signatures(cats);
    // The weakest catalog decides the label.
    const order = ['broken', 'unsigned', 'unknown', 'other', 'whql', 'nvidia'];
    const worst = sigs.reduce((w, s) => (order.indexOf(s.label) < order.indexOf(w.label) ? s : w), sigs[0]);
    return { label: worst.label, signer: worst.signer };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// --- Driver folder checklist -------------------------------------------------

function listExes(dir, depth = 2) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name.toLowerCase().endsWith('.exe')) out.push(full);
    else if (e.isDirectory() && depth > 0) out.push(...listExes(full, depth - 1));
  }
  return out;
}

/**
 * Scan a folder of driver installers. Only reads files; never runs them.
 * Cached per path + size + modified time.
 * @param {(entry) => void} [onDriverSig] called when a slow driver-file check finishes
 * @param {() => boolean} [isBusy] while true (a test or watch), no new driver-file check starts
 */
async function scanFolder(folder, db, sevenZip, onDriverSig, isBusy = () => false) {
  const files = listExes(folder).map((p) => {
    const st = fs.statSync(p);
    return { path: p, size: st.size, mtime: Math.round(st.mtimeMs) };
  });
  const fresh = [];
  const entries = [];
  for (const f of files) {
    const cached = db.getInstaller(f.path);
    if (cached && cached.size === f.size && cached.mtime === f.mtime) entries.push(fromRow(cached));
    else fresh.push(f);
  }
  // In batches: all of a big folder's paths don't fit on one command line.
  const sigs = [];
  for (let i = 0; i < fresh.length; i += SIG_BATCH) sigs.push(...await signatures(fresh.slice(i, i + SIG_BATCH).map((f) => f.path)));
  for (const f of fresh) {
    const s = sigs.find((x) => x.path === f.path) || {};
    const version = parseVersionFromFilename(f.path) || normalizeVersion(s.productVersion);
    const entry = {
      path: f.path, size: f.size, mtime: f.mtime, version,
      fileSig: s.label || 'unknown', fileSigner: s.signer || null, fileSigStatus: s.status || null,
      driverSig: version ? 'checking' : null, driverSigner: null,
    };
    db.upsertInstaller(entry);
    entries.push(entry);
  }

  // Files that aren't driver packages (no version) are left out.
  const drivers = entries.filter((e) => e.version).sort((a, b) => compareVersions(b.version, a.version));
  const skipped = entries.length - drivers.length;

  // Files saved as not checked because 7-Zip wasn't there are checked once it is.
  const pending = drivers.filter((e) => e.driverSig === 'checking' || !e.driverSig || (sevenZip && e.driverSig === 'not-checked' && e.driverSigner === NO_7ZIP));
  (async () => {
    for (const e of pending) {
      while (isBusy()) await new Promise((r) => { setTimeout(r, 5000).unref(); });
      try {
        const d = await driverFileSignature(e.path, sevenZip);
        e.driverSig = d.label;
        e.driverSigner = d.signer;
      } catch (err) {
        e.driverSig = 'not-checked';
        e.driverSigner = err.message;
      }
      db.upsertInstaller(e);
      if (onDriverSig) onDriverSig(e);
    }
  })();

  return { folder, drivers, skipped };
}

function fromRow(r) {
  return {
    path: r.path, size: r.size, mtime: r.mtime, version: r.version,
    fileSig: r.file_sig, fileSigner: r.file_signer, fileSigStatus: r.file_sig_status,
    driverSig: r.driver_sig, driverSigner: r.driver_signer,
  };
}

module.exports = { detectDriver, scanFolder, signatures, driverFileSignature, classify, listExes };
