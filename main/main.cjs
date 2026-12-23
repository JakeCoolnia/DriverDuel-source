'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, dialog, screen, shell, powerMonitor, powerSaveBlocker, clipboard, Notification } = require('electron');
const { Service } = require('./service.cjs');
const { powershell, psQuote } = require('./proc.cjs');
const { downloadUrl, setProgramFiles } = require('./tools.cjs');
const shortcut = require('./shortcut.cjs');
const { createUpdater } = require('./updater.cjs');
const { pickDataDir } = require('./datadir.cjs');
const { endNotice, watchNotice, logText, toastXml, linkPage, isInstalledCopy } = require('../shared/notify.cjs');
let updater = null;

// The installed app refuses to start with Chromium's remote-debugging switches:
// it runs as admin, so they would let any other program on this PC drive it with
// admin rights. (Node's inspect switches are already off in the build's fuses.)
// Development copies, which the tests use, still allow them.
const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address'];
if (app.isPackaged && DEBUG_SWITCHES.some((s) => app.commandLine.hasSwitch(s))) {
  console.error('[security] DriverDuel does not start with remote debugging switches.');
  process.exit(1);
}

const isCli = process.argv.includes('--cli');

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

// A separate data folder (tests, screenshots) also gets its own browser data
// and single-instance lock, so it never touches or blocks your real copy.
if (argValue('--data-dir')) app.setPath('userData', path.resolve(argValue('--data-dir')));
// %APPDATA%\DriverDuel, moved across from the old name on first start (datadir.cjs).
else app.setPath('userData', pickDataDir(app.getPath('appData'), { log: (m) => console.log(m) }));

function primaryResolution() {
  const d = screen.getPrimaryDisplay();
  // Test hook (command line only): --refresh-hz <n> sets the screen's refresh
  // rate; 0 = unknown, as on a PC where Windows doesn't say.
  const hz = argValue('--refresh-hz');
  const refreshHz = hz != null ? (Number(hz) > 0 ? Number(hz) : null) : d.displayFrequency || null;
  return { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor), refreshHz };
}

function makeService() {
  if (argValue('--program-files')) setProgramFiles(path.resolve(argValue('--program-files')));
  const svc = new Service({
    dataDir: argValue('--data-dir') || app.getPath('userData'),
    appToolsDir: path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '..'), 'tools'),
    defaultResolution: primaryResolution(),
  });
  svc.packaged = app.isPackaged;
  svc.version = app.getVersion();
  // Test hooks (command-line arguments only). Which program has the active
  // window and which use the GPU, from a file (see foreground.cjs
  // fakeMonitor), so tests never move the real focus; and starting tests
  // without admin rights (fake tools only).
  const fakeForeground = argValue('--fake-foreground');
  if (fakeForeground) {
    const schedule = JSON.parse(fs.readFileSync(fakeForeground, 'utf8'));
    svc.runner.startMonitor = () => require('./foreground.cjs').fakeMonitor(schedule);
  }
  if (process.argv.includes('--pretend-admin')) svc.elevated = true;
  // A watch's trace saved to a file, to try changed rules on (test/tools/replay-trace.cjs).
  if (argValue('--save-trace')) svc.watcher.saveTrace = path.resolve(argValue('--save-trace'));
  return svc;
}

// While a test runs, the PC and the screen are kept awake: a screen turning
// off caps or stops a benchmark, and sleep stops it. Nothing in Windows'
// power settings changes; the request ends with the test. Sleep forced
// anyway is noted, and the run it interrupted doesn't count.
function keepAwakeDuringTests(runner) {
  let id = null;
  runner.on('progress', (p) => {
    if (p.phase === 'start' && id === null) id = powerSaveBlocker.start('prevent-display-sleep');
    if (p.phase === 'end' && id !== null) { powerSaveBlocker.stop(id); id = null; }
  });
  powerMonitor.on('suspend', () => runner.noteSleep());
  // Test hook: --fake-sleep-after <s> acts as if the PC slept that long into a test.
  const fake = Number(argValue('--fake-sleep-after'));
  if (fake > 0) runner.once('progress', () => setTimeout(() => runner.noteSleep(), fake * 1000));
  // Test hook: --fake-clock-jump <s>@<after s> moves the PC's clock by <s> seconds
  // that long into a test, as Windows' time sync does (main/clock.cjs).
  const jump = /^([+-]?\d+(?:\.\d+)?)@(\d+(?:\.\d+)?)$/.exec(argValue('--fake-clock-jump') || '');
  if (jump) {
    runner.once('progress', () => setTimeout(() => {
      const real = Date.now;
      const by = Number(jump[1]) * 1000;
      Date.now = () => real() + by;
    }, Number(jump[2]) * 1000));
  }
}

// --- Command-line mode (used for testing; output goes to a file because a
// GUI app on Windows has no console) ------------------------------------------
async function runCli() {
  const out = argValue('--out') || path.join(app.getPath('userData'), 'cli-output.jsonl');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, '');
  const write = (type, data) => fs.appendFileSync(out, JSON.stringify({ type, at: new Date().toISOString(), ...data }) + '\n');
  let code = 0;
  try {
    const svc = makeService();
    keepAwakeDuringTests(svc.runner);
    if (argValue('--notify-log')) notifyAtEnd(svc);
    svc.recovered = await svc.recoverUnfinished();
    if (svc.recovered.length) write('recovered', { legs: svc.recovered });
    const st = await svc.state();
    write('state', { driver: st.driver, elevated: st.elevated, tools: st.tools, settings: st.settings });
    if (argValue('--scan')) {
      svc.updateSettings({ driverFolder: argValue('--scan') });
      const res = await svc.scanDrivers((e) => write('driver-sig', e));
      write('scan', res);
      // Wait for the slow driver-file checks.
      const waitMs = Number(argValue('--scan-wait') || 0) * 1000;
      if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    }
    const bench = argValue('--bench');
    const stability = argValue('--stability'); // a preset name, or seconds per leg
    if (bench || stability) {
      const patch = {};
      if (argValue('--debug-freeze')) patch.debugFreezeAfterS = Number(argValue('--debug-freeze'));
      if (argValue('--no-draw-s')) patch.noDrawS = Number(argValue('--no-draw-s'));
      if (argValue('--retry-s')) patch.screenRetryS = Number(argValue('--retry-s'));
      if (stability && /^\d+$/.test(stability)) patch.stabilityLegS = Number(stability);
      else if (stability) patch.stabilityPreset = stability;
      if (argValue('--duration')) patch.runDurationS = Number(argValue('--duration'));
      if (argValue('--warmup')) patch.warmupDurationS = Number(argValue('--warmup'));
      if (argValue('--runs')) patch.minRuns = Number(argValue('--runs'));
      if (argValue('--width')) patch.width = Number(argValue('--width'));
      if (argValue('--height')) patch.height = Number(argValue('--height'));
      if (process.argv.includes('--stress-heaven')) patch.stressHeaven = true;
      const s = { ...svc.testSettings(), stabilityPreset: null, ...patch };
      // Test hooks (command-line only): Event Log entries from a file instead
      // of Windows (each [{ afterS, kind, severity, message }] is reported once,
      // by the first check after it's due; { unreadable: true } fails every
      // check), and pressing Stop after some seconds.
      const fakeEvents = argValue('--fake-events');
      if (fakeEvents) {
        const t0 = Date.now();
        const pending = JSON.parse(fs.readFileSync(fakeEvents, 'utf8'));
        svc.runner.readEvents = async (fromMs, toMs) => {
          if (pending.some((e) => e.unreadable)) throw new Error('unreadable (test)');
          const due = pending.filter((e) => !e.sent && t0 + e.afterS * 1000 <= toMs);
          for (const e of due) e.sent = true;
          return due.map(({ afterS, sent: _sent, ...e }) => ({ source: 'test', eventId: 0, ...e, at: Math.max(fromMs + 1, Math.min(toMs - 1, t0 + afterS * 1000)) }));
        };
      }
      // Test hook: Windows Update / Defender entries from a file instead of the
      // Event Log ([{ afterS, kind, phase }], seconds after the first run starts).
      const fakeActivity = argValue('--fake-activity');
      if (fakeActivity) {
        let t0 = null;
        svc.runner.on('progress', (p) => { if (p.phase === 'run' && t0 === null) t0 = Date.now(); });
        const list = JSON.parse(fs.readFileSync(fakeActivity, 'utf8'));
        svc.runner.readActivity = async () => list.map(({ afterS, ...e }) => ({ ...e, at: (t0 ?? Date.now()) + afterS * 1000 }));
      }
      if (argValue('--cancel-after')) setTimeout(() => svc.runner.cancel(), Number(argValue('--cancel-after')) * 1000);
      // Measuring deep tracing's cost (1.1.0): --deep-tests light|full turns it on for these runs.
      const deep = argValue('--deep-tests');
      if (deep === 'light' || deep === 'full') { svc.runner.deepTests = () => true; svc.runner.deepFlags = deep; }
      svc.runner.on('log', (l) => write('log', l));
      // Live FPS every few seconds (every tick would flood the file).
      let lastLive = 0;
      svc.runner.on('progress', (p) => {
        if (p.phase !== 'live') return write('progress', p);
        if (p.at - lastLive >= 5000) { lastLive = p.at; write('live', p); }
      });
      svc.runner.on('run', (r) => write('run', r));
      svc.runner.on('stability', (r) => write('stability', r));
      const res = await svc.runner.start(bench ? bench.split(',') : [], s);
      write('session', res);
      if (stability) {
        const v = st.driver && st.driver.version;
        if (v) write('stability-summary', svc.stabilityFor(v));
      }
    }
    if (process.argv.includes('--leaderboard')) write('leaderboard', svc.leaderboard());
  } catch (err) {
    write('error', { message: err.message, stack: err.stack });
    code = 1;
  }
  write('exit', { code });
  app.exit(code);
}

// --- Window -------------------------------------------------------------------
let win = null;
let svc = null;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#111315',
    title: 'DriverDuel',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // Started by a click on a notification: open on its page (Run test, or Stutter Detection).
  win.webContents.once('did-finish-load', () => {
    if (pageOnLoad) { send('app:showPage', pageOnLoad); pageOnLoad = null; }
  });

  // Development aid: --screenshot <file.png> [--page name] saves the window and quits.
  const shot = argValue('--screenshot');
  if (shot) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 2500));
      const page = argValue('--page');
      if (page) {
        await win.webContents.executeJavaScript(`document.querySelector('[data-page="${page.replace(/[^a-z]/g, '')}"]').click()`);
        await new Promise((r) => setTimeout(r, 800));
      }
      const expand = argValue('--expand');
      if (expand) {
        await win.webContents.executeJavaScript(`(document.querySelector('[data-expand="${expand.replace(/[^0-9.]/g, '')}"]') || {click(){}}).click()`);
        await new Promise((r) => setTimeout(r, 1200));
      }
      const img = await win.webContents.capturePage();
      fs.writeFileSync(shot, img.toPNG());
      app.quit();
    });
  }

  // Checking an installed copy: --smoke-test <file.json> opens every page,
  // writes what it found (version, data folder, database, tools, errors) and quits.
  const smoke = argValue('--smoke-test');
  if (smoke) {
    const errors = [];
    win.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(String(e.message)); });
    win.webContents.on('render-process-gone', (_e, d) => errors.push(`window process gone: ${d.reason}`));
    win.webContents.once('did-finish-load', async () => {
      const out = { version: app.getVersion(), packaged: app.isPackaged, dataDir: app.getPath('userData'), elevated: !!svc.elevated, pages: {} };
      try {
        out.runs = svc.db.listRuns().length;
        // Since 1.0.7: each run's method (filled in from start_how for older runs), the test log table, What's new.
        const q = (sql) => svc.db.db.prepare(sql).get().n;
        out.methodsSet = q('SELECT COUNT(*) n FROM runs WHERE method IS NOT NULL');
        out.methodsWrong = q("SELECT COUNT(*) n FROM runs WHERE method IS NOT CASE WHEN start_how = 'steady' THEN 2 ELSE 1 END");
        out.logTable = q("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name = 'session_logs'") === 1;
        // Since 1.1.0: watched games, and each run's screen refresh rate and deep-trace result.
        out.watchTable = q("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table' AND name = 'watches'") === 1;
        out.runColumns110 = q("SELECT COUNT(*) n FROM pragma_table_info('runs') WHERE name IN ('refresh_hz', 'deep', 'pacing', 'detect_v')") === 4;
        out.tools = Object.fromEntries(Object.entries((await svc.state()).tools || {}).map(([k, t]) => [k, !!(t && t.path)]));
        await new Promise((r) => setTimeout(r, 2000));
        out.whatsNewCard = await win.webContents.executeJavaScript("document.querySelector('#whatsnew h2')?.textContent || null");
        for (const page of ['intro', 'leaderboard', 'stutters', 'test', 'drivers', 'settings']) {
          out.pages[page] = await win.webContents.executeJavaScript(`(async () => {
            document.querySelector('[data-page="${page}"]').click();
            await new Promise((r) => setTimeout(r, 600));
            // Stutter Detection loads its code when first opened.
            for (let i = 0; i < 20 && '${page}' === 'stutters' && !document.querySelector('#watch-card'); i++) await new Promise((r) => setTimeout(r, 250));
            const el = document.getElementById('page-${page}');
            return !!el && el.classList.contains('active') && el.textContent.trim().length > 20;
          })()`);
        }
      } catch (err) {
        errors.push(err.message);
      }
      out.errors = errors;
      out.ok = errors.length === 0 && Object.values(out.pages).every(Boolean);
      fs.writeFileSync(smoke, JSON.stringify(out, null, 2));
      app.quit();
    });
  }
}

// "Test finished" in Windows' notifications (Settings → Notifications in the
// app turns it off). Clicking it, as it pops up or later in the notification
// centre, opens driverduel://test: Windows asks for admin rights, and the copy
// that starts hands the link to the open window, which comes back on Run test
// (or, with none open, it opens there). See shared/notify.cjs for why.
// Test hook: --notify-log <file> writes each one to a file instead (also in
// command-line mode, which otherwise shows none). Only the installed copy
// shows real ones (see isInstalledCopy): a test copy would take over the
// Start menu shortcut.
let lastToast = null; // the newest one; shown again, it replaces the one before
let pageOnLoad = process.argv.map(linkPage).find(Boolean) || null;
function showLinkPage(page) {
  if (!win || win.isDestroyed()) { pageOnLoad = page; return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (win.webContents.isLoading()) pageOnLoad = page;
  else send('app:showPage', page);
}

// A notification: written to the --notify-log file in tests, shown by the installed copy only.
function notify(n) {
  const file = argValue('--notify-log');
  if (file) { fs.appendFileSync(file, `${JSON.stringify(n)}\n`); return; }
  // The installed-copy check comes first: asking Windows whether notifications work
  // already rewrites the Start menu shortcut to this copy (found in the 1.0.9
  // real test, when the shortcut changed the second the test ended).
  if (!isInstalledCopy(process.execPath, fs.existsSync) || !Notification.isSupported()) return;
  const toast = new Notification({ title: n.title, body: n.body, toastXml: toastXml(n) });
  if (lastToast) lastToast.close();
  lastToast = toast;
  toast.show();
}

// The end of a watch (Stutter Detection → Watch a game), with its numbers.
function notifyWatchEnd(service) {
  service.watcher.on('end', (e) => {
    if (!service.settings().notifyOnFinish) return;
    const sum = e.watch ? (service.watchList().find((w) => w.id === e.watch.id) || {}).smooth : null;
    const n = watchNotice({ name: e.name, endedHow: e.endedHow, error: e.error, sum, durationS: e.watch && e.watch.durationS });
    if (n) notify(n);
  });
}
function notifyAtEnd(service) {
  service.runner.on('progress', (p) => {
    if (p.phase !== 'end' || !service.settings().notifyOnFinish) return;
    notify(endNotice(p));
  });
}

// A program's icon (Watch a game's list), as a data URL; kept by path.
const icons = new Map();
async function exeIcon(p) {
  if (!p) return null;
  if (!icons.has(p)) {
    let url = null;
    try { url = (await app.getFileIcon(p, { size: 'normal' })).toDataURL(); } catch { /* none */ }
    if (icons.size > 200) icons.clear();
    icons.set(p, url);
  }
  return icons.get(p);
}

// The screen as it is now (its refresh rate can change while the app is open),
// but never during a test or watch: a full-screen benchmark switches it for a while.
function refreshDisplay() {
  if (!svc.busy()) svc.defaultResolution = primaryResolution();
}

function registerIpc() {
  notifyAtEnd(svc);
  notifyWatchEnd(svc);
  svc.watcher.on('state', (s) => send('watch:state', s));
  svc.watcher.on('end', (e) => send('watch:end', { name: e.name, endedHow: e.endedHow, error: e.error, id: e.watch ? e.watch.id : null }));
  svc.runner.on('log', (l) => send('run:log', l));
  svc.runner.on('progress', (p) => send('run:progress', p));
  svc.runner.on('run', (r) => send('run:result', r));
  svc.runner.on('stability', (r) => send('run:stability', r));
  svc.gpuPath.then((p) => send('app:gpuPath', p));
  // Older runs' smoothness, or a crash found in the Event Log, worked out in the background after start: show it.
  svc.onSmoothReady = () => send('lb:changed');

  ipcMain.handle('state:get', () => { refreshDisplay(); return svc.state(); });
  ipcMain.handle('settings:update', (_e, patch) => { const r = svc.updateSettings(patch); if (updater) updater.applySettings(); return r; });
  ipcMain.handle('leaderboard:get', () => svc.leaderboard());
  ipcMain.handle('runs:forDriver', (_e, version) => svc.runsFor(String(version)));
  ipcMain.handle('tests:forDriver', (_e, version) => svc.testsFor(String(version)));
  ipcMain.handle('tests:log', (_e, id) => svc.testLog(Number(id)));
  ipcMain.handle('tests:lastLog', () => svc.lastLog());
  ipcMain.handle('tests:copyLog', (_e, id) => {
    const t = svc.testLog(Number(id));
    if (!t) return false;
    clipboard.writeText(logText(t.lines, t));
    return true;
  });
  ipcMain.handle('tests:saveLog', async (_e, id) => {
    const t = svc.testLog(Number(id));
    if (!t) return false;
    const day = new Date(t.startedAt).toISOString().slice(0, 10);
    const r = await dialog.showSaveDialog(win, { title: 'Save the test log', defaultPath: `DriverDuel test ${t.driverVersion} ${day}.txt`, filters: [{ name: 'Text', extensions: ['txt'] }] });
    if (r.canceled || !r.filePath) return false;
    fs.writeFileSync(r.filePath, logText(t.lines, t));
    return true;
  });
  ipcMain.handle('app:whatsNew', (_e, o) => svc.whatsNew({ seen: !!(o && o.seen), all: !!(o && o.all) }));
  ipcMain.handle('tests:setExcluded', (_e, id, excluded) => (svc.runner.active ? false : svc.setTestExcluded(Number(id), !!excluded)));
  // Not while a test runs: it's adding runs.
  ipcMain.handle('tests:delete', (_e, id) => (svc.runner.active ? false : svc.deleteTest(Number(id))));
  ipcMain.handle('runs:setLeftOut', (_e, id, on) => (svc.runner.active ? false : svc.setRunLeftOut(Number(id), !!on)));
  ipcMain.handle('runs:delete', (_e, id) => (svc.runner.active ? false : svc.deleteRun(Number(id))));
  ipcMain.handle('stability:forDriver', (_e, version) => svc.stabilityFor(String(version)));
  ipcMain.handle('runs:frameGraph', (_e, q) => svc.frameGraph({ version: String(q && q.version), benchKey: String(q && q.benchKey), runId: q && q.runId != null ? Number(q.runId) : null }));
  ipcMain.handle('stutters:overview', () => svc.stutterOverview());
  // Watch a game (1.1.0).
  ipcMain.handle('watch:candidates', async () => {
    const list = await svc.watcher.candidates();
    return Promise.all(list.map(async (w) => ({ ...w, icon: await exeIcon(w.path) })));
  });
  ipcMain.handle('watch:browse', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose the game', properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = r.filePaths[0];
    return { path: p, name: path.basename(p).replace(/\.exe$/i, ''), icon: await exeIcon(p) };
  });
  ipcMain.handle('watch:start', (_e, q) => {
    refreshDisplay();
    return svc.watcher.start({
      pid: q && Number.isInteger(q.pid) && q.pid > 0 ? q.pid : null,
      path: q && typeof q.path === 'string' && /\.exe$/i.test(q.path) ? q.path : null,
      name: q && typeof q.name === 'string' ? q.name.slice(0, 120) : null,
    });
  });
  ipcMain.handle('watch:stop', () => svc.watcher.stop());
  ipcMain.handle('watch:state', () => svc.watcher.state());
  ipcMain.handle('watch:list', () => svc.watchList());
  ipcMain.handle('watch:graph', (_e, id) => svc.watchGraph(Number(id)));
  ipcMain.handle('watch:delete', (_e, id) => svc.deleteWatch(Number(id)));
  ipcMain.handle('drivers:scan', () => svc.scanDrivers((e) => send('drivers:sig', e)));
  ipcMain.handle('drivers:chooseFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose your driver folder', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    svc.updateSettings({ driverFolder: r.filePaths[0] });
    return svc.scanDrivers((e) => send('drivers:sig', e));
  });
  ipcMain.handle('tools:choose', async (_e, which) => {
    const keys = { presentmon: 'presentmonPath', furmark: 'furmarkPath', sevenZip: 'sevenZipPath', heaven: 'heavenPath', superposition: 'superpositionPath' };
    if (!keys[which]) return null;
    const r = await dialog.showOpenDialog(win, { title: 'Choose the program', properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    svc.updateSettings({ [keys[which]]: r.filePaths[0] });
    return svc.state();
  });
  ipcMain.handle('tools:rescan', () => svc.rescanTools());
  // Only the fixed official pages in tools.cjs, never a URL from the window.
  ipcMain.handle('tools:openDownload', (_e, which) => {
    const url = downloadUrl(String(which));
    if (!url) return false;
    shell.openExternal(url);
    return true;
  });
  // A test that couldn't start (a watch is running, no driver found): the
  // window says why and goes back to Start.
  const refused = (err) => {
    send('run:log', { at: Date.now(), message: err.message });
    if (!svc.runner.active) send('run:progress', { at: Date.now(), phase: 'end', status: 'error', note: err.message });
  };
  ipcMain.handle('run:start', async (_e, ids) => {
    if (!svc.elevated) throw new Error('Frame capture needs admin rights. Use "Restart as admin" first.');
    refreshDisplay();
    svc.startTest(Array.isArray(ids) ? ids.map(String) : []).catch(refused);
    return true;
  });
  ipcMain.handle('run:retest', async () => {
    if (!svc.elevated) throw new Error('Frame capture needs admin rights. Use "Restart as admin" first.');
    refreshDisplay();
    svc.startRetest().catch(refused);
    return true;
  });
  ipcMain.handle('run:readyCheck', () => (svc.runner.active ? { gpuUsers: [], checked: false } : svc.readyCheck()));
  ipcMain.handle('run:cancel', () => { svc.runner.cancel(); });
  updater = createUpdater({ app, isBusy: () => svc.busy(), send: (s) => send('updater:event', s), installOnClose: () => svc.settings().installUpdatesOnClose });
  ipcMain.handle('updater:state', () => updater.state());
  ipcMain.handle('updater:check', () => updater.check());
  ipcMain.handle('updater:install', () => updater.install());
  // Desktop shortcut that opens the app as admin. --desktop-dir (tests) puts it elsewhere.
  const desktopDir = argValue('--desktop-dir') ? path.resolve(argValue('--desktop-dir')) : null;
  const launch = { execPath: process.execPath, isPackaged: app.isPackaged, appPath: app.getAppPath() };
  ipcMain.handle('app:shortcutStatus', () => shortcut.shortcutStatus(desktopDir));
  ipcMain.handle('app:addShortcut', () => shortcut.createShortcut(launch, desktopDir));
  ipcMain.handle('app:restartAsAdmin', async () => {
    const args = app.isPackaged ? [] : [app.getAppPath()];
    const argList = args.length ? ` -ArgumentList ${args.map((a) => psQuote(`"${a}"`)).join(',')}` : '';
    const r = await powershell(`Start-Process -FilePath ${psQuote(process.execPath)}${argList} -Verb RunAs`, { timeoutMs: 120000 });
    if (r.code === 0) {
      app.releaseSingleInstanceLock();
      app.quit();
      return true;
    }
    return false; // You said no to the admin prompt.
  });
}

if (isCli) {
  app.whenReady().then(runCli);
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let quitting = false;
  let reopen = false; // opened again while a test or watch was still being saved
  app.on('second-instance', (_e, argv) => {
    if (quitting) { reopen = true; return; }
    const page = argv.map(linkPage).find(Boolean);
    if (page) return showLinkPage(page);
    if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  // Windows shows notifications under this name (the installer's app id).
  app.setAppUserModelId('com.gpudrivertester.app');
  app.whenReady().then(async () => {
    try {
      svc = makeService();
    } catch (err) {
      // A damaged results file, or one that can't be opened: say so, instead of no window at all.
      const file = path.join(argValue('--data-dir') || app.getPath('userData'), 'results.db');
      console.error(`[start] ${file}: ${err.message}`);
      if (!argValue('--smoke-test')) dialog.showErrorBox('DriverDuel can’t open its results', `${err.message}\n\n${file}\n\nIf the file is damaged, move it somewhere else and DriverDuel starts with an empty one.`);
      app.exit(1);
      return;
    }
    keepAwakeDuringTests(svc.runner);
    registerIpc();
    createWindow();
    if (!argValue('--smoke-test')) updater.start();
    // Reading the Event Log after a crash takes seconds: the window doesn't wait.
    svc.recovered = await svc.recoverUnfinished().catch(() => []);
    if (svc.recovered.length) send('lb:changed');
  });
  // Closing mid-test or mid-watch: it's stopped and saved first (up to 20 s),
  // and its trace sessions are ended, so nothing is left running.
  app.on('before-quit', (e) => {
    if (!svc) return;
    if (quitting || !svc.busy()) { svc.watcher.shutdown(); return; }
    e.preventDefault();
    quitting = true;
    const ended = new Promise((r) => {
      if (svc.runner.active) svc.runner.on('progress', (p) => { if (p.phase === 'end') r(); });
      else svc.watcher.once('end', r);
    });
    let cleaned = null;
    if (svc.runner.active) {
      svc.closeOpenTests();
      cleaned = svc.runner.cancel();
    } else svc.watcher.stop('stopped');
    Promise.race([Promise.all([ended, cleaned]), new Promise((r) => { setTimeout(r, 20000); })])
      .then(() => svc.watcher.shutdown()).finally(() => {
        // Not while an update is about to replace the app.
        const { status, installOnClose } = updater.state();
        if (reopen && !(status === 'ready' && installOnClose)) app.relaunch();
        app.quit();
      });
  });
  app.on('window-all-closed', () => app.quit());
}
