'use strict';
/**
 * 集成测试：每环境独立代理通道（真实网络 + 真实内核）
 *
 * 验收点：
 *   1. 同一内核下，两个环境各自获得独立入站端口，出口 IP 互不相同；
 *   2. 环境 A 换节点（换 IP）后，环境 B 的出口 IP 保持不变；
 *   3. 通道端口持久化在 profile.proxy.channel，重复调用不会换端口。
 *
 * 注：用两个实测可用的公共 HTTP 代理充当"节点"，不依赖付费订阅，可在无机场环境跑通。
 */
const fs = require('fs');
const path = require('path');
const { ProxyCore } = require('../../src/controller/proxy-core');
const { ProxyChannelManager } = require('../../src/controller/proxy-channel');
const { regionFromName } = require('../../src/controller/subscription');
const { egressViaProxy } = require('../../src/controller/egress');

const WORK = path.join(__dirname, '..', '..', '.tmp', 'channel-e2e');
// 免费代理时效极短，测试前先各自取证，只把"此刻真的可用"的节点写进订阅，
// 保证测试结论反映的是代码逻辑，而不是代理本身的抖动。
const CANDIDATES = [
  { name: '测试节点-A', host: '120.232.115.57', port: 17981 },
  { name: '测试节点-B', host: '120.232.115.170', port: 17981 },
  { name: '测试节点-C', host: '130.110.103.245', port: 3128 }
];
let NODES = [];

const log = (...a) => console.log(a.join(' '));
const logger = {
  info: (m, o) => process.env.VERBOSE ? console.log('  [info]', m, o ? JSON.stringify(o) : '') : null,
  warn: (m, o) => console.log('  [warn]', m, o ? JSON.stringify(o) : ''),
  error: (m, o) => console.log('  [error]', m, o ? JSON.stringify(o) : '')
};

/** 拉取公开代理源文本（跟随一次重定向，失败返回空串） */
function httpsText(url, timeoutMs) {
  const https = require('https');
  return new Promise((resolve) => {
    const go = (u, redirects) => {
      const req = https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: timeoutMs || 12000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          return go(res.headers.location, redirects - 1);
        }
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { if (b.length < 2000000) b += d; });
        res.on('end', () => resolve(b));
      });
      req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve(''); });
      req.on('error', () => resolve(''));
    };
    go(url, 2);
  });
}

/** 实时抓一批新鲜免费代理，用于探测出 ≥3 个可用节点（免费代理时效极短） */
async function freshCandidates(maxTake) {
  const srcs = [
    'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
    'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
    'https://gh-proxy.com/https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt'
  ];
  for (const s of srcs) {
    const txt = await httpsText(s, 12000);
    if (!txt) continue;
    const list = txt.split('\n').map(l => l.trim()).filter(l => /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(l));
    if (list.length < 10) continue;
    // 打散后取一批（源列表头部质量较好，但也加入随机部分）
    const head = list.slice(0, Math.ceil(maxTake / 2));
    const rest = list.slice(Math.ceil(maxTake / 2)).sort(() => Math.random() - 0.5).slice(0, maxTake - head.length);
    console.log('  从 ' + s.split('/')[2] + ' 抓到 ' + list.length + ' 条，取 ' + (head.length + rest.length) + ' 条探测');
    return head.concat(rest).map((hp, i) => {
      const [h, p] = hp.split(':');
      return { name: '新鲜节点' + (i + 1), host: h, port: Number(p) };
    });
  }
  return [];
}

function subYaml(nodes) {
  return [
    'mixed-port: 7897',
    'allow-lan: false',
    'mode: rule',
    'log-level: warning',
    'proxies:'
  ].concat(nodes.map(n => `  - { name: '${n.name}', type: http, server: ${n.host}, port: ${n.port} }`))
    .concat([
      'proxy-groups:',
      "  - { name: '自动选择', type: select, proxies: [" + nodes.map(n => `'${n.name}'`).join(', ') + '] }',
      'rules:',
      "  - 'MATCH,自动选择'"
    ]).join('\n');
}

(async () => {
  fs.mkdirSync(WORK, { recursive: true });
  const core = new ProxyCore(logger, WORK);
  if (!core.isBinaryReady()) {
    console.log('✗ 未找到 mihomo.exe，跳过（请先准备内核）');
    process.exit(0);
  }

  // ---- 候选来源：内置候选 + 本机应用代理池里标记可用过的代理（更贴近真实环境）----
  let candidates = CANDIDATES.slice();
  try {
    const poolFile = path.join(process.env.APPDATA || '', '浏览器环境指纹插件', 'mirage-data', 'proxypool.json');
    if (fs.existsSync(poolFile)) {
      const pool = JSON.parse(fs.readFileSync(poolFile, 'utf8'));
      const extra = (pool.proxies || [])
        .filter(p => p && p.host && p.port && !p.core)
        .slice(0, 12)
        .map((p, i) => ({ name: '池节点' + (i + 1), host: p.host, port: Number(p.port) }));
      candidates = candidates.concat(extra);
      console.log('  从本机代理池补充候选 =', extra.length, '个');
    }
  } catch (e) { console.log('  读取本机代理池失败（忽略）：', String(e.message || e)); }

  // ---- 预筛：只把"此刻出口 IP 真的可达"的候选当节点，避免代理抖动把测试搞成假失败 ----
  const seenHost = new Set();
  candidates = candidates.filter(c => {
    const k = c.host + ':' + c.port;
    if (seenHost.has(k)) return false;
    seenHost.add(k); return true;
  });
  const probes = await Promise.all(candidates.map(async (c) => {
    const r = await egressViaProxy({ host: c.host, port: c.port, scheme: 'http' }, { timeout: 8000 });
    if (r.ip) console.log('  ✓ 可用 ' + c.name + ' ' + c.host + ':' + c.port + ' → ' + r.ip);
    return r.ip ? { node: c, ip: r.ip } : null;
  }));
  NODES = probes.filter(Boolean).map(x => x.node);

  // 还不够 3 个 → 实时抓新鲜代理补足（免费代理时效按分钟算）
  if (NODES.length < 3) {
    console.log('  可用节点不足 3 个，实时抓取新鲜代理…');
    const fresh = await freshCandidates(60);
    const known = new Set(NODES.map(n => n.host + ':' + n.port));
    const todo = fresh.filter(c => !known.has(c.host + ':' + c.port));
    // 分批并发探测，凑够 5 个即停
    for (let i = 0; i < todo.length && NODES.length < 5; i += 20) {
      const batch = todo.slice(i, i + 20);
      const rs = await Promise.all(batch.map(async (c) => {
        const r = await egressViaProxy({ host: c.host, port: c.port, scheme: 'http' }, { timeout: 6000 });
        return r.ip ? { node: c, ip: r.ip } : null;
      }));
      rs.filter(Boolean).forEach(x => {
        if (NODES.length < 5 && !NODES.some(n => n.host === x.node.host && n.port === x.node.port)) {
          console.log('  ✓ 新鲜可用 ' + x.node.host + ':' + x.node.port + ' → ' + x.ip);
          NODES.push(x.node);
        }
      });
    }
  }
  if (NODES.length < 3) {
    console.log('✗ 当前可用测试节点不足 3 个（免费代理时效极短），本轮跳过');
    console.log('  说明：一环境一端口一 IP 的结论需要 ≥3 个可用节点才能完整断言（2 个会让换 IP 后撞到另一个环境的节点）');
    process.exit(0);
  }
  console.log('本轮使用节点 =', NODES.map(n => n.name).join(', '));

  // 写入订阅配置（ProxyChannelManager 从 workDir/subscription.yaml 读取）
  fs.mkdirSync(core.workDir, { recursive: true });
  fs.writeFileSync(path.join(core.workDir, 'subscription.yaml'), subYaml(NODES), 'utf8');

  const p1 = { id: 'p_test1111111111', name: '环境A', proxy: { mode: 'ai', pool: [], channel: null }, options: { timezone: 'auto', language: 'auto' } };
  const p2 = { id: 'p_test2222222222', name: '环境B', proxy: { mode: 'ai', pool: [], channel: null }, options: { timezone: 'auto', language: 'auto' } };
  const profiles = {
    data: { profiles: [p1, p2], defaultProfileId: p1.id },
    _save() {},
    get(id) { return this.data.profiles.find(p => p.id === id) || null; }
  };
  const mgr = new ProxyChannelManager({ logger, profiles, proxyCore: core, regionFromName, dataDir: WORK });

  let pass = 0, fail = 0;
  const check = (name, ok, extra) => {
    if (ok) { pass++; log('  ✅', name, extra || ''); }
    else { fail++; log('  ❌', name, extra || ''); }
  };

  try {
    // 免费代理会抖：ensureChannel 不可用时最多重试 3 次，让断言落在"可用状态"上
    async function ensureUsable(p, times) {
      let last = null;
      for (let i = 0; i < (times || 3); i++) {
        last = await mgr.ensureChannel(p);
        if (last.ok) return last;
        if (i < (times || 3) - 1) {
          console.log('  （重试建立通道 ' + (i + 2) + '/3：' + (last.error || '') + '）');
          await new Promise(r => setTimeout(r, 1200));
        }
      }
      return last;
    }

    const r1 = await ensureUsable(p1);
    const r2 = await ensureUsable(p2);
    log('环境A 通道 =', JSON.stringify({ port: r1.port, node: r1.node, ip: r1.egressIp }));
    log('环境B 通道 =', JSON.stringify({ port: r2.port, node: r2.node, ip: r2.egressIp }));

    check('环境A 通道建立成功', r1.ok === true, r1.error || '');
    check('环境B 通道建立成功', r2.ok === true, r2.error || '');
    check('两环境端口不同', r1.port !== r2.port, r1.port + ' vs ' + r2.port);
    check('两环境节点不同（一环境一 IP）', r1.node !== r2.node, r1.node + ' / ' + r2.node);
    check('两环境出口 IP 不同', !!r1.egressIp && !!r2.egressIp && r1.egressIp !== r2.egressIp, (r1.egressIp || '-') + ' vs ' + (r2.egressIp || '-'));

    // 端口稳定性：重复调用必须保持同一端口，且当前节点仍是可用状态
    const r1b = await mgr.ensureChannel(p1);
    check('重复调用保持同一端口（环境 IP 稳定）', r1b.port === r1.port, r1b.port);
    check('重复调用后代理仍可用（不会莫名变直连）', r1b.ok === true, r1b.error || '');

    // 换 IP：只影响 A。以"重复调用后的真实状态"为基准，避免代理抖动干扰判定
    const baseA = r1b.egressIp || r1.egressIp;
    const beforeB = r2.egressIp;
    const sw = await mgr.switchNode(p1);
    log('环境A 换 IP 结果 =', JSON.stringify({ ok: sw.ok, node: sw.node, ip: sw.egressIp, before: sw.beforeIp }));
    check('环境A 换 IP 成功', sw.ok === true, sw.error || '');
    check('环境A 出口 IP 已变化', sw.ok === true && !!sw.egressIp && sw.egressIp !== baseA, baseA + ' → ' + sw.egressIp);

    // 换 IP 只影响 A：B 的出口 IP 必须保持（内核热切节点/热加载后可能有毫秒级抖动，重试 3 次）
    let afterB = '';
    for (let i = 0; i < 3; i++) {
      afterB = await core.egressIpViaPort(r2.port, 12000);
      if (afterB) break;
      await new Promise(r => setTimeout(r, 1500));
    }
    check('环境B 出口 IP 未受影响', afterB === beforeB, beforeB + ' → ' + afterB);
    check('换 IP 后两环境 IP 仍不相同', !!sw.egressIp && sw.egressIp !== afterB, sw.egressIp + ' vs ' + afterB);

    log('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  } catch (e) {
    console.log('测试异常：', e);
    fail++;
  } finally {
    await core.stop();
    process.exit(fail === 0 ? 0 : 1);
  }
})();
