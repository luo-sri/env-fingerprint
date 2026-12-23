/**
 * cdp-client.js — Chrome DevTools Protocol 客户端
 *
 * 方案：browser-level WS 用于 target 发现 + 每个标签页 WS 保持连接注入脚本
 * 标签页 WS 不关闭 → addScriptToEvaluateOnNewDocument 持续有效
 */
'use strict';

const WebSocket = require('ws');
const http = require('http');
const { buildInjectionScript } = require('../shared/fp-script');

class CdpClient {
  constructor(logger) {
    this.logger = logger;
    this.connections = new Map(); // profileId -> { browserWs, port, script, profile, targetConns: Map }
  }

  async connect(port, profile) {
    const browserInfo = await this._getBrowserInfo(port);
    const browserWs = new WebSocket(browserInfo.webSocketDebuggerUrl);

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { browserWs.close(); } catch (e) {} reject(new Error('browser ws timeout')); }, 5000);
      browserWs.on('open', () => { clearTimeout(timer); resolve(); });
      browserWs.on('error', (err) => { clearTimeout(timer); reject(err); });
    });

    const browserConn = this._createConn(browserWs, profile.id + ':browser');
    await this._send(browserConn, 'Target.setDiscoverTargets', { discover: true });

    const targets = await this._getTargets(port);
    const pages = targets.filter((t) => t.type === 'page' && this._isContentTarget(t));

    const script = buildInjectionScript(profile.fingerprint);
    const targetConns = new Map(); // targetId -> conn (保持连接)
    let injectedCount = 0;

    for (const page of pages) {
      try {
        const tConn = await this._injectToTarget(page, profile, script);
        if (tConn) {
          targetConns.set(page.id, tConn);
          injectedCount++;
        }
      } catch (e) {
        this.logger.warn('注入失败', { targetId: page.id, err: String(e) });
      }
    }

    // 监听新标签页自动注入
    browserWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.method === 'Target.targetCreated' && msg.params.targetInfo.type === 'page' && this._isContentTarget(msg.params.targetInfo)) {
          const ti = msg.params.targetInfo;
          // 注意：targetCreated 事件的 targetInfo 不含 webSocketDebuggerUrl（CDP 规范），
          // 且字段名是 targetId（不是 id，id 是 /json/list 的字段名）。
          // 只能拿到 targetId。需通过 /json/list 查询该 target 的 WS 地址再注入。
          this._injectNewTarget(port, ti.targetId, profile, script, targetConns)
            .catch((e) => this.logger.warn('新标签注入失败', { targetId: ti.targetId, err: String(e) }));
        }
      } catch (e) {}
    });

    this.connections.set(profile.id, {
      browserWs,
      port,
      script,
      profile,
      targetConns
    });

    this.logger.info('CDP 连接成功', { profileId: profile.id, port, pagesInjected: injectedCount });
    return { ok: true, pagesInjected: injectedCount };
  }

  /**
   * 新标签页自动注入（解决 targetCreated 不带 webSocketDebuggerUrl 的问题）
   * targetInfo 只有 targetId，需从 /json/list 查询完整信息（含 WS 地址）后再注入。
   * 轮询最多 3 秒，兼容 target 刚创建时 /json/list 尚未刷新的情况。
   */
  async _injectNewTarget(port, targetId, profile, script, targetConns) {
    const deadline = Date.now() + 3000;
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        const targets = await this._getTargets(port);
        const t = targets.find(x => x.id === targetId);
        if (t && t.webSocketDebuggerUrl) {
          if (!this._isContentTarget(t)) return; // 跳过环境浏览器顶部工具栏页面
          const conn = await this._injectToTarget(t, profile, script);
          if (conn) {
            targetConns.set(targetId, conn);
            this.logger.info('新标签页指纹注入成功', { targetId: targetId.slice(0, 12), url: (t.url || '').slice(0, 60) });
          }
          return;
        }
      } catch (e) {
        lastErr = e;
      }
      await new Promise(r => setTimeout(r, 250));
    }
    if (lastErr) this.logger.warn('新标签注入查询失败', { targetId: targetId.slice(0, 12), err: String(lastErr) });
  }

  /** 注入指纹到标签页（WS 保持打开） */
  async _injectToTarget(target, profile, script) {
    if (!target.webSocketDebuggerUrl) return null;
    const targetWs = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { targetWs.close(); } catch (e) {} reject(new Error('target ws timeout')); }, 5000);
      targetWs.on('open', () => { clearTimeout(timer); resolve(); });
      targetWs.on('error', (err) => { clearTimeout(timer); reject(err); });
    });

    const conn = this._createConn(targetWs, profile.id + ':t:' + (target.id || '').slice(0, 8));

    await this._send(conn, 'Page.enable');
    await this._send(conn, 'Network.enable');
    await this._send(conn, 'Runtime.enable').catch(() => {});

    const fp = profile.fingerprint;
    // UA-CH 网络层 Client Hints（Sec-CH-UA-*）只能通过 CDP 设置；独立 try/catch，绝不因参数校验失败阻断指纹脚本注册。
    // 注意 acceptLanguage 不能带 ;q= 权重，否则 Chromium 会把 'zh;q=0.9' 整段当成 navigator.languages 的元素。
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
      await this._send(conn, 'Network.setUserAgentOverride', {
        userAgent: fp.userAgent,
        acceptLanguage: cleanLang,
        platform: fp.platform || 'Win32',
        userAgentMetadata: meta
      });
    } catch (e) {
      this.logger.warn('Network.setUserAgentOverride 失败（不影响页面指纹脚本）', { err: String(e) });
    }

    await this._send(conn, 'Page.addScriptToEvaluateOnNewDocument', { source: script });

    // 对已加载但尚未注入的文档（如 about:blank / file:// 新标签页）立即执行一次，避免等不到 reload 而裸奔
    try {
      const chk = await this._send(conn, 'Runtime.evaluate', {
        expression: 'window.__mirageFpApplied ? "1" : "0"', returnByValue: true
      });
      const hasFp = chk && chk.result && chk.result.value === '1';
      if (!hasFp) {
        await this._send(conn, 'Runtime.evaluate', { expression: script, returnByValue: false }).catch(() => {});
      }
    } catch (e) {}

    // 代理认证：在此 target WS 上启用 Fetch 域（Fetch 只能在 target-level WS 上工作）
    this._setupProxyAuthOnTarget(conn, profile);

    // 对已加载的页面执行 reload，让指纹脚本立即生效。
    // 不在这里阻塞等待 reload 完成（Chrome 的加载事件在受限网络下可能被外部资源拖慢）；
    // 后续 verifyFingerprint / getEgressIpFast 自带重试，页面就绪后自然读到注入结果。
    try {
      const url = target.url || '';
      // 本地占位页 /blank 马上会被导航到检测页，无需 reload；file:// 页面已由 preload 注入无需 reload
      if (url && !url.startsWith('devtools://') && /^https?:/i.test(url)) {
        await this._send(conn, 'Page.reload', {});
        this.logger.info('页面已刷新以注入指纹', { target: (target.id || '').slice(0, 12), url: url.slice(0, 80) });
      }
    } catch (e) {
      this.logger.warn('reload 失败（非致命）', { err: String(e) });
    }

    this.logger.info('指纹注入完成', { target: (target.id || '').slice(0, 12) });
    // 不关闭 WS！保持会话存活，脚本注册才有效
    return conn;
  }

  /** 等待某个 CDP 事件（用于 reload 完成信号） */
  _waitEvent(conn, method, timeoutMs) {
    return new Promise((resolve) => {
      if (!conn.eventListeners) conn.eventListeners = new Map();
      const key = method + ':' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => { conn.eventListeners.delete(key); resolve(null); }, timeoutMs || 3000);
      conn.eventListeners.set(key, (params) => {
        clearTimeout(timer);
        conn.eventListeners.delete(key);
        resolve(params || {});
      });
    });
  }

  /** 等待页面 reload 完成且指纹脚本已挂载（本地页通常 <150ms） */
  async _waitInjectionReady(conn, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 3000);
    while (Date.now() < deadline) {
      try {
        const r = await this._send(conn, 'Runtime.evaluate', {
          expression: 'JSON.stringify({ready:document.readyState,fp:!!window.__mirageFpApplied,href:location.href})',
          returnByValue: true
        });
        const raw = r && r.result && r.result.value;
        if (raw) {
          const s = JSON.parse(raw);
          // 不要求 readyState === 'complete'：检测页会加载站点 favicon 等外部图片，
          // 直连受限网络时 load 事件可能被拖很久；指纹脚本在 document_start 就已执行。
          if (s.fp || !/^https?:/i.test(s.href || '')) return s;
        }
      } catch (e) {}
      await new Promise(r => setTimeout(r, 80));
    }
    return null;
  }

  /** 在 target-level WS 上设置代理认证 */
  _setupProxyAuthOnTarget(conn, profile) {
    const proxy = profile.proxy || {};
    let current = null;
    if (proxy.mode === 'pool' && proxy.pool && proxy.pool.length > 0) {
      // 修正：旧代码误写 proxy.proxyIndex（正确字段是 poolIndex），导致开启代理池后
      // 需要认证的代理永远取不到账号密码，浏览器卡在认证框。
      current = proxy.pool[proxy.poolIndex || 0];
    } else if (proxy.fixed && proxy.fixed.host) {
      current = proxy.fixed;
    }
    // 无代理或直连模式 — 不需要 Fetch 拦截
    if (proxy.mode === 'none' || !current || !current.host) return;
    // 无用户名密码的代理 — Chrome 自身就能处理，不需要 Fetch 拦截
    // Fetch.enable 会让所有请求暂停-放行，引入不必要的延迟和竞态条件
    if (!current.username) return;

    const username = current.username;
    const password = current.password || '';

    // 监听 Fetch 事件
    conn.ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        // 代理认证请求
        if (msg.method === 'Fetch.authRequired') {
          this._send(conn, 'Fetch.continueWithAuth', {
            requestId: msg.params.requestId,
            authChallengeResponse: {
              response: 'ProvideCredentials',
              username: username,
              password: password
            }
          }).catch(() => {});
        }
        // 请求被暂停 — 必须放行，否则浏览器卡死
        if (msg.method === 'Fetch.requestPaused') {
          this._send(conn, 'Fetch.continueRequest', {
            requestId: msg.params.requestId
          }).catch(() => {});
        }
      } catch (e) {}
    });

    // 启用 Fetch 域：仅在需要认证时启用
    this._send(conn, 'Fetch.enable', {
      handleAuthRequests: true,
      patterns: [{ urlPattern: '*' }]
    }).then(() => {
      this.logger.info('代理认证已启用', { target: conn.label, hasCredentials: true, proxy: current.host + ':' + current.port });
    }).catch((e) => {
      this.logger.warn('Fetch.enable 失败', { target: conn.label, err: String(e) });
    });
  }

  disconnect(profileId) {
    const c = this.connections.get(profileId);
    if (!c) return;
    for (const [, tConn] of c.targetConns) {
      try { tConn.ws.close(); } catch (e) {}
    }
    try { c.browserWs.close(); } catch (e) {}
    this.connections.delete(profileId);
  }

  isConnected(profileId) {
    return this.connections.has(profileId);
  }

  /**
   * 验证指纹是否真实注入到 Chrome 页面
   * 通过 CDP 读取 navigator 属性，与配置比对
   * 注意：调用前需确保页面已完成 reload（addScriptToEvaluateOnNewDocument 需要新文档加载）
   */
  async verifyFingerprint(port, profile, opts) {
    // 等待页面 reload 完成（addScriptToEvaluateOnNewDocument 只在**新文档**上生效）。
    // v2.4.4：调用方若已经通过导航（例如出口 IP 取证）让页面重新加载过，可传
    //   opts.skipWait 跳过长等待 —— 每次启动/换 IP 能省下约 1.7s。
    const wait = (opts && opts.skipWait) ? 30 : 2000;
    await new Promise(r => setTimeout(r, wait));

    const targets = await new Promise((resolve, reject) => {
      http.get('http://127.0.0.1:' + port + '/json/list', (res) => {
        let body = ''; res.on('data', c => body += c);
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      }).on('error', reject);
    });
    const page = this._pickPage(targets);
    if (!page) return { matched: false, error: 'no page target' };

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, rej) => {
      const timer = setTimeout(() => { try { ws.close(); } catch(e){} rej(new Error('verify ws timeout')); }, 5000);
      ws.on('open', () => { clearTimeout(timer); r(); });
      ws.on('error', (err) => { clearTimeout(timer); rej(err); });
    });

    const conn = this._createConn(ws, profile.id + ':verify');
    let msgId = 0;
    const pending = new Map();
    const _send = (method, params) => {
      const id = ++msgId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params: params || {} }));
        setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(method + ' timeout')); } }, 8000);
      });
    };
    // 覆盖消息路由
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
    // P7：补全指纹校验维度（原版仅 platform/hw/tz/fp 标记，遗漏 screen/dpr/deviceMemory/webdriver/language/webgl）
    // v2.2.5：新增 Canvas 指纹读取，供"指纹检测中心"展示不同身份的指纹哈希差异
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
      'fp:!!window.__mirageFpApplied,glv:glInfo.v,glr:glInfo.r,canvasFp:canvasFp};' +
      '})())';
    // v2.5.0：reload 是异步的，页面可能还在加载 → 轮询重试直到指纹脚本挂载（最多 ~1.5s），
    // 不再依赖调用方固定等待，也不会因为抢在 reload 前校验而误报"指纹未生效"。
    let nav = null;
    // 环境浏览器首帧加载在部分机器上可能较慢：最多等 ~4.5s（每 150ms 重试）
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
    ws.close();
    if (!nav) return { matched: false, error: '指纹脚本未生效（页面未完成加载）' };

    const fp = profile.fingerprint;
    // P7：全维度比对
    const checks = {
      fpFlag: nav.fp === true,
      platform: nav.platform === fp.platform,
      hardwareConcurrency: nav.hw === fp.hardwareConcurrency,
      deviceMemory: nav.dm === fp.deviceMemory,
      timezone: nav.tz === fp.timezone,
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

    this.logger.info('指纹验证', {
      profileId: profile.id, matched,
      nav: { platform: nav.platform, hw: nav.hw, tz: nav.tz, fp: nav.fp, dm: nav.dm, wd: nav.wd, lang: nav.lang, sw: nav.sw, sh: nav.sh, dpr: nav.dpr },
      mismatches: mismatches.length ? mismatches : undefined
    });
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
    ws.on('close', () => this.logger.info('CDP ws 关闭', { label }));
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
        let body = ''; res.on('data', (c) => body += c);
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

  /**
   * 浏览器内真实联网检测（关键兜底）
   * 导航到测试页，检查页面是否真正加载。
   * 免费代理间歇性失效：启动时单次验证通过 ≠ 浏览器真正能上网。
   * 此方法在浏览器内实际导航并读取结果，是最可靠的真实网络判定。
   * 快速失败：正常站点 1-3 秒即加载完成，超过 8 秒未完成判定为网络不可用。
   * P4 修复：URL 可配置（默认 example.com，主进程会传入配置的验证目标），
   *         判定改为域无关（只看 readyState + bodyLen，不再依赖特定域名）。
   * @param {number} port CDP 端口
   * @param {number} timeoutMs 超时毫秒
   * @param {string} [checkUrl] 可选检测 URL
   * @returns {Promise<{ok: boolean, detail?: string, title?: string, bodyLen?: number}>}
   */
  async checkNetwork(port, timeoutMs, checkUrl) {
    const url = checkUrl || 'https://example.com/';
    const deadline = Date.now() + (timeoutMs || 12000);
    const ws = await this._connectPageWs(port);
    if (!ws) return { ok: false, detail: '无法连接页面 WS' };
    const conn = this._createConn(ws, 'net-check');
    try {
      await this._send(conn, 'Runtime.enable').catch(() => {});
      // 导航到测试目标（Page.navigate 不需要 Page.enable）
      await this._send(conn, 'Page.navigate', { url }).catch(() => {});
      // 等待加载完成（正常 1-3 秒；8 秒未完成即判定失败）
      let failCount = 0;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 800));
        const state = await this._evalJson(conn, 'JSON.stringify({ ready: document.readyState, title: document.title, bodyLen: document.body ? document.body.innerHTML.length : -1, href: location.href })');
        if (state && typeof state === 'string') {
          try {
            const s = JSON.parse(state);
            // P4：域无关判定（只看加载完成 + 有实质内容，不依赖特定域名）
            if (s.ready === 'complete' && s.bodyLen > 50) {
              return { ok: true, title: s.title, bodyLen: s.bodyLen };
            }
          } catch (e) {}
        }
        failCount++;
        // 已等待超过 8 秒仍无进展 → 网络不可用
        if (failCount >= 10) return { ok: false, detail: '页面加载超时（8s 无进展）' };
      }
      return { ok: false, detail: '页面加载超时' };
    } catch (e) {
      return { ok: false, detail: String(e).slice(0, 120) };
    } finally {
      try { ws.close(); } catch (e) {}
    }
  }

  /**
   * 导航当前页面到指定 URL（用于检测完成后恢复环境检测面板首页）
   * @param {number} port CDP 端口
   * @param {string} url 目标 URL
   */
  async navigateTo(port, url) {
    const t0 = Date.now();
    try {
      const ws = await this._connectPageWs(port);
      const t1 = Date.now();
      if (!ws) return false;
      const conn = this._createConn(ws, 'nav-to');
      try {
        // 不需要 Page.enable：Page.navigate 可直接调用（旧实现在第二个 WS 上 Page.enable
        // 会等 2-3s，是"启动慢"的隐形大头）
        await this._send(conn, 'Page.navigate', { url }).catch(() => {});
        return true;
      } finally {
        try { ws.close(); } catch (e) {}
      }
    } catch (e) {
      return false;
    }
  }

  /**
   * 浏览器内真实出口 IP 取证（核心：证明"代理是否真正生效"）
   * 通过 CDP 让被测浏览器自己访问 IP 回显页并读回正文 —— 走的是 Chrome 完整的
   * 网络栈（含 --proxy-server），因此得到的 IP 就是"网站看到的 IP"。
   *
   * 判定价值：
   *   - 返回代理 IP  → 代理真正生效；
   *   - 返回本机真实 IP → 代理未生效（存在泄漏，必须报错而不是提示"成功"）；
   *   - 返回空 → 网络被代理挡住（节点不可达）。
   * @param {number} port CDP 端口
   * @param {number} timeoutMs 总超时
   * @returns {Promise<string>} IPv4 或空字符串
   */
  async getEgressIp(port, timeoutMs) {
    const urls = ['https://v4.ident.me/', 'https://api.ip.sb/ip', 'https://icanhazip.com/'];
    const deadline = Date.now() + (timeoutMs || 18000);
    const ws = await this._connectPageWs(port);
    if (!ws) return '';
    const conn = this._createConn(ws, 'egress-check');
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    try {
      await this._send(conn, 'Runtime.enable').catch(() => {});
      for (const url of urls) {
        if (Date.now() >= deadline) break;
        await this._send(conn, 'Page.navigate', { url }).catch(() => {});
        for (let i = 0; i < 8; i++) {
          await sleep(600);
          const txt = await this._evalJson(conn, 'document.body ? document.body.innerText : ""');
          const m = String(txt || '').match(/(\d{1,3}\.){3}\d{1,3}/);
          if (m) return m[0];
          if (Date.now() >= deadline) break;
        }
      }
      return '';
    } catch (e) {
      return '';
    } finally {
      try { ws.close(); } catch (e) {}
    }
  }

  /**
   * 在页面上下文执行一段 JS（不导航，保持当前检测页不丢失）
   * @returns {Promise<any>} 返回值，失败返回 null
   */
  async _evalOnPage(port, expression, opts) {
    const o = opts || {};
    const ws = await this._connectPageWs(port);
    if (!ws) return null;
    const conn = this._createConn(ws, 'page-eval');
    try {
      await this._send(conn, 'Runtime.enable').catch(() => {});
      const r = await this._send(conn, 'Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: !!o.awaitPromise
      });
      return r && r.result ? r.result.value : null;
    } catch (e) {
      return null;
    } finally {
      try { ws.close(); } catch (e) {}
    }
  }

  /**
   * 快速出口 IP 取证（v2.5.0）：在页面内 fetch 支持 CORS 的 IP 回显服务。
   * 旧实现每次取证都要把检测页整页导航到 ident.me，再导航回检测页（两次整页加载，慢 2-4s）。
   * 这里从本地检测页直接 fetch（Chrome 完整网络栈 + --proxy-server，结论同样可信），
   * 失败时调用方再回退到旧的整页导航方案。
   */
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
    // 页面可能刚 reload 还在切换文档：多试两次（每次 ~150ms），避免误判空 IP
    for (let i = 0; i < 2 && !/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(String(txt || '')); i++) {
      await new Promise(r => setTimeout(r, 150));
      txt = await this._evalOnPage(port, expr, { awaitPromise: true });
    }
    const m = String(txt || '').match(/(\d{1,3}\.){3}\d{1,3}/);
    return m ? m[0] : '';
  }

  /**
   * 快速外网可达性检测（v2.5.0）：页面内 no-cors fetch，不导航。
   * 任一 HTTP 响应（含 204/403）都说明 DNS+TCP+TLS 走通。
   */
  async checkExternalFast(port, url, timeoutMs) {
    const target = url || 'https://www.google.com/generate_204';
    const budget = Math.max(2000, Math.min(8000, timeoutMs || 5000));
    const expr = '(async function(){var t0=Date.now();var c=new AbortController();var timer=setTimeout(function(){c.abort()},' + budget + ');' +
      'try{await fetch(' + JSON.stringify(target) + ',{mode:"no-cors",cache:"no-store",signal:c.signal});clearTimeout(timer);return JSON.stringify({ok:true,ms:Date.now()-t0});}' +
      'catch(e){clearTimeout(timer);return JSON.stringify({ok:false,ms:Date.now()-t0,error:String(e)});}})()';
    const v = await this._evalOnPage(port, expr, { awaitPromise: true });
    try { return JSON.parse(v); } catch (e) { return { ok: false, detail: '检测异常' }; }
  }

  /** 是否为真正的网页内容目标（排除环境浏览器顶部工具栏页面） */
  _isContentTarget(t) {
    if (!t) return false;
    const u = String(t.url || '');
    if (/env-browser\.html/i.test(u)) return false;
    if (u.startsWith('devtools://')) return false;
    return true;
  }

  /** 选择内容页面 target（优先有 WS 地址的） */
  _pickPage(targets) {
    const list = Array.isArray(targets) ? targets : [];
    const pages = list.filter(t => t && t.type === 'page');
    return pages.find(t => this._isContentTarget(t) && t.webSocketDebuggerUrl) ||
      pages.find(t => t.webSocketDebuggerUrl) || null;
  }

  /** 连接到第一个 page target（网络检测用） */
  async _connectPageWs(port) {
    try {
      const targets = await this._getTargets(port);
      const page = this._pickPage(targets);
      if (!page || !page.webSocketDebuggerUrl) return null;
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('ws timeout')); }, 5000);
        ws.on('open', () => { clearTimeout(timer); resolve(); });
        ws.on('error', (err) => { clearTimeout(timer); reject(err); });
      });
      return ws;
    } catch (e) {
      return null;
    }
  }

  async _evalJson(conn, expression) {
    try {
      const r = await this._send(conn, 'Runtime.evaluate', { expression, returnByValue: true });
      return r.result && r.result.value;
    } catch (e) {
      return null;
    }
  }
}

module.exports = { CdpClient };
