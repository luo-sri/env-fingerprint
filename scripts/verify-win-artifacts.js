#!/usr/bin/env node
/**
 * verify-win-artifacts.js — 打包产物元数据 / 执行级别清单 / Authenticode 签名 / SHA-256 校验
 *
 * 用法：
 *   node scripts/verify-win-artifacts.js [--version 2.8.0] [--expect unsigned|signed|any] [--publisher-substr luo-sri] [--dir dist]
 *
 * 只读检查，不修改任何产物。结果写入 .tmp/win-artifacts-verify.json 并在 stdout 打印。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function queryPeMetadataWin32(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-verify-pe-'));
  const psFile = path.join(dir, 'inspect.ps1');
  const jsonFile = path.join(dir, 'files.json');
  fs.writeFileSync(jsonFile, JSON.stringify(files), 'utf8');
  const script = [
    "param([string]$JsonPath)",
    "$ErrorActionPreference = 'Stop'",
    "$files = Get-Content -LiteralPath $JsonPath -Raw -Encoding UTF8 | ConvertFrom-Json",
    "$list = @()",
    "foreach ($f in $files) {",
    "  $vi = (Get-Item -LiteralPath $f).VersionInfo",
    "  $sig = Get-AuthenticodeSignature -LiteralPath $f",
    "  $ts = $false; $tsSubject = $null",
    "  if ($sig.TimeStamperCertificate) { $ts = $true; $tsSubject = $sig.TimeStamperCertificate.Subject }",
    "  $subj = $null; if ($sig.SignerCertificate) { $subj = $sig.SignerCertificate.Subject }",
    "  $list += @{",
    "    path = $f",
    "    fileVersion = $vi.FileVersion",
    "    productVersion = $vi.ProductVersion",
    "    companyName = $vi.CompanyName",
    "    fileDescription = $vi.FileDescription",
    "    productName = $vi.ProductName",
    "    originalFilename = $vi.OriginalFilename",
    "    copyright = $vi.LegalCopyright",
    "    sigStatus = $sig.Status.ToString()",
    "    sigMessage = $sig.StatusMessage",
    "    signerSubject = $subj",
    "    hasTimestamp = $ts",
    "    timestampSubject = $tsSubject",
    "  }",
    "}",
    "ConvertTo-Json -InputObject @($list) -Depth 4 -Compress"
  ].join('\r\n');
  fs.writeFileSync(psFile, '\ufeff' + script, 'utf8');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile, '-JsonPath', jsonFile], { encoding: 'utf8', timeout: 90000, windowsHide: true }).trim();
    return JSON.parse(out || '[]');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

function parseArgs(argv) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const out = {
    version: pkg.version,
    expect: 'any',
    publisherSubstr: '',
    dir: path.join(ROOT, 'dist'),
    outFile: path.join(ROOT, '.tmp', 'win-artifacts-verify.json')
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version') out.version = argv[++i];
    else if (a === '--expect') out.expect = argv[++i];
    else if (a === '--publisher-substr') out.publisherSubstr = argv[++i];
    else if (a === '--dir') out.dir = path.resolve(process.cwd(), argv[++i]);
    else if (a === '--out') out.outFile = path.resolve(process.cwd(), argv[++i]);
  }
  return out;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const productName = pkg.productName || pkg.build.productName;
  const expectedCompany = typeof pkg.author === 'object' ? pkg.author.name : String(pkg.author || '');

  const candidates = [
    { kind: 'setup', label: 'NSIS 安装包', file: path.join(opts.dir, `指纹环境浏览器-安装包-${opts.version}.exe`) },
    { kind: 'portable', label: '便携版', file: path.join(opts.dir, `指纹环境浏览器-便携版-${opts.version}.exe`) },
    { kind: 'main', label: '主程序 exe', file: path.join(opts.dir, 'win-unpacked', `${productName}.exe`) }
  ];

  const existing = candidates.filter(c => fs.existsSync(c.file));
  const errors = [];
  for (const c of candidates) {
    if (!fs.existsSync(c.file)) errors.push(`${c.label} 不存在：${c.file}`);
  }
  if (!existing.length) {
    console.error('[verify] 未找到任何待校验产物');
    process.exit(1);
  }

  const peList = queryPeMetadataWin32(existing.map(c => c.file));
  const byPath = new Map(peList.map(p => [path.resolve(p.path).toLowerCase(), p]));

  const results = existing.map(c => {
    const pe = byPath.get(path.resolve(c.file).toLowerCase()) || {};
    const buf = fs.readFileSync(c.file);
    const asInvoker = buf.includes(Buffer.from('level="asInvoker"', 'ascii'));
    return Object.assign({
      kind: c.kind,
      label: c.label,
      file: path.basename(c.file),
      size: buf.length,
      sha256: sha256File(c.file),
      asInvokerManifest: asInvoker
    }, pe);
  });

  for (const r of results) {
    if (r.fileVersion && !String(r.fileVersion).startsWith(opts.version)) {
      errors.push(`${r.label} FileVersion=${r.fileVersion} 与版本 ${opts.version} 不符`);
    } else if (!r.fileVersion) {
      errors.push(`${r.label} 缺少 FileVersion`);
    }
    if (expectedCompany && r.companyName !== expectedCompany) {
      errors.push(`${r.label} CompanyName="${r.companyName}" 与期望发布者 "${expectedCompany}" 不一致`);
    }
    if (!r.fileDescription) {
      errors.push(`${r.label} 缺少 FileDescription`);
    }
    if (r.kind === 'main' && !r.asInvokerManifest) {
      errors.push(`${r.label} 内嵌清单未确认 asInvoker（当前 requestedExecutionLevel 可能非免 UAC）`);
    }

    if (opts.expect === 'signed') {
      if (r.sigStatus !== 'Valid') errors.push(`${r.label} 签名状态为 ${r.sigStatus}，期望 Valid`);
      if (!r.hasTimestamp) errors.push(`${r.label} 缺少时间戳（TSA）`);
      if (opts.publisherSubstr && String(r.signerSubject || '').toLowerCase().indexOf(opts.publisherSubstr.toLowerCase()) < 0) {
        errors.push(`${r.label} 签名发布者 "${r.signerSubject}" 不含期望串 "${opts.publisherSubstr}"`);
      }
    } else if (opts.expect === 'unsigned') {
      if (r.sigStatus !== 'NotSigned') errors.push(`${r.label} 签名状态为 ${r.sigStatus}，期望未签名 NotSigned`);
    } else {
      if (r.sigStatus !== 'NotSigned' && r.sigStatus !== 'Valid') {
        errors.push(`${r.label} 签名状态异常：${r.sigStatus}`);
      }
    }
  }

  // 一致性：要么全部已签名且有效，要么全部未签名，避免半签名包流出
  if (opts.expect === 'any') {
    const validCount = results.filter(r => r.sigStatus === 'Valid').length;
    const notSignedCount = results.filter(r => r.sigStatus === 'NotSigned').length;
    if (validCount !== results.length && notSignedCount !== results.length) {
      errors.push(`各产物签名状态不一致（Valid=${validCount}, NotSigned=${notSignedCount}），禁止半签名发布`);
    }
  }

  const report = {
    version: opts.version,
    expect: opts.expect,
    ok: errors.length === 0,
    errors,
    files: results,
    checkedAt: new Date().toISOString()
  };
  fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });
  fs.writeFileSync(opts.outFile, JSON.stringify(report, null, 2), 'utf8');

  for (const r of results) {
    console.log(`[${r.sigStatus === 'Valid' ? 'SIGNED' : r.sigStatus}] ${r.label}: FileVer=${r.fileVersion} Company=${r.companyName} Desc="${r.fileDescription}" asInvoker=${r.asInvokerManifest} TSA=${r.hasTimestamp}`);
    console.log(`   SHA256=${r.sha256}  size=${r.size}`);
  }
  if (errors.length) {
    for (const e of errors) console.error('[verify] FAIL: ' + e);
    process.exit(1);
  }
  console.log('[verify] 全部产物元数据、asInvoker 清单、SHA-256 与签名一致性校验通过（' + opts.expect + '）。');
}

if (require.main === module) main();

module.exports = { parseArgs };
