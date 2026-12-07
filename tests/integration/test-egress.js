'use strict';
/**
 * tests/integration/test-egress.js
 * 出口 IP 取证的"必须有返回"回归测试。
 *
 * 背景（真实故障）：免费代理里存在两类问题代理——
 *   1) 建立 CONNECT 后完全静默
 *   2) 慢速滴流（每隔几百毫秒才吐 1 个字节，永远凑不齐 \r\n\r\n）
 * 第 1 类靠 socket 空闲超时能兜住；第 2 类的每个字节都会**重置**空闲计时器，
 * 于是 egressViaProxy 永不返回 → chrome:launch await 它 → 浏览器启动卡死、
 * 批量巡检 Promise.all 卡死。修复方式：绝对计时器 + 顶层硬上限。
 */
const net = require('net');
const { egressViaProxy } = require('../../src/controller/egress');

let pass = 0, fail = 0;
const ok = (name, extra) => { pass++; process.stdout.write('  ✅ ' + name + (extra ? ' ' + extra : '') + '\n'); };
const bad = (name, extra) => { fail++; process.stdout.write('  ❌ ' + name + (extra ? ' ' + extra : '') + '\n'); };

const TIMEOUT = 3000;

/** 起一个假代理：handler(socket) 自定义行为；返回 { port, stop } */
function startFake(handler) {
  return new Promise((resolve) => {
    const socks = new Set();
    const srv = net.createServer((s) => {
      socks.add(s);
      s.on('error', () => {});
      s.on('close', () => socks.delete(s));
      handler(s);
    });
    srv.on('error', () => {});
    srv.listen(0, '127.0.0.1', () => resolve({
      port: srv.address().port,
      stop: () => { for (const s of socks) { try { s.destroy(); } catch (e) {} } try { srv.close(); } catch (e) {} }
    }));
  });
}

(async () => {
  const cases = [
    { name: 'HTTP 代理完全静默', scheme: 'http', handler: () => {} },
    {
      name: 'HTTP 代理慢速滴流', scheme: 'http',
      handler: (s) => {
        s.write('HTTP/1.1 ');
        const t = setInterval(() => { try { s.write('X'); } catch (e) { clearInterval(t); } }, 300);
        s.on('close', () => clearInterval(t));
      }
    },
    { name: 'SOCKS5 半握手', scheme: 'socks5', handler: (s) => { s.once('data', () => s.write(Buffer.from([0x05, 0x00]))); } }
  ];

  for (const c of cases) {
    const srv = await startFake(c.handler);
    const t0 = Date.now();
    const r = await egressViaProxy({ scheme: c.scheme, host: '127.0.0.1', port: srv.port }, { timeout: TIMEOUT });
    const dt = Date.now() - t0;
    srv.stop();
    if (dt <= TIMEOUT + 1500 && !r.ip) ok(c.name + ' 有界返回', dt + 'ms / ' + r.error);
    else bad(c.name, dt + 'ms / ip=' + r.ip + ' / ' + r.error);
  }

  // 端口不可达必须快速失败
  {
    const t0 = Date.now();
    const r = await egressViaProxy({ scheme: 'http', host: '127.0.0.1', port: 1 }, { timeout: TIMEOUT });
    const dt = Date.now() - t0;
    if (!r.ip && dt < TIMEOUT) ok('端口不可达快速失败', dt + 'ms / ' + r.error);
    else bad('端口不可达', dt + 'ms / ' + r.error);
  }

  // 参数缺失立即返回
  {
    const r = await egressViaProxy({}, { timeout: TIMEOUT });
    if (!r.ip && /缺失/.test(r.error || '')) ok('参数缺失立即返回', r.error);
    else bad('参数缺失', JSON.stringify(r));
  }

  process.stdout.write('\n结果：通过 ' + pass + ' 项，失败 ' + fail + ' 项\n');
  process.exit(fail ? 1 : 0);
})();
