'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function on(channel) {
  return (cb) => {
    const fn = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, fn);
    return () => ipcRenderer.removeListener(channel, fn);
  };
}

contextBridge.exposeInMainWorld('gdt', {
  state: () => ipcRenderer.invoke('state:get'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  leaderboard: () => ipcRenderer.invoke('leaderboard:get'),
  runsForDriver: (version) => ipcRenderer.invoke('runs:forDriver', version),
  testsForDriver: (version) => ipcRenderer.invoke('tests:forDriver', version),
  testLog: (id) => ipcRenderer.invoke('tests:log', id),
  lastLog: () => ipcRenderer.invoke('tests:lastLog'),
  copyLog: (id) => ipcRenderer.invoke('tests:copyLog', id),
  saveLog: (id) => ipcRenderer.invoke('tests:saveLog', id),
  whatsNew: (o) => ipcRenderer.invoke('app:whatsNew', o),
  onShowPage: on('app:showPage'),
  setTestExcluded: (id, excluded) => ipcRenderer.invoke('tests:setExcluded', id, excluded),
  deleteTest: (id) => ipcRenderer.invoke('tests:delete', id),
  setRunLeftOut: (id, on) => ipcRenderer.invoke('runs:setLeftOut', id, on),
  deleteRun: (id) => ipcRenderer.invoke('runs:delete', id),
  stabilityForDriver: (version) => ipcRenderer.invoke('stability:forDriver', version),
  frameGraph: (q) => ipcRenderer.invoke('runs:frameGraph', q),
  stutterOverview: () => ipcRenderer.invoke('stutters:overview'),
  watchCandidates: () => ipcRenderer.invoke('watch:candidates'),
  watchBrowse: () => ipcRenderer.invoke('watch:browse'),
  watchStart: (q) => ipcRenderer.invoke('watch:start', q),
  watchStop: () => ipcRenderer.invoke('watch:stop'),
  watchState: () => ipcRenderer.invoke('watch:state'),
  watchList: () => ipcRenderer.invoke('watch:list'),
  watchGraph: (id) => ipcRenderer.invoke('watch:graph', id),
  watchDelete: (id) => ipcRenderer.invoke('watch:delete', id),
  onWatchState: on('watch:state'),
  onWatchEnd: on('watch:end'),
  onStability: on('run:stability'),
  scanDrivers: () => ipcRenderer.invoke('drivers:scan'),
  chooseDriverFolder: () => ipcRenderer.invoke('drivers:chooseFolder'),
  chooseTool: (which) => ipcRenderer.invoke('tools:choose', which),
  rescanTools: () => ipcRenderer.invoke('tools:rescan'),
  openToolDownload: (which) => ipcRenderer.invoke('tools:openDownload', which),
  readyCheck: () => ipcRenderer.invoke('run:readyCheck'),
  startTest: (ids) => ipcRenderer.invoke('run:start', ids),
  startRetest: () => ipcRenderer.invoke('run:retest'),
  cancelTest: () => ipcRenderer.invoke('run:cancel'),
  restartAsAdmin: () => ipcRenderer.invoke('app:restartAsAdmin'),
  shortcutStatus: () => ipcRenderer.invoke('app:shortcutStatus'),
  addShortcut: () => ipcRenderer.invoke('app:addShortcut'),
  updaterState: () => ipcRenderer.invoke('updater:state'),
  checkUpdates: () => ipcRenderer.invoke('updater:check'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdater: on('updater:event'),
  onLog: on('run:log'),
  onProgress: on('run:progress'),
  onRunResult: on('run:result'),
  onDriverSig: on('drivers:sig'),
  onGpuPath: on('app:gpuPath'),
  onLeaderboardChanged: on('lb:changed'),
});
