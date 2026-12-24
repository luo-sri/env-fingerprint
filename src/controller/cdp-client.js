/**
 * cdp-client.js — Chrome DevTools Protocol 客户端（原生 Chrome 版）
 *
 * 核心机制：browser-level WS + Target.setAutoAttach({ autoAttach, waitForDebuggerOnStart, flatten })
 *   - 每个 page target 在启动/新标签创建瞬间被自动附加（sessionId）；
 *   - 先完成 Page.addScriptToEvaluateOnNewDocument + Network.setUserAgentOverride（及按需代理认证），
 *     再 Runtime.runIfWaitingForDebugger 放行；
 *   - session 保持不断开（绝不立刻 detach），因此后续跨进程导航也始终先注入指纹脚本；
 *   - 非 page 或 chrome:// / devtools:// 目标直接放行后 detach，避免卡死浏览器自身 UI。
 */
'use strict';

const WebSocket = require('ws');
const http = require('http');
const { buildInjectionScript } = require('../shared/fp-script');

class CdpClient {
  constructor(logger) {
    this.logger = logger || { info() {}, warn() {}, error() {} };
    this.connections = new Map(); // profileId -> state
  }

  /** 解析需要代理认证的凭据：只有代理存在 username 时才需要开启 Fetch 域 */
  _getProxyAuth(profile) {
    const proxy = (profile && profile.proxy) || {};
    if (proxy.mode === 'none') return null;
    let current = null;
    if (proxy.mode === 'pool' && proxy.pool && proxy.pool.length > 0) {
      current = proxy.pool[proxy.poolIndex || 0];
    } else if (proxy.fixed && proxy.fixed.host) {
      current = proxy.fixed;
    } else if (proxy.channel && proxy.channel.upstream && proxy.channel.upstream.host) {
      current = proxy.channel.upstream;
    } else if (proxy.channel && proxy.channel.host) {
      current = proxy.channel;
    }
    if (!current || !current.host) return null;
    if (!current.username) return null; // 无认证代理绝不能开 Fetch，避免请求暂停竞态
    return { username: current.username, password: current.password || '', label: current.host + ':' + current.port };
  }

  async connect(port, profile, opts) {
    if (this.connections.has(profile.id)) this.disconnect(profile.id);
    const browserInfo = await this._getBrowserInfo(port);
    const browserWs = new WebSocket(browserInfo.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { browserWs.close(); } catch (e) {} reject(new Error('browser ws timeout')); }, 8000);
      browserWs.on('open', () => { clearTimeout(timer); resolve(); });
      browserWs.on('error', (err) => { clearTimeout(timer); reject(err); });
    });

    const script = buildInjectionScript(profile.fingerprint);
    const state = {
      browserWs,
      port,
      profile,
      script,
      msgId: 0,
      pending: new Map(),
      sessions: new Map(),       // sessionId -> sess
      targetSessions: new Map(), // targetId -> sessionId（仅保留有效内容 page）
      preferredTargetId: null,
      closed: false,
      forceReload: !!(opts && opts.forceReload),
      targetConns: new Map(),    // 兼容旧结构（保留空 Map，disconnect 遍历安全）
      proxyAuth: this._getProxyAuth(profile)
    };

    browserWs.on('message', (data) => {
      let msg = null;
      try { msg = JSON.parse(data.toString()); } catch (e) { return; }
      if (!msg) return;
      if (msg.id && state.pending.has(msg.id)) {
        const p = state.pending.get(msg.id);
        state.pending.delete(msg.id);
        clearTimeout(p.timeout);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
        return;
      }
      if (!msg.method) return;

      if (msg.method === 'Target.attachedToTarget') {
        this._handleAttached(state, msg.params || {}).catch((e) => {
          this.logger.warn('autoAttach 处理失败', { err: String(e) });
        });
        return;
      }
      if (msg.method === 'Target.detachedFromTarget') {
        const sid = msg.params && msg.params.sessionId;
        const s = sid && state.sessions.get(sid);
        if (s && state.targetSessions.get(s.targetId) === sid) state.targetSessions.delete(s.targetId);
        if (sid) state.sessions.delete(sid);
        return;
      }
      // 代理认证（flatten 模式事件带顶层 sessionId，回复也必须带同一 sessionId）
      if (msg.method === 'Fetch.authRequired' && msg.sessionId && state.proxyAuth) {
        this._sendBrowser(state, 'Fetch.continueWithAuth', {
          requestId: msg.params.requestId,
          authChallengeResponse: {
            response: 'ProvideCredentials',
            username: state.proxyAuth.username,
            password: state.proxyAuth.password
          }
        }, msg.sessionId).catch(() => {});
        return;
      }
      if (msg.method === 'Fetch.requestPaused' && msg.sessionId && state.proxyAuth) {
        this._sendBrowser(state, 'Fetch.continueRequest', {
          requestId: msg.params.requestId
        }, msg.sessionId).catch(() => {});
        return;
      }
    });

    browserWs.on('close', () => {
      state.closed = true;
      for (const [, p] of state.pending) { clearTimeout(p.timeout); try { p.reject(new Error('browser ws closed')); } catch (e) {} }
      state.pending.clear();
      if (this.connections.get(profile.id) === state) this.connections.delete(profile.id);
    });
    browserWs.on('error', (err) => {
      if (!state.closed) this.logger.warn('CDP browser ws 错误', { profileId: profile.id, err: String(err) });
    });

    this.connections.set(profile.id, state);

    try {
      // 开启 autoAttach：现有与新创建的 target 都会被自动附加并在启动前暂停
      await this._sendBrowser(state, 'Target.setDiscoverTargets', { discover: true }).catch(() => {});
      await this._sendBrowser(state, 'Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true
      });

      // 等待启动时已存在的 page target 完成注入注册
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const targets = await this._getTargets(port).catch(() => []);
        const pages = (Array.isArray(targets) ? targets : []).filter(t => this._isInjectablePage(t));
        const pendingSessions = [];
        let allReady = true;
        for (const t of pages) {
          const sid = state.targetSessions.get(t.id);
          const sess = sid && state.sessions.get(sid);
          if (!sess || !sess.setupDone) { allReady = false; }
          else pendingSessions.push(sess.ready);
        }
        if (allReady && pages.length > 0) {
          await Promise.all(pendingSessions).catch(() => {});
          break;
        }
        if (pages.length === 0 && Date.now() - (deadline - 5000) > 800) break;
        await new Promise(r => setTimeout(r, 120));
      }

      // 默认首选页面（供 verifyFingerprint / 出口取证使用）
      const targets = await this._getTargets(port).catch(() => []);
      const first = this._pickPage(targets);
      state.preferredTargetId = first ? first.id : null;

      this.logger.info('CDP autoAttach 注入已就绪', {
        profileId: profile.id, port,
        sessions: state.targetSessions.size,
        proxyAuthEnabled: !!state.proxyAuth
      });
      return { ok: true, pagesInjected: state.targetSessions.size, autoAttach: true };
    } catch (e) {
      this.disconnect(profile.id);
      throw e;
    }
  }

  _isInjectablePage(t) {
    if (!t || t.type !== 'page') return false;
    const u = String(t.url || '');
    if (/^(chrome|devtools|chrome-extension|edge|chrome-search|chrome-untrusted):/i.test(u)) return false;
    return true;
  }

  /** 处理单个 autoAttach session */
  async _handleAttached(state, params) {
    const sessionId = params.sessionId;
    if (!sessionId || state.closed) return null;
    if (state.sessions.has(sessionId)) return state.sessions.get(sessionId).ready;

    const targetInfo = params.targetInfo || {};
    const sess = {
      sessionId,
      targetId: targetInfo.targetId || '',
      type: targetInfo.type || '',
      url: targetInfo.url || '',
      setupDone: false,
      ready: null
    };
    sess.ready = this._setupSession(state, sess);
    state.sessions.set(sessionId, sess);
    return sess.ready;
  }

  async _setupSession(state, sess) {
    const { sessionId } = sess;
    const u0 = sess.url || '';
    // chrome://newtab/（用户 Ctrl+T 新标签）保持挂载并预注册脚本，否则用户在新标签地址栏输入网址导航后不会注入；
    // 其余 chrome:// 内部页（设置/扩展等）与 devtools://、非 page 目标放行调试等待后 detach，避免影响浏览器自身 UI。
    const isNewTabInternal = /^chrome:\/\/newtab\/?$/i.test(u0) || /^about:newtab$/i.test(u0);
    const isChromeUrl = /^(chrome|devtools|chrome-extension|edge|chrome-search|chrome-untrusted):/i.test(u0) && !isNewTabInternal;
    if (sess.type !== 'page' || isChromeUrl) {
      await this._sendBrowser(state, 'Runtime.runIfWaitingForDebugger', {}, sessionId, 3000).catch(() => {});
      await this._sendBrowser(state, 'Target.detachFromTarget', { sessionId }, null, 3000).catch(() => {});
      state.sessions.delete(sessionId);
      sess.setupDone = true;
      return false;
    }

    const fp = state.profile.fingerprint || {};
    try {
      await this._sendBrowser(state, 'Page.enable', {}, sessionId);
      await this._sendBrowser(state, 'Network.enable', {}, sessionId).catch(() => {});

      // UA-CH 网络层 Client Hints 覆盖（acceptLanguage 不带 ;q= 权重）
      try {
        const cleanLang = Array.isArray(fp.languages) && fp.languages.length ? fp.languages.join(',') : 'zh-CN,zh';
        const meta = {
          brands: fp.uaBrands || [],
          fullVersionList: fp.uaFullVersionList || fp.uaBrands || [],
          fullVersion: fp.uaFullVersion || '',
          platform: fp.uaPlatform || 'Windows',
          platformVersion: fp.uaPlatformVersion || '10.0.0',
          architecture: fp.uaArchitecture || 'x86',
          bitness: fp.uaBitness || '64',
          model: fp.uaModel || '',
          mobile: !!fp.uaMobile,
          wow64: !!fp.uaWow64
        };
        await this._sendBrowser(state, 'Network.setUserAgentOverride', {
          userAgent: fp.userAgent,
          acceptLanguage: cleanLang,
          platform: fp.platform || 'Win32',
          userAgentMetadata: meta
        }, sessionId);
      } catch (e) {
        this.logger.warn('Network.setUserAgentOverride 失败（不影响页面脚本注入）', { err: String(e) });
      }

      // 核心：先注册新文档脚本，再放行 debugger —— 首个文档的内联脚本执行前指纹已就绪
      await this._sendBrowser(state, 'Page.addScriptToEvaluateOnNewDocument', { source: state.script }, sessionId);

      // 代理认证：仅在代理有 username 时在该 session 上开启 Fetch
      if (state.proxyAuth) {
        await this._sendBrowser(state, 'Fetch.enable', {
          handleAuthRequests: true,
          patterns: [{ urlPattern: '*' }]
        }, sessionId).then(() => {
          this.logger.info('代理认证已在 session 开启', { targetId: sess.targetId, proxy: state.proxyAuth.label });
        }).catch((e) => {
          this.logger.warn('Fetch.enable 失败', { err: String(e) });
        });
      }

      await this._sendBrowser(state, 'Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});

      if (!state.closed) {
        state.targetSessions.set(sess.targetId, sessionId);
        if (isNewTabInternal) {
          // newtab 内部页本身不执行指纹脚本（脚本已注册，用户导航到 Web 页时生效）
          sess.setupDone = true;
          return true;
        }
        // 对已加载但未注入的 http(s) 页面 reload 一次使其生效。
        // 注意：若文档正处于 loading（如 Target.createTarget 新建标签被 debugger 暂停在首帧），
        // 我们注册的脚本已对该首帧生效，先给它短暂执行窗口，避免多余的 Page.reload 闪烁。
        let hasFp = false, isLoading = false;
        try {
          const chk = await this._sendBrowser(state, 'Runtime.evaluate', {
            expression: 'JSON.stringify({fp:!!window.__mirageFpApplied, r:document.readyState})', returnByValue: true
          }, sessionId, 2500);
          const raw = chk && chk.result && chk.result.value;
          if (raw) { const o = JSON.parse(raw); hasFp = !!o.fp; isLoading = o.r === 'loading'; }
        } catch (e) {}
        if (!hasFp && isLoading && !state.forceReload) {
          for (let k = 0; k < 12 && !hasFp; k++) {
            await new Promise(r => setTimeout(r, 120));
            try {
              const chk2 = await this._sendBrowser(state, 'Runtime.evaluate', {
                expression: 'window.__mirageFpApplied ? "1" : "0"', returnByValue: true
              }, sessionId, 2000);
              hasFp = !!(chk2 && chk2.result && chk2.result.value === '1');
            } catch (e) { break; }
          }
        }
        if ((!hasFp && /^https?:/i.test(sess.url || '')) || state.forceReload) {
          if (/^https?:/i.test(sess.url || '')) {
            await this._sendBrowser(state, 'Page.reload', {}, sessionId, 3000).catch(() => {});
            this.logger.info('已存在页面刷新以注入指纹', { url: sess.url.slice(0, 80) });
          } else {
            // about:blank 等本地空页立即执行一次，保证立即可读
            await this._sendBrowser(state, 'Runtime.evaluate', { expression: state.script }, sessionId, 2500).catch(() => {});
          }
        }
      }
    } catch (e) {
      // 若 session 中途断开，确保不残留 paused 状态
      try { await this._sendBrowser(state, 'Runtime.runIfWaitingForDebugger', {}, sessionId, 1500); } catch (_) {}
    }
    sess.setupDone = true;
    return true;
  }

  _stateForPort(port) {
    for (const [, st] of this.connections) {
      if (st.port === Number(port)) return st;
    }
    return null;
  }

  _sendBrowser(state, method, params, sessionId, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (state.closed || !state.browserWs || state.browserWs.readyState !== WebSocket.OPEN) {
        return reject(new Error('CDP browser ws 未连接'));
      }
      const id = ++state.msgId;
      const timeout = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(method + ' 超时'));
      }, timeoutMs || 10000);
      state.pending.set(id, { resolve, reject, timeout });
      const payload = { id, method, params: params || {} };
      if (sessionId) payload.sessionId = sessionId;
      try {
        state.browserWs.send(JSON.stringify(payload));
      } catch (e) {
        clearTimeout(timeout);
        state.pending.delete(id);
        reject(e);
      }
    });
  }

  disconnect(profileId) {
    const c = this.connections.get(profileId);
    if (!c) return;
    c.closed = true;
    for (const [, p] of c.pending || []) {
      try { clearTimeout(p.timeout); p.reject(new Error('disconnected')); } catch (e) {}
    }
    if (c.pending) c.pending.clear();
    c.sessions && c.sessions.clear();
    c.targetSessions && c.targetSessions.clear();
    for (const [, tConn] of (c.targetConns || new Map())) {
      try { tConn.ws.close(); } catch (e) {}
    }
    try { c.browserWs.close(); } catch (e) {}
    this.connections.delete(profileId);
  }

  isConnected(profileId) {
    return this.connections.has(profileId);
  }

  /** 在指定 target 上执行 CDP 命令（优先复用已保持的 autoAttach session，否则临时开 WS） */
  async _sendToPageTarget(port, targetId, method, params) {
    const state = this._stateForPort(port);
    const sid = state && state.targetSessions.get(targetId);
    if (state && sid && state.sessions.has(sid)) {
      return this._sendBrowser(state, method, params, sid);
    }
    const targets = await this._getTargets(port);
    const t = (targets || []).find(x => x.id === targetId);
    if (!t || !t.webSocketDebuggerUrl) throw new Error('target 不存在');
    const ws = await this._openTargetWs(t.webSocketDebuggerUrl);
    const conn = this._createConn(ws, 'tmp-page');
    try { return await this._send(conn, method, params || {}); }
    finally { try { ws.close(); } catch (e) {} }
  }

  /** 激活（切换前台标签）指定 target */
  async _activateTarget(port, targetId) {
    const state = this._stateForPort(port);
    if (state) await this._sendBrowser(state, 'Target.activateTarget', { targetId }).catch(() => {});
    await this._sendToPageTarget(port, targetId, 'Page.bringToFront', {}).catch(() => {});
  }

  /** 聚焦并把指定页面带到前台 */
  async bringToFront(port, targetId) {
    try {
      const targets = await this._getTargets(port);
      const t = targetId ? targets.find(x => x.id === targetId) : this._pickPage(targets, this._stateForPort(port));
      if (!t) return false;
      await this._activateTarget(port, t.id);
      return true;
    } catch (e) { return false; }
  }

  /**
   * 确保打开 IP 检测页且指纹已在文档脚本前注入。
   * - 若已存在相同面板页 → 激活该标签（若未注入指纹则刷新）；
   * - 若存在 about:blank 标签 → 用 Page.navigate 导航它（autoAttach session 已就绪）；
   * - 若恢复出了其他 http(s) 标签 → 保留它们（connect 时已刷新注入），额外 Target.createTarget 新开检测页标签。
   */
  async ensurePanelPage(port, url) {
    const targets = await this._getTargets(port).catch(() => []);
    const pages = (Array.isArray(targets) ? targets : []).filter(t => this._isInjectablePage(t) && t.url && !t.url.startsWith('devtools://'));
    const baseKey = String(url || '').split('?')[0];

    let chosen = pages.find(t => t.url === url) || pages.find(t => baseKey && t.url.startsWith(baseKey));
    if (chosen) {
      const st = this._stateForPort(port);
      if (st) st.preferredTargetId = chosen.id;
      await this._sendToPageTarget(port, chosen.id, 'Page.navigate', { url }).catch(() => {});
      await this._activateTarget(port, chosen.id);
      return { ok: true, targetId: chosen.id };
    }

    const blank = pages.find(t => t.url === 'about:blank' || t.url === '' || t.url === 'about:newtab');
    if (blank) {
      const st = this._stateForPort(port);
      if (st) st.preferredTargetId = blank.id;
      await this._sendToPageTarget(port, blank.id, 'Page.navigate', { url });
      await this._activateTarget(port, blank.id);
      return { ok: true, targetId: blank.id };
    }

    // 无 about:blank（例如恢复了其他用户标签）→ 新开检测页标签
    const st = this._stateForPort(port);
    if (st) {
      try {
        const r = await this._sendBrowser(st, 'Target.createTarget', { url: url || 'about:blank' });
        const targetId = r && r.targetId;
        if (targetId) {
          st.preferredTargetId = targetId;
          await this._activateTarget(port, targetId).catch(() => {});
          return { ok: true, targetId };
        }
      } catch (e) {}
    }

    // 兜底：复用第一个内容页
    const first = this._pickPage(targets);
    if (!first) return { ok: false };
    if (st) st.preferredTargetId = first.id;
    await this._sendToPageTarget(port, first.id, 'Page.navigate', { url });
    await this._activateTarget(port, first.id);
    return { ok: true, targetId: first.id };
  }

  /** 导航当前页面（优先当前首选目标） */
  async navigateTo(port, url) {
    try {
      const targets = await this._getTargets(port);
      const st = this._stateForPort(port);
      const page = this._pickPage(targets, st && st.preferredTargetId);
      if (!page) return false;
      if (st) st.preferredTargetId = page.id;
      await this._sendToPageTarget(port, page.id, 'Page.navigate', { url });
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 验证指纹是否真实注入到页面（默认读取当前检测页/首选内容页） */
  async verifyFingerprint(port, profile, opts) {
    const o = opts || {};
    const wait = o.skipWait ? 30 : 400;
    await new Promise(r => setTimeout(r, wait));

    const targets = await this._getTargets(port);
    const st = this._stateForPort(port);
    const preferred = (o.targetId || (st && st.preferredTargetId)) || null;
    const page = this._pickPage(targets, preferred);
    if (!page) return { matched: false, error: 'no page target' };

    const ws = await this._openTargetWs(page.webSocketDebuggerUrl);
    const conn = this._createConn(ws, profile.id + ':verify');
    let msgId = 0;
    const pending = new Map();
    const _send = (method, params) => new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(method + ' timeout')); } }, 8000);
    });
    ws.removeAllListeners('message');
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

    await _send('Runtime.enable');
    const expr = 'JSON.stringify((function(){' +
      'var glInfo={v:"",r:""};' +
      'try{var c=document.createElement("canvas");var gl=c.getContext("webgl");' +
      'if(gl){var ext=gl.getExtension("WEBGL_debug_renderer_info");' +
      'if(ext){glInfo.v=String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL));glInfo.r=String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));}}}' +
      'catch(e){}' +
      'var canvasFp="";' +
      'try{var cv=document.createElement("canvas");cv.width=240;cv.height=40;' +
      'var ctx=cv.getContext("2d");ctx.textBaseline="top";ctx.font="14px Arial";' +
      'ctx.fillStyle="#f60";ctx.fillRect(0,0,240,40);ctx.fillStyle="#069";' +
      'ctx.fillText("BrowserFP<canvas> test 123",4,18);canvasFp=cv.toDataURL().slice(-60);}catch(e){}' +
      'return{ua:navigator.userAgent,platform:navigator.platform,hw:navigator.hardwareConcurrency,' +
      'dm:navigator.deviceMemory,tz:Intl.DateTimeFormat().resolvedOptions().timeZone,' +
      'lang:navigator.language,wd:navigator.webdriver,' +
      'sw:screen.width,sh:screen.height,dpr:window.devicePixelRatio,' +
      'fp:!!window.__mirageFpApplied,glv:glInfo.v,glr:glInfo.r,canvasFp:canvasFp,href:location.href};' +
      '})())';

    let nav = null;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        const result = await _send('Runtime.evaluate', { expression: expr, returnByValue: true });
        const raw = result && result.result && result.result.value;
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed.fp === true || attempt === 29) { nav = parsed; break; }
        }
      } catch (e) { /* 页面正在导航，稍后重试 */ }
      await new Promise(r => setTimeout(r, 150));
    }
    try { ws.close(); } catch (e) {}
    if (!nav) return { matched: false, error: '指纹脚本未生效（页面未完成加载）' };

    const fp = profile.fingerprint;
    // 时区别名（如 Asia/Chongqing）会被 ICU 规范化为 Asia/Shanghai，比对前做同样规范化避免误报
    let expectedTz = fp.timezone;
    try { expectedTz = new Intl.DateTimeFormat('en-US', { timeZone: fp.timezone }).resolvedOptions().timeZone; } catch (e) {}
    const checks = {
      fpFlag: nav.fp === true,
      platform: nav.platform === fp.platform,
      hardwareConcurrency: nav.hw === fp.hardwareConcurrency,
      deviceMemory: nav.dm === fp.deviceMemory,
      timezone: nav.tz === expectedTz || nav.tz === fp.timezone,
      language: nav.lang === fp.languages[0],
      webdriver: nav.wd === false,
      screenW: nav.sw === fp.screen.width,
      screenH: nav.sh === fp.screen.height,
      dpr: nav.dpr === fp.screen.dpr,
      webglVendor: nav.glv === fp.webgl.unmaskedVendor,
      webglRenderer: nav.glr === fp.webgl.unmaskedRenderer
    };
    const matched = Object.values(checks).every(v => v === true);
    const mismatches = Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => k);

    this.logger.info('指纹验证', { profileId: profile.id, matched, mismatches: mismatches.length ? mismatches : undefined });
    return {
      matched, actual: nav,
      expected: {
        platform: fp.platform, hw: fp.hardwareConcurrency, tz: fp.timezone,
        dm: fp.deviceMemory, lang: fp.languages[0],
        sw: fp.screen.width, sh: fp.screen.height, dpr: fp.screen.dpr,
        glv: fp.webgl.unmaskedVendor, glr: fp.webgl.unmaskedRenderer
      },
      mismatches
    };
  }

  _openTargetWs(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('target ws timeout')); }, 6000);
      ws.on('open', () => { clearTimeout(timer); resolve(ws); });
      ws.on('error', (err) => { clearTimeout(timer); reject(err); });
    });
  }

  /** 在页面上下文执行一段 JS（不导航，保持当前检测页不丢失） */
  async _evalOnPage(port, expression, opts) {
    const o = opts || {};
    const st = this._stateForPort(port);
    let targetId = st && st.preferredTargetId;
    if (targetId) {
      try {
        const r = await this._sendToPageTarget(port, targetId, 'Runtime.evaluate', {
          expression, returnByValue: true, awaitPromise: !!o.awaitPromise
        });
        return r && r.result ? r.result.value : null;
      } catch (e) { /* 回落到临时 WS */ }
    }
    const ws = await this._connectPageWs(port, st);
    if (!ws) return null;
    const conn = this._createConn(ws, 'page-eval');
    try {
      await this._send(conn, 'Runtime.enable').catch(() => {});
      const r = await this._send(conn, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: !!o.awaitPromise
      });
      return r && r.result ? r.result.value : null;
    } catch (e) {
      return null;
    } finally {
      try { ws.close(); } catch (e) {}
    }
  }

  async _sendViaPageWs(port, method, params, preferredTargetId) {
    const st = this._stateForPort(port);
    const targets = await this._getTargets(port).catch(() => []);
    const page = this._pickPage(targets, preferredTargetId || (st && st.preferredTargetId));
    if (!page) return null;
    return this._sendToPageTarget(port, page.id, method, params);
  }

  /** 浏览器内真实联网检测 */
  async checkNetwork(port, timeoutMs, checkUrl) {
    const url = checkUrl || 'https://example.com/';
    const deadline = Date.now() + (timeoutMs || 12000);
    await this._sendViaPageWs(port, 'Page.navigate', { url });
    let failCount = 0;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 800));
      try {
        const r = await this._sendViaPageWs(port, 'Runtime.evaluate', {
          expression: 'JSON.stringify({ ready: document.readyState, title: document.title, bodyLen: document.body ? document.body.innerHTML.length : -1, href: location.href })',
          returnByValue: true
        });
        const raw = r && r.result && r.result.value;
        if (raw) {
          const s = JSON.parse(raw);
          if (s.ready === 'complete' && s.bodyLen > 50) return { ok: true, title: s.title, bodyLen: s.bodyLen };
        }
      } catch (e) {}
      failCount++;
      if (failCount >= 10) return { ok: false, detail: '页面加载超时（8s 无进展）' };
    }
    return { ok: false, detail: '页面加载超时' };
  }

  /** 浏览器内真实出口 IP 取证（整页导航兜底） */
  async getEgressIp(port, timeoutMs) {
    const urls = ['https://v4.ident.me/', 'https://api.ip.sb/ip', 'https://icanhazip.com/'];
    const deadline = Date.now() + (timeoutMs || 18000);
    try {
      for (const url of urls) {
        if (Date.now() >= deadline) break;
        await this._sendViaPageWs(port, 'Page.navigate', { url });
        for (let i = 0; i < 8; i++) {
          await new Promise(r => setTimeout(r, 600));
          const r = await this._sendViaPageWs(port, 'Runtime.evaluate', {
            expression: 'document.body ? document.body.innerText : ""', returnByValue: true
          }).catch(() => null);
          const txt = r && r.result ? r.result.value : '';
          const m = String(txt || '').match(/(\d{1,3}\.){3}\d{1,3}/);
          if (m) return m[0];
          if (Date.now() >= deadline) break;
        }
      }
      return '';
    } catch (e) {
      return '';
    }
  }

  /** 快速出口 IP 取证：在检测页内 fetch 支持 CORS 的 IP 回显服务 */
  async getEgressIpFast(port, timeoutMs) {
    const budget = Math.max(2500, Math.min(8000, timeoutMs || 6000));
    const per = Math.max(1500, budget - 900);
    const expr = '(async function(){' +
      'var urls=["https://v4.ident.me/","https://api.ipify.org/","https://ipv4.icanhazip.com/","https://api.ip.sb/ip"];' +
      'function one(u){return new Promise(function(res,rej){var t=setTimeout(function(){rej(new Error("timeout"))},' + per + ');' +
      'fetch(u,{cache:"no-store"}).then(function(r){return r.text()}).then(function(txt){clearTimeout(t);res(txt)}).catch(function(e){clearTimeout(t);rej(e)})})}' +
      'try{return await Promise.any(urls.map(one));}catch(e){return "";}' +
      '})()';
    let txt = await this._evalOnPage(port, expr, { awaitPromise: true });
    for (let i = 0; i < 2 && !/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(String(txt || '')); i++) {
      await new Promise(r => setTimeout(r, 150));
      txt = await this._evalOnPage(port, expr, { awaitPromise: true });
    }
    const m = String(txt || '').match(/(\d{1,3}\.){3}\d{1,3}/);
    return m ? m[0] : '';
  }

  /** 快速外网可达性检测（页面内 no-cors fetch） */
  async checkExternalFast(port, url, timeoutMs) {
    const target = url || 'https://www.google.com/generate_204';
    const budget = Math.max(2000, Math.min(8000, timeoutMs || 5000));
    const expr = '(async function(){var t0=Date.now();var c=new AbortController();var timer=setTimeout(function(){c.abort()},' + budget + ');' +
      'try{await fetch(' + JSON.stringify(target) + ',{mode:"no-cors",cache:"no-store",signal:c.signal});clearTimeout(timer);return JSON.stringify({ok:true,ms:Date.now()-t0});}' +
      'catch(e){clearTimeout(timer);return JSON.stringify({ok:false,ms:Date.now()-t0,error:String(e)});}})()';
    const v = await this._evalOnPage(port, expr, { awaitPromise: true });
    try { return JSON.parse(v); } catch (e) { return { ok: false, detail: '检测异常' }; }
  }

  /** 是否为真正的网页内容目标（排除自绘壳与 devtools） */
  _isContentTarget(t) {
    if (!t) return false;
    const u = String(t.url || '');
    if (/env-browser\.html/i.test(u)) return false;
    if (u.startsWith('devtools://')) return false;
    return true;
  }

  /** 选择内容页面 target（优先 preferredTargetId → http(s) 非 about:blank 页 → 首个 page） */
  _pickPage(targets, preferredTargetIdOrState) {
    const list = Array.isArray(targets) ? targets : [];
    const preferredId = (preferredTargetIdOrState && typeof preferredTargetIdOrState === 'object')
      ? preferredTargetIdOrState.preferredTargetId
      : preferredTargetIdOrState;
    const pages = list.filter(t => t && t.type === 'page' && this._isContentTarget(t) &&
      !/^(chrome|chrome-extension|chrome-search):/i.test(String(t.url || '')));
    if (preferredId) {
      const p = pages.find(t => t.id === preferredId && t.webSocketDebuggerUrl);
      if (p) return p;
    }
    return pages.find(t => /^https?:/i.test(t.url || '') && t.webSocketDebuggerUrl) ||
      pages.find(t => t.webSocketDebuggerUrl) || null;
  }

  /** 连接到首个 page target（兼容旧接口） */
  async _connectPageWs(port, st) {
    try {
      const targets = await this._getTargets(port);
      const page = this._pickPage(targets, st || this._stateForPort(port));
      if (!page || !page.webSocketDebuggerUrl) return null;
      return await this._openTargetWs(page.webSocketDebuggerUrl);
    } catch (e) {
      return null;
    }
  }

  _createConn(ws, label) {
    const conn = { ws, label, msgId: 0, pending: new Map(), eventListeners: new Map() };
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.id && conn.pending.has(msg.id)) {
          const p = conn.pending.get(msg.id);
          conn.pending.delete(msg.id);
          clearTimeout(p.timeout);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else if (msg.method && conn.eventListeners && conn.eventListeners.size) {
          for (const [k, fn] of [...conn.eventListeners.entries()]) {
            if (k.startsWith(msg.method + ':')) { try { fn(msg.params); } catch (e) {} }
          }
        }
      } catch (e) {}
    });
    ws.on('error', (err) => this.logger.warn('CDP ws 错误', { label, err: String(err) }));
    return conn;
  }

  _send(conn, method, params) {
    const id = ++conn.msgId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { conn.pending.delete(id); reject(new Error(method + ' 超时')); }, 10000);
      conn.pending.set(id, { resolve, reject, timeout });
      conn.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  _getBrowserInfo(port) {
    return new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/json/version`, (res) => {
        let body = ''; res.on('data', (c) => { body += c; });
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      }).on('error', reject);
    });
  }

  _getTargets(port) {
    return new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/json/list`, (res) => {
        let body = ''; res.on('data', (c) => body += c);
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      }).on('error', reject);
    });
  }
}

module.exports = { CdpClient };
