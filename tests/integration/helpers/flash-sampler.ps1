param(
  [long]$ExcludeHwnd = 0,
  [int]$ExcludePid = 0,
  [int]$DurationMs = 8000
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class FlashSampler {
  public delegate bool EF(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EF cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GWL32(IntPtr h, int i);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] static extern IntPtr GWL64(IntPtr h, int i);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int idx);
  public struct RECT { public int L, T, R, B; }
  static bool Offscreen(IntPtr h) {
    try {
      RECT r; if (!GetWindowRect(h, out r)) return false;
      int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
      if (vw <= 0 || vh <= 0) return false;
      if (r.R <= vx || r.L >= vx + vw || r.B <= vy || r.T >= vy + vh) return true;
      return false;
    } catch { return false; }
  }
  static bool IsCloaked(IntPtr h) { try { int v = 0; DwmGetWindowAttribute(h, 14, out v, 4); return v != 0; } catch { return false; } }
  static long Style(IntPtr h) { return Environment.Is64BitProcess ? GWL64(h, -16).ToInt64() : GWL32(h, -16); }
  static void Snapshot(Dictionary<long, IntPtr> into, long exclude, int excludePid) {
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      long hv = h.ToInt64();
      if (hv == exclude) return true;
      uint wpid; GetWindowThreadProcessId(h, out wpid);
      if (excludePid > 0 && wpid == (uint)excludePid) return true;
      long st = Style(h);
      if ((st & 0x00040000L) == 0 && (st & 0x40000000L) == 0) return true;
      var cn = new StringBuilder(128); GetClassNameW(h, cn, 128);
      if (cn.ToString() != "Chrome_WidgetWin_1") return true;
      into[hv] = h;
      return true;
    }, IntPtr.Zero);
  }
  public static string Run(long exclude, int excludePid, int durationMs) {
    var baseline = new Dictionary<long, IntPtr>();
    Snapshot(baseline, exclude, excludePid);
    Console.WriteLine("READY " + baseline.Count);
    Console.Out.Flush();
    var state = new Dictionary<long, string>();
    var firstSeen = new Dictionary<long, DateTime>();
    var lastSeen = new Dictionary<long, DateTime>();
    var events = new List<string>();
    DateTime start = DateTime.UtcNow;
    DateTime end = start.AddMilliseconds(durationMs);
    while (DateTime.UtcNow < end) {
      var cur = new Dictionary<long, IntPtr>();
      Snapshot(cur, exclude, excludePid);
      DateTime now = DateTime.UtcNow;
      foreach (KeyValuePair<long, IntPtr> kv in cur) {
        if (baseline.ContainsKey(kv.Key)) continue;
        long hv = kv.Key; IntPtr h = kv.Value;
        long st = Style(h);
        IntPtr par = GetParent(h);
        bool rawVis = IsWindowVisible(h);
        bool cloaked = IsCloaked(h);
        bool off = rawVis && Offscreen(h);
        bool vis = rawVis && !cloaked && !off;
        string desc = "par=" + par.ToInt64() + " ch=" + ((st & 0x40000000L) != 0 ? 1 : 0) + " vis=" + (vis ? 1 : 0) + (rawVis && cloaked ? " cloaked=1" : "") + (off ? " offscreen=1" : "") + " st=0x" + st.ToString("X");
        string old;
        if (!state.TryGetValue(hv, out old) || old != desc) {
          state[hv] = desc;
          int ms = (int)(now - start).TotalMilliseconds;
          var cities = new StringBuilder(256); GetWindowTextW(h, cities, 256);
          events.Add("@" + ms + " hwnd=" + hv + " " + desc + " title=" + cities.ToString());
        }
        if (vis && par == IntPtr.Zero && (st & 0x40000000L) == 0) {
          if (!firstSeen.ContainsKey(hv)) firstSeen[hv] = now;
          lastSeen[hv] = now;
        }
      }
      System.Threading.Thread.Sleep(1);
    }
    double maxMs = 0;
    foreach (KeyValuePair<long, DateTime> kv in firstSeen) {
      double ms = (lastSeen[kv.Key] - kv.Value).TotalMilliseconds;
      if (ms > maxMs) maxMs = ms;
    }
    return "FLASH_HITS=" + firstSeen.Count + " MAX_MS=" + maxMs.ToString("0.0") + " EVENTS: " + string.Join(" || ", events.ToArray());
  }
}
"@
[FlashSampler]::Run($ExcludeHwnd, $ExcludePid, $DurationMs)
