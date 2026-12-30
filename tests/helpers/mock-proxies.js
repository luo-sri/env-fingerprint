/**
 * mock-proxies.js — 纯 Node 本地多协议代理 mock（供集成测试使用，不依赖外网/openssl）
 *
 * 包含：
 *  - 纯 Node crypto + DER 现场生成的自签 TLS 证书（不写任何文件）；
 *  - HTTPS 回显目标（返回固定 IPv4 文本，模拟公网 IP 回显服务）；
 *  - TCP 字节回显服务（验证隧道建立后的双向字节透传）；
 *  - HTTP / HTTPS 代理 mock（支持 Proxy-Authorization Basic 校验、CONNECT 隧道、明文绝对 URI）；
 *  - SOCKS5 代理 mock（支持免认证与 RFC1929 用户名密码认证，记录 ATYP 与目标域名/IP）；
 *  - SOCKS4 / SOCKS4A 代理 mock（解析 USERID 与 0.0.0.x + 域名后缀，记录收到的域名）；
 *  - 协议不匹配时立即 destroy socket（TCP RST），模拟真实代理收到错误协议头时的行为。
 */
'use strict';

const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

let cachedCert = null;

/** 纯 Node 生成自签证书 PEM（CN=localhost，含 SAN，仅测试用） */
function getSelfSignedCert() {
  if (cachedCert) return cachedCert;
  const dlen = (l) => {
    if (l < 128) return Buffer.from([l]);
    const b = Buffer.alloc(4);
    b.writeUInt32BE(l >>> 0, 0);
    let i = 0;
    while (i < 3 && b[i] === 0) i++;
    return Buffer.concat([Buffer.from([0x80 | (4 - i)]), b.subarray(i)]);
  };
  const tlv = (tag, buf) => Buffer.concat([Buffer.from([tag]), dlen(buf.length), buf]);
  const seq = (b) => tlv(0x30, b);
  const set = (b) => tlv(0x31, b);
  const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
  const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
  const utc = (d) => {
    const p = (n) => String(n).padStart(2, '0');
    const s = p(d.getUTCFullYear() % 100) + p(d.getUTCMonth() + 1) + p(d.getUTCDate())
      + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z';
    return tlv(0x17, Buffer.from(s, 'ascii'));
  };
  const alg = seq(Buffer.concat([oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), tlv(0x05, Buffer.alloc(0))]));
  const name = (cn) => seq(set(seq(Buffer.concat([oid([0x55, 0x04, 0x03]), utf8(cn)]))));

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Date.now();
  const san = seq(Buffer.concat([
    tlv(0x82, Buffer.from('localhost')),
    tlv(0x82, Buffer.from('test.local')),
    tlv(0x82, Buffer.from('echo.test.local')),
    tlv(0x87, Buffer.from([127, 0, 0, 1]))
  ]));
  const exts = tlv(0xa3, seq(seq(Buffer.concat([oid([0x55, 0x1d, 0x11]), tlv(0x04, san)]))));
  const tbs = seq(Buffer.concat([
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, crypto.randomBytes(16)),
    alg,
    name('Mirage Mock CA'),
    seq(Buffer.concat([utc(new Date(now - 86400000)), utc(new Date(now + 10 * 365 * 86400000))])),
    name('localhost'),
    publicKey.export({ type: 'spki', format: 'der' }),
    exts
  ]));
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = seq(Buffer.concat([tbs, alg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig]))]));
  const cert = '-----BEGIN CERTIFICATE-----\n' + certDer.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n';
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  cachedCert = { cert, key };
  return cachedCert;
}

/** 统一服务器句柄：跟踪连接，close() 时销毁所有 socket 确保进程能自然退出 */
function makeHandle(server, extra) {
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  return Object.assign({
    port: null,
    server,
    sockets,
    close() {
      for (const s of sockets) { try { s.destroy(); } catch (e) {} }
      sockets.clear();
      return new Promise((resolve) => {
        try { server.close(() => resolve()); } catch (e) { resolve(); }
      });
    }
  }, extra || {});
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/** TCP 字节回显目标：收到什么原样吐回 */
async function startEchoTcpServer() {
  const srv = net.createServer((s) => { s.on('error', () => {}); s.pipe(s); });
  const port = await listen(srv);
  return makeHandle(srv, { port });
}

/** HTTPS 回显目标：返回固定 body（默认合法 IPv4，供 pickIp 提取） */
async function startHttpsEchoTarget(bodyText) {
  const { cert, key } = getSelfSignedCert();
  const body = bodyText || '203.0.113.77';
  const srv = https.createServer({ cert, key }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body), 'Connection': 'close' });
    res.end(body);
  });
  const port = await listen(srv);
  return makeHandle(srv, { port, body });
}

function pipePair(a, b, aToBHead) {
  if (aToBHead && aToBHead.length) b.write(aToBHead);
  a.pipe(b);
  b.pipe(a);
  const kill = () => { try { a.destroy(); } catch (e) {} try { b.destroy(); } catch (e) {} };
  a.on('error', kill);
  b.on('error', kill);
  a.on('close', kill);
  b.on('close', kill);
}

function resolveDest(forwardTo, host, port) {
  if (typeof forwardTo === "function") return forwardTo(host, port);
  return forwardTo || { host, port };
}

function expectedBasic(user, pass) {
  return 'Basic ' + Buffer.from(String(user) + ':' + String(pass || '')).toString('base64');
}

/**
 * HTTP / HTTPS 代理 mock
 * @param {{tls?:boolean, username?:string, password?:string, forwardTo?:{host:string,port:number}}} opts
 */
async function startHttpProxy(opts) {
  const o = opts || {};
  const seen = [];
  const sockets = new Set();

  const handleSocket = (sock) => {
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      // 非 HTTP 文本方法开头（如 SOCKS5 的 0x05）：立即 RST 断开，模拟真实代理拒绝错误协议
      if (buf.length >= 1 && !/^(CONNECT|GET|POST|HEAD|OPTIONS|PUT|DELETE) /.test(buf.toString('latin1').slice(0, Math.min(buf.length, 8)))) {
        if (buf.length >= 4 || buf[0] < 0x20 || buf[0] === 0x05 || buf[0] === 0x04) {
          sock.destroy();
          return;
        }
      }
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buf.length > 16384) sock.destroy();
        return;
      }
      sock.removeListener('data', onData);
      const head = buf.slice(0, idx).toString('latin1');
      const rest = buf.slice(idx + 4);
      const lines = head.split('\r\n');
      const firstLine = lines[0] || '';
      const authLine = (lines.find(l => /^proxy-authorization:/i.test(l)) || '').replace(/^proxy-authorization:\s*/i, '').trim();
      const needAuth = !!o.username;
      const authOk = !needAuth || authLine === expectedBasic(o.username, o.password);

      if (needAuth && !authOk) {
        seen.push({ type: 'AUTH_FAIL', firstLine, authOk: false });
        sock.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mock"\r\nContent-Length: 0\r\n\r\n', () => sock.destroy());
        return;
      }

      if (/^CONNECT\s+/i.test(firstLine)) {
        const target = firstLine.split(/\s+/)[1] || '';
        seen.push({ type: 'CONNECT', target, authOk, restLen: rest.length });
        const dest = resolveDest(o.forwardTo, target.split(':')[0], parseInt(target.split(':')[1], 10) || 443);
        const up = net.connect({ host: dest.host, port: dest.port }, () => {
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          pipePair(sock, up, rest);
        });
        sockets.add(up);
        up.on('close', () => sockets.delete(up));
        up.on('error', () => { try { sock.destroy(); } catch (e) {} });
        return;
      }

      // 明文 HTTP（绝对 URI）：直接返回 PLAINOK，便于验证 relay 的明文直发分支
      seen.push({ type: 'PLAIN', firstLine, authOk });
      sock.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 7\r\nConnection: close\r\n\r\nPLAINOK', () => sock.end());
    };
    sock.on('data', onData);
  };

  let server;
  if (o.tls) {
    const { cert, key } = getSelfSignedCert();
    server = tls.createServer({ cert, key, rejectUnauthorized: false }, handleSocket);
    server.on('tlsClientError', (_e, s) => { try { s.destroy(); } catch (e) {} });
  } else {
    server = net.createServer(handleSocket);
  }
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  const port = await listen(server);
  return {
    scheme: o.tls ? 'https' : 'http',
    port,
    seen,
    close() {
      for (const s of sockets) { try { s.destroy(); } catch (e) {} }
      sockets.clear();
      return new Promise((resolve) => { try { server.close(() => resolve()); } catch (e) { resolve(); } });
    }
  };
}

/**
 * SOCKS5 代理 mock（支持 no-auth 与 user/pass RFC1929）
 * @param {{username?:string, password?:string, forwardTo?:{host:string,port:number}}} opts
 */
async function startSocks5Proxy(opts) {
  const o = opts || {};
  const seen = [];
  const sockets = new Set();

  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    let stage = 'greet';
    let buf = Buffer.alloc(0);
    let authUsed = false;

    const sendConnect = (atyp, host, port) => {
      seen.push({ type: 'CONNECT', atyp, host, port, authUsed });
      const dest = resolveDest(o.forwardTo, host, port);
      const up = net.connect({ host: dest.host, port: dest.port }, () => {
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        pipePair(sock, up, buf);
        buf = Buffer.alloc(0);
      });
      up.on('error', () => {
        try { sock.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); } catch (e) {}
        sock.destroy();
      });
    };

    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) { sock.destroy(); return; }
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        buf = buf.slice(2 + nMethods);
        if (o.username) {
          sock.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else {
          sock.write(Buffer.from([0x05, 0x00]));
          stage = 'req';
        }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        if (buf[0] !== 0x01) { sock.destroy(); return; }
        const uLen = buf[1];
        if (buf.length < 2 + uLen + 1) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const u = buf.slice(2, 2 + uLen).toString('utf8');
        const p = buf.slice(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.slice(3 + uLen + pLen);
        if (u === o.username && p === (o.password || '')) {
          authUsed = true;
          sock.write(Buffer.from([0x01, 0x00]));
          stage = 'req';
        } else {
          seen.push({ type: 'AUTH_FAIL', username: u });
          sock.write(Buffer.from([0x01, 0x01]));
          sock.destroy();
          return;
        }
      }
      if (stage === 'req') {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05) { sock.destroy(); return; }
        const cmd = buf[1];
        const atyp = buf[3];
        let need = 0;
        let host = '';
        let headLen = 0;
        if (atyp === 0x01) { need = 4; headLen = 10; if (buf.length >= 8) host = Array.from(buf.slice(4, 8)).join('.'); }
        else if (atyp === 0x03) { const len = buf[4]; need = 1 + len; headLen = 7 + len; if (buf.length >= 5 + len) host = buf.slice(5, 5 + len).toString('utf8'); }
        else if (atyp === 0x04) { need = 16; headLen = 22; }
        else { sock.destroy(); return; }
        if (buf.length < headLen) return;
        const port = buf.readUInt16BE(headLen - 2);
        if (cmd !== 0x01) { sock.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); sock.destroy(); return; }
        stage = 'done';
        sock.removeListener('data', onData);
        buf = buf.slice(headLen);
        sendConnect(atyp, host, port);
      }
    };
    sock.on('data', onData);
  });
  const port = await listen(server);
  return {
    port,
    seen,
    close() {
      for (const s of sockets) { try { s.destroy(); } catch (e) {} }
      sockets.clear();
      return new Promise((resolve) => { try { server.close(() => resolve()); } catch (e) { resolve(); } });
    }
  };
}

/**
 * SOCKS4 / SOCKS4A 代理 mock（无密码认证，USERID 透传）
 * 对 socks4a：当 IP 为 0.0.0.x（x!=0）时读取末尾域名并记录，用域名建立连接。
 */
async function startSocks4Proxy(opts) {
  const o = opts || {};
  const seen = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 1 && buf[0] !== 0x04) { sock.destroy(); return; }
      // 至少需要 8 字节固定头 + USERID\0
      if (buf.length < 9) return;
      const userEnd = buf.indexOf(0, 8);
      if (userEnd < 0) return;
      const ipBytes = buf.slice(4, 8);
      const ipStr = Array.from(ipBytes).join('.');
      const userId = buf.slice(8, userEnd).toString('utf8');
      const isDomain = ipBytes[0] === 0 && ipBytes[1] === 0 && ipBytes[2] === 0 && ipBytes[3] !== 0;
      let domain = '';
      let headLen = userEnd + 1;
      if (isDomain) {
        const domEnd = buf.indexOf(0, headLen);
        if (domEnd < 0) return;
        domain = buf.slice(headLen, domEnd).toString('utf8');
        headLen = domEnd + 1;
      }
      const cmd = buf[1];
      const port = buf.readUInt16BE(2);
      const rest = buf.slice(headLen);
      sock.removeListener('data', onData);
      seen.push({ type: 'CONNECT', cmd, port, ip: ipStr, isDomain, domain, userId });

      const dest = o.forwardTo ? resolveDest(o.forwardTo, isDomain ? domain : ipStr, port) : (isDomain ? { host: domain, port } : { host: ipStr, port });
      const up = net.connect({ host: dest.host, port: dest.port }, () => {
        sock.write(Buffer.from([0x00, 0x5a, 0, 0, 0, 0, 0, 0]));
        pipePair(sock, up, rest);
      });
      up.on('error', () => {
        try { sock.write(Buffer.from([0x00, 0x5b, 0, 0, 0, 0, 0, 0])); } catch (e) {}
        sock.destroy();
      });
    };
    sock.on('data', onData);
  });
  const port = await listen(server);
  return {
    port,
    seen,
    close() {
      for (const s of sockets) { try { s.destroy(); } catch (e) {} }
      sockets.clear();
      return new Promise((resolve) => { try { server.close(() => resolve()); } catch (e) { resolve(); } });
    }
  };
}

module.exports = {
  getSelfSignedCert,
  startEchoTcpServer,
  startHttpsEchoTarget,
  startHttpProxy,
  startSocks5Proxy,
  startSocks4Proxy
};
