// 验证检测面板：启动 Chrome 打开 fp-panel.html + 注入指纹，确认展示指纹/IP/网络/系统
const WebSocket = require('ws');
const http = require('http');
const { execSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { pathToFileURL } = require('url');
const { buildInjectionScript } = require('../../src/shared/fp-script');

function findChrome() {
  for (const rp of ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe', 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe']) {
    try { const o = execSync(`reg query "${rp}" /ve 2>nul`, { encoding: 'utf8' }); const m = o.match(/REG_SZ\s+(.+)/); if (m && fs.existsSync(m[1].trim())) return m[1].trim(); } catch (e) {}
  }
  return 'C://Program Files\\Google\\Chrome\\Application\\chrome.exe';
}
function getPort() { return new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function waitCdp(port) { const dl = Date.now() + 20000; return new Promise((res, rej) => { function chk() { if (Date.now() > dl) return rej(new Error('cdp timeout')); const r = http.get(`http://127.0.0.1:${port}/json/version`, (x) => { let b = ''; x.on('data', c => b += c); x.on('end', () => { try { res(JSON.parse(b)); } catch (e) { setTimeout(chk, 300); } }); }); r.on('error', () => setTimeout(chk, 300)); r.setTimeout(2000, () => { r.destroy(); setTimeout(chk, 300); }); } chk(); }); }
function getList(port) { return new Promise((res, rej) => { http.get(`http://127.0.0.1:${port}/json/list`, (x) => { let b = ''; x.on('data', c => b += c); x.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); }); }
class Sess { constructor(ws) { this.ws = ws; this.id = 0; this.p = new Map(); ws.on('message', d => { try { const m = JSON.parse(d.toString()); if (m.id && this.p.has(m.id)) { const q = this.p.get(m.id); this.p.delete(m.id); clearTimeout(q.t); m.error ? q.rej(new Error(JSON.stringify(m.error))) : q.res(m.result); } } catch (e) {} }); }
  send(m, params) { const id = ++this.id; return new Promise((res, rej) => { const t = setTimeout(() => { this.p.delete(id); rej(new Error(m + ' 超时')); }, 10000); this.p.set(id, { res, rej, t }); this.ws.send(JSON.stringify({ id, method: m, params: params || {} })); }); } }

(async () => {
  const chromePath = findChrome();
  const port = await getPort();
  const dataDir = path.join(process.env.TEMP, 'mirage-panel-' + Date.now());
  fs.mkdirSync(dataDir, { recursive: true });
  const panelUrl = pathToFileURL(path.join(process.cwd(), 'src', 'ui', 'fp-panel.html')).href;
  console.log('检测面板 URL:', panelUrl);

  const child = spawn(chromePath, [`--user-data-dir=${dataDir}`, `--remote-debugging-port=${port}`, '--disable-first-run', '--no-first-run', '--no-default-browser-check', '--disable-default-apps', '--hide-crash-restore-bubble', '--disable-background-networking', '--disable-component-update', panelUrl], { stdio: 'ignore', windowsHide: false });

  const fpGen = require('../../src/shared/fp-gen');
  const fp = fpGen.generateFingerprint(fpGen.randomSeed(), '150.0.0.0', {});
  const script = buildInjectionScript(fp);

  try {
    await waitCdp(port);
    const list = await getList(port);
    const page = list.find(t => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, rej) => { ws.on('open', r); ws.on('error', rej); });
    const s = new Sess(ws);
    await s.send('Page.enable');
    await s.send('Runtime.enable');
    await s.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
    await s.send('Page.reload', {}).catch(() => {});
    // 等待页面 JS 执行 + fetch IP（最多 8 秒）
    await new Promise(r => setTimeout(r, 6000));

    // 读检测面板 DOM 结果
    const state = await s.send('Runtime.evaluate', { expression: 'JSON.stringify({ title: document.title, ipCard: document.getElementById("ip-card") ? document.getElementById("ip-card").innerText.slice(0,200) : "", sysCard: document.getElementById("sys-card") ? document.getElementById("sys-card").innerText.slice(0,300) : "", fpCard: document.getElementById("fp-card") ? document.getElementById("fp-card").innerText.slice(0,300) : "", badge: document.getElementById("net-badge") ? document.getElementById("net-badge").textContent : "" })', returnByValue: true });
    const v = JSON.parse(state.result.value);
    console.log('\n=== 检测面板结果 ===');
    console.log('标题:', v.title);
    console.log('网络状态徽章:', v.badge);
    console.log('\n--- 出口 IP 卡片 ---\n' + (v.ipCard || '(空)'));
    console.log('\n--- 系统配置卡片 ---\n' + (v.sysCard || '(空)'));
    console.log('\n--- 指纹卡片 ---\n' + (v.fpCard || '(空)'));
    console.log('\n结论:', (v.sysCard && v.sysCard.includes('平台') && v.fpCard && v.fpCard.includes('Canvas')) ? '✅ 检测面板正常工作' : '⚠ 部分内容未渲染');
    ws.close();
  } catch (e) {
    console.log('❌ 异常:', String(e));
  } finally {
    try { child.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {} process.exit(0); }, 1500);
  }
})();
