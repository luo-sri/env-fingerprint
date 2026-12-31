/**
 * chrome-icon.js — 原生 Chrome 任务栏图标定制与窗口聚焦
 *
 * 原理：Windows 11 下对属于环境 Chrome 进程的可见 `Chrome_WidgetWin_*` 顶层窗口
 * 发送 WM_SETICON（ICON_BIG 32x32 / ICON_SMALL 16x16），任务栏图标即变为应用图标。
 * 无需修改注册表、AUMID 或开始菜单快捷方式。
 *
 * 实现：
 *   - 在 dataDir/runtime/ 落盘纯 ASCII 的 PowerShell 脚本（避免 PS 5.1 无 BOM 中文编码问题，
 *     以及 app.asar 内路径无法被外部进程读取的问题）；
 *   - 图标文件也复制到 runtime/ 目录，由 C# LoadImageW（Unicode）加载；
 *   - 通过原子写入的 JSON 状态文件传递目标 userDataDir 与 heartbeat；
 *   - watcher 每 1.5 秒巡检一次，heartbeat 超时或状态文件消失则自动退出，不留孤儿进程。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { buildHiddenLauncherCSharp } = require('../shared/hidden-launch-cs');
const { buildEnvIconGuardCSharp } = require('../shared/env-icon-guard-cs');
const { computeEnvAumid } = require('./chrome-profile-prefs');

const WM_GETICON = '0x7F';
const WM_SETICON = '0x80';

/** 生成纯 ASCII 的 PowerShell watcher 脚本内容 */
function buildWatcherScript() {
  return [
    'param([string]$StateFile)',
    "$ErrorActionPreference = 'SilentlyContinue'",
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    '',
    'public class ChromeIconNative {',
    '    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);',
    '    [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);',
    '    public static IntPtr GetIconSafe(IntPtr h, IntPtr type) { IntPtr r = IntPtr.Zero; try { SendMessageTimeout(h, WM_GETICON, type, IntPtr.Zero, 0x2, 500, out r); } catch {} return r; }',
    '    public static void SetIconSafe(IntPtr h, IntPtr type, IntPtr icon) { try { IntPtr r; SendMessageTimeout(h, WM_SETICON, type, icon, 0x2, 500, out r); } catch {} }',
    '    public static int ComputeStamp(string iconPath) {',
    '        try {',
    '            System.IO.FileInfo fi = new System.IO.FileInfo(iconPath);',
    '            if (!fi.Exists) return 0;',
    '            string s = fi.LastWriteTimeUtc.Ticks.ToString() + ":" + fi.Length.ToString();',
    '            uint h = 2166136261;',
    '            foreach (char c in s) { h ^= (byte)(c & 0xFF); h *= 16777619; h ^= (byte)(c >> 8); h *= 16777619; }',
    '            return (int)(h | 1);',
    '        } catch { return 0; }',
    '    }',
    '    static bool IsValidIcon(IntPtr hIcon) {',
    '        if (hIcon == IntPtr.Zero) return false;',
    '        try {',
    '            ICONINFO ii;',
    '            if (!GetIconInfo(hIcon, out ii)) return false;',
    '            if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);',
    '            if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);',
    '            return true;',
    '        } catch { return false; }',
    '    }',
    '    public static void EnsureIcon(IntPtr h, IntPtr big, IntPtr small, int stamp) {',
    '        IntPtr curBig = GetIconSafe(h, new IntPtr(1));',
    '        IntPtr curSmall = GetIconSafe(h, new IntPtr(0));',
    '        bool already = stamp != 0 && GetPropW(h, ICON_PROP).ToInt64() == (long)stamp && IsValidIcon(curBig) && IsValidIcon(curSmall);',
    '        if (already) return;',
    '        if (big != IntPtr.Zero) SetIconSafe(h, new IntPtr(1), big);',
    '        if (small != IntPtr.Zero) SetIconSafe(h, new IntPtr(0), small);',
    '        if (stamp != 0) SetPropW(h, ICON_PROP, new IntPtr(stamp));',
    '    }',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr LoadImage(IntPtr hInst, string lpszName, uint uType, int cxDesired, int cyDesired, uint fuLoad);',
    '    [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetPropW(IntPtr hWnd, string lpString);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool SetPropW(IntPtr hWnd, string lpString, IntPtr hData);',
    '    [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO pii);',
    '    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr hObject);',
    '    [StructLayout(LayoutKind.Sequential)] struct ICONINFO { public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }',
    '    const uint WM_GETICON = 0x7F;',
    '    const uint WM_SETICON = 0x80;',
    '    const string ICON_PROP = "MirageIconStamp";',
    '    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong32(IntPtr h, int idx);',
    '    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] static extern IntPtr GetWindowLong64(IntPtr h, int idx);',
    '    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);',
    '    static long GetStyle(IntPtr h) { return Environment.Is64BitProcess ? GetWindowLong64(h, -16).ToInt64() : GetWindowLong32(h, -16); }',
    '    [StructLayout(LayoutKind.Sequential)] public struct PK { public Guid f; public uint p; }',
    '    [StructLayout(LayoutKind.Explicit)] public struct PV { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr ptr; }',
    '    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '    public interface IS { int GetCount(out uint n); int GetAt(uint i, out PK k); int GetValue(ref PK k, IntPtr pv); int SetValue(ref PK k, ref PV v); int Commit(); }',
    '    [DllImport("shell32.dll")] static extern int SHGetPropertyStoreForWindow(IntPtr h, ref Guid iid, out IS s);',
    '    static Guid IID_PS = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");',
    '    static Guid FMT_AUM = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");',
    '',
    '    public static string GetAumid(IntPtr h) {',
    '        IS s; if (SHGetPropertyStoreForWindow(h, ref IID_PS, out s) != 0 || s == null) return "";',
    '        PK k = new PK { f = FMT_AUM, p = 5 }; IntPtr mem = Marshal.AllocCoTaskMem(24);',
    '        try { for (int i = 0; i < 24; i++) Marshal.WriteByte(mem, i, 0); s.GetValue(ref k, mem); ushort vt = (ushort)Marshal.ReadInt16(mem, 0); IntPtr ptr = Marshal.ReadIntPtr(mem, 8); return vt == 31 && ptr != IntPtr.Zero ? Marshal.PtrToStringUni(ptr) : ""; }',
    '        catch { return ""; } finally { Marshal.FreeCoTaskMem(mem); }',
    '    }',
    '',
    '    static void SetStr(IS s, uint prop, string val) {',
    '        PK k = new PK { f = FMT_AUM, p = prop }; PV pv = new PV { vt = 31, ptr = Marshal.StringToCoTaskMemUni(val) };',
    '        try { s.SetValue(ref k, ref pv); } finally { Marshal.FreeCoTaskMem(pv.ptr); }',
    '    }',
    '',
    '    static string GetStr(IS s, uint prop) {',
    '        PK k = new PK { f = FMT_AUM, p = prop }; IntPtr mem = Marshal.AllocCoTaskMem(24);',
    '        try { for (int i = 0; i < 24; i++) Marshal.WriteByte(mem, i, 0); s.GetValue(ref k, mem); ushort vt = (ushort)Marshal.ReadInt16(mem, 0); IntPtr ptr = Marshal.ReadIntPtr(mem, 8); return vt == 31 && ptr != IntPtr.Zero ? Marshal.PtrToStringUni(ptr) : ""; }',
    '        catch { return ""; } finally { Marshal.FreeCoTaskMem(mem); }',
    '    }',
    '',
    '    public static bool EnsureAumid(IntPtr h, string iconPath, string aumid) {',
    '        if (string.IsNullOrEmpty(aumid) || string.IsNullOrEmpty(iconPath)) return false;',
    '        IS s; if (SHGetPropertyStoreForWindow(h, ref IID_PS, out s) != 0 || s == null) return false;',
    '        string cur = GetAumid(h);',
    '        string relVal = iconPath + ",0";',
    '        if (string.Equals(cur, aumid, StringComparison.Ordinal) && string.Equals(GetStr(s, 3), relVal, StringComparison.OrdinalIgnoreCase)) return false;',
    '        // RelaunchIconResource (pid=3) must be set before ID (pid=5) so taskbar group uses our icon',
    '        SetStr(s, 3, iconPath + ",0");',
    '        SetStr(s, 5, aumid);',
    '        s.Commit();',
    '        return true;',
    '    }',
    '',
    '    public static bool MatchUserDataDir(string cmd, string dir) {',
    '        if (string.IsNullOrEmpty(cmd) || string.IsNullOrEmpty(dir)) return false;',
    '        string normDir = dir.TrimEnd(\'\\\\\');',
    '        string flag = "--user-data-dir=";',
    '        int idx = 0;',
    '        while ((idx = cmd.IndexOf(flag, idx, StringComparison.OrdinalIgnoreCase)) >= 0) {',
    '            int start = idx + flag.Length;',
    '            bool ok = false;',
    '            if (start < cmd.Length && cmd[start] == \'"\') {',
    '                int endQuote = cmd.IndexOf(\'"\', start + 1);',
    '                if (endQuote > start) ok = string.Equals(cmd.Substring(start + 1, endQuote - start - 1).TrimEnd(\'\\\\\'), normDir, StringComparison.OrdinalIgnoreCase);',
    '            } else {',
    '                int end = start;',
    '                while (end < cmd.Length && !char.IsWhiteSpace(cmd[end])) end++;',
    '                ok = string.Equals(cmd.Substring(start, end - start).TrimEnd(\'\\\\\'), normDir, StringComparison.OrdinalIgnoreCase);',
    '            }',
    '            if (ok) return true;',
    '            idx = start;',
    '        }',
    '        return false;',
    '    }',
    '',
    '    public static List<IntPtr> FindWindows(HashSet<uint> pids) {',
    '        List<IntPtr> list = new List<IntPtr>();',
    '        EnumWindowsProc cb = delegate(IntPtr hWnd, IntPtr lParam) {',
    '            if (!IsWindowVisible(hWnd)) return true;',
    '            uint pid = 0;',
    '            GetWindowThreadProcessId(hWnd, out pid);',
    '            if (!pids.Contains(pid)) return true;',
    '            StringBuilder sb = new StringBuilder(256);',
    '            GetClassName(hWnd, sb, 256);',
    '            string cls = sb.ToString();',
    '            if (cls == "Chrome_WidgetWin_1" && (GetStyle(hWnd) & 0x00040000L) != 0) list.Add(hWnd);',
    '            return true;',
    '        };',
    '        EnumWindows(cb, IntPtr.Zero);',
    '        return list;',
    '    }',
    '}',
    '"@',
    '',
    '$hBigCache = [IntPtr]::Zero',
    '$hSmallCache = [IntPtr]::Zero',
    '$loadedIconPath = ""',
    '$iconStamp = 0',
    '$ICON_SMALL = 0',
    '$ICON_BIG = 1',
    '$LR_LOADFROMFILE = 0x10',
    '$WM_GETICON = ' + WM_GETICON,
    '$WM_SETICON = ' + WM_SETICON,
    '',
    'while ($true) {',
    '    if (-not (Test-Path -LiteralPath $StateFile)) { break }',
    '    $state = $null',
    '    try {',
    '        $raw = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8',
    '        if ($raw) { $state = $raw | ConvertFrom-Json }',
    '    } catch { }',
    '    if (-not $state -or -not $state.heartbeat) {',
    '        Start-Sleep -Milliseconds 1200',
    '        continue',
    '    }',
    '    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
    '    if (($nowMs - [int64]$state.heartbeat) -gt 20000) { break }',
    '',
    '    $targets = @($state.targets)',
    '    if ($targets.Count -gt 0) {',
    '        $procs = @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" -ErrorAction SilentlyContinue)',
    '        foreach ($t in $targets) {',
    '            $dir = [string]$t.userDataDir',
    '            $iconPath = [string]$t.iconPath',
    '            $aumid = [string]$t.aumid',
    '            if (-not $dir -or -not $iconPath) { continue }',
    '            if (-not (Test-Path -LiteralPath $iconPath)) { continue }',
    '            $pids = New-Object \'System.Collections.Generic.HashSet[uint32]\'',
    '            foreach ($p in $procs) {',
    '                if ([ChromeIconNative]::MatchUserDataDir([string]$p.CommandLine, $dir)) {',
    '                    [void]$pids.Add([uint32]$p.ProcessId)',
    '                }',
    '            }',
    '            if ($pids.Count -eq 0) { continue }',
    '            if ($loadedIconPath -ne $iconPath) {',
    '                $hBigCache = [ChromeIconNative]::LoadImage([IntPtr]::Zero, $iconPath, 1, 32, 32, $LR_LOADFROMFILE)',
    '                $hSmallCache = [ChromeIconNative]::LoadImage([IntPtr]::Zero, $iconPath, 1, 16, 16, $LR_LOADFROMFILE)',
    '                $loadedIconPath = $iconPath',
    '                $iconStamp = [ChromeIconNative]::ComputeStamp($iconPath)',
    '            }',
    '            if ($hBigCache -eq [IntPtr]::Zero -and $hSmallCache -eq [IntPtr]::Zero) { continue }',
    '            $wins = [ChromeIconNative]::FindWindows($pids)',
    '            foreach ($h in $wins) {',
    '                $aumidChanged = $false',
    '                if ($aumid) { $aumidChanged = [ChromeIconNative]::EnsureAumid($h, $iconPath, $aumid) }',
    '                [ChromeIconNative]::EnsureIcon($h, $hBigCache, $hSmallCache, $iconStamp)',
    '                if ($aumidChanged) { [void][ChromeIconNative]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0004 -bor 0x0010 -bor 0x0020) }',
    '            }',
    '        }',
    '    }',
    '    Start-Sleep -Milliseconds 350',
    '}',
    ''
  ].join('\r\n');
}

/** 生成纯 ASCII 的窗口聚焦脚本（按精确 --user-data-dir 匹配） */
function buildFocusScript() {
  return [
    'param([string]$UserDataDir)',
    "$ErrorActionPreference = 'SilentlyContinue'",
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    '',
    'public class ChromeFocusNative {',
    '    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);',
    '    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong32(IntPtr h, int idx);',
    '    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] static extern IntPtr GetWindowLong64(IntPtr h, int idx);',
    '    static long GetStyle(IntPtr h) { return Environment.Is64BitProcess ? GetWindowLong64(h, -16).ToInt64() : GetWindowLong32(h, -16); }',
    '',
    '    public static bool MatchUserDataDir(string cmd, string dir) {',
    '        if (string.IsNullOrEmpty(cmd) || string.IsNullOrEmpty(dir)) return false;',
    '        string normDir = dir.TrimEnd(\'\\\\\');',
    '        string flag = "--user-data-dir=";',
    '        int idx = 0;',
    '        while ((idx = cmd.IndexOf(flag, idx, StringComparison.OrdinalIgnoreCase)) >= 0) {',
    '            int start = idx + flag.Length;',
    '            bool ok = false;',
    '            if (start < cmd.Length && cmd[start] == \'"\') {',
    '                int endQuote = cmd.IndexOf(\'"\', start + 1);',
    '                if (endQuote > start) ok = string.Equals(cmd.Substring(start + 1, endQuote - start - 1).TrimEnd(\'\\\\\'), normDir, StringComparison.OrdinalIgnoreCase);',
    '            } else {',
    '                int end = start;',
    '                while (end < cmd.Length && !char.IsWhiteSpace(cmd[end])) end++;',
    '                ok = string.Equals(cmd.Substring(start, end - start).TrimEnd(\'\\\\\'), normDir, StringComparison.OrdinalIgnoreCase);',
    '            }',
    '            if (ok) return true;',
    '            idx = start;',
    '        }',
    '        return false;',
    '    }',
    '',
    '    public static List<IntPtr> FindWindows(HashSet<uint> pids) {',
    '        List<IntPtr> list = new List<IntPtr>();',
    '        EnumWindowsProc cb = delegate(IntPtr hWnd, IntPtr lParam) {',
    '            if (!IsWindowVisible(hWnd)) return true;',
    '            uint pid = 0;',
    '            GetWindowThreadProcessId(hWnd, out pid);',
    '            if (!pids.Contains(pid)) return true;',
    '            StringBuilder sb = new StringBuilder(256);',
    '            GetClassName(hWnd, sb, 256);',
    '            if (sb.ToString() == "Chrome_WidgetWin_1" && (GetStyle(hWnd) & 0x00040000L) != 0) list.Add(hWnd);',
    '            return true;',
    '        };',
    '        EnumWindows(cb, IntPtr.Zero);',
    '        return list;',
    '    }',
    '}',
    '"@',
    '',
    '$procs = @(Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'")',
    '$pids = New-Object \'System.Collections.Generic.HashSet[uint32]\'',
    'foreach ($p in $procs) {',
    '    if ([ChromeFocusNative]::MatchUserDataDir([string]$p.CommandLine, $UserDataDir)) {',
    '        [void]$pids.Add([uint32]$p.ProcessId)',
    '    }',
    '}',
    '$wins = [ChromeFocusNative]::FindWindows($pids)',
    'if ($wins.Count -gt 0) {',
    '    $h = $wins[0]',
    '    if ([ChromeFocusNative]::IsIconic($h)) { [void][ChromeFocusNative]::ShowWindow($h, 9) }',
    '    [void][ChromeFocusNative]::ShowWindow($h, 5)',
    '    [void][ChromeFocusNative]::BringWindowToTop($h)',
    '    [void][ChromeFocusNative]::SetForegroundWindow($h)',
    '    Write-Output "OK"',
    '}',
    ''
  ].join('\r\n');
}

class ChromeIconManager {
  constructor(opts) {
    const o = opts || {};
    this.logger = o.logger || null;
    this.dataDir = o.dataDir || path.join(process.cwd(), '.tmp-icon');
    this.runtimeDir = path.join(this.dataDir, 'runtime');
    this.statePath = path.join(this.runtimeDir, 'chrome-icon-targets.json');
    this.scriptPath = path.join(this.runtimeDir, 'chrome-icon-watcher.ps1');
    this.focusScriptPath = path.join(this.runtimeDir, 'chrome-focus.ps1');
    this.sourceIconPath = o.iconPath || path.join(__dirname, '..', '..', 'app-icon.ico');
    this.iconPath = path.join(this.runtimeDir, 'app-icon.ico');
    this.helperCsPath = path.join(this.runtimeDir, 'chrome-hidden-launcher.cs');
    this.helperExePath = path.join(this.runtimeDir, 'chrome-hidden-launcher.exe');
    this.compileScriptPath = path.join(this.runtimeDir, 'compile-hidden-launcher.ps1');
    this.helperStampPath = path.join(this.runtimeDir, 'chrome-hidden-launcher.sha256');
    this.targets = new Map(); // 运行期临时 userDataDir -> iconPath
    // 持久环境目录集合：不随单次 Chrome 退出而移除，removeTarget/stopAppWatcher 均保留
    this.persistentDirs = new Set();
    this.chromePath = o.chromePath || '';
    this.guardConfigPath = path.join(this.runtimeDir, 'env-icon-guard.config');
    this.guardExePath = path.join(this.runtimeDir, 'mirage-env-icon-guard.exe');
    this.guardCsPath = path.join(this.runtimeDir, 'env-icon-guard.cs');
    this.guardCompileScriptPath = path.join(this.runtimeDir, 'compile-env-icon-guard.ps1');
    this.guardStampPath = path.join(this.runtimeDir, 'env-icon-guard.sha256');
    this.watcher = null;
    this.heartbeatTimer = null;
    this.stopped = false;
  }

  _log(level, msg, meta) {
    try { if (this.logger && typeof this.logger[level] === 'function') this.logger[level](msg, meta); } catch (e) {}
  }

  ensureRuntimeFiles() {
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    const watcherSrc = buildWatcherScript();
    const focusSrc = buildFocusScript();
    let cur = null;
    try { cur = fs.readFileSync(this.scriptPath, 'utf8'); } catch (e) {}
    if (cur !== watcherSrc) fs.writeFileSync(this.scriptPath, watcherSrc, 'ascii');
    cur = null;
    try { cur = fs.readFileSync(this.focusScriptPath, 'utf8'); } catch (e) {}
    if (cur !== focusSrc) fs.writeFileSync(this.focusScriptPath, focusSrc, 'ascii');
    // 复制图标到 runtime（脱离 app.asar，外部 PowerShell 才能 LoadImage）
    try {
      if (this.sourceIconPath && fs.existsSync(this.sourceIconPath)) {
        let needCopy = true;
        try {
          const a = fs.statSync(this.sourceIconPath);
          const b = fs.statSync(this.iconPath);
          if (a.size === b.size) needCopy = false;
        } catch (e) {}
        if (needCopy) fs.copyFileSync(this.sourceIconPath, this.iconPath);
        return this.iconPath;
      }
    } catch (e) {}
    return this.sourceIconPath;
  }

  _normDir(dir) {
    return path.resolve(String(dir || '')).replace(/[\\/]+$/, '');
  }

  _mergedTargets() {
    const merged = new Map();
    for (const d of this.persistentDirs) {
      const key = this._normDir(d);
      if (key) merged.set(key, this.targets.get(key) || this.targets.get(d) || this.iconPath);
    }
    for (const [d, icon] of this.targets.entries()) merged.set(d, icon);
    return merged;
  }

  _writeState() {
    const targets = [...this._mergedTargets().entries()].map(([userDataDir, icon]) => ({
      userDataDir,
      iconPath: icon || this.iconPath,
      aumid: computeEnvAumid(userDataDir)
    }));
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    const payload = JSON.stringify({ heartbeat: Date.now(), targets });
    const tmp = this.statePath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.renameSync(tmp, this.statePath);
    } catch (e) {
      // Windows 偶发被 watcher 读取占用：重试一次
      try { fs.renameSync(tmp, this.statePath); } catch (e2) { try { fs.unlinkSync(tmp); } catch (_) {} }
    }
  }

  addTarget(userDataDir, iconPath) {
    if (!userDataDir) return;
    this.stopped = false;
    const icon = iconPath || this.ensureRuntimeFiles();
    this.targets.set(userDataDir, icon);
    this._writeState();
    this._ensureWatcher();
    this._ensureHeartbeat();
  }

  removeTarget(userDataDir) {
    const key = this._normDir(userDataDir);
    if (!this.targets.has(userDataDir) && !this.targets.has(key)) return;
    this.targets.delete(userDataDir);
    this.targets.delete(key);
    if (this._mergedTargets().size === 0) {
      this.stopAppWatcher();
    } else {
      try { this._writeState(); } catch (e) {}
    }
  }

  _ensureHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      try {
        if (this._mergedTargets().size === 0) return;
        // 若 watcher 已退出但仍有目标，自动拉起
        this._ensureWatcher();
        this._writeState();
      } catch (e) {}
    }, 5000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  _ensureWatcher() {
    if (process.platform !== 'win32') return;
    if (this.watcher && this.watcher.exitCode === null && !this.watcher.killed) return;
    try {
      this.ensureRuntimeFiles();
      const child = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
        '-File', this.scriptPath, '-StateFile', this.statePath
      ], { windowsHide: true, stdio: 'ignore', detached: false });
      this.watcher = child;
      child.on('exit', () => { if (this.watcher === child) this.watcher = null; });
      child.on('error', (e) => { this._log('warn', '图标 watcher 启动失败', { err: String(e) }); if (this.watcher === child) this.watcher = null; });
    } catch (e) {
      this._log('warn', '启动图标 watcher 异常', { err: String(e) });
    }
  }

  /**
   * 停止本 app 的 PowerShell watcher 并清理其状态文件。
   * 从不停止独立 WinExe 图标守护进程（它由 .stop 信号文件独立控制，应用退出后继续守护）。
   * 默认同时清空 persistentDirs 以兼容原 stop() 语义；传 { keepPersistent: true } 时保留持久目录集合。
   */
  stop(opts) {
    const keepPersistent = !!(opts && opts.keepPersistent);
    this.stopped = true;
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    const w = this.watcher;
    this.watcher = null;
    if (w && w.pid) {
      try {
        require('child_process').execFileSync('taskkill.exe', ['/PID', String(w.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      } catch (e) { try { w.kill(); } catch (_) {} }
    }
    try { if (fs.existsSync(this.statePath)) fs.unlinkSync(this.statePath); } catch (e) {}
    // 清掉可能的临时文件
    try {
      for (const f of fs.readdirSync(this.runtimeDir)) {
        if (f.startsWith('chrome-icon-targets.json.') && f.endsWith('.tmp')) {
          try { fs.unlinkSync(path.join(this.runtimeDir, f)); } catch (_) {}
        }
      }
    } catch (e) {}
    this.targets.clear();
    if (!keepPersistent) this.persistentDirs.clear();
  }

  /** 应用退出 / closeAll 时调用：只停 app PS watcher，保留持久集合与常驻独立 guard */
  stopAppWatcher() {
    this.stop({ keepPersistent: true });
  }

  /**
   * 编译独立 WinExe 图标守护进程 mirage-env-icon-guard.exe（GUI 子系统 Subsystem=2，按源码 SHA256 缓存）。
   * 若旧 exe 正被运行中的同路径 guard 占用，仅按精确 ExecutablePath 结束该旧 guard 后原子替换。
   */
  ensureEnvIconGuard() {
    this.ensureRuntimeFiles();
    const csSrc = buildEnvIconGuardCSharp();
    if (!/^[\x00-\x7F]*$/.test(csSrc)) throw new Error('env-icon-guard C# 源码必须纯 ASCII');
    const hash = crypto.createHash('sha256').update(csSrc, 'ascii').digest('hex');
    try {
      let oldCs = null;
      try { oldCs = fs.readFileSync(this.guardCsPath, 'ascii'); } catch (e) {}
      if (oldCs !== csSrc) fs.writeFileSync(this.guardCsPath, csSrc, 'ascii');
      let stamp = '';
      try { stamp = fs.readFileSync(this.guardStampPath, 'utf8').trim(); } catch (e) {}
      if (stamp === hash && fs.existsSync(this.guardExePath) && fs.statSync(this.guardExePath).size > 0) {
        return this.guardExePath;
      }
    } catch (e) {
      fs.writeFileSync(this.guardCsPath, csSrc, 'ascii');
    }

    const ps = [
      'param([string]$CsPath, [string]$OutExe)',
      "$ErrorActionPreference = 'Stop'",
      "$dir = Split-Path $OutExe",
      "$tmpExe = Join-Path $dir ('mirage-env-icon-guard-build-' + $PID + '.exe')",
      'if (Test-Path -LiteralPath $tmpExe) { Remove-Item -LiteralPath $tmpExe -Force }',
      'Add-Type -Path $CsPath -OutputAssembly $tmpExe -OutputType WindowsApplication -ReferencedAssemblies System, System.Core, System.Management, mscorlib',
      '$moved = $false',
      'for ($i = 0; $i -lt 12 -and -not $moved; $i++) {',
      '  try { Move-Item -LiteralPath $tmpExe -Destination $OutExe -Force -ErrorAction Stop; $moved = $true } catch {',
      '    Start-Sleep -Milliseconds 250',
      '    try {',
      '      Get-CimInstance Win32_Process -Filter "Name=\'mirage-env-icon-guard.exe\'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and ([string]::Equals([string]$_.ExecutablePath, $OutExe, [System.StringComparison]::OrdinalIgnoreCase)) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
      '    } catch { }',
      '  }',
      '}',
      'if (-not $moved) { if (Test-Path -LiteralPath $tmpExe) { Remove-Item -LiteralPath $tmpExe -Force -ErrorAction SilentlyContinue }; throw "Move guard exe failed" }'
    ].join('\r\n');
    fs.writeFileSync(this.guardCompileScriptPath, ps, 'ascii');

    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', this.guardCompileScriptPath, '-CsPath', this.guardCsPath, '-OutExe', this.guardExePath
    ], { encoding: 'utf8', timeout: 60000, windowsHide: true });

    if (!fs.existsSync(this.guardExePath) || fs.statSync(this.guardExePath).size === 0) {
      throw new Error('独立图标守护进程编译失败: ' + String(r.stderr || r.stdout || (r.error && r.error.message) || 'unknown').slice(0, 400));
    }
    try { fs.writeFileSync(this.guardStampPath, hash, 'ascii'); } catch (e) {}
    return this.guardExePath;
  }

  _writeGuardConfig(rootDir) {
    const lines = ['icon\t' + this.iconPath];
    const roots = [];
    if (rootDir) roots.push(this._normDir(rootDir));
    if (Array.isArray(this._extraGuardRoots)) {
      for (const r of this._extraGuardRoots) { if (r && !roots.includes(this._normDir(r))) roots.push(this._normDir(r)); }
    }
    for (const r of roots) lines.push('root\t' + r);
    for (const d of [...this.persistentDirs].sort()) lines.push('profile\t' + this._normDir(d));
    const text = lines.join('\r\n') + '\r\n';
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    const tmp = this.guardConfigPath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    try { fs.renameSync(tmp, this.guardConfigPath); } catch (e) {
      try { fs.copyFileSync(tmp, this.guardConfigPath); fs.unlinkSync(tmp); } catch (e2) {}
    }
  }

  _isDirectUpstreamProxy(proxyServer) {
    if (!proxyServer || typeof proxyServer !== 'string') return '';
    const s = proxyServer.trim();
    if (!s || /[\s"]/.test(s)) return '';
    // 拒绝本机回环地址，避免把指向已退出 app 本地 relay/core 端口的死代理写进用户快捷方式
    if (/127\.0\.0\.1|localhost|\[?::1\]?/i.test(s)) return '';
    return s;
  }

  /**
   * 同步持久环境目录图标守护（与 app 运行期 targets 合并，同时驱动独立 WinExe 常驻 guard + 自启 + 环境目录快捷方式）。
   * @param {string[]} userDataDirs 环境 user-data-dir 列表
   * @param {object} opts { chromePath, root, roots, autorun=true, shortcutName='环境浏览器.lnk', proxyServer, createShortcuts=true }
   */
  syncPersistentEnvIcons(userDataDirs, opts) {
    const o = opts || {};
    if (o.root || Array.isArray(o.roots)) {
      if (o.root) this.guardRootOverride = this._normDir(o.root);
      if (Array.isArray(o.roots)) this._extraGuardRoots = o.roots.filter(Boolean).map(r => this._normDir(r));
    }
    if (o.chromePath) this.chromePath = o.chromePath;
    if (o.replacePersistent === true) this.persistentDirs.clear();
    const normDirs = [];
    for (const d of (userDataDirs || [])) {
      if (!d) continue;
      const nd = this._normDir(d);
      if (!nd) continue;
      this.persistentDirs.add(nd);
      if (!normDirs.includes(nd)) normDirs.push(nd);
    }
    if (process.platform !== 'win32') return { supported: false, persistentDirs: [...this.persistentDirs] };

    const icon = this.ensureRuntimeFiles();
    const guardExe = this.ensureEnvIconGuard();
    const rootDir = o.root ? this._normDir(o.root) : (this.guardRootOverride || path.join(this.dataDir, 'chrome-profiles'));
    this._writeGuardConfig(rootDir);

    if (this.persistentDirs.size > 0) {
      try {
        const child = spawn(guardExe, [this.guardConfigPath], { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', (e) => { this._log('warn', '独立图标守护进程启动失败', { err: String(e) }); });
        child.unref();
      } catch (e) {
        this._log('warn', '独立图标守护进程 spawn 异常', { err: String(e) });
      }
    }

    if (o.autorun !== false) {
      try {
        execFileSync(guardExe, ['--install-autorun', guardExe, this.guardConfigPath], { windowsHide: true, timeout: 15000, stdio: 'ignore' });
      } catch (e) {
        this._log('warn', '写入 HKCU 开机自启失败（不影响当前图标守护）', { err: String(e) });
      }
    }

    // 若 app 内 PS watcher 正在运行或有运行期目标，合并持久目录进 watcher state，保证应用运行期间也有双重覆盖
    if (this.targets.size > 0 || this.watcher) {
      try { this._writeState(); } catch (e) {}
      if (this._mergedTargets().size > 0) { this._ensureWatcher(); this._ensureHeartbeat(); }
    }

    const shortcuts = [];
    const shortcutErrors = [];
    const targetExe = o.chromePath || this.chromePath || '';
    const proxyPart = this._isDirectUpstreamProxy(o.proxyServer) ? ' --proxy-server=' + this._isDirectUpstreamProxy(o.proxyServer) : '';
    if (o.createShortcuts !== false && targetExe && fs.existsSync(targetExe)) {
      const shortcutName = o.shortcutName || '环境浏览器.lnk';
      for (const dir of normDirs) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          const lnkPath = path.join(dir, shortcutName);
          const argStr = `--user-data-dir="${dir}" --profile-directory=Default${proxyPart}`;
          const aumid = computeEnvAumid(dir);
          try {
            execFileSync(guardExe, ['--ensure-shortcut', lnkPath, targetExe, argStr, icon, aumid], {
              windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'pipe']
            });
          } catch (e) {
            let detail = String(e && e.message || e);
            try { detail += ' ' + fs.readFileSync(lnkPath + '.guard-error.txt', 'utf8'); } catch (_) {}
            throw new Error(detail);
          }
          if (!fs.existsSync(lnkPath)) throw new Error('快捷方式文件未生成');
          shortcuts.push({ userDataDir: dir, lnkPath, aumid });
        } catch (e) {
          const errMsg = String(e && e.message || e);
          shortcutErrors.push({ userDataDir: dir, error: errMsg });
          this._log('warn', '创建环境目录快捷方式失败', { dir, err: errMsg });
        }
      }
    }

    return {
      supported: true,
      configPath: this.guardConfigPath,
      guardExePath: guardExe,
      iconPath: icon,
      persistentDirs: [...this.persistentDirs],
      shortcuts,
      shortcutErrors
    };
  }

  _findGuardPids() {
    if (process.platform !== 'win32') return [];
    const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    const script = [
      `$exe = ${q(this.guardExePath)}`,
      `$cfg = ${q(path.resolve(this.guardConfigPath))}`,
      "$list = @(Get-CimInstance Win32_Process -Filter \"Name='mirage-env-icon-guard.exe'\" -ErrorAction SilentlyContinue | Where-Object {",
      '  ($_.ExecutablePath -and [string]::Equals([string]$_.ExecutablePath, $exe, [System.StringComparison]::OrdinalIgnoreCase)) -or',
      '  ($_.CommandLine -and $_.CommandLine.IndexOf($cfg, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)',
      '})',
      '@($list | ForEach-Object { $_.ProcessId }) -join \' \''
    ].join('\n');
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 10000
      });
      return String(out || '').split(/\s+/).map(s => parseInt(s, 10)).filter(n => n > 0);
    } catch (e) { return []; }
  }

  /**
   * 显式停止独立 WinExe 图标守护进程（用于卸载、升级或测试清理）。
   * 只按精确 configPath / exe 路径匹配并处理本实例 PID，绝不按进程名批量 taskkill。
   */
  stopStandaloneGuard(opts) {
    const o = opts || {};
    if (process.platform !== 'win32') return { stopped: true, pids: [] };
    try { fs.writeFileSync(this.guardConfigPath + '.stop', String(Date.now()), 'utf8'); } catch (e) {}
    let pids = this._findGuardPids();
    const deadline = Date.now() + 3500;
    while (pids.length > 0 && Date.now() < deadline) {
      this._sleepSync(200);
      pids = this._findGuardPids();
    }
    for (const pid of pids) {
      try { execFileSync('taskkill.exe', ['/PID', String(pid), '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch (e) {}
    }
    this._sleepSync(200);
    const remaining = this._findGuardPids();
    if (o.removeAutorun === true) {
      try { execFileSync(this.guardExePath, ['--remove-autorun'], { windowsHide: true, timeout: 10000, stdio: 'ignore' }); } catch (e) {}
    }
    if (o.removeConfig) {
      try { fs.unlinkSync(this.guardConfigPath); } catch (e) {}
      try { fs.unlinkSync(this.guardConfigPath + '.stop'); } catch (e) {}
    }
    return { stopped: remaining.length === 0, stoppedPids: pids, remainingPids: remaining };
  }

  /**
   * 确保「隐藏窗口预置图标启动器」已编译到 dataDir/runtime/（按源码哈希缓存，只编译一次）。
   * 使用系统自带 .NET Framework C# 编译器（PowerShell Add-Type），零外部依赖。
   */
  ensureLauncherHelper() {
    this.ensureRuntimeFiles();
    const csSrc = buildHiddenLauncherCSharp();
    const hash = crypto.createHash('sha256').update(csSrc, 'ascii').digest('hex');

    fs.writeFileSync(this.helperCsPath, csSrc, 'ascii');
    let stamp = '';
    try { stamp = fs.readFileSync(this.helperStampPath, 'utf8').trim(); } catch (e) {}
    if (stamp === hash && fs.existsSync(this.helperExePath) && fs.statSync(this.helperExePath).size > 0) {
      return this.helperExePath;
    }

    const ps = [
      'param([string]$CsPath, [string]$OutExe)',
      "$ErrorActionPreference = 'Stop'",
      "$dir = Split-Path $OutExe",
      "$tmpExe = Join-Path $dir ('chrome-hidden-launcher-build-' + $PID + '.exe')",
      'if (Test-Path $tmpExe) { Remove-Item $tmpExe -Force }',
      'Add-Type -Path $CsPath -OutputAssembly $tmpExe -OutputType ConsoleApplication -ReferencedAssemblies System, System.Core, mscorlib',
      'try { Move-Item $tmpExe $OutExe -Force -ErrorAction Stop } catch { if (-not (Test-Path $OutExe)) { throw } }'
    ].join('\r\n');
    fs.writeFileSync(this.compileScriptPath, ps, 'ascii');

    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', this.compileScriptPath, '-CsPath', this.helperCsPath, '-OutExe', this.helperExePath
    ], { encoding: 'utf8', timeout: 30000, windowsHide: true });

    if (!fs.existsSync(this.helperExePath) || fs.statSync(this.helperExePath).size === 0) {
      throw new Error('隐藏窗口启动器编译失败: ' + String(r.stderr || r.stdout || (r.error && r.error.message) || 'unknown').slice(0, 200));
    }
    try { fs.writeFileSync(this.helperStampPath, hash, 'ascii'); } catch (e) {}
    return this.helperExePath;
  }

  /**
   * 通过隐藏窗口启动器启动 Chrome：首窗口先隐藏创建 → 设置 WM_SETICON → 再显示。
   * 返回的 child 是启动器进程句柄；启动器会等待 Chrome 主进程退出后才退出，因此 child 的 exit 与 Chrome 退出同步。
   */
  launchHidden(chromePath, args, opts) {
    const o = opts || {};
    const exe = this.ensureLauncherHelper();
    const icon = this.ensureRuntimeFiles();
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    const argsFile = path.join(this.runtimeDir, `chrome-args-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 100000)}.txt`);
    fs.writeFileSync(argsFile, args.join('\n'), 'utf8');
    const removeArgsFile = () => { try { fs.unlinkSync(argsFile); } catch (e) {} };

    const exeArgs = [chromePath, icon, argsFile];
    if (o.keepHidden) exeArgs.push('--keep-hidden');
    if (o.embedParent) {
      exeArgs.push('--embed-parent', String(o.embedParent));
      if (o.embedRect) {
        exeArgs.push('--embed-rect', String(o.embedRect.x || 0), String(o.embedRect.y || 0), String(o.embedRect.w || 0), String(o.embedRect.h || 0));
      }
    }
    const child = spawn(exe, exeArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: false
    });

    let browserPid = 0;
    let frameHwnd = 0;
    let stdoutBuf = '';
    const browserPidPromise = new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      child.stdout.on('data', (d) => {
        stdoutBuf += d.toString();
        const m = stdoutBuf.match(/PID=(\d+)/);
        if (m && !browserPid) { browserPid = parseInt(m[1], 10) || 0; done(browserPid); }
      });
      child.on('exit', () => { removeArgsFile(); done(browserPid); });
      child.on('error', () => { removeArgsFile(); done(0); });
      setTimeout(() => done(browserPid), 15000).unref();
    });
    // 首个主窗口句柄（Chrome 主框架），供统一管理窗口嵌入使用
    const frameHwndPromise = new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      const scan = () => {
        if (frameHwnd) return;
        const m = stdoutBuf.match(/FRAME=(\d+)/);
        if (m) { frameHwnd = parseInt(m[1], 10) || 0; if (frameHwnd) done(frameHwnd); }
      };
      child.stdout.on('data', scan);
      child.on('exit', () => done(frameHwnd));
      child.on('error', () => done(0));
      setTimeout(() => done(frameHwnd), 15000).unref();
    });

    return { child, browserPidPromise, frameHwndPromise, removeArgsFile };
  }

  /**
   * 向指定浏览器主进程 PID 的所有主窗口发送 WM_CLOSE（优雅退出，先落盘书签/偏好），
   * 再同步等待 graceMs，给 Chrome 正常关闭的时间。只作用于调用方给出的 PID 窗口。
   */
  requestGracefulClose(browserPids, graceMs) {
    if (process.platform !== 'win32') return false;
    const pids = (browserPids || []).map(n => parseInt(n, 10)).filter(n => n > 0);
    if (!pids.length) return false;
    try {
      const exe = this.ensureLauncherHelper();
      execFileSync(exe, ['--close-pids', pids.join(',')], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      const wait = (typeof graceMs === 'number') ? graceMs : 1500;
      if (wait > 0) this._sleepSync(wait);
      return true;
    } catch (e) {
      return false;
    }
  }

  _sleepSync(ms) {
    try {
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, Math.max(0, ms));
    } catch (e) {}
  }

  /** 聚焦指定 userDataDir 的原生 Chrome 窗口 */
  focus(userDataDir) {
    if (process.platform !== 'win32' || !userDataDir) return false;
    try {
      this.ensureRuntimeFiles();
      const child = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
        '-File', this.focusScriptPath, '-UserDataDir', userDataDir
      ], { windowsHide: true, stdio: 'ignore', detached: false });
      child.unref();
      return true;
    } catch (e) { return false; }
  }
}

module.exports = { ChromeIconManager, buildWatcherScript, buildFocusScript, buildEnvIconGuardCSharp };
