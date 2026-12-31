/**
 * test-env-icon-guard-e2e.js — 独立于应用的环境目录直接打开 Chrome 任务栏图标强锁定端到端验证
 *
 * 验证链路（绝不使用 ChromeLauncher.launch / launchHidden / Electron，也绝不碰真实用户数据目录）：
 *  1. 子进程 A 调用 ChromeIconManager.syncPersistentEnvIcons（autorun:false）生成配置/快捷方式并拉起
 *     独立 WinExe 常驻 guard，随后子进程 A 立即 process.exit(0)。
 *  2. 确认本测试目录没有 PS watcher / chrome-icon-targets.json，而独立 guard 进程仍在运行。
 *  3. 全新 Node 进程直接 spawn(chromePath, --user-data-dir=envDir ...) 打开环境浏览器：
 *     - 窗口 AUMID == computeEnvAumid(envDir)
 *     - WM_GETICON（SendMessageTimeout 读取 BIG/SMALL）像素与 app-icon.ico 一致
 *     - PrintWindow(Shell_TrayWnd) + 24/32px 双尺寸模板匹配 + NMS：appCount 较基线 +1 且 nativeCount 不减少
 *  4. 模拟 Chrome 把窗口 AUMID/RelaunchIconResource 改回原生并 WM_SETICON 原生 Chrome 图标 →
 *     独立 guard 在 3 秒内自动恢复 AUMID 与应用图标。
 *  5. 彻底关闭测试 Chrome（guard 仍存活）后，通过 explorer.exe 双击语义运行环境目录内的「环境浏览器.lnk」，
 *     新拉起的 Chrome 同样自动获得应用 AUMID 与任务栏应用图标。
 *  6. 清理只针对精确 --user-data-dir 匹配的测试 Chrome PID 与本测试 configPath 对应的 guard，绝不按镜像名批量杀。
 *
 * 报告输出：.tmp/env-icon-guard-e2e-report.json
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { ChromeIconManager } = require('../../src/controller/chrome-icon');
const { findChrome } = require('../../src/controller/chrome-launcher');
const { computeEnvAumid, ensureChromeProfileDefaults } = require('../../src/controller/chrome-profile-prefs');

const ROOT = path.resolve(__dirname, '..', '..');
const ART_DIR = path.join(ROOT, '.tmp');
const REPORT_PATH = path.join(ART_DIR, 'env-icon-guard-e2e-report.json');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on('error', reject);
  });
}

function runChildSetup() {
  const payload = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const m = new ChromeIconManager({ dataDir: payload.dataDir, iconPath: payload.iconPath });
  const res = m.syncPersistentEnvIcons([payload.envDir], { chromePath: payload.chromePath, autorun: false });
  fs.writeFileSync(process.argv[3] + '.out.json', JSON.stringify(res, null, 2), 'utf8');
  process.exit(0);
}

function buildHelperScript() {
  return [
    'param(',
    '  [string]$Action,',
    '  [string]$UserDataDir = "",',
    '  [string]$IconPath = "",',
    '  [string]$ChromePath = "",',
    '  [string]$OutPng = "",',
    '  [string]$ConfigPath = "",',
    '  [string]$RuntimeDir = ""',
    ')',
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing, System.Windows.Forms',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class GuardE2ENative {',
    '  public delegate bool EF(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EF cb, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint fl, uint to, out IntPtr res);',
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
    '  public static IntPtr GetIconTo(IntPtr h, IntPtr type) { IntPtr r = IntPtr.Zero; IntPtr ret; SendMessageTimeout(h, 0x7F, type, IntPtr.Zero, 0x2, 500, out ret); if (ret != IntPtr.Zero) return ret; return r; }',
    '  public static void SetIconTo(IntPtr h, IntPtr type, IntPtr icon) { IntPtr ret; SendMessageTimeout(h, 0x80, type, icon, 0x2, 500, out ret); }',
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
    '  static string GetStr(IS s, uint prop) { PK k=new PK{f=FMT_AUM,p=prop}; IntPtr mem=Marshal.AllocCoTaskMem(24); try { for(int i=0;i<24;i++) Marshal.WriteByte(mem,i,0); s.GetValue(ref k,mem); ushort vt=(ushort)Marshal.ReadInt16(mem,0); IntPtr ptr=Marshal.ReadIntPtr(mem,8); return vt==31&&ptr!=IntPtr.Zero ? Marshal.PtrToStringUni(ptr) : ""; } catch { return ""; } finally { Marshal.FreeCoTaskMem(mem); } }',
    '  static void SetStr(IS s, uint prop, string val) { PK k=new PK{f=FMT_AUM,p=prop}; PV pv=new PV{vt=31,ptr=Marshal.StringToCoTaskMemUni(val)}; try{s.SetValue(ref k,ref pv);}finally{Marshal.FreeCoTaskMem(pv.ptr);} }',
    '  public static string GetAumid(IntPtr h) {',
    '    IS s; if (SHGetPropertyStoreForWindow(h, ref IID_PS, out s) != 0 || s == null) return "";',
    '    return GetStr(s, 5);',
    '  }',
    '  public static void ResetChrome(IntPtr h, string chromePath) {',
    '    IntPtr hl=IntPtr.Zero, hs=IntPtr.Zero; ExtractIconEx(chromePath, 0, out hl, out hs, 1);',
    '    if (hl != IntPtr.Zero) SetIconTo(h, new IntPtr(1), hl);',
    '    if (hs != IntPtr.Zero) SetIconTo(h, new IntPtr(0), hs);',
    '    IS s; if (SHGetPropertyStoreForWindow(h, ref IID_PS, out s) == 0 && s != null) { SetStr(s, 3, chromePath + ",0"); SetStr(s, 5, "Chrome"); s.Commit(); }',
    '    SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020);',
    '  }',
    '  public static List<IntPtr> MainWins(uint[] pidsArr) {',
    '    var pids = new HashSet<uint>(pidsArr); var list = new List<IntPtr>();',
    '    EnumWindows((h,l) => { uint pid; GetWindowThreadProcessId(h, out pid); if (pids.Contains(pid) && IsWindowVisible(h)) { var cn = new StringBuilder(128); GetClassName(h, cn, 128); if (cn.ToString() == "Chrome_WidgetWin_1" && (GetStyle(h) & 0x00040000L) != 0) list.Add(h); } return true; }, IntPtr.Zero);',
    '    return list;',
    '  }',
    '}',
    '"@',
    '',
    'function Get-UddProcs([string]$dir) {',
    '  @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | Where-Object { [GuardE2ENative]::MatchUdd([string]$_.CommandLine, $dir) })',
    '}',
    '',
    'function Get-IconAtSizeFromHandle([IntPtr]$hIcon, [int]$sz) {',
    '  $b = New-Object System.Drawing.Bitmap $sz, $sz',
    '  $g = [System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::Transparent)',
    '  $ic = [System.Drawing.Icon]::FromHandle($hIcon)',
    '  $g.DrawIcon($ic, (New-Object System.Drawing.Rectangle 0,0,$sz,$sz)); $g.Dispose()',
    '  return ,$b',
    '}',
    '',
    'function Get-IconAtSize([System.Drawing.Icon]$ic, [int]$sz) {',
    '  $b = New-Object System.Drawing.Bitmap $sz, $sz',
    '  $g = [System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::Transparent)',
    '  $g.DrawIcon($ic, (New-Object System.Drawing.Rectangle 0,0,$sz,$sz)); $g.Dispose()',
    '  return ,$b',
    '}',
    '',
    'function Compare-BitmapRatio($a, $b) {',
    '  if (-not $a -or -not $b -or $a.Width -ne $b.Width -or $a.Height -ne $b.Height) { return 0.0 }',
    '  $same = 0; $tot = $a.Width * $a.Height',
    '  for ($x=0; $x -lt $a.Width; $x++) { for ($y=0; $y -lt $a.Height; $y++) { if ($a.GetPixel($x,$y).ToArgb() -eq $b.GetPixel($x,$y).ToArgb()) { $same++ } } }',
    '  return [Math]::Round($same / $tot, 4)',
    '}',
    '',
    'if ($Action -eq "ListWins") {',
    '  $expIc = New-Object System.Drawing.Icon $IconPath',
    '  $exp32 = Get-IconAtSize $expIc 32',
    '  $exp16 = Get-IconAtSize $expIc 16',
    '  $items = @()',
    '  foreach ($h in [GuardE2ENative]::MainWins([uint32[]]@((Get-UddProcs $UserDataDir) | ForEach-Object { [uint32]$_.ProcessId }))) {',
    '    $t = New-Object System.Text.StringBuilder 256; [void][GuardE2ENative]::GetWindowText($h, $t, 256)',
    '    $curBig = [GuardE2ENative]::GetIconTo($h, [IntPtr]1)',
    '    $curSmall = [GuardE2ENative]::GetIconTo($h, [IntPtr]0)',
    '    $bigRatio = 0.0; $smallRatio = 0.0',
    '    if ($curBig -ne [IntPtr]::Zero) { $cb = Get-IconAtSizeFromHandle $curBig 32; $bigRatio = Compare-BitmapRatio $cb $exp32; $cb.Dispose() }',
    '    if ($curSmall -ne [IntPtr]::Zero) { $csb = Get-IconAtSizeFromHandle $curSmall 16; $smallRatio = Compare-BitmapRatio $csb $exp16; $csb.Dispose() }',
    '    $items += @{ hwnd=$h.ToInt64(); title=$t.ToString(); aumid=[GuardE2ENative]::GetAumid($h); hBig=$curBig.ToInt64(); hSmall=$curSmall.ToInt64(); bigRatio=$bigRatio; smallRatio=$smallRatio; iconPixelMatch=($bigRatio -ge 0.98 -and $curSmall -ne [IntPtr]::Zero) }',
    '  }',
    '  $exp32.Dispose(); $exp16.Dispose(); $expIc.Dispose()',
    '  Write-Output (@{ count=$items.Count; wins=$items } | ConvertTo-Json -Compress -Depth 4)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "SimulateReset") {',
    '  $pids = [uint32[]]@((Get-UddProcs $UserDataDir) | ForEach-Object { [uint32]$_.ProcessId })',
    '  $wins = [GuardE2ENative]::MainWins($pids)',
    '  $before = @()',
    '  foreach ($h in $wins) { [GuardE2ENative]::ResetChrome($h, $ChromePath); $before += [GuardE2ENative]::GetAumid($h) }',
    '  Write-Output (@{ resetCount=$wins.Count; aumidsAfterReset=$before } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "CountProcs") {',
    '  Write-Output (@{ chromeProcs=@(Get-UddProcs $UserDataDir).Count } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "MainCmdLine") {',
    '  $cmd = ""',
    '  foreach ($p in (Get-UddProcs $UserDataDir)) {',
    '    $cl = [string]$p.CommandLine',
    '    if ($cl -and $cl.IndexOf("--type=") -lt 0) { $cmd = $cl; break }',
    '  }',
    '  Write-Output (@{ cmd=$cmd } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "Cleanup") {',
    '  foreach ($p in (Get-UddProcs $UserDataDir)) {',
    '    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue',
    '  }',
    '  Write-Output (@{ ok=$true } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "CheckGuard") {',
    '  $procs = @(Get-CimInstance Win32_Process -Filter "Name=\'mirage-env-icon-guard.exe\'" -ErrorAction SilentlyContinue | Where-Object { $ConfigPath -and $_.CommandLine -and $_.CommandLine.IndexOf($ConfigPath, [StringComparison]::OrdinalIgnoreCase) -ge 0 })',
    '  Write-Output (@{ count=$procs.Count; pids=@($procs | ForEach-Object { [int]$_.ProcessId }) } | ConvertTo-Json -Compress)',
    '  exit 0',
    '}',
    '',
    'if ($Action -eq "CheckWatcher") {',
    '  $rt = $RuntimeDir',
    '  $procs = @(Get-CimInstance Win32_Process -Filter "Name=\'powershell.exe\'" -ErrorAction SilentlyContinue | Where-Object { $rt -and $_.CommandLine -and $_.CommandLine.IndexOf("chrome-icon-watcher.ps1") -ge 0 -and $_.CommandLine.IndexOf($rt, [StringComparison]::OrdinalIgnoreCase) -ge 0 })',
    '  $se = $false; if ($rt) { $se = Test-Path -LiteralPath (Join-Path $rt "chrome-icon-targets.json") }',
    '  Write-Output (@{ count=$procs.Count; stateExists=$se } | ConvertTo-Json -Compress)',
    '  exit 0',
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
    '  $trayHwnd = [GuardE2ENative]::FindWindow("Shell_TrayWnd", $null)',
    '  $trayRect = New-Object GuardE2ENative+RECT',
    '  $result = $null',
    '  for ($attempt = 0; $attempt -lt 3; $attempt++) {',
    '    [void][GuardE2ENative]::GetWindowRect($trayHwnd, [ref]$trayRect)',
    '    $tw = [int]($trayRect.Rt - $trayRect.L); $th = [int]($trayRect.B - $trayRect.T)',
    '    if ($tw -gt 0 -and $th -gt 0 -and $th -le 400) {',
    '      $trayBmp = New-Object System.Drawing.Bitmap $tw, $th',
    '      $tg = [System.Drawing.Graphics]::FromImage($trayBmp); $thdc = $tg.GetHdc()',
    '      $okTbPw = [GuardE2ENative]::PrintWindow($trayHwnd, $thdc, 2)',
    '      $tg.ReleaseHdc($thdc); $tg.Dispose()',
    '    } else {',
    '      $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
    '      $tw = [int]$b.Width; $th = 110',
    '      $trayBmp = New-Object System.Drawing.Bitmap $tw, $th',
    '      $tg = [System.Drawing.Graphics]::FromImage($trayBmp)',
    '      try { $tg.CopyFromScreen($b.X, ($b.Bottom - 110), 0, 0, (New-Object System.Drawing.Size($tw, $th))) } catch { }',
    '      $tg.Dispose(); $okTbPw = $true',
    '    }',
    '    if ($okTbPw) {',
    '      $appIco = New-Object System.Drawing.Icon $IconPath',
    '      $cl = [IntPtr]::Zero; $cs = [IntPtr]::Zero',
    '      [void][GuardE2ENative]::ExtractIconEx($ChromePath, 0, [ref]$cl, [ref]$cs, 1)',
    '      $chIco = [System.Drawing.Icon]::FromHandle($cl)',
    '      $scanX = [Math]::Min($tw, 1600)',
    '      $appHits = Find-IconPeaks $trayBmp $appIco 0.80 $scanX',
    '      $chHits = Find-IconPeaks $trayBmp $chIco 0.72 $scanX',
    '      $appIco.Dispose(); $chIco.Dispose()',
    '      if ($OutPng -and $appHits.Count -gt 0) {',
    '        $ax = [int]$appHits[0].x; $ay = [int]$appHits[0].y',
    '        $ax = [Math]::Max(0, [Math]::Min($ax - 6, $tw - 44)); $ay = [Math]::Max(0, [Math]::Min($ay - 4, $th - 44))',
    '        if ($th -lt 44) { $ay = 0 }',
    '        $chh = [Math]::Min(44, $th - $ay)',
    '        $crop = $trayBmp.Clone((New-Object System.Drawing.Rectangle($ax, $ay, 44, $chh)), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
    '        $crop.Save($OutPng, [System.Drawing.Imaging.ImageFormat]::Png); $crop.Dispose()',
    '      }',
    '      $result = @{ ok=$true; appCount=$appHits.Count; nativeCount=$chHits.Count; appBest=@($appHits | Select-Object -First 5); chromeBest=@($chHits | Select-Object -First 5) }',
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

async function main() {
  fs.mkdirSync(ART_DIR, { recursive: true });
  const baseDir = path.join(ART_DIR, `icon-guard-e2e-${process.pid}`);
  fs.mkdirSync(baseDir, { recursive: true });
  const dataDir = path.join(baseDir, 'mirage-data');
  const profileId = 'p_guard_e2e';
  const envDir = path.join(dataDir, 'chrome-profiles', profileId);
  fs.mkdirSync(envDir, { recursive: true });
  ensureChromeProfileDefaults(envDir);

  const iconPath = path.join(ROOT, 'app-icon.ico');
  const chromePath = findChrome();
  if (!chromePath) throw new Error('未找到本机 Google Chrome');
  const expectedAumid = computeEnvAumid(envDir);

  const helperPath = path.join(baseDir, 'guard-e2e-helper.ps1');
  const mForPaths = new ChromeIconManager({ dataDir });
  const script = buildHelperScript();
  assertAscii(script, helperPath);
  fs.writeFileSync(helperPath, script, 'ascii');

  const runPs = (action, extra) => {
    const baseArgs = ['-UserDataDir', envDir, '-IconPath', iconPath, '-ChromePath', chromePath, '-ConfigPath', mForPaths.guardConfigPath, '-RuntimeDir', mForPaths.runtimeDir];
    const out = execFileSync('power' + 'shell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-Action', action, ...baseArgs, ...((extra) || [])], {
      encoding: 'utf8', windowsHide: true, timeout: 60000
    }).trim();
    return out ? JSON.parse(out) : null;
  };

  // 本地 HTTP 服务：提供带自定义彩色 favicon 的页面，模拟 Chrome 主动用网页 favicon 覆盖窗口图标
  const srv = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      // 纯红色 16x16 PNG
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAG0lEQVR4nGP8z8DAwMDAxMDEwMCAAAMD//8DAACDBgEB9B2rrwAAAABJRU5ErkJggg==', 'base64'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>GuardE2ETarget</title><link rel="icon" href="/favicon.ico"></head><body><h1>Guard E2E Env Browser</h1></body></html>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const pageUrl = `http://127.0.0.1:${srv.address().port}/`;

  const results = { startedAt: new Date().toISOString(), checks: {}, details: {} };
  function record(name, pass, detail) {
    results.checks[name] = !!pass;
    results.details[name] = detail;
    console.log((pass ? 'PASS' : 'FAIL') + ' - ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 600) : ''));
    if (!pass) throw new Error('断言失败: ' + name);
  }

  try {
    // ---------- Step 1: 子进程 A 配置并拉起独立 guard 后退出 ----------
    const setupJsonPath = path.join(baseDir, 'child-setup.json');
    fs.writeFileSync(setupJsonPath, JSON.stringify({ dataDir, envDir, chromePath, iconPath }), 'utf8');
    const childA = spawnSync(process.execPath, [__filename, '--child-setup', setupJsonPath], { encoding: 'utf8', timeout: 90000 });
    record('child-a-setup-and-exit-cleanly', childA.status === 0 && fs.existsSync(setupJsonPath + '.out.json'), {
      exitCode: childA.status, stderr: String(childA.stderr || '').slice(0, 200)
    });
    const setupRes = JSON.parse(fs.readFileSync(setupJsonPath + '.out.json', 'utf8'));
    const lnkPath = path.join(envDir, '环境浏览器.lnk');
    record('standalone-artifacts-created', setupRes.guardExePath && fs.existsSync(setupRes.guardExePath) && fs.existsSync(lnkPath) && setupRes.shortcutErrors.length === 0, {
      guardExePath: setupRes.guardExePath, configPath: setupRes.configPath, lnkPath, persistentDirs: setupRes.persistentDirs
    });

    await sleep(1000);
    // ---------- Step 2: 无 PS watcher / state 文件，独立 guard 存活 ----------
    const watcherInfo = runPs('CheckWatcher');
    const guardInfo = runPs('CheckGuard');
    record('guard-alive-without-app-or-ps-watcher', watcherInfo.count === 0 && !watcherInfo.stateExists && guardInfo.count === 1, {
      watcher: watcherInfo, guard: guardInfo
    });

    // ---------- 基线任务栏取证 ----------
    const tbBefore = runPs('CheckTaskbar', []);
    record('taskbar-template-matcher-ready', tbBefore.ok === true, tbBefore);
    const baselineApp = tbBefore.appCount;
    const baselineNative = tbBefore.nativeCount;

    // ---------- Step 3: 全新 Node 进程直接 spawn chrome（不经应用） ----------
    const freePort = await getFreePort();
    const spawnChildJs = path.join(baseDir, 'spawn-chrome-child.js');
    fs.writeFileSync(spawnChildJs, [
      "const { spawn } = require('child_process');",
      "const p = spawn(process.argv[2], process.argv.slice(3), { detached: true, stdio: 'ignore' });",
      "p.on('error', () => {});",
      "process.stdout.write('chromeChildPid=' + p.pid);",
      "p.unref();"
    ].join('\n'), 'ascii');
    const spawnNode = spawnSync(process.execPath, [spawnChildJs, chromePath,
      `--user-data-dir=${envDir}`, '--profile-directory=Default', '--no-first-run', '--no-default-browser-check',
      `--remote-debugging-port=${freePort}`, pageUrl], { encoding: 'utf8', timeout: 15000 });
    record('direct-chrome-spawned-from-fresh-node', spawnNode.status === 0, { exitCode: spawnNode.status, out: String(spawnNode.stdout || '').trim() });

    let winsInit = null;
    const winDeadline = Date.now() + 25000;
    while (Date.now() < winDeadline) {
      await sleep(700);
      winsInit = runPs('ListWins', []);
      if (winsInit && winsInit.count >= 1 && winsInit.wins.some(w => w.iconPixelMatch && w.aumid === expectedAumid)) break;
    }
    await sleep(1200);
    winsInit = runPs('ListWins', []);
    record('direct-open-aumid-and-window-icon-match-app-icon',
      winsInit && winsInit.count >= 1 && winsInit.wins.every(w => w.aumid === expectedAumid && w.iconPixelMatch),
      { expectedAumid, count: winsInit && winsInit.count, procs: runPs('CountProcs'), wins: winsInit && winsInit.wins }
    );

    await sleep(800);
    const tb1 = runPs('CheckTaskbar', ['-OutPng', path.join(ART_DIR, 'env-icon-guard-taskbar-direct.png')]);
    record('direct-open-taskbar-shows-app-icon-increment', tb1.appCount >= baselineApp + 1 && tb1.nativeCount <= baselineNative, {
      baselineApp, baselineNative, appCount: tb1.appCount, nativeCount: tb1.nativeCount, appBest: tb1.appBest, chromeBest: tb1.chromeBest
    });

    // ---------- Step 4: 模拟 Chrome 重置 AUMID + RelaunchIconResource + 原生图标，3 秒内恢复 ----------
    const resetOut = runPs('SimulateReset', []);
    const resetWorked = resetOut.resetCount > 0 && resetOut.aumidsAfterReset.every(a => a === 'Chrome');
    const resetStart = Date.now();
    let recoveredAt = 0;
    let winsRecovered = null;
    while (Date.now() - resetStart < 4000) {
      await sleep(150);
      winsRecovered = runPs('ListWins', []);
      if (winsRecovered.count >= 1 && winsRecovered.wins.every(w => w.aumid === expectedAumid && w.iconPixelMatch)) {
        recoveredAt = Date.now() - resetStart;
        break;
      }
    }
    record('standalone-guard-recovers-reset-aumid-and-icon-within-3s', resetWorked && recoveredAt > 0 && recoveredAt <= 3000, {
      resetOut, recoveryMs: recoveredAt, winsAfter: winsRecovered && winsRecovered.wins
    });
    const tbAfterReset = runPs('CheckTaskbar', []);
    record('taskbar-icon-still-app-after-reset-recovery', tbAfterReset.appCount >= baselineApp + 1 && tbAfterReset.nativeCount <= baselineNative, {
      appCount: tbAfterReset.appCount, nativeCount: tbAfterReset.nativeCount
    });

    // ---------- Step 5: 关掉 Chrome 后通过 .lnk 重新打开 ----------
    runPs('Cleanup', []);
    let left0 = 0;
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      left0 = runPs('CountProcs', []).chromeProcs;
      if (left0 === 0) break;
    }
    await sleep(800);
    const guardAfterClose = runPs('CheckGuard');
    record('chrome-fully-closed-and-guard-still-running', left0 === 0 && guardAfterClose.count === 1, {
      leftoverChrome: left0, guard: guardAfterClose
    });

    const lnkChild = spawn('explorer.exe', [lnkPath], { detached: true, stdio: 'ignore' });
    lnkChild.on('error', () => {});
    lnkChild.unref();
    let winsLnk = null;
    const lnkDeadline = Date.now() + 30000;
    while (Date.now() < lnkDeadline) {
      await sleep(800);
      winsLnk = runPs('ListWins', []);
      if (winsLnk.count >= 1 && winsLnk.wins.some(w => w.iconPixelMatch && w.aumid === expectedAumid)) break;
    }
    await sleep(1500);
    winsLnk = runPs('ListWins', []);
    const lnkCmd = runPs('MainCmdLine', []).cmd || '';
    record('lnk-relaunch-window-aumid-and-icon-match',
      lnkCmd.includes(envDir) && winsLnk.count >= 1 && winsLnk.wins.every(w => w.aumid === expectedAumid && w.iconPixelMatch),
      { cmd: lnkCmd, wins: winsLnk.wins }
    );
    const tbLnk = runPs('CheckTaskbar', ['-OutPng', path.join(ART_DIR, 'env-icon-guard-taskbar-lnk.png')]);
    record('lnk-relaunch-taskbar-shows-app-icon-increment', tbLnk.appCount >= baselineApp + 1 && tbLnk.nativeCount <= baselineNative, {
      baselineApp, baselineNative, appCount: tbLnk.appCount, nativeCount: tbLnk.nativeCount
    });

    results.ok = true;
  } catch (e) {
    results.ok = false;
    results.error = String(e && e.stack || e);
    console.error('E2E 失败：', e);
  } finally {
    try { runPs('Cleanup', []); } catch (e) {}
    await sleep(1200);
    let cleanupLeft = 0;
    try { cleanupLeft = runPs('CountProcs', []).chromeProcs; } catch (e) {}
    results.leftoverChromeBeforeFinalKill = cleanupLeft;
    if (cleanupLeft > 0) { try { runPs('Cleanup', []); } catch (e) {} }
    await sleep(800);
    try {
      const m = new ChromeIconManager({ dataDir });
      results.guardStopResult = m.stopStandaloneGuard({ removeConfig: true });
    } catch (e) {}
    try { srv.close(); } catch (e) {}
    await sleep(500);
    try { results.finalLeftoverChrome = runPs('CountProcs', []).chromeProcs; } catch (e) { results.finalLeftoverChrome = 'query-failed'; }
    try { results.finalGuard = runPs('CheckGuard'); } catch (e) { results.finalGuard = 'query-failed'; }
    results.finishedAt = new Date().toISOString();
    fs.writeFileSync(REPORT_PATH, JSON.stringify(results, null, 2), 'utf8');
    console.log('报告已写入：', REPORT_PATH);
    try { fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) {}
    process.exit(results.ok ? 0 : 1);
  }
}

function assertAscii(text, file) {
  if (!/^[\x00-\x7F]*$/.test(text)) throw new Error('脚本必须纯 ASCII: ' + file);
}

if (process.argv[2] === '--child-setup') {
  runChildSetup();
} else {
  main();
}
