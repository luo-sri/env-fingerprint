/**
 * tests/unit/proxy-channel-state.test.js
 *
 * 目标：守住 v2.4.4 修复的两个**状态一致性**不变量（用户实测 bug 的根因）。
 *
 * 背景（真实故障）：
 *   1) 某环境的代理被"救援降级"成免费明文代理后，proxy.channel.port 变成了
 *      远端端口（8080/1080）。旧实现把它当成内核入站端口写进 mihomo 的 listeners，
 *      导致内核配置里多出一堆错误监听端口，热加载变慢甚至端口冲突。
 *   2) 旧实现 allocatePort 会把明文通道的远端端口当作 preferred 复用，
 *      于是"分配端口"直接返回 8080，环境永远拿不到自己的独立通道。
 *
 * 这两个不变量一旦被破坏，表现就是"环境 IP 不对/换 IP 无效/启动越来越慢"，
 * 而且极难从 UI 上看出来，所以必须用单元测试钉住。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { ProxyChannelManager } = require(path.join(__dirname, '../../src/controller/proxy-channel.js'));

/** 造一个最小可用的 manager（不启动内核、不碰网络） */
function makeManager(profiles) {
  return new ProxyChannelManager({
    logger: { info() {}, warn() {}, error() {} },
    profiles: {
      data: { profiles },
      _save() {}
    },
    proxyCore: {
      workDir: path.join(__dirname, 'tmp-does-not-exist'),
      isBinaryReady: () => false,
      getNodes: () => [],
      getChannels: () => []
    },
    regionFromName: () => '',
    dataDir: __dirname
  });
}

test('allChannels 只把 core 通道当内核 listener', () => {
  const mgr = makeManager([
    { id: 'p_a', proxy: { channel: { kind: 'core', port: 41001, node: 'n1' } } },
    // 明文通道：port 是**远端**代理端口，绝不能当 listener
    { id: 'p_b', proxy: { channel: { kind: 'upstream', port: 8080, node: '1.2.3.4:8080' } } },
    { id: 'p_c', proxy: { channel: { kind: 'relay', localPort: 45123, port: 3128 } } },
    { id: 'p_d', proxy: {} },
    { id: 'p_e', proxy: { channel: null } }
  ]);
  const list = mgr.allChannels();
  assert.deepStrictEqual(list.map(c => c.port), [41001], '只有 core 通道应出现在 listeners 列表里');
  assert.strictEqual(list[0].key, 'a');
});

test('allocatePort 不会复用明文通道的远端端口', async () => {
  const profiles = [
    {
      id: 'p_x',
      proxy: {
        // 上一次是明文降级状态：port=8080 是远端端口，不是本地监听端口
        channel: { kind: 'upstream', localPort: 0, port: 8080 }
      }
    }
  ];
  const mgr = makeManager(profiles);
  const port = await mgr.allocatePort(profiles[0], profiles[0].proxy.channel.port);
  assert.notStrictEqual(port, 8080, '远端端口绝不能被分配成本地 listener 端口');
  assert.ok(port >= 41000 && port <= 42999, '必须落在通道端口区间内，实际 ' + port);
});

test('allocatePort 会复用自己原有的 core 端口（保证环境 IP 稳定）', async () => {
  const profiles = [
    { id: 'p_y', proxy: { channel: { kind: 'core', port: 41234, node: 'n1' } } }
  ];
  const mgr = makeManager(profiles);
  const port = await mgr.allocatePort(profiles[0], 41234);
  assert.strictEqual(port, 41234, '同一环境再次启动必须复用原端口，否则环境 IP 会漂移');
});

test('allocatePort 避开其他环境已占用的 core 端口', async () => {
  const profiles = [
    { id: 'p_1', proxy: { channel: { kind: 'core', port: 41001 } } },
    { id: 'p_2', proxy: { channel: { kind: 'core', port: 41002 } } }
  ];
  const mgr = makeManager(profiles);
  // 故意把别人的端口当 preferred 传进来
  const port = await mgr.allocatePort(profiles[1], 41001);
  assert.notStrictEqual(port, 41001, '不能和其他环境抢同一个入站端口（否则两个环境会共用同一个出口 IP）');
});

/* ------------------------------------------------------------------ *
 * --proxy-server 必须以 channel 为准
 * 用户实测 bug：界面显示"瑞士节点"，实际出口却是另一个免费代理的 IP，
 * 而且换 IP 永远是同一个 —— 因为浏览器启动参数取的是 pool（用户选的）而不是
 * channel（实际用的）。下面把三种通道都钉死。
 * ------------------------------------------------------------------ */
const { buildProxyArg } = require(path.join(__dirname, '../../src/controller/chrome-launcher.js'));

test('core 通道 → 用内核独立 listener 端口', () => {
  const p = {
    proxy: {
      mode: 'ai',
      pool: [{ host: '147.161.246.36', port: 11769, region: 'CH-瑞士' }],
      channel: { kind: 'core', port: 41007, node: '美国-IEPL-01' }
    }
  };
  assert.strictEqual(buildProxyArg(p), '--proxy-server=http://127.0.0.1:41007');
});

test('upstream 通道 → 用 channel 记录的上游，而不是 pool 里用户选的那条', () => {
  const p = {
    proxy: {
      mode: 'pool',
      pinned: true,
      // 用户选的是这条（界面上显示的）
      pool: [{ host: '1.111.1.111', port: 8080, region: 'US-美国' }],
      // 实际在用（救援降级后）的是这条
      channel: {
        kind: 'upstream', localPort: 0, port: 3128,
        upstream: { scheme: 'http', host: '2.222.2.222', port: 3128 },
        node: '2.222.2.222:3128'
      }
    }
  };
  assert.strictEqual(buildProxyArg(p), '--proxy-server=http://2.222.2.222:3128');
});

test('relay 通道 → 用本地中继端口（认证由中继代填）', () => {
  const p = {
    proxy: {
      mode: 'pool',
      channel: { kind: 'relay', localPort: 45555, port: 3128, upstream: { host: '3.3.3.3', port: 3128 } }
    }
  };
  assert.strictEqual(buildProxyArg(p), '--proxy-server=http://127.0.0.1:45555');
});

test('没有任何代理配置 → 不传 --proxy-server（真直连）', () => {
  assert.strictEqual(buildProxyArg({ proxy: { mode: 'none' } }), '');
  assert.strictEqual(buildProxyArg({}), '');
});
