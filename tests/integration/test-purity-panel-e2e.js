'use strict';
/**
 * IP 纯净性评分板块真实渲染 E2E（headless Chrome，无可见窗口、不依赖外网）：
 *   - 本地 mock 服务提供真实 fp-panel.html 与 /purity 接口（响应由 purity.scorePurity 生成，校验前后端契约）
 *   - 首屏不被纯净性请求阻塞：/purity 人为延迟 1 秒时，出口 IP 卡片先渲染、纯净性卡片先显示加载态
 *   - 校验评分、等级、4 个维度、标签、建议、数据源状态渲染
 *   - 点击「重测」携带 fresh=1；接口失败时显示错误与重试按钮，点击重试可恢复
 *   - 全程监听 Runtime.exceptionThrown，确认无未捕获 JS 异常
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');
const { ChromeLauncher, findChrome } = require('../../src/controller/chrome-launcher');
const purity = require('../../src/controller/purity');

const ROOT = path.join(__dirname, '..', '..');
const PANEL_FILE = path.join(ROOT, 'src', 'ui', 'fp-panel.html');
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  ' + detail : ''));
  if (!cond) throw new Error('断言失败: ' + name);
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }
function httpJson(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 1500 }, res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } }); });
    req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

class CdpConn {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.events = [];
    ws.on('message', m => {
      let d; try { d = JSON.parse(m.toString()); } catch (e) { return; }
      if (d.id && this.pending.has(d.id)) { const p = this.pending.get(d.id); this.pending.delete(d.id); p(d); }
      else if (d.method) this.events.push(d);
    });
  }
  static open(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const t = setTimeout(() => reject(new Error('ws open timeout')), 6000);
      ws.on('open', () => { clearTimeout(t); resolve(new CdpConn(ws)); });
      ws.on('error', reject);
    });
  }
  send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, msg => { if (msg.error) reject(new Error(method + ': ' + JSON.stringify(msg.error))); else resolve(msg.result || {}); });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('cdp timeout ' + method)); } }, 15000);
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-purity-panel-'));
  const fixtureBase = {
    ipinfo: { hostname: 'dns.example', countryCode: 'US', timezone: 'America/Los_Angeles', asnType: 'hosting', companyType: 'hosting', org: 'Example Hosting', privacy: { vpn: false, proxy: false, tor: false, relay: false, hosting: true, service: '' } },
    proxycheck: { proxy: false, type: 'Business', risk: 0, countryCode: 'US', timezone: 'America/Los_Angeles', hostname: '' },
    internetdb: { ports: [53, 443], tags: ['http3'], vulns: [], hostnames: ['dns.example'] },
    ipwho: { countryCode: 'US', timezone: 'America/Los_Angeles', connectionType: 'hosting', org: 'Example Hosting', asn: 'AS15169', hostname: '' }
  };
  let purityDelay = 1000;
  let failNext = false;
  const purityRequests = [];
  const panelHtml = fs.readFileSync(PANEL_FILE);
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/panel') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(panelHtml);
      return;
    }
    if (u.pathname === '/purity') {
      const q = { ip: u.searchParams.get('ip') || '', tz: u.searchParams.get('tz') || '', lang: u.searchParams.get('lang') || '', region: u.searchParams.get('region') || '', fresh: u.searchParams.get('fresh') || '' };
      purityRequests.push(q);
      await sleep(purityDelay);
      purityDelay = 30;
      if (failNext) {
        failNext = false;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: '纯净性数据源暂不可用，请稍后重试' }));
        return;
      }
      const region = purity._internal.regionFromLang(q.lang) || 'US';
      const tz = q.tz || 'America/Los_Angeles';
      const intel = {
        ip: q.ip, fetchedAt: new Date().toISOString(),
        sources: { ipinfo: { ok: true, ms: 120 }, proxycheck: { ok: true, ms: 150 }, internetdb: { ok: true, ms: 90 }, ipwho: { ok: true, ms: 80 } },
        ipinfo: Object.assign({}, fixtureBase.ipinfo, { countryCode: region, timezone: tz }),
        proxycheck: Object.assign({}, fixtureBase.proxycheck, { countryCode: region, timezone: tz }),
        internetdb: fixtureBase.internetdb,
        ipwho: Object.assign({}, fixtureBase.ipwho, { countryCode: region, timezone: tz })
      };
      const scored = purity.scorePurity(intel, { tz: q.tz, lang: q.lang, region: q.region });
      const payload = Object.assign({ ip: q.ip, cached: false, latencyMs: 123, checkedAt: new Date().toISOString() }, scored);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const srvPort = srv.address().port;

  const logger = { info() {}, warn() {}, error() {} };
  const launcher = new ChromeLauncher(logger, dataDir, { chromePath: findChrome() });
  const profile = {
    id: 'p_purity_panel', name: 'purity-panel', machineId: 'PURITY-PANEL-TEST', options: {}, proxy: { mode: 'none' },
    fingerprint: { timezone: 'America/New_York', languages: ['zh-CN', 'zh'] }
  };
  let conn = null;
  let failed = false;
  try {
    const la = await launcher.launch(profile, { headless: true, initialBlank: true });
    // 找到 about:blank 页面 target
    let target = null;
    for (let i = 0; i < 40 && !target; i++) {
      const list = await httpJson('http://127.0.0.1:' + la.port + '/json/list');
      if (Array.isArray(list)) target = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (!target) await sleep(150);
    }
    assert.ok(target, '未找到 Chrome page target');
    conn = await CdpConn.open(target.webSocketDebuggerUrl);
    await conn.send('Page.enable');
    await conn.send('Runtime.enable');
    // 注入测试桩：标记已注入、拦截外部 IP/站点请求（避免测试依赖外网），/purity 仍走本地 mock
    const stub = `(function(){
      window.__mirageFpApplied = true;
      var origFetch = window.fetch.bind(window);
      window.fetch = function(input, init){
        var u = typeof input === 'string' ? input : ((input && input.url) || '');
        if (u.indexOf('/purity') === 0) return origFetch(input, init);
        if (u.indexOf('ipwho.is') >= 0 || u.indexOf('ipapi.co') >= 0) {
          return Promise.resolve(new Response(JSON.stringify({success:true,country:'United States',country_code:'US',city:'New York',connection:{asn:7922,org:'Comcast',isp:'Comcast',type:'isp'},timezone:{id:'America/New_York'}}), {status:200, headers:{'Content-Type':'application/json'}}));
        }
        if (u.indexOf('ipify') >= 0 || u.indexOf('ident.me') >= 0 || u.indexOf('ip.sb') >= 0 || u.indexOf('icanhazip') >= 0) {
          return Promise.resolve(new Response('1.2.3.4', {status:200, headers:{'Content-Type':'text/plain'}}));
        }
        return Promise.resolve(new Response('ok', {status:200}));
      };
    })();`;
    await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: stub });
    const evalJs = async (expression) => {
      const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('页面执行异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result && r.result.value;
    };
    const waitFor = async (expr, timeoutMs, label) => {
      const deadline = Date.now() + (timeoutMs || 8000);
      while (Date.now() < deadline) { if (await evalJs(expr)) return true; await sleep(40); }
      throw new Error('等待超时: ' + label);
    };

    const t0 = Date.now();
    await conn.send('Page.navigate', { url: 'http://127.0.0.1:' + srvPort + '/panel?env=' + encodeURIComponent('纯净性测试') + '&region=' + encodeURIComponent('US-美国') });
    // 在 /purity 延迟 1 秒期间：出口 IP 卡片与纯净性加载态必须先出现（首屏不被阻塞）
    let nonBlocking = false;
    for (let i = 0; i < 60; i++) {
      const st = await evalJs(`JSON.stringify({ ip: (document.querySelector('#ip-card .ip')||{}).textContent||'', loading: (document.querySelector('#purity-card .purity-loading')||{}).textContent||'', score: !!document.querySelector('#purity-card .purity-score') })`);
      const o = JSON.parse(st || '{}');
      if (o.ip.indexOf('1.2.3.4') >= 0 && o.loading.indexOf('正在聚合') >= 0 && !o.score) { nonBlocking = true; break; }
      if (o.score) break;
      await sleep(35);
    }
    check('纯净性请求延迟 1 秒时首屏不阻塞：IP 先渲染、评分卡先显示加载态', nonBlocking, '首屏耗时 ' + (Date.now() - t0) + ' ms');

    // 连通性测试站点已按要求更新并排序
    await waitFor(`document.querySelectorAll('#sites .site').length === 14`, 6000, '连通性站点列表渲染');
    const siteNames = JSON.parse(await evalJs(`JSON.stringify(Array.from(document.querySelectorAll('#sites .site .site-name')).map(function(n){return n.textContent;}))`));
    const expectedSites = ['Google', 'YouTube', 'Facebook', '亚马逊', 'TikTok', '百度', 'ChatGPT', 'X (Twitter)', 'Microsoft', 'Bing', 'GitHub', 'Cloudflare', '1688国际站', 'DeepSeek'];
    check('连通性测试站点更新为百度/亚马逊/TikTok/1688国际站并按使用热度排序（移除 Wikipedia/Netflix/Instagram）',
      JSON.stringify(siteNames) === JSON.stringify(expectedSites) && !!await evalJs(`!!document.querySelector('#site-baidu')`) &&
      !await evalJs(`!!(document.querySelector('#site-example') || document.querySelector('#site-instagram') || document.querySelector('#site-wikipedia') || document.querySelector('#site-netflix'))`),
      siteNames.join(' / '));

    // 等待评分渲染完成
    await waitFor(`!!document.querySelector('#card-purity .purity-score, #purity-card .purity-score')`, 6000, '纯净性评分渲染');
    const dom = JSON.parse(await evalJs(`JSON.stringify({
      pill: (document.querySelector('#purity-pill')||{}).textContent||'',
      score: (document.querySelector('.purity-score')||{}).textContent||'',
      grade: (document.querySelector('.purity-grade')||{}).textContent||'',
      headline: (document.querySelector('.purity-headline')||{}).textContent||'',
      dims: Array.from(document.querySelectorAll('.purity-dim')).map(function(d){return {head:(d.querySelector('.purity-dim-head')||{}).textContent||'', text:(d.querySelector('.purity-dim-text')||{}).textContent||'', skip:d.classList.contains('skip')};}),
      tags: Array.from(document.querySelectorAll('.purity-tag')).map(function(t){return t.textContent;}),
      sugg: (document.querySelector('.purity-suggest')||{}).textContent||'',
      srcs: Array.from(document.querySelectorAll('.purity-src')).map(function(s){return {text:s.textContent, fail:s.classList.contains('fail')};}),
      meta: (document.querySelector('.purity-meta')||{}).textContent||''
    })`));
    check('评分与等级渲染正确（机房样例 67 分 · 一般）', /67/.test(dom.score) && /67/.test(dom.pill) && /一般/.test(dom.pill) && /机房/.test(dom.grade), dom.score + ' | ' + dom.pill);
    check('四个评分维度均渲染且无跳过', dom.dims.length === 4 && dom.dims.every(d => !d.skip) && dom.dims.some(d => /网络类型/.test(d.head)) && dom.dims.some(d => /地理一致性/.test(d.head)), dom.dims.map(d => d.head).join(' / '));
    check('标签与建议渲染正确', dom.tags.some(t => /机房\/托管/.test(t)) && dom.tags.some(t => /开放端口 2 个/.test(t)) && dom.tags.some(t => /数据源 4\/4/.test(t)) && /机房\/托管/.test(dom.sugg), dom.tags.join(' | '));
    check('四个数据源状态正常、无失败项', dom.srcs.length === 4 && dom.srcs.every(s => !s.fail) && dom.srcs.some(s => /ipinfo/.test(s.text)) && dom.srcs.some(s => /Shodan/.test(s.text)), dom.srcs.map(s => s.text).join(' / '));
    check('首次请求参数正确（ip/tz/lang/region，无 fresh）', purityRequests.length === 1 && purityRequests[0].ip === '1.2.3.4' && purityRequests[0].fresh === '' && !!purityRequests[0].tz && !!purityRequests[0].lang, JSON.stringify(purityRequests[0]));

    // 重测：fresh=1
    await evalJs(`document.querySelector('#btn-purity-refresh').click()`);
    await waitFor(`document.querySelectorAll('.purity-score').length > 0 && document.querySelector('#btn-purity-refresh').disabled === false`, 5000, '重测完成');
    await sleep(80);
    check('点击重测携带 fresh=1 重新请求并重新渲染', purityRequests.length === 2 && purityRequests[1].fresh === '1' && purityRequests[1].ip === '1.2.3.4', JSON.stringify(purityRequests[1]));
    const scoreAfter = await evalJs(`(document.querySelector('.purity-score')||{}).textContent||''`);
    check('重测后评分仍正常显示', /67/.test(scoreAfter), scoreAfter);

    // 失败态 + 重试恢复
    failNext = true;
    await evalJs(`document.querySelector('#btn-purity-refresh').click()`);
    await waitFor(`!!document.querySelector('#purity-card .purity-error')`, 5000, '错误态渲染');
    const errUi = JSON.parse(await evalJs(`JSON.stringify({ pill: (document.querySelector('#purity-pill')||{}).textContent||'', err: (document.querySelector('.purity-error')||{}).textContent||'', retry: !!document.querySelector('#btn-purity-retry-inline') })`));
    check('接口失败时显示错误提示与重试按钮（不破坏其他卡片）', /暂不可用/.test(errUi.pill) && /数据源暂不可用/.test(errUi.err) && errUi.retry === true && await evalJs(`!!document.querySelector('#ip-card .ip')`), errUi.pill + ' | ' + errUi.err.slice(0, 30));
    await evalJs(`document.querySelector('#btn-purity-retry-inline').click()`);
    await waitFor(`!!document.querySelector('#purity-card .purity-score')`, 5000, '重试后恢复');
    const scoreRecovered = await evalJs(`(document.querySelector('.purity-score')||{}).textContent||''`);
    check('点击错误态重试可恢复正常评分', /67/.test(scoreRecovered) && purityRequests.length === 4 && purityRequests[3].fresh === '1', scoreRecovered + ' requests=' + purityRequests.length);

    // 未捕获异常检查
    const exceptions = conn.events.filter(e => e.method === 'Runtime.exceptionThrown');
    check('页面全程无未捕获 JS 异常', exceptions.length === 0, exceptions.length ? JSON.stringify(exceptions[0]).slice(0, 240) : '0 exceptions');
  } catch (e) {
    failed = true;
    console.error('E2E ERROR:', e && e.stack || e);
  } finally {
    try { conn && conn.close(); } catch (e) {}
    try { launcher.close(profile.id); } catch (e) {}
    await sleep(400);
    try { srv.close(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
  const passed = results.filter(r => r.ok).length;
  console.log('\n纯净性面板 E2E 结果: ' + passed + '/' + results.length + ' 通过');
  process.exit(failed || passed !== results.length ? 1 : 0);
})();
