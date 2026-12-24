'use strict';
/**
 * tests/unit/native-chrome.test.js — 原生 Google Chrome 架构单元测试（不启动 GUI）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const { buildProxyArg } = require('../../src/controller/chrome-launcher.js');
const { buildWatcherScript, buildFocusScript, ChromeIconManager } = require('../../src/controller/chrome-icon.js');

test('原生 Chrome 启动参数：只做必要防护，禁止自绘壳/扩展命令行/无沙箱/无头等退化参数', () => {
  const src = read('src/controller/chrome-launcher.js');
  for (const flag of [
    '--no-first-run', '--disable-first-run', '--no-default-browser-check', '--disable-default-apps',
    '--hide-crash-restore-bubble', '--disable-session-crashed-bubble',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--dns-prefetch-disable', '--disable-quic',
    '--proxy-bypass-list=127.0.0.1;localhost'
  ]) {
    assert.ok(src.includes(flag), '缺少必要启动参数 ' + flag);
  }
  assert.ok(!src.includes("'--load-extension") && !src.includes('--disable-extensions'), '不得禁用或命令行加载扩展');
  assert.ok(!src.includes("'--no-sandbox'") && !src.includes("'--headless'"), '原生 Chrome 不加 no-sandbox/headless');
  assert.ok(src.includes("args.push('--incognito')") && src.indexOf("if (opts.incognito)") < src.indexOf("args.push('--incognito')"), '仅 opts.incognito 时加无痕');
  assert.ok(src.includes("'taskkill.exe'") && src.includes("'/T', '/F'"), '关闭实例杀进程树');
  assert.ok(src.includes('this.instances.get(profile.id) === instance'), '退出回调校验实例身份防误删新实例');
});

test('代理参数防直连：代理模式非 none 且生成不出 proxy-server 时抛错', () => {
  assert.strictEqual(buildProxyArg({ proxy: { mode: 'pool' } }), '');
  assert.strictEqual(buildProxyArg({ proxy: { mode: 'pool', channel: { kind: 'core', port: 41234 } } }), '--proxy-server=http://127.0.0.1:41234');
  assert.strictEqual(
    buildProxyArg({ proxy: { mode: 'manual', channel: { upstream: { scheme: 'http', host: '127.0.0.1', port: 18080 } } } }),
    '--proxy-server=http://127.0.0.1:18080'
  );
  const src = read('src/controller/chrome-launcher.js');
  assert.ok(src.includes("!px.mode || px.mode !== 'none'") && src.includes('拒绝以直连方式启动'), 'launcher 层兜底拒绝无代理参数直连');
});

test('killStale 清理只匹配精确 --user-data-dir 且绝不按进程名批量杀 Chrome', () => {
  const src = read('src/controller/chrome-launcher.js');
  assert.ok(!/taskkill[^\n]*\/IM\s+chrome\.exe/i.test(src), '禁止 taskkill /IM chrome.exe');
  assert.ok(!/Stop-Process[^\n]*-Name\s+chrome/i.test(src), '禁止按进程名批量 Stop-Process');
  assert.ok(src.includes("killStale(profileId)"), '提供 public killStale 供删除环境流程调用');
});

test('ChromeIconManager：生成纯 ASCII 脚本、原子状态文件与 watcher 生命周期', () => {
  const ws = buildWatcherScript();
  const fsSrc = buildFocusScript();
  assert.ok(/^[\x00-\x7F]*$/.test(ws), 'watcher 脚本必须纯 ASCII');
  assert.ok(/^[\x00-\x7F]*$/.test(fsSrc), 'focus 脚本必须纯 ASCII');
  assert.ok(ws.includes('EnumWindows') && ws.includes('WM_SETICON') && ws.includes('WM_GETICON'), 'watcher 用 Win32 枚举窗口并设置/对比图标');
  assert.ok(ws.includes('Chrome_WidgetWin_') && ws.includes('heartbeat') && ws.includes('MatchUserDataDir'), 'watcher 限定窗口类与精确目录匹配及心跳超时');
  assert.ok(ws.includes('delegate(IntPtr hWnd, IntPtr lParam)'), 'EnumWindows 回调在 C# 方法内部创建');
  assert.ok(fsSrc.includes('SetForegroundWindow') && fsSrc.includes('BringWindowToTop'), 'focus 脚本带前台聚焦能力');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-icon-unit-'));
  try {
    const m = new ChromeIconManager({ dataDir: tmp });
    m.targets.set(path.join(tmp, 'chrome-profiles', 'p1'), path.join(tmp, 'icon.ico'));
    m._writeState();
    const parsed = JSON.parse(fs.readFileSync(m.statePath, 'utf8'));
    assert.strictEqual(parsed.targets.length, 1);
    assert.ok(typeof parsed.heartbeat === 'number' && parsed.heartbeat > 0);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

test('ChromeLauncher.setChromePath 校验文件名与存在性', () => {
  const { ChromeLauncher } = require('../../src/controller/chrome-launcher.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-path-unit-'));
  try {
    const l = new ChromeLauncher(null, tmp, { chromePath: 'C:\\nonexistent-chrome-unit-test\\chrome.exe' });
    l.chromePath = null;
    assert.throws(() => l.setChromePath(path.join(tmp, 'other.exe')), /chrome\.exe/);
    assert.throws(() => l.setChromePath(path.join(tmp, 'chrome.exe')), /不存在/);
    const fake = path.join(tmp, 'chrome.exe');
    fs.writeFileSync(fake, 'MZ');
    l.setChromePath(fake);
    assert.strictEqual(l.chromePath, fake);
    assert.strictEqual(l.isAvailable(), true);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

test('CDP autoAttach：非 page/chrome:// session 放行后 detach，disconnect 清理连接', () => {
  const src = read('src/controller/cdp-client.js');
  assert.ok(src.includes("sess.type !== 'page' || isChromeUrl"), '非 page 或 chrome:// 目标走旁路分支');
  assert.ok(src.includes("'Target.detachFromTarget'"), '非内容目标 detach');
  assert.ok(src.includes('c.browserWs.close()') && src.includes('this.connections.delete(profileId)'), 'disconnect 关闭 browserWs 并移除连接');
  assert.ok(src.includes('ensurePanelPage(port, url)'), '提供检测页导航/新开标签辅助方法');
});

test('零任务栏图标闪现：隐藏窗口预置图标后再显示的 C# 启动器源码与调用顺序', () => {
  const { buildHiddenLauncherCSharp } = require('../../src/shared/hidden-launch-cs.js');
  const cs = buildHiddenLauncherCSharp();
  assert.ok(/^[\x00-\x7F]*$/.test(cs), 'C# 启动器源码必须纯 ASCII（避免 PS 5.1 编码问题）');
  assert.ok(cs.includes('STARTF_USESHOWWINDOW') && cs.includes('si.wShowWindow = 0;'), '通过 STARTUPINFO 指定 SW_HIDE 隐藏首窗口');
  assert.ok(cs.includes('WS_THICKFRAME') && cs.includes('"Chrome_WidgetWin_1"'), '只定位可调整大小的主窗口，不误弹辅助窗口');
  const loopIdx = cs.indexOf('var shown = new HashSet<IntPtr>()');
  const setIconIdx = cs.indexOf('SendMessage(h, WM_SETICON', loopIdx);
  const showIdx = cs.indexOf('ShowWindow(h, 1)', loopIdx);
  assert.ok(loopIdx > 0 && setIconIdx > loopIdx && showIdx > setIconIdx, '必须先发送 WM_SETICON 再 ShowWindow 显示窗口');
  assert.ok(cs.includes('WaitForSingleObject(pi.hProcess'), '启动器等待 Chrome 主进程退出才退出，使 Node exit 事件同步');

  const launcherSrc = read('src/controller/chrome-launcher.js');
  const preRegIdx = launcherSrc.indexOf('this.iconManager.addTarget(dataRoot, opts.iconPath)');
  const launchHiddenIdx = launcherSrc.indexOf('this.iconManager.launchHidden(this.chromePath, args)');
  assert.ok(preRegIdx > 0 && launchHiddenIdx > preRegIdx, '图标看护目标须在 Chrome 拉起前预注册');
  assert.ok(launcherSrc.includes('launchHidden') && launcherSrc.includes('回退直接启动'), '启动器不可用时具备直接启动回退');
});

test('检测页面板：快捷导航保留两个指定入口，连通性测试板块去海外命名并新增常用参考站点', () => {
  const html = read('src/ui/fp-panel.html');
  assert.ok(html.includes('<h2 id="t-sites">连通性测试 '), '板块标题为「连通性测试」');
  assert.ok(!html.includes('<h2 id="t-sites">海外站点连通性'), '板块标题不再带「海外」');
  assert.ok(html.includes("key: 'qn-gyapi'") && html.includes('https://api.gyapi.xyz'), '保留快捷导航第一个指定入口');
  assert.ok(html.includes("key: 'qn-vpn2'") && html.includes('xn--9kqz23b19z.com'), '保留快捷导航第二个指定入口');
  for (const s of ['Bing', 'Cloudflare', 'Microsoft']) {
    assert.ok(html.includes("name: '" + s + "'"), '连通性测试新增常用参考站点 ' + s);
  }
});
