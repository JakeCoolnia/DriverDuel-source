'use strict';

// What else is happening on the PC while a benchmark runs: which program has
// the active window, and which other programs use the GPU. One helper
// program runs for the whole test.
//
// A full-screen benchmark only has the screen to itself while its window is
// the active one. When another window becomes active (a click on the other
// monitor, a program taking focus), Windows draws the benchmark through the
// desktop compositor instead, and FPS gets capped. Found on the first real
// tests (8 December 2026): FurMark went from "Hardware: Legacy Flip" to
// "Composed: Copy with GPU GDI" from one run to the next.
//
// Other programs using the GPU (a video playing in a browser, a recording)
// take GPU time from the benchmark and lower its results. Windows counts GPU
// time per program ("GPU Engine" performance counters); the helper reads them
// when a run's measured part starts and after the benchmark closes, never in
// between.
//
// While a run is counted (1.0.9), the helper also notes the program using the
// most CPU each second, apart from the benchmark, PresentMon and DriverDuel,
// when it uses 10% or more of one core: a Game/CPU stutter can then name it.
// One call to Windows lists every process's CPU time, so this costs well
// under a millisecond a second.

const path = require('node:path');
const { spawn } = require('node:child_process');
const { lowerPriority } = require('./proc.cjs');
const steady = require('./clock.cjs');

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class GdtMonitor {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO li);
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int needed);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder buf, ref int size);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder buf, int max);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);

  // Milliseconds since the last keyboard or mouse input anywhere on the PC.
  static long IdleMs() {
    var li = new LASTINPUTINFO();
    li.cbSize = (uint)Marshal.SizeOf(li);
    if (!GetLastInputInfo(ref li)) return -1;
    return (uint)Environment.TickCount - li.dwTime;
  }

  static uint ForegroundPid() {
    uint pid;
    GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    return pid;
  }

  // The biggest visible top-level window of these processes (not a splash or console).
  static IntPtr MainWindow(uint[] pids) {
    IntPtr best = IntPtr.Zero;
    long bestArea = 0;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (Array.IndexOf(pids, pid) < 0) return true;
      RECT r;
      GetWindowRect(h, out r);
      long w = r.R - r.L, ht = r.B - r.T;
      if (w >= 200 && ht >= 200 && w * ht > bestArea) { bestArea = w * ht; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  // The app's own window, minimized or not (the biggest one if several).
  static IntPtr OwnWindow(uint pid) {
    IntPtr best = IntPtr.Zero;
    long bestArea = -1;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      uint p;
      GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      RECT r;
      GetWindowRect(h, out r);
      long area = IsIconic(h) ? 0 : (long)(r.R - r.L) * (r.B - r.T);
      if (area > bestArea) { bestArea = area; best = h; }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  // Before a full-screen benchmark opens: the app's window to the front, so the
  // benchmark it starts next may take the screen from it.
  static string Front(uint pid) {
    IntPtr h = OwnWindow(pid);
    if (h == IntPtr.Zero) return "none";
    if (GetForegroundWindow() == h) return "already";
    if (IsIconic(h)) ShowWindow(h, 9);
    return Focus(h) ? "True" : "False";
  }

  static bool Focus(IntPtr h) {
    if (SetForegroundWindow(h) && GetForegroundWindow() == h) return true;
    // Windows may refuse a plain request; sharing input with the active
    // window's thread for a moment is the documented way round it.
    uint ignored;
    uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out ignored);
    uint me = GetCurrentThreadId();
    bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    if (attached) AttachThreadInput(me, fgThread, false);
    return GetForegroundWindow() == h;
  }

  static string Clean(string s) { return (s ?? "").Replace("\t", " ").Replace("\r", " ").Replace("\n", " "); }

  // A process's .exe path, asking Windows with the least access there is (as
  // Task Manager does): never the process's memory, so it's safe with games'
  // anti-cheat (1.1.0, Watch a game). Null if Windows won't say.
  static string ImagePath(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (h == IntPtr.Zero) return null;
    try {
      var sb = new StringBuilder(1024);
      int n = sb.Capacity;
      return QueryFullProcessImageName(h, 0, sb, ref n) ? sb.ToString() : null;
    } finally { CloseHandle(h); }
  }

  // "name<tab>description" of a process, e.g. "brave<tab>Brave Browser". The
  // description comes from its .exe file on disk (1.0.9 read it through the
  // running process, which reads that process's memory).
  static string Describe(uint pid) {
    string path = ImagePath(pid);
    string name = path != null ? System.IO.Path.GetFileNameWithoutExtension(path) : "";
    if (name == "") {
      try { using (Process p = Process.GetProcessById((int)pid)) name = p.ProcessName; } catch { }
    }
    string d = "";
    if (path != null) { try { d = FileVersionInfo.GetVersionInfo(path).FileDescription; } catch { } }
    return Clean(name) + "\t" + Clean(d);
  }

  // Programs with a window open now, for Watch a game's list: one line each,
  // "win<tab>tag<tab>pid<tab>name<tab>description<tab>path<tab>window title", the
  // biggest window of each, then "winsend<tab>tag". Tool windows, tiny ones
  // and ones without a title are left out.
  static void Windows(string tag) {
    var best = new Dictionary<uint, KeyValuePair<long, IntPtr>>();
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true; // WS_EX_TOOLWINDOW
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      RECT r;
      GetWindowRect(h, out r);
      long area = IsIconic(h) ? 1 : (long)(r.R - r.L) * (r.B - r.T);
      if (area <= 0 || (!IsIconic(h) && (r.R - r.L < 120 || r.B - r.T < 80))) return true;
      KeyValuePair<long, IntPtr> cur;
      if (!best.TryGetValue(pid, out cur) || area > cur.Key) best[pid] = new KeyValuePair<long, IntPtr>(area, h);
      return true;
    }, IntPtr.Zero);
    foreach (var kv in best) {
      var t = new StringBuilder(256);
      GetWindowText(kv.Value.Value, t, t.Capacity);
      if (t.Length == 0) continue;
      Say("win\t" + tag + "\t" + kv.Key + "\t" + Describe(kv.Key) + "\t" + Clean(ImagePath(kv.Key)) + "\t" + Clean(t.ToString()));
    }
    Say("winsend\t" + tag);
  }

  // Running processes started from this .exe (by full path, any case):
  // "found<tab>tag<tab>pid,pid,...".
  static void Find(string tag, string exePath) {
    var names = new Dictionary<uint, string>();
    var times = CpuTimes(names);
    string want = System.IO.Path.GetFileNameWithoutExtension(exePath).ToLowerInvariant();
    var hits = new List<string>();
    foreach (var kv in names) {
      if (kv.Value != want) continue;
      string p = ImagePath(kv.Key);
      if (p != null && string.Equals(p, exePath, StringComparison.OrdinalIgnoreCase)) hits.Add(kv.Key.ToString());
    }
    Say("found\t" + tag + "\t" + string.Join(",", hits.ToArray()));
  }

  static readonly object OutLock = new object();
  static void Say(string line) {
    lock (OutLock) { Console.Out.WriteLine(line); Console.Out.Flush(); }
  }

  // GPU time per process and engine type ("3d", "videodecode", ...), in
  // 100 ns units, since Windows started counting. One line per process.
  static PerformanceCounterCategory gpu;
  static void GpuSnapshot(string tag, bool describe) {
    var byPid = new Dictionary<uint, Dictionary<string, long>>();
    try {
      if (gpu == null) gpu = new PerformanceCounterCategory("GPU Engine");
      InstanceDataCollection running = gpu.ReadCategory()["running time"];
      if (running != null) {
        foreach (InstanceData d in running.Values) {
          // pid_1234_luid_0x..._phys_0_eng_0_engtype_3D
          string n = d.InstanceName;
          if (!n.StartsWith("pid_")) continue;
          int us = n.IndexOf('_', 4);
          int et = n.LastIndexOf("_engtype_", StringComparison.OrdinalIgnoreCase);
          uint pid;
          if (us < 0 || et < 0 || !uint.TryParse(n.Substring(4, us - 4), out pid)) continue;
          string eng = n.Substring(et + 9).ToLowerInvariant();
          Dictionary<string, long> m;
          if (!byPid.TryGetValue(pid, out m)) byPid[pid] = m = new Dictionary<string, long>();
          long v;
          m.TryGetValue(eng, out v);
          m[eng] = v + d.RawValue;
        }
      }
    } catch (Exception e) {
      Say("gpuerr\t" + tag + "\t" + Clean(e.Message));
      return;
    }
    foreach (var kv in byPid) {
      var parts = new List<string>();
      foreach (var e in kv.Value) if (e.Value > 0) parts.Add(e.Key + "=" + e.Value);
      if (parts.Count == 0) continue;
      Say("gpu\t" + tag + "\t" + kv.Key + "\t" + string.Join(",", parts.ToArray()) + "\t" + (describe ? Describe(kv.Key) : "\t"));
    }
    Say("gpuend\t" + tag);
  }

  // CPU time (100 ns units) of every process, by pid, from one system call
  // (SystemProcessInformation). Names without ".exe", lower case.
  static IntPtr cpuBuf = IntPtr.Zero;
  static int cpuLen = 0;
  static Dictionary<uint, long> CpuTimes(Dictionary<uint, string> names) {
    var times = new Dictionary<uint, long>();
    for (int tries = 0; tries < 4; tries++) {
      if (cpuBuf == IntPtr.Zero) { cpuLen = Math.Max(cpuLen, 1 << 20); cpuBuf = Marshal.AllocHGlobal(cpuLen); }
      int needed;
      int st = NtQuerySystemInformation(5, cpuBuf, cpuLen, out needed);
      if (st == unchecked((int)0xC0000004)) { Marshal.FreeHGlobal(cpuBuf); cpuBuf = IntPtr.Zero; cpuLen = Math.Max(needed, cpuLen) * 2; continue; }
      if (st != 0) return times;
      long off = 0;
      while (true) {
        IntPtr e = new IntPtr(cpuBuf.ToInt64() + off);
        uint pid = (uint)Marshal.ReadIntPtr(e, 80).ToInt64();
        long t = Marshal.ReadInt64(e, 40) + Marshal.ReadInt64(e, 48);
        if (pid != 0) {
          times[pid] = t;
          if (names != null && !names.ContainsKey(pid)) {
            int len = Marshal.ReadInt16(e, 56);
            IntPtr s = Marshal.ReadIntPtr(e, 64);
            string n = len > 0 && s != IntPtr.Zero ? Marshal.PtrToStringUni(s, len / 2) : "";
            if (n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) n = n.Substring(0, n.Length - 4);
            names[pid] = n.ToLowerInvariant();
          }
        }
        uint next = (uint)Marshal.ReadInt32(e, 0);
        if (next == 0) break;
        off += next;
      }
      return times;
    }
    return times;
  }

  // Each second while on: "cpu<tab>pid<tab>% of one core<tab>name<tab>description"
  // for the busiest process not in the skip list, if it used 10% or more.
  static Dictionary<uint, long> cpuLast;
  static long cpuLastAt;
  static readonly Dictionary<uint, string> cpuNames = new Dictionary<uint, string>();
  static readonly Dictionary<uint, string> cpuLabels = new Dictionary<uint, string>();
  static HashSet<string> cpuSkip;
  // DriverDuel's own helpers (this one, the deep tracer): never the busy program.
  static readonly HashSet<uint> skipPids = new HashSet<uint> { (uint)Process.GetCurrentProcess().Id };
  static void CpuTick() {
    long now = Stopwatch.GetTimestamp();
    var times = CpuTimes(cpuNames);
    // Windows gives a closed program's number to another one: forget its name.
    foreach (uint p in new List<uint>(cpuNames.Keys)) if (!times.ContainsKey(p)) { cpuNames.Remove(p); cpuLabels.Remove(p); }
    if (cpuLast != null) {
      double wall = (now - cpuLastAt) * 1e7 / Stopwatch.Frequency; // 100 ns units
      uint best = 0;
      long bestUsed = 0;
      foreach (var kv in times) {
        long before;
        if (!cpuLast.TryGetValue(kv.Key, out before)) continue;
        string n;
        cpuNames.TryGetValue(kv.Key, out n);
        if (n == null || cpuSkip.Contains(n) || skipPids.Contains(kv.Key)) continue;
        long used = kv.Value - before;
        if (used > bestUsed) { bestUsed = used; best = kv.Key; }
      }
      double pct = wall > 0 ? bestUsed * 100.0 / wall : 0;
      if (best != 0 && pct >= 10) {
        string label;
        if (!cpuLabels.TryGetValue(best, out label)) {
          string d = Describe(best);
          int tab = d.IndexOf('\t');
          label = tab >= 0 ? d.Substring(tab + 1) : "";
          cpuLabels[best] = label;
        }
        Say("cpu\t" + best + "\t" + pct.ToString("0", System.Globalization.CultureInfo.InvariantCulture) + "\t" + Clean(cpuNames[best]) + "\t" + Clean(label));
      }
    }
    cpuLast = times;
    cpuLastAt = now;
  }

  static readonly Queue<string> Commands = new Queue<string>();

  // The whole loop runs here, compiled: polling from PowerShell itself cost
  // over 1% of a core. Ends with the app (or when told), so it can't be left behind.
  public static void Run(int parent) {
    Process app = null;
    try { app = Process.GetProcessById(parent); } catch { return; }
    // UTF-8, not the PC's old code page: a game's path can have any letter in it.
    var input = new System.IO.StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var reader = new Thread(() => {
      string line;
      while ((line = input.ReadLine()) != null) lock (Commands) Commands.Enqueue(line);
      lock (Commands) Commands.Enqueue("quit");
    });
    reader.IsBackground = true;
    reader.Start();
    // The first read of the GPU counters is slow: do it now, before any benchmark.
    try { gpu = new PerformanceCounterCategory("GPU Engine"); gpu.ReadCategory(); } catch { gpu = null; }
    Say("ready\t" + Stopwatch.Frequency);
    uint last = uint.MaxValue;
    string target = null;
    for (int i = 0; ; i++) {
      while (true) {
        string cmd = null;
        lock (Commands) if (Commands.Count > 0) cmd = Commands.Dequeue();
        if (cmd == null) break;
        string[] a = cmd.Split('\t');
        if (a[0] == "quit") return;
        if (a[0] == "focus" && a.Length > 1) target = a[1];
        if (a[0] == "gpu" && a.Length > 2) GpuSnapshot(a[1], a[2] == "1");
        if (a[0] == "idle" && a.Length > 1) Say("idle\t" + a[1] + "\t" + IdleMs());
        if (a[0] == "wins" && a.Length > 1) Windows(a[1]);
        if (a[0] == "find" && a.Length > 2) Find(a[1], a[2]);
        // "cpu<tab>name,name,..." starts the busiest-program check (skipping
        // those programs); "cpu" alone stops it.
        uint spid;
        if (a[0] == "skippid" && a.Length > 1 && uint.TryParse(a[1], out spid)) skipPids.Add(spid);
        if (a[0] == "cpu") {
          if (a.Length > 1 && a[1].Length > 0) {
            cpuSkip = new HashSet<string>(a[1].ToLowerInvariant().Split(','));
            cpuSkip.Add("idle");
            cpuLast = null;
            cpuNames.Clear();
            cpuLabels.Clear();
          } else cpuSkip = null;
        }
        uint fpid;
        if (a[0] == "front" && a.Length > 2 && uint.TryParse(a[2], out fpid)) Say("front\t" + a[1] + "\t" + Front(fpid));
      }
      uint fp = ForegroundPid();
      if (fp != last) { last = fp; Say("fg\t" + fp + "\t" + Describe(fp)); }
      // Looking for the benchmark's window lists every process: twice a second
      // until it's found, then not again until the next benchmark.
      if (target != null && i % 2 == 0) {
        Process[] ps = Process.GetProcessesByName(target);
        uint[] pids = new uint[ps.Length];
        for (int k = 0; k < ps.Length; k++) { pids[k] = (uint)ps[k].Id; ps[k].Dispose(); }
        IntPtr h = pids.Length > 0 ? MainWindow(pids) : IntPtr.Zero;
        if (h != IntPtr.Zero) {
          Say("focus\t" + target + "\t" + (Array.IndexOf(pids, fp) >= 0 ? "already" : (Focus(h) ? "True" : "False")));
          target = null;
        }
      }
      if (cpuSkip != null && i % 4 == 0) CpuTick();
      if (i % 8 == 0 && app.HasExited) return;
      Thread.Sleep(250);
    }
  }
}
'@
[GdtMonitor]::Run($parent)
`;

const exeBase = (exeName) => path.basename(String(exeName || ''), '.exe').replace(/\.exe$/i, '').toLowerCase();

/**
 * Start the helper for a test. Returns:
 *   timeline         [{ at, pid, proc, label }], one entry per change of active window
 *   focus(exe, cb)   bring that program's biggest window to the front once, when
 *                    it opens; cb('already' | 'True' | 'False')
 *   front(pid)       Promise: bring the app's own window to the front ('already' | 'True' | 'False' | 'none')
 *   gpuSnapshot(describe)  Promise of { at, procs: Map pid → { proc, label, eng: { type: 100ns } } },
 *                    or null if Windows doesn't count GPU time
 *   stop()
 */
function startMonitor() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $parent = ${process.pid}; ${SCRIPT}`], { env, windowsHide: true });
  lowerPriority(child.pid);
  const timeline = [];
  const busy = [];
  const focusWaiters = new Map();
  const snaps = new Map();
  const idles = new Map();
  const fronts = new Map();
  const winLists = new Map();
  const finds = new Map();
  let n = 0;
  let buf = '';
  let gone = false;
  let freq = null;
  const finishSnap = (tag, value) => {
    const s = snaps.get(tag);
    if (!s) return;
    snaps.delete(tag);
    clearTimeout(s.timer);
    s.resolve(value);
  };
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const line of lines) {
      const f = line.split('\t');
      if (f[0] === 'ready') freq = Number(f[1]);
      else if (f[0] === 'cpu') busy.push({ at: steady.now(), pid: Number(f[1]), pct: Number(f[2]), proc: f[3] || '', label: (f[4] || '').trim() || f[3] || '' });
      else if (f[0] === 'fg') timeline.push({ at: steady.now(), pid: Number(f[1]), proc: f[2] || '', label: (f[3] || '').trim() || f[2] || '' });
      else if (f[0] === 'focus') {
        const cb = focusWaiters.get(f[1]);
        focusWaiters.delete(f[1]);
        if (cb) cb(f[2]);
      } else if (f[0] === 'gpu') {
        const s = snaps.get(f[1]);
        if (!s) continue;
        const eng = {};
        for (const kv of (f[3] || '').split(',')) {
          const [k, v] = kv.split('=');
          if (k && Number(v) > 0) eng[k] = Number(v);
        }
        s.procs.set(Number(f[2]), { proc: f[4] || '', label: (f[5] || '').trim() || f[4] || '', eng });
      } else if (f[0] === 'gpuend') {
        const s = snaps.get(f[1]);
        if (s) finishSnap(f[1], { at: s.at, procs: s.procs });
      } else if (f[0] === 'gpuerr') finishSnap(f[1], null);
      else if (f[0] === 'idle') {
        const r = idles.get(f[1]);
        idles.delete(f[1]);
        if (r) r(Number(f[2]) >= 0 ? Number(f[2]) : null);
      } else if (f[0] === 'win') {
        const w = winLists.get(f[1]);
        if (w) w.list.push({ pid: Number(f[2]), proc: f[3] || '', label: (f[4] || '').trim() || f[3] || '', path: f[5] || null, title: f[6] || '' });
      } else if (f[0] === 'winsend') {
        const w = winLists.get(f[1]);
        winLists.delete(f[1]);
        if (w) w.resolve(w.list);
      } else if (f[0] === 'found') {
        const r = finds.get(f[1]);
        finds.delete(f[1]);
        if (r) r((f[2] || '').split(',').filter(Boolean).map(Number));
      } else if (f[0] === 'front') {
        const r = fronts.get(f[1]);
        fronts.delete(f[1]);
        if (r) r(f[2] || null);
      }
    }
  });
  child.stderr.on('data', () => {});
  child.stdin.on('error', () => {});
  child.on('error', () => { gone = true; });
  child.on('close', () => {
    gone = true;
    for (const tag of snaps.keys()) finishSnap(tag, null);
    for (const r of idles.values()) r(null);
    idles.clear();
    for (const r of fronts.values()) r(null);
    fronts.clear();
    for (const w of winLists.values()) w.resolve([]);
    winLists.clear();
    for (const r of finds.values()) r([]);
    finds.clear();
  });
  const send = (line) => { if (!gone) child.stdin.write(`${line}\n`); };
  return {
    timeline,
    busy,
    get freq() { return freq; }, // Windows' performance counter, ticks per second (null until the helper's first answer)
    // The busiest other program each second (into busy), skipping these
    // programs (names or paths); watchCpu(null) stops.
    watchCpu(skip) {
      if (!skip) { send('cpu'); return; }
      send(`cpu\t${[...new Set(skip.map(exeBase).filter(Boolean))].join(',')}`);
    },
    // One of DriverDuel's own processes (the deep tracer): never the busy program.
    skipPid(pid) { if (pid) send(`skippid\t${pid}`); },
    focus(exeName, cb) {
      const target = exeBase(exeName);
      if (cb) focusWaiters.set(target, cb);
      send(`focus\t${target}`);
    },
    // Milliseconds since anyone last used the keyboard or mouse (null if unknown).
    idleMs() {
      if (gone) return Promise.resolve(null);
      const tag = `i${++n}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => { idles.delete(tag); resolve(null); }, 5000);
        idles.set(tag, (v) => { clearTimeout(timer); resolve(v); });
        send(`idle\t${tag}`);
      });
    },
    // Bring this process's own window to the front: 'already' | 'True' | 'False' |
    // 'none' (it has no window, as on the command line) | null (unknown).
    front(pid = process.pid) {
      if (gone) return Promise.resolve(null);
      const tag = `f${++n}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => { fronts.delete(tag); resolve(null); }, 5000);
        fronts.set(tag, (v) => { clearTimeout(timer); resolve(v); });
        send(`front\t${tag}\t${pid}`);
      });
    },
    // Programs with a window open now (Watch a game): [{ pid, proc, label, path, title }].
    windows() {
      if (gone) return Promise.resolve([]);
      const tag = `w${++n}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => { winLists.delete(tag); resolve([]); }, 10000);
        winLists.set(tag, { list: [], resolve: (v) => { clearTimeout(timer); resolve(v); } });
        send(`wins\t${tag}`);
      });
    },
    // Pids of running processes started from this .exe path.
    find(exePath) {
      if (gone || !exePath) return Promise.resolve([]);
      const tag = `p${++n}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => { finds.delete(tag); resolve([]); }, 10000);
        finds.set(tag, (v) => { clearTimeout(timer); resolve(v); });
        send(`find\t${tag}\t${String(exePath).replace(/[\t\r\n]/g, ' ')}`);
      });
    },
    get gone() { return gone; },
    gpuSnapshot(describe = false) {
      if (gone) return Promise.resolve(null);
      const tag = String(++n);
      return new Promise((resolve) => {
        // Taken when asked, not when answered.
        snaps.set(tag, { at: steady.now(), procs: new Map(), resolve, timer: setTimeout(() => finishSnap(tag, null), 15000) });
        send(`gpu\t${tag}\t${describe ? 1 : 0}`);
      });
    },
    stop() {
      send('quit');
      setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, 2000).unref();
    },
  };
}

/**
 * How long other programs had the active window between two moments, by
 * program, longest first: [{ label, ms }]. Time before the first entry, and
 * moments with no active window, aren't counted.
 */
function awayTime(timeline, exeName, from, to) {
  const self = exeBase(exeName);
  const byLabel = new Map();
  if (!timeline || !(to > from)) return [];
  for (let i = 0; i < timeline.length; i++) {
    const e = timeline[i];
    const start = Math.max(e.at, from);
    const end = Math.min(i + 1 < timeline.length ? timeline[i + 1].at : to, to);
    if (end <= start || !e.pid || !e.proc || e.proc.toLowerCase() === self) continue;
    byLabel.set(e.label || e.proc, (byLabel.get(e.label || e.proc) || 0) + (end - start));
  }
  return [...byLabel].map(([label, ms]) => ({ label, ms })).sort((x, y) => y.ms - x.ms);
}

const fmtS = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

// "Brave Browser was the active window for 48 s of this run, not the benchmark."
function describeAway(list) {
  const shown = (list || []).filter((x) => x.ms >= 1000);
  if (shown.length === 0) return null;
  if (shown.length === 1) return `${shown[0].label} was the active window for ${fmtS(shown[0].ms)} of this run, not the benchmark.`;
  const total = shown.reduce((t, x) => t + x.ms, 0);
  return `Other programs were the active window for ${fmtS(total)} of this run, not the benchmark (${shown.map((x) => `${x.label} ${fmtS(x.ms)}`).join(', ')}).`;
}

// Windows and the app itself: always some GPU use, never something to close.
const GPU_IGNORE = new Set(['', 'idle', 'system', 'dwm', 'csrss', 'presentmon', 'nvidia-smi']);
const ENGINE_WORDS = {
  '3d': 'drawing', videodecode: 'video playback', videoprocessing: 'video playback', videoencode: 'video recording',
  compute: 'compute work', compute_0: 'compute work', compute_1: 'compute work', cuda: 'compute work',
};

/**
 * Other programs' GPU use between two snapshots, most first:
 * [{ label, ms, kind }], where ms is GPU time (all engines) and kind says
 * what for ("video playback"). Leaves out the benchmark, Windows, the app's
 * own processes, and anything under minMs.
 */
function gpuUse(before, after, { exeName, selfNames = [], minMs = 1000 } = {}) {
  if (!before || !after) return [];
  const skip = new Set([...GPU_IGNORE, exeBase(exeName), ...selfNames.map(exeBase)]);
  const byLabel = new Map();
  for (const [pid, p] of after.procs) {
    if (skip.has(String(p.proc || '').toLowerCase())) continue;
    const old = before.procs.get(pid);
    let ms = 0;
    let top = null;
    let topMs = 0;
    for (const [eng, v] of Object.entries(p.eng)) {
      // A process that wasn't there at the start started during the run.
      const d = (v - ((old && old.eng[eng]) || 0)) / 10000;
      if (d <= 0) continue;
      ms += d;
      if (eng !== 'copy' && d > topMs) { topMs = d; top = eng; }
    }
    if (ms <= 0) continue;
    const label = p.label || p.proc || `process ${pid}`;
    const e = byLabel.get(label) || { label, ms: 0, kinds: new Map() };
    e.ms += ms;
    if (top) e.kinds.set(top, (e.kinds.get(top) || 0) + topMs);
    byLabel.set(label, e);
  }
  return [...byLabel.values()].filter((e) => e.ms >= minMs).map((e) => {
    let kind = null;
    let best = 0;
    for (const [k, v] of e.kinds) if (v > best) { best = v; kind = k; }
    return { label: e.label, ms: e.ms, kind: kind ? ENGINE_WORDS[kind] || `${kind} work` : null };
  }).sort((x, y) => y.ms - x.ms);
}

// "Brave Browser used the GPU for 6 s (video playback) during this run, besides the benchmark."
function describeGpu(list, what = 'run') {
  if (!list || list.length === 0) return null;
  const one = (x) => `${x.label} ${fmtS(x.ms)}${x.kind ? ` (${x.kind})` : ''}`;
  const lead = list.length === 1
    ? `${list[0].label} used the GPU for ${fmtS(list[0].ms)}${list[0].kind ? ` (${list[0].kind})` : ''} during this ${what}, besides the benchmark.`
    : `Other programs used the GPU during this ${what}, besides the benchmark: ${list.map(one).join(', ')}.`;
  return `${lead} That takes GPU time from the benchmark and can lower its results; close ${list.length === 1 ? 'it' : 'them'} before testing.`;
}

/**
 * Test hook: a stand-in for startMonitor(). The benchmark has the active
 * window, except in the launches the schedule names, and no other program
 * uses the GPU, except as scheduled:
 *   { watch: 3, label: 'Brave Browser' }   Brave active for all of the 3rd launch
 *   { gpu: 2, label: 'Brave Browser', proc: 'brave', engine: 'videodecode', ms: 8000 }
 *                                          Brave used 8 s of video decoding in the 2nd launch
 */
function fakeMonitor(schedule = []) {
  let launch = 0;
  let snaps = 0;
  const timeline = [];
  const busy = [];
  const timers = [];
  const later = (s, fn) => { const t = setTimeout(fn, s * 1000); if (t.unref) t.unref(); timers.push(t); };
  const usage = new Map(); // pid → { proc, label, eng }
  const snapshot = () => ({
    at: steady.now(),
    procs: new Map([...usage].map(([pid, p]) => [pid, { ...p, eng: { ...p.eng } }])),
  });
  return {
    timeline,
    busy,
    // { busy: N, label, proc, pct, atS, forS }: another program is busy for
    // forS seconds, atS seconds after the check for launch N starts (just
    // before that launch).
    watchCpu(skip) {
      if (!skip) return;
      for (const x of schedule.filter((e) => e.busy === launch + 1)) {
        for (let k = 0; k < (x.forS || 1); k++) {
          later((x.atS || 0) + k, () => busy.push({ at: steady.now(), pid: 300, pct: x.pct || 40, proc: x.proc || 'fakebusy', label: x.label || x.proc || 'fakebusy' }));
        }
      }
    },
    focus(exeName, cb) {
      launch++;
      // { away: N, label, atS, forS }: another window is active for forS
      // seconds, atS seconds after launch N.
      for (const x of schedule.filter((e) => e.away === launch)) {
        const own = { pid: 1, proc: exeBase(exeName), label: exeBase(exeName) };
        later(x.atS, () => timeline.push({ at: steady.now(), pid: 2, proc: x.proc || 'fakeother', label: x.label }));
        later(x.atS + (x.forS || 0.3), () => timeline.push({ at: steady.now(), ...own }));
      }
      const other = schedule.find((x) => x.watch === launch);
      timeline.push(other
        ? { at: steady.now(), pid: 2, proc: 'fakeother', label: other.label }
        : { at: steady.now(), pid: 1, proc: exeBase(exeName), label: exeBase(exeName) });
      if (cb) setImmediate(() => cb(other ? 'False' : 'already'));
    },
    // { inUse: N, label, forS }: someone uses another program for forS
    // seconds just before launch N.
    idleMs() {
      const x = schedule.find((e) => e.inUse === launch + 1);
      if (!x) return Promise.resolve(60000);
      if (!x.until) {
        x.until = steady.now() + x.forS * 1000;
        timeline.push({ at: steady.now(), pid: 2, proc: 'fakeother', label: x.label });
      }
      return Promise.resolve(steady.now() < x.until ? 0 : steady.now() - x.until);
    },
    // The app's window comes to the front if another program had it.
    front() {
      const active = timeline[timeline.length - 1];
      if (!active || active.pid !== 2) return Promise.resolve('already');
      timeline.push({ at: steady.now(), pid: process.pid, proc: 'driverduel', label: 'DriverDuel' });
      return Promise.resolve('True');
    },
    gpuSnapshot() {
      snaps++;
      // Every launch takes two snapshots; the 2nd one adds that launch's use.
      if (snaps % 2 === 0) {
        for (const x of schedule.filter((s) => s.gpu === launch)) {
          const pid = 100 + schedule.indexOf(x);
          const p = usage.get(pid) || { proc: x.proc || 'fakeother', label: x.label, eng: {} };
          p.eng[x.engine || '3d'] = (p.eng[x.engine || '3d'] || 0) + x.ms * 10000;
          usage.set(pid, p);
        }
      }
      return Promise.resolve(snapshot());
    },
    stop() { for (const t of timers) clearTimeout(t); },
  };
}

module.exports = { startMonitor, awayTime, describeAway, gpuUse, describeGpu, exeBase, fakeMonitor };
