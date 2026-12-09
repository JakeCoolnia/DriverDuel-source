'use strict';

// Updates for the installed app (electron-updater), from the GitHub releases of
// JakeCoolnia/DriverDuel. They download in the background and install only when
// you press Restart to update: closing the app doesn't install them. Never
// during a test: no checks or installs while one runs. A copy built without a
// publish target has no resources/app-update.yml, so its updater stays off.

const fs = require('node:fs');
const path = require('node:path');

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 15 * 1000;

function createUpdater({ app, isBusy, send, log = () => {} }) {
  let autoUpdater = null;
  const configured = !!(app.isPackaged && process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, 'app-update.yml')));
  let state = {
    status: !app.isPackaged ? 'dev' : configured ? 'idle' : 'off',
    current: app.getVersion(),
    version: null,
    percent: null,
    message: null,
  };
  const set = (patch) => {
    state = { ...state, ...patch };
    send(state);
  };

  if (configured) {
    ({ autoUpdater } = require('electron-updater'));
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = false; // only with Restart to update
    autoUpdater.on('checking-for-update', () => set({ status: 'checking', message: null }));
    autoUpdater.on('update-available', (info) => set({ status: 'downloading', version: info.version, percent: 0 }));
    autoUpdater.on('update-not-available', () => set({ status: 'none', version: null, percent: null }));
    autoUpdater.on('download-progress', (p) => set({ status: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (info) => {
      set({ status: 'ready', version: info.version, percent: 100 });
      log(`Update ${info.version} downloaded; Restart to update installs it.`);
    });
    autoUpdater.on('error', (err) => set({ status: 'error', message: (err && err.message) || 'Update failed' }));
  }

  const check = async () => {
    if (!autoUpdater) throw new Error(state.status === 'dev' ? 'Updates work in the installed app.' : 'This copy has no update server set up yet.');
    if (isBusy()) throw new Error('Not while a test is running.');
    if (state.status === 'checking' || state.status === 'downloading' || state.status === 'ready') return state;
    await autoUpdater.checkForUpdates();
    return state;
  };

  let timer = null;
  const start = () => {
    if (!autoUpdater) return;
    // Quiet checks: skipped while a test runs, tried again later.
    const quiet = () => { if (!isBusy()) check().catch(() => {}); };
    setTimeout(quiet, FIRST_CHECK_MS).unref();
    timer = setInterval(quiet, CHECK_EVERY_MS);
    timer.unref();
  };

  const install = () => {
    if (state.status !== 'ready') throw new Error('No update is ready yet.');
    if (isBusy()) throw new Error('Finish or stop the test first.');
    // Silent install, then open the app again.
    setImmediate(() => autoUpdater.quitAndInstall(true, true));
    return true;
  };

  return { state: () => state, check, install, start, configured };
}

module.exports = { createUpdater };
