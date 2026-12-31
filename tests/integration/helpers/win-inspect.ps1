param([int]$AppPid = 0, [int]$ChromePid = 0, [string]$DataDir = "")
$src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class WinInspect {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int idx);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static string Describe(IntPtr h) {
    var cn = new StringBuilder(256); GetClassNameW(h, cn, 256);
    var tt = new StringBuilder(256); GetWindowTextW(h, tt, 256);
    RECT r; GetWindowRect(h, out r);
    uint pid = 0; GetWindowThreadProcessId(h, out pid);
    long st = GetWindowLongPtr(h, -16).ToInt64();
    return string.Format("hwnd={0} pid={1} class={2} title='{3}' vis={4} iconic={5} parent={6} style=0x{7:X} rect={8},{9},{10},{11}",
      h.ToInt64(), pid, cn.ToString(), tt.ToString().Replace("'", " "), IsWindowVisible(h) ? 1 : 0, IsIconic(h) ? 1 : 0, GetParent(h).ToInt64(), st, r.L, r.T, r.R, r.B);
  }
  public static List<IntPtr> TopWindows(uint pid) {
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint wp; GetWindowThreadProcessId(h, out wp);
      if (wp == pid) {
        var cn = new StringBuilder(256); GetClassNameW(h, cn, 256);
        if (cn.ToString() == "Chrome_WidgetWin_1") list.Add(h);
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static List<IntPtr> Children(IntPtr parent) {
    var list = new List<IntPtr>();
    EnumChildWindows(parent, delegate(IntPtr h, IntPtr l) { list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp
if ($AppPid -gt 0) {
  Write-Output "=== APP TOP WINDOWS (pid $AppPid) ==="
  foreach ($w in [WinInspect]::TopWindows([uint32]$AppPid)) {
    Write-Output ([WinInspect]::Describe($w))
    foreach ($c in [WinInspect]::Children($w)) {
      Write-Output ("   child: " + [WinInspect]::Describe($c))
    }
  }
}
if ($ChromePid -gt 0) {
  Write-Output "=== CHROME WINDOWS (pid $ChromePid) ==="
  foreach ($w in [WinInspect]::TopWindows([uint32]$ChromePid)) {
    Write-Output ([WinInspect]::Describe($w))
  }
}
if ($DataDir -ne "") {
  Write-Output "=== CHROME ENV WINDOWS (user-data-dir under data dir) ==="
  $needle = $DataDir.Replace('/', '\')
  foreach ($p in (Get-CimInstance Win32_Process -Filter "Name='chrome.exe'")) {
    $cmd = [string]$p.CommandLine
    if ($cmd -and $cmd.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $cmd.IndexOf('--type=', [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      $wins = [WinInspect]::TopWindows([uint32]$p.ProcessId)
      if ($wins.Count -gt 0) {
        foreach ($w in $wins) { Write-Output ("chromePid=" + $p.ProcessId + " " + [WinInspect]::Describe($w)) }
      }
    }
  }
}
