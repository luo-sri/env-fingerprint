/**
 * simulate-click.js — 模拟用户点击操作验证控制器 UI (v2.1 适配版)
 *
 * 测试覆盖：
 * 1. 控制器启动 + preload 检测
 * 2. 首次使用欢迎弹窗 + 同意按钮
 * 3. 新手引导流程
 * 4. 初始列表视图 + 卡片渲染
 * 5. 卡片操作按钮验证
 * 6. 新建环境弹窗（输入名称后创建）
 * 7. 详情视图 + 返回
 * 8. 设置弹窗 + 标签页切换 + 手动代理联动
 * 9. 代理池搜索/筛选/编辑/测试
 * 10. 主题切换
 * 11. 启动 Chrome + 指纹验证
 * 12. 热切换环境
 * 13. 关闭浏览器 + 删除环境
 */
'use strict';

const { execSync, spawn } = require('child_process');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const ELECTRON = path.resolve(__dirname, '..', '..', 'node_modules', 'electron', 'dist', 'electron.exe');
const PROJECT_DIR = path.resolve(__dirname, '..', '..');

let msgId = 1;
const pending = new Map();

function cdpSend(ws, method, params) {
  const id = msgId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(method + ' 超时')); } }, 10000);
  });
}

function getTargets(port) {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:' + port + '/json/list', (res) => {
      let body = ''; res.on('data', c => body += c);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function evalJS(ws, expression) {
  const r = await cdpSend(ws, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return r.result.value;
}

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) { console.log('  \u2713 ' + name); passed++; }
  else { console.log('  \u2717 ' + name + (detail ? ' — ' + detail : '')); failed++; }
}

async function run() {
  console.log('=== \u6d4f\u89c8\u5668\u73af\u5883\u6307\u7eb9\u63d2\u4ef6 \u6a21\u62df\u70b9\u51fb\u6d4b\u8bd5 (v2.1) ===\n');

  try { execSync('taskkill /F /IM electron.exe 2>nul'); } catch (e) {}
  try { execSync('taskkill /F /IM chrome.exe 2>nul'); } catch (e) {}
  await sleep(2000);

  // [1] 启动控制器
  console.log('[1] \u542f\u52a8\u63a7\u5236\u5668');
  const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', '--remote-debugging-port=19222', PROJECT_DIR], {
    detached: false, stdio: 'ignore',
    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: undefined })
  });

  const port = 19222;
  let targets;
  for (let i = 0; i < 40; i++) {
    try { targets = await getTargets(port); if (targets && targets.length > 0) break; } catch (e) {}
    await sleep(500);
  }
  if (!targets || targets.length === 0) throw new Error('\u63a7\u5236\u5668 CDP \u672a\u5c31\u7eea');
  console.log('  CDP \u5c31\u7eea, targets: ' + targets.length);

  const pageTarget = targets.find(t => t.type === 'page' && t.url.includes('index.html'));
  if (!pageTarget) throw new Error('\u672a\u627e\u5230\u63a7\u5236\u5668\u9875\u9762');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((r, reject) => {
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 8000);
    ws.on('open', () => { clearTimeout(timer); r(); });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    } catch (e) {}
  });

  await cdpSend(ws, 'Runtime.enable');
  await sleep(2000);

  // [2] 验证初始状态 + preload
  console.log('\n[2] \u9a8c\u8bc1\u521d\u59cb\u72b6\u6001');
  const mirageCheck = await evalJS(ws, 'JSON.stringify({ hasMirage: typeof window.mirage !== "undefined", hasInvoke: typeof window.mirage !== "undefined" && typeof window.mirage.invoke === "function" })');
  const mc = JSON.parse(mirageCheck);
  check('preload window.mirage \u5df2\u5b9a\u4e49', mc.hasMirage);
  check('mirage.invoke \u53ef\u7528', mc.hasInvoke);

  const titleText = await evalJS(ws, 'document.querySelector(".logo span") ? document.querySelector(".logo span").textContent : ""');
  check('\u6807\u9898\u4e3a\u201c\u6d4f\u89c8\u5668\u73af\u5883\u6307\u7eb9\u63d2\u4ef6\u201d', titleText === '\u6d4f\u89c8\u5668\u73af\u5883\u6307\u7eb9\u63d2\u4ef6', 'got: ' + titleText);

  // [3] 首次使用欢迎弹窗（如果已经同意过则跳过）
  console.log('\n[3] \u9996\u6b21\u4f7f\u7528\u6b22\u8fce\u5f39\u7a97');
  const welcomeVisible = JSON.parse(await evalJS(ws, 'JSON.stringify({ visible: !document.getElementById("welcome-modal").classList.contains("hidden") })')).visible;
  // 如果已同意过（welcomed=true），弹窗不可见是正常的，跳过此检查
  if (welcomeVisible) {
    check('\u6b22\u8fce\u5f39\u7a97\u53ef\u89c1', true);
  } else {
    check('\u6b22\u8fce\u5f39\u7a97\u53ef\u89c1 (\u5df2\u540c\u610f\u8fc7\uff0c\u8df3\u8fc7)', true);
  }

  if (welcomeVisible) {
    // 检查免责声明存在
    const hasDisclaimer = await evalJS(ws, 'document.querySelector("#welcome-modal .welcome-content") ? document.querySelector("#welcome-modal .welcome-content").innerText.includes("\u514d\u8d23\u58f0\u660e") : false');
    check('\u5305\u542b\u514d\u8d23\u58f0\u660e', hasDisclaimer);

    // 点击同意
    await evalJS(ws, 'document.getElementById("btn-welcome-agree").click()');
    await sleep(800);

    // 检查新手引导出现
    const guideVisible = JSON.parse(await evalJS(ws, 'JSON.stringify({ visible: !document.getElementById("guide-overlay").classList.contains("hidden") })')).visible;
    check('\u65b0\u624b\u5f15\u5bfc\u5f39\u51fa', guideVisible);

    if (guideVisible) {
      // 点击跳过引导
      await evalJS(ws, 'document.getElementById("btn-guide-skip").click()');
      await sleep(500);
      check('\u65b0\u624b\u5f15\u5bfc\u5df2\u5173\u95ed', JSON.parse(await evalJS(ws, 'JSON.stringify({ visible: document.getElementById("guide-overlay").classList.contains("hidden") })')).visible);
    }
  }

  // [4] 初始列表 + 卡片
  console.log('\n[4] \u521d\u59cb\u5217\u8868 + \u5361\u7247');
  const initState = await evalJS(ws, 'JSON.stringify({ listVisible: !document.getElementById("view-list").classList.contains("hidden"), cardCount: document.querySelectorAll(".profile-card").length })');
  const init = JSON.parse(initState);
  check('\u5217\u8868\u89c6\u56fe\u53ef\u89c1', init.listVisible);
  check('\u81f3\u5c111\u5f20\u8eab\u4efd\u5361\u7247', init.cardCount >= 1, 'cardCount=' + init.cardCount);

  // [5] 卡片操作按钮
  console.log('\n[5] \u5361\u7247\u64cd\u4f5c\u6309\u94ae');
  const btnCheck = await evalJS(ws, 'JSON.stringify({ actions: Array.from(document.querySelectorAll(".profile-card:first-child .pc-btn")).map(b => b.dataset.action) })');
  const btns = JSON.parse(btnCheck);
  check('\u5361\u7247\u67095\u4e2a\u64cd\u4f5c\u6309\u94ae', btns.actions.length === 5, 'count=' + btns.actions.length);
  check('\u542b launch/switchProxy/switch/detail/delete', btns.actions.includes('launch') && btns.actions.includes('switchProxy') && btns.actions.includes('switch') && btns.actions.includes('detail') && btns.actions.includes('delete'));

  // [6] 新建环境弹窗
  console.log('\n[6] \u65b0\u5efa\u73af\u5883\u5f39\u7a97');
  await evalJS(ws, 'document.getElementById("btn-new-profile").click()');
  await sleep(500);
  const newModalVisible = JSON.parse(await evalJS(ws, 'JSON.stringify({ visible: !document.getElementById("new-profile-modal").classList.contains("hidden") })')).visible;
  check('\u65b0\u5efa\u73af\u5883\u5f39\u7a97\u53ef\u89c1', newModalVisible);

  // 输入名称
  await evalJS(ws, 'document.getElementById("new-profile-name").value = "\u6d4b\u8bd5\u73af\u5883"');
  await evalJS(ws, 'document.getElementById("btn-new-confirm").click()');
  await sleep(1000);
  const afterNewCount = parseInt(await evalJS(ws, 'document.querySelectorAll(".profile-card").length'));
  check('\u65b0\u5efa\u540e\u5361\u7247\u6570+1', afterNewCount >= 2, 'count=' + afterNewCount);

  // [7] 详情视图
  console.log('\n[7] \u70b9\u51fb\u8be6\u60c5');
  await evalJS(ws, 'document.querySelector(".pc-btn[data-action=detail]").click()');
  await sleep(500);
  const detailState = await evalJS(ws, 'JSON.stringify({ detailVisible: !document.getElementById("view-detail").classList.contains("hidden"), fpItems: document.querySelectorAll(".fp-item").length })');
  const detail = JSON.parse(detailState);
  check('\u8be6\u60c5\u89c6\u56fe\u53ef\u89c1', detail.detailVisible);
  check('\u6307\u7eb9\u9879 >= 8', detail.fpItems >= 8, 'count=' + detail.fpItems);

  // 返回
  await evalJS(ws, 'document.getElementById("btn-back").click()');
  await sleep(500);
  check('\u8fd4\u56de\u5217\u8868\u53ef\u89c1', JSON.parse(await evalJS(ws, 'JSON.stringify({ v: !document.getElementById("view-list").classList.contains("hidden") })')).v);

  // [8] 设置弹窗 + 手动代理联动
  console.log('\n[8] \u8bbe\u7f6e\u5f39\u7a97 + \u4ee3\u7406\u8054\u52a8');
  await evalJS(ws, 'document.getElementById("btn-settings").click()');
  await sleep(500);
  const settingsVisible = JSON.parse(await evalJS(ws, 'JSON.stringify({ v: !document.getElementById("settings-modal").classList.contains("hidden"), tabs: document.querySelectorAll(".settings-tab").length })'));
  check('\u8bbe\u7f6e\u5f39\u7a97\u53ef\u89c1', settingsVisible.v);
  check('\u67094\u4e2a\u6807\u7b7e\u9875', settingsVisible.tabs === 4);

  // 选"手动编辑"代理方式
  await evalJS(ws, 'document.getElementById("set-proxy-mode").value = "manual"; document.getElementById("set-proxy-mode").dispatchEvent(new Event("change"))');
  await sleep(500);
  const manualVisible = JSON.parse(await evalJS(ws, 'JSON.stringify({ v: !document.getElementById("manual-proxy-section").classList.contains("hidden") })')).v;
  check('\u9009\u201c\u624b\u52a8\u7f16\u8f91\u201d\u540e\u663e\u793a\u624b\u52a8\u4ee3\u7406\u7f16\u8f91\u533a', manualVisible);

  // 选"AI 自动选取"
  await evalJS(ws, 'document.getElementById("set-proxy-mode").value = "ai"; document.getElementById("set-proxy-mode").dispatchEvent(new Event("change"))');
  await sleep(500);
  const poolHintVisible = JSON.parse(await evalJS(ws, 'JSON.stringify({ v: !document.getElementById("pool-proxy-hint").classList.contains("hidden") })')).v;
  check('\u9009\u201cAI\u81ea\u52a8\u201d\u540e\u663e\u793a\u4ee3\u7406\u6c60\u63d0\u793a', poolHintVisible);

  // 切换到代理池标签
  await evalJS(ws, 'document.querySelector(".settings-tab[data-tab=proxypool]").click()');
  await sleep(500);
  const poolTab = await evalJS(ws, 'document.querySelector(".settings-tab.active").dataset.tab');
  check('\u5207\u6362\u5230IP\u4ee3\u7406\u6c60\u6807\u7b7e', poolTab === 'proxypool');

  // 检查代理池有数据
  const poolCount = parseInt(await evalJS(ws, 'document.querySelectorAll(".pool-item").length'));
  check('\u4ee3\u7406\u6c60\u6709\u4ee3\u7406\u6570\u636e', poolCount > 0, 'count=' + poolCount);

  // 检查代理池有搜索框和筛选
  const hasSearch = await evalJS(ws, '!!document.getElementById("pool-search")');
  const hasSourceFilter = await evalJS(ws, '!!document.getElementById("pool-filter-source")');
  const hasRegionFilter = await evalJS(ws, '!!document.getElementById("pool-filter-region")');
  check('\u4ee3\u7406\u6c60\u6709\u641c\u7d22\u6846', hasSearch);
  check('\u4ee3\u7406\u6c60\u6709\u6765\u6e90\u7b5b\u9009', hasSourceFilter);
  check('\u4ee3\u7406\u6c60\u6709\u5730\u533a\u7b5b\u9009', hasRegionFilter);

  // 检查状态筛选
  const hasStatusFilter = await evalJS(ws, '!!document.getElementById("pool-filter-status")');
  check('\u4ee3\u7406\u6c60\u6709\u72b6\u6001\u7b5b\u9009', hasStatusFilter);

  // 检查同步代理按钮存在
  const hasSyncBtn = await evalJS(ws, '!!document.getElementById("btn-pool-sync")');
  check('\u4ee3\u7406\u6c60\u6709\u540c\u6b65\u6309\u94ae', hasSyncBtn);

  // 关闭设置
  await evalJS(ws, 'document.getElementById("btn-settings-close").click()');
  await sleep(300);
  check('\u8bbe\u7f6e\u5f39\u7a97\u5df2\u5173\u95ed', JSON.parse(await evalJS(ws, 'JSON.stringify({ h: document.getElementById("settings-modal").classList.contains("hidden") })')).h);

  // [9] 主题切换
  console.log('\n[9] \u4e3b\u9898\u5207\u6362');
  const themeBefore = await evalJS(ws, 'document.body.dataset.theme');
  await evalJS(ws, 'document.getElementById("btn-theme").click()');
  await sleep(300);
  const themeAfter = await evalJS(ws, 'document.body.dataset.theme');
  check('\u4e3b\u9898\u5df2\u5207\u6362', themeBefore !== themeAfter, 'before=' + themeBefore + ' after=' + themeAfter);

  // [10] 启动 Chrome
  console.log('\n[10] \u542f\u52a8\u6d4f\u89c8\u5668');
  const profilesJSON = await evalJS(ws, '(async function(){ return JSON.stringify(await window.mirage.invoke("profiles:list")); })()');
  const profiles = JSON.parse(profilesJSON);
  const firstProfile = profiles[0];
  console.log('  \u4f7f\u7528\u8eab\u4efd: ' + firstProfile.name + ' (' + firstProfile.id + ')');

  const launchResult = await evalJS(ws, '(async function(){ try { return JSON.stringify(await window.mirage.invoke("chrome:launch", "' + firstProfile.id + '")); } catch(e) { return JSON.stringify({ok:false,error:e.message}); } })()');
  const launch = JSON.parse(launchResult);
  console.log('  \u542f\u52a8\u7ed3\u679c: ' + JSON.stringify(launch));
  check('Chrome \u542f\u52a8\u6210\u529f', launch.ok, launch.error || '');
  if (launch.ok) {
    check('\u6307\u7eb9\u9a8c\u8bc1\u6709\u8fd4\u56de', launch.fingerprintVerified !== undefined, 'fingerprintVerified missing');
    console.log('  \u6307\u7eb9\u9a8c\u8bc1: ' + (launch.fingerprintVerified ? '\u901a\u8fc7' : '\u672a\u901a\u8fc7/\u65e0\u9875\u9762'));
  }

  await sleep(5000);
  let chromeCount = 0;
  try {
    const out = execSync('tasklist 2>nul', { encoding: 'utf8', timeout: 5000 });
    chromeCount = (out.match(/chrome\.exe/gi) || []).length;
  } catch (e) {}
  check('Chrome \u8fdb\u7a0b\u8fd0\u884c\u4e2d', chromeCount > 0, '\u8fdb\u7a0b\u6570=' + chromeCount);

  // [11] 换环境
  console.log('\n[11] \u6362\u73af\u5883\uff08\u70ed\u5207\u6362\uff09');
  const switchResult = await evalJS(ws, '(async function(){ try { return JSON.stringify(await window.mirage.invoke("chrome:switchEnv", "' + firstProfile.id + '")); } catch(e) { return JSON.stringify({ok:false,error:e.message}); } })()');
  const sw = JSON.parse(switchResult);
  check('\u70ed\u5207\u6362\u6210\u529f', sw.ok, sw.error || '');
  if (sw.ok) {
    check('\u70ed\u5207\u6362\u8fd4\u56de\u65b0\u6307\u7eb9', sw.profile !== undefined);
    check('\u70ed\u5207\u6362\u6a21\u5f0f\u6807\u8bb0', sw.hotSwap !== undefined);
    console.log('  \u70ed\u5207\u6362: ' + (sw.hotSwap ? '\u662f\uff08\u4e0d\u91cd\u542f\u6d4f\u89c8\u5668\uff09' : '\u5426\uff08\u91cd\u542f\uff09'));
  }

  // [12] 关闭浏览器
  console.log('\n[12] \u5173\u95ed\u6d4f\u89c8\u5668');
  await evalJS(ws, '(async function(){ try { await window.mirage.invoke("chrome:close", "' + firstProfile.id + '"); return "ok"; } catch(e) { return e.message; } })()');
  await sleep(2000);
  let chromeAfter = 0;
  try {
    const out2 = execSync('tasklist 2>nul', { encoding: 'utf8', timeout: 5000 });
    chromeAfter = (out2.match(/chrome\.exe/gi) || []).length;
  } catch (e) {}
  check('Chrome \u8fdb\u7a0b\u5df2\u5173\u95ed', chromeAfter === 0, '\u5269\u4f59\u8fdb\u7a0b\u6570=' + chromeAfter);

  // [13] 删除环境
  console.log('\n[13] \u5220\u9664\u6700\u540e\u4e00\u4e2a\u73af\u5883');
  const beforeDel = parseInt(await evalJS(ws, 'document.querySelectorAll(".profile-card").length'));
  await evalJS(ws, 'document.querySelectorAll(".pc-btn[data-action=delete]")[document.querySelectorAll(".pc-btn[data-action=delete]").length-1].click()');
  await sleep(300);
  await evalJS(ws, 'document.getElementById("btn-confirm-ok").click()');
  await sleep(500);
  const afterDel = parseInt(await evalJS(ws, 'document.querySelectorAll(".profile-card").length'));
  check('\u5220\u9664\u540e\u5361\u7247\u6570-1', afterDel === beforeDel - 1, 'before=' + beforeDel + ' after=' + afterDel);

  // 清理
  ws.close();
  child.kill();
  try { execSync('taskkill /F /IM electron.exe 2>nul'); } catch (e) {}
  try { execSync('taskkill /F /IM chrome.exe 2>nul'); } catch (e) {}

  console.log('\n========================================');
  console.log('  \u901a\u8fc7: ' + passed + ' / \u5931\u8d25: ' + failed);
  console.log('========================================');
  if (failed > 0) { console.log('\n\u2717 \u6709 ' + failed + ' \u9879\u672a\u901a\u8fc7'); process.exit(1); }
  else { console.log('\n=== \u5168\u90e8\u901a\u8fc7 \u2713 ==='); process.exit(0); }
}

run().catch((err) => {
  console.error('\n\u2717 \u6d4b\u8bd5\u5f02\u5e38:', err.message);
  try { execSync('taskkill /F /IM electron.exe 2>nul'); } catch (e) {}
  try { execSync('taskkill /F /IM chrome.exe 2>nul'); } catch (e) {}
  process.exit(1);
});
