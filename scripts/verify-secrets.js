'use strict';
/**
 * 真实 Electron 环境验证：凭据落盘加密（safeStorage / DPAPI）
 *
 * 运行：npx electron scripts/verify-secrets.js
 * 判定：磁盘上不应出现明文密码 / 明文 token，且读回后能还原。
 */
const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

app.disableHardwareAcceleration();

app.whenReady().then(() => {
  let failed = 0;
  const check = (name, ok, extra) => {
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  [' + extra + ']' : ''));
    if (!ok) failed++;
  };

  try {
    const secrets = require('../src/controller/secrets');
    const { SecretStore } = require('../src/controller/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirage-sec-'));

    console.log('safeStorage 可用:', secrets.available());
    check('safeStorage 在当前系统可用（DPAPI）', secrets.available());

    const store = new SecretStore(dir);

    // 1) 代理池：密码
    store.write('proxypool', {
      proxies: [
        { host: '1.2.3.4', port: 8080, username: 'u1', password: 'P@ss-token-123' },
        { host: '5.6.7.8', port: 1080, username: '', password: '' }
      ]
    });
    const rawPool = fs.readFileSync(path.join(dir, 'proxypool.json'), 'utf8');
    check('proxypool.json 不含明文密码', !rawPool.includes('P@ss-token-123'), rawPool.slice(0, 40) + '…');
    check('proxypool.json 使用 enc:v1 前缀', rawPool.includes('enc:v1:'));
    const backPool = store.read('proxypool', null);
    check('密码读回可还原', backPool.proxies[0].password === 'P@ss-token-123');
    check('空密码保持为空', backPool.proxies[1].password === '');

    // 2) settings：订阅 token
    store.write('settings', {
      subscriptions: [{ url: 'https://example.com/api/v1/client/subscribe?token=SECRET123', urlMasked: '订阅 token=***' }]
    });
    const rawSet = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
    check('settings.json 不含明文 token', !rawSet.includes('SECRET123'));
    const backSet = store.read('settings', {});
    check('订阅链接读回可还原', backSet.subscriptions[0].url.includes('SECRET123'));

    // 3) profiles：环境里固定的代理密码
    store.write('profiles', {
      profiles: [{ id: 'p_1', proxy: { fixed: { host: '1.2.3.4', port: 8080, password: 'ENV-PASS' }, channel: { upstream: { password: 'UP-PASS' } } } }]
    });
    const rawProf = fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8');
    check('profiles.json 不含环境代理密码', !rawProf.includes('ENV-PASS') && !rawProf.includes('UP-PASS'));
    const backProf = store.read('profiles', null);
    check('环境代理密码读回可还原',
      backProf.profiles[0].proxy.fixed.password === 'ENV-PASS' &&
      backProf.profiles[0].proxy.channel.upstream.password === 'UP-PASS');

    // 4) 备份自愈的端到端验证（真实磁盘）
    //    需要先有"上一次的备份"：写两次 → 第二次写之前会把第一份留成 .bak
    store.write('proxypool', { proxies: [{ host: '1.2.3.4', port: 8080, password: 'P@ss-token-123' }] });
    fs.writeFileSync(path.join(dir, 'proxypool.json'), '{ 坏掉的 json', 'utf8');
    const healed = store.read('proxypool', null);
    check('主文件写坏后可自愈并拿回上一次内容', !!healed && healed.proxies && healed.proxies[0].password === 'P@ss-token-123');

    console.log('\n结论: ' + (failed === 0 ? 'ALL PASS' : failed + ' 项失败'));
  } catch (e) {
    console.log('FAIL 异常: ' + (e && e.stack || e));
    failed++;
  }

  app.exit(failed === 0 ? 0 : 1);
});
