'use strict';
/**
 * scripts/fetch-mihomo.js
 *
 * 新克隆仓库后，内置内核文件不在 git 里（体积大），用这个脚本一键下载：
 *   node scripts/fetch-mihomo.js
 *
 * 需要三个文件：
 *   resources/mihomo/mihomo.exe       代理内核（Clash Meta）
 *   resources/mihomo/GeoSite.dat      域名分流规则（订阅里有 GEOSITE 规则时必需）
 *   resources/mihomo/geoip.metadb     IP 分流规则（订阅里有 GEOIP 规则时必需）
 *
 * 注意：GitHub 直连在国内经常不通，脚本内置 gh-proxy / ghfast 镜像回退。
 * Windows 自带 tar 不支持 zip，所以 zip 走 PowerShell Expand-Archive。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { execFileSync } = require('child_process');

const MIHOMO_VER = process.env.MIHOMO_VER || 'v1.19.30';
const OUT = path.join(__dirname, '..', 'resources', 'mihomo');
const TMP = path.join(__dirname, '..', '.tmp');

const MIRRORS = [
  '',                                   // 直连
  'https://gh-proxy.com/',              // 实测最快
  'https://ghfast.top/'
];

const FILES = [
  {
    name: 'mihomo.exe',
    // 只有 Windows 走 zip 包；其它平台自行改 URL
    url: 'https://github.com/MetaCubeX/mihomo/releases/download/' + MIHOMO_VER + '/mihomo-windows-amd64-' + MIHOMO_VER + '.zip',
    zip: true,
    inner: /^mihomo.*\.exe$/i
  },
  {
    name: 'GeoSite.dat',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat'
  },
  {
    name: 'geoip.metadb',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.metadb'
  }
];

function log(...a) { console.log('[fetch-mihomo]', ...a); }

function download(url, dest, redirects) {
  const left = redirects === undefined ? 5 : redirects;
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      timeout: 30000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (left <= 0) return reject(new Error('重定向次数过多'));
        const next = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).toString();
        return download(next, dest, left - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let got = 0, lastPct = -1;
      const f = fs.createWriteStream(dest);
      res.on('data', (c) => {
        got += c.length;
        if (total) {
          const pct = Math.floor(got / total * 100);
          if (pct >= lastPct + 20) { lastPct = pct; log('  ' + path.basename(dest) + ' ' + pct + '%'); }
        }
      });
      res.pipe(f);
      f.on('finish', () => f.close(() => resolve(dest)));
      f.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('下载超时')); });
    req.on('error', reject);
  });
}

/** Windows 的 tar 不支持 zip → 用 PowerShell 解压 */
function unzip(file, destDir) {
  if (process.platform !== 'win32') {
    execFileSync('unzip', ['-o', file, '-d', destDir], { stdio: 'inherit' });
    return;
  }
  execFileSync('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath "' + file + '" -DestinationPath "' + destDir + '" -Force'
  ], { stdio: 'inherit' });
}

async function withMirror(url, dest) {
  let lastErr;
  for (const m of MIRRORS) {
    const full = m ? m + url : url;
    try {
      log('尝试下载：' + (m || '直连'));
      await download(full, dest);
      return;
    } catch (e) {
      lastErr = e;
      log('  失败：' + e.message);
    }
  }
  throw lastErr;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(TMP, { recursive: true });
  log('目标目录：' + OUT);

  for (const f of FILES) {
    const dest = path.join(OUT, f.name);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
      log('已存在，跳过：' + f.name);
      continue;
    }
    if (f.zip) {
      const zipPath = path.join(TMP, f.name + '.zip');
      const tmpDir = path.join(TMP, 'mihomo-unzip');
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.mkdirSync(tmpDir, { recursive: true });
      log('下载内核包……');
      await withMirror(f.url, zipPath);
      log('解压……');
      unzip(zipPath, tmpDir);
      const picked = fs.readdirSync(tmpDir).find(n => f.inner.test(n));
      if (!picked) throw new Error('压缩包里没找到 mihomo 可执行文件');
      fs.copyFileSync(path.join(tmpDir, picked), dest);
      log('✅ 已就位：' + f.name + '（' + Math.round(fs.statSync(dest).size / 1048576) + 'MB）');
    } else {
      await withMirror(f.url, dest);
      log('✅ 已就位：' + f.name + '（' + Math.round(fs.statSync(dest).size / 1048576) + 'MB）');
    }
  }

  log('全部完成。现在可以 npm start 了。');
})().catch((e) => {
  console.error('[fetch-mihomo] 失败：' + (e && e.message));
  console.error('如果三个镜像都不通，请手动下载这三个文件放到 resources/mihomo/ ：');
  FILES.forEach(f => console.error('  - ' + f.name + '  ←  ' + f.url));
  process.exit(1);
});
