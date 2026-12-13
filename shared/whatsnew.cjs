'use strict';

// "What's new" after an update: each version's notes from resources/changelog.md
// ("## 1.0.7" then its lines), and which ones to show.

const semver = (v) => String(v).split('.').map(Number);
function newer(a, b) {
  const x = semver(a);
  const y = semver(b);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// [{ version, lines: string[] }], in file order (newest first). Blank lines are dropped.
function parseChangelog(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const h = line.match(/^## (\d+\.\d+\.\d+)\s*$/);
    if (h) out.push({ version: h[1], lines: [] });
    else if (out.length && line.trim()) out[out.length - 1].lines.push(line.trim());
  }
  return out;
}

/**
 * The notes to show: every version after the last one shown, up to the one
 * running now, newest first. Nothing on a fresh install (nothing was seen
 * before and there are no results yet). An existing copy from before this
 * card (1.0.6 or older) counts as having seen 1.0.6.
 * @returns {{ entries, seen: string }} seen: the version to remember now
 */
function whatsNew(entries, { current, seen = null, hasResults = false }) {
  if (!seen && !hasResults) return { entries: [], seen: current };
  const from = seen || '1.0.6';
  return { entries: entries.filter((e) => newer(e.version, from) && !newer(e.version, current)), seen: current };
}

module.exports = { parseChangelog, whatsNew, newer };
