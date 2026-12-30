'use strict';
/**
 * test-manual-proxy-protocols.js — 6 种代理协议端到端集成测试（纯 Node，本地 mock）
 *
 * 运行：node tests/integration/test-manual-proxy-protocols.js
 *
 * 覆盖：
 *  1. egressViaProxy 出口 IP 取证：http / https / socks5 / socks5h / socks4 / socks4a，
 *     免认证与认证（Basic / SOCKS5 RFC1929 / SOCKS4 USERID）分组验证；
 *     socks5h / socks4a 断言目标域名确实交给代理解析（域名后缀 / ATYP=0x03，而非本地解析）；
 *     https 断言客户端先 TLS 连接代理服务器（自签证书）再 CONNECT。
 *  2. LocalProxyRelay：6 种上游协议逐一建立本地免认证中继，验证 CONNECT 200 + 双向字节透传，
 *     并验证带认证上游由中继自动补认证、以及明文 HTTP 绝对 URI 分支（origin-form / 直发上游）。
 *  3. 协议故意选错（HTTP↔SOCKS5 互连）必须快速失败返回（远小于 12s 超时），而非卡死。
 *
 * 证书说明：仅本测试进程设置 NODE_TLS_REJECT_UNAUTHORIZED=0，用于信任本地自签 HTTPS 回显目标；
 *           生产代码 egress.js 对目标网站的证书校验未被改动。
 */

// 放在 require 业务模块之前（Node 在每次 TLS 握手时读取该环境变量）
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const net = require('net');
const http = require('http');
const { egressViaProxy, socks4Connect } = require('../../src/controller/egress');
const { LocalProxyRelay } = require('../../src/controller/proxy-relay');
const {
  startEchoTcpServer,
  startHttpsEchoTarget,
  startHttpProxy,
  startSocks5Proxy,
  startSocks4Proxy
} = require('../helpers/mock-proxies');

const EXPECT_IP = '203.0.113.77';
const ECHO_DOMAIN = 'echo.test.local';

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('  ✓', name, detail || '');
  } else {
    fail++;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  ✗', name, detail || '');
  }
}

const logger = { info() {}, warn() {}, error() {} };

/** 通过本地中继 CONNECT 目标并验证双向字节透传 */
function relayConnectCheck(relayPort, connectHost, connectPort, marker, timeoutMs) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: relayPort });
    let stage = 'head';
    let buf = '';
    const t = setTimeout(() => done({ ok: false, error: 'relay CONNECT 超时' }), timeoutMs || 9000);
    function done(r) {
      clearTimeout(t);
      try { sock.destroy(); } catch (e) {}
      resolve(r);
    }
    sock.on('connect', () => {
      sock.write('CONNECT ' + connectHost + ':' + connectPort + ' HTTP/1.1\r\nHost: ' + connectHost + ':' + connectPort + '\r\n\r\n');
    });
    sock.on('error', (e) => done({ ok: false, error: String(e.code || e.message) }));
    sock.on('close', () => { if (stage !== 'done') done({ ok: false, error: '连接被提前关闭: ' + buf.slice(0, 80) }); });
    sock.on('data', (d) => {
      if (stage === 'head') {
        buf += d.toString('latin1');
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const statusLine = buf.slice(0, idx).split('\r\n')[0];
        const extra = Buffer.from(buf.slice(idx + 4), 'latin1');
        if (!/^HTTP\/1\.[01]\s+200/.test(statusLine)) { done({ ok: false, error: '状态非200: ' + statusLine }); return; }
        stage = 'body';
        sock.write(marker);
        if (extra.length) checkEcho(extra);
        return;
      }
      if (stage === 'body') {
        checkEcho(d);
      }
    });
    let echoed = Buffer.alloc(0);
    function checkEcho(d) {
      echoed = Buffer.concat([echoed, d]);
      if (echoed.length >= Buffer.byteLength(marker)) {
        stage = 'done';
        done({ ok: echoed.toString('utf8').slice(0, marker.length) === marker, received: echoed.toString('utf8') });
      }
    }
  });
}

/** 通过本地中继发明文 HTTP 绝对 URI */
function relayPlainHttpCheck(relayPort, timeoutMs, useIpHost) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: relayPort });
    const targetHost = useIpHost ? '127.0.0.1' : 'plain.test';
    let out = '';
    const t = setTimeout(() => done(), timeoutMs || 9000);
    function done() {
      clearTimeout(t);
      try { sock.destroy(); } catch (e) {}
      resolve(out);
    }
    sock.on('connect', () => {
      sock.write('GET http://' + targetHost + '/hello HTTP/1.1\r\nHost: ' + targetHost + '\r\nConnection: close\r\n\r\n');
    });
    sock.on('data', (d) => { out += d.toString('utf8'); if (out.includes('PLAINOK')) done(); });
    sock.on('error', done);
    sock.on('close', done);
  });
}

async function listenPlainHttp() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 7, 'Connection': 'close' });
    res.end('PLAINOK');
  });
  const socks = new Set();
  srv.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); });
  const port = await new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', () => res(srv.address().port)); });
  return {
    port,
    close() {
      for (const s of socks) s.destroy();
      return new Promise((r) => srv.close(() => r()));
    }
  };
}

async function main() {
  const cleanupFns = [];
  const relays = [];
  const track = (obj) => { cleanupFns.push(() => obj.close()); return obj; };

  const watchdog = setTimeout(() => {
    console.error('全局看门狗超时退出');
    process.exit(2);
  }, 150000);
  watchdog.unref();

  try {
    const httpsTarget = track(await startHttpsEchoTarget(EXPECT_IP));
    const echoTcp = track(await startEchoTcpServer());
    const plainHttp = track(await listenPlainHttp());
    const toHttpsTarget = () => ({ host: '127.0.0.1', port: httpsTarget.port });
    const relayRoute = (h, p) => p === 80 ? { host: '127.0.0.1', port: plainHttp.port } : { host: '127.0.0.1', port: echoTcp.port };

    console.log('\n[1] 各协议出口 IP 取证（egressViaProxy，本地 TLS 回显目标）');

    const proxyMocks = {};
    // http / https
    for (const scheme of ['http', 'https']) {
      proxyMocks[scheme] = {
        plain: track(await startHttpProxy({ tls: scheme === 'https', forwardTo: toHttpsTarget })),
        auth: track(await startHttpProxy({ tls: scheme === 'https', username: 'user_' + scheme, password: 'p@ss:word', forwardTo: toHttpsTarget }))
      };
    }
    // socks5 / socks5h
    for (const scheme of ['socks5', 'socks5h']) {
      proxyMocks[scheme] = {
        plain: track(await startSocks5Proxy({ forwardTo: toHttpsTarget })),
        auth: track(await startSocks5Proxy({ username: 'user_' + scheme, password: 'p@ss:word', forwardTo: toHttpsTarget }))
      };
    }
    // socks4 / socks4a（认证模型：无密码，用户名作为 USERID）
    for (const scheme of ['socks4', 'socks4a']) {
      proxyMocks[scheme] = {
        plain: track(await startSocks4Proxy({ forwardTo: toHttpsTarget })),
        auth: track(await startSocks4Proxy({ forwardTo: toHttpsTarget }))
      };
    }

    for (const scheme of ['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a']) {
      const svcHost = scheme === 'socks4' ? '127.0.0.1' : ECHO_DOMAIN;
      const services = [{ host: svcHost, path: '/' }];

      // 免认证
      {
        const m = proxyMocks[scheme].plain;
        const t0 = Date.now();
        const r = await egressViaProxy({ scheme, host: '127.0.0.1', port: m.port, username: '', password: '' }, { timeout: 7000, services });
        check(scheme + ' 免认证出口取证', r.ip === EXPECT_IP, 'got=' + JSON.stringify(r) + ' ' + (Date.now() - t0) + 'ms');
        // 协议细节断言
        const last = m.seen[m.seen.length - 1];
        if (scheme === 'socks5' || scheme === 'socks5h') {
          check(scheme + ' 使用 ATYP=0x03 域名交给代理解析', last && last.atyp === 3 && last.host === ECHO_DOMAIN, JSON.stringify(last));
        } else if (scheme === 'socks5h' || scheme === 'socks4a') {
          check(scheme + ' 域名在代理端解析（0.0.0.x + 域名后缀）', last && last.isDomain && last.domain === ECHO_DOMAIN, JSON.stringify(last));
        } else if (scheme === 'socks4') {
          check('socks4 使用 IPv4 字段（本地解析）', last && !last.isDomain && last.ip === '127.0.0.1', JSON.stringify(last));
        } else {
          check(scheme + ' CONNECT 目标与 TLS 代理连接正确', last && last.type === 'CONNECT' && last.target === svcHost + ':443', JSON.stringify(last));
        }
      }

      // 带认证 / USERID
      {
        const m = proxyMocks[scheme].auth;
        const username = 'user_' + scheme;
        const password = scheme === 'socks4' || scheme === 'socks4a' ? '' : 'p@ss:word';
        const r = await egressViaProxy({ scheme, host: '127.0.0.1', port: m.port, username, password }, { timeout: 7000, services });
        check(scheme + (scheme.startsWith('socks4') ? ' USERID 传递取证' : ' 带账号密码认证取证'), r.ip === EXPECT_IP, 'got=' + JSON.stringify(r));
        const last = m.seen[m.seen.length - 1];
        if (scheme.startsWith('socks4')) {
          check(scheme + ' USERID 内容正确', last && last.userId === username, JSON.stringify(last));
        } else if (scheme === 'http' || scheme === 'https') {
          check(scheme + ' 代理端确认 Basic 认证通过', last && last.authOk === true, JSON.stringify(last));
        } else {
          check(scheme + ' 代理端确认 RFC1929 认证通过', last && last.authUsed === true, JSON.stringify(last));
        }
      }
    }

    // socks4 客户端本地 dns.lookup 域名解析分支（localhost → 127.0.0.1）
    {
      const m = proxyMocks.socks4.plain;
      const before = m.seen.length;
      const r = await socks4Connect({ scheme: 'socks4', host: '127.0.0.1', port: m.port, username: 'uid_lookup' }, 'localhost', 443, 5000);
      check('socks4Connect 对 localhost 走本地 dns.lookup 并返回 socket', !r.error && !!r.socket, r.error || 'ok');
      if (r.socket) r.socket.destroy();
      const last = m.seen[m.seen.length - 1];
      check('socks4 localhost 解析后 IP 字段为 IPv4', m.seen.length > before && last && last.ip === '127.0.0.1' && last.userId === 'uid_lookup', JSON.stringify(last));
    }

    // 错误密码负向校验（证明 mock 确实在强制认证）
    {
      const rHttp = await egressViaProxy({ scheme: 'http', host: '127.0.0.1', port: proxyMocks.http.auth.port, username: 'user_http', password: 'wrong' }, { timeout: 5000, services: [{ host: ECHO_DOMAIN, path: '/' }] });
      check('http 错误密码被拒绝（非误报成功）', !rHttp.ip, rHttp.error || '');
      const rS5 = await egressViaProxy({ scheme: 'socks5', host: '127.0.0.1', port: proxyMocks.socks5.auth.port, username: 'user_socks5', password: 'wrong' }, { timeout: 5000, services: [{ host: ECHO_DOMAIN, path: '/' }] });
      check('socks5 错误密码被拒绝（非误报成功）', !rS5.ip, rS5.error || '');
    }

    console.log('\n[2] LocalProxyRelay 本地中继隧道（CONNECT 200 + 字节透传 + 明文 HTTP 分支）');
    for (const scheme of ['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a']) {
      const isS4 = scheme === 'socks4' || scheme === 'socks4a';
      const upstream = isS4
        ? { scheme, host: '127.0.0.1', port: proxyMocks[scheme].auth.port, username: 'relay_uid', password: '' }
        : { scheme, host: '127.0.0.1', port: proxyMocks[scheme].auth.port, username: 'user_' + scheme, password: 'p@ss:word' };
      // 让 relay 的转发目标指向 echoTcp / plainHttp：替换对应 mock 的 forwardTo 不方便（闭包内 const o），
      // 这里为 relay 单独起一组 forwardTo=relayRoute 的 mock。
      let m;
      if (scheme === 'http' || scheme === 'https') m = track(await startHttpProxy({ tls: scheme === 'https', username: upstream.username, password: upstream.password, forwardTo: relayRoute }));
      else if (scheme === 'socks5' || scheme === 'socks5h') m = track(await startSocks5Proxy({ username: upstream.username, password: upstream.password, forwardTo: relayRoute }));
      else m = track(await startSocks4Proxy({ forwardTo: relayRoute }));
      upstream.port = m.port;

      const relay = new LocalProxyRelay(logger);
      relays.push(relay);
      const { port: localPort } = await relay.ensure('test-' + scheme, upstream, 0);
      const marker = 'TUNNEL-BYTES-' + scheme.toUpperCase() + '-OK';
      // socks4 由客户端本地 dns.lookup，故 CONNECT 使用可解析的 127.0.0.1；socks4a/socks5 等交给代理端解析用域名
      const relayTargetHost = scheme === 'socks4' ? '127.0.0.1' : 'passthrough.local';
      const rc = await relayConnectCheck(localPort, relayTargetHost, 443, marker, 10000);
      check(scheme + ' 中继 CONNECT 200 且双向透传字节', rc.ok, rc.ok ? marker : rc.error);
      if (scheme === 'socks4a') {
        check('socks4a 中继将 CONNECT 域名透传给代理解析', m.seen.some(x => x.isDomain && x.domain === 'passthrough.local'));
      }
      if (!isS4) {
        // 验证中继确实向上游传了认证（隧道建立后标记透传成功已间接证明 authOk，直接看 seen 里无 AUTH_FAIL）
        check(scheme + ' 中继向上游补认证未被拒', !m.seen.some(x => x.type === 'AUTH_FAIL'));
      }
      // socks4 本地解析 plain.test 不存在，明文 HTTP 测试对 socks4 用 127.0.0.1 作为目标 host
      const plainOut = await relayPlainHttpCheck(localPort, 10000, scheme === 'socks4');
      check(scheme + ' 中继明文 HTTP 绝对 URI 分支返回 PLAINOK', /^HTTP\/1\.1 200/.test(plainOut) && plainOut.includes('PLAINOK'), plainOut.split('\r\n')[0]);
    }

    console.log('\n[3] 故意选错协议：必须快速失败返回（<12s），不得卡死');
    const s5Port = proxyMocks.socks5.plain.port;
    const httpPort = proxyMocks.http.plain.port;
    const httpsPort = proxyMocks.https.plain.port;

    {
      const t0 = Date.now();
      const r = await egressViaProxy({ scheme: 'http', host: '127.0.0.1', port: s5Port }, { timeout: 8000, services: [{ host: ECHO_DOMAIN, path: '/' }, { host: '127.0.0.1', path: '/' }] });
      const dt = Date.now() - t0;
      check('把 SOCKS5 当 HTTP 测：快速返回失败', !r.ip && dt < 10000, '耗时 ' + dt + 'ms, err=' + r.error);
    }
    {
      const t0 = Date.now();
      const r = await egressViaProxy({ scheme: 'socks5', host: '127.0.0.1', port: httpPort }, { timeout: 8000, services: [{ host: ECHO_DOMAIN, path: '/' }, { host: '127.0.0.1', path: '/' }] });
      const dt = Date.now() - t0;
      check('把 HTTP 当 SOCKS5 测：快速返回失败', !r.ip && dt < 10000, '耗时 ' + dt + 'ms, err=' + r.error);
    }
    {
      // 把 HTTPS 代理当明文 HTTP 测：TLS 握手字节发到明文 CONNECT，立即断开
      const t0 = Date.now();
      const r = await egressViaProxy({ scheme: 'http', host: '127.0.0.1', port: httpsPort }, { timeout: 8000, services: [{ host: ECHO_DOMAIN, path: '/' }, { host: '127.0.0.1', path: '/' }] });
      const dt = Date.now() - t0;
      check('把 HTTPS 代理当明文 HTTP 测：快速返回失败', !r.ip && dt < 10000, '耗时 ' + dt + 'ms, err=' + r.error);
    }
  } finally {
    for (const r of relays) { try { await r.closeAll(); } catch (e) {} }
    for (const fn of cleanupFns.reverse()) { try { await fn(); } catch (e) {} }
  }

  console.log('\n========================================');
  console.log('结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (failures.length) {
    for (const f of failures) console.log('  FAIL: ' + f);
  }
  console.log('========================================');
  process.exitCode = fail > 0 ? 1 : 0;
}

main().catch((e) => {
  console.error('集成测试未捕获异常：', e);
  process.exit(1);
});
