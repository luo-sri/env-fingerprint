/**
 * env-browser-launcher.js — 独立环境浏览器启动器
 *
 * 替代「启动系统 Chrome」：每个环境启动一个本应用自己的环境浏览器进程
 * （`--env-browser` 模式，内置 Chromium 内核 + 应用图标 + 独立 userData 目录）。
 * 对上层保持与旧 ChromeLauncher 相同的接口（launch / close / closeAll / get / list / onExit）。
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { app } = require('electron');
const { buildProxyArg } = require('./chrome-launcher');
const { buildInjectionScript } = require('../shared/fp-script');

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

function getJson(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs || 1500, () => { req.destroy(); resolve(null); });
  });
}

async function waitForCdp(port, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 25000);
  while (Date.now() < deadline) {
    const info = await getJson('http://127.0.0.1:' + port + '/json/version', 1200);
    if (info) return info;
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error('环境浏览器 CDP 端口超时');
}

async function waitForPageTarget(port, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  while (Date.now() < deadline) {
    const list = await getJson('http://127.0.0.1:' + port + '/json/list', 1200);
    if (Array.isArray(list)) {
      const page = list.find(t => t && t.type === 'page' && !/env-browser\.html/i.test(String(t.url || '')));
      if (page) return page;
    }
    await new Promise(r => setTimeout(r, 120));
  }
  return null;
}

function rmrf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

/** 从环境代理配置生成 Chromium --proxy-server 值（无代理返回空串） */
function buildProxyServer(profile) {
  const arg = buildProxyArg(profile);
  return arg ? arg.replace(/^--proxy-server=/, '') : '';
}

class EnvBrowserLauncher {
  constructor(logger, dataDir) {
    this.logger = logger;
    this.dataDir = dataDir;
    this.browserDir = path.join(dataDir, 'env-browsers');
    this.instances = new Map(); // profileId -> { process, port, userDataDir, ephemeral, pid }
    this.onExit = null;
  }

  isAvailable() { return true; }

  /** 清理占用同一环境数据目录的残留环境浏览器进程（应用崩溃/重启后） */
  async _killStale(profileId, userDataDir) {
    try {
      let port = 0;
      try {
        const f = path.join(userDataDir, 'DevToolsActivePort');
        if (fs.existsSync(f)) port = parseInt(String(fs.readFileSync(f, 'utf8')).split(/\r?\n/)[0], 10) || 0;
      } catch (e) {}
      if (!port || !(await isPortAlive(port, 350))) return;
      if (this.logger) this.logger.warn('发现残留环境浏览器进程，先清理再启动', { profileId, port });
      try {
        const ps = [
          'Get-CimInstance Win32_Process',
          "| Where-Object { $_.CommandLine -like '*env-browsers\\" + profileId + "*' }",
          '| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }'
        ].join(' ');
        spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 6000, stdio: 'ignore' });
      } catch (e) {}
      await new Promise(r => setTimeout(r, 400));
    } catch (e) {}
  }

  async launch(profile, options) {
    const opts = options || {};
    if (this.instances.has(profile.id)) {
      try { this.close(profile.id); } catch (e) {}
      await new Promise(r => setTimeout(r, 350));
    }
    const port = await getRandomPort();
    const userDataDir = path.join(this.browserDir, profile.id);
    fs.mkdirSync(userDataDir, { recursive: true });
    await this._killStale(profile.id, userDataDir);

    const proxyServer = buildProxyServer(profile);
    const px = (profile && profile.proxy) || {};
    if (px.mode && px.mode !== 'none' && !proxyServer) {
      throw new Error('代理已启用但无法生成代理参数，已拒绝以直连方式启动（避免真实 IP 泄漏）');
    }
    const iconPath = path.join(__dirname, '..', '..', 'app-icon.ico');
    const cfgPath = path.join(userDataDir, 'browser-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      profileId: profile.id,
      name: profile.name || '',
      url: opts.url || 'about:blank',
      proxyServer,
      lang: (profile.fingerprint && profile.fingerprint.languages && profile.fingerprint.languages[0]) || 'zh-CN',
      fingerprint: profile.fingerprint || null,
      fpScript: profile.fingerprint ? buildInjectionScript(profile.fingerprint) : '',
      acceptLanguageHeader: (profile.fingerprint && profile.fingerprint.acceptLanguage) || '',
      dataDir: userDataDir,
      iconPath,
      ephemeral: !!opts.ephemeral
    }), 'utf8');

    const args = [];
    if (!app.isPackaged) args.push(app.getAppPath());
    args.push('--env-browser', '--env-config=' + cfgPath, '--remote-debugging-port=' + port);
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    const cwd = app.isPackaged ? path.dirname(process.execPath) : app.getAppPath();
    if (this.logger) this.logger.info('启动环境浏览器', { profileId: profile.id, port, proxyServer: proxyServer || '(直连)', userDataDir });

    const child = spawn(process.execPath, args, { cwd, env, stdio: 'ignore', windowsHide: false, detached: false });
    const instance = {
      process: child,
      port,
      userDataDir,
      ephemeral: !!opts.ephemeral,
      profileId: profile.id,
      pid: child.pid,
      envBrowser: true
    };
    this.instances.set(profile.id, instance);

    let cdpInfo;
    try {
      cdpInfo = await waitForCdp(port, 25000);
      await waitForPageTarget(port, 8000);
    } catch (e) {
      if (this.logger) this.logger.warn('环境浏览器未就绪，清理实例', { profileId: profile.id, port, err: String(e) });
      this.instances.delete(profile.id);
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 4000 }); } catch (e2) {}
      throw e;
    }
    if (this.logger) this.logger.info('环境浏览器就绪', { profileId: profile.id, port, browser: cdpInfo.Browser });

    child.on('exit', (code) => {
      if (this.logger) this.logger.info('环境浏览器退出', { profileId: profile.id, code });
      const cur = this.instances.get(profile.id);
      if (cur && cur.process === child) this.instances.delete(profile.id);
      if (this.onExit) { try { this.onExit(profile.id); } catch (e) {} }
      if (instance.ephemeral) setTimeout(() => rmrf(instance.userDataDir), 1500);
    });

    return { port, wsEndpoint: cdpInfo.webSocketDebuggerUrl, profileId: profile.id, pid: child.pid };
  }

  /** 强制结束某环境的所有环境浏览器进程（删除环境时调用，防止残留进程占用数据目录） */
  killStale(profileId) {
    try {
      const ps = [
        'Get-CimInstance Win32_Process',
        "| Where-Object { $_.CommandLine -like '*env-browsers\\" + profileId + "*' }",
        '| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }'
      ].join(' ');
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 6000, stdio: 'ignore' });
    } catch (e) {}
  }

  close(profileId) {
    const inst = this.instances.get(profileId);
    if (!inst) return;
    try {
      spawnSync('taskkill', ['/PID', String(inst.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    } catch (e) {}
    try { inst.process.kill(); } catch (e) {}
    if (inst.ephemeral) setTimeout(() => rmrf(inst.userDataDir), 1500);
    this.instances.delete(profileId);
  }

  closeAll() {
    for (const pid of [...this.instances.keys()]) this.close(pid);
  }

  get(profileId) { return this.instances.get(profileId); }
  list() { return [...this.instances.values()]; }
}

module.exports = { EnvBrowserLauncher, buildProxyServer };
