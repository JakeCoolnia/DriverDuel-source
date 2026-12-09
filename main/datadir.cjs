'use strict';

// Where results live: %APPDATA%\DriverDuel. Until 1.0.4 the app was called GPU
// Driver Tester and kept them in %APPDATA%\GPU Driver Tester, so the first start
// moves that folder across (one rename, so it's all or nothing). If it can't be
// moved (open in another program), this start uses it where it is and the next
// start tries again: results are never split or left behind.

const fs = require('node:fs');
const path = require('node:path');

const NAME = 'DriverDuel';
const OLD_NAME = 'GPU Driver Tester';

function pickDataDir(appData, { fsx = fs, log = () => {} } = {}) {
  const now = path.join(appData, NAME);
  const old = path.join(appData, OLD_NAME);
  const hasResults = (d) => fsx.existsSync(path.join(d, 'results.db'));
  if (hasResults(now) || !fsx.existsSync(old)) return now;
  if (!fsx.existsSync(now)) {
    try {
      fsx.renameSync(old, now);
      log(`Moved your results from ${old} to ${now}.`);
      return now;
    } catch (err) {
      log(`Couldn’t move ${old} yet (${err.code || err.message}); using it where it is.`);
      return old;
    }
  }
  // A DriverDuel folder without results next to the old one with results: keep
  // using the old one rather than start empty.
  return old;
}

module.exports = { pickDataDir, NAME, OLD_NAME };
