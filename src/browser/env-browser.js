/**
 * env-browser.js — 独立环境浏览器（每个环境一个独立进程）
 *
 * v2.6（需求20）：补齐正常浏览器基础能力，同时保持每环境独立：
 *   - 顶部多标签栏：新建标签页 / 切换 / 关闭（Ctrl+T / Ctrl+W）
 *   - 无痕标签：使用内存会话（非 persist 分区），关闭标签即清理 Cookie/缓存，不落盘
 *   - 地址栏导航 + 后退/前进/刷新/环境检测首页（Ctrl+L / F5 / Alt+←→）
 *   - 收藏栏：☆ 收藏当前页 / 点击打开 / × 移除，按环境独立持久化到 <userDataDir>/bookmarks.json
 *   - 所有标签共享本环境进程级代理与独立数据目录；target=_blank 在同一环境内新标签打开
 *
 * 由控制器以 `--env-browser --env-config=<json> --remote-debugging-port=<port>` 启动。
 */
'use strict';

const { app, BaseWindow, WebContentsView, ipcMain, shell, session } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

function parseArg(name) {
  const p = '--' + name + '=';
  const a = process.argv.find(x => x && x.startsWith(p));
  return a ? a.slice(p.length) : '';
}

function start() {
  const cfgPath = parseArg('env-config');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { cfg = {}; }

  // 进程级独立数据目录（必须在 app ready 之前设置）
  const userDataDir = cfg.dataDir || path.join(app.getPath('temp'), 'mirage-env-' + process.pid);
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    app.setPath('userData', userDataDir);
  } catch (e) {}

  // 语言 / 代理 / 泄漏防护（进程级 Chromium 开关）
  if (cfg.lang) app.commandLine.appendSwitch('lang', cfg.lang);
  if (cfg.proxyServer) {
    app.commandLine.appendSwitch('proxy-server', cfg.proxyServer);
    app.commandLine.appendSwitch('proxy-bypass-list', '127.0.0.1;localhost');
  }
  app.commandLine.appendSwitch('disable-features', 'PreconnectToSearch,NetworkPrediction,TranslateUI');
  app.commandLine.appendSwitch('disable-quic');
  app.commandLine.appendSwitch('dns-prefetch-disable');
  // 仅用于本地自动化测试（模拟代理使用自签证书）；正常使用绝不开启
  if (process.env.MIRAGE_IGNORE_CERT_ERRORS === '1') app.commandLine.appendSwitch('ignore-certificate-errors');
  try { app.setAppUserModelId('com.mirage.envbrowser'); } catch (e) {}

  const homeUrl = cfg.url || 'about:blank';
  const ntpBase = pathToFileURL(path.join(__dirname, 'env-newtab.html')).href;
  const newTabUrl = (incog) => ntpBase + '?incog=' + (incog ? '1' : '0') + '&env=' + encodeURIComponent(envName) + '&panel=' + encodeURIComponent(homeUrl);
  const isNewTabPage = (u) => /env-newtab\.html/i.test(String(u || '')) || u === 'about:blank';
  const envName = cfg.name || '未命名环境';
  const TB_H = 112; // 标签栏 36 + 导航栏 44 + 收藏栏 32
  const bookmarksFile = path.join(userDataDir, 'bookmarks.json');
  let win = null;
  let toolbar = null;
  let activeId = null;
  let seq = 0;
  const tabs = new Map(); // id -> { id, view, title, url, loading, canGoBack, canGoForward, incognito, ses }
  const incognitoSessions = new Map(); // id -> session
  let bookmarks = [];

  try {
    if (fs.existsSync(bookmarksFile)) {
      const j = JSON.parse(fs.readFileSync(bookmarksFile, 'utf8'));
      bookmarks = Array.isArray(j.items) ? j.items.filter(b => b && b.url) : [];
    }
  } catch (e) { bookmarks = []; }

  function saveBookmarks() {
    try { fs.writeFileSync(bookmarksFile, JSON.stringify({ items: bookmarks }, null, 2), 'utf8'); } catch (e) {}
  }

  const tabsState = () => [...tabs.values()].map(t => ({
    id: t.id, title: t.title || '新标签页', url: t.url || '', favicon: t.favicon || '', loading: !!t.loading,
    canGoBack: !!t.canGoBack, canGoForward: !!t.canGoForward,
    incognito: !!t.incognito, active: t.id === activeId
  }));

  const pushState = (extra) => {
    try {
      if (!toolbar || toolbar.webContents.isDestroyed()) return;
      const cur = tabs.get(activeId);
      const base = {
        envName, profileId: cfg.profileId || '',
        tabs: tabsState(),
        bookmarks: bookmarks.map(b => ({ id: b.id, title: b.title || b.url, url: b.url })),
        activeId,
        url: cur ? cur.url : '', title: cur ? cur.title : '', loading: cur ? !!cur.loading : false,
        canGoBack: cur ? !!cur.canGoBack : false, canGoForward: cur ? !!cur.canGoForward : false,
        incognito: cur ? !!cur.incognito : false
      };
      toolbar.webContents.send('envbrowser:state', Object.assign(base, extra || {}));
    } catch (e) {}
  };

  function layout() {
    if (!win) return;
    try {
      const b = win.getContentBounds();
      const w = Math.max(0, b.width);
      const h = Math.max(0, b.height);
      toolbar.setBounds({ x: 0, y: 0, width: w, height: TB_H });
      for (const t of tabs.values()) {
        const active = t.id === activeId;
        try { if (typeof t.view.setVisible === 'function') t.view.setVisible(active); } catch (e) {}
        t.view.setBounds({ x: 0, y: TB_H, width: w, height: Math.max(0, h - TB_H) });
      }
    } catch (e) {}
  }

  function updateTab(t, extra) {
    try {
      const wc = t.view.webContents;
      if (wc.isDestroyed()) return;
      t.url = wc.getURL();
      t.title = isNewTabPage(t.url) ? (t.incognito ? '无痕标签页' : '新标签页') : (wc.getTitle() || '');
      t.loading = wc.isLoading();
      t.canGoBack = wc.navigationHistory.canGoBack();
      t.canGoForward = wc.navigationHistory.canGoForward();
      if (extra) Object.assign(t, extra);
      if (t.id === activeId) {
        try { win.setTitle('指纹环境浏览器 · ' + envName + (t.title ? ' · ' + t.title.slice(0, 40) : '')); } catch (e) {}
      }
      pushState();
    } catch (e) {}
  }

  function applyProxyToSession(ses) {
    try {
      let ready = Promise.resolve();
      if (cfg.proxyServer) {
        // 返回 Promise：初始加载前 await，确保首个请求绝不绕过代理直连泄漏真实 IP
        ready = ses.setProxy({ proxyRules: cfg.proxyServer, proxyBypassRules: '127.0.0.1;localhost' }).catch(() => {});
      }
      if (cfg.fingerprint && cfg.fingerprint.userAgent) {
        try { ses.setUserAgent(cfg.fingerprint.userAgent); } catch (e) {}
      }
      if (cfg.acceptLanguageHeader && !ses.__mirageLangHooked) {
        try {
          ses.__mirageLangHooked = true;
          ses.webRequest.onBeforeSendHeaders((details, cb) => {
            const headers = Object.assign({}, details.requestHeaders);
            headers['Accept-Language'] = cfg.acceptLanguageHeader;
            cb({ requestHeaders: headers });
          });
        } catch (e) {}
      }
      if (ses.setWebRTCIPHandlingPolicy) ses.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      return ready;
    } catch (e) { return Promise.resolve(); }
  }

  function bindShortcuts(wc) {
    wc.on('before-input-event', (event, input) => {
      try {
        if (input.type !== 'keyDown') return;
        const ctrl = input.control || input.meta;
        const key = String(input.key || '').toLowerCase();
        const t = tabs.get(activeId);
        if (input.key === 'F5' || (ctrl && key === 'r')) {
        if (t) t.view.webContents.reload();
          event.preventDefault();
        } else if (input.alt && input.key === 'ArrowLeft') {
          if (t && t.view.webContents.navigationHistory.canGoBack()) t.view.webContents.navigationHistory.goBack();
          event.preventDefault();
        } else if (input.alt && input.key === 'ArrowRight') {
          if (t && t.view.webContents.navigationHistory.canGoForward()) t.view.webContents.navigationHistory.goForward();
          event.preventDefault();
        } else if (ctrl && key === 'l') {
          pushState({ focusAddress: true }); event.preventDefault();
        } else if (ctrl && key === 't') {
          createTab(newTabUrl(false), { incognito: false, activate: true });
          event.preventDefault();
        } else if (ctrl && input.shift && key === 'n') {
          createTab(newTabUrl(true), { incognito: true, activate: true });
          event.preventDefault();
        } else if (ctrl && key === 'w') {
          closeActiveTab();
          event.preventDefault();
        } else if (ctrl && key === 'd') {
          addBookmarkFromActive();
          event.preventDefault();
        }
      } catch (e) {}
    });
  }

  function switchTab(id) {
    if (!tabs.has(id)) return;
    activeId = id;
    layout();
    const t = tabs.get(id);
    if (t) { try { t.view.webContents.focus(); } catch (e) {} }
    updateTab(t);
  }

  function createIncognitoSession(tabId) {
    // 非 persist 分区 → 仅内存会话，关闭标签后清理，不写入环境数据目录
    const ses = session.fromPartition('mirage-incognito-' + tabId, { cache: false });
    incognitoSessions.set(tabId, ses);
    return ses;
  }

  function createTab(url, opts) {
    const o = opts || {};
    const id = 't' + (++seq) + '_' + crypto.randomBytes(3).toString('hex');
    const incognito = !!o.incognito;
    const ses = incognito ? createIncognitoSession(id) : session.defaultSession;
    const proxyReady = incognito ? applyProxyToSession(ses) : applyProxyToSession(ses);
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'fp-preload.js'),
        contextIsolation: false,
        sandbox: false,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: true,
        webSecurity: true,
        spellcheck: false,
        session: ses
      }
    });
    const tab = {
      id, view, incognito, ses,
      title: incognito ? '无痕标签页' : '新标签页', url: url || homeUrl, loading: true,
      canGoBack: false, canGoForward: false
    };
    tabs.set(id, tab);
    win.contentView.addChildView(view);

    const wc = view.webContents;
    if (cfg.fingerprint && cfg.fingerprint.userAgent) {
      try { wc.setUserAgent(cfg.fingerprint.userAgent); } catch (e) {}
    }
    try { wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp'); } catch (e) {}
    bindShortcuts(wc);

    // 站内 target=_blank / window.open → 在同一环境内新标签打开（仍走本环境代理与数据隔离）
    wc.setWindowOpenHandler(({ url: target }) => {
      try {
        if (/^https?:/i.test(target) || target === 'about:blank') {
          createTab(target, { incognito, activate: true });
        } else if (/^(mailto|tel):/i.test(target)) {
          try { shell.openExternal(target); } catch (e) {}
        }
      } catch (e) {}
      return { action: 'deny' };
    });

    wc.on('did-start-loading', () => updateTab(tab, { loading: true }));
    wc.on('did-stop-loading', () => updateTab(tab, { loading: false }));
    wc.on('did-navigate', () => updateTab(tab));
    wc.on('did-navigate-in-page', () => updateTab(tab));
    wc.on('page-title-updated', () => updateTab(tab));
    wc.on('page-favicon-updated', (ev, favs) => { tab.favicon = (Array.isArray(favs) && favs[0]) || ''; updateTab(tab); });
    wc.on('did-fail-load', (e, code, desc, validatedURL, isMainFrame) => {
      if (isMainFrame !== false) updateTab(tab, { loading: false });
    });
    wc.on('render-process-gone', () => updateTab(tab, { loading: false, title: '页面已崩溃' }));

    activeId = id;
    layout();
    updateTab(tab);
    const targetUrl = url || homeUrl;
    // 指纹脚本已由本视图 fp-preload 在文档创建前注入主世界；这里只需等代理设置就绪即可加载，
    // 既保证首屏即带完整指纹，又保证无痕标签首个请求不会绕过代理直连。
    Promise.resolve(proxyReady).then(() => {
      setTimeout(() => {
        try { if (!wc.isDestroyed()) wc.loadURL(targetUrl).catch(() => {}); } catch (e) {}
      }, 60);
    });
    try { wc.focus(); } catch (e) {}
    return tab;
  }

  function closeTab(id) {
    const t = tabs.get(id);
    if (!t) return;
    const isActive = id === activeId;
    tabs.delete(id);
    try { win.contentView.removeChildView(t.view); } catch (e) {}
    try { t.view.webContents.close(); } catch (e) {}
    if (t.incognito) {
      const ses = t.ses || incognitoSessions.get(id);
      incognitoSessions.delete(id);
      try { if (ses) { ses.clearStorageData().catch(() => {}); ses.clearCache().catch(() => {}); } } catch (e) {}
    }
    if (!tabs.size) {
      // 与正常浏览器一致：关闭最后一个标签页即关闭本环境窗口（进程随之退出）
      try { win.close(); } catch (e) { try { app.quit(); } catch (e2) {} }
      return;
    }
    if (isActive) {
      const next = [...tabs.keys()][tabs.size - 1];
      activeId = next;
      layout();
      const nt = tabs.get(next);
      if (nt) { try { nt.view.webContents.focus(); } catch (e) {} }
    }
    pushState();
  }

  function closeActiveTab() {
    if (activeId) closeTab(activeId);
  }

  function addBookmarkFromActive() {
    const t = tabs.get(activeId);
    if (!t) return;
    const url = t.url || '';
    if (!/^https?:/i.test(url)) return;
    const existing = bookmarks.find(b => b.url === url);
    if (existing) {
      bookmarks = bookmarks.filter(b => b.id !== existing.id);
      saveBookmarks();
      pushState({ toast: '已取消收藏' });
      return;
    }
    bookmarks.unshift({
      id: 'b' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
      title: (t.title || url).slice(0, 80),
      url,
      createdAt: new Date().toISOString()
    });
    if (bookmarks.length > 200) bookmarks = bookmarks.slice(0, 200);
    saveBookmarks();
    pushState({ toast: '已收藏到收藏栏' });
  }

  app.whenReady().then(() => {
    const iconPath = cfg.iconPath && fs.existsSync(cfg.iconPath) ? cfg.iconPath : undefined;
    win = new BaseWindow({
      width: 1280,
      height: 860,
      minWidth: 860,
      minHeight: 560,
      backgroundColor: '#ffffff',
      icon: iconPath
    });
    try { win.setTitle('指纹环境浏览器 · ' + envName); } catch (e) {}
    try { win.setMenuBarVisibility && win.setMenuBarVisibility(false); } catch (e) {}

    toolbar = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'env-browser-preload.js'),
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false
      }
    });
    win.contentView.addChildView(toolbar);
    toolbar.webContents.loadFile(path.join(__dirname, 'env-browser.html'));
    toolbar.webContents.on('did-finish-load', () => {
      bindShortcuts(toolbar.webContents);
      pushState();
    });

    win.on('resize', layout);
    win.on('maximize', layout);
    win.on('unmaximize', layout);
    win.on('enter-full-screen', layout);
    win.on('leave-full-screen', layout);
    win.on('closed', () => { try { app.quit(); } catch (e) {} });

    ipcMain.handle('envbrowser:action', async (e, action, payload) => {
      try {
        const t = tabs.get(activeId);
        const wc = t ? t.view.webContents : null;
        if (action === 'back') {
          if (wc && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        } else if (action === 'forward') {
          if (wc && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        } else if (action === 'reload') {
          if (wc) wc.reload();
        } else if (action === 'home') {
          if (wc) wc.loadURL(homeUrl).catch(() => {});
        } else if (action === 'navigate') {
          let u = String(payload || '').trim();
          if (!u) return { ok: false };
          if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
            if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([\/?#]|$)/i.test(u)) u = 'http://' + u;
            else if (/^[\w-]+(\.[\w-]+)+/.test(u) && !/\s/.test(u)) u = 'https://' + u;
            else u = 'https://www.bing.com/search?q=' + encodeURIComponent(u);
          }
          if (wc) wc.loadURL(u).catch(() => {});
        } else if (action === 'tab-new') {
          createTab(newTabUrl(false), { incognito: false, activate: true });
        } else if (action === 'tab-incognito') {
          createTab(newTabUrl(true), { incognito: true, activate: true });
        } else if (action === 'tab-switch') {
          const id = payload && payload.id;
          if (id) switchTab(id);
        } else if (action === 'tab-close') {
          const id = payload && payload.id;
          if (id) closeTab(id);
        } else if (action === 'bookmark-add') {
          addBookmarkFromActive();
        } else if (action === 'bookmark-remove') {
          const id = payload && payload.id;
          bookmarks = bookmarks.filter(b => b.id !== id);
          saveBookmarks();
          pushState();
        } else if (action === 'bookmark-open') {
          const b = bookmarks.find(x => x.id === (payload && payload.id));
          if (b && wc) wc.loadURL(b.url).catch(() => {});
        } else if (action === 'bookmark-open-url') {
          const u = String((payload && payload.url) || '');
          if (u && wc) wc.loadURL(u).catch(() => {});
        }
        setTimeout(() => { if (t) updateTab(t); else pushState(); }, 30);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    });

    // 默认打开第一个普通标签页（环境检测首页）
    createTab(homeUrl, { incognito: false, activate: true });
    try { win.show(); } catch (e) {}
    setTimeout(() => { try { if (win && !win.isVisible()) win.show(); } catch (e) {} }, 500);
  });

  app.on('window-all-closed', () => { try { app.quit(); } catch (e) {} });
  app.on('before-quit', () => {
    try { for (const ses of incognitoSessions.values()) { ses.clearStorageData().catch(() => {}); } } catch (e) {}
    try { if (win) win.removeAllListeners('close'); } catch (e) {}
  });
}

module.exports = { start };
