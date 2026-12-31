/**
 * main.js — 环境指纹插件 主进程入口
 */
'use strict';

const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { pathToFileURL } = require('url');
const { ChromeLauncher, findChrome, buildProxyArg } = require('./chrome-launcher');
const { CdpClient } = require('./cdp-client');
const { ProfileManager } = require('./profile-manager');
const { Logger } = require('./logger');
const { Store, SecretStore } = require('./store');
const { fetchSubscription, parseSubscription, detectClashPort, extractNodeLinks, nodesToClashConfig, regionFromName } = require('./subscription');
const { ProxyCore, MIHOMO_URL } = require('./proxy-core');
const { ProxyChannelManager } = require('./proxy-channel');
const { LocalProxyRelay } = require('./proxy-relay');
const { egressViaProxy, directEgressIp, localPublicIp } = require('./egress');
const { normalizeProxyScheme, normalizeManualProxyInput, chromeProxyScheme } = require('../shared/proxy-schemes');
const { upsertManualProxy } = require('./manual-proxy');
const updater = require('./updater');
const faviconCache = require('./favicon-cache');
const backup = require('./backup');
const cookieUtils = require('./cookie-utils');
const panelGuard = require('./panel-guard');
const purity = require('./purity');
const { ManagerWindow } = require('./manager-window');
const { WindowHost } = require('./window-host');
const devShortcut = require('./dev-shortcut');

// 环境检测面板（由本地 HTTP 服务提供，避免 file:// 下 fetch 受限，且能携带校验参数）
const FP_PANEL_FILE = path.join(__dirname, '..', 'ui', 'fp-panel.html');
let panelPort = 0;
let FP_PANEL_URL = pathToFileURL(FP_PANEL_FILE).href;

// 硬件加速（v2.5.0）：
//   旧实现无条件 disableHardwareAcceleration()，整个界面走软件渲染 → 滚动/切换/弹窗都发涩。
//   现在默认开启硬件加速；只有用户在设置里标记 disableGpu，或 GPU 进程反复崩溃时，才自动降级为软件渲染。
function shouldDisableGpu() {
  if (process.env.MIRAGE_DISABLE_GPU === '1') return true;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(getDataDir(), 'settings.json'), 'utf8'));
    return !!(raw && raw.disableGpu === true);
  } catch (e) { return false; }
}
if (shouldDisableGpu()) app.disableHardwareAcceleration();

// 设置 Windows 应用 ID，确保主控制器任务栏图标正确显示
// 与 electron-builder 的 appId / 安装快捷方式 AUMID 保持一致，避免任务栏无法关联快捷方式图标而回退为默认图标
app.setAppUserModelId('com.mirage.browserenv');

// ---- 代理地区 → 时区 + 语言 映射（确保 IP 地理位置与浏览器指纹一致）----
const REGION_FP_MAP = {
  'CN-中国':   { timezone: 'Asia/Shanghai',     languages: ['zh-CN', 'zh'] },
  'HK-香港':   { timezone: 'Asia/Hong_Kong',    languages: ['zh-HK', 'zh'] },
  'TW-台湾':   { timezone: 'Asia/Taipei',       languages: ['zh-TW', 'zh'] },
  'SG-新加坡': { timezone: 'Asia/Singapore',    languages: ['zh-SG', 'en-SG', 'en'] },
  'US-美国':   { timezone: 'America/New_York',  languages: ['en-US', 'en'] },
  'NL-荷兰':   { timezone: 'Europe/Amsterdam',  languages: ['nl-NL', 'en'] },
  'DE-德国':   { timezone: 'Europe/Berlin',     languages: ['de-DE', 'en'] },
  'FR-法国':   { timezone: 'Europe/Paris',      languages: ['fr-FR', 'en'] },
  'GB-英国':   { timezone: 'Europe/London',     languages: ['en-GB', 'en'] },
  'RU-俄罗斯': { timezone: 'Europe/Moscow',     languages: ['ru-RU', 'en'] },
  'TR-土耳其': { timezone: 'Europe/Istanbul',   languages: ['tr-TR', 'en'] },
  'VN-越南':   { timezone: 'Asia/Ho_Chi_Minh',  languages: ['vi-VN', 'en'] },
  'IN-印度':   { timezone: 'Asia/Kolkata',      languages: ['en-IN', 'hi', 'en'] },
  'IR-伊朗':   { timezone: 'Asia/Tehran',       languages: ['fa-IR', 'en'] },
  'JP-日本':   { timezone: 'Asia/Tokyo',        languages: ['ja-JP', 'en'] },
  'KR-韩国':   { timezone: 'Asia/Seoul',        languages: ['ko-KR', 'en'] },
  'AU-澳大利亚': { timezone: 'Australia/Sydney', languages: ['en-AU', 'en'] }
};

let mainWindow = null;
let tray = null;
let launcher = null;
let cdp = null;
let profiles = null;
let logger = null;
let settingsStore = null;
let syncProxyPool = null; // doProxySync 引用（供定时自动同步调用）
let autoSyncTimer = null;
let proxyCore = null; // 内置代理内核（mihomo）
let manager = null; // 多环境统一管理窗口（v3.2）
let channels = null;  // 每环境独立代理通道管理器
let relay = null;     // 需要认证的明文代理 → 本地中继
let subscriptionText = null; // 已导入的订阅 YAML 原文（供内核启动/重启）
let parsedSubscriptionCache = null; // 最近一次解析成功的订阅原文（避免解析/导入两次请求拿到不同结果）
let healthCheckTimer = null; // 代理池健康维护定时器（需求2）
let sysProxyBackup = null; // 系统代理原始设置备份（需求3：全局代理）
let syncRunning = null;    // 代理池同步互斥锁（防止 UI/定时任务/健康维护并发同步互相覆盖）
let localIpCache = { ip: '', at: 0 }; // 本机真实公网 IP 缓存（判断代理是否泄漏真实 IP）
let coreEgressCache = { ip: '', at: 0, port: 0 }; // 内核出口 IP 缓存（避免每次刷新代理池都发网络请求）
let forceQuit = false; // 自动更新/退出时绕过"关闭即隐藏到托盘"
let updateState = { info: null, prepared: null }; // 自动更新状态
const UPDATE_REPO = 'luo-sri/env-fingerprint';

// ---- 根据代理地区覆盖指纹的时区 ----
// 注意：只覆盖 fingerprint（本次启动生效），不覆盖 profile.options（保留用户配置）。
// 这样代理失效降级直连后，可用 options 重新生成指纹恢复用户配置，避免"环境与配置不一致"。
// 语言跟随用户配置（未设置时默认 zh-CN），不跟随代理；时区跟随代理地区（保证 IP 与时区一致）。
function applyRegionFingerprint(profile, region) {
  if (!region || !REGION_FP_MAP[region]) return;
  const fpMap = REGION_FP_MAP[region];
  if (!profile.fingerprint) profile.fingerprint = {};

  // 覆盖时区（跟随代理地区，保证 IP 地理位置与时区一致），并同步重算当前偏移（含夏令时）
  profile.fingerprint.timezone = fpMap.timezone;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: fpMap.timezone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(new Date());
    const m = {};
    for (const p of parts) m[p.type] = p.value;
    const asUTC = Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour, +m.minute, +m.second);
    profile.fingerprint.tzOffset = Math.round((asUTC - Date.now()) / 60000);
  } catch (e) {
    // 计算失败时保持原值
  }

  // 语言默认简体中文，不跟随代理；若用户显式设置了界面/环境语言则跟随该语言
  const lang = (profile.options && profile.options.language && profile.options.language !== 'auto') ? profile.options.language : 'zh-CN';
  const langShort = lang.split('-')[0];
  profile.fingerprint.languages = lang === langShort ? [lang] : [lang, langShort];
  profile.fingerprint.locale = profile.fingerprint.languages[0];
  profile.fingerprint.acceptLanguage = profile.fingerprint.languages.map((l, i) => i === 0 ? l : l + ';q=0.9').join(',');

  // 注意：不修改 profile.options（保留用户配置的时区/语言），
  // 降级直连时用 profiles 重新生成指纹即可恢复用户配置。

  if (logger) logger.info('时区跟随代理地区，语言跟随用户配置', { region, timezone: fpMap.timezone, locale: profile.fingerprint.locale });
}

// P8：提取实际使用的代理信息（原 chrome:launch / switchEnv 3 处重复，统一为一处）
function getActiveProxy(profile) {
  if (!profile.proxy || profile.proxy.mode === 'none') return null;
  // 优先返回"已建立的通道"（这是浏览器真正在用的入口）
  const ch = profile.proxy.channel;
  if (ch && (ch.kind === 'core' || ch.kind === 'relay' || ch.kind === 'upstream')) {
    // v2.4.4 修正：三种通道的"可探测入口"完全不同，旧实现一律用 ch.port 会把
    //   relay 通道测成"上游端口直连"（有认证的代理必然 407 → 误判失效 → 反复救援换代理）；
    //   upstream 通道测成 127.0.0.1:远端端口（必然不通）。
    let host = '127.0.0.1';
    let port = 0;
    let scheme = 'http';
    if (ch.kind === 'core') {
      host = '127.0.0.1'; port = ch.port || 0;
    } else if (ch.kind === 'relay') {
      host = '127.0.0.1'; port = ch.localPort || 0;           // 本地中继已代填认证
    } else {
      const up = ch.upstream || {};
      host = up.host || ch.host || ''; port = up.port || ch.port || 0; scheme = up.scheme || 'http';
    }
    const poolEntry = (profile.proxy.pool && profile.proxy.pool[0]) || null;
    return {
      mode: ch.kind === 'core' ? 'core' : 'pool',
      channel: ch.kind,
      host,
      port,
      localPort: ch.kind === 'core' ? (ch.port || 0) : (ch.localPort || 0),
      scheme,
      node: ch.node || '',
      // 通道没记地区时回退到用户选的那一条，避免卡片/详情"地区消失"
      region: ch.region || (poolEntry && ch.kind !== 'core' ? (poolEntry.region || '') : ''),
      egressIp: ch.egressIp || '',
      fallback: ch.fallback === true,
      requestedNode: ch.requestedNode || ''
    };
  }
  if (profile.proxy.fixed && profile.proxy.fixed.host) {
    return { mode: 'manual', host: profile.proxy.fixed.host, port: profile.proxy.fixed.port, scheme: profile.proxy.fixed.scheme };
  }
  if (profile.proxy.mode === 'pool' && profile.proxy.pool && profile.proxy.pool.length > 0) {
    const cur = profile.proxy.pool[profile.proxy.poolIndex || 0];
    if (cur) return { mode: 'pool', host: cur.host, port: cur.port, scheme: cur.scheme, region: cur.region };
  }
  return null;
}

/** 该环境是否应走"内置内核独立通道"（订阅节点优先，付费节点最稳且能一环境一 IP） */
function shouldUseCoreChannel(profile) {
  if (!channels || !channels.hasSubscription()) return false;
  const px = profile.proxy || {};
  const pinnedEntry = (px.pool && px.pool[0]) || null;
  if (isCoreProxy(pinnedEntry)) return true;
  if (px.mode === 'ai') return true;                       // AI 自动：用订阅节点分配独立 IP
  if (px.mode === 'pool' && !px.pinned) return true;       // 轮询：优先订阅
  return false;
}

/**
 * 该环境"用户选定的地区"（新建/编辑环境时选的订阅地区）。
 * 挑节点时必须带上它，否则用户选「美国」，程序随机挑到日本/新加坡，
 * 卡片上的地区就"自己变了"——这正是用户反馈的问题之一。
 */
function regionHintOf(profile) {
  const px = (profile && profile.proxy) || {};
  const e = (px.pool && px.pool[0]) || null;
  return (e && e.region) || (px.channel && px.channel.region) || '';
}

/**
 * 为环境准备代理通道（启动浏览器前调用）
 * 返回：{ ok, kind:'none'|'core'|'relay'|'upstream', localPort, egressIp, region, node, expectProxy }
 * 原则：只要用户选择了代理，就**不允许静默降级直连**（那等于泄漏真实 IP）。
 */
async function prepareProxy(profile) {
  const mode = (profile.proxy && profile.proxy.mode) || 'none';
  if (mode === 'none') {
    profile.proxy = profile.proxy || {};
    profile.proxy.channel = null;
    return { ok: true, kind: 'none', expectProxy: false };
  }

  // ① 订阅通道（每环境独立端口 + 独立节点）
  if (shouldUseCoreChannel(profile)) {
    // 关键（v2.4.4）：把"用户当初选的地区"作为挑节点的偏好传下去。
    // 关键（v2.5.0）：如果用户选的是具体节点（pool[0].node），必须把 node 传下去，
    //   旧实现只传 region → 用户指定的节点被忽略，按地区随机挑 → 看起来像"自动降级/自动换节点"。
    const pickedEntry = (profile.proxy.pool && profile.proxy.pool[0]) || null;
    const regionHint = regionHintOf(profile);
    const nodeHint = (pickedEntry && pickedEntry.node) || '';
    const chOpts = {};
    if (regionHint) chOpts.region = regionHint;
    if (nodeHint) chOpts.node = nodeHint;
    const r = await channels.ensureChannel(profile, chOpts);
    if (r.ok) {
      profile.proxy.channel = {
        kind: 'core', port: r.port, localPort: r.port,
        node: r.node, region: r.region, egressIp: r.egressIp,
        requestedNode: r.switchedFrom || '',
        fallback: false,
        updatedAt: new Date().toISOString()
      };
      // 时区跟随节点地区（IP 与时间一致，避免"IP 在美国、时区在中国"的矛盾特征）
      if (r.region) applyRegionFingerprint(profile, r.region);
      profiles._save();
      return { ok: true, kind: 'core', localPort: r.port, port: r.port, egressIp: r.egressIp, region: r.region, node: r.node, expectProxy: true };
    }
    // v2.4.6：节点"出口等于本机真实 IP"时，是被安全策略主动拒绝的，绝不能回退免费代理。
    // v2.5.0：节点不可用时**不再自动换节点/降级**，把候选节点交回 UI 弹窗确认。
    if (r.needFallback) {
      const failedNode = r.failedNode || (r.node || nodeHint || '');
      return {
        ok: false,
        kind: 'core',
        needFallback: true,
        failedNode,
        candidates: r.candidates || [],
        directRejected: !!r.directRejected,
        error: r.error || ('订阅节点' + (failedNode ? '「' + failedNode + '」' : '') + '当前不可用'),
        hint: r.directRejected
          ? '这个节点的出口与你的真实 IP 相同（机场里常见的"直连/回国"节点）。用它等于没走代理。请选择其他节点。'
          : '这是你为该环境指定的节点。为避免真实 IP 泄漏，程序不会自动改用其他代理。请确认后选择其他可用节点。',
        needSubscription: false
      };
    }
    return {
      ok: false,
      error: r.error || ('订阅节点' + (profile.proxy.channel && profile.proxy.channel.node ? '「' + profile.proxy.channel.node + '」' : '') + '当前不可用'),
      hint: '请点「换 IP」或「选节点」重新选择可用节点。',
      needSubscription: !!r.needSubscription
    };
  }

  // ② 明文代理（代理池 / 手动）
  return await preparePlainProxy(profile, mode);
}

/** 明文代理：逐个用"出口 IP 取证"验证，选中第一个真正改变出口 IP 的 */
async function preparePlainProxy(profile, mode, opts) {
  const popts = opts || {};
  const poolData = settingsStore.read('proxypool', { proxies: [] });
  const pool = (poolData.proxies || []).filter(p => p && p.host && p.port && !isCoreProxy(p)
    && !(popts.excludeHostPort && (p.host + ':' + p.port) === popts.excludeHostPort));
  const pinnedEntry = (profile.proxy.pool && profile.proxy.pool[0]) || null;

  // 用户明确指定的代理（手动填写 / 环境里 pin 的那一个）→ 优先且独立处理
  const primary = [];
  if (profile.proxy.fixed && profile.proxy.fixed.host) {
    primary.push({ ...profile.proxy.fixed, name: '手动代理', source: 'manual' });
  }
  if (pinnedEntry && !isCoreProxy(pinnedEntry)) {
    // v2.4.4 提速：10 分钟内已被判定失效的条目不再重复探测（每次省掉固定 7s）
    const deadAgo = pinnedEntry._deadAt ? (Date.now() - new Date(pinnedEntry._deadAt).getTime()) : Infinity;
    if (deadAgo > 10 * 60 * 1000) primary.push(pinnedEntry);
    else logger.info('跳过 10 分钟内已判定失效的指定代理', { proxy: pinnedEntry.host + ':' + pinnedEntry.port });
  }

  const autoAllowed = mode === 'ai' || (mode === 'pool' && !profile.proxy.pinned);
  const proxyKeyOf = (c) => (normalizeProxyScheme(c.scheme || 'http') || 'http') + '://' + String(c.host || '').toLowerCase() + ':' + c.port + '|' + (c.username || '');
  const dedupe = (arr) => {
    const seen = new Set();
    return arr.filter(c => {
      const k = proxyKeyOf(c);
      if (seen.has(k)) return false; seen.add(k); return true;
    });
  };
  const primaryUniq = dedupe(primary);
  const fallbackUniq = dedupe(pool.slice().sort(() => Math.random() - 0.5))
    .filter(c => !primaryUniq.some(p => proxyKeyOf(p) === proxyKeyOf(c)));

  if (!primaryUniq.length && !fallbackUniq.length) {
    return { ok: false, error: '没有可用的代理：代理池为空，请先在「IP 代理池」导入订阅或同步代理' };
  }
  if (!autoAllowed && !primaryUniq.length) {
    return { ok: false, kind: 'plain', needFallback: true, failedNode: '', candidates: plainCandidatesForUi(fallbackUniq), error: '指定的代理当前不可用，请重新选择代理' };
  }

  const localIp = await getLocalPublicIp();
  let lastErr = '';
  let primaryFailed = false;
  let triedCount = 0;

  // 把"取证"和"写入环境"拆开：这样可以**并行**取证多个候选，只把成功的那个写进 profile
  const applyCandidate = async (c, ip) => {
    // 需要认证 → 启动本地中继（Chrome 无法在 --proxy-server 里带账号密码）
    let localPort = 0;
    let kind = 'upstream';
    const candScheme = normalizeProxyScheme(c.scheme || 'http') || 'http';
    const needCandRelay = !!c.username || candScheme === 'https' || candScheme === 'socks5h' || candScheme === 'socks4' || candScheme === 'socks4a';
    if (needCandRelay) {
      try {
        const rp = profile.proxy.channel && profile.proxy.channel.localPort ? profile.proxy.channel.localPort : 0;
        const rr = await relay.ensure(profile.id, c, rp);
        localPort = rr.port;
        kind = 'relay';
      } catch (e) {
        logger.warn('本地中继启动失败，尝试直连上游', { err: String(e) });
      }
    }
    // 关键（v2.4.4）：绝不覆盖用户的选择（pool / mode / pinned）。
    // 旧实现把 profile.proxy.pool 改写成"实际用到的那一个"，后果：
    //   ① 卡片上原本选的代理/地区被换成另一个代理 → 用户以为程序偷偷改了他的配置；
    //   ② 若那一条是订阅节点（source=subscription），被覆盖后 isCoreProxy 恒为假
    //      → shouldUseCoreChannel 永久失效 → 从此每个环境只能走免费代理（换 IP 永远是同一个出口）。
    // 现在把"真正在用的代理"只记录在 channel 里，用户配置原样保留，channel 才是唯一事实来源。
    const origEntry = (profile.proxy.pool && profile.proxy.pool[0]) || null;
    const isUserPick = !origEntry || (origEntry.host === c.host && origEntry.port === c.port);
    profile.proxy.channel = {
      kind, localPort, port: c.port,
      host: c.host,
      upstream: { scheme: c.scheme || 'http', host: c.host, port: c.port, username: c.username || '', password: c.password || '' },
      node: c.name || (c.host + ':' + c.port),
      region: c.region || (origEntry && origEntry.region) || '', egressIp: ip,
      fallback: !isUserPick,
      updatedAt: new Date().toISOString()
    };
    if (profile.proxy.channel.region) applyRegionFingerprint(profile, profile.proxy.channel.region);
    profiles._save();
    logger.info('明文代理取证通过', { proxy: c.host + ':' + c.port, egressIp: ip, kind, localPort, fallback: !isUserPick });
    return { ok: true, kind, localPort, port: c.port, egressIp: ip, region: profile.proxy.channel.region, node: profile.proxy.channel.node, expectProxy: true, cand: c, fallback: !isUserPick };
  };

  const probe = async (c) => {
    triedCount++;
    const r = await egressViaProxy(c, { timeout: 7000 });
    if (!r.ip) { lastErr = r.error || '不可达'; logger.info('代理取证失败', { proxy: c.host + ':' + c.port, err: lastErr }); return null; }
    if (localIp && r.ip === localIp) {
      lastErr = '出口 IP 与本机相同（透明代理/代理未生效）';
      logger.warn('代理未改变出口 IP，视为无效', { proxy: c.host + ':' + c.port, ip: r.ip });
      return null;
    }
    return { c, ip: r.ip };
  };

  // ① 自动模式（ai / 未 pin 的 pool）：分组并行取证，选第一个真正改变出口 IP 的
  //    指定模式（用户明确选了某个代理/手动代理）：只测它，**不自动换别的代理**。
  if (autoAllowed) {
    const list = primaryUniq.concat(fallbackUniq).slice(0, 9);
    const GROUP = 3;
    for (let i = 0; i < list.length; i += GROUP) {
      const group = list.slice(i, i + GROUP);
      const hits = await Promise.all(group.map(probe));
      const win = hits.find(h => h);
      if (win) return await applyCandidate(win.c, win.ip);
    }
  } else {
    const hit = await probe(primaryUniq[0]);
    if (hit) return await applyCandidate(hit.c, hit.ip);
  }

  // ② 失败：不再静默"救援"换代理（v2.5.0）。
  //    旧实现在用户指定的代理失效时自动改用代理池里另一个代理，
  //    用户看到的是"我选的 IP 自己变了"。现在把候选交回 UI，弹窗确认后由用户选择。
  const failedCand = primaryUniq[0] || null;
  const failedNode = failedCand ? (failedCand.name || (failedCand.host + ':' + failedCand.port)) : '';
  if (!autoAllowed) {
    return {
      ok: false,
      kind: 'plain',
      needFallback: true,
      failedNode,
      failedHost: failedCand ? failedCand.host : '',
      failedPort: failedCand ? failedCand.port : 0,
      candidates: plainCandidatesForUi(fallbackUniq),
      error: '指定的代理 ' + (failedCand ? failedCand.host + ':' + failedCand.port : '') + ' 不可用（' + (lastErr || '不可用') + '）。为避免 IP 被悄悄替换，程序不会自动改用其他代理，请确认后选择其他可用代理。'
    };
  }
  return {
    ok: false,
    error: '尝试了 ' + triedCount + ' 个代理均无法改变出口 IP（' + (lastErr || '不可用') + '）。' +
      '免费公共代理极易失效，且大多是国内 IP（访问不了 Google/ChatGPT）。请在「IP 代理池 → 导入订阅」导入你的机场订阅，用订阅节点为每个环境分配独立海外 IP。'
  };
}

/** 给 UI 弹窗用的候选代理（不暴露账号密码；应用时后端按 host:port 回查代理池） */
function plainCandidatesForUi(list) {
  return (list || []).slice(0, 12).map(c => ({
    host: c.host, port: c.port, scheme: c.scheme || 'http',
    name: c.name || (c.host + ':' + c.port),
    region: c.region || '', source: c.source || 'ai'
  }));
}

const panelAllowedPorts = new Set(); // 本地面板接口允许访问的环境代理本地端口（防任意本地端口探测）
const panelAllowedUps = new Set();   // 本地面板接口允许访问的上游代理 host:port

// 生成检测面板 URL（携带环境名/节点/期望出口 IP/代理入口，供面板做"代理是否真正生效"对比）
function getFpPanelUrl(profile, extra) {
  const base = panelPort ? ('http://127.0.0.1:' + panelPort + '/panel') : FP_PANEL_URL;
  const q = [];
  const ch = (profile && profile.proxy && profile.proxy.channel) || {};
  if (profile && profile.name) q.push('env=' + encodeURIComponent(profile.name));
  if (ch.node) q.push('node=' + encodeURIComponent(ch.node));
  // v2.4.4：把地区带给检测页 —— 用户反馈"代理链路板块没有显示当前地区"
  const expectIp = (extra && extra.expect) || ch.egressIp || '';
  if (ch.region) q.push('region=' + encodeURIComponent(ch.region));
  if (ch.kind) q.push('kind=' + ch.kind);
  if (expectIp) q.push('expect=' + encodeURIComponent(expectIp));
  if (ch.localPort) { q.push('port=' + ch.localPort); panelAllowedPorts.add(Number(ch.localPort)); }
  if (ch.kind === 'core' && ch.port) { q.push('corePort=' + ch.port); panelAllowedPorts.add(Number(ch.port)); }
  if (ch.kind !== 'core' && ch.upstream && ch.upstream.host) {
    const upStr = ch.upstream.host + ':' + ch.upstream.port;
    q.push('up=' + encodeURIComponent(upStr));
    panelAllowedUps.add(upStr);
  }
  return base + (q.length ? ('?' + q.join('&')) : '');
}

/**
 * 统一的浏览器启动参数：默认打开环境检测页。所有启动点必须走这里。
 */
function browserLaunchOpts(profile, extra) {
  return Object.assign({ url: getFpPanelUrl(profile), initialBlank: true }, extra || {});
}

/** 本机真实公网 IP（与通道管理器共享 10 分钟缓存 + 并发去重）—— 用于识别"出口 IP 仍是本机 IP"的泄漏场景 */
async function getLocalPublicIp() {
  const ip = await localPublicIp({ timeout: 5000 });
  if (ip) localIpCache = { ip, at: Date.now() };
  return ip || localIpCache.ip || '';
}

/**
 * 启动后等待页面 reload 完成一小段时间（指纹脚本需要新文档才生效）。
 * 300ms 是实测折中：本地检测页重新加载 <100ms，足够脚本挂载；不再固定干等 2s。
 */
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * 重启某个环境已运行的 Chrome（换代理/换 IP 后必须重启）
 * 原因：Chrome 的 socket 池会复用旧连接，即使内核已切节点，同站点仍可能走旧 IP；
 *       重启是"出口 IP 一定变化"的唯一确定性做法（市面指纹浏览器同样如此）。
 * v2.5.0 提速：出口取证与指纹校验并行（fetch 取证不再整页跳转），只在需要时刷新检测页。
 */
async function restartChrome(profile) {
  const inst = launcher.get(profile.id);
  if (!inst) return { restarted: false, port: 0, egressIp: '' };
  try { cdp.disconnect(profile.id); } catch (e) {}
  try { launcher.close(profile.id); } catch (e) {}
  await sleep(450);
  const result = await launcher.launch(profile, browserLaunchOpts(profile));
  await cdp.connect(result.port, profile);
  // autoAttach 注入就绪后再打开 IP 检测页（避免首个文档裸奔）
  await cdp.ensurePanelPage(result.port, getFpPanelUrl(profile)).catch(() => {});
  await sleep(30);
  const [ipRaw, verify] = await Promise.all([
    cdp.getEgressIpFast(result.port, 6000).catch(() => ''),
    cdp.verifyFingerprint(result.port, profile, { skipWait: true }).catch(() => null)
  ]);
  let ip = ipRaw;
  if (!ip) {
    ip = await cdp.getEgressIp(result.port, 6000).catch(() => '');
  }
  if (ip && profile.proxy && profile.proxy.channel) {
    profile.proxy.channel.egressIp = ip;
    profile.proxy.channel.verifiedAt = new Date().toISOString();
    profiles._save();
  }
  // 若走了整页导航兜底，再回到检测页（本地页面，加载很快）
  if (!ipRaw) await cdp.ensurePanelPage(result.port, getFpPanelUrl(profile)).catch(() => {});
  return { restarted: true, port: result.port, egressIp: ip, fingerprintVerified: verify ? verify.matched : null };
}

/**
 * 服务端连通性探测（供检测页 /probe 兜底）：
 * 通过环境自己的代理入口（本地内核 listener 或上游 HTTP 代理）发起 CONNECT + TLS + GET，
 * 拿到任意 HTTP 状态行即视为"该站点经该代理可达"。不受浏览器并发/缓存/ORB 影响。
 */
function probeUrlViaProxy(opts) {
  const net = require('net');
  const tls = require('tls');
  return new Promise((resolve) => {
    const started = Date.now();
    const timeout = Math.min(15000, Math.max(2000, parseInt(opts && opts.timeoutMs, 10) || 8000));
    let settled = false;
    let sock = null;
    let tlsSock = null;
    const done = (ok, extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      try { sock && sock.destroy(); } catch (e) {}
      try { tlsSock && tlsSock.destroy(); } catch (e) {}
      resolve(Object.assign({ ok, ms: Date.now() - started }, extra || {}));
    };
    const hard = setTimeout(() => done(false, { error: '超时' }), timeout + 400);
    let target;
    try { target = new URL(opts.url); } catch (e) { return done(false, { error: 'URL 无效' }); }
    if (target.protocol !== 'https:') return done(false, { error: '仅支持 https' });
    const host = target.hostname;
    const tlsPort = target.port ? parseInt(target.port, 10) : 443;
    // 代理入口：优先 port（127.0.0.1 本地 HTTP 代理），其次 up（上游 host:port）
    let proxy = null;
    const pnum = parseInt(opts.port, 10);
    if (pnum > 0 && pnum <= 65535) proxy = { host: '127.0.0.1', port: pnum };
    else if (opts.up && /^[^\s:]+:\d+$/.test(String(opts.up))) {
      const i = String(opts.up).lastIndexOf(':');
      proxy = { host: String(opts.up).slice(0, i), port: parseInt(String(opts.up).slice(i + 1), 10) };
    }
    const sendHttp = (socket) => {
      const path = target.pathname && target.pathname !== '/' ? target.pathname : '/';
      socket.write('GET ' + path + ' HTTP/1.1\r\nHost: ' + target.host + '\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)\r\nAccept: */*\r\nConnection: close\r\n\r\n');
      let buf = '';
      socket.on('data', (d) => {
        buf += d.toString('latin1');
        const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(buf);
        if (m) done(true, { status: parseInt(m[1], 10) });
      });
      socket.on('end', () => { if (!settled) done(false, { error: '无响应' }); });
      socket.on('error', (e) => done(false, { error: String(e.code || e.message || e) }));
    };
    const startTls = (socket) => {
      socket.setTimeout(0);
      try {
        tlsSock = tls.connect({ socket, servername: host, rejectUnauthorized: false }, () => sendHttp(tlsSock));
        tlsSock.setTimeout(timeout, () => done(false, { error: 'TLS 超时' }));
        tlsSock.on('error', (e) => done(false, { error: 'TLS: ' + String(e.code || e.message || e) }));
      } catch (e) { done(false, { error: 'TLS 初始化失败' }); }
    };
    if (proxy) {
      sock = net.connect(proxy.port, proxy.host);
      sock.setTimeout(timeout, () => done(false, { error: '代理连接超时' }));
      sock.on('error', (e) => done(false, { error: '代理连接失败: ' + String(e.code || e.message || e) }));
      sock.on('connect', () => {
        sock.write('CONNECT ' + host + ':' + tlsPort + ' HTTP/1.1\r\nHost: ' + host + ':' + tlsPort + '\r\nProxy-Connection: Keep-Alive\r\n\r\n');
        let raw = Buffer.alloc(0);
        const onData = (d) => {
          raw = Buffer.concat([raw, d]);
          const idx = raw.indexOf('\r\n\r\n');
          if (idx < 0) { if (raw.length > 8192) done(false, { error: 'CONNECT 响应异常' }); return; }
          const head = raw.slice(0, idx).toString('latin1');
          if (!/^HTTP\/1\.[01]\s+200/.test(head)) { done(false, { error: 'CONNECT 被拒绝: ' + (head.split('\r\n')[0] || '') }); return; }
          sock.removeListener('data', onData);
          const rest = raw.slice(idx + 4);
          if (rest.length) sock.unshift(rest);
          startTls(sock);
        };
        sock.on('data', onData);
      });
    } else {
      sock = net.connect(tlsPort, host);
      sock.setTimeout(timeout, () => done(false, { error: '连接超时' }));
      sock.on('error', (e) => done(false, { error: String(e.code || e.message || e) }));
      sock.on('connect', () => startTls(sock));
    }
  });
}

/** 启动本地面板服务（只监听 127.0.0.1，端口随机；带同源/Host 校验与端口白名单，防止恶意网页借道探测本地服务） */
function startPanelServer() {
  let htmlCache = null;
  let htmlMtime = 0;
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        const srvPort = srv.address() && srv.address().port;
        // Host / Sec-Fetch-Site / Origin 同源校验（防 DNS Rebinding 与恶意网页借道访问本地面板接口）
        const guard = panelGuard.isAllowedPanelRequest(req.headers, srvPort);
        if (!guard.ok) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(guard.reason);
          return;
        }
        const baseHeaders = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
        if (u.pathname === '/panel' || u.pathname === '/') {
          // 文件未变化时直接用内存缓存（避免每次请求都同步读盘）
          const st = fs.statSync(FP_PANEL_FILE);
          if (!htmlCache || st.mtimeMs !== htmlMtime) {
            htmlCache = fs.readFileSync(FP_PANEL_FILE);
            htmlMtime = st.mtimeMs;
          }
          res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, baseHeaders));
          res.end(htmlCache);
          return;
        }
        if (u.pathname === '/favicon') {
          const domain = String(u.searchParams.get('domain') || '').trim().toLowerCase();
          const rawKey = String(u.searchParams.get('key') || domain).replace(/[^a-z0-9._-]/gi, '_').slice(0, 80);
          // v2.6：缓存命名空间升级，避免继续命中旧版仅猜 /favicon.ico 抓到的模糊/占位图标
          const key = 'v2-' + rawKey;
          const fPort = parseInt(u.searchParams.get('port') || '', 10) || 0;
          const fUp = String(u.searchParams.get('up') || '');
          if (!panelGuard.isAllowedPanelPort(fPort, panelAllowedPorts) || !panelGuard.isAllowedPanelUp(fUp, panelAllowedUps)) {
            res.writeHead(403, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, baseHeaders));
            res.end('port not allowed');
            return;
          }
          if (!/^[a-z0-9.-]+$/.test(domain)) {
            res.writeHead(400, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, baseHeaders));
            res.end('bad domain');
            return;
          }
          const r = await faviconCache.getFavicon({
            domain, key,
            port: u.searchParams.get('port') || '',
            up: u.searchParams.get('up') || '',
            cacheDir: path.join(getDataDir(), 'favicon-cache')
          });
          if (r && r.buffer) {
            res.writeHead(200, Object.assign({
              'Content-Type': r.contentType || 'image/x-icon',
              'Cache-Control': 'public, max-age=86400',
              'X-Favicon-Source': r.source || '',
              'X-Favicon-Cached': r.cached ? '1' : '0'
            }, baseHeaders));
            res.end(r.buffer);
          } else {
            res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, baseHeaders));
            res.end('no favicon');
          }
          return;
        }
        if (u.pathname === '/purity') {
          // v3.1 IP 纯净性评分：仅接受合法 IP（固定公开情报源，不接受任意 URL，无 SSRF 面）
          const ip = String(u.searchParams.get('ip') || '').trim();
          if (!purity.isValidIp(ip)) {
            res.writeHead(400, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, baseHeaders));
            res.end(JSON.stringify({ ok: false, error: 'IP 地址格式无效' }));
            return;
          }
          const ctx = {
            tz: String(u.searchParams.get('tz') || '').slice(0, 64),
            lang: String(u.searchParams.get('lang') || '').slice(0, 20),
            region: String(u.searchParams.get('region') || '').slice(0, 40)
          };
          const fresh = u.searchParams.get('fresh') === '1';
          const r = await purity.checkPurity(ip, ctx, { fresh });
          if (!r.cached && logger) {
            const masked = ip.indexOf(':') >= 0 ? ip.split(':').slice(0, 2).join(':') + ':*' : ip.replace(/\.\d+$/, '.x');
            logger.info('[纯净性] 评分完成', { ok: r.ok, score: r.score, grade: r.grade, sources: r.sourceOkCount, latencyMs: r.latencyMs, ip: masked });
          }
          res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, baseHeaders));
          res.end(JSON.stringify(r));
          return;
        }
        if (u.pathname === '/probe') {
          const pPort = parseInt(u.searchParams.get('port') || '', 10) || 0;
          const pUp = String(u.searchParams.get('up') || '');
          if (!panelGuard.isAllowedPanelPort(pPort, panelAllowedPorts) || !panelGuard.isAllowedPanelUp(pUp, panelAllowedUps)) {
            res.writeHead(403, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, baseHeaders));
            res.end(JSON.stringify({ ok: false, error: '代理端口未在当前环境白名单内' }));
            return;
          }
          const r = await probeUrlViaProxy({
            url: u.searchParams.get('url') || '',
            port: u.searchParams.get('port') || '',
            up: pUp,
            timeoutMs: u.searchParams.get('timeout') || 8000
          });
          res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, baseHeaders));
          res.end(JSON.stringify(r));
          return;
        }
        if (u.pathname === '/egress') {
          const started = Date.now();
          const port = parseInt(u.searchParams.get('port') || '', 10) || 0;
          const up = u.searchParams.get('up') || '';
          if (!panelGuard.isAllowedPanelPort(port, panelAllowedPorts) || !panelGuard.isAllowedPanelUp(up, panelAllowedUps)) {
            res.writeHead(403, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, baseHeaders));
            res.end(JSON.stringify({ ok: false, error: '代理端口未在当前环境白名单内' }));
            return;
          }
          let ip = '';
          if (port > 0) {
            const r = await egressViaProxy({ host: '127.0.0.1', port, scheme: 'http' }, { timeout: 8000 });
            ip = r.ip || '';
          } else if (up && /^[^\s:]+:\d+$/.test(up)) {
            const i = up.lastIndexOf(':');
            const r = await egressViaProxy({ host: up.slice(0, i), port: parseInt(up.slice(i + 1), 10), scheme: 'http' }, { timeout: 8000 });
            ip = r.ip || '';
          } else {
            ip = await directEgressIp({ timeout: 6000 });
          }
          res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, baseHeaders));
          res.end(JSON.stringify({ ip: ip || '', ms: Date.now() - started }));
          return;
        }
        res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, baseHeaders));
        res.end('not found');
      } catch (e) {
        try { res.writeHead(500); res.end('error'); } catch (e2) {}
      }
    });
    srv.once('error', () => resolve(0));
    srv.listen(0, '127.0.0.1', () => {
      panelPort = srv.address().port;
      FP_PANEL_URL = 'http://127.0.0.1:' + panelPort + '/panel';
      resolve(panelPort);
    });
  });
}
function getDataDir() {
  // v2.4.5：允许用 MIRAGE_DATA_DIR 指定数据目录
  //   用途：便携版把数据放 U 盘 / 演示截图用隔离目录（不碰用户真实环境）/ 多实例隔离测试
  if (process.env.MIRAGE_DATA_DIR) return path.resolve(process.env.MIRAGE_DATA_DIR);
  // v2.5.1：应用更名为「指纹环境浏览器」，兼容旧版「浏览器环境指纹插件」的数据目录（不丢用户环境/订阅）
  try {
    const appData = app.getPath('appData');
    const cur = path.join(appData, '指纹环境浏览器', 'mirage-data');
    const legacy = path.join(appData, '浏览器环境指纹插件', 'mirage-data');
    if (!fs.existsSync(cur) && fs.existsSync(legacy)) return legacy;
    return cur;
  } catch (e) {
    return path.join(app.getPath('userData'), 'mirage-data');
  }
}

// ---- 快速代理 HTTPS CONNECT 验证（HTTP 代理专用）----
// 注意：现代网站几乎全是 HTTPS，HTTP 代理转发 HTTPS 必须支持 CONNECT 隧道。
// 之前用 HTTP 明文请求验证，导致大量"HTTP 通但 HTTPS 不通"的代理被误选，
// 浏览器访问 https 网站时全部失败（无法访问网络）。故改为 CONNECT 隧道验证。
function quickProxyTest(host, port) {
  return testProxyUsable({ host, port, scheme: 'http' });
}

// 代理验证目标（可配置，默认 example.com）
// - example.com：IANA 保留域名，全球可达、稳定，用于判断"代理能否建立 CONNECT 隧道转发 HTTPS"
// - 验证通过 = 代理真正生效（Chrome 流量走代理，出口 IP 会是代理 IP）
// - 注意：example.com 全球可达，不代表代理能访问被墙网站（Google/YouTube），外网可达性由检测面板独立展示
// - 用户可在设置中切换为 www.google.com（严格模式，仅保留能访问外网的代理）
const DEFAULT_NET_TEST_HOST = 'example.com';
let NET_TEST_HOST = DEFAULT_NET_TEST_HOST;
const NET_TEST_PORT = 443;

// ---- 通用代理可用性验证（支持 http/https/socks5/socks4）----
// 验证流程与 Chrome 访问 https 网站一致：建立隧道/握手 → 通过隧道发真实 HTTPS GET。
function testProxyUsable(proxy) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const http = require('http');
    const https = require('https');
    const net = require('net');
    const dns = require('dns');
    const scheme = normalizeProxyScheme(proxy.scheme || 'http') || 'http';
    const host = proxy.host;
    const port = parseInt(proxy.port) || 0;
    const TIMEOUT = 8000;
    let settled = false;
    let hardTimer = null;
    const done = (r) => {
      if (settled) return; settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      resolve(r);
    };
    // 硬上限：socket 的 idle 超时会被任何数据活动重置，遇到"慢速滴流/先静默后挂起"的代理会无限延长；
    // 批量同步是 Promise.all 等齐，一个挂住 = 整轮同步卡死 → 必须压一层不受活动影响的绝对计时器
    hardTimer = setTimeout(() => done({ ok: false, error: '超时（硬上限）', latency: Date.now() - startTime }), TIMEOUT + 600);

    // 通过已建立隧道发真实 HTTPS GET（最终验证）
    function doTls(socket) {
      const tlsReq = https.request({
        hostname: NET_TEST_HOST,
        path: '/',
        method: 'GET',
        headers: { 'Host': NET_TEST_HOST, 'User-Agent': 'Mozilla/5.0' },
        socket: socket,
        agent: false,
        timeout: TIMEOUT
      }, (tlsRes) => {
        tlsRes.resume();
        done({ ok: true, latency: Date.now() - startTime, statusCode: tlsRes.statusCode });
      });
      tlsReq.on('timeout', () => { try { tlsReq.destroy(); } catch (e) {} done({ ok: false, error: 'TLS 超时', latency: Date.now() - startTime }); });
      tlsReq.on('error', (err) => done({ ok: false, error: 'TLS: ' + String(err).slice(0, 60), latency: Date.now() - startTime }));
      tlsReq.end();
    }

    // SOCKS5 代理验证：握手 → CONNECT → TLS
    function testSocks5() {
      const socket = new net.Socket();
      socket.setTimeout(TIMEOUT);
      let stage = 'hello'; // hello → connect → tls
      socket.on('connect', () => {
        socket.write(Buffer.from([0x05, 0x01, 0x00])); // 版本5，1种方法，无认证
      });
      socket.on('data', (data) => {
        const raw = data;
        if (stage === 'hello') {
          if (raw.length >= 2 && raw[0] === 0x05 && raw[1] === 0x00) {
            stage = 'connect';
            // CONNECT NET_TEST_HOST:443
            const buf = Buffer.concat([
              Buffer.from([0x05, 0x01, 0x00, 0x03, NET_TEST_HOST.length]),
              Buffer.from(NET_TEST_HOST, 'ascii'),
              Buffer.from([0x01, 0xBB]) // 443
            ]);
            socket.write(buf);
          } else {
            done({ ok: false, error: 'SOCKS5 握手拒绝', latency: Date.now() - startTime });
            try { socket.destroy(); } catch (e) {}
          }
        } else if (stage === 'connect') {
          if (raw.length >= 10 && raw[0] === 0x05 && raw[1] === 0x00) {
            stage = 'tls';
            doTls(socket);
          } else {
            done({ ok: false, error: 'SOCKS5 CONNECT 失败', latency: Date.now() - startTime });
            try { socket.destroy(); } catch (e) {}
          }
        }
      });
      socket.on('timeout', () => done({ ok: false, error: 'SOCKS5 超时' }));
      socket.on('error', (err) => done({ ok: false, error: String(err).slice(0, 60) }));
      socket.connect(port, host);
    }

    // SOCKS4 代理验证：DNS 解析目标主机 → 握手 → TLS
    // P11 修复：原版硬编码 39.156.66.10（百度 IP 会变，硬编码导致 SOCKS4 验证全部误判）
    function testSocks4() {
      dns.lookup(NET_TEST_HOST, { family: 4 }, (err, address) => {
        if (err || !address) {
          done({ ok: false, error: 'SOCKS4 DNS 解析失败: ' + String(err).slice(0, 40) });
          return;
        }
        const ipParts = address.split('.').map(Number);
        if (ipParts.length !== 4 || ipParts.some(isNaN)) {
          done({ ok: false, error: 'SOCKS4 DNS 解析异常: ' + address });
          return;
        }
        const socket = new net.Socket();
        socket.setTimeout(TIMEOUT);
        socket.on('connect', () => {
          const buf = Buffer.alloc(9);
          buf[0] = 0x04; buf[1] = 0x01; // VN=4, CD=CONNECT
          buf.writeUInt16BE(NET_TEST_PORT, 2);
          buf[4] = ipParts[0]; buf[5] = ipParts[1]; buf[6] = ipParts[2]; buf[7] = ipParts[3];
          buf[8] = 0x00;
          socket.write(buf);
        });
        socket.on('data', (data) => {
          const raw = data;
          if (raw.length >= 2 && raw[0] === 0x00 && raw[1] === 0x5A) {
            doTls(socket);
          } else if (raw.length >= 2 && raw[0] === 0x00) {
            done({ ok: false, error: 'SOCKS4 拒绝 CD=' + raw[1], latency: Date.now() - startTime });
            try { socket.destroy(); } catch (e) {}
          }
        });
        socket.on('timeout', () => done({ ok: false, error: 'SOCKS4 超时' }));
        socket.on('error', (err) => done({ ok: false, error: String(err).slice(0, 60) }));
        socket.connect(port, host);
      });
    }

    if (scheme === 'socks5' || scheme === 'socks5h') { testSocks5(); return; }
    if (scheme === 'socks4' || scheme === 'socks4a') { testSocks4(); return; }

    // HTTP/HTTPS 代理：CONNECT 隧道握手（https 代理先与代理服务器建立 TLS，再发 CONNECT）
    const connHeaders = { 'Host': NET_TEST_HOST + ':' + NET_TEST_PORT, 'Proxy-Connection': 'Keep-Alive' };
    if (proxy.username) {
      connHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(String(proxy.username) + ':' + String(proxy.password || '')).toString('base64');
    }
    const connectReq = (scheme === 'https' ? https : http).request({
      hostname: host,
      port: port,
      method: 'CONNECT',
      path: NET_TEST_HOST + ':' + NET_TEST_PORT,
      headers: connHeaders,
      timeout: TIMEOUT,
      agent: false,
      ...(scheme === 'https' ? { rejectUnauthorized: false } : {})
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        // 407 = 需要认证（代理可用但需要用户名密码，标记为 auth-needed）
        socket.destroy();
        if (res.statusCode === 407) {
          done({ ok: false, authNeeded: true, error: 'CONNECT 407 需要认证', latency: Date.now() - startTime });
        } else {
          done({ ok: false, error: 'CONNECT ' + res.statusCode, latency: Date.now() - startTime });
        }
        return;
      }
      doTls(socket);
    });

    connectReq.on('timeout', () => { try { connectReq.destroy(); } catch (e) {} done({ ok: false, error: 'CONNECT 超时' }); });
    connectReq.on('error', (err) => done({ ok: false, error: String(err).slice(0, 80) }));
    connectReq.end();
  });
}

async function initComponents() {
  const dataDir = getDataDir();
  logger = new Logger(dataDir);
  // v2.6（需求5）：版本升级（重装/自动更新）前把用户配置快照到 backups/，即使极端情况也可一键找回；
  // 只读拷贝，不移动/不删除任何现有数据，不影响旧版本。
  try {
    const metaFile = path.join(dataDir, 'app-meta.json');
    const curVer = process.env.MIRAGE_APP_VERSION || app.getVersion();
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch (e) {}
    if (prev && prev.lastVersion && prev.lastVersion !== curVer) {
      const dir = path.join(dataDir, 'backups', 'upgrade-' + String(prev.lastVersion) + '-to-' + curVer + '-' + Date.now());
      fs.mkdirSync(dir, { recursive: true });
      let copied = 0;
      for (const f of ['profiles.json', 'proxypool.json', 'settings.json', 'profiles.json.bak', 'proxypool.json.bak', 'settings.json.bak']) {
        const src = path.join(dataDir, f);
        if (fs.existsSync(src)) { try { fs.copyFileSync(src, path.join(dir, f)); copied++; } catch (e) {} }
      }
      logger.info('版本升级前已备份用户配置', { from: prev.lastVersion, to: curVer, copied, dir });
    }
    fs.writeFileSync(metaFile, JSON.stringify({ lastVersion: curVer, updatedAt: new Date().toISOString() }), 'utf8');
  } catch (e) { logger.warn('版本升级备份失败（不影响数据）', { err: String(e) }); }
  // 加载用户自定义设置（含自定义 Chrome 路径与代理验证目标）
  const s = new Store(dataDir).read('settings', {});
  if (s.netTestHost && /^[a-zA-Z0-9.-]+$/.test(s.netTestHost)) {
    NET_TEST_HOST = s.netTestHost;
  }
  // 原生 Google Chrome 启动器（未安装 Chrome 时不崩溃，由 chrome:check 返回 available:false 引导用户）
  launcher = new ChromeLauncher(logger, dataDir, {
    chromePath: (s.chromePath && fs.existsSync(s.chromePath)) ? s.chromePath : undefined,
    iconPath: path.join(__dirname, '..', '..', 'app-icon.ico')
  });
  const realChromeVersion = launcher.isAvailable() ? launcher.getVersion() : '';
  const chromeVersion = realChromeVersion || process.versions.chrome || '120.0.0.0';
  logger.info('原生 Chrome 环境初始化', { chromePath: launcher.chromePath, realChromeVersion: chromeVersion, available: launcher.isAvailable() });
  cdp = new CdpClient(logger);
  profiles = new ProfileManager(dataDir, logger, chromeVersion);
  // v2.4.5：settingsStore 用 SecretStore —— 订阅链接里的 token、手动代理密码落盘加密
  settingsStore = new SecretStore(dataDir);
  proxyCore = new ProxyCore(logger, dataDir);
  channels = new ProxyChannelManager({ logger, profiles, proxyCore, regionFromName, dataDir });
  relay = new LocalProxyRelay(logger);
  // 本地面板服务（127.0.0.1 随机端口）：让检测面板能正常 fetch 出口 IP，并携带校验参数
  await startPanelServer();
  logger.info('环境检测面板服务已启动', { port: panelPort });

  // 多环境统一管理窗口（v3.2）：原生 Chrome 窗口嵌入管理器窗口，单环境始终保持独立窗口
  manager = new ManagerWindow({
    logger, dataDir,
    iconPath: path.join(__dirname, '..', '..', 'app-icon.ico'),
    profiles, launcher, settingsStore,
    closeEnv: async (profileId) => {
      try { if (cdp) cdp.disconnect(profileId); } catch (e) {}
      try { await launcher.closeAsync(profileId); } catch (e) {}
    }
  });

  // Chrome 退出时断开对应 CDP 连接并通知 UI 更新状态
  launcher.onExit = (profileId) => {
    try { if (cdp) cdp.disconnect(profileId); } catch (e) {}
    try { if (manager) manager.handleChromeExit(profileId).catch(() => {}); } catch (e) {}
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('chrome:exited', profileId);
    }
  };

  // 清理遗留临时身份
  try {
    const ephemeralIds = profiles.data.profiles.filter(p => p.ephemeral).map(p => p.id);
    for (const id of ephemeralIds) { profiles.remove(id); }
    if (ephemeralIds.length) logger.info('清理遗留临时身份', { count: ephemeralIds.length });
  } catch (e) { logger.warn('清理遗留临时身份失败', { err: String(e) }); }

  // 首次启动预置代理池模板
  try {
    const existingPool = settingsStore.read('proxypool', null);
    if (!existingPool || !existingPool.proxies || existingPool.proxies.length === 0) {
      settingsStore.write('proxypool', { proxies: getDefaultProxyPool() });
      logger.info('代理池已预置模板', { count: getDefaultProxyPool().length });
    }
  } catch (e) { logger.warn('代理池模板预置失败', { err: String(e) }); }

  logger.info('指纹环境浏览器初始化完成', { dataDir, chromeVersion });
}

/**
 * 同步全部非临时环境的持久图标目标、独立 WinExe 常驻图标守护与目录内快捷方式。
 * 独立 guard 注册 HKCU 开机自启，应用退出后仍守护用户直接通过环境目录打开浏览器时的任务栏图标。
 */
function syncAllEnvIconTargets() {
  if (!launcher || !profiles) return false;
  try {
    const dirs = profiles.list()
      .filter(p => p && !p.ephemeral && p.id)
      .map(p => path.join(getDataDir(), 'chrome-profiles', p.id));
    // 隔离测试数据目录（MIRAGE_DATA_DIR）默认不写真实 HKCU 开机自启，避免测试覆盖正式守护配置
    const allowAutorun = !process.env.MIRAGE_DATA_DIR || process.env.MIRAGE_ICON_AUTORUN === '1';
    launcher.syncProfileIconTargets(dirs, { createShortcuts: true, autorun: allowAutorun, replacePersistent: true });
    return true;
  } catch (e) {
    try { logger.warn('同步持久图标守护失败（不影响主流程）', { err: String(e && e.message || e) }); } catch (_) {}
    return false;
  }
}

let envIconSyncTimer = null;
function scheduleEnvIconTargetsSync(delayMs) {
  if (envIconSyncTimer) clearTimeout(envIconSyncTimer);
  envIconSyncTimer = setTimeout(() => {
    envIconSyncTimer = null;
    try { syncAllEnvIconTargets(); } catch (e) {}
  }, typeof delayMs === 'number' ? delayMs : 300);
  if (envIconSyncTimer.unref) envIconSyncTimer.unref();
}

/**
 * 后台初始化（v2.5.0）：内核恢复、地区补全、定时任务全部放到窗口显示之后执行。
 * 旧实现 app.whenReady 里 await 完这些才 createWindow → 启动白屏等 2-5 秒。
 */
async function initBackground() {
  // 开发模式（未打包，如桌面脚本以 electron.exe 运行）：补齐/刷新同 AUMID 的开始菜单快捷方式。
  // Windows 任务栏按「窗口 AUMID → 同 AUMID 快捷方式图标」解析，缺少时回退为 Electron 默认黑色图标
  try {
    if (!app.isPackaged) devShortcut.ensureDevShortcut(logger, getDataDir(), { isPackaged: false });
  } catch (e) {}

  // 异步同步持久任务栏图标守护（含独立 WinExe 守护、开机自启与环境目录快捷方式），避开窗口首帧
  scheduleEnvIconTargetsSync(1200);

  // v2.3.2（需求1）：启动时补全缺失地区的代理（异步，不阻塞启动）
  try {
    const poolData = settingsStore.read('proxypool', { proxies: [] });
    const missing = (poolData.proxies || []).filter(p => p && p.host && !p.region);
    if (missing.length > 0) {
      logger.info('启动时补全代理地区信息', { missing: missing.length });
      tagProxyRegions(poolData.proxies, { onlyMissing: true })
        .then(r => {
          if (r.tagged <= 0) return;
          const fresh = settingsStore.read('proxypool', { proxies: [] });
          const freshList = Array.isArray(fresh.proxies) ? fresh.proxies : [];
          const byConn = new Map();
          for (const p of (poolData.proxies || [])) {
            if (p && p.region) byConn.set((p.scheme || 'http') + '|' + String(p.host || '').toLowerCase() + ':' + p.port, { region: p.region, city: p.city || '' });
          }
          for (const fp of freshList) {
            if (!fp || fp.region) continue;
            const hit = byConn.get((fp.scheme || 'http') + '|' + String(fp.host || '').toLowerCase() + ':' + fp.port);
            if (hit) { fp.region = hit.region; if (hit.city && !fp.city) fp.city = hit.city; }
          }
          settingsStore.write('proxypool', Object.assign({}, fresh, { proxies: freshList }));
          logger.info('代理地区补全完成', { tagged: r.tagged });
        })
        .catch(e => logger.warn('代理地区补全失败', { err: String(e) }));
    }
  } catch (e) { logger.warn('代理地区补全初始化失败', { err: String(e) }); }

  // v2.3.2（需求2）：代理池健康维护定时任务（自动剔除失效 + 触发补充）
  try {
    const s3 = settingsStore.read('settings', {});
    const hcEnabled = s3.healthCheckEnabled !== false; // 默认开启
    const hcInterval = parseInt(s3.healthCheckInterval) || 10; // 默认 10 分钟
    if (hcEnabled && hcInterval > 0) {
      healthCheckTimer = setInterval(async () => {
        try {
          if (!settingsStore) return;
          await maintainProxyPool();
        } catch (e) { logger.warn('[健康维护] 执行失败', { err: String(e) }); }
      }, hcInterval * 60 * 1000);
      logger.info('代理池健康维护已开启', { intervalMin: hcInterval });
    }
  } catch (e) { logger.warn('健康维护启动失败', { err: String(e) }); }

  // 启动定时自动同步（免费代理时效短，定期刷新保持代理池新鲜）
  try {
    const s2 = settingsStore.read('settings', {});
    const enabled = s2.autoSyncEnabled !== false; // 默认开启
    const intervalMin = parseInt(s2.autoSyncInterval) || 30; // 默认 30 分钟
    if (enabled && intervalMin > 0) {
      autoSyncTimer = setInterval(async () => {
        if (!syncProxyPool) return; // setupIpc 尚未执行
        if (mainWindow && mainWindow.isDestroyed()) return;
        logger.info('[自动同步] 定时同步代理池');
        await syncProxyPool();
      }, intervalMin * 60 * 1000);
      logger.info('定时自动同步已开启', { intervalMin });
      // 启动后延迟 60 秒做一次初始同步（代理池为空或过期时）
      setTimeout(() => {
        if (!syncProxyPool) return;
        const pool = settingsStore.read('proxypool', { proxies: [] });
        const proxies = pool.proxies || [];
        const last = proxies[0] && proxies[0]._verifiedAt ? new Date(proxies[0]._verifiedAt).getTime() : 0;
        const stale = proxies.length === 0 || (Date.now() - last) > intervalMin * 60 * 1000;
        if (stale) { logger.info('[自动同步] 代理池过期，执行初始同步'); syncProxyPool(); }
      }, 60 * 1000);
    } else {
      logger.info('定时自动同步已关闭');
    }
  } catch (e) { logger.warn('自动同步启动失败', { err: String(e) }); }

  // 自动恢复内置代理内核（上次导入过订阅 + 内核二进制就绪时）
  try {
    const subFile = path.join(proxyCore.workDir, 'subscription.yaml');
    if (fs.existsSync(subFile) && proxyCore.isBinaryReady()) {
      const text = fs.readFileSync(subFile, 'utf8');
      const core = await proxyCore.start(text, channels.allChannels());
      subscriptionText = text;
      // 同步代理池里"订阅"中转代理的端口（内核端口可能变化）
      const poolData = settingsStore.read('proxypool', { proxies: [] });
      if (poolData.proxies) {
        let changed = false;
        for (const p of poolData.proxies) {
          if (p.source === 'subscription' && p.host === '127.0.0.1' && p.port !== core.mixedPort) {
            p.port = core.mixedPort;
            changed = true;
          }
        }
        if (changed) settingsStore.write('proxypool', poolData);
      }
      logger.info('已恢复内置代理内核', { mixedPort: core.mixedPort });
    }
  } catch (e) {
    logger.warn('恢复内置代理内核失败', { err: String(e) });
  }
  logger.info('后台初始化完成');
}

/** 加载应用图标为 NativeImage（Windows 任务栏/窗口图标统一走内存图标，避免路径/asar 解析失败回退默认图标） */
function loadAppIcon() {
  try {
    const p = path.join(__dirname, '..', '..', 'app-icon.ico');
    const img = nativeImage.createFromPath(p);
    if (img && !img.isEmpty()) return img;
  } catch (e) {}
  return null;
}

function createWindow() {
  const settings = settingsStore ? settingsStore.read('settings', {}) : {};
  const theme = settings.theme || 'auto';
  // v2.6：默认窗口化（1180×760）并居中；历史设置若因"最大化时写入"变成整屏尺寸，这里按工作区裁剪，
  // 避免用户重装/升级后一打开就是全屏大小（误以为没有窗口化）。
  let workArea = { width: 1280, height: 800 };
  try { const { screen } = require('electron'); workArea = screen.getPrimaryDisplay().workAreaSize || workArea; } catch (e) {}
  const maxW = Math.max(960, workArea.width - 80);
  const maxH = Math.max(620, workArea.height - 80);
  const mw = Math.max(920, Math.min(parseInt(settings.windowWidth, 10) || 1180, maxW));
  const mh = Math.max(600, Math.min(parseInt(settings.windowHeight, 10) || 760, maxH));
  let x, y;
  try {
    const { screen } = require('electron');
    const wa = screen.getPrimaryDisplay().workArea;
    x = Math.round(wa.x + (wa.width - mw) / 2);
    y = Math.round(wa.y + (wa.height - mh) / 2);
  } catch (e) {}

  mainWindow = new BrowserWindow({
    width: mw,
    height: mh,
    x, y,
    minWidth: 920,
    minHeight: 600,
    title: '指纹环境浏览器',
    frame: false,
    transparent: false,
    alwaysOnTop: false,
    skipTaskbar: false,
    resizable: true,
    maximizable: true,
    fullscreenable: true,
    maximized: false,
    fullscreen: false,
    show: false,
    icon: loadAppIcon() || path.join(__dirname, '..', '..', 'app-icon.ico'),
    backgroundColor: theme === 'dark' ? '#1e1e2e' : '#f5f5f7',
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  // 渲染层加固：禁止打开新窗口 / 跳转到外部页面 / 挂载 webview（主界面只允许本地 index.html）
  try {
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (e, url) => {
      const allowed = pathToFileURL(path.join(__dirname, '..', 'ui', 'index.html')).href;
      if (String(url).split('#')[0].split('?')[0] !== allowed) e.preventDefault();
    });
    mainWindow.webContents.on('will-attach-webview', (e) => e.preventDefault());
    mainWindow.webContents.session.setPermissionRequestHandler((wc, permission, cb) => cb(false));
  } catch (e) {}

  mainWindow.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));
  // 等首帧就绪再显示，避免启动白屏闪烁
  mainWindow.once('ready-to-show', () => { try { mainWindow.show(); } catch (e) {} });

  // 记忆窗口尺寸：只在"普通窗口态"记录，最大化/全屏时绝不把整屏尺寸写进设置
  let resizeTimer = null;
  const saveNormalBounds = () => {
    if (!settingsStore || !mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
    const b = typeof mainWindow.getNormalBounds === 'function' ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    if (b.width < 920 || b.height < 600) return;
    settingsStore.write('settings', Object.assign(settingsStore.read('settings', {}), { windowWidth: b.width, windowHeight: b.height }));
  };
  mainWindow.on('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(saveNormalBounds, 500);
  });
  mainWindow.on('close', () => { clearTimeout(resizeTimer); saveNormalBounds(); });

  // 最大化状态变化通知 UI（图标在"最大化/还原"之间切换）
  mainWindow.on('maximize', () => { try { mainWindow.webContents.send('window:maximized', true); } catch (e) {} });
  mainWindow.on('unmaximize', () => { try { mainWindow.webContents.send('window:maximized', false); } catch (e) {} });

  mainWindow.on('close', (e) => {
    if (forceQuit) return;
    e.preventDefault();
    handleCloseRequest();
  });
}

/** 关闭主窗口行为：每次询问 / 最小化到托盘 / 彻底退出（v2.6 需求 11） */
function handleCloseRequest() {
  const s = settingsStore ? settingsStore.read('settings', {}) : {};
  const action = s.closeAction || 'ask';
  if (action === 'minimize') { try { mainWindow && mainWindow.hide(); } catch (e) {} return 'minimize'; }
  if (action === 'quit') {
    if (mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.webContents.send('window:closeAsk', { forceQuit: true }); } catch (e) {} }
    // 先通知渲染层（可选保存），随后彻底退出
    forceQuit = true;
    setImmediate(() => { try { app.quit(); } catch (e) {} });
    return 'quit';
  }
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window:closeAsk', { forceQuit: false }); } catch (e) {}
  return 'ask';
}

/** 彻底退出应用时清理（与 tray 退出、更新重启一致） */
function cleanupBeforeQuit() {
  if (manager) { try { manager.destroy(); } catch (e) {} }
  if (cdp) { for (const id of [...cdp.connections.keys()]) cdp.disconnect(id); }
  if (launcher) launcher.closeAll();
}

function createTray() {
  const icon = loadAppIcon();
  tray = new Tray(icon || nativeImage.createEmpty());
  const contextMenu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => { if (mainWindow) mainWindow.show(); } },
    { type: 'separator' },
    { label: '退出', click: () => {
      if (manager) { try { manager.destroy(); } catch (e) {} }
      if (cdp) { for (const id of cdp.connections.keys()) cdp.disconnect(id); }
      if (launcher) launcher.closeAll();
      if (mainWindow) { mainWindow.removeAllListeners('close'); mainWindow.close(); }
      app.quit();
    }}
  ]);
  tray.setContextMenu(contextMenu);
  tray.setToolTip('指纹环境浏览器');
  tray.on('click', () => { if (mainWindow) mainWindow.show(); });
}

// ---- 内置内核保障（启动浏览器前调用，确保"订阅"代理有网络）----

/**
 * 确保内置代理内核处于运行状态。
 * 场景：应用重启后内核可能未恢复、或用户手动停止过内核，
 *       此时代理池里的"订阅"代理（127.0.0.1:7897）无人监听 → 浏览器完全没网络。
 * 处理：内核未运行时尝试用已保存的订阅配置自动拉起，并同步代理池端口。
 */
async function ensureCoreRunning() {
  if (!proxyCore) return { ok: false, error: '内核模块未初始化' };
  // 已运行 → 直接复用
  if (proxyCore.running && proxyCore.mixedPort > 0) {
    return { ok: true, port: proxyCore.mixedPort, restarted: false };
  }
  const subFile = path.join(proxyCore.workDir, 'subscription.yaml');
  if (!fs.existsSync(subFile)) {
    return { ok: false, error: '尚未导入订阅，请先在「IP 代理池 → 导入订阅」中添加订阅链接' };
  }
  if (!proxyCore.isBinaryReady()) {
    return { ok: false, error: '代理内核未就绪，请重新导入订阅以自动下载内核' };
  }
  try {
    const text = fs.readFileSync(subFile, 'utf8');
    const core = await proxyCore.start(text, channels.allChannels());
    subscriptionText = text;
    syncSubscriptionProxyPort(core.mixedPort);
    logger.info('启动前自动恢复内置内核', { mixedPort: core.mixedPort, channels: (core.channels || []).length });
    return { ok: true, port: core.mixedPort, restarted: true };
  } catch (e) {
    logger.warn('启动前恢复内置内核失败', { err: String(e) });
    return { ok: false, error: '内置内核启动失败: ' + String(e) };
  }
}

/** 重启内置内核（无论之前是否运行；用于"启动/重启内核"与一键修复） */
async function restartProxyCore() {
  if (!proxyCore) return { ok: false, error: '内核模块未初始化' };
  const subFile = path.join(proxyCore.workDir, 'subscription.yaml');
  if (!fs.existsSync(subFile)) {
    return { ok: false, error: '尚未导入订阅，请先在「IP 代理池 → 导入订阅」中添加订阅链接' };
  }
  if (!proxyCore.isBinaryReady()) {
    return { ok: false, error: '代理内核未就绪（mihomo.exe 缺失），请重新安装或导入订阅自动下载内核' };
  }
  try { await proxyCore.stop(); } catch (e) {}
  try {
    const text = fs.readFileSync(subFile, 'utf8');
    const core = await proxyCore.start(text, channels.allChannels());
    subscriptionText = text;
    syncSubscriptionProxyPort(core.mixedPort);
    coreEgressCache = { ip: '', at: 0, port: 0 };
    const egressIp = await proxyCore.egressIpViaPort(core.mixedPort, 8000);
    logger.info('内置内核已重启', { mixedPort: core.mixedPort, channels: (core.channels || []).length, egressIp });
    return { ok: true, mixedPort: core.mixedPort, channels: core.channels || [], egressIp };
  } catch (e) {
    logger.warn('重启内置内核失败', { err: String(e) });
    return { ok: false, error: '内置内核启动失败: ' + String((e && e.message) || e) };
  }
}

/** 同步代理池中"订阅"代理的端口（内核重启后端口可能变化，避免代理指向已失效端口） */
function syncSubscriptionProxyPort(port) {
  try {
    const poolData = settingsStore.read('proxypool', { proxies: [] });
    if (!poolData.proxies) return;
    let changed = false;
    for (const p of poolData.proxies) {
      if (p.source === 'subscription' && p.host === '127.0.0.1' && p.port !== port) {
        p.port = port;
        changed = true;
      }
    }
    if (changed) settingsStore.write('proxypool', poolData);
  } catch (e) { logger.warn('同步订阅代理端口失败', { err: String(e) }); }
}

/** 判断是否为"内置内核中转"的订阅代理（host 为本机回环 + 来源订阅） */
function isCoreProxy(p) {
  return !!p && p.source === 'subscription' && (p.host === '127.0.0.1' || p.host === 'localhost');
}

// 地区标注已抽到 geo.js（多源降级 + 可观测失败，便于单测与复用）
const { tagProxyRegions } = require('./geo');

/**
 * 代理池健康维护（v2.3.2，需求2：解决"代理有效时间过短"）
 * 策略：
 *   1. 并发检测池内代理（抽样，避免长时间占用）
 *   2. 连续失败 2 次的免费代理标记为失效并剔除（避免误杀瞬时波动）
 *   3. 可用代理过少时自动触发同步补充新代理
 *   4. 订阅代理单独检测（内核状态），失效时尝试重建内核
 * 免费代理物理时效就是分钟级，无法"延长"，因此用"自动检测 + 即时补充/轮换"保证池子持续可用。
 */
async function maintainProxyPool() {
  const poolData = settingsStore.read('proxypool', { proxies: [] });
  const proxies = poolData.proxies || [];
  if (proxies.length === 0) return { ok: true, checked: 0, removed: 0, refilled: false };

  const log = logger;
  // 订阅代理（内核中转）单独检测
  const coreProxies = proxies.filter(p => isCoreProxy(p));
  let coreOk = false;
  if (coreProxies.length > 0) {
    const cr = await checkProxyUsable(coreProxies[0]);
    coreOk = cr.ok;
    coreProxies.forEach(p => { p._testResult = cr.ok ? 'ok' : 'fail'; });
    if (!cr.ok) log.warn('[健康维护] 订阅代理不可用', { err: cr.error });
  }

  // 免费/手动代理：抽样检测（最多 30 个，并发 10）
  const others = proxies.filter(p => !isCoreProxy(p) && p.host && p.port);
  const sample = others.slice().sort(() => Math.random() - 0.5).slice(0, 30);
  let okCount = coreOk ? coreProxies.length : 0;
  const BATCH = 10;
  for (let i = 0; i < sample.length; i += BATCH) {
    const batch = sample.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(async (p) => {
      const r = await testProxyUsable(p);
      return { p, ok: r.ok };
    }));
    results.forEach(({ p, ok }) => {
      if (ok) {
        p._testResult = 'ok';
        p._failCount = 0;
        okCount++;
      } else {
        p._testResult = 'fail';
        p._failCount = (p._failCount || 0) + 1;
      }
    });
  }

  // 剔除连续失败 ≥2 次的免费代理（保留手动代理，避免误删用户自建）
  const before = proxies.length;
  const kept = proxies.filter(p => {
    if (isCoreProxy(p)) return true;                 // 订阅代理保留
    if (p.source === 'manual') return true;          // 手动添加保留
    if ((p._failCount || 0) >= 2) return false;      // 连续失效剔除
    return true;
  });
  const removed = before - kept.length;
  poolData.proxies = kept;
  settingsStore.write('proxypool', poolData);

  log.info('[健康维护] 完成', { checked: sample.length + coreProxies.length, ok: okCount, removed, remain: kept.length });

  // 可用代理过少 → 自动同步补充（仅在没有可用订阅代理时）
  let refilled = false;
  if (!coreOk && okCount < 5 && typeof syncProxyPool === 'function' && syncProxyPool) {
    log.info('[健康维护] 可用代理不足，触发同步补充', { ok: okCount });
    try { await syncProxyPool(); refilled = true; } catch (e) { log.warn('[健康维护] 同步补充失败', { err: String(e) }); }
  }
  return { ok: true, checked: sample.length + coreProxies.length, ok: okCount, removed, refilled, remain: kept.length };
}

// ---- 全局代理（v2.3.2，需求3：类 VPN 的系统级流量转发）----
// 方案：Windows 系统代理（注册表 + WinINet 刷新）。开启后，所有遵循系统代理的应用
// （Chrome/Edge/大部分浏览器与软件）流量都会走内置内核 → 实现"类 VPN 全局访问外网"。
// 说明：比 TUN 模式免管理员权限、更安全；TUN 可覆盖全部流量但需管理员权限 + wintun 驱动。
const SYS_PROXY_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
let globalProxyOn = false;

/** 刷新 WinINet 系统代理设置，让变更立即生效（否则需重启应用） */
const WININET_REFRESH_PS = [
  '$sig=@"',
  '[DllImport("wininet.dll", SetLastError=true, CharSet=CharSet.Auto)]',
  'public static extern bool InternetSetOption(IntPtr h, int opt, IntPtr buf, int len);',
  '"@',
  '$t=Add-Type -MemberDefinition $sig -Name WinINetHelper -Namespace PInvoke -PassThru',
  '$t::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0) | Out-Null',  // SETTINGS_CHANGED
  '$t::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0) | Out-Null',  // REFRESH
  'Write-Output "REFRESHED"'
].join('\n');

function runPowerShell(cmd, timeout) {
  const { execFileSync } = require('child_process');
  return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    encoding: 'utf8', timeout: timeout || 20000, windowsHide: true
  });
}

/** 读取当前系统代理设置（v2.5.0：改用 reg.exe + 5s 缓存，不再每次同步拉起 PowerShell 阻塞主进程） */
let sysProxyCache = { at: 0, val: null };
function readSystemProxy(force) {
  const now = Date.now();
  if (!force && sysProxyCache.val && now - sysProxyCache.at < 5000) return sysProxyCache.val;
  let result = { enable: false, server: '', override: '' };
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], {
      encoding: 'utf8', windowsHide: true, timeout: 3000
    });
    const e = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/.exec(out);
    const s = /ProxyServer\s+REG_SZ\s+(.*)/.exec(out);
    const o = /ProxyOverride\s+REG_SZ\s+(.*)/.exec(out);
    result = {
      enable: e ? parseInt(e[1], 16) === 1 : false,
      server: s ? s[1].trim() : '',
      override: o ? o[1].trim() : ''
    };
  } catch (e) {
    result = { enable: false, server: '', override: '', error: String(e) };
  }
  sysProxyCache = { at: now, val: result };
  return result;
}

/** 设置 Windows 系统代理（enable=true 走 server；false 关闭） */
function writeSystemProxy(enable, server) {
  let cmd;
  if (enable) {
    cmd = 'Set-ItemProperty -Path "' + SYS_PROXY_KEY + '" -Name ProxyEnable -Value 1 -Type DWord; '
      + 'Set-ItemProperty -Path "' + SYS_PROXY_KEY + '" -Name ProxyServer -Value "' + server + '" -Type String;\n'
      + WININET_REFRESH_PS;
  } else {
    cmd = 'Set-ItemProperty -Path "' + SYS_PROXY_KEY + '" -Name ProxyEnable -Value 0 -Type DWord;\n'
      + WININET_REFRESH_PS;
  }
  runPowerShell(cmd);
  sysProxyCache = { at: 0, val: null };
  return true;
}

/** 全局代理状态 */
function getGlobalProxyStatus() {
  const cur = readSystemProxy();
  return {
    enabled: globalProxyOn,
    systemProxy: cur,
    corePort: proxyCore ? proxyCore.mixedPort : 0,
    coreRunning: proxyCore ? proxyCore.running : false
  };
}

/**
 * 统一的代理可用性检测（v2.3.1）
 * - 订阅代理（内置内核中转）：检测内核运行状态 + 出口 IP（比 CONNECT 探活更准确，
 *   且内核未运行时能给出"重新导入订阅"的可操作提示，而不是笼统的"不可用"）
 * - 其他代理：标准 CONNECT + TLS 隧道验证
 * @returns {Promise<{ok:boolean, latency?:number, egressIp?:string, error?:string, needCore?:boolean}>}
 */
async function checkProxyUsable(proxy) {
  if (!isCoreProxy(proxy)) return testProxyUsable(proxy);
  if (!proxyCore) return { ok: false, error: '内核模块未初始化' };
  if (!proxyCore.running || proxyCore.mixedPort <= 0) {
    return { ok: false, needCore: true, error: '内置代理内核未运行 —— 请到「设置 → IP 代理池 → 导入订阅」重新导入订阅以启动内核' };
  }
  // 端口漂移（内核重启后端口变化）→ 自动同步
  if (proxy.port !== proxyCore.mixedPort) {
    syncSubscriptionProxyPort(proxyCore.mixedPort);
    return { ok: true, latency: null, note: '端口已自动同步为 ' + proxyCore.mixedPort };
  }
  const egressIp = await proxyCore.currentEgressIp();
  if (!egressIp) {
    return { ok: false, error: '内核已运行，但当前订阅节点不可达（出口 IP 查询失败）—— 请在代理池切换节点或重新导入订阅' };
  }
  return { ok: true, egressIp };
}

// ---- IPC ----
/**
 * 单个代理可用性测试（单测 IPC 与批量测试共用）。
 * 判据：出口 IP 取证（CONNECT 200 只代表能连，不代表流量真的走代理）。
 */
async function testSingleProxy(proxy) {
  const host = proxy && proxy.host;
  const port = parseInt(proxy && proxy.port, 10) || 0;
  if (!host || !port) return { ok: false, error: 'invalid host/port' };

  // 订阅代理（内置内核中转）→ 走内核状态 + 出口 IP 检测
  if (isCoreProxy(proxy)) {
    const cr = await checkProxyUsable(proxy);
    return cr.ok
      ? { ok: true, latency: cr.latency || null, egressIp: cr.egressIp || '', note: cr.note || '' }
      : { ok: false, error: cr.error || '不可用' };
  }

  // 明文代理：以"出口 IP 取证"为最终判定
  const scheme = proxy.scheme || 'http';
  const eg = await egressViaProxy(
    { host, port, scheme, username: proxy.username || '', password: proxy.password || '' },
    { timeout: 10000 }
  );
  if (eg.ip) {
    const localIp = await getLocalPublicIp();
    if (localIp && eg.ip === localIp) {
      return { ok: false, error: '出口 IP 与本机相同（' + eg.ip + '），流量未走代理', egressIp: eg.ip, localIp };
    }
    return { ok: true, latency: eg.latency || null, egressIp: eg.ip, localIp, note: '出口 IP 已验证' };
  }

  // 取证失败 → 用 CONNECT 测试补充更具体的错误原因（携带认证与完整协议；eg.error 更具体时优先展示）
  const fallbackProxy = { host, port, scheme: normalizeProxyScheme(scheme) || 'http', username: proxy.username || '', password: proxy.password || '' };
  let result = await testProxyUsable(fallbackProxy);
  if (!result.ok && (String(result.error || '').includes('ECONNRESET') || String(result.error || '').includes('超时') || String(result.error || '').includes('TLS'))) {
    result = await testProxyUsable(fallbackProxy);
  }
  const egErr = String(eg.error || '');
  const resErr = String(result.error || '');
  const combined = egErr
    ? (resErr && !egErr.includes(resErr) && resErr !== egErr ? egErr + '；' + resErr : egErr)
    : (resErr || '无法转发 HTTPS 请求（代理不可用）');
  return { ok: false, error: combined };
}

/**
 * 批量测试代理池（并发 + 进度事件 + 一次写盘）。
 *
 * v2.4.5：旧实现由 UI 串行调用单条测试，每测一条就把整个池写盘、再全量重建列表。
 * 几百条代理 → 几百次写盘 + 几百次 DOM 重建，界面看起来像卡死，也无法中途看到进度。
 */
async function testProxyBatch(opts) {
  const o = opts || {};
  const poolData = settingsStore.read('proxypool', { proxies: [] });
  const list = poolData.proxies || [];
  const idxs = [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || !p.host || !p.port) continue;
    if (o.onlyFailed && p._testResult === 'ok') continue;
    idxs.push(i);
  }
  if (!idxs.length) return { ok: true, total: 0, okCount: 0, failed: 0 };

  const CONC = Math.max(1, Math.min(12, parseInt(o.concurrency, 10) || 8));
  let done = 0;
  let okCount = 0;
  let cursor = 0;
  let lastSent = 0;

  const send = (stage) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('proxypool:testProgress', {
          stage: stage || 'test', tested: done, total: idxs.length, ok: okCount
        });
      }
    } catch (e) {}
  };
  send();

  const worker = async () => {
    for (;;) {
      const at = cursor++;
      if (at >= idxs.length) return;
      const i = idxs[at];
      const r = await testSingleProxy(list[i]).catch(err => ({ ok: false, error: String(err) }));
      list[i]._testResult = r.ok ? 'ok' : 'fail';
      if (r.ok) {
        okCount++;
        if (r.egressIp) list[i].egressIp = r.egressIp;
        if (r.latency) list[i].latency = r.latency;
        delete list[i]._failReason;
      } else if (r.error) {
        list[i]._failReason = String(r.error).slice(0, 120);
      }
      done++;
      if (done - lastSent >= 5 || done === idxs.length) { lastSent = done; send(); }
    }
  };
  await Promise.all(Array.from({ length: CONC }, () => worker()));

  // 并发安全：测试期间用户可能增删了代理，写盘前重读最新池，只回填测试字段，绝不把旧快照整体写回覆盖新增项
  const testedByKey = new Map();
  const keyOfP = (p) => (p && p.id) ? 'id:' + p.id : 'conn:' + (p.scheme || 'http') + '|' + String(p.host || '').toLowerCase() + ':' + p.port + '|' + (p.username || '');
  for (const i of idxs) {
    const p = list[i];
    if (p) testedByKey.set(keyOfP(p), p);
  }
  const freshPool = settingsStore.read('proxypool', { proxies: [] });
  const freshList = Array.isArray(freshPool.proxies) ? freshPool.proxies : [];
  let mergedCount = 0;
  for (const fp of freshList) {
    const tp = testedByKey.get(keyOfP(fp));
    if (!tp) continue;
    fp._testResult = tp._testResult;
    if (tp.egressIp) fp.egressIp = tp.egressIp;
    if (tp.latency) fp.latency = tp.latency;
    if (tp._failReason) fp._failReason = tp._failReason; else delete fp._failReason;
    mergedCount++;
  }
  settingsStore.write('proxypool', Object.assign({}, freshPool, { proxies: freshList }));
  logger.info('[代理池] 测试结果已按最新池合并', { matched: mergedCount });
  send('done');
  logger.info('[代理池] 批量测试完成', {
    total: idxs.length, ok: okCount, failed: idxs.length - okCount, concurrency: CONC
  });
  return { ok: true, total: idxs.length, okCount, failed: idxs.length - okCount };
}

function setupIpc() {
  // 身份管理
  ipcMain.handle('profiles:list', () => profiles.list());
  ipcMain.handle('profiles:getDefault', () => profiles.getDefault());
  ipcMain.handle('profiles:create', (e, opts) => {
    // 指纹去重：确保新身份与所有已有身份的机器码不同
    const existing = new Set(profiles.data.profiles.map(p => p.machineId));
    let newProfile;
    let attempts = 0;
    do {
      newProfile = profiles.create(opts || {});
      attempts++;
    } while (existing.has(newProfile.machineId) && attempts < 10);
    if (newProfile && !newProfile.ephemeral) scheduleEnvIconTargetsSync(300);
    return profiles._public(newProfile);
  });
  ipcMain.handle('profiles:remove', async (e, id) => {
    // 先关闭该环境的独立环境浏览器（含残留进程），再删除环境与其浏览器数据目录
    if (cdp.isConnected(id)) { try { cdp.disconnect(id); } catch (e2) {} }
    try { launcher.close(id); } catch (e2) {}
    try { if (launcher.killStale) launcher.killStale(id); } catch (e2) {}
    if (relay) { try { await relay.close(id); } catch (e2) {} }
    const ok = profiles.remove(id);
    if (ok && channels) { try { await channels.release(id); } catch (e2) {} }
    if (ok) scheduleEnvIconTargetsSync(300);
    return ok;
  });
  ipcMain.handle('profiles:update', (e, id, patch) => profiles.update(id, patch));
  ipcMain.handle('profiles:setDefault', (e, id) => profiles.setDefault(id));
  ipcMain.handle('profiles:regenerate', (e, id) => {
    // 去重
    const existing = new Set(profiles.data.profiles.filter(p => p.id !== id).map(p => p.machineId));
    let p;
    let attempts = 0;
    do { p = profiles.regenerate(id); attempts++; } while (existing.has(p.machineId) && attempts < 10);
    return p ? profiles._public(p) : null;
  });
  ipcMain.handle('profiles:rotateProxy', (e, id) => {
    const px = profiles.rotateProxy(id);
    return px;
  });

  // 复制环境：全新种子/机器码，代理与选项照搬（不改变源环境）
  ipcMain.handle('profiles:duplicate', (e, id) => {
    try {
      const existing = new Set(profiles.data.profiles.map(p => p.machineId));
      let p = profiles.duplicate(id);
      let attempts = 0;
      while (p && existing.has(p.machineId) && attempts < 10) { p = profiles.duplicate(id); attempts++; }
      if (!p) return { ok: false, error: '环境不存在' };
      if (!p.ephemeral) scheduleEnvIconTargetsSync(300);
      return { ok: true, profile: profiles._public(p) };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // 环境备份导出 / 导入（.miragebak；可选口令加密；不包含 Cookie 与明文密码）
  ipcMain.handle('backup:export', async (e, opts) => {
    try {
      const o = opts || {};
      const password = typeof o.password === 'string' ? o.password : '';
      if (password && password.length < 4) return { ok: false, error: '加密口令至少需要 4 位' };
      const ids = Array.isArray(o.profileIds) && o.profileIds.length ? new Set(o.profileIds) : null;
      const list = profiles.data.profiles.filter(p => p && !p.ephemeral && (!ids || ids.has(p.id)));
      if (!list.length) return { ok: false, error: '没有可导出的环境' };
      const includeProxyPool = o.includeProxyPool !== false;
      let pool = [];
      if (includeProxyPool) {
        try {
          const pp = settingsStore.read('proxypool', { proxies: [] }) || {};
          pool = Array.isArray(pp.proxies) ? pp.proxies : [];
        } catch (e2) { pool = []; }
      }
      const payload = backup.createBackupPayload({
        profiles: list, proxyPool: pool, includeProxyPool,
        appVersion: process.env.MIRAGE_APP_VERSION || app.getVersion()
      });
      const text = backup.encodeBackup(payload, password);
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const r = await dialog.showSaveDialog(mainWindow, {
        title: '导出环境备份',
        defaultPath: path.join(app.getPath('documents'), 'mirage-env-backup-' + stamp + (password ? '-encrypted' : '') + '.miragebak'),
        filters: [{ name: '指纹环境浏览器备份 (*.miragebak)', extensions: ['miragebak'] }]
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      fs.writeFileSync(r.filePath, text, 'utf8');
      logger.info('[备份导出] 已导出环境配置', { count: payload.profiles.length, proxyPool: (payload.proxyPool || []).length, encrypted: !!password });
      return { ok: true, count: payload.profiles.length, proxyPoolCount: (payload.proxyPool || []).length, encrypted: !!password, path: r.filePath };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('backup:import', async (e, opts) => {
    try {
      const o = opts || {};
      const password = typeof o.password === 'string' ? o.password : '';
      const r = await dialog.showOpenDialog(mainWindow, {
        title: '导入环境备份',
        properties: ['openFile'],
        filters: [{ name: '指纹环境浏览器备份 (*.miragebak)', extensions: ['miragebak'] }, { name: '所有文件', extensions: ['*'] }]
      });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
      const st = fs.statSync(r.filePaths[0]);
      if (!st.isFile()) return { ok: false, error: '所选路径不是文件' };
      if (st.size > backup.LIMITS.maxBytes) return { ok: false, error: '备份文件过大（上限 20MB）' };
      const text = fs.readFileSync(r.filePaths[0], 'utf8');
      let decoded;
      try { decoded = backup.decodeBackup(text, password); }
      catch (err) {
        const msg = String((err && err.message) || err);
        return { ok: false, error: msg, needPassword: /口令|加密/.test(msg) };
      }
      if (!decoded.payload.profiles.length) return { ok: false, error: '备份内没有可导入的环境' };
      const created = profiles.importBackupProfiles(decoded.payload.profiles, { regenerate: !!o.regenerate });
      let proxyAdded = 0;
      if (decoded.proxyPool && decoded.proxyPool.length && o.importProxyPool !== false) {
        const poolData = settingsStore.read('proxypool', { proxies: [] }) || { proxies: [] };
        const merged = backup.mergeProxyPool(poolData.proxies || [], decoded.proxyPool);
        proxyAdded = merged.added;
        if (proxyAdded) { poolData.proxies = merged.proxies; settingsStore.write('proxypool', poolData); }
      }
      scheduleEnvIconTargetsSync(300);
      logger.info('[备份导入] 已导入环境配置', { count: created.length, proxyAdded, encrypted: decoded.encrypted });
      return { ok: true, imported: created.length, proxyAdded, encrypted: decoded.encrypted, profiles: created.map(p => profiles._public(p)) };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // 检测环境当前代理可用性（v2.2.8）：不启动浏览器也能检测环境代理是否可用
  // ---- 环境代理检测（以"出口 IP 取证"为准，不再只看 CONNECT 200）----
  /**
   * 环境代理状态检测（只读原则）：
   *   - 可以建立"该环境自己的通道"（分配端口 + 设成用户选定的节点），
   *   - 但**绝不自动切换节点/代理**。失败时返回 needFallback + 候选，由 UI 弹窗让用户确认。
   */
  async function inspectProfileProxy(profile, opts) {
    const o = opts || {};
    const px = profile.proxy || {};
    if (!px.mode || px.mode === 'none') {
      return { ok: true, mode: 'none', usable: null, proxy: null, detail: '直连模式（未使用代理）' };
    }
    const localIp = await getLocalPublicIp();

    // ① 订阅环境但尚未建立 core 通道 → 建立通道（只设成用户选定的节点，失败不切换）
    if ((!px.channel || px.channel.kind !== 'core') && channels.hasSubscription() && shouldUseCoreChannel(profile)) {
      const entry = (px.pool && px.pool[0]) || null;
      const hint = regionHintOf(profile);
      const chOpts = {};
      if (hint) chOpts.region = hint;
      if (entry && entry.node) chOpts.node = entry.node;
      const cr = await channels.ensureChannel(profile, chOpts);
      if (cr.ok) {
        const changed = !px.channel || px.channel.node !== cr.node || px.channel.egressIp !== cr.egressIp || px.channel.port !== cr.port;
        profile.proxy.channel = {
          kind: 'core', port: cr.port, localPort: cr.port,
          node: cr.node, region: cr.region, egressIp: cr.egressIp,
          updatedAt: new Date().toISOString()
        };
        if (!profile.proxy.mode || profile.proxy.mode === 'none') profile.proxy.mode = 'pool';
        if (cr.region) applyRegionFingerprint(profile, cr.region);
        if (changed) profiles._save();
        return {
          ok: true, mode: 'core', usable: true, egressIp: cr.egressIp, node: cr.node, region: cr.region,
          proxy: { host: '127.0.0.1', port: cr.port, scheme: 'http', region: cr.region || '' },
          localIp, detail: null
        };
      }
      return {
        ok: true, mode: 'core', usable: false, egressIp: null,
        node: cr.failedNode || cr.node || (entry && entry.node) || '',
        region: cr.region || hint || '',
        proxy: cr.port ? { host: '127.0.0.1', port: cr.port, scheme: 'http', region: cr.region || '' } : null,
        localIp, needFallback: !!cr.needFallback, failedNode: cr.failedNode || cr.node || '',
        candidates: cr.candidates || [], directRejected: !!cr.directRejected,
        detail: cr.error || '节点不可达（出口 IP 查询失败）'
      };
    }

    // ② 已有内核通道 → 直接查该环境专属端口的出口 IP（只读，不改节点）
    let ch = px.channel;
    if (ch && ch.kind === 'core' && ch.port) {
      if (!proxyCore || !proxyCore.running) {
        const coreRes = await ensureCoreRunning().catch(() => ({ ok: false, error: '内置内核未运行' }));
        if (!coreRes.ok) {
          return {
            ok: true, mode: 'core', usable: false, egressIp: null, node: ch.node || '', region: ch.region || '',
            proxy: null, localIp, needFallback: true, failedNode: ch.node || '', candidates: [],
            detail: coreRes.error || '内置内核未运行'
          };
        }
      }
      let ip = await proxyCore.egressIpViaPort(ch.port, o.timeout || 8000);
      let usable = !!ip && ip !== localIp;
      // v2.6（修复需求7）：通道对象存在但节点未写入 / listener 未就绪 / 瞬时失败时，
      // 旧实现直接判定"当前 IP 不可用"且永不恢复。这里自动重建一次该环境通道（仍用用户选定的节点，不静默换节点）。
      if (!usable || !ch.node) {
        const entry = (px.pool && px.pool[0]) || null;
        const hint = regionHintOf(profile);
        const chOpts = {};
        if (hint) chOpts.region = hint;
        if (entry && entry.node) chOpts.node = entry.node;
        const cr = await channels.ensureChannel(profile, chOpts).catch(() => null);
        if (cr && cr.ok) {
          px.channel = {
            kind: 'core', port: cr.port, localPort: cr.port,
            node: cr.node, region: cr.region, egressIp: cr.egressIp,
            updatedAt: new Date().toISOString()
          };
          ch = px.channel;
          ip = cr.egressIp;
          usable = !!ip && ip !== localIp;
          if (cr.region) applyRegionFingerprint(profile, cr.region);
          profiles._save();
        } else if (cr && cr.needFallback && !ch.node) {
          return {
            ok: true, mode: 'core', usable: false, egressIp: null, node: cr.failedNode || '', region: cr.region || hint || '',
            proxy: ch.port ? { host: '127.0.0.1', port: ch.port, scheme: 'http', region: cr.region || '' } : null,
            localIp, needFallback: true, failedNode: cr.failedNode || '', candidates: cr.candidates || [],
            directRejected: !!cr.directRejected, detail: cr.error || '节点不可达'
          };
        }
      }
      if (usable && ch.egressIp !== ip) { ch.egressIp = ip; profiles._save(); }
      return {
        ok: true, mode: 'core', usable, egressIp: ip || null, node: ch.node || '', region: ch.region || '',
        proxy: { host: '127.0.0.1', port: ch.port, scheme: 'http', region: ch.region || '' },
        localIp,
        needFallback: !usable, failedNode: usable ? '' : (ch.node || ''),
        directRejected: !!(ip && localIp && ip === localIp),
        detail: usable ? null : (ip ? '出口 IP 与本机相同，代理未生效' : '节点不可达（出口 IP 查询失败）')
      };
    }

    // ③ 明文代理 → 出口 IP 取证（只读，不自动救援换代理）
    const target = getActiveProxy(profile);
    if (!target || !target.host) return { ok: true, mode: px.mode, usable: null, proxy: null, detail: '尚未分配代理' };
    const r = await egressViaProxy(target, { timeout: o.timeout || 8000 });
    const usable = !!r.ip && r.ip !== localIp;
    return {
      ok: true, mode: target.mode, usable, egressIp: r.ip || null,
      node: target.node || '', region: target.region || '',
      proxy: { host: target.host, port: target.port, scheme: target.scheme, region: target.region },
      localIp,
      needFallback: !usable,
      failedNode: usable ? '' : (target.node || (target.host + ':' + target.port)),
      detail: usable ? null : (r.ip ? '出口 IP 与本机相同，代理未生效' : (r.error || '不可用'))
    };
  }

  ipcMain.handle('profiles:checkProxy', async (e, profileId) => {
    try {
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      return await inspectProfileProxy(profile, { timeout: 8000 });
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // 批量检测所有环境（并发 3，只读检测：不会切换任何环境的节点/代理）
  ipcMain.handle('profiles:checkAllProxies', async () => {
    try {
      const list = profiles.list();
      const results = {};
      const queue = list.slice();
      const worker = async () => {
        while (queue.length) {
          const p = queue.shift();
          try {
            results[p.id] = await checkProxyForUi(p.id);
          } catch (e) {
            results[p.id] = { usable: false, detail: String(e) };
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      return { ok: true, results };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  /** UI 用的单环境代理状态（复用只读检测逻辑） */
  async function checkProxyForUi(profileId) {
    const profile = profiles.get(profileId);
    if (!profile) return { usable: false, detail: '身份不存在' };
    const r = await inspectProfileProxy(profile, { timeout: 6000 });
    return Object.assign({}, r, { host: r.proxy ? r.proxy.host : '', port: r.proxy ? r.proxy.port : 0 });
  }

  // ---- 订阅节点清单（供环境单独选节点）----
  ipcMain.handle('profiles:proxyNodes', async (e, profileId, opts) => {
    try {
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      if (!channels.hasSubscription()) {
        return { ok: false, needSubscription: true, nodes: [], error: '尚未导入订阅节点' };
      }
      const coreRes = await channels.ensureCoreWithChannels();
      if (!coreRes.ok) return { ok: false, nodes: [], error: coreRes.error };
      const usage = channels.nodeUsage();
      const current = (profile.proxy && profile.proxy.channel && profile.proxy.channel.node) || '';
      const names = channels.nodes();

      // 可选实时探活：让"选择节点/换 IP"列表能显示连通性与延迟（内核 delay 接口，2s/个、8 并发）
      const wantProbe = !!(opts && opts.probe);
      const delayMap = new Map();
      if (wantProbe && names.length) {
        try {
          const probed = await proxyCore.probeNodes(names, 2000, 8);
          probed.forEach(x => delayMap.set(x.name, x.delay));
        } catch (err) { /* 探活失败不影响列表展示 */ }
      }

      const nodes = names.map(n => ({
        name: n,
        region: channels.nodeRegion(n),
        usedByOthers: Math.max(0, (usage[n] || 0) - (n === current ? 1 : 0)),
        current: n === current,
        // wantProbe 时：-1 表示本次探测不通；null 表示未探测
        latency: wantProbe ? (delayMap.has(n) ? delayMap.get(n) : -1) : null
      }));
      return { ok: true, nodes, current, probed: wantProbe, coreRunning: proxyCore.running, mixedPort: proxyCore.mixedPort };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  /** 把用户选定/确认的订阅节点写回环境配置（后续启动固定用这个节点） */
  function persistCorePick(profile, node, region) {
    profile.proxy = profile.proxy || {};
    profile.proxy.mode = 'pool';
    profile.proxy.pinned = true;
    const prev = (profile.proxy.pool && profile.proxy.pool[0]) || {};
    const entry = Object.assign({}, prev, {
      name: '订阅-' + node,
      host: '127.0.0.1',
      port: (proxyCore && proxyCore.mixedPort) || prev.port || 0,
      scheme: 'http',
      username: '', password: '',
      source: 'subscription',
      region: region || prev.region || '',
      node,
      rotate: false,
      _testResult: 'ok'
    });
    delete entry._deadAt; delete entry._deadReason;
    profile.proxy.pool = [entry];
    profile.proxy.poolIndex = 0;
  }

  // ---- 为环境指定节点（用户明确操作；失败时返回候选，不自动换）----
  ipcMain.handle('profiles:setNode', async (e, profileId, nodeName) => {
    try {
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      if (!nodeName) return { ok: false, error: '未指定节点' };
      const r = await channels.ensureChannel(profile, { node: nodeName });
      if (!r.ok) {
        return {
          ok: false, error: r.error || '节点不可用',
          needFallback: !!r.needFallback, failedNode: r.failedNode || nodeName,
          candidates: r.candidates || [], directRejected: !!r.directRejected
        };
      }
      persistCorePick(profile, r.node, r.region);
      if (r.region) applyRegionFingerprint(profile, r.region);
      profiles._save();

      // 浏览器已在运行 → 重启使新 IP 确定生效（避免 socket 池复用旧节点连接）
      let verifiedIp = '';
      let restarted = false;
      let fingerprintVerified = null;
      if (launcher.get(profileId)) {
        const rr = await restartChrome(profile);
        verifiedIp = rr.egressIp;
        restarted = rr.restarted;
        fingerprintVerified = rr.fingerprintVerified;
      }
      return {
        ok: true, node: r.node, region: r.region, egressIp: verifiedIp || r.egressIp,
        restarted, fingerprintVerified, browserVerified: !!verifiedIp, profile: profiles._public(profile)
      };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // ---- 降级候选：用户确认降级时列出可选节点/代理（不修改任何环境）----
  ipcMain.handle('profiles:fallbackCandidates', async (e, profileId) => {
    try {
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      const px = profile.proxy || {};
      const ch = px.channel || {};
      const entry = (px.pool && px.pool[0]) || null;
      // 订阅环境（core）→ 用内核探活列出节点
      if (channels.hasSubscription() && (shouldUseCoreChannel(profile) || ch.kind === 'core')) {
        const failed = ch.node || (entry && entry.node) || '';
        const region = ch.region || (entry && entry.region) || '';
        const list = await channels.fallbackCandidates(profile, failed, { region });
        return { ok: true, kind: 'core', failedNode: failed, candidates: list };
      }
      // 明文代理 → 从代理池列出其它候选（做 TCP 探活排序，不含密码）
      const poolData = settingsStore.read('proxypool', { proxies: [] });
      const cur = ch.upstream || (px.fixed && px.fixed.host ? px.fixed : null) || entry || {};
      const pool = (poolData.proxies || []).filter(p =>
        p && p.host && p.port && !isCoreProxy(p) && !(p.host === cur.host && p.port === cur.port)
      );
      const ranked = pool.slice().sort((a, b) => {
        const sa = (a._testResult === 'ok' ? 2 : 0) + (a._egressOk ? 1 : 0) - (a._failCount || 0);
        const sb = (b._testResult === 'ok' ? 2 : 0) + (b._egressOk ? 1 : 0) - (b._failCount || 0);
        return sb - sa;
      }).slice(0, 24);
      const net = require('net');
      const probeTcp = (c) => new Promise((resolve) => {
        const t0 = Date.now();
        const sock = net.connect({ host: c.host, port: Number(c.port) });
        let done = false;
        const fin = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(ok ? Date.now() - t0 : -1); };
        const timer = setTimeout(() => fin(false), 1500);
        sock.on('connect', () => { clearTimeout(timer); fin(true); });
        sock.on('error', () => { clearTimeout(timer); fin(false); });
      });
      const lat = await Promise.all(ranked.map(probeTcp));
      const candidates = ranked.map((c, i) => ({
        host: c.host, port: c.port, scheme: c.scheme || 'http',
        name: c.name || (c.host + ':' + c.port), region: c.region || '',
        source: c.source || 'ai', latency: lat[i]
      })).sort((a, b) => ((a.latency < 0 ? 1 : 0) - (b.latency < 0 ? 1 : 0)) || (a.latency - b.latency)).slice(0, 12);
      return { ok: true, kind: 'plain', failedNode: cur.host ? (cur.name || (cur.host + ':' + cur.port)) : '', candidates };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // ---- 应用用户确认的降级目标（核心节点 或 代理池明文代理）----
  ipcMain.handle('profiles:applyFallback', async (e, profileId, payload) => {
    try {
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      const p = payload || {};
      if (p.kind === 'core') {
        if (!p.node) return { ok: false, error: '未指定节点' };
        const r = await channels.ensureChannel(profile, { node: p.node });
        if (!r.ok) {
          return { ok: false, error: r.error || '节点不可用', needFallback: !!r.needFallback, failedNode: r.failedNode || p.node, candidates: r.candidates || [] };
        }
        persistCorePick(profile, r.node, r.region);
        if (r.region) applyRegionFingerprint(profile, r.region);
        profiles._save();
        let verifiedIp = '';
        let restarted = false;
        if (launcher.get(profileId)) {
          const rr = await restartChrome(profile);
          verifiedIp = rr.egressIp; restarted = rr.restarted;
        }
        return { ok: true, kind: 'core', node: r.node, region: r.region, egressIp: verifiedIp || r.egressIp, restarted, profile: profiles._public(profile) };
      }
      // 明文代理：按 host:port 回查代理池（不信任 UI 传来的凭据）
      const host = String(p.host || '').trim();
      const port = parseInt(p.port, 10) || 0;
      if (!host || !port) return { ok: false, error: '未指定代理' };
      const poolData = settingsStore.read('proxypool', { proxies: [] });
      const cand = (poolData.proxies || []).find(x => x && x.host === host && x.port === port && !isCoreProxy(x));
      if (!cand) return { ok: false, error: '代理池中找不到该代理，可能已被同步移除' };
      profile.proxy = profile.proxy || {};
      profile.proxy.mode = 'pool';
      profile.proxy.pinned = true;
      profile.proxy.fixed = { scheme: 'http', host: '', port: 0, username: '', password: '' };
      const entry = Object.assign({}, cand);
      delete entry._deadAt; delete entry._deadReason;
      profile.proxy.pool = [entry];
      profile.proxy.poolIndex = 0;
      profile.proxy.channel = null;
      profiles._save();
      const prep = await prepareProxy(profile);
      if (!prep.ok) return { ok: false, error: prep.error, needFallback: !!prep.needFallback, candidates: prep.candidates || [], profile: profiles._public(profile) };
      let verifiedIp = '';
      let restarted = false;
      if (launcher.get(profileId)) {
        const rr = await restartChrome(profile);
        verifiedIp = rr.egressIp; restarted = rr.restarted;
      }
      return { ok: true, kind: 'plain', node: prep.node, region: prep.region || '', egressIp: verifiedIp || prep.egressIp, restarted, profile: profiles._public(profile) };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // ---- 手动代理：保存并真正应用到环境（v2.4 修复"填了代理却不生效"）----
  // 之前只写 settings.manualProxy，没有任何环境使用它 → 用户以为配了代理，实际直连。
  ipcMain.handle('profiles:applyManualProxy', async (e, profileId, input) => {
    try {
      const p = input || {};
      const norm = normalizeManualProxyInput(p);
      if (!norm.ok) return { ok: false, error: norm.error };
      const candidate = Object.assign({}, norm.value, { name: norm.value.name || '手动代理' });
      const { host, port, scheme } = candidate;

      // ① 必须用"出口 IP 取证"验证：能连上不算，出口 IP 变了才算代理生效
      const localIp = await getLocalPublicIp();
      const r = await egressViaProxy(candidate, { timeout: 10000 });
      if (!r.ip) {
        return { ok: false, error: '该代理无法转发 HTTPS 请求（' + (r.error || '不可达') + '）。请确认代理协议、端口和账号密码是否正确。' };
      }
      if (localIp && r.ip === localIp) {
        return { ok: false, error: '代理出口 IP 与本机真实 IP 相同（' + r.ip + '），说明流量没走代理（透明代理/无效代理），已拒绝，以免泄漏真实 IP。' };
      }

      // ② 需要认证、或协议需要本地转换/远程 DNS/自签容错（https/socks5h/socks4/socks4a）→ 起本地中继
      const needManualRelay = !!candidate.username || scheme === 'https' || scheme === 'socks5h' || scheme === 'socks4' || scheme === 'socks4a';
      let localPort = 0;
      let kind = 'upstream';
      if (needManualRelay) {
        try {
          const rr = await relay.ensure('manual-' + (profileId || 'all'), candidate, 0);
          localPort = rr.port;
          kind = 'relay';
        } catch (e2) {
          logger.warn('手动代理中继启动失败，改为直连上游（可能认证或协议失败）', { err: String(e2) });
        }
      }

      const targets = profileId ? [profiles.get(profileId)].filter(Boolean) : profiles.list().filter(x => !x.ephemeral);
      if (!targets.length) return { ok: false, error: '没有可应用的环境' };

      const updated = [];
      for (const prof of targets) {
        prof.proxy = prof.proxy || {};
        prof.proxy.mode = 'pool';
        prof.proxy.pinned = true;
        prof.proxy.fixed = { host, port, scheme, username: candidate.username, password: candidate.password };
        prof.proxy.pool = [{ ...candidate, egressIp: r.ip }];
        prof.proxy.poolIndex = 0;
        prof.proxy.channel = {
          kind, localPort, port, host, scheme,
          upstream: { scheme, host, port, username: candidate.username, password: candidate.password },
          node: '手动代理 ' + scheme + '://' + host + ':' + port,
          region: candidate.region || '', egressIp: r.ip,
          updatedAt: new Date().toISOString()
        };
        updated.push(prof.id);
      }
      profiles._save();

      // ③ 已在运行的环境 → 重启使新代理真正生效
      const restarted = [];
      for (const prof of targets) {
        if (launcher.get(prof.id)) {
          const rr = await restartChrome(prof);
          restarted.push({ id: prof.id, egressIp: rr.egressIp });
          if (!rr.egressIp) {
            return {
              ok: false, restarted: true,
              error: '代理已保存，但重启浏览器后取不到出口 IP，该代理可能无法转发 HTTPS。请更换代理。'
            };
          }
        }
      }

      return {
        ok: true, egressIp: r.ip, localIp, kind, localPort,
        applied: updated.length, restarted, targets: updated,
        profiles: profiles.list().map(x => profiles._public(x))
      };
    } catch (err) {
      logger.error('应用手动代理失败', { error: String(err) });
      return { ok: false, error: String(err.message || err) };
    }
  });

  // ---- 换 IP（核心场景）----
  // 订阅模式：切到本环境的下一个节点，**不重启浏览器**，出口 IP 立即变化；
  // 明文代理模式：重新取证选一个可用代理，需重启浏览器生效。
  ipcMain.handle('profiles:switchProxy', async (e, profileId, opts) => {
    try {
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      const o = opts || {};

      // ① 订阅节点路径
      if (channels.hasSubscription() && (o.preferCore !== false) && (shouldUseCoreChannel(profile) || o.preferCore === true)) {
        const res = o.node
          ? await channels.ensureChannel(profile, { node: o.node })
          : await channels.switchNode(profile);
        if (res.ok) {
          // 不改写 mode/pinned：用户选的就是"订阅节点环境"，改写会把 isCoreProxy 判断弄坏
          if (!profile.proxy.mode || profile.proxy.mode === 'none') profile.proxy.mode = 'pool';
          // 如果环境原本锁定的是具体节点，换 IP 后同步更新锁定节点（否则下次启动又回到旧节点）
          const e0 = profile.proxy.pool && profile.proxy.pool[0];
          if (e0 && (e0.node || profile.proxy.pinned)) {
            e0.node = res.node; e0.region = res.region || e0.region || '';
            e0.name = '订阅-' + res.node;
            e0.host = '127.0.0.1';
            e0.port = (proxyCore && proxyCore.mixedPort) || e0.port;
            e0.scheme = 'http'; e0.source = 'subscription'; e0.username = ''; e0.password = '';
            delete e0._deadAt; delete e0._deadReason;
          }
          if (res.region) applyRegionFingerprint(profile, res.region);
          profiles._save();
          let browserIp = '';
          let restarted = false;
          let fingerprintVerified = null;
          if (launcher.get(profileId)) {
            const rr = await restartChrome(profile);
            browserIp = rr.egressIp;
            restarted = rr.restarted;
            fingerprintVerified = rr.fingerprintVerified;
            if (browserIp && await getLocalPublicIp() === browserIp) {
              return { ok: false, error: '换节点后浏览器出口 IP 仍是本机 IP，代理未生效（该节点可能是透明代理），请再换一个节点' };
            }
          }
          return {
            ok: true, mode: 'core', node: res.node, region: res.region,
            egressIp: browserIp || res.egressIp, browserVerified: !!browserIp,
            restarted, fingerprintVerified,
            proxy: { host: '127.0.0.1', port: profile.proxy.channel.port, scheme: 'http', region: res.region, node: res.node },
            profile: profiles._public(profile)
          };
        }
        // v2.4.4：这个环境本来就是"订阅节点环境"，换节点失败时绝不静默降级到免费代理。
        // 降级的后果是：出口 IP 变成某个免费代理、地区消失、Google 打不开，
        // 而用户完全不知道发生了什么（用户实测就是这个现象）。
        return {
          ok: false,
          error: (res.error || '换节点失败') + '（为避免真实 IP 泄漏，未自动降级为免费代理。请再点一次「换 IP」，或在环境详情里手动选一个节点。）',
          triedNode: res.node || '',
          // v2.4.5：UI 靠这个字段弹「去导入订阅」。旧版这里没返回 → 引导永远不触发，
          // 用户只看到一句红字，不知道下一步该干什么。
          needSubscription: !!res.needSubscription || !channels.hasSubscription()
        };
      }

      // ② 明文代理路径（v2.6：randomPlain 时排除当前代理，真正随机换一个可用代理并写回环境）
      const regionFilter = o.region || 'all';
      const curCh0 = profile.proxy && profile.proxy.channel;
      const curPx0 = curCh0 && curCh0.upstream ? (curCh0.upstream.host + ':' + curCh0.upstream.port)
        : ((profile.proxy.pool && profile.proxy.pool[0] && !isCoreProxy(profile.proxy.pool[0])) ? (profile.proxy.pool[0].host + ':' + profile.proxy.pool[0].port) : '');
      const res2 = await preparePlainProxy(profile, 'ai', o.randomPlain ? { excludeHostPort: curPx0 } : {});
      if (!res2.ok) {
        return { ok: false, error: res2.error, needSubscription: !channels.hasSubscription() };
      }
      if (res2.cand) {
        profile.proxy.mode = 'pool';
        profile.proxy.pinned = true;
        profile.proxy.fixed = { scheme: 'http', host: '', port: 0, username: '', password: '' };
        profile.proxy.pool = [Object.assign({}, res2.cand, { egressIp: res2.egressIp, _testResult: 'ok' })];
        profile.proxy.poolIndex = 0;
      }
      profiles._save();

      let restarted = false;
      let browserIp = '';
      const inst = launcher.get(profileId);
      if (inst) {
        try { cdp.disconnect(profileId); } catch (e2) {}
        try { launcher.close(profileId); } catch (e2) {}
        await new Promise(r => setTimeout(r, 800));
        const launch = await launcher.launch(profile, browserLaunchOpts(profile));
        await cdp.connect(launch.port, profile);
        browserIp = await cdp.getEgressIp(launch.port, 18000).catch(() => '');
        await cdp.ensurePanelPage(launch.port, getFpPanelUrl(profile)).catch(() => {});
        restarted = true;
        if (!browserIp || browserIp === await getLocalPublicIp()) {
          return { ok: false, error: '换代理后浏览器仍无法通过代理访问外网（出口 IP 校验失败），已保持运行但请更换代理', restarted: true, profile: profiles._public(profile) };
        }
      }
      return {
        ok: true, mode: 'plain', node: res2.node, region: res2.region,
        egressIp: browserIp || res2.egressIp, browserVerified: !!browserIp, restarted,
        proxy: { host: res2.node, port: res2.port, scheme: 'http', region: res2.region },
        profile: profiles._public(profile),
        warn: regionFilter === 'overseas' ? '免费代理多为国内 IP，无法访问 Google/ChatGPT；建议导入订阅节点' : undefined
      };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  /** 统一窗口并入失败时的回退：把隐藏启动的独立窗口正常显示出来（不卡在隐藏状态） */
  async function revealStandaloneWindow(hwnd) {
    try {
      if (!hwnd) return;
      const tmpHost = new WindowHost('0', { logger, dataDir: getDataDir() });
      await tmpHost.start();
      await tmpHost.showTop(hwnd).catch(() => {});
      tmpHost.close();
    } catch (e) { logger.warn('回退显示独立窗口失败', { err: String(e) }); }
  }

  // 启动 Chrome（v2.4：一环境一独立代理通道 + 出口 IP 取证 + 不允许静默降级直连）
  ipcMain.handle('chrome:launch', async (e, profileId, opts) => {
    try {
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      const existing = launcher.get(profileId);
      if (existing) {
        // 已在运行：只把已有原生 Chrome 窗口聚焦到前台，不打断用户当前浏览
        if (manager && manager.has(profileId)) {
          try { await manager.switchTo(profileId); } catch (e) {}
        } else {
          try { launcher.focusWindow(profileId); } catch (e) {}
          try { cdp.bringToFront(existing.port).catch(() => {}); } catch (e) {}
        }
        return { ok: true, alreadyRunning: true, port: existing.port, activeProxy: getActiveProxy(profile), unified: !!(manager && manager.has(profileId)) };
      }

      // 本机 IP 查询与代理准备并行（共享缓存 + 并发去重）
      const localIpPromise = getLocalPublicIp().catch(() => '');

      // ---------- 1. 准备代理通道 ----------
      const prepared = await prepareProxy(profile);
      if (!prepared.ok) {
        return {
          ok: false, error: prepared.error, needSubscription: !!prepared.needSubscription,
          hint: prepared.hint || '', needFallback: !!prepared.needFallback,
          failedNode: prepared.failedNode || '', candidates: prepared.candidates || [],
          directRejected: !!prepared.directRejected
        };
      }
      profiles._save();

      // 安全护栏（v2.5.0）：只要用了代理，就必须真的带上了 --proxy-server，
      // 否则宁可直接报错，也不允许浏览器以"直连"方式启动（那等于暴露真实 IP）。
      const proxyArg = buildProxyArg(profile);
      if (prepared.expectProxy && !proxyArg) {
        return { ok: false, error: '代理配置缺失：无法生成浏览器代理参数，已拒绝以直连方式启动（避免真实 IP 泄漏）。请重新选择代理或节点。' };
      }

      // ---------- 2. 启动原生 Chrome（先 about:blank → CDP autoAttach 注入就绪 → 再导航到检测页）----------
      const targetPanelUrl = (opts && opts.url) ? opts.url : getFpPanelUrl(profile);
      const unifiedRequested = !!(opts && opts.unified);
      const launchOpts = Object.assign({}, opts || {}, { initialBlank: true });
      // 统一管理窗口：先准备好隐藏的管理器窗口，并在 Chrome 首次显示前由隐藏启动器预嵌入为子窗口，
      // 避免出现独立窗口/任务栏按钮闪现；取证完成后管理器只需接管布局与显示
      if (unifiedRequested) {
        launchOpts.keepHidden = true;
        try {
          if (manager) {
            const prep = await manager.prepareHiddenEmbed();
            if (prep && prep.parentHwnd) {
              launchOpts.embedParent = prep.parentHwnd;
              launchOpts.embedRect = prep.rect;
            }
          }
        } catch (prepErr) {
          logger.warn('统一窗口预嵌入准备失败，使用保持隐藏启动', { profileId, err: String(prepErr && prepErr.message || prepErr) });
        }
      }

      const tLaunch = Date.now();
      const result = await launcher.launch(profile, launchOpts);
      const tCdp = Date.now();
      await cdp.connect(result.port, profile);
      await cdp.ensurePanelPage(result.port, targetPanelUrl).catch(() => {});
      const tConn = Date.now();
      profile.lastUsedAt = new Date().toISOString();
      profiles._save();
      logger.info('浏览器已启动（隔离数据目录 + 代理参数）', { profileId, port: result.port, proxyArg: proxyArg || '(直连)', launchMs: tCdp - tLaunch, connectMs: tConn - tCdp });

      // ---------- 3. 联网 + 出口 IP + 指纹 + 外网可达性（v2.5.0：并行 + 页面内 fetch，不再整页来回跳转）----------
      // 只要用户配了代理，就必须证明"浏览器出口 IP ≠ 本机真实 IP"，否则一律失败并关闭浏览器。
      await sleep(30);
      const oldExpect = (profile.proxy && profile.proxy.channel && profile.proxy.channel.egressIp) || '';
      const [fastIp, verifyResult, fastExternal] = await Promise.all([
        cdp.getEgressIpFast(result.port, 4500).catch(() => ''),
        cdp.verifyFingerprint(result.port, profile, { skipWait: true }).catch(() => null),
        cdp.checkExternalFast(result.port, 'https://www.google.com/generate_204', 3000).catch(() => null)
      ]);
      let browserIp = fastIp || '';
      let netCheck = null;
      let navigatedAway = false;
      if (!browserIp) {
        // 兜底：页面内 fetch 失败（CORS/受限网络）→ 回退旧的整页导航取证
        browserIp = await cdp.getEgressIp(result.port, 6000).catch(() => '');
        navigatedAway = true;
        netCheck = browserIp
          ? { ok: true, detail: '出口 IP ' + browserIp }
          : await cdp.checkNetwork(result.port, 6000, 'https://' + NET_TEST_HOST + '/').catch(() => ({ ok: false, detail: '检测异常' }));
      } else {
        netCheck = { ok: true, detail: '出口 IP ' + browserIp };
      }
      logger.info('启动取证结果', { profileId, fastIp: !!fastIp, verify: verifyResult ? verifyResult.matched : null, external: fastExternal ? fastExternal.ok : null });

      const localIp = await localIpPromise;
      let proxyWarning = prepared.warning || null;

      if (prepared.expectProxy) {
        if (!browserIp) {
          try { cdp.disconnect(profileId); } catch (e2) {}
          try { launcher.close(profileId); } catch (e2) {}
          const hint = prepared.kind === 'core'
            ? '节点「' + (prepared.node || '') + '」当前无法访问网络。请选择其他节点，或重新导入订阅。'
            : '代理「' + (prepared.node || '') + '」无法转发 HTTPS 请求。请更换代理或导入订阅节点。';
          return { ok: false, error: '代理未生效：浏览器无法访问外网（' + (netCheck.detail || '未知原因') + '）。' + hint };
        }
        if (localIp && browserIp === localIp) {
          try { cdp.disconnect(profileId); } catch (e2) {}
          try { launcher.close(profileId); } catch (e2) {}
          return {
            ok: false,
            error: '代理未生效：浏览器出口 IP（' + browserIp + '）与本机真实 IP 相同，等于没有走代理（真实 IP 已泄漏）。' +
              '请检查代理是否失效/是否透明代理，或改用订阅节点。'
          };
        }
        // v2.4.6：期望出口 IP 兜底校验（不一致时用快速方式复测，不再整页导航）
        if (prepared.egressIp && browserIp !== prepared.egressIp) {
          const again = await cdp.getEgressIpFast(result.port, 5000).catch(() => '');
          if (!again || again !== prepared.egressIp) {
            const nodeName = (profile.proxy && profile.proxy.channel && profile.proxy.channel.node) || prepared.node || '';
            proxyWarning = (proxyWarning ? proxyWarning + '；' : '') +
              '出口 IP（' + browserIp + '）与节点「' + nodeName + '」记录的出口（' + prepared.egressIp + '）不一致，' +
              (localIp ? '节点可能刚被切换过，建议重新启动该环境确认。' : '且未取到本机真实 IP 无法做二次比对，请打开检测页核对出口 IP。');
          }
        }
        if (!localIp) {
          proxyWarning = (proxyWarning ? proxyWarning + '；' : '') +
            '本次未能获取本机真实 IP，无法自动判断"出口是否等于本机"，请以检测页显示的出口 IP 为准。';
        }
      } else if (!browserIp) {
        proxyWarning = '当前为直连模式，无法访问外网或被网络限制（' + (netCheck.detail || '') + '）';
      }

      // 把"浏览器真实出口 IP"写回通道（面板据此显示 ✓ 代理已生效）
      if (profile.proxy && profile.proxy.channel) {
        profile.proxy.channel.egressIp = browserIp || profile.proxy.channel.egressIp;
        profile.proxy.channel.verifiedAt = new Date().toISOString();
        profiles._save();
      }

      // ---------- 4. 外网（翻墙）可达性：单次快速探测（最多 3s），不阻塞启动 ----------
      let externalCheck = fastExternal || { ok: false, detail: '检测超时' };
      if (browserIp && !externalCheck.ok && prepared.expectProxy) {
        proxyWarning = (proxyWarning ? proxyWarning + '；' : '') +
          (prepared.kind === 'core'
            ? '当前节点可能无法访问 Google/ChatGPT（或网络较慢），可在检测页查看各站点实测结果，必要时点「换 IP」切换节点'
            : '⚠️ 当前代理可能只能访问普通网站、无法访问 Google/ChatGPT（免费代理普遍如此），请导入订阅节点');
      }

      // ---------- 5. 检测页：若走过兜底整页导航或出口 IP 变化 → 确保回到目标检测页 ----------
      if (navigatedAway || (prepared.expectProxy && browserIp && browserIp !== oldExpect)) {
        await cdp.ensurePanelPage(result.port, targetPanelUrl).catch(() => {});
      }

      // ---------- 6. 统一管理窗口：把本环境（以及已在运行的独立窗口）并入管理器 ----------
      let unifiedAttached = false;
      if (unifiedRequested) {
        try {
          await manager.addEnv(profileId, result.hwnd || 0);
          unifiedAttached = true;
        } catch (attachErr) {
          logger.warn('并入统一管理窗口失败，回退为独立窗口显示', { profileId, err: String(attachErr && attachErr.message || attachErr) });
          try {
            let hwnd = result.hwnd || 0;
            if (!hwnd) {
              const inst = launcher.get(profileId);
              hwnd = inst && inst.hwnd ? inst.hwnd : 0;
            }
            if (hwnd) {
              try { await manager.releaseWindow(hwnd); } catch (relErr) { logger.warn('释放预嵌入窗口失败', { err: String(relErr) }); }
              const inst2 = launcher.get(profileId);
              if (inst2) { inst2.embedded = false; }
            }
          } catch (fallbackErr) { logger.warn('回退显示独立窗口失败', { err: String(fallbackErr) }); }
        }
      }

      logger.info('环境启动完成', {
        profileId, port: result.port, kind: prepared.kind, node: prepared.node,
        egressIp: browserIp, localIp, fingerprint: verifyResult ? verifyResult.matched : null,
        external: externalCheck ? externalCheck.ok : null,
        unified: unifiedAttached
      });

      return {
        ok: true,
        port: result.port,
        fingerprintVerified: verifyResult ? verifyResult.matched : false,
        verifyDetails: verifyResult,
        proxyWarning,
        activeProxy: getActiveProxy(profile),
        egressIp: browserIp,
        localIp,
        netCheck,
        externalCheck,
        unified: unifiedAttached,
        manager: manager ? manager.statePayload() : null,
        profile: profiles._public(profile)
      };
    } catch (err) {
      logger.error('启动 Chrome 失败', { err: String(err), profileId });
      try { cdp.disconnect(profileId); } catch (e2) {}
      try { launcher.close(profileId); } catch (e2) {}
      return { ok: false, error: String(err) };
    }
  });

  // 关闭 Chrome
  ipcMain.handle('chrome:close', (e, profileId) => {
    cdp.disconnect(profileId);
    launcher.close(profileId);
    if (manager && manager.has(profileId)) {
      try { manager.handleChromeExit(profileId).catch(() => {}); } catch (e2) {}
    }
    return { ok: true };
  });

  // 多环境统一管理窗口（v3.2）
  ipcMain.handle('manager:state', () => (manager ? manager.statePayload() : { open: false, envs: [], activeId: null, count: 0 }));
  ipcMain.handle('manager:switch', async (e, profileId) => {
    try {
      if (!manager) return { ok: false, error: '管理窗口未初始化' };
      return await manager.switchTo(profileId);
    } catch (err) { return { ok: false, error: String(err) }; }
  });
  ipcMain.handle('manager:closeEnv', async (e, profileId) => {
    try {
      if (!manager) return { ok: false, error: '管理窗口未初始化' };
      return await manager.closeEnvById(profileId);
    } catch (err) { return { ok: false, error: String(err) }; }
  });
  ipcMain.handle('manager:setSidebar', async (e, collapsed) => {
    try {
      if (!manager) return { ok: false, error: '管理窗口未初始化' };
      return await manager.setCollapsed(!!collapsed);
    } catch (err) { return { ok: false, error: String(err) }; }
  });

  // 查询运行状态
  ipcMain.handle('chrome:status', (e, profileId) => {
    if (profileId) {
      const inst = launcher.get(profileId);
      return { running: !!inst, port: inst ? inst.port : null, pid: inst ? inst.pid : null };
    }
    // 返回所有运行中的 ID
    return { running: launcher.list().map(i => i.profileId) };
  });

  // 指纹检测中心 — 主动检测运行中实例的指纹注入效果（v2.2.5）
  ipcMain.handle('chrome:fpcheck', async (e, profileId) => {
    try {
      const inst = launcher.get(profileId);
      if (!inst) return { ok: false, error: '该环境未启动，请先启动 Chrome' };
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      const verify = await cdp.verifyFingerprint(inst.port, profile).catch(err => ({ matched: false, error: String(err) }));
      return { ok: true, profileId, name: profile.name, ...verify };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // v3.0 指纹体检：30+ 项真实可见特征逐项比对，输出评分与明细
  ipcMain.handle('chrome:fpAudit', async (e, profileId) => {
    try {
      const inst = launcher.get(profileId);
      if (!inst) return { ok: false, error: '该环境未启动，请先启动 Chrome' };
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      const audit = await cdp.auditFingerprint(inst.port, profile).catch(err => ({ ok: false, error: String(err) }));
      return Object.assign({ profileId, name: profile.name }, audit);
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // Cookie 管理（运行中的环境）：导出 / 导入 / 清除
  ipcMain.handle('chrome:cookiesExport', async (e, profileId) => {
    try {
      const inst = launcher.get(profileId);
      if (!inst) return { ok: false, error: '该环境未启动，请先启动 Chrome 后再导出 Cookie' };
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      const cookies = await cdp.getAllCookies(inst.port);
      if (!cookies.length) return { ok: true, count: 0, message: '当前环境没有 Cookie 可导出' };
      const text = cookieUtils.buildCookieFile(cookies);
      const safeName = String(profile.name || 'env').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const r = await dialog.showSaveDialog(mainWindow, {
        title: '导出 Cookie',
        defaultPath: path.join(app.getPath('documents'), safeName + '-cookies-' + stamp + '.json'),
        filters: [{ name: 'Cookie JSON (*.json)', extensions: ['json'] }]
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      fs.writeFileSync(r.filePath, text, 'utf8');
      logger.info('[Cookie 导出] 已导出', { profileId, count: cookies.length });
      return { ok: true, count: cookies.length, path: r.filePath };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('chrome:cookiesImport', async (e, profileId) => {
    try {
      const inst = launcher.get(profileId);
      if (!inst) return { ok: false, error: '该环境未启动，请先启动 Chrome 后再导入 Cookie' };
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      const r = await dialog.showOpenDialog(mainWindow, {
        title: '导入 Cookie',
        properties: ['openFile'],
        filters: [{ name: 'Cookie JSON (*.json)', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }]
      });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
      const st = fs.statSync(r.filePaths[0]);
      if (!st.isFile()) return { ok: false, error: '所选路径不是文件' };
      if (st.size > cookieUtils.LIMITS.maxFileBytes) return { ok: false, error: 'Cookie 文件过大（上限 10MB）' };
      const text = fs.readFileSync(r.filePaths[0], 'utf8');
      const parsed = cookieUtils.parseCookieFile(text);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      if (!parsed.cookies.length) return { ok: false, error: '没有可导入的有效 Cookie' + (parsed.errors[0] ? '（' + parsed.errors[0] + '）' : '') };
      let okCount = 0;
      const failErrors = parsed.errors.slice();
      for (const c of parsed.cookies) {
        try {
          const ok = await cdp.setCookie(inst.port, c);
          if (ok) okCount++; else if (failErrors.length < cookieUtils.LIMITS.maxErrors) failErrors.push('写入失败：' + c.name + ' @ ' + (c.domain || c.url || ''));
        } catch (err2) {
          if (failErrors.length < cookieUtils.LIMITS.maxErrors) failErrors.push('写入异常：' + c.name);
        }
      }
      logger.info('[Cookie 导入] 完成', { profileId, total: parsed.total, imported: okCount, failed: parsed.total - okCount });
      return {
        ok: okCount > 0, total: parsed.total, imported: okCount, failed: parsed.total - okCount,
        skipped: parsed.skipped, errors: failErrors.slice(0, cookieUtils.LIMITS.maxErrors),
        error: okCount > 0 ? undefined : 'Cookie 写入失败'
      };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('chrome:cookiesClear', async (e, profileId) => {
    try {
      const inst = launcher.get(profileId);
      if (!inst) return { ok: false, error: '该环境未启动，请先启动 Chrome 后再清除 Cookie' };
      if (!profiles.get(profileId)) return { ok: false, error: '身份不存在' };
      await cdp.clearCookies(inst.port);
      logger.info('[Cookie 清除] 已清除当前环境全部 Cookie', { profileId });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // 无痕模式 — 真实 Chrome --incognito
  ipcMain.handle('chrome:incognito', async (e, profileId) => {
    try {
      const baseProfile = profileId ? profiles.get(profileId) : profiles.getDefault();
      if (!baseProfile) return { ok: false, error: '无可用身份' };
      const tempProfile = profiles.create({
        name: '无痕 ' + new Date().toLocaleTimeString(),
        ephemeral: true,
        options: baseProfile.options,
        proxy: JSON.parse(JSON.stringify(baseProfile.proxy || { mode: 'none' }))
      });
      // v2.4：无痕环境必须独立分配代理通道（否则会复用源环境的端口 → 两台浏览器同一个 IP）
      if (tempProfile.proxy) tempProfile.proxy.channel = null;
      const prepared = await prepareProxy(tempProfile);
      if (!prepared.ok) {
        try { profiles.remove(tempProfile.id); } catch (e2) {}
        return { ok: false, error: prepared.error, needSubscription: !!prepared.needSubscription };
      }
      profiles._save();
      const wantUnified = !!(manager && manager.isOpen());
      const incogOpts = { incognito: true, ephemeral: true, initialBlank: true };
      // 无痕临时环境保持隐藏启动（离屏创建），代理取证完成后再并入管理器；
      // 不提前预嵌入，避免 --incognito 在极早期被改父窗口后额外产生窗口
      if (wantUnified) incogOpts.keepHidden = true;
      const result = await launcher.launch(tempProfile, incogOpts);
      await cdp.connect(result.port, tempProfile);
      await cdp.ensurePanelPage(result.port, getFpPanelUrl(tempProfile)).catch(() => {});
      const browserIp = await cdp.getEgressIp(result.port, 15000).catch(() => '');
      await cdp.ensurePanelPage(result.port, getFpPanelUrl(tempProfile)).catch(() => {});
      if (prepared.expectProxy) {
        const localIp = await getLocalPublicIp();
        if (!browserIp || (localIp && browserIp === localIp)) {
          try { cdp.disconnect(tempProfile.id); } catch (e2) {}
          try { launcher.close(tempProfile.id); } catch (e2) {}
          try { profiles.remove(tempProfile.id); } catch (e2) {}
          return {
            ok: false,
            error: '无痕环境代理未生效（' + (browserIp ? '出口 IP 仍是本机 IP ' + browserIp : '浏览器无法访问外网') + '），已关闭以避免真实 IP 泄漏'
          };
        }
      }
      let unifiedAttached = false;
      if (wantUnified) {
        try {
          await manager.addEnv(tempProfile.id, result.hwnd || 0);
          unifiedAttached = true;
        } catch (attachErr) {
          logger.warn('无痕环境并入统一管理窗口失败，回退独立显示', { profileId: tempProfile.id, err: String(attachErr && attachErr.message || attachErr) });
          const instTmp = launcher.get(tempProfile.id);
          const th = result.hwnd || (instTmp && instTmp.hwnd) || 0;
          try { await manager.releaseWindow(th); } catch (relErr) { await revealStandaloneWindow(th); }
        }
      }
      const inst = launcher.get(tempProfile.id);
      if (inst && inst.process) {
        inst.process.on('exit', () => {
          try { profiles.remove(tempProfile.id); } catch (e) {}
          try { if (relay) relay.close(tempProfile.id); } catch (e2) {}
        });
      }
      return { ok: true, port: result.port, profileId: tempProfile.id, egressIp: browserIp, unified: unifiedAttached };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // 热切换环境（不重启 Chrome，CDP 重新注入）
  ipcMain.handle('chrome:switchEnv', async (e, profileId) => {
    try {
      const profile = profiles.get(profileId);
      if (!profile) return { ok: false, error: '身份不存在' };
      // 先确认代理通道可用（失败直接返回候选，不浪费指纹/浏览器启动；也不自动切换节点）
      let prep = null;
      if (profile.proxy && profile.proxy.mode !== 'none') {
        prep = await prepareProxy(profile);
        if (!prep.ok) {
          return {
            ok: false, error: prep.error, needSubscription: !!prep.needSubscription,
            needFallback: !!prep.needFallback, failedNode: prep.failedNode || '',
            candidates: prep.candidates || [], directRejected: !!prep.directRejected
          };
        }
        profiles._save();
      }

      // 重新生成指纹（换机器码/Canvas/WebGL 等，保证与所有其他环境不重复）
      const existing = new Set(profiles.data.profiles.filter(p => p.id !== profileId).map(p => p.machineId));
      let p;
      let attempts = 0;
      do { p = profiles.regenerate(profileId); attempts++; } while (existing.has(p.machineId) && attempts < 10);

      // 代理地区决定时区（保持 IP 与时间一致）
      const ch = profile.proxy && profile.proxy.channel;
      if (ch && ch.region) {
        applyRegionFingerprint(profile, ch.region);
        profiles._save();
      }

      const inst = launcher.get(profileId);
      if (inst) {
        // 热切换：不关 Chrome，重新连接 CDP 注入新指纹（forceReload 强制重载使新指纹覆盖旧 window 标记）
        cdp.disconnect(profileId);
        await sleep(60);
        await cdp.connect(inst.port, profile, { forceReload: true });
        await cdp.ensurePanelPage(inst.port, getFpPanelUrl(profile)).catch(() => {});
        const verify = await cdp.verifyFingerprint(inst.port, profile, { skipWait: true }).catch(() => null);
        return {
          ok: true, profile: profiles._public(profile), hotSwap: true,
          fingerprintVerified: verify ? verify.matched : false, verifyDetails: verify,
          activeProxy: getActiveProxy(profile),
          egressIp: ch ? ch.egressIp : ''
        };
      }

      // Chrome 未运行 → 直接启动（代理通道已就绪；并行取证/校验，不来回导航）
      const wantUnified = !!(manager && manager.isOpen());
      const launchOpts = browserLaunchOpts(profile, wantUnified ? { keepHidden: true } : undefined);
      const result = await launcher.launch(profile, launchOpts);
      await cdp.connect(result.port, profile);
      await cdp.ensurePanelPage(result.port, getFpPanelUrl(profile)).catch(() => {});
      await sleep(30);
      const [verify, ipFast] = await Promise.all([
        cdp.verifyFingerprint(result.port, profile, { skipWait: true }).catch(() => null),
        cdp.getEgressIpFast(result.port, 6000).catch(() => '')
      ]);
      const ip = ipFast || await cdp.getEgressIp(result.port, 6000).catch(() => '');
      if (profile.proxy && profile.proxy.channel && ip) {
        profile.proxy.channel.egressIp = ip;
        profiles._save();
      }
      if (!ipFast) await cdp.ensurePanelPage(result.port, getFpPanelUrl(profile)).catch(() => {});
      let unifiedAttached = false;
      if (wantUnified) {
        try { await manager.addEnv(profileId, result.hwnd || 0); unifiedAttached = true; } catch (e) {}
      }
      return {
        ok: true, profile: profiles._public(profile), hotSwap: false,
        fingerprintVerified: verify ? verify.matched : false, verifyDetails: verify,
        activeProxy: getActiveProxy(profile), egressIp: ip, unified: unifiedAttached
      };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // ---- 版本号与自动更新（v2.5.0）----
  function sendUpdateProgress(data) {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:updateProgress', data);
    } catch (e) {}
  }

  ipcMain.handle('app:version', () => ({
    version: process.env.MIRAGE_APP_VERSION || app.getVersion(),
    isPackaged: app.isPackaged,
    portable: !!process.env.PORTABLE_EXECUTABLE_FILE,
    repo: UPDATE_REPO,
    electron: process.versions.electron || ''
  }));

  ipcMain.handle('app:checkUpdate', async () => {
    try {
      const currentVersion = process.env.MIRAGE_APP_VERSION || app.getVersion();
      const opts = { currentVersion, repo: UPDATE_REPO, timeoutMs: 8000 };
      if (process.env.MIRAGE_UPDATE_API_BASE) opts.apiBase = process.env.MIRAGE_UPDATE_API_BASE;
      if (process.env.MIRAGE_UPDATE_RAW_BASE) opts.rawBase = process.env.MIRAGE_UPDATE_RAW_BASE;
      if (process.env.MIRAGE_UPDATE_MIRROR_BASE !== undefined) opts.mirrorBase = process.env.MIRAGE_UPDATE_MIRROR_BASE;
      const info = await updater.checkForUpdate(opts);
      updateState.info = info;
      if (!info.hasUpdate) updateState.prepared = null;
      logger.info('[更新检查]', {
        currentVersion, latestVersion: info.latestVersion, hasUpdate: info.hasUpdate, source: info.source,
        error: info.ok ? undefined : info.error
      });
      return Object.assign({}, info, { currentVersion, repo: UPDATE_REPO });
    } catch (e) {
      return { ok: false, error: String(e && e.message || e), hasUpdate: false };
    }
  });

  ipcMain.handle('app:downloadUpdate', async () => {
    try {
      const info = updateState.info;
      if (!info || !info.hasUpdate || !info.latestVersion) {
        return { ok: false, error: '没有可用的更新信息，请先检查更新' };
      }
      if (updateState.prepared) return { ok: true, alreadyPrepared: true, version: updateState.prepared.version };
      const version = info.latestVersion;
      const tmpRoot = path.join(app.getPath('temp'), 'mirage-update-' + version);
      fs.mkdirSync(tmpRoot, { recursive: true });
      const mirrors = ['https://gh-proxy.com/', 'https://ghfast.top/'];
      let lastSent = 0;
      const onProgress = (p) => {
        const now = Date.now();
        if (now - lastSent < 120 && p.percent < 100) return;
        lastSent = now;
        sendUpdateProgress({ phase: 'download', received: p.received, total: p.total, percent: p.percent, label: '正在下载新版本 v' + version + '…' });
      };

      const isPortable = !!process.env.PORTABLE_EXECUTABLE_FILE;
      if (app.isPackaged) {
        if (isPortable) {
          // 便携版：下载 Portable 附件，重启时用脚本替换 exe
          const assets = Array.isArray(info.assets) ? info.assets : [];
          const asset = assets.find(a => /Portable.*\.exe$/i.test(a.name || '') && (a.name || '').includes(version)) || assets.find(a => /Portable.*\.exe$/i.test(a.name || ''));
          const url = asset ? asset.browser_download_url : ('https://github.com/' + UPDATE_REPO + '/releases/download/v' + version + '/browser-env-fingerprint-Portable-' + version + '.exe');
          const dest = path.join(tmpRoot, 'browser-env-fingerprint-Portable-' + version + '.exe');
          await updater.downloadFile(url, dest, { timeoutMs: 600000, minBytes: 20 * 1024 * 1024, mirrors, onProgress });
          if (asset) {
            const vf = await updater.verifyDownloadedAsset(dest, asset);
            if (!vf.ok) {
              try { fs.unlinkSync(dest); } catch (e2) {}
              logger.warn('[更新下载] 便携版完整性校验失败', { err: vf.error, expected: vf.expected, actual: vf.actual });
              return { ok: false, error: vf.error };
            }
            logger.info('[更新下载] 便携版完整性校验通过', { verified: vf.verified, size: vf.size });
          }
          updateState.prepared = { mode: 'portable', version, newExePath: dest, targetExePath: process.env.PORTABLE_EXECUTABLE_FILE };
        } else {
          // 安装版：下载 Setup 安装包，重启时静默安装（/S）并自动拉起新版本
          const asset = updater.pickInstallerAsset(info, version);
          const url = asset ? asset.browser_download_url : updater.installerDownloadUrl({ repo: UPDATE_REPO, version });
          const dest = path.join(tmpRoot, 'browser-env-fingerprint-Setup-' + version + '.exe');
          await updater.downloadFile(url, dest, { timeoutMs: 600000, minBytes: 20 * 1024 * 1024, mirrors, onProgress });
          if (asset) {
            const vf = await updater.verifyDownloadedAsset(dest, asset);
            if (!vf.ok) {
              try { fs.unlinkSync(dest); } catch (e2) {}
              logger.warn('[更新下载] 安装包完整性校验失败', { err: vf.error, expected: vf.expected, actual: vf.actual });
              return { ok: false, error: vf.error };
            }
            logger.info('[更新下载] 安装包完整性校验通过', { verified: vf.verified, size: vf.size });
          }
          updateState.prepared = { mode: 'installer', version, installerPath: dest };
        }
      } else {
        // 开发/源码运行：拉取仓库源码包并覆盖源码（保留用户数据/依赖）
        sendUpdateProgress({ phase: 'download', percent: 0, label: '正在拉取仓库最新源码 v' + version + '…' });
        const zipPath = path.join(tmpRoot, 'source-v' + version + '.zip');
        const urls = [
          'https://codeload.github.com/' + UPDATE_REPO + '/zip/refs/tags/v' + version,
          'https://codeload.github.com/' + UPDATE_REPO + '/zip/refs/heads/main'
        ];
        let dlOk = false; let lastErr = null;
        for (const u of urls) {
          try {
            await updater.downloadFile(u, zipPath, { timeoutMs: 180000, mirrors, onProgress });
            dlOk = true; break;
          } catch (e) { lastErr = e; }
        }
        if (!dlOk) return { ok: false, error: '源码包下载失败：' + String((lastErr && lastErr.message) || lastErr) };
        sendUpdateProgress({ phase: 'extract', percent: 100, label: '正在解压并准备更新…' });
        const appRoot = app.getAppPath();
        const res = updater.prepareSourceUpdate({ zipPath, appRoot, stagingDir: path.join(tmpRoot, 'staging') });
        if (!res.ok) return { ok: false, error: '更新包准备失败：' + (res.error || '未知错误') };
        updateState.prepared = { mode: 'source', version, copied: res.copied };
      }
      logger.info('[更新下载] 更新包已准备就绪', { version, mode: updateState.prepared.mode });
      sendUpdateProgress({ phase: 'ready', percent: 100, label: '更新已就绪，等待重启应用' });
      return { ok: true, version, mode: updateState.prepared.mode };
    } catch (e) {
      logger.error('[更新下载] 失败', { err: String(e) });
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  ipcMain.handle('app:restartUpdate', async () => {
    try {
      const prep = updateState.prepared;
      if (!prep) return { ok: false, error: '更新包尚未准备完成' };
      // 防并发：避免重复点击或重复触发拉起多个安装/替换执行器
      if (updateState.restarting) return { ok: true, alreadyRestarting: true, version: prep.version };
      updateState.restarting = true;

      try {
        const jobDir = path.dirname(prep.installerPath || prep.newExePath);
        fs.mkdirSync(jobDir, { recursive: true });
        const logPath = path.join(jobDir, 'update-runner.log');
        const jobPath = path.join(jobDir, 'update-job-' + process.pid + '-' + Date.now() + '.txt');
        // 编译缓存 WinExe（GUI 子系统，无控制台窗口），使用进程句柄精确等待旧应用退出并校验安装结果
        const runnerExe = updater.ensureUpdateRunner(path.join(getDataDir(), 'runtime'));

        if (prep.mode === 'installer') {
          updater.writeUpdateJobFile({
            jobPath,
            mode: 'installer',
            installerPath: prep.installerPath,
            appExePath: process.execPath,
            pid: process.pid,
            logPath,
            cleanupPaths: [prep.installerPath]
          });
        } else if (prep.mode === 'portable') {
          updater.writeUpdateJobFile({
            jobPath,
            mode: 'portable',
            newExePath: prep.newExePath,
            targetExePath: prep.targetExePath,
            appExePath: prep.targetExePath,
            pid: process.pid,
            logPath,
            cleanupPaths: [prep.newExePath]
          });
        } else {
          updateState.restarting = false;
          logger.info('[更新重启] 源码已更新，重启应用', { version: prep.version, copied: prep.copied });
          setTimeout(() => {
            forceQuit = true;
            try { cleanupBeforeQuit(); } catch (_) {}
            try { app.relaunch(); } catch (_) {}
            try { app.quit(); } catch (_) { try { app.exit(0); } catch (__) { process.exit(0); } }
            setTimeout(() => { try { app.exit(0); } catch (__) { process.exit(0); } }, 3000).unref();
          }, 600);
          return { ok: true, mode: 'source' };
        }

        updater.spawnUpdateRunner(runnerExe, jobPath);
        logger.info('[更新重启] 已启动 WinExe 静默更新执行器', { version: prep.version, mode: prep.mode, logPath });

        // 先清理环境 Chrome/代理内核并确保绕过托盘拦截退出；8 秒硬兜底防止 before-quit 异步清理挂起导致旧进程不退
        setTimeout(() => {
          forceQuit = true;
          try { cleanupBeforeQuit(); } catch (e) { logger.warn('[更新重启] 退出前清理异常', { err: String(e) }); }
          try { app.quit(); } catch (e) { logger.warn('[更新重启] app.quit 异常', { err: String(e) }); }
          setTimeout(() => {
            try { app.exit(0); } catch (_) { process.exit(0); }
          }, 8000).unref();
        }, 600);
        return { ok: true, mode: prep.mode };
      } catch (innerErr) {
        updateState.restarting = false;
        throw innerErr;
      }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  // 窗口控制
  ipcMain.handle('window:minimize', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.handle('window:close', () => {
    if (!mainWindow) return { action: 'none' };
    return { action: handleCloseRequest() };
  });
  // 用户在关闭询问弹窗中做出选择（可选记住选择，写入设置）
  ipcMain.handle('window:closeAction', (e, payload) => {
    const p = payload || {};
    const action = p.action === 'quit' ? 'quit' : 'minimize';
    if (p.remember) {
      const s = settingsStore.read('settings', {});
      s.closeAction = action;
      settingsStore.write('settings', s);
    }
    if (action === 'quit') {
      forceQuit = true;
      cleanupBeforeQuit();
      setTimeout(() => { try { app.quit(); } catch (err) {} }, 60);
    } else if (mainWindow) {
      mainWindow.hide();
    }
    return { ok: true, action };
  });
  ipcMain.handle('window:maximize', () => {
    if (mainWindow) {
      if (mainWindow.isMaximized()) { mainWindow.unmaximize(); return false; }
      else { mainWindow.maximize(); return true; }
    }
    return false;
  });
  ipcMain.handle('window:isMaximized', () => !!(mainWindow && mainWindow.isMaximized()));

  // 原生 Google Chrome 检测
  ipcMain.handle('chrome:check', () => ({
    available: !!(launcher && launcher.isAvailable()),
    builtin: false,
    path: launcher && launcher.chromePath ? launcher.chromePath : '',
    version: launcher && launcher.isAvailable() ? launcher.getVersion() : '',
    electron: process.versions.electron
  }));

  // 重新检测本机 Google Chrome（settings 中有有效自定义路径时优先使用）
  ipcMain.handle('chrome:redetect', () => {
    try {
      const saved = settingsStore ? (settingsStore.read('settings', {}).chromePath || '') : '';
      const p = (saved && fs.existsSync(saved)) ? saved : findChrome();
      launcher.chromePath = p || null;
      launcher.clearVersionCache();
      const available = launcher.isAvailable();
      const version = available ? launcher.getVersion() : '';
      if (available && version) profiles.chromeVersion = version;
      return {
        ok: available,
        builtin: false,
        path: launcher.chromePath || '',
        version,
        error: available ? undefined : '未检测到 Google Chrome，请先安装或通过「选择路径」手动指定 chrome.exe'
      };
    } catch (err) {
      return { ok: false, builtin: false, path: '', version: '', error: String(err.message || err) };
    }
  });

  // 手动选择 chrome.exe 路径（保存到 settings.chromePath，保留其他设置字段）
  ipcMain.handle('chrome:selectPath', async () => {
    try {
      const r = await dialog.showOpenDialog(mainWindow, {
        title: '选择 Google Chrome 可执行文件（chrome.exe）',
        properties: ['openFile'],
        filters: [{ name: 'Chrome 可执行文件', extensions: ['exe'] }]
      });
      if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, cancelled: true };
      const p = r.filePaths[0];
      if (!p || !fs.existsSync(p)) return { ok: false, error: '所选 chrome.exe 文件不存在' };
      launcher.setChromePath(p);
      const version = launcher.getVersion();
      const store = settingsStore || new Store(dataDir);
      const s = store.read('settings', {}) || {};
      s.chromePath = p;
      store.write('settings', s);
      if (version) profiles.chromeVersion = version;
      try { scheduleEnvIconTargetsSync(300); } catch (e) {}
      return { ok: true, path: p, version };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });

  // 打开 Google Chrome 官方下载页
  ipcMain.handle('chrome:openDownload', () => {
    shell.openExternal('https://www.google.com/chrome/');
    return { ok: true };
  });

  // 打开项目 GitHub 仓库（标题栏 GitHub 图标）
  ipcMain.handle('app:openRepo', () => {
    shell.openExternal('https://github.com/luo-sri/env-fingerprint');
    return { ok: true };
  });

  // ---- 一键修复运行配置（v2.6 需求13）----
  // 只修复"运行时"：清缓存/清理残留进程/重建内核配置并重启；
  // 绝对不删除、不改写用户的环境列表（profiles）与代理池（proxypool 订阅节点仅同步端口）。
  ipcMain.handle('app:repairRuntime', async () => {
    const steps = [];
    try {
      if (globalProxyOn) {
        try { writeSystemProxy(false, ''); } catch (e) {}
        globalProxyOn = false;
        steps.push('已恢复系统代理设置');
      }
      coreEgressCache = { ip: '', at: 0, port: 0 };
      localIpCache = { ip: '', at: 0 };
      sysProxyCache = { at: 0, val: null };
      steps.push('已清理运行缓存');

      // 停止当前内核并清理运行时文件（保留 subscription.yaml 与 geodata）
      try { if (proxyCore) await proxyCore.stop(); } catch (e) {}
      try {
        const workDir = proxyCore.workDir;
        if (fs.existsSync(workDir)) {
          for (const f of fs.readdirSync(workDir)) {
            if (/^(subscription\.yaml|GeoSite\.dat|geoip\.metadb|GeoIP\.dat)$/i.test(f)) continue;
            if (/\.(yaml|yml|log|db|tmp)$/i.test(f) || f === 'cache.db') {
              try { fs.rmSync(path.join(workDir, f), { recursive: true, force: true }); } catch (e) {}
            }
          }
        }
        steps.push('已清理内核运行时配置/缓存（订阅配置保留）');
      } catch (e) { steps.push('清理内核临时文件失败：' + String(e)); }

      const subFile = path.join(proxyCore.workDir, 'subscription.yaml');
      let kernel = { running: false };
      if (fs.existsSync(subFile)) {
        if (!proxyCore.isBinaryReady()) {
          try { await proxyCore.downloadBinary(() => {}); } catch (e) { steps.push('内核下载失败：' + String((e && e.message) || e)); }
        }
        const rr = await restartProxyCore();
        if (rr.ok) {
          kernel = { running: true, mixedPort: rr.mixedPort, egressIp: rr.egressIp || '' };
          steps.push('内置内核已重建并启动（端口 ' + rr.mixedPort + (rr.egressIp ? '，出口 IP ' + rr.egressIp : '') + '）');
        } else {
          steps.push('内核重启失败：' + (rr.error || '未知错误'));
        }
      } else {
        steps.push('未发现订阅配置（免代理/免费代理模式无需内核）');
      }
      // 恢复系统代理备份状态
      sysProxyBackup = null;
      const ok = !fs.existsSync(subFile) || kernel.running;
      logger.info('[一键修复] 完成', { ok, kernel, steps });
      return { ok, kernel, steps, error: ok ? undefined : '内核未能启动，请检查订阅是否有效后重新导入订阅' };
    } catch (e) {
      logger.error('[一键修复] 失败', { err: String(e) });
      return { ok: false, error: String(e), steps };
    }
  });

  // ---- 卸载本应用（v2.6 需求12）：自动拉起 NSIS 卸载程序 ----
  ipcMain.handle('app:uninstall', async (e, opts) => {
    try {
      const deleteData = !!(opts && opts.deleteData);
      const appDir = path.dirname(process.execPath);
      const names = ['Uninstall 指纹环境浏览器.exe', 'Uninstall 指纹环境浏览器 (User).exe', 'Uninstall 指纹环境浏览器 (All Users).exe'];
      const uninstaller = names.map(n => path.join(appDir, n)).find(p => fs.existsSync(p));
      const portable = !!process.env.PORTABLE_EXECUTABLE_FILE;
      if (portable) {
        return { ok: false, error: '当前为便携版，直接删除便携版 exe 即可；个人数据位于设置 → 关于 所示的数据目录，可按需手动删除。' };
      }
      if (!app.isPackaged || !uninstaller) {
        return { ok: false, error: '未找到卸载程序（当前可能是源码运行环境）。安装版可从 Windows「设置 → 应用」或开始菜单卸载。' };
      }
      // 先清理运行中的环境浏览器进程与内核，避免卸载时被占用
      try { cleanupBeforeQuit(); } catch (e2) {}
      try { if (proxyCore) await proxyCore.stop(); } catch (e2) {}
      try {
        if (globalProxyOn) { writeSystemProxy(false, ''); globalProxyOn = false; }
      } catch (e2) {}
      const args = deleteData ? ['/DELETEUSERDATA'] : ['/KEEPUSERDATA'];
      // 用临时脚本等待本进程退出后再拉起卸载程序：避免 NSIS 检测到 "应用正在运行" 而中止/弹窗
      const scriptPath = path.join(app.getPath('temp'), 'mirage-uninstall-' + Date.now() + '.cmd');
      const q = (s) => '"' + String(s).replace(/%/g, '%%') + '"';
      const lines = [
        '@echo off', 'chcp 65001 >nul', 'setlocal',
        ':waitloop',
        'tasklist /FI "PID eq ' + process.pid + '" 2>nul | find "' + process.pid + '" >nul',
        'if errorlevel 1 goto :run',
        'timeout /t 1 /nobreak >nul 2>nul || ping -n 2 127.0.0.1 >nul',
        'goto :waitloop',
        ':run',
        'start "" ' + q(uninstaller) + ' ' + args.join(' '),
        '(goto) 2>nul & del "%~f0"', 'exit /b 0', ''
      ];
      fs.writeFileSync(scriptPath, lines.join('\r\n'), 'utf8');
      const { spawn } = require('child_process');
      const child = spawn(process.env.ComSpec || 'cmd.exe', ['/c', scriptPath], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      logger.info('[卸载] 已启动卸载程序', { uninstaller, deleteData, scriptPath });
      setTimeout(() => { forceQuit = true; try { app.quit(); } catch (e3) {} }, 250);
      return { ok: true, started: true, deleteData };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  // 设置读写
  ipcMain.handle('settings:get', () => settingsStore.read('settings', {}));

  // 读取剪贴板（v2.3.2：方便用户一键粘贴订阅链接）
  ipcMain.handle('util:readClipboard', () => {
    try {
      const { clipboard } = require('electron');
      return { ok: true, text: (clipboard.readText() || '').trim() };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });
  ipcMain.handle('settings:set', (e, patch) => {
    const s = settingsStore.read('settings', {});
    Object.assign(s, patch);
    settingsStore.write('settings', s);
    // 同步代理验证目标（默认 example.com，可切换 chatgpt.com 严格模式）
    if (patch.netTestHost && /^[a-zA-Z0-9.-]+$/.test(patch.netTestHost)) {
      NET_TEST_HOST = patch.netTestHost;
      logger.info('代理验证目标已更新', { netTestHost: patch.netTestHost });
    }
    return s;
  });

  // 代理池读写
  ipcMain.handle('proxypool:get', () => settingsStore.read('proxypool', { proxies: [] }));
  ipcMain.handle('proxypool:set', (e, data) => {
    settingsStore.write('proxypool', data);
    return { ok: true };
  });
  // 手动代理原子新增/编辑：单次同步 read → upsert → write（中间无 await），并校验协议与字段
  ipcMain.handle('proxypool:saveManual', (e, payload) => {
    try {
      const p = payload || {};
      const poolData = settingsStore.read('proxypool', { proxies: [] });
      const r = upsertManualProxy(poolData, p.proxy || p, { index: p.index, id: p.id || (p.proxy && p.proxy.id) });
      if (!r.ok) return { ok: false, error: r.error || '输入不合法' };
      settingsStore.write('proxypool', r.pool);
      return { ok: true, proxy: r.proxy, index: r.index };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  // 代理池测试 — 协议感知验证（HTTP: CONNECT 隧道 / SOCKS5/SOCKS4: 握手），支持一次自动重试
  ipcMain.handle('proxypool:test', async (e, proxy) => testSingleProxy(proxy));

  /**
   * 批量 TCP 探活（供"选择代理"列表实时显示连通性 + 延迟）
   * 只做 TCP 握手，不取证——目的是让用户在几秒内看到"哪些能用、多快"，
   * 点击选定后再由 testSingleProxy / 启动流程做出出口 IP 级的严格判定。
   */
  ipcMain.handle('proxypool:probe', async (e, list) => {
    const items = Array.isArray(list) ? list.slice(0, 300) : [];
    const net = require('net');
    const TIMEOUT = 3000;
    const probeOne = (it) => new Promise((resolve) => {
      const t0 = Date.now();
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch (e2) {}
        resolve({ ok, latency: ok ? (Date.now() - t0) : 0 });
      };
      let sock;
      try {
        sock = net.connect({ host: it.host, port: Number(it.port) });
      } catch (e2) { return resolve({ ok: false, latency: 0 }); }
      const hard = setTimeout(() => finish(false), TIMEOUT);
      sock.setTimeout(TIMEOUT, () => finish(false));
      sock.on('connect', () => { clearTimeout(hard); finish(true); });
      sock.on('error', () => { clearTimeout(hard); finish(false); });
    });
    const out = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(10, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        out[idx] = await probeOne(items[idx]);
      }
    });
    await Promise.all(workers);
    return { ok: true, results: out };
  });

  // 批量测试（v2.4.5）：主进程并发 + 进度推送 + 一次写盘，避免 UI 串行写盘/重渲染卡死
  ipcMain.handle('proxypool:testAll', async (e, opts) => {
    try {
      return await testProxyBatch(opts || {});
    } catch (err) {
      logger.error('批量测试代理失败', { err: String(err) });
      return { ok: false, error: String(err) };
    }
  });

  // 代理池重置（v2.6 需求4）：按用户要求「重置 = 清空当前代理」；
  // 需要免费代理时由用户点击「同步代理」重新拉取（不再偷偷塞回默认模板）。
  ipcMain.handle('proxypool:reset', () => {
    const old = settingsStore.read('proxypool', { proxies: [] });
    const removed = (old.proxies || []).length;
    settingsStore.write('proxypool', { proxies: [] });
    logger.info('[代理池] 已清空当前代理', { removed });
    return { ok: true, removed, count: 0 };
  });

  // 清理失效/不可用代理（v2.6 需求4）：删除明确失败的代理（_testResult=fail / 连续失败 / 已标记失效 / 缺地址）
  ipcMain.handle('proxypool:cleanFailed', () => {
    const old = settingsStore.read('proxypool', { proxies: [] });
    const list = old.proxies || [];
    const isBad = (p) => !p || !p.host || !p.port || p._testResult === 'fail' || p._deadAt || (p._failCount || 0) >= 2;
    const kept = list.filter(p => !isBad(p));
    const removed = list.length - kept.length;
    settingsStore.write('proxypool', { proxies: kept });
    logger.info('[代理池] 已清理失效代理', { removed, remain: kept.length });
    return { ok: true, removed, remain: kept.length };
  });

  // ---- 订阅链接解析与导入（v2.3.0）----
  // 解析订阅链接：请求 → 解析节点清单 → 探测本机 Clash 本地端口
  ipcMain.handle('proxypool:parseSubscription', async (e, url) => {
    try {
      if (!url || typeof url !== 'string' || !/^https?:\/\//.test(url.trim())) {
        return { ok: false, error: '订阅链接格式无效（需以 http:// 或 https:// 开头）' };
      }
      const text = await fetchSubscriptionSmart(url.trim());
      const parsed = parseSubscription(text);
      if (parsed.nodes.length === 0) {
        return { ok: false, error: '未能从订阅中解析出节点（可能已过期或格式不支持）' };
      }
      parsedSubscriptionCache = { url: url.trim(), text, total: parsed.nodes.length, at: Date.now() };
      const clashPort = await detectClashPort();
      // 分类：明文代理（Chrome 可直连）vs 加密协议（需 Clash 中转）
      const plainTypes = ['http', 'https', 'socks5', 'socks4'];
      const plain = parsed.nodes.filter(n => plainTypes.includes(n.type));
      const encrypted = parsed.nodes.filter(n => !plainTypes.includes(n.type));
      // 节点清单脱敏返回（不含 password/uuid）
      const nodes = parsed.nodes.map(n => ({
        name: n.name, type: n.type, server: n.server, port: n.port, region: n.region
      }));
      return {
        ok: true,
        format: parsed.format,
        totalNodes: parsed.nodes.length,
        plainCount: plain.length,
        encryptedCount: encrypted.length,
        nodes,
        clashPort,
        clashRunning: clashPort > 0,
        hint: encrypted.length > 0
          ? '订阅含 ' + encrypted.length + ' 个加密协议节点（' + [...new Set(encrypted.map(n => n.type))].join('/') + '），将由应用内置 mihomo 内核自动中转，无需安装或开启 Clash Verge'
          : ''
      };
    } catch (err) {
      logger.warn('订阅解析失败', { error: String(err) });
      return { ok: false, error: String(err) };
    }
  });

  // ---- DoH 解析 + IP 直连拉取（绕过 DNS 污染；对"只污染 DNS"的机场有效）----
  async function dohResolve(host) {
    const https = require('https');
    const endpoints = [
      'https://doh.pub/dns-query?name=' + encodeURIComponent(host) + '&type=A',
      'https://dns.alidns.com/resolve?name=' + encodeURIComponent(host) + '&type=A'
    ];
    for (const url of endpoints) {
      try {
        const body = await new Promise((resolve, reject) => {
          const req = https.get(url, { timeout: 6000, headers: { 'Accept': 'application/dns-json', 'User-Agent': 'Mozilla/5.0' } }, (res) => {
            let b = '';
            res.on('data', c => b += c);
            res.on('end', () => resolve(b));
          });
          req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
          req.on('error', reject);
        });
        const j = JSON.parse(body);
        const ips = (j.Answer || []).filter(a => a.type === 1 && a.data).map(a => a.data);
        if (ips.length) return ips;
      } catch (e) { /* 换下一个 DoH */ }
    }
    return [];
  }

  /** 用指定 IP + 正确 SNI/Host 拉取订阅（绕开被污染的 DNS） */
  function fetchViaIp(rawUrl, ip) {
    const https = require('https');
    const zlib = require('zlib');
    const u = new URL(rawUrl);
    return new Promise((resolve, reject) => {
      const req = https.request({
        host: ip, port: u.port || 443, path: u.pathname + u.search, method: 'GET',
        servername: u.hostname, timeout: 15000,
        headers: { 'Host': u.hostname, 'User-Agent': 'clash-verge/1.5.0', 'Accept-Encoding': 'gzip, deflate' }
      }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          try {
            const enc = res.headers['content-encoding'];
            if (enc === 'gzip') buf = zlib.gunzipSync(buf);
            else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          } catch (e) {}
          resolve(buf.toString('utf8'));
        });
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('超时')); });
      req.on('error', reject);
      req.end();
    });
  }

  /**
   * 智能拉取订阅：直连 → DoH 解真实 IP 重试 → 经代理池代理重试。
   * v2.4.4：三步兜底全部收进 subscription.fetchSubscription（统一一处，UI 与脚本共用）。
   * 现实场景：机场 API 域名既可能被 DNS 污染，也可能被 SNI 阻断（TCP 通、TLS 被 RST），
   * 后者只能靠代理去取 —— 所以这里把池里的明文代理一起传下去。
   */
  async function fetchSubscriptionSmart(url) {
    let proxies = [];
    try {
      const poolData = settingsStore.read('proxypool', { proxies: [] });
      proxies = (poolData.proxies || [])
        .filter(p => p && p.host && p.port && !isCoreProxy(p))
        .sort((a, b) => ((b._egressOk ? 1 : 0) + (b._testResult === 'ok' ? 1 : 0)) -
          ((a._egressOk ? 1 : 0) + (a._testResult === 'ok' ? 1 : 0)))
        .slice(0, 8);
    } catch (e) { proxies = []; }
    try {
      return await fetchSubscription(url, { proxies });
    } catch (e1) {
      throw new Error(
        '订阅地址无法访问（' + String(e1.message || e1) + '）。' +
        '该域名可能被 DNS 污染或 TLS 阻断，且代理池里暂时没有可用代理。' +
        '解决方案：在能正常访问的浏览器里打开订阅链接，把返回的内容全选复制，用「📋 粘贴订阅内容」导入（节点链接/Clash YAML 都支持）。'
      );
    }
  }

  /** 解析 + 启动内核 + 落库（链接导入与内容粘贴共用） */
  async function installSubscriptionText(text, url, extra) {
    const parsed = parseSubscription(text);
    if (!parsed.nodes.length) {
      // 再尝试"节点链接转换"（有些订阅返回的是 ss:// vmess:// 列表）
      const links = extractNodeLinks(text);
      if (links.length === 0) return { ok: false, error: '未能从内容中解析出节点（订阅可能已过期，或格式不支持）' };
    }
    // 内核配置：YAML 直接用；节点链接格式先转换
    let kernelConfig = text;
    if (parsed.format !== 'clash-yaml') {
      const links = extractNodeLinks(text);
      const conv = nodesToClashConfig(links);
      if (conv.count > 0) {
        kernelConfig = conv.yaml;
        logger.info('节点链接已转换为 Clash 配置', { links: links.length, converted: conv.count });
      }
    }
    if (!kernelConfig || !/proxies\s*:/.test(kernelConfig)) {
      return { ok: false, error: '内容里没有可用节点（需要 Clash YAML 或节点链接）' };
    }

    const plainTypes = ['http', 'https', 'socks5', 'socks4'];
    const plain = parsed.nodes.filter(n => plainTypes.includes(n.type));
    const encrypted = parsed.nodes.filter(n => !plainTypes.includes(n.type));

    const poolData = settingsStore.read('proxypool', { proxies: [] });
    const pool = poolData.proxies || [];
    const added = [];

    // 1) 明文节点：Chrome 可直连（按 host:port 去重，重复导入只更新）
    for (const n of plain) {
      const entry = {
        name: '订阅-' + (n.name || (n.server + ':' + n.port)),
        host: n.server, port: n.port, scheme: n.type === 'socks5' ? 'socks5' : (n.type === 'socks4' ? 'socks4' : 'http'),
        username: '', password: '', note: '订阅节点 ' + n.type,
        source: 'subscription', region: n.region || '订阅', rotate: true, _testResult: 'unknown'
      };
      const old = pool.find(p => p.host === entry.host && p.port === entry.port);
      if (old) Object.assign(old, entry);
      else { pool.push(entry); added.push(entry); }
    }

    // 2) 加密节点：内置内核中转（关键：带上已有环境通道，避免导入后环境端口消失）
    let mixedPort = 0;
    let coreStarted = false;
    let coreStartError = '';
    let nodeEntries = 0;
    let updatedCount = 0;
    let coreNodeNames = [];
    if (encrypted.length > 0 || /proxies\s*:/.test(kernelConfig)) {
      if (!proxyCore.isBinaryReady()) {
        const dl = await proxyCore.downloadBinary((recv, total) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('proxypool:coreDownloadProgress', { received: recv, total });
          }
        });
        logger.info('内核下载完成', { path: dl.path });
      }
      // 无论内核本次是否成功拉起，先把订阅原文落盘 + 把解析出的全部节点入库（绝不让一次内核异常吞掉用户的整次导入）
      try {
        fs.mkdirSync(proxyCore.workDir, { recursive: true });
        fs.writeFileSync(path.join(proxyCore.workDir, 'subscription.yaml'), kernelConfig, 'utf8');
      } catch (e) { logger.warn('保存订阅配置失败', { err: String(e) }); }
      try {
        const core = await proxyCore.start(kernelConfig, channels.allChannels());
        mixedPort = core.mixedPort;
        coreStarted = true;
        subscriptionText = kernelConfig;
      } catch (e) {
        coreStartError = String((e && e.message) || e);
        logger.warn('导入时内核首次启动失败（仍会完整入库全部节点，可稍后在代理池页重启内核/一键修复）', { err: coreStartError });
        // 失败时也保证核心对象退出干净，避免残留半启动进程
        try { await proxyCore.stop(); } catch (e2) {}
      }

      const PSEUDO_RE = /剩余流量|距离下次|套餐到期|到期时间|重置|官网|订阅|流量|过期|expire|traffic/i;
      // v2.6（需求8）：以内核 `/proxies` 实际加载到的节点清单为准（去重、按内核真实名字入库），
      // 避免自定义 YAML 解析漏节点 → 界面识别 45 个、代理池却只导入一部分。
      const kernelNames = coreStarted ? (await proxyCore.getKernelProxyNames()).filter(n => n && !PSEUDO_RE.test(n)) : [];
      const parsedNames = (proxyCore.getNodes() || []).filter(n => n && !PSEUDO_RE.test(n));
      // 解析器直接给出的节点清单（parsed.nodes，已过滤伪节点）作为兜底，确保内核未启动时也不漏节点
      const fallbackParsed = [...new Set((parsed.nodes || []).map(n => n && n.name).filter(n => n && !PSEUDO_RE.test(n)))];
      const candidatesList = [kernelNames, parsedNames, fallbackParsed].sort((a, b) => b.length - a.length);
      coreNodeNames = [...new Set(candidatesList[0].filter(Boolean))];
      const nodeSet = new Set(coreNodeNames);

      // 2.1) 每个节点一条独立代理（v2.5.0 修复"识别出全部节点、导入后只剩几条"）：
      //      旧实现只生成「自动选择 + 每地区一条」，N 个节点被折叠成几条，
      //      用户选不到具体节点。现在逐节点入库，环境可直接锁定到某个节点。
      for (const nodeName of coreNodeNames) {
        const region = regionFromName(nodeName) || '';
        const entry = {
          name: '订阅-' + nodeName,
          host: '127.0.0.1', port: mixedPort, scheme: 'http',
          username: '', password: '',
          note: '订阅节点' + (region ? '（' + region + '）' : ''),
          source: 'subscription', region, node: nodeName,
          rotate: false, _testResult: 'unknown'
        };
        const old = pool.find(p => p.source === 'subscription' && (p.host === '127.0.0.1' || p.host === 'localhost') && p.node === nodeName);
        if (old) { Object.assign(old, entry); updatedCount++; }
        else { pool.push(entry); added.push(entry); }
        nodeEntries++;
      }

      // 清理订阅里已不存在的旧节点条目（避免选到已下线的节点）
      const staleBefore = pool.length;
      poolData.proxies = pool.filter(p => !(p.source === 'subscription' && p.node && !nodeSet.has(p.node) && (p.host === '127.0.0.1' || p.host === 'localhost')));
      pool.length = 0;
      for (const p of poolData.proxies) pool.push(p);
      const removedStale = staleBefore - pool.length;
      if (removedStale > 0) logger.info('清理已下线的订阅节点条目', { count: removedStale });

      // 2.2) 自动选择条目（AI 自动模式 / 未指定节点的环境用）
      const mainEntry = {
        name: '订阅-自动选择', host: '127.0.0.1', port: mixedPort, scheme: 'http',
        username: '', password: '', note: '内置内核中转（导入时自动分配节点给各环境）',
        source: 'subscription', region: '', rotate: true, _testResult: 'ok'
      };
      const oldMain = pool.find(p => p.host === '127.0.0.1' && !p.region && !p.node);
      if (oldMain) { Object.assign(oldMain, mainEntry); updatedCount++; }
      else { pool.push(mainEntry); added.push(mainEntry); }

      // 2.3) 按地区聚合条目（兼容"按地区选代理"的旧用法）
      const regions = [...new Set(coreNodeNames.map(n => regionFromName(n)).filter(Boolean))];
      for (const region of regions) {
        const short = region.split('-')[1] || region;
        const entry = {
          name: '订阅-' + short, host: '127.0.0.1', port: mixedPort, scheme: 'http',
          username: '', password: '', note: '内置内核中转（' + region + ' 自动分配）',
          source: 'subscription', region, rotate: true, _testResult: 'ok'
        };
        const old = pool.find(p => p.host === '127.0.0.1' && p.region === region && !p.node);
        if (old) { Object.assign(old, entry); updatedCount++; }
        else { pool.push(entry); added.push(entry); }
      }
      poolData.proxies = pool;
    }

    settingsStore.write('proxypool', poolData);

    // 3) 订阅记录（严格脱敏：任何查询参数值都不落盘，原文链接不写入 settings，避免 token/OwO 参数泄漏）
    const maskSubUrl = (raw) => String(raw || '').replace(/([?&][^=&#]+)=([^&#]+)/g, '$1=***');
    const s = settingsStore.read('settings', {});
    const subs = (Array.isArray(s.subscriptions) ? s.subscriptions : []).map((x) => {
      if (!x || typeof x !== 'object') return x;
      const clean = Object.assign({}, x);
      delete clean.url;
      clean.urlMasked = maskSubUrl(clean.urlMasked || '');
      return clean;
    });
    const masked = url ? maskSubUrl(url) : ('粘贴导入 ' + new Date().toLocaleString());
    subs.push({
      urlMasked: masked,
      importedAt: new Date().toISOString(),
      totalNodes: parsed.nodes.length,
      plainCount: plain.length,
      encryptedCount: encrypted.length,
      mixedPort
    });
    s.subscriptions = subs;
    // 默认代理方式改为 AI 自动（否则新环境仍是直连，用户会以为"代理没生效"）
    if (!s.proxyMode || s.proxyMode === 'none') s.proxyMode = 'ai';
    settingsStore.write('settings', s);

    // 4) 实测内核出口 IP（验证节点真的可用）
    let egressIp = '';
    if (coreStarted && mixedPort > 0) {
      try { egressIp = await proxyCore.currentEgressIp(); } catch (e) { logger.warn('订阅导入后出口取证异常', { err: String(e) }); }
    }
    const nodesReachable = !!egressIp;

    logger.info('订阅导入完成', {
      totalNodes: parsed.nodes.length, plain: plain.length, encrypted: encrypted.length,
      nodeEntries, updated: updatedCount, added: added.length, mixedPort, egressIp,
      coreNodes: (proxyCore.getNodes() || []).length
    });

    const coreNodeCount = coreNodeNames.length;
    return {
      ok: true,
      totalNodes: parsed.nodes.length,
      plainCount: plain.length,
      encryptedCount: encrypted.length,
      nodeEntries,
      updatedCount,
      added: added.length,
      mixedPort,
      coreStarted,
      coreNodes: (proxyCore.getNodes() || []).length,
      egressIp,
      nodesReachable,
      warning: coreStartError
        ? ('⚠️ ' + coreNodeCount + ' 个节点已全部逐节点入库并保存订阅，但内核本次启动失败：' + coreStartError + '。可在「IP 代理池」点击「↻ 重启内核」或在「设置 → 环境浏览器」点击「一键修复」。')
        : (nodesReachable
          ? '已导入 ' + coreNodeCount + ' 个订阅节点（全部逐节点入库，可在新建环境/选节点时直接指定）。内置内核已就绪，出口 IP ' + egressIp + '。'
          : '⚠️ 已导入 ' + coreNodeCount + ' 个节点（全部逐节点入库），但当前默认出口取证未通过（部分节点可能暂时拥塞）。新建环境时指定具体节点会自动走该节点独立取证。')
    };
  }

  // 导入订阅（链接）：直连 → DoH+IP 直连 → 明确报错
  ipcMain.handle('proxypool:importSubscription', async (e, opts) => {
    try {
      const o = opts || {};
      const url = (o.url || '').trim();
      if (!url || !/^https?:\/\//.test(url)) return { ok: false, error: '订阅链接格式无效（需以 http:// 或 https:// 开头）' };
      // 若刚解析过同一链接（10 分钟内），复用同一份订阅原文：保证"解析出多少个 → 导入多少个"，
      // 也避免机场链接一次性/限流导致第二次请求节点数变少。
      let text = '';
      if (parsedSubscriptionCache && parsedSubscriptionCache.url === url && (Date.now() - parsedSubscriptionCache.at) < 10 * 60 * 1000) {
        text = parsedSubscriptionCache.text;
      } else {
        text = await fetchSubscriptionSmart(url);
        parsedSubscriptionCache = { url, text, total: parseSubscription(text).nodes.length, at: Date.now() };
      }
      return await installSubscriptionText(text, url);
    } catch (err) {
      logger.error('订阅导入失败', { error: String(err) });
      return { ok: false, error: String(err.message || err) };
    }
  });

  // 粘贴订阅内容导入（应对订阅域名被墙/DNS 污染，或只有节点链接的场景）
  ipcMain.handle('proxypool:importContent', async (e, opts) => {
    try {
      const o = opts || {};
      const text = String(o.content || '').trim();
      if (!text) return { ok: false, error: '内容为空' };
      return await installSubscriptionText(text, o.url || '');
    } catch (err) {
      logger.error('订阅内容导入失败', { error: String(err) });
      return { ok: false, error: String(err.message || err) };
    }
  });

  // ---- 内置代理内核管理 IPC（v2.3.0）----
  // 内核状态
  ipcMain.handle('proxypool:coreStatus', async (e, opts) => {
    let egressIp = '';
    const running = !!(proxyCore && proxyCore.running && proxyCore.mixedPort > 0);
    const force = !!(opts && opts.force);
    if (running) {
      const fresh = coreEgressCache.ip && coreEgressCache.port === proxyCore.mixedPort && (Date.now() - coreEgressCache.at < 60 * 1000);
      if (!force && fresh) egressIp = coreEgressCache.ip;
      else {
        egressIp = await proxyCore.currentEgressIp();
        if (egressIp) coreEgressCache = { ip: egressIp, at: Date.now(), port: proxyCore.mixedPort };
      }
    }
    return {
      binaryReady: proxyCore ? proxyCore.isBinaryReady() : false,
      version: proxyCore ? proxyCore.version : '',
      running: proxyCore ? proxyCore.running : false,
      mixedPort: proxyCore ? proxyCore.mixedPort : 0,
      controllerPort: proxyCore ? proxyCore.controllerPort : 0,
      egressIp,
      nodeCount: proxyCore ? (proxyCore.getNodes() || []).length : 0,
      channels: proxyCore ? (proxyCore.getChannels() || []).map(c => ({ key: c.key, port: c.port, node: c.node })) : [],
      hasSubscription: channels ? channels.hasSubscription() : false
    };
  });

  // 列出内核节点组（用于切换节点 UI）
  ipcMain.handle('proxypool:coreGroups', async () => {
    if (!proxyCore || !proxyCore.running) return { ok: false, error: '内核未运行' };
    try {
      const groups = await proxyCore.listGroups();
      return { ok: true, groups };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });

  // 切换内核节点
  ipcMain.handle('proxypool:coreSwitchNode', async (e, payload) => {
    const p = payload || {};
    if (!proxyCore || !proxyCore.running) return { ok: false, error: '内核未运行' };
    try {
      await proxyCore.switchNode(p.group || '节点选择', p.node);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });

  // 停止内核
  // v2.6（需求3）：内核不再暴露"停止"入口给渲染层（避免误触关闭内核后环境集体不可用）；
  // 仅保留启动/重启与一键修复。内部需要停止时由进程生命周期直接调用 proxyCore.stop()。

  // 重启内核（用户在代理池页误触/内核异常停止后恢复；不会删除订阅与用户环境）
  ipcMain.handle('proxypool:coreRestart', async () => restartProxyCore());

  // 手动下载内核（带进度推送）
  ipcMain.handle('proxypool:coreDownload', async () => {
    try {
      if (proxyCore && proxyCore.isBinaryReady()) return { ok: true, alreadyReady: true };
      const r = await proxyCore.downloadBinary((recv, total) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('proxypool:coreDownloadProgress', { received: recv, total });
        }
      });
      return { ok: true, path: r.path };
    } catch (e) {
      logger.error('内核下载失败', { error: String(e) });
      return { ok: false, error: String(e) };
    }
  });

  // ---- 全局代理 IPC（v2.3.2，需求3）----
  ipcMain.handle('proxypool:globalProxyStatus', () => {
    try { return { ok: true, ...getGlobalProxyStatus() }; }
    catch (e) { return { ok: false, error: String(e) }; }
  });

  // 开启全局代理：确保内核运行 → 备份原系统代理 → 指向内核本地端口
  ipcMain.handle('proxypool:globalProxyEnable', async () => {
    try {
      const core = await ensureCoreRunning();
      if (!core.ok) {
        return { ok: false, error: '全局代理需要内置内核运行：' + core.error };
      }
      // 备份原始系统代理设置（仅首次备份，避免覆盖）
      if (!sysProxyBackup) {
        sysProxyBackup = readSystemProxy();
        logger.info('已备份系统代理设置', sysProxyBackup);
      }
      writeSystemProxy(true, '127.0.0.1:' + core.port);
      globalProxyOn = true;
      logger.info('全局代理已开启', { server: '127.0.0.1:' + core.port });
      return { ok: true, server: '127.0.0.1:' + core.port, port: core.port, backup: sysProxyBackup };
    } catch (e) {
      logger.error('开启全局代理失败', { err: String(e) });
      return { ok: false, error: String(e) };
    }
  });

  // 关闭全局代理：恢复原始系统代理设置（不是简单置 0，避免覆盖用户原有代理配置）
  ipcMain.handle('proxypool:globalProxyDisable', () => {
    try {
      const bak = sysProxyBackup;
      if (bak && bak.enable && bak.server) {
        // 恢复用户原本的系统代理
        writeSystemProxy(true, bak.server);
        // 恢复 bypass 列表（ProxyOverride）
        if (bak.override) {
          try {
            runPowerShell('Set-ItemProperty -Path "' + SYS_PROXY_KEY + '" -Name ProxyOverride -Value "' + bak.override + '" -Type String');
          } catch (e2) {}
        }
        logger.info('已恢复原有系统代理', { server: bak.server });
      } else {
        writeSystemProxy(false, '');
      }
      globalProxyOn = false;
      logger.info('全局代理已关闭');
      return { ok: true, restored: !!(bak && bak.enable) };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });

  // 手动补全代理地区信息（需求1）
  ipcMain.handle('proxypool:tagRegions', async () => {
    try {
      const poolData = settingsStore.read('proxypool', { proxies: [] });
      const r = await tagProxyRegions(poolData.proxies, { onlyMissing: true });
      if (r.tagged > 0) {
        // 并发安全：只把已查到的 region/city 合并回最新池，避免覆盖测试期间新增的手动代理
        const regionByKey = new Map();
        for (const p of (poolData.proxies || [])) {
          if (p && p.region) regionByKey.set('c:' + (p.scheme || 'http') + '|' + String(p.host || '').toLowerCase() + ':' + p.port, { region: p.region, city: p.city || '' });
        }
        const fresh = settingsStore.read('proxypool', { proxies: [] });
        const freshList = Array.isArray(fresh.proxies) ? fresh.proxies : [];
        for (const fp of freshList) {
          if (fp && fp.region) continue;
          const hit = regionByKey.get('c:' + (fp.scheme || 'http') + '|' + String(fp.host || '').toLowerCase() + ':' + fp.port);
          if (hit) { fp.region = hit.region; if (hit.city && !fp.city) fp.city = hit.city; }
        }
        settingsStore.write('proxypool', Object.assign({}, fresh, { proxies: freshList }));
      }
      // v2.4.5：把"为什么没标上"一起返回，UI 能直接告诉用户原因，而不是永远一句"失败"
      return {
        ok: true, tagged: r.tagged, total: r.total,
        providers: r.providers, errors: r.errors || []
      };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });

  // 手动触发代理池健康维护（需求2）
  ipcMain.handle('proxypool:healthCheck', async () => {
    try {
      const r = await maintainProxyPool();
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });

  // 代理池同步 — 从网络实时获取新鲜代理并验证后替换旧池
  // 加互斥锁：UI 手动同步 / 定时自动同步 / 健康维护补充会并发触发，
  // 旧实现没有锁 → 两轮同步各自写 proxypool，互相覆盖（日志里能看到两次"同步完成"）。
  ipcMain.handle('proxypool:sync', () => runSyncOnce());
  async function runSyncOnce() {
    if (syncRunning) return { ok: false, busy: true, error: '代理池正在同步中，请稍候（上一轮尚未结束）' };
    syncRunning = doProxySync();
    try { return await syncRunning; } finally { syncRunning = null; }
  }
  syncProxyPool = runSyncOnce; // 暴露给定时自动同步

  async function doProxySync() {
    const https = require('https');
    const http = require('http');
    const net = require('net');

    // 源清单与解析器统一在 proxy-sources.js 维护（便于巡检/单测）
    const { PROXY_SOURCES, fetchSourceText } = require('./proxy-sources');
    const SOURCES = PROXY_SOURCES;

    const fetchText = fetchSourceText; // 统一用模块实现（协议感知 + 跟随重定向）

    // --- TCP/SOCKS 握手快速筛选（按协议发送对应握手包）---
    function testTcpConnect(proxy) {
      return new Promise((resolve) => {
        const startTime = Date.now();
        const socket = new net.Socket();
        socket.setTimeout(2500);
        let resolved = false;
        const done = (r) => { if (resolved) return; resolved = true; try { socket.destroy(); } catch(e) {} resolve(r); };
        socket.on('connect', () => {
          if (proxy.scheme === 'socks5') {
            // SOCKS5 握手：版本 + 方法列表（0x00 无认证）
            socket.write(Buffer.from([0x05, 0x01, 0x00]));
          } else if (proxy.scheme === 'socks4') {
            // SOCKS4 CONNECT：VN=4, CD=1, DSTPORT, DSTIP, NULL
            const buf = Buffer.alloc(9);
            buf[0] = 4; buf[1] = 1;
            buf.writeUInt16BE(443, 2);
            buf.writeUInt32BE(0x7f000001, 4); // 127.0.0.1（SOCKS4 用 IP，此处仅测握手响应）
            buf[8] = 0;
            socket.write(buf);
          } else {
            // HTTP 代理：CONNECT 隧道（用 NET_TEST_HOST 验证，默认 example.com）
            socket.write('CONNECT ' + NET_TEST_HOST + ':443 HTTP/1.1\r\nHost: ' + NET_TEST_HOST + ':443\r\n\r\n');
          }
        });
        socket.on('data', (data) => {
          const latency = Date.now() - startTime;
          const resp = data.toString();
          const raw = data;
          let ok = false;
          if (proxy.scheme === 'socks5') {
            // 期望 05 00（版本5 + 无认证）
            ok = raw.length >= 2 && raw[0] === 0x05 && raw[1] === 0x00;
          } else if (proxy.scheme === 'socks4') {
            // 期望 00 5A（VN=0, CD=90 成功）
            ok = raw.length >= 2 && raw[0] === 0x00 && raw[1] === 0x5A;
          } else {
            // HTTP 代理：必须收到明确的 CONNECT 响应（200/407）才认为可转发，
            // 禁止用 close/end 事件误判（大量免费代理 TCP 能连但不能转发）
            ok = resp.includes('200') || resp.includes('407');
          }
          if (ok) done({ ok: true, latency });
          else done({ ok: false });
        });
        // 注意：close/end 不再标记为通过（防止 TCP 可连但不可转发被误判）
        socket.on('close', () => { if (!resolved) done({ ok: false }); });
        socket.on('end', () => { if (!resolved) done({ ok: false }); });
        socket.on('timeout', () => done({ ok: false }));
        socket.on('error', () => done({ ok: false }));
        socket.connect(proxy.port, proxy.host);
      });
    }

    try {
      logger.info('[代理池] 开始同步...');
      // 进度推送（v2.2.8：同步过程实时反馈到 UI）
      function push(stage, data) {
        try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('proxypool:syncProgress', Object.assign({ stage }, data)); } catch (e) {}
      }
      push('fetch', { total: SOURCES.length, done: 0 });
      // 获取代理列表（并行请求所有源）
      const fetchResults = await Promise.allSettled(SOURCES.map(src => fetchText(src.url)));
      let allProxies = [];
      let cnProxies = [];
      let sourceStats = [];
      let sourceOk = 0;
      for (let i = 0; i < SOURCES.length; i++) {
        const r = fetchResults[i];
        if (r.status === 'fulfilled') {
          let parsed = SOURCES[i].parse(r.value) || [];
          // 单源配额：防止某个超大源（上万条）挤掉其他源，保证地区/协议多样性
          const cap = SOURCES[i].cap || 400;
          if (parsed.length > cap) parsed = parsed.slice(0, cap);
          allProxies = allProxies.concat(parsed);
          if (SOURCES[i].cn) cnProxies = cnProxies.concat(parsed);
          sourceStats.push({ i, count: parsed.length });
          sourceOk++;
          logger.info('[代理池] 获取成功', { source: i, count: parsed.length });
        } else {
          logger.warn('[代理池] 获取失败', { source: i, error: String(r.reason) });
        }
      }
      push('fetch', { total: SOURCES.length, done: SOURCES.length, ok: sourceOk });

      // 去重（同 host:port 保留第一个出现的 scheme）
      const seen = new Set();
      allProxies = allProxies.filter(p => {
        if (!p.host || !p.port) return false;
        const key = p.host + ':' + p.port;
        if (seen.has(key)) return false; seen.add(key); return true;
      });
      logger.info('[代理池] 去重后', { count: allProxies.length });

      if (allProxies.length === 0) {
        return { ok: false, error: '所有代理源获取失败，可能是网络问题，请检查网络后重试' };
      }

      // 截取前 1500 个测试（控制总时间）
      // v2.4.1：抽样改为"随机打散 + 国内代理保底"，避免大源总排前面导致池子里全是同一批网段
      const cnKeys = new Set(cnProxies.map(p => p.host + ':' + p.port));
      const shuffled = allProxies.slice().sort(() => Math.random() - 0.5);
      const cnKeep = shuffled.filter(p => cnKeys.has(p.host + ':' + p.port)).slice(0, 150);
      const cnKeepKeys = new Set(cnKeep.map(p => p.host + ':' + p.port));
      const restList = shuffled.filter(p => !cnKeepKeys.has(p.host + ':' + p.port));
      const testList = cnKeep.concat(restList).slice(0, 1500);
      logger.info('[代理池] 开始TCP/SOCKS验证', { count: testList.length, cnReserved: cnKeep.length, sources: sourceOk + '/' + SOURCES.length });
      push('tcp', { tested: 0, passed: 0, total: testList.length });

      // TCP/SOCKS 快速筛选（批量并发 100，超时 2.5s，提速）
      const BATCH = 100;
      const tcpPassed = [];
      for (let i = 0; i < testList.length; i += BATCH) {
        const batch = testList.slice(i, i + BATCH);
        const results = await Promise.all(batch.map(p => testTcpConnect(p)));
        for (let j = 0; j < results.length; j++) {
          if (results[j].ok) {
            tcpPassed.push({ ...batch[j], latency: results[j].latency });
          }
        }
        push('tcp', { tested: Math.min(i + BATCH, testList.length), passed: tcpPassed.length, total: testList.length });
      }
      logger.info('[代理池] TCP/SOCKS验证通过', { count: tcpPassed.length });

      // 最终可用性验证（v2.4.3 关键改动）
      // 判据改为"出口 IP 取证"：必须真的换掉了本机 IP 才算可用。
      // 原实现用 testProxyUsable（只验证能不能连 example.com），导致代理池标"可用"、
      // 但环境里检测出口 IP 却失败的矛盾（用户实测遇到的问题）。
      const localIp = await directEgressIp({ timeout: 6000 }).catch(() => '');
      const usableTestList = tcpPassed.slice(0, 240);
      const FINAL_BATCH = 40;
      const finalProxies = [];
      const egressSeen = new Set(); // 多个代理出口 IP 相同时只留 1 个，保证池子里的 IP 有区分度
      push('final', { tested: 0, passed: 0, total: usableTestList.length });
      for (let i = 0; i < usableTestList.length; i += FINAL_BATCH) {
        const batch = usableTestList.slice(i, i + FINAL_BATCH);
        const results = await Promise.all(batch.map(async (p) => {
          const r = await egressViaProxy(
            { host: p.host, port: p.port, scheme: p.scheme, username: p.username || '', password: p.password || '' },
            { timeout: 6000 }
          );
          const ip = r.ip || '';
          return { ok: !!ip && ip !== localIp && !egressSeen.has(ip), ip };
        }));
        for (let j = 0; j < results.length; j++) {
          if (results[j].ok) {
            egressSeen.add(results[j].ip);
            finalProxies.push({ ...batch[j], egressIp: results[j].ip, latency: batch[j].latency });
          }
        }
        push('final', { tested: Math.min(i + FINAL_BATCH, usableTestList.length), passed: finalProxies.length, total: usableTestList.length });
      }
      logger.info('[代理池] 出口 IP 取证通过', { count: finalProxies.length, localIp: localIp || '未知' });

      // 按延迟排序，生成代理池数据
      finalProxies.sort((a, b) => a.latency - b.latency);

      // 地区标注（v2.4.3 修复）
      // 原实现两个硬伤：① 只标注前 100 个代理；② 映射表只有 17 个国家 →
      // 只要 IP 不在那 17 个国家里，region 就是空字符串，UI 上完全不显示地区。
      // 现统一走 tagProxyRegions（ip-api 批量 + CODE_TO_REGION 覆盖 100+ 国家 + countryCode 回退）。
      let taggedCount = 0;
      let tagErrors = [];
      try {
        const tr = await tagProxyRegions(finalProxies, { onlyMissing: true, logger });
        taggedCount = tr.tagged;
        tagErrors = tr.errors || [];
        logger.info('[代理池] 标注真实地区', {
          tagged: taggedCount, total: finalProxies.length,
          ipapi: tr.providers ? tr.providers.ipapi : 0,
          countryis: tr.providers ? tr.providers.countryis : 0,
          errors: tagErrors.slice(0, 3)
        });
        push('tag', { tagged: taggedCount, total: finalProxies.length, errors: tagErrors.slice(0, 2) });
      } catch (e) {
        tagErrors = [String(e)];
        logger.warn('[代理池] 标注地区失败', { err: String(e) });
      }
      // 兜底：未标注到地区的代理，用出口 IP 的最后一段做占位，避免 UI 出现空白行
      // （真正原因通常是 ip-api 被限流，用户可点"补全地区"重试）
      let untagged = 0;
      finalProxies.forEach(p => { if (!p.region) untagged++; });

      const poolData = finalProxies.map((p, i) => {
        const region = p.region || '';
        const regionShort = region ? (region.split('-')[1] || region) : '';
        return {
          name: (regionShort ? regionShort + ' ' : '') + '代理-' + (i + 1),
          host: p.host, port: p.port, scheme: p.scheme || 'http',
          username: '', password: '', note: 'latency:' + p.latency + 'ms',
          source: 'ai', region: region, city: p.city || '', egressIp: p.egressIp,
          rotate: true,
          _testResult: 'ok', _egressOk: true, latency: p.latency
        };
      });

      // 保留用户手动添加的代理（source === 'manual'）和订阅代理（source === 'subscription'）
      // 注意：不能按 source !== 'ai' 过滤，否则旧版无 source 字段的失效代理会被当手动代理保留
      const oldData = settingsStore.read('proxypool', { proxies: [] });
      const keepProxies = (oldData.proxies || []).filter(p => p.source === 'manual' || p.source === 'subscription');
      const merged = poolData.concat(keepProxies);

      settingsStore.write('proxypool', { proxies: merged });
      logger.info('[代理池] 同步完成', { total: merged.length, ai: poolData.length, kept: keepProxies.length, tagged: taggedCount, untagged: untagged });
      push('done', { total: merged.length, fetched: poolData.length, manual: keepProxies.filter(p => p.source === 'manual').length, subscription: keepProxies.filter(p => p.source === 'subscription').length, tagged: taggedCount, untagged: untagged });

      return { ok: true, total: merged.length, fetched: poolData.length, manual: keepProxies.filter(p => p.source === 'manual').length, subscription: keepProxies.filter(p => p.source === 'subscription').length,
        tagged: taggedCount, untagged: untagged,
        warn: untagged > 0
          ? ('有 ' + untagged + ' 个代理没能标注地区' +
             (tagErrors.length ? ('（' + tagErrors[0] + '）') : '（接口未返回结果）') +
             '，可点「补全地区」重试。免费代理时效短（分钟级），启动浏览器时会再次实时验证。')
          : '免费代理时效短（分钟级），启动浏览器时会实时验证，失效自动更换/直连' };
    } catch (e) {
      logger.error('[代理池] 同步失败', { error: String(e) });
      return { ok: false, error: String(e) };
    }
  }
}

app.whenReady().then(async () => {
  try {
    await initComponents();
    setupIpc();
    createWindow();
    createTray();
    logger.info('指纹环境浏览器启动');
    // 重型初始化不阻塞窗口显示
    setTimeout(() => { initBackground().catch(e => logger && logger.warn('后台初始化失败', { err: String(e) })); }, 50);
  } catch (err) {
    logger.error('初始化失败', { err: String(err) });
    createWindow();
  }
});

// GPU 进程反复崩溃 → 自动记录并下次启动降级为软件渲染（默认保持硬件加速，界面才流畅）
let gpuCrashCount = 0;
app.on('child-process-gone', (event, details) => {
  try {
    if (!details || details.type !== 'GPU') return;
    if (details.reason === 'clean-exit') return;
    gpuCrashCount++;
    if (logger) logger.warn('GPU 进程异常退出', { reason: details.reason, exitCode: details.exitCode, count: gpuCrashCount });
    if (gpuCrashCount >= 2 && settingsStore) {
      const s = settingsStore.read('settings', {});
      if (!s.disableGpu) {
        s.disableGpu = true;
        settingsStore.write('settings', s);
        if (logger) logger.warn('GPU 连续异常，已设置下次启动禁用硬件加速（disableGpu=true）');
      }
    }
  } catch (e) {}
});

app.on('window-all-closed', (e) => { e.preventDefault(); });
app.on('before-quit', () => {
  if (manager) { try { manager.destroy(); } catch (e) {} }
  if (autoSyncTimer) { clearInterval(autoSyncTimer); autoSyncTimer = null; }
  if (healthCheckTimer) { clearInterval(healthCheckTimer); healthCheckTimer = null; }
  if (cdp) { for (const id of [...cdp.connections.keys()]) cdp.disconnect(id); }
  if (relay) { relay.closeAll().catch(() => {}); }
  if (launcher) launcher.closeAll();
  // 全局代理开启时，退出应用自动恢复系统代理（避免用户忘记关闭导致断网）
  if (globalProxyOn) {
    try { writeSystemProxy(false, ''); globalProxyOn = false; logger.info('退出时已恢复系统代理'); }
    catch (e) { logger.warn('退出时恢复系统代理失败', { err: String(e) }); }
  }
  if (proxyCore) { proxyCore.stop().catch(() => {}); }
});

/**
 * 默认代理池模板 — 真实可用代理 IP（已批量测试验证）
 * 测试方式：通过代理向 httpbin.org/ip 发送 HTTP 请求验证转发能力
 * 数据来源：GitHub TheSpeedX/PROXY-List + 实时测试筛选
 * 注意：免费代理时效性短，建议用户替换为自己的付费代理
 */
function getDefaultProxyPool() {
  const mk = (name, host, port, region, scheme) => ({
    name, host, port, scheme: scheme || 'http',
    username: '', password: '', note: '',
    source: 'ai', region, rotate: true
  });
  return [
    mk("代理-1 (CN-中国)", "115.239.234.43", 7302, "CN-中国", "http"),
    mk("代理-2 (CN-中国)", "122.246.3.210", 17981, "CN-中国", "http"),
    mk("代理-3 (CN-中国)", "219.151.186.169", 18255, "CN-中国", "http"),
    mk("代理-4 (US-美国)", "165.154.162.73", 8888, "US-美国", "http"),
    mk("代理-5 (US-美国)", "67.203.23.79", 8081, "US-美国", "http"),
    mk("代理-6 (US-美国)", "23.228.86.236", 8081, "US-美国", "http"),
    mk("代理-7 (US-美国)", "67.203.23.88", 8081, "US-美国", "http"),
    mk("代理-8 (US-美国)", "52.34.243.150", 8080, "US-美国", "http"),
    mk("代理-9 (US-美国)", "162.214.74.29", 3128, "US-美国", "http"),
    mk("代理-10 (US-美国)", "43.203.195.46", 80, "US-美国", "http"),
    mk("代理-11 (SG-新加坡)", "18.141.223.48", 3128, "SG-新加坡", "http"),
    mk("代理-12 (NL-荷兰)", "95.211.174.135", 3128, "NL-荷兰", "http"),
    mk("代理-13 (HK-香港)", "16.163.88.228", 80, "HK-香港", "http"),
    mk("代理-14 (US-美国)", "47.85.195.135", 1080, "US-美国", "http"),
    mk("代理-15 (US-美国)", "216.106.182.177", 3128, "US-美国", "http"),
    mk("代理-16 (US-美国)", "47.85.161.37", 3128, "US-美国", "http"),
    mk("代理-17 (TR-土耳其)", "195.174.160.80", 3310, "TR-土耳其", "http"),
    mk("代理-18 (RU-俄罗斯)", "94.78.67.171", 80, "RU-俄罗斯", "http"),
    mk("代理-19 (VN-越南)", "113.160.132.26", 8080, "VN-越南", "http"),
    mk("代理-20 (US-美国)", "108.181.123.113", 3128, "US-美国", "http"),
    mk("代理-21 (DE-德国)", "109.199.119.160", 80, "DE-德国", "http"),
    mk("代理-22 (RU-俄罗斯)", "178.212.144.7", 80, "RU-俄罗斯", "http"),
    mk("代理-23 (RU-俄罗斯)", "93.123.16.38", 80, "RU-俄罗斯", "http"),
    mk("代理-24 (TR-土耳其)", "85.105.172.161", 1453, "TR-土耳其", "http"),
    mk("代理-25 (TR-土耳其)", "78.189.149.151", 3310, "TR-土耳其", "http"),
    mk("代理-26 (TR-土耳其)", "95.9.67.158", 3310, "TR-土耳其", "http"),
    mk("代理-27 (FR-法国)", "185.135.69.34", 80, "FR-法国", "http"),
    mk("代理-28 (RU-俄罗斯)", "176.111.37.216", 39811, "RU-俄罗斯", "http"),
    mk("代理-29 (IN-印度)", "42.96.18.62", 1311, "IN-印度", "http"),
    mk("代理-30 (US-美国)", "185.191.239.248", 3128, "US-美国", "http"),
    mk("代理-31 (US-美国)", "172.110.220.36", 3128, "US-美国", "http"),
    mk("代理-33 (TR-土耳其)", "88.247.23.135", 3310, "TR-土耳其", "http"),
    mk("代理-34 (TR-土耳其)", "213.14.182.148", 3310, "TR-土耳其", "http"),
    mk("代理-35 (FR-法国)", "37.187.109.70", 10111, "FR-法国", "http"),
    mk("代理-36 (IR-伊朗)", "31.56.65.108", 80, "IR-伊朗", "http"),
    mk("代理-37 (CN-中国)", "61.158.175.38", 9002, "CN-中国", "http")
  ];
}
