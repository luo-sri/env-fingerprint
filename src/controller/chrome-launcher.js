/**
 * chrome-launcher.js — 真实 Chrome 实例启动器
 *
 * 职责：定位 chrome.exe、以独立 user-data-dir 启动、开启 CDP 调试端口
 * 每个身份 = 一个独立的 Chrome 进程 + 独立 user-data-dir
 */
'use strict';

const { execSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');

// ---- Chrome 路径定位 ----
function findChrome() {
  // 1. 注册表
  const regPaths = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe'
  ];
  for (const rp of regPaths) {
    try {
      const out = execSync(`reg query "${rp}" /ve 2>nul`, { encoding: 'utf8' });
      const m = out.match(/REG_SZ\s+(.+)/);
      if (m) {
        const p = m[1].trim();
        if (fs.existsSync(p)) return p;
      }
    } catch (e) {}
  }
  // 2. 默认路径
  const defaults = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
  ];
  for (const p of defaults) {
    if (p && fs.existsSync(p)) return p;
  }
  // 3. Edge 兜底（Chromium 内核，兼容）
  const edgeDefaults = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const p of edgeDefaults) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// ---- 空闲端口分配 ----
function getRandomPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function isPortAlive(port, timeoutMs) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    const sock = net.connect(Number(port), '127.0.0.1');
    let done = false;
    const fin = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(ok); };
    const t = setTimeout(() => fin(false), timeoutMs || 400);
    sock.on('connect', () => { clearTimeout(t); fin(true); });
    sock.on('error', () => { clearTimeout(t); fin(false); });
  });
}

// ---- 等待 CDP 端口就绪 ----
function waitForCdp(port, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  return new Promise((resolve, reject) => {
    function check() {
      if (Date.now() > deadline) return reject(new Error('CDP 端口超时'));
      const req = http.get(`http://127.0.0.1:${port}/json/version`, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const info = JSON.parse(body);
            resolve(info);
          } catch (e) {
            setTimeout(check, 150);
          }
        });
      });
      req.on('error', () => setTimeout(check, 150));
      req.setTimeout(1500, () => { req.destroy(); setTimeout(check, 150); });
    }
    check();
  });
}

// ---- 删除目录（递归，用于无痕清理） ----
function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {}
}

class ChromeLauncher {
  constructor(logger, dataDir) {
    this.logger = logger;
    this.dataDir = dataDir || path.join(process.env.APPDATA || process.env.HOME || '.', 'MirageBrowser');
    this.chromePath = findChrome();
    this.instances = new Map(); // profileId -> { process, port, userDataDir, ephemeral }
  }

  /** 重新查找 Chrome 路径 */
  _findChrome() {
    return findChrome();
  }

  isAvailable() {
    return !!this.chromePath;
  }

  /**
   * 清理占用同一 user-data-dir 的残留 Chrome（见 launch 内说明）。
   * 只有检测到该目录的 DevToolsActivePort 仍可连通时才执行，正常启动无额外开销。
   */
  async _killStaleProfileChrome(dataRoot, profileId) {
    try {
      const existing = this.instances.get(profileId);
      if (existing) {
        try { existing.process.kill(); } catch (e) {}
        this.instances.delete(profileId);
        await new Promise(r => setTimeout(r, 300));
      }
      let port = 0;
      try {
        const f = path.join(dataRoot, 'DevToolsActivePort');
        if (fs.existsSync(f)) port = parseInt(String(fs.readFileSync(f, 'utf8')).split(/\r?\n/)[0], 10) || 0;
      } catch (e) {}
      if (!port || !(await isPortAlive(port, 350))) return;
      if (this.logger) this.logger.warn('发现残留 Chrome 占用环境目录，先清理再启动', { profileId, port });
      try {
        const { execFileSync } = require('child_process');
        const ps = [
          "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\"",
          "| Where-Object { $_.CommandLine -like '*chrome-profiles\\" + profileId + "*' }",
          "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
        ].join(' ');
        execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 6000, stdio: 'ignore' });
      } catch (e) {}
      await new Promise(r => setTimeout(r, 400));
    } catch (e) {}
  }

  /**
   * 启动一个 Chrome 实例（对应一个身份）
   * @param {object} profile  身份配置（含 id, fingerprint, proxy）
   * @param {object} options  { ephemeral, incognito, url }
   * @returns {Promise<{ port, wsEndpoint, profileId }>}
   */
  async launch(profile, options) {
    if (!this.chromePath) throw new Error('未找到 Chrome，请安装 Google Chrome');
    const opts = options || {};
    const port = await getRandomPort();

    // user-data-dir：与 profile-manager.userDataDir() 一致
    const dataRoot = path.join(this.dataDir, 'chrome-profiles', profile.id);
    fs.mkdirSync(dataRoot, { recursive: true });

    // 关键（v2.5.0）：清理占用同一 user-data-dir 的残留 Chrome。
    // 若上次异常退出/应用重启后旧 Chrome 还活着，新启动的 chrome.exe 会把命令行
    // 转交给旧进程（Singleton 机制）→ 旧进程没有新的 --proxy-server 参数，
    // 用户看到的就是"打开了原生 Chrome、代理没生效"。
    await this._killStaleProfileChrome(dataRoot, profile.id);

    const args = [
      `--user-data-dir=${dataRoot}`,
      `--remote-debugging-port=${port}`,
      '--disable-first-run',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-default-apps',
      '--hide-crash-restore-bubble',
      '--disable-background-networking',
      '--disable-component-update',
      // 网络泄漏防护（代理环境下必须）：
      // 1) WebRTC 禁止"非代理 UDP"，否则真实 IP 可能通过 ICE 泄漏给远端
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      // 2) 关闭 DNS 预取（预取走系统解析器 → DNS 泄漏真实所在地）
      '--dns-prefetch-disable',
      '--disable-features=PreconnectToSearch,NetworkPrediction,TranslateUI',
      // 3) 关闭 QUIC（UDP 443 可能绕过 HTTP 代理）
      '--disable-quic',
      // 4) 本地面板/内核端口直连（注意：不能加 <-loopback>，那会把回环流量也塞进代理）
      '--proxy-bypass-list=127.0.0.1;localhost',
      // 不加 --no-sandbox：真实 Chrome 不需要
    ];

    // 浏览器界面语言跟随环境指纹（否则中文系统下日语环境界面仍是中文，特征明显）
    const fpLang = profile.fingerprint && profile.fingerprint.languages && profile.fingerprint.languages[0];
    if (fpLang) args.push('--lang=' + fpLang);

    // 代理参数（见文件末尾 buildProxyArg 的详细说明）
    const proxyArg = buildProxyArg(profile);
    const px = (profile && profile.proxy) || {};
    if (px.mode && px.mode !== 'none' && !proxyArg) {
      throw new Error('代理已启用但无法生成 --proxy-server 参数，已拒绝以直连方式启动（避免真实 IP 泄漏）');
    }
    if (proxyArg) args.push(proxyArg);

    // 无痕
    if (opts.incognito) {
      args.push('--incognito');
    }

    // 首页 URL（null = Chrome 默认首页）
    if (opts.url) {
      // 独立窗口模式：--app 启动后没有地址栏/标签栏，视觉上就是一个独立应用窗口，
      // 窗口标题跟随页面标题（检测页标题带产品名 + 环境名）。
      if (opts.appMode) args.push('--app=' + opts.url);
      else args.push(opts.url);
    }
    // 不传 url → Chrome 打开默认首页

    this.logger.info('启动 Chrome', { profileId: profile.id, port, proxyArg: proxyArg || '(直连)', userDataDir: dataRoot, args: args.join(' ').slice(0, 220) });

    const child = spawn(this.chromePath, args, {
      detached: false,
      stdio: 'ignore',
      windowsHide: false
    });

    const instance = {
      process: child,
      port,
      userDataDir: dataRoot,
      ephemeral: !!opts.ephemeral,
      profileId: profile.id,
      pid: child.pid
    };
    this.instances.set(profile.id, instance);

    // 等待 CDP 就绪（失败必须清理实例，否则 UI 会显示"运行中"但实际没有浏览器）
    let cdpInfo;
    try {
      cdpInfo = await waitForCdp(port, 20000);
    } catch (e) {
      this.logger.warn('Chrome CDP 未就绪，清理实例', { profileId: profile.id, port, err: String(e) });
      this.instances.delete(profile.id);
      try { child.kill(); } catch (e2) {}
      throw e;
    }
    this.logger.info('Chrome CDP 就绪', { profileId: profile.id, port, browser: cdpInfo.Browser });

    // 进程退出处理
    child.on('exit', (code) => {
      this.logger.info('Chrome 退出', { profileId: profile.id, code });
      this.instances.delete(profile.id);
      // 通知 UI 更新状态
      if (this.onExit) { try { this.onExit(profile.id); } catch(e) {} }
      // 无痕身份关闭后清理 user-data-dir
      if (instance.ephemeral) {
        setTimeout(() => rmrf(instance.userDataDir), 2000);
      }
    });

    return {
      port,
      wsEndpoint: cdpInfo.webSocketDebuggerUrl,
      profileId: profile.id,
      pid: child.pid
    };
  }

  /** 关闭某身份的 Chrome 实例 */
  close(profileId) {
    const inst = this.instances.get(profileId);
    if (!inst) return;
    try {
      // 优雅关闭：通过 CDP Browser.close
      inst.process.kill();
    } catch (e) {}
    if (inst.ephemeral) {
      setTimeout(() => rmrf(inst.userDataDir), 2000);
    }
    this.instances.delete(profileId);
  }

  /** 关闭所有 Chrome 实例 */
  closeAll() {
    for (const pid of [...this.instances.keys()]) {
      this.close(pid);
    }
  }

  /** 获取某身份的运行时信息 */
  get(profileId) {
    return this.instances.get(profileId);
  }

  /** 获取所有运行中实例 */
  list() {
    return [...this.instances.values()];
  }
}

/**
 * 算出该环境的 `--proxy-server` 参数（无代理返回空串）。
 *
 * v2.4.4 血泪教训：`profile.proxy.channel` 是**唯一事实来源**。
 *   - `pool` / `fixed` 记的是"用户选的"，`channel` 记的是"实际在用的"；
 *   - 一旦发生"降级救援"，两者会不一致，旧实现 fallback 到 pool 就会让浏览器
 *     走一个跟界面显示完全不同的代理（用户实测：选的瑞士节点，实际出口却是
 *     另一个免费代理的 IP，换 IP 永远是同一个）。
 *
 * 三种通道的入口完全不同，必须分别处理：
 *   core     → 内核为环境分配的独立 listener（127.0.0.1:41xxx）
 *   relay    → 本地中继端口（已代填 Proxy-Authorization / SOCKS5 认证）
 *   upstream → 无认证的明文上游，Chrome 直连
 */
function buildProxyArg(profile) {
  const px = (profile && profile.proxy) || {};
  const channel = px.channel;
  if (channel) {
    if (channel.kind === 'core' && channel.port) return `--proxy-server=http://127.0.0.1:${channel.port}`;
    if (channel.localPort) return `--proxy-server=http://127.0.0.1:${channel.localPort}`;
    if (channel.upstream && channel.upstream.host) {
      const up = channel.upstream;
      return `--proxy-server=${up.scheme || 'http'}://${up.host}:${up.port}`;
    }
  }
  if (px.fixed && px.fixed.host) {
    return `--proxy-server=${px.fixed.scheme || 'http'}://${px.fixed.host}:${px.fixed.port}`;
  }
  if (px.mode === 'pool' && px.pool && px.pool.length > 0) {
    const cur = px.pool[px.poolIndex || 0];
    if (cur && cur.host) return `--proxy-server=${cur.scheme || 'http'}://${cur.host}:${cur.port}`;
  }
  return '';
}

module.exports = { ChromeLauncher, findChrome, buildProxyArg };
