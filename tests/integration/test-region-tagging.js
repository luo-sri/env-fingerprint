'use strict';
/**
 * 真实网络验证：地区标注（多源降级）
 *
 * 只读用户现有代理池（不写回），跑一次真实的 tagProxyRegions，
 * 用来证明：ip-api 慢/被限流时仍能通过 country.is 补上地区，且失败原因可见。
 *
 * 运行：node tests/integration/test-region-tagging.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const { tagProxyRegions } = require('../../src/controller/geo');

function userDataPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, '浏览器环境指纹插件', 'mirage-data', 'proxypool.json');
}

(async () => {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(userDataPath(), 'utf8'));
  } catch (e) {
    console.log('跳过：读不到用户代理池（' + e.message + '），改用内置样例验证接口连通性');
  }

  const source = (raw && raw.proxies) || [
    { host: '8.8.8.8' }, { host: '1.1.1.1' }, { host: '43.99.60.244' }, { host: '113.249.111.67' }
  ];
  // 只读副本：不动用户数据
  const proxies = source.map(p => ({ host: p.host, region: '' }));
  const uniq = new Set(proxies.map(p => p.host)).size;

  console.log('待标注代理条目: ' + proxies.length + '，去重公网 IP: ' + uniq);

  const t0 = Date.now();
  const r = await tagProxyRegions(proxies, {
    onlyMissing: true,
    logger: { info: (m, d) => console.log('[INFO] ' + m, d || ''), warn: (m, d) => console.log('[WARN] ' + m, d || '') }
  });
  const cost = Date.now() - t0;

  console.log('\n=== 结果 ===');
  console.log('耗时: ' + cost + 'ms');
  console.log('标注成功: ' + r.tagged + ' / ' + r.total);
  console.log('provider 命中: ip-api=' + r.providers.ipapi + ' country.is=' + r.providers.countryis);
  console.log('未命中: ' + r.failed.length);
  console.log('errors: ' + (r.errors.length ? r.errors.join(' | ') : '（无）'));
  console.log('\n样例:');
  proxies.slice(0, 8).forEach(p => console.log('  ' + p.host + ' → ' + (p.region || '未知')));

  const rate = r.total ? r.tagged / r.total : 0;
  console.log('\n判定: ' + (rate >= 0.97 ? 'PASS' : rate > 0 ? 'PARTIAL' : 'FAIL') +
    '（成功率 ' + Math.round(rate * 100) + '%）');

  // 失败不是 0 退出，只有完全没结果才算真失败
  process.exit(rate >= 0.5 ? 0 : 1);
})();
