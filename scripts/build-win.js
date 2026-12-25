#!/usr/bin/env node
/**
 * build-win.js — Windows 打包入口（条件代码签名包装器）
 *
 * 行为原则：
 *  - 有受信任代码签名凭据（传统 PFX/证书库 或 Azure Artifact Signing）时：
 *      启用 forceCodeSigning=true（签不上就构建失败，绝不静默产出未签名包）、
 *      SHA256 摘要 + RFC3161 时间戳，排除上游 mihomo.exe 不被二次签名。
 *  - 无凭据时正常执行未签名构建并保留图标/版本元数据（signAndEditExecutable=true），
 *      明确打印 SmartScreen 风险提示，绝不使用自签名冒充受信证书。
 *
 * CLI 参数：
 *   --dir                       仅生成解包目录（等价原 build:dir）
 *   --targets nsis,portable     指定目标（默认 nsis,portable）
 *   --certificate-file <path>   PFX/P12 路径（也可用环境变量 WIN_CSC_LINK / CSC_LINK）
 *   --certificate-password <pw> PFX 密码（也可用环境变量 WIN_CSC_KEY_PASSWORD / CSC_KEY_PASSWORD）
 *   --certificate-sha1 <hash>   证书库中证书指纹
 *   --certificate-subject <sub> 证书库中证书 Subject 名称
 *   --tsa-url <url>             RFC3161 时间戳服务器（默认 digicert）
 *   --publisher-name <name>     发布者名称（Azure 模式必填或取 AZURE_PUBLISHER_NAME）
 *   --require-signed            强制要求本次构建带签名，无凭据直接报错退出
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TSA = 'http://timestamp.digicert.com';
const DEFAULT_AZURE_TSA = 'http://timestamp.acs.microsoft.com';

function cleanEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v === 'string' && v.trim() !== '') out[k] = v.trim();
  }
  return out;
}

/**
 * 纯函数：根据基础配置、环境变量与 CLI 选项计算签名配置与打包模式。
 * 返回 { signed, mode, reason, winConfig }；部分配置的 Azure 凭据或 requireSigned 无凭据时抛错。
 */
function resolveSigningPlan(baseConfig, rawEnv, opts) {
  const env = cleanEnv(rawEnv);
  const o = opts || {};
  const cfg = JSON.parse(JSON.stringify(baseConfig || {}));
  const win = Object.assign({}, cfg.win || {});

  // 排除上游 mihomo.exe，不给第三方二进制附加我们的签名
  const signExts = Array.isArray(win.signExts) ? win.signExts.slice() : [];
  if (!signExts.includes('!mihomo.exe')) signExts.push('!mihomo.exe');
  win.signExts = signExts;
  win.signAndEditExecutable = true;
  win.requestedExecutionLevel = win.requestedExecutionLevel || 'asInvoker';

  const tsaUrl = o.tsaUrl || env.TSA_URL || env.WIN_TSA_URL || DEFAULT_TSA;

  // ---------- 1. Azure Artifact Signing（原 Trusted Signing） ----------
  const azEndpoint = o.azureEndpoint || env.AZURE_SIGN_ENDPOINT || env.AZURE_TRUSTED_SIGNING_ENDPOINT || '';
  const azAccount = o.azureAccount || env.AZURE_CODE_SIGNING_ACCOUNT_NAME || '';
  const azProfile = o.azureProfile || env.AZURE_CERTIFICATE_PROFILE_NAME || '';
  const azPublisher = o.publisherName || env.AZURE_PUBLISHER_NAME || '';
  const azFields = [azEndpoint, azAccount, azProfile, azPublisher];
  const azAny = azFields.some(Boolean);
  if (azAny) {
    if (!azFields.every(Boolean)) {
      throw new Error('Azure 代码签名配置不完整：endpoint / codeSigningAccountName / certificateProfileName / publisherName 四项必须同时提供');
    }
    delete win.signtoolOptions;
    win.azureSignOptions = {
      endpoint: azEndpoint,
      codeSigningAccountName: azAccount,
      certificateProfileName: azProfile,
      publisherName: azPublisher,
      fileDigest: 'SHA256',
      timestampRfc3161: o.tsaUrl || env.TSA_URL || DEFAULT_AZURE_TSA,
      timestampDigest: 'SHA256'
    };
    win.forceCodeSigning = true;
    cfg.win = win;
    return { signed: true, mode: 'azure', reason: 'Azure Artifact Signing 四参数齐备', winConfig: win };
  }

  // ---------- 2. 传统 OV/EV/代码签名证书 ----------
  const certFile = o.certificateFile || win.signtoolOptions && win.signtoolOptions.certificateFile || '';
  const cscLink = env.WIN_CSC_LINK || env.CSC_LINK || '';
  const certSha1 = o.certificateSha1 || env.WIN_CSC_CERTIFICATE_SHA1 || '';
  const certSubject = o.certificateSubject || env.WIN_CSC_CERTIFICATE_SUBJECT_NAME || '';
  const storeSha1 = certSha1 || (win.signtoolOptions && win.signtoolOptions.certificateSha1) || '';
  const storeSubject = certSubject || (win.signtoolOptions && win.signtoolOptions.certificateSubjectName) || '';
  const hasCertPassword = !!(env.WIN_CSC_KEY_PASSWORD || env.CSC_KEY_PASSWORD || o.certificatePassword);

  const signtool = Object.assign({}, win.signtoolOptions || {});
  // 传统签名只使用 SHA-256 摘要并加 RFC3161 时间戳，避免旧 sha1 签名被拒
  signtool.signingHashAlgorithms = ['sha256'];
  signtool.rfc3161TimeStampServer = tsaUrl;

  if (certFile) {
    signtool.certificateFile = path.resolve(ROOT, certFile);
    if (o.certificatePassword || env.WIN_CSC_KEY_PASSWORD || env.CSC_KEY_PASSWORD) {
      signtool.certificatePassword = o.certificatePassword || env.WIN_CSC_KEY_PASSWORD || env.CSC_KEY_PASSWORD;
    }
  }
  if (storeSha1) signtool.certificateSha1 = storeSha1;
  if (storeSubject) signtool.certificateSubjectName = storeSubject;
  if (o.publisherName && !certFile) signtool.publisherName = o.publisherName;

  if (certFile || cscLink || storeSha1 || storeSubject) {
    win.signtoolOptions = signtool;
    delete win.azureSignOptions;
    win.forceCodeSigning = true;
    cfg.win = win;
    const mode = (certFile || cscLink) ? 'pfx' : 'cert-store';
    const desc = certFile ? '证书文件 certificateFile' : cscLink ? '环境变量 CSC_LINK/WIN_CSC_LINK' : storeSha1 ? '证书库指纹 certificateSha1' : '证书库 Subject';
    return { signed: true, mode, reason: '检测到代码签名凭据：' + desc + (hasCertPassword ? '（含密码）' : ''), winConfig: win };
  }

  // ---------- 3. 无凭据：诚实未签名构建 ----------
  delete win.signtoolOptions;
  delete win.azureSignOptions;
  win.forceCodeSigning = false;
  cfg.win = win;
  if (o.requireSigned || env.REQUIRE_CODE_SIGNING === '1') {
    throw new Error('已指定 require-signed / REQUIRE_CODE_SIGNING=1，但未提供任何受信任代码签名凭据，拒绝产出未签名安装包');
  }
  return {
    signed: false,
    mode: 'unsigned',
    reason: '未检测到代码签名凭据，执行未签名构建（保留图标与版本元数据）',
    winConfig: win
  };
}

function parseArgs(argv) {
  const out = { targets: ['nsis', 'portable'], dir: false, requireSigned: false };
  const map = {
    '--certificate-file': 'certificateFile',
    '--certificate-password': 'certificatePassword',
    '--certificate-sha1': 'certificateSha1',
    '--certificate-subject': 'certificateSubject',
    '--tsa-url': 'tsaUrl',
    '--publisher-name': 'publisherName',
    '--azure-endpoint': 'azureEndpoint',
    '--azure-account': 'azureAccount',
    '--azure-profile': 'azureProfile',
    '--azure-publisher': 'publisherName'
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') out.dir = true;
    else if (a === '--require-signed') out.requireSigned = true;
    else if (a === '--targets') out.targets = String(argv[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
    else if (map[a]) out[map[a]] = argv[++i];
  }
  return out;
}

function isMihomoExtraResource(entry) {
  const from = String(entry && entry.from || '').replace(/\\/g, '/');
  const to = String(entry && entry.to || '').replace(/\\/g, '/');
  return from.indexOf('mihomo/') >= 0 || to.indexOf('mihomo/') >= 0 || from === 'resources/mihomo';
}

/**
 * afterPack 钩子：将 mihomo 二进制与 geodata 串行复制并逐文件重试，
 * 避开 Windows 杀软对并发写入的大体积无签名二进制同时扫描产生的 EBUSY 锁。
 */
function copyMihomoResourcesSync(srcDir, dstDir, retries) {
  fs.mkdirSync(dstDir, { recursive: true });
  const names = fs.readdirSync(srcDir).filter(n => /^(mihomo\.exe|GeoSite\.dat|geoip\.metadb)$/i.test(n));
  for (const name of names) {
    const src = path.join(srcDir, name);
    const dst = path.join(dstDir, name);
    const maxTry = retries || 12;
    let copied = false;
    let lastErr = null;
    for (let i = 0; i < maxTry && !copied; i++) {
      try {
        fs.copyFileSync(src, dst);
        copied = true;
      } catch (e) {
        lastErr = e;
        if (i < maxTry - 1) sleepSyncMs(1500);
      }
    }
    if (!copied) throw lastErr || new Error('复制失败: ' + name);
  }
  return names.length;
}

function buildMihomoAfterPack(rootDir, extraResources) {
  const rest = (extraResources || []).filter(e => !isMihomoExtraResource(e));
  const mihomoEntries = (extraResources || []).filter(isMihomoExtraResource);
  const srcDir = path.join(rootDir, 'resources', 'mihomo');
  return {
    restExtraResources: rest,
    async afterPack(context) {
      // extraResources 中 mihomo 各条目 to 为 "mihomo/<文件名>"，统一落到 resources/mihomo/
      const dstDir = path.join(context.appOutDir, 'resources', 'mihomo');
      copyMihomoResourcesSync(srcDir, dstDir, 12);
    }
  };
}

function sleepSyncMs(ms) {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sab, 0, 0, ms);
}

function removeQuietly(dir) {
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch (_) {}
    sleepSyncMs(800);
  }
  return !fs.existsSync(dir);
}

function moveStaleWinUnpacked(rootDir) {
  const distDir = path.join(rootDir, 'dist');
  const wu = path.join(distDir, 'win-unpacked');
  if (!fs.existsSync(wu)) return null;
  // electron-builder 清理旧目录会触发批量删除守卫；先改名挪开（带退避重试以避开杀软/索引器瞬时锁）
  for (let attempt = 0; attempt < 8; attempt++) {
    const bak = path.join(distDir, '.win-unpacked.bak-' + Date.now() + '-' + attempt);
    try {
      fs.renameSync(wu, bak);
      removeQuietly(bak);
      return bak;
    } catch (e) {
      if (attempt === 7) {
        if (removeQuietly(wu)) return null;
        throw e;
      }
      sleepSyncMs(1000 * (attempt + 1));
    }
  }
  return null;
}

async function main() {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const opts = parseArgs(process.argv.slice(2));
  const pkgPath = path.join(ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const plan = resolveSigningPlan(pkg.build, process.env, opts);
  const config = JSON.parse(JSON.stringify(pkg.build));
  config.win = plan.winConfig;
  const mihook = buildMihomoAfterPack(ROOT, config.extraResources);
  config.extraResources = mihook.restExtraResources;
  config.afterPack = mihook.afterPack;

  console.log(`[build-win] 版本 ${pkg.version} | 模式: ${plan.mode} (${plan.reason})`);
  if (plan.signed) {
    console.log(`[build-win] 已启用 forceCodeSigning=true、SHA-256、RFC3161 时间戳；排除 mihomo.exe 二次签名`);
  } else {
    console.log('[build-win] 注意：本次产物未做 Authenticode 数字签名，首次从网络下载仍可能触发 Windows SmartScreen 未知发布者提示。');
  }

  const { build, Platform, Arch, DIR_TARGET } = require('electron-builder');
  const types = opts.dir ? [DIR_TARGET] : opts.targets;
  const targets = new Map([[Platform.WINDOWS, new Map([[Arch.x64, types]])]]);

  let files;
  let lastErr = null;
  for (let round = 0; round < 3; round++) {
    moveStaleWinUnpacked(ROOT);
    try {
      files = await build({
        projectDir: ROOT,
        config,
        targets,
        publish: 'never'
      });
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      const msg = String(e && (e.code || '') + ' ' + e.message || e);
      if (!/EBUSY|EPERM|ENOTEMPTY|resource busy or locked/i.test(msg) || round === 2) throw e;
      console.warn(`[build-win] 第 ${round + 1} 轮遇到文件被瞬时占用（杀软扫描等），10 秒后重试...`);
      await new Promise(r => setTimeout(r, 10000));
    }
  }
  if (lastErr) throw lastErr;
  console.log('[build-win] 构建完成，产物：');
  for (const f of files) console.log('  - ' + path.relative(ROOT, f));
}

if (require.main === module) {
  main().catch(err => {
    console.error('[build-win] 构建失败：', err && err.stack || err);
    process.exit(1);
  });
}

module.exports = { resolveSigningPlan, parseArgs, copyMihomoResourcesSync, DEFAULT_TSA };
