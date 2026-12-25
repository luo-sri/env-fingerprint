'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  buildUpdateJobContent,
  writeUpdateJobFile,
  ensureUpdateRunner,
  spawnUpdateRunner
} = require('../../src/controller/updater.js');
const { buildUpdateRunnerCSharp } = require('../../src/shared/update-runner-cs.js');

const IS_WIN = process.platform === 'win32';
const tmpDirs = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
test.after(() => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
});

test('buildUpdateJobContent / writeUpdateJobFile: installer 模式字段、中文与含 = 路径、CRLF 与 UTF-8 无 BOM', () => {
  const tmp = makeTmp('upd-job-');
  const jobPath = path.join(tmp, '任务 目录', 'job.txt');
  const out = writeUpdateJobFile({
    jobPath,
    mode: 'installer',
    pid: 12345,
    installerPath: 'C:\\测试 目录\\安装包 (2.8.1) = Setup.exe',
    appExePath: 'C:\\Program Files\\指纹环境浏览器\\指纹环境浏览器.exe',
    logPath: 'C:\\测试 目录\\update.log',
    cleanupPaths: ['C:\\测试 目录\\安装包 (2.8.1) = Setup.exe']
  });
  assert.strictEqual(out, path.resolve(jobPath));
  const buf = fs.readFileSync(out);
  assert.notStrictEqual(buf[0], 0xEF, 'job 文件不带 BOM');
  const text = buf.toString('utf8');
  assert.ok(!/[^\r]\n/.test(text), '统一 CRLF');
  assert.ok(text.includes('mode=installer\r\n'));
  assert.ok(text.includes('pid=12345\r\n'));
  assert.ok(text.includes('installerPath=C:\\测试 目录\\安装包 (2.8.1) = Setup.exe\r\n'));
  assert.ok(text.includes('appExePath=C:\\Program Files\\指纹环境浏览器\\指纹环境浏览器.exe\r\n'));
  assert.ok(text.includes('cleanupFile0=C:\\测试 目录\\安装包 (2.8.1) = Setup.exe\r\n'));

  // 模拟 C# 解析语义：按第一个 '=' 切分，含 '=' 的路径值完整保留
  const kv = {};
  for (const line of text.split('\r\n')) {
    if (!line) continue;
    const i = line.indexOf('=');
    kv[line.slice(0, i)] = line.slice(i + 1);
  }
  assert.strictEqual(kv.installerPath, 'C:\\测试 目录\\安装包 (2.8.1) = Setup.exe');
});

test('buildUpdateJobContent: portable 模式与参数校验（非法 mode、缺字段、负数 pid、换行注入一律拒绝）', () => {
  const p = buildUpdateJobContent({ mode: 'portable', pid: 99, newExePath: 'D:\\tmp\\new.exe', targetExePath: 'D:\\app\\app.exe' });
  assert.ok(p.includes('mode=portable\r\n'));
  assert.ok(p.includes('newExePath=D:\\tmp\\new.exe\r\n'));
  assert.ok(p.includes('targetExePath=D:\\app\\app.exe\r\n'));
  assert.ok(p.includes('appExePath=D:\\app\\app.exe\r\n'));

  assert.throws(() => buildUpdateJobContent({ mode: 'zip', appExePath: 'a' }), TypeError);
  assert.throws(() => buildUpdateJobContent({ mode: 'installer', appExePath: 'a' }), TypeError);
  assert.throws(() => buildUpdateJobContent({ mode: 'portable', newExePath: 'a' }), TypeError);
  assert.throws(() => buildUpdateJobContent({ mode: 'portable', pid: -1, newExePath: 'a', targetExePath: 'b' }), TypeError);
  assert.throws(() => buildUpdateJobContent({ mode: 'portable', pid: 1.5, newExePath: 'a', targetExePath: 'b' }), TypeError);
  assert.throws(() => buildUpdateJobContent({ mode: 'installer', installerPath: 'C:\\evil\r\nmode=portable', appExePath: 'b' }), TypeError);
  assert.throws(() => buildUpdateJobContent({ mode: 'installer', installerPath: 'a', appExePath: 'b', waitTimeoutMs: -1 }), TypeError);
});

test('spawnUpdateRunner: 直接以 GUI 执行器为入口启动，detached 独立存活 + windowsHide + unref，不经过 cmd.exe', () => {
  let captured = null;
  let unrefCount = 0;
  const fakeChild = { pid: 888, unref() { unrefCount++; } };
  const spawnImpl = (file, args, opts) => { captured = { file, args, opts }; return fakeChild; };
  const child = spawnUpdateRunner('C:\\rt\\mirage-update-runner.exe', 'C:\\tmp\\job 1.txt', { spawnImpl });
  assert.strictEqual(child, fakeChild);
  assert.strictEqual(captured.file, 'C:\\rt\\mirage-update-runner.exe');
  assert.deepStrictEqual(captured.args, ['C:\\tmp\\job 1.txt']);
  assert.strictEqual(captured.opts.detached, true);
  assert.strictEqual(captured.opts.stdio, 'ignore');
  assert.strictEqual(captured.opts.windowsHide, true);
  assert.strictEqual(unrefCount, 1);
  assert.throws(() => spawnUpdateRunner('', 'job'), TypeError);
  assert.throws(() => spawnUpdateRunner('exe', ''), TypeError);
});

test('ensureUpdateRunner: 真实编译为 GUI 子系统 (PE Subsystem=2) WinExe 并按哈希缓存（Windows）', {
  skip: !IS_WIN && '仅 Windows 可编译 .NET Framework'
}, () => {
  const dir = path.join(makeTmp('upd-rt-'), 'runtime 缓存');
  const exe = ensureUpdateRunner(dir);
  assert.ok(fs.existsSync(exe) && fs.statSync(exe).size > 0);

  // PE 头校验：e_lfanew + 24 为 OptionalHeader 起点，Subsystem 偏移 +68 (0x44)；2 = WINDOWS_GUI, 3 = WINDOWS_CUI
  const buf = fs.readFileSync(exe);
  const peOffset = buf.readUInt32LE(0x3C);
  assert.strictEqual(buf.toString('ascii', peOffset, peOffset + 4), 'PE\0\0');
  const subsystem = buf.readUInt16LE(peOffset + 24 + 68);
  assert.strictEqual(subsystem, 2, '更新执行器必须是 GUI 子系统（2）而非控制台子系统（3），从根上杜绝黑框');

  const stat1 = fs.statSync(exe).mtimeMs;
  const exe2 = ensureUpdateRunner(dir);
  assert.strictEqual(exe2, exe);
  assert.strictEqual(fs.statSync(exe).mtimeMs, stat1, '源码哈希未变时不重复编译覆盖');
  const cs = buildUpdateRunnerCSharp();
  // 仅检查可打印 ASCII（允许 CRLF 控制符，其他字符码均 < 128）
  assert.ok(/^[\x00-\x7F]*$/.test(cs), 'C# 源码必须纯 ASCII，避免 PowerShell Add-Type 按 ANSI 读取时乱码');
  assert.ok(cs.includes('WaitForSingleObject(h') && cs.includes('OpenProcess('));
});

test('main.js 接线：app:restartUpdate 不再生成或执行 .cmd，改用 WinExe 执行器且带并发互斥', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'controller', 'main.js'), 'utf8');
  const start = mainSrc.indexOf("ipcMain.handle('app:restartUpdate'");
  assert.ok(start > 0);
  const end = mainSrc.indexOf("ipcMain.handle('window:minimize'", start);
  const block = mainSrc.slice(start, end);
  assert.ok(!block.includes('buildInstallerScript'), '主流程不得再调用 buildInstallerScript');
  assert.ok(!block.includes('spawnInstallerScript'), '主流程不得再调用 spawnInstallerScript');
  assert.ok(!block.includes('.cmd'), '主流程不得再生成 .cmd 批处理');
  assert.ok(!block.includes('tasklist'), '主流程不得再依赖 tasklist 循环');
  assert.ok(block.includes('ensureUpdateRunner'));
  assert.ok(block.includes('writeUpdateJobFile'));
  assert.ok(block.includes('spawnUpdateRunner'));
  assert.ok(block.includes('updateState.restarting'), '必须有防重复触发互斥标志');
  assert.ok(block.includes('cleanupBeforeQuit()'), '重启退出前必须先清理环境浏览器与内核');
});
