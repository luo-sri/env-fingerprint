/**
 * proxy-channel.js — 每环境独立代理通道管理器
 *
 * 目标（对标市面指纹浏览器的"一个环境 = 一台独立设备 = 一个独立 IP"）：
 *   1. 每个环境在内置内核里拥有**专属入站端口**（listeners）与**专属节点组**（select）；
 *   2. 环境 A 切换节点不影响环境 B，且无需重启浏览器（内核热切换）；
 *   3. 通道端口持久化到 profile.proxy.channel，重启应用后环境 IP 保持不变；
 *   4. 一切"代理是否生效"的判断都以**出口 IP 取证**为准，不以 CONNECT 200 为准。
 *
 * 为什么必须每环境独立端口：
 *   旧实现所有环境共用内核 mixed-port（127.0.0.1:7897）+ 一个全局节点组，
 *   导致"一个环境换节点，所有环境一起变"、"两个环境永远是同一个 IP"，
 *   本质上无法做到一环境一 IP，也无法与环境时区/地区保持一致。
 */
'use strict';

const net = require('net');
const fs = require('fs');
const path = require('path');
const { CHANNEL_PORT_MIN, CHANNEL_PORT_MAX } = require('./proxy-core');
const { localPublicIp } = require('./egress');

// 订阅里常见的"伪节点"（流量提示、到期提示、官网地址），不能用于代理
const PSEUDO_NODE_RE = /剩余流量|距离下次|套餐到期|到期时间|重置|官网|订阅|流量|过期|expire|traffic/i;

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

/** 等待本地端口开始监听（mihomo 热加载 listeners 后端口可能延迟百毫秒级就绪） */
function waitPortOpen(port, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 2000);
  return new Promise((resolve) => {
    const check = () => {
      if (Date.now() > deadline) return resolve(false);
      const sock = net.connect(port, '127.0.0.1');
      let done = false;
      const fin = (ok) => {
        if (done) return; done = true;
        try { sock.destroy(); } catch (e) {}
        if (ok) return resolve(true);
        setTimeout(check, 100);
      };
      sock.setTimeout(500, () => fin(false));
      sock.on('connect', () => fin(true));
      sock.on('error', () => fin(false));
    };
    check();
  });
}

class ProxyChannelManager {
  /**
   * @param {object} deps { logger, profiles, proxyCore, regionFromName, dataDir }
   */
  constructor(deps) {
    this.logger = deps.logger;
    this.profiles = deps.profiles;
    this.proxyCore = deps.proxyCore;
    this.regionFromName = deps.regionFromName || (() => '');
    this.subFile = path.join(deps.proxyCore.workDir, 'subscription.yaml');
  }

  /** 是否具备订阅节点（有订阅配置文件 + 内核可执行文件） */
  hasSubscription() {
    try {
      return fs.existsSync(this.subFile) && this.proxyCore.isBinaryReady();
    } catch (e) { return false; }
  }

  readSubscription() {
    try {
      if (!fs.existsSync(this.subFile)) return '';
      return fs.readFileSync(this.subFile, 'utf8');
    } catch (e) { return ''; }
  }

  /** 所有环境里已分配的通道（用于生成内核 listeners 配置） */
  allChannels() {
    const list = [];
    const seen = new Set();
    for (const p of this.profiles.data.profiles) {
      const ch = p.proxy && p.proxy.channel;
      // v2.4.4 关键：只有 kind==='core' 的通道才是"内核入站端口"。
      // 旧实现把明文通道的 ch.port（远端代理端口，如 8080/1080）也当成内核 listener，
      // 会往 mihomo 配置里塞一堆错误的入站端口 → 内核热加载变慢甚至端口冲突。
      if (ch && ch.kind === 'core' && ch.port) {
        const key = this.channelKey(p.id);
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ key, port: ch.port, node: ch.node || '' });
      }
    }
    return list;
  }

  /** 内核里的通道标识（短、稳定、不含特殊字符） */
  channelKey(profileId) {
    return String(profileId).replace(/^p_/, '').slice(0, 16);
  }

  /** 订阅节点清单（过滤伪节点） */
  nodes() {
    const all = (this.proxyCore.getNodes() || []).filter(n => n && !PSEUDO_NODE_RE.test(n));
    return all.length ? all : (this.proxyCore.getNodes() || []);
  }

  /** 节点地区标签（按节点名推断） */
  nodeRegion(nodeName) {
    return this.regionFromName(nodeName || '') || '';
  }

  /** 统计各节点被多少环境占用（用于把不同环境分散到不同节点 → 不同 IP） */
  nodeUsage() {
    const usage = {};
    for (const p of this.profiles.data.profiles) {
      const ch = p.proxy && p.proxy.channel;
      if (ch && ch.node) usage[ch.node] = (usage[ch.node] || 0) + 1;
    }
    return usage;
  }

  /**
   * 为环境挑选一个节点：
   *   - 优先与环境"期望地区"一致（profile.proxy.channel.region 或 options.timezone 推导）
   *   - 其次挑当前占用最少、延迟未标记失败的节点（避免所有环境用同一个节点 → 同一个 IP）
   *   - 排除 exclude 指定的节点（换 IP 时用）
   */
  pickNode(profile, opts) {
    const o = opts || {};
    const nodes = this.nodes();
    if (!nodes.length) return '';
    const exclude = new Set(o.exclude ? [].concat(o.exclude) : []);
    let pool = nodes.filter(n => !exclude.has(n));
    if (!pool.length) pool = nodes.slice(); // 全被排除时回退（保证可用）

    const usage = this.nodeUsage();
    const wantRegion = o.region || (profile.proxy && profile.proxy.channel && profile.proxy.channel.region) || '';
    if (wantRegion) {
      const sameRegion = pool.filter(n => this.nodeRegion(n) === wantRegion);
      if (sameRegion.length) pool = sameRegion;
    }
    // 按占用数升序 + 随机打散（同占用数随机，避免每次挑同一个）
    pool = pool.map(n => ({ n, used: usage[n] || 0, r: Math.random() }))
      .sort((a, b) => (a.used - b.used) || (a.r - b.r))
      .map(x => x.n);
    return pool[0] || '';
  }

  /**
   * 本机真实出口 IP（与主进程共享 10 分钟缓存 + 并发去重）。
   * 用途：识别"节点出口 == 本机 IP"的直连型节点——这类节点看起来连通、实际等于没走代理。
   */
  async localEgressIp() {
    try { return await localPublicIp({ timeout: 5000 }); } catch (e) { return ''; }
  }

  /**
   * 为失败节点列出可降级候选（用户确认后才允许切换，绝不自动切）。
   * 排序：同地区优先 → 占用少优先 → 内核探活通过的按延迟升序；最多返回 12 个。
   */
  async fallbackCandidates(profile, failedNode, opts) {
    const o = opts || {};
    const failed = failedNode || '';
    const all = this.nodes().filter(n => n !== failed);
    const region = o.region || (failed ? this.nodeRegion(failed) : '') || '';
    const usage = this.nodeUsage();
    const sortByUse = (arr) => arr.slice().sort((a, b) => (usage[a] || 0) - (usage[b] || 0) || Math.random() - 0.5);
    const same = region ? sortByUse(all.filter(n => this.nodeRegion(n) === region)) : [];
    const rest = sortByUse(all.filter(n => !same.includes(n)));
    const probeList = same.concat(rest).slice(0, 16);
    if (!probeList.length) return [];
    // probe:false 用于"检测失败时快速返回候选"，不在这里等 2s 探活；UI 弹窗时再探测带延迟的列表
    if (o.probe === false) {
      return probeList.slice(0, 12).map(n => ({ node: n, region: this.nodeRegion(n), latency: -1, usedByOthers: usage[n] || 0 }));
    }
    let probed = [];
    try { probed = await this.proxyCore.probeNodes(probeList, 2000, 8); } catch (e) { /* 探活失败也返回列表 */ }
    const delayMap = new Map(probed.map(x => [x.name, x.delay]));
    const ordered = probed.map(x => x.name).concat(probeList.filter(n => !delayMap.has(n)));
    return ordered.slice(0, 12).map(n => ({
      node: n,
      region: this.nodeRegion(n),
      latency: delayMap.has(n) ? delayMap.get(n) : -1,
      usedByOthers: usage[n] || 0
    }));
  }

  /** 分配一个专属端口（同环境复用，其他环境不重复） */  async allocatePort(profile, preferred) {
    const usedByOthers = new Set();
    for (const p of this.profiles.data.profiles) {
      if (p.id === profile.id) continue;
      const ch = p.proxy && p.proxy.channel;
      if (ch && ch.kind === 'core' && ch.port) usedByOthers.add(ch.port);
    }
    // v2.4.4：只有 core 通道的 port 才是内核入站端口；明文通道的 port 是远端端口，
    // 拿去当 listener 会导致 8080/1080 之类的端口被误分配（内核起不来或端口冲突）。
    const ownCh = profile.proxy && profile.proxy.channel;
    const own = (ownCh && ownCh.kind === 'core') ? ownCh.port : 0;
    // 防御：preferred 必须落在通道端口区间内。明文通道遗留的 8080/1080 之类远端端口
    // 一旦被当成 listener 端口分配出去，内核会监听错误端口，环境直接没有代理。
    const prefOk = preferred && preferred >= CHANNEL_PORT_MIN && preferred <= CHANNEL_PORT_MAX;
    if (prefOk && !usedByOthers.has(preferred)) {
      // 自己已记录的端口：内核可能正监听它（isPortFree 会误判为"被占用"），
      // 因此只要内核通道里确实有自己的同名端口，就直接复用，保证环境 IP 稳定。
      const ownChannel = (this.proxyCore.getChannels() || []).some(c => c.key === this.channelKey(profile.id) && c.port === preferred);
      if (preferred === own || ownChannel || await isPortFree(preferred)) return preferred;
    }
    for (let port = CHANNEL_PORT_MIN; port <= CHANNEL_PORT_MAX; port++) {
      if (usedByOthers.has(port)) continue;
      if (port === own) return port;
      if (await isPortFree(port)) return port;
    }
    throw new Error('没有可用的本地代理端口（' + CHANNEL_PORT_MIN + '-' + CHANNEL_PORT_MAX + ' 已占满）');
  }

  /** 确保内核运行且包含所有环境通道（必要时启动/热加载） */
  async ensureCoreWithChannels() {
    const core = this.proxyCore;
    const channels = this.allChannels();
    if (core.running) {
      // 已运行：只在通道有变化时热加载
      const current = (core.getChannels() || []).map(c => c.key + ':' + c.port).sort().join(',');
      const want = channels.map(c => c.key + ':' + c.port).sort().join(',');
      if (current !== want) {
        try {
          await core.syncChannels(channels);
        } catch (e) {
          return { ok: false, error: '同步环境代理通道失败：' + String((e && e.message) || e) };
        }
      }
      return { ok: true, restarted: false };
    }
    const subText = this.readSubscription();
    if (!subText) return { ok: false, error: '尚未导入订阅节点（请到「IP 代理池 → 导入订阅」导入）' };
    if (!core.isBinaryReady()) return { ok: false, error: '代理内核未就绪（mihomo.exe 缺失），请重新导入订阅以自动下载' };
    try {
      await core.start(subText, channels);
      return { ok: true, restarted: true };
    } catch (e) {
      // v2.6：内核启动失败必须结构化返回（绝不能把异常直接抛给上层导致界面拿不到可读原因）
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /**
   * 确保某环境拥有可用通道（端口 + 节点），并验证出口 IP 真实可达。
   * @param {object} profile
   * @param {object} opts { node?: 指定节点, exclude?: 排除节点, forceSwitch?: 强制换节点 }
   * @returns {Promise<{ok:boolean, port?:number, node?:string, region?:string, egressIp?:string, error?:string}>}
   */
  async ensureChannel(profile, opts) {
    const o = opts || {};
    if (!this.hasSubscription()) {
      return { ok: false, needSubscription: true, error: '尚未导入订阅节点，无法为环境分配独立 IP' };
    }
    if (!profile.proxy) profile.proxy = {};
    if (!profile.proxy.channel) profile.proxy.channel = {};
    const ch = profile.proxy.channel;
    const key = this.channelKey(profile.id);

    // 1) 端口：已有则复用（保持环境 IP 稳定），否则分配
    //    v2.4.4：只有上一次就是 core 通道时才复用端口；明文通道残留的 port 是
    //    "远端代理端口"（8080/1080 等），当 preferred 传给内核会占用错误端口。
    const prevCorePort = (ch.kind === 'core' && ch.port) ? ch.port : 0;
    ch.kind = 'core'; // 先把类型定为 core，allChannels() 才会把该端口注册成内核 listener
    ch.port = await this.allocatePort(profile, prevCorePort);
    this.profiles._save();

    // 2) 内核运行 + 通道生效（必须先启动内核，才能拿到订阅节点清单）
    const coreRes = await this.ensureCoreWithChannels();
    if (!coreRes.ok) return { ok: false, error: coreRes.error };
    // 2.1) 等新分配的 listener 端口真正开始监听（热加载 listeners 有短暂延迟；
    //      旧实现立刻 switchEnvNode + 取证，偶发 CONNECT 失败被误判为"当前节点不可用"）
    if (!(await waitPortOpen(ch.port, 2500))) {
      try {
        await this.proxyCore.syncChannels(this.allChannels());
        await waitPortOpen(ch.port, 1500);
      } catch (e) { /* 下面仍会给出明确错误 */ }
    }

    // 3) 节点：用户明确指定的 > 已有节点 > 自动挑（挑的时候内核对节点清单已就绪）
    //    关键（v2.5.0）：**绝不静默换节点**。
    //    旧实现节点出口取证失败时会自己切到下一个"探活通过"的节点，
    //    用户明明选的是可用节点，却被悄悄降级成别的 IP（且界面看不出来）。
    //    现在：节点不可用时只返回 needFallback + 候选列表，由 UI 弹窗让用户确认并选择。
    const wantRegion = o.region || '';
    const allNodes = this.nodes();
    const explicitNode = o.node || '';
    let node = explicitNode || (o.forceSwitch ? '' : ch.node) || '';
    if (explicitNode && !allNodes.includes(explicitNode)) {
      const candidates = await this.fallbackCandidates(profile, explicitNode, { region: wantRegion, probe: false });
      return {
        ok: false, port: ch.port, node: explicitNode, region: this.nodeRegion(explicitNode),
        failedNode: explicitNode, needFallback: true, candidates,
        error: '订阅中找不到节点「' + explicitNode + '」（订阅可能已更新）。请重新选择节点。'
      };
    }
    if (!node || !allNodes.includes(node)) {
      node = this.pickNode(profile, { exclude: o.exclude, region: wantRegion });
    }
    if (!node) {
      return { ok: false, error: '订阅中没有可用节点（节点清单为空或全部是流量提示伪节点）' };
    }
    ch.node = node;
    ch.region = this.nodeRegion(node);
    ch.updatedAt = new Date().toISOString();
    this.profiles._save();

    // 4) 设节点为该环境专属组当前节点
    try {
      await this.proxyCore.switchEnvNode(key, node);
    } catch (e) {
      return { ok: false, error: '设置环境节点失败：' + String(e) };
    }

    // 5) 出口 IP 取证（关键：这是"代理是否生效"的唯一证据）
    //    v2.4.6：节点出口 == 本机真实 IP → 直连/回国中转节点，拒绝使用。
    //    v2.5.0：本机 IP 查询与出口取证**并行**，减少启动等待。
    let switchedFrom = '';
    let directHit = false;
    let [localIp, rawIp] = await Promise.all([
      this.localEgressIp(),
      this.proxyCore.egressIpViaPort(ch.port, 8000)
    ]);
    // 节点刚切换 / listener 刚建立时，首次取证可能遇到瞬时失败：小延迟再取一次
    // （避免"节点其实可用，却提示当前 IP 不可用"的误判）；只重试一次且总耗时可控。
    if (!rawIp) {
      await new Promise(r => setTimeout(r, 500));
      rawIp = await this.proxyCore.egressIpViaPort(ch.port, 6000);
    }
    const isDirectNode = (ip) => !!(ip && localIp && ip === localIp);
    let egressIp = rawIp || '';
    if (isDirectNode(egressIp)) {
      directHit = true;
      this.logger.warn('节点出口等于本机真实 IP，判定为直连型节点并拒绝使用', {
        profileId: profile.id, node, egressIp, localIp
      });
      egressIp = '';
    }
    if (!egressIp) {
      // 不自动切换：只把候选节点返回给 UI（这里不探活，保证失败判定快；弹窗时再探测延迟）
      const candidates = await this.fallbackCandidates(profile, node, { region: wantRegion || ch.region, probe: false });
      return {
        ok: false,
        port: ch.port,
        node: ch.node,
        region: ch.region,
        failedNode: ch.node,
        needFallback: true,
        candidates,
        directRejected: directHit,
        error: directHit
          ? '节点「' + ch.node + '」的出口 IP 与你本机真实 IP 相同（' + (localIp || '已识别') + '），说明它其实是直连或回国中转节点，已拒绝使用以避免真实 IP 泄漏。请换一个真正出海的节点。'
          : '订阅节点「' + ch.node + '」无法连通（出口 IP 查询失败）。请更换其他节点，或重新导入订阅。'
      };
    }
    this.logger.info('环境通道就绪', { profileId: profile.id, port: ch.port, node: ch.node, region: ch.region, egressIp, switchedFrom });
    return { ok: true, port: ch.port, node: ch.node, region: ch.region, egressIp, key, switchedFrom };
  }

  /**
   * 换 IP：为该环境切换到一个**出口 IP 确实不同**的新节点。
   *
   * v2.4 修正：旧实现只试一个候选节点，节点不通就直接失败（用户点"换 IP"没反应）。
   * 现在按占用数从少到多依次尝试最多 4 个候选，任何一个成功取到不同出口 IP 即返回；
   * 全部失败才回退到原节点并在错误里说明原因。
   */
  async switchNode(profile) {
    const ch = profile.proxy && profile.proxy.channel;
    if (!ch || !ch.port || ch.kind !== 'core') {
      // 明文通道的 port 是远端代理端口，不能当内核端口用 → 重新建立核心通道
      return this.ensureChannel(profile, { forceSwitch: true });
    }
    const key = this.channelKey(profile.id);
    const res = await this.ensureCoreWithChannels();
    if (!res.ok) return { ok: false, error: res.error };

    const current = ch.node;
    const [beforeIp, localIp] = await Promise.all([
      this.proxyCore.egressIpViaPort(ch.port, 8000),
      this.localEgressIp()
    ]);
    const total = this.nodes().length;
    if (total <= 1) {
      return { ok: false, error: '订阅中只有 ' + total + ' 个节点，无法换 IP（请在「IP 代理池 → 导入订阅」导入节点更多的订阅）' };
    }

    // v2.4.3 提速：先用内核自带 delay 接口**并行**探活（每个 2s），挑出能通的节点再切。
    // 旧实现是"切一个 → 出口取证 12s → 失败再切"，4 个候选最坏 48s，点一下要等近一分钟。
    const pool = [];
    const ex = [current];
    for (let i = 0; i < Math.min(6, total - 1); i++) {
      // 优先同地区换节点（时区/地区保持一致）；同地区没有更多节点时 pickNode 会自动放宽到全部
      const n = this.pickNode(profile, { exclude: ex, region: ch.region || '' });
      if (!n || ex.includes(n)) break;
      ex.push(n);
      pool.push(n);
    }
    let probed = [];
    try {
      probed = await this.proxyCore.probeNodes(pool, 2000, 6);
    } catch (e) {
      this.logger.warn('节点探活失败，退回按顺序尝试', { err: String(e) });
    }
    const ordered = (probed.length ? probed.map(x => x.name) : pool).slice(0, 4);
    this.logger.info('换 IP 候选节点探活完成', { candidates: pool.length, alive: probed.length, willTry: ordered.length });

    const tried = [];
    let lastErr = '';
    const maxTry = ordered.length;
    for (let i = 0; i < maxTry; i++) {
      const next = ordered[i];
      if (!next || next === current || tried.includes(next)) continue;
      tried.push(next);
      try {
        await this.proxyCore.switchEnvNode(key, next);
      } catch (e) {
        lastErr = '切换到「' + next + '」失败：' + String(e.message || e);
        continue;
      }
      const ip = await this.proxyCore.egressIpViaPort(ch.port, 7000);
      if (!ip) {
        lastErr = '节点「' + next + '」不可达';
        this.logger.warn('换 IP 候选节点不可达，继续尝试下一个', { profileId: profile.id, node: next });
        continue;
      }
      if (beforeIp && ip === beforeIp) {
        lastErr = '节点「' + next + '」的出口 IP 与原节点相同（' + ip + '）';
        this.logger.warn('换 IP 候选节点出口 IP 未变化，继续尝试下一个', { profileId: profile.id, node: next, ip });
        continue;
      }
      if (localIp && ip === localIp) {
        lastErr = '节点「' + next + '」的出口 IP 与本机真实 IP 相同（直连型节点，已拒绝）';
        this.logger.warn('换 IP 候选节点是直连型，继续尝试下一个', { profileId: profile.id, node: next, ip });
        continue;
      }
      ch.node = next;
      ch.region = this.nodeRegion(next);
      ch.lastEgressIp = ip;
      ch.egressIp = ip;
      ch.updatedAt = new Date().toISOString();
      this.profiles._save();
      this.logger.info('环境已换 IP', { profileId: profile.id, port: ch.port, from: current, to: next, beforeIp, ip });
      return { ok: true, node: next, region: ch.region, egressIp: ip, beforeIp, changed: true, tried };
    }

    // 全部候选失败 → 恢复原节点，保证环境还能用（不至于因换 IP 反而断网）
    let restored = '';
    if (current) {
      try {
        await this.proxyCore.switchEnvNode(key, current);
        const backIp = await this.proxyCore.egressIpViaPort(ch.port, 8000);
        restored = backIp || '';
      } catch (e) { /* ignore */ }
    }
    return {
      ok: false,
      node: current,
      egressIp: restored || beforeIp || '',
      tried,
      error: '换 IP 失败：尝试了 ' + tried.length + ' 个节点都不成功（' + (lastErr || '无可用候选节点') + '）。' +
        '已保持原节点「' + current + '」' + (restored ? '（出口 IP ' + restored + '）' : '') +
        '。建议在「IP 代理池 → 检测 IP」确认哪些节点可用，或重新导入订阅。'
    };
  }

  /** 释放环境通道（删除环境时调用） */
  async release(profileId) {
    const p = this.profiles.get(profileId);
    if (!p || !p.proxy) return;
    p.proxy.channel = null;
    this.profiles._save();
    try {
      if (this.proxyCore.running) await this.proxyCore.syncChannels(this.allChannels());
    } catch (e) {
      this.logger.warn('释放通道后同步内核配置失败', { err: String(e) });
    }
  }

  /** 通道状态（含出口 IP 取证，供 UI 展示） */
  async status(profile, opts) {
    const o = opts || {};
    const ch = profile.proxy && profile.proxy.channel;
    if (!ch || !ch.port) return { ok: false, error: '该环境未分配代理通道' };
    if (!this.proxyCore.running) return { ok: false, port: ch.port, node: ch.node, error: '内置内核未运行' };
    const state = await this.proxyCore.envChannelState(this.channelKey(profile.id));
    const ip = await this.proxyCore.egressIpViaPort(ch.port, o.timeout || 10000);
    return {
      ok: !!ip,
      port: ch.port,
      node: (state && state.now) || ch.node,
      region: ch.region || this.nodeRegion(ch.node),
      egressIp: ip,
      error: ip ? undefined : '出口 IP 查询失败（节点可能已失效）'
    };
  }
}

module.exports = { ProxyChannelManager, PSEUDO_NODE_RE, isPortFree };
