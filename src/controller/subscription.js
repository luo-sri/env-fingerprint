/**
 * subscription.js — 订阅链接解析与导入（Clash/机场订阅）
 *
 * 支持格式：
 *   - 明文 Clash YAML（含 proxies: 段）
 *   - base64 编码的节点列表（每行一个 uri，如 vmess://、ss://、trojan:// 等）
 *   - 明文节点列表（每行一个 uri）
 *
 * 关键设计：
 *   - 本插件底层是 Chrome --proxy-server，只支持 http/https/socks4/socks5 明文代理。
 *   - 订阅里的 hysteria2 / shadowsocks(ss) / trojan / vmess / vless 等加密协议节点
 *     无法被 Chrome 直连，必须通过本机 Clash Verge 的本地混合端口（mixed-port）中转。
 *   - 因此导入时：解析出节点清单 → 探测本机 Clash 本地端口 → 生成"订阅"中转代理
 *     （host=127.0.0.1, port=Clash端口），source 标记为 'subscription'。
 *
 * 安全：
 *   - 只做文本解析，不执行任何远程代码，不下载第三方二进制。
 *   - token 仅保存在本地 settings（用户主动提供），不落日志明文。
 */
'use strict';

const https = require('https');
const http = require('http');
const net = require('net');
const zlib = require('zlib');

// 国旗 emoji / 地区缩写 → 标准地区标签（与 main.js REGION_FP_MAP 对齐）
const REGION_HINTS = {
  'hk': 'HK-香港', '香港': 'HK-香港',
  'tw': 'TW-台湾', '台湾': 'TW-台湾',
  'sg': 'SG-新加坡', '新加坡': 'SG-新加坡',
  'jp': 'JP-日本', '日本': 'JP-日本',
  'kr': 'KR-韩国', '韩国': 'KR-韩国',
  'us': 'US-美国', 'usa': 'US-美国', '美国': 'US-美国',
  'uk': 'GB-英国', 'gb': 'GB-英国', '英国': 'GB-英国',
  'de': 'DE-德国', '德国': 'DE-德国',
  'fr': 'FR-法国', '法国': 'FR-法国',
  'ru': 'RU-俄罗斯', '俄罗斯': 'RU-俄罗斯',
  'tr': 'TR-土耳其', '土耳其': 'TR-土耳其',
  'vn': 'VN-越南', '越南': 'VN-越南',
  'in': 'IN-印度', '印度': 'IN-印度',
  'ir': 'IR-伊朗', '伊朗': 'IR-伊朗',
  'au': 'AU-澳大利亚', '澳大利亚': 'AU-澳大利亚',
  'nl': 'NL-荷兰', '荷兰': 'NL-荷兰',
  'my': 'MY-马来西亚', '马来西亚': 'MY-马来西亚',
  'th': 'TH-泰国', '泰国': 'TH-泰国',
  'mc': 'ID-印度尼西亚', '印尼': 'ID-印度尼西亚', '印度尼西亚': 'ID-印度尼西亚',
  'ng': 'NG-尼日利亚', '尼日利亚': 'NG-尼日利亚'
};

// 常见 Clash / Clash Verge 本地混合端口（按探测顺序）
const CLASH_PORTS = [7897, 7890, 7891, 7892, 7893, 7898, 9090, 1080, 10808, 10809, 8080, 8118];

/** 从节点名称推断地区标签 */
function regionFromName(name) {
  if (!name) return '';
  const lower = name.toLowerCase();
  // 先尝试中文地区名（香港/台湾/美国/日本 等，含非 ASCII 字符），按长度降序（长词优先，如"印度尼西亚"优先于"印度"）
  const zhKeys = Object.keys(REGION_HINTS).filter(k => /[^\x00-\x7F]/.test(k)).sort((a, b) => b.length - a.length);
  for (const k of zhKeys) {
    if (name.includes(k)) return REGION_HINTS[k];
  }
  // 再尝试两字母缩写（如 "HK香港"、"TW台湾"、"US美国"）
  const m2 = lower.match(/(^|[^a-z])(hk|tw|sg|jp|kr|us|uk|gb|de|fr|ru|tr|vn|in|ir|au|nl|my|th|mc|ng)([^a-z]|$)/);
  if (m2 && REGION_HINTS[m2[2]]) return REGION_HINTS[m2[2]];
  return '';
}

/** 请求订阅链接（带 Clash UA，支持 gzip/deflate） */
/* ------------------------------------------------------------------ *
 * DNS 污染兜底（v2.4.4）
 *
 * 真实故障：某机场订阅域名被运营商 DNS 污染，系统解析返回
 * 93.46.8.90（GFW 投毒地址），https.get 直接 ECONNRESET —— 表现为"导入订阅失败"。
 * 但用 DoH（阿里/腾讯/360）能拿到真实 IP（8.7.198.46）。
 *
 * 因此：直连失败（ECONNRESET / ENOTFOUND / ETIMEDOUT / EHOSTUNREACH）时，
 * 走 DoH 取回真实 IP，再用 `lookup` 覆盖 + 保持原 SNI 重试一次。
 * ------------------------------------------------------------------ */
const DOH_ENDPOINTS = [
  // 顺序有讲究：实测阿里 DoH 对机场域名会返回错误 IP（59.24.x / 93.46.8.90），
  // 腾讯 doh.pub 与 360 才是准的，因此把可靠的放前面。
  'https://doh.pub/dns-query?name={n}&type=A',
  'https://doh.360.cn/resolve?name={n}&type=1',
  'https://dns.alidns.com/resolve?name={n}&type=1'
];

/** 查单个 DoH 端点，返回 A 记录数组 */
function dohQuery(endpoint, hostname, timeoutMs) {
  return new Promise((resolve) => {
    const url = endpoint.replace('{n}', encodeURIComponent(hostname));
    let done = false;
    const finish = (ips) => { if (!done) { done = true; resolve(ips || []); } };
    const timer = setTimeout(() => { try { req.destroy(); } catch (e) {} finish([]); }, timeoutMs || 6000);
    let req;
    try {
      req = https.get(url, { headers: { accept: 'application/dns-json', 'user-agent': 'curl/8' }, timeout: timeoutMs || 6000 }, (res) => {
        let b = '';
        res.on('data', (c) => b += c);
        res.on('end', () => {
          clearTimeout(timer);
          try {
            const j = JSON.parse(b);
            const ans = j.Answer || j.answers || [];
            finish(ans.filter(x => x.type === 1 && /^\d{1,3}(\.\d{1,3}){3}$/.test(x.data)).map(x => x.data));
          } catch (e) { finish([]); }
        });
      });
    } catch (e) { clearTimeout(timer); return finish([]); }
    req.on('timeout', () => { clearTimeout(timer); try { req.destroy(); } catch (e) {} finish([]); });
    req.on('error', () => { clearTimeout(timer); finish([]); });
  });
}

/** 并发问所有 DoH，返回去重后的候选 IP（按端点优先级排序） */
async function dohResolveAll(hostname, timeoutMs) {
  const results = await Promise.all(DOH_ENDPOINTS.map(ep => dohQuery(ep, hostname, timeoutMs)));
  const seen = new Set();
  const out = [];
  for (const ips of results) {
    for (const ip of ips) {
      if (!seen.has(ip)) { seen.add(ip); out.push(ip); }
    }
  }
  return out;
}

/**
 * 经 HTTP 代理抓订阅（v2.4.4）。
 *
 * 为什么需要：机场 API 域名可能被 **SNI 阻断**（TCP 能连、TLS 握手被 RST），
 * 这时无论 DNS 怎么修都拿不到订阅，只能改用 DoH 或经代理抓取：
 * DoH 能解析出真实 IP 8.7.198.46，直连仍 ECONNRESET，但经代理就能取到。
 * 因此导入订阅时允许用代理池里的代理去取（一次就够，取到后即可用内核自理）。
 */
function fetchViaProxy(url, proxy, timeoutMs) {
  const net = require('net');
  const tls = require('tls');
  return new Promise((resolve, reject) => {
    let host = '';
    let port = 443;
    let reqPath = '/';
    try {
      const u = new URL(url);
      host = u.hostname;
      port = u.port ? parseInt(u.port, 10) : 443;
      reqPath = u.pathname + (u.search || '');
    } catch (e) { return reject(new Error('订阅地址不合法')); }

    const t = Math.max(8000, timeoutMs || 20000);
    let settled = false;
    const sock = net.connect(proxy.port, proxy.host);
    const done = (err, text) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      try { sock.destroy(); } catch (e) {}
      if (err) reject(err); else resolve(text);
    };
    const hard = setTimeout(() => done(new Error('代理抓取订阅超时')), t);

    sock.setTimeout(t, () => done(new Error('代理抓取订阅超时')));
    sock.on('error', (e) => done(new Error('代理连接失败：' + (e.code || e.message))));
    sock.on('connect', () => {
      const auth = proxy.username
        ? 'Proxy-Authorization: Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64') + '\r\n'
        : '';
      sock.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n' + auth + '\r\n');
      let raw = Buffer.alloc(0);
      const onData = (d) => {
        raw = Buffer.concat([raw, d]);
        const i = raw.indexOf('\r\n\r\n');
        if (i < 0) { if (raw.length > 4096) done(new Error('代理响应异常')); return; }
        const head = raw.slice(0, i).toString('latin1');
        if (!/^HTTP\/1\.[01] 200/.test(head)) return done(new Error('代理拒绝隧道：' + head.split('\r\n')[0]));
        sock.removeListener('data', onData);
        sock.pause();
        const rest = raw.slice(i + 4);
        if (rest.length) sock.unshift(rest);

        const ts = tls.connect({ socket: sock, servername: host }, () => {
          ts.write('GET ' + reqPath + ' HTTP/1.1\r\nHost: ' + host +
            '\r\nUser-Agent: clash-verge/1.5.0\r\nAccept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n');
        });
        let buf = '';
        ts.on('data', (d2) => { buf += d2.toString('utf8'); });
        const finish = () => {
          if (!buf) return done(new Error('代理返回空响应'));
          const idx = buf.indexOf('\r\n\r\n');
          if (idx < 0) return done(new Error('代理返回格式异常'));
          const status = (buf.slice(0, idx).match(/^HTTP\/1\.[01] (\d{3})/) || [])[1];
          if (status !== '200') return done(new Error('订阅请求失败 HTTP ' + (status || '?')));
          let body = buf.slice(idx + 4);
          if (/transfer-encoding:\s*chunked/i.test(buf.slice(0, idx))) {
            let out = ''; let r = body;
            while (r.length) {
              const m = /^([0-9a-fA-F]+)\r\n/.exec(r);
              if (!m) break;
              const len = parseInt(m[1], 16);
              if (!len) break;
              out += r.slice(m[0].length, m[0].length + len);
              r = r.slice(m[0].length + len + 2);
            }
            body = out;
          }
          done(null, body);
        };
        ts.on('end', finish);
        ts.on('close', finish);
        ts.on('error', (e) => done(new Error('代理隧道 TLS 失败：' + (e.code || e.message))));
      };
      sock.on('data', onData);
    });
  });
}

/** 带 DoH 兜底的抓取：先正常请求，失败则解析真实 IP 后重试 */
function fetchSubscription(url, opts) {
  const proxies = (opts && Array.isArray(opts.proxies)) ? opts.proxies.filter(p => p && p.host && p.port) : [];
  const attempt = (lookupIp) => new Promise((resolve, reject) => {
    const isHttp = url.startsWith('http://');
    const mod = isHttp ? http : https;
    const opts = {
      timeout: 20000,
      headers: {
        'User-Agent': 'clash-verge/1.5.0',
        'Accept-Encoding': 'gzip, deflate'
      }
    };
    if (lookupIp && !isHttp) {
      // 关键：只改"解析结果"，SNI / Host 仍然是原域名（否则证书校验失败）
      opts.lookup = (hostname, o, cb) => {
        if (o && o.all) return cb(null, [{ address: lookupIp, family: 4 }]);
        return cb(null, lookupIp, 4);
      };
    }
    const req = mod.get(url, opts, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(Object.assign(new Error('订阅请求失败 HTTP ' + res.statusCode), { httpStatus: res.statusCode }));
        return;
      }
      const enc = res.headers['content-encoding'];
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
        } catch (e) {}
        resolve(buf.toString('utf8'));
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('订阅请求超时')); });
    req.on('error', reject);
  });

  return (async () => {
    try {
      return await attempt('');
    } catch (e) {
      const retriable = ['ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ECONNREFUSED', 'EAI_AGAIN'];
      const code = e && (e.code || '');
      const msg = String((e && e.message) || '');
      if (!retriable.includes(code) && !/timeout|超时|ECONNRESET/i.test(msg)) throw e;

      let host = '';
      try { host = new URL(url).hostname; } catch (e2) { throw e; }
      const ips = await dohResolveAll(host, 6000);
      if (!ips.length) {
        const err = new Error('订阅域名 ' + host + ' 解析失败（本地 DNS 可能被污染），DoH 兜底也没取到可用 IP');
        err.code = code || 'DOH_FAILED';
        throw err;
      }
      // 逐个候选 IP 试（DoH 也可能返回被污染的地址，能连通的才作数）
      let lastErr = null;
      for (const ip of ips.slice(0, 4)) {
        try {
          return await attempt(ip);
        } catch (e3) {
          lastErr = e3;
        }
      }

      // ③ 最后兜底：经代理池里的代理去取（对付 SNI 阻断，直连永远拿不到的情况）
      for (const px of proxies.slice(0, 6)) {
        try {
          const text = await fetchViaProxy(url, px, 20000);
          if (text && text.length > 64) return text;
        } catch (e4) {
          lastErr = e4;
        }
      }

      const err = new Error('订阅抓取失败：' + ((lastErr && lastErr.message) || lastErr) +
        '（已用 DoH 解析到 ' + ips.join('/') + ' 逐个重试' +
        (proxies.length ? '，并经 ' + Math.min(6, proxies.length) + ' 个代理重试' : '') + '）');
      err.code = (lastErr && lastErr.code) || code;
      throw err;
    }
  })();
}

/**
 * 解析订阅文本 → 节点列表
 * @returns {{ nodes: Array, format: 'clash-yaml'|'base64'|'uri-list', rawLen: number }}
 */
function parseSubscription(text) {
  const raw = (text || '').trim();
  if (!raw) return { nodes: [], format: 'empty', rawLen: 0 };

  // 1. 明文 Clash YAML（含 proxies: 段）
  if (/^[a-zA-Z-]+:\s*[\w\[\{'\*]/m.test(raw) && raw.includes('proxies:')) {
    const nodes = parseClashYaml(raw);
    if (nodes.length > 0) return { nodes, format: 'clash-yaml', rawLen: raw.length };
  }

  // 2. base64 编码的节点列表（机场订阅常见：base64 会按 76 字符换行，不能要求"单行"）
  const compact = raw.replace(/\s+/g, '');
  const looksBase64 = /^[A-Za-z0-9+/=]+$/.test(compact) && compact.length > 16;
  if (looksBase64) {
    try {
      const decoded = Buffer.from(compact, 'base64').toString('utf8');
      if (decoded.includes('://') || decoded.includes('proxies:')) {
        const inner = parseSubscription(decoded);
        if (inner.nodes.length > 0) return { ...inner, format: 'base64', rawLen: raw.length };
      }
    } catch (e) {}
  }

  // 3. 明文 URI 列表（每行一个 vmess://、ss:// 等）
  const uris = raw.split('\n').map(l => l.trim()).filter(l => l.includes('://'));
  if (uris.length > 0) {
    const nodes = uris.map(parseUri).filter(Boolean);
    if (nodes.length > 0) return { nodes, format: 'uri-list', rawLen: raw.length };
  }

  return { nodes: [], format: 'unknown', rawLen: raw.length };
}

/** 去掉 YAML 标量两端引号并处理转义 */
function unquoteYaml(v) {
  let s = String(v == null ? '' : v).trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    const q = s[0];
    s = s.slice(1, -1);
    if (q === "'") s = s.replace(/''/g, "'");
    else s = s.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return s;
}

/** 按顶层分隔符切分（忽略引号/括号内的分隔符）—— 节点名里带逗号也不会解析错 */
function splitTopLevel(s, sep) {
  const out = [];
  let cur = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < s.length) { cur += s[++i]; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') { depth++; cur += ch; continue; }
    if (ch === '}' || ch === ']' || ch === ')') { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur);
  return out;
}

/** 找顶层冒号位置（跳过引号内的冒号） */
function findTopLevelColon(s) {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') { depth++; continue; }
    if (ch === '}' || ch === ']' || ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (ch === ':' && depth === 0) return i;
  }
  return -1;
}

/** 解析 YAML 行内映射 `{ name: 'x', server: y, ... }` 的内容 */
function parseFlowMap(body) {
  const map = {};
  for (const part of splitTopLevel(body, ',')) {
    const ci = findTopLevelColon(part);
    if (ci < 0) continue;
    const key = unquoteYaml(part.slice(0, ci));
    const val = unquoteYaml(part.slice(ci + 1));
    if (key) map[key] = val;
  }
  return map;
}

/** 把键值映射转成统一节点对象（伪节点/缺字段返回 null） */
function nodeFromMap(map) {
  const name = String(map.name || '').trim();
  const type = String(map.type || '').trim().toLowerCase();
  const server = String(map.server || '').trim();
  const port = parseInt(map.port, 10) || 0;
  // 流量/套餐信息伪节点（name 含"剩余流量/重置/到期"）跳过
  if (name && /剩余流量|距离下次|套餐到期/.test(name)) return null;
  if (!server || !port) return null;
  return {
    name: name || (server + ':' + port),
    type: type || 'unknown',
    server, port,
    region: regionFromName(name),
    password: String(map.password || ''),
    uuid: String(map.uuid || ''),
    cipher: String(map.cipher || ''),
    sni: String(map.sni || '')
  };
}

/** 解析单条 Clash 行内节点 `- { name: 'x', type: ss, server: y, port: 28203, ... }` */
function parseClashNode(line) {
  const brace = line.match(/\{(.*)\}/s);
  if (!brace) return null;
  return nodeFromMap(parseFlowMap(brace[1]));
}

/**
 * 解析 Clash YAML 的 proxies 段：
 *   - 行内风格 `- { name: 'x', ... }`（含跨行）
 *   - 块状风格 `- name: x` + 缩进的 `type/server/port/...`
 * 旧实现只认单行 `{...}`，块状 YAML 会解析出 0 个节点。
 */
function parseClashYaml(text) {
  const lines = String(text || '').split(/\r?\n/);
  const nodes = [];
  let inProxies = false;
  let baseIndent = -1;
  let curMap = null;        // 当前块状节点
  let curIndent = -1;
  let flowBuf = '';         // 跨行行内映射缓冲
  let flowIndent = -1;

  const flushMap = () => {
    if (curMap) {
      const node = nodeFromMap(curMap);
      if (node) nodes.push(node);
      curMap = null;
    }
  };
  const flushFlow = () => {
    if (flowBuf) {
      const node = parseClashNode(flowBuf);
      if (node) nodes.push(node);
      flowBuf = '';
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    const trimmed = line.trim();
    if (!inProxies) {
      if (/^proxies\s*:/.test(trimmed)) { inProxies = true; baseIndent = -1; }
      continue;
    }
    // 退出 proxies 段（遇到新的顶层 key；顶格 '-' 仍属于列表）
    if (/^[a-zA-Z_-]+\s*:/.test(line) && !trimmed.startsWith('-')) break;
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.length - line.replace(/^\s+/, '').length;

    // 正在收集跨行的行内映射
    if (flowBuf) {
      flowBuf += ' ' + trimmed;
      const opens = (flowBuf.match(/\{/g) || []).length;
      const closes = (flowBuf.match(/\}/g) || []).length;
      if (closes >= opens) { flushFlow(); }
      continue;
    }

    if (trimmed.startsWith('-')) {
      const rest = trimmed.slice(1).trim();
      if (baseIndent < 0) baseIndent = indent;
      // 只处理 proxies 段直属的列表项（更深缩进的 '-' 属于节点内部嵌套结构，忽略）
      if (indent > baseIndent && baseIndent >= 0) continue;
      flushMap();
      if (rest.startsWith('{')) {
        const opens = (rest.match(/\{/g) || []).length;
        const closes = (rest.match(/\}/g) || []).length;
        if (closes >= opens) {
          const node = parseClashNode(rest);
          if (node) nodes.push(node);
        } else {
          flowBuf = rest;
          flowIndent = indent;
        }
      } else if (rest) {
        const ci = findTopLevelColon(rest);
        if (ci > 0) {
          curMap = {};
          curMap[unquoteYaml(rest.slice(0, ci))] = unquoteYaml(rest.slice(ci + 1));
          curIndent = indent;
        }
      }
      continue;
    }

    // 块状节点的后续属性行（缩进比 '-' 行更深，且不是嵌套列表）
    if (curMap && indent > curIndent) {
      const ci = findTopLevelColon(trimmed);
      if (ci > 0) {
        const k = unquoteYaml(trimmed.slice(0, ci));
        const v = trimmed.slice(ci + 1).trim();
        // 嵌套结构（ws-opts 等）不参与节点核心字段解析
        if (k && v !== '' && !/^[|>]/.test(v)) curMap[k] = unquoteYaml(v);
      }
    }
  }
  flushMap();
  flushFlow();
  return nodes;
}

/** 解析 URI 型节点（ss:// vmess:// trojan:// vless:// 等） */
function parseUri(uri) {
  try {
    const m = uri.match(/^([a-zA-Z0-9-]+):\/\//);
    if (!m) return null;
    const type = m[1].toLowerCase();
    // base64 部分（ss:// 等）
    const rest = uri.slice(m[0].length);
    let host = '', port = 0, name = '';
    if (type === 'ss') {
      // ss://base64(host:port) 或 ss://base64@server:port 等，简化：尝试从解密后的文本提取 server:port
      try {
        const decoded = Buffer.from(rest.split('#')[0].split('?')[0].replace(/@.*$/, ''), 'base64').toString('utf8');
        const hm = decoded.match(/([\w.-]+):(\d+)/);
        if (hm) { host = hm[1]; port = parseInt(hm[2]); }
      } catch (e) {}
    } else {
      // trojan://pass@host:port 、 vmess://base64
      const noProto = rest;
      const at = noProto.match(/@([\w.-]+):(\d+)/);
      if (at) { host = at[1]; port = parseInt(at[2]); }
      else if (type === 'vmess') {
        try {
          const j = JSON.parse(Buffer.from(noProto.split('#')[0], 'base64').toString('utf8'));
          host = j.add; port = parseInt(j.port);
          name = j.ps || '';
        } catch (e) {}
      }
    }
    const hashName = decodeURIComponent((uri.split('#')[1] || '').split('?')[0] || '');
    if (!host || !port) return null;
    return {
      name: hashName || name || (host + ':' + port),
      type, server: host, port, region: regionFromName(hashName || name)
    };
  } catch (e) {
    return null;
  }
}

/** 探测本机 Clash 本地端口（返回第一个开放的端口） */
function detectClashPort() {
  const ports = CLASH_PORTS.slice();
  return new Promise((resolve) => {
    let settled = false;
    let pending = ports.length;
    const done = (port) => { if (settled) return; settled = true; resolve(port); };
    if (ports.length === 0) return resolve(0);
    for (const p of ports) {
      const sock = new net.Socket();
      sock.setTimeout(800);
      sock.on('connect', () => { sock.destroy(); done(p); });
      sock.on('timeout', () => { sock.destroy(); if (--pending === 0) done(0); });
      sock.on('error', () => { sock.destroy(); if (--pending === 0) done(0); });
      sock.connect(p, '127.0.0.1');
    }
  });
}

// ---- 节点链接 → Clash 配置转换（v2.3.2）----
// 用途：支持导入「节点链接格式」的订阅（vmess:// vless:// ss:// trojan:// hysteria2://），
//       转成内置内核（mihomo）可执行的 Clash YAML。这样任何来源的节点分享都能用。

/** YAML 标量格式化（含特殊字符时加单引号） */
function yamlVal(v) {
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const s = String(v == null ? '' : v);
  if (s === '') return "''";
  if (/^[A-Za-z0-9_.:\/-]+$/.test(s) && !/^(true|false|null|yes|no)$/i.test(s)) return s;
  return "'" + s.replace(/'/g, "''") + "'";
}

/** YAML 值递归序列化（支持嵌套对象/数组） */
function yamlInline(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return '[' + v.map(yamlInline).join(', ') + ']';
  if (typeof v === 'object') {
    const inner = Object.keys(v).filter(k => v[k] !== undefined && v[k] !== null)
      .map(k => yamlVal(k) + ': ' + yamlInline(v[k])).join(', ');
    return '{ ' + inner + ' }';
  }
  return yamlVal(v);
}

/** 把单个节点链接转换成 Clash proxy 对象；无法识别返回 null */
function nodeLinkToProxy(link) {
  try {
    const m = /^([a-zA-Z0-9-]+):\/\//.exec(link);
    if (!m) return null;
    const type = m[1].toLowerCase();
    const rest = link.slice(m[0].length);
    const hashIdx = rest.indexOf('#');
    const nameRaw = hashIdx >= 0 ? decodeURIComponent(rest.slice(hashIdx + 1)) : '';
    const body = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
    const [main, queryStr] = body.split('?');
    const q = {};
    (queryStr || '').split('&').forEach(kv => {
      if (!kv) return;
      const eq = kv.indexOf('=');
      const k = eq >= 0 ? kv.slice(0, eq) : kv;
      const v = eq >= 0 ? kv.slice(eq + 1) : '';
      q[k] = decodeURIComponent(v);
    });

    if (type === 'vmess') {
      // vmess://base64(JSON)
      let j = null;
      try { j = JSON.parse(Buffer.from(main, 'base64').toString('utf8')); } catch (e) { return null; }
      if (!j || !j.add || !j.port) return null;
      const p = {
        name: j.ps || nameRaw || (j.add + ':' + j.port),
        type: 'vmess',
        server: j.add,
        port: parseInt(j.port),
        uuid: j.id,
        alterId: parseInt(j.aid) || 0,
        cipher: j.scy || 'auto',
        udp: true
      };
      const net = (j.net || 'tcp').toLowerCase();
      if (j.tls === 'tls' || j.tls === true) { p.tls = true; p['skip-cert-verify'] = true; if (j.sni || j.host) p.servername = j.sni || j.host; }
      if (net === 'ws') { p.network = 'ws'; p['ws-opts'] = { path: j.path || '/', headers: j.host ? { Host: j.host } : undefined }; }
      else if (net === 'grpc') { p.network = 'grpc'; p['grpc-opts'] = { 'grpc-service-name': j.path || '' }; }
      else if (net === 'h2') { p.network = 'h2'; p['h2-opts'] = { path: j.path || '/', host: j.host ? [j.host] : undefined }; }
      return p;
    }

    if (type === 'vless') {
      // vless://uuid@host:port?params#name
      const at = main.match(/^([^@]+)@([^:]+):(\d+)/);
      if (!at) return null;
      const p = {
        name: nameRaw || (at[2] + ':' + at[3]),
        type: 'vless',
        server: at[2],
        port: parseInt(at[3]),
        uuid: at[1],
        udp: true
      };
      const sec = (q.security || '').toLowerCase();
      const net = (q.type || 'tcp').toLowerCase();
      if (sec === 'tls' || sec === 'reality') {
        p.tls = true;
        p['skip-cert-verify'] = true;
        if (q.sni) p.servername = q.sni;
        else if (q.host) p.servername = q.host;
      }
      if (q.flow) p.flow = q.flow;
      if (sec === 'reality') {
        p['reality-opts'] = {};
        if (q.pbk) p['reality-opts']['public-key'] = q.pbk;
        if (q.sid) p['reality-opts']['short-id'] = q.sid;
      }
      if (q.fp) p['client-fingerprint'] = q.fp;
      if (net === 'ws') { p.network = 'ws'; p['ws-opts'] = { path: q.path || '/', headers: q.host ? { Host: q.host } : undefined }; }
      else if (net === 'grpc') { p.network = 'grpc'; p['grpc-opts'] = { 'grpc-service-name': q.serviceName || q.path || '' }; }
      else if (net === 'tcp') p.network = 'tcp';
      return p;
    }

    if (type === 'ss') {
      // 形式1: ss://base64(method:password)@host:port
      // 形式2: ss://base64(method:password@host:port)
      let method = '', password = '', server = '', port = 0;
      const at = main.match(/^([^@]+)@([^:]+):(\d+)/);
      if (at) {
        try {
          const dec = Buffer.from(at[1], 'base64').toString('utf8');
          const ci = dec.indexOf(':');
          method = ci >= 0 ? dec.slice(0, ci) : dec;
          password = ci >= 0 ? dec.slice(ci + 1) : '';
        } catch (e) { return null; }
        server = at[2]; port = parseInt(at[3]);
      } else {
        try {
          const dec = Buffer.from(main, 'base64').toString('utf8');
          const hm = dec.match(/^([^:]+):([^@]+)@([^:]+):(\d+)/);
          if (!hm) return null;
          method = hm[1]; password = hm[2]; server = hm[3]; port = parseInt(hm[4]);
        } catch (e) { return null; }
      }
      if (!server || !port) return null;
      const p = { name: nameRaw || (server + ':' + port), type: 'ss', server, port, cipher: method, password, udp: true };
      if (q.plugin) { p.plugin = q.plugin; if (q.plugin === 'obfs') { p['plugin-opts'] = { mode: q.mode || 'http', host: q.obfs || q.host || '' }; } }
      return p;
    }

    if (type === 'trojan') {
      const at = main.match(/^([^@]+)@([^:]+):(\d+)/);
      if (!at) return null;
      const p = {
        name: nameRaw || (at[2] + ':' + at[3]),
        type: 'trojan',
        server: at[2],
        port: parseInt(at[3]),
        password: at[1],
        udp: true,
        'skip-cert-verify': true
      };
      if (q.sni) p.sni = q.sni;
      if (q.type === 'ws') { p.network = 'ws'; p['ws-opts'] = { path: q.path || '/', headers: q.host ? { Host: q.host } : undefined }; }
      return p;
    }

    if (type === 'hysteria2' || type === 'hy2') {
      // hysteria2://password@host:port?sni=xxx
      const at = main.match(/^([^@]+)@([^:]+):(\d+)/);
      if (!at) return null;
      const p = {
        name: nameRaw || (at[2] + ':' + at[3]),
        type: 'hysteria2',
        server: at[2],
        port: parseInt(at[3]),
        password: at[1],
        'skip-cert-verify': true
      };
      if (q.sni) p.sni = q.sni;
      if (q.obfs) p.obfs = q.obfs;
      if (q['obfs-password']) p['obfs-password'] = q['obfs-password'];
      return p;
    }

    return null;
  } catch (e) {
    return null;
  }
}

/** 从任意文本（含 Base64 订阅）中抽取节点链接 */
function extractNodeLinks(text) {
  let t = String(text || '').trim();
  // 若整体是 base64（无 scheme），先解码
  if (!/:\/\//.test(t) && /^[A-Za-z0-9+/=\s]+$/.test(t) && t.length > 40) {
    try { t = Buffer.from(t.replace(/\s/g, ''), 'base64').toString('utf8'); } catch (e) {}
  }
  return t.split(/\r?\n/).map(l => l.trim()).filter(l => /^(vmess|vless|ss|trojan|hysteria2|hy2):\/\//i.test(l));
}

/**
 * 把节点链接列表转换为完整的 Clash YAML 配置（供内置内核执行）
 * @param {Array<string>} links 节点链接
 * @returns {{yaml:string, nodes:Array, count:number}}
 */
function nodesToClashConfig(links) {
  const proxies = [];
  for (const l of links) {
    const p = nodeLinkToProxy(l);
    if (p && p.server && p.port) proxies.push(p);
  }
  if (proxies.length === 0) return { yaml: '', nodes: [], count: 0 };

  // 节点名去重（mihomo 严格校验，重名会导致 fatal "duplicate name" 启动失败）
  const usedNames = new Set();
  for (const p of proxies) {
    let nm = String(p.name || (p.server + ':' + p.port));
    if (usedNames.has(nm)) {
      let i = 2;
      while (usedNames.has(nm + ' #' + i)) i++;
      nm = nm + ' #' + i;
    }
    usedNames.add(nm);
    p.name = nm;
  }

  const names = proxies.map(p => p.name);
  const lines = [];
  lines.push('mixed-port: 7897');
  lines.push('allow-lan: false');
  lines.push('mode: rule');
  lines.push('log-level: warning');
  lines.push('proxies:');
  for (const p of proxies) {
    const parts = Object.keys(p)
      .filter(k => p[k] !== undefined && p[k] !== null)
      .map(k => yamlVal(k) + ': ' + yamlInline(p[k]));
    lines.push('  - { ' + parts.join(', ') + ' }');
  }
  lines.push('proxy-groups:');
  lines.push("  - { name: '自动选择', type: url-test, proxies: [" + names.map(yamlVal).join(', ') + "], url: 'http://www.gstatic.com/generate_204', interval: 300 }");
  lines.push("  - { name: '节点选择', type: select, proxies: ['自动选择', " + names.map(yamlVal).join(', ') + "] }");
  lines.push('rules:');
  lines.push("  - 'MATCH,节点选择'");
  return { yaml: lines.join('\n'), nodes: proxies.map(p => ({ name: p.name, type: p.type, server: p.server, port: p.port, region: regionFromName(p.name) })), count: proxies.length };
}

module.exports = {
  fetchSubscription,
  fetchViaProxy,
  parseSubscription,
  detectClashPort,
  regionFromName,
  CLASH_PORTS,
  nodeLinkToProxy,
  extractNodeLinks,
  nodesToClashConfig
};
