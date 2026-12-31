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

test('CDP autoAttach：非 page/chrome:// session 放行后 detach，disconnect 清理连接（v3 增加 Worker/OOPIF 注入）', () => {
  const src = read('src/controller/cdp-client.js');
  assert.ok(src.includes("(sess.type !== 'page' && !isIframe) || isChromeUrl"), '非 page/iframe 或 chrome:// 目标走旁路分支');
  assert.ok(src.includes("const isWorker = sess.type === 'worker' || sess.type === 'shared_worker'"), 'Worker 目标走专用注入分支');
  assert.ok(src.includes("const isIframe = sess.type === 'iframe'"), '跨域 iframe(OOPIF) 独立注入');
  assert.ok(src.includes("'Target.setAutoAttach'"), '页面级 autoAttach 接管 Worker/OOPIF 子目标');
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
  const ensureIdx = cs.indexOf('EnsureIcon(h, hBig, hSmall, iconStamp)', loopIdx);
  const showIdx = cs.indexOf('ShowWindow(h, 1)', loopIdx);
  const helperIdx = cs.indexOf('static void EnsureIcon(');
  assert.ok(loopIdx > 0 && ensureIdx > loopIdx && showIdx > ensureIdx && helperIdx > 0, '循环内先确保 WM_SETICON（含图标戳校验）再 ShowWindow 显示窗口');
  assert.ok(cs.includes('SendMessage(h, WM_SETICON'), 'EnsureIcon 内发送 WM_SETICON');
  assert.ok(cs.includes('WaitForSingleObject(pi.hProcess'), '启动器等待 Chrome 主进程退出才退出，使 Node exit 事件同步');

  const launcherSrc = read('src/controller/chrome-launcher.js');
  const preRegIdx = launcherSrc.indexOf('this.iconManager.addTarget(dataRoot, opts.iconPath)');
  const launchHiddenIdx = launcherSrc.indexOf('this.iconManager.launchHidden(this.chromePath, args, { keepHidden: !!opts.keepHidden, embedParent');
  assert.ok(preRegIdx > 0 && launchHiddenIdx > preRegIdx, '图标看护目标须在 Chrome 拉起前预注册');
  assert.ok(launcherSrc.includes('launchHidden') && launcherSrc.includes('回退直接启动'), '启动器不可用时具备直接启动回退');
});

test('检测页面板：快捷导航保留两个指定入口，连通性测试板块去海外命名并新增常用参考站点', () => {
  const html = read('src/ui/fp-panel.html');
  assert.ok(html.includes('<h2 id="t-sites">连通性测试 '), '板块标题为「连通性测试」');
  assert.ok(!html.includes('<h2 id="t-sites">海外站点连通性'), '板块标题不再带「海外」');
  assert.ok(html.includes("key: 'qn-gyapi'") && html.includes('https://api.gyapi.xyz'), '保留快捷导航第一个指定入口');
  assert.ok(html.includes("key: 'qn-vpn2'") && html.includes('xn--9kqz23b19z.com'), '保留快捷导航第二个指定入口');
  for (const s of ['百度', 'Bing', 'Cloudflare', 'Microsoft', '亚马逊', 'TikTok', '1688国际站', 'Facebook']) {
    assert.ok(html.includes("name: '" + s + "'"), '连通性测试包含站点 ' + s);
  }
  for (const removed of ['通用网站', 'Wikipedia', 'Netflix', 'Instagram']) {
    assert.ok(!html.includes("name: '" + removed + "'"), '连通性测试已移除站点 ' + removed);
  }
  assert.ok(html.includes("key: 'baidu'") && html.includes('https://www.baidu.com') && html.includes('siteState.baidu'), '原通用网站改为百度并作为基础参考站点');
  assert.ok(html.includes("name: '亚马逊'") && html.includes('https://www.amazon.com') && html.includes("name: 'TikTok'") && html.includes('https://www.tiktok.com') && html.includes("name: '1688国际站'") && html.includes('https://www.alibaba.com'), '新增亚马逊 / TikTok / 1688国际站');
  const order = ['Google', 'YouTube', 'Facebook', '亚马逊', 'TikTok', '百度', 'ChatGPT', 'X (Twitter)', 'Microsoft', 'Bing', 'GitHub', 'Cloudflare', '1688国际站', 'DeepSeek'];
  let last = -1;
  for (const nm of order) {
    const idx = html.indexOf("name: '" + nm + "'");
    assert.ok(idx > last, '连通性测试站点按使用热度排序，顺序异常：' + nm);
    last = idx;
  }
});

test('任务栏图标协调：隐藏启动器/PS watcher/常驻 guard 均按图标戳与句柄有效性设置图标，不再跨进程争抢', () => {
  const { buildHiddenLauncherCSharp } = require('../../src/shared/hidden-launch-cs.js');
  const { buildEnvIconGuardCSharp } = require('../../src/shared/env-icon-guard-cs.js');
  const { buildWatcherScript } = require('../../src/controller/chrome-icon.js');
  const h = buildHiddenLauncherCSharp();
  const g = buildEnvIconGuardCSharp();
  const w = buildWatcherScript();
  for (const [name, src] of [['hidden-launcher', h], ['env-icon-guard', g], ['watcher', w]]) {
    assert.ok(src.includes('MirageIconStamp') && src.includes('GetPropW') && src.includes('SetPropW'), name + ' 使用窗口图标戳属性');
    assert.ok(src.includes('GetIconInfo') && src.includes('IsValidIcon'), name + ' 校验 HICON 有效性，持有者退出后可自动恢复');
  }
  const main = read('src/controller/main.js');
  assert.ok(main.includes("app.setAppUserModelId('com.mirage.browserenv')"), '应用 AUMID 与 package.json appId 对齐');
  assert.ok(main.includes('function loadAppIcon()') && main.includes('nativeImage.createFromPath'), '主窗口/托盘使用 NativeImage 加载应用图标');
  const nsh = read('resources/installer.nsh');
  assert.ok(nsh.includes('WinShell::SetLnkAUMI "$DESKTOP\\指纹环境浏览器.lnk" "${APP_ID}"') && nsh.includes('WinShell::SetLnkAUMI "$SMPROGRAMS\\指纹环境浏览器.lnk" "${APP_ID}"'), '安装快捷方式写入 AUMID 保持任务栏图标关联');
});

test('检测页面板布局：快捷导航上移与代理链路/出口 IP 同行，纯净性评分位于原网络可用性位置，移除重复的网络可用性板块', () => {
  const html = read('src/ui/fp-panel.html');
  const iLink = html.indexOf('id="t-link"');
  const iIp = html.indexOf('id="t-ip"');
  const iQn = html.indexOf('id="t-qn"');
  const iSites = html.indexOf('id="t-sites"');
  const iPurity = html.indexOf('id="t-purity"');
  const iSys = html.indexOf('id="t-sys"');
  assert.ok(iLink > 0 && iLink < iIp && iIp < iQn && iQn < iSites && iSites < iPurity && iPurity < iSys,
    '卡片顺序：代理链路 → 出口 IP → 快捷导航 → 连通性测试 → IP 纯净性评分 → 系统配置');
  assert.ok(!html.includes('id="t-net"') && !html.includes('id="net-card"') && !html.includes('runNetCheck') && !html.includes('NET_TARGETS'),
    '网络可用性板块与脚本已整块移除（与连通性测试重复）');
  assert.ok(html.includes('class="card half" aria-labelledby="t-sys"') && html.includes('class="card half" aria-labelledby="t-fp"'),
    '末行系统配置与浏览器指纹为半宽卡，铺满整行');
  assert.ok(html.includes('.card.half { grid-column: span 3; }') && html.includes('grid-template-columns: repeat(6, minmax(0, 1fr));'),
    '网格改为 6 列：常规卡占 2 列（一行 3 张）、半宽卡占 3 列');
});

test('本地免登录默认身份：书签栏默认展开、抑制登录推广且保留用户手动登录能力与既有配置', () => {
  const { ensureChromeProfileDefaults, computeBookmarkChecksum, computeEnvAumid } = require('../../src/controller/chrome-profile-prefs.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-prefs-unit-'));
  try {
    const defaultDir = path.join(tmp, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(path.join(defaultDir, 'Preferences'), JSON.stringify({
      session: { restore_on_startup: 4 },
      signin: { BookmarkSignInPromoShownCount: 3 }
    }), 'utf8');

    const r1 = ensureChromeProfileDefaults(tmp);
    assert.strictEqual(r1.preferencesUpdated, true);
    const prefs = JSON.parse(fs.readFileSync(path.join(defaultDir, 'Preferences'), 'utf8'));
    assert.strictEqual(prefs.bookmark_bar.show_on_all_tabs, true, '默认展开书签栏');
    assert.ok(prefs.signin.BookmarkSignInPromoShownCount >= 100, '提高收藏登录推广展示计数');
    assert.strictEqual(prefs.session.restore_on_startup, 4, '保留用户已有 Preferences 字段');
    assert.notStrictEqual(prefs.signin.allowed, false, '不得禁止用户后续手动登录账号');

    const bmPath = path.join(defaultDir, 'Bookmarks');
    const bm = JSON.parse(fs.readFileSync(bmPath, 'utf8'));
    assert.strictEqual(bm.version, 1);
    assert.ok(bm.roots.bookmark_bar && bm.roots.other && bm.roots.synced, '三根目录结构完整');
    assert.strictEqual(bm.checksum, computeBookmarkChecksum(bm.roots), 'MD5 校验和与书签内容一致');
    assert.ok(BigInt(bm.roots.bookmark_bar.date_modified) > BigInt(bm.roots.other.date_modified), '空书签模型让星标默认落入书签栏');

    // 用户收藏后再次启动：不覆盖已有书签、不破坏用户目录
    bm.roots.bookmark_bar.children.push({ id: '9', guid: require('crypto').randomUUID(), name: 'Mine', type: 'url', url: 'https://example.com/' });
    bm.roots.bookmark_bar.date_modified = String(BigInt(bm.roots.bookmark_bar.date_modified) + 1000n);
    bm.checksum = computeBookmarkChecksum(bm.roots);
    fs.writeFileSync(bmPath, JSON.stringify(bm), 'utf8');
    ensureChromeProfileDefaults(tmp);
    const bm2 = JSON.parse(fs.readFileSync(bmPath, 'utf8'));
    assert.strictEqual(bm2.roots.bookmark_bar.children.length, 1, '已有收藏不被覆盖');

    const a1 = computeEnvAumid(tmp);
    assert.ok(/^MirageBrowser\.Env\.[0-9a-f]{16}$/.test(a1));
    assert.strictEqual(computeEnvAumid(tmp + path.sep), a1, '尾部分隔符不影响 AUMID');
    assert.notStrictEqual(computeEnvAumid(tmp + '-other'), a1, '不同环境 AUMID 隔离');

    const launcherSrc = read('src/controller/chrome-launcher.js');
    assert.ok(launcherSrc.includes("'--profile-directory=Default'") && launcherSrc.includes("'--disable-signin-promo-on-avatar-pill-for-testing'"), '默认 Default 本地资料且关闭头像登录推广');
    assert.ok(!launcherSrc.includes("'--guest'") && !launcherSrc.includes("'--incognito',\n      '--guest'"), '默认不加 --guest（Guest 模式无书签星标）');
    assert.ok(launcherSrc.indexOf('this._killStaleProfileChrome(dataRoot, profile.id)') < launcherSrc.indexOf('ensureChromeProfileDefaults(dataRoot)'), '先清理残留进程再写 Preferences 防覆盖竞争');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

test('任务栏图标跨身份/窗口保持：watcher 与隐藏启动器同时守护显式 AUMID、RelaunchIconResource 与 WM_SETICON，支持 WM_CLOSE 优雅退出', () => {
  const { buildHiddenLauncherCSharp } = require('../../src/shared/hidden-launch-cs.js');
  const ws = buildWatcherScript();
  assert.ok(/^[\x00-\x7F]*$/.test(ws), 'watcher 仍保持纯 ASCII');
  assert.ok(ws.includes('SHGetPropertyStoreForWindow') && ws.includes('EnsureAumid'), 'watcher 使用窗口 PropertyStore 守护 AUMID');
  assert.ok(ws.includes('SetStr(s, 3, iconPath + ",0")') && ws.includes('SetStr(s, 5, aumid)'), '先写 RelaunchIconResource(pid=3) 再写 AUMID(pid=5)');
  assert.ok(ws.includes('0x00040000L'), 'watcher 只匹配带 WS_THICKFRAME 的主窗口，避免给气泡窗口设任务栏身份');

  const cs = buildHiddenLauncherCSharp();
  assert.ok(/^[\x00-\x7F]*$/.test(cs), 'C# 源码纯 ASCII');
  assert.ok(cs.includes('EnsureTaskbarIdentity(h, iconPath, aumid)') && cs.includes('SetStr(s, 3, iconPath + ",0")'), '隐藏启动器在显示前写入 AUMID 与图标资源');
  assert.ok(cs.includes('--close-pids') && cs.includes('PostMessage(h, WM_CLOSE'), '支持 WM_CLOSE 优雅关闭落盘书签');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-aumid-state-'));
  try {
    const m = new ChromeIconManager({ dataDir: tmp });
    const udd = path.join(tmp, 'chrome-profiles', 'p1');
    m.targets.set(udd, path.join(tmp, 'icon.ico'));
    m._writeState();
    const parsed = JSON.parse(fs.readFileSync(m.statePath, 'utf8'));
    assert.ok(parsed.targets[0].aumid && parsed.targets[0].aumid.startsWith('MirageBrowser.Env.'), '状态文件下发每个环境的 AUMID');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});
