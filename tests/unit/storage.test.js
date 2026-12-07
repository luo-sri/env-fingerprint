'use strict';
/**
 * 存储加固与凭据保护的单元测试（v2.4.5）
 *
 * 覆盖：
 *   1. Store 原子写 + 写前备份
 *   2. 主文件损坏 → 用备份自愈，并修复主文件（防止"环境全部消失"）
 *   3. 首次读取不存在的文件不会误用旧备份
 *   4. secrets 的字段路径变换（含数组通配）不污染源对象
 *   5. 无 Electron safeStorage 时安全退化（不抛异常、不产生乱码）
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Store } = require('../../src/controller/store');
const secrets = require('../../src/controller/secrets');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-store-'));
}

test('store: 写入后可读回，且第二次写入会留下上一份备份', () => {
  const d = tmpDir();
  const s = new Store(d);
  assert.strictEqual(s.write('cfg', { a: 1 }), true);
  assert.deepStrictEqual(s.read('cfg', null), { a: 1 });

  s.write('cfg', { a: 2 });
  const bak = path.join(d, 'cfg.json.bak');
  assert.ok(fs.existsSync(bak), '应生成 .bak 备份');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(bak, 'utf8')), { a: 1 });
  assert.deepStrictEqual(s.read('cfg', null), { a: 2 });
});

test('store: 主文件损坏时用备份自愈，并把主文件修复回可用状态', () => {
  const d = tmpDir();
  const s = new Store(d);
  s.write('cfg', { a: 1 });
  s.write('cfg', { a: 2 }); // 此时 .bak = {a:1}
  fs.writeFileSync(path.join(d, 'cfg.json'), '{ broken json', 'utf8');

  assert.deepStrictEqual(s.read('cfg', null), { a: 1 }, '应从备份恢复');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(d, 'cfg.json'), 'utf8')), { a: 1 }, '主文件应被修复');
});

test('store: 文件不存在时返回 fallback，且不会误读旧备份', () => {
  const d = tmpDir();
  const s = new Store(d);
  fs.writeFileSync(path.join(d, 'ghost.json.bak'), JSON.stringify({ old: true }), 'utf8');
  assert.deepStrictEqual(s.read('ghost', { fresh: true }), { fresh: true });
});

test('secrets: 数组通配路径加解密往返，且不污染源对象', () => {
  const src = {
    proxies: [
      { host: 'a', password: 'p1' },
      { host: 'b', password: '' },
      { host: 'c', password: 'p3' }
    ]
  };
  const enc = secrets._internal.transformFields(src, ['proxies.*.password'], v => (v ? 'X' + v : v));
  assert.deepStrictEqual(enc.proxies.map(p => p.password), ['Xp1', '', 'Xp3']);
  assert.deepStrictEqual(src.proxies.map(p => p.password), ['p1', '', 'p3'], '源对象不应被修改');

  const dec = secrets._internal.transformFields(enc, ['proxies.*.password'], v => (v.startsWith('X') ? v.slice(1) : v));
  assert.deepStrictEqual(dec.proxies.map(p => p.password), ['p1', '', 'p3']);
});

test('secrets: 缺失字段/非对象结构不会抛异常', () => {
  assert.doesNotThrow(() => secrets._internal.transformFields(null, ['proxies.*.password'], v => v));
  assert.doesNotThrow(() => secrets._internal.transformFields({ proxies: null }, ['proxies.*.password'], v => v));
  const out = secrets._internal.transformFields({ proxies: [{ host: 'a' }] }, ['proxies.*.password'], v => v);
  assert.deepStrictEqual(out, { proxies: [{ host: 'a' }] });
});

test('secrets: 无 safeStorage 时安全退化为明文，解密失败返回空串', () => {
  assert.strictEqual(secrets.protect('abc'), 'abc');
  assert.strictEqual(secrets.reveal('abc'), 'abc');
  assert.strictEqual(secrets.reveal(secrets.PREFIX + 'not-a-valid-ciphertext'), '');
});

test('secrets: 三个存储文件的敏感字段清单齐全', () => {
  assert.ok(secrets.hasSecrets('profiles'));
  assert.ok(secrets.hasSecrets('proxypool'));
  assert.ok(secrets.hasSecrets('settings'));
  assert.ok(!secrets.hasSecrets('controller'));

  const p = secrets.SECRET_FIELDS.profiles.join(',');
  assert.match(p, /profiles\.\*\.proxy\.fixed\.password/);
  assert.match(p, /profiles\.\*\.proxy\.channel\.upstream\.password/);
  assert.match(p, /profiles\.\*\.proxy\.pool\.\*\.password/);
  assert.match(secrets.SECRET_FIELDS.proxypool.join(','), /proxies\.\*\.password/);
  assert.match(secrets.SECRET_FIELDS.settings.join(','), /subscriptions\.\*\.url/);
});
