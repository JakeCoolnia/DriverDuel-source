// A real .exe that stands in for a tool (PresentMon, FurMark, Heaven,
// Superposition, nvidia-smi). Copied under each tool's name, it runs
// fake.cjs next to it with its own name as the role, passing its arguments,
// output and exit code straight through. The app launches, follows (by pid)
// and kills it exactly like the real program.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

class Stub {
  // The child is put in a job that dies with this process, so killing the
  // stub (as the app kills nvidia-smi) ends the fake too, like one program.
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimit { public long a, b; public uint LimitFlags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimit { public BasicLimit Basic; public IoCounters Io; public UIntPtr p, q, r, s; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int cls, ref ExtendedLimit info, int len);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  static string Quote(string a) {
    if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '"', '&' }) < 0) return a;
    var sb = new StringBuilder("\"");
    int slashes = 0;
    foreach (char c in a) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') { sb.Append('\\', slashes * 2 + 1); sb.Append('"'); }
      else { sb.Append('\\', slashes); sb.Append(c); }
      slashes = 0;
    }
    sb.Append('\\', slashes * 2);
    sb.Append('"');
    return sb.ToString();
  }

  static int Main(string[] args) {
    string self = Process.GetCurrentProcess().MainModule.FileName;
    string dir = Path.GetDirectoryName(self);
    string role = Path.GetFileNameWithoutExtension(self).ToLowerInvariant();
    string node = Environment.GetEnvironmentVariable("FAKE_NODE") ?? "node.exe";
    var parts = new StringBuilder(Quote(Path.Combine(dir, "fake.cjs")) + " " + Quote(role));
    foreach (var a in args) parts.Append(" ").Append(Quote(a));
    var psi = new ProcessStartInfo(node, parts.ToString());
    psi.UseShellExecute = false;
    psi.WorkingDirectory = Environment.CurrentDirectory;
    var job = CreateJobObject(IntPtr.Zero, null);
    var info = new ExtendedLimit();
    info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(ExtendedLimit)));
    var p = Process.Start(psi);
    AssignProcessToJobObject(job, p.Handle);
    p.WaitForExit();
    return p.ExitCode;
  }
}
