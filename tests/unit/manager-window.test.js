'use strict';
/**
 * v3.2 多环境统一管理窗口：静态契约与纯逻辑单测
 *  - C# 窗口宿主源码纯 ASCII，含嵌入/遮罩/还原/优雅关闭/消息泵等关键实现
 *  - 隐藏启动器支持 --keep-hidden 与 FRAME= 句柄输出，启动器 keepHidden 透传
 *  - 管理器窗口：关闭四选项、最后环境独立化、测试钩子、复用窗口重置 allowClose
 *  - 主界面：多环境打开方式弹窗、设置项、单环境始终独立规则
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('窗口宿主 C# 源码：纯 ASCII，含窗口嵌入/遮罩/还原/优雅关闭/消息泵关键实现', () => {
  const { buildWindowHostCSharp } = require('../../src/shared/manager-window-cs.js');
  const cs = buildWindowHostCSharp();
  assert.ok(cs.length > 4000, 'C# 源码长度合理');
  assert.ok(/^[\x00-\x7F]*$/.test(cs), 'C# 源码必须纯 ASCII（避免 PowerShell 5.1 编码问题）');
  assert.ok(cs.includes('SetParent(info.hwnd, parentHwnd)'), 'ATTACH 使用 SetParent 嵌入管理器窗口');
  assert.ok(cs.includes('0x40000000L') && cs.includes('0x00CF0000L'), '去标题栏样式并转为 WS_CHILD');
  assert.ok(cs.includes('MirageMaskOverlay') && cs.includes('0x0014') && cs.includes('FillRect'), '遮罩窗口按标签栏采样颜色自绘并拦截点击');
  assert.ok(cs.includes('PrintWindow(hwnd, hdc, 2)'), '按 Chrome 标签栏颜色采样遮罩底色');
  assert.ok(cs.includes('DETACH') && cs.includes('0x00C00000L') && cs.includes('SetParent(info.hwnd, IntPtr.Zero)'), 'DETACH 还原顶层窗口与标题栏三按钮');
  assert.ok(cs.includes('SHOWTOP') && cs.includes('CLOSE') && cs.includes('PostMessageW(ch, 0x0010'), '提供独立显示与优雅关闭命令');
  assert.ok(cs.includes('PeekMessageW') && cs.includes('DispatchMessageW') && cs.includes('ReaderThread'), '常驻宿主主线程运行消息泵（保证遮罩绘制与点击拦截）');
  assert.ok(cs.includes('EnumWindows') && cs.includes('Chrome_WidgetWin_1'), '按浏览器进程 PID 查找 Chrome 主窗口');
  assert.ok(!cs.includes('taskkill') && !cs.includes('TerminateProcess'), '宿主不直接结束进程（关闭仍走启动器精确清理）');
  assert.ok(cs.includes('CLIENT') && cs.includes('GetClientRect(parentHwnd') && cs.includes('WINDOWRECT'), '返回父客户区真实物理尺寸与窗口位置（高 DPI / 最大化布局正确）');
  assert.ok(cs.includes('AttachThreadInput') && cs.includes('ForceFocus'), '跨进程 AttachThreadInput 把键盘焦点交给嵌入 Chrome（复制等快捷键正常）');
  assert.ok(cs.includes('EnforceLayout') && cs.includes('0x001F') && cs.includes('PostMessageW(info.hwnd'), '周期校正嵌入窗口位置并发送 WM_CANCELMODE 终止拖动');
  assert.ok(cs.includes('CreateRoundRectRgn') && cs.includes('SetWindowRgn'), '嵌入窗口与遮罩圆角裁切，与舞台卡片协调');
  assert.ok(cs.includes('EVENT NEWWIN') && cs.includes('EVENT WINGONE'), '发现无障碍新建窗口/嵌入窗口销毁事件');
});

test('窗口宿主 Node 封装：提供 attach/detach/resize/show/hide/focus/raise/find/state/postClose/showTop/clientSize/windowRect/info', () => {
  const { WindowHost, ensureHelper } = require('../../src/controller/window-host.js');
  assert.equal(typeof ensureHelper, 'function');
  const proto = WindowHost.prototype;
  for (const m of ['start', 'call', 'attach', 'detach', 'resize', 'show', 'hide', 'focus', 'raise', 'find', 'state', 'postClose', 'showTop', 'close', 'clientSize', 'windowRect', 'info']) {
    assert.equal(typeof proto[m], 'function', 'WindowHost 缺少方法 ' + m);
  }
  const hostSrc = read('src/controller/window-host.js');
  assert.ok(hostSrc.includes("line.startsWith('EVENT ')") && hostSrc.includes('this.onEvent'), '解析宿主 EVENT 事件并回调');
  assert.ok(hostSrc.includes('mirage-window-host.exe') && hostSrc.includes('System.Drawing'), '按源码哈希编译缓存窗口宿主 exe（含 System.Drawing 采样）');
  assert.ok(hostSrc.includes("--parent") && hostSrc.includes('READY'), '宿主以父窗口句柄启动并就绪');
});

test('隐藏启动器：支持 --keep-hidden 保持隐藏与 FRAME= 句柄输出（供统一窗口嵌入前不闪独立窗口）', () => {
  const { buildHiddenLauncherCSharp } = require('../../src/shared/hidden-launch-cs.js');
  const cs = buildHiddenLauncherCSharp();
  assert.ok(cs.includes('--keep-hidden') && cs.includes('keepHidden'), '支持保持隐藏参数');
  assert.ok(cs.includes('"FRAME=" + h.ToInt64()'), '输出主窗口句柄 FRAME=');
  assert.ok(cs.includes('!keepHidden && !IsWindowVisible(h)'), '保持隐藏模式下不调用 ShowWindow 显示');
  const iconSrc = read('src/controller/chrome-icon.js');
  assert.ok(iconSrc.includes('if (o.keepHidden) exeArgs.push(\'--keep-hidden\')') && iconSrc.includes('FRAME='), 'launchHidden 透传 keepHidden 并解析 FRAME');
  assert.ok(iconSrc.includes('frameHwndPromise'), '返回主窗口句柄 Promise');
  const launcherSrc = read('src/controller/chrome-launcher.js');
  assert.ok(launcherSrc.includes('launchHidden(this.chromePath, args, { keepHidden: !!opts.keepHidden, embedParent: opts.embedParent || 0, embedRect: opts.embedRect || null })'), 'launch 支持 keepHidden 与预嵌入参数');
  assert.ok(launcherSrc.includes('frameHwndPromise') && launcherSrc.includes('hwnd: 0') && launcherSrc.includes('embedded: false'), '实例记录窗口句柄与嵌入状态');
  assert.ok(launcherSrc.includes('async closeAsync(profileId)'), '提供异步优雅关闭，避免统一窗口关闭环境时阻塞主进程');
  assert.ok(cs.includes('GetParent(h) == IntPtr.Zero') && cs.includes('ShowWindow(h, 0)') && cs.includes('hidOnce') && cs.includes('PreEmbed(h, embedParent, ex, ey, ew, eh)'), 'keepHidden 期间 Chrome 自行显示时强制隐藏/预嵌入管理器窗口');
  assert.ok(cs.includes('--embed-parent') && cs.includes('--embed-rect') && cs.includes('SetWindowLongPtr64(h, -16'), '支持预嵌入参数并在显示前直接去可见样式+改父窗口');
  assert.ok(cs.includes('ICON_PROP') && cs.includes('GetPropW') && cs.includes('IsValidIcon') && cs.includes('SetPropW'), '隐藏启动器使用图标戳+句柄有效性协调图标');
  const iconSrcStamp = read('src/controller/chrome-icon.js');
  assert.ok(iconSrcStamp.includes('EnsureIcon') && iconSrcStamp.includes('ComputeStamp') && iconSrcStamp.includes('GetIconInfo'), 'PS watcher 使用图标戳+句柄有效性协调图标');
  const guardCs = require('../../src/shared/env-icon-guard-cs.js').buildEnvIconGuardCSharp();
  assert.ok(guardCs.includes('EnsureWindowIcon') && guardCs.includes('ICON_PROP') && guardCs.includes('GetIconInfo'), '常驻 guard 使用图标戳+句柄有效性协调图标');
});

test('管理器窗口：最后环境自动独立化、关闭四选一、窗口复用重置关闭守卫', () => {
  const src = read('src/controller/manager-window.js');
  assert.ok(src.includes("buttons: ['退出全部环境', '最小化到后台', '仅关闭当前环境', '取消']"), '关闭管理器弹窗四选项');
  assert.ok(src.includes('退出全部环境：关闭所有环境并关闭管理窗口') && src.includes('最小化到后台：管理窗口最小化'), '弹窗说明文案完整');
  assert.ok(src.includes('async _promoteLastInQueue()') && src.includes('this.host.detach(e.hwnd, rect)') && src.includes('inst.embedded = false'), '只剩最后一个环境时 detach 还原独立窗口');
  assert.ok(src.includes("if (this.envs.size === 1) {") && src.includes('await this._promoteLastInQueue()'), '关闭到剩 1 个自动独立化');
  assert.ok(src.includes('this.allowClose = false;') && src.includes('this._closeDialogOpen = false;'), '复用实例重开窗口时重置关闭守卫');
  assert.ok(src.includes('MIRAGE_TEST_MANAGER_CLOSE') && src.includes('.test-manager-close'), '提供仅测试用的关闭选项钩子');
  assert.ok(src.includes("this.host.postClose(e.hwnd)"), '关闭嵌入环境先向 Chrome 窗口发 WM_CLOSE 优雅退出');
  assert.ok(src.includes('_adoptRunning') && src.includes('await this.host.hide(h)') && src.includes('await this.host.attach(h, rect)'), '已运行独立窗口并入：先隐藏再嵌入（不刷新页面）');
  assert.ok(src.includes('_enqueue(') && src.includes('this._queue = run.then'), '管理器窗口操作串行化，避免切换/布局竞态');
  assert.ok(src.includes('_adoptNewWindow') && src.includes('EVENT NEWWIN') && src.includes("suffix = isIncognito ? ' · 无痕' : ' · 新窗口'"), '环境新建窗口（含无痕）自动并入管理器为附加条目');
  assert.ok(src.includes('setCollapsed') && src.includes('managerSidebarCollapsed'), '侧栏折叠持久化与嵌入区域联动');
  assert.ok(src.includes("win.on('focus'") && src.includes('this.host.raise()'), '窗口聚焦时重新置顶当前 Chrome 与遮罩');
  assert.ok(src.includes('screen.getDisplayMatching') && src.includes('scaleFactor'), '按显示器缩放换算内容区物理像素');
  assert.ok(!src.includes('taskkill') && !src.includes('chrome.exe'), '管理器不直接杀进程（统一走 launcher.closeAsync）');
});

test('主进程与界面：统一窗口 IPC / 单环境独立规则 / 启动弹窗 / 设置项', () => {
  const mainSrc = read('src/controller/main.js');
  assert.ok(mainSrc.includes("ipcMain.handle('manager:state'") && mainSrc.includes("ipcMain.handle('manager:switch'") && mainSrc.includes("ipcMain.handle('manager:closeEnv'") && mainSrc.includes("ipcMain.handle('manager:setSidebar'"), '主进程注册管理器 IPC（含侧栏折叠）');
  assert.ok(mainSrc.includes('incogOpts.keepHidden = true') && mainSrc.includes('await manager.addEnv(tempProfile.id, result.hwnd || 0)'), '无痕环境在管理器打开时并入统一窗口');
  assert.ok(mainSrc.includes('new ManagerWindow(') && mainSrc.includes('launcher.closeAsync(profileId)'), '主进程初始化管理器并接入异步关闭');
  assert.ok(mainSrc.includes('launchOpts.keepHidden = true;') && mainSrc.includes('launchOpts.embedParent = prep.parentHwnd;') && mainSrc.includes('await manager.addEnv(profileId, result.hwnd || 0)'), '统一启动先隐藏/预嵌入再并入管理器');
  assert.ok(mainSrc.includes('manager.handleChromeExit(profileId)'), 'Chrome 退出/关闭时同步管理器');
  const uiHtml = read('src/ui/index.html');
  assert.ok(uiHtml.includes('id="launch-mode-modal"') && uiHtml.includes('data-mode="separate"') && uiHtml.includes('data-mode="unified"') && uiHtml.includes('id="launch-mode-remember"'), '启动选择弹窗：独立/统一 + 记住选择');
  assert.ok(uiHtml.includes('id="set-multi-env-mode"') && uiHtml.includes('value="ask"') && uiHtml.includes('value="separate"') && uiHtml.includes('value="unified"'), '设置 → 常规：多环境打开方式三项');
  const uiJs = read('src/ui/index.js');
  assert.ok(uiJs.includes('if (n === 1 && running === 0) return { unified: false };'), '只启动一个环境且无其他环境时始终独立窗口');
  assert.ok(uiJs.includes('const pending = Object.keys(launchBusy || {})'), '启动中的环境也计入已有运行环境（避免绕过弹窗）');
  assert.ok(uiJs.includes("multiEnvOpenMode: res.unified ? 'unified' : 'separate'"), '记住选择写入设置');
  assert.ok(uiJs.includes("api.invoke('chrome:launch', id, placement.unified ? { unified: true } : undefined)"), '单环境启动按选择传入 unified');
  assert.ok(uiJs.includes("const launchOpts = placement.unified ? { unified: true } : undefined;"), '批量启动按选择传入 unified');
  const preloadSrc = read('src/controller/preload.js');
  assert.ok(preloadSrc.includes("'manager:state', 'manager:switch', 'manager:closeEnv', 'manager:setSidebar'") && preloadSrc.includes("'manager:stateChanged'"), 'preload 白名单与事件通道');
  const mgrHtml = read('src/ui/manager.html');
  assert.ok(mgrHtml.includes('id="env-search"') && mgrHtml.includes('id="env-list"') && mgrHtml.includes('id="env-count"'), '管理器侧栏：搜索框 / 环境列表 / 计数');
  assert.ok(mgrHtml.includes('id="sb-toggle"') && mgrHtml.includes('id="sb-github"') && mgrHtml.includes('luo-sri/env-fingerprint'), '管理器侧栏：折叠按钮与 GitHub 仓库入口');
  const mgrJs = read('src/ui/manager.js');
  assert.ok(mgrJs.includes("manager:setSidebar") && mgrJs.includes("app:openRepo"), '管理器侧栏调用折叠/打开仓库通道');
  assert.ok(mgrHtml.includes('Content-Security-Policy') && mgrHtml.includes("default-src 'self'"), '管理器页面带 CSP');
});
