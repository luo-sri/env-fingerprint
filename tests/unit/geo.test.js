'use strict';
/**
 * 地区标注单元测试（v2.4.5）
 *
 * 真实痛点：旧实现只依赖 ip-api 一个接口，请求失败被 resolve([]) 吞掉，
 * 日志永远 "tagged:0 failed:0"，用户只看到满屏"未知地区"。
 * 这里通过注入假接口，把"主力成功 / 主力失败兜底 / 全失败"三种路径固定下来。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const { tagProxyRegions, CODE_TO_REGION, isPublicIpv4 } = require('../../src/controller/geo');

const silentLogger = { info() {}, warn() {} };

test('ip-api 成功：写入国家+城市，providers 统计正确', async () => {
  const proxies = [
    { host: '8.8.8.8', region: '' },
    { host: '1.1.1.1', region: '' }
  ];
  const fakeBatch = async () => ({
    list: [
      { status: 'success', countryCode: 'US', country: '美国', city: 'Ashburn', query: '8.8.8.8' },
      { status: 'success', countryCode: 'AU', country: '澳大利亚', city: 'Sydney', query: '1.1.1.1' }
    ]
  });
  const r = await tagProxyRegions(proxies, { logger: silentLogger, ipapiBatch: fakeBatch });

  assert.strictEqual(r.tagged, 2);
  assert.strictEqual(r.total, 2);
  assert.deepStrictEqual(r.providers, { ipapi: 2, countryis: 0 });
  assert.strictEqual(proxies[0].region, 'US-美国');
  assert.strictEqual(proxies[0].city, 'Ashburn');
  assert.strictEqual(proxies[1].region, 'AU-澳大利亚');
  assert.deepStrictEqual(r.errors, []);
});

test('ip-api 失败（被限流）→ 自动用 country.is 兜底补国家', async () => {
  const proxies = [{ host: '9.9.9.9', region: '' }];
  let batchCalls = 0;
  const fakeBatch = async () => { batchCalls++; return { error: '响应非数组：请求频率超限' }; };
  const fakeCountry = async (host) => (host === '9.9.9.9' ? { ip: host, country: 'CH' } : null);

  const r = await tagProxyRegions(proxies, {
    logger: silentLogger, ipapiBatch: fakeBatch, countryIs: fakeCountry
  });

  assert.strictEqual(batchCalls, 2, '主接口应重试一次');
  assert.strictEqual(proxies[0].region, 'CH-瑞士');
  assert.strictEqual(r.tagged, 1);
  assert.deepStrictEqual(r.providers, { ipapi: 0, countryis: 1 });
  // 主接口失败了就要留下痕迹（便于排障），但 tagged 已由兜底补上
  assert.ok(r.errors.some(e => e.includes('ip-api') && e.includes('超限')));
  assert.deepStrictEqual(r.failed, []);
});

test('两个接口都失败：failed / errors 如实返回，不会假装成功', async () => {
  const proxies = [{ host: '1.2.3.4', region: '' }];
  const fakeBatch = async () => ({ error: '超时 12000ms' });
  const fakeCountry = async () => null;

  const r = await tagProxyRegions(proxies, {
    logger: silentLogger, ipapiBatch: fakeBatch, countryIs: fakeCountry
  });

  assert.strictEqual(r.tagged, 0);
  assert.strictEqual(proxies[0].region, '');
  assert.deepStrictEqual(r.failed, ['1.2.3.4']);
  assert.ok(r.errors.some(e => e.includes('ip-api')), '应记录主接口失败原因');
  assert.ok(r.errors.some(e => e.includes('都没查到')), '应记录最终未命中');
});

test('同一 IP 的多个代理只查询一次，且全部标注', async () => {
  const proxies = [
    { host: '5.5.5.5', region: '' },
    { host: '5.5.5.5', region: '' },
    { host: '5.5.5.5', region: '' }
  ];
  let queriedHosts = [];
  const fakeBatch = async (hosts) => {
    queriedHosts.push(...hosts);
    return { list: [{ status: 'success', countryCode: 'JP', country: '日本', city: '东京', query: '5.5.5.5' }] };
  };
  const r = await tagProxyRegions(proxies, { logger: silentLogger, ipapiBatch: fakeBatch });

  assert.deepStrictEqual(queriedHosts, ['5.5.5.5'], '应去重后只查一次');
  assert.strictEqual(r.tagged, 3, '三条同 IP 代理都应写回地区');
  assert.ok(proxies.every(p => p.region === 'JP-日本'));
});

test('onlyMissing=true 跳过已有地区的代理', async () => {
  const proxies = [
    { host: '6.6.6.6', region: 'HK-香港' },
    { host: '7.7.7.7', region: '' }
  ];
  const fakeBatch = async (hosts) => {
    assert.deepStrictEqual(hosts, ['7.7.7.7']);
    return { list: [{ status: 'success', countryCode: 'DE', country: '德国', city: '柏林', query: '7.7.7.7' }] };
  };
  const r = await tagProxyRegions(proxies, { logger: silentLogger, ipapiBatch: fakeBatch });
  assert.strictEqual(r.total, 1);
  assert.strictEqual(proxies[0].region, 'HK-香港', '不应覆盖已有地区');
  assert.strictEqual(proxies[1].region, 'DE-德国');
});

test('非 IPv4 的 host 不参与查询（避免浪费配额）', async () => {
  const proxies = [
    { host: '127.0.0.1', region: '', source: 'subscription' },
    { host: 'proxy.example.com', region: '' }
  ];
  let called = false;
  const fakeBatch = async () => { called = true; return { list: [] }; };
  const r = await tagProxyRegions(proxies, { logger: silentLogger, ipapiBatch: fakeBatch });
  assert.strictEqual(called, false);
  assert.strictEqual(r.total, 0);

  // 回环/私网/CGNAT 一律不查（订阅代理在池里的 host 就是 127.0.0.1）
  assert.strictEqual(isPublicIpv4('127.0.0.1'), false);
  assert.strictEqual(isPublicIpv4('192.168.1.1'), false);
  assert.strictEqual(isPublicIpv4('10.1.2.3'), false);
  assert.strictEqual(isPublicIpv4('172.20.0.1'), false);
  assert.strictEqual(isPublicIpv4('100.64.1.1'), false);
  assert.strictEqual(isPublicIpv4('8.8.8.8'), true);
  assert.strictEqual(isPublicIpv4('43.99.60.244'), true);
});

test('CODE_TO_REGION 覆盖常见地区且格式统一（国家码-中文名）', () => {
  ['CN', 'HK', 'TW', 'US', 'JP', 'SG', 'GB', 'DE', 'RU', 'AU'].forEach(code => {
    assert.ok(CODE_TO_REGION[code], '缺少映射: ' + code);
    assert.match(CODE_TO_REGION[code], /^[A-Z]{2}-.+/);
  });
  assert.strictEqual(CODE_TO_REGION.ID, 'ID-印度尼西亚', '印度尼西亚不能与印度混用');
});
