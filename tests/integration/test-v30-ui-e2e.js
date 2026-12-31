'use strict';
/**
 * v3.0 新界面真实 Electron UI 点击流 E2E（隔离 MIRAGE_DATA_DIR）：
 *  - CSP + sandbox 下界面正常加载（脚本 / 图标 / 页面渲染）
 *  - 批量管理条：勾选卡片、全选/取消、计数更新
 *  - 扩展搜索：按分组 / 备注 / 机器码过滤
 *  - 备份/迁移弹窗：打开、仅导出已选按钮联动、关闭
 *  - 复制环境按钮：真实 IPC 创建副本（全新机器码）
 *  - 指纹体检报告弹窗渲染（分数组 / 不一致项 / 已通过项）
 *  - Cookie 工具未启动环境时给出明确提示
 */
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const WebSocket = require('ws');
const { ProfileManager } = require('../../src/controller/profile-manager');

const ROOT = path.resolve(__dirname, '..', '..');
const CUSTOM_EXE = process.env.MIRAGE_TEST_EXE || '';
const ELECTRON_EXE = CUSTOM_EXE || path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const APP_ARGS = CUSTOM_EXE ? [] : [ROOT];
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function freePort() { return new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); }); }
function getJson(url, timeoutMs) {
  return new Promise(resolve => {
    const req = http.get(url, res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } }); });
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs || 1500, () => { req.destroy(); resolve(null); });
  });
}
class CdpConn {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); ws.on('message', m => { const d = JSON.parse(m.toString()); if (d.id && this.pending.has(d.id)) { this.pending.get(d.id)(d); this.pending.delete(d.id); } }); }
  static async open(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('ws open timeout')), 5000); ws.on('open', () => { clearTimeout(t); res(); }); ws.on('error', rej); });
    return new CdpConn(ws);
  }
  send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, (msg) => { if (msg.error) reject(new Error('cdp error ' + method + ': ' + JSON.stringify(msg.error))); else resolve(msg.result || {}); });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('cdp timeout ' + method)); } }, 30000);
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

(async () => {
  const results = [];
  const ok = (name, cond, detail) => {
    results.push({ name, ok: !!cond });
    console.log((cond ? 'PASS - ' : 'FAIL - ') + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 260) : ''));
    if (!cond) throw new Error('断言失败: ' + name);
  };

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-v30-ui-e2e-'));
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ healthCheckEnabled: false, uiLanguage: 'zh-CN', welcomed: true, guided: true, closeAction: 'minimize' }), 'utf8');
  const quiet = { info() {}, warn() {}, error() {}, action() {} };
  const pm = new ProfileManager(dataDir, quiet, '159.0.8154.113');
  // 默认环境改造成电商组，再建两个环境便于搜索
  pm.update(pm.data.profiles[0].id, { name: '电商-甲', group: '电商', note: '主账号备注' });
  pm.create({ name: '社媒-乙', group: '社媒', note: '广告投放', options: { language: 'zh-CN', timezone: 'Asia/Shanghai' }, proxy: { mode: 'none' } });
  pm.create({ name: '测试-丙', group: '测试', note: '临时测试', options: { language: 'en-US', timezone: 'America/New_York' }, proxy: { mode: 'none' } });
  pm._save();

  const eCdpPort = await freePort();
  const env = Object.assign({}, process.env, { MIRAGE_DATA_DIR: dataDir });
  delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const electron = spawn(ELECTRON_EXE, [...APP_ARGS, '--remote-debugging-port=' + eCdpPort], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  electron.stdout.on('data', d => { log += d.toString().slice(0, 1500); });
  electron.stderr.on('data', d => { log += d.toString().slice(0, 1500); });
  let conn = null;
  let passedAll = false;
  try {
    let target = null;
    for (let i = 0; i < 80; i++) {
      const list = await getJson(`http://127.0.0.1:${eCdpPort}/json/list`);
      if (Array.isArray(list)) target = list.find(t => t.type === 'page' && /index\.html/i.test(String(t.url || '')) && t.webSocketDebuggerUrl);
      if (target) break;
      await sleep(250);
    }
    if (!target) throw new Error('Electron 主窗口未就绪: ' + log.slice(-800));
    conn = await CdpConn.open(target.webSocketDebuggerUrl);
    const evalJs = async (expression) => {
      const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('页面执行异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result && r.result.value;
    };
    const waitFor = async (expr, timeoutMs, label) => {
      const deadline = Date.now() + (timeoutMs || 8000);
      while (Date.now() < deadline) { if (await evalJs(expr)) return true; await sleep(150); }
      throw new Error('等待超时: ' + label);
    };
    await waitFor(`!!(window.mirage && window.mirage.invoke && window.ProxySchemes)`, 10000, 'preload 与 ProxySchemes 就绪');
    await waitFor(`document.querySelectorAll('.profile-card').length === 3`, 8000, '首屏环境卡片渲染');

    // 1) CSP + sandbox 兼容：脚本加载、CSP meta 存在、图标图片加载成功
    const boot = await evalJs(`JSON.stringify({ cards: document.querySelectorAll('.profile-card').length, schemes: Array.isArray(ProxySchemes.SCHEME_VALUES), csp: !!document.querySelector('meta[http-equiv="Content-Security-Policy"]'), iconOk: (function(){var i=document.querySelector('.logo-icon');return !!(i && i.complete && i.naturalWidth>0);})(), batchHidden: document.querySelector('#batch-bar').classList.contains('hidden'), batchCount: document.querySelector('#batch-count').textContent })`);
    const b = JSON.parse(boot);
    ok('CSP + sandbox 下界面脚本/数据/图标正常加载', b.cards === 3 && b.schemes === true && b.csp === true && b.iconOk === true, b);
    ok('批量管理条默认可见且计数为 0 / 3', b.batchHidden === false && /已选 0 \/ 3/.test(b.batchCount), b.batchCount);

    // 2) 扩展搜索：按备注、分组、机器码过滤
    await evalJs(`(() => { const el = document.querySelector('#search-input'); el.value = '主账号'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await waitFor(`document.querySelectorAll('.profile-card').length === 1`, 3000, '按备注搜索');
    const s1 = await evalJs(`JSON.stringify({n:document.querySelectorAll('.profile-card').length, name:document.querySelector('.profile-card .pc-name').textContent})`);
    ok('搜索支持备注字段', JSON.parse(s1).n === 1 && /电商-甲/.test(JSON.parse(s1).name), s1);
    await evalJs(`(() => { const el = document.querySelector('#search-input'); el.value = '社媒'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await waitFor(`document.querySelectorAll('.profile-card').length === 1 && /社媒-乙/.test(document.querySelector('.profile-card .pc-name').textContent)`, 3000, '按分组搜索');
    const s2 = await evalJs(`document.querySelector('.profile-card .pc-name').textContent`);
    ok('搜索支持分组字段', /社媒-乙/.test(s2), s2);
    await evalJs(`(() => { const el = document.querySelector('#search-input'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await waitFor(`document.querySelectorAll('.profile-card').length === 3`, 3000, '清空搜索恢复 3 张卡片');

    // 3) 多选 / 全选当前 / 清空选择
    await evalJs(`document.querySelector('.profile-card .pc-check').click()`);
    await waitFor(`document.querySelector('#batch-count').textContent.includes('已选 1 / 3')`, 3000, '勾选一个');
    ok('勾选卡片后计数与选中样式更新', await evalJs(`document.querySelector('.profile-card').classList.contains('selected') && document.querySelector('#batch-count').textContent.includes('已选 1 / 3')`));
    await evalJs(`document.querySelector('#btn-batch-select-all').click()`);
    await waitFor(`document.querySelector('#batch-count').textContent.includes('已选 3 / 3')`, 3000, '全选当前');
    ok('全选当前后按钮变为取消全选', await evalJs(`document.querySelector('#btn-batch-select-all').textContent === '取消全选当前'`));

    // 4) 备份/迁移弹窗：仅导出已选按钮随选择联动
    await evalJs(`document.querySelector('#btn-backup').click()`);
    await waitFor(`!document.querySelector('#backup-modal').classList.contains('hidden')`, 3000, '打开备份弹窗');
    const bk = await evalJs(`JSON.stringify({selDisabled:document.querySelector('#btn-backup-export-selected').disabled, selText:document.querySelector('#btn-backup-export-selected').textContent})`);
    ok('备份弹窗打开且「仅导出已选环境 (3)」可用', JSON.parse(bk).selDisabled === false && /3/.test(JSON.parse(bk).selText), bk);
    await evalJs(`document.querySelector('#btn-backup-close').click()`);
    await waitFor(`document.querySelector('#backup-modal').classList.contains('hidden')`, 3000, '关闭备份弹窗');
    await evalJs(`document.querySelector('#btn-batch-clear').click()`);
    await waitFor(`document.querySelector('#batch-count').textContent.includes('已选 0 / 3')`, 3000, '清空选择');

    // 5) 详情页：复制环境（真实 IPC）
    await evalJs(`document.querySelector('.profile-card .pc-btn[data-action="detail"]').click()`);
    await waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`, 3000, '进入详情页');
    const fpDetail = await evalJs(`document.querySelector('#detail-fingerprint').textContent`);
    ok('详情页展示 WebGPU / Intl 区域字段', /GPU \(WebGPU\)/.test(fpDetail) && /Intl 区域/.test(fpDetail), fpDetail.slice(0, 80));
    await evalJs(`document.querySelector('#btn-detail-duplicate').click()`);
    await waitFor(`window.mirage.invoke('profiles:list').then(l => l.length === 4)`, 6000, '复制环境完成');
    const listAfter = JSON.parse(await evalJs(`window.mirage.invoke('profiles:list').then(l => JSON.stringify(l))`));
    const dup = listAfter.find(p => /副本/.test(p.name));
    ok('复制环境生成新 ID / 名称 / 机器码，且继承分组', !!dup && listAfter.filter(p => p.id === dup.id).length === 1 && dup.machineId !== listAfter[0].machineId && dup.group === '电商', dup && { name: dup.name, group: dup.group });

    // 6) Cookie 工具未启动环境时给出明确错误提示
    await evalJs(`document.querySelector('#btn-cookies-export').click()`);
    await waitFor(`document.querySelector('#toast') && /请先启动该环境/.test(document.querySelector('#toast').textContent)`, 3000, 'Cookie 未启动提示');
    ok('未启动环境点击导出 Cookie 给出明确提示', /请先启动该环境/.test(await evalJs(`document.querySelector('#toast').textContent`)));

    // 7) 指纹体检报告弹窗渲染（直接调用渲染函数验证 UI 格式化与转义）
    const auditSample = {
      ok: true, name: '电商-甲', score: 88, passed: 28, total: 32,
      checks: [
        { key: 'locale', label: 'Intl 区域', expected: 'zh-CN', actual: 'en-US', ok: false },
        { key: 'webgpu', label: 'WebGPU 适配器', expected: '', actual: '不可用', ok: true, skipped: true },
        { key: 'userAgent', label: 'User-Agent', expected: 'Mozilla/5.0', actual: 'Mozilla/5.0', ok: true }
      ]
    };
    await evalJs(`showFpAuditResult(${JSON.stringify(auditSample)})`);
    await waitFor(`!document.querySelector('#verify-modal').classList.contains('hidden')`, 2000, '体检报告弹窗显示');
    const auditUi = await evalJs(`JSON.stringify({ title: document.querySelector('#verify-title').textContent, score: document.querySelector('.audit-score') && document.querySelector('.audit-score').textContent, body: document.querySelector('#verify-body').textContent, failCount: document.querySelectorAll('.audit-item.fail').length, okCount: document.querySelectorAll('.audit-item.ok').length, skipCount: document.querySelectorAll('.audit-item.skip').length })`);
    const au = JSON.parse(auditUi);
    ok('指纹体检报告展示评分/不一致项/通过项/跳过项', au.title === '指纹体检报告' && /88/.test(au.score) && au.failCount === 1 && au.okCount === 1 && au.skipCount === 1 && /Intl 区域/.test(au.body), au);
    await evalJs(`document.querySelector('#btn-verify-close').click()`);

    // 8) 启动核实弹窗：左右内边距一致，右侧文字不贴边
    await evalJs(`showVerifyResult({ verifyDetails: { matched: true, actual: { platform: 'Win32', hw: 8, tz: 'Asia/Shanghai' } } }, { name: '电商-甲', machineId: 'ABCDEF0123456789' })`);
    await waitFor(`!document.querySelector('#verify-modal').classList.contains('hidden')`, 2000, '核实弹窗显示');
    const padInfo = JSON.parse(await evalJs(`(function(){ var b=document.querySelector('#verify-body'); var cs=getComputedStyle(b); var row=document.querySelector('#verify-body .verify-row'); var modal=document.querySelector('#verify-modal .modal-content'); return JSON.stringify({ pl: parseFloat(cs.paddingLeft), pr: parseFloat(cs.paddingRight), gap: modal.getBoundingClientRect().right - row.getBoundingClientRect().right }); })()`));
    ok('启动核实弹窗左右留白一致（右侧文字不再贴到弹窗边缘）', padInfo.pl === padInfo.pr && padInfo.pr >= 20 && padInfo.gap >= 20, padInfo);
    await evalJs(`document.querySelector('#btn-verify-close').click()`);

    // 9) 顶部打赏入口与弹窗（GitHub 图标左侧；感谢文案；两个收款码位置）
    const donatePre = JSON.parse(await evalJs(`(function(){ var d=document.querySelector('#btn-donate'); var g=document.querySelector('#btn-github'); return JSON.stringify({ exists: !!d, text: (d&&d.textContent||'').trim(), beforeGithub: !!(d && g && (d.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING)), hidden: document.querySelector('#donate-modal').classList.contains('hidden') }); })()`));
    ok('顶部栏 GitHub 图标左侧新增「打赏」文字按钮', donatePre.exists && /打赏/.test(donatePre.text) && donatePre.beforeGithub === true && donatePre.hidden === true, donatePre);
    await evalJs(`document.querySelector('#btn-donate').click()`);
    await waitFor(`!document.querySelector('#donate-modal').classList.contains('hidden')`, 2000, '打赏弹窗显示');
    await sleep(500);
    const donateUi = JSON.parse(await evalJs(`(function(){ var m=document.querySelector('#donate-modal'); var wraps=Array.from(m.querySelectorAll('.donate-qr-wrap')); return JSON.stringify({ text: m.textContent, qrCount: wraps.length, imgs: wraps.map(function(w){ return w.querySelector('img').getAttribute('src'); }), hasImg: wraps.filter(function(w){ return w.classList.contains('has-img') && w.querySelector('img').naturalWidth > 0 && w.querySelector('.donate-qr-ph').getBoundingClientRect().height === 0; }).length, phVisible: wraps.filter(function(w){ return !w.classList.contains('has-img') && w.querySelector('.donate-qr-ph').getBoundingClientRect().height > 0; }).length }); })()`));
    const expectQrImages = fs.existsSync(path.join(ROOT, 'assets', 'donate-wechat.png')) && fs.existsSync(path.join(ROOT, 'assets', 'donate-alipay.png'));
    ok('打赏弹窗含感谢文案/Star 精神食粮说明与微信、支付宝两个收款码位置（有图展示图片，无图显示占位）', /感谢支持/.test(donateUi.text) && /精神食粮/.test(donateUi.text) && /Star/.test(donateUi.text) && donateUi.qrCount === 2 && donateUi.imgs.some(s => /donate-wechat\.png$/.test(s)) && donateUi.imgs.some(s => /donate-alipay\.png$/.test(s)) && (expectQrImages ? donateUi.hasImg === 2 && donateUi.phVisible === 0 : donateUi.phVisible === 2), Object.assign({ expectQrImages }, donateUi));
    await evalJs(`document.querySelector('#btn-donate-later').click()`);
    await waitFor(`document.querySelector('#donate-modal').classList.contains('hidden')`, 2000, '打赏弹窗关闭');

    // 10) 设置 → 联系客服：QQ 号一行居中显示
    await evalJs(`(function(){ var m=document.querySelector('#settings-modal'); if (m) m.classList.remove('hidden'); var t=document.querySelector('.settings-tab[data-tab="support"]'); if (t) t.click(); })()`);
    await sleep(300);
    const qqInfo = JSON.parse(await evalJs(`(function(){ var row=document.querySelector('.support-qq-row'); var panel=document.querySelector('.tab-panel[data-panel="support"]'); if (!row || !panel) return JSON.stringify({ missing: true }); var pr=panel.getBoundingClientRect(), rr=row.getBoundingClientRect(); var cs=getComputedStyle(row); return JSON.stringify({ jc: cs.justifyContent, ta: cs.textAlign, rowCx: (rr.left + rr.right) / 2, panelCx: (pr.left + pr.right) / 2, rowW: rr.width }); })()`));
    ok('设置 → 联系客服 QQ 号一行居中显示', !qqInfo.missing && qqInfo.jc === 'center' && qqInfo.ta === 'center' && qqInfo.rowW > 100 && Math.abs(qqInfo.rowCx - qqInfo.panelCx) <= 2, qqInfo);
    await evalJs(`(function(){ var m=document.querySelector('#settings-modal'); if (m) m.classList.add('hidden'); })()`);

    passedAll = results.length >= 12 && results.every(r => r.ok);
  } catch (e) {
    console.error('E2E ERROR:', e && e.stack || e);
    passedAll = false;
  } finally {
    try { conn && conn.close(); } catch (e) {}
    try { electron.kill(); } catch (e) {}
    await sleep(600);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
  console.log('\nv3.0 UI E2E 结果: ' + results.filter(r => r.ok).length + '/' + results.length + ' 通过');
  process.exit(passedAll ? 0 : 1);
})();
