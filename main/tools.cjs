'use strict';

const fs = require('node:fs');
const path = require('node:path');

let PF = process.env.ProgramFiles || 'C:\\Program Files';
let PF86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

// Test hook (--program-files <dir>): look in <dir> and <dir>\x86 instead of
// the real Program Files folders. Windows resets the ProgramFiles variable
// for every 64-bit program, so tests can't redirect it any other way.
function setProgramFiles(dir) {
  PF = dir;
  PF86 = path.join(dir, 'x86');
}

function exists(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function versionOf(file) {
  const m = path.basename(file).match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

// Find PresentMon console builds (PresentMon-2.x.x-x64.exe) in a folder tree.
function findPresentMonIn(dir, depth = 2) {
  const found = [];
  for (const e of listDir(dir)) {
    const full = path.join(dir, e.name);
    if (e.isFile() && /^PresentMon.*x64\.exe$/i.test(e.name) && !/Service|Capture|Application/i.test(e.name)) found.push(full);
    else if (e.isDirectory() && depth > 0) found.push(...findPresentMonIn(full, depth - 1));
  }
  return found;
}

function newest(files) {
  return files.sort((a, b) => {
    const va = versionOf(a);
    const vb = versionOf(b);
    return vb[0] - va[0] || vb[1] - va[1] || vb[2] - va[2];
  })[0] || null;
}

function locatePresentMon(override, appToolsDir) {
  if (override && exists(override)) return { path: override, source: 'settings' };
  const candidates = [
    ...(appToolsDir ? findPresentMonIn(appToolsDir, 1) : []),
    ...findPresentMonIn(path.join(PF, 'Intel', 'PresentMon'), 3),
    ...findPresentMonIn(path.join(PF86, 'CapFrameX'), 2),
    ...findPresentMonIn(path.join(PF, 'CapFrameX'), 2),
  ];
  const best = newest(candidates);
  return best ? { path: best, source: 'auto' } : null;
}

function locateFurMark(override) {
  if (override && exists(override)) return { path: override, source: 'settings' };
  for (const base of [PF, PF86]) {
    const p = path.join(base, 'Geeks3D', 'FurMark2_x64', 'furmark.exe');
    if (exists(p)) return { path: p, source: 'auto' };
  }
  return null;
}

function locate7zip(override) {
  if (override && exists(override)) return { path: override, source: 'settings' };
  for (const base of [PF, PF86]) {
    const p = path.join(base, '7-Zip', '7z.exe');
    if (exists(p)) return { path: p, source: 'auto' };
  }
  return null;
}

function locateHeaven(override) {
  if (override && exists(override)) return { path: override, source: 'settings' };
  for (const base of [PF86, PF]) {
    const p = path.join(base, 'Unigine', 'Heaven Benchmark 4.0', 'bin', 'Heaven.exe');
    if (exists(p)) return { path: p, source: 'auto' };
  }
  return null;
}

function locateSuperposition(override) {
  if (override && exists(override)) return { path: override, source: 'settings' };
  for (const base of [PF, PF86]) {
    const p = path.join(base, 'Unigine', 'Superposition Benchmark', 'bin', 'superposition.exe');
    if (exists(p)) return { path: p, source: 'auto' };
  }
  return null;
}

// Where to get each tool: its official download page, opened in your own
// browser. The app never downloads or runs an installer itself. The
// installers put each program where the app looks for it; PresentMon is a
// single program file, so it's chosen with "Choose…".
const TOOL_DOWNLOADS = {
  presentmon: {
    name: 'PresentMon', url: 'https://github.com/GameTechDev/PresentMon/releases',
    how: 'Under the latest release, download the console program PresentMon-2.x.x-x64.exe (not the .msi), then use Choose… to pick it.',
  },
  furmark: {
    name: 'FurMark 2', url: 'https://www.geeks3d.com/furmark/downloads/',
    how: 'Download the Windows 64-bit installer and install it to its default folder.',
  },
  heaven: {
    name: 'Unigine Heaven 4.0', url: 'https://benchmark.unigine.com/heaven',
    how: 'Download the free edition and install it to its default folder.',
  },
  superposition: {
    name: 'Unigine Superposition', url: 'https://benchmark.unigine.com/superposition',
    how: 'Download the free edition and install it to its default folder.',
  },
  sevenZip: {
    name: '7-Zip', url: 'https://www.7-zip.org/download.html',
    how: 'Download the 64-bit Windows installer and install it to its default folder.',
  },
};

/** The download page for a tool, or null for anything else. */
function downloadUrl(which) {
  const d = Object.hasOwn(TOOL_DOWNLOADS, which) ? TOOL_DOWNLOADS[which] : null;
  return d ? d.url : null;
}

function locateAll(settings, appToolsDir) {
  return {
    presentmon: locatePresentMon(settings.presentmonPath, appToolsDir),
    furmark: locateFurMark(settings.furmarkPath),
    sevenZip: locate7zip(settings.sevenZipPath),
    heaven: locateHeaven(settings.heavenPath),
    superposition: locateSuperposition(settings.superpositionPath),
  };
}

module.exports = { locateAll, locatePresentMon, locateFurMark, locate7zip, TOOL_DOWNLOADS, downloadUrl, setProgramFiles };
