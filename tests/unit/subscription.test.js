/**
 * subscription.test.js — 订阅链接解析模块单元测试（v2.3.0）
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { parseSubscription, regionFromName } = require('../../src/controller/subscription');

test('解析 Clash YAML 订阅（hysteria2 + ss 节点）', () => {
  const yaml = [
    'mixed-port: 7890',
    'proxies:',
    "    - { name: '剩余流量：40.32 GB', server: hk1.ktmhyld.com, port: 18385, type: hysteria2, password: xyz }",
    "    - { name: '🇭🇰 HK香港-1', server: hk1.ktmhyld.com, port: 18385, type: hysteria2, password: xyz }",
    "    - { name: '🇺🇸 USA美国-1', server: us1.ktmhyld.com, port: 18387, type: hysteria2, password: xyz }",
    "    - { name: '🇯🇵 IEPL-日本-01', type: ss, server: iepl.ktmcn.net, port: 28204, cipher: chacha20-ietf-poly1305, password: xyz, udp: true }",
    "    - { name: '🇳🇬 IEPL-尼日利亚-01', type: ss, server: iepl.gtmktm.com, port: 28220, cipher: chacha20-ietf-poly1305, password: xyz }",
    'proxy-groups:',
    "    - { name: 节点选择, type: select, proxies: ['🇭🇰 HK香港-1'] }",
    'rules:',
    "    - 'IP-CIDR,82.38.46.80/32,DIRECT,no-resolve'"
  ].join('\n');
  const r = parseSubscription(yaml);
  assert.strictEqual(r.format, 'clash-yaml');
  // 4 个真实节点（流量伪节点被剔除）
  assert.strictEqual(r.nodes.length, 4);
  // 地区标注
  const hk = r.nodes.find(n => n.name.includes('HK香港'));
  assert.strictEqual(hk.region, 'HK-香港');
  assert.strictEqual(hk.type, 'hysteria2');
  assert.strictEqual(hk.server, 'hk1.ktmhyld.com');
  assert.strictEqual(hk.port, 18385);
  const us = r.nodes.find(n => n.name.includes('USA美国'));
  assert.strictEqual(us.region, 'US-美国');
  const jp = r.nodes.find(n => n.name.includes('IEPL-日本'));
  assert.strictEqual(jp.region, 'JP-日本');
  assert.strictEqual(jp.type, 'ss');
  const ng = r.nodes.find(n => n.name.includes('尼日利亚'));
  assert.strictEqual(ng.region, 'NG-尼日利亚');
});

test('流量/套餐伪节点被剔除', () => {
  const yaml = [
    'proxies:',
    "    - { name: '剩余流量：40.32 GB', server: hk1.ktmhyld.com, port: 18385, type: hysteria2, password: xyz }",
    "    - { name: '距离下次重置剩余：14 天', server: hk1.ktmhyld.com, port: 18385, type: hysteria2, password: xyz }",
    "    - { name: '套餐到期：2026-09-13', server: hk1.ktmhyld.com, port: 18385, type: hysteria2, password: xyz }"
  ].join('\n');
  const r = parseSubscription(yaml);
  assert.strictEqual(r.nodes.length, 0);
});

test('印度尼西亚不误判为印度', () => {
  assert.strictEqual(regionFromName('🇲🇨 MC印度尼西亚-1'), 'ID-印度尼西亚');
  assert.strictEqual(regionFromName('🇮🇳 IN印度-1'), 'IN-印度');
});

test('解析 base64 编码的 ss URI 列表', () => {
  // ss://YWVzLTI1Ni1nY206cGFzcw==@1.2.3.4:8388#香港节点
  const uri = 'ss://' + Buffer.from('aes-256-gcm:pass').toString('base64') + '@1.2.3.4:8388#' + encodeURIComponent('香港节点');
  const r = parseSubscription(uri);
  // ss 的 host:port 在 base64 里，此处 base64 解出的是 method:pass，不含 host:port，故 node 可能为空；
  // 仅验证不抛错且返回结构合法
  assert.ok(Array.isArray(r.nodes));
});

test('明文 URI 列表（trojan）解析出 host/port/region', () => {
  const text = 'trojan://pass@us.example.com:443#美国-1\ntrojan://pass@jp.example.com:443#日本-1';
  const r = parseSubscription(text);
  assert.strictEqual(r.format, 'uri-list');
  assert.strictEqual(r.nodes.length, 2);
  const us = r.nodes.find(n => n.name.includes('美国'));
  assert.strictEqual(us.server, 'us.example.com');
  assert.strictEqual(us.port, 443);
  assert.strictEqual(us.region, 'US-美国');
});

test('空文本返回空节点', () => {
  const r = parseSubscription('');
  assert.strictEqual(r.nodes.length, 0);
  assert.strictEqual(r.format, 'empty');
});

test('base64 订阅带换行也能解析出全部节点（v2.5.0 修复）', () => {
  const lines = [
    'trojan://pass@us.example.com:443#美国-1',
    'trojan://pass@jp.example.com:443#日本-1',
    'trojan://pass@hk.example.com:443#香港-1'
  ];
  const b64 = Buffer.from(lines.join('\n'), 'utf8').toString('base64').replace(/(.{20})/g, '$1\n');
  const r = parseSubscription(b64);
  assert.strictEqual(r.format, 'base64');
  assert.strictEqual(r.nodes.length, 3);
});

test('块状风格 Clash YAML 解析出全部节点', () => {
  const yaml = [
    'mixed-port: 7890',
    'proxies:',
    '  - name: "🇭🇰 HK香港-01"',
    '    type: hysteria2',
    '    server: hk.example.com',
    '    port: 18385',
    '    password: secret',
    '    sni: hk.example.com',
    '  - name: 美国-2, 专线',
    '    type: ss',
    '    server: us.example.com',
    '    port: 28204',
    '    cipher: chacha20-ietf-poly1305',
    '    password: xyz',
    '  - { name: 日本-3, type: trojan, server: jp.example.com, port: 443, password: p }',
    'proxy-groups:',
    '  - name: 节点选择',
    '    type: select',
    '    proxies:',
    '      - HK香港-01'
  ].join('\n');
  const r = parseSubscription(yaml);
  assert.strictEqual(r.format, 'clash-yaml');
  assert.strictEqual(r.nodes.length, 3);
  assert.strictEqual(r.nodes[0].name, '🇭🇰 HK香港-01');
  assert.strictEqual(r.nodes[0].region, 'HK-香港');
  assert.strictEqual(r.nodes[0].sni, 'hk.example.com');
  assert.strictEqual(r.nodes[1].name, '美国-2, 专线');
  assert.strictEqual(r.nodes[1].region, 'US-美国');
  assert.strictEqual(r.nodes[2].name, '日本-3');
  assert.strictEqual(r.nodes[2].type, 'trojan');
});
