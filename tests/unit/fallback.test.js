/**
 * tests/unit/fallback.test.js
 *
 * 守住 v2.5.0 的两条硬约束：
 *   1) 节点不可用时 ensureChannel **绝不静默切换**，只返回 needFallback + 候选；
 *   2) 用户明确指定的节点必须被使用（pool[0].node），不能按地区随机挑一个。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { ProxyChannelManager } = require(path.join(__dirname, '../../src/controller/proxy-channel.js'));

function makeManager(profiles, coreImpl, opts) {
  const o = opts || {};
  const calls = { switchEnvNode: [], probeNodes: [] };
  const core = Object.assign({
    workDir: path.join(__dirname, 'tmp-does-not-exist'),
    running: true,
    mixedPort: 7897,
    isBinaryReady: () => true,
    getNodes: () => ['N1-美国', 'N2-美国', 'N3-日本'],
    getChannels: () => [],
    probeNodes: async (names) => { calls.probeNodes.push(names); return names.map((name, i) => ({ name, delay: 50 + i * 10 })); },
    switchEnvNode: async (key, node) => { calls.switchEnvNode.push({ key, node }); },
    egressIpViaPort: async () => '203.0.113.10',
    syncChannels: async () => ({})
  }, coreImpl || {});
  const mgr = new ProxyChannelManager({
    logger: { info() {}, warn() {}, error() {} },
    profiles: { data: { profiles }, _save() {} },
    proxyCore: core,
    regionFromName: (n) => {
      if (String(n).includes('美国')) return 'US-美国';
      if (String(n).includes('日本')) return 'JP-日本';
      return '';
    },
    dataDir: __dirname
  });
  // 测试环境不碰真实网络/端口
  mgr.hasSubscription = () => true;
  mgr.localEgressIp = async () => o.localIp === undefined ? '198.51.100.1' : o.localIp;
  mgr.allocatePort = async () => o.port || 41001;
  return { mgr, calls };
}

test('指定节点不可达：返回 needFallback + 候选，绝不自动切换', async () => {
  const profile = {
    id: 'p_abc',
    proxy: { mode: 'pool', pinned: true, pool: [{ source: 'subscription', host: '127.0.0.1', port: 7897, node: 'N1-美国', region: 'US-美国' }], channel: {} }
  };
  const { mgr, calls } = makeManager([profile], {
    // 只有 N1 不可达；N2/N3 出口正常（若旧实现会自动切过去）
    egressIpViaPort: async (port) => {
      const last = calls.switchEnvNode[calls.switchEnvNode.length - 1];
      return last && last.node === 'N1-美国' ? '' : '203.0.113.20';
    }
  });
  const r = await mgr.ensureChannel(profile, { node: 'N1-美国' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.needFallback, true);
  assert.strictEqual(r.failedNode, 'N1-美国');
  assert.ok(Array.isArray(r.candidates) && r.candidates.length > 0, '应返回候选节点');
  assert.ok(!r.candidates.some(c => c.node === 'N1-美国'), '候选里不应包含失败节点');
  assert.deepStrictEqual(calls.switchEnvNode.map(c => c.node), ['N1-美国'], '只允许切到用户指定的节点，不能自动切别的节点');
  assert.strictEqual(profile.proxy.channel.node, 'N1-美国', '环境记录的节点必须保持用户指定节点');
});

test('指定节点可用：严格使用用户指定节点（即使按地区随机挑会挑到别的）', async () => {
  const profile = {
    id: 'p_def',
    proxy: { mode: 'pool', pinned: true, pool: [{ source: 'subscription', host: '127.0.0.1', port: 7897, node: 'N2-美国', region: 'US-美国' }], channel: {} }
  };
  const { mgr, calls } = makeManager([profile]);
  const r = await mgr.ensureChannel(profile, { node: 'N2-美国' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.node, 'N2-美国');
  assert.deepStrictEqual(calls.switchEnvNode.map(c => c.node), ['N2-美国']);
});

test('指定节点不存在：返回 needFallback，不偷偷换其他节点', async () => {
  const profile = { id: 'p_missing', proxy: { mode: 'pool', pool: [{ source: 'subscription', node: '已下线节点' }], channel: {} } };
  const { mgr, calls } = makeManager([profile]);
  const r = await mgr.ensureChannel(profile, { node: '已下线节点' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.needFallback, true);
  assert.strictEqual(calls.switchEnvNode.length, 0, '找不到指定节点时不能去切别的节点');
});

test('节点出口等于本机 IP（直连型）：拒绝并标记 directRejected，不自动切换', async () => {
  const profile = { id: 'p_direct', proxy: { mode: 'pool', pinned: true, pool: [{ source: 'subscription', node: 'N1-美国', region: 'US-美国' }], channel: {} } };
  const { mgr, calls } = makeManager([profile], { egressIpViaPort: async () => '198.51.100.1' }, { localIp: '198.51.100.1' });
  const r = await mgr.ensureChannel(profile, { node: 'N1-美国' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.directRejected, true);
  assert.strictEqual(r.needFallback, true);
  assert.deepStrictEqual(calls.switchEnvNode.map(c => c.node), ['N1-美国']);
});

test('fallbackCandidates：同地区优先、探活通过的排前面、延迟升序', async () => {
  const profile = { id: 'p_cand', proxy: { mode: 'pool', channel: { kind: 'core', port: 41001, node: 'N1-美国', region: 'US-美国' } } };
  const { mgr } = makeManager([profile], {
    probeNodes: async (names) => names.filter(n => n !== 'N3-日本').map(n => ({ name: n, delay: n === 'N2-美国' ? 30 : 90 }))
  });
  const list = await mgr.fallbackCandidates(profile, 'N1-美国', { region: 'US-美国' });
  assert.strictEqual(list[0].node, 'N2-美国');
  assert.strictEqual(list[0].latency, 30);
  assert.ok(list.every(c => c.node !== 'N1-美国'));
});
