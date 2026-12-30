/**
 * test-update-runner-e2e.js — 自动更新重启（WinExe 执行器）真实端到端测试
 *
 * 验证目标（全部真实 Electron GUI + 真实编译的 WinExe 执行器 + 真实外部子进程）：
 *   1. installer 成功：句柄精确等待旧进程退出 → /S 静默安装 1 次 → 启动应用 1 次 → 清理临时包与 job，全程 0 可见命令窗口；
 *   2. installer 失败（安装器返回 42）：绝不启动旧应用，只弹 1 次提示框（非命令窗口），不无限弹窗、不死循环；
 *   3. 旧进程卡死不退出：超时后仅对精确句柄 TerminateProcess 强杀，随后继续安装成功并启动应用 1 次；
 *   4. portable 便携版：旧进程退出后字节级替换目标 exe、清理新包并启动目标应用 1 次，全程 0 命令窗口。
 *
 * 安全约束：所有 mock 文件均放在系统临时目录专用子文件夹；结束时只清理测试自己启动的精确 PID，绝不按名称批量杀进程。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const updater = require(path.join(ROOT, 'src', 'controller', 'updater.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const nowMs = () => Date.now();

async function waitFor(cond, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (cond()) return; } catch (_) {}
    await sleep(150);
  }
  throw new Error('等待超时: ' + label);
}

function compileMocks(workDir) {
  const installerCs = `
using System;
using System.IO;
using System.Threading;
public class MockInstaller {
    public static int Main(string[] args) {
        string ev = Environment.GetEnvironmentVariable("MOCK_EVENTS");
        string joined = string.Join("|", args);
        File.AppendAllText(ev, "INSTALLER|args=" + joined + "|ts=" + DateTimeOffset.Now.ToUnixTimeMilliseconds() + "\\r\\n");
        Thread.Sleep(700);
        File.WriteAllText(Environment.GetEnvironmentVariable("MOCK_INSTALL_DONE"), "done");
        if (Environment.GetEnvironmentVariable("MOCK_INSTALL_FAIL") == "1") return 42;
        return 0;
    }
}`;
  const appCs = `
using System;
using System.IO;
public class MockApp {
    public static void Main() {
        string ev = Environment.GetEnvironmentVariable("MOCK_EVENTS");
        File.AppendAllText(ev, "APP|ts=" + DateTimeOffset.Now.ToUnixTimeMilliseconds() + "\\r\\n");
    }
}`;
  fs.writeFileSync(path.join(workDir, 'mi.cs'), installerCs, 'utf8');
  fs.writeFileSync(path.join(workDir, 'ma.cs'), appCs, 'utf8');
  const installerExe = path.join(workDir, 'MockInstaller.exe');
  const appExe = path.join(workDir, 'MockApp.exe');
  const ps = [
    `$ErrorActionPreference = 'Stop'`,
    `Add-Type -Path '${path.join(workDir, 'mi.cs')}' -OutputAssembly '${installerExe}' -OutputType ConsoleApplication`,
    `Add-Type -Path '${path.join(workDir, 'ma.cs')}' -OutputAssembly '${appExe}' -OutputType ConsoleApplication`
  ].join('\r\n');
  const ps1 = path.join(workDir, 'compile-mocks.ps1');
  fs.writeFileSync(ps1, '\ufeff' + ps, 'utf8');
  execFileSync(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { windowsHide: true, timeout: 60000 });
  return { installerExe, appExe };
}

function startWindowMonitor(workDir) {
  const consoleLog = path.join(workDir, 'console-windows.log');
  const dialogLog = path.join(workDir, 'dialogs.log');
  fs.writeFileSync(consoleLog, '', 'utf8');
  fs.writeFileSync(dialogLog, '', 'utf8');
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
$code = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WinMon {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  public delegate bool EnumProc(IntPtr h, IntPtr p);
}
'@
Add-Type -TypeDefinition $code
$seenCon = New-Object 'System.Collections.Generic.HashSet[string]'
# 基线：先记录实验开始前已存在的可见控制台窗口句柄（之后重复看到不记，只记新出现的）
$cbBase = [WinMon+EnumProc]{ param($h, $p)
  if ([WinMon]::IsWindowVisible($h)) {
    $sb = New-Object System.Text.StringBuilder 256
    [void][WinMon]::GetClassName($h, $sb, 256)
    $c = $sb.ToString()
    if ($c -eq 'ConsoleWindowClass' -or $c -eq 'CASCADIA_HOSTING_WINDOW_CLASS') { [void]$seenCon.Add($h.ToString()) }
  }
  return $true
}
[void][WinMon]::EnumWindows($cbBase, [IntPtr]::Zero)
$seenDlg = New-Object 'System.Collections.Generic.HashSet[string]'
$monitorStart = (Get-Date).AddSeconds(-3)
$deadline = (Get-Date).AddMinutes(3)
while ((Get-Date) -lt $deadline) {
  if (Test-Path -LiteralPath '${path.join(workDir, 'STOP_MONITOR')}') { break }
  $cb = [WinMon+EnumProc]{ param($h, $p)
    if ([WinMon]::IsWindowVisible($h)) {
      $sb = New-Object System.Text.StringBuilder 256
      [void][WinMon]::GetClassName($h, $sb, 256)
      $c = $sb.ToString()
      if ($c -eq 'ConsoleWindowClass' -or $c -eq 'CASCADIA_HOSTING_WINDOW_CLASS') {
        [uint32]$pidOut = 0
        [void][WinMon]::GetWindowThreadProcessId($h, [ref]$pidOut)
        # 只统计监控启动后新启动进程所拥有的控制台窗口（排除桌面既有终端自身的 HWND 重建）
        $isNewProc = $false
        try { $ps = [System.Diagnostics.Process]::GetProcessById([int]$pidOut).StartTime; if ($ps -ge $monitorStart) { $isNewProc = $true } } catch {}
        if ($isNewProc -and -not $seenCon.Contains($h.ToString())) {
          [void]$seenCon.Add($h.ToString())
          $t = New-Object System.Text.StringBuilder 256
          [void][WinMon]::GetWindowText($h, $t, 256)
          $line = "CONSOLE|$h|pid=$pidOut|class=$c|title=" + $t.ToString() + "|ts=" + [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
          [System.IO.File]::AppendAllText('${consoleLog}', $line + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding $false))
        }
      } elseif ($c -eq '#32770') {
        $t = New-Object System.Text.StringBuilder 256
        [void][WinMon]::GetWindowText($h, $t, 256)
        if ($t.ToString() -eq 'E2E_TEST_UPDATE_FAIL') {
          if (-not $seenDlg.Contains($h.ToString())) {
            [void]$seenDlg.Add($h.ToString())
            $line = "DIALOG|$h|" + $t.ToString() + "|ts=" + [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
            [System.IO.File]::AppendAllText('${dialogLog}', $line + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding $false))
          }
          # 异步发送 WM_CLOSE 关闭测试失败提示框（不阻塞，不 SendMessage）
          [void][WinMon]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
        }
      }
    }
    return $true
  }
  [void][WinMon]::EnumWindows($cb, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 60
}
`;
  const ps1 = path.join(workDir, 'win-monitor.ps1');
  fs.writeFileSync(ps1, '\ufeff' + ps, 'utf8');
  const child = spawn(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { windowsHide: true, stdio: 'ignore' });
  return { child, consoleLog, dialogLog };
}

async function runElectronLaunch(workDir, runnerExe, jobPath, extraEnv) {
  const em = path.join(workDir, 'launch-' + path.basename(jobPath) + '.js');
  const script = `
const { app } = require('electron');
const updater = require(${JSON.stringify(path.join(ROOT, 'src', 'controller', 'updater.js'))});
app.whenReady().then(() => {
  updater.spawnUpdateRunner(${JSON.stringify(runnerExe)}, ${JSON.stringify(jobPath)});
  setTimeout(() => { app.exit(0); }, 200);
});
`;
  fs.writeFileSync(em, script, 'utf8');
  const env = Object.assign({}, process.env, extraEnv);
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(ELECTRON_EXE, [em, '--no-sandbox'], { env, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve) => child.on('exit', resolve));
}

function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
    const o = {};
    line.split('|').forEach((part) => { const i = part.indexOf('='); if (i > 0) o[part.slice(0, i)] = part.slice(i + 1); else o.kind = part; });
    o.raw = line;
    o.ts = Number(o.ts || 0);
    return o;
  });
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-e2e-'));
  const results = [];
  const spawnedPids = new Set();
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + JSON.stringify(detail) : ''}`);
  };

  const monitor = startWindowMonitor(workDir);
  await sleep(1500); // 等监控脚本完成基线句柄采集
  const runtimeDir = path.join(workDir, 'runtime-cache');
  const runnerExe = updater.ensureUpdateRunner(runtimeDir);
  const mocks = compileMocks(workDir);

  try {
    // ---------- 场景 1：installer 成功链路 ----------
    {
      const dir = path.join(workDir, '场景1 成功安装');
      fs.mkdirSync(dir, { recursive: true });
      const installerPath = path.join(dir, '模拟安装包 Setup.exe');
      fs.copyFileSync(mocks.installerExe, installerPath);
      const appExePath = path.join(dir, '模拟新应用 App.exe');
      fs.copyFileSync(mocks.appExe, appExePath);
      const evFile = path.join(dir, 'events.log');
      const doneFile = path.join(dir, 'install-done.flag');
      const logPath = path.join(dir, 'update-runner.log');
      const jobPath = path.join(dir, 'job.json.txt');

      let oldExitedAt = 0;
      const oldProc = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], { windowsHide: true });
      oldProc.on('exit', () => { oldExitedAt = nowMs(); });
      spawnedPids.add(oldProc.pid);

      const tStart = nowMs();
      updater.writeUpdateJobFile({ jobPath, mode: 'installer', pid: oldProc.pid, installerPath, appExePath, logPath, cleanupPaths: [installerPath], waitTimeoutMs: 15000 });
      await runElectronLaunch(dir, runnerExe, jobPath, { MOCK_EVENTS: evFile, MOCK_INSTALL_DONE: doneFile, MOCK_INSTALL_FAIL: '0' });
      spawnedPids.delete(oldProc.pid);

      await waitFor(() => readEvents(evFile).some(e => e.kind === 'APP'), 20000, '场景1 APP 启动事件');
      await sleep(1200);
      const evs = readEvents(evFile);
      const installs = evs.filter(e => e.kind === 'INSTALLER');
      const apps = evs.filter(e => e.kind === 'APP');
      const runnerLog = fs.readFileSync(logPath, 'utf8');
      const ok = installs.length === 1 && installs[0].args === '/S' &&
        apps.length === 1 &&
        oldExitedAt > 0 && installs[0].ts >= oldExitedAt - 200 &&
        apps[0].ts >= installs[0].ts &&
        fs.existsSync(doneFile) &&
        !fs.existsSync(installerPath) &&
        !fs.existsSync(jobPath) &&
        runnerLog.includes('old process exited cleanly') &&
        runnerLog.includes('installer exited code=0');
      record('installer 成功：句柄等待旧进程退出后安装 1 次、再启动应用 1 次、临时包与 job 已清理', ok, {
        installs: installs.length, apps: apps.length, oldExitedAt, installTs: installs[0] && installs[0].ts, elapsedMs: nowMs() - tStart,
        argsOk: !!(installs[0] && installs[0].args === '/S'),
        afterOldExit: oldExitedAt > 0 && !!(installs[0] && installs[0].ts >= oldExitedAt - 200),
        appAfterInstall: !!(installs[0] && apps[0] && apps[0].ts >= installs[0].ts),
        doneExists: fs.existsSync(doneFile), installerExists: fs.existsSync(installerPath), jobExists: fs.existsSync(jobPath),
        logCleanExit: runnerLog.includes('old process exited cleanly'), logInstaller0: runnerLog.includes('installer exited code=0'),
        logTail: runnerLog.slice(-400)
      });
      assert.ok(ok, '场景1 断言失败');
    }

    // ---------- 场景 2：installer 失败链路（绝不盲目启动应用，只提示一次） ----------
    {
      const dir = path.join(workDir, '场景2 安装失败');
      fs.mkdirSync(dir, { recursive: true });
      const installerPath = path.join(dir, '会失败的安装包.exe');
      fs.copyFileSync(mocks.installerExe, installerPath);
      const appExePath = path.join(dir, '不应被启动的旧应用.exe');
      fs.copyFileSync(mocks.appExe, appExePath);
      const evFile = path.join(dir, 'events.log');
      const logPath = path.join(dir, 'update-runner.log');
      const jobPath = path.join(dir, 'job.txt');

      updater.writeUpdateJobFile({ jobPath, mode: 'installer', pid: 0, installerPath, appExePath, logPath, cleanupPaths: [installerPath], failTitle: 'E2E_TEST_UPDATE_FAIL' });
      await runElectronLaunch(dir, runnerExe, jobPath, { MOCK_EVENTS: evFile, MOCK_INSTALL_DONE: path.join(dir, 'done.flag'), MOCK_INSTALL_FAIL: '1' });

      await waitFor(() => fs.readFileSync(logPath, 'utf8').includes('install failed; app will NOT be started blindly'), 15000, '场景2 安装失败日志');
      // 给失败对话框弹出、被监控脚本关闭以及 runner 退出的时间
      await sleep(2500);
      const evs = readEvents(evFile);
      const installs = evs.filter(e => e.kind === 'INSTALLER');
      const apps = evs.filter(e => e.kind === 'APP');
      const dialogs = fs.existsSync(monitor.dialogLog) ? fs.readFileSync(monitor.dialogLog, 'utf8').split(/\r?\n/).filter(Boolean) : [];
      const ok = installs.length === 1 && apps.length === 0 && dialogs.length === 1 && fs.existsSync(installerPath) && !fs.existsSync(jobPath);
      record('installer 失败（退出码 42）：不启动应用、保留安装包、只弹 1 次非命令行提示框后正常结束', ok, { installs: installs.length, apps: apps.length, dialogs: dialogs.length });
      assert.ok(ok, '场景2 断言失败: ' + JSON.stringify({ apps: apps.length, dialogs: dialogs.length }));
    }

    // ---------- 场景 3：旧进程卡死超时，精确句柄强杀后继续 ----------
    {
      const dir = path.join(workDir, '场景3 卡死强杀');
      fs.mkdirSync(dir, { recursive: true });
      const installerPath = path.join(dir, '安装包.exe');
      fs.copyFileSync(mocks.installerExe, installerPath);
      const appExePath = path.join(dir, '应用.exe');
      fs.copyFileSync(mocks.appExe, appExePath);
      const evFile = path.join(dir, 'events.log');
      const logPath = path.join(dir, 'update-runner.log');
      const jobPath = path.join(dir, 'job.txt');

      const oldProc = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { windowsHide: true });
      spawnedPids.add(oldProc.pid);
      let oldExitCode = null;
      oldProc.on('exit', (c) => { oldExitCode = c; });

      updater.writeUpdateJobFile({ jobPath, mode: 'installer', pid: oldProc.pid, installerPath, appExePath, logPath, waitTimeoutMs: 2000 });
      await runElectronLaunch(dir, runnerExe, jobPath, { MOCK_EVENTS: evFile, MOCK_INSTALL_DONE: path.join(dir, 'done.flag'), MOCK_INSTALL_FAIL: '0' });
      spawnedPids.delete(oldProc.pid);

      await waitFor(() => readEvents(evFile).some(e => e.kind === 'APP'), 20000, '场景3 APP 启动');
      await sleep(500);
      const runnerLog = fs.readFileSync(logPath, 'utf8');
      const evs = readEvents(evFile);
      const ok = runnerLog.includes('terminating exact handle') && oldExitCode !== null && evs.filter(e => e.kind === 'INSTALLER').length === 1 && evs.filter(e => e.kind === 'APP').length === 1;
      record('旧进程卡死超时不无限等：仅对精确句柄超时强杀后继续安装并重启一次', ok, { oldExitCode, installs: evs.filter(e => e.kind === 'INSTALLER').length, apps: evs.filter(e => e.kind === 'APP').length });
      assert.ok(ok, '场景3 断言失败');
    }

    // ---------- 场景 4：portable 便携版替换并启动 ----------
    {
      const dir = path.join(workDir, '场景4 便携版替换');
      fs.mkdirSync(dir, { recursive: true });
      const targetExePath = path.join(dir, '我的便携版浏览器.exe');
      fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), targetExePath); // 旧占位二进制
      const newExePath = path.join(dir, '下载的新便携版.exe');
      fs.copyFileSync(mocks.appExe, newExePath);
      const expectedSha = sha256(mocks.appExe);
      const evFile = path.join(dir, 'events.log');
      const logPath = path.join(dir, 'update-runner.log');
      const jobPath = path.join(dir, 'job.txt');

      const oldProc = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 1200)'], { windowsHide: true });
      spawnedPids.add(oldProc.pid);

      updater.writeUpdateJobFile({ jobPath, mode: 'portable', pid: oldProc.pid, newExePath, targetExePath, appExePath: targetExePath, logPath, cleanupPaths: [newExePath] });
      await runElectronLaunch(dir, runnerExe, jobPath, { MOCK_EVENTS: evFile, MOCK_INSTALL_DONE: path.join(dir, 'unused.flag') });
      spawnedPids.delete(oldProc.pid);

      await waitFor(() => readEvents(evFile).some(e => e.kind === 'APP'), 20000, '场景4 APP 启动');
      await sleep(500);
      const apps = readEvents(evFile).filter(e => e.kind === 'APP');
      const ok = sha256(targetExePath) === expectedSha && apps.length === 1 && !fs.existsSync(newExePath) && !fs.existsSync(jobPath);
      record('portable 便携版：精确等待旧进程退出后字节级替换目标 exe 并启动新版本 1 次', ok, { replacedMatch: sha256(targetExePath) === expectedSha, apps: apps.length });
      assert.ok(ok, '场景4 断言失败');
    }

    // ---------- 全程可见控制台窗口检查 ----------
    await sleep(800);
    const consoleWindows = fs.readFileSync(monitor.consoleLog, 'utf8').split(/\r?\n/).filter(Boolean);
    record('全部 4 个更新重启场景期间：新出现的可见命令行/终端窗口数量为 0', consoleWindows.length === 0, { visibleConsoleWindows: consoleWindows });
    assert.strictEqual(consoleWindows.length, 0, '发现可见命令窗口弹窗: ' + consoleWindows.join(' ; '));

    fs.writeFileSync(path.join(ROOT, '.tmp', 'update-runner-e2e-report.json'), JSON.stringify({ ok: true, runnerExe, results, workDir }, null, 2), 'utf8');
    console.log(`\nALL ${results.length}/${results.length} UPDATE RUNNER E2E CHECKS PASSED`);
  } finally {
    try { fs.writeFileSync(path.join(workDir, 'STOP_MONITOR'), '1', 'utf8'); } catch (_) {}
    try { monitor.child.kill(); } catch (_) {}
    for (const pid of spawnedPids) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
    // 清理测试临时目录（仅测试自己创建的目录）
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
