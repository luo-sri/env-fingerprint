/**
 * 隔离验证订阅：临时目录启动内置内核 → 探活节点 → 取证出口 IP → 实测 Google/ChatGPT。
 * 不碰应用数据目录（除只读订阅 URL 外无副作用）。
 */
'use strict';
const path = require('path');
const os = require('os');
const fs = require('fs');
const net = require('net');
const tls = require('tls');

const ROOT = path.join(__dirname, '..', '..');
const { fetchSubscription, parseSubscription } = require(path.join(ROOT, 'src/controller/subscription.js'));
const { ProxyCore } = require(path.join(ROOT, 'src/controller/proxy-core.js'));
const E = require(path.join(ROOT, 'src/controller/egress.js'));

// 订阅地址从环境变量读取：**绝不要在仓库里硬编码真实订阅链接**（含 token，泄露即可被盗用）
//   PowerShell:  $env:MIRAGE_TEST_SUB_URL='https://你的机场/api/v1/client/subscribe?token=xxx'; node tests/integration/verify-subscription-core.js
const SUB_URL = process.env.MIRAGE_TEST_SUB_URL || '';
if (!SUB_URL) {
  console.log('跳过：未设置 MIRAGE_TEST_SUB_URL（本脚本需要你自己的订阅链接，不要写进仓库）');
  process.exit(0);
}
const quiet = { info() {}, warn() {}, error() {} };

/** 经本地代理端口真实 GET 一个 https 页面 */
function httpsViaLocal(localPort, host, p, timeout) {
  return new Promise((resolve) => {
    const t = timeout || 12000;
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const hard = setTimeout(() => done({ ok: false, err: '超时' }), t + 800);
    const sock = net.connect(localPort, '127.0.0.1');
    sock.setTimeout(t, () => done({ ok: false, err: '超时' }));
    sock.on('error', (e) => done({ ok: false, err: e.code || String(e) }));
    sock.on('connect', () => {
      sock.write('CONNECT ' + host + ':443 HTTP/1.1\r\nHost: ' + host + ':443\r\n\r\n');
      let raw = Buffer.alloc(0);
      const onData = (d) => {
        raw = Buffer.concat([raw, d]);
        const i = raw.indexOf('\r\n\r\n');
        if (i < 0) { if (raw.length > 4096) done({ ok: false, err: '响应过大' }); return; }
        const head = raw.slice(0, i).toString('latin1');
        if (!/^HTTP\/1\.[01] 200/.test(head)) { clearTimeout(hard); done({ ok: false, err: head.split('\r\n')[0] }); return; }
        sock.removeListener('data', onData);
        sock.pause();
        const rest = raw.slice(i + 4);
        if (rest.length) sock.unshift(rest);
        const ts = tls.connect({ socket: sock, servername: host }, () => {
          ts.write('GET ' + p + ' HTTP/1.1\r\nHost: ' + host + '\r\nUser-Agent: Mozilla/5.0 Chrome/126\r\nAccept: */*\r\nConnection: close\r\n\r\n');
        });
        let body = '';
        ts.on('data', (d2) => { body += d2.toString('utf8'); });
        ts.on('end', () => {
          clearTimeout(hard);
          const m = body.match(/^HTTP\/1\.[01] (\d{3})/);
          done({ ok: !!(m && /^[23]/.test(m[1])), status: m ? m[1] : '?', sent: body.length });
        });
        ts.on('error', (e) => { clearTimeout(hard); done({ ok: false, err: e.code || String(e) }); });
      };
      sock.on('data', onData);
    });
  });
}

(async () => {
  console.log('本机直连出口 IP：', await E.directEgressIp({ timeout: 8000 }).catch(() => '?'));
  console.log('\n[1] 拉取订阅 ...');
  const text = await fetchSubscription(SUB_URL);
  const parsed = parseSubscription(text);
  console.log('    节点数：' + parsed.nodes.length);
  if (!parsed.nodes.length) { console.log('    ❌ 订阅无节点'); process.exit(1); }
  const types = {};
  parsed.nodes.forEach(n => { types[n.type] = (types[n.type] || 0) + 1; });
  console.log('    协议分布：', types);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-verify-'));
  const core = new ProxyCore(quiet, tmp);
  console.log('\n[2] 启动内置内核（临时目录 ' + tmp + '）...');
  const r = await core.start(text);
  console.log('    内核已启动，mixed-port = ' + r.mixedPort);

  const nodes = core.getNodes() || [];
  console.log('\n[3] 节点并行探活（每个 3s）...');
  const probed = await core.probeNodes(nodes.slice(0, 40), 3000, 8);
  console.log('    探活通过 ' + probed.length + '/' + Math.min(40, nodes.length) + ' 个');
  probed.slice(0, 8).forEach(x => console.log('      ' + x.delay + 'ms  ' + x.name));

  if (!probed.length) { console.log('    ❌ 没有可用节点'); await core.stop().catch(() => {}); process.exit(1); }

  console.log('\n[4] 切到最快节点并取证出口 IP ...');
  await core.switchEnvNode('main-group', probed[0].name).catch(() => {});
  const egress = await core.egressIpViaPort(r.mixedPort, 15000).catch(() => '');
  console.log('    出口 IP = ' + (egress || '(取不到)'));

  console.log('\n[5] 实测海外站点（经内核出口）');
  const local = await E.directEgressIp({ timeout: 8000 }).catch(() => '');
  const sites = [['www.google.com', '/generate_204'], ['chatgpt.com', '/'], ['www.youtube.com', '/'], ['github.com', '/']];
  let okCount = 0;
  for (const [h, p] of sites) {
    const res = await httpsViaLocal(r.mixedPort, h, p, 12000);
    if (res.ok) okCount++;
    console.log('    ' + (res.ok ? '✅' : '❌') + ' ' + h + '  ' + (res.ok ? ('HTTP ' + res.status) : (res.err || '')));
  }

  console.log('\n========== 结论 ==========');
  console.log('出口 IP 已改变：' + (egress && egress !== local ? '是（' + local + ' → ' + egress + '）' : '否'));
  console.log('海外站点 ' + okCount + '/' + sites.length + ' 可达');
  await core.stop().catch(() => {});
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(okCount > 0 ? 0 : 1);
})();
