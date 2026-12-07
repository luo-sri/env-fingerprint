/**
 * proxy-sources.js — 免费代理源清单与解析器
 *
 * 设计目的：
 *   1. 源定义从 main.js 里抽出来，便于单测/巡检（tests/integration/test-sources.js）；
 *   2. 每个源可声明 cap（单源配额）与 cn（是否国内 IP 源），避免超大源挤掉其他源；
 *   3. 抓取函数协议感知（http/https + 跟随一次重定向），国内站点多为 http 且会跳转。
 *
 * 维护须知（2026-11-02 逐条实测）：
 *   - raw.githubusercontent.com 在国内经常连不上 → 优先提供 jsDelivr 镜像（cdn.jsdelivr.net）；
 *   - 失效源：proxyscrape v2（超时）、proxy-list.download（502）、elliottophellia/proxylist（404）、
 *     prxlst/proxy-list（404）、mmpx12（超时）、zloi-user/hideip（超时）；
 *   - 国内免费站（89ip.cn / ip3366）是 HTML 表格，需要按 <tr>/<td> 解析，且刷新即更新（长期可刷）。
 */
'use strict';

const https = require('https');
const http = require('http');

/* ============================ 解析器 ============================ */

/** 纯 ip:port 列表 */
function parseHostPort(scheme) {
  return (t) => String(t || '').split('\n')
    .map(l => l.trim())
    .filter(l => /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(l))
    .map(l => {
      const i = l.indexOf(':');
      return { host: l.slice(0, i), port: parseInt(l.slice(i + 1), 10), scheme };
    })
    .filter(x => x.port > 0 && x.port < 65536);
}

/** URI 列表：http://1.2.3.4:8080 / socks5://1.2.3.4:1080 */
function parseUriList(fallbackScheme) {
  return (t) => [...String(t || '').matchAll(/(socks5|socks4|https?):\/\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})/gi)]
    .map(m => ({ host: m[2], port: parseInt(m[3], 10), scheme: (m[1] || fallbackScheme).toLowerCase() }))
    .filter(x => x.port > 0 && x.port < 65536);
}

/** geonode JSON API */
function parseGeonode(scheme) {
  return (t) => {
    try {
      return (JSON.parse(t).data || []).map(p => ({
        host: p.ip,
        port: parseInt(p.port, 10),
        scheme: (p.protocols && String(p.protocols[0]).toLowerCase() === 'socks5') ? 'socks5' : scheme
      })).filter(x => x.host && x.port > 0);
    } catch (e) { return []; }
  };
}

/** fate0 风格：每行一个 JSON 对象 */
function parseJsonl() {
  return (t) => String(t || '').split('\n').filter(l => l.trim()).map(l => {
    try {
      const j = JSON.parse(l);
      return { host: j.host, port: parseInt(j.port, 10), scheme: (j.type || 'http').toLowerCase() };
    } catch (e) { return null; }
  }).filter(Boolean).filter(x => x.host && x.port > 0);
}

/** 国内免费代理站 HTML 表格（89ip.cn / ip3366）：逐行取 IP + 端口，并按类型列判定协议 */
function parseCnHtmlTable(defaultScheme) {
  return (t) => {
    const out = [];
    const rows = String(t || '').match(/<tr[\s\S]*?<\/tr>/gi) || [];
    for (const row of rows) {
      const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
        .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim());
      if (cells.length < 2) continue;
      let ip = '', port = 0, typeCell = '';
      for (let i = 0; i < cells.length; i++) {
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(cells[i]) && /^\d{2,5}$/.test(cells[i + 1] || '')) {
          ip = cells[i];
          port = parseInt(cells[i + 1], 10);
          typeCell = cells.slice(i + 2, i + 4).join(' ').toUpperCase();
          break;
        }
      }
      if (!ip || !port || port < 1 || port > 65535) continue;
      let scheme = defaultScheme;
      if (/SOCKS5/.test(typeCell)) scheme = 'socks5';
      else if (/SOCKS4/.test(typeCell)) scheme = 'socks4';
      out.push({ host: ip, port, scheme });
    }
    return out;
  };
}

/* ============================ 源清单 ============================ */
// cap：单源最多取多少条；cn：是否国内 IP 源（抽样时保底保留）
const PROXY_SOURCES = [
  // ---- GitHub raw：HTTP ----
  { id: 'speedx-http', name: 'TheSpeedX/http', url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt', scheme: 'http', cap: 320, parse: parseHostPort('http') },
  { id: 'monosans-http', name: 'monosans/http', url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt', scheme: 'http', cap: 260, parse: parseHostPort('http') },
  { id: 'clarketm-http', name: 'clarketm/http', url: 'https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt', scheme: 'http', cap: 260, parse: parseHostPort('http') },
  { id: 'shifty-http', name: 'ShiftyTR/http', url: 'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/http.txt', scheme: 'http', cap: 200, parse: parseHostPort('http') },
  { id: 'jetkai-http', name: 'jetkai/http', url: 'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-http.txt', scheme: 'http', cap: 200, parse: parseHostPort('http') },
  { id: 'openproxylist-http', name: 'openproxylist/http', url: 'https://api.openproxylist.xyz/http.txt', scheme: 'http', cap: 260, parse: parseHostPort('http') },
  { id: 'sunny-scraper', name: 'sunny9577/scraper', url: 'https://raw.githubusercontent.com/sunny9577/proxy-scraper/master/proxies.txt', scheme: 'http', cap: 200, parse: parseHostPort('http') },
  { id: 'fate0-list', name: 'fate0/proxylist', url: 'https://raw.githubusercontent.com/fate0/proxylist/master/proxy.list', scheme: 'http', cap: 200, parse: parseJsonl() },
  { id: 'vakhov-http', name: 'vakhov/fresh-http', url: 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt', scheme: 'http', cap: 200, parse: parseHostPort('http') },
  { id: 'proxifly-http', name: 'proxifly/http', url: 'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt', scheme: 'http', cap: 300, parse: parseUriList('http') },

  // ---- GitHub raw：SOCKS5 ----
  { id: 'speedx-s5', name: 'TheSpeedX/socks5', url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt', scheme: 'socks5', cap: 280, parse: parseHostPort('socks5') },
  { id: 'monosans-s5', name: 'monosans/socks5', url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt', scheme: 'socks5', cap: 240, parse: parseHostPort('socks5') },
  { id: 'shifty-s5', name: 'ShiftyTR/socks5', url: 'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/socks5.txt', scheme: 'socks5', cap: 200, parse: parseHostPort('socks5') },
  { id: 'jetkai-s5', name: 'jetkai/socks5', url: 'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-socks5.txt', scheme: 'socks5', cap: 200, parse: parseHostPort('socks5') },
  { id: 'openproxylist-s5', name: 'openproxylist/socks5', url: 'https://api.openproxylist.xyz/socks5.txt', scheme: 'socks5', cap: 300, parse: parseHostPort('socks5') },
  { id: 'hookzof-s5', name: 'hookzof/socks5_list', url: 'https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt', scheme: 'socks5', cap: 250, parse: parseHostPort('socks5') },

  // ---- GitHub raw：SOCKS4 ----
  { id: 'speedx-s4', name: 'TheSpeedX/socks4', url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks4.txt', scheme: 'socks4', cap: 200, parse: parseHostPort('socks4') },
  { id: 'monosans-s4', name: 'monosans/socks4', url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt', scheme: 'socks4', cap: 200, parse: parseHostPort('socks4') },
  { id: 'shifty-s4', name: 'ShiftyTR/socks4', url: 'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/socks4.txt', scheme: 'socks4', cap: 180, parse: parseHostPort('socks4') },
  { id: 'openproxylist-s4', name: 'openproxylist/socks4', url: 'https://api.openproxylist.xyz/socks4.txt', scheme: 'socks4', cap: 200, parse: parseHostPort('socks4') },

  // ---- API ----
  { id: 'geonode-http', name: 'geonode/http', url: 'https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc', scheme: 'http', cap: 300, parse: parseGeonode('http') },
  { id: 'geonode-s5', name: 'geonode/socks5', url: 'https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&protocols=socks5&sort_by=lastChecked&sort_type=desc', scheme: 'socks5', cap: 200, parse: parseGeonode('socks5') },
  { id: 'geonode-s4', name: 'geonode/socks4', url: 'https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&protocols=socks4&sort_by=lastChecked&sort_type=desc', scheme: 'socks4', cap: 160, parse: parseGeonode('socks4') },
  { id: 'geonode-cn', name: 'geonode/中国区', url: 'https://proxylist.geonode.com/api/proxy-list?limit=200&page=1&country=CN&sort_by=lastChecked&sort_type=desc', scheme: 'http', cap: 120, cn: true, parse: parseGeonode('http') },

  // ---- jsDelivr 镜像（国内可达性关键；raw.githubusercontent.com 常被墙/抖动）----
  // 同一份清单在 jsDelivr 上通常可达，关键源以这里为准（raw 仅作兜底，不列入必须可用）
  { id: 'jsd-speedx-http', name: 'jsDelivr TheSpeedX/http', url: 'https://cdn.jsdelivr.net/gh/TheSpeedX/PROXY-List@master/http.txt', scheme: 'http', cap: 300, parse: parseHostPort('http') },
  { id: 'jsd-speedx-s5', name: 'jsDelivr TheSpeedX/socks5', url: 'https://cdn.jsdelivr.net/gh/TheSpeedX/PROXY-List@master/socks5.txt', scheme: 'socks5', cap: 300, parse: parseHostPort('socks5') },
  { id: 'jsd-monosans-http', name: 'jsDelivr monosans/http', url: 'https://cdn.jsdelivr.net/gh/monosans/proxy-list@main/proxies/http.txt', scheme: 'http', cap: 200, parse: parseHostPort('http') },
  { id: 'jsd-proxifly-all', name: 'jsDelivr proxifly/all', url: 'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.txt', scheme: 'http', cap: 400, parse: parseUriList('http') },
  { id: 'jsd-proxifly-http', name: 'jsDelivr proxifly/http', url: 'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt', scheme: 'http', cap: 300, parse: parseUriList('http') },
  { id: 'jsd-hookzof-s5', name: 'jsDelivr hookzof/socks5', url: 'https://cdn.jsdelivr.net/gh/hookzof/socks5_list@master/proxy.txt', scheme: 'socks5', cap: 250, parse: parseHostPort('socks5') },
  { id: 'jsd-clarketm-http', name: 'jsDelivr clarketm/http', url: 'https://cdn.jsdelivr.net/gh/clarketm/proxy-list@master/proxy-list-raw.txt', scheme: 'http', cap: 260, parse: parseHostPort('http') },
  { id: 'jsd-vakhov-http', name: 'jsDelivr vakhov/fresh', url: 'https://cdn.jsdelivr.net/gh/vakhov/fresh-proxy-list@master/http.txt', scheme: 'http', cap: 200, parse: parseHostPort('http') },

  // ---- 国内免费代理站（HTML 表格，国内 IP，长期可刷）----
  { id: 'cn-89ip', name: '89ip.cn', url: 'https://www.89ip.cn/index_1.html', scheme: 'http', cap: 60, cn: true, parse: parseCnHtmlTable('http') },
  { id: 'cn-ip3366', name: 'ip3366.net', url: 'http://www.ip3366.net/free/?stype=1', scheme: 'http', cap: 60, cn: true, parse: parseCnHtmlTable('http') }
];

/* ============================ 抓取 ============================ */

/** 协议感知抓取（跟随最多 2 次重定向） */
function fetchSourceText(url, timeoutMs) {
  const timeout = timeoutMs || 12000;
  const go = (u, redirects) => new Promise((resolve, reject) => {
    const mod = /^http:\/\//i.test(u) ? http : https;
    const req = mod.get(u, {
      timeout,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept': 'text/html,application/json,text/plain,*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, u).href;
        return go(next, redirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (data.length < 4000000) data += c; });
      res.on('end', () => resolve(data));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('fetch timeout')); });
    req.on('error', reject);
  });
  return go(url, 2);
}

/** 拉取全部源，返回 { list, stats } */
async function fetchAllSources(sources) {
  const srcs = sources || PROXY_SOURCES;
  const settled = await Promise.allSettled(srcs.map(s => fetchSourceText(s.url)));
  const list = [];
  const stats = [];
  for (let i = 0; i < srcs.length; i++) {
    const s = srcs[i];
    const r = settled[i];
    if (r.status !== 'fulfilled') {
      stats.push({ id: s.id, name: s.name, ok: false, count: 0, error: String(r.reason && r.reason.message || r.reason) });
      continue;
    }
    let parsed = (s.parse(r.value) || []).filter(p => p && p.host && p.port);
    if (parsed.length > (s.cap || 400)) parsed = parsed.slice(0, s.cap || 400);
    stats.push({ id: s.id, name: s.name, ok: true, count: parsed.length, cn: !!s.cn });
    parsed.forEach(p => list.push(Object.assign({ srcId: s.id, cn: !!s.cn }, p)));
  }
  return { list, stats };
}

module.exports = {
  PROXY_SOURCES,
  fetchSourceText,
  fetchAllSources,
  parseHostPort,
  parseUriList,
  parseGeonode,
  parseJsonl,
  parseCnHtmlTable
};
