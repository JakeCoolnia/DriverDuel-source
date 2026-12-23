'use strict';
// Watch a game: finding the game by its path, and Stop while it's starting.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { tempDir } = require('./tmpdir.cjs');
const { Watcher } = require('../main/watch.cjs');

const watcher = (dir, monitor) => {
  const w = new Watcher({ db: null, tools: () => ({ presentmon: { path: path.join(dir, 'no-presentmon.exe') } }), startTracer: null, startMonitor: () => monitor, detect: async () => null });
  return { w, ended: new Promise((r) => w.once('end', r)) };
};
const until = async (fn, ms) => { for (const t = Date.now(); !fn() && Date.now() - t < ms;) await new Promise((r) => setTimeout(r, 20)); };

test('a running program is found by a path with any letters in it', { skip: process.platform !== 'win32' }, async () => {
  const { startMonitor } = require('../main/foreground.cjs');
  const dir = path.join(tempDir('letters'), 'Jeux é 中文 Ł');
  fs.mkdirSync(dir);
  const exe = path.join(dir, 'gdt-letters.exe');
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'PING.EXE'), exe);
  const child = spawn(exe, ['-n', '60', '127.0.0.1'], { stdio: 'ignore' });
  const m = startMonitor();
  try {
    let pids = [];
    for (let i = 0; i < 5 && !pids.length; i++) pids = await m.find(exe);
    assert.deepEqual(pids, [child.pid]);
  } finally {
    m.stop();
    child.kill();
    await new Promise((r) => { if (child.exitCode !== null || child.signalCode) r(); else child.once('exit', r); });
  }
});

test('a game picked through a linked folder is also looked for at its real path', { skip: process.platform !== 'win32' }, async () => {
  const dir = tempDir('linked');
  const real = path.join(dir, 'real');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'game.exe'), '');
  fs.symlinkSync(real, path.join(dir, 'link'), 'junction');
  const asked = [];
  const { w, ended } = watcher(dir, { find: async (p) => { asked.push(p); return []; }, stop() {} });
  await w.start({ path: path.join(dir, 'link', 'game.exe') });
  await until(() => asked.length >= 2, 5000);
  w.stop();
  await ended;
  await w.shutdown();
  assert.deepEqual(asked.slice(0, 2), [path.join(dir, 'link', 'game.exe'), fs.realpathSync.native(path.join(real, 'game.exe'))]);
});

test('Stop while a watch is starting cancels it, with no error', async () => {
  const dir = tempDir('stopstart');
  let snap;
  const cpu = [];
  const { w, ended } = watcher(dir, { gpuSnapshot: () => new Promise((r) => { snap = r; }), watchCpu: (x) => cpu.push(x), stop() {} });
  const starting = w.start({ pid: process.pid, name: 'G' });
  await until(() => snap, 20000);
  w.stop();
  snap(null);
  await starting;
  const e = await ended;
  assert.deepEqual([e.endedHow, e.error, e.watch], ['cancelled', null, null]);
  assert.equal(cpu[cpu.length - 1], null, 'the busy-program check stops too');
  assert.equal(w.busy, false);
  await w.shutdown();
});
