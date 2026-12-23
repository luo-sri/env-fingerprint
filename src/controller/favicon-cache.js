/**
 * favicon-cache.js — 官方站点图标抓取 + 本地缓存
 *
 * 检测页的站点图标统一走本模块：
 *   1) 先读本地缓存（<dataDir>/favicon-cache/<key>.bin + .json），命中直接返回（毫秒级）；
 *   2) 未命中时经环境代理端口（port / up）抓取：
 *        a. 站点自己的 /favicon.ico 与 /apple-touch-icon.png（官方图标，优先）
 *        b. Google s2 favicons 服务、DuckDuckGo 图标服务（官方图标聚合，兜底）
 *   3) 校验确实是图片（按魔数识别 ico/png/jpeg/gif/webp/svg，拒绝 HTML 错误页），写入缓存。
 * 每个 key 并发去重，避免检测页同时加载多个相同图标时重复抓取。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');

const MAX_BYTES = 512 * 1024;
const CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const inflight = new Map();

function parseProxy(port, up) {
  const pnum = parseInt(port, 10);
  if (pnum > 0 && pnum <= 65535) return { host: '127.0.0.1', port: pnum };
  if (up && /^[^\s:]+:\d+$/.test(String(up))) {
    const i = String(up).lastIndexOf(':');
    return { host: String(up).slice(0, i), port: parseInt(String(up).slice(i + 1), 10) };
  }
  return null;
}

function decodeChunked(buf) {
  const parts = [];
  let pos = 0;
  while (pos < buf.length) {
    const lineEnd = buf.indexOf('\r\n', pos);
    if (lineEnd < 0) break;
    const sizeLine = buf.slice(pos, lineEnd).toString('latin1').split(';')[0].trim();
    const size = parseInt(sizeLine, 16);
    if (!size || isNaN(size)) break;
    const start = lineEnd + 2;
    const end = Math.min(buf.length, start + size);
    parts.push(buf.slice(start, end));
    pos = end + 2;
  }
  return Buffer.concat(parts);
}

function parseResponse(buf) {
  const idx = buf.indexOf('\r\n\r\n');
  if (idx < 0) return { error: 'no headers' };
  const head = buf.slice(0, idx).toString('latin1');
  const lines = head.split('\r\n');
  const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(lines[0] || '');
  if (!m) return { error: 'bad status' };
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].indexOf(':');
    if (c > 0) headers[lines[i].slice(0, c).trim().toLowerCase()] = lines[i].slice(c + 1).trim();
  }
  let body = buf.slice(idx + 4);
  if (/chunked/i.test(headers['transfer-encoding'] || '')) body = decodeChunked(body);
  return { status: parseInt(m[1], 10), headers, body };
}

/** 发起一次 HTTP(S) GET（可经 HTTP 代理 CONNECT），返回 {status, headers, body} */
function httpGetRaw(urlStr, proxy, timeoutMs, maxBytes) {
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    let tlsSock = null;
    let hard = null;
    const limit = Math.max(MAX_BYTES, maxBytes || 0);
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (hard) clearTimeout(hard);
      try { sock && sock.destroy(); } catch (e) {}
      try { tlsSock && tlsSock.destroy(); } catch (e) {}
      resolve(r);
    };
    const timeout = Math.max(1500, timeoutMs || 4000);
    hard = setTimeout(() => finish({ error: '超时' }), timeout + 500);
    let u;
    try { u = new URL(urlStr); } catch (e) { return finish({ error: 'URL 无效' }); }
    const isHttps = u.protocol === 'https:';
    const host = u.hostname;
    const port = u.port ? parseInt(u.port, 10) : (isHttps ? 443 : 80);
    const reqPath = (proxy && !isHttps) ? urlStr : (u.pathname + u.search);
    const requestText = 'GET ' + reqPath + ' HTTP/1.1\r\n' +
      'Host: ' + u.host + '\r\n' +
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36\r\n' +
      'Accept: text/html,application/xhtml+xml,image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8\r\n' +
      'Accept-Language: zh-CN,zh;q=0.9\r\n' +
      'Accept-Encoding: identity\r\n' +
      'Connection: close\r\n\r\n';

    const send = (socket) => {
      socket.write(requestText);
      const chunks = [];
      let total = 0;
      let done = false;
      const finishResp = () => {
        if (done) return;
        done = true;
        finish(parseResponse(Buffer.concat(chunks)));
      };
      socket.on('data', (d) => {
        total += d.length;
        if (total > limit) { finish({ error: '响应过大' }); return; }
        chunks.push(d);
      });
      socket.on('end', finishResp);
      socket.on('close', finishResp);
      socket.on('error', (e) => finish({ error: String((e && (e.code || e.message)) || e) }));
    };

    const startTls = (socket) => {
      try {
        tlsSock = tls.connect({ socket, servername: host, rejectUnauthorized: false }, () => send(tlsSock));
        tlsSock.setTimeout(timeout, () => finish({ error: 'TLS 超时' }));
        tlsSock.on('error', (e) => finish({ error: 'TLS: ' + String((e && (e.code || e.message)) || e) }));
      } catch (e) { finish({ error: 'TLS 初始化失败' }); }
    };

    if (proxy) {
      sock = net.connect(proxy.port, proxy.host);
      sock.setTimeout(timeout, () => finish({ error: '代理连接超时' }));
      sock.on('error', (e) => finish({ error: '代理连接失败: ' + String((e && (e.code || e.message)) || e) }));
      sock.on('connect', () => {
        if (!isHttps) { send(sock); return; }
        sock.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\nProxy-Connection: Keep-Alive\r\n\r\n');
        let raw = Buffer.alloc(0);
        const onConn = (d) => {
          raw = Buffer.concat([raw, d]);
          const i = raw.indexOf('\r\n\r\n');
          if (i < 0) { if (raw.length > 8192) finish({ error: 'CONNECT 响应异常' }); return; }
          const head = raw.slice(0, i).toString('latin1');
          if (!/^HTTP\/1\.[01]\s+200/.test(head)) { finish({ error: '代理拒绝: ' + (head.split('\r\n')[0] || '') }); return; }
          sock.removeListener('data', onConn);
          sock.setTimeout(0);
          const rest = raw.slice(i + 4);
          if (rest.length) sock.unshift(rest);
          startTls(sock);
        };
        sock.on('data', onConn);
      });
    } else {
      sock = net.connect(port, host);
      sock.setTimeout(timeout, () => finish({ error: '连接超时' }));
      sock.on('error', (e) => finish({ error: String((e && (e.code || e.message)) || e) }));
      sock.on('connect', () => {
        if (isHttps) startTls(sock);
        else send(sock);
      });
    }
  });
}

/** 按文件魔数识别图片类型（拒绝 HTML 错误页） */
function sniffImage(buf) {
  if (!buf || buf.length < 16) return '';
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'image/x-icon';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.slice(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  const head = buf.slice(0, 300).toString('utf8').trim().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return '';
}

async function fetchFavicon(url, proxy, timeoutMs) {
  let cur = url;
  for (let hop = 0; hop < 3; hop++) {
    const r = await httpGetRaw(cur, proxy, timeoutMs);
    if (r.error) return { error: r.error };
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers && r.headers.location) {
      try { cur = new URL(r.headers.location, cur).href; } catch (e) { return { error: '重定向地址无效' }; }
      continue;
    }
    if (r.status !== 200) return { error: 'HTTP ' + r.status };
    const ct = sniffImage(r.body);
    if (!ct) return { error: '返回内容不是图片' };
    return { body: r.body, contentType: ct };
  }
  return { error: '重定向过多' };
}

async function firstOk(tasks) {
  return new Promise((resolve) => {
    let pending = tasks.length;
    let done = false;
    if (!pending) return resolve(null);
    tasks.forEach((p) => {
      Promise.resolve(p).then((r) => {
        if (!done && r && (r.body || r.buffer)) { done = true; resolve(r); return; }
        if (--pending === 0 && !done) resolve(null);
      }).catch(() => {
        if (--pending === 0 && !done) resolve(null);
      });
    });
  });
}

function readCache(cacheDir, key) {
  try {
    const bin = path.join(cacheDir, key + '.bin');
    const metaFile = path.join(cacheDir, key + '.json');
    if (!fs.existsSync(bin)) return null;
    const st = fs.statSync(bin);
    if (!st.size || st.size > MAX_BYTES) return null;
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch (e) {}
    if (meta.fetchedAt && Date.now() - new Date(meta.fetchedAt).getTime() > CACHE_TTL_MS) return null;
    const buffer = fs.readFileSync(bin);
    const ct = sniffImage(buffer) || meta.contentType || 'image/x-icon';
    return { buffer, contentType: ct, source: (meta.source || 'cache') + '+cache', cached: true };
  } catch (e) { return null; }
}

function writeCache(cacheDir, key, domain, r) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const bin = path.join(cacheDir, key + '.bin');
    const metaFile = path.join(cacheDir, key + '.json');
    fs.writeFileSync(bin, r.buffer);
    fs.writeFileSync(metaFile, JSON.stringify({ key, domain, contentType: r.contentType, source: r.source, fetchedAt: new Date().toISOString() }), 'utf8');
  } catch (e) {}
}

/** 从站点首页 HTML 解析官方声明的图标 URL（优先 SVG/PNG，过滤 data: / 外站追踪） */
function extractDeclaredIcons(html, domain) {
  const out = [];
  const text = String(html || '');
  const linkRe = /<link\b[^>]*>/gi;
  let m;
  while ((m = linkRe.exec(text))) {
    const tag = m[0];
    if (!/\brel\s*=\s*['"][^'"]*\b(icon|apple-touch-icon|mask-icon|shortcut)\b/i.test(tag) && !/\brel\s*=\s*(?:icon|apple-touch-icon|mask-icon)[\s/>]/i.test(tag)) continue;
    const hm = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(tag);
    if (!hm) continue;
    let href = (hm[1] || hm[2] || hm[3] || '').trim().replace(/&amp;/g, '&');
    if (!href || /^data:/i.test(href) || /^javascript:/i.test(href)) continue;
    try {
      const u = new URL(href, 'https://' + domain + '/');
      if (!/^https?:$/.test(u.protocol)) continue;
      // 只接受本域或常见官方 CDN/静态域（避免把第三方统计像素当图标）
      const host = u.hostname.toLowerCase();
      const d = domain.toLowerCase();
      if (!(host === d || host.endsWith('.' + d) || d.endsWith('.' + host) ||
        /(?:favicon|icon|static|cdn|assets|sstatic|googleusercontent|gstatic|ytimg|fbcdn|twimg|githubassets|wikipedia|wikimedia|netflix|oaistatic|openai)/i.test(host))) continue;
      const abs = u.href;
      if (!out.includes(abs)) out.push(abs);
    } catch (e) {}
  }
  // 优先 SVG / PNG（清晰且是当前浏览器标签页展示的图标）
  out.sort((a, b) => {
    const score = (u) => /\.svg(\?|$)/i.test(u) ? 0 : (/\.png(\?|$)/i.test(u) ? 1 : (/apple-touch-icon/i.test(u) ? 2 : 3));
    return score(a) - score(b);
  });
  return out;
}

async function fetchDeclaredIcons(domain, proxy, timeoutMs) {
  const hosts = [domain];
  if (!/^www\./i.test(domain)) hosts.push('www.' + domain);
  for (const h of hosts) {
    try {
      const r = await httpGetRaw('https://' + h + '/', proxy, timeoutMs, 420 * 1024);
      if (r && r.status === 200 && r.body) {
        const icons = extractDeclaredIcons(r.body.toString('utf8'), domain);
        if (icons.length) return icons;
      }
    } catch (e) {}
  }
  return [];
}

/**
 * 获取站点图标（带缓存）
 * @param {{domain:string,key?:string,port?:string|number,up?:string,cacheDir:string,timeoutMs?:number}} opts
 * @returns {Promise<{buffer:Buffer,contentType:string,source:string,cached:boolean}|null>}
 */
async function getFavicon(opts) {
  const o = opts || {};
  const domain = String(o.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!domain || !/^[a-z0-9.-]+$/.test(domain)) return null;
  const key = String(o.key || domain).replace(/[^a-z0-9._-]/gi, '_').slice(0, 80);
  const cacheDir = o.cacheDir;
  const cached = readCache(cacheDir, key);
  if (cached) return cached;

  const flightKey = key + '|' + domain;
  if (inflight.has(flightKey)) return inflight.get(flightKey);

  const task = (async () => {
    const proxy = parseProxy(o.port, o.up);
    const timeoutMs = o.timeoutMs || 3500;

    // 第一组：读取站点首页 HTML，解析其官方声明的 <link rel="icon|shortcut icon|apple-touch-icon|mask-icon">
    // 为什么：很多现代站点 /favicon.ico 返回 404 或默认占位图标，真正展示的图标是 <link> 声明的 SVG/PNG；
    // 只猜 /favicon.ico 会拿到错误图标或失败，检测页只能退化成字母徽标（用户明确反馈不想要自定义文字图标）。
    const declared = await fetchDeclaredIcons(domain, proxy, timeoutMs);
    if (declared.length) {
      const officialDeclared = await firstOk(declared.slice(0, 4).map(u =>
        fetchFavicon(u, proxy, timeoutMs).then(r => r && r.body ? { buffer: r.body, contentType: r.contentType, source: 'site:link-icon' } : null)
      ));
      if (officialDeclared) {
        writeCache(cacheDir, key, domain, officialDeclared);
        return { buffer: officialDeclared.buffer, contentType: officialDeclared.contentType, source: officialDeclared.source, cached: false };
      }
    }
    // 第二组：站点自己的官方图标直连路径（/favicon.ico、/apple-touch-icon.png）
    const official = await firstOk([
      fetchFavicon('https://' + domain + '/favicon.ico', proxy, timeoutMs).then(r => r && r.body ? { buffer: r.body, contentType: r.contentType, source: 'site:favicon.ico' } : null),
      fetchFavicon('https://' + domain + '/apple-touch-icon.png', proxy, timeoutMs).then(r => r && r.body ? { buffer: r.body, contentType: r.contentType, source: 'site:apple-touch-icon' } : null),
      fetchFavicon('https://' + domain + '/apple-touch-icon-precomposed.png', proxy, timeoutMs).then(r => r && r.body ? { buffer: r.body, contentType: r.contentType, source: 'site:apple-touch-icon-precomposed' } : null)
    ]);
    if (official) {
      writeCache(cacheDir, key, domain, official);
      return { buffer: official.buffer, contentType: official.contentType, source: official.source, cached: false };
    }
    // 第三组：官方图标聚合服务兜底（返回的也是站点自己公开的 favicon）
    const fallback = await firstOk([
      fetchFavicon('https://www.google.com/s2/favicons?domain=' + encodeURIComponent(domain) + '&sz=64', proxy, timeoutMs).then(r => r && r.body ? { buffer: r.body, contentType: r.contentType, source: 'google-s2' } : null),
      fetchFavicon('https://icons.duckduckgo.com/ip3/' + encodeURIComponent(domain) + '.ico', proxy, timeoutMs).then(r => r && r.body ? { buffer: r.body, contentType: r.contentType, source: 'duckduckgo' } : null)
    ]);
    if (fallback) {
      writeCache(cacheDir, key, domain, fallback);
      return { buffer: fallback.buffer, contentType: fallback.contentType, source: fallback.source, cached: false };
    }
    return null;
  })().catch(() => null).finally(() => { inflight.delete(flightKey); });

  inflight.set(flightKey, task);
  return task;
}

module.exports = { getFavicon, parseProxy, sniffImage, httpGetRaw, fetchFavicon, extractDeclaredIcons };
