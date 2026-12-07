# PROJECT_DECISIONS — 关键决策记录

## D1. 用 Electron 而非编译 Chromium 源码（2026-08-05）
- 背景：用户要求"基于谷歌浏览器开源项目"。Chromium 源码编译需 depot_tools+VS 工具链+~100GB+数小时/次，本环境不可行。
- 决策：Electron（其内核即 Chromium 开源项目），UA 主版本与实际内核保持一致。
- 影响：继承 Chromium 全部浏览能力；JS 注入式指纹伪装在极端风控下弱于源码级（已如实记录风险）；保留后续升级源码级方案的路径。

## D2. 用 CDP 注入而非 preload 注入（2026-08-05）
- 背景：contextIsolation=true（安全底线）下 preload 运行于隔离世界，无法改写页面主世界的 navigator 等。
- 决策：通过 webContents.debugger 附加 CDP，`Page.addScriptToEvaluateOnNewDocument` 在主世界、所有 frame（含 iframe）页面脚本之前执行。与 puppeteer-stealth 同原理。
- 风险处理：debugger 附加失败时降级为 preload 顶层注入并记录告警；CDP 注入脚本保持幂等。

## D3. 噪声恒定而非每次随机（2026-08-05）
- 每次刷新都变的指纹会被风控判定为作弊。所有噪声由 seed 派生，同身份恒定，跨身份互异。

## D4. 零运行时依赖（2026-08-05）
- 主进程/渲染层全部手写原生 JS，不引入第三方运行时库 → 供应链攻击面最小、无构建步骤、审计简单。
- 开发依赖仅 electron + playwright-core（测试用，均官方源/镜像）。

## D5. Session 分区做身份隔离（2026-08-05）
- Chromium 原生 partition 隔离 Cookie/存储/缓存，比自建多进程方案简单且可靠。
- 持久身份用 `persist:` 分区；临时身份用内存分区（关闭即焚）。

## D6. 内部页面用自定义协议 mirage://（2026-08-05）
- 注册为 standard+secure+stream 特权 scheme，映射本地文件；与外部 http(s) 完全隔离。

## D7. 代理 IP 资源由用户自备（2026-08-05）
- 软件提供绑定/轮换/防泄露/测速，不提供 IP 资源本身（合规与成本考虑）。已在界面与文档显著说明。

## D8. 窗口缩放适配替代网页响应式（2026-08-05）
- 本项目为 Windows 桌面应用，规范第7条多尺寸要求按"窗口 960~1920px 任意缩放 + 高分屏"执行，控件不溢出、不遮挡、可点击。

## D9. 自定义协议需在每个分区 session 注册 handler（2026-08-05）
- 现象：分区 session（session.fromPartition）的渲染进程 loadURL('mirage://…') 返回 ERR_FAILED，主进程 net.fetch 正常。
- 决策：protocol.handle 在默认 session 注册；同时通过 ses.protocol.handle 在每个分区 session 注册（共享 mirage-protocol.js 模块）。

## D10. WebContentsView 创建时先激活渲染进程再注入（2026-08-05）
- 现象：新建 WebContentsView 立即 attach 调试器 sendCommand 永久挂起（渲染进程未激活）。
- 决策：createTab 流程 = loadURL('about:blank') → attach 注入 → ensureProxy → 导航目标 URL。

## D11. 页面查找用 DOM JS 方案（2026-08-05）
- 现象：Electron 43 WebContentsView 的 webContents.findInPage 不触发 found-in-page 事件。
- 决策：Ctrl+F 走 tabs:findJs（executeJavaScript 遍历文本节点查找+高亮+计数），不依赖 findInPage。

## D12. 代理测试目标必须为非回环地址（2026-08-05）
- 现象：Chromium 强制 loopback（127.0.0.1）流量 DIRECT，即使 proxyBypassRules 为空；代理测试目标在 127.0.0.1 时迷你代理收不到请求。
- 决策：目标服务器监听 0.0.0.0，测试用局域网 IP 访问；无局域网 IP 时该测试跳过并说明。
