'use strict';
/**
 * updater.js 单元测试（不联网：GitHub 请求全部用 mock fetchImpl；下载只用 127.0.0.1 本地环回服务）
 *
 * 运行：node --test tests/unit/updater.test.js
 *
 * 覆盖点：
 *   - compareVersions / isNewer（v 前缀、补零、2.10.0 > 2.9.0、预发布版本）
 *   - checkForUpdate：release 更新 / 仓库 main 更新 / 镜像重试 / 单边成功 / 全部失败 / 超时
 *   - pickInstallerAsset / installerDownloadUrl / installerAssetName
 *   - downloadFile：重定向（相对/多级）、进度、自动建目录、镜像兜底、非 200、minBytes、超时
 *   - extractZip / prepareSourceUpdate：真实 zip（PowerShell Compress-Archive 生成），
 *     验证覆盖源码、不删用户数据、排除目录与 *.log 不落地、错误路径不破坏用户目录
 *   - buildInstallerScript：脚本内容/顺序/编码/转义，并真实用 cmd 执行一次验证中文路径与自删除
 *   - spawnInstallerScript：detached + hidden + unref（注入 fake spawn）
 */
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');

const updater = require('../../src/controller/updater');
const {
  compareVersions,
  isNewer,
  checkForUpdate,
  pickInstallerAsset,
  installerDownloadUrl,
  installerAssetName,
  downloadFile,
  extractZip,
  prepareSourceUpdate,
  buildInstallerScript,
  spawnInstallerScript,
  DEFAULT_REPO,
  DEFAULT_MIRRORS,
  SOURCE_EXCLUDE_NAMES
} = updater;

const IS_WIN = process.platform === 'win32';

/** 探测 PowerShell 是否可用（不可用时相关用例自动 skip） */
const HAS_PS = IS_WIN && (() => {
  try {
    const r = spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'],
      { windowsHide: true, timeout: 20000, encoding: 'utf8' }
    );
    return r.status === 0;
  } catch (_) {
    return false;
  }
})();

/* ============================== 测试辅助 ============================== */

const tempDirs = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* 忽略清理失败 */ }
  }
});

/** 在 root 下创建（含父目录）并写入文本文件 */
function writeAt(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** 用 PowerShell Compress-Archive 生成 zip（仅 Windows + PowerShell 用例使用） */
function compressZip(sourceDir, zipPath) {
  const script = `$ErrorActionPreference = 'Stop'; Compress-Archive -Path ${psQuote(path.join(sourceDir, '*'))} `
    + `-DestinationPath ${psQuote(zipPath)} -Force`;
  execFileSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script
  ], { windowsHide: true, timeout: 60000, stdio: 'pipe' });
}

/** 简易 Response 模拟（供 checkForUpdate 的 fetchImpl 注入） */
function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data)
  };
}

/** 构造 GitHub Release 响应体（与仓库实际附件命名一致） */
function makeRelease(version, extra = {}) {
  const downloadBase = `https://github.com/${DEFAULT_REPO}/releases/download/v${version}`;
  return {
    tag_name: `v${version}`,
    name: `浏览器环境指纹插件 v${version}`,
    body: `## v${version}\n- 修复若干问题\n- 新增若干功能`,
    html_url: `https://github.com/${DEFAULT_REPO}/releases/tag/v${version}`,
    published_at: '2026-12-20T10:00:00Z',
    assets: [
      { name: 'latest.yml', browser_download_url: `${downloadBase}/latest.yml`, size: 321 },
      {
        name: `browser-env-fingerprint-Setup-${version}.exe`,
        browser_download_url: `${downloadBase}/browser-env-fingerprint-Setup-${version}.exe`,
        size: 123456789
      },
      {
        name: `browser-env-fingerprint-Portable-${version}.exe`,
        browser_download_url: `${downloadBase}/browser-env-fingerprint-Portable-${version}.exe`,
        size: 98765432
      }
    ],
    ...extra
  };
}

/** 启动仅监听 127.0.0.1 的临时 HTTP 服务 */
function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((res) => {
          try {
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          } catch (_) { /* 忽略 */ }
          server.close(() => res());
        })
      });
    });
  });
}

/* ============================== 1. 版本比较 ============================== */

test('compareVersions: 语义化比较（v 前缀 / 补零 / 多位数字 / 预发布）', () => {
  assert.strictEqual(compareVersions('1.2.3', '1.2.3'), 0);
  assert.strictEqual(compareVersions('1.2.3', '1.2.4'), -1);
  assert.strictEqual(compareVersions('1.2.4', '1.2.3'), 1);
  assert.strictEqual(compareVersions('v2.5.0', '2.4.6'), 1);
  assert.strictEqual(compareVersions('2.4.6', 'v2.4.6'), 0);
  assert.strictEqual(compareVersions('V2.4.6', '2.4.6'), 0);
  assert.strictEqual(compareVersions('v2.4.6', '2.4.10'), -1);
  assert.strictEqual(compareVersions('2.10.0', '2.9.0'), 1);
  assert.strictEqual(compareVersions('2.9.0', '2.10.0'), -1);
  assert.strictEqual(compareVersions('1.2', '1.2.0'), 0);
  assert.strictEqual(compareVersions('1.2.0', '1.2'), 0);
  assert.strictEqual(compareVersions('1', '1.0.0'), 0);
  assert.strictEqual(compareVersions('2.5.0+build.7', '2.5.0'), 0);
  // 预发布 < 正式版；数字段按数值比较；段数少的小
  assert.strictEqual(compareVersions('2.5.0-beta.1', '2.5.0'), -1);
  assert.strictEqual(compareVersions('2.5.0', '2.5.0-rc.1'), 1);
  assert.strictEqual(compareVersions('2.5.0-beta.2', '2.5.0-beta.10'), -1);
  assert.strictEqual(compareVersions('2.5.0-alpha', '2.5.0-beta'), -1);
  assert.strictEqual(compareVersions('2.5.0-beta', '2.5.0-beta.1'), -1);
  assert.strictEqual(compareVersions('2.5.0-beta.1', '2.5.0-beta.1'), 0);
  // 非法输入抛 TypeError
  assert.throws(() => compareVersions('abc', '1.0.0'), TypeError);
  assert.throws(() => compareVersions('1.0.0', ''), TypeError);
  assert.throws(() => compareVersions(null, '1.0.0'), TypeError);
  assert.throws(() => compareVersions('1.x.0', '1.0.0'), TypeError);
});

test('isNewer: 仅当 latest > current 返回 true，非法输入返回 false 不抛异常', () => {
  assert.strictEqual(isNewer('2.5.0', '2.4.6'), true);
  assert.strictEqual(isNewer('v2.5.0', 'v2.4.6'), true);
  assert.strictEqual(isNewer('2.10.0', '2.9.0'), true);
  assert.strictEqual(isNewer('2.4.6', '2.4.6'), false);
  assert.strictEqual(isNewer('2.4.5', '2.4.6'), false);
  assert.strictEqual(isNewer('2.5.0-beta.1', '2.5.0'), false);
  assert.strictEqual(isNewer('2.5.0', '2.5.0-beta.1'), true);
  assert.strictEqual(isNewer('bad-version', '2.4.6'), false);
  assert.strictEqual(isNewer('2.5.0', 'not-a-version'), false);
  assert.strictEqual(isNewer(null, '2.4.6'), false);
  assert.strictEqual(isNewer('2.5.0', undefined), false);
});

/* ============================== 2. checkForUpdate ============================== */

test('checkForUpdate: Release 更新（2.5.0 > 2.4.6）→ source=both，notes/htmlUrl/assets 取自 release', async () => {
  const calls = [];
  const release = makeRelease('2.5.0');
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url === 'https://api.github.com/repos/luo-sri/env-fingerprint/releases/latest') return jsonResponse(release);
    if (url === 'https://raw.githubusercontent.com/luo-sri/env-fingerprint/main/package.json') {
      return jsonResponse({ name: 'browser-env-fingerprint-plugin', version: '2.4.6' });
    }
    throw new Error('unexpected url: ' + url);
  };

  const r = await checkForUpdate({ currentVersion: '2.4.6', fetchImpl });

  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.repo, 'luo-sri/env-fingerprint');
  assert.strictEqual(r.currentVersion, '2.4.6');
  assert.strictEqual(r.hasUpdate, true);
  assert.strictEqual(r.latestVersion, '2.5.0');
  assert.strictEqual(r.releaseVersion, '2.5.0');
  assert.strictEqual(r.repoVersion, '2.4.6');
  assert.strictEqual(r.source, 'both');
  assert.strictEqual(r.notes, release.body);
  assert.strictEqual(r.htmlUrl, release.html_url);
  assert.strictEqual(r.publishedAt, release.published_at);
  assert.strictEqual(r.assets.length, 3);
  assert.deepStrictEqual(r.assets[1], {
    name: 'browser-env-fingerprint-Setup-2.5.0.exe',
    browser_download_url: 'https://github.com/luo-sri/env-fingerprint/releases/download/v2.5.0/browser-env-fingerprint-Setup-2.5.0.exe',
    size: 123456789
  });
  assert.deepStrictEqual(r.errors, []);

  // 请求地址与请求头
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].url, 'https://api.github.com/repos/luo-sri/env-fingerprint/releases/latest');
  assert.strictEqual(calls[0].opts.headers['User-Agent'], 'browser-env-fingerprint');
  assert.strictEqual(calls[0].opts.headers.Accept, 'application/vnd.github+json');
  assert.strictEqual(calls[1].url, 'https://raw.githubusercontent.com/luo-sri/env-fingerprint/main/package.json');
  assert.strictEqual(calls[1].opts.headers['User-Agent'], 'browser-env-fingerprint');
});

test('checkForUpdate: 仓库 main 版本更新（2.10.0 > 2.9.0）→ latestVersion 取两者较大值，assets 仍用 release', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/releases/latest')) return jsonResponse(makeRelease('2.9.0'));
    if (url.endsWith('/main/package.json')) return jsonResponse({ version: '2.10.0' });
    throw new Error('unexpected url: ' + url);
  };
  const r = await checkForUpdate({ currentVersion: '2.9.0', fetchImpl });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.latestVersion, '2.10.0');
  assert.strictEqual(r.releaseVersion, '2.9.0');
  assert.strictEqual(r.repoVersion, '2.10.0');
  assert.strictEqual(r.source, 'both');
  assert.strictEqual(r.hasUpdate, true);
  assert.ok(r.assets.some(a => a.name === 'browser-env-fingerprint-Setup-2.9.0.exe'));
  assert.ok(r.assets.some(a => a.name === 'browser-env-fingerprint-Portable-2.9.0.exe'));
});

test('checkForUpdate: release 成功但仓库 raw 与镜像都失败 → ok=true，source=release', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/releases/latest')) return jsonResponse(makeRelease('2.5.0'));
    return { ok: false, status: 404, text: async () => 'not found' };
  };
  const r = await checkForUpdate({ currentVersion: '2.4.6', fetchImpl });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.source, 'release');
  assert.strictEqual(r.latestVersion, '2.5.0');
  assert.strictEqual(r.releaseVersion, '2.5.0');
  assert.strictEqual(r.repoVersion, null);
  assert.strictEqual(r.hasUpdate, true);
  assert.strictEqual(r.assets.length, 3);
  assert.strictEqual(r.errors.length, 1);
  assert.match(r.errors[0], /repo/);
  assert.deepStrictEqual(calls, [
    'https://api.github.com/repos/luo-sri/env-fingerprint/releases/latest',
    'https://raw.githubusercontent.com/luo-sri/env-fingerprint/main/package.json',
    'https://gh-proxy.com/https://raw.githubusercontent.com/luo-sri/env-fingerprint/main/package.json'
  ]);
});

test('checkForUpdate: release 失败（404）+ 仓库 main 成功 → source=repo，assets 为空', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/releases/latest')) {
      return { ok: false, status: 404, text: async () => '{"message":"Not Found"}' };
    }
    if (url.endsWith('/main/package.json')) {
      // 只实现 json() 的 mock 也应可用
      return { ok: true, status: 200, json: async () => ({ version: 'v2.5.0' }) };
    }
    throw new Error('不应继续请求镜像: ' + url);
  };
  const r = await checkForUpdate({ currentVersion: '2.4.6', timeoutMs: 3000, fetchImpl });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.source, 'repo');
  assert.strictEqual(r.latestVersion, '2.5.0');
  assert.strictEqual(r.releaseVersion, null);
  assert.strictEqual(r.repoVersion, '2.5.0');
  assert.strictEqual(r.hasUpdate, true);
  assert.deepStrictEqual(r.assets, []);
  assert.strictEqual(r.notes, '');
  assert.strictEqual(r.htmlUrl, null);
  assert.strictEqual(r.errors.length, 1);
  assert.match(r.errors[0], /release/);
});

test('checkForUpdate: 仓库 raw 失败后用镜像重试成功（自定义 repo / apiBase / rawBase / mirrorBase）', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === 'https://api.example.test/repos/foo/bar/releases/latest') {
      return jsonResponse({
        tag_name: 'v2.5.0',
        body: 'notes',
        html_url: 'https://github.com/foo/bar/releases/tag/v2.5.0',
        assets: []
      });
    }
    if (url === 'https://raw.example.test/foo/bar/main/package.json') throw new Error('ECONNRESET');
    if (url === 'https://mirror.example.test/https://raw.example.test/foo/bar/main/package.json') {
      return jsonResponse({ version: '2.5.0' });
    }
    throw new Error('unexpected url: ' + url);
  };
  const r = await checkForUpdate({
    currentVersion: '2.4.6',
    repo: 'foo/bar',
    fetchImpl,
    apiBase: 'https://api.example.test/',
    rawBase: 'https://raw.example.test/',
    mirrorBase: 'https://mirror.example.test' // 无尾斜杠应自动补齐
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.repo, 'foo/bar');
  assert.strictEqual(r.source, 'both');
  assert.strictEqual(r.repoVersion, '2.5.0');
  assert.strictEqual(r.latestVersion, '2.5.0');
  assert.deepStrictEqual(r.errors, []);
  assert.deepStrictEqual(calls, [
    'https://api.example.test/repos/foo/bar/releases/latest',
    'https://raw.example.test/foo/bar/main/package.json',
    'https://mirror.example.test/https://raw.example.test/foo/bar/main/package.json'
  ]);
});

test('checkForUpdate: release 与仓库全部失败 → 返回 {ok:false, error} 且不抛异常', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error('网络不可用');
  };
  const r = await checkForUpdate({ currentVersion: '2.4.6', fetchImpl });
  assert.strictEqual(calls, 3, 'release + raw + 镜像 共 3 次尝试');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.hasUpdate, false);
  assert.strictEqual(r.latestVersion, null);
  assert.strictEqual(r.releaseVersion, null);
  assert.strictEqual(r.repoVersion, null);
  assert.strictEqual(r.source, null);
  assert.deepStrictEqual(r.assets, []);
  assert.strictEqual(typeof r.error, 'string');
  assert.match(r.error, /网络不可用/);
  assert.strictEqual(r.errors.length, 2);
});

test('checkForUpdate: 当前版本等于 / 高于最新版本 → hasUpdate=false', async () => {
  const makeFetch = (releaseVer, repoVer) => async (url) => {
    if (url.endsWith('/releases/latest')) return jsonResponse(makeRelease(releaseVer));
    return jsonResponse({ version: repoVer });
  };
  const same = await checkForUpdate({ currentVersion: '2.5.0', fetchImpl: makeFetch('2.5.0', '2.5.0') });
  assert.strictEqual(same.ok, true);
  assert.strictEqual(same.latestVersion, '2.5.0');
  assert.strictEqual(same.hasUpdate, false);

  const prefixed = await checkForUpdate({ currentVersion: 'v2.5.0', fetchImpl: makeFetch('2.5.0', '2.5.0') });
  assert.strictEqual(prefixed.hasUpdate, false);

  const ahead = await checkForUpdate({ currentVersion: '2.6.0', fetchImpl: makeFetch('2.5.0', '2.5.0') });
  assert.strictEqual(ahead.ok, true);
  assert.strictEqual(ahead.hasUpdate, false);
});

test('checkForUpdate: tag_name 缺失时从安装包附件名推断版本', async () => {
  const rel = makeRelease('2.5.0');
  delete rel.tag_name;
  delete rel.name;
  const fetchImpl = async (url) => {
    if (url.endsWith('/releases/latest')) return jsonResponse(rel);
    throw new Error('offline');
  };
  const r = await checkForUpdate({ currentVersion: '2.4.6', fetchImpl });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.releaseVersion, '2.5.0');
  assert.strictEqual(r.latestVersion, '2.5.0');
  assert.strictEqual(r.hasUpdate, true);
});

test('checkForUpdate: fetch 永不返回时按 timeoutMs 结束并返回 ok:false', async () => {
  const hang = () => new Promise(() => {});
  const t0 = Date.now();
  const r = await checkForUpdate({ currentVersion: '2.4.6', timeoutMs: 40, fetchImpl: hang });
  const elapsed = Date.now() - t0;
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.hasUpdate, false);
  assert.match(r.error, /超时/);
  assert.ok(elapsed >= 80 && elapsed < 3000, `超时应约 3×40ms，实际 ${elapsed}ms`);
});

/* ============================== 3. 安装包附件 ============================== */

test('pickInstallerAsset: 命中对应版本的 Setup 附件（支持 v 前缀与 assets 数组）', () => {
  const rel = makeRelease('2.5.0');
  const asset = pickInstallerAsset(rel, '2.5.0');
  assert.ok(asset);
  assert.strictEqual(asset.name, 'browser-env-fingerprint-Setup-2.5.0.exe');
  assert.strictEqual(
    asset.browser_download_url,
    `https://github.com/${DEFAULT_REPO}/releases/download/v2.5.0/browser-env-fingerprint-Setup-2.5.0.exe`
  );
  assert.strictEqual(pickInstallerAsset(rel, 'v2.5.0').name, 'browser-env-fingerprint-Setup-2.5.0.exe');
  assert.strictEqual(pickInstallerAsset(rel.assets, '2.5.0').name, 'browser-env-fingerprint-Setup-2.5.0.exe');
});

test('pickInstallerAsset: 多版本并存优先目标版本，不匹配时放宽为任意 Setup', () => {
  const assets = [
    { name: 'browser-env-fingerprint-Portable-2.5.0.exe', browser_download_url: 'u-portable', size: 2 },
    { name: 'browser-env-fingerprint-Setup-2.4.6.exe', browser_download_url: 'u-setup-246', size: 3 },
    { name: 'browser-env-fingerprint-Setup-2.5.0.exe', browser_download_url: 'u-setup-250', size: 4 }
  ];
  assert.strictEqual(pickInstallerAsset({ assets }, '2.5.0').browser_download_url, 'u-setup-250');
  // 目标版本没有对应附件 → 放宽为任意 /Setup.*\.exe$/
  assert.strictEqual(pickInstallerAsset({ assets }, '2.5.1').browser_download_url, 'u-setup-246');
  // 大写扩展名也识别
  const upper = [{ name: 'Browser-Env-Fingerprint-Setup-2.5.0.EXE', browser_download_url: 'u-upper', size: 5 }];
  assert.strictEqual(pickInstallerAsset({ assets: upper }, '2.5.0').browser_download_url, 'u-upper');
});

test('pickInstallerAsset: 无 Setup 附件 / 空输入返回 null', () => {
  assert.strictEqual(pickInstallerAsset(null, '2.5.0'), null);
  assert.strictEqual(pickInstallerAsset(undefined, '2.5.0'), null);
  assert.strictEqual(pickInstallerAsset({ assets: [] }, '2.5.0'), null);
  const assets = [
    { name: 'browser-env-fingerprint-Portable-2.5.0.exe', browser_download_url: 'u1', size: 1 },
    { name: 'browser-env-fingerprint-Setup-2.5.0.exe.blockmap', browser_download_url: 'u2', size: 2 },
    { name: 'latest.yml', browser_download_url: 'u3', size: 3 }
  ];
  assert.strictEqual(pickInstallerAsset({ assets }, '2.5.0'), null);
});

test('installerDownloadUrl / installerAssetName: 生成可预测的英文附件地址', () => {
  const expected = 'https://github.com/luo-sri/env-fingerprint/releases/download/v2.5.0/browser-env-fingerprint-Setup-2.5.0.exe';
  assert.strictEqual(installerDownloadUrl({ version: '2.5.0' }), expected);
  assert.strictEqual(installerDownloadUrl({ repo: DEFAULT_REPO, version: 'v2.5.0' }), expected);
  assert.strictEqual(
    installerDownloadUrl({ repo: 'someone/fork', version: '1.2.3' }),
    'https://github.com/someone/fork/releases/download/v1.2.3/browser-env-fingerprint-Setup-1.2.3.exe'
  );
  assert.strictEqual(installerAssetName('v2.5.0'), 'browser-env-fingerprint-Setup-2.5.0.exe');
  assert.throws(() => installerDownloadUrl({}), TypeError);
  assert.throws(() => installerDownloadUrl({ version: 'abc' }), TypeError);
  assert.throws(() => installerAssetName(''), TypeError);
  // 可预测地址与 Release 附件实际地址一致
  const rel = makeRelease('2.5.0');
  assert.strictEqual(pickInstallerAsset(rel, '2.5.0').browser_download_url, installerDownloadUrl({ version: '2.5.0' }));
});

/* ============================== 4. downloadFile（本地环回 HTTP） ============================== */

test('downloadFile: 跟随多级/相对重定向、自动建目录、上报进度、覆盖旧文件且不留 .part', async () => {
  const tmp = makeTmp('upd-dl-');
  const payload = Buffer.alloc(256 * 1024 + 77);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;

  const seen = [];
  const srv = await startServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/start') {
      res.writeHead(302, { Location: '/hop' });
      res.end();
      return;
    }
    if (req.url === '/hop') {
      res.writeHead(301, { Location: 'final.bin' }); // 相对地址：/final.bin
      res.end();
      return;
    }
    if (req.url === '/final.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const dest = path.join(tmp, '新建 目录', 'nested', 'setup.exe');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'old-content');

    const events = [];
    const r = await downloadFile(`${srv.base}/start`, dest, {
      mirrors: [],
      timeoutMs: 5000,
      onProgress: (p) => events.push({ ...p })
    });

    assert.strictEqual(r.path, path.resolve(dest));
    assert.strictEqual(r.size, payload.length);
    assert.deepStrictEqual(fs.readFileSync(dest), payload, '旧文件应被新内容覆盖');
    assert.strictEqual(fs.existsSync(dest + '.part'), false);
    assert.deepStrictEqual(seen, ['/start', '/hop', '/final.bin']);

    assert.ok(events.length >= 2, '至少应有开始与完成两次进度回调');
    assert.strictEqual(events[0].received, 0);
    const last = events[events.length - 1];
    assert.strictEqual(last.received, payload.length);
    assert.strictEqual(last.total, payload.length);
    assert.strictEqual(last.percent, 100);
    for (const ev of events) {
      assert.ok(ev.received >= 0 && ev.received <= payload.length);
      assert.ok(ev.total === payload.length || ev.total === 0);
      assert.ok(ev.percent >= 0 && ev.percent <= 100);
    }
  } finally {
    await srv.close();
  }
});

test('downloadFile: 主地址失败（500）后自动改用镜像前缀重试并成功', async () => {
  const tmp = makeTmp('upd-dl-');
  const body = Buffer.from('mirror-download-ok-中文内容');
  const seen = [];
  const srv = await startServer((req, res) => {
    seen.push(req.url);
    if (req.url.startsWith('/proxy/')) {
      res.writeHead(200, { 'Content-Length': String(body.length) });
      res.end(body);
      return;
    }
    if (req.url === '/primary.bin') {
      res.writeHead(500);
      res.end('server error');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const dest = path.join(tmp, 'sub', 'setup.exe');
    const r = await downloadFile(`${srv.base}/primary.bin`, dest, {
      mirrors: [`${srv.base}/proxy/`],
      timeoutMs: 5000
    });
    assert.strictEqual(r.path, path.resolve(dest));
    assert.strictEqual(r.size, body.length);
    assert.deepStrictEqual(fs.readFileSync(dest), body);
    assert.strictEqual(fs.existsSync(dest + '.part'), false);
    assert.deepStrictEqual(seen, ['/primary.bin', `/proxy/${srv.base}/primary.bin`]);
  } finally {
    await srv.close();
  }
});

test('downloadFile: 非 200 抛错，不留下目标文件与 .part', async () => {
  const tmp = makeTmp('upd-dl-');
  const srv = await startServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('nope');
  });
  try {
    const dest = path.join(tmp, 'nested', 'missing.exe');
    await assert.rejects(
      downloadFile(`${srv.base}/missing.exe`, dest, { mirrors: [], timeoutMs: 5000 }),
      /HTTP 404/
    );
    assert.strictEqual(fs.existsSync(dest), false);
    assert.strictEqual(fs.existsSync(dest + '.part'), false);
  } finally {
    await srv.close();
  }
});

test('downloadFile: 文件小于 minBytes 抛错并清理；未设 minBytes 时小文件可正常下载', async () => {
  const tmp = makeTmp('upd-dl-');
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Length': '3' });
    res.end('abc');
  });
  try {
    const bad = path.join(tmp, 'bad.exe');
    await assert.rejects(
      downloadFile(`${srv.base}/small`, bad, { mirrors: [], timeoutMs: 5000, minBytes: 10 }),
      /过小/
    );
    assert.strictEqual(fs.existsSync(bad), false);
    assert.strictEqual(fs.existsSync(bad + '.part'), false);

    const ok = path.join(tmp, 'ok.bin');
    const r = await downloadFile(`${srv.base}/small`, ok, { mirrors: [], timeoutMs: 5000 });
    assert.strictEqual(r.size, 3);
    assert.strictEqual(fs.readFileSync(ok, 'utf8'), 'abc');
  } finally {
    await srv.close();
  }
});

test('downloadFile: 重定向最多 5 次，超过上限抛错', async () => {
  const tmp = makeTmp('upd-dl-');
  let hits = 0;
  const srv = await startServer((req, res) => {
    hits += 1;
    res.writeHead(302, { Location: '/loop' });
    res.end();
  });
  try {
    const dest = path.join(tmp, 'loop.exe');
    await assert.rejects(
      downloadFile(`${srv.base}/loop`, dest, { mirrors: [], timeoutMs: 5000 }),
      /重定向次数超过上限/
    );
    assert.strictEqual(hits, 6, '初次请求 + 最多 5 次重定向');
    assert.strictEqual(fs.existsSync(dest), false);
    assert.strictEqual(fs.existsSync(dest + '.part'), false);
  } finally {
    await srv.close();
  }
});

test('downloadFile: 服务器无响应时按 timeoutMs 超时失败并清理', async () => {
  const tmp = makeTmp('upd-dl-');
  const srv = await startServer(() => { /* 故意不响应 */ });
  try {
    const dest = path.join(tmp, 'hang.exe');
    const t0 = Date.now();
    await assert.rejects(
      downloadFile(`${srv.base}/hang`, dest, { mirrors: [], timeoutMs: 150 }),
      /下载超时/
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 100 && elapsed < 3000, `超时耗时异常: ${elapsed}ms`);
    assert.strictEqual(fs.existsSync(dest), false);
    assert.strictEqual(fs.existsSync(dest + '.part'), false);
  } finally {
    await srv.close();
  }
});

/* ============================== 5. extractZip / prepareSourceUpdate ============================== */

test('extractZip: 解压中文 zip 并返回单一顶层目录', { skip: !HAS_PS && 'PowerShell 不可用' }, () => {
  const tmp = makeTmp('upd-zip-');
  const srcDir = path.join(tmp, '打包 源');
  const top = path.join(srcDir, 'browser-env-fingerprint-2.5.0');
  writeAt(top, 'package.json', JSON.stringify({ name: 'browser-env-fingerprint-plugin', version: '2.5.0' }));
  writeAt(top, 'src/controller/main.js', '// new main v2.5.0\n');
  writeAt(top, '说明 文档.md', '# 新版本说明\n');

  const zipPath = path.join(tmp, '更新 包 2.5.0.zip');
  compressZip(srcDir, zipPath);

  const dest = path.join(tmp, '解压 目标');
  const topDir = extractZip(zipPath, dest);

  assert.strictEqual(topDir, path.join(dest, 'browser-env-fingerprint-2.5.0'));
  assert.strictEqual(fs.readFileSync(path.join(topDir, 'src', 'controller', 'main.js'), 'utf8'), '// new main v2.5.0\n');
  assert.strictEqual(fs.readFileSync(path.join(topDir, '说明 文档.md'), 'utf8'), '# 新版本说明\n');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(topDir, 'package.json'), 'utf8')).version, '2.5.0');
});

test('extractZip: zip 不存在时抛错', () => {
  const tmp = makeTmp('upd-zip-');
  assert.throws(
    () => extractZip(path.join(tmp, 'not-exist.zip'), path.join(tmp, 'out')),
    /压缩包不存在/
  );
  assert.throws(() => extractZip('', path.join(tmp, 'out')), TypeError);
});

test('prepareSourceUpdate: 覆盖源码但不删除用户数据，排除目录 / *.log 不落地', { skip: !HAS_PS && 'PowerShell 不可用' }, () => {
  const tmp = makeTmp('upd-prep-');
  const srcDir = path.join(tmp, 'zip-src');
  const top = path.join(srcDir, 'browser-env-fingerprint-2.5.0');

  // —— 更新包内应被复制的文件（4 个） ——
  writeAt(top, 'package.json', JSON.stringify({ name: 'browser-env-fingerprint-plugin', version: '2.5.0' }));
  writeAt(top, 'src/controller/main.js', '// NEW main\n');
  writeAt(top, 'src/controller/updater.js', '// NEW updater\n');
  writeAt(top, '说明.md', '# 新版本说明\n');

  // —— 更新包内但应被排除的目录 / 文件 ——
  writeAt(top, 'node_modules/ws/index.js', 'module.exports = {};\n');
  writeAt(top, 'dist/app.exe', 'NEW-DIST');
  writeAt(top, '.git/config', '[core]\n');
  writeAt(top, 'tmp/a.txt', 'new tmp');
  writeAt(top, '.tmp/b.txt', 'new .tmp');
  writeAt(top, '.workbuddy/c.txt', 'new workbuddy');
  writeAt(top, '_archive/d.txt', 'new archive');
  writeAt(top, 'mirage-data/profiles.json', '[]');
  writeAt(top, 'chrome-profiles/p1/Cookies', 'FROM-ZIP');
  writeAt(top, 'old.log', 'FROM-ZIP-LOG');

  // —— 现有应用目录（含用户数据与旧文件） ——
  const appRoot = path.join(tmp, 'app');
  writeAt(appRoot, 'package.json', JSON.stringify({ name: 'browser-env-fingerprint-plugin', version: '2.4.6' }));
  writeAt(appRoot, 'src/controller/main.js', '// OLD main\n');
  writeAt(appRoot, 'src/controller/obsolete.js', '// 旧版本才有的文件\n');
  writeAt(appRoot, 'mirage-data/profiles.json', '{"profiles":[{"id":"user-1"}]}');
  writeAt(appRoot, 'mirage-data/settings.json', '{"autoStart":true}');
  writeAt(appRoot, 'chrome-profiles/p1/Cookies', 'USER-COOKIE');
  writeAt(appRoot, 'resources/mihomo/mihomo.exe', 'MIHOMO-BIN');
  writeAt(appRoot, 'user-notes.txt', '用户自己的文件');
  writeAt(appRoot, 'dist/old-dist.txt', 'KEEP-DIST');
  writeAt(appRoot, 'app.log', 'KEEP-APP-LOG');

  // 暂存目录内上一次的残留应被清掉
  const stagingDir = path.join(appRoot, '.tmp', 'update-staging');
  writeAt(stagingDir, 'stale-from-last-run.txt', 'STALE');

  const zipPath = path.join(tmp, '更新包.zip');
  compressZip(srcDir, zipPath);

  const r = prepareSourceUpdate({ zipPath, appRoot, stagingDir });

  assert.strictEqual(r.ok, true, r.error || '');
  assert.strictEqual(r.error, undefined);
  assert.strictEqual(r.copied, 4);
  assert.strictEqual(r.version, '2.5.0');
  assert.strictEqual(r.topDir, path.join(stagingDir, 'browser-env-fingerprint-2.5.0'));
  assert.ok(fs.existsSync(r.topDir));

  // 1) 源码被覆盖为新版本
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).version, '2.5.0');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'src', 'controller', 'main.js'), 'utf8'), '// NEW main\n');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'src', 'controller', 'updater.js'), 'utf8'), '// NEW updater\n');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, '说明.md'), 'utf8'), '# 新版本说明\n');

  // 2) 只覆盖不删除：旧版本独有文件、用户数据、额外资源全部保留
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'src', 'controller', 'obsolete.js'), 'utf8'), '// 旧版本才有的文件\n');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'mirage-data', 'profiles.json'), 'utf8'), '{"profiles":[{"id":"user-1"}]}');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'mirage-data', 'settings.json'), 'utf8'), '{"autoStart":true}');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'chrome-profiles', 'p1', 'Cookies'), 'utf8'), 'USER-COOKIE');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'resources', 'mihomo', 'mihomo.exe'), 'utf8'), 'MIHOMO-BIN');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'user-notes.txt'), 'utf8'), '用户自己的文件');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'dist', 'old-dist.txt'), 'utf8'), 'KEEP-DIST');
  assert.strictEqual(fs.readFileSync(path.join(appRoot, 'app.log'), 'utf8'), 'KEEP-APP-LOG');

  // 3) 排除项不得从更新包落地
  for (const rel of ['node_modules', 'dist/app.exe', '.git', 'tmp', '.workbuddy', '_archive', 'old.log']) {
    assert.strictEqual(fs.existsSync(path.join(appRoot, rel)), false, '不应复制: ' + rel);
  }
  // 暂存目录旧残留被清理，更新包内 .tmp/b.txt 不落地
  assert.strictEqual(fs.existsSync(path.join(stagingDir, 'stale-from-last-run.txt')), false);
  assert.strictEqual(fs.existsSync(path.join(appRoot, '.tmp', 'b.txt')), false);
});

test('prepareSourceUpdate: 更新包缺少 package.json → {ok:false}，不写入 appRoot', { skip: !HAS_PS && 'PowerShell 不可用' }, () => {
  const tmp = makeTmp('upd-prep-bad-');
  const srcDir = path.join(tmp, 'zip-src');
  writeAt(path.join(srcDir, 'browser-env-fingerprint-9.9.9'), 'src/a.js', '// a\n');
  const zipPath = path.join(tmp, 'bad.zip');
  compressZip(srcDir, zipPath);

  const appRoot = path.join(tmp, 'app');
  writeAt(appRoot, 'package.json', JSON.stringify({ version: '2.4.6' }));

  const r = prepareSourceUpdate({ zipPath, appRoot, stagingDir: path.join(tmp, 'staging') });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.copied, 0);
  assert.strictEqual(r.topDir, null);
  assert.match(r.error, /package\.json/);
  assert.strictEqual(fs.existsSync(path.join(appRoot, 'src', 'a.js')), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).version, '2.4.6');
});

test('prepareSourceUpdate: 参数错误 / stagingDir 不安全时返回 {ok:false}，不抛异常也不误删目录', () => {
  const tmp = makeTmp('upd-prep-err-');
  const appRoot = path.join(tmp, 'app');
  fs.mkdirSync(appRoot, { recursive: true });
  writeAt(appRoot, 'package.json', '{"version":"2.4.6"}');

  const missing = prepareSourceUpdate({ zipPath: path.join(tmp, 'nope.zip'), appRoot, stagingDir: path.join(tmp, 's') });
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.copied, 0);
  assert.strictEqual(missing.topDir, null);
  assert.match(missing.error, /不存在/);

  const fakeZip = path.join(tmp, 'fake.zip');
  fs.writeFileSync(fakeZip, 'not a zip');

  const unsafe = prepareSourceUpdate({ zipPath: fakeZip, appRoot, stagingDir: appRoot });
  assert.strictEqual(unsafe.ok, false);
  assert.match(unsafe.error, /stagingDir/);
  assert.ok(fs.existsSync(path.join(appRoot, 'package.json')), '不安全的 stagingDir 不应删除 appRoot');

  const noApp = prepareSourceUpdate({ zipPath: fakeZip, appRoot: path.join(tmp, 'no-such-app'), stagingDir: path.join(tmp, 's2') });
  assert.strictEqual(noApp.ok, false);
  assert.match(noApp.error, /应用目录不存在/);

  const noZipArg = prepareSourceUpdate({ appRoot });
  assert.strictEqual(noZipArg.ok, false);
  assert.match(noZipArg.error, /zipPath/);
});

/* ============================== 6. 安装脚本 ============================== */

test('buildInstallerScript: 生成“等待 PID → /S 静默安装 → 启动应用 → 自删除”脚本', () => {
  const tmp = makeTmp('upd-script-');
  const scriptPath = path.join(tmp, '更新 脚本', 'install-update.cmd');
  const installerPath = 'C:\\Users\\exampleuser\\AppData\\Local\\Temp\\bef\\browser-env-fingerprint-Setup-2.5.0.exe';
  const appExePath = 'C:\\Users\\exampleuser\\AppData\\Local\\Programs\\浏览器环境指纹插件\\浏览器环境指纹插件.exe';

  const out = buildInstallerScript({ installerPath, appExePath, pid: 43210, scriptPath });
  assert.strictEqual(out, scriptPath);
  assert.ok(fs.existsSync(scriptPath));

  const raw = fs.readFileSync(scriptPath);
  assert.notStrictEqual(raw[0], 0xEF, '不应写 UTF-8 BOM（会破坏 @echo off）');
  const content = raw.toString('utf8');

  // 基础结构
  assert.ok(content.startsWith('@echo off\r\n'), '应以 @echo off + CRLF 开头');
  assert.ok(content.includes('\r\n'));
  assert.ok(!/[^\r]\n/.test(content), '应统一使用 CRLF 换行');
  assert.ok(content.includes('chcp 65001'), '需切到 UTF-8 代码页以解析中文路径');
  // 等待旧进程退出
  assert.ok(content.includes('tasklist /FI "PID eq 43210"'));
  assert.ok(content.includes('find "43210" >nul'));
  assert.ok(content.includes('timeout /t 1 /nobreak >nul'));
  // 静默安装 / 重启应用 / 自删除
  assert.ok(content.includes(`start "" /wait "${installerPath}" /S`));
  assert.ok(content.includes(`start "" "${appExePath}"`));
  assert.ok(content.includes('del "%~f0"'));

  // 顺序：等待循环在安装之前，安装在启动之前，自删除在最后
  const iWait = content.indexOf('tasklist /FI "PID eq 43210"');
  const iLoopBack = content.indexOf('goto :waitloop');
  const iInstall = content.indexOf(`start "" /wait "${installerPath}" /S`);
  const iApp = content.indexOf(`start "" "${appExePath}"`);
  const iDel = content.indexOf('del "%~f0"');
  assert.ok(iWait !== -1 && iLoopBack > iWait && iLoopBack < iInstall);
  assert.ok(iInstall < iApp && iApp < iDel);
});

test('buildInstallerScript: 路径 % 转义为 %%；无 pid 时跳过等待循环；参数非法抛 TypeError', () => {
  const tmp = makeTmp('upd-script2-');
  const scriptPath = path.join(tmp, 'install.cmd');
  buildInstallerScript({
    installerPath: 'D:\\100%\\Setup 2.5.0.exe',
    appExePath: 'D:\\100%\\浏览器 插件\\app.exe',
    scriptPath
  });
  const c = fs.readFileSync(scriptPath, 'utf8');
  assert.ok(c.includes('start "" /wait "D:\\100%%\\Setup 2.5.0.exe" /S'));
  assert.ok(c.includes('start "" "D:\\100%%\\浏览器 插件\\app.exe"'));
  assert.ok(!c.includes('tasklist'), '未提供 pid 时不应有等待循环');
  assert.ok(!c.includes(':waitloop'));
  assert.ok(c.includes('del "%~f0"'));

  // 显式 pid=0 同样视为无需等待
  const script2 = path.join(tmp, 'install2.cmd');
  buildInstallerScript({ installerPath: 'D:\\a\\Setup.exe', appExePath: 'D:\\a\\app.exe', pid: 0, scriptPath: script2 });
  assert.ok(!fs.readFileSync(script2, 'utf8').includes('tasklist'));

  // 自动创建脚本父目录
  const deep = path.join(tmp, 'a', 'b', 'c', 'install3.cmd');
  buildInstallerScript({ installerPath: 'D:\\a\\Setup.exe', appExePath: 'D:\\a\\app.exe', pid: 123, scriptPath: deep });
  assert.ok(fs.existsSync(deep));

  assert.throws(() => buildInstallerScript({ appExePath: 'a.exe', scriptPath: path.join(tmp, 'x.cmd') }), TypeError);
  assert.throws(() => buildInstallerScript({ installerPath: 'a.exe', scriptPath: path.join(tmp, 'x.cmd') }), TypeError);
  assert.throws(() => buildInstallerScript({ installerPath: 'a.exe', appExePath: 'a.exe' }), TypeError);
  assert.throws(() => buildInstallerScript({ installerPath: 'a.exe', appExePath: 'a.exe', scriptPath: path.join(tmp, 'x.cmd'), pid: -1 }), TypeError);
  assert.throws(() => buildInstallerScript({ installerPath: 'a.exe', appExePath: 'a.exe', scriptPath: path.join(tmp, 'x.cmd'), pid: 1.5 }), TypeError);
  assert.throws(() => buildInstallerScript({ installerPath: 'C:\\bad"path\\a.exe', appExePath: 'a.exe', scriptPath: path.join(tmp, 'x.cmd') }), TypeError);
});

test('buildInstallerScript: 生成的 .cmd 可被 cmd 真实执行（中文/空格路径、等待不存在的 PID、自删除）', {
  skip: (!IS_WIN || !fs.existsSync('C:\\Windows\\System32\\whoami.exe')) && '需要 Windows 与系统 whoami.exe'
}, () => {
  const tmp = makeTmp('upd-run-');
  const cnDir = path.join(tmp, '中文 更新 目录');
  fs.mkdirSync(cnDir, { recursive: true });
  // 用 whoami.exe 的副本当作“安装包”和“应用”，运行后立刻退出且无副作用
  const installerPath = path.join(cnDir, '模拟 安装 程序.exe');
  const appExePath = path.join(cnDir, '模拟 启动 应用.exe');
  fs.copyFileSync('C:\\Windows\\System32\\whoami.exe', installerPath);
  fs.copyFileSync('C:\\Windows\\System32\\whoami.exe', appExePath);

  const scriptPath = path.join(cnDir, '执行 安装 脚本.cmd');
  buildInstallerScript({ installerPath, appExePath, pid: 999999, scriptPath });

  const t0 = Date.now();
  const r = spawnSync('cmd.exe', ['/d', '/c', scriptPath], {
    cwd: tmp,
    windowsHide: true,
    stdio: 'ignore',
    timeout: 20000
  });
  const elapsed = Date.now() - t0;

  assert.strictEqual(r.error, undefined, '脚本执行不应超时: ' + (r.error && r.error.message));
  assert.strictEqual(r.status, 0, '脚本应正常结束（自删除后退出码 0，且不出现 "The batch file cannot be found."）');
  assert.ok(elapsed < 15000, `脚本执行耗时异常: ${elapsed}ms`);
  assert.strictEqual(fs.existsSync(scriptPath), false, '脚本执行完应已自删除');
});

test('spawnInstallerScript: 以 detached + stdio ignore + windowsHide 启动 cmd 并 unref', () => {
  let captured = null;
  let unrefCalls = 0;
  const fakeChild = {
    pid: 777,
    unref() { unrefCalls += 1; }
  };
  const spawnImpl = (cmd, args, opts) => {
    captured = { cmd, args, opts };
    return fakeChild;
  };
  const scriptPath = 'C:\\Users\\exampleuser\\AppData\\Local\\Temp\\bef update\\install-update.cmd';
  const child = spawnInstallerScript(scriptPath, { spawnImpl });

  assert.strictEqual(child, fakeChild);
  assert.ok(captured);
  assert.strictEqual(captured.cmd, 'cmd.exe');
  assert.deepStrictEqual(captured.args, ['/c', scriptPath]);
  assert.strictEqual(captured.opts.detached, true);
  assert.strictEqual(captured.opts.stdio, 'ignore');
  assert.strictEqual(captured.opts.windowsHide, true);
  assert.strictEqual(unrefCalls, 1);

  assert.throws(() => spawnInstallerScript(''), TypeError);
  assert.throws(() => spawnInstallerScript(null, { spawnImpl }), TypeError);
  assert.throws(() => spawnInstallerScript('   ', { spawnImpl }), TypeError);
});

/* ============================== 7. 常量 ============================== */

test('常量：默认仓库、默认镜像列表与源码排除清单', () => {
  assert.strictEqual(DEFAULT_REPO, 'luo-sri/env-fingerprint');
  assert.deepStrictEqual(DEFAULT_MIRRORS, ['https://gh-proxy.com/', 'https://ghfast.top/']);
  for (const name of ['.git', 'node_modules', 'dist', 'tmp', '.tmp', '.workbuddy', '_archive', 'mirage-data', 'chrome-profiles']) {
    assert.ok(SOURCE_EXCLUDE_NAMES.includes(name), '缺少排除项: ' + name);
  }
});
