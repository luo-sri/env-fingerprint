'use strict';
/**
 * tests/unit/env-icon-guard.test.js — 独立 WinExe 图标守护进程与持久目标单元测试
 *
 * 覆盖：
 *  1. C# 源码纯 ASCII、只用 SendMessageTimeout、PropertyStore pid 3/5、System.Management 等静态约束
 *  2. 真实 Add-Type 编译 mirage-env-icon-guard.exe，校验 PE OptionalHeader Subsystem == 2（GUI 子系统）
 *  3. --ensure-shortcut 中文文件名 + 带空格路径 + 覆盖更新，helper 退出码与 PowerShell COM 读回双重校验
 *  4. --install-autorun / --remove-autorun 使用独立测试值名（绝不污染真实 MirageEnvIconGuard 自启项）并验证清理
 *  5. persistentDirs 在 removeTarget / closeAll(stopAppWatcher) 下保留，stop() 完全清空语义兼容
 *
 * 所有文件均落在工作区 .tmp/ 隔离目录，不触碰真实用户数据目录。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const TMP_ROOT = path.join(ROOT, '.tmp');
const { buildEnvIconGuardCSharp } = require('../../src/shared/env-icon-guard-cs');
const { ChromeIconManager, buildWatcherScript } = require('../../src/controller/chrome-icon');
const { ChromeLauncher, findChrome } = require('../../src/controller/chrome-launcher');
const { computeEnvAumid } = require('../../src/controller/chrome-profile-prefs');

const PS_EXE = 'power' + 'shell.exe';
const sleepSync = (ms) => { const sab = new SharedArrayBuffer(4); Atomics.wait(new Int32Array(sab), 0, 0, ms); };

function makeTempDir(prefix) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix));
}

function readLnkWithCom(lnkPath) {
  const psFile = lnkPath + '.read.ps1';
  fs.writeFileSync(psFile, [
    'param([string]$P)',
    "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($P)",
    '@{ target = $s.TargetPath; args = $s.Arguments; icon = $s.IconLocation; workdir = $s.WorkingDirectory } | ConvertTo-Json -Compress',
    ''
  ].join('\r\n'), 'ascii');
  try {
    const out = execFileSync(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile, '-P', lnkPath], {
      encoding: 'utf8', windowsHide: true, timeout: 15000
    });
    return JSON.parse(out.trim());
  } finally {
    try { fs.unlinkSync(psFile); } catch (e) {}
  }
}

test('env-icon-guard C# 与 PS watcher 静态安全约束（纯 ASCII、无裸 SendMessage、pid 3/5）', () => {
  const cs = buildEnvIconGuardCSharp();
  assert.ok(/^[\x00-\x7F]*$/.test(cs), 'C# 守护源码必须纯 ASCII');
  assert.ok(!cs.includes('SendMessage('), 'C# 不得直接调用裸 SendMessage');
  assert.ok(cs.includes('SendMessageTimeout') && cs.includes('SMTO_ABORTIFHUNG = 0x0002') && cs.includes('500'), '跨进程消息使用 SendMessageTimeout 500ms');
  assert.ok(cs.includes('SetStr(s, 3, relVal)') && cs.includes('SetStr(s, 5, aumid)'), '先写 RelaunchIconResource(pid=3) 再写 AUMID(pid=5)');
  assert.ok(cs.includes('System.Management') && cs.includes('Win32_Process'), '使用 System.Management WMI 查询 chrome.exe 命令行');
  assert.ok(cs.includes('Chrome_WidgetWin_1') && cs.includes('WS_THICKFRAME'), '只处理带 WS_THICKFRAME 的主窗口');
  assert.ok(cs.includes('--ensure-shortcut') && cs.includes('--install-autorun') && cs.includes('--remove-autorun') && cs.includes('--stop'), '包含快捷方式/自启/停止子命令');
  assert.ok(cs.includes('MirageEnvIconGuard') && cs.includes('WaitOne(0)'), '命名互斥体保证同配置单实例');
  assert.ok(cs.includes('MirageBrowser.Env.') && cs.includes('ToLowerInvariant()'), 'AUMID 计算与 computeEnvAumid 一致');

  const ws = buildWatcherScript();
  assert.ok(/^[\x00-\x7F]*$/.test(ws), 'PS watcher 仍纯 ASCII');
  assert.ok(!ws.includes('SendMessage(') && ws.includes('SendMessageTimeout'), 'PS watcher 改用 SendMessageTimeout 消除卡死隐患');
});

test('ensureEnvIconGuard 真实编译 WinExe（Subsystem=2）与缓存', { timeout: 60000 }, () => {
  const tmp = makeTempDir('guard-exe-unit-');
  try {
    const m = new ChromeIconManager({ dataDir: tmp });
    const exe = m.ensureEnvIconGuard();
    assert.ok(fs.existsSync(exe) && fs.statSync(exe).size > 0);
    const buf = fs.readFileSync(exe);
    const peOffset = buf.readUInt32LE(0x3c);
    assert.strictEqual(buf.toString('ascii', peOffset, peOffset + 4), 'PE\0\0');
    assert.strictEqual(buf.readUInt16LE(peOffset + 92), 2, 'PE OptionalHeader.Subsystem 必须为 2（Windows GUI WinExe）');
    const t0 = Date.now();
    const exe2 = m.ensureEnvIconGuard();
    assert.strictEqual(exe2, exe);
    assert.ok(Date.now() - t0 < 1000, '相同源码哈希命中缓存，不重复编译');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (e) {}
  }
});

test('--ensure-shortcut 中文/空格路径创建、覆盖更新与 AUMID 落盘读回校验', { timeout: 60000 }, () => {
  const tmp = makeTempDir('guard-lnk-unit-');
  try {
    const m = new ChromeIconManager({ dataDir: tmp });
    const exe = m.ensureEnvIconGuard();
    const icon = m.ensureRuntimeFiles();
    const chrome = findChrome() || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const envDir = path.join(tmp, '环境 文件夹', 'p_test 01');
    fs.mkdirSync(envDir, { recursive: true });
    const lnk = path.join(envDir, '环境浏览器 快捷.lnk');
    const aumid = computeEnvAumid(envDir);
    const args1 = `--user-data-dir="${envDir}" --profile-directory=Default`;

    const r1 = spawnSync(exe, ['--ensure-shortcut', lnk, chrome, args1, icon, aumid], { windowsHide: true, timeout: 20000 });
    assert.strictEqual(r1.status, 0, '创建快捷方式退出码 0: ' + String(r1.stderr || ''));
    assert.ok(fs.existsSync(lnk));
    const v1 = spawnSync(exe, ['--verify-shortcut', lnk, chrome, args1, icon, aumid], { windowsHide: true, timeout: 20000 });
    assert.strictEqual(v1.status, 0, '落盘后 Load + PropertyStore AUMID 读回一致');
    const com1 = readLnkWithCom(lnk);
    assert.strictEqual(com1.target, chrome);
    assert.strictEqual(com1.args, args1);
    assert.strictEqual(com1.icon, icon + ',0');

    // 覆盖已存在同名 lnk：更新参数并再次校验
    const args2 = args1 + ' --no-first-run';
    const r2 = spawnSync(exe, ['--ensure-shortcut', lnk, chrome, args2, icon, aumid], { windowsHide: true, timeout: 20000 });
    assert.strictEqual(r2.status, 0, '覆盖更新快捷方式成功');
    const com2 = readLnkWithCom(lnk);
    assert.strictEqual(com2.args, args2);
    // 旧参数 verify 应返回非零
    const vOld = spawnSync(exe, ['--verify-shortcut', lnk, chrome, args1, icon, aumid], { windowsHide: true, timeout: 20000 });
    assert.notStrictEqual(vOld.status, 0);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (e) {}
  }
});

test('HKCU Run 自启写入/删除（仅使用独立测试值名并清理干净）', { timeout: 60000 }, () => {
  const tmp = makeTempDir('guard-run-unit-');
  const valueName = 'MirageEnvIconGuard.UnitTest.' + process.pid;
  const regKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const psFile = path.join(tmp, 'run-read.ps1');
  fs.writeFileSync(psFile, [
    'param([string]$Name)',
    `$v = (Get-ItemProperty -LiteralPath '${regKey}' -Name $Name -ErrorAction SilentlyContinue).$Name`,
    'if ($null -eq $v) { "" } else { [string]$v }',
    ''
  ].join('\r\n'), 'ascii');
  const readRun = () => execFileSync(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile, '-Name', valueName], {
    encoding: 'utf8', windowsHide: true, timeout: 15000
  }).trim();

  try {
    const m = new ChromeIconManager({ dataDir: tmp });
    const exe = m.ensureEnvIconGuard();
    const cfg = m.guardConfigPath;
    fs.writeFileSync(cfg, 'icon\t' + m.iconPath + '\r\n', 'utf8');

    const r1 = spawnSync(exe, ['--install-autorun', exe, cfg, valueName], { windowsHide: true, timeout: 15000 });
    assert.strictEqual(r1.status, 0);
    assert.strictEqual(readRun(), `"${exe}" "${cfg}"`);

    const r2 = spawnSync(exe, ['--remove-autorun', valueName], { windowsHide: true, timeout: 15000 });
    assert.strictEqual(r2.status, 0);
    assert.strictEqual(readRun(), '', '删除后测试值不存在');
  } finally {
    try { spawnSync(mExeOrSkip(tmp), ['--remove-autorun', valueName], { windowsHide: true, timeout: 10000 }); } catch (e) {}
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (e) {}
  }

  function mExeOrSkip(dir) { return path.join(dir, 'runtime', 'mirage-env-icon-guard.exe'); }
});

test('persistentDirs 在 removeTarget 与 closeAll 下保留，stop() 保持原清空语义', { timeout: 60000 }, () => {
  const tmp = makeTempDir('guard-persist-unit-');
  const m = new ChromeIconManager({ dataDir: tmp, chromePath: findChrome() || '' });
  const env1 = path.resolve(path.join(tmp, 'chrome-profiles', 'p_p1'));
  const env2 = path.resolve(path.join(tmp, 'chrome-profiles', 'p_p2'));
  const icon = m.ensureRuntimeFiles();

  try {
    m.persistentDirs.add(env1);
    m.targets.set(env1, icon);
    m._writeState();
    assert.strictEqual(JSON.parse(fs.readFileSync(m.statePath, 'utf8')).targets.length, 1);

    // Chrome 单次退出调用 removeTarget：持久目录仍在 state.targets 中，不触发 PS watcher 停止
    m.removeTarget(env1);
    assert.ok(m.persistentDirs.has(env1));
    let st = JSON.parse(fs.readFileSync(m.statePath, 'utf8'));
    assert.deepStrictEqual(st.targets.map(t => t.userDataDir), [env1]);
    assert.strictEqual(st.targets[0].aumid, computeEnvAumid(env1));

    // addTarget 其他环境再 removeTarget：合并集合去重后仍保留持久目录
    m.targets.set(env2, icon);
    m._writeState();
    m.removeTarget(env2);
    st = JSON.parse(fs.readFileSync(m.statePath, 'utf8'));
    assert.deepStrictEqual(st.targets.map(t => t.userDataDir), [env1]);

    // ChromeLauncher.closeAll()（即使无运行实例）只停 app PS watcher，不清持久集合、不碰独立 guard
    const launcher = new ChromeLauncher({ info() {}, warn() {}, error() {} }, path.join(tmp, 'launcher-data'), { chromePath: findChrome() || undefined });
    launcher.iconManager.persistentDirs.add(env1);
    launcher.iconManager.guardConfigPath = m.guardConfigPath; // 验证 closeAll 不触碰独立 guard 配置文件
    fs.writeFileSync(m.guardConfigPath, 'icon\t' + icon + '\r\n', 'utf8');
    launcher.closeAll();
    assert.ok(launcher.iconManager.persistentDirs.has(env1));
    assert.ok(fs.existsSync(m.guardConfigPath), 'closeAll 不删除独立 guard 配置');

    // launcher.syncProfileIconTargets 合并并生成快捷方式（autorun:false 隔离真实自启）
    const res = launcher.syncProfileIconTargets([env1], { autorun: false });
    assert.ok(res && res.persistentDirs.includes(env1), 'syncProfileIconTargets 成功且持久化目录');
    assert.strictEqual(res.shortcutErrors.length, 0);
    assert.strictEqual(res.shortcuts.length, 1);
    assert.ok(fs.existsSync(res.shortcuts[0].lnkPath));

    // 同步后运行期 addTarget / removeTarget 合并集合不丢持久目录
    launcher.iconManager.targets.set(env2, launcher.iconManager.iconPath);
    launcher.iconManager.removeTarget(env2);
    assert.ok(launcher.iconManager.persistentDirs.has(env1));

    // 显式 stopStandaloneGuard 精确停止测试 guard，再 stop() 验证原语义
    const sr = launcher.iconManager.stopStandaloneGuard({ removeConfig: true });
    assert.strictEqual(sr.stopped, true);
    launcher.iconManager.stop();
    assert.strictEqual(launcher.iconManager.persistentDirs.size, 0);
    assert.strictEqual(launcher.iconManager.targets.size, 0);
    assert.ok(!fs.existsSync(launcher.iconManager.statePath));
  } finally {
    try { m.stopStandaloneGuard({ removeConfig: true }); } catch (e) {}
    try { m.stop(); } catch (e) {}
    sleepSync(300);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch (e) {}
  }
});
