/**
 * dev-shortcut.js — 开发模式（未打包）应用身份与任务栏图标修复
 *
 * 背景：开发模式通过 electron.exe 运行，exe 资源图标是 Electron 默认图标；Windows 任务栏按钮图标
 * 按「窗口 AppUserModelID → 开始菜单同 AUMID 快捷方式图标」解析，缺少同 AUMID 快捷方式时
 * 任务栏回退为 Electron 默认黑色图标。这里在未打包运行时写入/刷新一条带 AUMID 与应用图标的
 * 开始菜单快捷方式（与安装版行为一致）；已打包（安装版/便携版）由安装器负责，不在此处理。
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildShortcutCSharp } = require('../shared/shortcut-cs');

const APP_AUMID = 'com.mirage.browserenv';
const SHORTCUT_NAME = '指纹环境浏览器.lnk';

function appRoot() {
  return path.resolve(__dirname, '..', '..');
}

function startMenuShortcutPath(appDataDir) {
  const base = appDataDir || path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  return path.join(base, SHORTCUT_NAME);
}

function ensureHelperTool(logger, dataDir) {
  const runtimeDir = path.join(dataDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const csPath = path.join(runtimeDir, 'mirage-shortcut.cs');
  const exePath = path.join(runtimeDir, 'mirage-shortcut.exe');
  const stampPath = path.join(runtimeDir, 'mirage-shortcut.sha256');
  const compileScript = path.join(runtimeDir, 'compile-mirage-shortcut.ps1');
  const csSrc = buildShortcutCSharp();
  const hash = crypto.createHash('sha256').update(csSrc, 'utf8').digest('hex');
  fs.writeFileSync(csPath, csSrc, 'ascii');
  let stamp = '';
  try { stamp = fs.readFileSync(stampPath, 'utf8').trim(); } catch (e) {}
  if (stamp === hash && fs.existsSync(exePath) && fs.statSync(exePath).size > 0) return exePath;

  const ps = [
    'param([string]$CsPath, [string]$OutExe)',
    "$ErrorActionPreference = 'Stop'",
    '$dir = Split-Path $OutExe',
    "$tmpExe = Join-Path $dir ('mirage-shortcut-build-' + $PID + '.exe')",
    'if (Test-Path $tmpExe) { Remove-Item $tmpExe -Force }',
    'Add-Type -Path $CsPath -OutputAssembly $tmpExe -OutputType ConsoleApplication -ReferencedAssemblies System, System.Core, mscorlib',
    'try { Move-Item $tmpExe $OutExe -Force -ErrorAction Stop } catch { if (-not (Test-Path $OutExe)) { throw } }'
  ].join('\r\n');
  fs.writeFileSync(compileScript, ps, 'ascii');

  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', compileScript, '-CsPath', csPath, '-OutExe', exePath
  ], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  if (!fs.existsSync(exePath) || fs.statSync(exePath).size === 0) {
    throw new Error('快捷方式工具编译失败: ' + String(r.stderr || r.stdout || (r.error && r.error.message) || 'unknown').slice(0, 200));
  }
  try { fs.writeFileSync(stampPath, hash, 'ascii'); } catch (e) {}
  return exePath;
}

/** 字节级查找：AUMID 以 UTF-16LE 写入属性块（可能位于奇数字节偏移，不能按字符解码比对），路径多为 ANSI/UTF-16 */
function lnkHasText(buf, text) {
  return buf.indexOf(Buffer.from(text, 'utf16le')) >= 0 || buf.indexOf(Buffer.from(text, 'latin1')) >= 0;
}

/** 扫描 .lnk 是否已包含同 AUMID / 目标（ASCII 段即可：中文目录按系统 ANSI 编码存储）/ 图标，用于跳过无谓重写 */
function shortcutLooksCurrent(lnkPath, target, iconPath) {
  try {
    const buf = fs.readFileSync(lnkPath);
    const relTarget = path.join('node_modules', 'electron', 'dist', 'electron.exe');
    return lnkHasText(buf, APP_AUMID) && lnkHasText(buf, relTarget) && lnkHasText(buf, iconPath);
  } catch (e) { return false; }
}

/**
 * 未打包运行时保证存在「同 AUMID + 应用图标」的开始菜单快捷方式。
 * 异步、失败静默，不阻塞启动。
 */
function ensureDevShortcut(logger, dataDir, opts) {
  const o = opts || {};
  try {
    if (typeof o.isPackaged === 'boolean' && o.isPackaged) return null;
    const root = o.appRoot || appRoot();
    const target = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
    const iconPath = path.join(root, 'app-icon.ico');
    if (!fs.existsSync(target) || !fs.existsSync(iconPath)) return null;
    const lnkPath = startMenuShortcutPath(o.startMenuDir);
    if (shortcutLooksCurrent(lnkPath, target, iconPath)) return null;
    const exe = ensureHelperTool(logger, dataDir || path.join(root, '.dev-runtime'));
    const child = spawn(exe, [lnkPath, target, '.', root, iconPath, '指纹环境浏览器', APP_AUMID], {
      windowsHide: true, stdio: 'ignore', detached: false
    });
    child.on('error', (e) => { if (logger && logger.warn) logger.warn('开发模式快捷方式写入失败', { err: String(e) }); });
    try { child.unref(); } catch (e) {}
    return child;
  } catch (e) {
    if (logger && logger.warn) logger.warn('开发模式快捷方式写入异常（忽略）', { err: String(e && e.message || e) });
    return null;
  }
}

module.exports = { APP_AUMID, SHORTCUT_NAME, startMenuShortcutPath, lnkHasText, shortcutLooksCurrent, ensureHelperTool, ensureDevShortcut };
