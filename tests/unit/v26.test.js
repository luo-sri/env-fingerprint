'use strict';
/**
 * tests/unit/v26.test.js — v2.6 关键需求回归（纯静态/纯函数，不依赖 GUI）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('订阅节点解析：45 个行内节点全部识别且去重', () => {
  const { parseProxyNames } = require('../../src/controller/proxy-core.js');
  const lines = ['proxies:'];
  for (let i = 1; i <= 45; i++) lines.push(`  - { name: 'US-Node-${String(i).padStart(2, '0')}', type: ss, server: 1.2.3.4, port: ${1000 + i}, cipher: aes-128-gcm, password: p }`);
  lines.push('proxy-groups:', 'rules:');
  const names = parseProxyNames(lines.join('\n'));
  assert.strictEqual(names.length, 45);
  assert.strictEqual(names[0], 'US-Node-01');
  assert.strictEqual(names[44], 'US-Node-45');
});

test('favicon：解析站点首页声明的官方图标（link rel=icon），过滤 data: 并优先 svg/png', () => {
  const { extractDeclaredIcons } = require('../../src/controller/favicon-cache.js');
  const html = `<!doctype html><html><head>
    <link rel="icon" href="data:image/png;base64,AAAA">
    <link href="/static/logo.svg" rel="icon" type="image/svg+xml">
    <link rel="apple-touch-icon" href="https://www.youtube.com/s/desktop/abc.png">
    <link rel="stylesheet" href="/style.css">
  </head></html>`;
  const icons = extractDeclaredIcons(html, 'youtube.com');
  assert.ok(icons.some(u => u === 'https://youtube.com/static/logo.svg'));
  assert.ok(icons.some(u => u.includes('youtube.com/s/desktop/abc.png')));
  assert.ok(!icons.some(u => /^data:/.test(u)));
  assert.ok(!icons.some(u => /style\.css/.test(u)));
  assert.ok(icons[0].endsWith('.svg'), 'SVG 图标应排在最前');
});

test('安装/卸载 NSIS 安全与数据选项：不去提权、不默认删数据、支持用户选择、升级清理旧快捷方式', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.build.nsis.allowElevation, false);
  assert.strictEqual(pkg.build.nsis.perMachine, false);
  assert.strictEqual(pkg.build.nsis.deleteAppDataOnUninstall, false);
  assert.strictEqual(pkg.build.win.requestedExecutionLevel, 'asInvoker');
  const nsh = read('resources/installer.nsh');
  assert.match(nsh, /customUnWelcomePage/);
  assert.match(nsh, /KEEPUSERDATA/);
  assert.match(nsh, /DELETEUSERDATA/);
  assert.match(nsh, /浏览器环境指纹插件/);
  assert.match(nsh, /customInit/);
  assert.match(nsh, /MirageBackupDir/);
  assert.match(nsh, /\$APPDATA\\指纹环境浏览器/);
});

test('应用内更新安装脚本保持静默安装且不带删除用户数据参数', () => {
  const updater = require('../../src/controller/updater.js');
  assert.doesNotMatch(String(updater.buildInstallerScript.toString()), /delete-app-data/i);
});

test('新环境默认语言跟随界面语言（settings.uiLanguage），而不是固定中文', () => {
  const { ProfileManager } = require('../../src/controller/profile-manager.js');
  const { Store } = require('../../src/controller/store.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-v26-pm-'));
  try {
    new Store(tmp).write('settings', { uiLanguage: 'en-US' });
    const pm = new ProfileManager(tmp, { info() {}, warn() {}, error() {}, action() {} }, '130.0.0.0');
    const p = pm.create({ name: '默认语言测试', options: {} });
    assert.strictEqual(p.fingerprint.languages[0], 'en-US');
    const p2 = pm.create({ name: '显式语言测试', options: { language: 'ja' } });
    assert.strictEqual(p2.fingerprint.languages[0], 'ja');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

test('界面 i18n 字典：英文/繁体覆盖主界面关键文案，且三态主题图标 CSS 存在', () => {
  const i18n = read('src/ui/i18n.js');
  assert.match(i18n, /'指纹环境浏览器': 'Fingerprint Env Browser'/);
  assert.match(i18n, /'界面语言': 'Interface language'/);
  assert.match(i18n, /'zh-TW'/);
  assert.match(i18n, /'ru'/);
  const css = read('src/ui/index.css');
  assert.match(css, /body\[data-theme="light"\] #btn-theme \.ic-sun/);
  assert.match(css, /body\[data-theme="dark"\] #btn-theme \.ic-moon/);
  assert.match(css, /body\[data-theme="auto"\] #btn-theme \.ic-monitor/);
  const html = read('src/ui/index.html');
  assert.match(html, /id="btn-detail-launch"/);
  assert.doesNotMatch(html, /id="btn-detail-nodes"/);
  assert.doesNotMatch(html, /id="btn-switch-proxy"/);
  assert.match(html, /data-tab="support"/);
  assert.match(html, /2831392974/);
  assert.match(html, /id="btn-repair-runtime"/);
  assert.match(html, /id="btn-uninstall-app"/);
  assert.match(html, /id="close-ask-modal"/);
  assert.match(html, /id="btn-pool-clean"/);
  assert.match(html, /id="btn-subscribe-hint-close"/);
});

test('环境浏览器回归原生 Google Chrome：主进程使用 ChromeLauncher 且不引用自绘壳', () => {
  const main = read('src/controller/main.js');
  assert.match(main, /new ChromeLauncher\(logger, dataDir/);
  assert.ok(!main.includes("require('./env-browser-launcher')"), '主进程不再引入 EnvBrowserLauncher');
  assert.ok(!main.includes('--env-browser') && !main.includes('IS_ENV_BROWSER'), '主进程不再处理 --env-browser 自绘壳分支');
  assert.ok(main.includes("ipcMain.handle('chrome:check'") && main.includes('builtin: false'), 'chrome:check 返回真实 Chrome 语义');
  assert.ok(main.includes("https://www.google.com/chrome/"), 'chrome:openDownload 打开 Chrome 官方下载页');
});

test('内核 buildConfig：订阅 proxy-groups 为 4 空格/0 空格缩进时仍生成合法 YAML（v2.6 内核启动失败根因）', () => {
  const { ProxyCore, parseProxyNames, yamlSafe } = require('../../src/controller/proxy-core.js');
  const yaml4 = [
    'mixed-port: 7890', 'allow-lan: true', 'proxies:',
    "    - { name: '剩余流量：99 GB', type: ss, server: 1.2.3.4, port: 1, cipher: aes-128-gcm, password: x }",
    "    - { name: '日本 01', type: ss, server: 1.2.3.4, port: 2, cipher: aes-128-gcm, password: x }",
    "    - { name: '01', type: ss, server: 1.2.3.4, port: 3, cipher: aes-128-gcm, password: x }",
    'proxy-groups:',
    "    - { name: '主选择', type: select, proxies: ['日本 01', '01'] }",
    "      # 组内注释",
    'rules:', "    - 'MATCH,主选择'"
  ].join('\n');
  const core = new ProxyCore({ info() {}, warn() {}, error() {} }, '/tmp/mirage-v26-cfg');
  const out = core.buildConfig(yaml4, 17897, 19090, [{ key: 'abc', port: 41555 }]);
  const pl = out.split(/\r?\n/);
  const gi = pl.findIndex(l => l === 'proxy-groups:');
  const ri = pl.findIndex(l => /^rules\s*:/.test(l));
  assert.ok(gi > 0 && ri > gi, 'proxy-groups 与 rules 块均存在');
  const itemIndents = pl.slice(gi + 1, ri).filter(l => l.trim().startsWith('-')).map(l => l.length - l.trimStart().length);
  assert.ok(itemIndents.length === 2 && itemIndents.every(v => v === 2), '所有 proxy-groups 项统一为 2 空格缩进: ' + JSON.stringify(itemIndents));
  const out0 = core.buildConfig(['proxies:', '- { name: N1, type: ss, server: 1.2.3.4, port: 2, cipher: aes-128-gcm, password: x }', 'proxy-groups:', '- { name: G, type: select, proxies: [N1] }', 'rules:', '- MATCH,G'].join('\n'), 17898, 19091, [{ key: 'k2', port: 41556 }]);
  assert.ok(out0.includes("proxies: ['N1']"), '节点引用使用安全单引号');
  assert.deepStrictEqual(parseProxyNames(yaml4), ['日本 01', '01'], '伪节点被过滤');
  assert.strictEqual(yamlSafe('01'), "'01'");
});

test('出口取证 IPv4 解析拒绝非法八位组', () => {
  const { pickIp } = require('../../src/controller/egress.js');
  assert.strictEqual(pickIp('1.2.3.999'), '');
  assert.strictEqual(pickIp('当前 IP：203.0.113.9 来自...'), '203.0.113.9');
});

test('内核停止接口不对渲染层暴露（防误触关闭）', () => {
  const preload = read('src/controller/preload.js');
  const main = read('src/controller/main.js');
  assert.ok(!preload.includes('proxypool:coreStop'), 'preload 白名单无 coreStop');
  assert.ok(!/ipcMain\.handle\('proxypool:coreStop'/.test(main), '主进程不注册 coreStop IPC');
  assert.match(main, /urlMasked: masked/);
});

test('原生 Chrome 指纹走 CDP autoAttach 在文档脚本前注入且保持 session 不断开', () => {
  const cdp = read('src/controller/cdp-client.js');
  assert.ok(cdp.includes("Target.setAutoAttach") && cdp.includes('waitForDebuggerOnStart: true') && cdp.includes('flatten: true'), '开启 flatten autoAttach 与启动前暂停');
  assert.ok(cdp.includes('Page.addScriptToEvaluateOnNewDocument') && cdp.includes('Network.setUserAgentOverride'), 'session 上注册新文档脚本与 UA 覆盖');
  assert.ok(cdp.includes('Runtime.runIfWaitingForDebugger'), '注入完成后放行 debugger');
  assert.ok(cdp.includes('payload.sessionId = sessionId'), '通过顶层 sessionId 复用 browser WS 发送会话命令');
  assert.ok(cdp.includes("state.proxyAuth") && cdp.includes('if (!current.username) return null;'), '代理无 username 时绝不开启 Fetch 认证拦截');
  assert.ok(!/args\.push\(['"]--load-extension/.test(cdp), 'CDP 客户端不拼接命令行加载扩展参数');
});

test('订阅导入 coreStartError 在条件块外声明（避免导入成功却报 ReferenceError）', () => {
  const main = read('src/controller/main.js');
  const decl = main.indexOf("let coreStartError = '';");
  const useBlock = main.indexOf('if (encrypted.length > 0 || /proxies');
  assert.ok(decl > 0 && decl < useBlock, 'coreStartError 在 encrypted 条件块之前声明');
  assert.ok(main.includes('fs.mkdirSync(proxyCore.workDir, { recursive: true });'), '写 subscription.yaml 前先创建 workDir');
});

test('CDP UA 覆盖参数具备完整默认值且 acceptLanguage 不带 q 权重，且不阻断脚本注册', () => {
  const cdp = read('src/controller/cdp-client.js');
  assert.ok(cdp.includes("architecture: fp.uaArchitecture || 'x86'"), 'architecture 必填兜底');
  assert.ok(cdp.includes("mobile: !!fp.uaMobile"), 'mobile 布尔兜底');
  assert.ok(!/acceptLanguage:\s*fp\.acceptLanguage/.test(cdp), '不向 setUserAgentOverride 传带 ;q= 的 acceptLanguage');
});

test('新环境默认语言未设置 uiLanguage 时回退 zh-CN（不再随机到 zh-HK 等语言池）', () => {
  const pm = read('src/controller/profile-manager.js');
  assert.ok(pm.includes("|| 'zh-CN';") && pm.includes('optionsInput.language = ui;'), 'profile-manager 默认语言回退 zh-CN');
});

test('NSIS 免 UAC 提权且禁用卸载默认删数据配置', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.build.nsis.perMachine, false);
  assert.strictEqual(pkg.build.nsis.allowElevation, false);
  assert.strictEqual(pkg.build.nsis.packElevateHelper, false);
  assert.strictEqual(pkg.build.nsis.deleteAppDataOnUninstall, false);
  assert.strictEqual(pkg.build.nsis.include, 'resources/installer.nsh');
  assert.strictEqual(pkg.build.win.requestedExecutionLevel, 'asInvoker');
});

test('NSIS 卸载仅在明确选择删除数据时 RMDir 本应用目录，支持 KEEP/DELETE 参数', () => {
  const nsh = read('resources/installer.nsh');
  const blockStart = nsh.indexOf('!macro customUnInstall');
  const blockEnd = nsh.indexOf('!macroend', blockStart);
  const block = nsh.slice(blockStart, blockEnd);
  assert.ok(blockStart > 0, '包含 customUnInstall 宏');
  const guard = block.indexOf('${If} $MirageDeleteData == "1"');
  assert.ok(guard >= 0 && guard < block.indexOf('RMDir'), '所有 RMDir 均在 $MirageDeleteData == "1" 守卫之内');
  assert.ok(!block.slice(0, guard).includes('RMDir'), '守卫之前没有任何目录删除');
  assert.ok(nsh.includes('"/DELETEUSERDATA"') && nsh.includes('"/KEEPUSERDATA"'), '支持静默 KEEP/DELETE 参数');
  assert.ok(nsh.includes('un.MirageDataPage') && nsh.includes('${NSD_CreateRadioButton}'), '卸载欢迎页提供保留/删除单选');
});

test('NSIS 安装清理旧品牌快捷方式并在升级/重装前后备份恢复个人配置', () => {
  const nsh = read('resources/installer.nsh');
  assert.ok(nsh.includes('浏览器环境指纹插件*.lnk'), '清理旧品牌桌面/开始菜单快捷方式');
  assert.ok(nsh.includes('subscription.yaml') && nsh.includes('*.json*'), '备份/恢复 JSON 配置与订阅文件');
  assert.ok(nsh.indexOf('!macro customInit') < nsh.indexOf('!macro customInstall'), 'customInit 先于 customInstall 执行备份');
});
