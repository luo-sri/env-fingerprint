/**
 * purity.js — 出口 IP 纯净性评分（多源 IP 情报聚合 + 可解释评分）
 *
 * 数据源（全部公开、免密钥、仅按 IP 查询，不发送任何环境/Cookie/账号信息）：
 *   - ipinfo.io widget：privacy 标记（vpn/proxy/tor/relay/hosting）与 ASN/公司类型
 *   - proxycheck.io：proxy 标记、类型（Tor/VPN/Hosting/...）与 risk 0-100
 *   - Shodan InternetDB：开放端口、威胁标签、CVE 列表
 *   - ipwho.is：连接类型（hosting/residential/mobile）、国家与时区（兜底）
 *
 * 评分（0-100，越高越纯净）= 4 个维度按可用权重归一化：
 *   网络类型 35 + 风险与信誉 30 + 端口暴露 15 + 地理一致性 20
 * 任何单一数据源失败/限流都不会抛错：该维度标记不可用并按剩余权重归一化，UI 显示数据源可用情况。
 * 缓存：按 IP 缓存原始情报 10 分钟（最多 200 条），并发同 IP 请求合并为一次，避免拖慢面板与触发限流。
 */
'use strict';

const https = require('https');
const http = require('http');
const net = require('net');

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
const SOURCE_TIMEOUT_MS = 4200;
const MAX_BYTES = 256 * 1024;
const cache = new Map();
const inflight = new Map();

const WEIGHTS = { network: 35, risk: 30, exposure: 15, geo: 20 };
const CATEGORY_META = {
  tor:         { label: 'Tor 出口',        score: 0,  tone: 'fail', riskDeduct: 30 },
  proxy:       { label: '开放/已知代理',    score: 2,  tone: 'fail', riskDeduct: 28 },
  vpn:         { label: 'VPN 出口',        score: 4,  tone: 'fail', riskDeduct: 20 },
  relay:       { label: '隐私中继',        score: 4,  tone: 'fail', riskDeduct: 20 },
  hosting:     { label: '机房/托管 IP',    score: 12, tone: 'warn', riskDeduct: 8 },
  business:    { label: '商业网络',        score: 22, tone: 'ok',   riskDeduct: 3 },
  mobile:      { label: '移动网络',        score: 30, tone: 'ok',   riskDeduct: 1 },
  residential: { label: '住宅/宽带 ISP',   score: 35, tone: 'ok',   riskDeduct: 0 },
  unknown:     { label: '网络类型未知',    score: 18, tone: 'warn', riskDeduct: 10 }
};
const RISKY_PORTS = new Set([21, 23, 25, 135, 139, 445, 1433, 1521, 2049, 2375, 3306, 3389, 5432, 5900, 6379, 9200, 11211, 27017]);
const BAD_TAG_RE = /malware|honeypot|compromis|botnet|(^|-)c2($|-)|open-proxy|spam|abuse|scanner|bruteforce|phishing|ransomware|trojan|backdoor|exploit/i;
const LANG_REGION = { zh: 'CN', ja: 'JP', ko: 'KR', en: 'US', de: 'DE', fr: 'FR', es: 'ES', ru: 'RU', pt: 'BR', it: 'IT', nl: 'NL', tr: 'TR', vi: 'VN', th: 'TH', id: 'ID', ar: 'SA', hi: 'IN', fa: 'IR', uk: 'UA', pl: 'PL', sv: 'SE' };

function clean(v, max) {
  if (v == null) return '';
  return String(v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 80);
}
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function isValidIp(ip) {
  if (typeof ip !== 'string') return false;
  const s = ip.trim();
  return s.length > 0 && s.length <= 45 && net.isIP(s) !== 0;
}
function round1(n) { return Math.round(n * 10) / 10; }

/* ============================== HTTP 抓取 ============================== */
function requestJson(url, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const limit = maxBytes || MAX_BYTES;
    const ms = timeoutMs || SOURCE_TIMEOUT_MS;
    const lib = url.startsWith('https:') ? https : http;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      if (err) reject(err); else resolve(val);
    };
    let req;
    try {
      req = lib.get(url, {
        timeout: ms,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*'
        }
      }, (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return done(new Error('HTTP ' + res.statusCode));
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > limit) { try { req.destroy(); } catch (e) {} return done(new Error('响应过大')); }
          chunks.push(c);
        });
        res.on('end', () => {
          try { done(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch (e) { done(new Error('返回不是有效 JSON')); }
        });
        res.on('error', (e) => done(e));
      });
    } catch (e) { return done(e); }
    const hard = setTimeout(() => { try { req.destroy(); } catch (e) {} done(new Error('请求超时')); }, ms + 400);
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} done(new Error('请求超时')); });
    req.on('error', (e) => done(e));
  });
}

/* ============================== 响应归一化 ============================== */
function normalizeIpinfo(json) {
  const d = json && (json.data || json);
  if (!d || typeof d !== 'object' || !d.ip) return null;
  const p = (d.privacy && typeof d.privacy === 'object') ? d.privacy : {};
  return {
    ip: clean(d.ip, 45),
    hostname: clean(d.hostname, 120),
    countryCode: clean(d.country, 4).toUpperCase(),
    timezone: clean(d.timezone, 64),
    city: clean(d.city, 60),
    asn: clean(d.asn && d.asn.asn, 24),
    asnType: clean(d.asn && d.asn.type, 24),
    companyType: clean(d.company && d.company.type, 24),
    org: clean((d.company && d.company.name) || d.org, 120),
    privacy: {
      vpn: p.vpn === true, proxy: p.proxy === true, tor: p.tor === true,
      relay: p.relay === true, hosting: p.hosting === true,
      service: clean(p.service, 60)
    }
  };
}

function normalizeProxycheck(json, ip) {
  if (!json || typeof json !== 'object' || String(json.status || '').toLowerCase() !== 'ok') return null;
  let d = json[ip];
  if (!d || typeof d !== 'object') {
    const k = Object.keys(json).find(k => k !== 'status' && k !== 'message' && json[k] && typeof json[k] === 'object');
    d = k ? json[k] : null;
  }
  if (!d) return null;
  const risk = (d.risk !== undefined && d.risk !== null && Number.isFinite(Number(d.risk))) ? clamp(Number(d.risk), 0, 100) : null;
  return {
    proxy: String(d.proxy || '').toLowerCase() === 'yes',
    type: clean(d.type, 30),
    risk,
    provider: clean(d.provider, 100),
    org: clean(d.organisation, 100),
    asn: clean(d.asn, 24),
    countryCode: clean(d.isocode, 4).toUpperCase(),
    timezone: clean(d.timezone, 64),
    hostname: clean(d.hostname, 120)
  };
}

function normalizeInternetdb(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.ports)) return null;
  return {
    ports: json.ports.filter(n => Number.isInteger(n) && n > 0 && n < 65536).slice(0, 120),
    tags: (Array.isArray(json.tags) ? json.tags : []).filter(s => typeof s === 'string').map(s => clean(s, 30).toLowerCase()).slice(0, 40),
    vulns: (Array.isArray(json.vulns) ? json.vulns : []).filter(s => typeof s === 'string').map(s => clean(s, 40)).slice(0, 50),
    hostnames: (Array.isArray(json.hostnames) ? json.hostnames : []).filter(s => typeof s === 'string').map(s => clean(s, 120)).slice(0, 20)
  };
}

function normalizeIpwho(json) {
  if (!json || typeof json !== 'object' || json.success === false) return null;
  if (!json.country_code && !json.timezone && !json.connection) return null;
  const conn = (json.connection && typeof json.connection === 'object') ? json.connection : {};
  const tz = (json.timezone && typeof json.timezone === 'object') ? json.timezone : {};
  return {
    countryCode: clean(json.country_code, 4).toUpperCase(),
    timezone: clean(tz.id, 64),
    city: clean(json.city, 60),
    connectionType: clean(conn.type, 24).toLowerCase(),
    org: clean(conn.org || conn.isp, 100),
    asn: conn.asn ? ('AS' + clean(conn.asn, 20)) : '',
    hostname: clean(json.hostname, 120)
  };
}

function sourceSpecs(ip) {
  const enc = encodeURIComponent(ip);
  return [
    ['ipinfo', 'https://ipinfo.io/widget/demo/' + enc],
    ['proxycheck', 'https://proxycheck.io/v2/' + enc + '?vpn=1&asn=1&risk=1'],
    ['internetdb', 'https://internetdb.shodan.io/' + enc],
    ['ipwho', 'https://ipwho.is/' + enc]
  ];
}

async function fetchIntel(ip, opts) {
  const o = opts || {};
  const fetcher = typeof o.fetchJson === 'function' ? o.fetchJson : requestJson;
  const timeoutMs = Number(o.sourceTimeoutMs) > 0 ? Number(o.sourceTimeoutMs) : SOURCE_TIMEOUT_MS;
  const specs = sourceSpecs(ip);
  const results = await Promise.all(specs.map(async ([name, url]) => {
    const t0 = Date.now();
    try {
      const json = await fetcher(url, timeoutMs);
      return { name, json, ms: Date.now() - t0 };
    } catch (e) {
      return { name, error: clean((e && e.message) || e, 120), ms: Date.now() - t0 };
    }
  }));
  const raw = { ipinfo: null, proxycheck: null, internetdb: null, ipwho: null };
  const sources = {};
  for (const r of results) {
    let norm = null;
    if (!r.error) {
      if (r.name === 'ipinfo') norm = normalizeIpinfo(r.json);
      else if (r.name === 'proxycheck') norm = normalizeProxycheck(r.json, ip);
      else if (r.name === 'internetdb') norm = normalizeInternetdb(r.json);
      else if (r.name === 'ipwho') norm = normalizeIpwho(r.json);
    }
    if (norm) {
      raw[r.name] = norm;
      sources[r.name] = { ok: true, ms: r.ms };
    } else {
      sources[r.name] = { ok: false, ms: r.ms, error: r.error || '返回格式无法识别' };
    }
  }
  return { ip, fetchedAt: new Date().toISOString(), sources, ipinfo: raw.ipinfo, proxycheck: raw.proxycheck, internetdb: raw.internetdb, ipwho: raw.ipwho };
}

function pruneCache() {
  if (cache.size <= CACHE_MAX) return;
  const entries = [...cache.entries()].sort((a, b) => a[1].at - b[1].at);
  while (entries.length > CACHE_MAX) {
    const [k] = entries.shift();
    cache.delete(k);
  }
}

/** 获取（带缓存的）原始情报；opts.fresh=true 绕过缓存；opts.cacheTtlMs 可覆盖 TTL（测试用） */
async function getIpIntel(ip, opts) {
  const o = opts || {};
  const addr = String(ip || '').trim();
  if (!isValidIp(addr)) throw new Error('IP 地址格式无效');
  const ttl = Number(o.cacheTtlMs) > 0 ? Number(o.cacheTtlMs) : CACHE_TTL_MS;
  if (!o.fresh) {
    const hit = cache.get(addr);
    if (hit && (Date.now() - hit.at) < ttl) return { intel: hit.intel, cached: true };
  }
  if (inflight.has(addr)) {
    const intel = await inflight.get(addr);
    return { intel, cached: false, shared: true };
  }
  const p = fetchIntel(addr, o).then((intel) => {
    cache.set(addr, { intel, at: Date.now() });
    pruneCache();
    return intel;
  }).finally(() => { inflight.delete(addr); });
  inflight.set(addr, p);
  const intel = await p;
  return { intel, cached: false };
}

/* ============================== 评分（纯函数） ============================== */
function canonicalTz(tz) {
  if (!tz) return '';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: String(tz) }).resolvedOptions().timeZone || ''; } catch (e) { return ''; }
}
function tzOffsetMinutes(tz, date) {
  try {
    const d = date || new Date();
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(d);
    const m = {};
    for (const p of parts) m[p.type] = p.value;
    const asUTC = Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour, +m.minute, +m.second);
    return Math.round((asUTC - d.getTime()) / 60000);
  } catch (e) { return null; }
}
function regionFromLang(lang) {
  const s = clean(lang, 20);
  const m = /^([a-z]{2,3})[-_]([a-z]{2}|[0-9]{3})$/i.exec(s);
  if (m && m[2].length === 2) return m[2].toUpperCase();
  const base = s.toLowerCase().split(/[-_]/)[0];
  return LANG_REGION[base] || '';
}

/**
 * 纯函数评分。intel 为 getIpIntel 的 intel 结构；ctx 为 { tz, lang, region }（浏览器环境/环境地区提示）。
 * 返回 { ok, score, grade, gradeLabel, tone, category, categoryLabel, headline, dimensions, flags, riskScore, ports, riskyPorts, tags, suggestions, limited, sourceOkCount }
 */
function scorePurity(intel, ctx) {
  const it = intel || {};
  const c = ctx || {};
  const ipinfo = it.ipinfo || null;
  const pc = it.proxycheck || null;
  const idb = it.internetdb || null;
  const who = it.ipwho || null;
  const sources = it.sources || {};
  const sourceOkCount = Object.keys(sources).filter(k => sources[k] && sources[k].ok).length;
  if (!ipinfo && !pc && !idb && !who) {
    return {
      ok: false, error: '纯净性数据源暂不可用，请稍后重试', score: null, dimensions: [],
      flags: {}, suggestions: [], limited: true, sourceOkCount: 0, sources: {}
    };
  }
  const privacy = (ipinfo && ipinfo.privacy) || {};
  const tags = (idb && idb.tags) || [];
  const hostnames = [ipinfo && ipinfo.hostname, pc && pc.hostname, who && who.hostname, ...((idb && idb.hostnames) || [])].filter(Boolean);
  const hostStr = hostnames.join(' ').toLowerCase();
  const typeStr = String((pc && pc.type) || '').toLowerCase();
  const connTypes = [
    ipinfo && ipinfo.asnType, ipinfo && ipinfo.companyType, who && who.connectionType
  ].filter(Boolean).map(x => String(x).toLowerCase());
  const allTypes = [typeStr, ...connTypes].join(' ');
  const hasTypeData = !!(ipinfo || pc || who);

  const isTor = privacy.tor === true || typeStr === 'tor' || typeStr.includes('tor ') || tags.includes('tor') || /tor[-_.]?exit|\.tor\.|tor-exit/i.test(hostStr);
  const isVpn = !isTor && (privacy.vpn === true || /\bvpn\b|wireguard|openvpn|ikev2/.test(typeStr) || tags.includes('vpn'));
  const isRelay = !isTor && !isVpn && privacy.relay === true;
  const isProxy = !isTor && !isVpn && !isRelay && (privacy.proxy === true || (pc && pc.proxy === true) || /proxy|socks|compromised/.test(typeStr) || tags.some(t => t === 'proxy' || t === 'open-proxy'));
  const isHosting = privacy.hosting === true || /hosting|datacenter|data center|cloud/.test(typeStr) || connTypes.some(t => /hosting|datacenter|cloud/.test(t)) || tags.some(t => t === 'cloud' || t === 'datacenter');
  const isMobile = connTypes.some(t => t === 'mobile' || t === 'cellular') || /mobile|cellular/.test(typeStr);
  const isBusiness = !isHosting && (connTypes.some(t => t === 'business' || t === 'education' || t === 'government') || /business|education|government/.test(typeStr));

  let category = 'unknown';
  if (isTor) category = 'tor';
  else if (isVpn) category = 'vpn';
  else if (isRelay) category = 'relay';
  else if (isProxy) category = 'proxy';
  else if (isHosting) category = 'hosting';
  else if (isMobile) category = 'mobile';
  else if (isBusiness) category = 'business';
  else if (hasTypeData) category = 'residential';
  const meta = CATEGORY_META[category];

  const dimensions = [];
  // 1) 网络类型 35
  if (category !== 'unknown') {
    dimensions.push({
      key: 'network', label: '网络类型', max: WEIGHTS.network, earned: meta.score,
      percent: Math.round(meta.score / WEIGHTS.network * 100), available: true,
      text: meta.label + (category === 'hosting' ? '（数据中心/云服务商）' : (category === 'residential' ? '（低特征出口）' : '')),
      tone: meta.tone
    });
  } else {
    dimensions.push({ key: 'network', label: '网络类型', max: WEIGHTS.network, earned: 0, percent: 0, available: false, text: '数据源不足，已跳过', tone: 'skip' });
  }

  // 2) 风险与信誉 30
  const riskRaw = (pc && typeof pc.risk === 'number') ? clamp(pc.risk, 0, 100) : null;
  const badTags = tags.filter(t => BAD_TAG_RE.test(t));
  const vulns = (idb && idb.vulns) || [];
  const suspiciousHost = /tor[-_.]?exit|(^|[.\-])(vpn|proxy|socks)([.\-]|$)/i.test(hostStr);
  const riskAvailable = riskRaw !== null || category !== 'unknown' || badTags.length > 0 || vulns.length > 0;
  let riskEarned = 0;
  if (riskAvailable) {
    let base = riskRaw !== null ? (WEIGHTS.risk * (1 - riskRaw / 100)) : WEIGHTS.risk;
    base -= (meta.riskDeduct || 0);
    base -= Math.min(15, badTags.length * 5);
    base -= Math.min(8, vulns.length * 1.5);
    if (suspiciousHost && !['tor', 'vpn', 'proxy'].includes(category)) base -= 3;
    riskEarned = clamp(base, 0, WEIGHTS.risk);
    const riskText = riskRaw !== null ? ('风险评分 ' + Math.round(riskRaw) + '/100') : (riskRaw === null ? '无外部风险分，按特征估算' : '');
    dimensions.push({
      key: 'risk', label: '风险与信誉', max: WEIGHTS.risk, earned: round1(riskEarned),
      percent: Math.round(riskEarned / WEIGHTS.risk * 100), available: true,
      text: riskText + (badTags.length ? (' · 威胁标签 ' + badTags.slice(0, 3).join('/')) : '') + (vulns.length ? (' · CVE ' + vulns.length + ' 条') : ''),
      tone: riskEarned >= 24 ? 'ok' : (riskEarned >= 15 ? 'warn' : 'fail')
    });
  } else {
    dimensions.push({ key: 'risk', label: '风险与信誉', max: WEIGHTS.risk, earned: 0, percent: 0, available: false, text: '风险情报不可用，已跳过', tone: 'skip' });
  }

  // 3) 端口暴露 15
  const ports = (idb && Array.isArray(idb.ports)) ? idb.ports.slice() : [];
  const riskyPorts = ports.filter(p => RISKY_PORTS.has(p));
  if (idb) {
    let exp = WEIGHTS.exposure;
    if (ports.length > 10) exp = 3;
    else if (ports.length > 5) exp = 6;
    else if (ports.length > 2) exp = 10;
    else if (ports.length > 0) exp = 13;
    exp -= Math.min(8, riskyPorts.length * 2);
    exp = clamp(exp, 0, WEIGHTS.exposure);
    dimensions.push({
      key: 'exposure', label: '端口暴露', max: WEIGHTS.exposure, earned: round1(exp),
      percent: Math.round(exp / WEIGHTS.exposure * 100), available: true,
      text: ports.length === 0 ? '未发现开放端口记录' : (ports.length + ' 个开放端口' + (riskyPorts.length ? ('，含高风险 ' + riskyPorts.slice(0, 5).join(', ')) : '')),
      tone: exp >= 12 ? 'ok' : (exp >= 8 ? 'warn' : 'fail')
    });
  } else {
    dimensions.push({ key: 'exposure', label: '端口暴露', max: WEIGHTS.exposure, earned: 0, percent: 0, available: false, text: '端口情报不可用，已跳过', tone: 'skip' });
  }

  // 4) 地理一致性 20（IP 时区/国家 vs 浏览器环境时区/语言）
  const ipTzRaw = (ipinfo && ipinfo.timezone) || (pc && pc.timezone) || (who && who.timezone) || '';
  const ipCountry = ((ipinfo && ipinfo.countryCode) || (pc && pc.countryCode) || (who && who.countryCode) || '').toUpperCase();
  const ctxTzCanon = canonicalTz(c.tz);
  const ipTzCanon = canonicalTz(ipTzRaw);
  const ctxTzRaw = clean(c.tz, 64);
  const hasLangCtx = !!(clean(c.lang, 20) || clean(c.region, 40));
  let geoEarned = 0, geoAvailable = false, geoText = '';
  let tzPart = 0, langPart = 0;
  if ((ipTzRaw || ipCountry) && (ctxTzCanon || hasLangCtx)) {
    geoAvailable = true;
    // 时区 12 分
    if (ipTzCanon && ctxTzCanon) {
      if (ipTzCanon === ctxTzCanon) { tzPart = 12; geoText = '时区一致'; }
      else {
        const a = tzOffsetMinutes(ipTzCanon), b = tzOffsetMinutes(ctxTzCanon);
        const diffH = (a !== null && b !== null) ? Math.abs(a - b) / 60 : 99;
        if (diffH <= 1) { tzPart = 8; geoText = '时区偏移相近（' + ipTzRaw + ' ≠ ' + ctxTzRaw + '）'; }
        else if (ipTzRaw.split('/')[0] === ctxTzRaw.split('/')[0]) { tzPart = 5; geoText = '同一大洲但时区不同（' + ipTzRaw + ' ≠ ' + ctxTzRaw + '）'; }
        else { tzPart = 0; geoText = '时区不一致（IP ' + ipTzRaw + '，环境 ' + ctxTzRaw + '）'; }
      }
    } else if (ctxTzCanon && !ipTzCanon) {
      tzPart = 6; geoText = 'IP 时区未知';
    } else if (!ctxTzCanon && ipTzCanon) {
      tzPart = 6; geoText = '环境时区未知';
    } else {
      tzPart = 6; geoText = '时区信息不足';
    }
    // 语言地区 8 分
    const langRegion = regionFromLang(c.lang);
    const rm = /^([A-Za-z]{2})[-_]/.exec(String(c.region || ''));
    const regionHint = rm ? rm[1].toUpperCase() : '';
    const expectRegion = langRegion || regionHint;
    let langNote = '';
    if (ipCountry && expectRegion) {
      if (ipCountry === expectRegion) { langPart = 8; langNote = '语言/地区与 IP 国家一致'; }
      else { langPart = 0; langNote = '语言地区 ' + expectRegion + ' 与 IP 国家 ' + ipCountry + ' 不一致'; }
    } else if (ipCountry) {
      langPart = 4; langNote = '语言地区未知（中性）';
    } else {
      langPart = 4; langNote = 'IP 国家未知（中性）';
    }
    geoEarned = clamp(tzPart + langPart, 0, WEIGHTS.geo);
    geoText = geoText + '；' + langNote;
    dimensions.push({
      key: 'geo', label: '地理一致性', max: WEIGHTS.geo, earned: geoEarned,
      percent: Math.round(geoEarned / WEIGHTS.geo * 100), available: true, text: geoText,
      tone: geoEarned >= 18 ? 'ok' : (geoEarned >= 10 ? 'warn' : 'fail')
    });
  } else {
    dimensions.push({ key: 'geo', label: '地理一致性', max: WEIGHTS.geo, earned: 0, percent: 0, available: false, text: '时区/地区信息不足，已跳过', tone: 'skip' });
  }

  const availableDims = dimensions.filter(d => d.available);
  const totalWeight = availableDims.reduce((s, d) => s + d.max, 0);
  const totalEarned = availableDims.reduce((s, d) => s + d.earned, 0);
  const rawScore = totalWeight > 0 ? (totalEarned / totalWeight * 100) : 0;
  // 数据源不完整时向中性分 60 收缩，避免"只拿到端口数据就显示 100 分"的高估
  const coverage = totalWeight / 100;
  const score = totalWeight >= 100 ? Math.round(rawScore) : Math.round(rawScore * coverage + 60 * (1 - coverage));
  let grade, gradeLabel, tone;
  if (score >= 85) { grade = 'excellent'; gradeLabel = '纯净'; tone = 'ok'; }
  else if (score >= 70) { grade = 'good'; gradeLabel = '良好'; tone = 'blue'; }
  else if (score >= 50) { grade = 'fair'; gradeLabel = '一般'; tone = 'warn'; }
  else { grade = 'poor'; gradeLabel = '较差'; tone = 'fail'; }

  const flags = { tor: isTor, vpn: isVpn, relay: isRelay, proxy: isProxy, hosting: isHosting, mobile: isMobile };
  const suggestions = [];
  if (category === 'tor') suggestions.push('检测到 Tor 出口，多数站点会直接限制或要求验证，建议更换住宅或普通 ISP 节点');
  else if (category === 'proxy') suggestions.push('检测到开放/已知代理特征，建议更换为住宅或低风险节点');
  else if (category === 'vpn' || category === 'relay') suggestions.push('检测到 VPN/中继特征，对纯净度要求高的站点可能触发验证，可更换住宅 IP');
  else if (category === 'hosting') suggestions.push('该 IP 属于机房/托管网络，风控较严的站点可能降权，可考虑住宅/宽带 ISP 节点');
  if (riskRaw !== null && riskRaw >= 60) suggestions.push('外部风险评分偏高（' + Math.round(riskRaw) + '/100），建议更换节点');
  if (badTags.length) suggestions.push('命中威胁情报标签：' + badTags.slice(0, 4).join('、'));
  if (idb && (riskyPorts.length || ports.length > 5)) {
    suggestions.push('开放端口偏多' + (riskyPorts.length ? ('（含高风险端口 ' + riskyPorts.slice(0, 5).join(', ') + '）') : '') + '，攻击面较大');
  }
  if (geoAvailable && geoEarned < 14) suggestions.push('IP 地理位置与浏览器环境不一致：' + geoText + '；建议让环境时区/语言与代理地区对齐');
  if (!suggestions.length) suggestions.push('未发现明显风险特征，IP 纯净度良好');

  const headline = meta.label + ' · ' +
    (riskRaw !== null ? ('风险评分 ' + Math.round(riskRaw) + '/100') : (riskAvailable ? '综合风险较低' : '风险情报不足')) +
    (idb ? (' · 开放端口 ' + ports.length + ' 个') : '') +
    (geoAvailable ? (geoEarned >= 18 ? ' · 地理一致' : ' · 地理不一致') : '');

  return {
    ok: true,
    score, grade, gradeLabel, tone,
    category, categoryLabel: meta.label,
    headline, dimensions, flags,
    riskScore: riskRaw, ports, riskyPorts, tags: tags.slice(0, 12),
    suggestions, limited: sourceOkCount < 2 || totalWeight < 65, sourceOkCount, sources, coverage: round1(coverage)
  };
}

/** 完整入口：获取情报 + 评分；永不抛出（返回 {ok:false,error}） */
async function checkPurity(ip, ctx, opts) {
  const addr = String(ip || '').trim();
  const o = opts || {};
  const started = Date.now();
  const checkedAt = new Date().toISOString();
  if (!isValidIp(addr)) return { ok: false, error: 'IP 地址格式无效', ip: addr, checkedAt };
  try {
    const got = await getIpIntel(addr, o);
    const scored = scorePurity(got.intel, ctx || {});
    if (!scored.ok) return Object.assign({ ip: addr, cached: !!got.cached, latencyMs: Date.now() - started, checkedAt }, scored);
    return Object.assign({ ip: addr, cached: !!got.cached, latencyMs: Date.now() - started, checkedAt, fetchedAt: got.intel.fetchedAt }, scored);
  } catch (e) {
    return { ok: false, error: '纯净性检测失败：' + clean((e && e.message) || e, 100), ip: addr, cached: false, latencyMs: Date.now() - started, checkedAt };
  }
}

function clearCache() { cache.clear(); inflight.clear(); }

module.exports = {
  WEIGHTS, CATEGORY_META, CACHE_TTL_MS, CACHE_MAX,
  isValidIp,
  requestJson,
  normalizeIpinfo, normalizeProxycheck, normalizeInternetdb, normalizeIpwho,
  getIpIntel, scorePurity, checkPurity, clearCache,
  _internal: { clean, clamp, canonicalTz, tzOffsetMinutes, regionFromLang, sourceSpecs }
};
