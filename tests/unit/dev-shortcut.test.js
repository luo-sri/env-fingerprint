'use strict';
/**
 * dev-shortcut 单测：
 *  - 未打包运行（桌面脚本以 electron.exe 启动）时任务栏按「窗口 AUMID → 同 AUMID 开始菜单快捷方式图标」解析，
 *    需要写入带 AppUserModelID + 应用图标 + 开发入口的目标快捷方式；
 *  - 真实编译并运行 helper，校验写入的 .lnk 含 AUMID（UTF-16LE 属性块）/ 图标路径 / electron 目标，并能被跳过判定识别；
 *  - 主进程仅在未打包时调用，打包版（安装版/便携版）由安装器负责快捷方式。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');

test('dev-shortcut：主进程仅在未打包运行时补齐快捷方式（打包版由安装器写快捷方式）', () => {
  const main = read('src/controller/main.js');
  assert.ok(main.includes("const devShortcut = require('./dev-shortcut');"), '主进程引入 dev-shortcut');
  assert.ok(main.includes('if (!app.isPackaged) devShortcut.ensureDevShortcut(logger, getDataDir(), { isPackaged: false });') && main.includes('async function initBackground()'), '仅在未打包运行时调用，且放在后台初始化中不阻塞首帧');
  const ds = read('src/controller/dev-shortcut.js');
  assert.ok(ds.includes("const APP_AUMID = 'com.mirage.browserenv'"), 'AUMID 与 electron-builder appId / 主进程 setAppUserModelId 一致');
  assert.ok(ds.includes("'指纹环境浏览器.lnk'") && ds.includes("'Start Menu', 'Programs'"), '写入开始菜单同 AUMID 快捷方式');
  assert.ok(ds.includes('node_modules') && ds.includes("'electron', 'dist', 'electron.exe'") && ds.includes("'app-icon.ico'"), '目标指向开发 electron.exe，图标使用应用图标');
  assert.ok(ds.includes('lnkHasText') && ds.includes('shortcutLooksCurrent'), '字节级判定 AUMID（UTF-16LE 奇偶偏移）与目标/图标，已一致则跳过重写');
  const cs = require('../../src/shared/shortcut-cs.js').buildShortcutCSharp();
  assert.ok(/^[\x00-\x7F]*$/.test(cs), 'C# 源码纯 ASCII');
  assert.ok(cs.includes('9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3') && cs.includes('key.pid = 5'), '写入 PKEY_AppUserModel_ID');
  assert.ok(cs.includes('IShellLinkW') && cs.includes('SetIconLocation') && cs.includes('IPersistFile'), '通过 ShellLink + IPersistFile 写入快捷方式');
});

test('dev-shortcut：真实编译 helper 写入 .lnk（含 AUMID/图标/目标）且一致性判定生效', () => {
  const ds = require('../../src/controller/dev-shortcut');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-devlnk-u-'));
  try {
    const logger = { warn() {}, info() {} };
    const exe = ds.ensureHelperTool(logger, tmp);
    assert.ok(fs.existsSync(exe), 'helper 编译产出 exe');
    const lnk = path.join(tmp, 'app.lnk');
    const target = path.join(__dirname, '..', '..', 'node_modules', 'electron', 'dist', 'electron.exe');
    const icon = path.join(__dirname, '..', '..', 'app-icon.ico');
    const out = execFileSync(exe, [lnk, target, '.', path.join(__dirname, '..', '..'), icon, '指纹环境浏览器', ds.APP_AUMID], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    assert.match(out, /OK/, 'helper 正常返回 OK');
    const buf = fs.readFileSync(lnk);
    assert.ok(ds.lnkHasText(buf, 'com.mirage.browserenv'), '.lnk 写入 AUMID');
    assert.ok(ds.lnkHasText(buf, path.join('node_modules', 'electron', 'dist', 'electron.exe')), '.lnk 目标为开发 electron.exe');
    assert.ok(ds.lnkHasText(buf, icon), '.lnk 图标为应用图标');
    assert.strictEqual(ds.shortcutLooksCurrent(lnk, target, icon), true, '已写入的快捷方式判定为最新（不重复重写）');
    const other = path.join(tmp, 'other.lnk');
    assert.strictEqual(ds.shortcutLooksCurrent(other, target, icon), false, '不存在/不含 AUMID 时判定需重写');
    // 缺参数时 helper 明确报错（非 0 退出码 + USAGE_FAIL），不静默
    let badOut = '';
    try { badOut = execFileSync(exe, ['only-one-arg'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }); } catch (e) { badOut = String(e.stdout || ''); assert.notStrictEqual(e.status, 0, '缺参数以非 0 退出'); }
    assert.match(badOut, /USAGE_FAIL/);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});
