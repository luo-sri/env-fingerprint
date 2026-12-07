/**
 * 单元测试：注入脚本生成（fp-script）+ v2 架构核心类
 *   - src/controller/store.js          JSON 原子持久化
 *   - src/controller/profile-manager.js 身份管理（v2：dataDir + user-data-dir）
 *
 * 注意：v1（src/main）已下线，本文件只测试 v2 真实运行代码。
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fpGen = require('../../src/shared/fp-gen');
const { buildInjectionScript } = require('../../src/shared/fp-script');
const { ProfileManager } = require('../../src/controller/profile-manager');
const { Store } = require('../../src/controller/store');

const CHROME = '150.0.7871.212';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-test-'));
}

// ---- 注入脚本（shared，v1/v2 共用）----
test('注入脚本语法合法（可解析）', () => {
  const fp = fpGen.generateFingerprint(fpGen.randomSeed(), CHROME);
  const src = buildInjectionScript(fp);
  assert.ok(src.length > 5000, '脚本应有实质内容');
  // 语法检查：能被 Function 构造即语法正确
  new Function(src);
});

test('注入脚本包含配置关键值', () => {
  const fp = fpGen.generateFingerprint(fpGen.randomSeed(), CHROME);
  const src = buildInjectionScript(fp);
  assert.ok(src.includes('CFG.noise.canvas'));
  assert.ok(src.includes('RTCPeerConnection'));
  assert.ok(src.includes('getImageData'));
  assert.ok(src.includes('userAgentData'));
  assert.ok(src.includes('[native code]'), '应包含 toString 伪装');
});

// ---- v2 Store ----
test('store 原子读写', () => {
  const dir = tmpDir();
  const store = new Store(dir);
  assert.strictEqual(store.read('x', null), null);
  assert.ok(store.write('x', { a: 1 }));
  assert.deepStrictEqual(store.read('x', null), { a: 1 });
  assert.ok(store.delete('x'));
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- v2 ProfileManager ----
test('v2 身份 CRUD + 持久化', () => {
  const dir = tmpDir();
  const logger = { action() {}, info() {}, warn() {}, error() {} };
  const pm = new ProfileManager(dir, logger, CHROME);

  // 默认身份（无身份时自动创建）
  assert.strictEqual(pm.list().length, 1);
  const def = pm.getDefault();
  assert.ok(def && def.id, '默认身份存在');

  // 创建
  const p = pm.create({ name: '测试身份A' });
  assert.strictEqual(pm.list().length, 2);
  assert.strictEqual(p.name, '测试身份A');
  assert.ok(p.fingerprint.userAgent.includes('Chrome/'), 'UA 应含 Chrome');
  assert.ok(p.machineId && p.machineId.length === 36, '机器码应为 GUID 格式');

  // 更新（name + options.timezone）
  pm.update(p.id, { name: '改名后', options: { timezone: 'Asia/Tokyo' } });
  const p2 = pm.get(p.id);
  assert.strictEqual(p2.name, '改名后');
  assert.strictEqual(p2.fingerprint.timezone, 'Asia/Tokyo', '时区覆盖应重新生成指纹');

  // 一键换环境（换种子 → 新指纹 + 新机器码）
  const oldSeed = p2.seed;
  const oldMachine = p2.machineId;
  const r = pm.regenerate(p.id);
  assert.notStrictEqual(r.seed, oldSeed, '种子应更换');
  assert.notStrictEqual(r.machineId, oldMachine, '机器码应更换');

  // 删除（v2 允许删到空；删除后清理 user-data-dir 目录）
  assert.ok(pm.remove(p.id), '删除应成功');
  assert.strictEqual(pm.list().length, 1);

  // 重启后仍在（持久化）
  const pm2 = new ProfileManager(dir, logger, CHROME);
  assert.strictEqual(pm2.list().length, 1, '重启后身份数量一致');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('v2 user-data-dir 路径隔离', () => {
  const dir = tmpDir();
  const logger = { action() {}, info() {}, warn() {}, error() {} };
  const pm = new ProfileManager(dir, logger, CHROME);
  const a = pm.create({ name: 'A' });
  const b = pm.create({ name: 'B' });
  const dirA = pm.userDataDir(a.id);
  const dirB = pm.userDataDir(b.id);
  assert.notStrictEqual(dirA, dirB, '不同身份数据目录应不同');
  assert.ok(dirA.includes(a.id), '目录应包含身份 ID');
  assert.ok(dirA.startsWith(path.join(dir, 'chrome-profiles')), '应位于 chrome-profiles 下');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('v2 代理池轮换（rotateProxy 返回当前代理对象）', () => {
  const dir = tmpDir();
  const logger = { action() {}, info() {}, warn() {}, error() {} };
  const pm = new ProfileManager(dir, logger, CHROME);
  const p = pm.create({
    name: 'pool-test',
    proxy: {
      mode: 'pool',
      poolStrategy: 'round_robin',
      poolIndex: 0,
      pool: [
        { scheme: 'http', host: '1.1.1.1', port: 8001 },
        { scheme: 'http', host: '2.2.2.2', port: 8002 },
        { scheme: 'socks5', host: '3.3.3.3', port: 8003 }
      ]
    }
  });

  // rotateProxy 推进索引并返回新当前代理
  const r1 = pm.rotateProxy(p.id);
  assert.strictEqual(r1.host, '2.2.2.2', '第一次轮换到第 2 个');
  const r2 = pm.rotateProxy(p.id);
  assert.strictEqual(r2.host, '3.3.3.3', '第二次轮换到第 3 个');
  const r3 = pm.rotateProxy(p.id);
  assert.strictEqual(r3.host, '1.1.1.1', '第三次回到第 1 个（循环）');

  // currentProxy 反映当前索引
  assert.strictEqual(pm.currentProxy(p).host, '1.1.1.1');

  // 非 pool 模式 → rotateProxy 返回 null
  const pNone = pm.create({ name: 'direct' });
  assert.strictEqual(pm.rotateProxy(pNone.id), null, '直连模式无轮换');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('v2 指纹确定性（同种子恒定，异种子互异）', () => {
  const seed = fpGen.randomSeed();
  const f1 = fpGen.generateFingerprint(seed, CHROME);
  const f2 = fpGen.generateFingerprint(seed, CHROME);
  assert.strictEqual(f1.userAgent, f2.userAgent, '同种子 UA 恒定');
  assert.strictEqual(f1.machineId, f2.machineId, '同种子机器码恒定');

  const f3 = fpGen.generateFingerprint(fpGen.randomSeed(), CHROME);
  assert.notStrictEqual(f1.machineId, f3.machineId, '异种子机器码互异');
});
