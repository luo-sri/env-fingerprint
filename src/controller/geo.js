/**
 * geo.js — 代理 IP 归属地标注（多源降级 + 可观测失败）
 *
 * 为什么要单独成模块（v2.4.5）：
 *   1. 原实现藏在 main.js 里，依赖真实网络，无法单测 —— 结果就是"日志显示
 *      tagged:0 failed:0、界面满屏未知地区"这种问题只能靠用户反馈发现；
 *   2. 只依赖 ip-api 一个接口（HTTP POST），它一限流/超时/被拦，整批全空，
 *      而且错误被 resolve([]) 吞掉，日志里完全看不出来。
 *
 * 现在的策略：
 *   ① ip-api 批量（唯一同时给国家 + 城市），12s 超时、失败重试 1 次；
 *   ② 仍未标注的用 country.is 补国家（免费、无 key，实测国内 250~1000ms，并发 12）；
 *   ③ 两个来源都查不到的 IP 会出现在 errors / failed 里，UI 能如实告诉用户原因。
 */
'use strict';

// 国家码 → 统一地区标签（UI 与内核节点名共用同一套命名）
const CODE_TO_REGION = {
  CN: 'CN-中国', HK: 'HK-香港', MO: 'MO-澳门', TW: 'TW-台湾', SG: 'SG-新加坡', MY: 'MY-马来西亚',
  JP: 'JP-日本', KR: 'KR-韩国', TH: 'TH-泰国', VN: 'VN-越南', PH: 'PH-菲律宾', ID: 'ID-印度尼西亚',
  IN: 'IN-印度', PK: 'PK-巴基斯坦', BD: 'BD-孟加拉国', LK: 'LK-斯里兰卡', NP: 'NP-尼泊尔',
  US: 'US-美国', CA: 'CA-加拿大', MX: 'MX-墨西哥', BR: 'BR-巴西', AR: 'AR-阿根廷', CL: 'CL-智利',
  PE: 'PE-秘鲁', CO: 'CO-哥伦比亚', EC: 'EC-厄瓜多尔', UY: 'UY-乌拉圭', PA: 'PA-巴拿马',
  GB: 'GB-英国', DE: 'DE-德国', FR: 'FR-法国', NL: 'NL-荷兰', BE: 'BE-比利时', CH: 'CH-瑞士',
  AT: 'AT-奥地利', IT: 'IT-意大利', ES: 'ES-西班牙', PT: 'PT-葡萄牙', IE: 'IE-爱尔兰',
  SE: 'SE-瑞典', NO: 'NO-挪威', DK: 'DK-丹麦', FI: 'FI-芬兰', IS: 'IS-冰岛', PL: 'PL-波兰',
  CZ: 'CZ-捷克', SK: 'SK-斯洛伐克', HU: 'HU-匈牙利', RO: 'RO-罗马尼亚', BG: 'BG-保加利亚',
  GR: 'GR-希腊', UA: 'UA-乌克兰', BY: 'BY-白俄罗斯', RU: 'RU-俄罗斯', LT: 'LT-立陶宛',
  LV: 'LV-拉脱维亚', EE: 'EE-爱沙尼亚', MD: 'MD-摩尔多瓦', RS: 'RS-塞尔维亚', HR: 'HR-克罗地亚',
  SI: 'SI-斯洛文尼亚', AL: 'AL-阿尔巴尼亚', MK: 'MK-北马其顿', CY: 'CY-塞浦路斯', MT: 'MT-马耳他',
  LU: 'LU-卢森堡', TR: 'TR-土耳其', IL: 'IL-以色列', AE: 'AE-阿联酋', SA: 'SA-沙特阿拉伯',
  QA: 'QA-卡塔尔', KW: 'KW-科威特', BH: 'BH-巴林', OM: 'OM-阿曼', IR: 'IR-伊朗', IQ: 'IQ-伊拉克',
  AU: 'AU-澳大利亚', NZ: 'NZ-新西兰', ZA: 'ZA-南非', EG: 'EG-埃及', NG: 'NG-尼日利亚',
  KE: 'KE-肯尼亚', MA: 'MA-摩洛哥', DZ: 'DZ-阿尔及利亚', TN: 'TN-突尼斯', GH: 'GH-加纳',
  KZ: 'KZ-哈萨克斯坦', UZ: 'UZ-乌兹别克斯坦', KG: 'KG-吉尔吉斯斯坦', AZ: 'AZ-阿塞拜疆',
  AM: 'AM-亚美尼亚', GE: 'GE-格鲁吉亚', MN: 'MN-蒙古', KH: 'KH-柬埔寨', LA: 'LA-老挝',
  MM: 'MM-缅甸', BN: 'BN-文莱', MV: 'MV-马尔代夫', TL: 'TL-东帝汶'
};

/**
 * 是否是"值得查询归属地"的公网 IPv4。
 * 订阅代理在池里的 host 是 127.0.0.1（内核中转），私网/回环地址拿去做
 * ip-api 查询必然返回 private range —— 白白消耗免费配额，还会在日志里制造噪音。
 */
function isPublicIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host || ''));
  if (!m) return false;
  const parts = [m[1], m[2], m[3], m[4]].map(x => parseInt(x, 10));
  if (parts.some(x => x > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;          // 0/8, 10/8, 回环
  if (a === 169 && b === 254) return false;                    // 链路本地
  if (a === 172 && b >= 16 && b <= 31) return false;           // 172.16/12
  if (a === 192 && b === 168) return false;                    // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return false;          // CGNAT
  if (a >= 224) return false;                                  // 组播/保留
  return true;
}

/**
 * 单次 ip-api 批量查询（最多 100 个 IP）。
 * 返回 { list } 或 { error } —— 必须区分"接口失败"和"没有结果"，
 * 否则日志里永远 failed:0，用户只看到满屏"未知地区"却不知道原因。
 */
function ipapiBatch(hosts, timeoutMs) {
  const http = require('http');
  const timeout = timeoutMs || 12000;
  return new Promise((resolve) => {
    const payload = JSON.stringify(hosts);
    const req = http.request({
      hostname: 'ip-api.com',
      path: '/batch?lang=zh-CN&fields=status,country,countryCode,regionName,city,query',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout
    }, (r) => {
      let b = ''; r.on('data', c => b += c);
      r.on('end', () => {
        if (r.statusCode !== 200) return resolve({ error: 'HTTP ' + r.statusCode });
        let j;
        try { j = JSON.parse(b); } catch (e) { return resolve({ error: 'JSON 解析失败' }); }
        if (!Array.isArray(j)) {
          // 限流 / 参数错误时 ip-api 返回 {"status":"fail","message":"..."} 对象
          return resolve({ error: '响应非数组' + (j && j.message ? '：' + j.message : '') });
        }
        resolve({ list: j });
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve({ error: '超时 ' + timeout + 'ms' }); });
    req.on('error', (e) => resolve({ error: String((e && e.code) || e) }));
    req.write(payload); req.end();
  });
}

/**
 * country.is 兜底查询（免费、无需 key，只返回国家码）。
 * 实测国内可达 250~1000ms，用来在 ip-api 被限流/超时时补国家。
 */
function countryIsLookup(host, timeoutMs) {
  const https = require('https');
  const timeout = timeoutMs || 6000;
  return new Promise((resolve) => {
    const req = https.get('https://api.country.is/' + encodeURIComponent(host), {
      timeout,
      headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' }
    }, (r) => {
      let b = ''; r.on('data', c => b += c);
      r.on('end', () => {
        if (r.statusCode !== 200) return resolve(null);
        try {
          const j = JSON.parse(b);
          resolve(j && j.country ? j : null);
        } catch (e) { resolve(null); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/**
 * 批量标注代理 IP 归属地（就地写 region / city）。
 * @param {Array} proxies 代理数组
 * @param {Object} opts { onlyMissing=true, logger, ipapiBatch, countryIs }
 *        ipapiBatch / countryIs 可注入，便于单测不依赖真实网络
 * @returns {Promise<{tagged:number,total:number,failed:string[],providers:{ipapi:number,countryis:number},errors:string[]}>}
 */
async function tagProxyRegions(proxies, opts) {
  const o = opts || {};
  const log = o.logger || { info() {}, warn() {} };
  const onlyMissing = o.onlyMissing !== false;
  const fetchBatch = typeof o.ipapiBatch === 'function' ? o.ipapiBatch : ipapiBatch;
  const fetchCountry = typeof o.countryIs === 'function' ? o.countryIs : countryIsLookup;

  const pool = (proxies || []).filter(p => p && isPublicIpv4(p.host));
  const targets = onlyMissing ? pool.filter(p => !p.region) : pool;
  const empty = { tagged: 0, total: 0, failed: [], providers: { ipapi: 0, countryis: 0 }, errors: [] };
  if (targets.length === 0) return empty;

  const hosts = [...new Set(targets.map(p => p.host))];
  const remaining = new Set(hosts);
  const errors = [];
  let ipapiHits = 0;

  const assign = (host, region, city) => {
    if (!region) return;
    for (const p of targets) {
      if (p.host !== host) continue;
      p.region = region;
      if (city && !p.city) p.city = city;
    }
  };

  // ① 主力：ip-api 批量（唯一同时给国家 + 城市的接口）。失败（含被限流）重试一次。
  for (let i = 0; i < hosts.length; i += 100) {
    const chunk = hosts.slice(i, i + 100);
    let list = null;
    let lastErr = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetchBatch(chunk, 12000);
      if (r && r.list) { list = r.list; break; }
      lastErr = (r && r.error) || '未知错误';
      if (attempt === 0) await new Promise(s => setTimeout(s, 600));
    }
    if (!list) {
      errors.push('ip-api 第 ' + (Math.floor(i / 100) + 1) + ' 批失败：' + lastErr);
      continue;
    }
    for (const g of list) {
      if (!g || g.status !== 'success' || !g.query) continue;
      const region = CODE_TO_REGION[g.countryCode] || (g.countryCode ? g.countryCode + '-' + (g.country || '') : '');
      if (!region) continue;
      assign(g.query, region, g.city || g.regionName || '');
      remaining.delete(g.query);
    }
  }
  ipapiHits = hosts.length - remaining.size;

  // ② 兜底：country.is 补国家（并发 12）。只补国家，不覆盖主接口拿到的城市。
  if (remaining.size) {
    const list = [...remaining];
    const CONC = 12;
    for (let i = 0; i < list.length; i += CONC) {
      const group = list.slice(i, i + CONC);
      const res = await Promise.all(group.map(h => fetchCountry(h, 6000)));
      res.forEach((r, idx) => {
        const host = group[idx];
        if (!r || !r.country) return;
        const region = CODE_TO_REGION[r.country] || (r.country + '-' + r.country);
        assign(host, region, '');
        remaining.delete(host);
      });
    }
  }
  if (remaining.size) errors.push(remaining.size + ' 个 IP 两个接口都没查到归属地');

  let tagged = 0;
  for (const p of targets) if (p.region) tagged++;

  const countryisHits = (hosts.length - remaining.size) - ipapiHits;
  log.info('[地区标注] 完成', {
    tagged, total: targets.length, ipapi: ipapiHits, countryis: countryisHits,
    unmatched: remaining.size, errors: errors.slice(0, 3)
  });
  return {
    tagged,
    total: targets.length,
    failed: [...remaining],
    providers: { ipapi: ipapiHits, countryis: countryisHits },
    errors
  };
}

module.exports = { CODE_TO_REGION, ipapiBatch, countryIsLookup, isPublicIpv4, tagProxyRegions };