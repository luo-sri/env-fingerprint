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
    '    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    '    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr LoadImage(IntPtr hInst, string lpszName, uint uType, int cxDesired, int cyDesired, uint fuLoad);',
    '    [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);',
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
    '    public static bool EnsureAumid(IntPtr h, string iconPath, string aumid) {',
    '        if (string.IsNullOrEmpty(aumid) || string.IsNullOrEmpty(iconPath)) return false;',
    '        IS s; if (SHGetPropertyStoreForWindow(h, ref IID_PS, out s) != 0 || s == null) return false;',
    '        string cur = GetAumid(h);',
    '        if (string.Equals(cur, aumid, StringComparison.Ordinal)) return false;',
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
    '                if ($hBigCache -ne [IntPtr]::Zero) { [void][ChromeIconNative]::DestroyIcon($hBigCache) }',
    '                if ($hSmallCache -ne [IntPtr]::Zero) { [void][ChromeIconNative]::DestroyIcon($hSmallCache) }',
    '                $hBigCache = [ChromeIconNative]::LoadImage([IntPtr]::Zero, $iconPath, 1, 32, 32, $LR_LOADFROMFILE)',
    '                $hSmallCache = [ChromeIconNative]::LoadImage([IntPtr]::Zero, $iconPath, 1, 16, 16, $LR_LOADFROMFILE)',
    '                $loadedIconPath = $iconPath',
    '            }',
    '            if ($hBigCache -eq [IntPtr]::Zero -and $hSmallCache -eq [IntPtr]::Zero) { continue }',
    '            $wins = [ChromeIconNative]::FindWindows($pids)',
    '            foreach ($h in $wins) {',
    '                $aumidChanged = $false',
    '                if ($aumid) { $aumidChanged = [ChromeIconNative]::EnsureAumid($h, $iconPath, $aumid) }',
    '                $curBig = [ChromeIconNative]::SendMessage($h, $WM_GETICON, [IntPtr]$ICON_BIG, [IntPtr]::Zero)',
    '                $curSmall = [ChromeIconNative]::SendMessage($h, $WM_GETICON, [IntPtr]$ICON_SMALL, [IntPtr]::Zero)',
    '                if ($hBigCache -ne [IntPtr]::Zero -and ($aumidChanged -or $curBig -ne $hBigCache)) {',
    '                    [void][ChromeIconNative]::SendMessage($h, $WM_SETICON, [IntPtr]$ICON_BIG, $hBigCache)',
    '                }',
    '                if ($hSmallCache -ne [IntPtr]::Zero -and ($aumidChanged -or $curSmall -ne $hSmallCache)) {',
    '                    [void][ChromeIconNative]::SendMessage($h, $WM_SETICON, [IntPtr]$ICON_SMALL, $hSmallCache)',
    '                }',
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
    this.targets = new Map(); // userDataDir -> iconPath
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

  _writeState() {
    const targets = [...this.targets.keys()].map((userDataDir) => ({
      userDataDir,
      iconPath: this.targets.get(userDataDir),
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
    if (!this.targets.has(userDataDir)) return;
    this.targets.delete(userDataDir);
    if (this.targets.size === 0) {
      this.stop();
    } else {
      try { this._writeState(); } catch (e) {}
    }
  }

  _ensureHeartbeat() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      try {
        if (this.targets.size === 0) return;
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

  /** 停止 watcher 并清理状态文件 */
  stop() {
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
  launchHidden(chromePath, args) {
    const exe = this.ensureLauncherHelper();
    const icon = this.ensureRuntimeFiles();
    fs.mkdirSync(this.runtimeDir, { recursive: true });
    const argsFile = path.join(this.runtimeDir, `chrome-args-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 100000)}.txt`);
    fs.writeFileSync(argsFile, args.join('\n'), 'utf8');
    const removeArgsFile = () => { try { fs.unlinkSync(argsFile); } catch (e) {} };

    const child = spawn(exe, [chromePath, icon, argsFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: false
    });

    let browserPid = 0;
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

    return { child, browserPidPromise, removeArgsFile };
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
      this._sleepSync(graceMs || 1500);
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

module.exports = { ChromeIconManager, buildWatcherScript, buildFocusScript };
