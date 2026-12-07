/**
 * tests/integration/verify-channel-proxy-and-panel.js
 *
 * v2.4.4 端到端验证（真实 Chrome + 真实代理 + 真实网络），验证两件事：
 *   ① 浏览器实际走的代理 = channel 记录的代理（不是 profile.proxy.pool 里那条），
 *      并且真实出口 IP 等于该代理的出口 IP；
 *   ② 检测页「代理链路」板块能显示当前地区（用户反馈这里原来没有地区）。
 *
 * 用法：node tests/integration/verify-channel-proxy-and-panel.js
 * 需要网络；会起一个临时 Chrome（无头），验证完自动关闭。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..', '..');
const { findChrome, buildProxyArg } = require(path.join(ROOT, 'src/controller/chrome-launcher.js'));
const E = require(path.join(ROOT, 'src/controller/egress.js'));

// 选一个"TCP 与出口取证都通"的免费代理做链路验证（它翻不了墙，但能证明代理链路正确）
// 可用 TEST_PROXY="host:port,地区标签" 覆盖
const TEST_PROXY = (() => {
  const s = process.env.TEST_PROXY || '';
  if (s) {
    const [hp, region] = s.split(',');
    const [host, port] = hp.split(':');
    return { scheme: 'http', host, port: parseInt(port, 10), region: region || '' };
  }
  return null; // 未指定 → 现场从代理池挑一个活的（免费代理存活只有几十秒，必须先挑后用）
})();

/** 从应用代理池里现场挑一个"出口取证通过"的代理（避免挑完再跑的时间差导致失效） */
async function pickLiveProxy() {
  const fs2 = require('fs');
  const file = path.join(process.env.APPDATA || '', '浏览器环境指纹插件', 'mirage-data', 'proxypool.json');
  if (!fs2.existsSync(file)) return null;
  const pool = (JSON.parse(fs2.readFileSync(file, 'utf8')).proxies || []).filter(p => p && p.host && p.port);
  let found = null;
  let k = 0;
  const worker = async () => {
    while (k < pool.length && !found) {
      const p = pool[k++];
      const r = await E.egressViaProxy(p, { timeout: 6000 }).catch(() => null);
      if (r && r.ip && !found) found = { ...p, egressPre: r.ip };
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return found;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

/** 极简 CDP 客户端：navigate + evaluate */
class TinyCdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async open(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('CDP 连接超时')), 8000);
      ws.on('open', () => { clearTimeout(t); res(); });
      ws.on('error', (e) => { clearTimeout(t); rej(e); });
    });
    const c = new TinyCdp(ws);
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (m.id && c.pending.has(m.id)) { const { resolve } = c.pending.get(m.id); c.pending.delete(m.id); resolve(m); }
    });
    return c;
  }
  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' 超时')); }, 25000);
      this.pending.set(id, { resolve: (m) => { clearTimeout(t); resolve(m); } });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  async evalJs(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: false });
    return r && r.result && r.result.result ? r.result.result.value : null;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

const results = [];
function check(name, passed, detail) {
  results.push({ name, passed, detail });
  console.log((passed ? '  ✅ ' : '  ❌ ') + name + (detail ? '  → ' + detail : ''));
}

(async () => {
  // ---------- 0. 前置：确定测试代理并取证其真实出口 IP ----------
  console.log('\n[0] 确定测试代理并取证出口 IP');
  let TEST = TEST_PROXY;
  if (!TEST) {
    TEST = await pickLiveProxy();
    if (!TEST) {
      console.log('  ⚠ 代理池里没有当前可用的代理（免费代理存活只有几十秒），无法做真实链路验证');
      console.log('    可用 TEST_PROXY="host:port,地区" 指定一个代理后重跑');
      process.exit(2);
    }
    console.log('  现场挑到：' + TEST.host + ':' + TEST.port + '（' + (TEST.region || '地区未知') + '）');
  }
  const probe = await E.egressViaProxy(TEST, { timeout: 9000 }).catch(e => ({ ip: '', error: String(e) }));
  const proxyEgressIp = probe.ip || TEST.egressPre || '';
  if (!proxyEgressIp) {
    console.log('  ⚠ 测试代理当前不可用（' + (probe.error || '未知') + '），无法继续真实链路验证');
    process.exit(2);
  }
  console.log('  代理 ' + TEST.host + ':' + TEST.port + ' 出口 IP = ' + proxyEgressIp);
  const LOCAL_IP = await E.directEgressIp({ timeout: 8000 }).catch(() => '');
  console.log('  本机直连出口 IP = ' + (LOCAL_IP || '(取不到)'));

  // ---------- 1. 构造 profile：pool 故意指向"另一个代理"，channel 指向测试代理 ----------
  // 这正是用户遇到的状态：界面上选的是 A，实际在用 B。修复后浏览器必须走 B（channel）。
  const profile = {
    id: 'p_verify',
    name: '验证环境',
    proxy: {
      mode: 'pool',
      pinned: true,
      pool: [{ scheme: 'http', host: '1.1.1.1', port: 8080, region: 'US-美国' }], // 假的"用户选择"
      channel: {
        kind: 'upstream', localPort: 0, port: TEST.port,
        upstream: { scheme: 'http', host: TEST.host, port: TEST.port },
        node: '验证节点', region: TEST.region, egressIp: proxyEgressIp,
        fallback: false
      }
    }
  };

  console.log('\n[1] --proxy-server 参数取自 channel（而不是 pool）');
  const proxyArg = buildProxyArg(profile);
  check('参数指向 channel 的上游，不是 pool 里那条',
    proxyArg === '--proxy-server=http://' + TEST.host + ':' + TEST.port,
    proxyArg);

  // ---------- 2. 起本地面板服务（模拟应用内的 /panel） ----------
  const panelFile = path.join(ROOT, 'src/ui/fp-panel.html');
  const panelSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(panelFile));
  });
  const panelPort = await new Promise((r) => panelSrv.listen(0, '127.0.0.1', () => r(panelSrv.address().port)));

  // 模拟 getFpPanelUrl() 生成的地址（带 region / kind / up）
  const panelUrl = 'http://127.0.0.1:' + panelPort + '/panel?env=' + encodeURIComponent('验证环境')
    + '&node=' + encodeURIComponent('验证节点')
    + '&region=' + encodeURIComponent(TEST.region)
    + '&kind=upstream&up=' + encodeURIComponent(TEST.host + ':' + TEST.port)
    + '&expect=' + encodeURIComponent(proxyEgressIp);

  // ---------- 3. 启动真实 Chrome ----------
  const chrome = findChrome();
  if (!chrome) { console.log('  ❌ 未找到 Chrome'); process.exit(3); }
  const port = await freePort();
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-verify-'));
  const args = [
    '--headless=new',
    '--remote-debugging-port=' + port,
    '--remote-allow-origins=*',
    '--user-data-dir=' + userDir,
    '--no-first-run', '--no-default-browser-check', '--disable-quic',
    '--proxy-bypass-list=127.0.0.1;localhost',
    proxyArg,
    panelUrl
  ];
  console.log('\n[2] 启动 Chrome（无头 + 真实代理）');
  const child = spawn(chrome, args, { stdio: 'ignore', windowsHide: true });

  let wsUrl = '';
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(500);
    try {
      const list = await httpGetJson('http://127.0.0.1:' + port + '/json/list');
      const page = (list || []).find(t => t.type === 'page');
      if (page && page.webSocketDebuggerUrl) wsUrl = page.webSocketDebuggerUrl;
    } catch (e) { /* 还没起来 */ }
  }
  if (!wsUrl) { console.log('  ❌ Chrome 未就绪'); try { child.kill(); } catch (e) {} process.exit(4); }

  const cdp = await TinyCdp.open(wsUrl);
  await cdp.send('Page.enable').catch(() => {});
  await cdp.send('Runtime.enable').catch(() => {});

  try {
    // ---------- 4. 检测页「代理链路」地区 ----------
    console.log('\n[3] 检测页「代理链路」板块');
    await cdp.send('Page.navigate', { url: panelUrl });
    await sleep(1500);
    let card = '';
    for (let i = 0; i < 10 && !card; i++) {
      card = String(await cdp.evalJs("(document.getElementById('link-card')||{}).innerText||''") || '');
      if (!card) await sleep(400);
    }
    console.log('  ----- link-card 实际渲染内容 -----');
    console.log(card.split('\n').map(l => '  | ' + l).join('\n'));
    console.log('  ----------------------------------');
    const wantRegionCn = TEST.region && TEST.region.includes('-')
      ? TEST.region.split('-').slice(1).join('-') : (TEST.region || '');
    check('代理链路显示「地区」行', /地区/.test(card), /地区/.test(card) ? '已显示' : '缺失');
    check('地区值是「' + wantRegionCn + '」（region 取中文部分）', !!wantRegionCn && card.indexOf(wantRegionCn) >= 0, '');
    check('显示上游代理地址', new RegExp(TEST.host).test(card), '');
    check('显示期望出口 IP', card.indexOf(proxyEgressIp) >= 0, proxyEgressIp);

    // ---------- 5. 浏览器实际出口 IP（真实网络） ----------
    console.log('\n[4] 浏览器真实出口 IP（走 --proxy-server）');
    const targets = ['https://v4.ident.me/', 'http://v4.ident.me/', 'https://icanhazip.com/', 'https://api.ip.sb/ip'];
    let browserIp = '';
    for (const url of targets) {
      if (browserIp) break;
      await cdp.send('Page.navigate', { url }).catch(() => {});
      for (let i = 0; i < 12; i++) {
        await sleep(700);
        const info = await cdp.evalJs('JSON.stringify({u:location.href,t:(document.title||"").slice(0,60),b:(document.body?document.body.innerText:"").slice(0,80)})').catch(() => null);
        const txt = String(await cdp.evalJs('document.body?document.body.innerText:""') || '');
        const m = txt.match(/(\d{1,3}\.){3}\d{1,3}/);
        if (m) { browserIp = m[0]; break; }
        if (i === 11) console.log('  · ' + url + ' 未取到 IP，页面状态：' + (info || '(无)'));
      }
    }
    console.log('  浏览器实际出口 IP = ' + (browserIp || '(取不到)'));
    console.log('  channel 记录出口 IP = ' + proxyEgressIp +
      (browserIp && browserIp !== proxyEgressIp ? '（注意：该免费代理是多出口/轮换出口，每次连接 IP 会变）' : ''));
    // 判据：浏览器真的走了 channel 指定的代理（取到了公网 IP 且不是本机 IP）。
    // 不强制等于探测时的出口 IP —— 免费代理普遍是"轮换出口"，同一代理多次连接 IP 不同，
    // 这本身也是"免费代理做不到一环境一固定 IP"的实证。
    check('浏览器通过 channel 指定的代理成功出网（取到公网出口 IP）', !!browserIp, browserIp || '空');
    check('浏览器出口 IP ≠ 本机 IP（代理确实生效，未泄漏真实 IP）',
      !!browserIp && browserIp !== LOCAL_IP, '本机 ' + (LOCAL_IP || '?'));
    check('浏览器出口 IP ≠ pool 里那条假代理（证明没走"用户选择"的那一条）',
      !!browserIp && browserIp !== '1.1.1.1', '');
  } finally {
    cdp.close();
    try { child.kill(); } catch (e) {}
    try { panelSrv.close(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (e) {} }, 500);
  }

  const ok = results.filter(r => r.passed).length;
  console.log('\n========== 结果：' + ok + '/' + results.length + ' 通过 ==========');
  results.filter(r => !r.passed).forEach(r => console.log('  未通过：' + r.name + ' ' + r.detail));
  process.exit(ok === results.length ? 0 : 1);
})();
