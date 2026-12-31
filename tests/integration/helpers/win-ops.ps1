param(
  [string]$Action,
  [long]$Hwnd = 0,
  [int]$Dx = 0,
  [int]$Dy = 0
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FeatNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO { public uint cbSize; public uint flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int hh, bool repaint);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO info);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public static string Drag(IntPtr h, int dx, int dy) {
    RECT wr; GetWindowRect(h, out wr);
    POINT old; GetCursorPos(out old);
    int x = wr.L + (wr.R - wr.L) - 260;
    int y = wr.T + 16;
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(80);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(60);
    for (int i = 1; i <= 10; i++) {
      SetCursorPos(x + dx * i / 10, y + dy * i / 10);
      System.Threading.Thread.Sleep(30);
    }
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(60);
    SetCursorPos(old.X, old.Y);
    return "DRAGGED from " + x + "," + y + " by " + dx + "," + dy;
  }
  public static string MoveBy(IntPtr h, int dx, int dy) {
    RECT wr; GetWindowRect(h, out wr);
    IntPtr par = GetParent(h);
    POINT org = new POINT(); org.X = 0; org.Y = 0;
    ClientToScreen(par, ref org);
    int x = wr.L - org.X + dx, y = wr.T - org.Y + dy;
    int w = wr.R - wr.L, hh = wr.B - wr.T;
    MoveWindow(h, x, y, w, hh, true);
    return "MOVED_TO " + x + "," + y + "," + w + "," + hh;
  }
  public static string FocusState(IntPtr h) {
    uint pid; uint tid = GetWindowThreadProcessId(h, out pid);
    GUITHREADINFO gi = new GUITHREADINFO(); gi.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
    GetGUIThreadInfo(tid, ref gi);
    IntPtr fg = GetForegroundWindow();
    return "TID=" + tid + " FOCUS=" + gi.hwndFocus.ToInt64() + " ACTIVE=" + gi.hwndActive.ToInt64() + " TARGET=" + h.ToInt64() + " FG=" + fg.ToInt64() + " VIS=" + (IsWindowVisible(h) ? 1 : 0);
  }
  public static string RectOf(IntPtr h) {
    RECT wr; GetWindowRect(h, out wr);
    RECT cr; GetClientRect(h, out cr);
    return "RECT=" + wr.L + "," + wr.T + "," + wr.R + "," + wr.B + " CLIENT=" + cr.R + "x" + cr.B + " PARENT=" + GetParent(h).ToInt64() + " VIS=" + (IsWindowVisible(h) ? 1 : 0);
  }
}
"@
switch ($Action) {
  'move' { [FeatNative]::MoveBy([IntPtr]$Hwnd, $Dx, $Dy) }
  'maximize' { [void][FeatNative]::ShowWindow([IntPtr]$Hwnd, 3); 'MAXIMIZED' }
  'restore' { [void][FeatNative]::ShowWindow([IntPtr]$Hwnd, 9); 'RESTORED' }
  'focus' { [FeatNative]::FocusState([IntPtr]$Hwnd) }
  'rect' { [FeatNative]::RectOf([IntPtr]$Hwnd) }
  'drag' { [FeatNative]::Drag([IntPtr]$Hwnd, $Dx, $Dy) }
  default { 'UNKNOWN' }
}
