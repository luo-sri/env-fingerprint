param([string]$Action = "buttons", [int]$AppPid = 0, [string]$ButtonName = "", [long]$Hwnd = 0)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class DlgNative {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public static void ClickAt(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(80);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(40);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }
  public static List<string> Windows(uint pid) {
    var list = new List<string>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint wp; GetWindowThreadProcessId(h, out wp);
      if (wp == pid && IsWindowVisible(h)) {
        var cn = new StringBuilder(256); GetClassNameW(h, cn, 256);
        var tt = new StringBuilder(256); GetWindowTextW(h, tt, 256);
        list.Add(h.ToInt64() + "|" + cn.ToString() + "|" + tt.ToString());
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@
Add-Type -TypeDefinition $src -Language CSharp

if ($Action -eq "top") {
  if ($Hwnd -ne 0) {
    [void][DlgNative]::SetWindowPos([IntPtr]$Hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0010 -bor 0x0040)
    Write-Output "TOPMOST $Hwnd"
  } else { Write-Output "NO_HWND" }
  exit 0
}
if ($Action -eq "untop") {
  if ($Hwnd -ne 0) {
    [void][DlgNative]::SetWindowPos([IntPtr]$Hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0010)
    Write-Output "UNTOPMOST $Hwnd"
  } else { Write-Output "NO_HWND" }
  exit 0
}
if ($Action -eq "restore") {
  if ($Hwnd -ne 0) {
    [void][DlgNative]::ShowWindow([IntPtr]$Hwnd, 9)
    [void][DlgNative]::SetForegroundWindow([IntPtr]$Hwnd)
    Write-Output "RESTORED $Hwnd"
  } else { Write-Output "NO_HWND" }
  exit 0
}
if ($Action -eq "close") {
  if ($Hwnd -ne 0) {
    [void][DlgNative]::PostMessage([IntPtr]$Hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
    Write-Output "WM_CLOSE_SENT $Hwnd"
  } else { Write-Output "NO_HWND" }
  exit 0
}

$wins = [DlgNative]::Windows([uint32]$AppPid)
if ($Action -eq "list") {
  foreach ($w in $wins) { Write-Output ("WIN " + $w) }
  exit 0
}
$dlgHwnd = 0
foreach ($w in $wins) {
  $parts = $w.Split('|')
  if ($parts[1] -eq "#32770" -or $parts[2] -eq "关闭多环境管理窗口") { $dlgHwnd = [long]$parts[0]; break }
}
if ($dlgHwnd -eq 0) {
  Write-Output "NO_DIALOG"
  foreach ($w in $wins) { Write-Output ("WIN " + $w) }
  exit 0
}
$dlg = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$dlgHwnd)
Write-Output ("DIALOG hwnd=" + $dlgHwnd + " name='" + $dlg.Current.Name + "' class=" + $dlg.Current.ClassName)
$allBtns = $dlg.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($b in $allBtns) {
  $nm = $b.Current.Name
  $ct = $b.Current.ControlType.ProgrammaticName
  if ($Action -eq "click" -and $nm -eq $ButtonName -and ($ct -eq "ControlType.Pane" -or $ct -eq "ControlType.Button")) {
    $pat = $null
    if ($b.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
      $pat.Invoke()
      Write-Output ("CLICKED_INVOKE " + $ButtonName)
    } else {
      [void][DlgNative]::SetForegroundWindow([IntPtr]$dlgHwnd)
      Start-Sleep -Milliseconds 200
      $r = $b.Current.BoundingRectangle
      $cx = [int]($r.Left + $r.Width / 2)
      $cy = [int]($r.Top + $r.Height / 2)
      [DlgNative]::ClickAt($cx, $cy)
      Write-Output ("CLICKED_MOUSE " + $ButtonName + " @" + $cx + "," + $cy)
    }
  }
}
if ($Action -eq "all") {
  $all = $dlg.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $all) {
    $ct = $e.Current.ControlType.ProgrammaticName
    $nm = $e.Current.Name
    if ($nm -ne "") { Write-Output ("EL " + $ct + " '" + $nm + "'") }
  }
}
if ($Action -eq "texts") {
  $condTxt = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
  $txts = $dlg.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condTxt)
  foreach ($t in $txts) { Write-Output ("TXT '" + $t.Current.Name + "'") }
}
