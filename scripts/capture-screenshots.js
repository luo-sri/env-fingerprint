'use strict';
/**
 * capture-screenshots.js — 通过 CDP 截取控制台各界面（供 README / 文档使用）
 *
 * 为什么用 CDP 而不是人工截图：
 *   1. 可复现、尺寸一致、无需人工对齐；
 *   2. 可以**在页面 DOM 层先脱敏再截图**（IP / 代理地址 / 机器码 / GPU 型号 / 指纹哈希），
 *      避免事后涂改漏掉边缘文字。
 *
 * 为什么用 screencast 而不是 Page.captureScreenshot：
 *   本应用 `app.disableHardwareAcceleration()`，在没有 GPU 合成的情况下，
 *   页面重排后 `Page.captureScreenshot` 会一直不返回（实测卡死）；
 *   `Page.startScreencast` 走另一条取帧路径，稳定。
 *
 * 用法：
 *   1. 先启动应用并开启调试端口：
 *        npx electron . --remote-debugging-port=9225
 *   2. 从日志拿到检测面板端口（`环境检测面板服务已启动 {"port":xxxxx}`）
 *   3. 运行：
 *        node scripts/capture-screenshots.js --debug 9225 --panel xxxxx
 *      可选 --out assets/screenshots（默认）
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const argv = process.argv.slice(2);
const argOf = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const DEBUG_PORT = argOf('debug', '9225');
const PANEL_PORT = argOf('panel', process.env.PANEL_PORT || '');
const ENV_NAME = argOf('env', '示例环境 A');
const OUT = path.resolve(argOf('out', path.join(__dirname, '..', 'assets', 'screenshots')));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 脱敏脚本：先按标签整行遮（机器码 / GPU / 含 IP 的值），再用正则兜底
// 打码：安装成一个可重复调用的函数，并用定时器持续打码——
// 页面异步重绘（checkAllEnvProxies / toast / 列表刷新）会把一次性的替换覆盖掉，
// 只打一次必然漏（实测机器码被打回原形）。
const MASK_INSTALL_JS = `(function(){
  if (window.__maskSensitive) { window.__maskSensitive(); return 'exists'; }
  window.__maskSensitive = function(){
    var IPMASK='***.***.***.***';
    document.querySelectorAll('.label,.fp-label,.k').forEach(function(el){
      var t=(el.textContent||'').trim();
      var p=el.parentElement; if(!p) return;
      var v=p.querySelector('.value,.fp-value,.v');
      if(!v) return;
      if(t==='机器码') v.textContent='******（已脱敏）';
      if(t==='GPU') v.textContent='******（型号已隐藏）';
      if(/IP$/.test(t) && /\\d{1,3}(\\.\\d{1,3}){3}/.test(v.textContent)) v.textContent=IPMASK;
    });
    var ipRe=/\\b\\d{1,3}(?:\\.\\d{1,3}){3}(?::\\d{2,5})?\\b/g;
    var uuidRe=/\\b[0-9A-Fa-f]{4,}(?:-[0-9A-Fa-f]{2,}){2,}\\b/g;
    var hexRe=/\\b[a-f0-9]{8,}\\b/gi;
    var w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    var nodes=[],n; while((n=w.nextNode())) nodes.push(n);
    nodes.forEach(function(node){
      var s=node.nodeValue||'';
      var m=s.replace(ipRe,IPMASK).replace(uuidRe,'******（已脱敏）').replace(hexRe,'********');
      if(m!==s) node.nodeValue=m;
    });
  };
  window.__maskSensitive();
  setInterval(window.__maskSensitive, 300);
  return 'installed';
})()`;

function getTargets(port) {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:' + port + '/json/list', (r) => {
      let b = '';
      r.on('data', c => b += c);
      r.on('end', () => resolve(JSON.parse(b)));
    }).on('error', reject);
  });
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const list = await getTargets(DEBUG_PORT);
  const target = list.find(x => x.type === 'page' && /index\.html/.test(x.url));
  if (!target) throw new Error('找不到控制台页面（先启动应用并确认 --remote-debugging-port）');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => ws.on('open', r));

  let seq = 0;
  let frames = [];
  const pending = new Map();
  const sendRaw = (method, params) => { try { ws.send(JSON.stringify({ id: ++seq, method, params: params || {} })); } catch (e) {} };

  ws.on('message', (m) => {
    const j = JSON.parse(m);
    if (j.id && pending.has(j.id)) { pending.get(j.id)(j); pending.delete(j.id); return; }
    if (j.method === 'Page.screencastFrame') {
      frames.push(j.params.data);
      sendRaw('Page.screencastFrameAck', { sessionId: j.params.sessionId });
    }
  });

  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (j) => j.error ? reject(new Error(method + ': ' + JSON.stringify(j.error))) : resolve(j.result));
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  const evalJs = (expr) => send('Runtime.evaluate', { expression: expr, returnByValue: true });

  const shot = async (name) => {
    await evalJs(MASK_INSTALL_JS);          // 安装并执行持续打码
    await sleep(700);
    await send('Page.bringToFront');
    for (let attempt = 0; attempt < 2; attempt++) {
      frames = [];
      await send('Page.startScreencast', { format: 'png', maxWidth: 1936, maxHeight: 1048, everyNthFrame: 1 });
      await sleep(1800);
      await send('Page.stopScreencast');
      if (frames.length) break;
      await sleep(600);
    }
    if (!frames.length) throw new Error('未收到帧：' + name);
    const buf = Buffer.from(frames[frames.length - 1], 'base64');
    fs.writeFileSync(path.join(OUT, name), buf);
    console.log('saved', name, (buf.length / 1024).toFixed(0) + 'KB', 'frames=' + frames.length);
  };

  await send('Page.enable');
  await send('Page.bringToFront');
  await sleep(600);

  await shot('01-profiles.png');

  await evalJs("document.querySelector('.profile-card').click(); 'ok'");
  await sleep(800);
  await shot('02-detail.png');

  await evalJs("var b=document.querySelector('#btn-back'); if(b) b.click(); 'ok'");
  await sleep(500);
  await evalJs("var b=document.querySelector('#btn-new-profile'); if(b) b.click(); 'ok'");
  await sleep(1500);
  await shot('03-new-wizard.png');

  await evalJs("var b=document.querySelector('#btn-new-cancel'); if(b) b.click(); 'ok'");
  await sleep(400);
  await evalJs("var b=document.querySelector('#btn-settings'); if(b) b.click(); 'ok'");
  await sleep(900);
  await evalJs("var t=document.querySelectorAll('.settings-tab'); if(t[1]) t[1].click(); 'ok'");
  await sleep(2200);
  await shot('04-proxy-pool.png');

  if (PANEL_PORT) {
    await evalJs("location.href='http://127.0.0.1:" + PANEL_PORT + "/panel?env=' + encodeURIComponent(" + JSON.stringify(ENV_NAME) + ") + '&kind=none'; 'ok'");
    await sleep(9000);
    await shot('05-detection.png');
  } else {
    console.log('跳过检测页截图（未提供 --panel 端口）');
  }

  ws.close();
  console.log('DONE ->', OUT);
  process.exit(0);
})().catch((e) => { console.error('FAIL ' + e.message); process.exit(1); });
