'use strict';
// Updates install silently when the app closes, unless turned off in Settings.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createUpdater } = require('../main/updater.cjs');

// Like electron-updater's NsisUpdater: when a download finishes it sends
// 'update-downloaded', then sets up the install-on-close only if
// autoInstallOnAppQuit is on at that moment; as the app closes it installs
// silently (install(true, false)) if the flag is still on.
class FakeUpdater extends EventEmitter {
  constructor() { super(); this.autoInstallOnAppQuit = true; this.quitHandler = false; this.installs = []; }
  async checkForUpdates() { this.emit('checking-for-update'); }
  finishDownload(version) {
    this.emit('update-downloaded', { version });
    if (this.autoInstallOnAppQuit) this.quitHandler = true;
  }
  appCloses() { if (this.quitHandler && this.autoInstallOnAppQuit) this.installs.push({ silent: true, openAgain: false }); }
  quitAndInstall(silent, openAgain) { this.installs.push({ silent, openAgain }); }
}

const tick = () => new Promise((r) => setImmediate(r));
function make(setting) {
  const au = new FakeUpdater();
  const sent = [];
  const box = { on: setting, busy: false };
  const u = createUpdater({ app: { isPackaged: true, getVersion: () => '1.0.6' }, isBusy: () => box.busy, send: (s) => sent.push(s), installOnClose: () => box.on, autoUpdater: au });
  return { au, u, box, sent };
}

test('on (the default): a downloaded update installs silently when the app closes', async () => {
  const { au, u } = make(true);
  au.finishDownload('1.0.7');
  await tick();
  assert.equal(u.state().status, 'ready');
  au.appCloses();
  assert.deepEqual(au.installs, [{ silent: true, openAgain: false }]);
});

test('off: closing doesn’t install; Restart to update still does', async () => {
  const { au, u } = make(false);
  au.finishDownload('1.0.7');
  await tick();
  au.appCloses();
  assert.equal(au.installs.length, 0);
  u.install();
  await tick();
  assert.deepEqual(au.installs, [{ silent: true, openAgain: true }]);
});

test('turned off after the download: closing doesn’t install', async () => {
  const { au, u, box } = make(true);
  au.finishDownload('1.0.7');
  await tick();
  box.on = false;
  u.applySettings();
  au.appCloses();
  assert.equal(au.installs.length, 0);
  assert.equal(u.state().installOnClose, false);
});

test('turned on after the download: closing installs', async () => {
  const { au, u, box } = make(false);
  au.finishDownload('1.0.7');
  await tick();
  box.on = true;
  u.applySettings();
  au.appCloses();
  assert.equal(au.installs.length, 1);
});

test('never during a test: no install, no check', async () => {
  const { au, u, box } = make(true);
  au.finishDownload('1.0.7');
  await tick();
  box.busy = true;
  assert.throws(() => u.install(), /Finish or stop the test/);
  await assert.rejects(u.check(), /Not while a test is running/);
});
