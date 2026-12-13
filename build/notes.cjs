'use strict';

// Before every build (npm "predist"): build/release-notes.md, the text of the
// GitHub release and of latest.yml, is the changelog's section for this version.
const fs = require('node:fs');
const path = require('node:path');
const { parseChangelog } = require('../shared/whatsnew.cjs');

const root = path.join(__dirname, '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const entry = parseChangelog(fs.readFileSync(path.join(root, 'resources', 'changelog.md'), 'utf8')).find((e) => e.version === version);
if (!entry) {
  console.error(`resources/changelog.md has no "## ${version}" section. Write this version's notes there first.`);
  process.exit(1);
}
fs.writeFileSync(path.join(__dirname, 'release-notes.md'), `${entry.lines.join('\n')}\n`);
console.log(`build/release-notes.md: the notes for ${version}`);
