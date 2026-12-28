'use strict';

// Deep tracing's causes (1.1.0, PLAN-1.1.0.md): what the kernel trace
// (main/tracer.cs) saw while a stutter happened, as a cause with a
// confidence (Likely or Possible), the evidence, and a tip when there's a
// simple fix. Strong clues, not proof, like the 1.0.9 clues.
//
// A stutter's extra time is how much longer its frame took than the frames
// around it. A cause that covers half of it or more is Likely; a fifth (and at
// least 1 ms), Possible.

const { busyProgram } = require('./stutters.cjs');

const LIKELY_SHARE = 0.5;
const POSSIBLE_SHARE = 0.2;
const POSSIBLE_MIN_MS = 1;
const DISK_STALL_MS = 50; // any program's disk access this slow stalls the whole drive
const VRAM_FULL = 0.95;
// A whole-PC silence this long is a firmware pause (SMI). Measured on a real PC
// (2026-12-21): idle CPU cores go quiet for 1–2 ms on their own, while the
// graphics card's refresh interrupt arrives every 4.2 ms at 240 Hz; the
// tracer only reports silences while context switches are traced (Watch).
const GAP_MIN_MS = 5;
const RANK = { likely: 2, possible: 1 };

// Kernel drivers seen in DPCs and ISRs: what they are, and the tip.
const DRIVER_KINDS = [
  [/^nvlddmkm\.sys$/i, 'the NVIDIA graphics driver', 'This is the graphics driver itself: try another driver version, which is what DriverDuel is for.'],
  [/^(amdkmdag|atikmdag|atikmpag)\.sys$/i, 'the AMD graphics driver', 'This is the graphics driver itself: try another driver version.'],
  [/^igdkmd\w*\.sys$/i, 'the Intel graphics driver', 'This is the graphics driver itself: try another driver version.'],
  [/^dxgkrnl\.sys$/i, 'Windows’ graphics kernel', 'Windows’ graphics kernel works for the graphics driver: try another driver version.'],
  [/^(netwtw\w*|netwbw\w*|rtwlan\w*|rtwlane\w*|athw\w*|athr\w*|bcmwl\w*|mrvlpcie\w*|mtkwl\w*|qcwlan\w*)\.sys$/i, 'the Wi-Fi driver', 'Update the Wi-Fi driver from the PC or card maker, or play on a cable with Wi-Fi turned off.'],
  [/^(ndis|tcpip|netio|rt640x64|rt68cx21x64|e1[a-z]\w*|e2f\w*|ixgbe\w*|mlx\w*|bxvbd\w*|kt\w*)\.sys$/i, 'the network driver', 'Update the network card’s driver, and put any changed network adapter settings back to their defaults.'],
  [/^(storport|stornvme|storahci|iastor\w*|nvme\w*|secnvme\w*|samsungnvme\w*|amdsata\w*|rcraid\w*)\.sys$/i, 'the storage driver', 'Update the storage driver (NVMe or SATA) or the drive’s firmware.'],
  [/^acpi\.sys$/i, 'power management (ACPI)', 'Update the BIOS and the chipset driver. On a laptop, test plugged in.'],
  [/^(usbxhci|usbport|usbhub3?|ucx01000|hidusb|hidclass)\.sys$/i, 'a USB device', 'Unplug USB devices you don’t need (hubs, RGB controllers, capture cards) one at a time to find the one.'],
  [/^(hdaudbus|portcls|rtkvhd64|nvhda64v|intcaudiobus|intcdaud|ks)\.sys$/i, 'the audio driver', 'Update the audio driver, and turn off audio enhancements.'],
  [/^(wdf01000|wdffltr|wpprecorder)\.sys$/i, 'a device driver (through Windows’ driver framework)', null],
  [/^(ntoskrnl\.exe|hal\.dll)$/i, 'Windows itself', null],
];

function driverKind(module) {
  for (const [re, name, tip] of DRIVER_KINDS) if (re.test(module)) return { name, tip };
  return { name: null, tip: module && module !== '?' ? `Update or remove the program or device that installed ${module}.` : null };
}

// Milliseconds of [a, b] inside [from, to].
const overlap = (a, b, from, to) => Math.max(0, Math.min(b, to) - Math.max(a, from));
const r1 = (v) => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10);

// The records near a time, found by binary search instead of reading every
// one for each stutter: a long watch has up to 500,000 records and thousands of
// slow frames. Built once per dump. Records ending at `at` (DPCs, ISRs, disk,
// hard faults) start at at - ms; context switches and gaps start at at.
const indexes = new WeakMap();
function sorted(list, startOf) {
  const items = list.map((x) => ({ x, s: startOf(x) })).sort((a, b) => a.s - b.s);
  return { items, maxLen: list.reduce((m, x) => Math.max(m, x.ms || 0), 0) };
}
function indexOf(dump) {
  let ix = indexes.get(dump);
  if (!ix) {
    const ending = (x) => x.at - (x.ms || 0);
    const starting = (x) => x.at;
    ix = {
      irq: sorted([...(dump.dpc || []), ...(dump.isr || [])], ending),
      cs: sorted(dump.cs || [], starting), disk: sorted(dump.disk || [], ending),
      hf: sorted(dump.hf || [], ending), sc: sorted(dump.sc || [], starting), gap: sorted(dump.gap || [], starting),
      sd: sorted(dump.sd || [], ending), fw: sorted(dump.fw || [], starting),
      // A cut's ms is the time cut, not its length.
      cut: { ...sorted(dump.cut || [], (x) => x.from), maxLen: (dump.cut || []).reduce((m, x) => Math.max(m, x.to - x.from), 0) },
    };
    indexes.set(dump, ix);
  }
  return ix;
}
// Records of one index that may overlap [from, to].
function near({ items, maxLen }, from, to) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (items[mid].s < from - maxLen) lo = mid + 1; else hi = mid; }
  const out = [];
  for (let i = lo; i < items.length && items[i].s <= to; i++) out.push(items[i].x);
  return out;
}

function rate(ms, extraMs) {
  if (ms >= LIKELY_SHARE * extraMs) return 'likely';
  if (ms >= Math.max(POSSIBLE_MIN_MS, POSSIBLE_SHARE * extraMs)) return 'possible';
  return null;
}

/**
 * Causes for one stutter: from and to are the slow frame's start and end in
 * the trace's clock (the app's), extraMs how much longer it took than usual.
 * dump: main/tracer.cjs parseDump; gamePid: the game's (or benchmark's) process;
 * vram: { used, total } in MiB at the time, or null.
 * Returns [{ kind, cause, confidence, evidence, tip, ms }], best first.
 */
function deepCauses(dump, { from, to, extraMs, gamePid = null, vram = null }) {
  const out = [];
  const extra = Math.max(extraMs, 0.5);
  const ix = indexOf(dump);
  const name = (pid) => (dump.names && dump.names[pid]) || (pid === 4 ? 'System' : `process ${pid}`);

  // Driver interrupts (DPCs and ISRs), by driver file.
  const byMod = new Map();
  for (const x of near(ix.irq, from, to)) {
    const ms = overlap(x.at - x.ms, x.at, from, to);
    if (ms <= 0) continue;
    const m = byMod.get(x.module) || { ms: 0, longest: 0, n: 0 };
    m.ms += ms; m.longest = Math.max(m.longest, x.ms); m.n++;
    byMod.set(x.module, m);
  }
  for (const [module, m] of byMod) {
    const c = rate(m.ms, extra);
    if (!c) continue;
    const k = driverKind(module);
    out.push({
      kind: 'dpc', confidence: c, ms: m.ms, tip: k.tip,
      cause: `Driver interrupts: ${module}${k.name ? ` (${k.name})` : ''}`,
      evidence: `${module} kept a CPU busy with driver interrupts for ${r1(m.ms)} ms of this stutter (${m.n === 1 ? 'one' : m.n} of them, the longest ${r1(m.longest)} ms)`,
    });
  }

  // The game's threads taken off the CPU by another program.
  const byPid = new Map();
  for (const x of near(ix.cs, from, to)) {
    const ms = overlap(x.at, x.at + x.ms, from, to);
    if (ms > 0) byPid.set(x.pid, (byPid.get(x.pid) || 0) + ms);
  }
  for (const [pid, ms] of byPid) {
    const c = rate(ms, extra);
    if (!c || pid === gamePid) continue;
    const proc = name(pid);
    const known = pid === 4 || !!(dump.names && dump.names[pid]); // a program that had closed has no name to act on
    const p = pid === 0 ? { name: 'Nothing (the CPU sat idle)', tip: null } : known ? busyProgram({ proc, label: proc }) : { name: proc, tip: null };
    out.push({
      kind: 'cpu', confidence: c, ms, tip: p.tip,
      cause: `CPU taken: ${p.name}`,
      evidence: `${p.name} ran on the game’s CPU for ${r1(ms)} ms of this stutter while the game was waiting to run`,
    });
  }

  // Slow disk: the game's own reads, or any access slow enough to stall the drive.
  let diskBest = null;
  for (const x of near(ix.disk, from, to)) {
    const ms = overlap(x.at - x.ms, x.at, from, to);
    if (ms <= 0) continue;
    const mine = gamePid != null && x.pid === gamePid;
    if (!mine && x.ms < DISK_STALL_MS) continue;
    const c = mine ? rate(ms, extra) : 'possible';
    if (c && (!diskBest || RANK[c] > RANK[diskBest.c] || ms > diskBest.ms)) diskBest = { c, ms, x, mine };
  }
  if (diskBest) {
    const { x, mine } = diskBest;
    out.push({
      kind: 'disk', confidence: diskBest.c, ms: diskBest.ms,
      cause: 'Slow disk',
      evidence: mine
        ? `the game waited ${r1(x.ms)} ms for a disk ${x.write ? 'write' : 'read'} (${Math.round(x.bytes / 1024)} KB)`
        : `${x.pid != null ? name(x.pid) : 'a program'} waited ${r1(x.ms)} ms for the disk then, which holds up the game’s reads too`,
      tip: 'Put the game on an SSD if it isn’t, check the drive’s health in its maker’s tool, and pause big downloads or backups while you play.',
    });
  }

  // The game's memory read back from disk (hard page faults).
  let hf = 0;
  let hfN = 0;
  for (const x of near(ix.hf, from, to)) {
    const ms = overlap(x.at - x.ms, x.at, from, to);
    if (ms > 0) { hf += ms; hfN++; }
  }
  const hfC = rate(hf, extra);
  if (hfC) {
    out.push({
      kind: 'memory', confidence: hfC, ms: hf,
      cause: 'Memory read from disk',
      evidence: `Windows had to read part of the game’s memory from disk ${hfN} time${hfN === 1 ? '' : 's'} (${r1(hf)} ms)`,
      tip: 'If memory is nearly full, close programs you don’t need (browsers use a lot) or add RAM. If it isn’t, this is the game loading its files.',
    });
  }

  // Shaders being built (PSO compiling): the game wrote to the driver's shader cache.
  const sc = near(ix.sc, from - 50, to + 20).filter((x) => x.at >= from - 50);
  if (sc.length) {
    const wrote = sc.some((x) => x.kind === 'write');
    out.push({
      kind: 'shaders', confidence: wrote ? 'likely' : 'possible', ms: wrote ? extra : 0,
      cause: 'Shaders being built',
      evidence: wrote ? 'the game wrote to the graphics driver’s shader cache during this stutter: it was building shaders (PSO compiling)'
        : 'the game opened the graphics driver’s shader cache during this stutter',
      tip: 'Normal the first time a game shows a scene: the driver builds its shaders and keeps them, so it goes away next time. Don’t clear the shader cache; a driver update builds it again.',
    });
  }

  // Video memory full: the driver has to move things in and out of it.
  if (vram && vram.total > 0 && vram.used / vram.total >= VRAM_FULL) {
    out.push({
      kind: 'vram', confidence: 'possible', ms: 0,
      cause: 'Video memory full',
      evidence: `video memory was ${Math.round((vram.used / vram.total) * 100)}% full (${(vram.used / 1024).toFixed(1)} of ${(vram.total / 1024).toFixed(1)} GB)`,
      tip: 'Close other programs that use video memory (local AI, video editors, browsers). If it still fills up, lower texture quality or the resolution.',
    });
  }

  // A whole-PC silence: every CPU stopped at once (a firmware pause, SMI).
  const gaps = near(ix.gap, from, to).filter((g) => g.ms >= GAP_MIN_MS && overlap(g.at, g.at + g.ms, from, to) > 0);
  // Only when it fills enough of the stutter: a PC whose game is stuck goes quiet
  // too (a real watch, 2026-12-22: a 7.5 ms silence in a 1.5 s freeze).
  const gapMs = gaps.reduce((s, g) => s + overlap(g.at, g.at + g.ms, from, to), 0);
  if (rate(gapMs, extra)) {
    out.push({
      kind: 'firmware', confidence: 'possible', ms: gapMs,
      cause: 'Firmware pause',
      evidence: `every CPU went quiet at once for ${r1(Math.max(...gaps.map((g) => g.ms)))} ms, which the BIOS does when it takes over (an SMI)`,
      tip: 'Update the BIOS. Tools that read sensors through the BIOS (some fan, RGB and monitoring tools) can cause these: close them and test again.',
    });
  }

  return out.sort((a, b) => RANK[b.confidence] - RANK[a.confidence] || b.ms - a.ms);
}

// The trace can be off the frames' clock by a few tens of ms: PresentMon hands
// frames over a little late, and with frame generation they're timed by the screen.
const WIDE_MS = 100;
const STEP_MS = 2;

/**
 * What keeps the trace from saying nothing outside the game explains a stutter
 * ('shaders', 'write', 'cut' or 'partly', see stutters.cjs HELD), or null if it holds
 * nothing that could, not even in part: with the slow frame slid up to WIDE_MS either way, everything outside
 * the game inside it, added up (each cause above is judged on its own), with
 * what was cut near it, is always less than a possible cause would need. The
 * game's short disk accesses (sd) count here only, and a write to a file it had
 * open before the trace (fw) could be the shader cache's, unless Windows named it.
 */
function heldBy(dump, { from, to, extraMs, gamePid = null, vram = null }) {
  const a = from - WIDE_MS;
  const b = to + WIDE_MS;
  const ix = indexOf(dump);
  if (near(ix.sc, a, b).length) return 'shaders';
  if (vram && vram.total > 0 && vram.used / vram.total >= VRAM_FULL) return 'partly';
  if (near(ix.fw, a, b).some((x) => !x.file)) return 'write';
  const spans = [
    ...[ix.irq, ix.disk, ix.sd, ix.hf].flatMap((list) => near(list, a, b).map((x) => [x.at - x.ms, x.at])),
    ...near(ix.cs, a, b).filter((x) => x.pid !== gamePid).map((x) => [x.at, x.at + x.ms]),
    ...near(ix.gap, a, b).filter((x) => x.ms >= GAP_MIN_MS).map((x) => [x.at, x.at + x.ms]),
  ];
  // The stutter's own window counted everything cut near it; a neighbour's may have too.
  // Nothing is missing here if one of them kept every record this far out (near 0: some
  // were cut from inside its own slow frame, which can be longer than this one).
  const cuts = near(ix.cut, a, b).filter((x) => x.to >= a);
  const whole = cuts.some((x) => x.near > 0 && x.from - x.near <= a && x.to + x.near >= b);
  const lost = whole ? 0 : cuts.reduce((m, x) => Math.max(m, x.ms), 0);
  const inside = (x, y) => spans.reduce((s, [p, q]) => s + overlap(p, q, x, y), 0);
  let cut = false;
  for (let by = -WIDE_MS; by <= WIDE_MS; by += STEP_MS) {
    const ms = inside(from + by - STEP_MS / 2, to + by + STEP_MS / 2);
    if (rate(ms, Math.max(extraMs, 0.5))) return 'partly';
    if (rate(lost + ms, Math.max(extraMs, 0.5))) cut = true;
  }
  return cut ? 'cut' : null;
}

// Nothing went missing from the trace as a whole. The lost counts are only
// there if it was still running at the end.
const complete = (stats) => stats['events lost'] === 0 && stats['buffers lost'] === 0 && !stats.dropped
  && !Object.keys(stats).some((k) => k.startsWith('callback errors'));

/**
 * Deep results for a run or watch, saved with it: the trace's verdict on each
 * slow frame, by its time. slow: the run's slow frames ({ atS, ms, typicalMs });
 * zeroAt: when frame time zero was, in the trace's clock (or startOf(f): when
 * that slow frame itself started); vramAt(at) -> { used, total } | null.
 * covered(from, to): the trace kept everything around that slow frame (a
 * watch's full set only); then `clear` lists the slow frames (their atS)
 * with nothing outside the game to explain them, and `held` the others without
 * a cause, by what kept the trace from saying so ({ reason: [atS] }; one it
 * didn't have everything around is on neither list: most are too small to be stutters).
 */
function deepForRun(dump, { slow, zeroAt, startOf = (f) => zeroAt + f.atS * 1000, gamePid = null, vramAt = () => null, flags = null, covered = null }) {
  const byAt = [];
  const clear = [];
  const held = {};
  const sound = complete(dump.stats || {});
  for (const f of slow) {
    const from = startOf(f);
    const to = from + f.ms;
    const at = { from, to, extraMs: f.ms - f.typicalMs, gamePid, vram: vramAt(to) };
    const causes = deepCauses(dump, at);
    if (causes.length) byAt.push({ atS: f.atS, causes: causes.slice(0, 3).map(({ ms, ...c }) => ({ ...c, ms: r1(ms) })) });
    else if (covered && covered(from, to)) {
      const why = sound ? heldBy(dump, at) : 'lost';
      if (why) (held[why] ??= []).push(f.atS); else clear.push(f.atS);
    }
  }
  return { ok: true, flags, stats: dump.stats || {}, byAt, ...(covered ? { clear, held } : {}) };
}

// The deep result for one slow frame (matched by time, as GPU numbers are).
function deepAt(deep, atS) {
  if (!deep || !deep.byAt) return null;
  const hit = deep.byAt.find((x) => Math.abs(x.atS - atS) <= 0.002);
  return hit ? hit.causes : null;
}

module.exports = { deepCauses, deepForRun, deepAt, driverKind };
