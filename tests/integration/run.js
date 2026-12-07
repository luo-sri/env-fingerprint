/**
 * 集成测试：验证真实 Chrome 启动 + CDP 指纹注入
 */
'use strict';

const { ChromeLauncher } = require('../../src/controller/chrome-launcher');
const { CdpClient } = require('../../src/controller/cdp-client');
const { ProfileManager } = require('../../src/controller/profile-manager');
const { Logger } = require('../../src/controller/logger');
const fpGen = require('../../src/shared/fp-gen');

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const WebSocket = require('ws');

const DATA_DIR = path.join(os.tmpdir(), 'mirage-test-' + Date.now());
const logger = new Logger(null);

function assertOk(cond, msg) {
  if (!cond) throw new Error('断言失败: ' + msg);
  console.log('  ✓ ' + msg);
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function runTests() {
  console.log('=== MirageBrowser v2 集成测试 ===\n');

  // [1] Chrome 定位
  console.log('[1] Chrome 定位');
  const launcher = new ChromeLauncher(logger);
  assertOk(launcher.isAvailable(), 'Chrome 已找到: ' + launcher.chromePath);

  // [2] 指纹引擎
  console.log('\n[2] 指纹引擎');
  const seed = fpGen.randomSeed();
  const fp = fpGen.generateFingerprint(seed, '150.0.7871.187');
  assertOk(fp.userAgent.includes('Chrome/150.'), 'UA 主版本匹配 Chrome 150');
  assertOk(fp.timezone, '时区: ' + fp.timezone);
  assertOk(fp.webgl.unmaskedRenderer.includes('ANGLE'), 'GPU: ' + fp.webgl.unmaskedRenderer.slice(0, 40));
  assertOk(fp.machineId.length === 36, '机器码格式: ' + fp.machineId);

  // [3] ProfileManager
  console.log('\n[3] 身份管理器');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const pm = new ProfileManager(DATA_DIR, logger, '150.0.7871.187');
  const defaultProfile = pm.getDefault();
  assertOk(defaultProfile, '默认身份已创建: ' + defaultProfile.name);
  assertOk(defaultProfile.fingerprint.userAgent, '默认身份有指纹配置');

  const profile2 = pm.create({ name: '测试身份B' });
  assertOk(pm.list().length === 2, '身份列表 2 项');
  assertOk(profile2.id !== defaultProfile.id, '身份 ID 唯一');

  const oldMachineId = profile2.machineId;
  pm.regenerate(profile2.id);
  const regenerated = pm.get(profile2.id);
  assertOk(regenerated.machineId !== oldMachineId, '一键换环境：机器码已变');

  // [4] Chrome 启动 + CDP 连接
  console.log('\n[4] Chrome 启动 + CDP 注入');
  const profile = pm.getDefault();
  const launchResult = await launcher.launch(profile, { url: 'about:blank' });
  assertOk(launchResult.port > 0, 'Chrome 启动成功，CDP 端口: ' + launchResult.port);

  const cdp = new CdpClient(logger);
  const injectResult = await cdp.connect(launchResult.port, profile);
  assertOk(injectResult.ok, 'CDP 连接成功，注入页面数: ' + injectResult.pagesInjected);

  // [5] 指纹注入验证
  // 注意：CDP 客户端的 WS 连接保持着 addScriptToEvaluateOnNewDocument 注册
  // 测试用独立 WS 连接到同一标签页，导航到新页面 → 注入脚本对该新 document 生效
  console.log('\n[5] 指纹注入验证');
  await sleep(2000);

  const http = require('http');
  const targets = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${launchResult.port}/json/list`, (res) => {
      let body = ''; res.on('data', (c) => body += c);
      res.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
  const pageTarget = targets.find((t) => t.type === 'page');
  assertOk(pageTarget, '找到标签页 target');

  // 测试 WS
  const pageWs = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((r) => pageWs.on('open', r));

  let msgId = 1;
  const pending = new Map();
  pageWs.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    } catch (e) {}
  });
  function cdpSend(method, params) {
    const id = msgId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      pageWs.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  await cdpSend('Page.enable');
  await cdpSend('Runtime.enable');

  // 导航到新页面（CDP 客户端注册的注入脚本会对新 document 执行）
  await cdpSend('Page.navigate', { url: 'data:text/html,<html><body><script>window.__testPage=true</script>test</body></html>' });
  await sleep(3000);

  // 读取 navigator 属性
  const result = await cdpSend('Runtime.evaluate', {
    expression: `JSON.stringify({
      ua: navigator.userAgent,
      platform: navigator.platform,
      languages: navigator.languages.join(','),
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      fpApplied: !!window.__mirageFpApplied
    })`,
    returnByValue: true
  });

  const navInfo = JSON.parse(result.result.value);
  console.log('  实际 UA:    ', navInfo.ua);
  console.log('  期望 UA:    ', profile.fingerprint.userAgent);
  console.log('  platform:   ', navInfo.platform, '(期望:', profile.fingerprint.platform + ')');
  console.log('  languages:  ', navInfo.languages, '(期望:', profile.fingerprint.languages.join(',') + ')');
  console.log('  hwCores:    ', navInfo.hardwareConcurrency, '(期望:', profile.fingerprint.hardwareConcurrency + ')');
  console.log('  timezone:   ', navInfo.timezone, '(期望:', profile.fingerprint.timezone + ')');
  console.log('  fpApplied:  ', navInfo.fpApplied);

  // 脚本注入验证（navigator 属性被覆盖 = 脚本已执行）
  assertOk(navInfo.fpApplied === true, '指纹脚本已执行 (__mirageFpApplied=true)');
  assertOk(navInfo.platform === profile.fingerprint.platform, 'Platform 注入匹配: ' + navInfo.platform);
  assertOk(navInfo.languages === profile.fingerprint.languages.join(','), 'Languages 注入匹配');
  assertOk(navInfo.hardwareConcurrency === profile.fingerprint.hardwareConcurrency, 'CPU 核心数注入匹配: ' + navInfo.hardwareConcurrency + ' vs ' + profile.fingerprint.hardwareConcurrency);

  pageWs.close();
  cdp.disconnect(profile.id);

  // [6] 关闭 Chrome
  console.log('\n[6] 关闭 Chrome');
  launcher.close(profile.id);
  await sleep(2000);
  assertOk(!launcher.get(profile.id), 'Chrome 实例已关闭');

  // 清理
  launcher.closeAll();
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) {}

  console.log('\n=== 全部通过 ✓ ===');
  return true;
}

runTests().catch((err) => {
  console.error('\n✗ 测试失败:', err.message);
  console.error(err.stack);
  process.exit(1);
});
