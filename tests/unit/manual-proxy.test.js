'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SUPPORTED_PROXY_SCHEMES,
  normalizeProxyScheme,
  parseProxyUri,
  normalizeManualProxyInput,
  chromeProxyScheme
} = require('../../src/shared/proxy-schemes');
const {
  upsertManualProxy,
  removePoolEntry,
  mergeManualTestResult
} = require('../../src/controller/manual-proxy');

test('支持全部 6 种协议常量与别名归一化', () => {
  const vals = SUPPORTED_PROXY_SCHEMES.map(s => s.value);
  assert.deepEqual(vals, ['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a']);
  for (const s of vals) {
    assert.equal(normalizeProxyScheme(s), s);
    assert.equal(normalizeProxyScheme(s.toUpperCase()), s);
    assert.equal(normalizeProxyScheme(s + '://'), s);
  }
  assert.equal(normalizeProxyScheme('socks-5'), 'socks5');
  assert.equal(normalizeProxyScheme('socks-5h'), 'socks5h');
  assert.equal(normalizeProxyScheme('SOCKS-4'), 'socks4');
  assert.equal(normalizeProxyScheme('socks-4a'), 'socks4a');
  assert.equal(normalizeProxyScheme('  https  '), 'https');
  assert.equal(normalizeProxyScheme('ftp'), '');
  assert.equal(normalizeProxyScheme('socks6'), '');
  assert.equal(normalizeProxyScheme(''), '');
  assert.equal(normalizeProxyScheme(null), '');
});

test('chromeProxyScheme 映射：socks5h→socks5，socks4a→socks4', () => {
  assert.equal(chromeProxyScheme('socks5h'), 'socks5');
  assert.equal(chromeProxyScheme('socks4a'), 'socks4');
  assert.equal(chromeProxyScheme('HTTP'), 'http');
  assert.equal(chromeProxyScheme('https'), 'https');
  assert.equal(chromeProxyScheme('socks5'), 'socks5');
  assert.equal(chromeProxyScheme('socks4'), 'socks4');
});

test('parseProxyUri 支持协议头、认证、URL 编码密码、IPv6 与冒号格式', () => {
  assert.deepEqual(
    parseProxyUri('socks5://alice:secret@example.com:1080'),
    { scheme: 'socks5', host: 'example.com', port: 1080, username: 'alice', password: 'secret' }
  );
  // 密码 URL 编码含 @、:，且含未编码 @ 时用最后一个 @ 切分
  const enc = parseProxyUri('socks5h://u%40name:p%40ss%3Aword@127.0.0.1:1080');
  assert.equal(enc.scheme, 'socks5h');
  assert.equal(enc.username, 'u@name');
  assert.equal(enc.password, 'p@ss:word');
  const unencodedAt = parseProxyUri('http://bob:p@ss@10.0.0.1:3128');
  assert.equal(unencodedAt.username, 'bob');
  assert.equal(unencodedAt.password, 'p@ss');

  assert.deepEqual(
    parseProxyUri('HTTPS://u:p@proxy.local:443'),
    { scheme: 'https', host: 'proxy.local', port: 443, username: 'u', password: 'p' }
  );
  // 无 scheme 时回退 fallbackScheme
  assert.deepEqual(
    parseProxyUri('root:123456@192.168.1.10:1080', 'socks4a'),
    { scheme: 'socks4a', host: '192.168.1.10', port: 1080, username: 'root', password: '123456' }
  );
  // host:port:user:pass
  assert.deepEqual(
    parseProxyUri('1.2.3.4:8080:myuser:mypass', 'socks4'),
    { scheme: 'socks4', host: '1.2.3.4', port: 8080, username: 'myuser', password: 'mypass' }
  );
  // user:pass:host:port
  assert.deepEqual(
    parseProxyUri('myuser:mypass:1.2.3.4:1080', 'socks5'),
    { scheme: 'socks5', host: '1.2.3.4', port: 1080, username: 'myuser', password: 'mypass' }
  );
  // host:port 与 IPv6
  assert.deepEqual(
    parseProxyUri('example.org:3128'),
    { scheme: 'http', host: 'example.org', port: 3128, username: '', password: '' }
  );
  assert.deepEqual(
    parseProxyUri('https://user:pw@[2001:db8::1]:8443'),
    { scheme: 'https', host: '2001:db8::1', port: 8443, username: 'user', password: 'pw' }
  );
  assert.deepEqual(
    parseProxyUri('[::1]:1080', 'socks5'),
    { scheme: 'socks5', host: '::1', port: 1080, username: '', password: '' }
  );
  assert.equal(parseProxyUri(''), null);
  assert.equal(parseProxyUri('unknownproto://h:80'), null);
  assert.equal(parseProxyUri('host:notaport'), null);
});

test('normalizeManualProxyInput 校验端口/host/CRLF 并生成默认名称', () => {
  const ok = normalizeManualProxyInput({ scheme: 'SOCKS5H', host: '  1.2.3.4 ', port: '1080', rotate: false });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.scheme, 'socks5h');
  assert.equal(ok.value.host, '1.2.3.4');
  assert.equal(ok.value.port, 1080);
  assert.equal(ok.value.name, 'socks5h://1.2.3.4:1080');
  assert.equal(ok.value.source, 'manual');
  assert.equal(ok.value.rotate, false);

  const withProto = normalizeManualProxyInput({ scheme: 'http', host: 'http://proxy.example.com', port: 3128 });
  assert.equal(withProto.ok, true);
  assert.equal(withProto.value.host, 'proxy.example.com');
  assert.equal(withProto.value.name, 'http://proxy.example.com:3128');

  for (const badPort of [0, -1, 65536, 99999, 'abc', 80.5, '80.5', '', null]) {
    const r = normalizeManualProxyInput({ scheme: 'http', host: '1.2.3.4', port: badPort });
    assert.equal(r.ok, false, '非法端口应被拒绝: ' + String(badPort));
    assert.ok(r.error);
  }
  assert.equal(normalizeManualProxyInput({ scheme: 'http', host: '', port: 8080 }).ok, false);
  assert.equal(normalizeManualProxyInput({ scheme: 'http', host: '1.2.3.4', port: 8080, username: 'a\r\nX-Injected:1' }).ok, false);
  assert.equal(normalizeManualProxyInput({ scheme: 'http', host: '1.2.3.4', port: 8080, password: 'x\ny' }).ok, false);
  assert.equal(normalizeManualProxyInput({ scheme: 'http', host: 'a b.com', port: 8080 }).ok, false);
  assert.equal(normalizeManualProxyInput({ scheme: 'http', host: 'foo/bar', port: 8080 }).ok, false);
  assert.equal(normalizeManualProxyInput({ scheme: 'unknown', host: '1.2.3.4', port: 8080 }).ok, false);
});

test('upsertManualProxy 新增不改原引用、不静默接收非法输入、同 host:port 不同 scheme 共存', () => {
  const originalEntry = Object.freeze({ id: 'sub_1', name: 'n1', scheme: 'http', host: '1.2.3.4', port: 8080, source: 'subscription' });
  const originalList = Object.freeze([originalEntry]);
  const poolData = Object.freeze({ proxies: originalList, extra: 1 });

  const bad = upsertManualProxy(poolData, { scheme: 'http', host: '', port: 8080 });
  assert.equal(bad.ok, false);
  assert.equal(originalList.length, 1);

  const r1 = upsertManualProxy(poolData, { scheme: 'http', host: '1.2.3.4', port: 8080 });
  assert.equal(r1.ok, true);
  assert.equal(r1.isNew, true);
  assert.equal(r1.proxies.length, 2);
  assert.match(r1.proxy.id, /^mp_[0-9a-f]+$/);
  assert.equal(r1.proxy.source, 'manual');
  assert.notEqual(r1.proxies, originalList);

  // 同 host:port 但不同 scheme 不去重合并
  const r2 = upsertManualProxy(r1.pool, { scheme: 'socks5', host: '1.2.3.4', port: 8080 });
  assert.equal(r2.ok, true);
  assert.equal(r2.proxies.length, 3);
  assert.notEqual(r2.proxy.id, r1.proxy.id);
  const sameHost = r2.proxies.filter(p => p.host === '1.2.3.4' && p.port === 8080);
  assert.equal(sameHost.length, 3);
  assert.ok(sameHost.some(p => p.scheme === 'http' && p.source === 'manual'));
  assert.ok(sameHost.some(p => p.scheme === 'socks5'));
});

test('upsertManualProxy 编辑：连接参数未变保留测试状态，变化则重置并清除失败原因/出口 IP', () => {
  const base = {
    proxies: [{
      id: 'mp_old1', name: 'old', scheme: 'socks5', host: '5.6.7.8', port: 1080,
      username: 'u1', password: 'p1', source: 'manual', region: 'US', rotate: true,
      _testResult: 'ok', egressIp: '5.6.7.8', latency: 123, _failReason: 'stale'
    }, {
      id: 'mp_other', name: 'other', scheme: 'http', host: '9.9.9.9', port: 80
    }]
  };
  const snapshot = JSON.parse(JSON.stringify(base));

  // 按 index 编辑备注/地区/轮询（连接参数不变）→ 保留 _testResult 与 egressIp
  const rKeep = upsertManualProxy(base, {
    scheme: 'socks5', host: '5.6.7.8', port: 1080, username: 'u1', password: 'p1', region: 'JP', rotate: false
  }, { index: 0 });
  assert.equal(rKeep.ok, true);
  assert.equal(rKeep.isNew, false);
  assert.equal(rKeep.index, 0);
  assert.equal(rKeep.proxy.id, 'mp_old1');
  assert.equal(rKeep.proxy.region, 'JP');
  assert.equal(rKeep.proxy.rotate, false);
  assert.equal(rKeep.proxy._testResult, 'ok');
  assert.equal(rKeep.proxy.egressIp, '5.6.7.8');
  // 原对象未被修改
  assert.deepEqual(base, snapshot);
  assert.notEqual(rKeep.pool.proxies[0], base.proxies[0]);

  // 按 id 修改端口 → 重置为未测试，清除 _failReason 与 egressIp
  const rReset = upsertManualProxy(base, {
    scheme: 'socks5', host: '5.6.7.8', port: 1081, username: 'u1', password: 'p1'
  }, { id: 'mp_old1' });
  assert.equal(rReset.ok, true);
  assert.equal(rReset.proxy._testResult, undefined);
  assert.equal(rReset.proxy._failReason, undefined);
  assert.equal(rReset.proxy.egressIp, undefined);

  // 修改 scheme（http→socks5）也应重置测试状态
  const rScheme = upsertManualProxy(base, {
    scheme: 'http', host: '5.6.7.8', port: 1080, username: 'u1', password: 'p1'
  }, { id: 'mp_old1' });
  assert.equal(rScheme.proxy._testResult, undefined);

  // 修改密码也重置
  const rPass = upsertManualProxy(base, {
    scheme: 'socks5', host: '5.6.7.8', port: 1080, username: 'u1', password: 'newpass'
  }, { id: 'mp_old1' });
  assert.equal(rPass.proxy._testResult, undefined);

  // 无效编辑不污染池
  const badEdit = upsertManualProxy(base, { scheme: 'http', host: '', port: 80 }, { index: 1 });
  assert.equal(badEdit.ok, false);
});

test('removePoolEntry 与 mergeManualTestResult 纯函数行为', () => {
  const pool = {
    proxies: [
      { id: 'a', host: '1.1.1.1', port: 80 },
      { id: 'b', host: '2.2.2.2', port: 80 }
    ]
  };
  const r1 = removePoolEntry(pool, { id: 'a' });
  assert.equal(r1.ok, true);
  assert.equal(r1.proxies.length, 1);
  assert.equal(r1.proxies[0].id, 'b');
  assert.equal(pool.proxies.length, 2);

  const r2 = removePoolEntry(pool, { index: 1 });
  assert.equal(r2.removed.id, 'b');
  assert.equal(removePoolEntry(pool, { index: 99 }).ok, false);

  const m1 = mergeManualTestResult(pool.proxies[0], { ok: true, egressIp: '1.1.1.1', latency: 50 });
  assert.equal(m1._testResult, 'ok');
  assert.equal(m1.egressIp, '1.1.1.1');
  assert.equal(pool.proxies[0]._testResult, undefined);

  const m2 = mergeManualTestResult(pool, { id: 'b' }, { ok: false, error: 'CONNECT 407' });
  assert.equal(m2.proxies[1]._testResult, 'fail');
  assert.equal(m2.proxies[1]._failReason, 'CONNECT 407');
  assert.equal(pool.proxies[1]._testResult, undefined);
});
