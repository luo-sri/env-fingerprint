'use strict';
/**
 * 安全桥接一致性测试
 *
 * 背景（真实踩坑）：v2.3.0 新增 IPC 时漏在 preload.js 白名单里加通道，
 * UI 调用直接被 preload 拦截返回"未知通道"，用户看到的是"点了没反应"。
 * 这类问题在沙箱里无法通过启动 GUI 发现，必须用静态一致性检查兜住。
 *
 * 断言：
 *   1. UI 里每一处 api.invoke('x') 都在 preload 白名单中；
 *   2. preload 白名单里每个通道都有对应的 ipcMain.handle 实现；
 *   3. main.js 注册的 handle 与 preload 白名单无遗漏差集（反向检查）。
 */
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const preloadSrc = read('src/controller/preload.js');
const mainSrc = read('src/controller/main.js');
const uiSrc = read('src/ui/index.js');

function unique(arr) { return [...new Set(arr)]; }

// preload 白名单（只取 channels 数组字面量内的字符串，避免把事件名也算进来）
const allowBlock = (preloadSrc.match(/const channels = \[([\s\S]*?)\];/) || [])[1] || '';
const allow = unique([...allowBlock.matchAll(/'([a-z]+:[A-Za-z]+)'/g)].map(m => m[1]));

// UI 实际调用
const uiCalls = unique([...uiSrc.matchAll(/api\.invoke\(\s*'([^']+)'/g)].map(m => m[1]));

// 主进程实现
const handled = unique([...mainSrc.matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)].map(m => m[1]));

test('preload 白名单非空且格式正确', () => {
  assert.ok(allow.length > 20, '白名单数量异常：' + allow.length);
  allow.forEach(c => assert.match(c, /^[a-z]+:[A-Za-z]+$/, '通道命名不规范：' + c));
});

test('UI 调用的每个通道都在 preload 白名单里（否则报"未知通道"）', () => {
  const missing = uiCalls.filter(c => !allow.includes(c));
  assert.deepStrictEqual(missing, [], 'preload 缺少通道：' + missing.join(', '));
});

test('preload 白名单里的每个通道都有主进程实现', () => {
  const missing = allow.filter(c => !handled.includes(c));
  assert.deepStrictEqual(missing, [], '缺少 ipcMain.handle：' + missing.join(', '));
});

test('主进程注册的通道都已暴露给 UI（避免写了实现但 UI 调不到）', () => {
  const missing = handled.filter(c => !allow.includes(c));
  assert.deepStrictEqual(missing, [], 'preload 未暴露：' + missing.join(', '));
});

test('UI 事件监听的通道与 preload 的 on() 支持项一致', () => {
  const uiEvents = unique([...uiSrc.matchAll(/api\.on\(\s*'([^']+)'/g)].map(m => m[1]));
  const supported = unique([...preloadSrc.matchAll(/channel === '([^']+)'/g)].map(m => m[1]));
  const missing = uiEvents.filter(c => !supported.includes(c));
  assert.deepStrictEqual(missing, [], 'preload on() 不支持：' + missing.join(', '));
});
