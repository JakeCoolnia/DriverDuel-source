'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TOOL_DOWNLOADS, downloadUrl } = require('../main/tools.cjs');

test('download links: one official https page for every tool the app looks for', () => {
  assert.deepEqual(Object.keys(TOOL_DOWNLOADS).sort(), ['furmark', 'heaven', 'presentmon', 'sevenZip', 'superposition']);
  const hosts = { presentmon: 'github.com', furmark: 'www.geeks3d.com', heaven: 'benchmark.unigine.com', superposition: 'benchmark.unigine.com', sevenZip: 'www.7-zip.org' };
  for (const [k, d] of Object.entries(TOOL_DOWNLOADS)) {
    const u = new URL(d.url);
    assert.equal(u.protocol, 'https:', k);
    assert.equal(u.host, hosts[k], k);
    assert.ok(d.name && d.how, k);
  }
  assert.match(TOOL_DOWNLOADS.presentmon.url, /^https:\/\/github\.com\/GameTechDev\/PresentMon\//);
});

test('download links: only known tools; nothing from the window gets through', () => {
  assert.equal(downloadUrl('furmark'), 'https://www.geeks3d.com/furmark/downloads/');
  for (const bad of ['https://example.com', '__proto__', 'constructor', 'toString', '', 'FURMARK', undefined, null]) {
    assert.equal(downloadUrl(bad), null, String(bad));
  }
});
