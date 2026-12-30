'use strict';
/**
 * test-manual-proxy-ui-e2e.js — 代理池「手动添加代理」真实 Electron UI 点击流端到端测试
 *
 * 运行：npm run test:manual-proxy-ui-e2e
 *
 * 覆盖（全部通过 CDP 在主窗口执行真实 DOM .click() / 表单事件，隔离 MIRAGE_DATA_DIR）：
 *  1. 设置 → IP 代理池 →「+ 添加」立即弹出独立弹窗（层级高于设置弹窗），不写入空 host 脏数据；
 *  2. 弹窗提供 6 种协议（http/https/socks5/socks5h/socks4/socks4a），环境手动代理下拉同步为 6 种；
 *  3. 粘贴 socks5://user:pass@host:port 点击「识别填入」正确回填全部字段，切换协议说明同步更新；
 *  4. 表单非法输入（非法端口）拦截保存；有效保存后弹窗关闭、搜索/来源筛选复位、新条目高亮渲染在列表；
 *  5. 落盘 proxypool.json 密码为 DPAPI `enc:v1:` 密文，不含明文密码；
 *  6. 行内「编辑」打开弹窗预填原值；点击「测试连接」对拒绝连接端口返回明确失败原因与协议排查提示并恢复按钮状态；
 *  7. 编辑保存原地更新（不重复新增），协议切换后写盘生效。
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

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function freePort() {
  return new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
}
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
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('cdp timeout ' + method)); } }, 30000);
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

(async () => {
  const results = {};
  const ok = (name, cond, detail) => {
    results[name] = !!cond;
    console.log((cond ? 'PASS - ' : 'FAIL - ') + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 360) : ''));
    if (!cond) throw new Error('断言失败: ' + name);
  };

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-mp-ui-e2e-'));
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ healthCheckEnabled: false, uiLanguage: 'zh-CN' }), 'utf8');
  // 预置一个带地区的手动代理，避免启动后台地区补全访问外网
  fs.writeFileSync(path.join(dataDir, 'proxypool.json'), JSON.stringify({
    proxies: [{ id: 'seed_mp_1', host: '192.0.2.55', port: 8080, scheme: 'http', source: 'manual', name: '预置代理', region: 'US' }]
  }, null, 2), 'utf8');

  const eCdpPort = await freePort();
  const env = Object.assign({}, process.env, { MIRAGE_DATA_DIR: dataDir });
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const electron = spawn(ELECTRON_EXE, [...APP_ARGS, '--remote-debugging-port=' + eCdpPort], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let electronLog = '';
  electron.stdout.on('data', d => { electronLog += d.toString().slice(0, 2000); });
  electron.stderr.on('data', d => { electronLog += d.toString().slice(0, 2000); });

  let mainConn = null;
  try {
    let pageTarget = null;
    for (let i = 0; i < 80; i++) {
      const list = await getJson(`http://127.0.0.1:${eCdpPort}/json/list`);
      if (Array.isArray(list)) pageTarget = list.find(t => t.type === 'page' && /index\.html/i.test(String(t.url || '')) && t.webSocketDebuggerUrl);
      if (pageTarget) break;
      await sleep(250);
    }
    if (!pageTarget) throw new Error('Electron 主窗口未就绪: ' + electronLog.slice(-1000));
    mainConn = await CdpConn.open(pageTarget.webSocketDebuggerUrl);

    const evalJs = async (expression) => {
      const r = await mainConn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('页面执行异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result && r.result.value;
    };
    const ipc = (channel, ...args) => evalJs(`window.mirage.invoke(${JSON.stringify(channel)}${args.length ? ',' + args.map(a => JSON.stringify(a)).join(',') : ''})`);
    const click = (sel) => evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('找不到元素 ' + ${JSON.stringify(sel)}); el.click(); return true; })()`);
    const setVal = (sel, value, evt) => evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event(${JSON.stringify(evt || 'input')}, { bubbles: true })); return el.value; })()`);
    const waitFor = async (expr, timeoutMs, label) => {
      const deadline = Date.now() + (timeoutMs || 8000);
      while (Date.now() < deadline) {
        if (await evalJs(expr)) return true;
        await sleep(150);
      }
      throw new Error('等待条件超时: ' + label);
    };

    await waitFor(`!!(window.mirage && window.mirage.invoke && window.ProxySchemes)`, 10000, 'preload 与 ProxySchemes 就绪');
    await sleep(600);

    // 1. 打开设置 → IP 代理池 → 手动添加
    await click('#btn-settings');
    await click('.settings-tab[data-tab="proxypool"]');
    await sleep(200);
    const beforePool = await ipc('proxypool:get');
    await click('#btn-pool-add');
    await sleep(250);
    const openState = await evalJs(`(() => {
      const m = document.getElementById('manual-proxy-modal');
      const s = document.getElementById('settings-modal');
      const cs = getComputedStyle(m);
      const rect = m.getBoundingClientRect();
      return {
        visible: !m.classList.contains('hidden') && cs.display !== 'none',
        zModal: parseInt(cs.zIndex || '0', 10), zSettings: parseInt(getComputedStyle(s).zIndex || '0', 10),
        w: rect.width, h: rect.height,
        options: Array.from(document.getElementById('mp-scheme').options).map(o => o.value),
        manualSchemeCount: document.querySelectorAll('#manual-scheme option').length,
        newProfileManualSchemeCount: document.querySelectorAll('#new-profile-manual-scheme option').length
      };
    })()`);
    const afterOpenPool = await ipc('proxypool:get');
    ok('add-button-opens-modal-without-polluting-pool', openState.visible && openState.zModal > openState.zSettings && openState.w > 200 && openState.h > 200 && afterOpenPool.proxies.length === beforePool.proxies.length && !afterOpenPool.proxies.some(p => !p.host), { openState, poolCount: afterOpenPool.proxies.length });
    ok('six-schemes-in-all-selectors', JSON.stringify(openState.options) === JSON.stringify(['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a']) && openState.manualSchemeCount >= 6 && openState.newProfileManualSchemeCount >= 6, openState.options);

    // 2. 快捷粘贴识别 + 协议切换说明
    await setVal('#mp-paste-input', 'socks5://alice:s3cr3tPass99@127.0.0.1:11080', 'input');
    await click('#mp-btn-parse');
    await sleep(150);
    const parsed = await evalJs(`({ scheme: document.getElementById('mp-scheme').value, host: document.getElementById('mp-host').value, port: document.getElementById('mp-port').value, user: document.getElementById('mp-username').value, pass: document.getElementById('mp-password').value, hint: document.getElementById('mp-scheme-hint').textContent })`);
    ok('parse-uri-fills-form', parsed.scheme === 'socks5' && parsed.host === '127.0.0.1' && parsed.port === '11080' && parsed.user === 'alice' && parsed.pass === 's3cr3tPass99' && parsed.hint.length > 10, parsed);
    await setVal('#mp-scheme', 'socks5h', 'change');
    const hint5h = await evalJs(`document.getElementById('mp-scheme-hint').textContent`);
    ok('scheme-change-updates-hint', hint5h && hint5h !== parsed.hint, hint5h);

    // 3. 非法端口拦截保存
    await setVal('#mp-port', '70000', 'input');
    await click('#mp-btn-save');
    await sleep(200);
    const invalidPool = await ipc('proxypool:get');
    const stillOpenAfterInvalid = await evalJs(`!document.getElementById('manual-proxy-modal').classList.contains('hidden')`);
    ok('invalid-port-blocks-save', stillOpenAfterInvalid && invalidPool.proxies.length === beforePool.proxies.length);

    // 4. 有效保存 + 筛选条件自动复位 + 列表可见 + 磁盘加密
    await setVal('#mp-port', '11080', 'input');
    await setVal('#mp-name', 'E2E-SOCKS5H节点', 'input');
    await setVal('#mp-region', 'JP', 'change');
    await setVal('#mp-note', 'ui-e2e 测试备注', 'input');
    await setVal('#pool-search', 'zzzz-完全不匹配-zzzz', 'input');
    await setVal('#pool-filter-source', 'ai', 'change');
    await sleep(200);
    await click('#mp-btn-save');
    await waitFor(`document.getElementById('manual-proxy-modal').classList.contains('hidden')`, 8000, '保存后弹窗关闭');
    await sleep(400);
    const savedPool = await ipc('proxypool:get');
    const added = savedPool.proxies.find(p => p.name === 'E2E-SOCKS5H节点');
    const afterSaveDom = await evalJs(`(() => {
      const item = ${JSON.stringify(added ? added.id : '')} ? document.querySelector('#pool-list .pool-item[data-pid="' + ${JSON.stringify(added ? added.id : '')} + '"]') : null;
      return {
        search: document.getElementById('pool-search').value,
        source: document.getElementById('pool-filter-source').value,
        itemFound: !!item,
        itemText: item ? item.textContent : '',
        saveDisabled: document.getElementById('mp-btn-save').disabled
      };
    })()`);
    ok('save-persists-and-resets-filters-and-renders-row', !!added && added.scheme === 'socks5h' && added.username === 'alice' && afterSaveDom.search === '' && afterSaveDom.source === '' && afterSaveDom.itemFound && afterSaveDom.itemText.includes('SOCKS5H://127.0.0.1:11080') && afterSaveDom.saveDisabled === false, { added: added && { id: added.id, scheme: added.scheme, host: added.host, port: added.port }, afterSaveDom });

    const rawDisk = fs.readFileSync(path.join(dataDir, 'proxypool.json'), 'utf8');
    const diskAdded = JSON.parse(rawDisk).proxies.find(p => p.id === added.id);
    ok('password-encrypted-at-rest-with-dpapi', !!diskAdded && String(diskAdded.password || '').startsWith('enc:v1:') && !rawDisk.includes('s3cr3tPass99'), { diskPasswordPrefix: String(diskAdded && diskAdded.password).slice(0, 7) });

    // 5. 行内编辑按钮打开弹窗 → 协议/连接失败测试 → 原地更新保存
    await click(`#pool-list .pool-modal-edit[data-pid="${added.id}"]`);
    await sleep(200);
    const prefilled = await evalJs(`({ host: document.getElementById('mp-host').value, port: document.getElementById('mp-port').value, scheme: document.getElementById('mp-scheme').value, pass: document.getElementById('mp-password').value, title: document.getElementById('mp-title').textContent })`);
    ok('edit-button-prefills-modal', prefilled.host === '127.0.0.1' && prefilled.port === '11080' && prefilled.scheme === 'socks5h' && prefilled.pass === 's3cr3tPass99', prefilled);

    const closedPort = await freePort(); // 已关闭端口：TCP 立即 ECONNREFUSED
    await setVal('#mp-port', String(closedPort), 'input');
    await click('#mp-btn-test');
    await waitFor(`document.getElementById('mp-test-result').textContent.indexOf('✗') === 0 && document.getElementById('mp-btn-test').disabled === false`, 12000, '测试失败结果展示且按钮恢复');
    const testUi = await evalJs(`({ text: document.getElementById('mp-test-result').textContent, btnText: document.getElementById('mp-btn-test').textContent.trim() })`);
    ok('test-connection-failure-shows-reason-and-protocol-tip', testUi.text.includes('测试失败') && testUi.text.includes('协议') && testUi.btnText.length > 0 && testUi.btnText !== '测试中…', { text: testUi.text.slice(0, 180), btnText: testUi.btnText });

    // 改协议为 https 并保存（端口改回 11443），确认原地更新而非新增
    await setVal('#mp-scheme', 'https', 'change');
    await setVal('#mp-port', '11443', 'input');
    await click('#mp-btn-save');
    await waitFor(`document.getElementById('manual-proxy-modal').classList.contains('hidden')`, 8000, '编辑保存后弹窗关闭');
    await sleep(300);
    const editedPool = await ipc('proxypool:get');
    const editedEntry = editedPool.proxies.find(p => p.id === added.id);
    ok('edit-save-updates-in-place-preserving-id-and-credentials', editedPool.proxies.length === savedPool.proxies.length && editedEntry && editedEntry.scheme === 'https' && editedEntry.port === 11443 && editedEntry.username === 'alice' && editedEntry.password === 's3cr3tPass99', editedEntry && { id: editedEntry.id, scheme: editedEntry.scheme, port: editedEntry.port });

    ok('all-manual-proxy-ui-e2e-checks-passed', Object.values(results).every(Boolean), { count: Object.keys(results).length });

    const versionInfo = await getJson(`http://127.0.0.1:${eCdpPort}/json/version`);
    if (versionInfo && versionInfo.webSocketDebuggerUrl) {
      const bConn = await CdpConn.open(versionInfo.webSocketDebuggerUrl);
      bConn.send('Browser.close').catch(() => {});
      bConn.close();
    }
    for (let i = 0; i < 40; i++) { if (electron.exitCode !== null) break; await sleep(250); }
    if (electron.exitCode === null) { try { execFileSync('taskkill.exe', ['/PID', String(electron.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {} }
    console.log('\nMANUAL PROXY UI E2E ALL PASSED (' + Object.keys(results).length + ' checks)');
  } finally {
    try { if (mainConn) mainConn.close(); } catch (e) {}
    try { if (electron.exitCode === null) execFileSync('taskkill.exe', ['/PID', String(electron.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {}
    try { fs.writeFileSync(path.join(ROOT, '.tmp', 'manual-proxy-ui-e2e-report.json'), JSON.stringify({ results, dir: dataDir }, null, 2), 'utf8'); } catch (e) {}
    stopTestGuard(dataDir);
    // 清理隔离测试目录（仅删测试自建临时目录）
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
})().catch(e => { console.error('MANUAL PROXY UI E2E FAILED:', e); process.exit(1); });

function stopTestGuard(dataDir) {
  if (process.platform !== 'win32') return;
  const ps1 = path.join(os.tmpdir(), 'mirage-stop-test-guard.ps1');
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
