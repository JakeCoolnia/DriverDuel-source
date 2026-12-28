'use strict';

// The fake tools. Run by stub.exe as: node fake.cjs <role> <tool args...>
// Behaviour is picked by FAKE_SCENARIO; FAKE_STATE is a folder the fakes use
// to talk to each other (e.g. PresentMon tells nvidia-smi the GPU went idle).
//
// Scenarios: normal, dropout, hang, crash, sp-unfinished, driver-change,
//            no-admin, garbage-smi, capped, slow-start, no-draw,
//            no-draw-quiet, busy-once,
//            becomes-capped, watch-game, watch-framegen, watch-noframes, watch-restart

const fs = require('node:fs');
const path = require('node:path');

const role = process.argv[2];
const args = process.argv.slice(3);
const scenario = process.env.FAKE_SCENARIO || 'normal';
const state = process.env.FAKE_STATE || path.join(__dirname, 'state');
fs.mkdirSync(state, { recursive: true });
const FPS = Number(process.env.FAKE_FPS || 300);
const arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flag = (name) => path.join(state, name);
const has = (name) => fs.existsSync(flag(name));
const touch = (name) => fs.writeFileSync(flag(name), String(Date.now()));
const log = (m) => fs.appendFileSync(flag('fake.log'), `${new Date().toISOString()} ${role} ${m}\n`);

function counter(name) {
  const f = flag(name);
  const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;
  fs.writeFileSync(f, String(n));
  return n;
}

// --- nvidia-smi -------------------------------------------------------------
async function nvidiaSmi() {
  if (args.some((a) => a.startsWith('--query-gpu=name,driver_version'))) {
    const n = counter('smi-version-calls');
    // driver-change: the driver "changes" after the session has started.
    const v = scenario === 'driver-change' && n > 3 ? '621.24' : '617.14';
    process.stdout.write(`NVIDIA GeForce RTX 5080, ${v}\n`);
    return 0;
  }
  if (args.includes('-lms')) {
    for (;;) {
      const idle = has('gpu-idle');
      if (scenario === 'garbage-smi') process.stdout.write('[Not Supported], ERR!, , ??, zz\n');
      else process.stdout.write(`2790, 66, 341.2, ${idle ? 0 : scenario === 'capped' || has('capped-now') ? 70 : 99}, 0x0000000000000004\n`);
      await sleep(500);
    }
  }
  process.stdout.write('fake nvidia-smi\n');
  return 0;
}

// --- PresentMon -------------------------------------------------------------
async function presentMon() {
  const session = arg('--session_name') || 'PresentMon';
  if (args.includes('--help')) { process.stdout.write('  --qpc_time                    Output the CPU start time as a performance\n                                counter value.\n  --qpc_time_ms                 Output the CPU start time as a performance\n                                counter value converted to milliseconds.\n'); return 1; }
  if (args.includes('--terminate_existing_session')) {
    touch(`term-${session}`);
    return 0;
  }
  try { fs.rmSync(flag(`term-${session}`)); } catch { /* none */ }
  const pid = Number(arg('--process_id'));
  if (scenario === 'no-admin') {
    process.stderr.write('error: failed to start trace session (access denied). PresentMon requires administrator privilege.\n');
    return 4;
  }
  const instance = counter('pm-instances');
  log(`start #${instance} following ${pid} session ${session}`);
  if (scenario === 'slow-start') await sleep(3000);
  // Real PresentMon 2.4.0's columns: its 2.x metrics (as captured on 2026-12-18,
  // and on 2026-12-28 with each time option). --qpc_time: the counter's own ticks.
  // --qpc_time_ms, despite its name: ms since the recording started, as "TimeInSeconds".
  const qpc = args.includes('--qpc_time');
  const TICKS_PER_MS = 10000; // Windows' usual counter
  const timeName = qpc ? 'TimeInQPC' : args.includes('--qpc_time_ms') ? 'TimeInSeconds' : 'TimeInMs';
  process.stdout.write(`Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,${timeName},MsBetweenSimulationStart,MsBetweenPresents,MsBetweenDisplayChange,MsInPresentAPI,MsRenderPresentLatency,MsUntilDisplayed,CPUStartTimeInMs,MsBetweenAppStart,MsCPUBusy,MsCPUWait,MsGPULatency,MsGPUTime,MsGPUBusy,MsGPUWait,MsAnimationError,AnimationTime,MsFlipDelay,MsAllInputToPhotonLatency,MsClickToPhotonLatency\n`);
  const started = Date.now();
  const zeroMs = qpc ? Number(process.hrtime.bigint()) / 1e6 : 0;
  // Like real PresentMon, frames are handed over in batches (on 2026-12-12 they
  // came more than half a second apart), each frame with the time it was shown.
  const batchMs = Number(process.env.FAKE_PM_BATCH_MS || 1000);
  let shownS = 0;
  let pending = '';
  let flushedAt = started;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let rng = instance * 7919;
  const rand = () => { rng = (rng * 1664525 + 1013904223) >>> 0; return rng / 4294967296; };
  // becomes-capped: from the third recording on, FPS sits at 240 Hz and GPU load drops.
  const capped = scenario === 'capped' || (scenario === 'becomes-capped' && instance >= 3);
  if (capped && scenario === 'becomes-capped') touch('capped-now');
  let next = null; // the frame being drawn: shown once its frame time has passed
  let n = 0;
  let stuttered = false;
  const clueStutters = [6, 10, 14]; // stutter-clues: game-side stutters at these seconds
  // watch-game (Watch a game, 1.1.0): big stutters at these seconds, a 2.5 s
  // pause (a loading screen) at 16 s, and fast-slow pacing from 20 to 22 s.
  const watchStutters = [5, 9, 13];
  let paused = false;
  let swing = false;
  const bigStutters = [5, 9]; // big-stutter
  const fgStutters = [5, 9]; // watch-framegen
  let generated = false; // watch-framegen
  let lastHitch = -Infinity; // small-hitches
  for (;;) {
    await sleep(50);
    if (has(`term-${session}`)) { if (pending) process.stdout.write(pending); log(`#${instance} terminated cleanly`); return 0; }
    if (!alive()) { if (pending) process.stdout.write(pending); log(`#${instance} target exited`); return 0; }
    const now = Date.now();
    const el = (now - started) / 1000;
    // Frames missed or not drawn leave a gap in the shown times.
    const skip = () => { shownS = el; next = null; };
    // dropout: the first recording goes quiet after 4 s (or FAKE_DROP_S) while the GPU stays busy.
    if (scenario === 'dropout' && instance === 1 && el > Number(process.env.FAKE_DROP_S || 4)) { skip(); continue; }
    // no-draw: the program never draws (it couldn't open full screen).
    if (has(`no-frames-${pid}`) || scenario === 'watch-noframes') { skip(); continue; }
    // hang: frames stop after 6 s and the GPU goes idle.
    if (scenario === 'hang' && el > 6) { if (!has('gpu-idle')) { touch('gpu-idle'); log('hang: frames stopped'); } skip(); continue; }
    // Frames come at the pace of their own frame times: a 200 ms frame takes 200 ms.
    let out = '';
    for (;;) {
      if (!next) {
        const at = shownS;
        let ft = capped ? 1000 / 240 + (rand() - 0.5) * 0.05 : (1000 / FPS) * (0.9 + rand() * 0.2);
        // A slightly slow frame now and then: rarer than 1 in 100, so the 1% low
        // is the steady frames' tail rather than a coin flip on how many came.
        if (!capped && rand() < 0.004) ft *= 1.6;
        n++;
        // How a run starts: start-loading has 4 s of loading (every third frame
        // 40 ms, and composed for the first 2 s while it switches to full screen),
        // start-stutter one 200 ms frame at 1.5 s, never-steady a 40 ms frame
        // every 40 frames all the way through.
        let composed = capped; // capped frames go through the desktop compositor, as a covered window's do
        if (scenario === 'start-loading' && at < 4) { if (n % 3 === 0) ft = 40; if (at < 2) composed = true; }
        if (scenario === 'start-stutter' && at > 1.5 && !stuttered) { stuttered = true; ft = 200; }
        if (scenario === 'never-steady' && n % 40 === 0) ft = 40;
        // stutter-clues: 150 ms frames with the GPU nearly idle (waiting on the game/CPU).
        if (scenario === 'watch-game') {
          if (watchStutters.length && at > watchStutters[0]) { watchStutters.shift(); ft = 60; }
          else if (!paused && at > 16) { paused = true; ft = 2500; }
          else if (at > 20 && at < 22) { swing = !swing; ft = swing ? 2.2 : 5.2; }
        }
        // 1.1.0's detection on a benchmark (300 FPS, a 240 Hz screen: a refresh is 4.2 ms).
        // big-stutter: 40 ms frames at 5 and 9 s (12× the frames around them, ~10 refreshes).
        if (scenario === 'big-stutter' && bigStutters.length && at > bigStutters[0]) { bigStutters.shift(); ft = 40; }
        // small-hitches: an 8 ms frame every second from 3 s (noticeable: 1.9 refreshes, under 3).
        if (scenario === 'small-hitches' && at > 3 && at - lastHitch >= 1) { lastHitch = at; ft = 8; }
        // uneven-pacing: frames flip 2.5 / 6 ms from 4 to 6 s, with no stutter.
        if (scenario === 'uneven-pacing' && at > 4 && at < 6) { swing = !swing; ft = swing ? 2.5 : 6; }
        // watch-framegen: frame generation, as Tarkov with DLSS's (2026-12-21): each of the
        // game's frames handed over 0.2 ms after a generated one, both reaching the screen
        // 2.2 ms apart; two 60 ms stutters, at 5 and 9 s.
        let display = null;
        if (scenario === 'watch-framegen') {
          generated = !generated;
          const stutter = !generated && fgStutters.length && at > fgStutters[0];
          if (stutter) fgStutters.shift();
          ft = generated ? 0.2 : stutter ? 59.8 : 4.2;
          display = generated ? 2.2 : stutter ? 57.8 : 2.2;
        }
        if (scenario === 'stutter-clues' && clueStutters.length && at > clueStutters[0]) { clueStutters.shift(); next = { ft: 150, composed, gpuBusy: 5 }; }
        else next = { ft, composed, display };
      }
      if (shownS + next.ft / 1000 > el) break;
      const startS = shownS;
      shownS += next.ft / 1000;
      const mode = next.composed ? 'Composed: Flip' : 'Hardware: Independent Flip';
      const tearing = next.composed ? 0 : 1;
      // GPU-bound, as the benchmarks are: busy for nearly the whole frame.
      const busy = next.gpuBusy ?? next.ft * 0.97;
      const ft = next.ft.toFixed(4);
      const disp = (next.display ?? next.ft).toFixed(4); // MsBetweenDisplayChange
      // watch-restart: the game starts a new swap chain at 4 s (its graphics settings changed).
      const chain = scenario === 'watch-restart' && shownS < 4 ? '0x1F2A0000' : scenario === 'watch-restart' ? '0x2B3C0000' : '0x1F2A0000';
      out += `bench.exe,${pid},${chain},DXGI,0,512,${tearing},${mode},${qpc ? Math.round((zeroMs + shownS * 1000) * TICKS_PER_MS) : (shownS * 1000).toFixed(4)},NA,${ft},${disp},0.0500,${(busy + 0.2).toFixed(4)},${(busy + 0.4).toFixed(4)},`
        + `${(startS * 1000).toFixed(4)},${ft},${ft},0.0000,0.1000,${busy.toFixed(4)},${busy.toFixed(4)},${(next.ft - busy).toFixed(4)},0.0000,${(startS * 1000).toFixed(4)},NA,NA,NA\n`;
      next = null;
    }
    pending += out;
    if (pending && now - flushedAt >= batchMs) { process.stdout.write(pending); pending = ''; flushedAt = now; }
  }
}

// --- benchmarks ---------------------------------------------------------------
async function furmark() {
  const maxS = Number(arg('--max-time') || 10);
  log(`furmark ${arg('--demo')} for ${maxS}s at ${arg('--width')}x${arg('--height')}${arg('--msaa') ? ` msaa ${arg('--msaa')}` : ''}`);
  if (scenario === 'crash') { await sleep(4000); log('crash: exit 3'); return 3; }
  await sleep(maxS * 1000);
  return 1; // FurMark 2 exits with 1 after a normal timed run.
}

async function heaven() {
  const timed = (arg('-extern_define') || '').includes('PHORONIX');
  const runS = Number(process.env.FAKE_HEAVEN_S || 12);
  // no-draw: as on 2026-12-08 with the screen off: full screen fails every
  // time, Heaven logs why and sits there. busy-once: as on 2026-12-09, only
  // the first launch fails (the screen was still switching). no-draw-quiet:
  // never draws and logs nothing.
  const fails = scenario === 'no-draw' || scenario === 'no-draw-quiet' || (scenario === 'busy-once' && counter('heaven-launches') === 1);
  if (fails && scenario === 'no-draw-quiet') {
    touch(`no-frames-${process.ppid}`);
    log('heaven: never draws, logs nothing');
    for (;;) await sleep(1000);
  }
  if (fails) {
    touch(`no-frames-${process.ppid}`);
    const at = new Date().toTimeString().slice(0, 8);
    fs.writeFileSync(path.join(__dirname, 'log.html'), `<html><head><style>.e { color: #1a242a; }</style></head><body>
<div class="m">${at} Set 2560x1440 fullscreen video mode</div>
<div class="e">${at} Direct3D11 error: 0x087A0001</div>
<div class="e">${at} Engine::video_restart(): can't set 2560x1440 fullscreen video mode</div>
</body></html>`);
    log('heaven: never draws');
    for (;;) await sleep(1000);
  }
  if (!timed) { log('heaven looping'); for (;;) await sleep(1000); }
  await sleep(2000); // loading
  // Its log, written as it goes: the scene loaded (the live view's start signal).
  const stamp = new Date().toTimeString().slice(0, 8);
  fs.writeFileSync(path.join(__dirname, 'log.html'), `<html><body>
<div class="m">${stamp} Loading "heaven/heaven.world" 1874ms</div>
</body></html>`);
  const t0 = Date.now();
  await sleep(runS * 1000);
  const secs = (Date.now() - t0) / 1000;
  // Heaven holds its output back until it quits.
  process.stdout.write(`Phoronix running\nPhoronix finished\nTime: ${secs.toFixed(3)}\nFrames: ${Math.round(secs * FPS)}\nFPS: ${(FPS * 0.998).toFixed(1)}\n`);
  return 0;
}

async function superposition() {
  const runS = Number(process.env.FAKE_SP_S || 10);
  // late-signal: its scene starts 7 s in (the frames before it are a menu).
  await sleep(scenario === 'late-signal' ? 7000 : 2000);
  process.stdout.write('Benchmark running\n');
  if (scenario === 'sp-unfinished') { await sleep(3000); return 0; }
  await sleep(runS * 1000);
  const buf = Buffer.alloc(12);
  buf.writeFloatLE(FPS * 0.8, 0);
  buf.writeFloatLE(FPS * 1.2, 4);
  buf.writeFloatLE(FPS * 1.003, 8);
  process.stdout.write(`Benchmark stopped\nBenchmark results:\n${Math.round(FPS * 30)}\n${buf.toString('base64')}\n`);
  return 0;
}

// A game for Watch a game: runs for FAKE_GAME_S seconds (default 26), then closes.
async function fakeGame() {
  const s = Number(process.env.FAKE_GAME_S || 26);
  log(`game for ${s}s`);
  await sleep(s * 1000);
  return 0;
}

const ROLES = { 'nvidia-smi': nvidiaSmi, presentmon: presentMon, furmark: furmark, heaven: heaven, superposition: superposition, fakegame: fakeGame };
const fn = ROLES[role];
if (!fn) { process.stderr.write(`unknown fake role ${role}\n`); process.exit(9); }
fn().then((code) => process.exit(code || 0), (err) => { log(`error ${err.stack}`); process.exit(8); });
