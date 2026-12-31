/**
 * chrome-launcher.js — 原生 Google Chrome 实例启动器
 *
 * 每个环境 = 一个独立的原生 Chrome 进程 + 独立 user-data-dir + 独立 --proxy-server。
 * 不加载扩展、不使用 --app 壳、不修改 Chrome 默认行为（保留原生地址栏/标签页/菜单/设置页）。
 */
'use strict';

const { execSync, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { ChromeIconManager } = require('./chrome-icon');
const { ensureChromeProfileDefaults } = require('./chrome-profile-prefs');
const { chromeProxyScheme } = require('../shared/proxy-schemes');

// ---- Chrome 路径定位（只找 Google Chrome，避免误用 Edge 冒充 Chrome）----
function findChrome() {
  // 1. 注册表 App Paths
  const regPaths = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe'
  ];
  // 通过 PowerShell 读取注册表 App Paths（不依赖 reg.exe）
  for (const rp of regPaths) {
    try {
      const psReg = 'Registry::' + rp;
      const out = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-ItemProperty -LiteralPath '${psReg}' -ErrorAction SilentlyContinue).'(default)'`
      ], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
      if (out && fs.existsSync(out)) return out;
    } catch (e) {}
  }
  // 2. 默认安装路径
  const defaults = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : ''
  ];
  for (const p of defaults) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/** 读取 Chrome 文件版本号（带缓存由调用方管理） */
function readChromeVersion(chromePath) {
  if (!chromePath || !fs.existsSync(chromePath)) return '';
  try {
    const psPath = String(chromePath).replace(/'/g, "''");
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-Item -LiteralPath '${psPath}').VersionInfo.ProductVersion`
    ], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim();
    if (/^\d+\.\d+/.test(out)) return out;
  } catch (e) {}
  // 兜底：从安装目录下的版本号子目录解析（安装目录可能残留旧版本目录，取版本号最大的一个）
  try {
    const appDir = path.dirname(chromePath);
    const dirs = fs.readdirSync(appDir).filter(n => /^\d+\.\d+\.\d+\.\d+$/.test(n));
    dirs.sort((a, b) => {
      const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
      for (let i = 0; i < 4; i++) { if (pa[i] !== pb[i]) return pb[i] - pa[i]; }
      return 0;
    });
    if (dirs.length) return dirs[0];
  } catch (e) {}
  return '';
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

// ---- 等待 CDP 端口就绪 ----
function waitForCdp(port, timeoutMs, isAborted) {
  const deadline = Date.now() + (timeoutMs || 20000);
  return new Promise((resolve, reject) => {
    function check() {
      if (isAborted && isAborted()) return reject(new Error('Chrome 启动已取消或进程已退出'));
      if (Date.now() > deadline) return reject(new Error('Chrome CDP 端口超时'));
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

function rmrf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

/**
 * 用 PowerShell 只清理「命令行精确匹配 --user-data-dir」的 Chrome 进程。
 * 绝不按镜像名或进程名批量结束 Chrome（用户本机 Chrome 不能被误杀）。
 */
function killProcessesForUserDataDir(userDataDir, timeoutMs) {
  if (process.platform !== 'win32' || !userDataDir) return;
  const psDir = String(userDataDir).replace(/'/g, "''");
  // 精确匹配 --user-data-dir 的参数 token（支持引号或无引号，边界为空白/引号/行尾）
  const script = [
    "$dir = '" + psDir + "'",
    "$norm = $dir.TrimEnd('\\')",
    "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object {",
    "  $c = [string]$_.CommandLine",
    "  if (-not $c) { $false } else {",
    "    $flag = '--user-data-dir='",
    "    $found = $false",
    "    $pos = $c.IndexOf($flag, [StringComparison]::OrdinalIgnoreCase)",
    "    while ($pos -ge 0) {",
    "      $s = $pos + $flag.Length",
    "      if ($s -lt $c.Length -and $c[$s] -eq '\"') {",
    "        $eq = $c.IndexOf('\"', $s + 1)",
    "        if ($eq -gt $s -and $c.Substring($s + 1, $eq - $s - 1).TrimEnd('\\') -eq $norm) { $found = $true }",
    "      } else {",
    "        $e = $s",
    "        while ($e -lt $c.Length -and -not [char]::IsWhiteSpace($c[$e])) { $e++ }",
    "        if ($c.Substring($s, $e - $s).TrimEnd('\\') -eq $norm) { $found = $true }",
    "      }",
    "      if ($found) { break }",
    "      $pos = $c.IndexOf($flag, $s, [StringComparison]::OrdinalIgnoreCase)",
    "    }",
    "    $found",
    "  }",
    "} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
  ].join('\n');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: timeoutMs || 10000, stdio: 'ignore'
    });
  } catch (e) {}
}

class ChromeLauncher {
  constructor(logger, dataDir, options) {
    const opts = (typeof options === 'string') ? { chromePath: options } : (options || {});
    this.logger = logger || { info() {}, warn() {}, error() {} };
    this.dataDir = dataDir || path.join(process.env.APPDATA || process.env.HOME || '.', 'MirageBrowser');
    this.chromePath = null;
    if (opts.chromePath) {
      try { this.setChromePath(opts.chromePath); } catch (e) {}
    }
    if (!this.chromePath) this.chromePath = findChrome();
    this._versionCache = null; // { path, version }
    this.instances = new Map(); // profileId -> { process, port, userDataDir, ephemeral, profileId, pid, closing }
    this.iconManager = new ChromeIconManager({
      logger: this.logger,
      dataDir: this.dataDir,
      iconPath: opts.iconPath || path.join(__dirname, '..', '..', 'app-icon.ico')
    });
    this.onExit = null;
  }

  _findChrome() {
    return findChrome();
  }

  clearVersionCache() {
    this._versionCache = null;
  }

  /** 设置自定义 Chrome 可执行文件路径（校验文件名与存在性） */
  setChromePath(p) {
    if (!p || typeof p !== 'string') throw new Error('Chrome 路径不能为空');
    const base = path.basename(p).toLowerCase();
    if (base !== 'chrome.exe') throw new Error('请选择 Google Chrome 的 chrome.exe 可执行文件');
    if (!fs.existsSync(p)) throw new Error('所选 chrome.exe 不存在：' + p);
    const st = fs.statSync(p);
    if (!st.isFile()) throw new Error('所选路径不是文件');
    this.chromePath = p;
    this.clearVersionCache();
    return true;
  }

  isAvailable() {
    return !!(this.chromePath && fs.existsSync(this.chromePath));
  }

  /** 获取真实 Chrome 版本号（一次缓存，按路径失效） */
  getVersion() {
    if (!this.isAvailable()) return '';
    if (this._versionCache && this._versionCache.path === this.chromePath) return this._versionCache.version;
    const version = readChromeVersion(this.chromePath);
    this._versionCache = { path: this.chromePath, version };
    return version;
  }

  /** 供外部指定 Chrome 版本缓存（如已预热） */
  get chromeVersion() { return this.getVersion(); }

  _killStaleByDataDir(dataRoot) {
    if (this.instances && dataRoot) {
      for (const [id, inst] of [...this.instances.entries()]) {
        if (inst && inst.userDataDir === dataRoot) {
          try { this.close(id); } catch (e) {}
        }
      }
    }
    killProcessesForUserDataDir(dataRoot, 10000);
  }

  /** 兼容旧私有方法：清理占用同一 user-data-dir 的残留 Chrome */
  async _killStaleProfileChrome(dataRoot, profileId) {
    const existing = profileId ? this.instances.get(profileId) : null;
    if (existing) {
      try { this.close(profileId); } catch (e) {}
      await new Promise(r => setTimeout(r, 300));
    }
    killProcessesForUserDataDir(dataRoot, 10000);
    await new Promise(r => setTimeout(r, 250));
  }

  /** public 残留清理接口（删除环境流程会调用） */
  killStale(profileId) {
    if (!profileId) return false;
    const dataRoot = path.join(this.dataDir, 'chrome-profiles', profileId);
    this._killStaleByDataDir(dataRoot);
    return true;
  }

  /** 聚焦指定环境已运行的 Chrome 窗口 */
  focusWindow(profileId) {
    const inst = this.instances.get(profileId);
    if (!inst) return false;
    return this.iconManager.focus(inst.userDataDir);
  }

  /**
   * 同步持久环境目录图标守护：写入独立 WinExe 常驻 guard 配置/拉起 guard、持久目标集合与目录内快捷方式。
   * 持久目标不会因 Chrome 单次退出或 closeAll 停止 PS watcher 而失效（独立 guard 应用退出后继续运行）。
   * @param {string[]} profileDirs 环境 user-data-dir 绝对路径列表
   * @param {object} [opts] { chromePath, root, autorun, proxyServer, createShortcuts, shortcutName }
   */
  syncProfileIconTargets(profileDirs, opts) {
    try {
      const o = opts || {};
      const dirs = (profileDirs || []).filter(Boolean).map(d => path.resolve(String(d)));
      return this.iconManager.syncPersistentEnvIcons(dirs, {
        chromePath: o.chromePath || this.chromePath,
        root: o.root || path.join(this.dataDir, 'chrome-profiles'),
        autorun: o.autorun,
        proxyServer: o.proxyServer || '',
        createShortcuts: o.createShortcuts,
        shortcutName: o.shortcutName,
        replacePersistent: o.replacePersistent
      });
    } catch (e) {
      this.logger.warn('同步持久环境图标守护失败（不影响主流程）', { err: String(e && e.message || e) });
      return null;
    }
  }

  /**
   * 启动一个原生 Chrome 实例（对应一个环境）
   * @param {object} profile 身份配置（含 id, fingerprint, proxy）
   * @param {object} options { ephemeral, incognito, url, initialBlank, initialBlankUrl, iconPath }
   * @returns {Promise<{ port, wsEndpoint, profileId, pid }>}
   */
  async launch(profile, options) {
    if (!this.isAvailable()) throw new Error('未找到 Google Chrome，请安装 Google Chrome 或在设置中手动指定 chrome.exe 路径');
    const opts = options || {};
    const port = await getRandomPort();

    const dataRoot = path.join(this.dataDir, 'chrome-profiles', profile.id);
    fs.mkdirSync(dataRoot, { recursive: true });

    // 关键：启动前清理占用同一 user-data-dir 的残留 Chrome，避免 Chrome Singleton
    // 把命令行转交给旧进程导致新 --proxy-server 参数失效。
    await this._killStaleProfileChrome(dataRoot, profile.id);

    // 默认本地免登录身份：展开书签栏、抑制登录推广、初始收藏默认落书签栏（不影响用户后续手动登录/切访客）
    try {
      ensureChromeProfileDefaults(dataRoot);
    } catch (e) {
      this.logger.warn('预置本地 Profile 默认配置失败（不影响启动）', { err: String(e && e.message || e) });
    }

    const args = [
      `--user-data-dir=${dataRoot}`,
      `--remote-debugging-port=${port}`,
      '--profile-directory=Default',
      '--no-first-run',
      '--disable-first-run',
      '--no-default-browser-check',
      '--disable-signin-promo-on-avatar-pill-for-testing',
      '--disable-default-apps',
      '--hide-crash-restore-bubble',
      '--disable-session-crashed-bubble',
      // 网络泄漏防护：
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--dns-prefetch-disable',
      '--disable-quic',
      // 本地 IP 检测页直连（不加 <-loopback>）
      '--proxy-bypass-list=127.0.0.1;localhost'
      // 保持原生沙箱与扩展机制，不使用命令行加载扩展、禁用扩展或关闭沙箱参数
    ];

    // 界面语言跟随指纹
    const fpLang = profile.fingerprint && profile.fingerprint.languages && profile.fingerprint.languages[0];
    if (fpLang) args.push('--lang=' + fpLang);

    const proxyArg = buildProxyArg(profile);
    const px = (profile && profile.proxy) || {};
    if ((!px.mode || px.mode !== 'none') && !proxyArg) {
      throw new Error('代理已启用但无法生成 --proxy-server 参数，已拒绝以直连方式启动（避免真实 IP 泄漏）');
    }
    if (proxyArg) args.push(proxyArg);

    // 统一窗口先隐藏启动：Chrome 启动早期会自行显示首窗口，先让其出现在屏幕外（随后隐藏启动器隐藏/预嵌入到管理器），
    // 避免任何可见的独立窗口/桌面闪现；管理器接管后由宿主重新设置尺寸位置，回退独立显示时宿主 SHOWTOP 会把窗口移回屏幕内
    if (opts.keepHidden) {
      args.push('--window-position=-32000,-32000', '--window-size=640,480');
    }
    if (opts.incognito) args.push('--incognito');
    if (opts.headless) args.push('--headless=new'); // 仅测试/自动化使用：不创建任何可见窗口，不影响前台办公

    // 初始 URL：默认先打开 about:blank，待 CDP autoAttach 注入就绪后再导航到检测页，
    // 彻底避免首个文档在指纹脚本注册前执行（首帧裸奔）。
    if (opts.initialBlank || !opts.url) {
      args.push(opts.initialBlankUrl || 'about:blank');
    } else if (opts.appMode) {
      args.push('--app=' + opts.url);
    } else {
      args.push(opts.url);
    }

    this.logger.info('启动原生 Chrome（隐藏窗口预置图标后显示，零闪现）', { profileId: profile.id, port, proxyArg: proxyArg || '(直连)', userDataDir: dataRoot });

    // 提前注册图标看护目标（后台 watcher 立即拉起，作为后续新窗口 / favicon 变更的持续保障）；headless 测试模式跳过
    if (!opts.headless) {
      try { this.iconManager.addTarget(dataRoot, opts.iconPath); } catch (e) { this.logger.warn('注册图标目标失败', { err: String(e) }); }
    }

    let child = null;
    let browserPid = 0;
    let frameHwndPromise = null;
    const spawnDirect = () => spawn(this.chromePath, args, {
      detached: false, stdio: 'ignore', windowsHide: !!opts.headless
    });

    // 优先走「SW_HIDE 隐藏创建 → WM_SETICON → ShowWindow 显示」的确定性零闪现启动器；headless 直接无窗口启动
    // keepHidden：统一管理窗口模式，先保持隐藏，待嵌入管理器窗口后再显示（避免闪一下独立窗口）
    if (opts.headless) {
      child = spawnDirect();
    } else {
      try {
        const hl = this.iconManager.launchHidden(this.chromePath, args, { keepHidden: !!opts.keepHidden, embedParent: opts.embedParent || 0, embedRect: opts.embedRect || null });
        child = hl.child;
        frameHwndPromise = hl.frameHwndPromise;
        hl.browserPidPromise.then((bp) => {
          if (bp && bp > 0) browserPid = bp;
        }).catch(() => {});
        this.logger.info('已使用隐藏窗口启动器拉起 Chrome', { profileId: profile.id, helperPid: child.pid, keepHidden: !!opts.keepHidden });
      } catch (e) {
        this.logger.warn('隐藏窗口启动器不可用，回退直接启动', { err: String(e && e.message || e) });
        child = spawnDirect();
      }
    }

    const instance = {
      process: child,
      port,
      userDataDir: dataRoot,
      ephemeral: !!opts.ephemeral,
      profileId: profile.id,
      pid: browserPid || child.pid,
      browserPid: 0,
      helperPid: child.pid,
      frameHwndPromise,
      hwnd: 0,
      embedded: false,
      closing: false,
      exitNotified: false,
      headless: !!opts.headless
    };
    if (frameHwndPromise) {
      frameHwndPromise.then((h) => { if (h && h > 0 && this.instances.get(profile.id) === instance) instance.hwnd = h; }).catch(() => {});
    }
    this.instances.set(profile.id, instance);

    const bindBrowserPid = () => {
      const p = browserPid;
      if (p && this.instances.get(profile.id) === instance) {
        instance.browserPid = p;
        instance.pid = p;
      }
    };
    const pidPoll = setInterval(bindBrowserPid, 150);
    if (pidPoll.unref) pidPoll.unref();

    const scheduleCleanup = () => {
      clearInterval(pidPoll);
      if (instance.ephemeral) {
        const t = setTimeout(() => rmrf(instance.userDataDir), 2000);
        if (t.unref) t.unref();
      }
      try {
        if (!instance.headless) this.iconManager.removeTarget(dataRoot);
      } catch (e) {}
    };

    const attachExit = (c) => {
      c.on('exit', (code) => {
        this.logger.info('Chrome 退出', { profileId: profile.id, code });
        // 只删除自己这个实例，绝不误删后来重启的新实例
        const wasCurrent = this.instances.get(profile.id) === instance;
        if (wasCurrent) {
          this.instances.delete(profile.id);
          this.iconManager.removeTarget(dataRoot);
        }
        scheduleCleanup();
        if (!instance.exitNotified) {
          instance.exitNotified = true;
          if (this.onExit) { try { this.onExit(profile.id); } catch (e) {} }
        }
      });
    };
    attachExit(child);

    let cdpInfo;
    try {
      cdpInfo = await waitForCdp(port, 20000, () => {
        if (browserPid > 0) return false; // 浏览器已拉起，CDP 仍在初始化
        return child.exitCode !== null && child.exitCode !== 0;
      });
    } catch (e) {
      // 启动器可能在拉起 Chrome 前就失败退出：回退直接启动再试一次，保证可用性
      if (!instance.closing && !opts.headless && browserPid === 0 && !instance.exitNotified) {
        this.logger.warn('隐藏窗口启动器未成功拉起 Chrome，回退直接启动', { profileId: profile.id, err: String(e && e.message || e) });
        instance.exitNotified = false; // 重置退出标记交由新进程负责
        try {
          const dc = spawnDirect();
          instance.process = dc;
          instance.pid = dc.pid;
          instance.browserPid = 0;
          attachExit(dc);
          cdpInfo = await waitForCdp(port, 20000, () => dc.exitCode !== null || dc.killed);
        } catch (e2) {
          e = e2;
        }
        if (!cdpInfo) { /* fall through to cleanup below */ }
      }
      if (!cdpInfo) {
        this.logger.warn('Chrome CDP 未就绪，清理实例', { profileId: profile.id, port, err: String(e) });
        instance.closing = true;
        if (this.instances.get(profile.id) === instance) this.instances.delete(profile.id);
        for (const pidToKill of [instance.browserPid, instance.helperPid, instance.process && instance.process.pid]) {
          if (pidToKill) { try { execFileSync('taskkill.exe', ['/PID', String(pidToKill), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8000 }); } catch (e2) {} }
        }
        killProcessesForUserDataDir(dataRoot, 8000);
        scheduleCleanup();
        throw e;
      }
    }

    this.logger.info('Chrome CDP 就绪', { profileId: profile.id, port, browser: cdpInfo.Browser });

    // 统一管理窗口模式：等待主窗口句柄（隐藏启动器在窗口创建后立即输出 FRAME=）
    let hwnd = instance.hwnd || 0;
    if (!hwnd && frameHwndPromise && !opts.headless) {
      try { hwnd = await Promise.race([frameHwndPromise, new Promise((r) => setTimeout(() => r(0), 4000))]) || 0; } catch (e) { hwnd = 0; }
      if (hwnd) instance.hwnd = hwnd;
    }

    return {
      port,
      wsEndpoint: cdpInfo.webSocketDebuggerUrl,
      profileId: profile.id,
      pid: instance.browserPid || instance.pid,
      hwnd
    };
  }

  /** 关闭某身份的原生 Chrome（杀 Chrome 树 + 启动器树 + 精确 user-data-dir 兜底，幂等） */
  close(profileId) {
    const inst = this.instances.get(profileId);
    if (!inst) {
      return false;
    }
    if (inst.closing) return false;
    inst.closing = true;
    if (this.instances.get(profileId) === inst) this.instances.delete(profileId);

    // 先优雅关闭让书签/偏好落盘，再对仍在运行的精确 user-data-dir 进程兜底清理
    try {
      this.iconManager.requestGracefulClose([inst.browserPid, inst.pid], 1500);
    } catch (e) {}

    const killPids = new Set([inst.browserPid, inst.pid, inst.process && inst.process.pid, inst.helperPid].filter(p => p && p > 0));
    for (const p of killPids) {
      try {
        execFileSync('taskkill.exe', ['/PID', String(p), '/T', '/F'], {
          windowsHide: true, stdio: 'ignore', timeout: 8000
        });
      } catch (e) {}
    }
    // 兜底：确保同一 user-data-dir 下没有残留 chrome 进程占用目录
    try { killProcessesForUserDataDir(inst.userDataDir, 10000); } catch (e) {}
    if (!inst.headless) this.iconManager.removeTarget(inst.userDataDir);

    if (inst.ephemeral) {
      const t = setTimeout(() => rmrf(inst.userDataDir), 2000);
      if (t.unref) t.unref();
    }
    return true;
  }

  /**
   * 异步优雅关闭（不阻塞主进程事件循环）：先发 WM_CLOSE 让 Chrome 落盘退出，超时再强制清理。
   * 供统一管理窗口关闭环境使用，避免同步等待期间界面卡顿。
   */
  async closeAsync(profileId) {
    const inst = this.instances.get(profileId);
    if (!inst || inst.closing) return false;
    inst.closing = true;
    if (this.instances.get(profileId) === inst) this.instances.delete(profileId);
    const child = inst.process;
    const waitExit = new Promise((resolve) => {
      if (!child || child.exitCode !== null) return resolve(true);
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      child.once('exit', () => finish(true));
      setTimeout(() => finish(false), 1600).unref();
    });
    try { this.iconManager.requestGracefulClose([inst.browserPid, inst.pid], 0); } catch (e) {}
    const exited = await waitExit;
    if (!exited) {
      const killPids = new Set([inst.browserPid, inst.pid, inst.process && inst.process.pid, inst.helperPid].filter(p => p && p > 0));
      for (const p of killPids) {
        try { execFileSync('taskkill.exe', ['/PID', String(p), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8000 }); } catch (e) {}
      }
      try { killProcessesForUserDataDir(inst.userDataDir, 10000); } catch (e) {}
    }
    if (!inst.headless) { try { this.iconManager.removeTarget(inst.userDataDir); } catch (e) {} }
    if (inst.ephemeral) {
      const t = setTimeout(() => rmrf(inst.userDataDir), 2000);
      if (t.unref) t.unref();
    }
    return true;
  }

  /** 关闭所有 Chrome 实例并停止 app 图标 PS watcher（常驻独立 WinExe guard 保留继续守护） */
  closeAll() {
    const entries = [...this.instances.entries()];
    if (!entries.length) {
      try { this.iconManager.stopAppWatcher(); } catch (e) {}
      return;
    }
    const allPids = [];
    for (const [, inst] of entries) {
      if (!inst || inst.closing) continue;
      inst.closing = true;
      if (inst.browserPid) allPids.push(inst.browserPid);
      if (inst.pid) allPids.push(inst.pid);
    }
    try { this.iconManager.requestGracefulClose(allPids, 1500); } catch (e) {}
    for (const [id, inst] of entries) {
      this.instances.delete(id);
      const killPids = new Set([inst.browserPid, inst.pid, inst.process && inst.process.pid, inst.helperPid].filter(p => p && p > 0));
      for (const p of killPids) {
        try { execFileSync('taskkill.exe', ['/PID', String(p), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8000 }); } catch (e) {}
      }
      try { killProcessesForUserDataDir(inst.userDataDir, 10000); } catch (e) {}
      if (!inst.headless) { try { this.iconManager.removeTarget(inst.userDataDir); } catch (e) {} }
      if (inst.ephemeral) {
        const t = setTimeout(() => rmrf(inst.userDataDir), 2000);
        if (t.unref) t.unref();
      }
    }
    try { this.iconManager.stopAppWatcher(); } catch (e) {}
  }

  get(profileId) {
    return this.instances.get(profileId);
  }

  list() {
    return [...this.instances.values()];
  }
}

/**
 * 算出该环境的 `--proxy-server` 参数（无代理返回空串）。
 * `profile.proxy.channel` 是唯一事实来源（避免降级救援后 pool 与实际通道不一致）。
 */
function buildProxyArg(profile) {
  const px = (profile && profile.proxy) || {};
  const channel = px.channel;
  if (channel) {
    if (channel.kind === 'core' && channel.port) return `--proxy-server=http://127.0.0.1:${channel.port}`;
    if (channel.localPort) return `--proxy-server=http://127.0.0.1:${channel.localPort}`;
    if (channel.upstream && channel.upstream.host) {
      const up = channel.upstream;
      return `--proxy-server=${chromeProxyScheme(up.scheme || 'http')}://${up.host}:${up.port}`;
    }
    if (channel.host && channel.port) {
      return `--proxy-server=${chromeProxyScheme(channel.scheme || 'http')}://${channel.host}:${channel.port}`;
    }
  }
  if (px.fixed && px.fixed.host) {
    return `--proxy-server=${chromeProxyScheme(px.fixed.scheme || 'http')}://${px.fixed.host}:${px.fixed.port}`;
  }
  if (px.mode === 'pool' && px.pool && px.pool.length > 0) {
    const cur = px.pool[px.poolIndex || 0];
    if (cur && cur.host) return `--proxy-server=${chromeProxyScheme(cur.scheme || 'http')}://${cur.host}:${cur.port}`;
  }
  return '';
}

/** 仅返回 Chromium --proxy-server 的值部分（无代理返回空串） */
function buildProxyServer(profile) {
  const arg = buildProxyArg(profile);
  return arg ? arg.replace(/^--proxy-server=/, '') : '';
}

module.exports = { ChromeLauncher, findChrome, buildProxyArg, buildProxyServer, readChromeVersion };
