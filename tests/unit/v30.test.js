'use strict';
/**
 * v3.0 新能力单元测试：
 *  - 指纹生成新增 WebGPU / locale 与数据池一致性
 *  - 主世界 / Worker 注入脚本结构
 *  - 环境配置备份（明文/口令 scrypt+AES-256-GCM）与导入校验
 *  - ProfileManager：旧环境字段补齐、复制环境、备份导入去重
 *  - Cookie 导入导出规范化
 *  - 更新包完整性校验（大小 + SHA-256）
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const fpGen = require('../../src/shared/fp-gen');
const fpData = require('../../src/shared/fp-data');
const { buildInjectionScript, buildWorkerInjectionScript } = require('../../src/shared/fp-script');
const backup = require('../../src/controller/backup');
const cookieUtils = require('../../src/controller/cookie-utils');
const updater = require('../../src/controller/updater');
const { ProfileManager } = require('../../src/controller/profile-manager');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'mirage-v30-'));
}
const quietLogger = { info() {}, warn() {}, error() {}, action() {} };

/* ---------------- 指纹生成 ---------------- */
test('fp-gen v3: 每个 GPU 预设都带完整 WebGPU 信息，且生成结果与种子确定', () => {
  fpData.GPU_POOL.forEach((g) => {
    assert.ok(g.webgpu && /^0x[0-9a-f]{4}$/.test(g.webgpu.vendor), 'WebGPU vendor 格式: ' + g.renderer);
    assert.ok(/^0x[0-9a-f]{4}$/.test(g.webgpu.device));
    assert.ok(g.webgpu.architecture && g.webgpu.description);
  });
  const seed = 'a'.repeat(32);
  const fp1 = fpGen.generateFingerprint(seed, '159.0.8154.113');
  const fp2 = fpGen.generateFingerprint(seed, '159.0.8154.113');
  assert.deepStrictEqual(fp1.webgpu, fp2.webgpu);
  assert.strictEqual(fp1.locale, fp1.languages[0]);
  assert.ok(fp1.webgpu.description);
  const gpu = fpData.GPU_POOL.find(g => g.renderer === fp1.webgl.unmaskedRenderer);
  assert.deepStrictEqual(fp1.webgpu, gpu.webgpu, 'WebGPU 必须与 WebGL 指向同一块显卡');
});

test('fp-gen v3: 覆盖语言/时区时 locale 跟随语言且不同种子 GPU/WebGPU 同步变化', () => {
  const fp = fpGen.generateFingerprint('b'.repeat(32), '159.0.0.0', { language: 'en-US', timezone: 'America/New_York' });
  assert.strictEqual(fp.locale, 'en-US');
  assert.deepStrictEqual(fp.languages, ['en-US', 'en']);
  assert.strictEqual(fp.timezone, 'America/New_York');
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const f = fpGen.generateFingerprint(String(i).padStart(32, '0'), '159.0.0.0');
    seen.add(f.webgpu.description + '|' + f.webgl.unmaskedRenderer);
    assert.ok(f.webgpu.description.length > 0);
  }
  assert.ok(seen.size >= 2, '不同种子应能产生不同 GPU 组合');
});

test('fp-script v3: 注入脚本语法有效且包含 Worker / WebGPU / OffscreenCanvas / Intl 扩展', () => {
  const fp = fpGen.generateFingerprint('c'.repeat(32), '159.0.0.0', { language: 'en-US', timezone: 'America/New_York' });
  const page = buildInjectionScript(fp);
  const worker = buildWorkerInjectionScript(fp);
  assert.doesNotThrow(() => new Function(page));
  assert.doesNotThrow(() => new Function(worker));
  for (const token of ['GPUAdapter', 'requestAdapter', 'OffscreenCanvasRenderingContext2D', 'readPixels', 'webkitRTCPeerConnection', 'NumberFormat', 'isExtended', 'MediaDevices.prototype', 'SpeechSynthesis.prototype', 'StorageManager.prototype']) {
    assert.ok(page.includes(token), '页面脚本缺少：' + token);
  }
  for (const token of ['WorkerNavigator', 'OffscreenCanvasRenderingContext2D', 'Intl.DateTimeFormat', 'userAgentData', 'getTimezoneOffset']) {
    assert.ok(worker.includes(token), 'Worker 脚本缺少：' + token);
  }
  assert.ok(page.includes(fp.webgpu.description));
  assert.ok(page.includes('"locale":"en-US"'));
});

/* ---------------- 备份与迁移 ---------------- */
function sampleProfiles() {
  return [
    {
      id: 'p_a', name: '环境A', group: '组1', note: '备注A', seed: '1'.repeat(32), machineId: fpGen.machineIdFromSeed('1'.repeat(32)),
      options: { webrtc: 'protected', timezone: 'Asia/Tokyo', language: 'ja', geolocation: { latitude: 35.68, longitude: 139.76, accuracy: 30 } },
      proxy: {
        mode: 'fixed', pinned: true, channel: { kind: 'relay', localPort: 45555, egressIp: '1.2.3.4' },
        fixed: { scheme: 'socks5', host: 'proxy.example.com', port: 1080, username: 'user', password: 'SECRET-PASSWORD' },
        pool: [{ name: 'n1', host: '1.1.1.1', port: 443, scheme: 'https', username: 'u', password: 'POOL-SECRET', node: 'node-a', region: 'JP-日本' }]
      }
    },
    {
      id: 'p_b', name: '无代理', group: '', note: '', seed: '2'.repeat(32), machineId: fpGen.machineIdFromSeed('2'.repeat(32)),
      options: {}, proxy: { mode: 'none' }
    },
    { id: 'p_eph', name: '临时', ephemeral: true, seed: '3'.repeat(32) }
  ];
}

test('backup: 导出载荷剔除密码、运行期通道与临时环境，并规范化字段', () => {
  const payload = backup.createBackupPayload({
    profiles: sampleProfiles().concat([{ id: 'bad', name: 'x', options: { timezone: 'Not/AZone', language: 'bad lang!!' } }]),
    proxyPool: [{ host: '2.2.2.2', port: 8080, scheme: 'http', username: 'u', password: 'LEAK', name: 'pool1' }, { host: 'bad host', port: 1 }],
    includeProxyPool: true, appVersion: '3.0.0'
  });
  assert.strictEqual(payload.format, 'mirage-env-backup');
  assert.strictEqual(payload.version, 1);
  assert.strictEqual(payload.profiles.length, 3, '临时环境应被排除');
  const a = payload.profiles[0];
  assert.strictEqual(a.proxy.fixed.password, '');
  assert.strictEqual(a.proxy.pool[0].password, '');
  assert.strictEqual(a.proxy.channel, undefined, '不应导出运行期 channel');
  assert.strictEqual(a.options.timezone, 'Asia/Tokyo');
  assert.strictEqual(a.options.geolocation.latitude, 35.68);
  const bad = payload.profiles.find(p => p.name === 'x');
  assert.strictEqual(bad.options.timezone, 'auto');
  assert.strictEqual(bad.options.language, 'auto');
  assert.strictEqual(payload.proxyPool.length, 1);
  assert.strictEqual(payload.proxyPool[0].password, '');
  assert.ok(!JSON.stringify(payload).includes('SECRET'), '导出内容不得出现任何明文密码');
});

test('backup: 明文编码/解码往返，导入校验拒绝畸形数据', () => {
  const payload = backup.createBackupPayload({ profiles: sampleProfiles(), includeProxyPool: true, proxyPool: [{ host: '2.2.2.2', port: 8080 }], appVersion: '3.0.0' });
  const text = backup.encodeBackup(payload, '');
  assert.ok(text.includes('"encrypted": false'));
  const dec = backup.decodeBackup(text, '');
  assert.strictEqual(dec.encrypted, false);
  assert.strictEqual(dec.profileCount, 2);
  assert.strictEqual(dec.proxyPool.length, 1);
  assert.throws(() => backup.decodeBackup('', ''), /为空/);
  assert.throws(() => backup.decodeBackup('{bad json', ''), /JSON/);
  assert.throws(() => backup.decodeBackup('{"format":"other","version":1,"profiles":[]}', ''), /不是/);
  assert.throws(() => backup.decodeBackup('{"format":"mirage-env-backup","version":99,"profiles":[]}', ''), /版本/);
  assert.throws(() => backup.decodeBackup('{"format":"mirage-env-backup","version":1,"profiles":"x"}', ''), /缺少环境列表/);
  assert.throws(() => backup.decodeBackup('x'.repeat(backup.LIMITS.maxBytes + 1), ''), /过大/);
  assert.throws(() => backup.encodeBackup(backup.createBackupPayload({ profiles: [] }), ''), /没有可导出/);
});

test('backup: 口令加密（scrypt + AES-256-GCM）往返与防篡改、防错误口令、防恶意 KDF 参数', () => {
  const payload = backup.createBackupPayload({ profiles: sampleProfiles(), appVersion: '3.0.0' });
  const text = backup.encodeBackup(payload, 'pass-1234');
  const env = JSON.parse(text);
  assert.strictEqual(env.encrypted, true);
  assert.strictEqual(env.cipher, 'aes-256-gcm');
  assert.strictEqual(env.kdf.name, 'scrypt');
  assert.ok(!text.includes('环境A') && !text.includes('proxy.example.com'), '密文不应包含明文内容');
  assert.throws(() => backup.decodeBackup(text, ''), /已加密/);
  assert.throws(() => backup.decodeBackup(text, 'wrong-pass'), /口令错误|损坏/);
  const dec = backup.decodeBackup(text, 'pass-1234');
  assert.strictEqual(dec.encrypted, true);
  assert.strictEqual(dec.profileCount, 2);
  assert.strictEqual(dec.payload.profiles[0].name, '环境A');
  assert.strictEqual(dec.payload.profiles[0].proxy.fixed.password, '');

  // 篡改密文应认证失败
  const tampered = JSON.parse(text);
  const raw = Buffer.from(tampered.data, 'base64');
  raw[0] ^= 0xff;
  tampered.data = raw.toString('base64');
  assert.throws(() => backup.decodeBackup(JSON.stringify(tampered), 'pass-1234'), /口令错误|损坏/);

  // 恶意 KDF 参数（超大 N）必须在校验阶段拒绝，不能进入 scrypt 造成内存/CPU 拒绝服务
  const evil = JSON.parse(text);
  evil.kdf.N = 262144;
  assert.throws(() => backup.decodeBackup(JSON.stringify(evil), 'pass-1234'), /参数不受支持|损坏/);
  evil.kdf.N = 16384; evil.kdf.name = 'pbkdf2';
  assert.throws(() => backup.decodeBackup(JSON.stringify(evil), 'pass-1234'), /参数不受支持|损坏/);
  assert.throws(() => backup.encodeBackup(payload, '12'), /至少需要 4 位/);
});

test('backup.mergeProxyPool: 去重合并且不覆盖已有代理、移除密码', () => {
  const existing = [{ host: '1.1.1.1', port: 80, scheme: 'http', username: '', name: 'old' }];
  const incoming = [
    { host: '1.1.1.1', port: 80, scheme: 'http', username: '', password: 'x' },
    { host: '2.2.2.2', port: 8080, scheme: 'socks5', username: 'u', password: 'p', name: '新代理' }
  ];
  const r = backup.mergeProxyPool(existing, incoming);
  assert.strictEqual(r.added, 1);
  assert.strictEqual(r.proxies.length, 2);
  assert.strictEqual(r.proxies[0].name, 'old', '已有条目不应被覆盖');
  assert.strictEqual(r.proxies[1].password, '');
  assert.strictEqual(r.proxies[1].source, 'backup');
});

/* ---------------- ProfileManager v3 ---------------- */
test('ProfileManager v3: 旧环境自动补齐 webgpu/locale，不改变既有身份字段', () => {
  const dir = tmpDir();
  const seed = 'd'.repeat(32);
  const oldFp = fpGen.generateFingerprint(seed, '159.0.0.0', { timezone: 'Asia/Tokyo', language: 'ja' });
  delete oldFp.webgpu; delete oldFp.locale;
  oldFp.customMark = 'keep-me';
  fs.writeFileSync(path.join(dir, 'profiles.json'), JSON.stringify({
    profiles: [{ id: 'p_old', name: '旧环境', group: 'G', note: 'N', seed, machineId: fpGen.machineIdFromSeed(seed), proxy: { mode: 'none' }, options: { timezone: 'Asia/Tokyo', language: 'ja' }, fingerprint: oldFp, createdAt: new Date().toISOString() }],
    defaultProfileId: 'p_old', counter: 1
  }), 'utf8');
  try {
    const pm = new ProfileManager(dir, quietLogger, '159.0.0.0');
    const p = pm.get('p_old');
    assert.strictEqual(p.seed, seed);
    assert.strictEqual(p.name, '旧环境');
    assert.strictEqual(p.fingerprint.webgl.unmaskedRenderer, oldFp.webgl.unmaskedRenderer);
    assert.strictEqual(p.fingerprint.customMark, 'keep-me');
    assert.ok(p.fingerprint.webgpu && p.fingerprint.webgpu.description, '应补齐 webgpu');
    assert.strictEqual(p.fingerprint.locale, 'ja', '应补齐 locale');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8'));
    assert.ok(saved.profiles[0].fingerprint.webgpu, '补齐结果应落盘');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ProfileManager.duplicate: 新 ID/名称/种子/机器码，继承配置但清空运行期通道', () => {
  const dir = tmpDir();
  try {
    const pm = new ProfileManager(dir, quietLogger, '159.0.0.0');
    const src = pm.data.profiles[0];
    src.group = '组A'; src.note = '备注A';
    src.proxy = { mode: 'fixed', channel: { kind: 'relay', localPort: 1234 }, fixed: { scheme: 'http', host: 'h', port: 8080, username: 'u', password: 'p' }, pool: [], poolStrategy: 'round_robin', poolIndex: 0, pinned: true };
    pm._save();
    const c1 = pm.duplicate(src.id);
    assert.ok(c1 && c1.id !== src.id);
    assert.strictEqual(c1.name, src.name + ' 副本');
    assert.notStrictEqual(c1.seed, src.seed);
    assert.notStrictEqual(c1.machineId, src.machineId);
    assert.strictEqual(c1.group, '组A'); assert.strictEqual(c1.note, '备注A');
    assert.strictEqual(c1.proxy.fixed.host, 'h'); assert.strictEqual(c1.proxy.fixed.password, 'p');
    assert.strictEqual(c1.proxy.channel, null);
    assert.ok(c1.fingerprint.webgpu && c1.fingerprint.locale);
    const c2 = pm.duplicate(src.id);
    assert.strictEqual(c2.name, src.name + ' 副本 (2)');
    assert.strictEqual(pm.duplicate('missing'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ProfileManager.importBackupProfiles: 保留唯一种子，重复机器码自动换新，名称去重', () => {
  const dir = tmpDir();
  try {
    const pm = new ProfileManager(dir, quietLogger, '159.0.0.0');
    const existing = pm.data.profiles[0];
    const uniqueSeed = crypto.randomBytes(16).toString('hex');
    const created = pm.importBackupProfiles([
      { name: existing.name, seed: existing.seed, options: { timezone: 'Asia/Tokyo', language: 'ja' }, proxy: { mode: 'none' } },
      { name: '迁移环境', seed: uniqueSeed, options: {}, proxy: { mode: 'fixed', fixed: { host: 'h', port: 1, scheme: 'http' }, channel: { kind: 'core' } } },
      null
    ]);
    assert.strictEqual(created.length, 2);
    assert.notStrictEqual(created[0].id, existing.id);
    assert.notStrictEqual(created[0].machineId, existing.machineId, '种子冲突必须换新种子');
    assert.notStrictEqual(created[0].name, existing.name);
    assert.strictEqual(created[1].seed, uniqueSeed, '唯一机器码可保留原种子');
    assert.strictEqual(created[1].machineId, fpGen.machineIdFromSeed(uniqueSeed));
    assert.strictEqual(created[1].proxy.channel, null);
    assert.strictEqual(created[1].fingerprint.timezone !== undefined, true);
    // 重新加载确认已持久化且无重复 ID
    const pm2 = new ProfileManager(dir, quietLogger, '159.0.0.0');
    const ids = pm2.data.profiles.map(p => p.id);
    assert.strictEqual(new Set(ids).size, ids.length);
    assert.strictEqual(pm2.data.profiles.length, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- Cookie 规范化 ---------------- */
test('cookie-utils: 导出为兼容结构，导入规范化 hostOnly/domain/SameSite/过期时间', () => {
  const exported = cookieUtils.toExportCookie({
    name: 'sid', value: 'abc', domain: '.example.com', path: '/', expires: 1893456000, httpOnly: true, secure: true, sameSite: 'Lax', hostOnly: false
  });
  assert.strictEqual(exported.hostOnly, false);
  assert.strictEqual(exported.session, false);
  assert.strictEqual(exported.sameSite, 'lax');
  assert.strictEqual(exported.expirationDate, 1893456000);

  const hostOnly = cookieUtils.normalizeImportedCookie({ name: 'sid', value: 'v', domain: 'example.com', path: '/', hostOnly: true, secure: true, httpOnly: true, sameSite: 'lax', session: true });
  assert.strictEqual(hostOnly.ok, true);
  assert.strictEqual(hostOnly.cookie.url, 'https://example.com/');
  assert.strictEqual(hostOnly.cookie.domain, undefined, 'hostOnly Cookie 应通过 url 写入而非 domain');
  assert.strictEqual(hostOnly.cookie.sameSite, 'Lax');
  assert.strictEqual(hostOnly.cookie.expires, undefined);

  const domainCookie = cookieUtils.normalizeImportedCookie({ name: 'a', value: 'b', domain: '.example.com', path: '/x', hostOnly: false, secure: false, sameSite: 'no_restriction', expirationDate: Math.floor(Date.now() / 1000) + 3600 });
  assert.strictEqual(domainCookie.ok, false, 'SameSite=None 必须配合 Secure');
  const domainCookie2 = cookieUtils.normalizeImportedCookie({ name: 'a', value: 'b', domain: '.example.com', path: '/x', hostOnly: false, secure: true, sameSite: 'no_restriction', expirationDate: Math.floor(Date.now() / 1000) + 3600 });
  assert.strictEqual(domainCookie2.ok, true);
  assert.strictEqual(domainCookie2.cookie.domain, '.example.com');
  assert.strictEqual(domainCookie2.cookie.sameSite, 'None');
  assert.ok(domainCookie2.cookie.expires > Date.now() / 1000);
  assert.ok(cookieUtils.toExportCookie({ name: 'a', value: 'b', domain: 'example.com', path: '/', expires: -1 }).session);
});

test('cookie-utils: 非法字段被拒绝，parseCookieFile 兼容数组与 {cookies} 两种格式', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.strictEqual(cookieUtils.normalizeImportedCookie({ name: '', value: 'v', domain: 'a.com' }).ok, false);
  assert.strictEqual(cookieUtils.normalizeImportedCookie({ name: 'a;b', value: 'v', domain: 'a.com' }).ok, false);
  assert.strictEqual(cookieUtils.normalizeImportedCookie({ name: 'n', value: 'v', domain: 'bad domain' }).ok, false);
  assert.strictEqual(cookieUtils.normalizeImportedCookie({ name: 'n', value: 'v', domain: 'a.com', path: 'no-slash' }).ok, false);
  assert.strictEqual(cookieUtils.normalizeImportedCookie({ name: 'n', value: 'v', domain: 'a.com', sameSite: 'weird' }).ok, false);
  assert.strictEqual(cookieUtils.normalizeImportedCookie({ name: 'n', value: 'v', domain: 'a.com', expirationDate: now - 10 }).ok, false);
  assert.strictEqual(cookieUtils.parseCookieFile('not json').ok, false);
  assert.strictEqual(cookieUtils.parseCookieFile('{"a":1}').ok, false);
  const arr = JSON.stringify([
    { name: 'ok1', value: '1', domain: 'example.com', path: '/', secure: true },
    { name: '', value: 'bad', domain: 'example.com' },
    { name: 'ok2', value: '2', domain: '.example.com', path: '/', secure: false, hostOnly: false, expirationDate: now + 1000 }
  ]);
  const p1 = cookieUtils.parseCookieFile(arr);
  assert.strictEqual(p1.ok, true);
  assert.strictEqual(p1.cookies.length, 2);
  assert.strictEqual(p1.skipped, 1);
  assert.strictEqual(p1.errors.length, 1);
  const p2 = cookieUtils.parseCookieFile(JSON.stringify({ cookies: [{ name: 'z', value: '1', domain: 'a.com' }] }));
  assert.strictEqual(p2.ok, true);
  assert.strictEqual(p2.cookies.length, 1);
  const built = JSON.parse(cookieUtils.buildCookieFile([{ name: 's', value: 'v', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Strict', expires: now + 100 }]));
  assert.ok(Array.isArray(built) && built[0].name === 's' && built[0].domain === '.example.com');
});

/* ---------------- 更新包完整性校验 ---------------- */
test('updater.verifyDownloadedAsset: 校验文件大小与 GitHub digest（SHA-256）', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'pkg.exe');
    const content = Buffer.from('mirage-update-payload-'.repeat(100));
    fs.writeFileSync(file, content);
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    const good = await updater.verifyDownloadedAsset(file, { size: content.length, digest: 'sha256:' + sha });
    assert.strictEqual(good.ok, true);
    assert.strictEqual(good.verified, 'sha256');
    assert.strictEqual(good.digest, sha);

    const badDigest = await updater.verifyDownloadedAsset(file, { size: content.length, digest: 'sha256:' + '0'.repeat(64) });
    assert.strictEqual(badDigest.ok, false);
    assert.match(badDigest.error, /SHA-256/);

    const badSize = await updater.verifyDownloadedAsset(file, { size: content.length + 1, digest: 'sha256:' + sha });
    assert.strictEqual(badSize.ok, false);
    assert.match(badSize.error, /大小不一致/);

    const sizeOnly = await updater.verifyDownloadedAsset(file, { size: content.length });
    assert.strictEqual(sizeOnly.ok, true);
    assert.strictEqual(sizeOnly.verified, 'size');

    const missing = await updater.verifyDownloadedAsset(path.join(dir, 'nope.exe'), { size: 1 });
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(updater.normalizeDigest('SHA256:' + sha.toUpperCase()), sha);
    assert.strictEqual(updater.normalizeDigest('not-a-digest'), '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('updater.checkForUpdate: 保留 Release 资产 digest 字段（有则带、无则不带）', async () => {
  const release = {
    tag_name: 'v9.9.9', name: 'v9.9.9', body: 'notes', html_url: 'https://example.test/r',
    assets: [
      { name: 'browser-env-fingerprint-Setup-9.9.9.exe', browser_download_url: 'https://example.test/setup', size: 100, digest: 'sha256:' + 'a'.repeat(64) },
      { name: 'browser-env-fingerprint-Portable-9.9.9.exe', browser_download_url: 'https://example.test/portable', size: 90 }
    ]
  };
  const fetchImpl = async (url) => {
    if (String(url).includes('/releases/latest')) return { ok: true, status: 200, text: async () => JSON.stringify(release), json: async () => release };
    return { ok: true, status: 200, text: async () => JSON.stringify({ version: '9.9.8' }), json: async () => ({ version: '9.9.8' }) };
  };
  const r = await updater.checkForUpdate({ currentVersion: '9.9.0', repo: 'x/y', fetchImpl, mirrorBase: '' });
  assert.strictEqual(r.ok, true);
  const setup = r.assets.find(a => a.name.includes('Setup'));
  assert.strictEqual(setup.digest, 'sha256:' + 'a'.repeat(64));
  const portable = r.assets.find(a => a.name.includes('Portable'));
  assert.strictEqual('digest' in portable, false);
  assert.strictEqual(updater.pickInstallerAsset(r, '9.9.9').digest, 'sha256:' + 'a'.repeat(64));
});

/* ---------------- 检测页面板同源/端口白名单守卫 ---------------- */
test('panel-guard: 拒绝跨站/伪造 Host/跨源请求，仅放行本机同源与直接导航', () => {
  const { isAllowedPanelRequest, isAllowedPanelPort, isAllowedPanelUp } = require('../../src/controller/panel-guard');
  const port = 51234;
  const good = { host: '127.0.0.1:' + port, 'sec-fetch-site': 'same-origin' };
  assert.strictEqual(isAllowedPanelRequest(good, port).ok, true);
  assert.strictEqual(isAllowedPanelRequest({ host: 'localhost:' + port, 'sec-fetch-site': 'none' }, port).ok, true);
  assert.strictEqual(isAllowedPanelRequest({ host: '127.0.0.1:' + port }, port).ok, true, '测试/本机客户端无 Sec-Fetch-Site 时放行');
  assert.strictEqual(isAllowedPanelRequest({ host: 'evil.example:' + port }, port).ok, false, '伪造 Host 必须拒绝');
  assert.strictEqual(isAllowedPanelRequest({ host: '127.0.0.1:51235' }, port).ok, false, '端口不匹配拒绝');
  assert.strictEqual(isAllowedPanelRequest({ host: '127.0.0.1:' + port, 'sec-fetch-site': 'cross-site' }, port).ok, false, '跨站请求拒绝');
  assert.strictEqual(isAllowedPanelRequest({ host: '127.0.0.1:' + port, 'sec-fetch-site': 'same-site' }, port).ok, false, '同站不同源也拒绝');
  assert.strictEqual(isAllowedPanelRequest({ host: '127.0.0.1:' + port, origin: 'http://evil.example' }, port).ok, false, '跨源 Origin 拒绝');
  assert.strictEqual(isAllowedPanelRequest({ host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port }, port).ok, true);
  assert.strictEqual(isAllowedPanelRequest({ host: '127.0.0.1:' + port, origin: 'null' }, port).ok, false);
  assert.strictEqual(isAllowedPanelRequest({ host: '127.0.0.1:' + port }, 0).ok, false, '服务未就绪拒绝');

  const allowedPorts = new Set([45678]);
  assert.strictEqual(isAllowedPanelPort(0, allowedPorts), true, '空端口（直连环境）放行');
  assert.strictEqual(isAllowedPanelPort(45678, allowedPorts), true);
  assert.strictEqual(isAllowedPanelPort(45679, allowedPorts), false, '白名单外端口拒绝');
  assert.strictEqual(isAllowedPanelPort('45678abc', allowedPorts), true, 'parseInt 前导数字行为与原有逻辑一致');
  const allowedUps = new Set(['proxy.example:8080']);
  assert.strictEqual(isAllowedPanelUp('', allowedUps), true);
  assert.strictEqual(isAllowedPanelUp('proxy.example:8080', allowedUps), true);
  assert.strictEqual(isAllowedPanelUp('evil.example:22', allowedUps), false);
});
