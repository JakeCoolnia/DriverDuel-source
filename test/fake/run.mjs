// Fake-tools tests: the app's real test code (launching, PresentMon streaming,
// hang and dropout handling, Event Log checks, recovery) against fake
// PresentMon / FurMark / Heaven / Superposition / nvidia-smi programs with
// faults injected. Needs no admin rights and no GPU load.
//
//   node test/fake/run.mjs [scenario ...]     (default: all)
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { electronPath, root, wait } from '../e2e/cdp.mjs';
import { buildBin, leftovers, fakeDataDir, fakeEnv } from './harness.mjs';
import { keepDir, removeDir, sweepStale } from '../tmpdir.cjs';
import { createRequire } from 'node:module';

const { Service } = createRequire(import.meta.url)('../../main/service.cjs');

sweepStale();

function readDb(dir) {
  const db = new DatabaseSync(path.join(dir, 'results.db'), { readOnly: true });
  const q = (sql) => db.prepare(sql).all();
  const out = {
    sessions: q('SELECT * FROM sessions ORDER BY id'),
    runs: q('SELECT id, bench_key, run_index, is_warmup, valid, error, warning, tool_result, avg_fps, p1_low, frames, util_avg, gpu_clock_avg, capped, present_mode, runtime, start_signal_s, start_wait_s, start_how, first_frame_s, length(frame_times) AS ft, steady_pct, slow_frames, smooth_gpu, clues, refresh_hz FROM runs ORDER BY id'),
    legs: q('SELECT * FROM stability_legs ORDER BY id'),
    events: q('SELECT * FROM stability_events ORDER BY id'),
    logs: q('SELECT session_id, message FROM session_logs ORDER BY rowid'),
  };
  db.close();
  return out;
}

// What the app shows for a test's detection (1.1.0): the frame-time graph with
// its stutter list, and the Stutter Detection overview, with the screen at hz.
function detection(dir, db, hz = 240) {
  const svc = new Service({ dataDir: dir, appToolsDir: path.join(root, 'tools'), defaultResolution: { width: 2560, height: 1440, refreshHz: hz } });
  try {
    const r = db.runs.find((x) => x.valid && !x.is_warmup);
    // every slow frame with its size (the graph marks only big ones)
    const sized = svc.smoothRuns(svc.scoringRuns().filter((x) => x.benchKey === r.bench_key), true)[0].slow;
    return { g: svc.frameGraph({ version: db.sessions[0].driver_version, benchKey: r.bench_key }), ov: svc.stutterOverviewNow(), sized };
  } finally {
    svc.db.db.close();
  }
}

function readOut(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const BENCH = ['--warmup', '0', '--duration', '10'];
const SCENARIOS = {
  normal: {
    args: ['--bench', 'furmark-gl,heaven,superposition', ...BENCH, '--runs', '2', '--stability', '15', '--stress-heaven'],
    check({ db, out }) {
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
      assert.ok(db.sessions[0].os_build, 'session has the Windows build');
      for (const k of ['furmark-gl', 'heaven', 'superposition']) {
        const rs = db.runs.filter((r) => r.bench_key.startsWith(k));
        assert.ok(rs.length >= 2, `${k}: ${rs.length} runs`);
        assert.ok(rs.every((r) => r.valid), `${k}: ${rs.map((r) => r.error).join(' / ')}`);
        assert.ok(rs.every((r) => r.ft > 400 && r.frames > 100), `${k}: frame times saved`);
        assert.ok(rs.every((r) => !r.warning), `${k}: ${rs.map((r) => r.warning).join(' / ')}`);
      }
      assert.ok(db.runs.filter((r) => r.bench_key.startsWith('heaven')).every((r) => /Heaven's own result/.test(r.tool_result)));
      assert.ok(db.runs.filter((r) => r.bench_key.startsWith('superposition')).every((r) => /Superposition's own result/.test(r.tool_result)));
      assert.deepEqual(db.legs.map((l) => l.result), ['pass', 'pass', 'pass']);
      // Stress FPS per second, counted by the frames' own timing: no empty or doubled seconds.
      for (const l of db.legs) {
        assert.equal(l.series_exact, 1);
        const series = JSON.parse(l.fps_series).slice(3, -1);
        assert.ok(series.every((v) => v > 200 && v < 400), `${l.bench_key}: ${JSON.stringify(series)}`);
        // Heaven's first 30 s are loading, longer than this 15 s leg.
        if (!l.bench_key.startsWith('heaven')) assert.ok(l.min_second_fps > 200, `${l.bench_key}: worst second ${l.min_second_fps}`);
      }
      assert.ok(out.some((o) => o.type === 'live' && o.recording), 'live FPS was reported');
      // Heaven's start signal live comes from its log (its output waits until it quits).
      assert.ok(out.some((o) => o.type === 'live' && o.recording && /Heaven/.test(o.benchName)), 'Heaven recorded live');
      // Steady from the start: every run counted from its start signal.
      assert.ok(db.runs.every((r) => r.start_how === 'steady' && r.start_wait_s < 1), db.runs.map((r) => `${r.bench_key} ${r.start_how} ${r.start_wait_s}`).join(' / '));
      assert.ok(out.some((o) => o.type === 'log' && /counted from 0\.\d s after its start signal, once frames were steady/.test(o.message)), 'start logged');
      // How frames reached the screen, per run and per stress leg.
      assert.ok(db.runs.every((r) => r.present_mode === 'Hardware: Independent Flip (DXGI, sync interval 0, tearing allowed)' && r.runtime === 'DXGI'), db.runs.map((r) => r.present_mode).join(' / '));
      assert.ok(out.some((o) => o.type === 'log' && /: frames reached the screen as Hardware: Independent Flip/.test(o.message)), 'present mode logged');
      // A stress leg says it early, once loading is over, not after the whole leg.
      const logs = out.filter((o) => o.type === 'log').map((o) => o.message);
      const early = logs.findIndex((m) => m.startsWith('Stress 1/3: frames reach the screen as Hardware: Independent Flip'));
      const leg1End = logs.findIndex((m) => m.startsWith('Stress 1/3: pass'));
      assert.ok(early >= 0 && early < leg1End, `stress present mode logged at the start: ${logs.filter((m) => m.startsWith('Stress 1/3')).join(' / ')}`);
      assert.ok(!logs.some((m) => m.startsWith('Stress 1/3: over the whole leg')), 'not again when it didn’t change');
      // Heaven's 30 s of loading are longer than this 15 s leg: said at the end instead.
      assert.ok(logs.some((m) => /^Stress \d\/3: frames reached the screen as /.test(m)), 'a short leg still says it at the end');
      // Timing is only logged when a step is slow; nothing is slow here.
      const slow = out.filter((o) => o.type === 'log' && /took longer than usual/.test(o.message));
      assert.deepEqual(slow.map((o) => o.message), [], 'no slow steps');
      // Smoothness (1.0.8): every counted run saves it, with PresentMon's GPU busy numbers.
      const smoothed = db.runs.filter((r) => !r.is_warmup && r.valid);
      assert.ok(smoothed.every((r) => r.steady_pct > 90 && r.steady_pct <= 100 && r.smooth_gpu === 1 && Array.isArray(JSON.parse(r.slow_frames))),
        smoothed.map((r) => `${r.bench_key} ${r.steady_pct} ${r.smooth_gpu} ${String(r.slow_frames).slice(0, 40)}`).join(' / '));
      // Each run keeps its first-frame time (the usual time for the next ones).
      assert.ok(db.runs.every((r) => r.first_frame_s > 0 && r.first_frame_s < 10), db.runs.map((r) => `${r.bench_key} ${r.first_frame_s}`).join(' / '));
      const counted = db.runs.filter((r) => r.valid && !r.is_warmup).length;
      const last = out.filter((o) => o.type === 'log').at(-1).message;
      assert.match(last, new RegExp(`^Test finished · \\d+ min( \\d+ s)? · ${counted} counted runs · stress test passed$`), last);
      // The whole test's time left: every update during the test carries it,
      // and once every benchmark's real timing is known (the second stress
      // leg's turn) it lands within 20 s of the real end.
      const prog = out.filter((o) => o.type === 'progress' && o.phase !== 'end');
      assert.ok(prog.length > 10 && prog.every((o) => o.eta && o.eta.startedAt <= o.at && o.eta.endAt >= o.at - 1000), 'progress carries the estimate');
      const end = out.find((o) => o.type === 'progress' && o.phase === 'end');
      assert.equal(end.eta, undefined);
      const stress2 = out.find((o) => o.type === 'log' && o.message.startsWith('Stress 2/3:')).at;
      const before = prog.filter((o) => o.phase === 'eta' && o.at <= stress2).at(-1);
      assert.ok(Math.abs(before.eta.endAt - end.at) < 20000, `estimated end ${((before.eta.endAt - end.at) / 1000).toFixed(1)} s off`);
    },
  },
  dropout: {
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '30', '--runs', '1'],
    check({ db, out }) {
      assert.ok(out.some((o) => o.type === 'log' && /frame recording dropped out\. Restarting it/.test(o.message)), 'restart logged');
      assert.equal(db.runs[0].valid, 1, db.runs[0].error);
      assert.match(db.runs[0].warning || '', /dropped out for about/);
    },
  },
  'heaven-dropout': {
    // Heaven's scenes change, so a run with a piece missing is another run: it
    // doesn't count, and it's run again.
    args: ['--bench', 'heaven', '--warmup', '0', '--runs', '1'],
    scenario: 'dropout',
    env: { FAKE_HEAVEN_S: '28', FAKE_DROP_S: '10' }, // once it's measuring, with time to notice (10 s)
    check({ db }) {
      assert.equal(db.runs.length, 2, db.runs.map((r) => r.error).join(' / '));
      assert.match(db.runs[0].error || '', /^Frame recording dropped out for about \d+ s, so part of this run is missing/);
      assert.deepEqual(db.runs.map((r) => r.valid), [0, 1], db.runs[1].error);
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
    },
  },
  'events-unreadable': {
    // A stress test can't be called passed when driver errors couldn't be looked for.
    args: ['--stability', '10'],
    scenario: 'normal',
    events: [{ unreadable: true }],
    check({ db }) {
      assert.equal(db.legs.length, 2);
      assert.ok(db.legs.every((l) => l.result === 'warn' && /Event Log couldn’t be read/.test(l.note)), JSON.stringify(db.legs.map((l) => [l.result, l.note])));
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
    },
  },
  hang: {
    args: ['--stability', '30'],
    check({ db }) {
      assert.equal(db.legs.length, 1, 'stops after the failed leg');
      assert.equal(db.legs[0].result, 'fail');
      assert.equal(db.legs[0].hangs, 1);
      assert.ok(db.events.some((e) => e.kind === 'hang' && /GPU went idle/.test(e.message)));
      assert.equal(db.sessions[0].status, 'failed');
    },
  },
  crash: {
    args: ['--bench', 'furmark-gl', ...BENCH, '--runs', '2'],
    check({ db, out }) {
      assert.equal(db.runs.length, 2, 'gives up after two failures in a row');
      assert.ok(db.runs.every((r) => !r.valid && /error code 3/.test(r.error)));
      assert.equal(db.sessions[0].status, 'failed');
      assert.ok(out.some((o) => o.type === 'log' && /failed twice in a row/.test(o.message)));
    },
  },
  'sp-unfinished': {
    args: ['--bench', 'superposition', '--warmup', '0', '--runs', '1'],
    check({ db }) {
      assert.ok(db.runs.length >= 1 && db.runs.every((r) => !r.valid && /closed before its benchmark finished/.test(r.error)));
    },
  },
  'driver-change': {
    args: ['--bench', 'furmark-gl', ...BENCH, '--runs', '2'],
    check({ db }) {
      assert.equal(db.sessions[0].status, 'invalid');
      assert.match(db.sessions[0].note, /driver changed from 617\.14 to 621\.24/);
      assert.ok(db.runs.length >= 1 && db.runs.every((r) => !r.valid), 'earlier runs no longer count');
    },
  },
  'no-admin': {
    args: ['--bench', 'furmark-gl', ...BENCH, '--runs', '1'],
    check({ db }) {
      assert.ok(db.runs.length >= 1 && db.runs.every((r) => !r.valid && /admin rights/.test(r.error)), db.runs.map((r) => r.error).join(' / '));
    },
  },
  'garbage-smi': {
    args: ['--bench', 'furmark-gl', ...BENCH, '--runs', '1'],
    check({ db }) {
      assert.equal(db.runs[0].valid, 1, db.runs[0].error);
      assert.equal(db.runs[0].gpu_clock_avg, null);
      assert.equal(db.runs[0].warning, null);
    },
  },
  capped: {
    args: ['--bench', 'furmark-gl', ...BENCH, '--runs', '1'],
    check({ db }) {
      assert.equal(db.runs[0].valid, 1, db.runs[0].error);
      assert.match(db.runs[0].warning || '', /capped \(GPU load was only 70%/);
    },
  },
  'no-draw': {
    // Heaven can't open full screen, every time, and logs why: caught from its
    // log in seconds (not the never-drew limit of 5 + 30 s here), tried once
    // more after a pause (2 s here), then skipped. The next benchmark still
    // runs, and gets the test's one warm-up Heaven never finished.
    args: ['--bench', 'heaven,superposition', '--warmup', '5', '--runs', '1', '--no-draw-s', '5', '--retry-s', '2'],
    check({ db, out, ms }) {
      const heaven = db.runs.filter((r) => r.bench_key.startsWith('heaven'));
      assert.equal(heaven.length, 2, 'tried once more, and only once');
      assert.ok(heaven.every((r) => r.is_warmup), 'both tries were the warm-up');
      for (const r of heaven) {
        assert.equal(r.valid, 0);
        const after = Number((/stopped after (\d+) s/.exec(r.error) || [])[1]);
        assert.ok(after >= 1 && after <= 8, `caught early: ${r.error}`);
        assert.match(r.error, /Its log says: “Engine::video_restart\(\): can't set 2560x1440 fullscreen video mode/);
      }
      const logs = out.filter((o) => o.type === 'log').map((o) => o.message);
      assert.ok(logs.some((m) => /couldn't open the screen \(its log says so\)/.test(m)), 'says it read the log');
      assert.ok(logs.some((m) => /Heaven 4\.0 · 2560×1440: couldn't open full screen .*Waiting 2 s, then trying once more/.test(m)), 'says it tries again');
      assert.ok(logs.some((m) => /Unigine Heaven 4\.0 · 2560×1440: skipped, because it never started drawing/.test(m)));
      const sp = db.runs.filter((r) => r.bench_key.startsWith('superposition'));
      assert.ok(sp.length >= 2 && sp.every((r) => r.valid), sp.map((r) => r.error).join(' / '));
      assert.deepEqual(sp.map((r) => r.is_warmup).slice(0, 2), [1, 0], 'Superposition warms up instead');
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
      assert.ok(ms < 140000, `took ${Math.round(ms / 1000)} s`);
    },
  },
  'one-warmup': {
    // One warm-up per test: before the first benchmark only.
    args: ['--bench', 'furmark-gl,furmark-vk,superposition', '--warmup', '5', '--duration', '8', '--runs', '1'],
    check({ db, out }) {
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
      assert.deepEqual(db.runs.filter((r) => r.is_warmup).map((r) => r.bench_key), ['furmark-gl@2560x1440']);
      for (const k of ['furmark-gl', 'furmark-vk', 'superposition']) assert.equal(db.runs.filter((r) => !r.is_warmup && r.valid && r.bench_key.startsWith(k)).length, 1, k);
      const logs = out.filter((o) => o.type === 'log').map((o) => o.message);
      assert.equal(logs.filter((m) => /no warm-up, the graphics card is already warm/.test(m)).length, 2);
      // The estimate plans the one warm-up only.
      const start = out.find((o) => o.type === 'progress' && o.phase === 'start');
      assert.ok(start.eta && start.eta.endAt > start.at);
    },
  },
  'start-loading': {
    // 4 s of loading at the start of every run (long frames, composed while it
    // switches to full screen): counting starts once frames are steady, so none
    // of the loading reaches the lows.
    args: ['--bench', 'furmark-gl,heaven,superposition', ...BENCH, '--runs', '1'],
    check({ db, out }) {
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
      const runs = db.runs.filter((r) => !r.is_warmup);
      assert.ok(runs.every((r) => r.valid && r.start_how === 'steady'), runs.map((r) => `${r.bench_key} ${r.start_how} ${r.error}`).join(' / '));
      // FurMark's signal is its first frame: loading runs 4 s past it.
      const fm = runs.find((r) => r.bench_key.startsWith('furmark'));
      assert.ok(fm.start_wait_s >= 3.5 && fm.start_wait_s <= 5, `FurMark waited ${fm.start_wait_s} s`);
      // Superposition's signal comes 2 s in, so 2 s of loading is left after it.
      const sp = runs.find((r) => r.bench_key.startsWith('superposition'));
      assert.ok(sp.start_wait_s >= 1.5 && sp.start_wait_s <= 3, `Superposition waited ${sp.start_wait_s} s`);
      // 40 ms loading frames would pull the 1% low under 30 FPS (the fake's own
      // hitches keep it around 170–270).
      assert.ok(runs.every((r) => r.p1_low > 120), runs.map((r) => `${r.bench_key} ${r.p1_low}`).join(' / '));
      assert.ok(runs.every((r) => /Independent Flip/.test(r.present_mode)), 'the composed loading frames were left out');
      assert.ok(out.some((o) => o.type === 'log' && /counted from [3-5]\.\d s after its start signal, once frames were steady/.test(o.message)), 'FurMark start logged');
    },
  },
  'start-stutter': {
    // One 200 ms frame 1.5 s in: counting starts after it.
    args: ['--bench', 'furmark-gl', ...BENCH, '--runs', '1'],
    check({ db }) {
      const fm = db.runs.filter((r) => !r.is_warmup);
      assert.ok(fm.length >= 1 && fm.every((r) => r.valid && r.start_how === 'steady' && r.start_wait_s >= 1.4 && r.start_wait_s <= 2.6), fm.map((r) => `${r.start_how} ${r.start_wait_s}`).join(' / '));
    },
  },
  'never-steady': {
    // Hitches all the way through: no steady stretch, so the old rule (signal
    // plus 5 s) is used and the log says why.
    args: ['--bench', 'furmark-gl,superposition', ...BENCH, '--runs', '1'],
    check({ db, out }) {
      const runs = db.runs.filter((r) => !r.is_warmup);
      assert.ok(runs.length >= 1 && runs.every((r) => r.valid && r.start_how === 'fallback' && r.start_wait_s === 5), runs.map((r) => `${r.bench_key} ${r.start_how} ${r.start_wait_s} ${r.error}`).join(' / '));
      const logs = out.filter((o) => o.type === 'log').map((o) => o.message);
      assert.ok(logs.some((m) => /FurMark.*frames never steadied within 10 s of its start signal, so counted from 5 s after it/.test(m)), 'FurMark fallback logged');
      assert.ok(logs.some((m) => /Superposition.*frames never steadied within 20 s/.test(m)), 'Superposition fallback logged');
    },
  },
  'late-signal': {
    // Superposition's scene starts 7 s in: nothing before its signal counts.
    args: ['--bench', 'superposition', ...BENCH, '--runs', '1'],
    check({ db }) {
      const sp = db.runs.filter((r) => !r.is_warmup)[0];
      assert.ok(sp.valid, sp.error);
      assert.ok(sp.start_signal_s >= 6.5 && sp.start_signal_s <= 9, `signal at ${sp.start_signal_s} s`);
      assert.ok(sp.start_how === 'steady' && sp.start_wait_s < 1, `${sp.start_how} ${sp.start_wait_s}`);
    },
  },
  'sleep': {
    // The PC sleeps 6 s into the test (during the first run): that run doesn't
    // count, the test carries on, and the next runs count.
    args: ['--bench', 'furmark-gl', ...BENCH, '--runs', '2', '--fake-sleep-after', '6'],
    check({ db, out }) {
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
      const runs = db.runs.filter((r) => !r.is_warmup);
      assert.match(runs[0].error || '', /went to sleep during this run/);
      assert.ok(runs.slice(1).filter((r) => r.valid).length >= 2, runs.map((r) => r.error).join(' / '));
      assert.ok(out.some((o) => o.type === 'log' && /The PC went to sleep during the test/.test(o.message)));
    },
  },
  'no-draw-quiet': {
    // Never draws and logs nothing: stopped at the never-drew limit (5 s, plus
    // its 30 s of loading), not its 10-minute limit, and not tried again.
    args: ['--bench', 'heaven', '--warmup', '0', '--runs', '1', '--no-draw-s', '5', '--retry-s', '2'],
    check({ db, out, ms }) {
      const heaven = db.runs.filter((r) => r.bench_key.startsWith('heaven'));
      assert.equal(heaven.length, 1, 'not tried again');
      assert.equal(heaven[0].valid, 0);
      assert.match(heaven[0].error, /never started drawing, so it was stopped after 35 s/);
      assert.doesNotMatch(heaven[0].error, /Its log says/);
      assert.ok(out.some((o) => o.type === 'log' && /skipped, because it never started drawing/.test(o.message)));
      assert.ok(ms < 90000, `took ${Math.round(ms / 1000)} s`);
    },
  },
  'in-use': {
    // Someone is using another program when Heaven is due to start (as on
    // 2026-12-09, typing in another app): it waits until the PC is left
    // alone, says so, brings its own window to the front (so Heaven may take
    // the screen from it), then runs and counts.
    args: ['--bench', 'heaven', '--warmup', '0', '--runs', '1'],
    foreground: [{ inUse: 1, label: 'Claude', forS: 4 }],
    check({ db, out }) {
      const logs = out.filter((o) => o.type === 'log').map((o) => o.message);
      const waitAt = logs.findIndex((m) => /Heaven 4\.0 · 2560×1440: waiting for the PC to be left alone \(Claude is in use\)/.test(m));
      const goAt = logs.findIndex((m) => /Heaven 4\.0 · 2560×1440: the PC was left alone, starting/.test(m));
      assert.ok(waitAt >= 0, 'says it waits, and for whom');
      assert.ok(goAt > waitAt, 'then starts');
      const frontAt = logs.findIndex((m) => /^Brought DriverDuel to the front, so Unigine Heaven 4\.0 can open full screen\.$/.test(m));
      assert.ok(frontAt > goAt, 'then brings its own window to the front before Heaven opens');
      const when = (m) => new Date(out.find((o) => o.message === m).at).getTime();
      const waited = (when(logs[goAt]) - when(logs[waitAt])) / 1000;
      assert.ok(waited >= 12 && waited < 20, `waited ${waited} s (4 s in use + 10 s left alone)`);
      const heaven = db.runs.filter((r) => r.bench_key.startsWith('heaven'));
      assert.equal(heaven.length, 1);
      assert.equal(heaven[0].valid, 1, heaven[0].error);
    },
  },
  'busy-once': {
    // As on 2026-12-09: the first launch can't open full screen (still
    // switching), the try after the pause works and counts.
    args: ['--bench', 'heaven', '--warmup', '0', '--runs', '1', '--no-draw-s', '5', '--retry-s', '2'],
    check({ db, out }) {
      const heaven = db.runs.filter((r) => r.bench_key.startsWith('heaven'));
      assert.equal(heaven.length, 2, heaven.map((r) => r.error).join(' / '));
      assert.equal(heaven[0].valid, 0);
      assert.equal(heaven[1].valid, 1, heaven[1].error);
      assert.equal(heaven[1].run_index, heaven[0].run_index, 'the same run, tried again');
      assert.ok(out.some((o) => o.type === 'log' && /trying once more/.test(o.message)));
      assert.ok(!out.some((o) => o.type === 'log' && /skipped, because it never started drawing/.test(o.message)));
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
    },
  },
  'becomes-capped': {
    // Uncapped for two runs, then capped (seen on the real PC when another
    // window became active): that run doesn't count and the test stops,
    // stress test included. The note says which program had the active
    // window and how the capped frames reached the screen.
    args: ['--bench', 'furmark-gl,furmark-vk', ...BENCH, '--runs', '2', '--stability', '15'],
    foreground: [{ watch: 3, label: 'Brave Browser' }],
    check({ db, out }) {
      assert.equal(db.sessions[0].status, 'stopped');
      assert.match(db.sessions[0].note, /^FPS became capped at .+ \(GPU load was only 70%.*\), part-way through the test, so it stopped there\./);
      assert.equal(db.runs.length, 3);
      assert.deepEqual(db.runs.map((r) => r.valid), [1, 1, 0]);
      assert.deepEqual(db.runs.map((r) => r.capped), [0, 0, 1]);
      assert.match(db.runs[2].error, /FPS became capped/);
      assert.match(db.sessions[0].note, /Frames reached the screen as Composed: Flip \(DXGI, sync interval 0, no tearing\)\. That path goes through Windows’ desktop compositor/);
      assert.match(db.runs[2].warning, /Frames reached the screen as Composed: Flip/);
      assert.match(db.runs[2].present_mode, /^Composed: Flip/);
      assert.match(db.sessions[0].note, /Brave Browser was the active window for \d+ s of this run, not the benchmark\. A full-screen benchmark loses the screen while another window is active\. Frames reached the screen as Composed/);
      assert.ok(out.some((o) => o.type === 'log' && /Couldn't bring FurMark 2 \(Vulkan\) to the front; Brave Browser stayed active/.test(o.message)), 'focus failure logged');
      assert.equal(db.legs.length, 0, 'no stress test after the cap');
    },
  },
  'focus-lost': {
    // Another program had the active window for a whole uncapped run: it
    // still counts, with a warning (from 5 s on, so the run is longer here).
    // Stress legs too: 2 s is only noted, 7 s is a warning.
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '20', '--runs', '1', '--stability', '15'],
    scenario: 'normal',
    foreground: [
      { watch: 1, label: 'Brave Browser' },
      { away: 2, label: 'DriverDuel', atS: 8, forS: 2 },
      { away: 3, label: 'Discord', atS: 7, forS: 7 },
    ],
    check({ db, out }) {
      assert.equal(db.runs[0].valid, 1, db.runs[0].error);
      assert.equal(db.runs[0].capped, 0);
      assert.match(db.runs[0].warning || '', /^Brave Browser was the active window for \d+ s of this run, not the benchmark\. A full-screen benchmark loses the screen while another window is active\. Don’t click or type anything until the test ends\.$/);
      const away = out.filter((o) => o.type === 'log' && / of this leg, not the benchmark/.test(o.message)).map((o) => o.message);
      assert.deepEqual(away, [
        'Stress 1/2: DriverDuel was the active window for 2 s of this leg, not the benchmark.',
        '⚠ Stress 2/2: Discord was the active window for 7 s of this leg, not the benchmark.',
      ]);
    },
  },
  'gpu-busy': {
    // Another program used the GPU during a run and a stress leg (a video
    // playing in a browser): the run counts, with a warning naming it; the
    // leg's log line names it too.
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '20', '--runs', '1', '--stability', '15'],
    scenario: 'normal',
    foreground: [
      { gpu: 1, label: 'Brave Browser', proc: 'brave', engine: 'videodecode', ms: 8000 },
      { gpu: 2, label: 'OBS Studio', proc: 'obs64', engine: 'videoencode', ms: 5000 },
    ],
    check({ db, out }) {
      assert.equal(db.runs[0].valid, 1, db.runs[0].error);
      assert.equal(db.runs[0].warning, 'Brave Browser used the GPU for 8 s (video playback) during this run, besides the benchmark. That takes GPU time from the benchmark and can lower its results; close it before testing.');
      assert.ok(out.some((o) => o.type === 'log' && o.message.startsWith('⚠ Stress 1/2: OBS Studio used the GPU for 5 s (video recording) during this leg')), 'stress leg names it');
      assert.ok(!out.some((o) => o.type === 'log' && o.message.startsWith('⚠ Stress 2/2')), 'only the leg it happened in');
    },
  },
  'stutter-clues': {
    // 1.0.9: three stutters, each with a different clue saved with the run: a
    // window taking focus, a busy background program, a Defender scan. The
    // Stutters list names each, with its tip.
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '20', '--runs', '1'],
    foreground: [
      { away: 1, label: 'Discord', proc: 'discord', atS: 5.6, forS: 1 },
      { busy: 1, label: 'Steam', proc: 'steam', pct: 45, atS: 9.5, forS: 2 },
    ],
    activity: [{ afterS: 13, kind: 'defender', phase: 'start' }, { afterS: 15.5, kind: 'defender', phase: 'end' }],
    check({ db, dir }) {
      const r = db.runs[0];
      assert.equal(r.valid, 1, r.error);
      const clues = JSON.parse(r.clues);
      assert.ok(clues.windows.some((w) => w.label === 'Discord' && !w.back), JSON.stringify(clues.windows));
      assert.ok(clues.busy.some((b) => b.label === 'Steam' && b.pct === 45), JSON.stringify(clues.busy));
      assert.ok(clues.events.some((e) => e.kind === 'defender' && e.endS > e.atS), JSON.stringify(clues.events));
      const svc = new Service({ dataDir: dir, appToolsDir: path.join(root, 'tools') });
      try {
        const st = svc.frameGraph({ version: db.sessions[0].driver_version, benchKey: r.bench_key }).stutters;
        const got = st.rows.map((x) => `${x.label}: ${x.why} | ${x.tip}`);
        assert.equal(st.rows.length, 3, got.join(' / '));
        assert.match(got[0], /^window: Discord became the active window \| Close Discord/);
        assert.match(got[1], /^game: .*Steam was using 45% of a CPU core \| Close Steam before testing\.$/);
        assert.match(got[2], /^event: A Microsoft Defender scan was running \| Let the scan finish/);
      } finally {
        svc.db.db.close();
      }
    },
  },
  // 1.1.0's detection through a whole test (rules from Stuttometer, sizes in
  // screen refreshes). One run each: in two runs the same spot would rightly
  // be the benchmark's own scene. 240 Hz is pinned, so GitHub's virtual screen
  // gives the same answers.
  'big-stutter': {
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '12', '--runs', '1', '--refresh-hz', '240'],
    check({ db, dir }) {
      const r = db.runs[0];
      assert.equal(r.valid, 1, r.error);
      assert.equal(r.refresh_hz, 240, 'the screen’s refresh rate is saved with the run');
      const { g, ov } = detection(dir, db);
      assert.equal(g.smooth.stutters, 2, JSON.stringify(g.smooth.counts));
      assert.equal(g.smooth.pacing.length, 0);
      const big = g.stutters.rows.filter((x) => x.size === 'big');
      assert.equal(big.length, 2, JSON.stringify(g.stutters.rows));
      assert.ok(big.every((x) => x.ms >= 39 && x.ms <= 41), JSON.stringify(big.map((x) => x.ms)));
      assert.ok(g.stutters.lostMsPerMin > 0);
      const row = ov.rows.find((x) => x.benchKey === r.bench_key);
      assert.ok(row && row.smooth && row.smooth.stuttersPerMin > 0, JSON.stringify(row));
      assert.ok(!ov.refreshGuessed);
    },
  },
  'small-hitches': {
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '12', '--runs', '1', '--refresh-hz', '240'],
    check({ db, dir }) {
      assert.equal(db.runs[0].valid, 1, db.runs[0].error);
      const { g, ov, sized } = detection(dir, db);
      assert.equal(g.smooth.stutters, 0, 'no stutters: none is 3 refreshes long');
      // The 8 ms frames, sized noticeable (1.9 refreshes); the fake's rare 5 ms ones are small.
      const noticeable = sized.filter((x) => x.size === 'noticeable');
      assert.ok(noticeable.length >= 7 && noticeable.every((x) => x.ms > 7.5 && x.ms < 8.5), JSON.stringify(noticeable.map((x) => x.ms)));
      assert.ok(g.smooth.small >= noticeable.length, `${g.smooth.small} small hitches`);
      assert.equal(g.smooth.pacing.length, 0, 'separate hitches aren’t uneven pacing');
      assert.equal(g.stutters.rows.filter((x) => x.size === 'big').length, 0);
      const row = ov.rows.find((x) => x.benchKey === db.runs[0].bench_key);
      assert.equal(row.smooth.stuttersPerMin, 0);
      assert.ok(row.smooth.smallPerMin > 0, JSON.stringify(row));
    },
  },
  'uneven-pacing': {
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '12', '--runs', '1', '--refresh-hz', '240'],
    check({ db, dir }) {
      assert.equal(db.runs[0].valid, 1, db.runs[0].error);
      const { g, ov } = detection(dir, db);
      assert.equal(g.smooth.stutters, 0);
      assert.equal(g.smooth.pacing.length, 1, JSON.stringify(g.smooth.pacing));
      assert.ok(g.smooth.pacing[0].swings >= 100, `${g.smooth.pacing[0].swings} swings`);
      assert.ok(g.smooth.pacing[0].endS - g.smooth.pacing[0].atS > 1.5);
      const rows = g.stutters.rows.filter((x) => x.label === 'pacing');
      assert.equal(rows.length, 1, JSON.stringify(g.stutters.rows));
      assert.ok(ov.rows.find((x) => x.benchKey === db.runs[0].bench_key).smooth.pacingPerMin > 0);
    },
  },
  'no-refresh': {
    // Windows didn't say the screen's refresh rate: nothing is saved, and
    // it's guessed from the screen when the results are shown (and said so).
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '10', '--runs', '1', '--refresh-hz', '0'],
    check({ db, dir }) {
      const r = db.runs[0];
      assert.equal(r.valid, 1, r.error);
      assert.equal(r.refresh_hz, null);
      for (const hz of [144, 60]) {
        const { g, ov } = detection(dir, db, hz);
        assert.equal(g.smooth.refreshHz, hz);
        assert.equal(g.smooth.refreshGuessed, true);
        assert.equal(ov.refreshGuessed, true);
        assert.equal(ov.refreshHz, hz);
        assert.ok(Number.isFinite(ov.rows.find((x) => x.benchKey === r.bench_key).smooth.stuttersPerMin));
      }
    },
  },
  tdr: {
    args: ['--bench', 'furmark-gl', ...BENCH, '--runs', '2'],
    events: [{ afterS: 9, kind: 'tdr', severity: 'fail', message: 'Display driver nvlddmkm stopped responding and has successfully recovered.' }],
    check({ db }) {
      const bad = db.runs.find((r) => !r.valid);
      assert.ok(bad, 'the run with the driver reset doesn’t count');
      assert.match(bad.error, /Driver stopped responding/);
      assert.ok(db.events.some((e) => e.kind === 'tdr' && e.perf_run_id === bad.id));
      assert.ok(db.runs.some((r) => r.valid), 'later runs still count');
    },
  },
  'slow-start': {
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '12', '--runs', '1'],
    check({ db }) {
      assert.equal(db.runs[0].valid, 1, db.runs[0].error);
    },
  },
  cancel: {
    scenario: 'normal',
    args: ['--stability', '60', '--cancel-after', '12'],
    check({ db, ms, out }) {
      assert.equal(db.sessions[0].status, 'cancelled');
      assert.equal(db.legs[0].result, 'cancelled');
      assert.ok(ms < 45000, `stopped in ${Math.round(ms / 1000)} s`);
      const last = out.filter((o) => o.type === 'log').at(-1).message;
      assert.match(last, /^Test stopped by you · \d+ s$/, last);
    },
  },
  // Windows' time sync moved the PC's clock back 5 s at 3 am during a 2 h 40 min
  // stress leg (2026-12-14 soak): measured by the clock, the leg was 5 s short
  // and failed as "closed early". Durations now come from a timer that never jumps.
  'clock-back': {
    scenario: 'normal',
    args: ['--stability', '30', '--fake-clock-jump', '-20@15'],
    check({ db, out }) {
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
      assert.ok(db.legs.length >= 1 && db.legs.every((l) => l.result === 'pass'), db.legs.map((l) => `${l.result} ${l.ran_s} ${l.note}`).join(' / '));
      assert.ok(db.legs.every((l) => l.ran_s >= 29 && l.ran_s < 40), db.legs.map((l) => l.ran_s).join(' / '));
      assert.ok(!out.some((o) => o.type === 'log' && /Closed after|Hang/.test(o.message)), 'no early close or hang');
    },
  },
  // A jump forward mid-run must not look like a hang (no new frames for 40 s).
  'clock-forward': {
    scenario: 'normal',
    args: ['--bench', 'furmark-gl', '--warmup', '0', '--duration', '20', '--runs', '1', '--fake-clock-jump', '40@12'],
    check({ db, out }) {
      assert.equal(db.sessions[0].status, 'done', db.sessions[0].note);
      assert.ok(db.runs.length === 1 && db.runs[0].valid === 1, db.runs.map((r) => r.error).join(' / '));
      assert.ok(!out.some((o) => o.type === 'log' && /Hang|recording dropped out/.test(o.message)), out.filter((o) => o.type === 'log' && /Hang|dropped/.test(o.message)).map((o) => o.message).join(' / '));
    },
  },
  restart: {
    scenario: 'normal',
    args: ['--stability', '60'],
    killAfterS: 12, // the app is killed mid stress test, then started again
    check({ db, out2 }) {
      const rec = out2.find((o) => o.type === 'recovered');
      assert.ok(rec, 'next start finds the unfinished test');
      assert.equal(db.legs[0].result, 'interrupted');
      assert.match(db.legs[0].note, /app closed before/);
    },
  },
};

function cli(dir, args, env) {
  const out = path.join(dir, 'out.jsonl');
  const p = spawn(electronPath, ['.', '--cli', '--data-dir', dir, '--out', out, ...args], { cwd: root, env, stdio: 'ignore' });
  const done = new Promise((r) => p.on('exit', (code) => r(code)));
  return { p, out, done };
}

async function runScenario(name, bin) {
  const sc = SCENARIOS[name];
  const dir = fakeDataDir(bin, name);
  const args = [...sc.args];
  if (sc.events) {
    writeFileSync(path.join(dir, 'events.json'), JSON.stringify(sc.events));
    args.push('--fake-events', path.join(dir, 'events.json'));
  }
  // Always: the real Event Log's Windows Update and Defender entries would vary.
  writeFileSync(path.join(dir, 'activity.json'), JSON.stringify(sc.activity || []));
  args.push('--fake-activity', path.join(dir, 'activity.json'));
  // Always: the real watcher would read (and move) the focus on this PC.
  writeFileSync(path.join(dir, 'foreground.json'), JSON.stringify(sc.foreground || []));
  args.push('--fake-foreground', path.join(dir, 'foreground.json'));
  args.push('--notify-log', path.join(dir, 'notify.jsonl'));
  const env = { ...fakeEnv(bin, dir, sc.scenario || name), ...sc.env };
  const t0 = Date.now();
  const run = cli(dir, args, env);
  let out2 = [];
  if (sc.killAfterS) {
    await wait(sc.killAfterS * 1000);
    spawnSync('taskkill.exe', ['/PID', String(run.p.pid), '/T', '/F'], { stdio: 'ignore' });
    await run.done;
    await wait(1000);
    const again = cli(dir, ['--leaderboard'], env);
    await again.done;
    out2 = readOut(again.out);
  } else {
    const timer = setTimeout(() => spawnSync('taskkill.exe', ['/PID', String(run.p.pid), '/T', '/F'], { stdio: 'ignore' }), 8 * 60 * 1000);
    await run.done;
    clearTimeout(timer);
  }
  const ms = Date.now() - t0;
  const out = readOut(run.out);
  let error = null;
  try {
    const errs = [...out, ...out2].filter((o) => o.type === 'error');
    assert.equal(errs.length, 0, errs.map((e) => e.message).join(' / '));
    const db = readDb(dir);
    sc.check({ db, out, out2, ms, dir });
    if (!sc.killAfterS && db.sessions.length) {
      // Every test: its whole log saved with it, and one notification at the end.
      const shown = out.filter((o) => o.type === 'log').map((o) => o.message);
      assert.deepEqual(db.logs.map((l) => l.message), shown, 'saved log = the log shown');
      assert.ok(db.logs.every((l) => l.session_id === db.sessions[0].id), 'saved with its test');
      const notes = readOut(path.join(dir, 'notify.jsonl'));
      assert.equal(notes.length, 1, `notifications: ${JSON.stringify(notes)}`);
      const end = shown[shown.length - 1].split(' · ');
      assert.equal(notes[0].title, `${end[0]} · ${db.sessions[0].driver_version}`);
      assert.ok(notes[0].body.endsWith(end.slice(1).join(' · ')), notes[0].body);
    }
  } catch (e) {
    error = e.message.split('\n')[0];
  }
  await wait(1500);
  return { name, ms, error, dir };
}

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const names = wanted.length ? wanted : Object.keys(SCENARIOS);
const bin = buildBin();
console.log(`Fake tools built in ${bin}`);
let failed = 0;
const results = [];
// A few at a time: each has its own data folder and fake state.
const queue = [...names];
await Promise.all(Array.from({ length: 4 }, async () => {
  while (queue.length) {
    const n = queue.shift();
    const r = await runScenario(n, bin);
    results.push(r);
    console.log(`  ${r.error ? '✕' : '✓'} ${n} (${Math.round(r.ms / 1000)} s)${r.error ? `: ${r.error}\n      data: ${r.dir}` : ''}`);
    if (r.error) keepDir(r.dir); // kept to look into; removed by a run a day later
    else removeDir(r.dir);
  }
}));
failed = results.filter((r) => r.error).length;
const left = leftovers(bin);
if (left.length) {
  failed++;
  console.log(`  ✕ ${left.length} fake process(es) were left running:`);
  for (const x of left) console.log(`      ${x.pid} ${x.cmd}`);
  for (const { pid } of left) spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
} else {
  console.log('  ✓ no fake processes left running');
}
removeDir(bin);
console.log(`fake tools: ${results.length - results.filter((r) => r.error).length} of ${results.length} scenarios passed`);
process.exit(failed ? 1 : 0);
