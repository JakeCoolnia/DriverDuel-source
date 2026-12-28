// DriverDuel's deep tracer (1.1.0, PLAN-1.1.0.md): a real-time Windows
// kernel event trace (ETW), the same events Windows Performance Recorder and
// LatencyMon read, kept small: only what can explain a stutter is saved, and
// only while it runs. Nothing is added to the game and its memory is never
// read. Runs inside the app's PowerShell (main/tracer.cjs), which needs admin.
//
// Commands on stdin, one per line, fields split by tabs:
//   start <flags> [flush ms] [buffer KB]   starts the trace session (a stale one of the same name is stopped first)
//   target <pid>            the game: its threads, hard faults and shader cache files are followed
//   sync <tag>              -> "sync <tag> <now ms>" (the trace's clock, to line up with the app's)
//   dump <tag>              -> what was saved, one record per line, then "dumpend <tag>"
//   inject <provider> <opcode> <version> <cpu> <tid> <pid> <ticks> <hex>   test hook: one made-up event
//   finish                  stops the session once every event is read, with the names of the files still open; then dump
//   stop                    stops the session (also when the app goes away)
// Output: "ready <ticks per second>", "started", "error <code> <message>", and the replies.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static unsafe class DdTrace {
  public const string SESSION = "DriverDuelTrace";
  const uint WNODE_FLAG_TRACED_GUID = 0x00020000;
  const uint EVENT_TRACE_REAL_TIME_MODE = 0x00000100;
  const uint EVENT_TRACE_SYSTEM_LOGGER_MODE = 0x02000000;
  const uint PROCESS_TRACE_MODE_REAL_TIME = 0x00000100;
  const uint PROCESS_TRACE_MODE_RAW_TIMESTAMP = 0x00001000;
  const uint PROCESS_TRACE_MODE_EVENT_RECORD = 0x10000000;
  const int PROPS = 120;
  const int PROPS_ALL = PROPS + 2048;

  // The kernel's classic event groups, by the first 4 bytes of their GUID.
  const uint PERFINFO = 0xce1dbfb4; // DPC, ISR
  const uint THREAD = 0x3d6fa8d1;   // thread start, context switch
  const uint PAGEFAULT = 0x3d6fa8d3;
  const uint DISKIO = 0x3d6fa8d4;
  const uint IMAGE = 0x2cb15d1d;
  const uint FILEIO = 0x90cbdc39;

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int StartTraceW(out long handle, string name, IntPtr props);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int ControlTraceW(long handle, string name, IntPtr props, uint code);
  [DllImport("advapi32.dll")] static extern long OpenTraceW(IntPtr logfile);
  [DllImport("advapi32.dll")] static extern int ProcessTrace(long[] handles, uint count, IntPtr start, IntPtr end);
  [DllImport("advapi32.dll")] static extern int CloseTrace(long handle);
  [DllImport("kernel32.dll")] static extern bool QueryPerformanceCounter(out long v);
  [DllImport("kernel32.dll")] static extern bool QueryPerformanceFrequency(out long v);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWaitableTimerExW(IntPtr security, string name, uint flags, uint access);
  [DllImport("kernel32.dll")] static extern bool SetWaitableTimer(IntPtr timer, ref long due, int periodMs, IntPtr done, IntPtr arg, bool resume);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate void RecordCallback(IntPtr rec);

  static readonly object gate = new object();
  static readonly object outGate = new object();
  static RecordCallback keep; // the callback must outlive ProcessTrace
  static long freq, t0;
  static long session, consumer = -1;
  static IntPtr logfile = IntPtr.Zero;
  static Thread pump;
  static Timer flusher;
  static Process guard;
  static int bufferKb = 256;
  // Silences only mean something while context switches are traced: without
  // them, idle CPU cores go quiet for milliseconds on their own.
  static bool gapsOn = true;

  // The heartbeat (a watch): a thread that wakes every millisecond, each wake a
  // context switch in the trace. An idle PC goes quiet for milliseconds by
  // itself (measured 2026-12-22: 78 and 145 silences of 4 ms in 15 s on the
  // desktop, 1 and 0 with this); with it, only a real stop of every CPU does.
  static volatile bool beating;
  static long beats;
  static void StartBeat() {
    beating = true;
    var th = new Thread(() => {
      IntPtr timer = CreateWaitableTimerExW(IntPtr.Zero, null, 2, 0x1F0003); // 2: high resolution
      if (timer == IntPtr.Zero) return; // before Windows 10 1803: no heartbeat
      long due = -10000; // 1 ms, in 100 ns
      if (SetWaitableTimer(timer, ref due, 1, IntPtr.Zero, IntPtr.Zero, false)) while (beating) { WaitForSingleObject(timer, 1000); Interlocked.Increment(ref beats); }
      CloseHandle(timer);
    });
    th.IsBackground = true;
    th.Priority = ThreadPriority.Highest;
    th.Start();
  }

  static uint target;

  // What's kept: small, and only the things that explain a stutter.
  struct Mod { public ulong Base, End; public string Name; }
  static readonly List<Mod> mods = new List<Mod>();
  static bool modsSorted;
  static readonly Dictionary<uint, uint> threadPid = new Dictionary<uint, uint>();
  static readonly Dictionary<uint, long> preemptedAt = new Dictionary<uint, long>();
  static readonly Dictionary<uint, uint> preemptedBy = new Dictionary<uint, uint>();
  static readonly HashSet<ulong> cacheFiles = new HashSet<ulong>();
  // The files the game opened while traced. One it had open before is written to without a name:
  // noted ("fw", one per 10 ms and file). Windows says a file's name when it's let go of, and every
  // open file's when the session stops (tried 2026-12-28): then it's known if it was the shader cache.
  static readonly HashSet<ulong> opened = new HashSet<ulong>();
  class Unnamed { public int id; public long last; }
  static readonly Dictionary<ulong, Unnamed> unnamed = new Dictionary<ulong, Unnamed>(); // by file key, until named
  static readonly List<string> fileNames = new List<string>(); // by id; null: no name yet
  static readonly List<string> lost = new List<string>(); // the lost counts when the session stopped
  static readonly List<string> records = new List<string>();
  static readonly Dictionary<uint, string> names = new Dictionary<uint, string>();
  static readonly Dictionary<string, long> stats = new Dictionary<string, long>();
  static long events; // how many arrived, of any kind
  // Which quarter-milliseconds had any event at all, on any CPU: a whole-PC
  // silence while a game runs is the mark of a firmware pause (SMI).
  static readonly List<ulong[]> bins = new List<ulong[]>();
  const int BINS_PER_CHUNK = 240000 / 64 * 64; // a minute of quarter-milliseconds
  const int MAX_RECORDS = 500000;
  static long dropped;

  static void Say(string s) { lock (outGate) { Console.Out.WriteLine(s); Console.Out.Flush(); } }
  static double Ms(long ticks) { return ticks * 1000.0 / freq; }
  static string F(double v) { return v.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture); }

  static IntPtr Props(uint flags) {
    IntPtr p = Marshal.AllocHGlobal(PROPS_ALL);
    for (int i = 0; i < PROPS_ALL; i += 4) Marshal.WriteInt32(p, i, 0);
    Marshal.WriteInt32(p, 0, PROPS_ALL);
    Marshal.Copy(new Guid("8a2f3c51-5d1e-4b7a-9a61-1e0d2b7c4f90").ToByteArray(), 0, new IntPtr(p.ToInt64() + 24), 16);
    Marshal.WriteInt32(p, 40, 1); // timestamps: the performance counter (QPC), as the app's own clock
    Marshal.WriteInt32(p, 44, unchecked((int)WNODE_FLAG_TRACED_GUID));
    Marshal.WriteInt32(p, 48, bufferKb);
    Marshal.WriteInt32(p, 52, 2 * Environment.ProcessorCount);
    Marshal.WriteInt32(p, 56, Math.Max(64, 8 * Environment.ProcessorCount));
    Marshal.WriteInt32(p, 64, unchecked((int)(EVENT_TRACE_REAL_TIME_MODE | EVENT_TRACE_SYSTEM_LOGGER_MODE)));
    Marshal.WriteInt32(p, 68, 1); // flush every second
    Marshal.WriteInt32(p, 72, unchecked((int)flags));
    Marshal.WriteInt32(p, 116, PROPS); // the session's name goes here
    return p;
  }

  // Stops a session of our name left by a crash (or an older copy). 0 if one was stopped.
  public static int StopStale() {
    IntPtr p = Props(0);
    try { return ControlTraceW(0, SESSION, p, 1); } finally { Marshal.FreeHGlobal(p); }
  }

  public static void Start(uint flags, int flushMs) {
    gapsOn = (flags & 0x10) != 0;
    StopStale();
    IntPtr p = Props(flags);
    int rc;
    try { rc = StartTraceW(out session, SESSION, p); } finally { Marshal.FreeHGlobal(p); }
    if (rc != 0) { Say("error\t" + rc + "\t" + new System.ComponentModel.Win32Exception(rc).Message); return; }
    // The consumer: EVENT_TRACE_LOGFILEW, 448 bytes on 64-bit Windows.
    logfile = Marshal.AllocHGlobal(448);
    for (int i = 0; i < 448; i += 4) Marshal.WriteInt32(logfile, i, 0);
    Marshal.WriteIntPtr(logfile, 8, Marshal.StringToHGlobalUni(SESSION));
    Marshal.WriteInt32(logfile, 28, unchecked((int)(PROCESS_TRACE_MODE_REAL_TIME | PROCESS_TRACE_MODE_EVENT_RECORD | PROCESS_TRACE_MODE_RAW_TIMESTAMP)));
    keep = OnEvent;
    Marshal.WriteIntPtr(logfile, 424, Marshal.GetFunctionPointerForDelegate(keep));
    consumer = OpenTraceW(logfile);
    if (consumer == -1) { int e = Marshal.GetLastWin32Error(); Stop(); Say("error\t" + e + "\tCouldn't read the trace"); return; }

    pump = new Thread(() => { ProcessTrace(new long[] { consumer }, 1, IntPtr.Zero, IntPtr.Zero); });
    pump.IsBackground = true;
    pump.Priority = ThreadPriority.AboveNormal;
    pump.Start();
    // Events reach the reader when a buffer is handed over. Windows' own
    // once-a-second flush doesn't always happen for a real-time kernel
    // session, so the buffers are flushed here too: a stutter's events then
    // arrive within about a second.
    if (flushMs > 0) flusher = new Timer((o) => Flush(), null, flushMs, flushMs);
    StartGuard();
    Say("started");
  }

  static void Flush() {
    long s = session;
    if (s == 0) return;
    IntPtr p = Props(0);
    try { ControlTraceW(s, null, p, 3); } finally { Marshal.FreeHGlobal(p); }
  }

  // Events Windows couldn't hand over (buffers full): if many, the trace missed things.
  static List<string> Lost() {
    var l = new List<string>();
    IntPtr q = Props(0);
    try {
      if (ControlTraceW(session, null, q, 0) == 0) {
        l.Add("stat\tevents lost\t" + Marshal.ReadInt32(q, 88));
        l.Add("stat\tbuffers lost\t" + Marshal.ReadInt32(q, 100));
      }
    } finally { Marshal.FreeHGlobal(q); }
    return l;
  }

  // drain: first read all that's left, which ends with the open files' names (0.3 s when tried).
  public static void Stop(bool drain = false) {
    beating = false;
    if (flusher != null) { flusher.Dispose(); flusher = null; }
    if (drain && session != 0) lost.AddRange(Lost()); // before the names: one of those lost only leaves a file unnamed
    IntPtr p = Props(0);
    int rc;
    try { rc = session != 0 ? ControlTraceW(session, null, p, 1) : ControlTraceW(0, SESSION, p, 1); } finally { Marshal.FreeHGlobal(p); }
    session = 0;
    if (drain && rc == 0 && pump != null) pump.Join(10000);
    if (consumer != -1) { CloseTrace(consumer); consumer = -1; }
    if (pump != null) pump.Join(3000);
    StopGuard();
  }

  // When the app dies, Windows ends this tracer at once (Node keeps its
  // children in a job that's closed with it), before it can stop the session.
  // So a small guard is started outside that job (Node's job lets its
  // children's children leave it): it waits for this tracer to exit and, if
  // the session wasn't stopped cleanly (the guard is closed then), stops it.
  static void StartGuard() {
    try {
      int me = Process.GetCurrentProcess().Id;
      string cmd = "$p = Get-Process -Id " + me + " -ErrorAction SilentlyContinue; if ($p) { $p.WaitForExit() }; & logman.exe stop " + SESSION + " -ets *> $null";
      var si = new ProcessStartInfo("powershell.exe", "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command \"" + cmd + "\"");
      si.UseShellExecute = false;
      si.CreateNoWindow = true;
      guard = Process.Start(si);
      try { guard.PriorityClass = ProcessPriorityClass.BelowNormal; } catch { /* fine */ }
    } catch (Exception ex) { lock (gate) Count("guard error: " + ex.GetType().Name, 1); }
  }

  static void StopGuard() {
    var g = guard;
    guard = null;
    if (g == null) return;
    try { if (!g.HasExited) g.Kill(); } catch { /* gone */ }
    g.Dispose();
  }

  static void Count(string k, long n) { long v; stats.TryGetValue(k, out v); stats[k] = v + n; }

  static void Mark(long ts) {
    long b = (ts - t0) * 4000 / freq; // quarter-milliseconds since start
    if (b < 0) return;
    int chunk = (int)(b / BINS_PER_CHUNK);
    if (chunk > 60 * 6) return; // 6 hours at most
    while (bins.Count <= chunk) bins.Add(new ulong[BINS_PER_CHUNK / 64]);
    int i = (int)(b % BINS_PER_CHUNK);
    bins[chunk][i >> 6] |= 1UL << (i & 63);
  }

  // A watch (hold > 0) holds only the last holdMs of records (recent); those
  // in a window the app asks for (keep: around a stutter, told live) are kept
  // for good. A benchmark run (hold 0) keeps every record. at: the record's time;
  // ms: how long it took.
  // held: how many open windows it's in; saved: one of them picked it.
  // from, to: when it started and ended ("cs" is timed by its start, the others by their end).
  class Rec { public double at, ms, from, to; public string r; public int held; public bool saved; }
  static double holdMs;
  static Queue<Rec> recent = new Queue<Rec>();

  // Each kept window keeps at most PER_WINDOW records, those nearest its slow
  // frame (core) and the longest inside it, so one busy spot (a loading
  // screen) can't fill MAX_RECORDS and leave the rest of a long watch with none
  // (a real 22-minute watch, 2026-12-21). A window is settled holdMs after it ends (late records).
  // Windows overlap when stutters are close together: each picks from every record
  // in it, and one picked twice is saved once. (Given to one window only, a stutter
  // lost its own records to its neighbour's: a real watch, 2026-12-23.)
  // Past FULL_RECORDS each keeps LATE_PER_WINDOW: a watch with stutters all the way
  // through ran out of room in 12 minutes (2026-12-25), and its later ones got no cause.
  // On a real watch, 95% of slow frames had 21 records or fewer in them.
  const int PER_WINDOW = 250, LATE_PER_WINDOW = 40;
  const int FULL_RECORDS = 200000;
  const double SC_MS = 1; // a shader cache use has no length: it goes before the many tiny records
  static long trimmed;
  // Time cut from within CUT_NEAR_MS of a slow frame: "cut", from, to (the slow frame's own
  // start and end), ms, and how far from the slow frame the nearest one cut was: up to there the
  // window has every record. Said with the dump, so no cause found is never said of a stutter whose
  // records were cut (shared/deep.cjs heldBy).
  const double CUT_NEAR_MS = 200;
  const double WRITE_CUT_MS = 1e6; // a shader cache use explains a stutter of any length
  // Notes ("sd", "fw") are never a cause by themselves (yet: an unnamed file's name can come later),
  // so they have places of their own, and a game that reads a lot can't push the causes out:
  // a quarter as many for short disk accesses, and each unnamed file's writes thinned out (Thin).
  static bool IsWrite(string r) { return r.StartsWith("fw", StringComparison.Ordinal); }
  static bool IsNote(string r) { return r.StartsWith("sd", StringComparison.Ordinal) || IsWrite(r); }
  static long notes; // how many of the records are notes
  static readonly List<string> cuts = new List<string>();
  class Win {
    public double from, to, coreFrom, coreTo;
    public List<Rec> got = new List<Rec>();
  }
  static long keeps;
  static readonly Queue<Win> open = new Queue<Win>();
  static double latest = double.MinValue;

  // The window's records nearest its slow frame, the longest first inside it (at
  // most PER_WINDOW, or LATE_PER_WINDOW), in time order. A freeze of a second can hold thousands:
  // the long ones are what explains it, wherever in it they are.
  static List<Rec> Pick(Win w) {
    int most = records.Count - notes < FULL_RECORDS ? PER_WINDOW : LATE_PER_WINDOW;
    // A long one that only reaches into the slow frame is inside it too.
    Func<Rec, double> dist = (x) => x.to < w.coreFrom ? w.coreFrom - x.to : x.from > w.coreTo ? x.from - w.coreTo : 0;
    var kept = new List<Rec>();
    double ms = 0, near = CUT_NEAR_MS;
    kept.AddRange(w.got.Where((x) => IsWrite(x.r)).GroupBy((x) => x.r.Substring(x.r.LastIndexOf('\t'))).SelectMany((g) => Thin(w, g)));
    foreach (bool note in new[] { false, true }) {
      var all = w.got.Where((x) => !IsWrite(x.r) && IsNote(x.r) == note).ToList();
      int limit = note ? most / 4 : most;
      if (all.Count > limit) {
        var ranked = all.OrderBy(dist).ThenByDescending((x) => x.ms).ToList();
        all = ranked.Take(limit).ToList();
        ms += ranked.Skip(limit).Where((x) => dist(x) <= CUT_NEAR_MS).Sum((x) => x.r.StartsWith("sc", StringComparison.Ordinal) ? WRITE_CUT_MS : x.ms);
        near = Math.Min(near, dist(ranked[limit]));
      }
      kept.AddRange(all);
    }
    if (ms > 0) cuts.Add("cut\t" + F(w.coreFrom) + "\t" + F(w.coreTo) + "\t" + F(ms) + "\t" + F(near));
    return kept.OrderBy((x) => x.at).ToList();
  }

  // One file's writes near the slow frame, thinned out so any stretch of WRITE_GAP_MS or more that had one
  // still has one: every question shared/deep.cjs asks is about a longer stretch, up to 100 ms further out than
  // the slow frame, which can itself be 100 ms off this one (watch.cjs coverage). One well inside a long freeze
  // is in all of them, so it's enough by itself.
  const double WRITE_GAP_MS = 50;
  static IEnumerable<Rec> Thin(Win w, IEnumerable<Rec> writes) {
    var all = writes.Where((x) => x.at >= w.coreFrom - CUT_NEAR_MS && x.at <= w.coreTo + CUT_NEAR_MS).OrderBy((x) => x.at).ToList();
    var inside = all.FirstOrDefault((x) => x.at >= w.coreFrom + CUT_NEAR_MS / 2 && x.at <= w.coreTo - CUT_NEAR_MS / 2);
    if (inside != null) return new List<Rec> { inside };
    var kept = new List<Rec>();
    for (int i = 0; i < all.Count; i++) {
      if (i == 0 || i == all.Count - 1 || all[i + 1].at - kept[kept.Count - 1].at > WRITE_GAP_MS) kept.Add(all[i]);
    }
    return kept;
  }

  static void Close(Win w) {
    foreach (var x in Pick(w)) {
      if (x.saved) continue;
      x.saved = true;
      if (records.Count >= MAX_RECORDS) { dropped++; continue; }
      records.Add(x.r);
      if (IsNote(x.r)) notes++;
    }
    foreach (var x in w.got) if (--x.held == 0 && !x.saved) trimmed++;
  }

  static void Keep(double at, double ms, string r) {
    if (holdMs > 0) {
      if (at > latest) {
        latest = at;
        while (open.Count > 0 && open.Peek().to < latest - holdMs) Close(open.Dequeue());
      }
      bool starts = r.StartsWith("cs", StringComparison.Ordinal);
      var x = new Rec { at = at, ms = ms, r = r, from = starts ? at : at - ms, to = starts ? at + ms : at };
      // Any part of it in the window: a read of many seconds ends long after the stutter it started.
      foreach (var w in open) if (x.to >= w.from && x.from <= w.to) { w.got.Add(x); x.held++; }
      recent.Enqueue(x); // a stutter seen later may want it too
      while (recent.Count > 0 && recent.Peek().at < at - holdMs) recent.Dequeue();
      return;
    }
    if (records.Count >= MAX_RECORDS) { dropped++; return; }
    records.Add(r);
  }

  static void KeepWindow(double from, double to, double coreFrom, double coreTo) {
    var w = new Win { from = from, to = to, coreFrom = coreFrom, coreTo = coreTo };
    foreach (var x in recent) if (x.to >= from && x.from <= to) { w.got.Add(x); x.held++; }
    keeps++;
    open.Enqueue(w);
  }

  static string ModuleOf(ulong addr) {
    if (!modsSorted) { mods.Sort((a, b) => a.Base.CompareTo(b.Base)); modsSorted = true; }
    int lo = 0, hi = mods.Count - 1;
    while (lo <= hi) {
      int mid = (lo + hi) / 2;
      if (mods[mid].Base <= addr) { if (addr < mods[mid].End) return mods[mid].Name; lo = mid + 1; } else hi = mid - 1;
    }
    return "?";
  }

  static uint PidOf(uint tid) { uint p; return threadPid.TryGetValue(tid, out p) ? p : uint.MaxValue; }

  static string Str(byte* d, int len, int at) {
    if (at < 0 || at >= len) return "";
    var sb = new StringBuilder();
    for (int i = at; i + 1 < len; i += 2) { char c = (char)(d[i] | (d[i + 1] << 8)); if (c == 0) break; sb.Append(c); }
    return sb.ToString();
  }

  static bool IsShaderCache(string path) {
    string p = path.ToLowerInvariant();
    return p.Contains("\\dxcache\\") || p.Contains("\\glcache\\") || p.Contains("\\d3dscache\\") || p.Contains("\\nv_cache\\")
      || p.Contains("\\vkcache\\") || p.Contains("\\shadercache\\") || p.Contains("\\amd\\dxcache") || p.Contains("\\amd\\dx9cache");
  }

  static void OnEvent(IntPtr r) {
    byte* e = (byte*)r;
    try {
      long ts = *(long*)(e + 16);
      uint prov = *(uint*)(e + 24);
      byte ver = e[42], op = e[45];
      ushort len = *(ushort*)(e + 86);
      byte* d = *(byte**)(e + 96);
      uint htid = *(uint*)(e + 8);
      lock (gate) {
        Mark(ts);
        events++;
        if (d == null) return;
        if (prov == PERFINFO && len >= 16 && (op == 66 || op == 68 || op == 69 || op == 67 || op == 50)) {
          long start = *(long*)d;
          ulong routine = *(ulong*)(d + 8);
          long dur = ts - start;
          if (dur < 0 || dur > freq) return;
          bool isr = op == 67 || op == 50;
          // Every DPC/ISR of 50 µs or longer (most take a few µs).
          if (dur * 20000 >= freq) Keep(Ms(ts - t0), Ms(dur), (isr ? "isr\t" : "dpc\t") + F(Ms(ts - t0)) + "\t" + F(Ms(dur)) + "\t" + ModuleOf(routine));
        } else if (prov == THREAD && (op == 1 || op == 3) && len >= 8) {
          threadPid[*(uint*)(d + 4)] = *(uint*)d;
        } else if (prov == THREAD && op == 36 && len >= 16 && target != 0) {
          uint next = *(uint*)d, prev = *(uint*)(d + 4);
          byte prevState = d[14];
          // The game's thread taken off the CPU while it still had work (Ready): preempted.
          if (prev != 0 && PidOf(prev) == target && (prevState == 1 || prevState == 7)) {
            preemptedAt[prev] = ts;
            preemptedBy[prev] = PidOf(next);
          }
          long since;
          if (next != 0 && preemptedAt.TryGetValue(next, out since)) {
            preemptedAt.Remove(next);
            long dur = ts - since;
            uint by; preemptedBy.TryGetValue(next, out by);
            if (dur * 2000 >= freq) Keep(Ms(since - t0), Ms(dur), "cs\t" + F(Ms(since - t0)) + "\t" + F(Ms(dur)) + "\t" + by);
          }
        } else if (prov == IMAGE && (op == 3 || op == 10) && len >= 60) {
          uint pid = *(uint*)(d + 16);
          if (pid != 0) return; // kernel drivers only: they run the DPCs and ISRs
          ulong b = *(ulong*)d, size = *(ulong*)(d + 8);
          string path = Str(d, len, 56);
          int slash = path.LastIndexOf('\\');
          mods.Add(new Mod { Base = b, End = b + size, Name = slash >= 0 ? path.Substring(slash + 1) : path });
          modsSorted = false;
        } else if (prov == DISKIO && (op == 10 || op == 11) && len >= 48) {
          ulong resp = *(ulong*)(d + 40);
          double lat = resp * 1000.0 / freq;
          if (lat < 1) return;
          uint tid = len >= 52 ? *(uint*)(d + 48) : htid;
          uint pid = PidOf(tid);
          // Too short to be a slow disk by itself; the game's own can add up ("sd").
          if (lat < 10) { if (target != 0 && pid == target) Keep(Ms(ts - t0), lat, "sd\t" + F(Ms(ts - t0)) + "\t" + F(lat)); return; }
          Keep(Ms(ts - t0), lat, "disk\t" + F(Ms(ts - t0)) + "\t" + F(lat) + "\t" + (pid == uint.MaxValue ? "" : pid.ToString()) + "\t" + *(uint*)(d + 8) + "\t" + (op == 11 ? "w" : "r") + "\t" + *(uint*)d);
        } else if (prov == PAGEFAULT && op == 32 && len >= 40 && target != 0) {
          uint tid = *(uint*)(d + 32);
          if (PidOf(tid) != target) return;
          long dur = ts - *(long*)d;
          if (dur > 0 && dur < freq) Keep(Ms(ts - t0), Ms(dur), "hf\t" + F(Ms(ts - t0)) + "\t" + F(Ms(dur)));
        } else if (prov == FILEIO && target != 0) {
          if (op == 64 && len > 36) {
            // Create: IrpPtr, FileObject, TTID, CreateOptions, FileAttributes, ShareAccess, OpenPath (version 3; 2 has a wider TTID).
            int at = ver >= 3 ? 32 : 36;
            string path = Str(d, len, at);
            ulong fo = *(ulong*)(d + (ver >= 3 ? 8 : 16));
            if (PidOf(htid) == target) opened.Add(fo);
            if (!IsShaderCache(path)) { cacheFiles.Remove(fo); return; } // Windows reuses a closed file's number
            cacheFiles.Add(fo);
            if (PidOf(htid) == target) Keep(Ms(ts - t0), SC_MS, "sc\t" + F(Ms(ts - t0)) + "\topen\t" + path.Substring(Math.Max(0, path.Length - 80)));
          } else if ((op == 0 || op == 32 || op == 35 || op == 36) && len > 8) {
            // A file's name, by its key: made (32), let go of (35), or open at the end (36).
            ulong key = *(ulong*)d;
            Unnamed u;
            if (!unnamed.TryGetValue(key, out u)) return;
            if (op != 32) fileNames[u.id] = Str(d, len, 8); // 32: a new file took the key, so the name isn't the old one's
            unnamed.Remove(key);
          } else if (op == 68 && len >= 40) {
            ulong fo = *(ulong*)(d + (ver >= 3 ? 16 : 24)), key = *(ulong*)(d + (ver >= 3 ? 24 : 32));
            uint tid = ver >= 3 ? *(uint*)(d + 32) : htid;
            if (PidOf(tid) != target) return;
            if (!cacheFiles.Contains(fo)) {
              if (opened.Contains(fo)) return;
              Unnamed u;
              if (!unnamed.TryGetValue(key, out u)) { unnamed[key] = u = new Unnamed { id = fileNames.Count, last = long.MinValue / 200 }; fileNames.Add(null); }
              if ((ts - u.last) * 100 < freq) return;
              u.last = ts;
              Keep(Ms(ts - t0), 0, "fw\t" + F(Ms(ts - t0)) + "\t" + u.id);
            } else Keep(Ms(ts - t0), SC_MS, "sc\t" + F(Ms(ts - t0)) + "\twrite\t" + *(uint*)(d + 36));
          }
        }
      }
    } catch (Exception ex) { lock (gate) Count("callback errors: " + ex.GetType().Name, 1); }
  }

  // Whole-PC silences of 4 ms or more, from the event marks (shared/deep.cjs
  // counts 5 ms or more: the graphics card alone interrupts every 4.2 ms at 240 Hz).
  static void Gaps(List<string> outp) {
    long run = 0, startBin = 0, total = (long)bins.Count * BINS_PER_CHUNK;
    bool seen = false;
    for (long b = 0; b < total; b++) {
      bool on = (bins[(int)(b / BINS_PER_CHUNK)][(int)(b % BINS_PER_CHUNK) >> 6] >> (int)(b % BINS_PER_CHUNK & 63) & 1) != 0;
      if (on) {
        if (seen && run >= 16) outp.Add("gap\t" + F(startBin / 4.0) + "\t" + F(run / 4.0));
        seen = true; run = 0;
      } else if (seen) { if (run == 0) startBin = b; run++; }
    }
  }

  static string NameOf(uint pid) {
    string n;
    if (names.TryGetValue(pid, out n)) return n;
    try { using (var p = Process.GetProcessById((int)pid)) n = p.ProcessName; } catch { n = pid == 0 ? "Idle" : pid == 4 ? "System" : ""; }
    names[pid] = n;
    return n;
  }

  public static void Dump(string tag) {
    var outp = new List<string>();
    outp.AddRange(session != 0 ? Lost() : lost);
    lock (gate) {
      outp.Add("stat\tevents\t" + events);
      outp.AddRange(records);
      var held = new HashSet<Rec>();
      var picked = new HashSet<Rec>();
      foreach (var w in open) { // windows not settled yet: what they'd keep so far
        foreach (var x in w.got) if (!x.saved) held.Add(x);
        foreach (var x in Pick(w)) if (!x.saved && picked.Add(x)) outp.Add(x.r);
      }
      long trimmedNow = trimmed + held.Count - picked.Count;
      foreach (var x in recent) if (x.held == 0 && !x.saved) outp.Add(x.r); // the last seconds, not yet told to keep
      outp.AddRange(cuts);
      if (holdMs > 0) { outp.Add("stat\tkept windows\t" + keeps); outp.Add("stat\ttrimmed\t" + trimmedNow); }
      if (gapsOn) Gaps(outp);
      if (beats > 0) outp.Add("stat\theartbeats\t" + Interlocked.Read(ref beats));
      foreach (var kv in stats) outp.Add("stat\t" + kv.Key + "\t" + kv.Value);
      outp.Add("stat\tdropped\t" + dropped);
      outp.Add("stat\tdrivers\t" + mods.Count);
      outp.Add("stat\tthreads\t" + threadPid.Count);
      // The writes to files that got their name since: the shader cache's, or the name of another file.
      for (int i = 0; i < outp.Count; i++) {
        if (!outp[i].StartsWith("fw\t", StringComparison.Ordinal)) continue;
        var f = outp[i].Split('\t');
        string path = fileNames[int.Parse(f[2])];
        string end = path == null ? "" : path.Substring(Math.Max(0, path.Length - 80));
        outp[i] = path != null && IsShaderCache(path) ? "sc\t" + f[1] + "\twrite\t" + end : "fw\t" + f[1] + "\t" + end;
      }
    }
    // Program names for the pids in the records (looked up once each).
    var pids = new HashSet<uint>();
    foreach (var l in outp) {
      var f = l.Split('\t');
      uint p;
      if (f[0] == "cs" && uint.TryParse(f[3], out p)) pids.Add(p);
      if (f[0] == "disk" && uint.TryParse(f[3], out p)) pids.Add(p);
    }
    foreach (uint p in pids) outp.Add("name\t" + p + "\t" + NameOf(p));
    var sb = new StringBuilder();
    foreach (var l in outp) sb.Append(l).Append('\n');
    sb.Append("dumpend\t").Append(tag);
    Say(sb.ToString());
  }

  static long Now() { long v; QueryPerformanceCounter(out v); return v; }

  // A made-up event through the same code as a real one (tests, without admin).
  public static void Inject(string[] a) {
    byte[] payload = new byte[a[8].Length / 2];
    for (int i = 0; i < payload.Length; i++) payload[i] = Convert.ToByte(a[8].Substring(i * 2, 2), 16);
    IntPtr rec = Marshal.AllocHGlobal(112);
    IntPtr data = Marshal.AllocHGlobal(Math.Max(1, payload.Length));
    try {
      for (int i = 0; i < 112; i += 4) Marshal.WriteInt32(rec, i, 0);
      // Start times (DPC, ISR, hard fault: the first field) are given from the start too.
      uint prov = Convert.ToUInt32(a[1], 16);
      if ((prov == PERFINFO || prov == PAGEFAULT) && payload.Length >= 8) BitConverter.GetBytes(BitConverter.ToInt64(payload, 0) + t0).CopyTo(payload, 0);
      Marshal.Copy(payload, 0, data, payload.Length);
      Marshal.WriteInt32(rec, 8, (int)uint.Parse(a[5]));
      Marshal.WriteInt32(rec, 12, (int)uint.Parse(a[6]));
      Marshal.WriteInt64(rec, 16, t0 + long.Parse(a[7]));
      Marshal.WriteInt32(rec, 24, unchecked((int)prov));
      Marshal.WriteByte(rec, 42, byte.Parse(a[3]));
      Marshal.WriteByte(rec, 45, byte.Parse(a[2]));
      Marshal.WriteByte(rec, 80, byte.Parse(a[4]));
      Marshal.WriteInt16(rec, 86, (short)payload.Length);
      Marshal.WriteIntPtr(rec, 96, data);
      OnEvent(rec);
    } finally { Marshal.FreeHGlobal(rec); Marshal.FreeHGlobal(data); }
  }

  public static void Run(int parent) {
    QueryPerformanceFrequency(out freq);
    t0 = Now();
    Say("ready\t" + freq);
    // The app gone (closed or crashed): stop the session, so none is left running.
    var watch = new Thread(() => {
      for (;;) {
        Thread.Sleep(1000);
        bool alive;
        try { using (var p = Process.GetProcessById(parent)) alive = !p.HasExited; } catch { alive = false; }
        if (!alive) { Stop(); Environment.Exit(0); }
      }
    });
    watch.IsBackground = true;
    watch.Start();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      var a = line.Split('\t');
      try {
        if (a[0] == "start") {
          if (a.Length > 3) bufferKb = Math.Max(16, Math.Min(1024, int.Parse(a[3])));
          Start(a.Length > 1 ? Convert.ToUInt32(a[1], 16) : 0, a.Length > 2 ? int.Parse(a[2]) : 1000);
        }
        else if (a[0] == "beat") StartBeat();
        else if (a[0] == "target" && a.Length > 1) { lock (gate) { target = uint.Parse(a[1]); } }
        else if (a[0] == "hold" && a.Length > 1) { lock (gate) { holdMs = double.Parse(a[1], System.Globalization.CultureInfo.InvariantCulture); } }
        else if (a[0] == "keep" && a.Length > 2) {
          var inv = System.Globalization.CultureInfo.InvariantCulture;
          double from = double.Parse(a[1], inv), to = double.Parse(a[2], inv);
          lock (gate) KeepWindow(from, to, a.Length > 4 ? double.Parse(a[3], inv) : from, a.Length > 4 ? double.Parse(a[4], inv) : to);
        }
        else if (a[0] == "sync" && a.Length > 1) Say("sync\t" + a[1] + "\t" + F(Ms(Now() - t0)));
        else if (a[0] == "dump" && a.Length > 1) Dump(a[1]);
        else if (a[0] == "inject" && a.Length > 8) Inject(a);
        else if (a[0] == "finish") { Stop(true); Say("stopped"); }
        else if (a[0] == "stop") { Stop(); Say("stopped"); }
      } catch (Exception ex) { Say("error\t0\t" + ex.Message.Replace('\t', ' ').Replace('\n', ' ')); }
    }
    Stop();
  }
}
