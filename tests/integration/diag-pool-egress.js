/**
 * 诊断脚本：对当前代理池里的每个代理做"出口 IP 取证 + 能否访问 Google 实测"。
 * 目的：给用户一份硬证据，说明为什么"换了环境/IP 出口 IP 还是同一个、海外 0/9"。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const https = require('https');
const net = require('net');
const tls = require('tls');

const ROOT = path.join(__dirname, '..', '..');
const E = require(path.join(ROOT, 'src/controller/egress.js'));

const DATA = path.join(process.env.APPDATA, '浏览器环境指纹插件', 'mirage-data');
const pool = JSON.parse(fs.readFileSync(path.join(DATA, 'proxypool.json'), 'utf8')).proxies || [];

/** 通过代理隧道真实 GET 一个 https 页面，返回 { ok, status, bodyLen, err } */
function httpsViaProxy(px, targetHost, targetPath, timeout) {
  return new Promise((resolve) => {
    const t = Math.max(4000, timeout || 9000);
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const hard = setTimeout(() => done({ ok: false, err: '超时' }), t + 500);
    const sock = net.connect(px.port, px.host);
    sock.setTimeout(t, () => done({ ok: false, err: '超时' }));
    sock.on('error', (e) => done({ ok: false, err: e.code || String(e) }));
    sock.on('connect', () => {
      sock.write('CONNECT ' + targetHost + ':443 HTTP/1.1\r\nHost: ' + targetHost + ':443\r\n\r\n');
      let raw = Buffer.alloc(0);
      const onData = (d) => {
        raw = Buffer.concat([raw, d]);
        const i = raw.indexOf('\r\n\r\n');
        if (i < 0) { if (raw.length > 4096) done({ ok: false, err: '响应过大' }); return; }
        const head = raw.slice(0, i).toString('latin1');
        if (!/^HTTP\/1\.[01] 200/.test(head)) {
          clearTimeout(hard);
          done({ ok: false, err: head.split('\r\n')[0] });
          return;
        }
        sock.removeListener('data', onData);
        sock.pause();
        const rest = raw.slice(i + 4);
        if (rest.length) sock.unshift(rest);
        const ts = tls.connect({ socket: sock, servername: targetHost }, () => {
          ts.write('GET ' + targetPath + ' HTTP/1.1\r\nHost: ' + targetHost +
            '\r\nUser-Agent: Mozilla/5.0 Chrome/120\r\nAccept: */*\r\nConnection: close\r\n\r\n');
        });
        let body = '';
        ts.on('data', (d2) => { body += d2.toString('utf8'); });
        ts.on('end', () => {
          clearTimeout(hard);
          const m = body.match(/^HTTP\/1\.[01] (\d{3})/);
          done({ ok: !!(m && m[1] === '200'), status: m ? m[1] : '?', bodyLen: body.length });
        });
        ts.on('error', (e) => { clearTimeout(hard); done({ ok: false, err: e.code || String(e) }); });
      };
      sock.on('data', onData);
    });
  });
}

(async () => {
  console.log('本机直连出口 IP：', await E.directEgressIp({ timeout: 8000 }).catch(() => '(获取失败)'));
  console.log('代理池总数：', pool.length, '\n');

  const rows = [];
  const CONC = 5;
  let idx = 0;
  const worker = async () => {
    while (idx < pool.length) {
      const px = pool[idx++];
      const t0 = Date.now();
      const egr = await E.egressViaProxy(px, { timeout: 7000 }).catch(() => ({ ip: '', error: '异常' }));
      let google = { ok: false, status: '', err: '' };
      if (egr.ip) google = await httpsViaProxy(px, 'www.google.com', '/generate_204', 9000);
      rows.push({
        proxy: px.host + ':' + px.port,
        region: px.region || '-',
        egress: egr.ip || ('✗ ' + (egr.error || '无')),
        google: google.ok ? '✓ 200' : ('✗ ' + (google.status || google.err || '')),
        ms: Date.now() - t0
      });
      process.stdout.write('.');
    }
  };
  await Promise.all(Array.from({ length: CONC }, () => worker()));
  console.log('\n');

  rows.sort((a, b) => (a.google.startsWith('✓') ? -1 : 1) - (b.google.startsWith('✓') ? -1 : 1));
  const w = (s, n) => String(s).padEnd(n, ' ');
  console.log(w('代理', 24), w('标称地区', 10), w('真实出口 IP', 20), w('Google', 16), '耗时');
  console.log('-'.repeat(84));
  for (const r of rows) console.log(w(r.proxy, 24), w(r.region, 10), w(r.egress, 20), w(r.google, 16), r.ms + 'ms');

  const okCount = rows.filter(r => r.google.startsWith('✓')).length;
  const exits = [...new Set(rows.map(r => r.egress))];
  console.log('\n汇总：' + rows.length + ' 个代理里，能访问 Google 的 ' + okCount + ' 个');
  console.log('不同出口 IP 数量：' + exits.length + ' 个 →', exits.join(' | '));
  const dup = {};
  rows.forEach(r => { dup[r.egress] = (dup[r.egress] || 0) + 1; });
  const shared = Object.entries(dup).filter(([k, v]) => v > 1);
  if (shared.length) {
    console.log('\n⚠ 多个不同代理共用同一个出口 IP（这就是"换了 IP 出口还是同一个"的原因）：');
    shared.forEach(([ip, n]) => console.log('   ' + ip + ' ← ' + n + ' 个代理共用'));
  }
  process.exit(0);
})();
