/**
 * egress.js — 出口 IP 取证模块
 *
 * 目的：判定"代理是否真正生效"的唯一可信依据 = 通过该代理链访问公网 IP 回显服务，
 *       拿到的 IP 必须等于代理/节点 IP，且不等于本机真实 IP。
 *
 * 为什么不能只用 CONNECT 200 判断：
 *   - 大量代理 CONNECT 成功但不真正转发（或返回假 200），
 *   - fake-ip 模式下 CONNECT 200 也可能是假成功。
 *   必须走完 TLS + HTTP GET 读到真实回显内容才算"可用"。
 *
 * 关键实现细节（踩坑记录）：
 *   - CONNECT 响应头可能与 TLS ServerHello 在同一个 TCP 包到达，
 *     必须把响应头之后的剩余字节 unshift 回 socket，否则 TLS 握手丢数据 → 永远拿不到 IP。
 *   - 多个回显服务 fallback，避免单服务被墙/限流导致误判。
 */
'use strict';

const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const dns = require('dns');
const { normalizeProxyScheme } = require('../shared/proxy-schemes');

const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

// IP 回显服务（纯文本返回，最省事；按成功率排序）
// 默认只用前 2 个：多个服务 fallback 会成倍拉长"代理不可用"时的判定时间
// （每个不可用代理最多 2 × 6s，避免 5 个服务 × 8s = 40s 的卡顿）
const IP_SERVICES = [
  // 国内可达优先：判断"本机真实出口 IP"这一步不能依赖被墙的服务，
  // 否则 localIp 恒为空 → 启动时的"出口是否等于本机"校验直接失效（真实 IP 泄漏无法被发现）
  { host: 'myip.ipip.net', path: '/' },
  { host: 'v4.ident.me', path: '/' },
  { host: 'api.ip.sb', path: '/ip' },
  { host: 'icanhazip.com', path: '/' },
  { host: 'ipv4.icanhazip.com', path: '/' },
  { host: 'api.ipify.org', path: '/' },
  { host: 'ifconfig.me', path: '/ip' }
];
// 代理出口取证专用纯 IPv4 回显源（与浏览器页面内 getEgressIpFast 同源同序，避免出口 NAT 池/不同源导致“IP 不一致”误判）
const PROXY_IP_SERVICES = [
  { host: 'v4.ident.me', path: '/' },
  { host: 'api.ipify.org', path: '/' },
  { host: 'ipv4.icanhazip.com', path: '/' },
  { host: 'api.ip.sb', path: '/ip' }
];
const DEFAULT_SERVICES = IP_SERVICES.slice(0, 2);

function pickIp(text) {
  const m = String(text || '').match(/\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/);
  if (!m) return '';
  const parts = m[1].split('.').map(x => Number(x));
  return parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? m[1] : '';
}

/** 在已建立的隧道 socket 上完成 TLS + HTTP GET，返回响应正文 */
function httpsGetOverSocket(socket, host, path, timeout) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; resolve(v); };
    let tlsSock;
    const timer = setTimeout(() => { try { tlsSock && tlsSock.destroy(); } catch (e) {} finish(''); }, timeout || 12000);
    try {
      tlsSock = tls.connect({ socket, servername: net.isIP(host) ? undefined : host }, () => {
        tlsSock.write(
          'GET ' + path + ' HTTP/1.1\r\nHost: ' + host +
          '\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)\r\nAccept: */*\r\nConnection: close\r\n\r\n'
        );
      });
      let buf = '';
      tlsSock.on('data', (d) => { buf += d.toString('utf8'); });
      tlsSock.on('end', () => { clearTimeout(timer); finish(buf); });
      tlsSock.on('close', () => { clearTimeout(timer); finish(buf); });
      tlsSock.on('error', () => { clearTimeout(timer); finish(''); });
    } catch (e) {
      clearTimeout(timer);
      finish('');
    }
  });
}

/** 从 HTTP 响应正文取 body（去掉响应头 + chunked 处理） */
function bodyOf(raw) {
  if (!raw) return '';
  const idx = raw.indexOf('\r\n\r\n');
  if (idx < 0) return raw;
  let body = raw.slice(idx + 4);
  if (/transfer-encoding:\s*chunked/i.test(raw.slice(0, idx))) {
    // 简易 chunked 解码
    let out = '';
    let rest = body;
    while (rest.length) {
      const m = /^([0-9a-fA-F]+)\r\n/.exec(rest);
      if (!m) break;
      const len = parseInt(m[1], 16);
      if (!len) break;
      out += rest.slice(m[0].length, m[0].length + len);
      rest = rest.slice(m[0].length + len + 2);
    }
    return out;
  }
  return body;
}

/**
 * 通过 HTTP/HTTPS 代理的 CONNECT 隧道获取出口 IP
 * @returns {Promise<{ip:string, error?:string}>}
 */
function egressViaHttpProxy(proxy, opts) {
  const o = opts || {};
  const timeout = o.timeout || 12000;
  const services = o.services || DEFAULT_SERVICES;
  const deadline = Date.now() + timeout;
  const auth = proxy.username
    ? 'Basic ' + Buffer.from(proxy.username + ':' + (proxy.password || '')).toString('base64')
    : '';
  let lastError = '';

  const isHttpsProxy = String(proxy.scheme || 'http').toLowerCase() === 'https';
  // servername 不能是 IP（Node TLS 会对 IP 形式的 SNI 告警/拒绝）
  const proxySni = net.isIP(proxy.host) ? undefined : proxy.host;

  const tryOne = (svc) => new Promise((resolve) => {
    const left = Math.max(2500, deadline - Date.now());
    let settled = false;
    let absTimer = null;
    let sock = null;
    const finish = (v) => {
      if (settled) return; settled = true;
      if (absTimer) clearTimeout(absTimer);
      try { sock && sock.destroy(); } catch (e) {}
      resolve(v);
    };
    // 绝对上限（不可被数据活动重置）：socket 的 idle 超时只要有 1 个字节到达就会重置，
    // 遇到"细水长流"或先静默后挂起的代理会无限延长 → 必须再压一层绝对计时器
    absTimer = setTimeout(() => finish({ ip: '', error: '超时' }), left);
    const onConnected = () => {
      let head = 'CONNECT ' + svc.host + ':443 HTTP/1.1\r\nHost: ' + svc.host + ':443\r\nProxy-Connection: Keep-Alive\r\n';
      if (auth) head += 'Proxy-Authorization: ' + auth + '\r\n';
      sock.write(head + '\r\n');

      let raw = Buffer.alloc(0);
      const onData = (d) => {
        raw = Buffer.concat([raw, d]);
        const idx = raw.indexOf('\r\n\r\n');
        if (idx < 0) {
          if (raw.length > 8192) { finish({ ip: '', error: 'CONNECT 响应超长' }); }
          return;
        }
        const headText = raw.slice(0, idx).toString('latin1');
        const status = /^HTTP\/1\.[01]\s+(\d{3})/.exec(headText);
        const code = status ? parseInt(status[1]) : 0;
        if (code !== 200) {
          finish({ ip: '', error: 'CONNECT ' + code + (code === 407 ? '（需要认证）' : '') });
          return;
        }
        sock.removeListener('data', onData);
        sock.setTimeout(0);
        // 关键：响应头之后的剩余字节必须推回流，交给 TLS 层
        const rest = raw.slice(idx + 4);
        if (rest.length) sock.unshift(rest);
        httpsGetOverSocket(sock, svc.host, svc.path, Math.max(2500, deadline - Date.now())).then((resp) => {
          const ip = pickIp(bodyOf(resp));
          finish(ip ? { ip } : { ip: '', error: '回显无 IP' });
        });
      };
      sock.on('data', onData);
    };

    // scheme=https 是 HTTPS 代理：客户端需先用 TLS 连上代理服务器，再在加密通道里发 CONNECT。
    // rejectUnauthorized:false 仅针对"客户端→代理服务器"这一段连接（兼容自签/内网证书的 HTTPS 代理）；
    // 隧道内目标网站的 TLS（httpsGetOverSocket）仍走 Node 默认严格证书校验。
    sock = isHttpsProxy
      ? tls.connect({ host: proxy.host, port: Number(proxy.port), servername: proxySni, rejectUnauthorized: false }, onConnected)
      : net.connect({ host: proxy.host, port: Number(proxy.port) }, onConnected);
    sock.setTimeout(left, () => { finish({ ip: '', error: '超时' }); });
    sock.on('error', (e) => finish({ ip: '', error: String(e.code || e.message || e) }));
    sock.on('close', () => finish({ ip: '', error: '代理连接被关闭（协议或端口可能不匹配）' }));
  });

  return (async () => {
    for (const svc of services) {
      if (Date.now() >= deadline) break;
      const r = await tryOne(svc);
      if (r.ip && IPV4_RE.test(r.ip)) return { ip: r.ip, service: svc.host };
      lastError = r.error || lastError;
    }
    return { ip: '', error: lastError || '不可用' };
  })();
}

/** SOCKS5 客户端握手（支持用户名密码认证），成功后返回 socket（已 CONNECT 到目标） */
function socks5Connect(proxy, host, port, timeout) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    const budget = timeout || 10000;
    let settled = false;
    let absTimer = null;
    const finish = (err) => {
      if (settled) return; settled = true;
      if (absTimer) clearTimeout(absTimer);
      if (err) { try { sock.destroy(); } catch (e) {} resolve({ error: err }); }
      else resolve({ socket: sock });
    };
    // 与 HTTP 隧道同理：idle 超时会被数据活动重置，必须加绝对上限
    absTimer = setTimeout(() => finish('SOCKS5 超时'), budget);
    sock.setTimeout(budget, () => finish('SOCKS5 超时'));
    sock.on('error', (e) => finish(String(e.code || e.message || e)));
    sock.on('close', () => finish('SOCKS5 连接被关闭（协议可能不匹配）'));
    sock.connect(Number(proxy.port), proxy.host, () => {
      const needAuth = !!proxy.username;
      sock.write(Buffer.from(needAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
      let stage = 'methods';
      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        if (stage === 'methods') {
          if (buf.length < 2) return;
          const method = buf[1];
          buf = buf.slice(2);
          if (method === 0x00) {
            stage = 'connect';
            sendConnect();
          } else if (method === 0x02 && needAuth) {
            stage = 'auth';
            const u = Buffer.from(proxy.username, 'utf8');
            const p = Buffer.from(proxy.password || '', 'utf8');
            sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          } else {
            finish('SOCKS5 认证方式不支持');
          }
          return;
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const ok = buf[1] === 0x00;
          buf = buf.slice(2);
          if (!ok) { finish('SOCKS5 认证失败'); return; }
          stage = 'connect';
          sendConnect();
          return;
        }
        if (stage === 'connect') {
          if (buf.length < 4) return;
          if (buf[1] !== 0x00) { finish('SOCKS5 CONNECT 失败 code=' + buf[1]); return; }
          const atyp = buf[3];
          const need = atyp === 0x01 ? 10 : atyp === 0x03 ? 7 + buf[4] : 22;
          if (buf.length < need) return;
          sock.removeListener('data', onData);
          sock.setTimeout(0);
          const rest = buf.slice(need);
          if (rest.length) sock.unshift(rest);
          finish(null);
        }
      };
      const sendConnect = () => {
        const hostBuf = Buffer.from(host, 'ascii');
        sock.write(Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf,
          Buffer.from([(port >> 8) & 0xff, port & 0xff])
        ]));
      };
      sock.on('data', onData);
    });
  });
}

/** 通过 SOCKS5 代理获取出口 IP */
async function egressViaSocks5(proxy, opts) {
  const timeout = (opts && opts.timeout) || 12000;
  const services = (opts && opts.services) || DEFAULT_SERVICES;
  const deadline = Date.now() + timeout;
  let lastError = '';
  for (const svc of services) {
    if (Date.now() >= deadline) break;
    const left = Math.max(2500, deadline - Date.now());
    const r = await socks5Connect(proxy, svc.host, 443, left);
    if (r.error) { lastError = r.error; continue; }
    const resp = await httpsGetOverSocket(r.socket, svc.host, svc.path, Math.max(2500, deadline - Date.now()));
    const ip = pickIp(bodyOf(resp));
    if (ip && IPV4_RE.test(ip)) return { ip, service: svc.host };
    lastError = '回显无 IP';
  }
  return { ip: '', error: lastError || '不可用' };
}

/**
 * SOCKS4 / SOCKS4A 客户端握手（成功后返回已 CONNECT 到目标的 socket）。
 *  - socks4 ：无密码认证，用户名框内容作为 USERID；域名在客户端 dns.lookup 解析成 IPv4 放入 IP 字段。
 *  - socks4a：纯 IPv4 目标直接填 IP；域名目标 IP 字段填 0.0.0.1（0.0.0.x）+ USERID\0 + 目标域名\0，交给代理解析。
 */
function socks4Connect(proxy, host, port, timeout) {
  const is4a = String(proxy && proxy.scheme || '').toLowerCase() === 'socks4a';
  const budget = timeout || 10000;
  const targetHost = String(host || '').trim();
  return new Promise((resolve) => {
    let settled = false;
    let absTimer = null;
    let sock = null;
    const finish = (err) => {
      if (settled) return; settled = true;
      if (absTimer) clearTimeout(absTimer);
      if (err) {
        if (sock) { try { sock.destroy(); } catch (e) {} }
        resolve({ error: err });
      } else {
        resolve({ socket: sock });
      }
    };

    absTimer = setTimeout(() => finish(is4a ? 'SOCKS4A 超时' : 'SOCKS4 超时'), budget);

    const connectWithTarget = (ipBytes, domainBuf) => {
      if (settled) return;
      const s = new net.Socket();
      sock = s;
      const userBuf = Buffer.from(String(proxy.username || ''), 'utf8');
      const head = Buffer.alloc(8);
      head[0] = 0x04; head[1] = 0x01; // VN=4, CD=CONNECT
      head.writeUInt16BE(Number(port), 2);
      ipBytes.copy(head, 4);
      const parts = [head, userBuf, Buffer.from([0x00])];
      if (domainBuf) parts.push(domainBuf, Buffer.from([0x00]));
      const req = Buffer.concat(parts);

      s.setTimeout(budget, () => finish(is4a ? 'SOCKS4A 超时' : 'SOCKS4 超时'));
      s.on('error', (e) => finish(String(e.code || e.message || e)));
      s.on('close', () => finish('SOCKS4 连接被关闭（协议可能不匹配）'));
      s.connect(Number(proxy.port), proxy.host, () => {
        s.write(req);
      });

      let buf = Buffer.alloc(0);
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        if (buf.length < 8) return;
        const code = buf[1];
        if (code !== 0x5a) { finish('SOCKS4 CONNECT 失败 code=' + code); return; }
        s.removeListener('data', onData);
        s.setTimeout(0);
        const rest = buf.slice(8);
        if (rest.length) s.unshift(rest);
        finish(null);
      };
      s.on('data', onData);
    };

    if (net.isIPv4(targetHost)) {
      connectWithTarget(Buffer.from(targetHost.split('.').map(Number)), null);
    } else if (is4a && targetHost) {
      // socks4a 域名模式（含非 IPv4 字面量）：0.0.0.1 + 域名
      connectWithTarget(Buffer.from([0, 0, 0, 1]), Buffer.from(targetHost, 'utf8'));
    } else {
      dns.lookup(targetHost, { family: 4 }, (err, address) => {
        if (settled) return;
        if (err || !address) { finish('SOCKS4 DNS 解析失败: ' + String((err && err.code) || err || '')); return; }
        connectWithTarget(Buffer.from(String(address).split('.').map(Number)), null);
      });
    }
  });
}

/** 通过 SOCKS4 / SOCKS4A 代理获取出口 IP */
async function egressViaSocks4(proxy, opts) {
  const timeout = (opts && opts.timeout) || 12000;
  const services = (opts && opts.services) || DEFAULT_SERVICES;
  const deadline = Date.now() + timeout;
  let lastError = '';
  for (const svc of services) {
    if (Date.now() >= deadline) break;
    const left = Math.max(2500, deadline - Date.now());
    const r = await socks4Connect(proxy, svc.host, 443, left);
    if (r.error) { lastError = r.error; continue; }
    const resp = await httpsGetOverSocket(r.socket, svc.host, svc.path, Math.max(2500, deadline - Date.now()));
    const ip = pickIp(bodyOf(resp));
    if (ip && IPV4_RE.test(ip)) return { ip, service: svc.host };
    lastError = '回显无 IP';
  }
  return { ip: '', error: lastError || '不可用' };
}

/** 本机真实公网 IP（直连，无代理）—— 用于判断"是否泄漏真实 IP" */
function directEgressIp(opts) {
  const timeout = (opts && opts.timeout) || 5000;
  // 并行查（原实现串行 3 个源、每个 8s，最坏 24s 且国内常全失败）：
  // 任一源返回即结束，总上限 = timeout + 600ms 硬顶。
  return new Promise((resolve) => {
    let settled = false;
    let pending = IP_SERVICES.length;
    const finish = (ip) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      resolve(ip || '');
    };
    const hard = setTimeout(() => finish(''), timeout + 600);
    IP_SERVICES.forEach((svc) => {
      let called = false;
      const done = (ip) => {
        if (called) return;
        called = true;
        pending--;
        if (ip) finish(ip);
        else if (pending === 0) finish('');
      };
      try {
        const req = https.get({
          hostname: svc.host, path: svc.path, timeout,
          headers: { 'User-Agent': 'Mozilla/5.0', 'Connection': 'close' }
        }, (res) => {
          let b = '';
          res.on('data', (c) => b += c);
          res.on('end', () => done(pickIp(b)));
        });
        req.on('timeout', () => { req.destroy(); done(''); });
        req.on('error', () => done(''));
      } catch (e) { done(''); }
    });
  });
}

// 本机真实公网 IP 缓存（10 分钟，带并发去重）：
// 主进程启动校验、通道直连型节点判定都依赖它，旧实现两处各自查一次，
// 首次启动时串行等两个 5s 超时是"启动慢"的来源之一。
const localIpCache = { ip: '', at: 0, inflight: null };

/**
 * 带缓存的本机真实公网 IP（直连，无代理）
 * @param {{timeout?:number, ttlMs?:number, force?:boolean}} opts
 * @returns {Promise<string>} IPv4 或空字符串
 */
function localPublicIp(opts) {
  const o = opts || {};
  const ttl = o.ttlMs == null ? 10 * 60 * 1000 : o.ttlMs;
  const now = Date.now();
  if (!o.force && localIpCache.ip && now - localIpCache.at < ttl) return Promise.resolve(localIpCache.ip);
  if (!o.force && localIpCache.inflight) return localIpCache.inflight;
  const p = directEgressIp({ timeout: o.timeout || 5000 }).then((ip) => {
    if (ip) { localIpCache.ip = ip; localIpCache.at = Date.now(); }
    if (localIpCache.inflight === p) localIpCache.inflight = null;
    return ip || '';
  }).catch(() => {
    if (localIpCache.inflight === p) localIpCache.inflight = null;
    return '';
  });
  localIpCache.inflight = p;
  return p;
}

/**
 * 统一出口 IP 查询（按代理协议自动选择实现）
 * @param {{scheme?:string,host:string,port:number,username?:string,password?:string}} proxy
 * @returns {Promise<{ip:string, error?:string, service?:string}>}
 */
async function egressViaProxy(proxy, opts) {
  if (!proxy || !proxy.host || !proxy.port) return { ip: '', error: '代理参数缺失' };
  const rawScheme = String(proxy.scheme || 'http').toLowerCase();
  const scheme = normalizeProxyScheme(rawScheme) || rawScheme;

  const timeout = (opts && opts.timeout) || 12000;
  let run;
  if (scheme === 'socks5' || scheme === 'socks5h') {
    run = egressViaSocks5(proxy, opts);
  } else if (scheme === 'socks4' || scheme === 'socks4a') {
    run = egressViaSocks4(proxy, opts);
  } else if (scheme === 'http' || scheme === 'https') {
    run = egressViaHttpProxy(proxy, opts);
  } else {
    return { ip: '', error: '不支持的代理协议：' + rawScheme };
  }

  // 兜底硬上限：内部已按服务逐个计时，但多服务叠加仍可能超出 timeout。
  // 调用方（chrome:launch / 检测代理 / 批量巡检）await 时必须保证"一定有返回"。
  let timer = null;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ip: '', error: '超时（硬上限）', timedOut: true }), timeout + 800);
  });
  try {
    return await Promise.race([run, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 并行出口 IP 取证（同一代理同时问多个回显服务，谁先返回有效 IPv4 用谁）。
 *
 * 为什么需要：单一回显服务经某些节点可能被限流/不可达，串行重试会拖满整个超时预算，
 * 导致"节点其实能上 Google，却被误判为不可用"（用户反馈新建环境选订阅节点总提示 IP 不可用）。
 * 并行竞速把"可用节点"的判定时间压到最快服务的 RTT，失败时总耗时仍受绝对 deadline 约束。
 */
function egressViaProxyParallel(proxy, opts) {
  const o = opts || {};
  const timeout = o.timeout || 8000;
  const services = (o.services || PROXY_IP_SERVICES).slice(0, 4);
  return new Promise((resolve) => {
    let settled = false;
    let pending = services.length;
    let lastError = '';
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      resolve(r);
    };
    const hard = setTimeout(() => finish({ ip: '', error: lastError || '超时' }), timeout + 500);
    if (!pending) return finish({ ip: '', error: '无可用回显服务' });
    services.forEach((svc) => {
      let called = false;
      const done = (r) => {
        if (called) return;
        called = true;
        pending--;
        if (r && r.ip && IPV4_RE.test(r.ip)) return finish({ ip: r.ip, service: svc.host });
        if (r && r.error) lastError = r.error;
        if (pending === 0) finish({ ip: '', error: lastError || '不可用' });
      };
      try {
        Promise.resolve(egressViaProxy(proxy, Object.assign({}, o, { timeout, services: [svc] })))
          .then(done, (e) => done({ ip: '', error: String(e) }));
      } catch (e) { done({ ip: '', error: String(e) }); }
    });
  });
}

module.exports = {
  IP_SERVICES,
  PROXY_IP_SERVICES,
  pickIp,
  bodyOf,
  httpsGetOverSocket,
  egressViaHttpProxy,
  egressViaSocks5,
  egressViaSocks4,
  egressViaProxy,
  egressViaProxyParallel,
  directEgressIp,
  localPublicIp,
  socks5Connect,
  socks4Connect
};
