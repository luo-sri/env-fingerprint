/**
 * manager-window.js — 多环境统一管理窗口（Electron 管理器窗口 + 原生 Chrome 窗口嵌入）
 *
 * 规则（与产品约定一致）：
 *   - 只启动一个环境时始终使用独立窗口（不进入管理器）；启动第二个环境 / 批量启动时才合并进统一窗口；
 *   - 统一窗口内每个环境仍是独立原生 Chrome 进程（独立 user-data-dir / 代理 / CDP 指纹注入），页面不刷新不丢状态；
 *   - 嵌入的 Chrome 窗口保留标签栏 / 地址栏 / 书签栏，仅用遮罩盖住 Chrome 自绘的最小化/最大化/关闭三个按钮；
 *   - 嵌入窗口固定位置不可拖动（宿主周期校正 + WM_CANCELMODE），遮罩持久置顶；
 *   - 切换环境后通过宿主 AttachThreadInput 把键盘焦点交给 Chrome（Ctrl+C 等快捷键正常）；
 *   - 环境内新建窗口（Ctrl+N / Ctrl+Shift+N 无痕窗口）由宿主事件发现并作为附加条目并入管理器；
 *   - 关闭到只剩最后一个环境（或窗口）时，自动把该环境还原为独立顶层窗口并关闭管理器窗口；
 *   - 关闭管理器窗口时弹窗让用户选择：退出全部环境 / 最小化到后台 / 仅关闭当前环境 / 取消；
 *   - 侧栏可折叠（仅显示首字图标），折叠状态持久化到 settings.managerSidebarCollapsed。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const http = require('http');
const WebSocket = require('ws');
const { BrowserWindow, dialog, screen, nativeImage } = require('electron');
const { pathToFileURL } = require('url');
const { WindowHost } = require('./window-host');

const SIDEBAR_DIP = 220;
const SIDEBAR_COLLAPSED_DIP = 64;
const STAGE_PAD_DIP = 12;
const STAGE_BORDER_DIP = 1;
const MANAGER_TITLE = '指纹环境浏览器 · 多环境管理';

function hwndOfWindow(win) {
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || !buf.length) return '';
    if (buf.length >= 8) return buf.readBigUInt64LE(0).toString();
    return String(buf.readUInt32LE(0));
  } catch (e) { return ''; }
}

class ManagerWindow {
  constructor(deps) {
    const d = deps || {};
    this.logger = d.logger || { info() {}, warn() {}, error() {} };
    this.dataDir = d.dataDir;
    this.iconPath = d.iconPath || '';
    this.profiles = d.profiles;
    this.launcher = d.launcher;
    this.settingsStore = d.settingsStore || null;
    this.closeEnv = d.closeEnv || (async (id) => { try { this.launcher.close(id); } catch (e) {} });
    this.onManagerClosed = d.onManagerClosed || (() => {});
    this.win = null;
    this.host = null;
    this.envs = new Map(); // entryKey -> { id, profileId, name, baseName, group, hwnd, extra, pid }
    this.activeId = null;  // entryKey
    this.allowClose = false;
    this.collapsed = false;
    try {
      if (this.settingsStore) {
        const s = this.settingsStore.read('settings', {}) || {};
        this.collapsed = !!s.managerSidebarCollapsed;
      }
    } catch (e) {}
    this._creating = null;
    this._rect = null;
    this._scale = 1;
    this._layoutTimer = null;
    this._closeDialogOpen = false;
    this._bulkClosing = false;
    this._queue = Promise.resolve();
  }

  /** 串行执行管理器侧原生窗口操作（避免切换/布局/并入并发交叉导致窗口错位或显示不全） */
  _enqueue(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(() => {}, () => {});
    return run;
  }

  isOpen() { return !!(this.win && !this.win.isDestroyed()); }

  /** 该环境（任意窗口条目）是否已在统一管理窗口中 */
  has(profileId) {
    for (const e of this.envs.values()) { if (e.profileId === profileId) return true; }
    return false;
  }

  _hasProfile(profileId) {
    for (const e of this.envs.values()) { if (e.profileId === profileId) return true; }
    return false;
  }

  _entryKeyFor(entryIdOrProfileId) {
    if (!entryIdOrProfileId) return '';
    if (this.envs.has(entryIdOrProfileId)) return entryIdOrProfileId;
    let fallback = '';
    for (const [key, e] of this.envs) {
      if (e.profileId !== entryIdOrProfileId) continue;
      if (key === e.profileId) return key;
      if (!fallback || e.id === this.activeId) fallback = key;
    }
    return fallback;
  }

  envsList() {
    return [...this.envs.values()].map((e) => ({
      id: e.id, profileId: e.profileId, name: e.name, group: e.group || '',
      active: e.id === this.activeId, extra: !!e.extra
    }));
  }

  statePayload() {
    return {
      open: this.isOpen(), envs: this.envsList(), activeId: this.activeId,
      count: this.envs.size, collapsed: !!this.collapsed
    };
  }

  _pushState() {
    try {
      if (this.isOpen() && !this.win.webContents.isDestroyed()) {
        this.win.webContents.send('manager:stateChanged', this.statePayload());
      }
    } catch (e) {}
  }

  _harden(win) {
    try {
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      const allowed = pathToFileURL(path.join(__dirname, '..', 'ui', 'manager.html')).href;
      win.webContents.on('will-navigate', (e, url) => {
        if (String(url).split('#')[0].split('?')[0] !== allowed) e.preventDefault();
      });
      win.webContents.on('will-attach-webview', (e) => e.preventDefault());
      win.webContents.session.setPermissionRequestHandler((wc, permission, cb) => cb(false));
    } catch (e) {}
  }

  _displayScale() {
    try {
      if (this.win && !this.win.isDestroyed()) {
        const disp = screen.getDisplayMatching(this.win.getBounds());
        if (disp && disp.scaleFactor > 0) return disp.scaleFactor;
      }
    } catch (e) {}
    return 1;
  }

  _computeRectFallback() {
    const win = this.win;
    const scale = this._displayScale();
    let cb = { width: 1000, height: 700 };
    try { if (win && !win.isDestroyed()) cb = win.getContentBounds(); } catch (e) {}
    return { cw: Math.round((cb.width || 1000) * scale), ch: Math.round((cb.height || 700) * scale), scale };
  }

  /** 计算当前环境嵌入区域（父客户区物理像素坐标；圆角卡片舞台留白 + 侧栏宽度随折叠切换） */
  async _computeRect() {
    const scale = this._displayScale();
    let cw = 0, ch = 0;
    if (this.host) {
      try {
        const cs = await this.host.clientSize();
        if (cs && cs.w > 0 && cs.h > 0) { cw = cs.w; ch = cs.h; }
      } catch (e) {}
    }
    if (!cw || !ch) {
      const fb = this._computeRectFallback();
      cw = fb.cw; ch = fb.ch;
    }
    const sidebarDip = this.collapsed ? SIDEBAR_COLLAPSED_DIP : SIDEBAR_DIP;
    const sidebarPx = Math.round(sidebarDip * scale);
    const insetPx = Math.round((STAGE_PAD_DIP + STAGE_BORDER_DIP) * scale);
    const w = Math.max(120, cw - sidebarPx - insetPx * 2);
    const h = Math.max(120, ch - insetPx * 2);
    this._rect = { x: sidebarPx + insetPx, y: insetPx, w, h };
    this._scale = scale;
    return this._rect;
  }

  _scheduleLayout() {
    if (!this.isOpen()) return;
    if (this._layoutTimer) return;
    this._layoutTimer = setTimeout(() => {
      this._layoutTimer = null;
      this._enqueue(() => this._layoutInner()).catch(() => {});
    }, 16);
  }

  async _layoutInner() {
    if (!this.isOpen() || !this.host) return;
    try { if (this.win.isMinimized()) return; } catch (e) {}
    const active = this.activeId ? this.envs.get(this.activeId) : null;
    if (!active) return;
    try {
      const rect = await this._computeRect();
      await this.host.resize(active.hwnd, rect);
      await this.host.raise();
    } catch (e) {}
  }

  _bindWinEvents(win) {
    const relayout = () => this._scheduleLayout();
    win.on('resize', relayout);
    win.on('maximize', relayout);
    win.on('unmaximize', relayout);
    win.on('restore', relayout);
    win.on('move', relayout);
    win.on('show', relayout);
    win.on('focus', () => { try { this.host && this.host.raise().catch(() => {}); } catch (e) {} });
    win.on('minimize', () => { try { this.host && this.host.raise().catch(() => {}); } catch (e) {} });
    win.on('close', (e) => {
      if (this.allowClose) return;
      e.preventDefault();
      this._onCloseRequested();
    });
    win.on('closed', () => {
      this._destroyHost();
      this.win = null;
      this._rect = null;
    });
  }

  _destroyHost() {
    try { if (this.host) this.host.close(); } catch (e) {}
    this.host = null;
  }

  _onHostEvent(line) {
    if (!line || !this.isOpen()) return;
    try {
      if (line.startsWith('EVENT NEWWIN ')) {
        const m = /^EVENT NEWWIN (\d+) (\d+) ?(\S*)$/.exec(line);
        if (!m) return;
        const pid = Number(m[1]);
        const hwnd = m[2];
        let title = '';
        try { title = m[3] ? Buffer.from(m[3], 'base64').toString('utf8') : ''; } catch (e) {}
        this._enqueue(() => this._adoptNewWindow(pid, hwnd, title)).catch(() => {});
      } else if (line.startsWith('EVENT WINGONE ')) {
        const m = /^EVENT WINGONE (\d+)$/.exec(line);
        if (!m) return;
        this._enqueue(() => this._onWindowGone(m[1])).catch(() => {});
      }
    } catch (e) {}
  }

  async _ensureWindowInner() {
    if (this.isOpen()) return this.win;
    if (this._creating) return this._creating;
    this._creating = (async () => {
      const wa = screen.getPrimaryDisplay().workAreaSize;
      const width = Math.min(1360, Math.max(1000, Math.round(wa.width * 0.78)));
      const height = Math.min(880, Math.max(660, Math.round(wa.height * 0.84)));
      let icon = this.iconPath;
      try {
        const img = nativeImage.createFromPath(this.iconPath);
        if (img && !img.isEmpty()) icon = img;
      } catch (e) {}
      const win = new BrowserWindow({
        width, height,
        minWidth: 920, minHeight: 620,
        title: MANAGER_TITLE,
        icon,
        show: false,
        frame: true,
        backgroundColor: '#eef2f8',
        autoHideMenuBar: true,
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webviewTag: false,
          preload: path.join(__dirname, 'preload.js')
        }
      });
      try { win.setMenuBarVisibility(false); win.setMenu(null); } catch (e) {}
      try { if (typeof win.setIcon === 'function' && icon) win.setIcon(icon); } catch (e) {}
      this._harden(win);
      // 复用同一 ManagerWindow 实例重新打开时，重置关闭守卫（否则新窗口会被直接关闭、不弹三选一）
      this.allowClose = false;
      this._closeDialogOpen = false;
      this._bulkClosing = false;
      this.win = win;
      await win.loadFile(path.join(__dirname, '..', 'ui', 'manager.html'));
      const hwnd = hwndOfWindow(win);
      this._parentHwnd = hwnd;
      this.host = new WindowHost(hwnd, { logger: this.logger, dataDir: this.dataDir });
      this.host.onEvent = (line) => this._onHostEvent(line);
      await this.host.start();
      await this._computeRect();
      this._bindWinEvents(win);
      this._pushState();
      return win;
    })();
    try { return await this._creating; } finally { this._creating = null; }
  }

  /** 创建（或复用）管理器窗口；首次调用时加载界面并启动窗口宿主进程，窗口保持隐藏直到第一个环境嵌入 */
  ensureWindow() {
    return this._enqueue(() => this._ensureWindowInner());
  }

  /**
   * 统一窗口启动前的预嵌入准备：确保隐藏的管理器窗口与宿主就绪，返回父窗口句柄与目标矩形。
   * 隐藏启动器据此在 Chrome 首次显示前就把窗口转为管理器子窗口（不产生任务栏按钮、不闪独立窗口）。
   */
  prepareHiddenEmbed() {
    return this._enqueue(async () => {
      await this._ensureWindowInner();
      const rect = await this._computeRect();
      return { parentHwnd: this._parentHwnd || '', rect };
    });
  }

  /** 并入失败时释放预嵌入窗口：还原为独立顶层窗口并显示（若管理器内已无环境则关闭管理器） */
  releaseWindow(hwnd) {
    if (!hwnd) return Promise.resolve();
    return this._enqueue(async () => {
      try {
        if (this.host) await this.host.detach(String(hwnd), await this._managerScreenBounds());
      } catch (e) {}
      if (this.envs.size === 0) await this._closeWindowInternal();
    });
  }

  async _findHwnd(profileId) {
    const inst = this.launcher.get(profileId);
    if (!inst) return '';
    if (inst.hwnd) return String(inst.hwnd);
    const pid = inst.browserPid || inst.pid || 0;
    if (!pid || !this.host) return '';
    try {
      const r = await this.host.find(pid);
      const m = /FOUND (\d+)/.exec(r || '');
      if (m) { inst.hwnd = Number(m[1]); return m[1]; }
    } catch (e) {}
    return '';
  }

  /** 把当前以独立窗口运行的其他环境并入管理器（隐藏 → 嵌入，保持页面状态不刷新） */
  async _adoptRunning(excludeId, rect) {
    if (!this.host) return;
    const list = this.launcher.list ? this.launcher.list() : [];
    for (const inst of list) {
      const id = inst && inst.profileId;
      if (!id || id === excludeId || inst.headless) continue;
      if (this._hasProfile(id)) continue;
      try {
        const h = await this._findHwnd(id);
        if (!h) continue;
        await this.host.hide(h).catch(() => {});
        await this.host.attach(h, rect);
        const profile = this.profiles && this.profiles.get(id);
        this.envs.set(id, {
          id,
          profileId: id,
          name: (profile && profile.name) || (inst.profile && inst.profile.name) || id,
          baseName: (profile && profile.name) || (inst.profile && inst.profile.name) || id,
          group: (profile && profile.group) || '',
          hwnd: h,
          extra: false,
          pid: inst.browserPid || inst.pid || 0
        });
        inst.embedded = true;
      } catch (e) {
        this.logger.warn('并入已运行环境失败（跳过）', { profileId: id, err: String(e && e.message || e) });
      }
    }
  }

  /** 只隐藏除目标外的所有环境窗口（在队列内执行） */
  async _hideOthersInQueue(targetKey) {
    for (const [key, e] of this.envs) {
      if (key === targetKey || !e.hwnd) continue;
      try { await this.host.hide(e.hwnd); } catch (err) { this.logger.warn('切换环境隐藏旧窗口失败', { id: key, err: String(err && err.message || err) }); }
    }
  }

  /** 队列内切换当前显示窗口：隐藏其它、同步尺寸、显示并聚焦、置顶遮罩 */
  async _activateInQueue(targetKey) {
    const target = this.envs.get(targetKey);
    if (!target || !this.host) return false;
    await this._hideOthersInQueue(targetKey);
    this.activeId = targetKey;
    try {
      const rect = await this._computeRect();
      await this.host.resize(target.hwnd, rect).catch((err) => { this.logger.warn('切换环境同步尺寸失败', { profileId: target.profileId, err: String(err && err.message || err) }); });
      await this.host.show(target.hwnd);
    } catch (e) {
      this.logger.warn('切换统一窗口环境失败', { profileId: target.profileId, err: String(e && e.message || e) });
    }
    return true;
  }

  /** 把一个环境加入统一管理窗口（先并入已运行的独立窗口，再嵌入新环境并切换为当前） */
  addEnv(profileId, hwnd) {
    return this._enqueue(async () => {
      const profile = this.profiles ? this.profiles.get(profileId) : null;
      await this._ensureWindowInner();
      if (!this.host) throw new Error('窗口宿主未就绪');

      const rect = await this._computeRect();
      if (!this._hasProfile(profileId)) {
        await this._adoptRunning(profileId, rect);
      }

      if (!this.envs.has(profileId)) {
        const h = hwnd ? String(hwnd) : await this._findHwnd(profileId);
        if (!h) throw new Error('未找到该环境的浏览器窗口');
        await this.host.attach(h, rect);
        const inst = this.launcher.get(profileId);
        this.envs.set(profileId, {
          id: profileId,
          profileId,
          name: (profile && profile.name) || profileId,
          baseName: (profile && profile.name) || profileId,
          group: (profile && profile.group) || '',
          hwnd: h,
          extra: false,
          pid: (inst && (inst.browserPid || inst.pid)) || 0
        });
        if (inst) { inst.embedded = true; inst.hwnd = Number(h); }
      } else {
        const e = this.envs.get(profileId);
        if (profile) { e.name = profile.name || e.name; e.baseName = profile.name || e.baseName; e.group = profile.group || ''; }
      }

      await this._activateInQueue(profileId);
      this._pushState();
      const win = this.win;
      // 先让嵌入的 Chrome 就位再显示管理器窗口，避免空白/白底闪一下
      if (win && !win.isDestroyed() && !win.isVisible()) {
        try { win.show(); } catch (e) {}
      }
      return this.statePayload();
    });
  }

  /** 切换当前显示的环境/窗口（隐藏旧的、显示新的；不刷新页面） */
  switchTo(entryIdOrProfileId) {
    return this._enqueue(async () => {
      const key = this._entryKeyFor(entryIdOrProfileId);
      const target = key ? this.envs.get(key) : null;
      if (!target) return { ok: false, error: '该环境不在统一管理窗口中' };
      if (!this.isOpen() || !this.host) return { ok: false, error: '管理窗口未打开' };
      if (this.activeId === key) {
        try { await this.host.focus(target.hwnd); } catch (e) {}
        this._pushState();
        return this.statePayload();
      }
      await this._activateInQueue(key);
      this._pushState();
      return this.statePayload();
    });
  }

  /**
   * 判断新窗口是否为无痕/非默认浏览器上下文：通过该环境 Chrome 调试端口的
   * Target.getBrowserContexts / getTargets 查询页面所在 browserContextId 是否非默认上下文。
   */
  async _detectIncognitoWindow(profileId, winTitle) {
    const inst = this.launcher.get(profileId);
    const port = inst && inst.port;
    if (!port) return false;
    const getJson = (p) => new Promise((resolve) => {
      try {
        const req = http.get('http://127.0.0.1:' + port + p, { timeout: 1500 }, (res) => {
          let b = ''; res.on('data', (c) => { b += c; });
          res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve(null); });
      } catch (e) { resolve(null); }
    });
    const ver = await getJson('/json/version');
    if (!ver || !ver.webSocketDebuggerUrl) return false;
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; try { ws.close(); } catch (e) {} resolve(!!v); };
      let ws = null;
      try { ws = new WebSocket(ver.webSocketDebuggerUrl); } catch (e) { resolve(false); return; }
      const timer = setTimeout(() => finish(false), 2500);
      let nextId = 0;
      const pending = new Map();
      const send = (method, params) => new Promise((res) => {
        const id = ++nextId;
        pending.set(id, res);
        try { ws.send(JSON.stringify({ id, method, params: params || {} })); } catch (e) { res(null); }
      });
      ws.on('message', (m) => {
        let d; try { d = JSON.parse(m.toString()); } catch (e) { return; }
        if (d.id && pending.has(d.id)) { const r = pending.get(d.id); pending.delete(d.id); r(d.result || {}); }
      });
      ws.on('error', () => { clearTimeout(timer); finish(false); });
      ws.on('open', async () => {
        try {
          const bc = await send('Target.getBrowserContexts');
          const ctxIds = (bc && bc.browserContextIds) || [];
          if (!ctxIds.length) { clearTimeout(timer); finish(false); return; }
          const tg = await send('Target.getTargets');
          const def = (bc && bc.defaultBrowserContextId) || '';
          const wt = String(winTitle || '').replace(/\s*-?\s*(Google Chrome|Chromium)\s*$/i, '').trim();
          const pages = ((tg && tg.targetInfos) || []).filter((t) => t.type === 'page' && t.browserContextId && t.browserContextId !== def && ctxIds.includes(t.browserContextId));
          let hit = false;
          for (const p of pages) {
            const pt = String(p.title || '').trim();
            const pu = String(p.url || '').trim();
            if (!wt) { hit = true; break; }
            if (pt && (wt === pt || wt.indexOf(pt) === 0 || pt.indexOf(wt) === 0)) { hit = true; break; }
            if (pu && wt.indexOf(pu) >= 0) { hit = true; break; }
          }
          if (!hit && pages.length === 1) hit = true;
          clearTimeout(timer);
          finish(hit);
        } catch (e) { clearTimeout(timer); finish(false); }
      });
    });
  }

  /** 宿主发现环境进程新建顶层窗口（Ctrl+N / Ctrl+Shift+N 无痕等）：嵌入为附加条目 */
  async _adoptNewWindow(pid, hwnd, title) {
    if (!this.host || !this.envs.has) return;
    if (!this.isOpen()) return;
    const hStr = String(hwnd);
    for (const e of this.envs.values()) { if (e.hwnd === hStr) return; }
    // 找到该 pid 对应的环境（主条目的浏览器进程或窗口 pid）
    let owner = null;
    for (const e of this.envs.values()) {
      let ep = 0;
      const inst = this.launcher.get(e.profileId);
      if (inst) ep = Number(inst.browserPid || inst.pid || 0);
      if (!ep) ep = Number(e.pid || 0);
      if (ep && ep === Number(pid)) {
        if (!e.extra) { owner = e; break; }
        if (!owner) owner = e;
      }
    }
    if (!owner) return;
    const profileId = owner.profileId;
    const key = profileId + '::' + hStr;
    if (this.envs.has(key)) return;
    let isIncognito = /无痕|incognito|inprivate/i.test(title || '');
    if (!isIncognito) { try { isIncognito = await this._detectIncognitoWindow(profileId, title); } catch (e) {} }
    const suffix = isIncognito ? ' · 无痕' : ' · 新窗口';
    try {
      const rect = await this._computeRect();
      await this.host.attach(hStr, rect);
      this.envs.set(key, {
        id: key,
        profileId,
        name: owner.baseName + suffix,
        baseName: owner.baseName,
        group: owner.group || '',
        hwnd: hStr,
        extra: true,
        pid: owner.pid || 0
      });
      await this._activateInQueue(key);
      this._pushState();
      this.logger.info('已把环境新建窗口并入统一管理窗口', { profileId, hwnd: hStr, incognito: isIncognito });
    } catch (e) {
      this.logger.warn('并入环境新建窗口失败', { profileId, hwnd: hStr, err: String(e && e.message || e) });
    }
  }

  async _afterRemovalInQueue() {
    if (!this.isOpen()) return;
    if (this.envs.size >= 2) {
      if (!this.activeId || !this.envs.has(this.activeId)) {
        const first = this.envs.keys().next().value;
        await this._activateInQueue(first);
      }
      return;
    }
    if (this.envs.size === 1) {
      await this._promoteLastInQueue();
      return;
    }
    await this._closeWindowInternal();
  }

  async _onWindowGone(hwnd) {
    const hStr = String(hwnd);
    let key = '';
    for (const [k, e] of this.envs) { if (e.hwnd === hStr) { key = k; break; } }
    if (!key) return;
    const e = this.envs.get(key);
    this.envs.delete(key);
    if (this.activeId === key) this.activeId = null;
    const inst = this.launcher.get(e.profileId);
    if (inst) inst.embedded = this._hasProfile(e.profileId);
    if (!this.isOpen()) return;
    if (!this._hasProfile(e.profileId)) {
      // 该环境最后一个窗口都没了：同步主界面运行状态（浏览器进程退出时 onExit 也会触发）
      try { if (this.onProfileWindowGone) this.onProfileWindowGone(e.profileId); } catch (err) {}
    }
    if (this._bulkClosing) return;
    await this._afterRemovalInQueue();
    this._pushState();
  }

  /** 侧栏 × / 主界面关闭环境：附加窗口只关该窗口；主窗口关闭整个环境 */
  closeEnvById(entryIdOrProfileId) {
    return this._enqueue(async () => {
      const key = this._entryKeyFor(entryIdOrProfileId);
      const e = key ? this.envs.get(key) : null;
      if (!e) return { ok: false, error: '该环境不在统一管理窗口中' };
      if (e.extra) {
        try { if (e.hwnd && this.host) await this.host.postClose(e.hwnd).catch(() => {}); } catch (err) {}
        this.envs.delete(key);
        if (this.activeId === key) this.activeId = null;
        await this._afterRemovalInQueue();
        this._pushState();
        return this.statePayload();
      }
      try {
        if (e.hwnd && this.host) await this.host.postClose(e.hwnd).catch(() => {});
      } catch (err) {}
      try { await this.closeEnv(e.profileId); } catch (err) {}
      await this._removeProfileInQueue(e.profileId);
      return this.statePayload();
    });
  }

  async _removeProfileInQueue(profileId) {
    let removedAny = false;
    for (const [key, e] of [...this.envs.entries()]) {
      if (e.profileId !== profileId) continue;
      this.envs.delete(key);
      if (this.activeId === key) this.activeId = null;
      removedAny = true;
    }
    if (!removedAny) return;
    const inst = this.launcher.get(profileId);
    if (inst) inst.embedded = false;
    if (!this.isOpen()) return;
    if (this._bulkClosing) return;
    await this._afterRemovalInQueue();
    this._pushState();
  }

  /** 环境 Chrome 进程退出（用户关闭 / 侧栏关闭 / 崩溃）时的统一处理 */
  handleChromeExit(profileId) {
    return this._enqueue(() => this._removeProfileInQueue(profileId));
  }

  async _managerScreenBounds() {
    if (this.host) {
      try {
        const wr = await this.host.windowRect();
        if (wr && wr.w > 50 && wr.h > 50) return wr;
      } catch (e) {}
    }
    const win = this.win;
    let scale = 1;
    let b = { x: 0, y: 0, width: 1280, height: 800 };
    try {
      const disp = screen.getDisplayMatching(win.getBounds());
      scale = disp.scaleFactor || 1;
      b = win.isMaximized() ? disp.workArea : win.getBounds();
    } catch (e) {}
    return {
      x: Math.round(b.x * scale),
      y: Math.round(b.y * scale),
      w: Math.round(b.width * scale),
      h: Math.round(b.height * scale)
    };
  }

  /** 只剩最后一个窗口：还原为独立顶层窗口（恢复标题栏与三个按钮），并关闭管理器窗口 */
  async _promoteLastInQueue() {
    const entries = [...this.envs.entries()];
    if (!entries.length) { await this._closeWindowInternal(); return; }
    const [id, e] = entries[0];
    const rect = await this._managerScreenBounds();
    try {
      if (this.host) await this.host.detach(e.hwnd, rect);
    } catch (err) {
      this.logger.warn('最后一个环境还原为独立窗口失败', { profileId: e.profileId, err: String(err && err.message || err) });
    }
    const inst = this.launcher.get(e.profileId);
    if (inst) inst.embedded = false;
    this.envs.delete(id);
    this.activeId = null;
    await this._closeWindowInternal();
    this.logger.info('统一窗口只剩一个环境，已自动还原为独立窗口', { profileId: e.profileId });
  }

  async _closeWindowInternal() {
    this.allowClose = true;
    this._destroyHost();
    const win = this.win;
    this.win = null;
    this.envs.clear();
    this.activeId = null;
    this._rect = null;
    if (win && !win.isDestroyed()) {
      try { win.close(); } catch (e) { try { win.destroy(); } catch (e2) {} }
    }
    try { this.onManagerClosed(this.statePayload()); } catch (e) {}
  }

  /** 侧栏折叠/展开（持久化并立即同步嵌入窗口区域） */
  setCollapsed(flag) {
    return this._enqueue(async () => {
      const next = !!flag;
      if (this.collapsed === next) return this.statePayload();
      this.collapsed = next;
      try {
        if (this.settingsStore) {
          const cur = this.settingsStore.read('settings', {}) || {};
          this.settingsStore.write('settings', Object.assign({}, cur, { managerSidebarCollapsed: next }));
        }
      } catch (e) {}
      if (this.isOpen()) await this._layoutInner();
      this._pushState();
      return this.statePayload();
    });
  }

  /** 关闭管理器窗口（点右上角 × / Alt+F4）：弹窗四选一 */
  async _onCloseRequested() {
    if (this._closeDialogOpen || !this.isOpen()) return;
    this._closeDialogOpen = true;
    const n = this.envs.size;
    const active = this.activeId ? this.envs.get(this.activeId) : null;
    try {
      let choice = 3;
      let testChoice = process.env.MIRAGE_TEST_MANAGER_CLOSE || '';
      if (!testChoice && process.env.MIRAGE_TEST_HOOKS === '1' && this.dataDir) {
        try { testChoice = String(fs.readFileSync(path.join(this.dataDir, '.test-manager-close'), 'utf8') || '').trim(); } catch (e) {}
      }
      if (testChoice) {
        // 自动化测试钩子：跳过原生弹窗直接按指定选项执行（仅测试环境变量生效）
        const map = { quitAll: 0, minimize: 1, closeCurrent: 2, cancel: 3 };
        choice = Object.prototype.hasOwnProperty.call(map, testChoice) ? map[testChoice] : 3;
      } else {
        const r = await dialog.showMessageBox(this.win, {
          type: 'question',
          title: '关闭多环境管理窗口',
          message: '当前有 ' + n + ' 个环境在统一窗口中运行',
          detail: '请选择关闭方式：\n• 退出全部环境：关闭所有环境并关闭管理窗口\n• 最小化到后台：管理窗口最小化，环境继续运行\n• 仅关闭当前环境：只关闭「' + ((active && active.name) || '当前环境') + '」',
          buttons: ['退出全部环境', '最小化到后台', '仅关闭当前环境', '取消'],
          defaultId: 1,
          cancelId: 3,
          noLink: true
        });
        choice = r && typeof r.response === 'number' ? r.response : 3;
      }
      if (choice === 0) {
        await this._enqueue(async () => {
          this._bulkClosing = true;
          try {
            const entries = [...this.envs.entries()];
            const doneProfiles = new Set();
            for (const [key, e] of entries) {
              try {
                if (e.hwnd && this.host) await this.host.postClose(e.hwnd).catch(() => {});
                if (!e.extra && !doneProfiles.has(e.profileId)) {
                  doneProfiles.add(e.profileId);
                  await this.closeEnv(e.profileId);
                }
              } catch (err) {}
              this.envs.delete(key);
              if (this.activeId === key) this.activeId = null;
            }
          } finally {
            this._bulkClosing = false;
          }
          await this._closeWindowInternal();
        });
      } else if (choice === 1) {
        try { this.win.minimize(); } catch (e) {}
      } else if (choice === 2) {
        const id = this.activeId;
        if (id) await this.closeEnvById(id);
      }
    } catch (e) {
      this.logger.warn('关闭管理器窗口询问失败', { err: String(e && e.message || e) });
    } finally {
      this._closeDialogOpen = false;
    }
  }

  /** 应用退出时强制销毁（不弹窗） */
  destroy() {
    this.allowClose = true;
    this._destroyHost();
    const win = this.win;
    this.win = null;
    this.envs.clear();
    this.activeId = null;
    if (win && !win.isDestroyed()) { try { win.destroy(); } catch (e) {} }
  }
}

module.exports = { ManagerWindow, SIDEBAR_DIP, SIDEBAR_COLLAPSED_DIP, STAGE_PAD_DIP, STAGE_BORDER_DIP, MANAGER_TITLE };
