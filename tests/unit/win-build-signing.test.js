'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { resolveSigningPlan, parseArgs, copyMihomoResourcesSync, DEFAULT_TSA } = require('../../scripts/build-win');

const BASE = {
  appId: 'com.example.test',
  productName: '测试浏览器',
  win: {
    icon: 'app-icon.ico',
    requestedExecutionLevel: 'asInvoker',
    signAndEditExecutable: true,
    forceCodeSigning: false,
    target: [{ target: 'nsis', arch: ['x64'] }]
  },
  nsis: { perMachine: false, allowElevation: false, packElevateHelper: false }
};

test('win signing: 无凭据时执行未签名构建并保留元数据与排除 mihomo', () => {
  const plan = resolveSigningPlan(BASE, {}, {});
  assert.equal(plan.signed, false);
  assert.equal(plan.mode, 'unsigned');
  assert.equal(plan.winConfig.forceCodeSigning, false);
  assert.equal(plan.winConfig.signAndEditExecutable, true);
  assert.equal(plan.winConfig.requestedExecutionLevel, 'asInvoker');
  assert.ok(plan.winConfig.signExts.includes('!mihomo.exe'));
  assert.equal(plan.winConfig.signtoolOptions, undefined);
  assert.equal(plan.winConfig.azureSignOptions, undefined);
  // 原基础配置不被污染
  assert.equal(BASE.win.signExts, undefined);
});

test('win signing: require-signed 无凭据时拒绝静默降级为未签名', () => {
  assert.throws(() => resolveSigningPlan(BASE, {}, { requireSigned: true }), /拒绝产出未签名安装包/);
  assert.throws(() => resolveSigningPlan(BASE, { REQUIRE_CODE_SIGNING: '1' }, {}), /拒绝产出未签名安装包/);
});

test('win signing: 证书文件 + 密码启用 forceCodeSigning、SHA256 与 RFC3161 时间戳', () => {
  const plan = resolveSigningPlan(BASE, { CSC_KEY_PASSWORD: 'secret' }, { certificateFile: 'certs/ov.pfx' });
  assert.equal(plan.signed, true);
  assert.equal(plan.mode, 'pfx');
  assert.equal(plan.winConfig.forceCodeSigning, true);
  assert.deepEqual(plan.winConfig.signtoolOptions.signingHashAlgorithms, ['sha256']);
  assert.equal(plan.winConfig.signtoolOptions.rfc3161TimeStampServer, DEFAULT_TSA);
  assert.equal(plan.winConfig.signtoolOptions.certificateFile, path.resolve('certs/ov.pfx'));
  assert.equal(plan.winConfig.signtoolOptions.certificatePassword, 'secret');
  assert.equal(plan.winConfig.signtoolOptions.certificateSha1, undefined);
});

test('win signing: 环境变量 WIN_CSC_LINK 或证书库指纹/Subject 均触发签名', () => {
  const p1 = resolveSigningPlan(BASE, { WIN_CSC_LINK: 'https://example.invalid/cert.pfx' }, {});
  assert.equal(p1.signed, true);
  assert.equal(p1.mode, 'pfx');
  assert.equal(p1.winConfig.forceCodeSigning, true);

  const p2 = resolveSigningPlan(BASE, {}, { certificateSha1: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01' });
  assert.equal(p2.signed, true);
  assert.equal(p2.mode, 'cert-store');
  assert.equal(p2.winConfig.signtoolOptions.certificateSha1, 'ABCDEF0123456789ABCDEF0123456789ABCDEF01');
  assert.equal(p2.winConfig.signtoolOptions.rfc3161TimeStampServer, DEFAULT_TSA);

  const p3 = resolveSigningPlan(BASE, { WIN_CSC_CERTIFICATE_SUBJECT_NAME: 'CN=Test Publisher' }, {});
  assert.equal(p3.signed, true);
  assert.equal(p3.winConfig.signtoolOptions.certificateSubjectName, 'CN=Test Publisher');
});

test('win signing: Azure Artifact Signing 四参数齐备时配置 azureSignOptions 且不与 signtoolOptions 混用', () => {
  const env = {
    AZURE_SIGN_ENDPOINT: 'https://eus.codesigning.azure.net',
    AZURE_CODE_SIGNING_ACCOUNT_NAME: 'acct',
    AZURE_CERTIFICATE_PROFILE_NAME: 'pub',
    AZURE_PUBLISHER_NAME: 'CN=Test Publisher'
  };
  const plan = resolveSigningPlan(BASE, env, {});
  assert.equal(plan.signed, true);
  assert.equal(plan.mode, 'azure');
  assert.equal(plan.winConfig.forceCodeSigning, true);
  assert.equal(plan.winConfig.signtoolOptions, undefined);
  assert.equal(plan.winConfig.azureSignOptions.publisherName, 'CN=Test Publisher');
  assert.equal(plan.winConfig.azureSignOptions.fileDigest, 'SHA256');
  assert.equal(plan.winConfig.azureSignOptions.timestampDigest, 'SHA256');

  assert.throws(() => resolveSigningPlan(BASE, { ...env, AZURE_PUBLISHER_NAME: '' }, {}), /Azure 代码签名配置不完整/);
});

test('win signing: 已有 signExts 合并时保留原规则', () => {
  const base2 = { ...BASE, win: { ...BASE.win, signExts: ['!custom.exe'] } };
  const plan = resolveSigningPlan(base2, {}, {});
  assert.ok(plan.winConfig.signExts.includes('!custom.exe'));
  assert.ok(plan.winConfig.signExts.includes('!mihomo.exe'));
});

test('win signing: parseArgs 正确解析常见 CLI 参数', () => {
  const o = parseArgs(['--dir', '--certificate-file', 'a.pfx', '--certificate-sha1', '1234', '--targets', 'nsis', '--require-signed']);
  assert.equal(o.dir, true);
  assert.equal(o.certificateFile, 'a.pfx');
  assert.equal(o.certificateSha1, '1234');
  assert.deepEqual(o.targets, ['nsis']);
  assert.equal(o.requireSigned, true);
});

test('win build: mihomo 资源串行复制钩子把三个文件准确落到 resources/mihomo', () => {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-mihomo-hook-'));
  try {
    const dstDir = path.join(tmp, 'win-unpacked', 'resources', 'mihomo');
    const n = copyMihomoResourcesSync(path.join(__dirname, '../../resources/mihomo'), dstDir, 3);
    assert.equal(n, 3);
    for (const f of ['mihomo.exe', 'GeoSite.dat', 'geoip.metadb']) {
      const a = fs.statSync(path.join(__dirname, '../../resources/mihomo', f)).size;
      const b = fs.statSync(path.join(dstDir, f)).size;
      assert.equal(b, a);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('win signing: package.json 静态元数据满足免 UAC、一致发布者与签名字段约束', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8'));
  assert.equal(pkg.version, '2.8.1');
  assert.equal(typeof pkg.author, 'object');
  assert.equal(pkg.author.name, 'luo-sri');
  assert.ok(pkg.description.length < 40, 'description 应精简以保证安装包 FileDescription 清晰');
  assert.equal(pkg.build.win.requestedExecutionLevel, 'asInvoker');
  assert.equal(pkg.build.win.signAndEditExecutable, true);
  assert.equal(pkg.build.nsis.perMachine, false);
  assert.equal(pkg.build.nsis.allowElevation, false);
  assert.equal(pkg.build.nsis.packElevateHelper, false);
  assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false);
});
