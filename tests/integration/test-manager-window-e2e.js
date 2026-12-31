'use strict';
/**
 * v3.2 多环境统一管理窗口 E2E（真实 Electron + 真实 Chrome，隔离数据目录）
 *
 * 覆盖：
 *  - 只启动一个环境：始终独立窗口（即使设置为统一窗口），不弹窗、三个窗口按钮正常（带标题栏样式）
 *  - 启动第二个环境：弹窗选择（独立/统一 + 记住选择），取消不启动；选统一后已运行的独立窗口一起并入管理器
 *  - 管理器窗口：左侧环境栏列表 / 搜索过滤 / 点击切换（旧隐藏、新显示）/ 遮罩窗口盖住 Chrome 三个按钮
 *  - 页面状态不刷新：并入/切换/还原后页面 JS 标记仍在
 *  - 侧栏 × 关闭环境：关闭到剩最后一个 → 自动还原为独立顶层窗口并关闭管理器
 *  - 关闭管理器弹窗：原生四选一弹窗出现且文案正确；取消/最小化/仅关闭当前环境/退出全部环境 行为正确
 *  - 二次打开管理器窗口不被禁用（WS_DISABLED 重置）
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const WebSocket = require('ws');
const { ProfileManager } = require('../../src/controller/profile-manager');

const ROOT = path.resolve(__dirname, '..', '..');
const CUSTOM_EXE = process.env.MIRAGE_TEST_EXE || '';
const ELECTRON_EXE = CUSTOM_EXE || path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const APP_ARGS = CUSTOM_EXE ? [] : [ROOT];
const PS = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
const HELP_DIR = path.join(__dirname, 'helpers');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function getJson(port, p) {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:' + port + p, { timeout: 2000 }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } }); });
    req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}
function psRun(script, args) {
  try { return execFileSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HELP_DIR, script)].concat(args || []), { encoding: 'utf8', windowsHide: true, timeout: 30000 }).trim(); }
  catch (e) { return 'PS_ERR ' + String(e.stdout || e.message || '').slice(0, 300); }
}
function inspect(appPid, dataDir) {
  const args = ['-AppPid', String(appPid)];
  if (dataDir) args.push('-DataDir', dataDir);
  return psRun('win-inspect.ps1', args);
}
function parseInspect(text) {
  const appWins = [];
  const envWins = [];
  let mode = '';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('=== APP TOP')) { mode = 'app'; continue; }
    if (line.startsWith('=== CHROME')) { mode = 'env'; continue; }
    const m = /^(?:child:\s*)?(?:chromePid=\d+\s+)?hwnd=(\d+) pid=(\d+) class=(\S+) title='([^']*)' vis=(\d+) iconic=(\d+) parent=(\d+) style=0x([0-9A-Fa-f]+) rect=(-?\d+),(-?\d+),(-?\d+),(-?\d+)/.exec(line);
    if (!m) continue;
    const obj = { hwnd: m[1], pid: m[2], cls: m[3], title: m[4], vis: m[5] === '1', iconic: m[6] === '1', parent: m[7], style: parseInt(m[8], 16), rect: [Number(m[9]), Number(m[10]), Number(m[11]), Number(m[12])], child: line.startsWith('child:') };
    if (mode === 'app') appWins.push(obj); else if (mode === 'env') envWins.push(obj);
  }
  return { appWins, envWins };
}
function dialogList(appPid) { return psRun('dialog-tool.ps1', ['-Action', 'list', '-AppPid', String(appPid)]); }
function dialogAll(appPid) { return psRun('dialog-tool.ps1', ['-Action', 'all', '-AppPid', String(appPid)]); }
function wmClose(hwnd) { return psRun('dialog-tool.ps1', ['-Action', 'close', '-Hwnd', String(hwnd)]); }
function restoreWindow(hwnd) { return psRun('dialog-tool.ps1', ['-Action', 'restore', '-Hwnd', String(hwnd)]); }
function winOp(action, hwnd, dx, dy) {
  const a = ['-Action', action, '-Hwnd', String(hwnd)];
  if (dx != null) a.push('-Dx', String(dx));
  if (dy != null) a.push('-Dy', String(dy));
  return psRun('win-ops.ps1', a);
}
function startFlashSampler(excludeHwnd, durationMs, excludePid) {
  const child = spawn(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HELP_DIR, 'flash-sampler.ps1'), '-ExcludeHwnd', String(excludeHwnd || 0), '-ExcludePid', String(excludePid || 0), '-DurationMs', String(durationMs || 9000)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { err += d.toString(); });
  const ready = (async () => { for (let i = 0; i < 150 && !/READY/.test(out); i++) await sleep(100); return /READY/.test(out); })();
  const finish = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(out.trim());
    const t = setTimeout(() => { try { child.kill(); } catch (e) {} resolve(out.trim()); }, 15000);
    child.on('exit', () => { clearTimeout(t); resolve(out.trim()); });
  });
  return { child, ready, finish, getOut: () => out, getErr: () => err };
}
function hasCaption(style) { return (style & 0x00C00000) === 0x00C00000 && (style & 0x00040000) !== 0; }
function isChild(style) { return (style & 0x40000000) !== 0; }

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); ws.on('message', (m) => { const d = JSON.parse(m.toString()); if (d.id && this.pending.has(d.id)) { this.pending.get(d.id)(d); this.pending.delete(d.id); } }); }
  static async open(url) { const ws = new WebSocket(url); await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('ws open timeout')), 6000); ws.on('open', () => { clearTimeout(t); res(); }); ws.on('error', rej); }); return new Cdp(ws); }
  send(method, params, timeoutMs) { return new Promise((res, rej) => { const id = ++this.id; this.pending.set(id, (d) => d.error ? rej(new Error(method + ' ' + JSON.stringify(d.error))) : res(d.result || {})); this.ws.send(JSON.stringify({ id, method, params: params || {} })); setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('cdp timeout ' + method)); } }, timeoutMs || 20000); }); }
  close() { try { this.ws.close(); } catch (e) {} }
}

(async () => {
  const results = [];
  const ok = (name, cond, detail) => {
    results.push({ name, ok: !!cond });
    console.log((cond ? 'PASS - ' : 'FAIL - ') + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 300) : ''));
    if (!cond) throw new Error('断言失败: ' + name);
  };

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-manager-e2e-'));
  const quiet = { info() {}, warn() {}, error() {}, action() {} };
  const pm = new ProfileManager(dataDir, quiet, '159.0.8154.113');
  const pA = pm.data.profiles[0];
  pm.update(pA.id, { name: '管理-A', group: '组一' });
  const pB = pm.create({ name: '管理-B', group: '组一', options: { language: 'zh-CN', timezone: 'Asia/Shanghai' }, proxy: { mode: 'none' } });
  const pC = pm.create({ name: '管理-C', group: '组二', options: { language: 'zh-CN', timezone: 'Asia/Shanghai' }, proxy: { mode: 'none' } });
  pm._save();
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
    healthCheckEnabled: false, uiLanguage: 'zh-CN', welcomed: true, guided: true, closeAction: 'minimize', multiEnvOpenMode: 'unified'
  }), 'utf8');
  const hookFile = path.join(dataDir, '.test-manager-close');
  const setHook = (v) => { try { if (v == null) fs.unlinkSync(hookFile); else fs.writeFileSync(hookFile, v, 'utf8'); } catch (e) {} };

  const eCdpPort = await freePort();
  const env = Object.assign({}, process.env, { MIRAGE_DATA_DIR: dataDir, MIRAGE_TEST_HOOKS: '1' });
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const electron = spawn(ELECTRON_EXE, [...APP_ARGS, '--remote-debugging-port=' + eCdpPort], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let appLog = '';
  electron.stdout.on('data', (d) => { appLog += d.toString().slice(0, 2000); });
  electron.stderr.on('data', (d) => { appLog += d.toString().slice(0, 2000); });

  let conn = null, mconn = null, chromeConn = null;
  let appPid = electron.pid;
  try {
    let target = null;
    for (let i = 0; i < 120 && !target; i++) {
      const list = await getJson(eCdpPort, '/json/list');
      if (Array.isArray(list)) target = list.find((t) => t.type === 'page' && /index\.html/.test(String(t.url || '')) && t.webSocketDebuggerUrl);
      if (!target) await sleep(200);
    }
    if (!target) throw new Error('Electron 主窗口未就绪: ' + appLog.slice(-600));
    conn = await Cdp.open(target.webSocketDebuggerUrl);
    const evalMain = async (expression, timeoutMs) => {
      const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs || 30000);
      if (r.exceptionDetails) throw new Error('页面执行异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result && r.result.value;
    };
    const waitFor = async (expr, timeoutMs, label) => {
      const deadline = Date.now() + (timeoutMs || 8000);
      while (Date.now() < deadline) { if (await evalMain(expr)) return true; await sleep(120); }
      throw new Error('等待超时: ' + label);
    };
    const state = () => evalMain(`window.mirage.invoke('manager:state')`);
    const waitState = async (pred, timeoutMs, label) => {
      const deadline = Date.now() + (timeoutMs || 10000);
      let s = null;
      while (Date.now() < deadline) { s = await state(); if (pred(s)) return s; await sleep(150); }
      throw new Error('等待状态超时: ' + label + ' last=' + JSON.stringify(s));
    };
    const chromeStatus = (id) => evalMain(`window.mirage.invoke('chrome:status', ${JSON.stringify(id)})`);
    const waitRunning = async (id, timeoutMs) => {
      const deadline = Date.now() + (timeoutMs || 45000);
      while (Date.now() < deadline) {
        const st = await chromeStatus(id);
        if (st && st.running) return st;
        await sleep(250);
      }
      throw new Error('环境启动超时: ' + id);
    };
    const getSetting = async (key) => { const s = await evalMain(`window.mirage.invoke('settings:get')`); return s ? s[key] : undefined; };
    const setModeViaSettingsUI = async (mode) => {
      await evalMain(`(function(){var el=document.querySelector('#set-multi-env-mode'); if(!el) return 'no-el'; el.value=${JSON.stringify(mode)}; el.dispatchEvent(new Event('change',{bubbles:true})); return el.value;})()`);
      await waitFor(`window.mirage.invoke('settings:get').then(function(s){return s.multiEnvOpenMode===${JSON.stringify(mode)};})`, 4000, '设置写入 ' + mode);
    };
    const clickCardLaunch = (id) => evalMain(`(function(){var b=document.querySelector('.pc-btn[data-action="launch"][data-id=${JSON.stringify(id)}]'); if(!b) return 'no-btn'; b.click(); return 'clicked';})()`);
    const managerTarget = async () => {
      const list = await getJson(eCdpPort, '/json/list');
      return (list || []).find((t) => /manager\.html/.test(String(t.url || '')) && t.webSocketDebuggerUrl) || null;
    };
    const connectManager = async () => {
      const mt = await managerTarget();
      if (!mt) return null;
      if (mconn) { try { mconn.close(); } catch (e) {} mconn = null; }
      mconn = await Cdp.open(mt.webSocketDebuggerUrl);
      await mconn.send('Runtime.enable').catch(() => {});
      return mconn;
    };
    const evalMgr = async (expression) => {
      if (!mconn) throw new Error('管理器窗口未连接');
      const r = await mconn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 15000);
      if (r.exceptionDetails) throw new Error('管理器页面异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result && r.result.value;
    };
    const mgrWindow = () => parseInspect(inspect(appPid)).appWins.find((w) => /多环境管理/.test(w.title) && !w.child);
    const envWindows = () => parseInspect(inspect(appPid, dataDir)).envWins;
    const evalEnvPage = async (port, expression) => {
      const list = await getJson(port, '/json/list');
      const pt = (list || []).find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1/.test(String(t.url || ''))) || (list || []).find((t) => t.type === 'page');
      if (!pt) return { error: 'no page target' };
      if (chromeConn) { try { chromeConn.close(); } catch (e) {} }
      chromeConn = await Cdp.open(pt.webSocketDebuggerUrl);
      const r = await chromeConn.send('Runtime.evaluate', { expression, returnByValue: true }, 10000);
      return { value: r.result && r.result.value, url: pt.url };
    };

    await waitFor(`!!(window.mirage && window.mirage.invoke)`, 10000, 'preload 就绪');
    await waitFor(`document.querySelectorAll('.profile-card').length === 3`, 10000, '环境卡片渲染');

    /* ---------- 1. 单个环境启动：始终独立窗口（即使设置为统一窗口） ---------- */
    const s0 = await state();
    ok('初始状态：统一窗口未打开', s0 && s0.open === false && s0.count === 0, s0);
    ok('点击启动管理-A（单环境）', (await clickCardLaunch(pA.id)) === 'clicked');
    await waitRunning(pA.id, 45000);
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 1`, 30000, '主界面运行状态更新');
    await sleep(600);
    const modalAfterA = await evalMain(`document.querySelector('#launch-mode-modal').classList.contains('hidden')`);
    ok('只启动一个环境不弹多环境选择弹窗（即使设置为统一窗口）', modalAfterA === true);
    ok('单环境保持独立窗口（管理器未打开）', (await state()).open === false);
    let winList = envWindows();
    const winA = winList.find((w) => new RegExp(pA.name).test(w.title));
    ok('单环境 Chrome 为独立顶层窗口：带标题栏/三按钮样式、可见、无父窗口', !!winA && winA.parent === '0' && hasCaption(winA.style) && winA.vis === true && !isChild(winA.style), { winA: winA || null, envCount: winList.length, raw: inspect(appPid, dataDir).slice(0, 500) });
    const stA = await chromeStatus(pA.id);
    const portA = stA.port;
    const marker = 'KEEP-' + Date.now();
    const mk = await evalEnvPage(portA, `window.__keepMarker=${JSON.stringify(marker)}; JSON.stringify({ok:true, w:innerWidth, h:innerHeight})`);
    ok('在 A 页面写入状态标记（用于验证合并/切换/还原不刷新页面）', mk.value && /ok/.test(mk.value), mk);

    /* ---------- 2. 设置界面切换为「每次询问」 ---------- */
    await setModeViaSettingsUI('ask');
    ok('设置 → 常规：多环境打开方式可切换为「每次询问」', (await getSetting('multiEnvOpenMode')) === 'ask');

    /* ---------- 3. 启动第二个环境：弹窗 + 取消 + 选择统一窗口并记住 ---------- */
    await waitFor(`!!document.querySelector('.pc-btn[data-action="launch"][data-id=${JSON.stringify(pB.id)}]')`, 4000, 'B 启动按钮就绪');
    await clickCardLaunch(pB.id);
    await waitFor(`!document.querySelector('#launch-mode-modal').classList.contains('hidden')`, 6000, '多环境打开方式弹窗出现');
    const modalInfo = JSON.parse(await evalMain(`JSON.stringify({
      desc: (document.querySelector('#launch-mode-desc')||{}).textContent||'',
      selected: (document.querySelector('#launch-mode-modal .lm-option.selected')||{}).dataset ? document.querySelector('#launch-mode-modal .lm-option.selected').dataset.mode : '',
      remember: document.querySelector('#launch-mode-remember').checked,
      opts: Array.from(document.querySelectorAll('#launch-mode-modal .lm-option')).map(function(x){return x.dataset.mode;})
    })`));
    ok('启动第二个环境弹出多环境打开方式弹窗（两个选项 + 记住勾选）', /已有 1 个环境正在运行/.test(modalInfo.desc) && modalInfo.selected === 'separate' && modalInfo.remember === false && modalInfo.opts.join(',') === 'separate,unified', modalInfo);
    await evalMain(`document.querySelector('#btn-launch-mode-cancel').click()`);
    await sleep(700);
    ok('弹窗点取消：不启动、不进入统一窗口', (await chromeStatus(pB.id)).running === false && (await state()).open === false);

    await clickCardLaunch(pB.id);
    await waitFor(`!document.querySelector('#launch-mode-modal').classList.contains('hidden')`, 5000, '再次弹窗');
    await evalMain(`(function(){ var el=document.querySelector('#launch-mode-modal .lm-option[data-mode="unified"]'); el.click(); document.querySelector('#launch-mode-remember').click(); })()`);
    const selNow = await evalMain(`document.querySelector('#launch-mode-modal .lm-option.selected').dataset.mode + '|' + document.querySelector('#launch-mode-remember').checked`);
    ok('弹窗选择「统一窗口管理」并勾选记住', selNow === 'unified|true', selNow);
    await evalMain(`document.querySelector('#btn-launch-mode-ok').click()`);
    await waitRunning(pB.id, 45000);
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 2`, 30000, '主界面运行状态更新（2 个）');
    const st2 = await waitState((s) => s && s.open === true && s.count === 2 && s.activeId === pB.id, 30000, 'A/B 并入统一窗口');
    ok('选择统一窗口后：已运行的 A 被一起并入，B 加入并成为当前', st2.count === 2 && st2.activeId === pB.id && st2.envs.some((e) => e.id === pA.id && e.name === '管理-A'), st2);
    ok('勾选记住后写入设置：多环境打开方式 = 统一窗口管理', (await getSetting('multiEnvOpenMode')) === 'unified');
    await sleep(900);
    const mgr1 = mgrWindow();
    ok('管理器窗口已创建且可见', !!mgr1 && mgr1.vis === true, mgr1);
    winList = parseInspect(inspect(appPid)).appWins;
    const maskWin = winList.find((w) => w.cls === 'MirageMaskOverlay' && w.parent === (mgr1 && mgr1.hwnd));
    ok('遮罩窗口存在且可见（盖住 Chrome 三个窗口按钮）', !!maskWin && maskWin.vis === true, maskWin);
    const envChildA = winList.find((w) => w.cls === 'Chrome_WidgetWin_1' && w.parent === (mgr1 && mgr1.hwnd) && new RegExp(pA.name).test(w.title));
    const envChildB = winList.find((w) => w.cls === 'Chrome_WidgetWin_1' && w.parent === (mgr1 && mgr1.hwnd) && new RegExp(pB.name).test(w.title));
    ok('A/B 均成为管理器子窗口（去标题栏、WS_CHILD），仅当前 B 可见', !!envChildA && !!envChildB && isChild(envChildA.style) && isChild(envChildB.style) && !hasCaption(envChildA.style) && envChildA.vis === false && envChildB.vis === true, { A: envChildA && { vis: envChildA.vis, style: envChildA.style.toString(16) }, B: envChildB && { vis: envChildB.vis, style: envChildB.style.toString(16) }, raw: inspect(appPid).split('\n').filter((l) => /child:/.test(l) && /Chrome_WidgetWin_1|MirageMaskOverlay/.test(l)).map((l) => l.trim().replace(/title='([^']*)'/, (m, t) => "title='" + String(t).slice(-30) + "'")).join(' || ') });
    if (maskWin && envChildB) {
      ok('遮罩位于当前环境 Chrome 右上角（140x41 比例）', maskWin.rect[2] <= envChildB.rect[2] + 2 && maskWin.rect[0] >= envChildB.rect[0] + 100 && maskWin.rect[3] - maskWin.rect[1] <= 60, { mask: maskWin.rect, chrome: envChildB.rect });
    } else ok('遮罩位于当前环境 Chrome 右上角', false, 'missing mask/chrome');

    /* ---------- 4. 页面状态保留（未刷新） ---------- */
    const keep = await evalEnvPage(portA, `JSON.stringify({m: window.__keepMarker || '', url: location.href})`);
    ok('A 并入统一窗口后页面未刷新：JS 标记保留、仍在检测页', keep.value && JSON.parse(keep.value).m === marker && /\/panel/.test(JSON.parse(keep.value).url), keep.value);

    /* ---------- 5. 管理器侧栏：列表 / 搜索 / 切换 ---------- */
    await connectManager();
    await sleep(400);
    const dom1 = JSON.parse(await evalMgr(`JSON.stringify({
      items: Array.from(document.querySelectorAll('.env-item')).map(function(x){return {name:(x.querySelector('.env-name')||{}).textContent||'', active:x.classList.contains('active')};}),
      count: (document.querySelector('#env-count')||{}).textContent||'',
      searchPlaceholder: (document.querySelector('#env-search')||{}).placeholder||''
    })`));
    ok('管理器左侧环境栏：显示 2 个环境名称 + 当前高亮 + 搜索框', dom1.items.length === 2 && dom1.items.some((i) => i.name === '管理-A' && !i.active) && dom1.items.some((i) => i.name === '管理-B' && i.active) && /共 2 个环境/.test(dom1.count) && /搜索/.test(dom1.searchPlaceholder), dom1);
    await evalMgr(`(function(){var i=document.querySelector('#env-search'); i.value='管理-A'; i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await sleep(200);
    const filtered = JSON.parse(await evalMgr(`JSON.stringify({n: document.querySelectorAll('.env-item').length, name: (document.querySelector('.env-name')||{}).textContent||'', count:(document.querySelector('#env-count')||{}).textContent||''})`));
    ok('侧栏搜索框按环境名称过滤', filtered.n === 1 && filtered.name === '管理-A' && /匹配 1/.test(filtered.count), filtered);
    await evalMgr(`(function(){var i=document.querySelector('#env-search'); i.value=''; i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await sleep(200);
    await evalMgr(`(function(){var it=Array.from(document.querySelectorAll('.env-item')).find(function(x){return /管理-A/.test(x.textContent);}); if(it) it.click();})()`);
    const st3 = await waitState((s) => s && s.activeId === pA.id, 4000, '切换到 A');
    await sleep(600);
    winList = parseInspect(inspect(appPid)).appWins;
    const childA2 = winList.find((w) => w.cls === 'Chrome_WidgetWin_1' && w.parent === (mgr1 && mgr1.hwnd) && new RegExp(pA.name).test(w.title));
    const childB2 = winList.find((w) => w.cls === 'Chrome_WidgetWin_1' && w.parent === (mgr1 && mgr1.hwnd) && new RegExp(pB.name).test(w.title));
    ok('点击侧栏环境 A：A 显示、B 隐藏（页面不刷新）', st3.activeId === pA.id && childA2 && childB2 && childA2.vis === true && childB2.vis === false, { A: childA2 && childA2.vis, B: childB2 && childB2.vis });

    /* ---------- 6. 记住「统一窗口」后启动第三个环境：不弹窗直接并入 ---------- */
    await clickCardLaunch(pC.id);
    await sleep(600);
    const modalDuringC = await evalMain(`document.querySelector('#launch-mode-modal').classList.contains('hidden')`);
    await waitRunning(pC.id, 45000);
    const st4 = await waitState((s) => s && s.count === 3 && s.activeId === pC.id, 12000, 'C 加入统一窗口');
    ok('已记住统一窗口：启动第三个环境不再弹窗，直接并入并切换为当前', modalDuringC === true && st4.count === 3, { modalHidden: modalDuringC, count: st4.count, active: st4.activeId === pC.id });

    /* ---------- 7. 侧栏 × 关闭 C（剩 2 个，管理器保持） ---------- */
    await sleep(500);
    await connectManager();
    await sleep(300);
    await evalMgr(`(function(){var b=document.querySelector('.env-close[data-close=${JSON.stringify(pC.id)}]'); if(b) b.click();})()`);
    const st5 = await waitState((s) => s && s.count === 2 && !s.envs.some((e) => e.id === pC.id), 8000, '关闭 C 后剩 2 个');
    ok('侧栏 × 关闭当前环境 C：剩 2 个环境，管理器保持打开并切到相邻环境', st5.open === true && st5.count === 2 && st5.activeId && st5.activeId !== pC.id, st5);
    await sleep(400);
    ok('C 的 Chrome 进程已退出', (await chromeStatus(pC.id)).running === false);

    /* ---------- 8. 侧栏 × 关闭 B（剩最后 1 个 A → 自动还原为独立窗口） ---------- */
    await evalMgr(`(function(){var b=document.querySelector('.env-close[data-close=${JSON.stringify(pB.id)}]'); if(b) b.click();})()`);
    const st6 = await waitState((s) => s && s.open === false && s.count === 0, 10000, '关闭到最后一个环境自动独立化');
    await sleep(700);
    const mgrAfterPromote = mgrWindow();
    ok('关闭到只剩最后一个环境：管理器窗口自动关闭', !mgrAfterPromote && st6.open === false, { mgr: mgrAfterPromote || null, state: st6 });
    winList = envWindows();
    const winA2 = winList.find((w) => new RegExp(pA.name).test(w.title));
    ok('最后一个环境 A 自动还原为独立顶层窗口（恢复标题栏与三个按钮、可见、无父窗口）', !!winA2 && winA2.parent === '0' && hasCaption(winA2.style) && winA2.vis === true && !isChild(winA2.style), winA2);
    const keep2 = await evalEnvPage(portA, `JSON.stringify({m: window.__keepMarker || '', w: innerWidth, h: innerHeight})`);
    ok('A 还原为独立窗口后页面未刷新：JS 标记保留', keep2.value && JSON.parse(keep2.value).m === marker, keep2.value);

    /* ---------- 9. 再次启动第二个环境：管理器窗口重新打开且不被禁用 ---------- */
    await waitFor(`!!document.querySelector('.pc-btn[data-action="launch"][data-id=${JSON.stringify(pB.id)}]')`, 5000, 'B 启动按钮就绪（再次合并）');
    await clickCardLaunch(pB.id);
    await waitRunning(pB.id, 45000);
    const st7 = await waitState((s) => s && s.open === true && s.count === 2 && s.activeId === pB.id, 30000, '再次合并');
    await sleep(900);
    const mgr2 = mgrWindow();
    ok('再次打开管理器窗口：正常显示且未处于禁用状态（WS_DISABLED 未置位）', !!mgr2 && mgr2.vis === true && (mgr2.style & 0x08000000) === 0, mgr2 && { style: '0x' + mgr2.style.toString(16), vis: mgr2.vis });
    // 已在运行的环境再次点启动：切到管理器对应环境
    const rAgain = await evalMain(`window.mirage.invoke('chrome:launch', ${JSON.stringify(pA.id)})`);
    const st8 = await waitState((s) => s && s.activeId === pA.id, 4000, '已运行环境聚焦切换');
    ok('统一窗口内已运行环境再次点启动：切回该环境而不是新开窗口', rAgain && rAgain.alreadyRunning === true && st8.count === 2, { alreadyRunning: rAgain && rAgain.alreadyRunning, active: st8.activeId === pA.id });

    /* ---------- 10. 关闭管理器：原生四选一弹窗（文案/按钮） ---------- */
    setHook(null);
    const m2 = mgrWindow();
    wmClose(m2.hwnd);
    let dlgInfo = null;
    for (let i = 0; i < 25 && !dlgInfo; i++) {
      await sleep(150);
      const all = dialogAll(appPid);
      if (/DIALOG hwnd=/.test(all) && /退出全部环境/.test(all) && /取消/.test(all)) dlgInfo = all;
    }
    ok('关闭管理器窗口弹出原生四选一弹窗（退出全部环境/最小化到后台/仅关闭当前环境/取消）', !!dlgInfo && /最小化到后台/.test(dlgInfo) && /仅关闭当前环境/.test(dlgInfo) && /当前有 2 个环境在统一窗口中运行/.test(dlgInfo), dlgInfo ? dlgInfo.split(/\r?\n/).slice(0, 8) : dialogList(appPid));
    const dlgHwnd = (/DIALOG hwnd=(\d+)/.exec(dlgInfo || '') || [])[1];
    wmClose(dlgHwnd);
    await sleep(900);
    const st9 = await state();
    ok('原生弹窗关闭（取消）后：管理器保持打开、环境不受影响', st9.open === true && st9.count === 2 && !!mgrWindow(), { open: st9.open, count: st9.count });

    /* ---------- 11. 关闭管理器选项：取消 / 最小化 / 仅关闭当前环境 / 退出全部环境 ---------- */
    setHook('cancel');
    wmClose(mgrWindow().hwnd);
    await sleep(700);
    const stC = await state();
    ok('关闭选项「取消」：管理器与环境保持不变', stC.open === true && stC.count === 2 && !!mgrWindow(), { open: stC.open, count: stC.count });

    setHook('minimize');
    wmClose(mgrWindow().hwnd);
    let minOk = false;
    for (let i = 0; i < 40 && !minOk; i++) { await sleep(150); const mw = mgrWindow(); if (mw && mw.iconic === true) minOk = true; }
    const stM = await state();
    ok('关闭选项「最小化到后台」：管理器窗口最小化、环境继续运行', minOk && stM.open === true && stM.count === 2, { iconic: minOk, open: stM.open, count: stM.count });
    restoreWindow(mgrWindow().hwnd);
    await sleep(900);
    const mwRestored = mgrWindow();
    ok('管理器窗口从最小化恢复后正常显示', !!mwRestored && mwRestored.iconic === false && mwRestored.vis === true, mwRestored && { iconic: mwRestored.iconic, vis: mwRestored.vis });

    setHook('closeCurrent');
    wmClose(mgrWindow().hwnd);
    const stCC = await waitState((s) => s && s.open === false && s.count === 0, 10000, '仅关闭当前环境');
    await sleep(700);
    const winB3 = envWindows().find((w) => new RegExp(pB.name).test(w.title));
    ok('关闭选项「仅关闭当前环境」：当前 A 关闭，剩余 B 自动还原为独立窗口，管理器关闭', stCC.open === false && !mgrWindow() && !!winB3 && winB3.parent === '0' && hasCaption(winB3.style) && winB3.vis === true, { state: stCC, B: winB3 && { parent: winB3.parent, style: '0x' + winB3.style.toString(16), vis: winB3.vis } });

    /* ---------- 12. 退出全部环境 ---------- */
    await clickCardLaunch(pA.id);
    await waitRunning(pA.id, 45000);
    const stQ0 = await waitState((s) => s && s.open === true && s.count === 2, 30000, '再次合并 A/B');
    await sleep(700);
    const m3 = mgrWindow();
    setHook('quitAll');
    wmClose(m3.hwnd);
    const stQ = await waitState((s) => s && s.open === false && s.count === 0, 12000, '退出全部环境');
    await sleep(900);
    const remainEnvWins = envWindows();
    const targets = await getJson(eCdpPort, '/json/list');
    ok('关闭选项「退出全部环境」：所有环境关闭、管理器窗口关闭、任务栏只剩主窗口', stQ.open === false && !mgrWindow() && remainEnvWins.length === 0 && !(targets || []).some((t) => /manager\.html/.test(String(t.url || ''))), { state: stQ, envWins: remainEnvWins.length, targets: (targets || []).map((t) => String(t.url || '').split('/').pop()) });
    ok('主界面状态同步：环境均已退出', (await chromeStatus(pA.id)).running === false && (await chromeStatus(pB.id)).running === false);
    /* ---------- 13. 批量启动（2 个环境）→ 弹窗选择统一窗口 ---------- */
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 0`, 15000, '主界面运行状态清零');
    await setModeViaSettingsUI('ask');
    const selectAB = () => evalMain(`(function(){ var n=0; Array.from(document.querySelectorAll('.profile-card')).forEach(function(c){ if(/管理-A|管理-B/.test(c.textContent)){ var cb=c.querySelector('.pc-check'); if(cb && !cb.checked){ cb.click(); n++; } } }); return n; })()`);
    await selectAB();
    await waitFor(`!document.querySelector('#btn-batch-launch').disabled`, 3000, '批量启动按钮可用');
    await evalMain(`document.querySelector('#btn-batch-launch').click()`);
    await waitFor(`!document.querySelector('#launch-mode-modal').classList.contains('hidden')`, 6000, '批量启动弹窗出现');
    const batchDesc = await evalMain(`(document.querySelector('#launch-mode-desc')||{}).textContent||''`);
    ok('批量启动 2 个环境弹出多环境打开方式弹窗（说明本次将启动 2 个环境）', /本次将启动 2 个环境/.test(batchDesc), batchDesc);
    await evalMain(`(function(){ document.querySelector('#launch-mode-modal .lm-option[data-mode="unified"]').click(); document.querySelector('#btn-launch-mode-ok').click(); })()`);
    const stBatch = await waitState((s) => s && s.open === true && s.count === 2, 45000, '批量启动并入统一窗口');
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 2`, 30000, '批量启动后主界面运行状态');
    await sleep(700);
    const mgrBatch = mgrWindow();
    ok('批量启动选择统一窗口：两个环境都进入管理器窗口', stBatch.open === true && stBatch.count === 2 && !!mgrBatch && stBatch.envs.every((e) => /管理-[AB]/.test(e.name)), { count: stBatch.count, mgr: !!mgrBatch });
    setHook('quitAll');
    wmClose(mgrBatch.hwnd);
    await waitState((s) => s && s.open === false && s.count === 0, 12000, '批量启动场景退出全部');
    await sleep(800);
    ok('批量启动场景退出全部环境：管理器关闭、环境全部退出', !mgrWindow() && envWindows().length === 0, { env: envWindows().length });

    /* ---------- 14. 批量启动 → 选择独立窗口（保持现有行为） ---------- */
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 0`, 15000, '运行状态清零');
    await evalMain(`(function(){ var b=document.querySelector('#btn-batch-clear'); if(b && !b.disabled) b.click(); })()`);
    await sleep(200);
    await setModeViaSettingsUI('ask');
    await selectAB();
    await waitFor(`!document.querySelector('#btn-batch-launch').disabled`, 3000, '批量启动按钮可用（独立）');
    await evalMain(`document.querySelector('#btn-batch-launch').click()`);
    await waitFor(`!document.querySelector('#launch-mode-modal').classList.contains('hidden')`, 6000, '批量启动弹窗出现（独立）');
    await evalMain(`document.querySelector('#btn-launch-mode-ok').click()`);
    await waitRunning(pA.id, 45000);
    await waitRunning(pB.id, 45000);
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 2`, 30000, '独立窗口批量启动状态');
    await sleep(900);
    const stSep = await state();
    const envSep = envWindows().filter((w) => /管理-[AB]/.test(w.title));
    ok('批量启动选择独立窗口：管理器不打开，两个环境各自为独立顶层窗口', stSep.open === false && envSep.length === 2 && envSep.every((w) => w.parent === '0' && hasCaption(w.style) && w.vis === true && !isChild(w.style)), { state: stSep, wins: envSep.map((w) => ({ vis: w.vis, parent: w.parent, style: '0x' + w.style.toString(16) })) });
    await evalMain(`window.mirage.invoke('chrome:close', ${JSON.stringify(pA.id)})`).catch(() => {});
    await evalMain(`window.mirage.invoke('chrome:close', ${JSON.stringify(pB.id)})`).catch(() => {});
    await sleep(1200);

    /* ---------- 15. 新特性回归：统一启动零闪现 / 防拖动与遮罩 / 焦点 / 折叠 / 无痕窗口并入 ---------- */
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 0`, 15000, '运行状态清零（新特性）');
    await setModeViaSettingsUI('ask');
    await waitFor(`!!document.querySelector('.pc-btn[data-action="launch"][data-id=${JSON.stringify(pA.id)}]')`, 5000, 'A 启动按钮就绪（新特性）');
    await clickCardLaunch(pA.id);
    await waitRunning(pA.id, 45000);
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 1`, 30000, 'A 启动状态（新特性）');
    await sleep(700);
    const winA15 = envWindows().find((w) => new RegExp(pA.name).test(w.title));
    const sampler = startFlashSampler(winA15 ? winA15.hwnd : 0, 9000, appPid);
    await sampler.ready;
    await waitFor(`!!document.querySelector('.pc-btn[data-action="launch"][data-id=${JSON.stringify(pB.id)}]')`, 5000, 'B 启动按钮就绪（新特性）');
    await clickCardLaunch(pB.id);
    await waitFor(`!document.querySelector('#launch-mode-modal').classList.contains('hidden')`, 6000, 'B 弹窗（新特性）');
    await evalMain(`(function(){ document.querySelector('#launch-mode-modal .lm-option[data-mode="unified"]').click(); document.querySelector('#btn-launch-mode-ok').click(); })()`);
    await waitRunning(pB.id, 45000);
    await waitState((s) => s && s.open === true && s.count === 2 && s.activeId === pB.id, 30000, 'A/B 统一（新特性）');
    const samplerOut = await sampler.finish();
    const maxMs = Number((/MAX_MS=([0-9.]+)/.exec(samplerOut) || [])[1] || 0);
    ok('统一窗口启动新环境直接进入管理器：无可见的独立窗口闪现（1ms 采样）', /FLASH_HITS=0/.test(samplerOut) || maxMs < 30, { maxMs, out: samplerOut.slice(0, 220) });
    await waitFor(`document.querySelectorAll('.profile-card.running').length === 2`, 30000, 'A/B 运行状态（新特性）');
    await sleep(900);
    let wins15 = parseInspect(inspect(appPid)).appWins;
    const mgr15 = wins15.find((w) => /多环境管理/.test(w.title) && !w.child);
    const childB15 = wins15.find((w) => w.cls === 'Chrome_WidgetWin_1' && w.parent === (mgr15 && mgr15.hwnd) && new RegExp(pB.name).test(w.title));
    const mask15 = wins15.find((w) => w.cls === 'MirageMaskOverlay' && w.parent === (mgr15 && mgr15.hwnd));
    ok('新环境已直接嵌入管理器窗口并显示，遮罩可见', !!childB15 && childB15.vis === true && isChild(childB15.style) && !!mask15 && mask15.vis === true, { child: childB15 && { vis: childB15.vis }, mask: mask15 && mask15.vis });

    // 防拖动：外部移动嵌入窗口（模拟拖动位移）后自动归位，遮罩保持贴合
    const beforeMove = childB15.rect.slice();
    const maskBefore15 = mask15.rect.slice();
    winOp('move', childB15.hwnd, 130, 70);
    await sleep(400);
    wins15 = parseInspect(inspect(appPid)).appWins;
    const childB15b = wins15.find((w) => w.hwnd === childB15.hwnd);
    const mask15b = wins15.find((w) => w.cls === 'MirageMaskOverlay' && w.parent === (mgr15 && mgr15.hwnd));
    const movedDelta = childB15b.rect.map((v, i) => v - beforeMove[i]);
    const relBefore = maskBefore15.map((v, i) => v - beforeMove[i]);
    const relAfter = mask15b.rect.map((v, i) => v - childB15b.rect[i]);
    ok('嵌入窗口固定不可拖动：移位后自动归位，遮罩位置保持不变并保持可见', movedDelta.every((d) => Math.abs(d) <= 1) && mask15b.vis === true && relAfter.every((v, i) => Math.abs(v - relBefore[i]) <= 1), { movedDelta, relBefore, relAfter, vis: mask15b.vis });

    // 遮罩点击拦截：点击遮罩区域（Popup 遮挡）不会触发 Chrome 窗口按钮（遮罩为独立子窗口覆盖右上角）
    ok('遮罩为管理器子窗口并覆盖在 Chrome 右上角（拦截自绘最小化/最大化/关闭按钮）', mask15b.parent === mgr15.hwnd && mask15b.rect[2] <= childB15b.rect[2] + 2 && mask15b.rect[0] >= childB15b.rect[0] + 100 && mask15b.rect[3] - mask15b.rect[1] <= 60, { mask: mask15b.rect, chrome: childB15b.rect });

    // 焦点：切换环境后键盘焦点交给嵌入 Chrome（修复复制失败）
    await connectManager();
    await sleep(300);
    await evalMgr(`(function(){var it=Array.from(document.querySelectorAll('.env-item')).find(function(x){return new RegExp(${JSON.stringify(pA.name)}).test(x.textContent);}); if(it) it.click();})()`);
    await waitState((s) => s && s.activeId === pA.id, 5000, '切到 A（新特性）');
    await sleep(500);
    const childA15 = parseInspect(inspect(appPid)).appWins.find((w) => w.cls === 'Chrome_WidgetWin_1' && w.parent === mgr15.hwnd && new RegExp(pA.name).test(w.title));
    const focusOut = winOp('focus', childA15 && childA15.hwnd);
    ok('切换环境后键盘焦点已交给嵌入 Chrome（Ctrl+C 复制等快捷键正常）', !!childA15 && new RegExp('FOCUS=' + childA15.hwnd).test(focusOut), String(focusOut).slice(0, 120));

    // 侧栏折叠：仅图标 + 首字，设置持久化，嵌入窗口同步左移/归位
    const rectBeforeCollapse = parseInspect(inspect(appPid)).appWins.find((w) => w.hwnd === childA15.hwnd).rect.slice();
    await evalMgr(`document.querySelector('#sb-toggle').click()`);
    await sleep(700);
    const stCollapsed = await state();
    const rectAfterCollapse = parseInspect(inspect(appPid)).appWins.find((w) => w.hwnd === childA15.hwnd).rect.slice();
    const collapseDom = JSON.parse(await evalMgr(`JSON.stringify({w: document.getElementById('sidebar').getBoundingClientRect().width, cls: document.getElementById('app').classList.contains('collapsed'), avatar: (document.querySelector('.env-avatar')||{}).textContent||'', gh: !!document.getElementById('sb-github'), repo: (document.querySelector('#sb-github .sb-gh-meta b')||{}).textContent||''})`));
    ok('侧栏可折叠为图标栏（仅环境首字，默认展开；GitHub 仓库入口保留）', stCollapsed.collapsed === true && (await getSetting('managerSidebarCollapsed')) === true && collapseDom.w <= 70 && collapseDom.cls && collapseDom.avatar.length === 1 && collapseDom.gh && /luo-sri\/env-fingerprint/.test(collapseDom.repo) && rectAfterCollapse[0] < rectBeforeCollapse[0] - 100, { collapsed: stCollapsed.collapsed, width: collapseDom.w, before: rectBeforeCollapse, after: rectAfterCollapse, repo: collapseDom.repo });
    await evalMgr(`document.querySelector('#sb-toggle').click()`);
    await sleep(700);
    const stExpanded = await state();
    const rectAfterExpand = parseInspect(inspect(appPid)).appWins.find((w) => w.hwnd === childA15.hwnd).rect.slice();
    ok('再次点击展开侧栏：嵌入窗口归位', stExpanded.collapsed === false && Math.abs(rectAfterExpand[0] - rectBeforeCollapse[0]) <= 2, { before: rectBeforeCollapse, after: rectAfterExpand });

    // 环境内新建无痕窗口（CDP 非默认 BrowserContext + 新窗口）→ 自动并入为附加条目
    const stA15 = await chromeStatus(pA.id);
    const ver15 = await getJson(stA15.port, '/json/version');
    if (ver15 && ver15.webSocketDebuggerUrl) {
      const bws = await Cdp.open(ver15.webSocketDebuggerUrl);
      try {
        const ctx = await bws.send('Target.createBrowserContext', {});
        await bws.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx.browserContextId, newWindow: true });
      } catch (e) {}
      try { bws.close(); } catch (e) {}
    }
    const stExtra = await waitState((s) => s && s.count === 3 && s.envs.some((e) => e.extra && /无痕/.test(e.name)), 12000, '无痕窗口并入为附加条目');
    const extraEntry = stExtra.envs.find((e) => e.extra);
    ok('环境内新建/开启无痕窗口自动并入统一管理窗口（显示为「环境名 · 无痕」附加条目）', !!extraEntry && extraEntry.name === pA.name + ' · 无痕' && stExtra.activeId === extraEntry.id, extraEntry);
    await sleep(700);
    await connectManager();
    await sleep(300);
    const winsExtra = parseInspect(inspect(appPid)).appWins;
    const extraHwnd = String(extraEntry.id).split('::')[1] || '';
    const childExtra = winsExtra.find((w) => w.hwnd === extraHwnd);
    ok('无痕窗口已作为管理器子窗口嵌入并显示（非独立窗口）', !!childExtra && childExtra.parent === mgr15.hwnd && isChild(childExtra.style) && !hasCaption(childExtra.style) && childExtra.vis === true, childExtra && { hwnd: childExtra.hwnd, vis: childExtra.vis, parent: childExtra.parent, style: '0x' + childExtra.style.toString(16) });
    // 通过侧栏 × 关闭无痕窗口：附加窗口关闭、主环境 A 继续运行并回到管理器显示
    await evalMgr(`document.querySelector('.env-close[data-close=${JSON.stringify(extraEntry.id)}]').click()`);
    const stClosedExtra = await waitState((s) => s && s.count === 2 && !s.envs.some((e) => e.extra), 10000, '关闭无痕窗口后回到 2 个环境');
    ok('通过侧栏关闭无痕窗口：只关闭该无痕窗口，管理器与环境 A 继续保留', stClosedExtra.open === true && stClosedExtra.count === 2 && (await chromeStatus(pA.id)).running === true, { count: stClosedExtra.count, open: stClosedExtra.open });

    // chrome:incognito IPC（管理器已打开）：也并入统一窗口
    const inc15 = await evalMain(`window.mirage.invoke('chrome:incognito', ${JSON.stringify(pB.id)})`, 60000);
    const stInc15 = await waitState((s) => s && s.count === 3 && s.envs.some((e) => /^无痕 /.test(e.name) || /无痕/.test(e.name) && e.id !== extraEntry.id), 15000, 'chrome:incognito 并入');
    ok('应用内无痕环境（chrome:incognito）在统一窗口打开时并入管理器而非独立窗口', !!(inc15 && inc15.ok && inc15.unified) && !!stInc15, inc15 && { ok: inc15.ok, unified: inc15.unified });

    setHook('quitAll');
    const m15 = mgrWindow();
    if (m15) wmClose(m15.hwnd);
    const stEnd15 = await waitState((s) => s && s.open === false && s.count === 0, 15000, '新特性场景退出全部');
    await sleep(700);
    ok('新特性场景退出全部环境：管理器关闭、环境全部退出', stEnd15.open === false && !mgrWindow() && envWindows().length === 0, { env: envWindows().length });

    console.log('\n统一管理窗口 E2E 结果: ' + results.filter((r) => r.ok).length + '/' + results.length + ' 通过');
  } catch (e) {
    console.error('E2E ERROR:', e && e.stack || e);
    console.error('APP LOG TAIL:', appLog.slice(-1200));
    process.exitCode = 1;
  } finally {
    try { conn && conn.close(); } catch (e) {}
    try { mconn && mconn.close(); } catch (e) {}
    try { chromeConn && chromeConn.close(); } catch (e) {}
    try { electron.kill(); } catch (e) {}
    await sleep(1200);
    try { execFileSync('taskkill.exe', ['/PID', String(appPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (e) {}
    await sleep(400);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
  setTimeout(() => process.exit(process.exitCode || 0), 400);
})();
