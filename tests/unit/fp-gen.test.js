/**
 * 单元测试：指纹生成引擎（fp-gen）
 * 验证：确定性（同种子恒定）、互异性（跨种子全维度不同）、自洽性（UA/语言/GPU/时区逻辑一致）
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fpGen = require('../../src/shared/fp-gen');
const DATA = require('../../src/shared/fp-data');

const CHROME = '150.0.7871.212';

test('同一种子生成完全相同的指纹配置（确定性）', () => {
  const seed = 'aabbccddeeff00112233445566778899';
  const a = fpGen.generateFingerprint(seed, CHROME);
  const b = fpGen.generateFingerprint(seed, CHROME);
  assert.deepStrictEqual(a, b);
});

test('不同种子生成互异的指纹（100 个样本）', () => {
  const seen = new Set();
  const canvasSeeds = new Set();
  const machines = new Set();
  for (let i = 0; i < 100; i++) {
    const fp = fpGen.generateFingerprint(fpGen.randomSeed(), CHROME);
    seen.add(fp.userAgent + '|' + fp.webgl.unmaskedRenderer + '|' + fp.screen.width + 'x' + fp.screen.height + '|' + fp.timezone + '|' + fp.hardwareConcurrency + '|' + fp.deviceMemory);
    canvasSeeds.add(fp.noise.canvas);
    machines.add(fp.machineId);
  }
  // 组合维度足够多，100 个样本不应全部挤在一个组合上
  assert.ok(seen.size > 30, `组合多样性不足: ${seen.size}`);
  assert.strictEqual(canvasSeeds.size, 100, 'canvas 噪声种子应全唯一');
  assert.strictEqual(machines.size, 100, '机器码应全唯一');
});

test('UA 主版本与真实 Chromium 一致', () => {
  const fp = fpGen.generateFingerprint('deadbeef'.repeat(4), CHROME);
  assert.ok(fp.userAgent.includes('Chrome/150.'), 'UA 应包含 Chrome/150. 实际为: ' + fp.userAgent);
  assert.ok(fp.userAgent.startsWith('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'));
  assert.ok(fp.userAgent.endsWith('Safari/537.36'));
  // UA-CH 品牌版本与 UA 一致
  const chromium = fp.uaFullVersionList.find((b) => b.brand === 'Chromium');
  assert.strictEqual(chromium.version, fp.uaFullVersion);
  assert.ok(fp.userAgent.includes(fp.uaFullVersion));
});

test('语言与 Accept-Language 头自洽', () => {
  for (let i = 0; i < 20; i++) {
    const fp = fpGen.generateFingerprint(fpGen.randomSeed(), CHROME);
    const primary = fp.languages[0];
    assert.ok(fp.acceptLanguage.startsWith(primary), `头应以主语言开头: ${fp.acceptLanguage} vs ${primary}`);
    assert.ok(fp.languages.length >= 2);
  }
});

test('GPU 字符串为真实 ANGLE 格式且与 Windows 平台自洽', () => {
  const fp = fpGen.generateFingerprint('cafebabe'.repeat(4), CHROME);
  assert.ok(fp.webgl.unmaskedRenderer.startsWith('ANGLE ('), '应为 ANGLE 字符串');
  assert.ok(fp.webgl.unmaskedRenderer.includes('Direct3D11'), '应为 D3D11');
  assert.ok(fp.webgl.unmaskedVendor.startsWith('Google Inc. ('));
  assert.strictEqual(fp.platform, 'Win32');
  assert.strictEqual(fp.uaPlatform, 'Windows');
});

test('屏幕可用高度 = 高度 - 任务栏，且不超过物理高度', () => {
  for (let i = 0; i < 20; i++) {
    const fp = fpGen.generateFingerprint(fpGen.randomSeed(), CHROME);
    assert.ok(fp.screen.availHeight < fp.screen.height);
    assert.ok(fp.screen.height - fp.screen.availHeight >= 40);
    assert.strictEqual(fp.screen.availWidth, fp.screen.width);
    assert.strictEqual(fp.screen.colorDepth, 24);
  }
});

test('机器码为 GUID 格式且与种子绑定', () => {
  const seed = '0123456789abcdef0123456789abcdef';
  const fp = fpGen.generateFingerprint(seed, CHROME);
  assert.match(fp.machineId, /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/);
  assert.strictEqual(fp.machineId, fpGen.machineIdFromSeed(seed));
});

test('deviceMemory 不超过浏览器上限 8，hardwareConcurrency 为常见值', () => {
  for (let i = 0; i < 30; i++) {
    const fp = fpGen.generateFingerprint(fpGen.randomSeed(), CHROME);
    assert.ok(fp.deviceMemory <= 8 && fp.deviceMemory >= 2);
    assert.ok(DATA.HARDWARE_CONCURRENCY_POOL.includes(fp.hardwareConcurrency));
  }
});

test('用户覆盖（时区/语言/WebRTC）生效', () => {
  const fp = fpGen.generateFingerprint(fpGen.randomSeed(), CHROME, {
    timezone: 'America/New_York',
    language: 'en-US',
    webrtc: 'disabled',
    geolocation: { latitude: 40.7, longitude: -74.0, accuracy: 50 }
  });
  assert.strictEqual(fp.timezone, 'America/New_York');
  assert.strictEqual(fp.languages[0], 'en-US');
  assert.strictEqual(fp.webrtc, 'disabled');
  assert.strictEqual(fp.geolocation.latitude, 40.7);
});

test('一键切换种子后指纹全维度改变', () => {
  const s1 = fpGen.randomSeed();
  const s2 = fpGen.regenerateSeed();
  const a = fpGen.generateFingerprint(s1, CHROME);
  const b = fpGen.generateFingerprint(s2, CHROME);
  assert.notStrictEqual(a.machineId, b.machineId);
  assert.notStrictEqual(a.noise.canvas, b.noise.canvas);
  assert.notStrictEqual(a.noise.audio, b.noise.audio);
});

test('无种子抛错', () => {
  assert.throws(() => fpGen.generateFingerprint('', CHROME));
  assert.throws(() => fpGen.generateFingerprint(null, CHROME));
});
