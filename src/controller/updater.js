/**
 * updater.js — 自动更新后端（检查更新 / 下载 / 解压 / 覆盖源码 / 生成安装脚本）
 *
 * 设计约束：
 *   - 仅依赖 Node 内置模块，CommonJS，'use strict'，兼容 Windows。
 *   - 版本源有两个：GitHub Release（tag_name + 附件）与仓库 main 分支的 package.json。
 *     api.github.com / raw.githubusercontent.com 在部分网络下不可达，
 *     所以仓库版本先走 rawBase，失败再用 mirrorBase 拼接重试；两者任一成功即 ok。
 *   - 安装包在 Release 中使用英文附件名：
 *       browser-env-fingerprint-Setup-<version>.exe
 *       browser-env-fingerprint-Portable-<version>.exe
 *   - 源码更新只“覆盖”不删除，用户数据（mirage-data / chrome-profiles 等）永远不受影响。
 *   - 安装脚本为 UTF-8 无 BOM + `chcp 65001`，以便 cmd 正确解析含中文/空格的路径。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const DEFAULT_REPO = 'luo-sri/env-fingerprint';
const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_RAW_BASE = 'https://raw.githubusercontent.com';
const DEFAULT_MIRROR_BASE = 'https://gh-proxy.com/';
const DEFAULT_MIRRORS = ['https://gh-proxy.com/', 'https://ghfast.top/'];
const USER_AGENT = 'browser-env-fingerprint';
const INSTALLER_PREFIX = 'browser-env-fingerprint-Setup-';
const EXTRACT_TIMEOUT_MS = 120000;
const MAX_WAIT_ITERATIONS = 120; // 安装脚本等待旧进程退出的最大轮数（约 2~4 分钟）

// 源码覆盖时排除的目录/文件名（大小写不敏感，仅匹配路径中的单级名称）
const SOURCE_EXCLUDE_NAMES = Object.freeze([
  '.git', 'node_modules', 'dist', 'tmp', '.tmp', '.workbuddy',
  '_archive', 'mirage-data', 'chrome-profiles'
]);
const SOURCE_EXCLUDE_NAME_SET = new Set(SOURCE_EXCLUDE_NAMES.map(n => n.toLowerCase()));
const SOURCE_EXCLUDE_FILE_RE = /\.log$/i;

/* ============================== 版本比较 ============================== */

/**
 * 解析版本号字符串为可比较的结构。
 * 支持 `v` / `V` 前缀、`1.2.3` / `1.2` / `1` 形式、`-prerelease` 与 `+build`（构建元数据忽略）。
 *
 * @param {string} input 版本号
 * @returns {{nums: number[], prerelease: Array<string|number>}}
 * @throws {TypeError} 版本号为空或格式非法
 */
function parseVersion(input) {
  if (typeof input === 'number' && Number.isFinite(input)) input = String(input);
  if (typeof input !== 'string') throw new TypeError('版本号必须是字符串');
  let s = input.trim();
  if (!s) throw new TypeError('版本号不能为空');
  s = s.replace(/^[vV]\s*/, '');
  s = s.replace(/\+.*$/, ''); // 忽略构建元数据
  let prerelease = [];
  const dash = s.indexOf('-');
  if (dash !== -1) {
    const pre = s.slice(dash + 1);
    s = s.slice(0, dash);
    if (pre) prerelease = pre.split('.').map(p => (/^\d+$/.test(p) ? Number(p) : p));
  }
  if (!s) throw new TypeError(`无效的版本号: ${input}`);
  const nums = s.split('.').map(p => {
    if (!/^\d+$/.test(p)) throw new TypeError(`无效的版本号: ${input}`);
    return Number(p);
  });
  while (nums.length < 3) nums.push(0);
  return { nums, prerelease };
}

/** 按 semver 规则比较预发布标识（无预发布 > 有预发布；数字段按数值比较） */
function comparePrerelease(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = typeof x === 'number';
    const yn = typeof y === 'number';
    if (xn && yn) return x < y ? -1 : 1;
    if (xn && !yn) return -1; // 数字标识 < 字符串标识
    if (!xn && yn) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * 语义化版本比较。支持 `v` 前缀与 `1.2.3` 形式（`1.2` 等价 `1.2.0`，`2.10.0 > 2.9.0`）。
 *
 * @param {string} a 版本 A
 * @param {string} b 版本 B
 * @returns {-1|0|1} a < b 返回 -1，相等返回 0，a > b 返回 1
 * @throws {TypeError} 任一版本号非法
 */
function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  const len = Math.max(va.nums.length, vb.nums.length);
  for (let i = 0; i < len; i++) {
    const x = va.nums[i] || 0;
    const y = vb.nums[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return comparePrerelease(va.prerelease, vb.prerelease);
}

/**
 * 判断 latest 是否比 current 新。任一版本号非法时返回 false（不抛异常，便于 UI 直接调用）。
 *
 * @param {string} latest 远端最新版本
 * @param {string} current 当前版本
 * @returns {boolean}
 */
function isNewer(latest, current) {
  try {
    return compareVersions(latest, current) > 0;
  } catch (_) {
    return false;
  }
}

/**
 * 规范化版本号为不带 `v` 前缀的字符串；非法返回 ''。
 *
 * @param {*} raw
 * @returns {string}
 */
function normalizeVersion(raw) {
  if (raw == null) return '';
  let s = String(raw).trim();
  if (!s) return '';
  s = s.replace(/^[vV]\s*/, '').trim();
  try {
    parseVersion(s);
  } catch (_) {
    return '';
  }
  return s;
}

/* ============================== 网络请求（检查更新） ============================== */

function errMessage(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  return e.message ? String(e.message) : String(e);
}

/** 把镜像前缀与完整 URL 拼接：`https://gh-proxy.com/` + `https://github.com/...` */
function joinMirror(mirrorBase, targetUrl) {
  const base = String(mirrorBase || '');
  if (!base) return targetUrl;
  const normalized = base.endsWith('/') ? base : base + '/';
  return normalized + targetUrl;
}

/** 用 https/http 模块实现的最小 fetch（仅当运行环境没有全局 fetch 时兜底） */
function nodeFetch(url, opts = {}, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      return reject(new Error(`无效地址: ${url}`));
    }
    let mod = null;
    if (parsed.protocol === 'https:') mod = https;
    else if (parsed.protocol === 'http:') mod = http;
    if (!mod) return reject(new Error(`不支持的协议 ${parsed.protocol}: ${url}`));

    const req = mod.request(parsed, {
      method: opts.method || 'GET',
      headers: opts.headers || {}
    }, (res) => {
      const status = res.statusCode || 0;
      const location = res.headers && res.headers.location;
      if ([301, 302, 303, 307, 308].indexOf(status) !== -1 && location) {
        try { res.resume(); } catch (_) {}
        if (redirectsLeft <= 0) return reject(new Error(`重定向次数过多: ${url}`));
        let nextUrl;
        try {
          nextUrl = new URL(String(location), url).href;
        } catch (_) {
          return reject(new Error(`无效的重定向地址: ${location}`));
        }
        return resolve(nodeFetch(nextUrl, opts, redirectsLeft - 1));
      }
      const MAX_BYTES = 5 * 1024 * 1024;
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) {
          try { req.destroy(); } catch (_) {}
          return reject(new Error(`响应过大: ${url}`));
        }
        chunks.push(c);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: status >= 200 && status < 300,
          status,
          text: async () => body,
          json: async () => JSON.parse(body)
        });
      });
      res.on('error', (e) => reject(e));
    });
    req.on('error', (e) => reject(e));
    if (opts.signal) {
      const onAbort = () => { try { req.destroy(new Error('请求已中止')); } catch (_) {} };
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => { try { opts.signal.removeEventListener('abort', onAbort); } catch (_) {} });
      }
    }
    req.end();
  });
}

/** 默认 fetch：优先全局 fetch，否则回退 nodeFetch */
function defaultFetch(url, opts) {
  if (typeof globalThis.fetch === 'function') return globalThis.fetch(url, opts);
  return nodeFetch(url, opts);
}

/** 从 Response 对象/兼容 mock 中读取文本 */
function readBodyText(res) {
  if (res == null) return '';
  if (typeof res === 'string') return res;
  if (typeof res.text === 'function') return res.text();
  if (typeof res.json === 'function') {
    return Promise.resolve(res.json()).then(v => JSON.stringify(v));
  }
  if (typeof res.body === 'string') return res.body;
  return '';
}

/**
 * GET 一个 URL 并返回文本。支持注入 fetchImpl、AbortController 超时与 Promise.race 兜底超时。
 *
 * @param {string} url
 * @param {{fetchImpl?: Function, timeoutMs?: number, headers?: Object}} [opts]
 * @returns {Promise<string>}
 */
async function fetchText(url, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : defaultFetch;
  const headers = Object.assign({ 'User-Agent': USER_AGENT }, opts.headers || {});
  const controller = typeof AbortController === 'function' ? new AbortController() : null;

  let timer = null;
  let timedOut = false;
  let rejectTimeout = null;
  const timeoutPromise = new Promise((_, reject) => { rejectTimeout = reject; });
  // 注意：不要 unref() 超时 timer，否则在纯 CLI（无其它活跃句柄）下事件循环会提前退出，
  // 等待超时的 Promise 永远悬空；timer 在 finally 中一定被 clearTimeout。
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      if (controller) { try { controller.abort(); } catch (_) {} }
      rejectTimeout(new Error(`请求超时（${timeoutMs}ms）: ${url}`));
    }, timeoutMs);
  }

  try {
    let reqPromise;
    try {
      reqPromise = Promise.resolve().then(() => fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller ? controller.signal : undefined,
        redirect: 'follow'
      }));
    } catch (e) {
      reqPromise = Promise.reject(e);
    }
    reqPromise.catch(() => {}); // 超时后迟到的 rejection 不产生 unhandledRejection

    const res = await Promise.race([reqPromise, timeoutPromise]);
    const status = res && typeof res.status === 'number' ? res.status : 200;
    const ok = res && res.ok === true
      ? true
      : (res && res.ok === false ? false : (status >= 200 && status < 300));
    if (!ok || status < 200 || status >= 300) {
      throw new Error(`HTTP ${status}: ${url}`);
    }
    const bodyPromise = Promise.resolve()
      .then(() => readBodyText(res))
      .then(v => (typeof v === 'string' ? v : String(v == null ? '' : v)));
    bodyPromise.catch(() => {});
    return await Promise.race([bodyPromise, timeoutPromise]);
  } catch (e) {
    const msg = errMessage(e);
    if (timedOut || msg.indexOf(url) !== -1) {
      throw (e instanceof Error ? e : new Error(msg));
    }
    throw new Error(`${msg}（${url}）`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** GET 并解析 JSON */
async function fetchJson(url, opts) {
  const text = await fetchText(url, opts);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`响应不是有效的 JSON: ${errMessage(e)}`);
  }
}

/** 解析 GitHub Release 响应为内部结构；缺少版本号时抛错 */
function normalizeRelease(data) {
  const rawAssets = Array.isArray(data.assets) ? data.assets : [];
  const assets = [];
  for (const a of rawAssets) {
    if (!a || typeof a !== 'object') continue;
    const name = typeof a.name === 'string' ? a.name : '';
    const url = typeof a.browser_download_url === 'string'
      ? a.browser_download_url
      : (typeof a.browserDownloadUrl === 'string' ? a.browserDownloadUrl : '');
    if (!name || !url) continue;
    const size = Number(a.size);
    const digest = typeof a.digest === 'string' ? a.digest.trim() : (typeof a.sha256 === 'string' ? 'sha256:' + a.sha256.trim() : '');
    const asset = { name, browser_download_url: url, size: Number.isFinite(size) ? size : 0 };
    if (digest) asset.digest = digest; // 仅在有值时附加，兼容既有 Release 数据结构断言
    assets.push(asset);
  }

  let version = normalizeVersion(data.tag_name);
  if (!version) version = normalizeVersion(data.name);
  if (!version) {
    // 兜底：从附件名里推断版本（例如 browser-env-fingerprint-Setup-2.5.0.exe）
    for (const a of assets) {
      const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(a.name);
      if (m) {
        const v = normalizeVersion(m[1]);
        if (v) { version = v; break; }
      }
    }
  }
  if (!version) throw new Error('release 缺少有效的 tag_name / 版本号');

  const htmlUrl = typeof data.html_url === 'string'
    ? data.html_url
    : (typeof data.htmlUrl === 'string' ? data.htmlUrl : null);

  return {
    version,
    notes: typeof data.body === 'string' ? data.body : '',
    htmlUrl,
    publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
    assets
  };
}

/**
 * 检查更新。
 *
 * 1. GET `{apiBase}/repos/{repo}/releases/latest`（解析 tag_name / body / html_url / assets）。
 * 2. GET `{rawBase}/{repo}/main/package.json` 取 main 分支版本；失败则用
 *    `{mirrorBase}{rawUrl}` 重试一次。
 * 3. 任一成功即 `ok:true`；`latestVersion` 取两者较大值，`assets` 用 release 的；
 *    `hasUpdate = isNewer(latestVersion, currentVersion)`；`source` 为 'release' | 'repo' | 'both'。
 *    全部失败返回 `{ok:false, error}`，不抛异常。
 *
 * @param {object} [opts]
 * @param {string} [opts.currentVersion='0.0.0'] 当前版本
 * @param {string} [opts.repo='luo-sri/env-fingerprint'] GitHub 仓库 owner/name
 * @param {number} [opts.timeoutMs=8000] 单次请求超时（毫秒）
 * @param {Function} [opts.fetchImpl] 注入的 fetch 实现（测试用）
 * @param {string} [opts.apiBase='https://api.github.com']
 * @param {string} [opts.rawBase='https://raw.githubusercontent.com']
 * @param {string} [opts.mirrorBase='https://gh-proxy.com/']
 * @returns {Promise<{
 *   ok: boolean, repo: string, currentVersion: string, latestVersion: string|null,
 *   releaseVersion: string|null, repoVersion: string|null, hasUpdate: boolean,
 *   source: 'release'|'repo'|'both'|null, notes: string, htmlUrl: string|null,
 *   publishedAt: string|null, assets: Array<{name:string,browser_download_url:string,size:number}>,
 *   errors: string[], error?: string
 * }>}
 */
async function checkForUpdate(opts = {}) {
  const o = opts || {};
  const repo = String(o.repo || DEFAULT_REPO).replace(/^\/+|\/+$/g, '');
  const currentVersion = o.currentVersion == null || o.currentVersion === ''
    ? '0.0.0'
    : String(o.currentVersion).trim();
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 8000;
  const fetchImpl = typeof o.fetchImpl === 'function' ? o.fetchImpl : undefined;
  const apiBase = String(o.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const rawBase = String(o.rawBase || DEFAULT_RAW_BASE).replace(/\/+$/, '');
  const mirrorBase = o.mirrorBase === undefined ? DEFAULT_MIRROR_BASE : String(o.mirrorBase || '');

  // 1) GitHub Release
  let release = null;
  let releaseError = null;
  try {
    const url = `${apiBase}/repos/${repo}/releases/latest`;
    const data = await fetchJson(url, {
      fetchImpl,
      timeoutMs,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' }
    });
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('release 响应不是 JSON 对象');
    }
    release = normalizeRelease(data);
  } catch (e) {
    releaseError = `release: ${errMessage(e)}`;
  }

  // 2) 仓库 main 分支 package.json（raw 失败走镜像）
  let repoVersion = null;
  let repoError = null;
  {
    const rawUrl = `${rawBase}/${repo}/main/package.json`;
    const urls = [rawUrl];
    if (mirrorBase) {
      const mirrored = joinMirror(mirrorBase, rawUrl);
      if (mirrored !== rawUrl) urls.push(mirrored);
    }
    const attemptErrors = [];
    for (const url of urls) {
      try {
        const data = await fetchJson(url, {
          fetchImpl,
          timeoutMs,
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }
        });
        const v = data && typeof data === 'object' ? normalizeVersion(data.version) : '';
        if (!v) throw new Error('package.json 缺少有效的 version 字段');
        repoVersion = v;
        break;
      } catch (e) {
        attemptErrors.push(`${url} → ${errMessage(e)}`);
      }
    }
    if (!repoVersion) repoError = `repo: ${attemptErrors.join(' | ')}`;
  }

  const errors = [releaseError, repoError].filter(Boolean);

  if (!release && !repoVersion) {
    return {
      ok: false,
      repo,
      currentVersion,
      latestVersion: null,
      releaseVersion: null,
      repoVersion: null,
      hasUpdate: false,
      source: null,
      notes: '',
      htmlUrl: null,
      publishedAt: null,
      assets: [],
      errors,
      error: `检查更新失败：${errors.join('；') || '未知错误'}`
    };
  }

  const releaseVersion = release ? release.version : null;
  let latestVersion;
  let source;
  if (releaseVersion && repoVersion) {
    latestVersion = compareVersions(releaseVersion, repoVersion) >= 0 ? releaseVersion : repoVersion;
    source = 'both';
  } else if (releaseVersion) {
    latestVersion = releaseVersion;
    source = 'release';
  } else {
    latestVersion = repoVersion;
    source = 'repo';
  }

  return {
    ok: true,
    repo,
    currentVersion,
    latestVersion,
    releaseVersion,
    repoVersion,
    hasUpdate: isNewer(latestVersion, currentVersion),
    source,
    notes: release ? release.notes : '',
    htmlUrl: release ? release.htmlUrl : null,
    publishedAt: release ? release.publishedAt : null,
    assets: release ? release.assets : [],
    errors
  };
}

/* ============================== 安装包附件 ============================== */

/**
 * 生成 Release 中安装包的英文附件名：`browser-env-fingerprint-Setup-<version>.exe`
 *
 * @param {string} version
 * @returns {string}
 * @throws {TypeError} version 非法
 */
function installerAssetName(version) {
  const v = normalizeVersion(version);
  if (!v) throw new TypeError('installerAssetName: 缺少有效的 version');
  return `${INSTALLER_PREFIX}${v}.exe`;
}

/**
 * 从 release.assets 里挑安装包附件：
 *   1. 名称匹配 `/Setup.*\.exe$/i` 且包含 version；
 *   2. 找不到时放宽为任意 `/Setup.*\.exe$/i`；
 *   3. 仍找不到返回 null。
 *
 * @param {{assets?: Array}|Array} release Release 对象（或其 assets 数组）
 * @param {string} [version] 目标版本（可带 v 前缀）
 * @returns {{name:string, browser_download_url:string, size?:number}|null}
 */
function pickInstallerAsset(release, version) {
  const assets = Array.isArray(release)
    ? release
    : (release && Array.isArray(release.assets) ? release.assets : []);
  const named = assets.filter(a => a && typeof a.name === 'string' && a.name.trim());
  if (!named.length) return null;

  const setup = named.filter(a => /Setup.*\.exe$/i.test(a.name.trim()));
  if (!setup.length) return null;

  const v = normalizeVersion(version);
  if (v) {
    const want = `${INSTALLER_PREFIX}${v}.exe`.toLowerCase();
    const exact = setup.find(a => a.name.trim().toLowerCase() === want);
    if (exact) return exact;
    const lowerV = v.toLowerCase();
    const withVer = setup.find(a => a.name.toLowerCase().indexOf(lowerV) !== -1);
    if (withVer) return withVer;
  }
  return setup[0];
}

/**
 * 返回可预测的安装包下载地址：
 * `https://github.com/{repo}/releases/download/v{version}/browser-env-fingerprint-Setup-{version}.exe`
 *
 * @param {{repo?: string, version: string, assetName?: string}} opts
 * @returns {string}
 * @throws {TypeError} 缺少有效 version
 */
function installerDownloadUrl(opts = {}) {
  const o = opts || {};
  const repo = String(o.repo || DEFAULT_REPO).replace(/^\/+|\/+$/g, '');
  const version = normalizeVersion(o.version);
  if (!version) throw new TypeError('installerDownloadUrl: 缺少有效的 version');
  const assetName = o.assetName ? String(o.assetName) : installerAssetName(version);
  return `https://github.com/${repo}/releases/download/v${version}/${assetName}`;
}

/* ============================== 文件下载 ============================== */

/**
 * 下载单个 URL 到 partPath（内部函数）：跟随重定向（最多 maxRedirects 次）、
 * 空闲超时、进度回调。成功 resolve `{size}`，失败 reject（partPath 由调用方清理）。
 *
 * @param {string} initialUrl
 * @param {string} partPath
 * @param {{timeoutMs?: number, maxRedirects?: number, onProgress?: Function}} opts
 * @returns {Promise<{size: number}>}
 */
function downloadOnce(initialUrl, partPath, opts) {
  return new Promise((resolve, reject) => {
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
    const maxRedirects = opts.maxRedirects == null ? 5 : Math.max(0, Number(opts.maxRedirects) || 0);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    let settled = false;
    let fd = null;
    let activeReq = null;
    let activeRes = null;
    let idleTimer = null;
    let currentUrl = initialUrl;
    let redirects = 0;
    let received = 0;
    let total = 0;
    let lastProgressAt = 0;

    const clearIdleTimer = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };
    const armIdleTimer = () => {
      clearIdleTimer();
      if (!(timeoutMs > 0)) return;
      idleTimer = setTimeout(() => {
        finish(new Error(`下载超时（${timeoutMs}ms 无数据）: ${currentUrl}`));
      }, timeoutMs); // 不 unref：timer 在 finish 中一定被清理
    };
    const emitProgress = (final) => {
      if (!onProgress) return;
      const now = Date.now();
      if (!final && now - lastProgressAt < 120) return;
      lastProgressAt = now;
      let percent;
      if (total > 0) percent = Math.max(0, Math.min(100, Math.round((received / total) * 100)));
      else percent = final && received > 0 ? 100 : 0;
      try {
        onProgress({ received, total, percent });
      } catch (_) { /* 回调异常不影响下载 */ }
    };
    const closeFd = () => {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
        fd = null;
      }
    };
    function finish(err, size) {
      if (settled) return;
      settled = true;
      clearIdleTimer();
      closeFd();
      if (err) {
        if (activeRes) { try { activeRes.destroy(); } catch (_) {} }
        if (activeReq) { try { activeReq.destroy(); } catch (_) {} }
        reject(err);
        return;
      }
      received = size;
      if (total === 0 && size > 0) total = size; // 无 Content-Length 时，完成事件补全 total
      emitProgress(true);
      resolve({ size });
    }

    function handleResponse(req, res) {
      if (settled) {
        try { res.resume(); } catch (_) {}
        return;
      }
      activeRes = res;
      const status = res.statusCode || 0;
      const location = res.headers && res.headers.location;

      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        try { res.resume(); } catch (_) {}
        if (!location) return finish(new Error(`HTTP ${status} 缺少 Location: ${currentUrl}`));
        if (redirects >= maxRedirects) {
          return finish(new Error(`重定向次数超过上限（${maxRedirects}）: ${initialUrl}`));
        }
        redirects += 1;
        let nextUrl;
        try {
          nextUrl = new URL(String(location), currentUrl).href;
        } catch (_) {
          return finish(new Error(`无效的重定向地址: ${location}`));
        }
        activeRes = null;
        open(nextUrl);
        return;
      }

      if (status !== 200) {
        try { res.resume(); } catch (_) {}
        return finish(new Error(`HTTP ${status}: ${currentUrl}`));
      }

      const declared = parseInt(res.headers['content-length'], 10);
      total = Number.isFinite(declared) && declared > 0 ? declared : 0;
      received = 0;
      try {
        fd = fs.openSync(partPath, 'w');
      } catch (e) {
        try { res.destroy(); } catch (_) {}
        return finish(e);
      }
      armIdleTimer();
      emitProgress(false);

      res.on('data', (chunk) => {
        if (settled) return;
        armIdleTimer();
        try {
          let off = 0;
          while (off < chunk.length) {
            off += fs.writeSync(fd, chunk, off, chunk.length - off);
          }
        } catch (e) {
          try { res.destroy(); } catch (_) {}
          return finish(e);
        }
        received += chunk.length;
        emitProgress(false);
      });
      res.on('end', () => {
        if (settled) return;
        if (res.complete === false) {
          return finish(new Error(`下载连接提前关闭: ${currentUrl}`));
        }
        if (total > 0 && received !== total) {
          return finish(new Error(`下载不完整（收到 ${received} / 应为 ${total} 字节）: ${currentUrl}`));
        }
        finish(null, received);
      });
      res.on('error', (e) => finish(e));
      res.on('aborted', () => finish(new Error(`下载连接被中止: ${currentUrl}`)));
      res.on('close', () => {
        if (!settled && res.complete === false) {
          finish(new Error(`下载连接提前关闭: ${currentUrl}`));
        }
      });
    }

    function open(targetUrl) {
      if (settled) return;
      currentUrl = targetUrl;
      let parsed;
      try {
        parsed = new URL(targetUrl);
      } catch (_) {
        return finish(new Error(`无效的下载地址: ${targetUrl}`));
      }
      let mod = null;
      if (parsed.protocol === 'https:') mod = https;
      else if (parsed.protocol === 'http:') mod = http;
      if (!mod) return finish(new Error(`不支持的下载协议 ${parsed.protocol}: ${targetUrl}`));

      armIdleTimer();
      let req;
      try {
        req = mod.request(parsed, {
          method: 'GET',
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'application/octet-stream, */*',
            'Accept-Encoding': 'identity'
          }
        }, (res) => handleResponse(req, res));
      } catch (e) {
        return finish(e);
      }
      activeReq = req;
      req.on('error', (e) => {
        finish(new Error(`下载请求失败: ${errMessage(e)}（${currentUrl}）`));
      });
      req.end();
    }

    open(initialUrl);
  });
}

/**
 * 下载文件到 destPath。
 *
 * - 跟随重定向（最多 5 次）；先写 `${destPath}.part`，校验通过后 rename 到目标路径；
 * - 自动创建目标目录；
 * - 主 URL 失败时依次尝试 `mirrorBase + url`（镜像前缀拼接原始完整 URL）；
 * - 非 200、空文件或小于 `minBytes` 均抛错；全部候选失败时抛出的 Error 带 `attempts` 数组。
 *
 * @param {string} url 主下载地址（通常是 GitHub Releases 的 browser_download_url）
 * @param {string} destPath 目标文件路径
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=60000] 无数据空闲超时（毫秒）
 * @param {(p: {received:number, total:number, percent:number}) => void} [opts.onProgress]
 * @param {string[]} [opts.mirrors=['https://gh-proxy.com/','https://ghfast.top/']]
 * @param {number} [opts.minBytes=0] 最小文件大小（字节），小于则视为失败
 * @param {number} [opts.maxRedirects=5]
 * @returns {Promise<{path: string, size: number}>}
 */
async function downloadFile(url, destPath, opts = {}) {
  if (!url || typeof url !== 'string') throw new TypeError('downloadFile: url 必填');
  if (!destPath || typeof destPath !== 'string') throw new TypeError('downloadFile: destPath 必填');
  const o = opts || {};
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 60000;
  const mirrors = o.mirrors === undefined ? DEFAULT_MIRRORS : (Array.isArray(o.mirrors) ? o.mirrors : []);
  const minBytes = Number(o.minBytes) > 0 ? Number(o.minBytes) : 0;
  const maxRedirects = o.maxRedirects == null ? 5 : o.maxRedirects;
  const onProgress = typeof o.onProgress === 'function' ? o.onProgress : null;

  const target = path.resolve(destPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const partPath = `${target}.part`;

  const candidates = [];
  for (const u of [url, ...mirrors.filter(Boolean).map(m => joinMirror(m, url))]) {
    if (candidates.indexOf(u) === -1) candidates.push(u);
  }

  const attempts = [];
  for (const candidate of candidates) {
    try {
      try { fs.unlinkSync(partPath); } catch (_) {}
      const r = await downloadOnce(candidate, partPath, { timeoutMs, maxRedirects, onProgress });
      if (!(r.size > 0)) throw new Error(`下载内容为空: ${candidate}`);
      if (minBytes > 0 && r.size < minBytes) {
        throw new Error(`文件过小（${r.size} < ${minBytes} 字节）: ${candidate}`);
      }
      fs.renameSync(partPath, target);
      return { path: target, size: r.size };
    } catch (e) {
      attempts.push(`${candidate} → ${errMessage(e)}`);
      try { fs.unlinkSync(partPath); } catch (_) {}
    }
  }

  const err = new Error(`下载失败（已尝试 ${candidates.length} 个地址）: ${attempts.join(' | ')}`);
  err.attempts = attempts;
  throw err;
}

/* ============================== 更新包完整性校验 ============================== */

function normalizeDigest(digest) {
  if (!digest) return '';
  let d = String(digest).trim().toLowerCase();
  if (d.startsWith('sha256:')) d = d.slice(7);
  return /^[a-f0-9]{64}$/.test(d) ? d : '';
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(filePath);
    st.on('error', reject);
    st.on('data', (c) => h.update(c));
    st.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 校验下载完成的更新包：
 * - 若 Release 资产带 digest（GitHub 现在会返回 sha256:...）则必须 SHA-256 完全一致；
 * - 始终校验文件大小（asset.size > 0 时）；
 * - 缺少 digest 时降级为仅大小校验（verified: 'size'），不阻断旧 Release 更新。
 */
async function verifyDownloadedAsset(filePath, asset) {
  const a = asset || {};
  let st;
  try { st = fs.statSync(filePath); } catch (e) { return { ok: false, error: '更新包文件不存在' }; }
  if (!st.isFile() || st.size <= 0) return { ok: false, error: '更新包为空或不是文件' };
  const expectedSize = Number(a.size) || 0;
  if (expectedSize > 0 && st.size !== expectedSize) {
    return { ok: false, error: '更新包大小不一致（期望 ' + expectedSize + ' 字节，实际 ' + st.size + ' 字节）', expectedSize, actualSize: st.size };
  }
  const expectedDigest = normalizeDigest(a.digest || a.sha256);
  if (!expectedDigest) return { ok: true, verified: 'size', size: st.size, digest: '' };
  const actual = await sha256File(filePath);
  if (actual !== expectedDigest) {
    return { ok: false, error: '更新包 SHA-256 校验失败（可能下载不完整或被篡改），已拒绝安装', expected: expectedDigest, actual, size: st.size };
  }
  return { ok: true, verified: 'sha256', size: st.size, digest: actual };
}

/* ============================== 解压 / 源码覆盖 ============================== */

/** PowerShell 单引号字符串转义 */
function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** 定位可用的 powershell.exe（优先 System32 绝对路径，回退 PATH） */
function resolvePowerShell() {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const full = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    if (fs.existsSync(full)) return full;
  } catch (_) {}
  return 'powershell.exe';
}

/** 在 destDir 中找解压后的顶层目录：若只有一个可见顶层目录则返回它，否则返回 destDir */
function findExtractedRoot(destDir) {
  let entries;
  try {
    entries = fs.readdirSync(destDir, { withFileTypes: true });
  } catch (_) {
    return destDir;
  }
  const visible = entries.filter(e => e.name !== '__MACOSX' && e.name !== '.DS_Store');
  if (visible.length === 1 && visible[0].isDirectory()) {
    return path.join(destDir, visible[0].name);
  }
  return destDir;
}

/**
 * 用 PowerShell `Expand-Archive` 解压 zip（execFileSync，windowsHide:true，超时 120s）。
 *
 * @param {string} zipPath zip 文件路径
 * @param {string} destDir 解压目标目录（自动创建）
 * @returns {string} 解压后的顶层目录路径（若只有一个顶层目录则返回该目录，否则返回 destDir）
 * @throws {Error} zip 不存在 / PowerShell 解压失败
 */
function extractZip(zipPath, destDir) {
  if (!zipPath) throw new TypeError('extractZip: zipPath 必填');
  if (!destDir) throw new TypeError('extractZip: destDir 必填');
  const zip = path.resolve(String(zipPath));
  const dest = path.resolve(String(destDir));
  if (!fs.existsSync(zip) || !fs.statSync(zip).isFile()) {
    throw new Error(`压缩包不存在: ${zip}`);
  }
  fs.mkdirSync(dest, { recursive: true });

  const script = `$ErrorActionPreference = 'Stop'; `
    + `Expand-Archive -LiteralPath ${psQuote(zip)} -DestinationPath ${psQuote(dest)} -Force`;
  try {
    execFileSync(resolvePowerShell(), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script
    ], {
      windowsHide: true,
      timeout: EXTRACT_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (e) {
    const stderr = e && e.stderr ? String(e.stderr).trim() : '';
    const stdout = e && e.stdout ? String(e.stdout).trim() : '';
    const reason = e && e.code === 'ETIMEDOUT'
      ? `解压超时（${EXTRACT_TIMEOUT_MS}ms）`
      : (stderr || stdout || errMessage(e));
    throw new Error(`解压失败（${zip}）: ${reason}`);
  }
  return findExtractedRoot(dest);
}

/** Windows 下规范化为小写比较路径 */
function normPathKey(p) {
  const resolved = path.resolve(String(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** stagingDir 安全性检查：避免 rmSync 误删 appRoot、盘符根、用户主目录、系统临时目录或更新包本身 */
function isUnsafeStagingDir(stagingDir, appRoot, zipPath) {
  const s = normPathKey(stagingDir);
  const a = normPathKey(appRoot);
  const z = normPathKey(zipPath);
  const parsed = path.parse(path.resolve(stagingDir));
  const rootKey = normPathKey(parsed.root);
  if (s === rootKey) return true;
  if (s === a) return true;
  if (a.startsWith(s.endsWith(path.sep) ? s : s + path.sep)) return true; // staging 是 appRoot 的祖先
  if (s === normPathKey(os.homedir())) return true;
  const tmpRoot = normPathKey(os.tmpdir());
  if (s === tmpRoot || tmpRoot.startsWith(s.endsWith(path.sep) ? s : s + path.sep)) return true;
  if (z.startsWith(s.endsWith(path.sep) ? s : s + path.sep)) return true; // 更新包位于 staging 内
  return false;
}

/** 是否排除源码包内的某个条目 */
function isExcludedSourceEntry(name, isDir) {
  const lower = String(name).toLowerCase();
  if (SOURCE_EXCLUDE_NAME_SET.has(lower)) return true;
  if (!isDir && SOURCE_EXCLUDE_FILE_RE.test(lower)) return true;
  return false;
}

/** 递归复制目录内容并覆盖同名文件（不删除目标端多余文件），counter.copied 统计复制文件数 */
function copySourceTree(srcDir, destDir, counter) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      if (isExcludedSourceEntry(entry.name, true)) continue;
      copySourceTree(srcPath, destPath, counter);
    } else if (entry.isFile()) {
      if (isExcludedSourceEntry(entry.name, false)) continue;
      fs.copyFileSync(srcPath, destPath); // 覆盖已存在文件
      counter.copied += 1;
    }
    // 其它类型（符号链接等）忽略
  }
}

/**
 * 准备源码更新：解压 zip 到 stagingDir，定位顶层目录并校验 package.json，
 * 然后把源码文件递归覆盖到 appRoot（排除 .git / node_modules / dist / tmp / .tmp /
 * .workbuddy / _archive / mirage-data / chrome-profiles 以及 *.log）。
 * 只覆盖不删除，用户数据与 appRoot 中额外的文件不受影响。
 *
 * 注意：会先清空 stagingDir 再解压，因此 stagingDir 必须是专用临时目录；
 * 若 stagingDir 指向 appRoot / 盘符根 / 用户主目录 / 系统临时目录根，则拒绝执行。
 *
 * @param {object} opts
 * @param {string} opts.zipPath 更新包（zip）
 * @param {string} opts.appRoot 应用源码根目录（覆盖目标）
 * @param {string} [opts.stagingDir] 解压暂存目录（默认在系统临时目录下新建）
 * @returns {{ok: true, copied: number, topDir: string, version: string|null}
 *          | {ok: false, copied: 0, topDir: null, error: string}}
 */
function prepareSourceUpdate(opts = {}) {
  const o = opts || {};
  const fail = (error) => ({
    ok: false,
    copied: 0,
    topDir: null,
    error: errMessage(error)
  });
  try {
    const zipPath = o.zipPath ? path.resolve(String(o.zipPath)) : '';
    const appRoot = o.appRoot ? path.resolve(String(o.appRoot)) : '';
    const stagingDir = o.stagingDir
      ? path.resolve(String(o.stagingDir))
      : path.join(os.tmpdir(), `bef-update-staging-${process.pid}-${Date.now()}`);

    if (!zipPath) return fail('缺少 zipPath');
    if (!appRoot) return fail('缺少 appRoot');
    if (!fs.existsSync(zipPath) || !fs.statSync(zipPath).isFile()) {
      return fail(`更新包不存在: ${zipPath}`);
    }
    if (!fs.existsSync(appRoot) || !fs.statSync(appRoot).isDirectory()) {
      return fail(`应用目录不存在: ${appRoot}`);
    }
    if (isUnsafeStagingDir(stagingDir, appRoot, zipPath)) {
      return fail(`stagingDir 不安全（不能是 appRoot / 盘符根 / 用户主目录 / 系统临时目录根，或包含更新包）: ${stagingDir}`);
    }

    // 清理旧暂存并解压
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    fs.mkdirSync(stagingDir, { recursive: true });
    const topDir = extractZip(zipPath, stagingDir);
    if (!topDir || !fs.existsSync(topDir) || !fs.statSync(topDir).isDirectory()) {
      return fail('解压失败：未找到解压目录');
    }

    // 定位顶层 package.json（若顶层目录不对，再向下找一层单一目录）
    let sourceRoot = topDir;
    let pkgPath = path.join(sourceRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      const subDirs = fs.readdirSync(sourceRoot, { withFileTypes: true })
        .filter(e => e.isDirectory() && !isExcludedSourceEntry(e.name, true));
      if (subDirs.length === 1) {
        const nested = path.join(sourceRoot, subDirs[0].name);
        if (fs.existsSync(path.join(nested, 'package.json'))) {
          sourceRoot = nested;
          pkgPath = path.join(sourceRoot, 'package.json');
        }
      }
    }
    if (!fs.existsSync(pkgPath) || !fs.statSync(pkgPath).isFile()) {
      return fail(`更新包顶层缺少 package.json（${topDir}）`);
    }
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (e) {
      return fail(`package.json 解析失败: ${errMessage(e)}`);
    }
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
      return fail('package.json 内容无效');
    }
    if (normPathKey(sourceRoot) === normPathKey(appRoot)) {
      return fail('解压目录与 appRoot 相同，拒绝覆盖');
    }

    const counter = { copied: 0 };
    copySourceTree(sourceRoot, appRoot, counter);
    return {
      ok: true,
      copied: counter.copied,
      topDir,
      version: normalizeVersion(pkg.version) || null
    };
  } catch (e) {
    return fail(e);
  }
}

/* ============================== 安装脚本 ============================== */

/** 校验并返回非空字符串路径 */
function requirePath(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`buildInstallerScript: ${name} 必填`);
  }
  if (/["\r\n]/.test(value)) {
    throw new TypeError(`buildInstallerScript: ${name} 不能包含双引号或换行`);
  }
  return value;
}

/** 批处理双引号内路径转义：`%` → `%%`（避免被当成变量展开） */
function escapeBatchPath(p) {
  return String(p).replace(/%/g, '%%');
}

/**
 * 生成 Windows `.cmd` 静默安装脚本并写入 scriptPath。
 *
 * 脚本流程（pid 有效时）：
 *   循环 `tasklist /FI "PID eq <pid>" | find "<pid>"` 等待旧进程退出
 *   → `start "" /wait "<installerPath>" /S`（NSIS 静默安装）
 *   → `start "" "<appExePath>"`（重新启动应用）
 *   → `(goto) 2>nul & del "%~f0"`（停止读取脚本并自删除，退出码 0）。
 *
 * 文件编码为 UTF-8 无 BOM，首部执行 `chcp 65001`，可正确处理含中文/空格的路径。
 * 路径中的 `%` 会转义为 `%%`。`pid` 为空/0 时跳过等待循环直接安装。
 *
 * @param {object} opts
 * @param {string} opts.installerPath 安装包 exe 路径
 * @param {string} opts.appExePath 安装后要启动的应用 exe 路径
 * @param {number|null} [opts.pid] 需要等待退出的旧进程 PID
 * @param {string} opts.scriptPath 生成的 .cmd 路径
 * @returns {string} scriptPath
 */
function buildInstallerScript(opts = {}) {
  const o = opts || {};
  const installerPath = requirePath(o.installerPath, 'installerPath');
  const appExePath = requirePath(o.appExePath, 'appExePath');
  const scriptPath = requirePath(o.scriptPath, 'scriptPath');

  let pidNum = 0;
  if (o.pid != null && o.pid !== '') {
    pidNum = Number(o.pid);
    if (!Number.isInteger(pidNum) || pidNum < 0) {
      throw new TypeError('buildInstallerScript: pid 必须是非负整数（0 表示不等待）');
    }
  }

  const installerArg = escapeBatchPath(installerPath);
  const appArg = escapeBatchPath(appExePath);

  const lines = [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal EnableExtensions DisableDelayedExpansion',
    'rem browser-env-fingerprint auto-update installer (auto-generated)'
  ];

  if (pidNum > 0) {
    lines.push(
      `rem Wait for the running app (PID ${pidNum}) to exit, max ${MAX_WAIT_ITERATIONS} rounds`,
      'set "WAIT_SECONDS=0"',
      ':waitloop',
      `tasklist /FI "PID eq ${pidNum}" 2>nul | find "${pidNum}" >nul`,
      'if errorlevel 1 goto :install',
      'set /a WAIT_SECONDS+=1',
      `if %WAIT_SECONDS% GEQ ${MAX_WAIT_ITERATIONS} goto :install`,
      // timeout 在无控制台输入时会立即失败（errorlevel 125），此时用 ping 兜底延时约 2 秒
      'timeout /t 1 /nobreak >nul 2>nul || ping -n 2 127.0.0.1 >nul',
      'goto :waitloop',
      '',
      ':install'
    );
  }

  lines.push(
    `start "" /wait "${installerArg}" /S`,
    `start "" "${appArg}"`,
    // 自删除：`(goto)` 先让 cmd 立即停止逐行读取本脚本（否则删掉后 cmd 再读下一行会报
    // "The batch file cannot be found." 且退出码 1），再 del 自身；错误输出静默。
    `(goto) 2>nul & del "%~f0"`
  );
  lines.push('');

  const absScript = path.resolve(scriptPath);
  fs.mkdirSync(path.dirname(absScript), { recursive: true });
  fs.writeFileSync(absScript, lines.join('\r\n'), 'utf8'); // UTF-8 无 BOM
  return scriptPath;
}

/**
 * 以 detached + hidden + 忽略 stdio 的方式启动安装脚本并 unref，不阻塞当前进程退出。
 *
 * @param {string} scriptPath buildInstallerScript 生成的 .cmd 路径
 * @param {{spawnImpl?: Function, cmdExe?: string}} [opts] 可注入 spawn 实现（测试用）
 * @returns {import('child_process').ChildProcess} 子进程句柄（已 unref）
 */
function spawnInstallerScript(scriptPath, opts = {}) {
  if (typeof scriptPath !== 'string' || !scriptPath.trim()) {
    throw new TypeError('spawnInstallerScript: scriptPath 必填');
  }
  const o = opts || {};
  const spawnImpl = typeof o.spawnImpl === 'function' ? o.spawnImpl : spawn;
  const cmdExe = o.cmdExe || 'cmd.exe';
  const child = spawnImpl(cmdExe, ['/c', scriptPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

/* ============================== WinExe 更新执行器（无命令行窗口方案） ============================== */

const DEFAULT_WAIT_TIMEOUT_MS = 30000;
const DEFAULT_INSTALL_TIMEOUT_MS = 300000;

/** 校验单个 job 字段值：非空、无换行（防止行式配置注入） */
function checkJobValue(value, name, allowEmpty) {
  if (value == null || (typeof value !== 'string' && typeof value !== 'number')) {
    if (allowEmpty) return '';
    throw new TypeError(`更新任务参数 ${name} 缺失`);
  }
  const s = String(value);
  if (!allowEmpty && !s.trim()) throw new TypeError(`更新任务参数 ${name} 不能为空`);
  if (/[\r\n]/.test(s)) throw new TypeError(`更新任务参数 ${name} 不能包含换行`);
  return s;
}

/**
 * 生成更新执行器的 UTF-8 键值对任务文件内容（纯函数，供校验与单测）。
 */
function buildUpdateJobContent(opts = {}) {
  const o = opts || {};
  const mode = String(o.mode || '').trim();
  if (mode !== 'installer' && mode !== 'portable') {
    throw new TypeError('更新任务 mode 必须为 installer 或 portable');
  }
  let pid = 0;
  if (o.pid != null && o.pid !== '') {
    pid = Number(o.pid);
    if (!Number.isInteger(pid) || pid < 0) throw new TypeError('更新任务 pid 必须是非负整数');
  }
  const waitTimeoutMs = o.waitTimeoutMs != null ? Number(o.waitTimeoutMs) : DEFAULT_WAIT_TIMEOUT_MS;
  const installTimeoutMs = o.installTimeoutMs != null ? Number(o.installTimeoutMs) : DEFAULT_INSTALL_TIMEOUT_MS;
  if (!Number.isInteger(waitTimeoutMs) || waitTimeoutMs < 0) throw new TypeError('waitTimeoutMs 必须是非负整数');
  if (!Number.isInteger(installTimeoutMs) || installTimeoutMs < 0) throw new TypeError('installTimeoutMs 必须是非负整数');

  const kv = [
    ['mode', mode],
    ['pid', String(pid)],
    ['waitTimeoutMs', String(waitTimeoutMs)],
    ['installTimeoutMs', String(installTimeoutMs)],
    ['logPath', checkJobValue(o.logPath, 'logPath', true)],
    ['failTitle', o.failTitle != null ? checkJobValue(o.failTitle, 'failTitle', true) : '自动更新未完成'],
    ['failMsgExit', o.failMsgExit != null ? checkJobValue(o.failMsgExit, 'failMsgExit', true) : '安装程序返回非零退出码：'],
    ['failMsgManual', o.failMsgManual != null ? checkJobValue(o.failMsgManual, 'failMsgManual', true) : '你可以稍后手动运行已下载的安装包完成安装：'],
    ['failMsgTimeout', o.failMsgTimeout != null ? checkJobValue(o.failMsgTimeout, 'failMsgTimeout', true) : '静默安装等待超时，你可以手动运行安装包：'],
    ['failMsgPortable', o.failMsgPortable != null ? checkJobValue(o.failMsgPortable, 'failMsgPortable', true) : '便携版替换文件失败，新版本文件保留在：'],
    ['failMsgMissing', o.failMsgMissing != null ? checkJobValue(o.failMsgMissing, 'failMsgMissing', true) : '未找到已下载的安装包：']
  ];

  if (mode === 'installer') {
    kv.push(['installerPath', checkJobValue(o.installerPath, 'installerPath')]);
    kv.push(['appExePath', checkJobValue(o.appExePath, 'appExePath')]);
    if (o.installerExtraArgs != null && String(o.installerExtraArgs).trim() !== '') {
      kv.push(['installerExtraArgs', checkJobValue(o.installerExtraArgs, 'installerExtraArgs', false)]);
    }
  } else {
    kv.push(['newExePath', checkJobValue(o.newExePath, 'newExePath')]);
    kv.push(['targetExePath', checkJobValue(o.targetExePath, 'targetExePath')]);
    kv.push(['appExePath', checkJobValue(o.appExePath || o.targetExePath, 'appExePath')]);
  }

  const cleanups = Array.isArray(o.cleanupPaths) ? o.cleanupPaths.slice(0, 20) : [];
  cleanups.forEach((p, i) => {
    kv.push(['cleanupFile' + i, checkJobValue(p, 'cleanupPaths[' + i + ']', false)]);
  });

  return kv.map(([k, v]) => k + '=' + v).join('\r\n') + '\r\n';
}

/** 将更新任务写入 job 文件（UTF-8 无 BOM），返回绝对路径 */
function writeUpdateJobFile(opts = {}) {
  const o = opts || {};
  const jobPath = path.resolve(checkJobValue(o.jobPath, 'jobPath'));
  const content = buildUpdateJobContent(o);
  fs.mkdirSync(path.dirname(jobPath), { recursive: true });
  fs.writeFileSync(jobPath, content, 'utf8');
  return jobPath;
}

/**
 * 确保 WinExe 更新执行器已编译到 runtimeDir/mirage-update-runner.exe（按源码哈希缓存，只编译一次）。
 * 使用 Windows 自带 .NET Framework Add-Type 编译为 WindowsApplication（GUI 子系统，零控制台窗口）。
 */
function ensureUpdateRunner(runtimeDir, opts = {}) {
  if (typeof runtimeDir !== 'string' || !runtimeDir.trim()) {
    throw new TypeError('ensureUpdateRunner: runtimeDir 必填');
  }
  const { buildUpdateRunnerCSharp } = require('../shared/update-runner-cs');
  const crypto = require('crypto');
  const csSrc = buildUpdateRunnerCSharp();
  const hash = crypto.createHash('sha256').update(csSrc, 'ascii').digest('hex');

  const dir = path.resolve(runtimeDir);
  fs.mkdirSync(dir, { recursive: true });
  const exePath = path.join(dir, 'mirage-update-runner.exe');
  const csPath = path.join(dir, 'update-runner.cs');
  const stampPath = path.join(dir, 'update-runner.stamp');
  const psPath = path.join(dir, 'compile-update-runner.ps1');

  let stamp = '';
  try { stamp = fs.readFileSync(stampPath, 'utf8').trim(); } catch (_) {}
  if (stamp === hash && fs.existsSync(exePath) && fs.statSync(exePath).size > 0) {
    return exePath;
  }

  fs.writeFileSync(csPath, csSrc, 'ascii');
  // PowerShell 脚本写 UTF-8 BOM，保证含中文的临时/数据目录路径在 Windows PowerShell 5 下正确解码
  const ps = [
    'param([string]$CsPath, [string]$OutExe)',
    "$ErrorActionPreference = 'Stop'",
    "$dir = Split-Path $OutExe",
    "$tmpExe = Join-Path $dir ('mirage-update-runner-build-' + $PID + '.exe')",
    'if (Test-Path $tmpExe) { Remove-Item $tmpExe -Force }',
    'Add-Type -Path $CsPath -OutputAssembly $tmpExe -OutputType WindowsApplication -ReferencedAssemblies System, System.Core, System.Windows.Forms',
    'try { Move-Item $tmpExe $OutExe -Force -ErrorAction Stop } catch { if (-not (Test-Path $OutExe)) { throw } }',
    ''
  ].join('\r\n');
  fs.writeFileSync(psPath, '\ufeff' + ps, 'utf8');

  const psImpl = (opts && typeof opts.execFileSyncImpl === 'function') ? opts.execFileSyncImpl : execFileSync;
  const r = psImpl(resolvePowerShell(), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', psPath, '-CsPath', csPath, '-OutExe', exePath
  ], { encoding: 'utf8', timeout: 30000, windowsHide: true });

  if (!fs.existsSync(exePath) || fs.statSync(exePath).size === 0) {
    const errText = (r && (r.stderr || r.stdout)) || 'unknown';
    throw new Error('更新执行器编译失败: ' + String(errText).slice(0, 300));
  }
  try { fs.writeFileSync(stampPath, hash, 'utf8'); } catch (_) {}
  return exePath;
}

/**
 * 启动 WinExe 更新执行器（detached 脱离父进程 Job 独立存活；目标本身是 GUI 子系统程序，永不创建控制台窗口）。
 * @param {string} runnerExePath ensureUpdateRunner 返回的执行器路径
 * @param {string} jobPath writeUpdateJobFile 生成的任务文件路径
 * @param {{spawnImpl?: Function}} [opts] 可注入 spawn 实现（测试用）
 */
function spawnUpdateRunner(runnerExePath, jobPath, opts = {}) {
  if (typeof runnerExePath !== 'string' || !runnerExePath.trim()) {
    throw new TypeError('spawnUpdateRunner: runnerExePath 必填');
  }
  if (typeof jobPath !== 'string' || !jobPath.trim()) {
    throw new TypeError('spawnUpdateRunner: jobPath 必填');
  }
  const spawnImpl = (opts && typeof opts.spawnImpl === 'function') ? opts.spawnImpl : spawn;
  const child = spawnImpl(runnerExePath, [jobPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

module.exports = {
  // 版本比较
  compareVersions,
  isNewer,
  // 检查更新
  checkForUpdate,
  // 安装包
  installerAssetName,
  pickInstallerAsset,
  installerDownloadUrl,
  // 下载
  downloadFile,
  verifyDownloadedAsset,
  sha256File,
  normalizeDigest,
  // 解压 / 源码覆盖
  extractZip,
  prepareSourceUpdate,
  // 旧批处理脚本（已废弃不再被主流程调用，仅保留导出兼容）
  buildInstallerScript,
  spawnInstallerScript,
  // WinExe 更新执行器
  buildUpdateJobContent,
  writeUpdateJobFile,
  ensureUpdateRunner,
  spawnUpdateRunner,
  // 常量
  DEFAULT_REPO,
  DEFAULT_MIRRORS,
  SOURCE_EXCLUDE_NAMES
};
