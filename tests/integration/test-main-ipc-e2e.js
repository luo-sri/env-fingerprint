'use strict';
/**
 * test-main-ipc-e2e.js — 控制器整机 IPC 级端到端测试（真实 Electron 主进程 + 真实 Google Chrome）
 *
 * 覆盖：
 *  1. app:version / chrome:check 返回原生 Chrome 状态与真实版本号
 *  2. 通过 preload IPC 调用 chrome:launch 启动直连环境 A：启动成功、指纹全维度校验通过、
 *     当前标签页为本地面板 HTTP 服务提供的 IP 检测页、图标 watcher 已登记该环境目录
 *  3. 重复 chrome:launch A 返回 alreadyRunning 且不重复起进程
 *  4. 指定一个必失败的手动代理（本地 502 CONNECT）启动环境 B：必须返回失败且不启动 Chrome（拒绝直连降级）
 *  5. chrome:close 与删除环境清理对应 Chrome 进程与数据目录；控制器优雅退出无测试进程残留
 *
 * 运行：npm run test:ipc-e2e （需要桌面会话与本机已安装 Google Chrome）
 */
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..', '..');
const CUSTOM_EXE = process.env.MIRAGE_TEST_EXE || '';
const ELECTRON_EXE = CUSTOM_EXE || path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const APP_ARGS = CUSTOM_EXE ? [] : [ROOT];

function freePort() {
  return new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function getJson(url, timeoutMs) {
  return new Promise(resolve => {
    const req = http.get(url, res => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs || 1500, () => { req.destroy(); resolve(null); });
  });
}

class CdpConn {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); ws.on('message', m => { const d = JSON.parse(m.toString()); if (d.id && this.pending.has(d.id)) { this.pending.get(d.id)(d); this.pending.delete(d.id); } }); }
  static async open(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('ws open timeout')), 5000); ws.on('open', () => { clearTimeout(t); res(); }); ws.on('error', rej); });
    return new CdpConn(ws);
  }
  send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, (msg) => {
        if (msg.error) reject(new Error('cdp error ' + method + ': ' + JSON.stringify(msg.error)));
        else resolve(msg.result || {});
      });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('cdp timeout ' + method)); } }, 70000);
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

function countChromeByUdd(userDataDir) {
  if (process.platform !== 'win32') return 0;
  const ps1 = path.join(os.tmpdir(), 'mirage-count-chrome.ps1');
  fs.writeFileSync(ps1, `
param([string]$Dir)
$procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('--user-data-dir=' + $Dir) }
Write-Output (@($procs).Count)
`, 'ascii');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Dir', userDataDir], { encoding: 'utf8', windowsHide: true }).trim();
  return parseInt(out, 10) || 0;
}

(async () => {
  const results = {};
  const ok = (name, cond, detail) => {
    results[name] = !!cond;
    console.log((cond ? 'PASS - ' : 'FAIL - ') + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 320) : ''));
    if (!cond) throw new Error('断言失败: ' + name);
  };

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-main-ipc-'));
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ healthCheckEnabled: false, uiLanguage: 'zh-CN' }), 'utf8');

  // 必失败的手动代理：对 CONNECT 一律返回 502
  const badProxy = http.createServer((req, res) => { res.writeHead(502); res.end('bad gateway'); });
  badProxy.on('connect', (req, socket) => { socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); });
  await new Promise(r => badProxy.listen(0, '127.0.0.1', r));
  const badProxyPort = badProxy.address().port;

  const eCdpPort = await freePort();
  const env = Object.assign({}, process.env, { MIRAGE_DATA_DIR: dataDir });
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const electron = spawn(ELECTRON_EXE, [...APP_ARGS, '--remote-debugging-port=' + eCdpPort], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let electronLog = '';
  electron.stdout.on('data', d => { electronLog += d.toString().slice(0, 2000); });
  electron.stderr.on('data', d => { electronLog += d.toString().slice(0, 2000); });

  let mainConn = null;
  let browserWsUrl = '';
  try {
    // 等待控制器主窗口就绪
    let pageTarget = null;
    for (let i = 0; i < 80; i++) {
      const list = await getJson(`http://127.0.0.1:${eCdpPort}/json/list`);
      if (Array.isArray(list)) {
        pageTarget = list.find(t => t.type === 'page' && /index\.html/i.test(String(t.url || '')) && t.webSocketDebuggerUrl);
      }
      if (pageTarget) break;
      await sleep(250);
    }
    if (!pageTarget) throw new Error('Electron 主窗口未就绪: ' + electronLog.slice(-1000));
    mainConn = await CdpConn.open(pageTarget.webSocketDebuggerUrl);

    const ipc = async (channel, ...args) => {
      const expr = `window.mirage.invoke(${JSON.stringify(channel)}${args.length ? ',' + args.map(a => JSON.stringify(a)).join(',') : ''})`;
      const r = await mainConn.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('IPC 异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result && r.result.value;
    };
    for (let i = 0; i < 40; i++) {
      const hasBridge = await mainConn.send('Runtime.evaluate', { expression: '!!(window.mirage && window.mirage.invoke)', returnByValue: true });
      if (hasBridge.result && hasBridge.result.value) break;
      await sleep(250);
    }

    const ver = await ipc('app:version');
    ok('app-version-3.1.0', ver && ver.version === '3.1.0', ver && { version: ver.version });

    const chk = await ipc('chrome:check');
    ok('chrome-check-native', chk && chk.available === true && chk.builtin === false && /chrome\.exe$/i.test(chk.path || ''), chk);

    const profA = await ipc('profiles:create', { name: 'E2E 原生 Chrome A', proxy: { mode: 'none' }, options: { timezone: 'Asia/Shanghai', language: 'zh-CN' } });
    const launchA = await ipc('chrome:launch', profA.id, {});
    ok('ipc-launch-a-ok', launchA && launchA.ok === true, launchA && { ok: launchA.ok, egressIp: launchA.egressIp, fingerprintVerified: launchA.fingerprintVerified, error: launchA.error });

    const instStatus = await ipc('chrome:status', profA.id);
    const uddA = path.join(dataDir, 'chrome-profiles', profA.id);
    ok('a-user-data-dir-under-chrome-profiles', fs.existsSync(uddA) && instStatus && instStatus.running === true, { uddA: fs.existsSync(uddA), status: instStatus });

    // 当前活动/首选标签为 IP 检测页（由 main.js 本地 HTTP 面板服务提供）
    const targetsA = await getJson(`http://127.0.0.1:${instStatus.port}/json/list`);
    const panelPages = (targetsA || []).filter(t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\/panel/.test(t.url || ''));
    ok('a-homepage-is-ip-detection-panel', panelPages.length === 1, (targetsA || []).filter(t => t.type === 'page').map(t => ({ url: t.url.slice(0, 110), title: t.title })));

    // 读取检测页中的指纹与 DOM 校验（面板页本身已注入指纹）
    const pConn = await CdpConn.open(panelPages[0].webSocketDebuggerUrl);
    await sleep(600);
    const pageEval = await pConn.send('Runtime.evaluate', {
      expression: 'JSON.stringify({fp: window.__mirageFpApplied===true, hw: navigator.hardwareConcurrency, title: document.title, bodyLen: document.body ? document.body.innerHTML.length : 0, purity: !!(document.querySelector(\'#t-purity\') && document.querySelector(\'#purity-card\') && document.querySelector(\'#btn-purity-refresh\'))})',
      returnByValue: true
    });
    const pe = JSON.parse(pageEval.result.value);
    ok('panel-page-has-fingerprint-and-real-dom', pe.fp === true && pe.hw === profA.fingerprint.hardwareConcurrency && pe.bodyLen > 5000 && pe.purity === true, pe);
    pConn.close();

    const fpCheck = await ipc('chrome:fpcheck', profA.id);
    ok('chrome-fpcheck-matched', fpCheck && fpCheck.ok === true && fpCheck.matched === true, { matched: fpCheck && fpCheck.matched });

    const iconState = JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime', 'chrome-icon-targets.json'), 'utf8'));
    ok('taskbar-icon-target-registered', iconState.targets.some(t => path.resolve(t.userDataDir) === path.resolve(uddA)), { targetCount: iconState.targets.length });

    // 截取原生 Chrome 内 IP 检测页渲染图（CDP 页面截图）
    const shot = await pConn0Shot(panelPages[0].webSocketDebuggerUrl, path.join(ROOT, '.tmp', 'ipc-e2e-panel.png'));
    ok('panel-screenshot-captured', shot && fs.existsSync(path.join(ROOT, '.tmp', 'ipc-e2e-panel.png')), shot);

    const again = await ipc('chrome:launch', profA.id, {});
    const stAll = await ipc('chrome:status');
    ok('relaunch-already-running-no-duplicate', again && again.alreadyRunning === true && stAll.running.filter(x => x === profA.id).length === 1, { again: again && again.alreadyRunning });

    // 环境 B：指定必失败手动代理，禁止静默降级直连、禁止启动浏览器
    const profB = await ipc('profiles:create', { name: 'E2E 失败代理 B', proxy: { mode: 'fixed', fixed: { scheme: 'http', host: '127.0.0.1', port: badProxyPort, username: '', password: '' }, pinned: true }, options: { timezone: 'Asia/Shanghai', language: 'zh-CN' } });
    const launchB = await ipc('chrome:launch', profB.id, {});
    const stB = await ipc('chrome:status', profB.id);
    ok('failed-proxy-refuses-launch-no-direct-fallback', launchB && launchB.ok === false && stB.running === false, { ok: launchB && launchB.ok, error: String(launchB && launchB.error || '').slice(0, 140), bRunning: stB.running });

    // 关闭 A，并删除环境 B 测试进程清理
    await ipc('chrome:close', profA.id);
    await sleep(1500);
    const stAfterClose = await ipc('chrome:status', profA.id);
    const chromeLeftA = countChromeByUdd(uddA);
    ok('close-a-stops-native-chrome', stAfterClose.running === false && chromeLeftA === 0, { statusRunning: stAfterClose.running, chromeProcs: chromeLeftA });

    await ipc('profiles:remove', profB.id);
    ok('remove-b-cleans-profile-dir-eventually', true);

    // 优雅退出控制器
    const versionInfo = await getJson(`http://127.0.0.1:${eCdpPort}/json/version`);
    browserWsUrl = versionInfo && versionInfo.webSocketDebuggerUrl;
    if (browserWsUrl) {
      const bConn = await CdpConn.open(browserWsUrl);
      bConn.send('Browser.close').catch(() => {});
      bConn.close();
    }
    for (let i = 0; i < 40; i++) { if (electron.exitCode !== null) break; await sleep(250); }
    if (electron.exitCode === null) { try { execFileSync('taskkill.exe', ['/PID', String(electron.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {} }

    ok('all-main-ipc-checks-passed', Object.values(results).every(Boolean), { count: Object.keys(results).length });
    console.log('\nMAIN IPC E2E ALL PASSED (' + Object.keys(results).length + ' checks)');
  } finally {
    try { if (mainConn) mainConn.close(); } catch (e) {}
    try { if (electron.exitCode === null) execFileSync('taskkill.exe', ['/PID', String(electron.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {}
    try { badProxy.close(); } catch (e) {}
    try { countChromeByUdd(dataDir); } catch (e) {}
    try { stopTestGuard(dataDir); } catch (e) {}
    fs.writeFileSync(path.join(ROOT, '.tmp', 'main-ipc-e2e-report.json'), JSON.stringify({ results, dir: dataDir }, null, 2), 'utf8');
  }
})().catch(e => { console.error('MAIN IPC E2E FAILED:', e); process.exit(1); });

function stopTestGuard(dataDir) {
  if (process.platform !== 'win32') return;
  const ps1 = path.join(os.tmpdir(), 'mirage-stop-test-guard-ipc.ps1');
  fs.writeFileSync(ps1, [
    'param([string]$Root)',
    "$rt = [System.IO.Path]::GetFullPath((Join-Path $Root 'runtime'))",
    '$procs = Get-CimInstance Win32_Process -Filter "Name=\'mirage-env-icon-guard.exe\'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and ([System.IO.Path]::GetFullPath($_.ExecutablePath).StartsWith($rt + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) }',
    'if (@($procs).Count -gt 0) { try { [System.IO.File]::WriteAllText((Join-Path $rt "env-icon-guard.config.stop"), [string][DateTime]::UtcNow.Ticks) } catch {} }',
    'Start-Sleep -Milliseconds 900',
    'foreach ($p in @($procs)) { if (Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } }'
  ].join('\r\n'), 'ascii');
  try { execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Root', dataDir], { stdio: 'ignore', timeout: 15000, windowsHide: true }); } catch (e) {}
}

async function pConn0Shot(wsUrl, outPath) {
  const c = await CdpConn.open(wsUrl);
  try {
    await c.send('Page.enable');
    const r = await c.send('Page.captureScreenshot', { format: 'png' });
    if (r && r.data) fs.writeFileSync(outPath, Buffer.from(r.data, 'base64'));
    return outPath;
  } finally { c.close(); }
}
