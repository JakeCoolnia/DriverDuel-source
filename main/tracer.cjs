'use strict';

// Deep tracing (1.1.0, PLAN-1.1.0.md): runs main/tracer.cs, a real-time
// Windows kernel event trace, in a PowerShell of its own. It needs admin (the
// installed app runs as admin); without it, start() says so and the watch or
// test goes on without deep tracing. Only what can explain a stutter is kept;
// shared/deep.cjs turns it into causes.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const steady = require('./clock.cjs');

// Windows' kernel event groups (EVENT_TRACE_FLAG_*).
const F = {
  THREAD: 0x2, IMAGE_LOAD: 0x4, CSWITCH: 0x10, DPC: 0x20, INTERRUPT: 0x40, DISK_IO: 0x100, DISK_FILE_IO: 0x200,
  HARD_FAULTS: 0x2000, FILE_IO_INIT: 0x04000000,
};
// Everything (Watch a game), and the lighter set (no context switches or file
// events, the busiest ones) for benchmarks: its cost is invisible there (see service.cjs).
const FLAGS = {
  full: F.THREAD | F.IMAGE_LOAD | F.CSWITCH | F.DPC | F.INTERRUPT | F.DISK_IO | F.DISK_FILE_IO | F.HARD_FAULTS | F.FILE_IO_INIT,
  light: F.THREAD | F.IMAGE_LOAD | F.DPC | F.INTERRUPT | F.DISK_IO | F.HARD_FAULTS,
};
const SESSION = 'DriverDuelTrace';
const ACCESS_DENIED = 5;

let source = null;
const csSource = () => (source ??= fs.readFileSync(path.join(__dirname, 'tracer.cs'), 'utf8'));

// The trace's records, as shared/deep.cjs reads them. Times in the app's clock (steady.now()).
function parseDump(lines, offset) {
  const out = { dpc: [], isr: [], cs: [], disk: [], hf: [], sc: [], gap: [], cut: [], sd: [], fw: [], stats: {}, names: {} };
  const at = (v) => Number(v) + offset;
  for (const l of lines) {
    const f = l.split('\t');
    switch (f[0]) {
      case 'dpc': case 'isr': out[f[0]].push({ at: at(f[1]), ms: Number(f[2]), module: f[3] || '?' }); break;
      case 'cs': out.cs.push({ at: at(f[1]), ms: Number(f[2]), pid: Number(f[3]) }); break;
      case 'disk': out.disk.push({ at: at(f[1]), ms: Number(f[2]), pid: f[3] === '' ? null : Number(f[3]), bytes: Number(f[4]), write: f[5] === 'w', disk: Number(f[6]) }); break;
      case 'hf': out.hf.push({ at: at(f[1]), ms: Number(f[2]) }); break;
      case 'sc': out.sc.push({ at: at(f[1]), kind: f[2], detail: f[3] || '' }); break;
      case 'gap': out.gap.push({ at: at(f[1]), ms: Number(f[2]) }); break;
      case 'cut': out.cut.push({ from: at(f[1]), to: at(f[2]), ms: Number(f[3]), near: Number(f[4]) }); break;
      case 'sd': out.sd.push({ at: at(f[1]), ms: Number(f[2]) }); break;
      case 'fw': out.fw.push({ at: at(f[1]), file: f[2] || null }); break; // null: never named
      case 'stat': out.stats[f[1]] = Number(f[2]); break;
      case 'name': out.names[f[1]] = f[2] || ''; break;
      default:
    }
  }
  return out;
}

/**
 * Starts the tracer's PowerShell. Returns { started (Promise: { ok, error,
 * code }), target(pid), dump(), inject(...), stop() }. flags: a
 * FLAGS value, or 0 to only start the helper (tests: inject events by hand).
 * holdMs: 0 keeps every record (up to the tracer's limit, enough for a
 * benchmark run); otherwise only the last holdMs of them, plus those around
 * the times given to keep(from, to) as they happen (a long watch).
 * heartbeat: wake every millisecond, so an idle PC can't look like a firmware
 * pause (needs context switches in the trace, so the full set has it).
 */
function startTracer({ flags = FLAGS.full, flushMs = 1000, bufferKb = 256, holdMs = 0, heartbeat = !!(flags & F.CSWITCH), spawnFn = spawn } = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  const script = `try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { };
    $b = [Console]::In.ReadLine();
    $cp = New-Object System.CodeDom.Compiler.CompilerParameters; $cp.CompilerOptions = '/unsafe'; [void]$cp.ReferencedAssemblies.Add('System.dll'); [void]$cp.ReferencedAssemblies.Add('System.Core.dll');
    Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))) -CompilerParameters $cp;
    [DdTrace]::Run(${process.pid})`;
  const child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { env, windowsHide: true });
  child.stdin.on('error', () => {}); // it just closed: 'exit' says so
  child.stdin.write(`${Buffer.from(csSource(), 'utf8').toString('base64')}\n`);
  let buf = '';
  let gone = false;
  let errText = '';
  const waiters = new Map(); // reply kind -> [resolve]
  const pending = []; // lines of a dump
  let ready;
  const readyP = new Promise((r) => { ready = r; });
  let startedR;
  const started = new Promise((r) => { startedR = r; });
  const waitFor = (kind, ms = 20000) => new Promise((resolve) => {
    if (gone) { resolve(null); return; }
    const timer = setTimeout(() => { waiters.get(kind)?.splice(waiters.get(kind).indexOf(done), 1); resolve(null); }, ms);
    const done = (v) => { clearTimeout(timer); resolve(v); };
    if (!waiters.has(kind)) waiters.set(kind, []);
    waiters.get(kind).push(done);
  });
  const reply = (kind, v) => {
    const w = waiters.get(kind);
    if (w && w.length) w.shift()(v);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      const f = line.split('\t');
      if (f[0] === 'ready') ready(Number(f[1]));
      else if (f[0] === 'started') { startedR({ ok: true }); reply('started'); }
      else if (f[0] === 'error') {
        const code = Number(f[1]);
        const e = { ok: false, code, error: code === ACCESS_DENIED ? 'Deep tracing needs DriverDuel to run as admin.' : `Windows wouldn't start the trace: ${f[2] || code}` };
        startedR(e);
        reply('error', e);
      } else if (f[0] === 'sync') reply(`sync ${f[1]}`, Number(f[2]));
      else if (f[0] === 'dumpend') reply('dump', pending.splice(0));
      else if (f[0] === 'stopped') reply('stopped', true);
      else pending.push(line);
    }
  });
  child.stderr.on('data', (d) => { errText = (errText + d).slice(-2000); });
  const end = () => {
    if (gone) return;
    gone = true;
    ready(null);
    startedR({ ok: false, error: `The tracer closed${errText ? `: ${errText.trim().split(/\r?\n/)[0]}` : ''}` });
    for (const list of waiters.values()) for (const w of list.splice(0)) w(null);
  };
  child.on('exit', end);
  child.on('error', end);
  const send = (s) => { if (!gone) child.stdin.write(`${s}\n`); };

  let freq = null;
  readyP.then((f) => { freq = f; });
  readyP.then((freq) => {
    if (freq && holdMs) send(`hold\t${holdMs}`);
    if (freq && heartbeat) send('beat');
    if (freq && flags) send(`start\t${flags.toString(16)}\t${flushMs}\t${bufferKb}`); else if (freq) startedR({ ok: true, idle: true });
  });

  // The trace's clock against the app's: asked twice, the closer answer kept.
  // Each question has its own number: a late answer to one isn't taken for the next one's.
  let syncs = 0;
  async function offset() {
    let best = null;
    for (let i = 0; i < 3; i++) {
      const a = steady.now();
      const tag = `s${++syncs}`;
      send(`sync\t${tag}`);
      const v = await waitFor(`sync ${tag}`, 5000);
      const b = steady.now();
      if (v == null) continue;
      if (!best || b - a < best.span) best = { span: b - a, offset: (a + b) / 2 - v };
    }
    return best ? best.offset : null;
  }

  let offP = null; // the clocks' offset, asked once for keep()

  return {
    started,
    get gone() { return gone; },
    get freq() { return freq; }, // trace ticks per second
    pid: child.pid,
    target(pid) { send(`target\t${Number(pid) >>> 0}`); },
    // Keep the records between two times (the app's clock) for good: at most
    // 250 (40 once the trace is filling up), those nearest core ([from, to] of the slow frame itself).
    // Resolves to whether the tracer was told. A tracer still starting answers late: asked once it has.
    async keep(from, to, core = [from, to]) {
      await started;
      if (gone) return false;
      const off = await (offP ??= offset());
      if (off == null) { offP = null; return false; }
      send(`keep\t${[from, to, ...core].map((t) => (t - off).toFixed(3)).join('\t')}`);
      return true;
    },
    // end: stops the trace first, which is when Windows names the files the game had open before it.
    async dump({ end: last = false } = {}) {
      if (gone) return null;
      const off = await offset();
      if (last) { send('finish'); await waitFor('stopped', 15000); }
      send('dump\td');
      const lines = await waitFor('dump', 30000);
      return lines && off != null ? parseDump(lines, off) : null;
    },
    // Test hook: a made-up kernel event (see tracer.cs inject).
    inject(provider, opcode, version, { cpu = 0, tid = 0, pid = 0, ticks = 0, hex = '' } = {}) {
      send(['inject', provider, opcode, version, cpu, tid, pid, ticks, hex || '00'].join('\t'));
    },
    async sync() { return offset(); },
    async stop() {
      if (gone) return;
      send('stop');
      await waitFor('stopped', 5000);
      try { child.stdin.end(); } catch { /* gone */ }
      await new Promise((r) => { if (gone) r(); else { child.once('exit', r); setTimeout(() => { try { child.kill(); } catch { /* gone */ } r(); }, 3000); } });
    },
  };
}

module.exports = { startTracer, parseDump, FLAGS, F, SESSION };
