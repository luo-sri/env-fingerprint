/**
 * proxy-schemes.js — 代理协议常量、别名归一化、URI 粘贴解析与手动输入校验（纯函数）
 *
 * 同时支持 CommonJS（主进程 / 测试）与浏览器 <script> 直引（window.ProxySchemes，无 require 依赖）。
 * 支持 6 种协议：
 *   http    HTTP CONNECT 隧道；有账号密码时由本地 proxy-relay 补认证
 *   https   HTTPS 代理（客户端先 TLS 连代理服务器再 CONNECT；代理自签证书仅对代理连接放行）
 *   socks5  SOCKS5（支持 RFC1929 用户名密码；当前测试/中继实现均以 ATYP=0x03 域名建连）
 *   socks5h SOCKS5 + 代理解析域名（测试/中继以域名 ATYP=0x03 交给代理解析；Chrome 直连映射 socks5://）
 *   socks4  SOCKS4（无密码认证；用户名框作 USERID；目标域名在客户端 dns.lookup 解析为 IPv4）
 *   socks4a SOCKS4A（IP 为 0.0.0.x + USERID\0 + 域名\0 交由代理解析域名；纯 IP 目标直接填 IP）
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.ProxySchemes = api;
  if (root && !root.ProxySchemes) root.ProxySchemes = api;
})(typeof globalThis !== 'undefined' ? globalThis : null, function () {
  'use strict';

  const SUPPORTED_PROXY_SCHEMES = [
    {
      value: 'http',
      label: 'HTTP',
      defaultPort: 8080,
      hint: 'HTTP 代理（CONNECT 隧道）。免认证可由 Chrome 直连上游；带用户名密码会自动启用本地中继补认证。默认端口 8080 / 3128。'
    },
    {
      value: 'https',
      label: 'HTTPS',
      defaultPort: 443,
      hint: 'HTTPS 代理（先 TLS 加密连接代理服务器，再发 CONNECT）。支持账号密码（本地中继自动补认证）；自签证书仅对代理连接放行。默认端口 443。'
    },
    {
      value: 'socks5',
      label: 'SOCKS5',
      defaultPort: 1080,
      hint: 'SOCKS5 代理，支持用户名/密码认证（RFC1929）。当前测试与本地中继均以域名方式交代理解析目标域名。默认端口 1080。'
    },
    {
      value: 'socks5h',
      label: 'SOCKS5H',
      defaultPort: 1080,
      hint: 'SOCKS5H（SOCKS5 + 远程域名解析）：域名以 ATYP=0x03 发给代理解析，避免本机 DNS 泄漏；Chrome 直连映射为 socks5://。默认端口 1080。'
    },
    {
      value: 'socks4',
      label: 'SOCKS4',
      defaultPort: 1080,
      hint: 'SOCKS4 代理：不支持密码认证（用户名框作为 USERID）；目标域名在本机 dns.lookup 解析为 IPv4 后连接。默认端口 1080。'
    },
    {
      value: 'socks4a',
      label: 'SOCKS4A',
      defaultPort: 1080,
      hint: 'SOCKS4A 代理：支持远程解析域名（IP 填 0.0.0.x，附带域名交给代理解析），免密码（USERID 可用用户名）；避免本机 DNS 泄漏。默认端口 1080。'
    }
  ];

  const SCHEME_VALUES = SUPPORTED_PROXY_SCHEMES.map(s => s.value);

  const ALIASES = {
    http: 'http',
    'http-connect': 'http',
    https: 'https',
    socks5: 'socks5',
    'socks-5': 'socks5',
    socks: 'socks5',
    socks5h: 'socks5h',
    'socks-5h': 'socks5h',
    'socks5+h': 'socks5h',
    socks4: 'socks4',
    'socks-4': 'socks4',
    socks4a: 'socks4a',
    'socks-4a': 'socks4a',
    'socks4+a': 'socks4a'
  };

  function normalizeProxyScheme(input) {
    let s = String(input == null ? '' : input).trim().toLowerCase();
    if (!s) return '';
    if (s.endsWith('://')) s = s.slice(0, -3);
    else if (s.endsWith(':')) s = s.slice(0, -1);
    return ALIASES[s] || '';
  }

  function isSupportedProxyScheme(scheme) {
    return SCHEME_VALUES.indexOf(String(scheme || '').toLowerCase()) >= 0;
  }

  function getProxySchemeInfo(scheme) {
    const norm = normalizeProxyScheme(scheme) || String(scheme || '').toLowerCase();
    return SUPPORTED_PROXY_SCHEMES.find(s => s.value === norm) || null;
  }

  /** Chrome --proxy-server 支持的 scheme token（socks5h→socks5，socks4a→socks4） */
  function chromeProxyScheme(scheme) {
    const s = normalizeProxyScheme(scheme) || 'http';
    if (s === 'socks5h') return 'socks5';
    if (s === 'socks4a') return 'socks4';
    return isSupportedProxyScheme(s) ? s : 'http';
  }

  function safeDecode(str) {
    try { return decodeURIComponent(str); } catch (e) { return str; }
  }

  function formatHost(host) {
    const h = String(host || '');
    return h.indexOf(':') >= 0 && !h.startsWith('[') ? '[' + h + ']' : h;
  }

  function isValidPortNum(n) {
    return Number.isInteger(n) && n >= 1 && n <= 65535;
  }

  function parseHostPortPart(str) {
    const s = String(str || '').trim();
    if (!s) return null;
    if (s[0] === '[') {
      const close = s.indexOf(']');
      if (close < 0) return null;
      const host = s.slice(1, close);
      const rest = s.slice(close + 1);
      let port;
      if (rest.startsWith(':')) port = rest.slice(1);
      else if (rest) return null;
      if (port !== undefined && !/^\d+$/.test(port)) return null;
      return { host, port: port !== undefined ? parseInt(port, 10) : undefined };
    }
    const firstColon = s.indexOf(':');
    if (firstColon < 0) return { host: s, port: undefined };
    const host = s.slice(0, firstColon);
    const portStr = s.slice(firstColon + 1);
    if (!/^\d+$/.test(portStr)) return null;
    return { host, port: parseInt(portStr, 10) };
  }

  /**
   * 解析常见粘贴代理字符串（不抛异常，失败返回 null）：
   *   scheme://[user[:pass]@]host[:port]
   *   [user[:pass]@]host:port
   *   host:port:user:pass（也兼容 user:pass:host:port 当第 2 段不是端口且第 3 段是端口时）
   *   host:port / [IPv6]:port / scheme://[user:pass@][IPv6]:port
   * 用户名与密码会做 URL decode（如 %40→@、%3A→:）。未写端口时 port 为 undefined。
   */
  function parseProxyUri(text, fallbackScheme) {
    let s = String(text == null ? '' : text).trim();
    if (!s || /[\r\n]/.test(s)) return null;

    let scheme = '';
    const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(s);
    if (m) {
      scheme = normalizeProxyScheme(m[1]);
      if (!scheme) return null;
      s = s.slice(m[0].length);
    } else {
      s = s.replace(/^\/+/, '');
    }
    scheme = scheme || normalizeProxyScheme(fallbackScheme) || 'http';

    // 去掉末尾路径（仅允许 "/"，其他带 / 的剩余部分忽略到 / 前）
    const slashIdx = s.indexOf('/');
    if (slashIdx >= 0) s = s.slice(0, slashIdx);

    let username = '';
    let password = '';
    const atIdx = s.lastIndexOf('@');
    if (atIdx >= 0) {
      const auth = s.slice(0, atIdx);
      s = s.slice(atIdx + 1);
      const c = auth.indexOf(':');
      username = safeDecode(c >= 0 ? auth.slice(0, c) : auth);
      password = safeDecode(c >= 0 ? auth.slice(c + 1) : '');
    }

    if (!s) return null;

    // 已显式给出 auth@ 或 scheme://：按 host[:port] 解析
    if (atIdx >= 0 || m || s[0] === '[') {
      const hp = parseHostPortPart(s);
      if (!hp || !hp.host) return null;
      return { scheme, host: hp.host, port: hp.port, username, password };
    }

    // 冒号分隔形式（非 IPv6 方括号）
    const parts = s.split(':');
    if (parts.length === 2) {
      if (!/^\d+$/.test(parts[1])) return null;
      return { scheme, host: parts[0].trim(), port: parseInt(parts[1], 10), username, password };
    }
    if (parts.length === 4) {
      const p1IsPort = /^\d+$/.test(parts[1]) && isValidPortNum(Number(parts[1]));
      const p3IsPort = /^\d+$/.test(parts[3]) && isValidPortNum(Number(parts[3]));
      const p2LooksHost = /^\d/.test(parts[2]) || parts[2].includes('.') || parts[2].includes(':') || parts[2] === 'localhost';
      if (p1IsPort && !(p3IsPort && p2LooksHost && /^[A-Za-z][A-Za-z0-9_-]*$/.test(parts[0]) && !parts[0].includes('.'))) {
        // host:port:user:pass（主流供应商格式）
        return {
          scheme, host: parts[0].trim(), port: parseInt(parts[1], 10),
          username: safeDecode(parts[2]), password: safeDecode(parts[3])
        };
      }
      if (p3IsPort) {
        // user:pass:host:port（端口在第 4 段）
        return {
          scheme, host: parts[2].trim(), port: parseInt(parts[3], 10),
          username: safeDecode(parts[0]), password: safeDecode(parts[1])
        };
      }
      return null;
    }
    if (parts.length > 4 && /^\d+$/.test(parts[1])) {
      // host:port:user:pass:with:colons
      return {
        scheme, host: parts[0].trim(), port: parseInt(parts[1], 10),
        username: safeDecode(parts[2]), password: safeDecode(parts.slice(3).join(':'))
      };
    }
    // 纯 host（无端口）
    if (parts.length === 1 && /^[^\s/\\:]+$/.test(parts[0])) {
      return { scheme, host: parts[0], port: undefined, username, password };
    }
    return null;
  }

  function hasControlOrSpace(str) {
    return /[\s\x00-\x1f\x7f]/.test(str);
  }

  /**
   * 校验并规范化手动代理表单输入 → { ok, value, error }
   */
  function normalizeManualProxyInput(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const rawScheme = r.scheme == null ? '' : String(r.scheme).trim();
    const scheme = rawScheme ? normalizeProxyScheme(rawScheme) : 'http';
    if (!scheme) return { ok: false, error: '不支持的代理协议类型：' + rawScheme + '（支持 http/https/socks5/socks5h/socks4/socks4a）' };

    let host = String(r.host == null ? '' : r.host).trim();
    // 去掉误粘贴进地址框的协议头与认证信息
    const protoMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(host);
    if (protoMatch) {
      const hScheme = normalizeProxyScheme(protoMatch[1]);
      host = host.slice(protoMatch[0].length);
      if (host.includes('/')) host = host.slice(0, host.indexOf('/'));
      if (host.includes('@')) host = host.slice(host.lastIndexOf('@') + 1);
      if (hScheme) {
        // 若调用方未显式指定其他协议（仍是默认 http 且粘贴了明确协议头），以粘贴的协议头为准由调用方决定；
        // 此处不擅自改 scheme，只清理 host。
      }
    }
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    host = host.trim();

    if (!host) return { ok: false, error: '请填写代理地址（IP 或域名）' };
    if (host.length > 255) return { ok: false, error: '代理地址过长' };
    if (hasControlOrSpace(host)) return { ok: false, error: '代理地址不能包含空格或控制字符' };
    if (/[\/\\@]/.test(host)) return { ok: false, error: '代理地址不能包含斜杠或 @，请只填主机名/IP（协议、端口、账号请填对应输入框）' };

    const portStr = typeof r.port === 'number' ? String(r.port) : String(r.port == null ? '' : r.port).trim();
    const port = portStr === '' ? NaN : Number(portStr);
    if (!isValidPortNum(port)) return { ok: false, error: '端口必须是 1~65535 之间的整数' };

    const username = String(r.username == null ? '' : r.username);
    const password = String(r.password == null ? '' : r.password);
    if (/[\r\n\x00]/.test(username) || /[\r\n\x00]/.test(password)) {
      return { ok: false, error: '用户名或密码不能包含换行符/回车符' };
    }
    if (username.length > 512 || password.length > 1024) {
      return { ok: false, error: '用户名或密码过长' };
    }

    let name = String(r.name == null ? '' : r.name).trim();
    if (/[\r\n]/.test(name)) return { ok: false, error: '名称不能包含换行符' };
    if (!name) name = scheme + '://' + formatHost(host) + ':' + port;

    const region = String(r.region == null ? '' : r.region).trim().slice(0, 64);
    const note = String(r.note == null ? '' : r.note).slice(0, 500);
    const rotate = r.rotate == null ? true : !!r.rotate;

    return {
      ok: true,
      value: { name, scheme, host, port, username, password, region, note, source: 'manual', rotate }
    };
  }

  return {
    SUPPORTED_PROXY_SCHEMES,
    SCHEME_VALUES,
    normalizeProxyScheme,
    isSupportedProxyScheme,
    getProxySchemeInfo,
    chromeProxyScheme,
    parseProxyUri,
    normalizeManualProxyInput,
    formatHost
  };
});
