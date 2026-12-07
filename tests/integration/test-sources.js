'use strict';
/**
 * 代理源巡检测试
 *
 * 目的：免费代理源会随时间失效（站点关停/改版/被墙），本测试把"源是否还能抓到数据"
 *      变成可重复执行的检查，避免用户点"同步代理"却什么都没拿到。
 *
 * 断言（硬性）：
 *   1. 至少 20 个源可达（当前共 30 个源，实测 20+ 可用）；
 *   2. 关键源（jsDelivr 镜像 / 国内站 / openproxylist / proxifly）必须可达；
 *   3. 去重后总数 ≥ 2000；
 *   4. 国内源解析出的 IP 必须是合法 IPv4:port；
 *   5. 单源配额生效（不存在某源贡献超过 cap）。
 *
 * 参考信息（软性，不断言）：抽 60 个做 TCP/CONNECT 筛选，看当刻真实可用率。
 */
const test = require('node:test');
const assert = require('node:assert');
const { PROXY_SOURCES, fetchAllSources } = require('../../src/controller/proxy-sources');

// 关键源只列"不受 GitHub 直连抖动影响"的：jsDelivr 镜像 / API / 国内站
const CRITICAL = [
  'jsd-speedx-http', 'jsd-speedx-s5', 'jsd-monosans-http', 'jsd-proxifly-all',
  'jsd-proxifly-http', 'jsd-hookzof-s5', 'jsd-clarketm-http', 'jsd-vakhov-http',
  'openproxylist-s5', 'openproxylist-s4', 'geonode-cn', 'cn-89ip', 'cn-ip3366'
];

let CACHE = null;
async function data() {
  if (!CACHE) CACHE = await fetchAllSources();
  return CACHE;
}

function ipOk(p) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(p.host)
    && p.host.split('.').every(x => Number(x) <= 255)
    && p.port > 0 && p.port < 65536
    && ['http', 'https', 'socks5', 'socks4'].includes(p.scheme);
}

test('源清单结构完整（30 个源，含 cap/cn 标记）', () => {
  assert.ok(PROXY_SOURCES.length >= 28, '源数量不足：' + PROXY_SOURCES.length);
  PROXY_SOURCES.forEach(s => {
    assert.ok(s.id && s.name && s.url, '源缺少字段：' + JSON.stringify(s));
    assert.match(s.url, /^https?:\/\//, '源地址非法：' + s.url);
    assert.strictEqual(typeof s.parse, 'function', '源缺少 parse：' + s.id);
    if (s.cap) assert.ok(s.cap > 0 && s.cap <= 500, 'cap 越界：' + s.id);
  });
});

test('可达源 ≥ 20，关键源全部可达', async () => {
  const { stats } = await data();
  const ok = stats.filter(s => s.ok && s.count > 0);
  console.log('\n  ── 源巡检明细（' + ok.length + '/' + stats.length + ' 可用）──');
  stats.slice().sort((a, b) => b.count - a.count).forEach(s => {
    console.log('   ' + (s.ok && s.count > 0 ? '✅' : '❌') + ' ' + s.name.padEnd(24) + String(s.count).padStart(6) + (s.cn ? '  [国内]' : '') + (s.error ? '  ' + s.error : ''));
  });
  assert.ok(ok.length >= 20, '可用源仅 ' + ok.length + ' 个（要求 ≥20）');
  const bad = CRITICAL.filter(id => {
    const s = stats.find(x => x.id === id);
    return !s || !s.ok || s.count === 0;
  });
  assert.deepStrictEqual(bad, [], '关键源不可用：' + bad.join(', '));
});

test('去重后代理总数 ≥ 2000，且全部是合法 ip:port', async () => {
  const { list } = await data();
  const seen = new Set();
  const uniq = list.filter(p => {
    if (!ipOk(p)) return false;
    const k = p.host + ':' + p.port;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
  console.log('  去重后合法代理 =', uniq.length, '/ 原始', list.length);
  assert.ok(uniq.length >= 2000, '去重后仅 ' + uniq.length + ' 个（要求 ≥2000）');
});

test('单源配额生效（无单源超配额垄断）', async () => {
  const { stats } = await data();
  const capMap = {};
  PROXY_SOURCES.forEach(s => { capMap[s.id] = s.cap || 400; });
  const over = stats.filter(s => s.count > capMap[s.id]);
  assert.deepStrictEqual(over.map(s => s.id), [], '超出配额的源：' + over.map(s => s.id + '=' + s.count).join(','));
});

test('国内源解析结果是合法 IPv4（89ip / ip3366 表格解析正确）', async () => {
  const { list } = await data();
  const cn = list.filter(p => p.cn);
  console.log('  国内源代理数 =', cn.length);
  assert.ok(cn.length >= 10, '国内源解析过少：' + cn.length);
  const bad = cn.filter(p => !ipOk(p));
  assert.deepStrictEqual(bad.slice(0, 5), [], '国内源存在非法记录');
});

test('（参考）抽样连通率——免费代理时效性说明，不作为失败条件', async () => {
  const { list } = await data();
  const net = require('net');
  const sample = list.slice().sort(() => Math.random() - 0.5).slice(0, 60);
  const probe = (p) => new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const done = (ok) => { if (settled) return; settled = true; try { sock.destroy(); } catch (e) {} resolve(ok); };
    sock.setTimeout(2500);
    sock.on('connect', () => {
      if (p.scheme === 'socks5') sock.write(Buffer.from([0x05, 0x01, 0x00]));
      else if (p.scheme === 'socks4') {
        const b = Buffer.alloc(9); b[0] = 4; b[1] = 1; b.writeUInt16BE(443, 2); b.writeUInt32BE(0x7f000001, 4); sock.write(b);
      } else sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    });
    sock.on('data', (d) => {
      const raw = d;
      let ok = false;
      if (p.scheme === 'socks5') ok = raw.length >= 2 && raw[0] === 0x05 && raw[1] === 0x00;
      else if (p.scheme === 'socks4') ok = raw.length >= 2 && raw[0] === 0x00 && raw[1] === 0x5A;
      else ok = /200|407/.test(raw.toString());
      done(ok);
    });
    sock.on('timeout', () => done(false));
    sock.on('error', () => done(false));
    sock.on('close', () => done(false));
    sock.connect(p.port, p.host);
  });
  const rs = await Promise.all(sample.map(probe));
  const pass = rs.filter(Boolean).length;
  console.log('  抽样 ' + sample.length + ' 个 → TCP/协议握手通过 ' + pass + ' 个（' + Math.round(pass / sample.length * 100) + '%）');
  console.log('  说明：握手通过 ≠ 能转发 HTTPS，最终可用率由浏览器启动时的出口 IP 取证决定');
  assert.ok(true);
});
