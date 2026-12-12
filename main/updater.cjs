'use strict';

// Updates for the installed app (electron-updater), from the GitHub releases of
// JakeCoolnia/DriverDuel. They download in the background and, unless turned
// off in Settings, install silently when the app closes: no installer window,
// and the app doesn't open again by itself (it runs as admin, so opening it
// would bring up Windows' admin prompt). Restart to update installs one
// straight away. Never during a test: no checks or installs while one runs. A
// copy built without a publish target has no resources/app-update.yml, so its
// updater stays off.

const fs = require('node:fs');
const path = require('node:path');

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 15 * 1000;

// `autoUpdater`: only for tests, a stand-in for electron-updater's.
function createUpdater({ app, isBusy, send, log = () => {}, installOnClose = () => true, autoUpdater: given = null }) {
  let autoUpdater = null;
  const configured = !!given || !!(app.isPackaged && process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, 'app-update.yml')));
  let state = {
    status: !app.isPackaged ? 'dev' : configured ? 'idle' : 'off',
    current: app.getVersion(),
    version: null,
    percent: null,
    message: null,
    installOnClose: !!installOnClose(),
  };
  const set = (patch) => {
    state = { ...state, ...patch };
    send(state);
  };

  if (configured) {
    autoUpdater = given || require('electron-updater').autoUpdater;
    autoUpdater.autoDownload = true;
    // On while downloading, so electron-updater sets up the install-on-close
    // when the download finishes; then the setting decides (applySettings).
    // It reads the flag again as the app closes.
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => set({ status: 'checking', message: null }));
    autoUpdater.on('update-available', (info) => set({ status: 'downloading', version: info.version, percent: 0 }));
    autoUpdater.on('update-not-available', () => set({ status: 'none', version: null, percent: null }));
    autoUpdater.on('download-progress', (p) => set({ status: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (info) => {
      set({ status: 'ready', version: info.version, percent: 100 });
      setImmediate(applySettings); // after electron-updater has set up the install-on-close
      log(`Update ${info.version} downloaded; it installs ${installOnClose() ? 'when the app closes, or now with' : 'with'} Restart to update.`);
    });
    autoUpdater.on('error', (err) => set({ status: 'error', message: (err && err.message) || 'Update failed' }));
  }

  // Called when settings change.
  function applySettings() {
    const on = !!installOnClose();
    if (autoUpdater && state.status === 'ready') autoUpdater.autoInstallOnAppQuit = on;
    if (on !== state.installOnClose) set({ installOnClose: on });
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

  return { state: () => state, check, install, start, applySettings, configured };
}

module.exports = { createUpdater };
