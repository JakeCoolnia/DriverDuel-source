'use strict';

// NVIDIA driver versions look like "626.10". Windows reports the same driver
// as "32.0.16.2610": the last five digits of the last two groups are the
// NVIDIA version (1 62610 -> 626.10).

function fromWindowsDriverVersion(winVersion) {
  const parts = String(winVersion || '').trim().split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const digits = (parts[2] + parts[3].padStart(4, '0')).slice(-5);
  if (digits.length !== 5) return null;
  return `${Number(digits.slice(0, 3))}.${digits.slice(3)}`;
}

function parseVersionFromFilename(name) {
  const base = String(name || '').split(/[\\/]/).pop();
  const m = base.match(/(?:^|[^\d.])(\d{3})\.(\d{2})(?![\d])/);
  return m ? `${m[1]}.${m[2]}` : null;
}

function normalizeVersion(v) {
  const m = String(v || '').trim().match(/^(\d{3})\.(\d{2})/);
  return m ? `${m[1]}.${m[2]}` : null;
}

function compareVersions(a, b) {
  const [a1, a2] = String(a).split('.').map(Number);
  const [b1, b2] = String(b).split('.').map(Number);
  return a1 - b1 || a2 - b2;
}

module.exports = { fromWindowsDriverVersion, parseVersionFromFilename, normalizeVersion, compareVersions };
