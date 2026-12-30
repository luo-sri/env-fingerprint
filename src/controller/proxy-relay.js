/**
 * proxy-relay.js — 环境级本地代理中继
 *
 * 作用：Chrome 的 --proxy-server **不支持在 URL 里带用户名密码**，遇到需要认证的
 *       住宅代理/付费代理时只能弹原生认证框（脚本无法自动填，且会阻塞页面）。
 *       本模块在 127.0.0.1 上开一个"免认证"的本地代理端口，由插件代为向上游补
 *       Proxy-Authorization / SOCKS5 认证，Chrome 只连本地端口。
 *
 * 附带收益：
 *   - 每个环境都有稳定的本地端口，便于出口 IP 取证与状态展示；
 *   - 上游协议可以是 http / https / socks5 / socks5h / socks4 / socks4a（含支持的认证），统一到本地 HTTP 代理语义。
 *
 * 只监听 127.0.0.1，不对外暴露。
 */
'use strict';

const net = require('net');
const tls = require('tls');
const { socks5Connect, socks4Connect } = require('./egress');
const { normalizeProxyScheme } = require('../shared/proxy-schemes');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

/** 解析请求头（等到 \r\n\r\n） */
function readHeaders(socket, timeoutMs, cb) {
  let buf = Buffer.alloc(0);
  let done = false;
  const timer = setTimeout(() => { if (!done) { done = true; cb(new Error('读取请求头超时')); } }, timeoutMs || 15000);
  const onData = (d) => {
    if (done) return;
    buf = Buffer.concat([buf, d]);
    const idx = buf.indexOf('\r\n\r\n');
    if (idx >= 0) {
      done = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      cb(null, buf.slice(0, idx + 4), buf.slice(idx + 4));
    } else if (buf.length > 64 * 1024) {
      done = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      cb(new Error('请求头过大'));
    }
  };
  socket.on('data', onData);
  socket.once('error', (e) => { if (!done) { done = true; clearTimeout(timer); cb(e); } });
  socket.once('close', () => { if (!done) { done = true; clearTimeout(timer); cb(new Error('连接关闭')); } });
}

/** 与上游建立到 host:port 的隧道，返回 socket */
function connectThroughUpstream(upstream, host, port, timeoutMs) {
  const scheme = normalizeProxyScheme(upstream.scheme || 'http') || 'http';
  const timeout = timeoutMs || 15000;
  const authHeader = upstream.username
    ? 'Proxy-Authorization: Basic ' + Buffer.from(upstream.username + ':' + (upstream.password || '')).toString('base64') + '\r\n'
    : '';

  if (scheme === 'socks5' || scheme === 'socks5h') {
    return socks5Connect(upstream, host, port, timeout).then(r => {
      if (r.error) throw new Error(r.error);
      return r.socket;
    });
  }
  if (scheme === 'socks4' || scheme === 'socks4a') {
    return socks4Connect(upstream, host, port, timeout).then(r => {
      if (r.error) throw new Error(r.error);
      return r.socket;
    });
  }

  // http / https 代理：发 CONNECT
  return new Promise((resolve, reject) => {
    const onConnect = () => {
      raw.write(
        'CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n' +
        (authHeader || '') + 'Proxy-Connection: Keep-Alive\r\n\r\n'
      );
    };
    // rejectUnauthorized:false 仅针对"中继→HTTPS 代理"这一段 TLS（兼容自签代理证书），不影响隧道内目标站证书校验
    const proxySni = net.isIP(upstream.host) ? undefined : upstream.host;
    const raw = scheme === 'https'
      ? tls.connect({ host: upstream.host, port: Number(upstream.port), servername: proxySni, rejectUnauthorized: false }, onConnect)
      : net.connect({ host: upstream.host, port: Number(upstream.port) }, onConnect);

    let settled = false;
    const fail = (e) => { if (settled) return; settled = true; try { raw.destroy(); } catch (_) {} reject(e); };
    raw.setTimeout(timeout, () => fail(new Error('上游代理连接超时')));
    raw.on('error', fail);

    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) { if (buf.length > 8192) fail(new Error('上游响应超长')); return; }
      const head = buf.slice(0, idx).toString('latin1');
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
      const code = m ? parseInt(m[1]) : 0;
      if (code !== 200) { fail(new Error('上游 CONNECT ' + code)); return; }
      settled = true;
      // 关键顺序：先 pause 再移除监听，否则流仍在 flowing 模式，
      // unshift 回去的字节会因为没有 data 监听器而被直接丢弃（TLS 握手数据丢失）。
      raw.pause();
      raw.removeListener('data', onData);
      raw.setTimeout(0);
      const rest = buf.slice(idx + 4);
      if (rest.length) raw.unshift(rest);
      resolve(raw);
    };
    raw.on('data', onData);
  });
}

class LocalProxyRelay {
  constructor(logger) {
    this.logger = logger;
    this.servers = new Map(); // profileId -> { server, port, upstream }
  }

  /**
   * 确保某环境存在本地中继
   * @param {string} profileId
   * @param {{scheme:string,host:string,port:number,username?:string,password?:string}} upstream
   * @param {number} preferredPort 期望端口（环境重启后保持稳定）
   */
  async ensure(profileId, upstream, preferredPort) {
    const cur = this.servers.get(profileId);
    const sig = [upstream.scheme, upstream.host, upstream.port, upstream.username, upstream.password].join('|');
    if (cur && cur.sig === sig && cur.port) return { port: cur.port, reused: true };
    if (cur) await this.close(profileId);

    const port = preferredPort || await freePort();
    const server = net.createServer((client) => this._handle(client, upstream));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    this.servers.set(profileId, { server, port, upstream, sig });
    this.logger.info('本地代理中继已启动', { profileId, port, upstream: upstream.host + ':' + upstream.port });
    return { port, reused: false };
  }

  _handle(client, upstream) {
    client.on('error', () => {});
    readHeaders(client, 15000, (err, headBuf, rest) => {
      if (err) { try { client.destroy(); } catch (e) {} return; }
      const head = headBuf.toString('latin1');
      const firstLine = head.split('\r\n')[0] || '';
      const m = /^([A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]$/.exec(firstLine);

      if (!m) {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const method = m[1];
      const target = m[2];

      if (method === 'CONNECT') {
        let host = '';
        let portStr = '';
        if (target.startsWith('[')) {
          const close = target.indexOf(']');
          host = close > 0 ? target.slice(1, close) : target;
          portStr = close > 0 && target[close + 1] === ':' ? target.slice(close + 2) : '';
        } else {
          const parts = target.split(':');
          host = parts[0];
          portStr = parts[1] || '';
        }
        const port = parseInt(portStr) || 443;
        connectThroughUpstream(upstream, host, port)
          .then((up) => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (rest.length) up.write(rest);
            up.pipe(client);
            client.pipe(up);
            const closeBoth = () => { try { up.destroy(); } catch (e) {} try { client.destroy(); } catch (e) {} };
            up.on('error', closeBoth);
            client.on('error', closeBoth);
            up.on('close', closeBoth);
            client.on('close', closeBoth);
          })
          .catch((e) => {
            this.logger.warn('中继隧道建立失败', { upstream: upstream.host + ':' + upstream.port, target, err: String(e.message || e) });
            try { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (e2) {}
          });
        return;
      }

      // 明文 HTTP：目标是绝对 URI（http://host/path）
      const um = /^http:\/\/([^/:]+)(?::(\d+))?(\/.*)?$/i.exec(target);
      if (!um) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
      const host = um[1];
      const port = parseInt(um[2]) || 80;
      const pathOnly = um[3] || '/';
      const scheme = normalizeProxyScheme(upstream.scheme || 'http') || 'http';

      const pipeBoth = (up) => {
        up.pipe(client);
        client.pipe(up);
        const closeBoth = () => { try { up.destroy(); } catch (e) {} try { client.destroy(); } catch (e) {} };
        up.on('error', closeBoth);
        client.on('error', closeBoth);
        up.on('close', closeBoth);
        client.on('close', closeBoth);
      };

      if (scheme === 'http' || scheme === 'https') {
        // 明文 HTTP 走"绝对 URI 直发上游"，不必 CONNECT（部分代理只允许 CONNECT 443）
        const auth = upstream.username
          ? 'Proxy-Authorization: Basic ' + Buffer.from(upstream.username + ':' + (upstream.password || '')).toString('base64') + '\r\n'
          : '';
        const onConn = () => {
          // 认证头必须插在请求头结束前（head 末尾是 \r\n\r\n，直接拼接会落到 body 位置导致 407）
          const headNoEnd = head.slice(0, -4);
          const newHead = headNoEnd.replace(firstLine, method + ' ' + target + ' HTTP/1.1') + '\r\n' + (auth || '') + '\r\n';
          up.write(newHead);
          if (rest.length) up.write(rest);
          pipeBoth(up);
        };
        // rejectUnauthorized:false 仅针对到 HTTPS 代理服务器这一跳的自签证书容错
        const proxySni = net.isIP(upstream.host) ? undefined : upstream.host;
        const up = scheme === 'https'
          ? tls.connect({ host: upstream.host, port: Number(upstream.port), servername: proxySni, rejectUnauthorized: false }, onConn)
          : net.connect({ host: upstream.host, port: Number(upstream.port) }, onConn);
        up.setTimeout(15000, () => { try { up.destroy(); } catch (e) {} try { client.end('HTTP/1.1 504 Gateway Timeout\r\n\r\n'); } catch (e) {} });
        up.on('error', () => { try { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (e) {} });
        return;
      }

      // SOCKS5 / SOCKS5H / SOCKS4 / SOCKS4A 上游：先建隧道，再把请求改写为 origin-form
      const newHead = head.replace(firstLine, method + ' ' + pathOnly + ' HTTP/1.1');
      connectThroughUpstream(upstream, host, port)
        .then((up) => {
          up.write(newHead);
          if (rest.length) up.write(rest);
          pipeBoth(up);
        })
        .catch(() => { try { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch (e) {} });
    });
  }

  get(profileId) {
    const s = this.servers.get(profileId);
    return s ? { port: s.port, upstream: s.upstream } : null;
  }

  async close(profileId) {
    const s = this.servers.get(profileId);
    if (!s) return;
    this.servers.delete(profileId);
    await new Promise((resolve) => { try { s.server.close(() => resolve()); } catch (e) { resolve(); } });
  }

  async closeAll() {
    for (const id of [...this.servers.keys()]) await this.close(id);
  }
}

module.exports = { LocalProxyRelay, connectThroughUpstream };
