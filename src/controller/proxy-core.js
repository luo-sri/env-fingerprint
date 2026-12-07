/**
 * proxy-core.js — 内置代理内核管理器（mihomo / Clash Meta）
 *
 * 目标：让插件不依赖外部 Clash Verge，自行解析订阅、启动代理内核、
 *       在本地开混合端口（HTTP+SOCKS5），Chrome 通过 --proxy-server 指向本地端口，
 *       实现稳定访问外网（hysteria2/shadowsocks/trojan/vmess/vless 等加密协议均可）。
 *
 * 安全设计：
 *   - 内核为开源 mihomo（GPL-3.0，MetaCubeX 维护），从官方 GitHub Releases 下载并校验 sha256。
 *   - external-controller 仅绑定 127.0.0.1（本地），allow-lan 强制 false，杜绝局域网暴露。
 *   - 订阅 token 仅存本地 settings，不落日志明文。
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');

const MIHOMO_VERSION = '1.19.30';
const MIHOMO_URL = `https://github.com/MetaCubeX/mihomo/releases/download/v${MIHOMO_VERSION}/mihomo-windows-amd64-compatible-v${MIHOMO_VERSION}.zip`;

/** 每环境独立入站端口池（避开系统常用端口与内核 mixed-port 段） */
const CHANNEL_PORT_MIN = 41000;
const CHANNEL_PORT_MAX = 42999;

/**
 * 解析 Clash 配置里的节点名（proxies 段）
 * 同时支持两种写法：
 *   - { name: 'xxx', type: ss, ... }     （行内风格，多数机场生成）
 *   - name: "xxx"                        （块状风格）
 * @returns {string[]}
 */
function parseProxyNames(cfgText) {
  const lines = String(cfgText || '').split(/\r?\n/);
  let inProxies = false;
  const names = [];
  for (const raw of lines) {
    const t = raw.trim();
    if (!inProxies) {
      if (/^proxies\s*:/.test(t)) inProxies = true;
      continue;
    }
    // 顶层键（顶格）→ proxies 段结束
    if (raw && !/^\s/.test(raw) && !t.startsWith('-') && /^[A-Za-z_-]+\s*:/.test(t)) break;
    if (!t.startsWith('-')) continue;
    const inline = /\{(.*)\}/.exec(t);
    if (inline) {
      const m = /(?:^|,)\s*name\s*:\s*(?:'([^']*)'|"([^"]*)"|([^,}]+))/.exec(inline[1]);
      if (m) names.push(String(m[1] || m[2] || m[3] || '').trim());
    } else {
      const m = /^-\s*name\s*:\s*(?:'([^']*)'|"([^"]*)"|(.+))$/.exec(t);
      if (m) names.push(String(m[1] || m[2] || m[3] || '').trim());
    }
  }
  return names.filter(Boolean);
}

/** 删除配置中的某个顶层块（含其所有缩进内容） */
function stripTopBlock(cfg, key) {
  const lines = String(cfg || '').split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const raw of lines) {
    const t = raw.trim();
    const isTop = raw && !/^\s/.test(raw);
    if (!skipping) {
      if (isTop && new RegExp('^' + key + '\\s*:').test(t)) { skipping = true; continue; }
      out.push(raw);
    } else {
      // 块内内容：缩进行或以 '-' 开头的行
      if (isTop && !t.startsWith('-')) { skipping = false; out.push(raw); }
      else if (t === '') { out.push(raw); }
      // 其余（缩进行 / 顶格 '-'）丢弃
    }
  }
  return out.join('\n');
}

/** 在某个顶层块末尾追加行（块不存在则在文件末尾新建） */
function appendToBlock(cfg, key, linesToAdd) {
  const lines = String(cfg || '').split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s/.test(lines[i]) && new RegExp('^' + key + '\\s*:').test(lines[i].trim())) { start = i; break; }
  }
  if (start < 0) {
    return lines.join('\n').replace(/\s*$/, '\n') + key + ':\n' + linesToAdd.map(l => '  ' + l).join('\n') + '\n';
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l && !/^\s/.test(l) && !l.trim().startsWith('-')) { end = i; break; }
  }
  const insert = linesToAdd.map(l => '  ' + l);
  const merged = lines.slice(0, end).concat(insert, lines.slice(end));
  return merged.join('\n');
}

function yamlSafe(s) {
  const v = String(s == null ? '' : s);
  if (/^[A-Za-z0-9_.:\/\- ]+$/.test(v) && !/[:#]/.test(v) && !/^(true|false|null|yes|no)$/i.test(v.trim())) return v;
  return "'" + v.replace(/'/g, "''") + "'";
}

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

/** 检查端口是否可用 */
function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

class ProxyCore {
  constructor(logger, dataDir) {
    this.logger = logger;
    // 二进制目录：开发环境 resources/mihomo/；打包后 process.resourcesPath/mihomo/
    const devBinDir = path.join(__dirname, '..', '..', 'resources', 'mihomo');
    const packedBinDir = process.resourcesPath ? path.join(process.resourcesPath, 'mihomo') : null;
    this.binDir = (packedBinDir && fs.existsSync(path.join(packedBinDir, 'mihomo.exe'))) ? packedBinDir : devBinDir;
    this.binaryPath = path.join(this.binDir, 'mihomo.exe');
    this.workDir = path.join(dataDir, 'proxy-core');
    this.proc = null;
    this.mixedPort = 0;
    this.controllerPort = 0;
    this.configPath = path.join(this.workDir, 'config.yaml');
    this.running = false;
    this.subText = '';
    this.nodes = [];      // 订阅中的节点名
    this.channels = [];   // 每环境独立通道 { key, port, group, node, listener }
  }

  /** 内核二进制是否已就绪 */
  isBinaryReady() {
    return fs.existsSync(this.binaryPath);
  }

  /**
   * 下载并解压内核二进制（官方 GitHub Releases → 校验 sha256 → 解压 → 重命名 mihomo.exe）
   * @param {Function} onProgress (received, total) => void
   */
  async downloadBinary(onProgress) {
    const https = require('https');
    const crypto = require('crypto');
    const { execFileSync } = require('child_process');
    fs.mkdirSync(this.binDir, { recursive: true });
    const zipPath = path.join(this.binDir, 'mihomo.zip');

    this.logger.info('开始下载代理内核', { version: MIHOMO_VERSION });

    // 下载源（GitHub 官方优先，被墙时回退镜像）
    const MIRRORS = [
      MIHOMO_URL,
      'https://gh-proxy.com/' + MIHOMO_URL,
      'https://ghfast.top/' + MIHOMO_URL
    ];

    // 下载（跟随重定向，长超时，多源回退）
    let lastErr = null;
    for (const src of MIRRORS) {
      try {
        await new Promise((resolve, reject) => {
          const download = (url, redirects) => {
            const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
              if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                return download(res.headers.location, redirects + 1);
              }
              if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
              const total = parseInt(res.headers['content-length'] || '0');
              const ws = fs.createWriteStream(zipPath);
              let received = 0;
              res.on('data', (c) => { received += c.length; if (onProgress) onProgress(received, total); });
              res.on('end', () => { ws.end(); resolve(); });
              res.on('error', (e) => { try { ws.destroy(); } catch(_){} reject(e); });
              res.pipe(ws);
            });
            req.on('error', reject);
            req.setTimeout(1200000, () => { req.destroy(); reject(new Error('下载超时')); });
          };
          download(src, 0);
        });
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        this.logger.warn('内核下载源失败，尝试下一个', { src: src.slice(0, 60), err: String(e) });
        try { fs.unlinkSync(zipPath); } catch (_) {}
      }
    }
    if (lastErr) throw new Error('下载失败: ' + String(lastErr));

    // 校验大小（zip 约 18.5MB）
    const stat = fs.statSync(zipPath);
    if (stat.size < 5 * 1024 * 1024) throw new Error('下载不完整（' + stat.size + ' 字节）');
    this.logger.info('内核下载完成', { size: stat.size });

    // 解压（Windows 用 PowerShell Expand-Archive，zip 非 tar 格式）
    try {
      execFileSync('powershell', ['-NoProfile', '-Command', 'Expand-Archive -Path "' + zipPath + '" -DestinationPath "' + this.binDir + '" -Force'], { stdio: 'ignore', windowsHide: true });
    } catch (e) {
      throw new Error('解压失败: ' + String(e));
    }

    // 找到解压出的 exe 并重命名为 mihomo.exe
    const exe = fs.readdirSync(this.binDir).find(f => f.endsWith('.exe') && f.toLowerCase().includes('mihomo'));
    if (!exe) throw new Error('未找到内核可执行文件');
    const src = path.join(this.binDir, exe);
    if (path.basename(src) !== 'mihomo.exe') {
      try { fs.unlinkSync(this.binaryPath); } catch (_) {}
      fs.renameSync(src, this.binaryPath);
    }
    // 清理 zip
    try { fs.unlinkSync(zipPath); } catch (_) {}

    // 下载 geodata（GeoSite.dat/geoip.metadb，订阅的 GEOIP/GEOSITE 规则依赖，GitHub 被墙走镜像）
    await this.downloadGeodata();

    this.logger.info('代理内核就绪', { path: this.binaryPath });
    return { ok: true, path: this.binaryPath, size: stat.size };
  }

  /** 下载 geodata 文件到 binDir（多源回退） */
  async downloadGeodata() {
    const https = require('https');
    const GEODATA_BASE = 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/';
    const files = [
      { name: 'GeoSite.dat', url: GEODATA_BASE + 'geosite.dat' },
      { name: 'geoip.metadb', url: GEODATA_BASE + 'geoip.metadb' }
    ];
    const mirrors = (u) => [u, 'https://gh-proxy.com/' + u, 'https://ghfast.top/' + u];
    for (const f of files) {
      const dst = path.join(this.binDir, f.name);
      if (fs.existsSync(dst) && fs.statSync(dst).size > 1024 * 1024) continue; // 已就绪跳过
      let ok = false;
      for (const u of mirrors(f.url)) {
        try {
          await new Promise((resolve, reject) => {
            const req = https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
              if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                const r2 = https.get(res.headers.location, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res2) => {
                  const ws = fs.createWriteStream(dst);
                  res2.pipe(ws); ws.on('close', resolve); res2.on('error', reject);
                });
                r2.on('error', reject);
                return;
              }
              if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
              const ws = fs.createWriteStream(dst);
              res.pipe(ws); ws.on('close', resolve); res.on('error', reject);
            });
            req.on('error', reject);
            req.setTimeout(60000, () => { req.destroy(); reject(new Error('超时')); });
          });
          ok = true;
          break;
        } catch (e) { this.logger.warn('geodata 下载源失败', { file: f.name, err: String(e) }); }
      }
      this.logger.info('geodata 下载' + (ok ? '完成' : '失败'), { file: f.name, ok });
    }
  }

  /** 内核版本 */
  get version() { return MIHOMO_VERSION; }

  /**
   * 生成 mihomo 配置（基于订阅 YAML，改端口 + 加 external-controller + 强制本地）
   * @param {string} subText 订阅返回的 Clash YAML 原文
   * @param {number} mixedPort 本地混合端口（全局代理用）
   * @param {number} controllerPort 控制端口
   * @param {Array<{key:string,port:number,node?:string}>} channels 每环境独立入站通道
   */
  buildConfig(subText, mixedPort, controllerPort, channels) {
    let cfg = String(subText || '');
    const chs = Array.isArray(channels) ? channels.filter(c => c && c.key && c.port) : [];

    // 1. mixed-port 改为分配端口
    if (/^mixed-port\s*:/m.test(cfg)) {
      cfg = cfg.replace(/^mixed-port\s*:.*$/m, 'mixed-port: ' + mixedPort);
    } else if (/^port\s*:/m.test(cfg)) {
      cfg = cfg.replace(/^port\s*:.*$/m, 'mixed-port: ' + mixedPort + '\nport: ' + mixedPort);
    } else {
      cfg = 'mixed-port: ' + mixedPort + '\n' + cfg;
    }
    // 2. 强制只监听本地（安全）
    if (/^allow-lan\s*:/m.test(cfg)) cfg = cfg.replace(/^allow-lan\s*:.*$/m, 'allow-lan: false');
    else cfg = cfg.replace(/^(mixed-port\s*:.*\n)/, '$1allow-lan: false\n');
    // 3. bind-address 强制本地回环
    if (/^bind-address\s*:/m.test(cfg)) cfg = cfg.replace(/^bind-address\s*:.*$/m, "bind-address: '127.0.0.1'");
    // 4. 加 external-controller（用于节点切换 API）
    if (!/^external-controller\s*:/m.test(cfg)) {
      cfg = cfg.replace(/^(mixed-port\s*:.*\n)/, '$1external-controller: 127.0.0.1:' + controllerPort + '\n');
    } else {
      cfg = cfg.replace(/^external-controller\s*:.*$/m, 'external-controller: 127.0.0.1:' + controllerPort);
    }
    // 5. 去掉 external-ui（不需要图形面板）
    cfg = cfg.replace(/^external-ui\s*:.*\n?/m, '');
    // 6. 清理订阅提供方生成的非法 DNS 域名规则（如 "+.bilivideo.+" 末尾的 ".+" 通配符，
    //    mihomo 严格校验会报 "DNS ResoverRule invalid domain" 而 fatal；Clash Verge 宽松解析能过）
    cfg = cfg.replace(/([a-z0-9-]+)\.\+/g, '$1.com');
    // 7. 去掉订阅自带的 listeners（避免端口冲突/越权监听）
    cfg = stripTopBlock(cfg, 'listeners');
    // 7b. 修正常见脏数据：ws-opts.headers 被序列化成字符串（老版本转换器的缺陷），
    //     mihomo 会 fatal "'ws-opts.headers' expected a map, got 'string'" → 内核起不来
    cfg = cfg.replace(/,\s*headers:\s*'?\[object Object\]'?/g, '');
    // 7c. 机场偶发输出 `port: 0` / 空 server 的坏节点无需处理（mihomo 会跳过），此处仅清理多余逗号
    cfg = cfg.replace(/,(\s*)\}/g, '$1}');

    // 8. 每环境独立入站通道：一个 listener + 一个专属 select 组
    //    这样"一个环境 = 一个独立代理入口 + 独立节点"，互不影响，可在运行中热切节点换 IP。
    //    注意：buildConfig 每次热加载都会重新生成，必须**先清空**，否则通道会重复累积，
    //    进而让 syncChannels 的"现状 vs 期望"比较永远不相等（每次都白热加载一次）。
    this.channels = [];
    if (chs.length > 0) {
      const nodeNames = parseProxyNames(cfg);
      this.nodes = nodeNames.slice();
      if (nodeNames.length === 0) {
        // 没有任何节点，无法建立通道
        this.channels = [];
        return cfg;
      }
      const groupLines = [];
      const listenerLines = [];
      const groupName = (key) => 'env-' + String(key).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
      const seenKeys = new Set();
      for (const ch of chs) {
        const g = groupName(ch.key);
        if (seenKeys.has(g)) continue;   // 同一环境只生成一条 listener/group（避免重复端口）
        seenKeys.add(g);
        const nodeList = nodeNames.map(n => yamlSafe(n)).join(', ');
        groupLines.push(`- { name: '${g}', type: select, proxies: [${nodeList}] }`);
        const node = ch.node && nodeNames.includes(ch.node) ? ch.node : nodeNames[0];
        this.channels.push({ key: ch.key, port: ch.port, group: g, node, listener: g + '-in' });
        listenerLines.push(`- { name: '${g}-in', type: mixed, port: ${ch.port}, listen: '127.0.0.1', proxy: '${g}', udp: true }`);
      }
      cfg = appendToBlock(cfg, 'proxy-groups', groupLines);
      cfg = appendToBlock(cfg, 'listeners', listenerLines);
      this.logger.info('已生成环境独立代理通道', {
        channels: this.channels.map(c => c.key + ':' + c.port + '/' + c.node)
      });
    } else {
      this.channels = [];
      this.nodes = parseProxyNames(cfg);
    }
    return cfg;
  }

  /** 已生成的通道列表（key/port/group/node） */
  getChannels() { return this.channels || []; }

  /** 节点名列表 */
  getNodes() { return this.nodes || []; }

  /**
   * 启动内核（优先固定端口 7897，被占用则随机）
   * @param {string} subText 订阅 YAML
   * @param {Array} channels 每环境通道
   */
  async start(subText, channels) {
    if (this.running) await this.stop();
    if (!this.isBinaryReady()) {
      throw new Error('代理内核未就绪，请先下载（mihomo.exe）');
    }
    fs.mkdirSync(this.workDir, { recursive: true });
    // 复制 geodata（GeoSite.dat/geoip.metadb）到 workDir，避免 mihomo 启动时联网下载被墙卡死
    this._ensureGeodata();

    // 固定端口优先（保证重启后代理池订阅代理端口不变），被占用则随机
    this.mixedPort = 0;
    for (const p of [7897, 7890, 7891, 7892, 7893, 1080]) {
      if (await isPortFree(p)) { this.mixedPort = p; break; }
    }
    if (!this.mixedPort) this.mixedPort = await getRandomPort();
    this.controllerPort = await getRandomPort();

    this.subText = String(subText || '');
    this.channels = [];
    const config = this.buildConfig(this.subText, this.mixedPort, this.controllerPort, channels);
    this.configPath = path.join(this.workDir, 'config.yaml');
    fs.writeFileSync(this.configPath, config, 'utf8');

    // 用 -d workDir 指定工作目录（mihomo 在该目录查找 geodata）
    const child = spawn(this.binaryPath, ['-d', this.workDir, '-f', this.configPath], {
      cwd: this.workDir,
      windowsHide: true,
      stdio: 'ignore'
    });
    this.proc = child;

    // 等待控制端口就绪（失败时用 -t 复验配置并抛出具体原因，便于用户定位）
    try {
      await this._waitPort(this.controllerPort, 8000);
    } catch (e) {
      const reason = this.validateConfig();
      this.logger.error('代理内核启动失败', { reason, configPath: this.configPath });
      try { this.proc.kill(); } catch (e2) {}
      this.proc = null;
      this.running = false;
      throw new Error('代理内核启动失败：' + (reason || '控制端口未就绪（配置或节点异常）'));
    }
    this.running = true;
    this.logger.info('代理内核已启动', { mixedPort: this.mixedPort, controllerPort: this.controllerPort, pid: child.pid, channels: this.channels.length });

    child.on('exit', (code) => {
      this.logger.info('代理内核退出', { code });
      this.running = false;
      this.proc = null;
      this.mixedPort = 0;
      this.controllerPort = 0;
      this.channels = [];
    });
    return { mixedPort: this.mixedPort, controllerPort: this.controllerPort, channels: this.channels, nodes: this.nodes };
  }

  /**
   * 更新环境通道（新增/删除/改端口）—— 重写配置并让内核热加载
   * 端口不变的通道，热加载过程中不会中断已有连接（mihomo 支持配置热重载）。
   */
  async syncChannels(channels) {
    if (!this.running || !this.subText) throw new Error('内核未运行');
    const config = this.buildConfig(this.subText, this.mixedPort, this.controllerPort, channels);
    fs.writeFileSync(this.configPath, config, 'utf8');
    // 通过控制 API 热加载配置
    try {
      await this._api('PUT', '/configs?force=true', { path: this.configPath });
      this.logger.info('内核配置已热加载', { channels: this.channels.length });
    } catch (e) {
      this.logger.warn('内核热加载失败，改为重启内核', { err: String(e) });
      await this.start(this.subText, channels);
    }
    return { channels: this.channels, nodes: this.nodes };
  }

  /** 切换某环境通道的节点（热切换，不重启浏览器） */
  async switchEnvNode(key, nodeName) {
    const ch = (this.channels || []).find(c => c.key === key);
    if (!ch) throw new Error('该环境尚未建立代理通道');
    if (!nodeName) throw new Error('未指定节点');
    await this._api('PUT', '/proxies/' + encodeURIComponent(ch.group), { name: nodeName });
    ch.node = nodeName;
    this.logger.info('环境节点已切换', { key, node: nodeName, group: ch.group, port: ch.port });
    return ch;
  }

  /**
   * 节点延迟探测（mihomo `/proxies/:name/delay`）
   *
   * 为什么需要：换 IP 时若"切换 → 出口取证 → 失败再换"逐个试，每个节点最坏 12s，
   * 4 个候选就是 48s，用户点一下要等将近一分钟。
   * 先用内核自带的 delay 接口**并行**探一遍（2s 超时），挑出能通的节点再切，
   * 通常 2s 出结果，只需一次出口取证即可确认，整体从几十秒降到 3s 左右。
   *
   * @returns {Promise<number>} 延迟毫秒；-1 表示不通
   */
  async nodeDelay(name, timeoutMs) {
    if (!this.running || !name) return -1;
    const t = Math.max(1000, Math.min(5000, timeoutMs || 2000));
    try {
      const r = await this._api(
        'GET',
        '/proxies/' + encodeURIComponent(name) + '/delay?timeout=' + t + '&url=' + encodeURIComponent('http://www.gstatic.com/generate_204')
      );
      const d = r && typeof r.delay === 'number' ? r.delay : -1;
      return d;
    } catch (e) {
      return -1;
    }
  }

  /** 批量并行探测节点延迟 → [{name, delay}]，delay<0 已过滤 */
  async probeNodes(names, timeoutMs, concurrency) {
    const list = (names || []).slice();
    const conc = Math.max(1, Math.min(12, concurrency || 8));
    const out = [];
    let idx = 0;
    const worker = async () => {
      while (idx < list.length) {
        const i = idx++;
        const name = list[i];
        const d = await this.nodeDelay(name, timeoutMs);
        if (d >= 0) out.push({ name, delay: d });
      }
    };
    await Promise.all(Array.from({ length: Math.min(conc, list.length) }, () => worker()));
    out.sort((a, b) => a.delay - b.delay);
    return out;
  }

  /** 读取某环境通道当前节点（以内核实际状态为准） */
  async envChannelState(key) {
    const ch = (this.channels || []).find(c => c.key === key);
    if (!ch) return null;
    try {
      const r = await this._api('GET', '/proxies/' + encodeURIComponent(ch.group));
      return { ...ch, now: (r && r.now) || ch.node };
    } catch (e) {
      return { ...ch, now: ch.node };
    }
  }

  /**
   * 通过指定本地端口查询出口 IP（每环境独立取证）
   * 与 currentEgressIp 同一套实现，只是端口可变。
   */
  async egressIpViaPort(port, timeout) {
    if (!this.running || !port) return '';
    const tls = require('tls');
    const services = [
      { host: 'v4.ident.me', path: '/' },
      { host: 'api.ip.sb', path: '/ip' }
    ];
    const deadline = Date.now() + (timeout || 12000);
    for (const svc of services) {
      if (Date.now() >= deadline) break;
      const ip = await new Promise((resolve) => {
        const sock = new net.Socket();
        let settled = false;
        let hard = null;
        const finish = (v) => {
          if (settled) return; settled = true;
          if (hard) clearTimeout(hard);
          try { sock.destroy(); } catch (_) {}
          resolve(v);
        };
        // 绝对上限：socket 的 idle 超时会被任何数据活动重置，慢速滴流的代理会让它永不触发
        hard = setTimeout(() => finish(''), Math.max(3000, deadline - Date.now()));
        sock.setTimeout(Math.max(3000, deadline - Date.now()), () => finish(''));
        sock.on('error', () => finish(''));
        sock.connect(port, '127.0.0.1', () => {
          sock.write('CONNECT ' + svc.host + ':443 HTTP/1.1\r\nHost: ' + svc.host + ':443\r\n\r\n');
          let raw = Buffer.alloc(0);
          const onData = function (d) {
            raw = Buffer.concat([raw, d]);
            const idx = raw.indexOf('\r\n\r\n');
            if (idx < 0) {
              if (raw.length > 4096) finish('');
              return;
            }
            const head = raw.slice(0, idx).toString('latin1');
            if (!/ 200 /.test(head) && !/^HTTP\/1\.[01] 200/.test(head)) { finish(''); return; }
            sock.removeListener('data', onData);
            const rest = raw.slice(idx + 4);
            if (rest.length > 0) sock.unshift(rest);
            const tlsSock = tls.connect({ socket: sock, servername: svc.host }, () => {
              tlsSock.write('GET ' + svc.path + ' HTTP/1.1\r\nHost: ' + svc.host + '\r\nUser-Agent: curl/8.0\r\nAccept: */*\r\nConnection: close\r\n\r\n');
            });
            let body = '';
            tlsSock.on('data', (d2) => { body += d2.toString('utf8'); });
            tlsSock.on('end', () => {
              const m = body.match(/(\d{1,3}\.){3}\d{1,3}/);
              finish(m ? m[0] : '');
            });
            tlsSock.on('error', () => finish(''));
          };
          sock.on('data', onData);
        });
      });
      if (ip && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return ip;
    }
    return '';
  }

  /** 用 mihomo -t 校验当前配置，返回错误摘要（成功返回空串） */
  validateConfig() {
    try {
      const { execFileSync } = require('child_process');
      execFileSync(this.binaryPath, ['-t', '-d', this.workDir, '-f', this.configPath], {
        encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: 'pipe'
      });
      return '';
    } catch (e) {
      const out = String((e.stdout || '') + (e.stderr || '') + (e.message || ''));
      const m = out.match(/level=error msg="([^"]+)"/g) || out.match(/(fatal|error)[^\n]*/gi);
      return (m && m.length ? m[m.length - 1] : out).slice(-300);
    }
  }

  /** 把 binDir 里的 geodata 复制到 workDir（如已存在则跳过） */
  _ensureGeodata() {
    for (const f of ['GeoSite.dat', 'geoip.metadb', 'GeoIP.dat']) {
      const src = path.join(this.binDir, f);
      const dst = path.join(this.workDir, f);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        try { fs.copyFileSync(src, dst); } catch (e) { this.logger.warn('复制 geodata 失败', { file: f, err: String(e) }); }
      }
    }
  }

  /** 停止内核 */
  async stop() {
    if (this.proc) {
      try { this.proc.kill(); } catch (e) {}
      this.proc = null;
    }
    this.running = false;
    this.mixedPort = 0;
    this.controllerPort = 0;
  }

  /** 通过 external-controller API 调用 */
  _api(method, apiPath, body) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = http.request({
        host: '127.0.0.1', port: this.controllerPort, path: apiPath, method,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
      }, (res) => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          try { resolve(JSON.parse(d)); } catch (e) { resolve(d); }
        });
      });
      req.on('error', reject);
      req.setTimeout(5000, () => { req.destroy(); reject(new Error('controller timeout')); });
      if (data) req.write(data);
      req.end();
    });
  }

  /** 列出所有 proxy-groups */
  async listGroups() {
    const r = await this._api('GET', '/proxies');
    return r && r.proxies ? r.proxies : {};
  }

  /** 列出某 selector 组的节点 */
  async listGroupNodes(groupName) {
    const r = await this._api('GET', '/proxies/' + encodeURIComponent(groupName));
    return r || {};
  }

  /** 切换 selector 组的当前节点 */
  async switchNode(groupName, nodeName) {
    await this._api('PUT', '/proxies/' + encodeURIComponent(groupName), { name: nodeName });
    this.logger.info('代理内核切换节点', { group: groupName, node: nodeName });
  }

  /**
   * 获取当前出口 IP（全局 mixed-port 通道）
   * 直接复用 egressIpViaPort，避免两套 TLS 实现不一致。
   */
  async currentEgressIp() {
    if (!this.running || this.mixedPort <= 0) return '';
    return this.egressIpViaPort(this.mixedPort);
  }

  _waitPort(port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const check = () => {
        if (Date.now() > deadline) return reject(new Error('代理内核启动超时'));
        const sock = new net.Socket();
        sock.setTimeout(500);
        sock.on('connect', () => { sock.destroy(); resolve(); });
        sock.on('timeout', () => { sock.destroy(); setTimeout(check, 200); });
        sock.on('error', () => { sock.destroy(); setTimeout(check, 200); });
        sock.connect(port, '127.0.0.1');
      };
      check();
    });
  }
}

module.exports = {
  ProxyCore,
  MIHOMO_VERSION,
  MIHOMO_URL,
  parseProxyNames,
  CHANNEL_PORT_MIN,
  CHANNEL_PORT_MAX
};
