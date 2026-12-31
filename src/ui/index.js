/* index.js — 浏览器环境指纹插件 UI 逻辑 v2.1 */
'use strict';

const api = window.mirage;
let profileList = [];
let selectedProfileId = null;
let runningProfiles = new Set();
let currentTheme = 'auto';
let launchBusy = {};
let confirmCallback = null;
let guideStep = 0;
let proxyStatus = {}; // profileId -> { usable, latency, host, region, mode }（环境 IP 检测状态）
let subscribeParsed = null; // 订阅解析结果缓存（供导入使用）
let poolPage = 1; // 代理池分页（v2.4.5：几百条代理一次性渲染会明显掉帧）
const POOL_PAGE_SIZE = 60;
let lastPoolProxies = []; // loadProxyPool 最近一次读到的完整池（供行内索引兜底）
let manualProxyEditState = null; // null=新增；{id, index} = 编辑
let manualProxyModalBound = false;
let poolFilterKey = ''; // 筛选条件指纹，变化时回到第一页
let appSettings = {}; // 设置缓存（避免每次弹窗都走一次 IPC）
let updateInfo = null; // 最近一次检查到的更新信息
let updatePrepared = false; // 更新包是否已下载并准备就绪
let fallbackCtx = null; // 降级确认弹窗上下文 { profileId, result, kind, retry }
let renderScheduled = false;
let closeAskOpen = false;
let activeNodeModalId = null;
let currentUiLanguage = 'zh-CN';
const selectedIds = new Set(); // v3.0 批量操作勾选的环境
let lastFilteredIds = [];      // 当前搜索过滤后的环境 ID（供全选当前/批量导出使用）

function uiLang() {
  const s = (appSettings && (appSettings.uiLanguage || appSettings.defaultLanguage)) || 'zh-CN';
  return s === 'auto' || !s ? 'zh-CN' : s;
}

function applyUiLanguage(lang) {
  currentUiLanguage = lang || 'zh-CN';
  if (window.MirageI18n) window.MirageI18n.setLanguage(currentUiLanguage);
  // 重新渲染动态内容并翻译
  try { if (typeof renderList === 'function') renderList(); } catch (e) {}
  try {
    if (selectedProfileId) {
      const p = profileList.find(x => x.id === selectedProfileId);
      if (p) renderDetail(p);
    }
  } catch (e) {}
  try { if (typeof refreshCoreStatus === 'function') refreshCoreStatus(); } catch (e) {}
}

function trKey(k) {
  return (window.MirageI18n && window.MirageI18n.t) ? window.MirageI18n.t(k) : k;
}

/** 合并同一帧内的多次重绘请求（避免检测状态更新时反复重建整个列表） */
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => { renderScheduled = false; renderList(); });
}

// ---- 版本号与自动更新（v2.5.0）----
async function initVersion() {
  try {
    const v = await api.invoke('app:version');
    appSettings.__version = v.version;
    const badge = $('#btn-version');
    if (badge) {
      badge.textContent = 'v' + v.version;
      badge.title = '当前版本 v' + v.version + '（点击检查更新）';
    }
    const about = $('#about-version');
    if (about) about.textContent = '版本 ' + v.version;
  } catch (e) {}
  // 不阻塞首屏：稍后后台检查 GitHub 最新版本
  setTimeout(() => { checkForUpdate(false); }, 1500);
}

async function checkForUpdate(manual) {
  try {
    const r = await api.invoke('app:checkUpdate');
    updateInfo = r;
    const badge = $('#btn-version');
    if (r && r.ok && r.hasUpdate) {
      if (badge) {
        badge.textContent = 'v' + r.currentVersion + ' → v' + r.latestVersion;
        badge.classList.add('has-update');
        badge.title = '发现新版本 v' + r.latestVersion + '，点击更新';
      }
      if (manual) toast('发现新版本 v' + r.latestVersion + '，点击左上角版本号更新', 'ok');
    } else {
      if (badge) badge.classList.remove('has-update');
      if (manual) toast(r && r.ok ? ('当前已是最新版本 v' + r.currentVersion) : ('检查更新失败：' + ((r && r.error) || '网络不可用')), r && r.ok ? 'ok' : 'err');
    }
    if (manual && !$('#update-modal').classList.contains('hidden')) renderUpdateModal();
  } catch (e) {
    if (manual) toast('检查更新失败：' + e, 'err');
  }
}

function renderUpdateModal() {
  const body = $('#update-body');
  const btnStart = $('#btn-update-start');
  const btnRestart = $('#btn-update-restart');
  const btnCheck = $('#btn-update-check');
  const progWrap = $('#update-progress-wrap');
  const cur = (appSettings.__version || (updateInfo && updateInfo.currentVersion) || '');
  const title = $('#update-title');
  if (updatePrepared) {
    title.textContent = '更新已就绪';
    body.innerHTML = '<div style="font-size:15px;font-weight:700;color:var(--ok,#16a34a);">✓ 新版本 v' + esc(updateInfo.latestVersion) + ' 已下载并准备完成</div>' +
      '<p style="margin-top:8px;color:var(--text-dim);">点击「立即重启并完成更新」，应用会自动完成安装并重新启动，无需你手动运行安装程序。</p>';
    btnStart.classList.add('hidden'); btnCheck.classList.add('hidden'); progWrap.classList.add('hidden');
    btnRestart.classList.remove('hidden');
    return;
  }
  progWrap.classList.add('hidden');
  btnRestart.classList.add('hidden');
  if (updateInfo && updateInfo.ok && updateInfo.hasUpdate) {
    title.textContent = '发现新版本 v' + updateInfo.latestVersion;
    const notes = updateInfo.notes ? String(updateInfo.notes).slice(0, 1200) : '';
    body.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">' +
        '<span class="version-badge">当前 v' + esc(cur) + '</span><span style="color:var(--text-dim);">→</span>' +
        '<span class="version-badge has-update" style="animation:none;">最新 v' + esc(updateInfo.latestVersion) + '</span>' +
      '</div>' +
      (notes ? '<div class="update-notes">' + esc(notes) + '</div>' : '') +
      '<p style="margin-top:10px;color:var(--text-dim);font-size:12px;">点击「立即更新」后会自动下载新版本；下载完成后提示你重启应用完成安装。</p>';
    btnStart.classList.remove('hidden'); btnCheck.classList.remove('hidden');
  } else if (updateInfo && updateInfo.ok) {
    title.textContent = '检查更新';
    body.innerHTML = '<div style="font-size:14px;">✓ 当前已是最新版本 <b>v' + esc(cur) + '</b></div>' +
      '<p style="margin-top:8px;color:var(--text-dim);font-size:12px;">仓库地址：' + esc(updateInfo.repo || 'luo-sri/env-fingerprint') + '</p>';
    btnStart.classList.add('hidden'); btnCheck.classList.remove('hidden');
  } else {
    title.textContent = '检查更新';
    body.innerHTML = '<div style="color:var(--danger);">✗ 检查更新失败：' + esc((updateInfo && updateInfo.error) || '无法访问 GitHub') + '</div>' +
      '<p style="margin-top:8px;color:var(--text-dim);font-size:12px;">请检查网络后点击「重新检查」。</p>';
    btnStart.classList.add('hidden'); btnCheck.classList.remove('hidden');
  }
}

async function startUpdate() {
  if (!updateInfo || !updateInfo.hasUpdate) return;
  const btnStart = $('#btn-update-start');
  const btnCheck = $('#btn-update-check');
  const progWrap = $('#update-progress-wrap');
  const label = $('#update-progress-label');
  const pct = $('#update-progress-pct');
  const fill = $('#update-progress-fill');
  btnStart.disabled = true; btnStart.textContent = '正在下载…';
  btnCheck.classList.add('hidden');
  progWrap.classList.remove('hidden');
  label.textContent = '正在下载新版本…';
  pct.textContent = '0%'; fill.style.width = '0%';
  try {
    const r = await api.invoke('app:downloadUpdate');
    if (r && r.ok) {
      updatePrepared = true;
      renderUpdateModal();
      toast('更新包已下载完成，请重启应用完成更新', 'ok');
    } else {
      $('#update-body').innerHTML += '<div style="color:var(--danger);margin-top:10px;">✗ 更新失败：' + esc((r && r.error) || '下载失败') + '</div>';
      btnStart.disabled = false; btnStart.textContent = '立即更新';
      btnCheck.classList.remove('hidden');
    }
  } catch (e) {
    $('#update-body').innerHTML += '<div style="color:var(--danger);margin-top:10px;">✗ 更新异常：' + esc(String(e)) + '</div>';
    btnStart.disabled = false; btnStart.textContent = '立即更新';
    btnCheck.classList.remove('hidden');
  }
}

// ---- 时区中文化映射 ----
const TZ_CN_MAP = {
  'Asia/Shanghai': '中国上海 (UTC+8)',
  'Asia/Chongqing': '中国重庆 (UTC+8)',
  'Asia/Hong_Kong': '中国香港 (UTC+8)',
  'Asia/Taipei': '中国台北 (UTC+8)',
  'Asia/Singapore': '新加坡 (UTC+8)',
  'Asia/Tokyo': '日本东京 (UTC+9)',
  'Asia/Seoul': '韩国首尔 (UTC+9)',
  'Asia/Kuala_Lumpur': '马来西亚吉隆坡 (UTC+8)',
  'Asia/Ho_Chi_Minh': '越南胡志明市 (UTC+7)',
  'Asia/Kolkata': '印度加尔各答 (UTC+5:30)',
  'Asia/Tehran': '伊朗德黑兰 (UTC+3:30)',
  'Australia/Sydney': '澳大利亚悉尼 (UTC+10)',
  'Europe/London': '英国伦敦 (UTC+0)',
  'Europe/Berlin': '德国柏林 (UTC+1)',
  'Europe/Paris': '法国巴黎 (UTC+1)',
  'Europe/Amsterdam': '荷兰阿姆斯特丹 (UTC+1)',
  'Europe/Moscow': '俄罗斯莫斯科 (UTC+3)',
  'Europe/Istanbul': '土耳其伊斯坦布尔 (UTC+3)',
  'America/New_York': '美国纽约 (UTC-5)',
  'America/Chicago': '美国芝加哥 (UTC-6)',
  'America/Denver': '美国丹佛 (UTC-7)',
  'America/Los_Angeles': '美国洛杉矶 (UTC-8)'
};
function tzToCn(tz) {
  if (!tz || tz === 'N/A') return 'N/A';
  if (TZ_CN_MAP[tz]) return TZ_CN_MAP[tz];
  // 未知时区，返回原始值 + 提示
  return tz;
}

// ---- 代理信息格式化 ----
// v2.4：优先展示"环境独立通道"（订阅节点），这是浏览器真正在用的入口
const CHANNEL_KIND_LABEL = { core: '独立通道', relay: '中转通道', upstream: '上游直连' };
// region 存的是 "US-美国" 这种 ISO码-中文名，界面上只显示中文部分
function regionLabel(r) {
  if (!r) return '';
  const s = String(r);
  return s.includes('-') ? s.split('-').slice(1).join('-') : s;
}
function formatProxyDisplay(profile) {
  const px = profile.proxy || {};
  if (!px.mode || px.mode === 'none') return { text: '直连', ip: '', channel: null };
  const ch = px.channel;
  if (ch && (ch.kind === 'core' || ch.kind === 'relay' || ch.kind === 'upstream')) {
    const kindLabel = CHANNEL_KIND_LABEL[ch.kind] || '通道';
    // v2.4.4：通道分支必须带上地区。旧实现只显示"独立通道 · 节点名"，
    // 于是新建环境时卡片上还有 [美国]，启动后就"地区没了"，用户直接反馈成 bug。
    const region = ch.region ? (' [' + regionLabel(ch.region) + ']') : '';
    const node = ch.node ? ' · ' + short(ch.node, 16) : '';
    const fb = ch.fallback ? ' ⚠临时降级' : '';
    const ip = ch.kind === 'core'
      ? ('127.0.0.1:' + (ch.port || ''))
      : (ch.localPort ? ('127.0.0.1:' + ch.localPort) : (ch.upstream ? (ch.upstream.host + ':' + ch.upstream.port) : ''));
    return { text: kindLabel + region + node + fb, ip, channel: ch };
  }
  if (px.fixed && px.fixed.host) {
    const r = px.fixed.region ? (' [' + regionLabel(px.fixed.region) + ']') : '';
    return { text: '手动代理' + r, ip: px.fixed.host + ':' + px.fixed.port, channel: null };
  }
  if (px.mode === 'pool' && px.pool && px.pool.length > 0) {
    const cur = px.pool[px.poolIndex || 0];
    if (cur && cur.host) {
      const region = cur.region ? (' [' + regionLabel(cur.region) + ']') : '';
      const dead = cur._deadAt ? ' ⚠已失效待重试' : '';
      return { text: '代理池' + region + dead, ip: cur.host + ':' + cur.port, channel: null };
    }
  }
  return { text: '代理池', ip: '', channel: null };
}

// ---- 环境 IP 状态徽章（v2.4：直接显示真实出口 IP）----
function proxyStatusBadge(p) {
  const st = proxyStatus[p.id];
  if (!st) return '<span class="proxy-badge unknown">未检测</span>';
  if (st.mode === 'none') return '<span class="proxy-badge direct">直连</span>';
  if (st.usable === true) {
    const tip = '出口 IP ' + (st.egressIp || '?') + (st.localIp ? ('（本机 ' + st.localIp + '）') : '') + (st.node ? (' · 节点 ' + st.node) : '');
    return '<span class="proxy-badge ok" title="' + esc(tip) + '">✓ 代理已生效' + (st.egressIp ? ' · ' + esc(st.egressIp) : '') + '</span>';
  }
  if (st.usable === false) {
    return '<span class="proxy-badge fail" title="' + esc(st.detail || '') + '">✗ ' + esc(st.detail || '不可用') + '</span>';
  }
  return '<span class="proxy-badge pending">检测中…</span>';
}

// ---- 工具 ----
function $(s) { return document.querySelector(s); }
function $$(s) { return document.querySelectorAll(s); }
function esc(s) { return String(s || '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c])); }
function short(s, n) { return s && s.length > n ? s.slice(0, n) + '\u2026' : (s || ''); }

// ---- 全局悬浮提示（追加到 body，避免被设置面板滚动容器裁切）----
let appTooltipEl = null;
let appTooltipTarget = null;
function initTooltips() {
  appTooltipEl = document.getElementById('app-tooltip');
  if (!appTooltipEl) {
    appTooltipEl = document.createElement('div');
    appTooltipEl.id = 'app-tooltip';
    appTooltipEl.className = 'app-tooltip hidden';
    document.body.appendChild(appTooltipEl);
  }
  const show = (el) => {
    const text = el && el.getAttribute && el.getAttribute('data-tip');
    if (!text) return;
    appTooltipTarget = el;
    appTooltipEl.textContent = text;
    appTooltipEl.classList.remove('hidden');
    const r = el.getBoundingClientRect();
    const tw = appTooltipEl.offsetWidth;
    const th = appTooltipEl.offsetHeight;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(12, Math.min(window.innerWidth - tw - 12, left));
    let top = r.bottom + 10;
    if (top + th > window.innerHeight - 12) top = Math.max(12, r.top - th - 10);
    appTooltipEl.style.left = left + 'px';
    appTooltipEl.style.top = top + 'px';
  };
  const hide = (el) => {
    if (el && appTooltipTarget && el !== appTooltipTarget) return;
    appTooltipTarget = null;
    appTooltipEl.classList.add('hidden');
  };
  document.addEventListener('mouseover', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (t) show(t);
  });
  document.addEventListener('mouseout', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (t) hide(t);
  });
  document.addEventListener('focusin', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (t) show(t);
  });
  document.addEventListener('focusout', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (t) hide(t);
  });
  window.addEventListener('resize', () => hide());
  document.addEventListener('scroll', () => hide(), true);
}

let toastTimer = null;
function toast(msg, type) {
  let el = $('#toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.className = 'show ' + (type || '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, 3000);
}

function showView(name) {
  $('#view-list').classList.toggle('hidden', name !== 'list');
  $('#view-detail').classList.toggle('hidden', name !== 'detail');
}

// ---- 主题 ----
function applyTheme(theme) {
  currentTheme = theme || 'auto';
  document.body.dataset.theme = currentTheme;
  document.body.className = 'theme-' + currentTheme;
  // 三态图标：亮色太阳 / 暗色月亮 / 跟随系统显示器（CSS 按 body[data-theme] 切换）
  const btn = $('#btn-theme');
  if (btn) {
    const label = { auto: '跟随系统', light: '亮色', dark: '暗色' }[currentTheme] || '跟随系统';
    btn.title = '切换主题（当前：' + trKey(label) + '，点击切到' + trKey({ auto: '亮色', light: '暗色', dark: '跟随系统' }[currentTheme] || '') + '）';
    btn.setAttribute('aria-label', btn.title);
  }
  const sel = $('#set-theme');
  if (sel && sel.value !== currentTheme) sel.value = currentTheme;
}

async function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(currentTheme) + 1) % order.length];
  applyTheme(next);
  const s = await api.invoke('settings:get');
  await api.invoke('settings:set', Object.assign(s, { theme: next }));
  toast('\u4e3b\u9898: ' + ({ auto: '\u8ddf\u968f\u7cfb\u7edf', light: '\u4eae\u8272', dark: '\u6697\u8272' }[next]), 'ok');
}

// ---- 同步进度条渲染（v2.3.0 可视化）----
function renderSyncProgress(data) {
  // 各阶段在总进度中的区间
  const RANGE = { fetch: [0, 15], tcp: [15, 60], final: [60, 95], tag: [95, 98], done: [100, 100] };
  let pct = 0;
  let label = '';
  let detail = '';
  const stage = data.stage || 'fetch';
  if (stage === 'fetch') {
    const done = data.done || 0, total = data.total || 1;
    pct = RANGE.fetch[0] + (RANGE.fetch[1] - RANGE.fetch[0]) * Math.min(1, done / total);
    label = '📥 获取代理源';
    detail = done + '/' + total + ' 个源' + (data.ok ? '（成功 ' + data.ok + '）' : '');
  } else if (stage === 'tcp') {
    const tested = data.tested || 0, total = data.total || 1;
    pct = RANGE.tcp[0] + (RANGE.tcp[1] - RANGE.tcp[0]) * Math.min(1, tested / total);
    label = '🔌 TCP/协议快速验证';
    detail = tested + '/' + total + '（通过 ' + (data.passed || 0) + ' 个）';
  } else if (stage === 'final') {
    const tested = data.tested || 0, total = data.total || 1;
    pct = RANGE.final[0] + (RANGE.final[1] - RANGE.final[0]) * Math.min(1, tested / total);
    label = '🎯 最终可用性验证（真实 HTTPS 转发）';
    detail = tested + '/' + total + '（可用 ' + (data.passed || 0) + ' 个）';
  } else if (stage === 'tag') {
    pct = RANGE.tag[0];
    label = '🌍 标注代理归属地';
    detail = '已标注 ' + (data.tagged || 0) + ' 个';
  } else if (stage === 'done') {
    pct = 100;
    label = '✅ 同步完成';
    detail = '共 ' + (data.total || 0) + ' 个（AI ' + (data.fetched || 0) + ' + 手动 ' + (data.manual || 0) + ' + 订阅 ' + (data.subscription || 0) + '）';
  }
  pct = Math.max(0, Math.min(100, Math.round(pct)));
  const barColor = stage === 'done' ? '#4ade80' : 'var(--accent, #4f7cff)';
  return '<div style="text-align:center; padding:14px 16px; color:var(--text-secondary); font-size:13px;">' +
    '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">' +
      '<span>' + label + '</span><span style="font-weight:600; color:var(--text-primary);">' + pct + '%</span>' +
    '</div>' +
    '<progress value="' + pct + '" max="100" style="width:100%; height:10px; border:none; border-radius:6px; appearance:none; -webkit-appearance:none; background:var(--border, #e0e0e0);"></progress>' +
    '<div style="margin-top:6px; font-size:12px;">' + detail + '</div>' +
    '</div>';
}

// ---- 内置代理内核状态（v2.6：移除易误触的「停止」按钮；只提供安全的「重启/启动内核」）----
async function refreshCoreStatus() {
  const el = $('#core-status');
  if (!el) return;
  try {
    const r = await api.invoke('proxypool:coreStatus');
    if (r.running) {
      el.innerHTML = '<span style="color:#16a34a; font-weight:600;">● 内置内核运行中</span>' +
        '<span>本地端口 ' + r.mixedPort + '</span>' +
        (r.egressIp ? '<span>出口 IP ' + esc(r.egressIp) + '</span>' : '') +
        '<button id="btn-core-restart" class="action-btn" style="font-size:10px;padding:2px 8px;">↻ 重启内核</button>';
    } else if (r.binaryReady) {
      el.innerHTML = '<span style="color:var(--text-dim);">○ 内置内核未运行（v' + esc(r.version) + ' 已就绪）</span>' +
        '<button id="btn-core-restart" class="action-btn" style="font-size:10px;padding:2px 8px;color:var(--accent);border-color:var(--accent);">▶ 启动内核</button>';
    } else {
      el.innerHTML = '<span style="color:var(--text-dim);">○ 内置内核未下载（导入订阅时自动下载）</span>';
    }
    const restartBtn = $('#btn-core-restart');
    if (restartBtn) restartBtn.addEventListener('click', async () => {
      restartBtn.disabled = true;
      restartBtn.textContent = '处理中…';
      try {
        const rr = await api.invoke('proxypool:coreRestart');
        if (rr && rr.ok) toast('内置内核已重启（端口 ' + rr.mixedPort + '）', 'ok');
        else toast('内核启动失败：' + ((rr && rr.error) || '未知错误'), 'err');
      } catch (e) { toast('内核启动异常：' + e, 'err'); }
      refreshCoreStatus();
      loadProxyPool();
    });
  } catch (e) {
    el.innerHTML = '';
  }
}

// ---- 全局代理状态（v2.3.2，需求3）----
async function refreshGlobalProxyStatus() {
  const toggle = $('#global-proxy-toggle');
  const stateEl = $('#global-proxy-state');
  if (!toggle || !stateEl) return;
  try {
    const r = await api.invoke('proxypool:globalProxyStatus');
    if (r && r.ok) {
      toggle.checked = !!r.enabled;
      if (r.enabled) {
        stateEl.textContent = '✅ 已开启 → 127.0.0.1:' + (r.corePort || '?');
      } else {
        stateEl.textContent = r.systemProxy && r.systemProxy.enable === false ? '已关闭（系统代理未启用）' : '已关闭';
      }
    }
  } catch (e) { stateEl.textContent = ''; }
}

// ---- 初始化 ----
async function init() {
  // 检查首次使用
  try {
    const s = await api.invoke('settings:get');
    appSettings = s || {};
    if (!appSettings.uiLanguage) appSettings.uiLanguage = (appSettings.defaultLanguage && appSettings.defaultLanguage !== 'auto') ? appSettings.defaultLanguage : 'zh-CN';
    applyUiLanguage(uiLang());
    if (s.theme) applyTheme(s.theme);
    if (!s.welcomed) {
      $('#welcome-modal').classList.remove('hidden');
    } else if (!s.guided) {
      startGuide();
    }
  } catch (e) {}

  // 窗口控制
  $('#btn-min').addEventListener('click', () => api.invoke('window:minimize'));
  $('#btn-close').addEventListener('click', async () => {
    try {
      const r = await api.invoke('window:close');
      if (r && r.action === 'ask') openCloseAskModal();
    } catch (e) {}
  });
  // 关闭询问弹窗（需求11）
  function openCloseAskModal() {
    if (closeAskOpen) return;
    closeAskOpen = true;
    const cb = $('#close-ask-remember');
    if (cb) cb.checked = false;
    $('#close-ask-modal').classList.remove('hidden');
    if (window.MirageI18n) window.MirageI18n.apply($('#close-ask-modal'));
  }
  async function answerCloseAsk(action) {
    const remember = !!($('#close-ask-remember') && $('#close-ask-remember').checked);
    await api.invoke('window:closeAction', { action, remember }).catch(() => {});
    closeAskOpen = false;
    $('#close-ask-modal').classList.add('hidden');
  }
  $('#btn-close-minimize').addEventListener('click', () => answerCloseAsk('minimize'));
  $('#btn-close-quit').addEventListener('click', () => answerCloseAsk('quit'));
  if (api.on) api.on('window:closeAsk', () => openCloseAskModal());
  // v3.2 多环境打开方式弹窗
  document.querySelectorAll('#launch-mode-modal .lm-option').forEach((el) => {
    el.addEventListener('click', () => setLaunchModeChoice(el.dataset.mode));
  });
  const lmOk = $('#btn-launch-mode-ok');
  if (lmOk) lmOk.addEventListener('click', () => {
    const checked = document.querySelector('#launch-mode-modal input[name="launch-mode"]:checked');
    const mode = checked ? checked.value : 'separate';
    const remember = !!($('#launch-mode-remember') && $('#launch-mode-remember').checked);
    closeLaunchMode({ unified: mode === 'unified', remember });
  });
  ['#btn-launch-mode-cancel', '#btn-launch-mode-close'].forEach((sel) => {
    const b = $(sel);
    if (b) b.addEventListener('click', () => closeLaunchMode(null));
  });
  const lmOverlay = document.querySelector('#launch-mode-modal .modal-overlay');
  if (lmOverlay) lmOverlay.addEventListener('click', () => closeLaunchMode(null));
  const setMaximizedUi = (flag) => {
    const btn = $('#btn-max');
    if (!btn) return;
    btn.classList.toggle('is-maximized', !!flag);
    btn.title = flag ? '还原' : '最大化';
    btn.setAttribute('aria-label', flag ? '还原' : '最大化');
  };
  $('#btn-max').addEventListener('click', async () => {
    try { const r = await api.invoke('window:maximize'); setMaximizedUi(r === true); } catch (e) {}
  });
  api.invoke('window:isMaximized').then(r => setMaximizedUi(r === true)).catch(() => {});
  if (api.on) api.on('window:maximized', (flag) => setMaximizedUi(!!flag));
  // 双击标题栏空白处切换最大化/还原
  const tb = $('#titlebar');
  if (tb) tb.addEventListener('dblclick', async (e) => {
    if (e.target.closest('button, input, select, a')) return;
    try { const r = await api.invoke('window:maximize'); setMaximizedUi(r === true); } catch (err) {}
  });
  const ghBtn = $('#btn-github');
  if (ghBtn) ghBtn.addEventListener('click', () => api.invoke('app:openRepo').catch(() => {}));
  // 打赏弹窗：顶部按钮打开；收款码图片放进 assets/ 后自动展示，否则显示占位
  const donateModal = $('#donate-modal');
  const closeDonate = () => { if (donateModal) donateModal.classList.add('hidden'); };
  const wireDonateQr = () => {
    document.querySelectorAll('.donate-qr-wrap').forEach((wrap) => {
      const img = wrap.querySelector('.donate-qr-img');
      if (!img || img.dataset.wired === '1') return;
      img.dataset.wired = '1';
      const showOk = () => wrap.classList.add('has-img');
      const showBad = () => { wrap.classList.remove('has-img'); };
      img.addEventListener('load', () => { if (img.naturalWidth > 0) showOk(); else showBad(); });
      img.addEventListener('error', showBad);
      if (img.complete) { if (img.naturalWidth > 0) showOk(); else showBad(); }
    });
  };
  const donateBtn = $('#btn-donate');
  if (donateBtn && donateModal) {
    donateBtn.addEventListener('click', () => { wireDonateQr(); donateModal.classList.remove('hidden'); });
    ['#btn-donate-close', '#btn-donate-later'].forEach((sel) => {
      const b = $(sel);
      if (b) b.addEventListener('click', closeDonate);
    });
    const dmOverlay = donateModal.querySelector('.modal-overlay');
    if (dmOverlay) dmOverlay.addEventListener('click', closeDonate);
    const starBtn = $('#btn-donate-star');
    if (starBtn) starBtn.addEventListener('click', () => { api.invoke('app:openRepo').catch(() => {}); closeDonate(); });
  }
  $('#btn-theme').addEventListener('click', cycleTheme);
  initTooltips();

  // 代理池同步进度实时反馈（v2.2.8 文本 → v2.3.0 可视化进度条）
  api.on('proxypool:syncProgress', (data) => {
    const statsEl = $('#pool-stats');
    if (!statsEl) return;
    statsEl.innerHTML = renderSyncProgress(data);
    // 后台自动同步（主进程定时器）完成后刷新列表，替代旧版 UI 自己的 2 小时定时器
    if (data && data.stage === 'done') loadProxyPool();
  });

  // 内核下载进度实时反馈（v2.3.0）
  api.on('proxypool:coreDownloadProgress', (data) => {    const resultEl = $('#subscribe-result');
    if (!resultEl) return;
    const total = data.total || 0;
    const pct = total > 0 ? Math.round((data.received / total) * 100) : 0;
    resultEl.innerHTML = '<div style="padding:12px; color:var(--text-secondary);">' +
      '<div style="margin-bottom:6px;">⏳ 正在下载内置代理内核（mihomo）... ' + pct + '%</div>' +
      '<progress value="' + pct + '" max="100" style="width:100%; height:8px; border-radius:4px;"></progress>' +
      '<div style="margin-top:6px; font-size:11px;">' + (data.received / 1024 / 1024).toFixed(1) + 'MB / ' + (total / 1024 / 1024).toFixed(1) + 'MB</div>' +
      '</div>';
  });

  // 批量测试进度（v2.4.5：主进程并发测试，UI 只显示进度，不再逐条写盘/重绘）
  api.on('proxypool:testProgress', (d) => {
    const el = $('#pool-stats');
    if (!el || !d) return;
    const pct = d.total ? Math.round((d.tested / d.total) * 100) : 0;
    el.innerHTML =
      '<span>测试进度 ' + (d.tested || 0) + ' / ' + (d.total || 0) + '</span>' +
      '<span style="color:#6afa6a">可用 ' + (d.ok || 0) + '</span>' +
      '<span style="color:var(--accent)">' + pct + '%</span>';
  });

  // 版本号 + 自动更新（v2.5.0）
  const verBtn = $('#btn-version');
  if (verBtn) verBtn.addEventListener('click', () => {
    if (!updateInfo) { checkForUpdate(true); }
    $('#update-progress-wrap').classList.add('hidden');
    renderUpdateModal();
    $('#update-modal').classList.remove('hidden');
  });
  $('#btn-update-close').addEventListener('click', () => $('#update-modal').classList.add('hidden'));
  $('#btn-update-close2').addEventListener('click', () => $('#update-modal').classList.add('hidden'));
  $('#btn-update-check').addEventListener('click', () => { updatePrepared = false; checkForUpdate(true); });
  $('#btn-update-start').addEventListener('click', () => startUpdate());
  $('#btn-update-restart').addEventListener('click', async () => {
    const btn = $('#btn-update-restart');
    btn.disabled = true; btn.textContent = '正在重启…';
    try {
      const r = await api.invoke('app:restartUpdate');
      if (r && !r.ok) {
        toast('重启更新失败：' + (r.error || ''), 'err');
        btn.disabled = false; btn.textContent = '立即重启并完成更新';
      }
    } catch (e) {
      toast('重启更新失败：' + e, 'err');
      btn.disabled = false; btn.textContent = '立即重启并完成更新';
    }
  });
  if (api.on) {
    api.on('app:updateProgress', (d) => {
      if (!d) return;
      const label = $('#update-progress-label');
      const pct = $('#update-progress-pct');
      const fill = $('#update-progress-fill');
      const p = d.percent != null ? Math.max(0, Math.min(100, Math.round(d.percent))) : (d.total ? Math.round((d.received / d.total) * 100) : 0);
      if (label) label.textContent = d.label || (d.phase === 'extract' ? '正在解压/准备更新…' : (d.phase === 'download' ? '正在下载新版本…' : '准备中…'));
      if (pct) pct.textContent = p + '%';
      if (fill) fill.style.width = p + '%';
    });
  }

  // 降级确认弹窗
  $('#btn-fallback-close').addEventListener('click', closeFallbackModal);
  $('#btn-fallback-cancel').addEventListener('click', closeFallbackModal);
  $('#btn-fallback-ok').addEventListener('click', confirmFallback);

  // 设置
  $('#btn-settings').addEventListener('click', () => { loadSettings(); $('#settings-modal').classList.remove('hidden'); });
  $('#btn-settings-close').addEventListener('click', () => $('#settings-modal').classList.add('hidden'));
  $$('.settings-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      $$('.settings-tab').forEach(t => t.classList.remove('active'));
      $$('.tab-panel').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      $('.tab-panel[data-panel="' + tab.dataset.tab + '"]').classList.add('active');
    });
  });

  // Chrome 检测
  try {
    const check = await api.invoke('chrome:check');
    if (!check.available) {
      $('#chrome-warn').classList.remove('hidden');
    }
  } catch (e) {}

  // 新建环境 — 弹窗
  // 配置模板 → 时区/语言映射
  const NEW_TEMPLATE_MAP = {
    cn:  { tz: 'Asia/Shanghai',    lang: 'zh-CN' },
    hk:  { tz: 'Asia/Hong_Kong',   lang: 'zh-HK' },
    tw:  { tz: 'Asia/Taipei',      lang: 'zh-TW' },
    us:  { tz: 'America/New_York', lang: 'en-US' },
    gb:  { tz: 'Europe/London',    lang: 'en-GB' },
    jp:  { tz: 'Asia/Tokyo',       lang: 'ja'    },
    kr:  { tz: 'Asia/Seoul',       lang: 'ko'    },
    sg:  { tz: 'Asia/Singapore',   lang: 'zh-CN' },
    de:  { tz: 'Europe/Berlin',    lang: 'de'    },
    fr:  { tz: 'Europe/Paris',     lang: 'fr'    },
    ru:  { tz: 'Europe/Moscow',    lang: 'ru'    }
  };
  // 打开弹窗：重置表单 + 加载可用代理
  /**
   * 对候选代理做实时 TCP 探活，把"✓ 42ms / ✗ 超时 · 订阅/免费 · 地区 · ip:port"写回下拉项，
   * 并按「可达优先 → 延迟升序 → 订阅优先」重排（用户要求：选代理时能直接看出哪个能用、多快、来源）。
   */
  async function probeAndRank(items, sel) {
    if (!sel || !items.length) return;
    const options = Array.from(sel.querySelectorAll('option'));
    if (options.length !== items.length) return;
    const prev = sel.value;
    const isCoreP = (p) => p.source === 'subscription' && (p.host === '127.0.0.1' || p.host === 'localhost');
    let results = [];
    try {
      const r = await api.invoke('proxypool:probe', items.map(p => ({ host: p.host, port: p.port })));
      if (!r || !r.ok) return;
      results = r.results || [];
    } catch (e) {
      return;
    }
    items.forEach((p, i) => {
      const res = results[i] || { ok: false, latency: 0 };
      p._probe = res;
      const opt = options[i];
      if (!opt) return;
      const country = p.region ? (p.region.includes('-') ? p.region.split('-')[1] : p.region) : '';
      const regionLabel = country ? (country + (p.city ? '-' + p.city : '')) : '未知地区';
      const srcLabel = isCoreP(p) ? '订阅' : '免费';
      opt.textContent = (res.ok ? '✓ ' + res.latency + 'ms' : '✗ 超时') +
        ' · ' + srcLabel + ' · ' + (p.name || ('代理-' + (i + 1))) + ' · ' + p.host + ':' + p.port +
        ' [' + regionLabel + ']';
    });
    const order = items.map((p, i) => ({
      i,
      bad: p._probe.ok ? 0 : 1,
      lat: p._probe.latency || 9999,
      core: isCoreP(p) ? 0 : 1
    })).sort((a, b) => (a.bad - b.bad) || (a.lat - b.lat) || (a.core - b.core));
    sel.innerHTML = '';
    order.forEach(o => sel.appendChild(options[o.i]));
    try { sel.value = prev; } catch (e) {}
    const alive = items.filter(p => p._probe.ok).length;
    const hint = $('#new-profile-pick-hint');
    if (hint) {
      hint.textContent = '共 ' + items.length + ' 个候选，可达 ' + alive + ' 个（按可达性与延迟排序）' +
        (items.every(p => !isCoreP(p))
          ? '。⚠ 当前全是免费代理：可以多开国内 IP，但访问不了 Google/YouTube/ChatGPT。要翻墙请先在「IP 代理池 → 导入订阅」导入机场订阅。'
          : '');
    }
  }

  async function openNewProfileModal() {
    $('#new-profile-name').value = '\u73af\u5883 ' + (profileList.length + 1);
    $('#new-profile-group').value = '';
    $('#new-profile-note').value = '';
    $('#new-profile-template').value = 'auto';
    $('#new-profile-timezone').value = 'auto';
    $('#new-profile-language').value = 'auto';
    $('#new-profile-proxy-mode').value = 'none';
    $('#new-profile-manual-host').value = '';
    $('#new-profile-manual-port').value = '';
    $('#new-profile-manual-user').value = '';
    $('#new-profile-manual-pass').value = '';
    $('#new-profile-manual-test-result').textContent = '';
    $('#new-profile-pick-section').classList.add('hidden');
    $('#new-profile-manual-section').classList.add('hidden');
    // 加载可用代理（HTTPS 验证通过或有标记 ok 的）
    try {
      const poolData = await api.invoke('proxypool:get');
      const proxies = (poolData && poolData.proxies) || [];
      // v2.4.6：旧条件只保留 ok/unknown，而内置默认代理根本没有 _testResult 字段
      // → 列表直接显示"暂无可用代理"（用户反馈"选代理时看不到 IP 列表"的主因之一）。
      // 现在只排除明确失败的条目，是否可用交给下面的实时测速判断。
      const usable = proxies.filter(p => p.host && p.port && p._testResult !== 'fail');
      // 订阅代理（内置内核中转，付费稳定）排最前；其余按地区分组排序，便于按地区识别
      const isCoreP = (p) => p.source === 'subscription' && (p.host === '127.0.0.1' || p.host === 'localhost');
      usable.sort((a, b) => {
        const ac = isCoreP(a) ? 0 : 1, bc = isCoreP(b) ? 0 : 1;
        if (ac !== bc) return ac - bc;
        const ar = a.region || 'ZZ', br = b.region || 'ZZ';
        if (ar !== br) return ar.localeCompare(br);
        return (a.latency || 9999) - (b.latency || 9999);
      });
      const sel = $('#new-profile-pick-proxy');
      sel.innerHTML = '';
      if (usable.length === 0) {
        sel.innerHTML = '<option value="">代理池暂无可用代理（请先在设置-IP代理池同步）</option>';
        $('#new-profile-pick-hint').textContent = '';
      } else {
        usable.forEach((p, i) => {
          const opt = document.createElement('option');
          opt.value = String(i);
          opt.dataset.host = p.host;
          opt.dataset.port = p.port;
          opt.dataset.scheme = p.scheme || 'http';
          opt.dataset.username = p.username || '';
          opt.dataset.password = p.password || '';
          opt.dataset.region = p.region || '';
          opt.dataset.node = p.node || '';
          opt.dataset.source = p.source || '';
          // 地区标签：国家-城市（无地区则标注未知）
          const country = p.region ? (p.region.includes('-') ? p.region.split('-')[1] : p.region) : '';
          const regionLabel = country ? (country + (p.city ? '-' + p.city : '')) : '未知地区';
          const srcLabel = isCoreP(p) ? '[订阅/内核] ' : '[免费·不可翻墙] ';
          opt.textContent = srcLabel + (p.name || ('代理-' + (i + 1))) + ' · ' + p.host + ':' + p.port
            + ' [' + regionLabel + ']' + (p.latency ? ' ' + p.latency + 'ms' : '');
          sel.appendChild(opt);
        });
        $('#new-profile-pick-hint').textContent = '已加载 ' + usable.length + ' 个候选，正在测速…';
        probeAndRank(usable, sel);
      }
    } catch (e) {
      $('#new-profile-pick-proxy').innerHTML = '<option value="">代理池加载失败</option>';
    }
    $('#new-profile-modal').classList.remove('hidden');
    $('#new-profile-name').focus();
    $('#new-profile-name').select();
  }
  $('#btn-new-profile').addEventListener('click', openNewProfileModal);
  $('#btn-new-close').addEventListener('click', () => $('#new-profile-modal').classList.add('hidden'));
  $('#btn-new-cancel').addEventListener('click', () => $('#new-profile-modal').classList.add('hidden'));

  // 模板联动：选择模板时自动设置时区/语言
  $('#new-profile-template').addEventListener('change', () => {
    const tpl = $('#new-profile-template').value;
    if (tpl === 'auto') {
      $('#new-profile-timezone').value = 'auto';
      $('#new-profile-language').value = 'auto';
    } else if (tpl === 'custom') {
      // 保持用户当前选择，不自动改
    } else if (NEW_TEMPLATE_MAP[tpl]) {
      $('#new-profile-timezone').value = NEW_TEMPLATE_MAP[tpl].tz;
      $('#new-profile-language').value = NEW_TEMPLATE_MAP[tpl].lang;
    }
  });
  // 用户手动改时区/语言 → 模板切到自定义
  $('#new-profile-timezone').addEventListener('change', () => {
    if ($('#new-profile-template').value !== 'auto') $('#new-profile-template').value = 'custom';
  });
  $('#new-profile-language').addEventListener('change', () => {
    if ($('#new-profile-template').value !== 'auto') $('#new-profile-template').value = 'custom';
  });

  // 代理方式切换显示
  $('#new-profile-proxy-mode').addEventListener('change', () => {
    const mode = $('#new-profile-proxy-mode').value;
    $('#new-profile-pick-section').classList.toggle('hidden', mode !== 'pick');
    $('#new-profile-manual-section').classList.toggle('hidden', mode !== 'manual');
  });

  // 手动代理测试（复用主进程 proxypool:test — HTTPS CONNECT 验证）
  $('#btn-new-manual-test').addEventListener('click', async () => {
    const host = $('#new-profile-manual-host').value.trim();
    const port = $('#new-profile-manual-port').value.trim();
    const resultEl = $('#new-profile-manual-test-result');
    if (!host || !port) { resultEl.textContent = '请填写 IP 和端口'; return; }
    resultEl.textContent = '测试中...';
    try {
      const r = await api.invoke('proxypool:test', {
        host, port: parseInt(port, 10) || port,
        scheme: $('#new-profile-manual-scheme').value || 'http',
        username: $('#new-profile-manual-user').value.trim(),
        password: $('#new-profile-manual-pass').value
      });
      resultEl.textContent = r.ok ? ('✅ 可用 (' + r.latency + 'ms)') : ('❌ ' + (r.error || '不可用'));
      resultEl.style.color = r.ok ? 'var(--ok)' : 'var(--err)';
    } catch (e) {
      resultEl.textContent = '测试异常: ' + e;
    }
  });

  $('#btn-new-confirm').addEventListener('click', async () => {
    const name = $('#new-profile-name').value.trim() || ('\u73af\u5883 ' + (profileList.length + 1));
    const group = $('#new-profile-group').value.trim();
    const note = $('#new-profile-note').value.trim();
    const tz = $('#new-profile-timezone').value;
    const lang = $('#new-profile-language').value;
    const proxyMode = $('#new-profile-proxy-mode').value;

    // 组装创建参数
    const createOpts = { name, group, note, options: {} };
    if (tz && tz !== 'auto') createOpts.options.timezone = tz;
    if (lang && lang !== 'auto') createOpts.options.language = lang;

    if (proxyMode === 'pick') {
      // 指定代理池中的代理（pinned 固定）
      const sel = $('#new-profile-pick-proxy');
      const opt = sel.options[sel.selectedIndex];
      if (!opt || !opt.dataset.host) {
        toast('\u8bf7\u5148\u5728\u8bbe\u7f6e-\u4ee3\u7406\u6c60\u540c\u6b65\u53ef\u7528\u4ee3\u7406', 'err');
        return;
      }
      createOpts.proxy = {
        mode: 'pool',
        pinned: true,
        pool: [{
          name: opt.textContent.split(' · ')[0],
          host: opt.dataset.host,
          port: parseInt(opt.dataset.port) || 0,
          scheme: opt.dataset.scheme,
          username: opt.dataset.username,
          password: opt.dataset.password,
          region: opt.dataset.region,
          node: opt.dataset.node || undefined,
          source: opt.dataset.source || (opt.dataset.host === '127.0.0.1' ? 'subscription' : 'ai'),
          _testResult: 'ok'
        }],
        poolIndex: 0,
        poolStrategy: 'round_robin'
      };
    } else if (proxyMode === 'manual') {
      const host = $('#new-profile-manual-host').value.trim();
      const port = $('#new-profile-manual-port').value.trim();
      if (!host || !port) { toast('\u8bf7\u586b\u5199\u624b\u52a8\u4ee3\u7406 IP \u548c\u7aef\u53e3', 'err'); return; }
      createOpts.proxy = {
        mode: 'fixed',
        fixed: {
          scheme: $('#new-profile-manual-scheme').value,
          host,
          port: parseInt(port) || 0,
          username: $('#new-profile-manual-user').value.trim(),
          password: $('#new-profile-manual-pass').value
        }
      };
    } else if (proxyMode === 'ai') {
      createOpts.proxy = { mode: 'ai', pool: [], poolIndex: 0, poolStrategy: 'round_robin' };
    } else {
      createOpts.proxy = { mode: 'none', pool: [], poolIndex: 0, poolStrategy: 'round_robin' };
    }

    $('#new-profile-modal').classList.add('hidden');
    const r = await api.invoke('profiles:create', createOpts);
    if (r && r.error) { toast('\u521b\u5efa\u5931\u8d25: ' + r.error, 'err'); return; }
    toast('\u5df2\u521b\u5efa\u73af\u5883\u300c' + name + '\u300d\uff08\u6307\u7eb9\u5df2\u53bb\u91cd\uff09', 'ok');
    await loadProfiles();
    // v2.5.0（需求6）：新建环境后自动检测 IP 连通性（无需手动点击「检测 IP」），
    // 检测只读、不会自动切换节点；失败时按设置决定是否弹窗让用户确认降级。
    if (r && r.id && r.proxy && r.proxy.mode && r.proxy.mode !== 'none') {
      const createdId = r.id;
      proxyStatus[createdId] = { mode: r.proxy.mode, usable: null };
      scheduleRender();
      const cr = await checkOneProxy(createdId, true);
      if (cr && cr.usable === false) {
        if (cr.needFallback) handleFallback(createdId, cr, () => checkOneProxy(createdId, true));
        else toast('新环境 IP 检测未通过：' + (cr.detail || '代理不可用'), 'err');
      } else if (cr && cr.usable === true) {
        toast('✓ 新环境 IP 检测通过，出口 IP ' + cr.egressIp, 'ok');
      }
    }
  });
  // 回车确认
  $('#new-profile-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-new-confirm').click(); });

  // 搜索（防抖：避免每次按键都重建整个列表）
  let searchTimer = null;
  $('#search-input').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => renderList(), 120);
  });

  // 检测每个环境的 IP 可用性（v2.2.8）
  $('#btn-check-ip').addEventListener('click', async () => {
    const btn = $('#btn-check-ip');
    btn.disabled = true;
    btn.textContent = '🔍 检测中...';
    await checkAllEnvProxies();
    btn.disabled = false;
    btn.textContent = '🔍 检测 IP';
  });

  // ===== v2.6 详情页操作：启动环境 / 统一换 IP 弹窗 =====
  // 详情页内直接启动当前环境（无需返回列表）
  $('#btn-detail-launch').addEventListener('click', async () => {
    if (!selectedProfileId) { toast('无当前环境', 'err'); return; }
    const id = selectedProfileId;
    if (runningProfiles.has(id)) { toast('该环境已在运行中'); return; }
    const btn = $('#btn-detail-launch');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 启动中…'; }
    await handleAction('launch', id);
    const p = profileList.find(pp => pp.id === id);
    if (p) renderDetail(p);
  });
  // 换 IP / 选节点（统一入口：用户自选节点，或点随机更换）
  $('#btn-detail-switch-ip').addEventListener('click', () => {
    if (!selectedProfileId) { toast('无当前环境', 'err'); return; }
    openNodeModal(selectedProfileId);
  });
  // 检测单个环境出口 IP
  $('#btn-check-ip-one').addEventListener('click', async () => {
    if (!selectedProfileId) { toast('无当前环境', 'err'); return; }
    const b = $('#btn-check-ip-one');
    b.disabled = true; b.textContent = '🔍 检测中…';
    await checkOneProxy(selectedProfileId);
    b.disabled = false; b.textContent = '🔍 检测 IP';
  });
  // 节点弹窗关闭
  if ($('#btn-node-close')) $('#btn-node-close').addEventListener('click', () => $('#node-modal').classList.add('hidden'));
  if ($('#btn-node-cancel')) $('#btn-node-cancel').addEventListener('click', () => $('#node-modal').classList.add('hidden'));

  // 刷新环境列表与运行状态（手动刷新，避免状态不实时）
  $('#btn-refresh-profiles').addEventListener('click', async () => {
    const btn = $('#btn-refresh-profiles');
    btn.disabled = true;
    btn.textContent = '↻ 刷新中...';
    try {
      // 同步运行状态
      const status = await api.invoke('chrome:status');
      if (status && status.running && Array.isArray(status.running)) {
        runningProfiles.clear();
        status.running.forEach(id => runningProfiles.add(id));
      }
      await loadProfiles();
      toast('已刷新环境列表与运行状态', 'ok');
    } catch (e) {
      toast('刷新失败: ' + e, 'err');
    }
    btn.disabled = false;
    btn.textContent = '↻ 刷新';
  });

  // 返回
  $('#btn-back').addEventListener('click', () => { showView('list'); renderList(); });

  // 指纹体检（v3.0：chrome:fpAudit 30+ 项一致性比对）
  $('#btn-fpcheck').addEventListener('click', async () => {
    if (!selectedProfileId) { toast('\u65e0\u5f53\u524d\u73af\u5883', 'err'); return; }
    if (!runningProfiles.has(selectedProfileId)) { toast('\u8be5\u73af\u5883\u672a\u542f\u52a8\uff0c\u8bf7\u5148\u542f\u52a8 Chrome', 'err'); return; }
    const btn = $('#btn-fpcheck');
    btn.textContent = '体检中…';
    btn.disabled = true;
    try {
      const r = await api.invoke('chrome:fpAudit', selectedProfileId);
      showFpAuditResult(r);
    } catch (e) {
      toast('\u68c0\u6d4b\u5f02\u5e38: ' + e, 'err');
    }
    btn.textContent = '🩺 指纹体检';
    btn.disabled = false;
  });

  // v3.0 环境工具：复制环境 / Cookie 导出导入清除
  $('#btn-detail-duplicate').addEventListener('click', () => duplicateSelectedProfile(selectedProfileId));
  $('#btn-cookies-export').addEventListener('click', () => exportCookiesFor(selectedProfileId));
  $('#btn-cookies-import').addEventListener('click', () => importCookiesFor(selectedProfileId));
  $('#btn-cookies-clear').addEventListener('click', () => clearCookiesFor(selectedProfileId));

  // v3.0 批量操作栏
  $('#btn-batch-select-all').addEventListener('click', () => {
    const list = lastFilteredIds.slice();
    if (!list.length) return;
    const allSelected = list.every(id => selectedIds.has(id));
    if (allSelected) list.forEach(id => selectedIds.delete(id));
    else list.forEach(id => selectedIds.add(id));
    renderList();
  });
  $('#btn-batch-clear').addEventListener('click', () => { selectedIds.clear(); renderList(); });
  $('#btn-batch-launch').addEventListener('click', async () => {
    const btn = $('#btn-batch-launch');
    if (btn) btn.disabled = true;
    await batchLaunchSelected();
    updateBatchBar();
  });
  $('#btn-batch-close').addEventListener('click', async () => {
    const btn = $('#btn-batch-close');
    if (btn) btn.disabled = true;
    await batchCloseSelected();
    updateBatchBar();
  });
  $('#btn-batch-export').addEventListener('click', () => openBackupModal());

  // v3.0 备份 / 迁移弹窗
  $('#btn-backup').addEventListener('click', () => openBackupModal());
  $('#btn-backup-close').addEventListener('click', closeBackupModal);
  $('#btn-backup-cancel').addEventListener('click', closeBackupModal);
  const backupOverlay = $('#backup-modal') && $('#backup-modal').querySelector('.modal-overlay');
  if (backupOverlay) backupOverlay.addEventListener('click', closeBackupModal);
  $('#btn-backup-export-all').addEventListener('click', () => doBackupExport(false));
  $('#btn-backup-export-selected').addEventListener('click', () => doBackupExport(true));
  $('#btn-backup-import').addEventListener('click', () => doBackupImport());

  // 更换代理弹窗已合并进统一「换IP / 选节点」弹窗（v2.6 需求9），旧按钮/事件不再绑定

  async function doSwitchProxy(region) {
    const resultEl = $('#switch-proxy-result');
    resultEl.innerHTML = '\u2699 \u6d4b\u8bd5\u4ee3\u7406\u4e2d\u2026';
    const btns = [$('#btn-switch-overseas'), $('#btn-switch-all')];
    btns.forEach(b => { b.disabled = true; });
    try {
      const r = await api.invoke('profiles:switchProxy', selectedProfileId, { region });
      if (r.ok) {
        const px = r.proxy;
        const regionCn = px.region ? px.region.split('-')[1] || px.region : '';
        resultEl.innerHTML = '\u2705 \u5df2\u5207\u6362\u5230 ' + (regionCn || '\u6d77\u5916') + ' \u4ee3\u7406 <b>' + px.host + ':' + px.port + '</b> (' + r.latency + 'ms)' +
          (r.restarted ? '\uff0c\u5df2\u91cd\u542f Chrome \u751f\u6548' : '\uff0c\u4e0b\u6b21\u542f\u52a8\u751f\u6548') +
          (r.fingerprintVerified === false ? ' \u26a0 \u6307\u7eb9\u5f85\u9a8c\u8bc1' : '');
        // 刷新详情和列表
        if (r.profile && selectedProfileId === r.profile.id) renderDetail(r.profile);
        renderList();
        setTimeout(() => $('#switch-proxy-modal').classList.add('hidden'), 1200);
      } else {
        resultEl.innerHTML = '\u274c ' + esc(r.error || '\u5207\u6362\u5931\u8d25');
      }
    } catch (e) {
      resultEl.innerHTML = '\u274c \u5f02\u5e38: ' + esc(String(e));
    }
    btns.forEach(b => { b.disabled = false; });
  }

  // Chrome 下载链接
  $('#chrome-download-link').addEventListener('click', (e) => { e.preventDefault(); api.invoke('chrome:openDownload'); });

  // 设置面板事件
  initSettings();

  // 确认弹窗
  $('#btn-confirm-cancel').addEventListener('click', () => $('#confirm-modal').classList.add('hidden'));
  $('#btn-confirm-ok').addEventListener('click', () => {
    $('#confirm-modal').classList.add('hidden');
    if (confirmCallback) { confirmCallback(); confirmCallback = null; }
  });

  // 核实弹窗
  $('#btn-verify-close').addEventListener('click', () => $('#verify-modal').classList.add('hidden'));

  // 欢迎弹窗
  $('#btn-welcome-agree').addEventListener('click', async () => {
    $('#welcome-modal').classList.add('hidden');
    const s = await api.invoke('settings:get');
    await api.invoke('settings:set', Object.assign(s, { welcomed: true }));
    startGuide();
  });

  // 新手引导
  $('#btn-guide-skip').addEventListener('click', async () => {
    $('#guide-overlay').classList.add('hidden');
    const s = await api.invoke('settings:get');
    await api.invoke('settings:set', Object.assign(s, { guided: true }));
  });
  $('#btn-guide-next').addEventListener('click', () => advanceGuide());
  $('#btn-guide-prev').addEventListener('click', () => {
    if (guideStep > 0) {
      // 执行当前步骤的 onExit
      const curStep = guideSteps[guideStep];
      if (curStep && curStep.onExit) { try { curStep.onExit(); } catch(e) {} }
      guideStep--;
      showGuideStep();
    }
  });

  initVersion();
  await loadProfiles({ autoCheck: true });
  try {
    const status = await api.invoke('chrome:status');
    if (status && status.running && Array.isArray(status.running)) {
      status.running.forEach(id => runningProfiles.add(id));
      renderList();
    }
  } catch (e) {}

  // 监听 Chrome 退出事件，实时更新状态
  if (api.on) {
    api.on('chrome:exited', (profileId) => {
      runningProfiles.delete(profileId);
      renderList();
      // 如果当前在详情页，更新状态
      if (selectedProfileId === profileId) {
        const p = profileList.find(pp => pp.id === profileId);
        if (p) renderDetail(p);
      }
    });
  }
}

// ---- 新手引导（高亮操作式引导）----
const guideSteps = [
  {
    title: '👋 欢迎使用',
    text: '这是身份环境列表，每个环境拥有独立的浏览器指纹。让我们熟悉一下基本操作吧！',
    selector: '#profile-list',
    onEnter: null, onExit: null
  },
  {
    title: '➕ 新建环境',
    text: '点击此按钮可创建新的身份环境，支持自定义名称、分组和备注。',
    selector: '#btn-new-profile',
    onEnter: null, onExit: null
  },
  {
    title: '🌐 启动环境',
    text: '点击卡片上的「启动」按钮，启动该环境专属的原生 Google Chrome 实例（独立数据目录 + 应用图标），指纹自动注入并校验。',
    selector: '.profile-card .pc-btn[data-action="launch"]',
    onEnter: null, onExit: null
  },
  {
    title: '🔄 换环境（热切换）',
    text: '点击「换环境」可一键切换指纹，无需关闭浏览器（热切换），非常方便！',
    selector: '.profile-card .pc-btn[data-action="switch"]',
    onEnter: null, onExit: null
  },
  {
    title: '⚙️ 打开设置',
    text: '点击右上角齿轮按钮打开设置面板，可以配置主题、时区、代理方式等。',
    selector: '#btn-settings',
    onEnter: null,
    onExit: null
  },
  {
    title: '📋 常规设置',
    text: '在「常规」标签页可以设置主题、默认语言、默认时区和 IP 代理方式。\n选择「手动编辑」可手动填写代理，选择「AI自动」则使用代理池。',
    selector: '.settings-tab[data-tab="general"]',
    onEnter: () => { openSettingsForGuide(); },
    onExit: null
  },
  {
    title: '🌐 IP 代理池',
    text: '在这里管理所有代理 IP。可以搜索、筛选（来源/地区/状态）、测试、添加、删除。\n点击「🔄 同步代理」可从网络自动获取新鲜代理，系统也会每2小时自动同步。',
    selector: '.settings-tab[data-tab="proxypool"]',
    onEnter: () => {
      const tab = document.querySelector('.settings-tab[data-tab="proxypool"]');
      if (tab) tab.click();
    },
    onExit: null
  },
  {
    title: '🧭 环境浏览器',
    text: '每个环境都是独立的浏览器进程与独立数据目录，删除环境会一并删除该环境浏览器数据，互不影响。\n无需安装系统 Chrome，内核已内置。',
    selector: '.settings-tab[data-tab="chrome"]',
    onEnter: () => {
      const tab = document.querySelector('.settings-tab[data-tab="chrome"]');
      if (tab) tab.click();
    },
    onExit: () => { closeSettingsForGuide(); }
  },
  {
    title: '🎨 主题切换',
    text: '点击此按钮可切换浅色/深色/自动主题，根据你的喜好选择吧！',
    selector: '#btn-theme',
    onEnter: null, onExit: null
  },
  {
    title: '✅ 引导完成',
    text: '引导完成！你现在可以创建环境并启动浏览器了。如有问题可随时在设置中查看。祝你使用愉快！',
    selector: null,
    onEnter: null, onExit: null
  }
];

function openSettingsForGuide() {
  const modal = document.getElementById('settings-modal');
  if (modal && modal.classList.contains('hidden')) {
    document.getElementById('btn-settings').click();
  }
  // 确保常规标签页激活
  const genTab = document.querySelector('.settings-tab[data-tab="general"]');
  if (genTab) genTab.click();
}

function closeSettingsForGuide() {
  const modal = document.getElementById('settings-modal');
  if (modal && !modal.classList.contains('hidden')) {
    const closeBtn = document.getElementById('btn-settings-close');
    if (closeBtn) closeBtn.click();
  }
}

function startGuide() {
  guideStep = 0;
  showGuideStep();
}

function showGuideStep() {
  if (guideStep >= guideSteps.length) {
    $('#guide-overlay').classList.add('hidden');
    $('#guide-highlight').style.display = 'none';
    api.invoke('settings:get').then(s => api.invoke('settings:set', Object.assign(s, { guided: true })));
    return;
  }
  const step = guideSteps[guideStep];

  // 执行 onEnter 回调（如打开设置面板）
  if (step.onEnter) {
    try { step.onEnter(); } catch(e) {}
  }

  // 延迟一点等 DOM 更新后定位
  setTimeout(() => {
    doShowGuideStep(step);
  }, step.onEnter ? 300 : 0);
}

function doShowGuideStep(step) {
  $('#guide-title').textContent = step.title;
  $('#guide-text').textContent = step.text;
  // dots
  const dotsHtml = guideSteps.map((_, i) => '<span class="guide-dot' + (i === guideStep ? ' active' : '') + '"></span>').join('');
  $('#guide-dots').innerHTML = dotsHtml;
  // 按钮状态
  $('#btn-guide-prev').style.display = guideStep === 0 ? 'none' : '';
  $('#btn-guide-next').textContent = guideStep === guideSteps.length - 1 ? '完成' : '下一步';
  $('#guide-overlay').classList.remove('hidden');

  // 高亮目标元素并定位弹窗
  const popover = $('#guide-popover');
  const highlight = $('#guide-highlight');

  if (step.selector) {
    const target = document.querySelector(step.selector);
    if (target) {
      const rect = target.getBoundingClientRect();
      const padding = 6;
      highlight.style.display = 'block';
      highlight.style.top = (rect.top - padding) + 'px';
      highlight.style.left = (rect.left - padding) + 'px';
      highlight.style.width = (rect.width + padding * 2) + 'px';
      highlight.style.height = (rect.height + padding * 2) + 'px';

      // 弹窗定位到目标元素旁边
      const popW = 320;
      const popH = 180;
      let popTop, popLeft;

      // 优先放在元素右侧
      if (rect.right + popW + 20 < window.innerWidth) {
        popLeft = rect.right + 16;
        popTop = Math.max(10, Math.min(rect.top, window.innerHeight - popH - 10));
      } else if (rect.left - popW - 20 > 0) {
        popLeft = rect.left - popW - 16;
        popTop = Math.max(10, Math.min(rect.top, window.innerHeight - popH - 10));
      } else if (rect.bottom + popH + 20 < window.innerHeight) {
        popTop = rect.bottom + 16;
        popLeft = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10));
      } else {
        popTop = Math.max(10, rect.top - popH - 16);
        popLeft = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10));
      }
      popover.style.top = popTop + 'px';
      popover.style.left = popLeft + 'px';
      popover.style.transform = 'none';
    } else {
      highlight.style.display = 'none';
      popover.style.top = '50%';
      popover.style.left = '50%';
      popover.style.transform = 'translate(-50%, -50%)';
    }
  } else {
    highlight.style.display = 'none';
    popover.style.top = '50%';
    popover.style.left = '50%';
    popover.style.transform = 'translate(-50%, -50%)';
  }
}

function advanceGuide() {
  // 执行当前步骤的 onExit
  const curStep = guideSteps[guideStep];
  if (curStep && curStep.onExit) {
    try { curStep.onExit(); } catch(e) {}
  }
  guideStep++;
  showGuideStep();
}

// ---- 身份列表 ----
async function loadProfiles(opts) {
  try { profileList = await api.invoke('profiles:list'); } catch (e) { toast('\u52a0\u8f7d\u5931\u8d25: ' + e, 'err'); return; }
  renderList();
  // v2.4：不再每次刷新都打网络检测（会拖慢启动）。
  // v2.5.0：自动检测延后到首屏渲染完成之后异步执行，且只读（不切换节点/代理）。
  if (opts && opts.autoCheck) setTimeout(() => { checkAllEnvProxies(); }, 900);
}

// ---- 检测所有环境 IP 可用性（v2.4：以真实出口 IP 为准）----
async function checkAllEnvProxies() {
  // 先标记为"检测中"
  profileList.forEach(p => {
    if (p.proxy && p.proxy.mode !== 'none') proxyStatus[p.id] = { mode: p.proxy.mode, usable: null };
    else proxyStatus[p.id] = { mode: 'none', usable: null };
  });
  scheduleRender();
  try {
    const r = await api.invoke('profiles:checkAllProxies');
    if (r.ok && r.results) {
      Object.assign(proxyStatus, r.results);
      scheduleRender();
      if (selectedProfileId) {
        const p = profileList.find(pp => pp.id === selectedProfileId);
        if (p) renderDetailProxy(p);
      }
      const vals = Object.values(r.results || {});
      const okCnt = vals.filter(v => v && v.usable === true).length;
      const failCnt = vals.filter(v => v && v.usable === false).length;
      toast('检测完成：' + okCnt + ' 个环境代理已生效' + (failCnt ? '，' + failCnt + ' 个不可用' : ''), failCnt ? 'err' : 'ok');
    }
  } catch (e) {
    toast('IP \u68c0\u6d4b\u5931\u8d25: ' + e, 'err');
  }
}

/** 检测单个环境的出口 IP（详情页按钮 / 新建环境后自动检测） */
async function checkOneProxy(id, silent) {
  if (!silent) toast('正在检测出口 IP…');
  proxyStatus[id] = { mode: (profileList.find(p => p.id === id) || {}).proxy ? 'pool' : 'none', usable: null };
  scheduleRender();
  try {
    const r = await api.invoke('profiles:checkProxy', id);
    proxyStatus[id] = r;
    scheduleRender();
    const p = profileList.find(pp => pp.id === id);
    if (p) renderDetailProxy(p);
    if (!silent) {
      if (r.usable === true) toast('✓ 代理已生效，出口 IP ' + r.egressIp + '（本机 ' + (r.localIp || '?') + '）', 'ok');
      else if (r.mode === 'none') toast('该环境为直连模式，未使用代理');
      else toast('✗ ' + (r.detail || '代理不可用'), 'err');
    }
    return r;
  } catch (e) {
    if (!silent) toast('检测异常: ' + e, 'err');
    return null;
  }
}

function profileSearchText(p) {
  const fp = p.fingerprint || {};
  const px = p.proxy || {};
  const st = proxyStatus[p.id] || {};
  const ch = px.channel || {};
  const parts = [
    p.name, p.group, p.note, p.machineId, p.id,
    fp.timezone, fp.locale, (fp.languages || []).join(' '), fp.userAgent, fp.uaFullVersion,
    fp.webgpu && fp.webgpu.description, fp.webgl && fp.webgl.unmaskedRenderer,
    px.mode, px.fixed && px.fixed.host, px.fixed && px.fixed.port,
    st.egressIp, st.node, st.region, st.localIp, st.detail,
    ch.node, ch.region, ch.egressIp
  ];
  (px.pool || []).forEach(e => { if (e) parts.push(e.name, e.host, e.node, e.region, e.source); });
  return parts.map(v => String(v == null ? '' : v)).join(' ').toLowerCase();
}

function updateBatchBar(filtered) {
  const bar = $('#batch-bar');
  if (!bar) return;
  const list = Array.isArray(filtered) ? filtered : lastFilteredIds.map(id => profileList.find(p => p.id === id)).filter(Boolean);
  const n = selectedIds.size;
  bar.classList.toggle('hidden', profileList.length === 0);
  const cnt = $('#batch-count');
  if (cnt) cnt.textContent = '已选 ' + n + ' / ' + profileList.length + ' 个环境';
  const allSelected = list.length > 0 && list.every(p => p && selectedIds.has(p.id));
  const selAll = $('#btn-batch-select-all');
  if (selAll) {
    selAll.textContent = allSelected ? '取消全选当前' : '全选当前';
    selAll.disabled = list.length === 0;
  }
  const selRunning = [...selectedIds].filter(id => runningProfiles.has(id)).length;
  const selNotRunning = [...selectedIds].filter(id => !runningProfiles.has(id)).length;
  const lb = $('#btn-batch-launch'); if (lb) lb.disabled = selNotRunning === 0;
  const cb = $('#btn-batch-close'); if (cb) cb.disabled = selRunning === 0;
  const eb = $('#btn-batch-export'); if (eb) eb.disabled = n === 0;
  const cl = $('#btn-batch-clear'); if (cl) cl.disabled = n === 0;
}

function renderList() {
  const container = $('#profile-list');
  if (!container) return;
  const keyword = String(($('#search-input') || {}).value || '').trim().toLowerCase();
  const filtered = keyword ? profileList.filter(p => profileSearchText(p).includes(keyword)) : profileList.slice();
  lastFilteredIds = filtered.map(p => p.id);
  // 清理已不存在的选择项
  for (const id of [...selectedIds]) if (!profileList.some(p => p.id === id)) selectedIds.delete(id);

  container.innerHTML = '';
  updateBatchBar(filtered);
  if (!filtered.length) {
    container.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:40px;color:var(--text-dim)">' +
      (keyword ? '没有匹配「' + esc(keyword) + '」的环境，试试名称 / 分组 / 备注 / 机器码 / 节点 / IP' : '\u6682\u65e0\u73af\u5883\uff0c\u70b9\u51fb\u300c+ \u65b0\u5efa\u73af\u5883\u300d\u521b\u5efa') + '</div>';
    return;
  }

  for (const p of filtered) {
    const isRunning = runningProfiles.has(p.id);
    const isSelected = selectedIds.has(p.id);
    const card = document.createElement('div');
    card.className = 'profile-card' + (isRunning ? ' running' : '') + (isSelected ? ' selected' : '');
    const uaRaw = (p.fingerprint && p.fingerprint.userAgent) || '';
    const uaPart = uaRaw.includes('Chrome/') ? 'Chrome/' + uaRaw.split('Chrome/')[1].split(' ')[0] : (uaRaw ? short(uaRaw, 24) : 'N/A');
    const tz = (p.fingerprint && p.fingerprint.timezone) ? tzToCn(p.fingerprint.timezone) : 'N/A';
    const proxyInfo = formatProxyDisplay(p);
    const proxyDisplay = proxyInfo.ip ? (proxyInfo.text + ' · ' + proxyInfo.ip) : proxyInfo.text;
    // 出口 IP：优先用实时检测结果，其次用通道里记录的上次验证值
    const stForIp = proxyStatus[p.id];
    const egressIp = (stForIp && stForIp.egressIp) || (proxyInfo.channel && proxyInfo.channel.egressIp) || '';
    const egressDisplay = p.proxy && p.proxy.mode === 'none' ? '—（直连）' : (egressIp || '待检测');
    const groupTag = p.group ? '<span style="font-size:10px;color:var(--accent);margin-left:6px">[' + esc(p.group) + ']</span>' : '';
    const noteHtml = p.note ? '<div class="pc-note" title="' + esc(p.note) + '">备注：' + esc(p.note) + '</div>' : '';

    card.innerHTML =
      '<div class="pc-header">' +
        '<input type="checkbox" class="pc-check" data-check-id="' + p.id + '"' + (isSelected ? ' checked' : '') + ' title="勾选后可批量启动 / 关闭 / 导出">' +
        '<span class="pc-name">' + esc(p.name) + groupTag + '</span>' +
        '<span class="pc-status ' + (isRunning ? '' : 'offline') + '">' + (isRunning ? '\u25cf \u8fd0\u884c\u4e2d' : '\u25cb \u79bb\u7ebf') + '</span>' +
      '</div>' +
      noteHtml +
      '<div class="pc-meta">' +
        '<div><span class="label">\u673a\u5668\u7801</span><span class="value">' + esc(short(p.machineId, 24)) + '</span></div>' +
        '<div><span class="label">\u65f6\u533a</span><span class="value">' + esc(tz) + '</span></div>' +
        '<div><span class="label">UA</span><span class="value">' + esc(short(uaPart, 30)) + '</span></div>' +
        '<div><span class="label">\u4ee3\u7406</span><span class="value">' + esc(proxyDisplay) + ' ' + proxyStatusBadge(p) + '</span></div>' +
        '<div><span class="label">\u51fa\u53e3IP</span><span class="value">' + esc(egressDisplay) + '</span></div>' +
      '</div>' +
      '<div class="pc-actions">' +
        '<button class="pc-btn primary" data-action="launch" data-id="' + p.id + '"' + (isRunning ? ' disabled style="opacity:0.5"' : '') + '>\ud83c\udf10 \u542f\u52a8</button>' +
        '<button class="pc-btn" data-action="switchProxy" data-id="' + p.id + '">\ud83d\udd04 \u6362IP</button>' +
        '<button class="pc-btn" data-action="switch" data-id="' + p.id + '">\ud83d\udd04 \u6362\u73af\u5883</button>' +
        '<button class="pc-btn" data-action="detail" data-id="' + p.id + '">\ud83d\udccb \u8be6\u60c5</button>' +
        '<button class="pc-btn danger" data-action="delete" data-id="' + p.id + '">\u2715 \u5220\u9664</button>' +
      '</div>';

    const check = card.querySelector('.pc-check');
    if (check) check.addEventListener('click', (e) => e.stopPropagation());
    if (check) check.addEventListener('change', () => {
      if (check.checked) selectedIds.add(p.id); else selectedIds.delete(p.id);
      card.classList.toggle('selected', check.checked);
      updateBatchBar(filtered);
    });
    card.addEventListener('click', (e) => {
      if (e.target.closest('.pc-btn') || e.target.closest('.pc-check')) return;
      selectedProfileId = p.id;
      renderDetail(p);
    });

    container.appendChild(card);
  }

  container.querySelectorAll('.pc-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      handleAction(action, id);
    });
  });
  if (window.MirageI18n) window.MirageI18n.apply(container);
}

/* ==================== v3.2 多环境打开方式（启动弹窗 / 设置） ==================== */
let _launchModeResolver = null;
function setLaunchModeChoice(mode) {
  document.querySelectorAll('#launch-mode-modal .lm-option').forEach((el) => {
    const on = el.dataset.mode === mode;
    el.classList.toggle('selected', on);
    const r = el.querySelector('input[type="radio"]');
    if (r) r.checked = on;
  });
}
function closeLaunchMode(result) {
  const modal = $('#launch-mode-modal');
  if (modal) modal.classList.add('hidden');
  const r = _launchModeResolver;
  _launchModeResolver = null;
  if (r) r(result);
}
function askLaunchMode(info) {
  return new Promise((resolve) => {
    if (_launchModeResolver) { try { _launchModeResolver(null); } catch (e) {} _launchModeResolver = null; }
    const modal = $('#launch-mode-modal');
    if (!modal) { resolve({ unified: false, remember: false }); return; }
    _launchModeResolver = resolve;
    const count = (info && info.count) || 1;
    const running = (info && info.running) || 0;
    const desc = count >= 2
      ? ('本次将启动 ' + count + ' 个环境，请选择打开方式：')
      : ('当前已有 ' + running + ' 个环境正在运行，再启动 1 个环境，请选择打开方式：');
    const d = $('#launch-mode-desc');
    if (d) d.textContent = desc;
    setLaunchModeChoice('separate');
    const rem = $('#launch-mode-remember');
    if (rem) rem.checked = false;
    modal.classList.remove('hidden');
  });
}
/**
 * 决定本次启动进入独立窗口还是统一窗口：
 *   - 只启动 1 个环境且当前没有运行中的环境 → 始终独立窗口（即使设置为统一窗口）
 *   - 批量启动 ≥2 个 / 已有环境在运行 → 按设置（每次询问 / 独立 / 统一）
 * 返回 null 表示用户取消；{ unified: false } 独立窗口；{ unified: true } 统一窗口
 */
async function decideLaunchPlacement(count, excludeId) {
  const n = Math.max(1, count || 1);
  // 正在启动中的环境也计入「已有环境在运行」，避免第一个环境还在启动时点第二个绕过选择弹窗
  const pending = Object.keys(launchBusy || {}).filter((k) => launchBusy[k] && k !== excludeId).length;
  const running = runningProfiles.size + pending;
  if (n === 1 && running === 0) return { unified: false };
  const mode = (appSettings && appSettings.multiEnvOpenMode) || 'ask';
  if (mode === 'separate') return { unified: false };
  if (mode === 'unified') return { unified: true };
  const res = await askLaunchMode({ count: n, running });
  if (!res) return null;
  if (res.remember) {
    try {
      const s = await api.invoke('settings:get');
      const saved = await api.invoke('settings:set', Object.assign(s, { multiEnvOpenMode: res.unified ? 'unified' : 'separate' }));
      appSettings = saved || appSettings;
      const sel = $('#set-multi-env-mode');
      if (sel) sel.value = res.unified ? 'unified' : 'separate';
    } catch (e) {}
  }
  return { unified: !!res.unified };
}

async function handleAction(action, id) {
  const profile = profileList.find(p => p.id === id);
  if (!profile) return;

  if (action === 'detail') {
    selectedProfileId = id;
    renderDetail(profile);
    return;
  }

  if (action === 'switchProxy') {
    // v2.6（需求9）：换 IP 不再自动替用户切换 —— 弹窗让用户选节点或点「随机更换可用 IP」
    selectedProfileId = id;
    openNodeModal(id);
    return;
  }

  if (action === 'delete') {
    showConfirm('\u5220\u9664\u73af\u5883', '\u786e\u5b9a\u8981\u5220\u9664\u300c' + profile.name + '\u300d\u5417\uff1f\u6b64\u64cd\u4f5c\u4e0d\u53ef\u64a4\u9500\u3002', async () => {
      await api.invoke('profiles:remove', id);
      runningProfiles.delete(id);
      toast('\u73af\u5883\u5df2\u5220\u9664', 'ok');
      await loadProfiles();
    });
    return;
  }

  if (action === 'launch') {
    if (launchBusy[id]) return;
    launchBusy[id] = true;
    let placement = { unified: false };
    try {
      placement = await decideLaunchPlacement(1, id);
      if (!placement) { launchBusy[id] = false; return; }
    } catch (e) { placement = { unified: false }; }
    toast('\u6b63\u5728\u542f\u52a8 Chrome\u2026');
    try {
      const r = await api.invoke('chrome:launch', id, placement.unified ? { unified: true } : undefined);
      if (r.ok) {
        runningProfiles.add(id);
        // 更新 profile 数据（代理可能已被重新分配）
        if (r.profile) {
          const idx = profileList.findIndex(p => p.id === id);
          if (idx >= 0) profileList[idx] = r.profile;
        }
        // v2.4：启动时已做"出口 IP 取证"，直接写进状态，徽章立刻显示 ✓ 代理已生效
        if (r.egressIp) {
          proxyStatus[id] = {
            mode: (r.activeProxy && r.activeProxy.mode) || 'pool',
            usable: true, egressIp: r.egressIp, localIp: r.localIp || '',
            node: (r.activeProxy && r.activeProxy.node) || '',
            region: (r.activeProxy && r.activeProxy.region) || '',
            detail: null
          };
        }
        toast(r.alreadyRunning ? '\u6d4f\u89c8\u5668\u5df2\u5728\u8fd0\u884c' : ('Chrome \u5df2\u542f\u52a8 \u2713' + (r.egressIp ? ('　出口 IP ' + r.egressIp) : '')), 'ok');
        if (r.proxyWarning) {
          setTimeout(() => toast('\u26a0\ufe0f ' + r.proxyWarning, 'err'), 1500);
        }
        // 实时更新列表和详情
        renderList();
        if (selectedProfileId === id) renderDetail(r.profile || profile);
        if (r.fingerprintVerified !== undefined) {
          showVerifyResult(r, r.profile || profile);
        }
      } else {
        toast('\u542f\u52a8\u5931\u8d25: ' + (r.error || ''), 'err');
        if (r.needFallback) {
          // 不静默切换：弹窗让用户确认是否降级 + 选择节点/代理
          handleFallback(id, r, () => handleAction('launch', id));
        } else if (r.needSubscription) {
          setTimeout(() => {
            if (confirm('该环境需要订阅节点才能分配独立海外 IP。\n\n现在去导入订阅吗？')) {
              $('#settings-modal').classList.remove('hidden');
              const tab = document.querySelector('.settings-tab[data-tab="proxypool"]');
              if (tab) tab.click();
              if (typeof loadProxyPool === 'function') loadProxyPool();
            }
          }, 400);
        }
      }
    } catch (e) { toast('\u542f\u52a8\u5f02\u5e38: ' + e, 'err'); }
    launchBusy[id] = false;
    return;
  }

  if (action === 'switch') {
    if (launchBusy[id]) return;
    launchBusy[id] = true;
    toast('\u6b63\u5728\u5207\u6362\u73af\u5883\u2026');
    try {
      const r = await api.invoke('chrome:switchEnv', id);
      if (r.ok) {
        runningProfiles.add(id);
        toast(r.hotSwap ? '\u73af\u5883\u5df2\u70ed\u5207\u6362 \u2713\uff08\u4e0d\u91cd\u542f\u6d4f\u89c8\u5668\uff09' : '\u73af\u5883\u5df2\u5207\u6362 \u2713', 'ok');
        const idx = profileList.findIndex(p => p.id === id);
        if (idx >= 0 && r.profile) profileList[idx] = r.profile;
        // 实时更新列表和详情
        renderList();
        if (selectedProfileId === id) renderDetail(r.profile || profile);
        showVerifyResult(r, r.profile || profile);
      } else {
        toast('\u5207\u6362\u5931\u8d25: ' + (r.error || ''), 'err');
        if (r.needFallback) handleFallback(id, r, () => handleAction('switch', id));
      }
    } catch (e) { toast('\u5207\u6362\u5f02\u5e38: ' + e, 'err'); }
    launchBusy[id] = false;
    return;
  }
}

/**
 * v2.4 核心交互：一键换 IP
 * - 订阅节点：切到该环境下一条节点 → 重启浏览器 → 校验真实出口 IP
 * - 明文代理：重新按出口 IP 取证选代理 → 重启浏览器
 * 结果一律回显"新出口 IP"，让用户看得见代理真的换了。
 */
async function doQuickSwitchIp(id) {
  if (launchBusy[id]) return;
  launchBusy[id] = true;
  const p0 = profileList.find(x => x.id === id);
  const wasRunning = runningProfiles.has(id);
  toast('正在更换 IP' + (wasRunning ? '（会重启该环境浏览器）' : '') + '…');
  try {
    const r = await api.invoke('profiles:switchProxy', id, {});
    if (r && r.ok) {
      if (r.profile) {
        const idx = profileList.findIndex(x => x.id === id);
        if (idx >= 0) profileList[idx] = r.profile;
      }
      proxyStatus[id] = {
        mode: r.mode === 'core' ? 'core' : 'pool',
        usable: true,
        egressIp: r.egressIp || '',
        node: r.node || '',
        region: r.region || '',
        detail: null
      };
      renderList();
      if (selectedProfileId === id && r.profile) renderDetail(r.profile);
      toast('✓ 已换 IP：' + (r.egressIp || '?') + (r.node ? ('　节点 ' + short(r.node, 18)) : '') +
        (r.restarted ? '（浏览器已重启）' : ''), 'ok');
    } else {
      const msg = (r && r.error) || '切换失败';
      toast('✗ ' + msg, 'err');
      if (r && r.needSubscription) {
        // 没有可用的订阅节点 → 引导导入订阅（免费代理无法翻墙）
        setTimeout(() => {
          if (confirm('需要先导入订阅节点才能为每个环境分配独立海外 IP。\n\n现在去导入订阅吗？')) {
            $('#settings-modal').classList.remove('hidden');
            const tab = document.querySelector('.settings-tab[data-tab="proxypool"]');
            if (tab) tab.click();
            if (typeof loadProxyPool === 'function') loadProxyPool();
          }
        }, 300);
      } else if (r && /Google|ChatGPT|免费/.test(msg) === false && !p0) {
        /* noop */
      }
    }
  } catch (e) {
    toast('换 IP 异常: ' + e, 'err');
  }
  launchBusy[id] = false;
}

/** 详情页代理面板 */
function renderDetailProxy(profile) {
  const el = $('#detail-proxy');
  if (!el) return;
  const px = profile.proxy || {};
  const ch = px.channel || null;
  const st = proxyStatus[profile.id] || null;
  const running = runningProfiles.has(profile.id);

  if (!px.mode || px.mode === 'none') {
    el.innerHTML = '<div class="proxy-panel-title">🌐 代理通道 <span class="proxy-badge direct">直连</span></div>' +
      '<div style="font-size:12px;color:var(--text-dim);line-height:1.7;">该环境未使用代理，网站看到的是本机真实 IP。<br>' +
      '需要独立 IP 请在「新建环境」或设置中选择「AI 自动」并导入订阅节点。</div>';
    return;
  }

  const kindLabel = ch ? (CHANNEL_KIND_LABEL[ch.kind] || '通道') : '未建立';
  const localPort = ch && ch.localPort ? ch.localPort : '';
  const nodeName = (st && st.node) || (ch && ch.node) || '—';
  const region = (st && st.region) || (ch && ch.region) || '';
  const egress = (st && st.egressIp) || (ch && ch.egressIp) || '';
  const localIp = (st && st.localIp) || '';

  // 判定：出口 IP 存在且不等于本机 IP → 代理真正生效
  let verdictCls = 'warn';
  let verdictTxt = '尚未检测：点上方「🔍 检测 IP」获取真实出口 IP';
  if (st && st.usable === true) {
    verdictCls = 'ok';
    verdictTxt = '✓ 代理已生效：浏览器出口 IP ' + egress + (localIp ? ('　≠ 本机 IP ' + localIp) : '') + '，真实 IP 未泄漏';
  } else if (st && st.usable === false) {
    verdictCls = 'fail';
    verdictTxt = '✗ ' + (st.detail || '代理不可用') + '（配置 ' + (ch && ch.upstream ? ch.upstream.host + ':' + ch.upstream.port : '内核节点') + '）';
  } else if (egress) {
    verdictCls = 'ok';
    verdictTxt = '上次验证出口 IP ' + egress + '（点击「检测 IP」可重新验证）';
  }

  const items = [
    ['代理方式', px.mode === 'ai' ? 'AI 自动（订阅优先）' : (px.mode === 'pool' ? (px.pinned ? '指定代理' : '轮询代理池') : '手动代理')],
    ['通道类型', kindLabel],
    ['通道入口', localPort ? ('127.0.0.1:' + localPort) : (ch && ch.upstream ? (ch.upstream.host + ':' + ch.upstream.port) : '—')],
    ['当前节点', nodeName + (region ? ('（' + region + '）') : '')],
    ['出口 IP', egress || '待检测'],
    ['本机 IP', localIp || '待检测']
  ];

  el.innerHTML =
    '<div class="proxy-panel-title">🌐 代理通道' +
      proxyStatusBadge(profile) +
      '<span style="margin-left:auto; font-weight:400; color:var(--text-dim);">' + (running ? '浏览器运行中' : '浏览器未启动') + '</span>' +
    '</div>' +
    '<div class="proxy-panel-grid">' +
      items.map((it, i) =>
        '<div class="pp-item"><span class="pp-label">' + esc(it[0]) + '</span>' +
        '<span class="pp-value' + (i === 4 && egress ? ' big' : '') + '">' + esc(it[1]) + '</span></div>'
      ).join('') +
    '</div>' +
    '<div class="pp-verdict ' + verdictCls + '">' + esc(verdictTxt) + '</div>';
}

/** 判断环境是否走订阅内核通道 */
function isCoreProfile(profile) {
  const px = (profile && profile.proxy) || {};
  if (!px.mode || px.mode === 'none') return false;
  if (px.channel && px.channel.kind === 'core') return true;
  const e = (px.pool && px.pool[0]) || null;
  if (e && e.source === 'subscription') return true;
  if (px.mode === 'ai') return true;
  return false;
}

/** 统一「换 IP / 选节点」弹窗（v2.6 需求9）：自选节点 或 随机更换可用 IP */
async function openNodeModal(id) {
  const modal = $('#node-modal');
  const listEl = $('#node-list');
  const curEl = $('#node-current');
  const resEl = $('#node-result');
  const searchRow = $('#node-search-row');
  if (!modal || !listEl) return;
  const profile = profileList.find(p => p.id === id);
  if (!profile) { toast('环境不存在', 'err'); return; }
  activeNodeModalId = id;
  const core = isCoreProfile(profile);
  const titleEl = modal.querySelector('.modal-header h2');
  if (titleEl) titleEl.textContent = core ? '🔄 换 IP / 选择节点' : '🔄 换 IP / 选择代理';
  curEl.textContent = '加载可用' + (core ? '节点' : '代理') + '并测速中…（约 2 秒）';
  listEl.innerHTML = '<div style="padding:16px; font-size:12px; color:var(--text-dim);">正在探测可用' + (core ? '节点' : '代理') + '的连通性与延迟…</div>';
  resEl.innerHTML = '';
  const searchEl = $('#node-search');
  if (searchEl) searchEl.value = '';
  modal.classList.remove('hidden');
  if (window.MirageI18n) window.MirageI18n.apply(modal);

  // 随机按钮：用户明确点击"随机更换"才切换
  const randomBtn = $('#btn-node-random');
  if (randomBtn) {
    randomBtn.onclick = async () => {
      randomBtn.disabled = true;
      const oldTxt = randomBtn.textContent;
      randomBtn.textContent = '⏳ 正在随机更换可用 IP…';
      resEl.innerHTML = '<span style="color:var(--text-dim);">正在从可用' + (core ? '节点' : '代理') + '中随机验证并切换…</span>';
      try {
        const r = await api.invoke('profiles:switchProxy', id, core ? { random: true } : { preferCore: false, random: true, randomPlain: true });
        if (r && r.ok) {
          if (r.profile) {
            const idx = profileList.findIndex(x => x.id === id);
            if (idx >= 0) profileList[idx] = r.profile;
          }
          proxyStatus[id] = { mode: core ? 'core' : 'pool', usable: true, egressIp: r.egressIp || '', node: r.node || '', region: r.region || '', detail: null };
          renderList();
          if (selectedProfileId === id && r.profile) renderDetail(r.profile);
          resEl.innerHTML = '✅ 已随机切换到 <b>' + esc(r.node || '可用节点') + '</b>' +
            (r.region ? ' [' + esc(regionLabel(r.region)) + ']' : '') +
            (r.egressIp ? '，当前出口 IP <b>' + esc(r.egressIp) + '</b>' : '') +
            (r.restarted ? '（浏览器已重启生效）' : '');
          toast('✓ 已随机换 IP：' + (r.egressIp || r.node || '已切换'), 'ok');
          setTimeout(() => { $('#node-modal').classList.add('hidden'); }, 1200);
        } else {
          const msg = (r && r.error) || '切换失败';
          resEl.innerHTML = '❌ ' + esc(msg) + (r && r.needSubscription ? '<br><span style="font-size:11px;">请先在「设置 → IP 代理池 → 导入订阅」导入订阅。</span>' : '');
          toast('换 IP 失败：' + msg, 'err');
        }
      } catch (e) {
        resEl.innerHTML = '❌ 异常：' + esc(String(e));
      }
      randomBtn.disabled = false;
      randomBtn.textContent = oldTxt;
    };
  }

  try {
    if (core) {
      const r = await api.invoke('profiles:proxyNodes', id, { probe: true });
      if (!r.ok) {
        curEl.innerHTML = '';
        listEl.innerHTML = '<div style="padding:16px; font-size:12px; color:var(--text-dim); line-height:1.8;">' +
          esc(r.error || '无法获取节点') +
          (r.needSubscription ? '<br><br>请先在「设置 → IP 代理池 → 📡 导入订阅」导入机场订阅，订阅节点才能给每个环境分配独立海外 IP。' : '') +
          '</div>';
        return;
      }
      const alive = r.nodes.filter(n => n.latency !== -1).length;
      curEl.innerHTML = '当前节点：<b>' + esc(r.current || '（未指定，系统自动分配）') + '</b>　共 ' +
        r.nodes.length + ' 个节点，本次测速可达 <b>' + alive + '</b> 个';
      // 排序：当前节点置顶 → 可达优先 → 延迟升序（不可达排最后）
      const sorted = r.nodes.slice().sort((a, b) => {
        if (a.current !== b.current) return a.current ? -1 : 1;
        const au = a.latency === -1 ? 1 : 0, bu = b.latency === -1 ? 1 : 0;
        if (au !== bu) return au - bu;
        return (a.latency || 9999) - (b.latency || 9999);
      });
      const render = (kw) => {
        const kwLow = (kw || '').toLowerCase();
        const list = sorted.filter(n => !kwLow || n.name.toLowerCase().includes(kwLow) || (n.region || '').toLowerCase().includes(kwLow));
        listEl.innerHTML = list.length ? list.map(n => {
          const bad = n.latency === -1;
          return '<div class="node-item' + (n.current ? ' current' : '') + '" data-node="' + esc(n.name) + '">' +
            '<span class="ni-status" style="color:' + (bad ? 'var(--danger,#f66)' : 'var(--ok,#16a34a)') + ';font-weight:600;margin-right:6px;">' + (bad ? '✗' : '✓') + '</span>' +
            '<span class="ni-name">' + esc(n.name) + '</span>' +
            '<span class="ni-tag" style="font-variant-numeric:tabular-nums;">' + (bad ? '超时' : n.latency + 'ms') + '</span>' +
            (n.region ? '<span class="ni-tag">' + esc(regionLabel(n.region)) + '</span>' : '') +
            (n.usedByOthers > 0 ? '<span class="ni-tag">其他 ' + n.usedByOthers + ' 个环境在用</span>' : '') +
            (n.current ? '<span class="ni-tag cur">当前</span>' : '') +
          '</div>';
        }).join('') : '<div style="padding:12px; font-size:12px; color:var(--text-dim);">没有匹配的节点</div>';
        listEl.querySelectorAll('.node-item').forEach(item => {
          item.addEventListener('click', () => doSetNode(id, item.dataset.node));
        });
      };
      render('');
      if (searchEl) searchEl.oninput = () => render(searchEl.value);
      return;
    }

    // 明文代理环境：列出代理池中其他候选（排除当前正在使用的 host:port）
    const fr = await api.invoke('profiles:fallbackCandidates', id);
    let candidates = (fr && fr.ok && fr.candidates) || [];
    // 若当初选的是 subscription 但内核没订阅（异常回退），也把池里的订阅节点一并展示
    if (!candidates.length) {
      try {
        const poolData = await api.invoke('proxypool:get');
        const cur = (profile.proxy && profile.proxy.channel && profile.proxy.channel.upstream) || (profile.proxy && profile.proxy.fixed) || {};
        candidates = (poolData.proxies || []).filter(p => p && p.host && p.port && !(p.host === cur.host && p.port === cur.port)).slice(0, 40)
          .map(p => ({ host: p.host, port: p.port, scheme: p.scheme || 'http', name: p.name || (p.host + ':' + p.port), region: p.region || '', source: p.source || 'ai', latency: -1 }));
      } catch (e) {}
    }
    const curNode = (profile.proxy && profile.proxy.channel && profile.proxy.channel.node) || (profile.proxy && profile.proxy.fixed && profile.proxy.fixed.host ? profile.proxy.fixed.host + ':' + profile.proxy.fixed.port : '') || '—';
    curEl.innerHTML = '当前代理：<b>' + esc(curNode) + '</b>　代理池候选 <b>' + candidates.length + '</b> 个（点击即可切换并验证出口 IP）';
    const sortedPlain = candidates.slice().sort((a, b) => {
      const aa = (a.latency == null || a.latency < 0) ? 1 : 0, bb = (b.latency == null || b.latency < 0) ? 1 : 0;
      return (aa - bb) || ((a.latency || 9999) - (b.latency || 9999));
    });
    const renderPlain = (kw) => {
      const k = (kw || '').toLowerCase();
      const list = sortedPlain.filter(n => !k || String(n.name || '').toLowerCase().includes(k) || String(n.host || '').includes(k) || String(n.region || '').toLowerCase().includes(k));
      listEl.innerHTML = list.length ? list.map(n => {
        const lat = (n.latency == null || n.latency < 0) ? '待验证' : (n.latency + 'ms');
        const src = n.source === 'subscription' ? '订阅' : '免费';
        return '<div class="node-item" data-host="' + esc(n.host) + '" data-port="' + esc(n.port) + '">' +
          '<span class="ni-status" style="color:var(--accent);margin-right:6px;">●</span>' +
          '<span class="ni-name">' + esc(n.name || (n.host + ':' + n.port)) + '</span>' +
          '<span class="ni-tag">' + esc(n.host + ':' + n.port) + '</span>' +
          '<span class="ni-tag">' + esc(src) + '</span>' +
          (n.region ? '<span class="ni-tag">' + esc(regionLabel(n.region)) + '</span>' : '') +
          '<span class="ni-tag">' + lat + '</span>' +
        '</div>';
      }).join('') : '<div style="padding:12px; font-size:12px; color:var(--text-dim);">代理池暂无可选代理，请先到「IP 代理池」同步或导入订阅。</div>';
      listEl.querySelectorAll('.node-item').forEach(item => {
        item.addEventListener('click', () => doSetPlainProxy(id, item.dataset.host, parseInt(item.dataset.port, 10) || 0));
      });
    };
    renderPlain('');
    if (searchEl) searchEl.oninput = () => renderPlain(searchEl.value);
  } catch (e) {
    curEl.textContent = '';
    listEl.innerHTML = '<div style="padding:12px; color:var(--danger); font-size:12px;">加载失败：' + esc(String(e)) + '</div>';
  }
}

/** 切换该环境节点（会重启浏览器以确保 IP 变化） */
async function doSetNode(id, nodeName) {
  const resultEl = $('#node-result');
  if (resultEl) resultEl.innerHTML = '⚙ 正在切换到「' + esc(nodeName) + '」' + (runningProfiles.has(id) ? '（会重启浏览器）' : '') + '…';
  try {
    const r = await api.invoke('profiles:setNode', id, nodeName);
    if (r.ok) {
      if (r.profile) {
        const idx = profileList.findIndex(x => x.id === id);
        if (idx >= 0) profileList[idx] = r.profile;
      }
      proxyStatus[id] = { mode: 'core', usable: true, egressIp: r.egressIp || '', node: r.node || nodeName, region: r.region || '', detail: null };
      renderList();
      if (selectedProfileId === id && r.profile) renderDetail(r.profile);
      if (resultEl) {
        resultEl.innerHTML = '✅ 已切换到「' + esc(r.node || nodeName) + '」' +
          (r.egressIp ? '，出口 IP <b>' + esc(r.egressIp) + '</b>' : '') +
          (r.restarted ? '（浏览器已重启）' : '') +
          (r.fingerprintVerified === false ? '　⚠ 指纹待验证' : '');
      }
      toast('✓ 节点已切换：' + (r.egressIp || nodeName), 'ok');
      setTimeout(() => { const m = $('#node-modal'); if (m) m.classList.add('hidden'); }, 1200);
    } else {
      if (resultEl) resultEl.innerHTML = '❌ ' + esc(r.error || '切换失败') + (r.needFallback ? '<br><span style="font-size:11px;color:var(--text-dim);">该节点不可用，已保持原节点未自动切换。请选择其他可用节点。</span>' : '');
      if (r.needFallback && appSettings.autoFallbackEnabled === true) {
        handleFallback(id, Object.assign({}, r, { kind: 'core' }), () => { const m = $('#node-modal'); if (m) m.classList.add('hidden'); });
      }
    }
  } catch (e) {
    if (resultEl) resultEl.innerHTML = '❌ 异常：' + esc(String(e));
  }
}

/** 切换明文代理（代理池候选）并验证出口 IP */
async function doSetPlainProxy(id, host, port) {
  const resultEl = $('#node-result');
  if (!host || !port) return;
  if (resultEl) resultEl.innerHTML = '⚙ 正在验证并切换到 ' + esc(host + ':' + port) + '…';
  try {
    const r = await api.invoke('profiles:applyFallback', id, { kind: 'plain', host, port });
    if (r && r.ok) {
      if (r.profile) {
        const idx = profileList.findIndex(x => x.id === id);
        if (idx >= 0) profileList[idx] = r.profile;
      }
      proxyStatus[id] = { mode: 'pool', usable: true, egressIp: r.egressIp || '', node: r.node || (host + ':' + port), region: r.region || '', detail: null };
      renderList();
      if (selectedProfileId === id && r.profile) renderDetail(r.profile);
      if (resultEl) resultEl.innerHTML = '✅ 已切换到 <b>' + esc(r.node || (host + ':' + port)) + '</b>' + (r.egressIp ? '，出口 IP <b>' + esc(r.egressIp) + '</b>' : '') + (r.restarted ? '（浏览器已重启）' : '');
      toast('✓ 已切换代理：' + (r.egressIp || host + ':' + port), 'ok');
      setTimeout(() => { const m = $('#node-modal'); if (m) m.classList.add('hidden'); }, 1200);
    } else {
      if (resultEl) resultEl.innerHTML = '❌ ' + esc((r && r.error) || '切换失败');
    }
  } catch (e) {
    if (resultEl) resultEl.innerHTML = '❌ 异常：' + esc(String(e));
  }
}

function renderDetail(profile) {
  showView('detail');
  $('#detail-name').textContent = profile.name;
  $('#detail-status').textContent = runningProfiles.has(profile.id) ? '\u25cf \u8fd0\u884c\u4e2d' : '\u25cb \u79bb\u7ebf';
  $('#detail-status').className = 'detail-status ' + (runningProfiles.has(profile.id) ? 'pc-status' : 'pc-status offline');

  const fp = profile.fingerprint || {};
  const proxyInfo = formatProxyDisplay(profile);
  const proxyDisplay = proxyInfo.ip ? (proxyInfo.text + '\n' + proxyInfo.ip) : proxyInfo.text;
  const items = [
    ['\u673a\u5668\u7801', short(profile.machineId, 20)],
    ['UA \u7248\u672c', fp.uaFullVersion || 'N/A'],
    ['\u5e73\u53f0', fp.platform || 'N/A'],
    ['\u8bed\u8a00', (fp.languages || []).join(', ')],
    ['\u65f6\u533a', tzToCn(fp.timezone)],
    ['CPU \u6838\u5fc3', (fp.hardwareConcurrency || '?') + ' \u6838'],
    ['\u5185\u5b58', (fp.deviceMemory || '?') + ' GB'],
    ['\u5c4f\u5e55', (fp.screen ? fp.screen.width + '\u00d7' + fp.screen.height : 'N/A')],
    ['GPU', short(fp.webgl ? fp.webgl.unmaskedRenderer : '', 30)],
    ['GPU (WebGPU)', short((fp.webgpu && fp.webgpu.description) || 'N/A', 30)],
    ['Intl \u533a\u57df', fp.locale || (fp.languages && fp.languages[0]) || 'N/A'],
    ['DPR', fp.screen ? fp.screen.dpr : 'N/A'],
    ['\u4ee3\u7406', proxyDisplay],
    ['\u521b\u5efa', new Date(profile.createdAt).toLocaleDateString()]
  ];

  $('#detail-fingerprint').innerHTML = items.map(item =>
    '<div class="fp-item"><span class="fp-label">' + esc(item[0]) + '</span><span class="fp-value">' + esc(item[1]) + '</span></div>'
  ).join('');

  // v2.4：代理通道面板（独立 IP 状态一眼可见）
  renderDetailProxy(profile);

  // 详情页启动按钮状态（v2.6 需求9：无需退出详情即可启动）
  const launchBtn = $('#btn-detail-launch');
  if (launchBtn) {
    const running = runningProfiles.has(profile.id);
    launchBtn.disabled = running;
    launchBtn.textContent = running ? '● 运行中' : '▶ 启动环境';
    launchBtn.style.opacity = running ? '0.65' : '';
  }
  if (window.MirageI18n) window.MirageI18n.apply($('#view-detail'));
}

// ---- 确认弹窗 ----
function showConfirm(title, message, callback, okText) {
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  const okBtn = $('#btn-confirm-ok');
  if (okBtn) okBtn.textContent = okText || '确认';
  confirmCallback = callback;
  $('#confirm-modal').classList.remove('hidden');
}

// ---- 降级确认弹窗（v2.5.0：绝不静默切换；用户确认并可选节点）----
function closeFallbackModal() {
  $('#fallback-modal').classList.add('hidden');
  fallbackCtx = null;
}

/**
 * 代理/节点不可用时统一入口：
 *   - 自动降级开关开启：探测候选并弹窗，用户选择 + 确认后才切换，然后重试原操作；
 *   - 开关关闭（默认）：不自动切换，只告知失败并让用户手动选择节点/代理。
 */
async function handleFallback(profileId, result, retryFn) {
  const r = result || {};
  const profile = profileList.find(p => p.id === profileId);
  const px = (profile && profile.proxy) || {};
  const entry = (px.pool && px.pool[0]) || null;
  let kind = r.kind || (r.mode === 'core' ? 'core' : '');
  if (!kind) kind = (px.channel && px.channel.kind === 'core') || (entry && entry.source === 'subscription') ? 'core' : 'plain';
  const autoOn = appSettings.autoFallbackEnabled === true;
  const modal = $('#fallback-modal');
  const title = $('#fallback-title');
  const msg = $('#fallback-message');
  const selWrap = $('#fallback-select-wrap');
  const sel = $('#fallback-select');
  const hint = $('#fallback-hint');
  const resEl = $('#fallback-result');
  const okBtn = $('#btn-fallback-ok');
  const cancelBtn = $('#btn-fallback-cancel');
  resEl.innerHTML = '';
  selWrap.classList.add('hidden');
  sel.innerHTML = '';
  title.textContent = kind === 'core' ? '节点不可用' : '代理不可用';
  msg.innerHTML = '<b>' + esc(r.failedNode || (r.activeProxy && r.activeProxy.node) || '当前选择的节点/代理') + '</b> 当前不可用。' +
    (r.error ? '<br><span style="color:var(--danger);font-size:12px;">' + esc(r.error) + '</span>' : '');
  okBtn.classList.remove('hidden');
  okBtn.disabled = false;
  modal.classList.remove('hidden');

  if (!autoOn) {
    // 开关关闭：不自动降级，不探测候选，仅提供手动入口
    fallbackCtx = { mode: 'manual', profileId, kind };
    okBtn.textContent = kind === 'core' ? '手动选择节点' : '去代理池选择';
    cancelBtn.textContent = '取消';
    hint.innerHTML = '「自动降级可用节点」当前为<b>关闭</b>状态（可在 设置 → 常规 中开启）。程序不会自动切换到其他节点/代理，也不会修改你已选好的配置。';
    return;
  }

  // 开关开启：获取候选（带探活延迟），弹窗确认 + 由用户选择目标
  let candidates = [];
  hint.textContent = '正在探测可用候选节点…';
  okBtn.disabled = true;
  try {
    const fr = await api.invoke('profiles:fallbackCandidates', profileId);
    if (fr && fr.ok) { candidates = fr.candidates || []; if (fr.kind) kind = fr.kind; }
  } catch (e) {}
  if (!candidates.length && Array.isArray(r.candidates)) candidates = r.candidates.slice();
  if (!candidates.length) {
    fallbackCtx = { mode: 'manual', profileId, kind };
    okBtn.disabled = false;
    okBtn.textContent = kind === 'core' ? '手动选择节点' : '去代理池选择';
    cancelBtn.textContent = '取消';
    hint.textContent = '没有探测到可用的替代节点/代理。你可以手动选择其他节点，或稍后重试。';
    return;
  }
  fallbackCtx = { mode: 'auto', profileId, kind, candidates, retry: retryFn };
  okBtn.disabled = false;
  okBtn.textContent = '确认降级并切换';
  cancelBtn.textContent = '取消';
  selWrap.classList.remove('hidden');
  sel.innerHTML = candidates.map((c, i) => {
    const lat = c.latency == null ? null : c.latency;
    const latTxt = lat == null ? '' : (lat >= 0 ? '✓ ' + lat + 'ms · ' : '✗ 超时 · ');
    if (kind === 'core') {
      return '<option value="' + i + '">' + esc(latTxt + c.node + (c.region ? ' [' + regionLabel(c.region) + ']' : '') + (c.usedByOthers ? ' · 其他环境在用' : '')) + '</option>';
    }
    return '<option value="' + i + '">' + esc(latTxt + (c.name || (c.host + ':' + c.port)) + ' · ' + c.host + ':' + c.port + (c.region ? ' [' + regionLabel(c.region) + ']' : '') + (c.source === 'subscription' ? ' · 订阅' : ' · 免费')) + '</option>';
  }).join('');
  hint.innerHTML = '确认后将切换到你选择的' + (kind === 'core' ? '节点' : '代理') + '并立即重试。原配置会更新为你本次确认的选择，不存在静默切换。';
}

async function confirmFallback() {
  if (!fallbackCtx) return;
  const ctx = fallbackCtx;
  const okBtn = $('#btn-fallback-ok');
  const resEl = $('#fallback-result');
  if (ctx.mode === 'manual') {
    closeFallbackModal();
    if (ctx.kind === 'core') {
      openNodeModal(ctx.profileId);
    } else {
      $('#settings-modal').classList.remove('hidden');
      const tab = document.querySelector('.settings-tab[data-tab="proxypool"]');
      if (tab) tab.click();
      if (typeof loadProxyPool === 'function') loadProxyPool();
      toast('请在代理池中选择/更换代理后重新启动环境');
    }
    return;
  }
  const sel = $('#fallback-select');
  const cand = ctx.candidates[sel.selectedIndex];
  if (!cand) return;
  okBtn.disabled = true; okBtn.textContent = '切换中…';
  resEl.innerHTML = '<span style="color:var(--text-dim);">正在验证并切换，请稍候…</span>';
  try {
    const payload = ctx.kind === 'core' ? { kind: 'core', node: cand.node } : { kind: 'plain', host: cand.host, port: cand.port };
    const r = await api.invoke('profiles:applyFallback', ctx.profileId, payload);
    if (r && r.ok) {
      if (r.profile) {
        const idx = profileList.findIndex(x => x.id === ctx.profileId);
        if (idx >= 0) profileList[idx] = r.profile;
      }
      proxyStatus[ctx.profileId] = {
        mode: ctx.kind === 'core' ? 'core' : 'pool', usable: true,
        egressIp: r.egressIp || '', node: r.node || '', region: r.region || '', detail: null
      };
      const retry = ctx.retry;
      closeFallbackModal();
      renderList();
      if (selectedProfileId === ctx.profileId && r.profile) renderDetail(r.profile);
      toast('✓ 已切换到 ' + (r.node || cand.node || cand.name || '') + (r.egressIp ? '，出口 IP ' + r.egressIp : ''), 'ok');
      if (typeof retry === 'function') setTimeout(() => { retry(); }, 150);
    } else {
      resEl.innerHTML = '<span style="color:var(--danger);">✗ ' + esc((r && r.error) || '切换失败') + '</span>';
      okBtn.disabled = false; okBtn.textContent = '确认降级并切换';
    }
  } catch (e) {
    resEl.innerHTML = '<span style="color:var(--danger);">✗ 切换异常：' + esc(String(e)) + '</span>';
    okBtn.disabled = false; okBtn.textContent = '确认降级并切换';
  }
}

// ---- 核实弹窗 ----
function showVerifyResult(result, profile) {
  const titleEl = $('#verify-title'); if (titleEl) titleEl.textContent = '环境切换核实';
  const body = $('#verify-body');
  const v = result.verifyDetails;
  if (!v) {
    body.innerHTML = '<p>\u73af\u5883\u5207\u6362\u5b8c\u6210\uff0c\u8bf7\u624b\u52a8\u9a8c\u8bc1\u3002</p>';
  } else if (v.matched) {
    body.innerHTML =
      '<div class="verify-row"><span class="v-label">\u72b6\u6001</span><span class="v-ok">\u2713 \u6307\u7eb9\u6ce8\u5165\u9a8c\u8bc1\u901a\u8fc7</span></div>' +
      '<div class="verify-row"><span class="v-label">\u73af\u5883</span><span class="v-value">' + esc(profile.name) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u673a\u5668\u7801</span><span class="v-value">' + esc(short(profile.machineId, 20)) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u5e73\u53f0</span><span class="v-value">' + esc(v.actual.platform) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">CPU \u6838\u5fc3</span><span class="v-value">' + v.actual.hw + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u65f6\u533a</span><span class="v-value">' + esc(tzToCn(v.actual.tz)) + '</span></div>';
  } else {
    body.innerHTML =
      '<div class="verify-row"><span class="v-label">\u72b6\u6001</span><span class="v-fail">\u2717 \u6307\u7eb9\u6ce8\u5165\u53ef\u80fd\u672a\u751f\u6548</span></div>' +
      '<div class="verify-row"><span class="v-label">\u5b9e\u9645\u5e73\u53f0</span><span class="v-value">' + esc(v.actual.platform) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u671f\u671b\u5e73\u53f0</span><span class="v-value">' + esc(v.expected.platform) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u5b9e\u9645\u65f6\u533a</span><span class="v-value">' + esc(tzToCn(v.actual.tz)) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u671f\u671b\u65f6\u533a</span><span class="v-value">' + esc(tzToCn(v.expected.tz)) + '</span></div>';
  }
  $('#verify-modal').classList.remove('hidden');
}

// ---- 指纹检测中心结果（v2.2.5，主动检测）----
function showFpCheckResult(r) {
  const titleEl = $('#verify-title'); if (titleEl) titleEl.textContent = '指纹检测结果';
  const body = $('#verify-body');
  if (!r.ok) {
    body.innerHTML = '<div class="verify-row"><span class="v-label">\u72b6\u6001</span><span class="v-fail">\u2717 ' + esc(r.error || '\u68c0\u6d4b\u5931\u8d25') + '</span></div>';
  } else if (r.matched) {
    body.innerHTML =
      '<div class="verify-row"><span class="v-label">\u72b6\u6001</span><span class="v-ok">\u2713 \u6307\u7eb9\u6ce8\u5165\u9a8c\u8bc1\u901a\u8fc7\uff0812 \u9879\u5168\u5339\u914d\uff09</span></div>' +
      '<div class="verify-row"><span class="v-label">\u73af\u5883</span><span class="v-value">' + esc(r.name || '') + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u5e73\u53f0</span><span class="v-value">' + esc(r.actual.platform) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">CPU \u6838\u5fc3</span><span class="v-value">' + r.actual.hw + ' \u6838</span></div>' +
      '<div class="verify-row"><span class="v-label">\u5185\u5b58</span><span class="v-value">' + r.actual.dm + ' GB</span></div>' +
      '<div class="verify-row"><span class="v-label">\u65f6\u533a</span><span class="v-value">' + esc(tzToCn(r.actual.tz)) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u8bed\u8a00</span><span class="v-value">' + esc(r.actual.lang) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">\u5c4f\u5e55</span><span class="v-value">' + r.actual.sw + '\u00d7' + r.actual.sh + ' (DPR ' + r.actual.dpr + ')</span></div>' +
      '<div class="verify-row"><span class="v-label">WebGL</span><span class="v-value">' + esc(short(r.actual.glr, 40)) + '</span></div>' +
      '<div class="verify-row"><span class="v-label">Canvas \u6307\u7eb9</span><span class="v-value">' + esc(r.actual.canvasFp || 'N/A') + '</span></div>' +
      '<div class="verify-row"><span class="v-label">webdriver</span><span class="v-value">' + (r.actual.wd === false ? 'false \u2713' : '\u26a0 ' + r.actual.wd) + '</span></div>';
  } else {
    const names = { platform: '\u5e73\u53f0', hardwareConcurrency: 'CPU', deviceMemory: '\u5185\u5b58', timezone: '\u65f6\u533a', language: '\u8bed\u8a00', webdriver: 'webdriver', screenW: '\u5c4f\u5bbd', screenH: '\u5c4f\u9ad8', dpr: 'DPR', webglVendor: 'WebGL\u5382\u5546', webglRenderer: 'WebGL\u6e32\u67d3\u5668' };
    let html = '<div class="verify-row"><span class="v-label">\u72b6\u6001</span><span class="v-fail">\u2717 \u6709 ' + (r.mismatches || []).length + ' \u9879\u4e0d\u5339\u914d</span></div>' +
      '<div class="verify-row"><span class="v-label">\u73af\u5883</span><span class="v-value">' + esc(r.name || '') + '</span></div>';
    (r.mismatches || []).forEach(k => {
      html += '<div class="verify-row"><span class="v-label">' + (names[k] || k) + '</span><span class="v-fail">\u2717 \u4e0d\u5339\u914d</span></div>';
    });
    body.innerHTML = html;
  }
  $('#verify-modal').classList.remove('hidden');
}

// ---- v3.0 指纹体检报告（30+ 项逐项比对）----
function showFpAuditResult(r) {
  const titleEl = $('#verify-title'); if (titleEl) titleEl.textContent = '指纹体检报告';
  const body = $('#verify-body');
  if (!body) return;
  if (!r || !r.ok) {
    body.innerHTML = '<div class="audit-item fail"><span class="audit-dot">✗</span><span class="audit-key">体检失败</span><span class="audit-vals">' + esc((r && r.error) || '未知错误') + '</span></div>';
    $('#verify-modal').classList.remove('hidden');
    return;
  }
  const checks = Array.isArray(r.checks) ? r.checks : [];
  const failed = checks.filter(c => !c.ok && !c.skipped);
  const skipped = checks.filter(c => c.skipped);
  const passed = checks.filter(c => c.ok && !c.skipped);
  const scoreCls = r.score >= 90 ? '' : (r.score >= 75 ? 'warn' : 'fail');
  const groupHtml = (title, list, cls) => {
    if (!list.length) return '';
    return '<div class="audit-group-title">' + title + '（' + list.length + '）</div>' + list.map(c => {
      const exp = c.expected == null ? '' : String(c.expected);
      const act = c.actual == null ? '' : String(c.actual);
      const dot = cls === 'ok' ? '✓' : (cls === 'fail' ? '✗' : '–');
      return '<div class="audit-item ' + cls + '" title="期望：' + esc(exp) + '&#10;实际：' + esc(act) + '">' +
        '<span class="audit-dot">' + dot + '</span>' +
        '<span class="audit-key">' + esc(c.label || c.key) + '</span>' +
        '<span class="audit-vals">期望 <b>' + esc(short(exp, 70)) + '</b> · 实际 <b>' + esc(short(act, 90)) + '</b></span>' +
        '</div>';
    }).join('');
  };
  let html = '<div class="audit-summary">' +
    '<div class="audit-score ' + scoreCls + '">' + r.score + '<span style="font-size:13px"> 分</span></div>' +
    '<div class="audit-meta">' +
      '<div class="audit-meta-title">' + esc(r.name || '当前环境') + ' · ' + (r.passed || 0) + ' / ' + (r.total || 0) + ' 项通过</div>' +
      '<div class="audit-meta-sub">' + (failed.length ? ('发现 ' + failed.length + ' 项不一致：' + esc(failed.map(c => c.label || c.key).join('、'))) : '全部关键指纹项与环境配置一致') +
        (skipped.length ? ('；' + skipped.length + ' 项因当前环境不支持而跳过') : '') + '</div>' +
      '<div class="audit-bar"><i style="width:' + Math.max(0, Math.min(100, r.score || 0)) + '%"></i></div>' +
    '</div>' +
  '</div>';
  html += groupHtml('不一致项', failed, 'fail');
  html += groupHtml('已通过项', passed, 'ok');
  html += groupHtml('跳过项', skipped, 'skip');
  body.innerHTML = html;
  $('#verify-modal').classList.remove('hidden');
}

// ---- v3.0 批量操作 ----
async function batchLaunchSelected() {
  const ids = [...selectedIds].filter(id => !runningProfiles.has(id));
  if (!ids.length) { toast('所选环境均已在运行或未选择', 'err'); return; }
  let placement = { unified: false };
  try {
    placement = await decideLaunchPlacement(ids.length);
    if (!placement) return;
  } catch (e) { placement = { unified: false }; }
  const launchOpts = placement.unified ? { unified: true } : undefined;
  let ok = 0, fail = 0; const errs = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const p = profileList.find(x => x.id === id);
    if (!p) continue;
    toast('批量启动 (' + (i + 1) + '/' + ids.length + ')：' + short(p.name, 16) + '…');
    try {
      const r = await api.invoke('chrome:launch', id, launchOpts);
      if (r && r.ok) {
        ok++;
        runningProfiles.add(id);
        if (r.profile) { const idx = profileList.findIndex(x => x.id === id); if (idx >= 0) profileList[idx] = r.profile; }
        if (r.egressIp) {
          proxyStatus[id] = {
            mode: (r.activeProxy && r.activeProxy.mode) || 'pool', usable: true, egressIp: r.egressIp,
            localIp: r.localIp || '', node: (r.activeProxy && r.activeProxy.node) || '',
            region: (r.activeProxy && r.activeProxy.region) || '', detail: null
          };
        }
      } else {
        fail++;
        errs.push(p.name + '：' + ((r && r.error) || '启动失败'));
      }
    } catch (e) { fail++; errs.push(p.name + '：' + String(e)); }
    updateBatchBar();
  }
  renderList();
  toast('批量启动完成：成功 ' + ok + ' 个' + (fail ? ('，失败 ' + fail + ' 个（' + short(errs[0] || '', 40) + '）') : ''), fail ? 'err' : 'ok');
}

async function batchCloseSelected() {
  const ids = [...selectedIds].filter(id => runningProfiles.has(id));
  if (!ids.length) { toast('所选环境中没有正在运行的环境', 'err'); return; }
  let ok = 0;
  for (let i = 0; i < ids.length; i++) {
    try { await api.invoke('chrome:close', ids[i]); ok++; } catch (e) {}
    runningProfiles.delete(ids[i]);
  }
  renderList();
  if (selectedProfileId) { const p = profileList.find(x => x.id === selectedProfileId); if (p) renderDetail(p); }
  toast('已关闭 ' + ok + ' 个运行中的环境', 'ok');
}

// ---- v3.0 备份与迁移 ----
function setBackupResult(msg, cls) {
  const el = $('#backup-result');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'backup-result' + (cls ? ' ' + cls : '');
}
function refreshBackupModal() {
  const n = selectedIds.size;
  const selBtn = $('#btn-backup-export-selected');
  if (selBtn) {
    selBtn.disabled = n === 0;
    selBtn.textContent = n ? ('仅导出已选环境 (' + n + ')') : '仅导出已选环境';
  }
}
function openBackupModal() {
  setBackupResult('');
  refreshBackupModal();
  $('#backup-modal').classList.remove('hidden');
}
function closeBackupModal() { $('#backup-modal').classList.add('hidden'); }

async function doBackupExport(onlySelected) {
  const password = String(($('#backup-password') || {}).value || '');
  const includeProxyPool = !!($('#backup-include-pool') && $('#backup-include-pool').checked);
  const profileIds = onlySelected ? [...selectedIds] : undefined;
  if (onlySelected && (!profileIds || !profileIds.length)) { setBackupResult('请先勾选要导出的环境', 'err'); return; }
  const btns = [$('#btn-backup-export-all'), $('#btn-backup-export-selected')];
  btns.forEach(b => { if (b) b.disabled = true; });
  setBackupResult('正在生成备份并等待选择保存位置…');
  try {
    const r = await api.invoke('backup:export', { password, includeProxyPool, profileIds });
    if (r && r.canceled) { setBackupResult('已取消导出'); return; }
    if (r && r.ok) {
      setBackupResult('✓ 已导出 ' + r.count + ' 个环境' + (r.proxyPoolCount ? ('、代理池 ' + r.proxyPoolCount + ' 条') : '') +
        (r.encrypted ? '（已加密）' : '（未加密，请妥善保管）') + '\n保存位置：' + r.path, 'ok');
      toast('已导出 ' + r.count + ' 个环境备份', 'ok');
    } else {
      setBackupResult('✗ 导出失败：' + ((r && r.error) || '未知错误'), 'err');
    }
  } catch (e) { setBackupResult('✗ 导出异常：' + String(e), 'err'); }
  refreshBackupModal();
}

async function doBackupImport() {
  const password = String(($('#backup-password') || {}).value || '');
  const regenerate = !!($('#backup-regenerate') && $('#backup-regenerate').checked);
  const btn = $('#btn-backup-import');
  if (btn) { btn.disabled = true; btn.textContent = '选择文件并导入…'; }
  setBackupResult('请选择 .miragebak 备份文件…');
  try {
    const r = await api.invoke('backup:import', { password, regenerate });
    if (r && r.canceled) { setBackupResult('已取消导入'); }
    else if (r && r.ok) {
      setBackupResult('✓ 已导入 ' + r.imported + ' 个新环境' + (r.proxyAdded ? ('，新增代理池 ' + r.proxyAdded + ' 条') : '') + '\n提示：为保护凭据，备份不包含代理密码。若环境使用需认证的手动代理，请选中环境后在「设置 → 常规 → 手动代理」重新填写密码并应用。', 'ok');
      toast('已导入 ' + r.imported + ' 个环境', 'ok');
      selectedIds.clear();
      await loadProfiles();
      // 若当前正在查看详情，刷新环境可能已变化
      renderList();
    } else {
      setBackupResult('✗ 导入失败：' + ((r && r.error) || '未知错误') + (r && r.needPassword ? '（请输入正确的备份口令）' : ''), 'err');
      if (r && r.needPassword) { const pw = $('#backup-password'); if (pw) pw.focus(); }
    }
  } catch (e) { setBackupResult('✗ 导入异常：' + String(e), 'err'); }
  if (btn) { btn.disabled = false; btn.textContent = '选择备份文件并导入'; }
}

// ---- v3.0 环境工具：复制环境 / Cookie 管理 ----
async function duplicateSelectedProfile(id) {
  if (!id) { toast('无当前环境', 'err'); return; }
  const btn = $('#btn-detail-duplicate');
  if (btn) btn.disabled = true;
  try {
    const r = await api.invoke('profiles:duplicate', id);
    if (r && r.ok && r.profile) {
      toast('已复制为「' + r.profile.name + '」，新环境使用全新机器码', 'ok');
      await loadProfiles();
      const cur = profileList.find(x => x.id === id);
      if (cur && selectedProfileId === id) renderDetail(cur);
    } else {
      toast('复制失败：' + ((r && r.error) || '未知错误'), 'err');
    }
  } catch (e) { toast('复制异常：' + String(e), 'err'); }
  if (btn) btn.disabled = false;
}

async function exportCookiesFor(id) {
  if (!id) { toast('无当前环境', 'err'); return; }
  if (!runningProfiles.has(id)) { toast('请先启动该环境，再导出 Cookie', 'err'); return; }
  const btn = $('#btn-cookies-export');
  if (btn) btn.disabled = true;
  try {
    const r = await api.invoke('chrome:cookiesExport', id);
    if (r && r.canceled) return;
    if (r && r.ok) {
      if (r.count) toast('✓ 已导出 ' + r.count + ' 条 Cookie', 'ok');
      else toast(r.message || '当前环境没有 Cookie 可导出');
    } else toast('导出失败：' + ((r && r.error) || '未知错误'), 'err');
  } catch (e) { toast('导出异常：' + String(e), 'err'); }
  if (btn) btn.disabled = false;
}

async function importCookiesFor(id) {
  if (!id) { toast('无当前环境', 'err'); return; }
  if (!runningProfiles.has(id)) { toast('请先启动该环境，再导入 Cookie', 'err'); return; }
  const btn = $('#btn-cookies-import');
  if (btn) btn.disabled = true;
  try {
    const r = await api.invoke('chrome:cookiesImport', id);
    if (r && r.canceled) return;
    if (r && r.ok) {
      toast('✓ Cookie 导入完成：成功 ' + r.imported + ' / ' + r.total + ' 条' + (r.failed ? ('，失败 ' + r.failed + ' 条') : ''), r.failed ? 'err' : 'ok');
      if (r.errors && r.errors.length) setTimeout(() => toast('部分失败：' + short(r.errors[0], 60), 'err'), 900);
    } else toast('导入失败：' + ((r && r.error) || '未知错误') + (r && r.errors && r.errors[0] ? '（' + short(r.errors[0], 50) + '）' : ''), 'err');
  } catch (e) { toast('导入异常：' + String(e), 'err'); }
  if (btn) btn.disabled = false;
}

function clearCookiesFor(id) {
  if (!id) { toast('无当前环境', 'err'); return; }
  if (!runningProfiles.has(id)) { toast('请先启动该环境，再清除 Cookie', 'err'); return; }
  const p = profileList.find(x => x.id === id);
  showConfirm('清除 Cookie', '确定要清除「' + ((p && p.name) || '当前环境') + '」的全部 Cookie 吗？清除后已登录的网站需要重新登录。', async () => {
    try {
      const r = await api.invoke('chrome:cookiesClear', id);
      if (r && r.ok) toast('✓ 已清除当前环境全部 Cookie', 'ok');
      else toast('清除失败：' + ((r && r.error) || '未知错误'), 'err');
    } catch (e) { toast('清除异常：' + String(e), 'err'); }
  }, '清除 Cookie');
}

// ---- 设置 ----
async function loadSettings() {
  try {
    const s = await api.invoke('settings:get');
    appSettings = s || {};
    const uiLang = appSettings.uiLanguage || ((appSettings.defaultLanguage && appSettings.defaultLanguage !== 'auto') ? appSettings.defaultLanguage : 'zh-CN');
    $('#set-theme').value = s.theme || 'auto';
    $('#set-language').value = ['zh-CN', 'zh-TW', 'en-US', 'ja', 'ko', 'de', 'fr', 'es', 'ru'].includes(uiLang) ? uiLang : 'zh-CN';
    $('#set-close-action').value = s.closeAction || 'ask';
    const lmSel = $('#set-multi-env-mode');
    if (lmSel) lmSel.value = (s.multiEnvOpenMode === 'separate' || s.multiEnvOpenMode === 'unified') ? s.multiEnvOpenMode : 'ask';
    $('#set-timezone').value = s.defaultTimezone || 'auto';
    $('#set-proxy-mode').value = s.proxyMode || 'none';
    $('#set-net-test-host').value = s.netTestHost || 'example.com';
    // 自动降级可用节点（默认关闭）
    const afEl = $('#set-auto-fallback');
    if (afEl) afEl.checked = s.autoFallbackEnabled === true;
    // 定时自动同步
    $('#set-auto-sync').checked = s.autoSyncEnabled !== false;
    $('#set-auto-sync-interval').value = String(parseInt(s.autoSyncInterval) || 30);
    // 显示/隐藏代理联动区
    updateProxyModeUI(s.proxyMode || 'none');
    // 加载手动代理
    if (s.manualProxy) {
      $('#manual-scheme').value = s.manualProxy.scheme || 'http';
      $('#manual-host').value = s.manualProxy.host || '';
      $('#manual-port').value = s.manualProxy.port || '';
      $('#manual-user').value = s.manualProxy.username || '';
      $('#manual-pass').value = s.manualProxy.password || '';
    }
  } catch (e) {}

  // Chrome 检测
  try {
    const check = await api.invoke('chrome:check');
    $('#chrome-status-text').textContent = check.available ? '\u2713 \u5df2\u5c31\u7eea' : '\u2717 \u672a\u68c0\u6d4b\u5230';
    $('#chrome-path-text').textContent = check.path || '-';
    $('#chrome-version-text').textContent = check.version || '-';
  } catch (e) {}

  // 代理池
  await loadProxyPool();
  if (window.MirageI18n) window.MirageI18n.apply($('#settings-modal'));
}

function updateProxyModeUI(mode) {
  const manualSection = $('#manual-proxy-section');
  const poolHint = $('#pool-proxy-hint');
  manualSection.classList.toggle('hidden', mode !== 'manual');
  poolHint.classList.toggle('hidden', mode !== 'ai' && mode !== 'pool');
}

function initSettings() {
  // 设置变更自动保存
  ['set-theme', 'set-language', 'set-timezone', 'set-proxy-mode', 'set-net-test-host', 'set-close-action', 'set-multi-env-mode'].forEach(id => {
    $('#' + id).addEventListener('change', async (e) => {
      const key = { 'set-theme': 'theme', 'set-language': 'uiLanguage', 'set-timezone': 'defaultTimezone', 'set-proxy-mode': 'proxyMode', 'set-net-test-host': 'netTestHost', 'set-close-action': 'closeAction', 'set-multi-env-mode': 'multiEnvOpenMode' }[id];
      const s = await api.invoke('settings:get');
      const saved = await api.invoke('settings:set', Object.assign(s, { [key]: e.target.value }));
      appSettings = saved || appSettings;
      if (key === 'theme') applyTheme(e.target.value);
      if (key === 'proxyMode') updateProxyModeUI(e.target.value);
      if (key === 'uiLanguage') {
        // v2.6（需求10）：界面语言真实生效（立即翻译整个界面）
        appSettings.uiLanguage = e.target.value;
        applyUiLanguage(e.target.value);
        if (window.MirageI18n) window.MirageI18n.apply($('#settings-modal'));
        toast({ 'zh-CN': '界面语言已切换为简体中文', 'zh-TW': '介面語言已切換為繁體中文', 'en-US': 'Interface language switched to English', 'ja': '表示言語を日本語に切り替えました', 'ko': '인터페이스 언어가 한국어로 변경되었습니다', 'de': 'Oberflächensprache auf Deutsch umgestellt', 'fr': 'Langue de l\'interface : français', 'es': 'Idioma de la interfaz: español', 'ru': 'Язык интерфейса: русский' }[e.target.value] || '界面语言已切换', 'ok');
        return;
      }
      if (key === 'closeAction') {
        toast(e.target.value === 'ask' ? '关闭行为：每次询问' : (e.target.value === 'minimize' ? '关闭行为：最小化到后台（托盘）' : '关闭行为：彻底退出应用'), 'ok');
        return;
      }
      if (key === 'multiEnvOpenMode') {
        toast(e.target.value === 'ask' ? '多环境打开方式：每次询问' : (e.target.value === 'separate' ? '多环境打开方式：每个环境独立窗口' : '多环境打开方式：统一窗口管理（第二个环境起自动合并）'), 'ok');
        return;
      }
      toast('\u8bbe\u7f6e\u5df2\u4fdd\u5b58', 'ok');
    });
  });

  // 自动降级可用节点开关（默认关闭；开启后降级仍需弹窗确认并可选节点）
  const afEl = $('#set-auto-fallback');
  if (afEl) {
    afEl.addEventListener('change', async (e) => {
      const s = await api.invoke('settings:get');
      s.autoFallbackEnabled = e.target.checked === true;
      appSettings = await api.invoke('settings:set', s);
      toast(e.target.checked
        ? '已开启自动降级：节点不可用时会弹窗确认并可选节点（不会静默切换）'
        : '已关闭自动降级：节点不可用时不自动寻找替代，仅提示失败', 'ok');
    });
  }

  // 定时自动同步开关
  $('#set-auto-sync').addEventListener('change', async (e) => {
    const s = await api.invoke('settings:get');
    await api.invoke('settings:set', Object.assign(s, { autoSyncEnabled: e.target.checked }));
    toast(e.target.checked ? '\u5b9a\u65f6\u81ea\u52a8\u540c\u6b65\u5df2\u5f00\u542f' : '\u5b9a\u65f6\u81ea\u52a8\u540c\u6b65\u5df2\u5173\u95ed', 'ok');
  });
  $('#set-auto-sync-interval').addEventListener('change', async (e) => {
    const s = await api.invoke('settings:get');
    await api.invoke('settings:set', Object.assign(s, { autoSyncInterval: parseInt(e.target.value) || 30 }));
    toast('\u540c\u6b65\u95f4\u9694\u5df2\u4fdd\u5b58', 'ok');
  });

  // 手动代理保存/测试
  $('#btn-manual-save').addEventListener('click', async () => {
    const proxy = {
      scheme: $('#manual-scheme').value,
      host: $('#manual-host').value.trim(),
      port: parseInt($('#manual-port').value) || 0,
      username: $('#manual-user').value.trim(),
      password: $('#manual-pass').value
    };
    if (!proxy.host || !proxy.port) { toast('\u8bf7\u586b\u5199\u5b8c\u6574\u7684 IP \u5730\u5740\u548c\u7aef\u53e3', 'err'); return; }
    const s = await api.invoke('settings:get');
    await api.invoke('settings:set', Object.assign(s, { manualProxy: proxy }));

    // v2.4：保存必须真正应用到环境（之前只存设置没有环境使用 → 用户以为配了代理却仍直连）
    let target = selectedProfileId;
    if (!target) {
      const list = profileList.filter(x => !x.ephemeral);
      if (!list.length) { toast('\u8fd8\u6ca1\u6709\u73af\u5883\uff0c\u8bf7\u5148\u65b0\u5efa\u73af\u5883\u518d\u5e94\u7528\u4ee3\u7406', 'err'); return; }
      if (!confirm('\u5f53\u524d\u6ca1\u6709\u9009\u4e2d\u73af\u5883\u3002\n\n\u662f\u5426\u628a\u8fd9\u4e2a\u4ee3\u7406\u5e94\u7528\u5230\u5168\u90e8 ' + list.length + ' \u4e2a\u73af\u5883\uff1f\n\uff08\u5e94\u7528\u5230\u5168\u90e8\u4f1a\u8ba9\u5b83\u4eec\u5171\u7528\u540c\u4e00\u4e2a IP\uff09')) {
        toast('\u4ee3\u7406\u5df2\u4fdd\u5b58\u5230\u8bbe\u7f6e\uff0c\u4f46\u672a\u5e94\u7528\u5230\u73af\u5883', 'err');
        return;
      }
      target = null; // null = 全部环境
    }
    const resEl = $('#manual-test-result');
    if (resEl) { resEl.style.color = 'var(--text-dim)'; resEl.textContent = '\u6b63\u5728\u9a8c\u8bc1\u51fa\u53e3 IP\u2026'; }
    const r = await api.invoke('profiles:applyManualProxy', target, proxy);
    if (r.ok) {
      toast('\u2713 \u624b\u52a8\u4ee3\u7406\u5df2\u751f\u6548\uff1a\u51fa\u53e3 IP ' + r.egressIp + '\uff08\u672c\u673a ' + (r.localIp || '?') + '\uff09' +
        (r.restarted && r.restarted.length ? '\uff0c\u5df2\u91cd\u542f ' + r.restarted.length + ' \u4e2a\u73af\u5883' : ''), 'ok');
      if (resEl) { resEl.style.color = '#6afa6a'; resEl.textContent = '\u2713 \u51fa\u53e3 IP ' + r.egressIp; }
      await loadProfiles();
      if (selectedProfileId) {
        const pp = profileList.find(x => x.id === selectedProfileId);
        if (pp) renderDetail(pp);
      }
    } else {
      toast('\u2717 ' + (r.error || '\u5e94\u7528\u5931\u8d25'), 'err');
      if (resEl) { resEl.style.color = '#ff8888'; resEl.textContent = '\u2717 ' + (r.error || '\u5e94\u7528\u5931\u8d25'); }
    }
  });
  $('#btn-manual-test').addEventListener('click', async () => {
    const proxy = {
      scheme: $('#manual-scheme').value || 'http',
      host: $('#manual-host').value.trim(),
      port: parseInt($('#manual-port').value) || 0,
      username: $('#manual-user').value.trim(),
      password: $('#manual-pass').value
    };
    if (!proxy.host) { $('#manual-test-result').textContent = '\u8bf7\u586b\u5199IP'; return; }
    $('#manual-test-result').textContent = '\u6d4b\u8bd5\u4e2d\u2026';
    const r = await api.invoke('proxypool:test', proxy);
    $('#manual-test-result').textContent = r.ok ? '\u2713 \u8fde\u901a (' + (r.latency || 0) + 'ms)' : '\u2717 \u5931\u8d25';
    $('#manual-test-result').style.color = r.ok ? '#6afa6a' : 'var(--danger)';
  });

  // 前往代理池
  $('#btn-goto-pool').addEventListener('click', () => {
    $('.settings-tab[data-tab="proxypool"]').click();
  });

  // Google Chrome 内核检测 / 手动选择路径 / 重新检测 / 下载安装
  if ($('#btn-chrome-download')) $('#btn-chrome-download').addEventListener('click', () => api.invoke('chrome:openDownload'));
  if ($('#btn-chrome-select')) $('#btn-chrome-select').addEventListener('click', async () => {
    const r = await api.invoke('chrome:selectPath');
    if (r.ok) {
      toast('Chrome 路径已设置: ' + r.path, 'ok');
      if ($('#chrome-path-text')) $('#chrome-path-text').textContent = r.path;
      if (r.version && $('#chrome-version-text')) $('#chrome-version-text').textContent = r.version;
      if ($('#chrome-status-text')) $('#chrome-status-text').textContent = '✓ 已就绪';
      if ($('#chrome-warn')) $('#chrome-warn').classList.add('hidden');
      loadSettings();
    } else if (!r.cancelled) {
      toast(r.error || 'Chrome 路径设置失败', 'err');
    }
  });
  if ($('#btn-chrome-redetect')) $('#btn-chrome-redetect').addEventListener('click', async () => {
    const r = await api.invoke('chrome:redetect');
    if (r.ok) { toast('已检测到 Google Chrome：' + (r.version || ''), 'ok'); }
    else { toast(r.error || '未检测到 Google Chrome，请安装或手动选择 chrome.exe', 'err'); }
    loadSettings();
  });

  // 代理池 —— 手动添加：同步打开独立弹窗，不再先 push 空 host 再写整池
  initManualProxyModal();
  $('#btn-pool-add').addEventListener('click', () => {
    try {
      openManualProxyModal();
    } catch (e) {
      toast('添加代理失败：' + ((e && e.message) || e), 'err');
    }
  });

  // ---- 导入订阅（v2.3.0）----
  $('#btn-pool-subscribe').addEventListener('click', () => {
    subscribeParsed = null;
    $('#subscribe-url').value = '';
    $('#subscribe-result').innerHTML = '';
    if ($('#subscribe-content')) $('#subscribe-content').value = '';
    $('#btn-subscribe-import').disabled = true;
    $('#subscribe-modal').classList.remove('hidden');
  });
  $('#btn-subscribe-close').addEventListener('click', () => $('#subscribe-modal').classList.add('hidden'));
  $('#btn-subscribe-cancel').addEventListener('click', () => $('#subscribe-modal').classList.add('hidden'));

  // 内核节点切换弹窗
  $('#btn-core-node-close').addEventListener('click', () => $('#core-node-modal').classList.add('hidden'));
  $('#btn-core-node-cancel').addEventListener('click', () => $('#core-node-modal').classList.add('hidden'));

  // 从剪贴板粘贴订阅链接
  $('#btn-subscribe-paste').addEventListener('click', async () => {
    try {
      const r = await api.invoke('util:readClipboard');
      const t = (r && r.text) || '';
      if (/^https?:\/\//.test(t)) {
        $('#subscribe-url').value = t;
        toast('已从剪贴板粘贴订阅链接', 'ok');
      } else {
        toast(t ? '剪贴板内容不是订阅链接' : '剪贴板为空，请先复制订阅链接', 'err');
      }
    } catch (e) { toast('读取剪贴板失败: ' + String(e), 'err'); }
  });
  // ---- 直接粘贴订阅内容导入（v2.4：机场域名被 DNS 污染 / 链接打不开时的兜底通道）----
  $('#btn-subscribe-paste-content').addEventListener('click', async () => {
    try {
      const r = await api.invoke('util:readClipboard');
      const t = (r && r.text) || '';
      if (!t.trim()) { toast('剪贴板为空，请在浏览器打开订阅链接后全选复制', 'err'); return; }
      $('#subscribe-content').value = t;
      toast('已粘贴 ' + t.length + ' 字符', 'ok');
    } catch (e) { toast('读取剪贴板失败: ' + String(e), 'err'); }
  });
  $('#btn-subscribe-import-content').addEventListener('click', async () => {
    const text = ($('#subscribe-content').value || '').trim();
    if (!text) { toast('请先粘贴订阅内容（Clash YAML 或节点链接）', 'err'); return; }
    const btn = $('#btn-subscribe-import-content');
    btn.disabled = true; btn.textContent = '导入中…';
    $('#subscribe-result').innerHTML = '<div style="padding:12px; color:var(--text-secondary);">⏳ 正在解析粘贴内容并启动内核（首次需下载内核）…</div>';
    try {
      const r = await api.invoke('proxypool:importContent', { content: text, url: $('#subscribe-url').value.trim() });
      if (r.ok) {
        $('#subscribe-result').innerHTML = '<div style="padding:12px; background:rgba(74,222,128,0.1); border-radius:8px;">' +
          '✅ 导入成功：<b>' + (r.nodeEntries || r.totalNodes || 0) + '</b> 个订阅节点已全部逐个入库（新增 ' + (r.added || 0) + ' 条' + (r.updatedCount ? '，更新 ' + r.updatedCount + ' 条' : '') + '）。' +
          (r.warning ? '<br><span style="color:var(--warning)">' + esc(r.warning) + '</span>' : '') + '</div>';
        toast('订阅导入完成：' + (r.nodeEntries || r.totalNodes || 0) + ' 个节点已入库', 'ok');
        $('#subscribe-content').value = '';
        const srcSel = $('#pool-filter-source'); if (srcSel) srcSel.value = 'subscription';
        poolPage = 1;
        loadProxyPool();
        refreshCoreStatus();
      } else {
        $('#subscribe-result').innerHTML = '<div style="padding:12px; color:var(--danger);">✗ ' + esc(r.error || '导入失败') + '</div>';
      }
    } catch (e) {
      $('#subscribe-result').innerHTML = '<div style="padding:12px; color:var(--danger);">✗ 出错：' + esc(String(e)) + '</div>';
    }
    btn.disabled = false; btn.textContent = '导入粘贴内容';
  });

  $('#btn-subscribe-fetch').addEventListener('click', async () => {
    const url = $('#subscribe-url').value.trim();
    if (!url) { toast('请先粘贴订阅链接（可点「📋 粘贴」从剪贴板读取）', 'err'); return; }
    const btn = $('#btn-subscribe-fetch');
    btn.disabled = true; btn.textContent = '解析中...';
    $('#subscribe-result').innerHTML = '<div style="padding:12px; color:var(--text-secondary);">⏳ 正在请求并解析订阅...</div>';
    try {
      const r = await api.invoke('proxypool:parseSubscription', url);
      if (r.ok) {
        subscribeParsed = r;
        let html = '<div style="padding:12px; background:rgba(74,222,128,0.1); border-radius:8px; margin-bottom:8px;">' +
          '✅ 解析成功：共 <b>' + r.totalNodes + '</b> 个节点（明文 ' + r.plainCount + ' + 加密 ' + r.encryptedCount + '）' +
          '<div style="font-size:11px; color:var(--text-dim); margin-top:4px;">点击「导入」会将全部 ' + r.totalNodes + ' 个节点逐个写入代理池，可在新建环境/选节点时直接指定。</div>' +
          '</div>';
        if (r.encryptedCount > 0) {
          html += '<div style="padding:8px 12px; background:rgba(74,124,255,0.1); border-radius:8px; margin-bottom:8px;">🔒 含加密协议节点，将启用<b>内置代理内核</b>自动中转（无需 Clash Verge）</div>';
        }
        // 节点清单（v2.6 需求8：显示全部识别到的节点，不再只显示前 20 个）
        if (r.nodes && r.nodes.length) {
          html += '<div style="font-size:11px; color:var(--text-dim); margin:6px 0 4px;">全部识别节点（共 ' + r.nodes.length + ' 个，导入时将逐个写入代理池）：</div>';
          html += '<div style="max-height:200px; overflow-y:auto; border:1px solid var(--border); border-radius:8px; padding:8px;">';
          r.nodes.forEach((n, idx) => {
            html += '<div style="padding:3px 0; font-size:12px;">' + (idx + 1) + '. ' + (n.type === 'hysteria2' || n.type === 'ss' || n.type === 'trojan' || n.type === 'vmess' || n.type === 'vless' ? '🔒' : '🔓') + ' <b>' + esc(n.type) + '</b> ' + esc(n.name) + ' → ' + esc(n.server) + ':' + n.port + (n.region ? ' <span style="color:var(--accent)">[' + esc(n.region) + ']</span>' : '') + '</div>';
          });
          html += '</div>';
        }
        $('#subscribe-result').innerHTML = html;
        $('#btn-subscribe-import').disabled = false;
      } else {
        $('#subscribe-result').innerHTML = '<div style="padding:12px; color:var(--danger);">✗ ' + esc(r.error || '解析失败') + '</div>';
        $('#btn-subscribe-import').disabled = true;
      }
    } catch (e) {
      $('#subscribe-result').innerHTML = '<div style="padding:12px; color:var(--danger);">✗ 解析出错: ' + esc(String(e)) + '</div>';
      $('#btn-subscribe-import').disabled = true;
    }
    btn.disabled = false; btn.textContent = '解析';
  });
  $('#btn-subscribe-import').addEventListener('click', async () => {
    if (!subscribeParsed) { toast('请先解析订阅链接', 'err'); return; }
    const url = $('#subscribe-url').value.trim();
    const btn = $('#btn-subscribe-import');
    btn.disabled = true; btn.textContent = '导入中（首次需下载内核）...';
    try {
      const r = await api.invoke('proxypool:importSubscription', { url });
      if (r.ok) {
        const cnt = r.nodeEntries || r.totalNodes || 0;
        const addedMsg = '订阅导入完成：' + cnt + ' 个节点已全部入库（新增 ' + (r.added || 0) + ' 条' + (r.updatedCount ? '，更新 ' + r.updatedCount + ' 条' : '') + '）';
        toast(addedMsg, 'ok');
        $('#subscribe-result').innerHTML += '<div style="margin-top:8px; padding:12px; background:rgba(74,222,128,0.1); border-radius:8px;">' +
          '✅ 已入库 <b>' + cnt + '</b> 个订阅节点（逐个节点一条记录' + (r.updatedCount ? '，其中更新已有 ' + r.updatedCount + ' 条' : '') + '）。代理池列表已为你切换到「订阅」来源，可直接查看全部节点。<br>' + esc(r.warning || '') + '</div>';
        const srcSel = $('#pool-filter-source'); if (srcSel) srcSel.value = 'subscription';
        poolPage = 1;
        loadProxyPool();
        refreshCoreStatus();
      } else {
        $('#subscribe-result').innerHTML += '<div style="margin-top:8px; padding:12px; background:rgba(255,193,7,0.15); border-radius:8px; color:var(--danger);">' +
          '⚠️ ' + esc(r.error || '导入失败') + '</div>';
        toast('导入失败: ' + (r.error || ''), 'err');
      }
    } catch (e) {
      toast('导入出错: ' + String(e), 'err');
    }
    btn.disabled = false; btn.textContent = '导入';
  });

  $('#btn-pool-test-all').addEventListener('click', () => testAllProxies());

  // 🩺 健康维护（需求2）：检测失效 → 自动剔除 → 不足时补充
  $('#btn-pool-health').addEventListener('click', async () => {
    const btn = $('#btn-pool-health');
    btn.disabled = true; btn.textContent = '🩺 检测中...';
    const statsEl = $('#pool-stats');
    statsEl.innerHTML = '<div style="text-align:center; padding:14px; color:var(--text-secondary);">🩺 正在检测代理池健康度（检测失效并自动补充）…</div>';
    try {
      const r = await api.invoke('proxypool:healthCheck');
      if (r.ok) {
        toast('健康维护完成：检测 ' + r.checked + ' 个、可用 ' + r.ok + ' 个、剔除 ' + r.removed + ' 个' + (r.refilled ? '、已自动补充' : ''), 'ok');
      } else {
        toast('健康维护失败: ' + (r.error || ''), 'err');
      }
      loadProxyPool();
    } catch (e) { toast('健康维护出错: ' + String(e), 'err'); }
    btn.disabled = false; btn.textContent = '🩺 健康维护';
  });

  // 🌍 补全地区（需求1）
  $('#btn-pool-tag').addEventListener('click', async () => {
    const btn = $('#btn-pool-tag');
    btn.disabled = true; btn.textContent = '🌍 查询中...';
    try {
      const r = await api.invoke('proxypool:tagRegions');
      if (r.ok) {
        if (r.tagged > 0) {
          toast('已补全 ' + r.tagged + ' 个代理的地区信息', 'ok');
        } else {
          // v2.4.5：把接口层的原因说出来（超时/限流/查不到），不再只回一句"失败"
          const why = (r.errors && r.errors.length) ? r.errors[0] : '代理可能都已有地区信息';
          toast('没有补全到地区：' + why, 'err');
        }
      } else {
        toast('补全失败: ' + (r.error || ''), 'err');
      }
      loadProxyPool();
    } catch (e) { toast('补全出错: ' + String(e), 'err'); }
    btn.disabled = false; btn.textContent = '🌍 补全地区';
  });

  // 🌐 全局代理开关（需求3）
  $('#global-proxy-toggle').addEventListener('change', async (e) => {
    const on = e.target.checked;
    const stateEl = $('#global-proxy-state');
    stateEl.textContent = on ? '正在开启…' : '正在关闭…';
    try {
      if (on) {
        const r = await api.invoke('proxypool:globalProxyEnable');
        if (r.ok) {
          toast('全局代理已开启（' + r.server + '），所有应用将通过代理访问外网', 'ok');
          stateEl.textContent = '✅ 已开启 → ' + r.server;
        } else {
          e.target.checked = false;
          toast('开启失败: ' + (r.error || ''), 'err');
          stateEl.textContent = '✗ ' + (r.error || '开启失败');
        }
      } else {
        const r = await api.invoke('proxypool:globalProxyDisable');
        if (r.ok) {
          toast('全局代理已关闭，系统代理已恢复', 'ok');
          stateEl.textContent = '已关闭（系统代理已恢复）';
        } else {
          toast('关闭失败: ' + (r.error || ''), 'err');
        }
      }
    } catch (err) {
      e.target.checked = !on;
      toast('操作出错: ' + String(err), 'err');
    }
  });

  // 清空当前代理（v2.6 需求4：重置按钮 = 清空；需要免费代理时用户自行点击「同步代理」）
  $('#btn-pool-reset').addEventListener('click', () => {
    showConfirm('清空当前代理', '确定要清空代理池中的全部代理吗？\n\n清空后环境将暂无代理可用；如需免费代理，请点击「🔄 同步代理」重新获取，或点击「📡 导入订阅」导入你的订阅。', async () => {
      const r = await api.invoke('proxypool:reset');
      if (r.ok) { toast('已清空当前代理' + (r.removed ? '（移除 ' + r.removed + ' 条）' : ''), 'ok'); loadProxyPool(); }
    });
  });

  // 清理失效/不可用 IP（v2.6 需求4新增）
  $('#btn-pool-clean').addEventListener('click', async () => {
    const btn = $('#btn-pool-clean');
    if (btn) { btn.disabled = true; btn.textContent = '🧹 清理中...'; }
    try {
      const r = await api.invoke('proxypool:cleanFailed');
      if (r && r.ok) toast(r.removed > 0 ? ('已清理 ' + r.removed + ' 个失效/不可用代理，剩余 ' + r.remain + ' 个') : '没有检测失败或不可用的代理需要清理', 'ok');
      else toast('清理失败: ' + ((r && r.error) || ''), 'err');
      loadProxyPool();
    } catch (e) { toast('清理出错: ' + String(e), 'err'); }
    if (btn) { btn.disabled = false; btn.textContent = '🧹 清理失效IP'; }
  });

  // 订阅提示关闭（v2.6 需求16）：当前版本内不再提示，更新版本后再次提示
  const hintClose = $('#btn-subscribe-hint-close');
  if (hintClose) hintClose.addEventListener('click', async () => {
    let ver = appSettings.__version;
    if (!ver) { try { ver = (await api.invoke('app:version')).version; } catch (e) {} }
    const s = await api.invoke('settings:get');
    await api.invoke('settings:set', Object.assign(s, { subscribeHintDismissedVersion: ver || '0' }));
    appSettings.subscribeHintDismissedVersion = ver || '0';
    const hintEl = $('#subscribe-hint');
    if (hintEl) hintEl.classList.add('hidden');
    toast('已关闭提示，更新版本后会再次提醒', 'ok');
  });

  // 联系客服：复制 QQ
  const copyQq = $('#btn-copy-qq');
  if (copyQq) copyQq.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText('2831392974');
      toast('已复制客服 QQ：2831392974', 'ok');
    } catch (e) {
      try {
        const ta = document.createElement('textarea');
        ta.value = '2831392974'; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove();
        toast('已复制客服 QQ：2831392974', 'ok');
      } catch (e2) { toast('复制失败，请手动记录 QQ：2831392974', 'err'); }
    }
  });

  // 一键修复运行配置（需求13）：执行前必须确认
  const repairBtn = $('#btn-repair-runtime');
  if (repairBtn) repairBtn.addEventListener('click', () => {
    showConfirm('一键修复运行配置', '将修复内置内核运行配置（清理残留配置/缓存、重启内核并校验出口 IP）。\n\n不会删除或修改你的环境列表、指纹、订阅链接与代理池。\n\n确定开始修复吗？', async () => {
      const resEl = $('#repair-result');
      repairBtn.disabled = true; repairBtn.textContent = '⏳ 修复中…';
      if (resEl) resEl.textContent = '正在修复，请稍候（约 5-15 秒）…';
      try {
        const r = await api.invoke('app:repairRuntime');
        if (resEl) {
          const steps = (r && r.steps) || [];
          resEl.innerHTML = (r && r.ok ? '<span style="color:var(--ok);">✓ 修复完成</span>' : '<span style="color:var(--danger);">✗ ' + esc((r && r.error) || '修复失败') + '</span>') +
            (steps.length ? '<br>' + steps.map(s => '· ' + esc(s)).join('<br>') : '');
        }
        toast(r && r.ok ? '运行配置修复完成' : ('修复未完全成功：' + ((r && r.error) || '')), r && r.ok ? 'ok' : 'err');
        loadProxyPool();
      } catch (e) {
        if (resEl) resEl.textContent = '修复异常：' + String(e);
        toast('修复异常: ' + String(e), 'err');
      }
      repairBtn.disabled = false; repairBtn.textContent = '🛠 一键修复';
    });
  });

  // 卸载本应用（需求12）
  const uninstallBtn = $('#btn-uninstall-app');
  if (uninstallBtn) uninstallBtn.addEventListener('click', () => {
    const del = !!($('#uninstall-delete-data') && $('#uninstall-delete-data').checked);
    const msg = del
      ? '将启动卸载程序，并删除本应用及全部个人数据（环境、指纹、订阅、代理池、设置），不可恢复。\n\n确定继续卸载吗？'
      : '将启动卸载程序，仅移除应用本体，保留你的个人数据（方便下次安装继续使用）。\n\n确定继续卸载吗？';
    showConfirm('卸载本应用', msg, async () => {
      const resEl = $('#uninstall-result');
      if (resEl) resEl.textContent = '正在启动卸载程序…';
      try {
        const r = await api.invoke('app:uninstall', { deleteData: del });
        if (r && r.ok) {
          if (resEl) resEl.textContent = '卸载程序已启动，应用即将退出…';
        } else {
          const err = (r && r.error) || '启动卸载程序失败';
          if (resEl) resEl.textContent = '✗ ' + err;
          toast(err, 'err');
        }
      } catch (e) {
        if (resEl) resEl.textContent = '✗ 卸载异常：' + String(e);
        toast('卸载异常: ' + String(e), 'err');
      }
    }, '确认卸载');
  });
  $('#btn-pool-sync').addEventListener('click', () => {
    showConfirm('同步代理', '将从网络实时获取新鲜代理并验证（已提速，约需 1-2 分钟）。\n\n已有 AI 代理将被替换，手动添加的代理和订阅代理保留。\n\n确定继续吗？', async () => {
      const btn = $('#btn-pool-sync');
      btn.disabled = true;
      btn.textContent = '🔄 同步中...';
      // 显示进度条（proxypool:syncProgress 事件会实时更新进度）
      const statsEl = $('#pool-stats');
      const oldStats = statsEl.innerHTML;
      statsEl.innerHTML = renderSyncProgress({ stage: 'fetch', done: 0, total: 1 });
      try {
        const r = await api.invoke('proxypool:sync');
        if (r.ok) {
          let msg = '同步完成！共 ' + r.total + ' 个代理（AI ' + r.fetched + ' + 手动 ' + r.manual + ' + 订阅 ' + (r.subscription || 0) + '），已标注地区 ' + (r.tagged || 0) + ' 个';
          toast(msg, 'ok');
          loadProxyPool();
          // 有代理没标到地区（ip-api 限流/被拦）→ 自动补一次，避免用户看到"未知地区"
          if (r.untagged > 0) {
            api.invoke('proxypool:tagRegions').then(t => {
              if (t && t.ok && t.tagged > 0) {
                toast('已补全 ' + t.tagged + ' 个代理的地区信息', 'ok');
                loadProxyPool();
              }
            }).catch(() => {});
          }
        } else {
          toast('同步失败: ' + (r.error || '未知错误'), 'err');
          statsEl.innerHTML = oldStats;
        }
      } catch (e) {
        toast('同步出错: ' + String(e), 'err');
        statsEl.innerHTML = oldStats;
      }
      btn.disabled = false;
      btn.textContent = '🔄 同步代理';
    });
  });

  // 代理池搜索/筛选（搜索防抖 200ms）
  let poolSearchTimer = null;
  $('#pool-search').addEventListener('input', () => {
    clearTimeout(poolSearchTimer);
    poolSearchTimer = setTimeout(() => loadProxyPool(), 200);
  });
  $('#pool-filter-source').addEventListener('change', () => loadProxyPool());
  $('#pool-filter-region').addEventListener('change', () => loadProxyPool());
  $('#pool-filter-status').addEventListener('change', () => loadProxyPool());

  // 自动同步统一由主进程的定时器负责（尊重设置里的开关与间隔）；
  // v2.4.5 移除了这里硬编码的 2 小时 setInterval —— 旧版即使用户关掉自动同步，
  // UI 仍会偷偷每 2 小时拉一次代理池，和主进程定时器叠加，网络被重复打满。
}

// ---- 手动代理 添加/编辑弹窗 ----
function proxySchemeList() {
  if (window.ProxySchemes && Array.isArray(window.ProxySchemes.SUPPORTED_PROXY_SCHEMES)) {
    return window.ProxySchemes.SUPPORTED_PROXY_SCHEMES;
  }
  return [
    { value: 'http', label: 'HTTP', defaultPort: 8080, hint: 'HTTP 代理（CONNECT 隧道）' },
    { value: 'https', label: 'HTTPS', defaultPort: 443, hint: 'HTTPS 代理（TLS 连接代理服务器再 CONNECT）' },
    { value: 'socks5', label: 'SOCKS5', defaultPort: 1080, hint: 'SOCKS5 代理（支持用户名密码认证）' },
    { value: 'socks5h', label: 'SOCKS5H', defaultPort: 1080, hint: 'SOCKS5 + 远程域名解析' },
    { value: 'socks4', label: 'SOCKS4', defaultPort: 1080, hint: 'SOCKS4 代理（无密码认证）' },
    { value: 'socks4a', label: 'SOCKS4A', defaultPort: 1080, hint: 'SOCKS4A 代理（代理解析域名）' }
  ];
}

function updateManualProxySchemeHint(fillDefaultPort) {
  const sel = $('#mp-scheme');
  if (!sel) return;
  const info = proxySchemeList().find(s => s.value === sel.value);
  const hintEl = $('#mp-scheme-hint');
  if (hintEl && info) {
    hintEl.textContent = info.hint + ' 若不确定协议是否选对，可先点击左下角「测试连接」验证（会显示真实失败原因）。';
  }
  const portEl = $('#mp-port');
  if (fillDefaultPort && info && portEl && (!portEl.value || portEl.dataset.autoFilled === '1')) {
    portEl.value = String(info.defaultPort);
    portEl.dataset.autoFilled = '1';
  }
}

function readManualProxyForm() {
  return {
    scheme: $('#mp-scheme').value || 'http',
    host: $('#mp-host').value,
    port: $('#mp-port').value,
    username: $('#mp-username').value,
    password: $('#mp-password').value,
    name: $('#mp-name').value,
    region: $('#mp-region').value,
    note: $('#mp-note').value,
    rotate: $('#mp-rotate').checked
  };
}

function validateManualProxyForm(formData) {
  if (window.ProxySchemes && window.ProxySchemes.normalizeManualProxyInput) {
    return window.ProxySchemes.normalizeManualProxyInput(formData);
  }
  const host = String(formData.host || '').trim();
  const port = parseInt(formData.port, 10);
  if (!host) return { ok: false, error: '请填写代理地址' };
  if (!(port >= 1 && port <= 65535)) return { ok: false, error: '端口必须是 1~65535 的整数' };
  return {
    ok: true,
    value: Object.assign({}, formData, {
      host, port, name: String(formData.name || '').trim() || (formData.scheme + '://' + host + ':' + port),
      source: 'manual', rotate: formData.rotate !== false
    })
  };
}

function openManualProxyModal(editInfo) {
  initManualProxyModal();
  const modal = $('#manual-proxy-modal');
  const editProxy = editInfo && editInfo.proxy ? editInfo.proxy : null;

  if (editProxy) {
    manualProxyEditState = {
      id: editProxy.id || null,
      index: typeof editInfo.index === 'number' ? editInfo.index : null
    };
    $('#mp-title').textContent = '编辑代理';
    $('#mp-scheme').value = editProxy.scheme || 'http';
    $('#mp-host').value = editProxy.host || '';
    $('#mp-port').value = editProxy.port || '';
    $('#mp-name').value = editProxy.name || '';
    $('#mp-username').value = editProxy.username || '';
    $('#mp-password').value = editProxy.password || '';
    $('#mp-region').value = editProxy.region || '';
    $('#mp-note').value = editProxy.note || '';
    $('#mp-rotate').checked = editProxy.rotate !== false;
  } else {
    manualProxyEditState = null;
    $('#mp-title').textContent = '添加手动代理';
    $('#mp-scheme').value = 'http';
    $('#mp-host').value = '';
    $('#mp-port').value = '8080';
    $('#mp-name').value = '';
    $('#mp-username').value = '';
    $('#mp-password').value = '';
    $('#mp-region').value = '';
    $('#mp-note').value = '';
    $('#mp-rotate').checked = true;
  }
  delete $('#mp-port').dataset.autoFilled;
  $('#mp-paste-input').value = '';
  const resEl = $('#mp-test-result');
  resEl.style.display = 'none';
  resEl.textContent = '';
  updateManualProxySchemeHint(false);

  modal.classList.remove('hidden');
  if (window.MirageI18n) {
    try { window.MirageI18n.apply(modal); } catch (e) {}
  }
  // 同步聚焦地址输入框，打开即可输入
  $('#mp-host').focus();
}

function closeManualProxyModal() {
  const modal = $('#manual-proxy-modal');
  if (modal) modal.classList.add('hidden');
  manualProxyEditState = null;
}

function initManualProxyModal() {
  if (manualProxyModalBound) return;
  const modal = $('#manual-proxy-modal');
  if (!modal) return;
  manualProxyModalBound = true;

  $('#mp-scheme').addEventListener('change', () => updateManualProxySchemeHint(true));
  $('#mp-port').addEventListener('input', (e) => { delete e.target.dataset.autoFilled; });

  $('#mp-btn-parse').addEventListener('click', () => {
    try {
      const text = $('#mp-paste-input').value.trim();
      if (!text) { toast('请先粘贴代理字符串再点「识别填入」', 'err'); return; }
      if (!window.ProxySchemes || !window.ProxySchemes.parseProxyUri) {
        throw new Error('协议解析组件未加载');
      }
      const parsed = window.ProxySchemes.parseProxyUri(text, $('#mp-scheme').value);
      if (!parsed || !parsed.host) {
        toast('无法识别该格式，支持：协议://用户:密码@地址:端口、用户:密码@地址:端口、host:port:user:pass、host:port', 'err');
        return;
      }
      const info = proxySchemeList().find(s => s.value === parsed.scheme) || proxySchemeList()[0];
      $('#mp-scheme').value = parsed.scheme;
      $('#mp-host').value = parsed.host;
      $('#mp-port').value = String(parsed.port || info.defaultPort || '');
      delete $('#mp-port').dataset.autoFilled;
      if (parsed.username) $('#mp-username').value = parsed.username;
      if (parsed.password) $('#mp-password').value = parsed.password;
      updateManualProxySchemeHint(false);
      toast('识别成功：协议类型 ' + info.label + '（' + parsed.scheme + '），已回填表单', 'ok');
    } catch (e) {
      toast('识别失败：' + ((e && e.message) || e), 'err');
    }
  });

  $('#mp-btn-test').addEventListener('click', async () => {
    const btn = $('#mp-btn-test');
    const resEl = $('#mp-test-result');
    try {
      const v = validateManualProxyForm(readManualProxyForm());
      if (!v.ok) {
        resEl.style.display = 'block';
        resEl.style.color = 'var(--danger)';
        resEl.textContent = '✗ 表单校验未通过：' + v.error;
        toast(v.error, 'err');
        return;
      }
      btn.disabled = true;
      btn.textContent = '测试中…';
      resEl.style.display = 'block';
      resEl.style.color = 'var(--text-dim)';
      resEl.textContent = '正在以 ' + v.value.scheme.toUpperCase() + ' 协议测试连接并验证出口 IP…';
      const proxyPayload = v.value;
      const r = await api.invoke('proxypool:test', proxyPayload);
      if (r && r.ok) {
        resEl.style.color = '#16a34a';
        resEl.textContent = '✓ 测试通过：代理可用（协议 ' + v.value.scheme + '）'
          + (r.egressIp ? '\n出口 IP：' + r.egressIp : '')
          + (r.latency != null ? '    延迟：' + r.latency + ' ms' : '')
          + (r.note ? '\n说明：' + r.note : '');
        toast('代理测试通过' + (r.egressIp ? '，出口 IP ' + r.egressIp : ''), 'ok');
      } else {
        resEl.style.color = 'var(--danger)';
        resEl.textContent = '✗ 测试失败：' + ((r && r.error) || '连接失败或不可用')
          + '\n提示：若地址、端口、账号密码确认无误，请检查是否选错了协议类型（例如把 SOCKS5 选成了 HTTP，或混淆了 HTTPS / SOCKS5H / SOCKS4A），可切换协议后再次点击「测试连接」。';
      }
    } catch (e) {
      resEl.style.display = 'block';
      resEl.style.color = 'var(--danger)';
      resEl.textContent = '✗ 测试异常：' + String((e && e.message) || e) + '\n建议确认协议类型是否选对后重试。';
    } finally {
      btn.disabled = false;
      btn.textContent = (window.MirageI18n ? window.MirageI18n.t('测试连接') : '测试连接');
    }
  });

  $('#mp-btn-save').addEventListener('click', async () => {
    const saveBtn = $('#mp-btn-save');
    try {
      const v = validateManualProxyForm(readManualProxyForm());
      if (!v.ok) { toast(v.error, 'err'); return; }
      saveBtn.disabled = true;
      const editingIndex = manualProxyEditState ? manualProxyEditState.index : null;
      const editingId = manualProxyEditState ? manualProxyEditState.id : null;
      const formData = v.value;
      const r = await api.invoke('proxypool:saveManual', { proxy: formData, index: editingIndex, id: editingId });
      if (!r || !r.ok) {
        toast('保存失败：' + ((r && r.error) || '未知错误'), 'err');
        return;
      }
      const wasEditing = !!manualProxyEditState;
      closeManualProxyModal();
      // 清空/复位筛选条件，确保刚保存的条目不被搜索框、来源/状态/地区筛选或分页遮挡
      if ($('#pool-search')) $('#pool-search').value = '';
      if ($('#pool-filter-source')) $('#pool-filter-source').value = '';
      if ($('#pool-filter-region')) $('#pool-filter-region').value = '';
      if ($('#pool-filter-status')) $('#pool-filter-status').value = '';
      poolFilterKey = '';
      poolPage = 1;
      await loadProxyPool();

      // 高亮刚保存的条目并滚动到可见位置
      let targetEl = null;
      if (r.proxy && r.proxy.id) {
        targetEl = document.querySelector('#pool-list .pool-item[data-pid="' + String(r.proxy.id).replace(/"/g, '') + '"]');
      }
      if (!targetEl && typeof r.index === 'number') {
        targetEl = document.querySelector('#pool-list .pool-item[data-real-idx="' + r.index + '"]');
      }
      if (targetEl) {
        targetEl.classList.add('pool-item-highlight');
        try { targetEl.scrollIntoView({ block: 'nearest' }); } catch (e) {}
        setTimeout(() => { try { targetEl.classList.remove('pool-item-highlight'); } catch (e) {} }, 4000);
      }
      toast(wasEditing ? '✓ 代理已保存' : '✓ 已添加代理' + (formData.name ? '：' + formData.name : ''), 'ok');
    } catch (e) {
      toast('保存代理失败：' + String((e && e.message) || e), 'err');
    } finally {
      saveBtn.disabled = false;
    }
  });

  $('#mp-btn-cancel').addEventListener('click', closeManualProxyModal);
  $('#mp-btn-close').addEventListener('click', closeManualProxyModal);
  $('#mp-overlay').addEventListener('click', closeManualProxyModal);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#manual-proxy-modal').classList.contains('hidden')) closeManualProxyModal();
  });
}

// 暴露给外部调试/扩展调用（编辑弹窗）
window.openManualProxyModal = openManualProxyModal;

async function loadProxyPool() {
  const pool = await api.invoke('proxypool:get');
  const proxies = pool.proxies || [];
  lastPoolProxies = proxies;
  refreshCoreStatus(); // 更新内置内核状态
  refreshGlobalProxyStatus(); // 更新全局代理开关状态

  // 无订阅代理时显示引导（v2.6 需求16：用户可关闭；同一版本内不再提示，更新版本/重装后才会再次提示）
  const hintEl = $('#subscribe-hint');
  if (hintEl) {
    let ver = appSettings.__version;
    if (!ver) { try { ver = (await api.invoke('app:version')).version; appSettings.__version = ver; } catch (e) {} }
    const dismissed = !!ver && appSettings.subscribeHintDismissedVersion === ver;
    const hasSub = proxies.some(p => p.source === 'subscription');
    hintEl.classList.toggle('hidden', hasSub || dismissed);
  }

  // 更新地区筛选下拉
  const regions = [...new Set(proxies.map(p => p.region).filter(r => r))];
  const regionSel = $('#pool-filter-region');
  const currentRegion = regionSel.value;
  regionSel.innerHTML = '<option value="">\u5168\u90e8\u5730\u533a</option>' +
    regions.map(r => '<option value="' + esc(r) + '"' + (r === currentRegion ? ' selected' : '') + '>' + esc(r) + '</option>').join('');

  // 筛选
  const keyword = ($('#pool-search') || {}).value || '';
  const sourceFilter = ($('#pool-filter-source') || {}).value || '';
  const regionFilter = ($('#pool-filter-region') || {}).value || '';
  const statusFilter = ($('#pool-filter-status') || {}).value || '';

  const filtered = proxies.filter(p => {
    if (keyword && !(p.name && p.name.includes(keyword)) && !(p.host && p.host.includes(keyword)) && !(p.region && p.region.includes(keyword))) return false;
    if (sourceFilter && p.source !== sourceFilter) return false;
    if (regionFilter && p.region !== regionFilter) return false;
    if (statusFilter === 'ok' && p._testResult !== 'ok') return false;
    if (statusFilter === 'fail' && p._testResult !== 'fail') return false;
    return true;
  });

  // v2.4.5：筛选条件变化时回到第一页，否则可能停在一个已不存在的页码上
  const filterKey = [keyword, sourceFilter, regionFilter, statusFilter].join('|');
  if (filterKey !== poolFilterKey) { poolFilterKey = filterKey; poolPage = 1; }

  renderProxyPool(filtered, proxies);

  // 统计
  const okCount = proxies.filter(p => p._testResult === 'ok').length;
  const failCount = proxies.filter(p => p._testResult === 'fail').length;
  const aiCount = proxies.filter(p => p.source === 'ai').length;
  const manualCount = proxies.filter(p => p.source === 'manual').length;
  const subNodeCount = proxies.filter(p => p.source === 'subscription' && !!p.node).length;
  const subAggCount = proxies.filter(p => p.source === 'subscription' && !p.node).length;
  $('#pool-stats').innerHTML =
    '<span>\u603b\u8ba1: ' + proxies.length + '</span>' +
    '<span>AI\u751f\u6210: ' + aiCount + '</span>' +
    '<span>\u624b\u52a8\u6dfb\u52a0: ' + manualCount + '</span>' +
    '<span style="color:var(--accent)">\u8ba2\u9605\u8282\u70b9: ' + subNodeCount + '</span>' +
    (subAggCount ? '<span style="color:var(--text-dim)" title="\u81ea\u52a8\u9009\u62e9/\u6309\u5730\u533a\u805a\u5408\u5165\u53e3">\u805a\u5408\u5165\u53e3: ' + subAggCount + '</span>' : '') +
    '<span style="color:#6afa6a">\u53ef\u7528: ' + okCount + '</span>' +
    '<span style="color:var(--danger)">\u4e0d\u53ef\u7528: ' + failCount + '</span>';
  if (window.MirageI18n) window.MirageI18n.apply($('#settings-modal'));
}

function renderProxyPool(filteredProxies, allProxies) {
  const list = $('#pool-list');
  list.innerHTML = '';
  // 分页条每次重建，避免多次渲染后累积
  const oldPager = document.querySelector('.pool-pager');
  if (oldPager) oldPager.remove();

  const totalCount = filteredProxies.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / POOL_PAGE_SIZE));
  if (poolPage > totalPages) poolPage = totalPages;
  if (poolPage < 1) poolPage = 1;
  const start = (poolPage - 1) * POOL_PAGE_SIZE;
  const pageItems = filteredProxies.slice(start, start + POOL_PAGE_SIZE);

  // allProxies 未传时回退到最近 loadProxyPool 的完整池，避免索引退化为页内序号导致改错行
  const baseList = Array.isArray(allProxies) ? allProxies : lastPoolProxies;
  const inlineSchemeOptions = (cur) => {
    const c = cur || 'http';
    return ['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a'].map(v =>
      '<option value="' + v + '"' + (c === v ? ' selected' : '') + '>' + v.toUpperCase() + '</option>'
    ).join('');
  };

  pageItems.forEach((proxy, displayIdx) => {
    let realIdx = baseList.indexOf(proxy);
    if (realIdx < 0 && proxy && proxy.id) realIdx = baseList.findIndex(p => p && p.id === proxy.id);
    if (realIdx < 0) realIdx = start + displayIdx;
    const item = document.createElement('div');
    item.className = 'pool-item';
    item.dataset.realIdx = String(realIdx);
    if (proxy.id) item.dataset.pid = String(proxy.id);
    const testName = proxy.name || ('\u4ee3\u7406' + (realIdx + 1));
    const testBadge = proxy._testResult
      ? '<span class="pool-test-badge ' + proxy._testResult + '" title="' + esc(proxy._failReason || (proxy._testResult === 'ok' ? '出口 IP 已验证' : '')) + '">' +
        (proxy._testResult === 'ok' ? '\u2713' : proxy._testResult === 'fail' ? '\u2717' : '\u2026') + '</span>'
      : '';
    // v2.4.4：免费公共代理必须一眼看出来"不能翻墙"。用户实测就是这样踩坑的：
    // 池里标着 [美国]/[瑞士]，选进环境后以为在走海外节点，实际出口是免费代理，
    // Google/ChatGPT 全部连不上（实测 20 个免费代理 0 个能访问 Google）。
    const sourceTag = proxy.source === 'ai'
      ? '<span class="pool-tag ai" title="免费公共代理：只能满足国内 IP 多开，无法访问 Google/YouTube/ChatGPT。要翻墙请到「导入订阅」导入机场订阅。">免费·不可翻墙</span>'
      : (proxy.source === 'subscription' ? '<span class="pool-tag subscription">订阅</span>' : '<span class="pool-tag manual">手动</span>');
    const regionText = (() => {
      if (!proxy.region) return '';
      const country = proxy.region.includes('-') ? proxy.region.split('-')[1] : proxy.region;
      return proxy.city ? (country + '-' + proxy.city) : country;
    })();
    const regionTag = regionText
      ? '<span class="pool-tag region" title="' + esc(proxy.region + (proxy.city ? ' / ' + proxy.city : '')) + '">' + esc(regionText) + '</span>'
      : '<span class="pool-tag region" style="opacity:0.55;" title="点「🌍 补全地区」查询归属地">\u672a\u77e5\u5730\u533a</span>';
    const rotateTag = proxy.rotate ? '<span class="pool-tag region">\u8f6e\u8be2</span>' : '';
    const latencyTag = (proxy.latency || proxy.latency === 0) ? '<span class="pool-tag latency">' + proxy.latency + 'ms</span>' : '';
    const noteTag = proxy.note ? '<span class="pool-tag note" title="' + esc(proxy.note) + '">' + esc(short(proxy.note, 20)) + '</span>' : '';
    // 订阅代理（内置内核中转）→ 提供"节点切换"入口
    const isCoreP = proxy.source === 'subscription' && (proxy.host === '127.0.0.1' || proxy.host === 'localhost');
    const nodeBtn = isCoreP ? '<button class="pool-node-btn action-btn" data-idx="' + realIdx + '" style="font-size:10px;padding:2px 8px;color:var(--accent);border-color:var(--accent);">\ud83d\udd04 \u8282\u70b9</button>' : '';
    const coreTag = isCoreP ? '<span class="pool-tag core">\u5185\u6838</span>' : '';

    item.innerHTML =
      '<div class="pool-item-info">' +
        '<span class="pool-item-name">' + esc(testName) + '</span>' +
        '<span class="pool-item-ip">' + esc(proxy.scheme || 'http').toUpperCase() + '://' + esc(proxy.host || '?') + ':' + (proxy.port || '?') + '</span>' +
        '<div class="pool-item-meta">' + sourceTag + coreTag + regionTag + rotateTag + latencyTag + noteTag +
          (proxy.username ? ' <span>\u9700\u8ba4\u8bc1</span>' : ' <span>\u514d\u8ba4\u8bc1</span>') +
        '</div>' +
      '</div>' +
      '<div class="pool-item-actions">' +
        testBadge +
        nodeBtn +
        '<button class="pool-modal-edit action-btn" data-idx="' + realIdx + '" data-pid="' + esc(proxy.id || '') + '" title="弹窗编辑（协议说明/测试）" style="font-size:10px;padding:2px 8px;">编辑</button>' +
        '<button class="pool-test-btn action-btn" data-idx="' + realIdx + '" style="font-size:10px;padding:2px 8px;">\u6d4b\u8bd5</button>' +
        '<span class="pool-edit" data-idx="' + realIdx + '" title="\u7f16\u8f91">\u270e</span>' +
        '<span class="pool-del" data-idx="' + realIdx + '" title="\u5220\u9664">\u2715</span>' +
      '</div>' +
      '<div class="pool-edit-form">' +
        '<input class="pe-name" placeholder="\u540d\u79f0" value="' + esc(proxy.name) + '">' +
        '<select class="pe-scheme">' + inlineSchemeOptions(proxy.scheme) + '</select>' +
        '<input class="pe-host" placeholder="IP\u5730\u5740" value="' + esc(proxy.host) + '">' +
        '<input class="pe-port" type="number" placeholder="\u7aef\u53e3" value="' + (proxy.port || '') + '">' +
        '<input class="pe-user" placeholder="\u7528\u6237\u540d" value="' + esc(proxy.username) + '">' +
        '<input class="pe-pass" type="password" placeholder="\u5bc6\u7801" value="' + esc(proxy.password) + '">' +
        '<input class="pe-region" placeholder="\u5730\u533a" value="' + esc(proxy.region) + '">' +
        '<label style="display:flex;align-items:center;gap:4px;font-size:10px;"><input type="checkbox" class="pe-rotate"' + (proxy.rotate !== false ? ' checked' : '') + '> \u8f6e\u8be2</label>' +
        '<button class="pe-save primary-btn" style="font-size:10px;padding:2px 10px;">\u4fdd\u5b58</button>' +
      '</div>';

    list.appendChild(item);
  });

  // 在最新拉取的池中定位当前条目索引（优先 id，再校验 host/port 防串行写入导致索引漂移）
  const findFreshIndex = (poolList, delEl, proxy, pid) => {
    if (pid) {
      const byId = poolList.findIndex(p => p && String(p.id) === String(pid));
      if (byId >= 0) return byId;
    }
    const idxAttr = parseInt(delEl.dataset.idx, 10);
    if (Number.isInteger(idxAttr) && poolList[idxAttr]
        && poolList[idxAttr].host === proxy.host && Number(poolList[idxAttr].port) === Number(proxy.port)) {
      return idxAttr;
    }
    return poolList.findIndex(p => p && p.host === proxy.host && Number(p.port) === Number(proxy.port)
      && String(p.scheme || 'http') === String(proxy.scheme || 'http'));
  };

  // 绑定事件
  list.querySelectorAll('.pool-del').forEach(el => {
    el.addEventListener('click', async () => {
      try {
        const item = el.closest('.pool-item');
        const idxInBase = parseInt(el.dataset.idx, 10);
        const shown = (Array.isArray(allProxies) ? allProxies : lastPoolProxies)[idxInBase] || {};
        const pool = await api.invoke('proxypool:get');
        const listArr = pool.proxies || [];
        const i = findFreshIndex(listArr, el, shown, item.dataset.pid);
        if (i < 0 || !listArr[i]) { toast('该代理已不存在（可能已被后台同步移除）', 'err'); loadProxyPool(); return; }
        listArr.splice(i, 1);
        await api.invoke('proxypool:set', pool);
        await loadProxyPool();
      } catch (e) {
        toast('删除代理失败：' + String((e && e.message) || e), 'err');
      }
    });
  });
  list.querySelectorAll('.pool-edit').forEach(el => {
    el.addEventListener('click', () => {
      el.closest('.pool-item').classList.toggle('editing');
    });
  });
  list.querySelectorAll('.pool-modal-edit').forEach(el => {
    el.addEventListener('click', async () => {
      try {
        const pool = await api.invoke('proxypool:get');
        const poolList = pool.proxies || [];
        const idxAttr = parseInt(el.dataset.idx, 10);
        const shown = (Array.isArray(allProxies) ? allProxies : lastPoolProxies)[idxAttr] || {};
        const fakeDel = { dataset: { idx: el.dataset.idx } };
        const idx = findFreshIndex(poolList, fakeDel, shown, el.dataset.pid);
        if (idx < 0) { toast('未找到该代理条目', 'err'); return; }
        openManualProxyModal({ proxy: poolList[idx], index: idx });
      } catch (e) {
        toast('打开编辑失败：' + String((e && e.message) || e), 'err');
      }
    });
  });
  list.querySelectorAll('.pe-save').forEach(el => {
    el.addEventListener('click', async () => {
      try {
        const item = el.closest('.pool-item');
        const delEl = item.querySelector('.pool-del');
        const idxInBase = parseInt(delEl.dataset.idx, 10);
        const shown = (Array.isArray(allProxies) ? allProxies : lastPoolProxies)[idxInBase] || {};
        const pool = await api.invoke('proxypool:get');
        const poolList = pool.proxies || [];
        const i = findFreshIndex(poolList, delEl, shown, item.dataset.pid);
        if (i < 0) { toast('该代理条目已不存在，请刷新列表', 'err'); loadProxyPool(); return; }
        const updatedObj = Object.assign({}, poolList[i], {
          name: item.querySelector('.pe-name').value.trim(),
          scheme: item.querySelector('.pe-scheme').value,
          host: item.querySelector('.pe-host').value.trim(),
          port: parseInt(item.querySelector('.pe-port').value, 10) || 0,
          username: item.querySelector('.pe-user').value.trim(),
          password: item.querySelector('.pe-pass').value,
          region: item.querySelector('.pe-region').value.trim(),
          rotate: item.querySelector('.pe-rotate').checked
        });
        if (!updatedObj.source) updatedObj.source = 'manual';
        const r = await api.invoke('proxypool:saveManual', { proxy: updatedObj, index: i });
        if (!r || !r.ok) { toast('保存失败：' + ((r && r.error) || '未知错误'), 'err'); return; }
        toast('代理已保存', 'ok');
        await loadProxyPool();
      } catch (e) {
        toast('保存代理失败：' + String((e && e.message) || e), 'err');
      }
    });
  });
  list.querySelectorAll('.pool-node-btn').forEach(el => {
    el.addEventListener('click', () => openCoreNodeModal());
  });
  list.querySelectorAll('.pool-test-btn').forEach(el => {
    el.addEventListener('click', async () => {
      const i = parseInt(el.dataset.idx);
      const pool = await api.invoke('proxypool:get');
      const proxy = pool.proxies[i];
      if (!proxy || !proxy.host) { toast('\u8bf7\u586b\u5199IP', 'err'); return; }
      el.textContent = '\u6d4b\u8bd5\u4e2d\u2026';
      const r = await api.invoke('proxypool:test', proxy);
      pool.proxies[i]._testResult = r.ok ? 'ok' : 'fail';
      await api.invoke('proxypool:set', pool);
      el.textContent = '\u6d4b\u8bd5';
      loadProxyPool();
    });
  });

  // 分页（v2.4.5）：默认每页 60 条，避免几百条代理一次性建 DOM
  if (totalPages > 1) {
    const pager = document.createElement('div');
    pager.className = 'pool-pager';
    pager.style.cssText = 'display:flex;gap:10px;align-items:center;justify-content:center;padding:10px 0;font-size:12px;color:var(--text-dim);';
    pager.innerHTML =
      '<button class="action-btn pg-prev" style="font-size:11px;padding:2px 10px;"' + (poolPage <= 1 ? ' disabled' : '') + '>\u4e0a\u4e00\u9875</button>' +
      '<span>\u7b2c ' + poolPage + ' / ' + totalPages + ' \u9875 \u00b7 \u5171 ' + totalCount + ' \u6761</span>' +
      '<button class="action-btn pg-next" style="font-size:11px;padding:2px 10px;"' + (poolPage >= totalPages ? ' disabled' : '') + '>\u4e0b\u4e00\u9875</button>';
    const statsEl = document.querySelector('#pool-stats');
    if (statsEl && statsEl.parentNode) statsEl.parentNode.insertBefore(pager, statsEl);
    else list.parentNode.appendChild(pager);
    const prev = pager.querySelector('.pg-prev');
    const next = pager.querySelector('.pg-next');
    if (prev) prev.addEventListener('click', () => { if (poolPage > 1) { poolPage--; renderProxyPool(filteredProxies, allProxies); } });
    if (next) next.addEventListener('click', () => { if (poolPage < totalPages) { poolPage++; renderProxyPool(filteredProxies, allProxies); } });
  }
}

/** 打开内置内核节点切换弹窗（订阅代理专用） */
async function openCoreNodeModal() {
  const modal = $('#core-node-modal');
  const groupSel = $('#core-node-group');
  const listEl = $('#core-node-list');
  const curEl = $('#core-node-current');
  const resEl = $('#core-node-result');
  if (!modal) return;
  resEl.innerHTML = '';
  curEl.textContent = '';
  listEl.innerHTML = '<div style="padding:10px;color:var(--text-dim);">\u52a0\u8f7d\u4e2d\u2026</div>';
  modal.classList.remove('hidden');

  try {
    const r = await api.invoke('proxypool:coreGroups');
    if (!r.ok) {
      listEl.innerHTML = '<div style="padding:10px;color:var(--danger);">' + esc(r.error || '\u5185\u6838\u672a\u8fd0\u884c\uff0c\u8bf7\u5148\u5bfc\u5165\u8ba2\u9605') + '</div>';
      return;
    }
    const groups = r.groups || {};
    const selectables = Object.keys(groups).filter(k => {
      const g = groups[k];
      return g && g.all && g.all.length > 0;
    });
    if (selectables.length === 0) {
      listEl.innerHTML = '<div style="padding:10px;color:var(--danger);">\u672a\u627e\u5230\u53ef\u5207\u6362\u7684\u8282\u70b9\u7ec4</div>';
      return;
    }
    groupSel.innerHTML = selectables.map(k => '<option value="' + esc(k) + '">' + esc(k) + '</option>').join('');
    const preferred = selectables.find(k => /\u8282\u70b9\u9009\u62e9|PROXY|\u9009\u62e9/.test(k)) || selectables[0];
    groupSel.value = preferred;

    function renderNodes() {
      const key = groupSel.value;
      const g = groups[key];
      if (!g) { listEl.innerHTML = ''; return; }
      curEl.textContent = '\u5f53\u524d: ' + (g.now || '-');
      const raw = (g.all || []).filter(n => n && !/\u5269\u4f59\u6d41\u91cf|\u8ddd\u79bb\u4e0b\u6b21|\u5957\u9910\u5230\u671f/.test(n));
      // 排序：自动选择/url-test 组最前（内核会自动挑最快的）→ IEPL/专线（通常最稳）→ 其他
      const score = (n) => {
        if (/^\u81ea\u52a8\u9009\u62e9$|\u81ea\u52a8/.test(n)) return 0;
        if (/IEPL|\u4e13\u7ebf/i.test(n)) return 1;
        return 2;
      };
      const nodes = raw.slice().sort((a, b) => score(a) - score(b));
      listEl.innerHTML = nodes.map(n => {
        const isCur = n === g.now;
        const tag = score(n) === 0 ? '<span style="color:var(--accent);font-size:10px;">\u63a8\u8350</span>'
          : (score(n) === 1 ? '<span style="color:#6afa6a;font-size:10px;">\u4e13\u7ebf</span>' : '');
        return '<div class="core-node-item" data-node="' + esc(n) + '" style="padding:6px 8px; border-radius:6px; cursor:pointer; font-size:12px; display:flex; justify-content:space-between; align-items:center; margin-bottom:2px;' + (isCur ? ' background:rgba(74,124,255,0.18);' : '') + '">' +
          '<span>' + esc(n) + '</span>' +
          '<span>' + tag + (isCur ? ' <span style="color:var(--accent);font-size:11px;">\u5f53\u524d</span>' : '') + '</span>' +
          '</div>';
      }).join('');
      listEl.querySelectorAll('.core-node-item').forEach(item => {
        item.addEventListener('click', async () => {
          const node = item.dataset.node;
          resEl.innerHTML = '\u23f3 \u6b63\u5728\u5207\u6362\u5230 ' + esc(node) + ' \u2026';
          const sr = await api.invoke('proxypool:coreSwitchNode', { group: key, node });
          if (sr.ok) {
            await new Promise(r => setTimeout(r, 2200));
            const ir = await api.invoke('proxypool:coreStatus');
            if (ir.egressIp) {
              resEl.innerHTML = '\u2705 \u5df2\u5207\u6362\u5230 <b>' + esc(node) + '</b>\uff0c\u51fa\u53e3 IP: <b>' + esc(ir.egressIp) + '</b>\uff08\u8282\u70b9\u53ef\u7528\uff09';
              const g2 = groups[key];
              if (g2) g2.now = node;
              renderNodes();
            } else {
              resEl.innerHTML = '\u26a0\ufe0f \u5df2\u5207\u6362\u5230 <b>' + esc(node) + '</b>\uff0c\u4f46\u8be5\u8282\u70b9\u51fa\u53e3 IP \u67e5\u8be2\u5931\u8d25\uff08\u8282\u70b9\u53ef\u80fd\u4e0d\u53ef\u8fbe\uff09\u3002\u5efa\u8bae\u6539\u7528\u300c\u81ea\u52a8\u9009\u62e9\u300d\u6216\u5e26\u300c\u4e13\u7ebf/IEPL\u300d\u6807\u8bb0\u7684\u8282\u70b9\u3002';
            }
          } else {
            resEl.innerHTML = '<span style="color:var(--danger);">\u2717 \u5207\u6362\u5931\u8d25: ' + esc(sr.error || '') + '</span>';
          }
        });
      });
    }
    renderNodes();
    groupSel.onchange = renderNodes;
  } catch (e) {
    listEl.innerHTML = '<div style="padding:10px;color:var(--danger);">\u52a0\u8f7d\u5931\u8d25: ' + esc(String(e)) + '</div>';
  }
}

async function testAllProxies() {
  const btn = $('#btn-pool-test-all');
  if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
  try {
    // v2.4.5：交给主进程并发测试（8 并发 + 进度推送 + 一次写盘），
    // 旧实现是在 UI 里串行逐条测，每测一条都写整个池 + 重绘整个列表，几百条时代码等同卡死。
    const r = await api.invoke('proxypool:testAll', { concurrency: 8 });
    if (r && r.ok) {
      toast('代理池测试完成，可用 ' + r.okCount + '/' + r.total, 'ok');
    } else {
      toast('测试失败: ' + ((r && r.error) || '未知错误'), 'err');
    }
    await loadProxyPool();
  } catch (e) {
    toast('测试出错: ' + String(e), 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '测试全部'; }
  }
}

init().catch(err => toast('\u521d\u59cb\u5316\u5931\u8d25: ' + err, 'err'));
