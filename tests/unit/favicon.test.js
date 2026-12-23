'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fc = require(path.join(__dirname, '../../src/controller/favicon-cache.js'));
const { buildProxyServer } = require(path.join(__dirname, '../../src/controller/env-browser-launcher.js'));

test('sniffImage 按魔数识别官方图标格式并拒绝 HTML 错误页', () => {
  assert.strictEqual(fc.sniffImage(Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/x-icon');
  assert.strictEqual(fc.sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/png');
  assert.strictEqual(fc.sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
  assert.strictEqual(fc.sniffImage(Buffer.from('<!DOCTYPE html><html><body>429 Too Many Requests</body></html>')), '');
  assert.strictEqual(fc.sniffImage(Buffer.from('short')), '');
});

test('parseProxy 解析本地内核端口与上游 host:port', () => {
  assert.deepStrictEqual(fc.parseProxy('41007', ''), { host: '127.0.0.1', port: 41007 });
  assert.deepStrictEqual(fc.parseProxy('', '10.0.0.1:8080'), { host: '10.0.0.1', port: 8080 });
  assert.strictEqual(fc.parseProxy('', ''), null);
  assert.strictEqual(fc.parseProxy('abc', 'bad'), null);
});

test('环境浏览器代理参数：core / relay / upstream / 直连', () => {
  assert.strictEqual(buildProxyServer({ proxy: { mode: 'none' } }), '');
  assert.strictEqual(buildProxyServer({ proxy: { mode: 'pool', channel: { kind: 'core', port: 41001 } } }), 'http://127.0.0.1:41001');
  assert.strictEqual(buildProxyServer({ proxy: { mode: 'pool', channel: { kind: 'relay', localPort: 45555, port: 3128 } } }), 'http://127.0.0.1:45555');
  assert.strictEqual(buildProxyServer({ proxy: { mode: 'pool', channel: { kind: 'upstream', upstream: { scheme: 'socks5', host: '2.2.2.2', port: 1080 } } } }), 'socks5://2.2.2.2:1080');
});
