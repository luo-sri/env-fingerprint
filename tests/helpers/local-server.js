/**
 * tests/helpers/local-server.js — 本地测试服务器与迷你代理
 * 目标服务器：/fp 指纹采集页、/headers 请求头回显、/set-cookie、/read-cookie
 * 迷你代理：HTTP 绝对 URI 转发，记录请求日志（验证代理链路）
 */
'use strict';

const http = require('http');

const FP_PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>FP-LOADING</title></head><body>
<h1>MirageFP 指纹采集测试</h1>
<script>
(async function () {
  window.__fpStarted = true;
  function canvasSig() {
    var c = document.createElement('canvas'); c.width = 240; c.height = 60;
    var ctx = c.getContext('2d');
    ctx.textBaseline = 'top'; ctx.font = "14px 'Arial'";
    ctx.fillStyle = '#f60'; ctx.fillRect(125, 1, 62, 20);
    ctx.fillStyle = '#069'; ctx.fillText('MirageFP-test-指纹', 2, 15);
    return c.toDataURL();
  }
  function webgl() {
    try {
      var gl = document.createElement('canvas').getContext('webgl');
      var ext = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null
      };
    } catch (e) { return { vendor: null, renderer: null }; }
  }
  async function uaHighEntropy() {
    try {
      if (!navigator.userAgentData) return null;
      return await navigator.userAgentData.getHighEntropyValues(['architecture','bitness','platformVersion','uaFullVersion','fullVersionList','model','wow64']);
    } catch (e) { return null; }
  }
  function iframeCheck() {
    return new Promise(function (resolve) {
      try {
        var ifr = document.createElement('iframe');
        ifr.style.display = 'none';
        ifr.srcdoc = '<scr' + 'ipt>parent.__iframeUA = navigator.userAgent; parent.__iframeHC = navigator.hardwareConcurrency;<' + '/scr' + 'ipt>';
        document.body.appendChild(ifr);
        setTimeout(function () { resolve({ ua: window.__iframeUA || null, hc: window.__iframeHC || null }); }, 400);
      } catch (e) { resolve(null); }
    });
  }
  function webrtcCandidates() {
    return new Promise(function (resolve) {
      if (typeof RTCPeerConnection === 'undefined') return resolve({ disabled: true, candidates: [] });
      try {
        var list = [];
        var pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
        pc.createDataChannel('x');
        pc.onicecandidate = function (ev) { if (ev.candidate && ev.candidate.candidate) list.push(ev.candidate.candidate); };
        pc.createOffer().then(function (o) { return pc.setLocalDescription(o); });
        setTimeout(function () { try { pc.close(); } catch (e) {} resolve({ disabled: false, candidates: list }); }, 3000);
      } catch (e) { resolve({ disabled: false, candidates: [], error: String(e) }); }
    });
  }
  var he = await uaHighEntropy();
  window.__fpStep = 'he-done';
  var iframe = await iframeCheck();
  window.__fpStep = 'iframe-done';
  var rtc = await webrtcCandidates();
  window.__fpStep = 'rtc-done';
  var battery = null;
  try { if (navigator.getBattery) { var b = await navigator.getBattery(); battery = { charging: b.charging, level: b.level }; } } catch (e) {}
  window.__fpStep = 'battery-done';
  var devices = null;
  try { if (navigator.mediaDevices) { devices = (await navigator.mediaDevices.enumerateDevices()).map(function (d) { return d.kind; }); } } catch (e) {}
  window.__fpStep = 'devices-done';
  window.__fp = {
    userAgent: navigator.userAgent,
    appVersion: navigator.appVersion,
    platform: navigator.platform,
    languages: navigator.languages,
    language: navigator.language,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    maxTouchPoints: navigator.maxTouchPoints,
    webdriver: navigator.webdriver,
    vendor: navigator.vendor,
    pdfViewerEnabled: navigator.pdfViewerEnabled,
    plugins: Array.from(navigator.plugins).map(function (p) { return p.name; }),
    screen: { w: screen.width, h: screen.height, aw: screen.availWidth, ah: screen.availHeight, dpr: window.devicePixelRatio, cd: screen.colorDepth },
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    tzOffset: new Date().getTimezoneOffset(),
    localeString: new Date(2026, 0, 15, 12, 0, 0).toLocaleString('en-US'),
    canvas: canvasSig(),
    webgl: webgl(),
    uaHighEntropy: he,
    iframe: iframe,
    webrtc: rtc,
    battery: battery,
    devices: devices,
    connection: navigator.connection ? { effectiveType: navigator.connection.effectiveType, downlink: navigator.connection.downlink, rtt: navigator.connection.rtt } : null,
    toStringCheck: navigator.userAgent !== undefined && Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent').get).includes('[native code]'),
    chromeObj: !!window.chrome
  };
  window.__fpStep = 'done';
  document.title = 'FP-READY';
})();
<\/script></body></html>`;

function startTargetServer(log) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/fp') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(FP_PAGE);
    } else if (u.pathname === '/js-test') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><body><h1>JSTEST</h1><script>window.__jsTest = 42;<\/script></body></html>');
    } else if (u.pathname === '/headers') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(req.headers));
    } else if (u.pathname === '/set-cookie') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'mtest=COOKIE-' + (u.searchParams.get('v') || 'X') + '; Path=/' });
      res.end('<html><body>cookie-set</body></html>');
    } else if (u.pathname === '/read-cookie') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cookie: req.headers.cookie || null }));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    }
    if (log) log.push({ url: req.url, cookie: req.headers.cookie || null, via: req.headers.via || null });
  });
  return new Promise((resolve) => {
    // 目标服务器监听 0.0.0.0：允许代理测试用局域网 IP 访问（Chromium 强制 loopback 不走代理）
    server.listen(0, '0.0.0.0', () => resolve({ server, port: server.address().port }));
  });
}

/** 迷你 HTTP 代理（绝对 URI 转发），log 记录每个请求 */
function startMiniProxy(log) {
  const server = http.createServer((req, res) => {
    log.push({ url: req.url, headers: req.headers });
    let target;
    try { target = new URL(req.url); } catch (e) {
      res.writeHead(400); res.end('bad url'); return;
    }
    const proxyReq = http.request({
      hostname: target.hostname,
      port: target.port || 80,
      path: target.pathname + target.search,
      method: req.method,
      headers: (() => { const h = Object.assign({}, req.headers); delete h['proxy-connection']; delete h['proxy-authorization']; return h; })()
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', (e) => { res.writeHead(502); res.end(String(e)); });
    req.pipe(proxyReq);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

module.exports = { startTargetServer, startMiniProxy };
