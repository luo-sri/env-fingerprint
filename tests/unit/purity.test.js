'use strict';
/**
 * IP 纯净性评分单元测试：
 *  - 输入校验 / 四个数据源响应归一化与字段清洗
 *  - 评分场景：干净住宅、机房、VPN、Tor、开放代理、地理不一致、单一数据源降级
 *  - checkPurity：并发请求、缓存命中、fresh 绕过、单源失败降级、全失败、IPv6 URL 编码
 */
const { test } = require('node:test');
const assert = require('node:assert');
const purity = require('../../src/controller/purity');

const CTX_US = { tz: 'America/New_York', lang: 'en-US', region: 'US-美国' };
const CTX_LA = { tz: 'America/Los_Angeles', lang: 'en-US', region: 'US-美国' };
const CTX_CN = { tz: 'Asia/Shanghai', lang: 'zh-CN', region: 'CN-中国' };

function mkIntel(parts) {
  const p = parts || {};
  return {
    ip: p.ip || '203.0.113.10', fetchedAt: new Date().toISOString(),
    sources: p.sources || { ipinfo: { ok: true, ms: 10 }, proxycheck: { ok: true, ms: 10 }, internetdb: { ok: true, ms: 10 }, ipwho: { ok: true, ms: 10 } },
    ipinfo: p.ipinfo === undefined ? null : p.ipinfo,
    proxycheck: p.proxycheck === undefined ? null : p.proxycheck,
    internetdb: p.internetdb === undefined ? null : p.internetdb,
    ipwho: p.ipwho === undefined ? null : p.ipwho
  };
}
function cleanResidential(overrides) {
  const o = overrides || {};
  return mkIntel({
    ipinfo: {
      hostname: '', countryCode: 'US', timezone: 'America/New_York', city: 'New York', asn: 'AS7922', asnType: 'isp', companyType: 'isp', org: 'Comcast',
      privacy: { vpn: false, proxy: false, tor: false, relay: false, hosting: false, service: '' }
    },
    proxycheck: { proxy: false, type: 'Residential', risk: 0, provider: 'Comcast', org: 'Comcast', asn: 'AS7922', countryCode: 'US', timezone: 'America/New_York', hostname: '' },
    internetdb: { ports: [], tags: [], vulns: [], hostnames: [] },
    ipwho: { countryCode: 'US', timezone: 'America/New_York', city: 'New York', connectionType: 'residential', org: 'Comcast', asn: 'AS7922', hostname: '' },
    ...o
  });
}

test('purity.isValidIp: 仅接受合法 IPv4 / IPv6，拒绝 URL/域名/注入字符', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '203.0.113.10', '2001:db8::1', '::1', ' 8.8.8.8 ']) {
    assert.strictEqual(purity.isValidIp(ip), true, ip);
  }
  for (const bad of ['', '   ', 'example.com', '8.8.8.8/24', '8.8.8.8:53', 'http://8.8.8.8', '8.8.8.8?x=1', '999.1.1.1', 'a'.repeat(60), null, undefined, 12345, '8.8.8.8 extra']) {
    assert.strictEqual(purity.isValidIp(bad), false, String(bad));
  }
});

test('purity 归一化：解析四源响应并清洗危险字符/裁剪长度', () => {
  const ii = purity.normalizeIpinfo({ data: { ip: '8.8.8.8', hostname: 'dns.google', country: 'us', timezone: 'America/Los_Angeles', city: 'Mountain View', asn: { asn: 'AS15169', type: 'hosting' }, company: { name: 'Google <script>', type: 'hosting' }, privacy: { vpn: false, proxy: false, tor: false, relay: false, hosting: true, service: '' } } });
  assert.strictEqual(ii.countryCode, 'US');
  assert.strictEqual(ii.privacy.hosting, true);
  assert.ok(!ii.org.includes('<') && !ii.org.includes('>'), '组织名应清洗尖括号');
  assert.strictEqual(purity.normalizeIpinfo({ data: {} }), null);
  assert.strictEqual(purity.normalizeIpinfo(null), null);

  const pc = purity.normalizeProxycheck({ status: 'ok', '8.8.8.8': { proxy: 'no', type: 'Business', risk: 150, isocode: 'us', timezone: 'America/Los_Angeles' } }, '8.8.8.8');
  assert.strictEqual(pc.proxy, false);
  assert.strictEqual(pc.risk, 100, 'risk 应裁剪到 0-100');
  assert.strictEqual(pc.countryCode, 'US');
  assert.strictEqual(purity.normalizeProxycheck({ status: 'denied', message: 'rate limit' }, '8.8.8.8'), null);
  assert.strictEqual(purity.normalizeProxycheck({ status: 'ok' }, '8.8.8.8'), null);

  const idb = purity.normalizeInternetdb({ ports: [22, 70000, '80', -1], tags: ['Tor', '<b>proxy</b>'], vulns: ['CVE-2024-1'], hostnames: ['a.example'] });
  assert.deepStrictEqual(idb.ports, [22]);
  assert.strictEqual(idb.tags[0], 'tor');
  assert.ok(!idb.tags[1].includes('<'));
  assert.deepStrictEqual(idb.vulns, ['CVE-2024-1']);
  assert.strictEqual(purity.normalizeInternetdb({ error: '404' }), null);

  assert.strictEqual(purity.normalizeIpwho({ success: false, message: 'invalid' }), null);
  const who = purity.normalizeIpwho({ success: true, country_code: 'jp', city: 'Tokyo', timezone: { id: 'Asia/Tokyo' }, connection: { asn: 2516, org: 'KDDI', type: 'residential' } });
  assert.strictEqual(who.countryCode, 'JP');
  assert.strictEqual(who.connectionType, 'residential');
  assert.strictEqual(who.asn, 'AS2516');
});

test('scorePurity: 干净住宅 + 时区/语言一致 → 100 分（纯净）', () => {
  const r = purity.scorePurity(cleanResidential(), CTX_US);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.score, 100);
  assert.strictEqual(r.grade, 'excellent');
  assert.strictEqual(r.gradeLabel, '纯净');
  assert.strictEqual(r.tone, 'ok');
  assert.strictEqual(r.category, 'residential');
  assert.strictEqual(r.flags.hosting, false);
  assert.strictEqual(r.limited, false);
  assert.strictEqual(r.dimensions.length, 4);
  assert.ok(r.dimensions.every(d => d.available));
  assert.ok(r.suggestions[0].includes('未发现明显风险'));
  assert.ok(r.headline.includes('住宅'));
});

test('scorePurity: 机房/托管 IP（如公共 DNS）→ 一般，机房标签与建议', () => {
  const intel = mkIntel({
    ipinfo: { hostname: 'dns.google', countryCode: 'US', timezone: 'America/Los_Angeles', asnType: 'hosting', companyType: 'hosting', org: 'Google LLC', privacy: { vpn: false, proxy: false, tor: false, relay: false, hosting: true, service: '' } },
    proxycheck: { proxy: false, type: 'Business', risk: 0, countryCode: 'US', timezone: 'America/Los_Angeles' },
    internetdb: { ports: [53, 443], tags: ['http3', 'pqc'], vulns: [], hostnames: ['dns.google'] },
    ipwho: { countryCode: 'US', timezone: 'America/Los_Angeles', connectionType: 'hosting' }
  });
  const r = purity.scorePurity(intel, CTX_LA);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.category, 'hosting');
  assert.strictEqual(r.flags.hosting, true);
  assert.strictEqual(r.score, 67);
  assert.strictEqual(r.grade, 'fair');
  assert.strictEqual(r.riskScore, 0);
  assert.deepStrictEqual(r.ports, [53, 443]);
  assert.ok(r.suggestions.some(s => s.includes('机房/托管')));
});

test('scorePurity: Tor 出口 + 风险 100 + 地理不一致 → 较差，命中多条建议', () => {
  const intel = mkIntel({
    ipinfo: { hostname: 'berlin01.tor-exit.example', countryCode: 'DE', timezone: 'Europe/Berlin', asnType: 'hosting', org: 'Artikel10', privacy: { vpn: false, proxy: false, tor: true, relay: false, hosting: true, service: '' } },
    proxycheck: { proxy: true, type: 'TOR', risk: 100, countryCode: 'DE', timezone: 'Europe/Berlin', hostname: 'berlin01.tor-exit.example' },
    internetdb: { ports: [80, 443, 9001, 9002], tags: ['tor', 'self-signed'], vulns: [], hostnames: [] },
    ipwho: { countryCode: 'DE', timezone: 'Europe/Berlin', connectionType: 'hosting' }
  });
  const r = purity.scorePurity(intel, CTX_LA);
  assert.strictEqual(r.category, 'tor');
  assert.strictEqual(r.flags.tor, true);
  assert.strictEqual(r.riskScore, 100);
  assert.ok(r.score <= 15, 'Tor 出口评分应很低，实际 ' + r.score);
  assert.strictEqual(r.grade, 'poor');
  assert.ok(r.suggestions.some(s => s.includes('Tor')));
  assert.ok(r.suggestions.some(s => s.includes('风险评分偏高')));
  assert.ok(r.suggestions.some(s => s.includes('不一致')));
});

test('scorePurity: VPN 出口（即使外部风险分较低）→ 较差', () => {
  const intel = mkIntel({
    ipinfo: { hostname: '', countryCode: 'JP', timezone: 'Asia/Tokyo', asnType: 'hosting', privacy: { vpn: true, proxy: false, tor: false, relay: false, hosting: true, service: 'M247' } },
    proxycheck: { proxy: false, type: 'VPN', risk: 30, countryCode: 'JP', timezone: 'Asia/Tokyo' },
    internetdb: { ports: [], tags: [], vulns: [], hostnames: [] },
    ipwho: { countryCode: 'JP', timezone: 'Asia/Tokyo', connectionType: 'hosting' }
  });
  const r = purity.scorePurity(intel, { tz: 'Asia/Tokyo', lang: 'ja-JP', region: 'JP-日本' });
  assert.strictEqual(r.category, 'vpn');
  assert.strictEqual(r.flags.vpn, true);
  assert.strictEqual(r.flags.hosting, true);
  assert.ok(r.score < 50, 'VPN 应低于 50 分，实际 ' + r.score);
  assert.strictEqual(r.grade, 'poor');
  assert.ok(r.suggestions.some(s => s.includes('VPN')));
});

test('scorePurity: 开放代理/被入侵主机 + 威胁标签 + 高风险端口 → 低分并给出对应建议', () => {
  const intel = mkIntel({
    ipinfo: { hostname: '', countryCode: 'GB', timezone: 'Europe/London', asnType: 'hosting', privacy: { vpn: false, proxy: true, tor: false, relay: false, hosting: false, service: '' } },
    proxycheck: { proxy: true, type: 'Compromised', risk: 85, countryCode: 'GB', timezone: 'Europe/London' },
    internetdb: { ports: [22, 445, 3389], tags: ['open-proxy', 'honeypot'], vulns: ['CVE-2024-0001', 'CVE-2024-0002'], hostnames: [] },
    ipwho: { countryCode: 'GB', timezone: 'Europe/London', connectionType: 'residential' }
  });
  const r = purity.scorePurity(intel, { tz: 'Europe/London', lang: 'en-GB', region: 'GB-英国' });
  assert.strictEqual(r.category, 'proxy');
  assert.strictEqual(r.flags.proxy, true);
  assert.deepStrictEqual(r.riskyPorts, [445, 3389]);
  assert.ok(r.score < 40, '开放代理评分应很低，实际 ' + r.score);
  assert.strictEqual(r.grade, 'poor');
  assert.ok(r.suggestions.some(s => s.includes('代理')));
  assert.ok(r.suggestions.some(s => s.includes('威胁情报标签')));
  assert.ok(r.suggestions.some(s => s.includes('开放端口')));
});

test('scorePurity: 住宅 IP 但环境时区/语言与 IP 不一致 → 地理维度 0 分并提示对齐', () => {
  const r = purity.scorePurity(cleanResidential(), CTX_CN);
  assert.strictEqual(r.ok, true);
  const geo = r.dimensions.find(d => d.key === 'geo');
  assert.strictEqual(geo.earned, 0);
  assert.ok(geo.text.includes('时区不一致') && geo.text.includes('不一致'));
  assert.strictEqual(r.score, 80);
  assert.strictEqual(r.grade, 'good');
  assert.ok(r.suggestions.some(s => s.includes('不一致')));
});

test('scorePurity: 仅端口情报可用时向中性分收缩并标记 limited，避免误报 100 分', () => {
  const intel = mkIntel({
    sources: { ipinfo: { ok: false, error: 'timeout' }, proxycheck: { ok: false, error: 'HTTP 429' }, internetdb: { ok: true, ms: 100 }, ipwho: { ok: false, error: 'HTTP 500' } },
    ipinfo: null, proxycheck: null, internetdb: { ports: [], tags: [], vulns: [], hostnames: [] }, ipwho: null
  });
  const r = purity.scorePurity(intel, CTX_US);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.limited, true);
  assert.strictEqual(r.sourceOkCount, 1);
  assert.strictEqual(r.score, 66);
  assert.strictEqual(r.grade, 'fair');
  assert.strictEqual(r.dimensions.find(d => d.key === 'network').available, false);
  assert.strictEqual(r.dimensions.find(d => d.key === 'exposure').available, true);
});

test('scorePurity: 全部数据源不可用 → ok:false，不编造评分', () => {
  const r = purity.scorePurity(mkIntel({ sources: {}, ipinfo: null, proxycheck: null, internetdb: null, ipwho: null }), CTX_US);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.score, null);
  assert.match(r.error, /数据源暂不可用/);
});

test('checkPurity: 并发去重、缓存命中、fresh 绕过、单源失败降级与 IPv6 编码', async () => {
  purity.clearCache();
  const raw = {
    ipinfo: { data: { ip: '1.2.3.4', country: 'US', timezone: 'America/New_York', asn: { asn: 'AS7922', type: 'isp' }, company: { name: 'Comcast', type: 'isp' }, privacy: { vpn: false, proxy: false, tor: false, relay: false, hosting: false } } },
    proxycheck: { status: 'ok', '1.2.3.4': { proxy: 'no', type: 'Residential', risk: 0, isocode: 'US', timezone: 'America/New_York' } },
    internetdb: { ports: [], tags: [], vulns: [], hostnames: [] },
    ipwho: { success: true, country_code: 'US', timezone: { id: 'America/New_York' }, connection: { type: 'residential' } }
  };
  let calls = [];
  let failInternetdb = false;
  const fetcher = async (url) => {
    calls.push(url);
    if (url.includes('ipinfo.io')) return raw.ipinfo;
    if (url.includes('proxycheck.io')) return raw.proxycheck;
    if (url.includes('shodan.io')) { if (failInternetdb) throw new Error('HTTP 404'); return raw.internetdb; }
    if (url.includes('ipwho.is')) return raw.ipwho;
    throw new Error('unexpected url ' + url);
  };

  // 1) 首次调用：4 个源并行
  const r1 = await purity.checkPurity('1.2.3.4', CTX_US, { fetchJson: fetcher });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.score, 100);
  assert.strictEqual(r1.cached, false);
  assert.strictEqual(r1.sourceOkCount, 4);
  assert.strictEqual(calls.length, 4);
  assert.ok(calls.some(u => u.includes('https://ipinfo.io/widget/demo/1.2.3.4')));
  assert.ok(calls.some(u => u.includes('https://proxycheck.io/v2/1.2.3.4?vpn=1&asn=1&risk=1')));
  assert.ok(calls.some(u => u.includes('https://internetdb.shodan.io/1.2.3.4')));
  assert.ok(calls.some(u => u.includes('https://ipwho.is/1.2.3.4')));

  // 2) 缓存命中：不再发请求
  const t0 = Date.now();
  const r2 = await purity.checkPurity('1.2.3.4', CTX_US, { fetchJson: fetcher });
  assert.strictEqual(r2.cached, true);
  assert.strictEqual(r2.score, 100);
  assert.strictEqual(calls.length, 4);
  assert.ok(Date.now() - t0 < 100, '缓存命中应非常快');

  // 3) fresh=1 绕过缓存
  const r3 = await purity.checkPurity('1.2.3.4', CTX_US, { fetchJson: fetcher, fresh: true });
  assert.strictEqual(r3.cached, false);
  assert.strictEqual(calls.length, 8);

  // 4) 并发同 IP 合并为一次抓取
  purity.clearCache();
  calls = [];
  const [c1, c2] = await Promise.all([
    purity.checkPurity('1.2.3.4', CTX_US, { fetchJson: fetcher }),
    purity.checkPurity('1.2.3.4', CTX_US, { fetchJson: fetcher })
  ]);
  assert.strictEqual(c1.ok, true); assert.strictEqual(c2.ok, true);
  assert.strictEqual(calls.length, 4, '并发同 IP 只应抓取 4 次');

  // 5) 单源失败：仍返回评分并标记该源不可用
  purity.clearCache();
  failInternetdb = true;
  calls = [];
  const r4 = await purity.checkPurity('1.2.3.4', CTX_US, { fetchJson: fetcher });
  assert.strictEqual(r4.ok, true);
  assert.strictEqual(r4.sources.internetdb.ok, false);
  assert.match(r4.sources.internetdb.error, /404/);
  assert.strictEqual(r4.sourceOkCount, 3);
  assert.strictEqual(r4.score, 94);
  assert.strictEqual(r4.limited, false);

  // 6) 全部源失败 → ok:false 不抛异常
  failInternetdb = true;
  purity.clearCache();
  const allFail = async () => { throw new Error('network down'); };
  const r5 = await purity.checkPurity('1.2.3.4', CTX_US, { fetchJson: allFail });
  assert.strictEqual(r5.ok, false);
  assert.match(r5.error, /数据源暂不可用/);

  // 7) 非法 IP 直接拒绝，不触发任何请求
  let badCalls = 0;
  const r6 = await purity.checkPurity('http://evil.example', CTX_US, { fetchJson: async () => { badCalls++; return {}; } });
  assert.strictEqual(r6.ok, false);
  assert.match(r6.error, /IP 地址格式无效/);
  assert.strictEqual(badCalls, 0);

  // 8) IPv6 地址做 URL 编码
  purity.clearCache();
  const urls = [];
  const v6fetch = async (url) => {
    urls.push(url);
    if (url.includes('ipinfo.io')) return { data: { ip: '2001:db8::1', country: 'US', timezone: 'America/New_York', privacy: {} } };
    if (url.includes('proxycheck.io')) return { status: 'denied' };
    if (url.includes('shodan.io')) throw new Error('HTTP 404');
    return { success: true, country_code: 'US', timezone: { id: 'America/New_York' }, connection: { type: 'residential' } };
  };
  const r7 = await purity.checkPurity('2001:db8::1', CTX_US, { fetchJson: v6fetch });
  assert.strictEqual(r7.ok, true);
  assert.ok(urls.every(u => u.includes('2001%3Adb8%3A%3A1')), 'IPv6 必须编码后拼入 URL');
  purity.clearCache();
});
