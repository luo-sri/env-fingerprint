'use strict';
/**
 * v3.0 真实 Chrome E2E（headless，无可见窗口、不影响前台办公）：
 *   - 指纹注入新维度：locale / Date 时区 / WebGPU / 屏幕扩展属性 / UA-CH 高熵 / 媒体设备 / 语音 / 存储配额 / 音频
 *   - Worker 注入、跨站 iframe(OOPIF) 注入
 *   - 指纹体检 auditFingerprint 逐项比对
 *   - Cookie 导出 / 导入 / 清除（真实 CDP 写入与读取）
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const { ChromeLauncher, findChrome } = require('../../src/controller/chrome-launcher');
const { CdpClient } = require('../../src/controller/cdp-client');
const fpGen = require('../../src/shared/fp-gen');
const cookieUtils = require('../../src/controller/cookie-utils');

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail == null ? '' : String(detail) });
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  ' + detail : ''));
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function serve(html) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

(async () => {
  const frameHtml = `<!doctype html><meta charset="utf-8"><body>frame<script>
    function send() {
      try {
        parent.postMessage({ from: 'frame', data: {
          ua: navigator.userAgent, hw: navigator.hardwareConcurrency, dm: navigator.deviceMemory,
          lang: navigator.language, languages: Array.from(navigator.languages || []),
          locale: Intl.DateTimeFormat().resolvedOptions().locale,
          tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
          off: new Date().getTimezoneOffset(), wd: navigator.webdriver, fp: !!window.__mirageFpApplied
        } }, '*');
      } catch (e) {}
    }
    send(); window.addEventListener('load', send);
  </script></body>`;
  const frameSrv = await serve(frameHtml);
  const frameUrl = 'http://127.0.0.1:' + frameSrv.port + '/frame.html';

  const pageHtml = `<!doctype html><meta charset="utf-8"><body>v3 e2e<script>
    document.cookie = 'e2e_a=1; path=/';
    window.__test = { worker: null, frame: null, workerError: null };
    window.addEventListener('message', function (e) {
      if (e.data && e.data.from === 'frame') window.__test.frame = e.data.data;
      if (e.data && e.data.from === 'worker') window.__test.worker = e.data.data;
    });
    var wcode = "try{var oc=new OffscreenCanvas(32,32);var x=oc.getContext('2d');x.fillStyle='#f60';x.fillRect(0,0,32,32);var px=x.getImageData(0,0,32,32).data;var acc=0;for(var i=0;i<px.length;i++)acc=(acc*31+px[i])>>>0;postMessage({from:'worker',data:{ua:navigator.userAgent,hw:navigator.hardwareConcurrency,dm:navigator.deviceMemory,lang:navigator.language,languages:Array.from(navigator.languages||[]),locale:Intl.DateTimeFormat().resolvedOptions().locale,tz:Intl.DateTimeFormat().resolvedOptions().timeZone,off:new Date().getTimezoneOffset(),wd:navigator.webdriver,fp:!!self.__mirageFpApplied,audio:typeof OfflineAudioContext,canvasAcc:acc}});}catch(e){postMessage({from:'worker',data:{error:String(e)}});}";
    var w = new Worker(URL.createObjectURL(new Blob([wcode], { type: 'text/javascript' })));
    w.onmessage = function (e) { if (e.data && e.data.from === 'worker') window.__test.worker = e.data.data; };
    w.onerror = function (e) { window.__test.workerError = String(e.message || e); };
    var f = document.createElement('iframe');
    f.src = ${JSON.stringify(frameUrl)};
    document.body.appendChild(f);
  </script></body>`;
  const pageSrv = await serve(pageHtml);
  const pageUrl = 'http://localhost:' + pageSrv.port + '/page.html';

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-v30-e2e-'));
  const logger = { info() {}, warn() {}, error() {} };
  const launcher = new ChromeLauncher(logger, dataDir, { chromePath: findChrome() });
  const cdp = new CdpClient(logger);
  const seed = 'e2e30'.repeat(6) + 'abcd';
  const fp = fpGen.generateFingerprint(seed, launcher.getVersion() || '159.0.0.0', { language: 'en-US', timezone: 'America/New_York' });
  const profile = {
    id: 'p_v30_e2e', name: 'v30-e2e', machineId: fpGen.machineIdFromSeed(seed), options: {}, proxy: { mode: 'none' }, fingerprint: fp
  };
  let failed = false;
  try {
    const la = await launcher.launch(profile, { headless: true, initialBlank: true, url: pageUrl });
    await cdp.connect(la.port, profile);
    await cdp.ensurePanelPage(la.port, pageUrl);

    // 等待 Worker / 跨站 iframe 完成
    let testData = null;
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      const raw = await cdp._evalOnPage(la.port, 'JSON.stringify(window.__test || null)').catch(() => null);
      try { testData = raw ? JSON.parse(raw) : null; } catch (e) { testData = null; }
      if (testData && testData.worker && testData.frame) break;
      await sleep(200);
    }
    check('页面已注入指纹标记', !!testData, testData ? 'ok' : 'no test data');
    const w = testData && testData.worker;
    const fr = testData && testData.frame;

    // 1) Worker 注入
    check('Worker 成功启动并执行', !!w && !w.error, w ? JSON.stringify(w).slice(0, 160) : (testData && testData.workerError) || 'null');
    if (w && !w.error) {
      check('Worker UA 与配置一致', w.ua === fp.userAgent);
      check('Worker hardwareConcurrency/deviceMemory 一致', w.hw === fp.hardwareConcurrency && w.dm === fp.deviceMemory, w.hw + '/' + w.dm);
      check('Worker 语言与 locale 一致', w.lang === 'en-US' && w.locale === 'en-US' && (w.languages || []).join(',') === 'en-US,en', w.lang + '|' + w.locale + '|' + (w.languages || []).join(','));
      check('Worker 时区与 Date 偏移一致', w.tz === 'America/New_York' && w.off === 300, w.tz + '|' + w.off);
      check('Worker navigator.webdriver=false 且注入标记存在', w.wd === false && w.fp === true);
      check('Worker OffscreenCanvas 可用并带噪声可读', typeof w.canvasAcc === 'number', w.canvasAcc);
    }

    // 2) 跨站 iframe(OOPIF) 注入
    check('跨站 iframe 成功加载并回传指纹', !!fr, fr ? JSON.stringify(fr).slice(0, 160) : 'null');
    if (fr) {
      check('跨站 iframe UA/硬件一致', fr.ua === fp.userAgent && fr.hw === fp.hardwareConcurrency);
      check('跨站 iframe 语言/locale/时区/偏移一致', fr.locale === 'en-US' && fr.tz === 'America/New_York' && fr.off === 300 && fr.fp === true, [fr.locale, fr.tz, fr.off, fr.fp].join('|'));
    }

    // 3) 页面主世界关键维度
    const pageProbe = JSON.parse(await cdp._evalOnPage(la.port, 'JSON.stringify({tz:Intl.DateTimeFormat().resolvedOptions().timeZone,locale:Intl.DateTimeFormat().resolvedOptions().locale,numLocale:new Intl.NumberFormat().resolvedOptions().locale,off:new Date().getTimezoneOffset(),availLeft:screen.availLeft,ext:screen.isExtended,uaData: navigator.userAgentData ? navigator.userAgentData.platform : null, cookie: document.cookie})'));
    check('页面 Intl 时区/区域与 Date 偏移一致', pageProbe.tz === 'America/New_York' && pageProbe.locale === 'en-US' && pageProbe.numLocale === 'en-US' && pageProbe.off === 300, JSON.stringify(pageProbe));
    check('页面屏幕扩展属性已伪装', pageProbe.availLeft === 0 && pageProbe.ext === false);
    check('页面 Cookie 初始可读', /e2e_a=1/.test(pageProbe.cookie || ''), pageProbe.cookie);

    // 4) 指纹体检
    const audit = await cdp.auditFingerprint(la.port, profile);
    check('auditFingerprint 执行成功', audit.ok === true, audit.error || '');
    check('auditFingerprint 评分 >= 95 且总项 >= 30', audit.score >= 95 && audit.total >= 30, 'score=' + audit.score + ' total=' + audit.total + ' passed=' + audit.passed);
    check('auditFingerprint 无硬性不一致项', audit.matched === true && (!audit.mismatches || audit.mismatches.length === 0), JSON.stringify(audit.mismatches));
    const byKey = {};
    (audit.checks || []).forEach(c => { byKey[c.key] = c; });
    for (const k of ['fpFlag', 'locale', 'numberLocale', 'timezone', 'dateTimezone', 'screenOrigin', 'uaHighPlatform', 'uaHighArch', 'mediaDevices', 'voices', 'storageQuota', 'audioFp', 'rtcLeak', 'canvasDeterministic', 'webglVendor', 'webglRenderer']) {
      check('体检项通过：' + k, !!byKey[k] && byKey[k].ok === true && !byKey[k].skipped, byKey[k] ? String(byKey[k].actual).slice(0, 70) : 'missing');
    }
    check('体检项通过（或跳过）：webgpu', !!byKey.webgpu && byKey.webgpu.ok === true, byKey.webgpu ? (byKey.webgpu.skipped ? 'skipped' : String(byKey.webgpu.actual)) : 'missing');
    if (byKey.webgpu && !byKey.webgpu.skipped && audit.actual && audit.actual.webgpu) {
      check('WebGPU 适配器信息与 WebGL 显卡一致', audit.actual.webgpu.description === fp.webgpu.description && audit.actual.webgpu.vendor === fp.webgpu.vendor, JSON.stringify(audit.actual.webgpu));
    }

    // 5) 兼容旧 verifyFingerprint
    const verify = await cdp.verifyFingerprint(la.port, profile, { skipWait: true });
    check('verifyFingerprint 兼容通过', verify && verify.matched === true, JSON.stringify(verify && verify.mismatches));

    // 6) Cookie 导出/导入/清除（真实 CDP）
    const cookies1 = await cdp.getAllCookies(la.port);
    check('Cookie 导出包含页面写入的 e2e_a', cookies1.some(c => c.name === 'e2e_a' && c.value === '1' && /localhost/.test(c.domain)), cookies1.map(c => c.name).join(','));
    const norm = cookieUtils.normalizeImportedCookie({ name: 'e2e_b', value: 'hello world', domain: 'localhost', path: '/', hostOnly: true, secure: false, httpOnly: false, session: true });
    const setOk = await cdp.setCookie(la.port, norm.cookie);
    const cookies2 = await cdp.getAllCookies(la.port);
    check('Cookie 导入（hostOnly url 写入）成功', setOk && cookies2.some(c => c.name === 'e2e_b' && c.value === 'hello world'), 'setOk=' + setOk);
    const pageCookie = await cdp._evalOnPage(la.port, 'document.cookie');
    check('页面可读到新导入的 Cookie', /e2e_b=hello world/.test(String(pageCookie || '')), pageCookie);
    await cdp.clearCookies(la.port);
    const cookies3 = await cdp.getAllCookies(la.port);
    check('Cookie 清除后为空', Array.isArray(cookies3) && cookies3.length === 0, 'count=' + (cookies3 || []).length);
    const exportedJson = JSON.parse(cookieUtils.buildCookieFile(cookies1));
    check('导出 Cookie JSON 兼容通用数组格式', Array.isArray(exportedJson) && exportedJson.some(c => c.name === 'e2e_a' && c.hostOnly === true && c.session === true));
  } catch (e) {
    failed = true;
    console.error('E2E ERROR:', e && e.stack || e);
    check('E2E 未抛异常', false, String(e && e.message || e));
  } finally {
    try { cdp.disconnect(profile.id); } catch (e) {}
    try { launcher.close(profile.id); } catch (e) {}
    await sleep(500);
    try { frameSrv.srv.close(); } catch (e) {}
    try { pageSrv.srv.close(); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
  const passed = results.filter(r => r.ok).length;
  console.log('\nv3.0 E2E 结果: ' + passed + '/' + results.length + ' 通过');
  setTimeout(() => process.exit(failed || passed !== results.length ? 1 : 0), 300);
})();
