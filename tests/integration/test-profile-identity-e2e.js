/**
 * test-profile-identity-e2e.js — 本地免登录默认身份、书签栏与跨身份任务栏图标持久化端到端验证
 *
 * 覆盖真实 Chrome 159 + Win32/UIA：
 *  1. 默认 Profile 未登录 Google 账号（无 --guest），书签栏 Preferences 开启，登录推广开关生效
 *  2. UIA 真实点击星标并点完成，无登录拦截；书签落入 bookmark_bar 根目录；launcher.close 优雅退出落盘后重启仍在书签栏可见
 *  3. 任务栏按钮实际像素匹配应用图标（并先测出原生 Chrome 图标的红色/黄色像素基线作对照）
 *  4. 模拟 Chrome 将窗口 AUMID 改回 Chrome 并重设原生图标 → watcher 自动恢复自有 AUMID 与应用图标
 *  5. 真实拉起 --guest 访客窗口 / 新个人资料窗口（同 user-data-dir）→ 所有主窗口 AUMID 与图标仍被守护为应用图标
 *
 * 安全约束：仅使用临时 dataDir，进程匹配与清理严格限定精确 --user-data-dir，绝不按进程名杀 Chrome。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { ChromeLauncher, findChrome } = require('../../src/controller/chrome-launcher');
const { CdpClient } = require('../../src/controller/cdp-client');
const { computeEnvAumid } = require('../../src/controller/chrome-profile-prefs');
const fpGen = require('../../src/shared/fp-gen');

const ROOT = path.resolve(__dirname, '..', '..');
const ART_DIR = path.join(ROOT, '.tmp');
const REPORT_PATH = path.join(ART_DIR, 'profile-identity-e2e-report.json');
const TASKBAR_BUTTON_SHOT = path.join(ART_DIR, 'identity-taskbar-button.png');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const logger = { info() {}, warn: (m, x) => console.warn('[WARN]', m, x || ''), error() {} };

const results = { startedAt: new Date().toISOString(), checks: {}, details: {} };
function record(name, pass, detail) {
  results.checks[name] = !!pass;
  results.details[name] = detail;
  console.log((pass ? 'PASS' : 'FAIL') + ' - ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 420) : ''));
  if (!pass) throw new Error('断言失败: ' + name);
}

function buildHelperScript() {
  return [
    'param(',
    '  [string]$Action,',
    '  [string]$UserDataDir = "",',
    '  [string]$IconPath = "",',
    '  [string]$ChromePath = "",',
    '  [string]$Aumid = "",',
    '  [string]$TitlePart = "",',
    '  [string]$Keywords = "",',
    '  [string]$OutPng = "",',
    '  [int]$DoBookmark = 0',
    ')',
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class IdNative {',
    '  public delegate bool EF(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EF cb, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr LoadImage(IntPtr i, string f, uint t, int x, int y, uint fl);',
    '  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] public static extern uint ExtractIconEx(string f, int idx, out IntPtr large, out IntPtr small, uint n);',
    '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);',
    '  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);',
    '  public struct RECT { public int L; public int T; public int Rt; public int B; }',
    '  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong32(IntPtr h, int idx);',
    '  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] static extern IntPtr GetWindowLong64(IntPtr h, int idx);',
    '  public static long GetStyle(IntPtr h) { return Environment.Is64BitProcess ? GetWindowLong64(h, -16).ToInt64() : GetWindowLong32(h, -16); }',
    '  [StructLayout(LayoutKind.Sequential)] public struct PK { public Guid f; public uint p; }',
    '  [StructLayout(LayoutKind.Explicit)] public struct PV { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr ptr; }',
    '  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  public interface IS { int GetCount(out uint n); int GetAt(uint i, out PK k); int GetValue(ref PK k, IntPtr pv); int SetValue(ref PK k, ref PV v); int Commit(); }',
    '  [DllImport("shell32.dll")] static extern int SHGetPropertyStoreForWindow(IntPtr h, ref Guid iid, out IS s);',
    '  static Guid IID_PS = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");',
    '  static Guid FMT_AUM = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");',
    '  public static bool MatchUdd(string cmd, string dir) {',
    '    if (string.IsNullOrEmpty(cmd) || string.IsNullOrEmpty(dir)) return false;',
    '    string norm = dir.TrimEnd(\'\\\\\'); string flag = "--user-data-dir="; int idx = 0;',
    '    while ((idx = cmd.IndexOf(flag, idx, StringComparison.OrdinalIgnoreCase)) >= 0) {',
    '      int s0 = idx + flag.Length; bool ok = false;',
    '      if (s0 < cmd.Length && cmd[s0] == \'"\') { int eq = cmd.IndexOf(\'"\', s0 + 1); if (eq > s0) ok = string.Equals(cmd.Substring(s0 + 1, eq - s0 - 1).TrimEnd(\'\\\\\'), norm, StringComparison.OrdinalIgnoreCase); }',
    '      else { int e = s0; while (e < cmd.Length && !char.IsWhiteSpace(cmd[e])) e++; ok = string.Equals(cmd.Substring(s0, e - s0).TrimEnd(\'\\\\\'), norm, StringComparison.OrdinalIgnoreCase); }',
    '      if (ok) return true; idx = s0;',
    '    } return false;',
    '  }',
    '  public static string GetAumid(IntPtr h) {',
    '    IS s; if (SHGetPropertyStoreForWindow(h, ref IID_PS, out s) != 0 || s == null) return "";',
    '    PK k = new PK { f = FMT_AUM, p = 5 }; IntPtr mem = Marshal.AllocCoTaskMem(24);',
    '    try { for (int i=0;i<24;i++) Marshal.WriteByte(mem, i, 0); s.GetValue(ref k, mem); ushort vt=(ushort)Marshal.ReadInt16(mem,0); IntPtr ptr=Marshal.ReadIntPtr(mem,8); return vt==31 && ptr!=IntPtr.Zero ? Marshal.PtrToStringUni(ptr) : ""; } catch { return ""; } finally { Marshal.FreeCoTaskMem(mem); }',
    '  }',
    '  static void SetStr(IS s, uint prop, string val) { PK k=new PK{f=FMT_AUM,p=prop}; PV pv=new PV{vt=31,ptr=Marshal.StringToCoTaskMemUni(val)}; try{s.SetValue(ref k,ref pv);}finally{Marshal.FreeCoTaskMem(pv.ptr);} }',
    '  public static void ResetChrome(IntPtr h, string chromePath) {',
    '    IntPtr hl=IntPtr.Zero, hs=IntPtr.Zero; ExtractIconEx(chromePath, 0, out hl, out hs, 1);',
    '    if (hl != IntPtr.Zero) SendMessage(h, 0x80, new IntPtr(1), hl);',
    '    if (hs != IntPtr.Zero) SendMessage(h, 0x80, new IntPtr(0), hs);',
    '    IS s; if (SHGetPropertyStoreForWindow(h, ref IID_PS, out s) == 0 && s != null) { SetStr(s, 5, "Chrome"); s.Commit(); }',
    '    SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020);',
    '  }',
    '  public static List<IntPtr> MainWins(uint[] pidsArr) {',
    '    var pids = new HashSet<uint>(pidsArr); var list = new List<IntPtr>();',
    '    EnumWindows((h,l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (pids.Contains(pid) && IsWindowVisible(h)) { var cn = new StringBuilder(128); GetClassName(h, cn, 128); if (cn.ToString() == "Chrome_WidgetWin_1" && (GetStyle(h) & 0x00040000L) != 0) list.Add(h); } return true; }, IntPtr.Zero);',
    '    return list;',
    '  }',
    '  public static List<IntPtr> AllWins(uint[] pidsArr) {',
    '    var pids = new HashSet<uint>(pidsArr); var list = new List<IntPtr>();',
    '    EnumWindows((h,l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (pids.Contains(pid) && IsWindowVisible(h)) { list.Add(h); } return true; }, IntPtr.Zero);',
    '    return list;',
    '  }',
    '}',
    '"@',
    '',
    'function Get-UddPids([string]$dir) {',
    '  foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'")) { if ([IdNative]::MatchUdd([string]$p.CommandLine, $dir)) { Write-Output ([uint32]$p.ProcessId) } }',
    '}',
    '',
    'function Get-IconColorCounts([System.Drawing.Icon]$ic) {',
    '  $b = $ic.ToBitmap()',
    '  $rN=0; $yN=0; $bN=0',
    '  for ($x=0; $x -lt 32; $x++) { for ($y=0; $y -lt 32; $y++) { $p=$b.GetPixel($x,$y); if($p.A -lt 128){continue}; if($p.R -gt 165 -and ($p.R - $p.G) -gt 55 -and ($p.R - $p.B) -gt 55){$rN++}; if($p.R -gt 175 -and $p.G -gt 130 -and ($p.R - $p.B) -gt 70){$yN++}; if($p.B -gt 150 -and ($p.B - $p.R) -gt 45){$bN++} } }',
    '  $b.Dispose()',
    '  return @{ red=$rN; yellow=$yN; blue=$bN }',
    '}',
    '',
    'if ($Action -eq "Calibrate") {',
    '  $appIc = New-Object System.Drawing.Icon $IconPath',
    '  $chromeLarge = [IntPtr]::Zero; $chromeSmall = [IntPtr]::Zero',
    '  [void][IdNative]::ExtractIconEx($ChromePath, 0, [ref]$chromeLarge, [ref]$chromeSmall, 1)',
    '  $chromeIc = [System.Drawing.Icon]::FromHandle($chromeLarge)',
    '  $ca = Get-IconColorCounts $appIc; $cc = Get-IconColorCounts $chromeIc',
    '  Write-Output (@{ app = $ca; chrome = $cc } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    '$pids = [uint32[]]@(Get-UddPids $UserDataDir)',
    '$wins = [IdNative]::MainWins($pids)',
    '',
    'if ($Action -eq "ListWins") {',
    '  $expIc = New-Object System.Drawing.Icon $IconPath; $expBmp = $expIc.ToBitmap()',
    '  $items = @()',
    '  foreach ($h in $wins) {',
    '    $t = New-Object System.Text.StringBuilder 256; [void][IdNative]::GetWindowText($h, $t, 256)',
    '    $curBig = [IdNative]::SendMessage($h, 0x7F, [IntPtr]1, [IntPtr]::Zero).ToInt64()',
    '    $match = $false',
    '    if ($curBig -ne 0) { try { $cb = ([System.Drawing.Icon]::FromHandle([IntPtr]$curBig)).ToBitmap(); $same=$true; for($x=0;$x -lt 32;$x++){for($y=0;$y -lt 32;$y++){if($cb.GetPixel($x,$y).ToArgb() -ne $expBmp.GetPixel($x,$y).ToArgb()){$same=$false;break}};if(-not $same){break}}; $match=$same; $cb.Dispose() } catch {} }',
    '    $items += @{ hwnd=$h.ToInt64(); title=$t.ToString(); aumid=[IdNative]::GetAumid($h); iconPixelMatch=$match }',
    '  }',
    '  Write-Output (@{ count=$items.Count; wins=$items } | ConvertTo-Json -Compress -Depth 4)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "SimulateReset") {',
    '  $before = @()',
    '  foreach ($h in $wins) { [IdNative]::ResetChrome($h, $ChromePath); $before += [IdNative]::GetAumid($h) }',
    '  Write-Output (@{ resetCount=$wins.Count; aumidsAfterReset=$before } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "CountProcs") {',
    '  Write-Output (@{ chromeProcs=$pids.Count } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "MainCmdLine") {',
    '  $cmd = ""',
    '  foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'")) {',
    '    $cl = [string]$p.CommandLine',
    '    if ($cl -and ([IdNative]::MatchUdd($cl, $UserDataDir)) -and $cl.IndexOf("--type=") -lt 0) { $cmd = $cl; break }',
    '  }',
    '  Write-Output (@{ cmd=$cmd } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "Cleanup") {',
    '  foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'")) {',
    '    if ([IdNative]::MatchUdd([string]$p.CommandLine, $UserDataDir)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }',
    '  }',
    '  Write-Output (@{ ok=$true } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'function Find-ByNames($root, [string[]]$names) {',
    '  foreach ($n in $names) { $c = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $n); $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $c); if ($el) { return $el } }',
    '  return $null',
    '}',
    '',
    'if ($Action -eq "BookmarkFlow") {',
    '  $main = $null',
    '  foreach ($h in $wins) { $t = New-Object System.Text.StringBuilder 256; [void][IdNative]::GetWindowText($h, $t, 256); if ($t.ToString().Contains($TitlePart)) { $script:mainHwnd = $h; break } }',
    '  if (-not $script:mainHwnd -and $wins.Count -gt 0) { $script:mainHwnd = $wins[0] }',
    '  if (-not $script:mainHwnd) { Write-Output (@{ error="NO_MAIN_WINDOW" } | ConvertTo-Json -Compress); exit 0 }',
    '  $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$script:mainHwnd)',
    '  $signBtn = Find-ByNames $el @("登录 Chrome？", "Sign in to Chrome?")',
    '  $star = Find-ByNames $el @("为此标签页添加书签", "Bookmark this tab")',
    '  $editStar = Find-ByNames $el @("为此标签页修改书签", "Edit bookmark for this tab", "Modify bookmark")',
    '  $res = @{ signPromoPresent = ($null -ne $signBtn); starPresent = ($null -ne $star); editStarPresent = ($null -ne $editStar); invoked = $false; doneClicked = $false }',
    '  if ($DoBookmark -eq 1 -and $star) {',
    '    try { $star.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $res.invoked = $true } catch { $res.invokeError = $_.Exception.Message }',
    '    Start-Sleep -Milliseconds 1600',
    '    $btnNames = @()',
    '    foreach ($wh in [IdNative]::AllWins($pids)) {',
    '      try {',
    '        $wroot = [System.Windows.Automation.AutomationElement]::FromHandle($wh)',
    '        $bcond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)',
    '        foreach ($b in $wroot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $bcond)) {',
    '          $bn = [string]$b.Current.Name',
    '          if ($bn) { $btnNames += $bn }',
    '          if ($bn -eq "完成" -or $bn -eq "Done" -or $bn -like "完成*" -or $bn -like "Done*") {',
    '            if (-not $res.doneClicked) { try { $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $res.doneClicked = $true } catch { $res.doneErr = $_.Exception.Message } }',
    '          }',
    '        }',
    '      } catch {}',
    '    }',
    '    $res.bubbleButtons = @($btnNames | Select-Object -Unique)',
    '    Start-Sleep -Seconds 2',
    '  }',
    '  Write-Output ($res | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "CheckBookmarkBarVisible") {',
    '  foreach ($h in $wins) { $t = New-Object System.Text.StringBuilder 256; [void][IdNative]::GetWindowText($h, $t, 256); if ($t.ToString().Contains($TitlePart)) { $script:mainHwnd = $h; break } }',
    '  if (-not $script:mainHwnd -and $wins.Count -gt 0) { $script:mainHwnd = $wins[0] }',
    '  $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$script:mainHwnd)',
    '  $c = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $Keywords)',
    '  $node = $el.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $c)',
    '  $off = $true',
    '  if ($node) { try { $off = [bool]$node.Current.IsOffscreen } catch {} }',
    '  Write-Output (@{ found = ($null -ne $node); isOffscreen = $off } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "DumpTaskbar") {',
    '  $screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { @{ primary=$_.Primary; bounds=@{ x=$_.Bounds.X; y=$_.Bounds.Y; w=$_.Bounds.Width; h=$_.Bounds.Height } } })',
    '  $root = [System.Windows.Automation.AutomationElement]::RootElement',
    '  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)',
    '  $btns = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)',
    '  $list = @()',
    '  foreach ($b in $btns) { try { $r=$b.Current.BoundingRectangle; if($r.Height -ge 24 -and $r.Height -le 120 -and $r.Width -ge 20 -and $r.Width -le 400 -and $r.Y -gt 500) { $list += @{ name=[string]$b.Current.Name; x=[int]$r.X; y=[int]$r.Y; w=[int]$r.Width; h=[int]$r.Height } } } catch {} }',
    '  Write-Output (@{ screens=$screens; buttons=$list } | ConvertTo-Json -Compress -Depth 5)',
    '  exit 0',
    '}',
    '',
    'function Get-IconAtSize([System.Drawing.Icon]$ic, [int]$sz) {',
    '  $b = New-Object System.Drawing.Bitmap $sz, $sz',
    '  $g = [System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::Transparent)',
    '  $g.DrawIcon($ic, (New-Object System.Drawing.Rectangle 0,0,$sz,$sz)); $g.Dispose()',
    '  return ,$b',
    '}',
    '',
    'function Get-TemplateSamples([System.Drawing.Bitmap]$tb, [int]$sz) {',
    '  $pts = @()',
    '  $step = [Math]::Max(1, [int][Math]::Floor($sz / 12))',
    '  $pad = [int][Math]::Floor($sz / 8)',
    '  for ($x=$pad; $x -lt ($sz - $pad); $x+=$step) { for ($y=$pad; $y -lt ($sz - $pad); $y+=$step) { $p=$tb.GetPixel($x,$y); if($p.A -gt 200){ $pts += ,@($x,$y,[int]$p.R,[int]$p.G,[int]$p.B) } } }',
    '  return ,$pts',
    '}',
    '',
    'function Find-IconPeaks($trayBmp, [System.Drawing.Icon]$ic, [double]$minScore, [int]$scanMaxX) {',
    '  $allKept = @()',
    '  foreach ($sz in @(24, 32)) {',
    '    $tb = Get-IconAtSize $ic $sz',
    '    $pts = Get-TemplateSamples $tb $sz',
    '    $peaks = @()',
    '    for ($x=0; $x -le ($scanMaxX - $sz); $x+=2) {',
    '      for ($y=0; $y -le ($trayBmp.Height - $sz); $y+=2) {',
    '        $match = 0; $tot = 0',
    '        foreach ($p in $pts) {',
    '          $tp = $trayBmp.GetPixel($x + [int]$p[0], $y + [int]$p[1])',
    '          $tot++',
    '          if ([Math]::Abs([int]$tp.R - [int]$p[2]) -le 52 -and [Math]::Abs([int]$tp.G - [int]$p[3]) -le 52 -and [Math]::Abs([int]$tp.B - [int]$p[4]) -le 52) { $match++ }',
    '        }',
    '        if ($tot -gt 0 -and ($match / $tot) -ge $minScore) { $peaks += ,@{ x=$x; y=$y; size=$sz; score=[Math]::Round($match / $tot, 3) } }',
    '      }',
    '    }',
    '    $tb.Dispose()',
    '    $sorted = @($peaks | Sort-Object -Property score -Descending)',
    '    foreach ($pk in $sorted) {',
    '      $far = $true',
    '      foreach ($k in $allKept) { if ([Math]::Abs(($k.x + $k.size/2) - ($pk.x + $pk.size/2)) -lt 24 -and [Math]::Abs(($k.y + $k.size/2) - ($pk.y + $pk.size/2)) -lt 24) { $far = $false; break } }',
    '      if ($far) { $allKept += $pk }',
    '    }',
    '  }',
    '  return ,$allKept',
    '}',
    '',
    'if ($Action -eq "CheckTaskbar") {',
    '  $trayHwnd = [IdNative]::FindWindow("Shell_TrayWnd", $null)',
    '  $trayRect = New-Object IdNative+RECT',
    '  $result = $null',
    '  for ($attempt = 0; $attempt -lt 3; $attempt++) {',
    '    [void][IdNative]::GetWindowRect($trayHwnd, [ref]$trayRect)',
    '    $tw = [int]($trayRect.Rt - $trayRect.L); $th = [int]($trayRect.B - $trayRect.T)',
    '    $trayBmp = New-Object System.Drawing.Bitmap $tw, $th',
    '    $tg = [System.Drawing.Graphics]::FromImage($trayBmp); $thdc = $tg.GetHdc()',
    '    $okTbPw = [IdNative]::PrintWindow($trayHwnd, $thdc, 2)',
    '    $tg.ReleaseHdc($thdc); $tg.Dispose()',
    '    if ($okTbPw) {',
    '      $appIco = New-Object System.Drawing.Icon $IconPath',
    '      $cl = [IntPtr]::Zero; $cs = [IntPtr]::Zero',
    '      [void][IdNative]::ExtractIconEx($ChromePath, 0, [ref]$cl, [ref]$cs, 1)',
    '      $chIco = [System.Drawing.Icon]::FromHandle($cl)',
    '      $appHits = Find-IconPeaks $trayBmp $appIco 0.80 1200',
    '      $chHits = Find-IconPeaks $trayBmp $chIco 0.72 1200',
    '      $selfTb = New-Object System.Drawing.Bitmap 48, 48; $sg = [System.Drawing.Graphics]::FromImage($selfTb); $sg.Clear([System.Drawing.Color]::White)',
    '      $c24 = Get-IconAtSize $chIco 24; $sg.DrawImage($c24, 10, 10, 24, 24); $c24.Dispose(); $sg.Dispose()',
    '      $selfHits = Find-IconPeaks $selfTb $chIco 0.72 48',
    '      $selfTb.Dispose()',
    '      $appIco.Dispose(); $chIco.Dispose()',
    '      if ($OutPng -and $appHits.Count -gt 0) {',
    '        $ax = [int]$appHits[0].x; $ay = [int]$appHits[0].y',
    '        $ax = [Math]::Max(0, [Math]::Min($ax - 6, $tw - 44)); $ay = [Math]::Max(0, [Math]::Min($ay - 4, $th - 44))',
    '        if ($th -lt 44) { $ay = 0 }',
    '        $chh = [Math]::Min(44, $th - $ay)',
    '        $crop = $trayBmp.Clone((New-Object System.Drawing.Rectangle($ax, $ay, 44, $chh)), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
    '        $crop.Save($OutPng, [System.Drawing.Imaging.ImageFormat]::Png); $crop.Dispose()',
    '      }',
    '      $result = @{ ok=$true; appCount=$appHits.Count; nativeCount=$chHits.Count; selfHits=$selfHits.Count; appBest=@($appHits | Select-Object -First 3); chromeBest=@($chHits | Select-Object -First 3) }',
    '      $trayBmp.Dispose()',
    '      break',
    '    }',
    '    $trayBmp.Dispose()',
    '    Start-Sleep -Milliseconds 800',
    '  }',
    '  if (-not $result) { $result = @{ ok=$false; appCount=0; nativeCount=0 } }',
    '  Write-Output ($result | ConvertTo-Json -Compress -Depth 4)',
    '  exit 0',
    '}',
    ''
  ].join('\r\n');
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); });
    req.on('error', reject); req.setTimeout(4000, () => req.destroy(new Error('http timeout')));
  });
}

async function main() {
  fs.mkdirSync(ART_DIR, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-identity-e2e-'));
  const helperPath = path.join(dataDir, 'identity-helper.ps1');
  fs.writeFileSync(helperPath, '\ufeff' + buildHelperScript(), 'utf8');

  const runPs = (args) => {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helperPath, ...args], { encoding: 'utf8', windowsHide: true, timeout: 60000 }).trim();
    return out ? JSON.parse(out) : null;
  };

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const titles = { '/start': 'IdStartBookmarkTarget', '/guest': 'IdGuestWindowTarget', '/p1': 'IdProfile1WindowTarget', '/after': 'IdAfterResetTarget' };
    const title = titles[u.pathname] || 'IdDefaultPage';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1></body></html>`);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const iconPath = path.join(ROOT, 'app-icon.ico');
  const launcher = new ChromeLauncher(logger, dataDir, { iconPath });
  const chromePath = findChrome();
  if (chromePath) launcher.setChromePath(chromePath);
  const version = launcher.getVersion();
  const cdp = new CdpClient(logger);
  const fp = fpGen.generateFingerprint('identity-e2e-seed-12345678901234567890', version, { language: 'zh-CN' });
  const profile = { id: 'identity_' + Date.now(), name: 'IdentityE2E', fingerprint: fp, proxy: { mode: 'none' } };
  const udd = path.join(dataDir, 'chrome-profiles', profile.id);
  const expectedAumid = computeEnvAumid(udd);

  const launchOnce = async (urlPath) => {
    const res = await launcher.launch(profile, { initialBlank: true });
    await cdp.connect(res.port, profile);
    await cdp.ensurePanelPage(res.port, base + (urlPath || '/start')).catch(() => {});
    await sleep(1500);
    await cdp.navigateTo(res.port, base + (urlPath || '/start'));
    await sleep(1200);
    return res;
  };

  try {
    record('chrome-159-available', /^159\./.test(version), { version });

    const cal = runPs(['-Action', 'Calibrate', '-IconPath', iconPath, '-ChromePath', chromePath]);
    record('calibrate-app-vs-chrome-icon-colors', cal.chrome.red > cal.app.red + 30 && cal.app.blue > cal.chrome.blue, cal);

    // 基线：本机当前任务栏上已有的原生 Chrome 图标与应用图标个数（通过模板匹配统计，不受主题底色/坐标偏移影响）
    const tbBefore = runPs(['-Action', 'CheckTaskbar', '-UserDataDir', udd, '-IconPath', iconPath, '-ChromePath', chromePath]);
    record('taskbar-template-matcher-ready', tbBefore.ok === true, tbBefore);
    const baselineAppBtns = tbBefore.appCount;
    const baselineNativeBtns = tbBefore.nativeCount;

    // ---------- 1. 首次启动：本地免登录、无 --guest、书签栏默认配置 ----------
    const res1 = await launchOnce('/start');
    const inst1 = launcher.get(profile.id);
    const pref = JSON.parse(fs.readFileSync(path.join(udd, 'Default', 'Preferences'), 'utf8'));
    const mainCmd = runPs(['-Action', 'MainCmdLine', '-UserDataDir', udd]).cmd || '';
    record('default-local-profile-no-guest-and-prefs-seeded',
      !mainCmd.includes('--guest') && mainCmd.includes('--profile-directory=Default') && mainCmd.includes('--disable-signin-promo-on-avatar-pill-for-testing') &&
      pref.bookmark_bar && pref.bookmark_bar.show_on_all_tabs === true && pref.signin && pref.signin.BookmarkSignInPromoShownCount >= 100,
      { bookmarkBar: pref.bookmark_bar, promoCount: pref.signin && pref.signin.BookmarkSignInPromoShownCount, cmdHasGuest: mainCmd.includes('--guest') }
    );

    await sleep(1200);
    const winsInitial = runPs(['-Action', 'ListWins', '-UserDataDir', udd, '-IconPath', iconPath]);
    record('initial-window-aumid-and-icon-set-before-show',
      winsInitial.count >= 1 && winsInitial.wins.every(w => w.aumid === expectedAumid && w.iconPixelMatch),
      { expectedAumid, wins: winsInitial.wins }
    );

    // 任务栏按钮实际像素验证
    await cdp.bringToFront(res1.port).catch(() => {});
    await sleep(1000);
    const tb1 = runPs(['-Action', 'CheckTaskbar', '-UserDataDir', udd, '-IconPath', iconPath, '-ChromePath', chromePath, '-OutPng', TASKBAR_BUTTON_SHOT]);
    record('taskbar-button-shows-app-icon-pixels-initially',
      tb1.appCount >= baselineAppBtns + 1 && tb1.nativeCount <= baselineNativeBtns,
      { baselineAppBtns, baselineNativeBtns, appCount: tb1.appCount, nativeCount: tb1.nativeCount, chromeBest: tb1.chromeBest, appBest: tb1.appBest }
    );

    // ---------- 2. UIA 真实收藏：无登录推广、星标直接可用、落入 bookmark_bar ----------
    const bmFlow = runPs(['-Action', 'BookmarkFlow', '-UserDataDir', udd, '-TitlePart', 'IdStartBookmarkTarget', '-DoBookmark', 1]);
    await sleep(1200);
    record('bookmark-added-without-login-and-no-signin-promo-button', bmFlow.starPresent && bmFlow.invoked && bmFlow.doneClicked && !bmFlow.signPromoPresent, bmFlow);

    // 用 launcher.close 优雅关闭，验证书签落盘后重启仍在
    launcher.close(profile.id);
    await sleep(1500);
    const bmFile = JSON.parse(fs.readFileSync(path.join(udd, 'Default', 'Bookmarks'), 'utf8'));
    const barNames = (bmFile.roots.bookmark_bar.children || []).map(c => c.name);
    const otherNames = (bmFile.roots.other.children || []).map(c => c.name);
    record('bookmark-persisted-to-bookmark-bar-after-graceful-close', barNames.includes('IdStartBookmarkTarget') && !otherNames.includes('IdStartBookmarkTarget'), { barNames, otherNames });

    // 重启后书签栏可见性 + 登录推广仍无
    const res1b = await launchOnce('/after');
    await sleep(1200);
    const barVis = runPs(['-Action', 'CheckBookmarkBarVisible', '-UserDataDir', udd, '-TitlePart', 'IdAfterResetTarget', '-Keywords', 'IdStartBookmarkTarget']);
    const bmCheck2 = runPs(['-Action', 'BookmarkFlow', '-UserDataDir', udd, '-TitlePart', 'IdAfterResetTarget', '-DoBookmark', 0]);
    record('bookmark-bar-visible-with-saved-bookmark-after-restart-and-no-login-promo',
      barVis.found && barVis.isOffscreen === false && !bmCheck2.signPromoPresent && bmCheck2.editStarPresent === false,
      { barVis, bmCheck2 }
    );

    // ---------- 3. 模拟 Chrome 重置 AUMID 与原生图标 → watcher 自动恢复 ----------
    const resetOut = runPs(['-Action', 'SimulateReset', '-UserDataDir', udd, '-ChromePath', chromePath]);
    const resetWorked = resetOut.resetCount > 0 && resetOut.aumidsAfterReset.every(a => a === 'Chrome');
    await cdp.navigateTo(res1b.port, base + '/after?reset=1');
    await sleep(3500); // 等 watcher 多轮巡检
    const winsAfterReset = runPs(['-Action', 'ListWins', '-UserDataDir', udd, '-IconPath', iconPath]);
    const tbAfterReset = runPs(['-Action', 'CheckTaskbar', '-UserDataDir', udd, '-IconPath', iconPath, '-ChromePath', chromePath]);
    record('watcher-restores-aumid-and-icon-after-chrome-reset',
      resetWorked && winsAfterReset.wins.every(w => w.aumid === expectedAumid && w.iconPixelMatch) &&
      tbAfterReset.appCount >= baselineAppBtns + 1 && tbAfterReset.nativeCount <= baselineNativeBtns,
      { resetOut, winsAfterReset: winsAfterReset.wins, appCount: tbAfterReset.appCount, nativeCount: tbAfterReset.nativeCount }
    );

    // ---------- 4. 真实切换访客窗口（--guest） ----------
    const guestChild = spawn(chromePath, [`--user-data-dir=${udd}`, '--guest', base + '/guest'], { stdio: 'ignore', detached: false });
    guestChild.on('error', () => {});
    await sleep(5000);
    const winsGuest = runPs(['-Action', 'ListWins', '-UserDataDir', udd, '-IconPath', iconPath]);
    // 将访客窗口（非 IdAfterResetTarget 标题的窗口或新出现的窗口）也确认到可识别标题
    const targetsNow = await httpJson(`http://127.0.0.1:${res1b.port}/json/list`).catch(() => []);
    const guestTarget = targetsNow.find(t => t.type === 'page' && String(t.url).includes('/guest'));
    if (guestTarget && guestTarget.webSocketDebuggerUrl) {
      const WebSocket = require('ws');
      await new Promise(r => { const w = new WebSocket(guestTarget.webSocketDebuggerUrl); w.once('open', () => { w.send(JSON.stringify({ id: 1, method: 'Page.navigate', params: { url: base + '/guest' } })); setTimeout(() => { try { w.close(); } catch (e) {} r(); }, 1200); }); w.once('error', r); });
    }
    await sleep(2500);
    const winsGuestAfter = runPs(['-Action', 'ListWins', '-UserDataDir', udd, '-IconPath', iconPath]);
    const hasGuestWin = winsGuestAfter.wins.some(w => /Guest|访客/i.test(w.title)) || !!guestTarget;
    record('guest-window-opened-under-same-user-data-dir-and-keeps-custom-aumid-and-icon',
      hasGuestWin && winsGuestAfter.count >= 2 && winsGuestAfter.wins.every(w => w.aumid === expectedAumid && w.iconPixelMatch),
      { guestTargetFound: !!guestTarget, windowTitles: winsGuestAfter.wins.map(w => w.title), allAumidMatch: winsGuestAfter.wins.every(w => w.aumid === expectedAumid) }
    );

    // ---------- 5. 新个人资料窗口（模拟登录/切换 Chrome 个人资料） ----------
    const p1Child = spawn(chromePath, [`--user-data-dir=${udd}`, '--profile-directory=Profile 1', base + '/p1'], { stdio: 'ignore', detached: false });
    p1Child.on('error', () => {});
    await sleep(5000);
    const winsAllProfiles = runPs(['-Action', 'ListWins', '-UserDataDir', udd, '-IconPath', iconPath]);
    const allAumidOk = winsAllProfiles.count >= 2 && winsAllProfiles.wins.every(w => w.aumid === expectedAumid && w.iconPixelMatch);
    // 再次模拟 Chrome 在全部窗口（含访客/新资料）上覆盖原生 AUMID 与图标，检验恢复
    runPs(['-Action', 'SimulateReset', '-UserDataDir', udd, '-ChromePath', chromePath]);
    await sleep(3500);
    const winsFinalRecover = runPs(['-Action', 'ListWins', '-UserDataDir', udd, '-IconPath', iconPath]);
    const tbFinal = runPs(['-Action', 'CheckTaskbar', '-UserDataDir', udd, '-IconPath', iconPath, '-ChromePath', chromePath, '-OutPng', TASKBAR_BUTTON_SHOT]);
    record('all-profile-windows-keep-app-taskbar-icon-and-recover-from-chrome-overwrite',
      allAumidOk && winsFinalRecover.wins.every(w => w.aumid === expectedAumid && w.iconPixelMatch) &&
      tbFinal.appCount >= baselineAppBtns + 1 && tbFinal.nativeCount <= baselineNativeBtns,
      { windowCount: winsAllProfiles.count, afterRecoverCount: winsFinalRecover.count, badAumids: winsFinalRecover.wins.filter(w => w.aumid !== expectedAumid), appCount: tbFinal.appCount, nativeCount: tbFinal.nativeCount, baselineNativeBtns }
    );

    // 清理测试实例并核对无残留
    cdp.disconnect(profile.id);
    launcher.closeAll();
    await sleep(2500);
    const left = runPs(['-Action', 'CountProcs', '-UserDataDir', udd]);
    record('test-chrome-processes-cleaned', left.chromeProcs === 0, left);

    results.ok = true;
  } catch (e) {
    results.ok = false;
    results.error = String(e && e.stack || e);
    console.error('E2E 失败：', e);
  } finally {
    try { cdp.disconnect(profile.id); } catch (e) {}
    try { launcher.closeAll(); } catch (e) {}
    try { srv.close(); } catch (e) {}
    await sleep(1500);
    try {
      const left = runPs(['-Action', 'CountProcs', '-UserDataDir', udd]);
      results.finalLeftover = left;
      if (left.chromeProcs > 0) {
        runPs(['-Action', 'Cleanup', '-UserDataDir', udd]);
      }
    } catch (e) {}
    results.finishedAt = new Date().toISOString();
    fs.writeFileSync(REPORT_PATH, JSON.stringify(results, null, 2), 'utf8');
    console.log('报告已写入：', REPORT_PATH);
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) {}
    process.exit(results.ok ? 0 : 1);
  }
}

main();
