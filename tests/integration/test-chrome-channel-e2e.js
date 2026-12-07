'use strict';
/**
 * 端到端测试：Chrome + 环境独立通道
 *
 * 验收点（这是"代理 IP 是否真的生效"的最终证据）：
 *   1. Chrome 通过 --proxy-server=http://127.0.0.1:<通道端口> 启动后，
 *      浏览器内实测出口 IP == 该通道节点的出口 IP；
 *   2. 出口 IP ≠ 本机真实 IP（未泄漏）；
 *   3. 指纹注入仍正常（代理改造没有破坏 CDP 注入链路）。
 */
const fs = require('fs');
const path = require('path');
const { ProxyCore } = require('../../src/controller/proxy-core');
const { ProxyChannelManager } = require('../../src/controller/proxy-channel');
const { ChromeLauncher, findChrome } = require('../../src/controller/chrome-launcher');
const { CdpClient } = require('../../src/controller/cdp-client');
const { ProxyManagerMock } = require('../helpers/profile-mock');
const { regionFromName } = require('../../src/controller/subscription');
const { directEgressIp } = require('../../src/controller/egress');
const fpGen = require('../../src/shared/fp-gen');

// 每轮用独立目录，避免批量递归删除（既避开 safe-delete 守卫，也保证 profile 干净）
const WORK = path.join(__dirname, '..', '..', '.tmp', 'chrome-channel-e2e-' + Date.now());
const NODES = [
  { name: '测试节点-A', host: '120.232.115.57', port: 17981 },
  { name: '测试节点-B', host: '120.232.115.170', port: 17981 }
];
const log = (...a) => console.log(a.join(' '));
const logger = { info: () => {}, warn: (m) => console.log('  [warn]', m), error: (m) => console.log('  [error]', m) };

function subYaml(nodes) {
  return ['mixed-port: 7897', 'allow-lan: false', 'mode: rule', 'log-level: warning', 'proxies:']
    .concat(nodes.map(n => `  - { name: '${n.name}', type: http, server: ${n.host}, port: ${n.port} }`))
    .concat(['proxy-groups:', "  - { name: '自动选择', type: select, proxies: [" + nodes.map(n => `'${n.name}'`).join(', ') + '] }', 'rules:', "  - 'MATCH,自动选择'"])
    .join('\n');
}

(async () => {
  const chromePath = findChrome();
  log('Chrome =', chromePath || '(未找到)');
  if (!chromePath) { console.log('✗ 无 Chrome，跳过'); process.exit(0); }

  fs.mkdirSync(WORK, { recursive: true });
  const core = new ProxyCore(logger, WORK);
  fs.mkdirSync(core.workDir, { recursive: true });
  fs.writeFileSync(path.join(core.workDir, 'subscription.yaml'), subYaml(NODES), 'utf8');

  const profile = {
    id: 'p_chrome11111111',
    name: 'E2E环境',
    proxy: { mode: 'ai', pool: [], channel: null },
    options: { timezone: 'auto', language: 'auto' }
  };
  const profiles = new ProxyManagerMock([profile]);
  const mgr = new ProxyChannelManager({ logger, profiles, proxyCore: core, regionFromName, dataDir: WORK });

  const launcher = new ChromeLauncher(logger, WORK);
  const cdp = new CdpClient(logger);
  let pass = 0, fail = 0;
  const check = (n, ok, extra) => { if (ok) { pass++; log('  ✅', n, extra || ''); } else { fail++; log('  ❌', n, extra || ''); } };

  try {
    const ch = await mgr.ensureChannel(profile);
    log('通道 =', JSON.stringify({ port: ch.port, node: ch.node, ip: ch.egressIp }));
    check('通道就绪', ch.ok === true, ch.error || '');
    if (!ch.ok) throw new Error('no channel');

    // 组装指纹与启动用 profile
    const seed = fpGen.randomSeed();
    const fp = fpGen.generateFingerprint(seed, '130.0.0.0', { timezone: 'auto', language: 'auto', webrtc: 'protected' });
    const launchProfile = {
      id: profile.id, name: profile.name, seed,
      fingerprint: fp,
      proxy: {
        mode: 'pool', pool: [{}], poolIndex: 0,
        channel: { kind: 'core', port: ch.port, localPort: ch.port, node: ch.node, region: ch.region, egressIp: ch.egressIp }
      }
    };

    const res = await launcher.launch(launchProfile, { url: 'about:blank' });
    log('Chrome 启动于 CDP 端口', res.port);
    await cdp.connect(res.port, launchProfile);

    const browserIp = await cdp.getEgressIp(res.port, 25000);
    const localIp = await directEgressIp({ timeout: 6000 });
    log('浏览器出口 IP =', browserIp || '(空)', '| 节点出口 =', ch.egressIp, '| 本机 IP =', localIp);
    check('浏览器出口 IP 与节点一致（代理真正生效）', !!browserIp && browserIp === ch.egressIp);
    check('浏览器出口 IP ≠ 本机真实 IP（未泄漏）', !!browserIp && browserIp !== localIp);

    const v = await cdp.verifyFingerprint(res.port, launchProfile).catch(() => null);
    check('指纹注入未被代理改造破坏', !!v && v.matched === true, v && v.mismatches ? JSON.stringify(v.mismatches) : '');

    // 换节点 → 重启浏览器（生产逻辑：Chrome socket 池会复用旧连接，必须重启才保证 IP 变化）
    const sw = await mgr.switchNode(profile);
    if (sw.ok) {
      log('通道侧换 IP =', sw.egressIp, '节点 =', sw.node, '| 前一个 IP =', ch.egressIp);
      check('通道侧出口 IP 已变化', sw.egressIp !== ch.egressIp);

      try { cdp.disconnect(launchProfile.id); } catch (e) {}
      launcher.close(launchProfile.id);
      await new Promise(r => setTimeout(r, 800));
      launchProfile.proxy.channel = { kind: 'core', port: sw.port || ch.port, localPort: ch.port, node: sw.node, region: sw.region, egressIp: sw.egressIp };
      const res2 = await launcher.launch(launchProfile, { url: 'about:blank' });
      await cdp.connect(res2.port, launchProfile);
      const ip2 = await cdp.getEgressIp(res2.port, 25000);
      log('重启后浏览器出口 IP =', ip2 || '(空)', '| 期望 =', sw.egressIp);
      check('重启后浏览器出口 IP 随之改变', !!ip2 && ip2 === sw.egressIp && ip2 !== browserIp, browserIp + ' → ' + ip2);
    } else {
      check('切换节点', false, sw.error);
    }
  } catch (e) {
    console.log('测试异常：', String(e && e.stack || e));
    fail++;
  } finally {
    try { for (const id of [...cdp.connections.keys()]) cdp.disconnect(id); } catch (e) {}
    try { launcher.closeAll(); } catch (e) {}
    await core.stop().catch(() => {});
    log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
    setTimeout(() => process.exit(fail === 0 ? 0 : 1), 800);
  }
})();
