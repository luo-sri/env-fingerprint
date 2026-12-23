/**
 * env-browser.js — 独立环境浏览器（每个环境一个独立进程）
 *
 * 由控制器进程以 `--env-browser --env-config=<json> --remote-debugging-port=<port>` 启动：
 *   - 使用本应用内置 Chromium 内核（不依赖 / 不启动用户电脑上的 Chrome）；
 *   - 进程级独立 userData 目录（Cookie / 缓存 / LocalStorage / IndexedDB 完全隔离）；
 *   - 窗口图标使用本应用图标，标题为「指纹环境浏览器 · 环境名」；
 *   - 顶部工具栏（后退/前进/刷新/地址栏/环境检测首页）+ 内容视图；
 *   - 代理通过 --proxy-server 进程级生效（每环境独立通道端口）；
 *   - 关闭窗口即退出本进程；删除环境时控制器会连同该环境数据目录一起删除。
 */
'use strict';

const { app, BaseWindow, WebContentsView, ipcMain, shell } = require('electron');
const fs = require('fs');
const path = require('path');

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
  try { app.setAppUserModelId('com.mirage.envbrowser'); } catch (e) {}

  const homeUrl = cfg.url || 'about:blank';
  const envName = cfg.name || '未命名环境';
  const TB_H = 46;
  let win = null;
  let toolbar = null;
  let content = null;

  const pushState = (extra) => {
    try {
      if (!toolbar || toolbar.webContents.isDestroyed() || !content || content.webContents.isDestroyed()) return;
      const wc = content.webContents;
      const st = Object.assign({
        url: wc.getURL(),
        title: wc.getTitle(),
        loading: wc.isLoading(),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
        envName,
        profileId: cfg.profileId || ''
      }, extra || {});
      toolbar.webContents.send('envbrowser:state', st);
    } catch (e) {}
  };

  app.whenReady().then(() => {
    const iconPath = cfg.iconPath && fs.existsSync(cfg.iconPath) ? cfg.iconPath : undefined;
    win = new BaseWindow({
      width: 1280,
      height: 860,
      minWidth: 900,
      minHeight: 560,
      show: false,
      backgroundColor: '#0f1115',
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
    content = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false
      }
    });
    win.contentView.addChildView(toolbar);
    win.contentView.addChildView(content);

    const layout = () => {
      try {
        const b = win.getContentBounds();
        const w = Math.max(0, b.width);
        const h = Math.max(0, b.height);
        toolbar.setBounds({ x: 0, y: 0, width: w, height: TB_H });
        content.setBounds({ x: 0, y: TB_H, width: w, height: Math.max(0, h - TB_H) });
      } catch (e) {}
    };
    layout();
    win.on('resize', layout);
    win.on('maximize', layout);
    win.on('unmaximize', layout);
    win.on('enter-full-screen', layout);
    win.on('leave-full-screen', layout);

    toolbar.webContents.loadFile(path.join(__dirname, 'env-browser.html'));
    toolbar.webContents.on('did-finish-load', () => pushState({ focusAddress: false }));

    // WebRTC 不走非代理 UDP（防止真实 IP 泄漏）
    try { content.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp'); } catch (e) {}
    // 站内 target=_blank：同一环境窗口内打开（保证仍走本环境代理与数据目录）
    content.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) {
        content.webContents.loadURL(url).catch(() => {});
      } else if (/^(mailto|tel):/i.test(url)) {
        try { shell.openExternal(url); } catch (e) {}
      }
      return { action: 'deny' };
    });
    content.webContents.on('did-navigate', () => pushState());
    content.webContents.on('did-navigate-in-page', () => pushState());
    content.webContents.on('did-start-loading', () => pushState());
    content.webContents.on('did-stop-loading', () => pushState());
    content.webContents.on('page-title-updated', () => {
      pushState();
      try {
        const t = content.webContents.getTitle();
        win.setTitle('指纹环境浏览器 · ' + envName + (t ? ' · ' + t.slice(0, 40) : ''));
      } catch (e) {}
    });
    content.webContents.on('before-input-event', (event, input) => {
      try {
        if (input.type !== 'keyDown') return;
        const ctrl = input.control || input.meta;
        if (input.key === 'F5' || (ctrl && String(input.key).toLowerCase() === 'r')) {
          content.webContents.reload(); event.preventDefault();
        } else if (input.alt && input.key === 'ArrowLeft') {
          if (content.webContents.navigationHistory.canGoBack()) content.webContents.navigationHistory.goBack();
          event.preventDefault();
        } else if (input.alt && input.key === 'ArrowRight') {
          if (content.webContents.navigationHistory.canGoForward()) content.webContents.navigationHistory.goForward();
          event.preventDefault();
        } else if (ctrl && String(input.key).toLowerCase() === 'l') {
          pushState({ focusAddress: true }); event.preventDefault();
        }
      } catch (e) {}
    });

    ipcMain.handle('envbrowser:action', (e, action, payload) => {
      try {
        if (!content || content.webContents.isDestroyed()) return { ok: false };
        const wc = content.webContents;
        if (action === 'back') {
          if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        } else if (action === 'forward') {
          if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        } else if (action === 'reload') {
          wc.reload();
        } else if (action === 'home') {
          wc.loadURL(homeUrl).catch(() => {});
        } else if (action === 'navigate') {
          let u = String(payload || '').trim();
          if (!u) return { ok: false };
          if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
            if (/^[\w-]+(\.[\w-]+)+/.test(u)) u = 'https://' + u;
            else u = 'https://www.bing.com/search?q=' + encodeURIComponent(u);
          }
          wc.loadURL(u).catch(() => {});
        }
        pushState();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    });

    content.webContents.loadURL(homeUrl).catch(() => {});
    try { win.show(); } catch (e) {}
    setTimeout(() => { try { if (win && !win.isVisible()) win.show(); } catch (e) {} }, 500);
  });

  app.on('window-all-closed', () => { try { app.quit(); } catch (e) {} });
  app.on('before-quit', () => { try { if (win) win.removeAllListeners('close'); } catch (e) {} });
}

module.exports = { start };
