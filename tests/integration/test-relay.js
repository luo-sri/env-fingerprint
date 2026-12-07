'use strict';
/**
 * 中继测试：LocalProxyRelay
 *
 * 验收点（这是"需要认证的付费/住宅代理能不能用"的关键链路）：
 *   1. Chrome 连本地中继（免认证） → 中继自动向上游补 Proxy-Authorization；
 *   2. CONNECT 隧道：本地返回 200 且双向数据能通；
 *   3. 明文 HTTP 绝对 URI：中继把请求转发给上游并补认证头；
 *   4. 上游拒绝认证时，中继返回 502 而不是挂死；
 *   5. ensure() 对同一上游复用端口，换上游才换端口。
 *
 * 不依赖外网：本机起一个"假上游代理"充当验证对端。
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const { LocalProxyRelay } = require('../../src/controller/proxy-relay');

const WORK = path.join(__dirname, '..', '..', '.tmp', 'relay-test-' + Date.now());
fs.mkdirSync(WORK, { recursive: true });

const logger = { info: () => {}, warn: (m) => console.log('  [warn]', m), error: (m) => console.log('  [error]', m) };
let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) { pass++; console.log('  ✅', n, extra || ''); } else { fail++; console.log('  ❌', n, extra || ''); } };

const USER = 'user01';
const PWD = 'p@ss:word';
const EXPECT_AUTH = 'Basic ' + Buffer.from(USER + ':' + PWD).toString('base64');

/** 假上游代理：校验认证头，CONNECT 回 200 并回吐 TUNNEL-OK；绝对 URI 回 PLAINOK */
function startFakeUpstream(onSeen) {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        sock.removeListener('data', onData);
        const head = buf.slice(0, idx).toString('latin1');
        const lines = head.split('\r\n');
        const first = lines[0];
        const authLine = lines.find(l => /^proxy-authorization:/i.test(l)) || '';
        const rest = buf.slice(idx + 4);
        if (onSeen) onSeen({ first, authLine, rest: rest.length });

        const okAuth = authLine.trim() === ('Proxy-Authorization: ' + EXPECT_AUTH);
        if (!okAuth) {
          sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n');
          return;
        }
        if (/^CONNECT\s/i.test(first)) {
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          sock.write('TUNNEL-OK');
          // 回显客户端后续数据，验证双向可通
          sock.on('data', (x) => { try { sock.write('ECHO:' + x.toString()); } catch (e) {} });
          return;
        }
        if (/^[A-Z]+\s+http:\/\//i.test(first)) {
          sock.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 7\r\n\r\nPLAINOK');
          return;
        }
        sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      };
      sock.on('data', onData);
      sock.on('error', () => {});
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

/** 向中继发一段请求，收集响应（直到 quiet 毫秒无新数据） */
function talk(port, request, waitMs) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => sock.write(request));
    let out = '';
    let timer = setTimeout(done, waitMs || 1200);
    function done() {
      clearTimeout(timer);
      try { sock.destroy(); } catch (e) {}
      resolve(out);
    }
    sock.on('data', (d) => {
      out += d.toString();
      clearTimeout(timer);
      timer = setTimeout(done, 400);
    });
    sock.on('error', () => done());
    sock.on('close', () => done());
  });
}

(async () => {
  const seen = [];
  const up = await startFakeUpstream((info) => seen.push(info));
  console.log('假上游代理端口 =', up.port);

  const relay = new LocalProxyRelay(logger);

  try {
    // ---------- 1. 有认证的 HTTP 上游：CONNECT 隧道 ----------
    const r1 = await relay.ensure('p_test_a', { scheme: 'http', host: '127.0.0.1', port: up.port, username: USER, password: PWD });
    check('中继已在 127.0.0.1 起监听', r1.port > 0, 'port=' + r1.port);

    const res1 = await talk(r1.port, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n', 1500);
    check('CONNECT 返回 200 Connection Established', /200 Connection Established/.test(res1), JSON.stringify(res1.slice(0, 80)));
    check('上游收到了自动补的 Proxy-Authorization', seen.length > 0 && seen[0].authLine.trim() === ('Proxy-Authorization: ' + EXPECT_AUTH), seen[0] && seen[0].authLine);
    check('隧道数据可双向透传（收到 TUNNEL-OK）', /TUNNEL-OK/.test(res1));

    // 隧道内再发数据，验证双向
    const res1b = await new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port: r1.port }, () => sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n'));
      let out = '';
      let phase = 0;
      sock.on('data', (d) => {
        out += d.toString();
        if (phase === 0 && /TUNNEL-OK/.test(out)) { phase = 1; sock.write('PING'); }
        if (/ECHO:PING/.test(out)) { try { sock.destroy(); } catch (e) {} resolve(out); }
      });
      sock.on('error', () => resolve(out));
      setTimeout(() => { try { sock.destroy(); } catch (e) {} resolve(out); }, 2500);
    });
    check('隧道内客户端数据能到达上游并回显', /ECHO:PING/.test(res1b));

    // ---------- 2. 明文 HTTP 绝对 URI ----------
    const res2 = await talk(r1.port, 'GET http://example.com/x HTTP/1.1\r\nHost: example.com\r\n\r\n', 1500);
    check('明文 HTTP 请求经中继转发成功', /PLAINOK/.test(res2), JSON.stringify(res2.slice(0, 80)));

    // ---------- 3. 端口复用 ----------
    const r1b = await relay.ensure('p_test_a', { scheme: 'http', host: '127.0.0.1', port: up.port, username: USER, password: PWD });
    check('同一上游复用同一端口', r1b.port === r1.port && r1b.reused === true, r1b.port + ' vs ' + r1.port);
    const r2 = await relay.ensure('p_test_b', { scheme: 'http', host: '127.0.0.1', port: up.port, username: USER, password: PWD });
    check('不同环境分配不同端口（一环境一入口）', r2.port !== r1.port, r1.port + ' / ' + r2.port);

    // ---------- 4. 认证错误 → 502，不挂死 ----------
    const bad = await relay.ensure('p_test_c', { scheme: 'http', host: '127.0.0.1', port: up.port, username: USER, password: 'wrong' });
    const t0 = Date.now();
    const res3 = await talk(bad.port, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n', 3000);
    const cost = Date.now() - t0;
    check('上游拒绝认证时返回 502（不是挂死）', /502/.test(res3), JSON.stringify(res3.slice(0, 60)) + ' 耗时 ' + cost + 'ms');
    check('失败在 5 秒内返回（不会让浏览器长时间白屏）', cost < 5000, cost + 'ms');

    // ---------- 5. 上游不可达 → 502 ----------
    const dead = await relay.ensure('p_test_d', { scheme: 'http', host: '127.0.0.1', port: 1, username: '', password: '' });
    const res4 = await talk(dead.port, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n', 6000);
    check('上游不可达时返回 502', /502/.test(res4), JSON.stringify(res4.slice(0, 60)));

    // ---------- 6. 关闭后端口释放 ----------
    await relay.close('p_test_a');
    check('close 后 get() 返回 null', relay.get('p_test_a') === null);
  } catch (e) {
    console.log('测试异常：', String(e && e.stack || e));
    fail++;
  } finally {
    try { await relay.closeAll(); } catch (e) {}
    try { up.srv.close(); } catch (e) {}
    console.log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
    setTimeout(() => process.exit(fail === 0 ? 0 : 1), 300);
  }
})();
