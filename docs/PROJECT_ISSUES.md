# PROJECT_ISSUES — 问题清单

> **重要勘误（v2.4.5，2026-12-07）**
> 本文档开头到「v2.4.2」之前的条目（ID 1–17 等）属于**已废弃的 v1 Electron 壳架构**——
> 那时候浏览器是 Electron 自己渲染的，才有 `mirage://` 自定义协议、`WebContentsView`、
> `ui-popup`、`webContents.debugger` 这些坑。
> **v2 起改为「启动真实 Chrome + CDP 注入」**，这些条目只作历史参考，
> **不要按它们的描述去改现在的代码**（会改错地方）。
> 当前真实架构与状态请看 `docs/PROJECT_STATUS.md`；最新变更看 `docs/PROJECT_CHANGELOG.md`。

| ID | 描述 | 严重级 | 根因 | 状态 | 验证 |
|----|------|--------|------|------|------|
| 1 | playwright `_electron.launch` 连接后挂起（90s 超时） | 高 | playwright-core 1.62.1 与 Electron 43 的 electron hook 不兼容（WS 已连接但初始化不返回） | 已解决 | E2E 改用 spawn + 原始 CDP 驱动 |
| 2 | 页面内 `<script>` 不执行 | 高 | 测试页 srcdoc 内联 `</script>` 使 HTML 解析器提前截断脚本块 | 已解决 | srcdoc 字符串拼接拆开 `</scr`+`ipt>`；E2E 27/27 |
| 3 | 指纹注入脚本未执行（__fpDbg=0） | 高 | createTab 中 addScriptToEvaluateOnNewDocument 与 loadURL 竞态；且 WebContentsView 新建时渲染进程未激活导致 sendCommand 挂起 | 已解决 | createTab 流程：about:blank → 注入 → 导航 |
| 4 | 原生 getHighEntropyValues 永久挂起 | 高 | Electron 中 UA-CH 依赖浏览器进程 IPC，实现有缺陷 | 已解决 | 注入脚本无条件覆盖 userAgentData（不再依赖 NavigatorUAData 存在） |
| 5 | 注入页面主线程疑似被占 | 高 | `tzOffsetMinutes` catch 分支调用已覆盖的 `getTimezoneOffset` 无限递归 | 已解决 | catch 返回 CFG.tzOffset 兜底，杜绝递归 |
| 6 | mirage:// 内部页面加载 ERR_FAILED | 高 | 分区 session（fromPartition）渲染进程不认识自定义 scheme；net.fetch(file://) 受限 | 已解决 | mirage-protocol.js 在默认+所有分区 session 注册 handler；fs 读取 |
| 7 | WebRTC 泄露真实公网 IP | 高 | sanitize 正则错误（candidate 协议字段在 IP 前）；onicecandidate 属性绕过 addEventListener 包装 | 已解决 | 修正正则 + RTCIceCandidate/RTCSessionDescription getter sanitize + onicecandidate setter 拦截 |
| 8 | 代理链路失效 | 高 | `<-loopback>` 表示回环不走代理（误解）；proxyRules 格式错误；applyProxy 时序（session 未创建）；Chromium 强制 loopback DIRECT | 已解决 | bypass 置空；rule 改 `scheme=host:port`；proxyReady 缓存；测试用局域网 IP |
| 9 | 首页不显示身份环境信息 + 切换无提示（用户反馈） | 高 | (1) mirage:// 协议 handler 未支持静态资源，`mirage://newtab/pages.js` 被返回 HTML → 内部页 JS 加载失败、脚本中断；(2) newtab 用 `profiles:list[0]` 猜测身份；(3) `language='auto'` 未排除 → languages=['auto','auto']；(4) tabs:state 事件早于 UI 订阅丢失 | 已解决 | mirage-protocol 按扩展名分发静态资源；新增 profiles:current（session 反查）；fp-gen 修复 + 自愈；tabs:state:get 主动拉取；E2E 29/29（含 2 项 UI 回归） |
| 10 | 远程调试端口实例下 CDP evaluate 挂起 | 中 | 常规实例 + remote-debugging-port 运行一段时间后 Runtime.evaluate 无响应（与 webContents.debugger 注入冲突或渲染进程状态有关） | 已缓解 | E2E 验证统一走 MIRAGE_USER_DATA spawn 模式（独立实例）；不影响正常使用 |
| 11 | 界面被遮挡 / 按钮无法点击（用户反馈） | 高 | Electron WebContentsView 独立渲染层叠加在 chrome UI 之上，chrome UI 的 fixed 浮层（菜单/弹窗）延伸到页面区域即被遮挡 | 已解决 | 新增 ui-popup.js + popup.html：菜单/弹窗/下拉全部改独立无边框 BrowserWindow（与 Chrome 菜单同原理） |
| 12 | 环境切换弹窗偶发不显示 | 中 | fire-and-forget 的 ui:popup:hideAll 偶发晚于弹窗创建到达主进程，把新弹窗关闭 | 已解决 | showPopup 先 await hideAll 再 show（顺序执行） |
| 13 | preload 向远程网站暴露 window.mirage（安全） | 高 | tab 的 WebContentsView 也挂 preload，任意网站页面可调用 invoke 窃取身份/代理密码/浏览数据，甚至 test:exec | 已解决 | preload 仅对受信页面（mirage:// 与 chrome/popup file://）exposeInMainWorld |
| 14 | 设置保存崩溃 | 高 | settings.html 重复 id "s-proxy-pool"（div+textarea），getElementById 恒返回 div，parsePool 抛 TypeError | 已解决 | 外层 div 改 id="s-proxy-pool-wrap"，textarea 保持原 id |
| 15 | 主菜单"放大/缩小"死按钮 | 中 | doZoom 定义在 bind() 闭包内，handleMenuAction（模块级）调用 ReferenceError | 已解决 | doZoom/openFind 提升为模块级 |
| 16 | Electron window.prompt 不可用 | 中 | 批量创建身份用 window.prompt → 恒返回 null → 静默无反应 | 已解决 | 改为自建输入弹窗 |
| 17 | 标签聚焦后快捷键失效 | 中 | 快捷键仅绑定 chrome 外壳 document keydown，WebContentsView 聚焦后 Ctrl+T/W/F 等全部失效 | 已解决 | tabs.js 挂 before-input-event → chrome:shortcut 转发 chrome UI 统一处理 |

## v2.4.2（2026-11-02）出口 IP 取证超时问题单

| ID | 描述 | 严重级 | 根因 | 状态 | 验证 |
|----|------|--------|------|------|------|
| 51 | 出口 IP 取证可能永不返回，导致启动浏览器/批量巡检卡死 | 致命 | `sock.setTimeout()` 是 idle 计时器，对端每吐 1 字节就重置；"慢速滴流/半握手"代理使其永不触发 | 已解决 | 加绝对计时器；7 个实测卡死代理全部 9.0~9.1s 返回 |
| 52 | 单次取证最坏耗时可达 2×timeout | 高 | 2 个回显服务各拿一份接近完整的预算，串联叠加 | 已解决 | `egressViaProxy` 顶层 timeout+800ms 硬上限；单批耗时 14.0s → 9.0~9.8s |

## v2.4.3（2026-11-02）用户实测问题单

| ID | 描述 | 严重级 | 根因 | 状态 | 验证 |
|----|------|--------|------|------|------|
| 53 | 同步的新代理不显示所属地区 | 高 | 同步代码只标注前 100 个代理，且映射表只有 17 个国家；其余国家 region 为空字符串 | 已解决 | 改用 tagProxyRegions（100+ 国家 + countryCode 回退）覆盖全部代理；实测 6/6 标注，其中 4 个（柬埔寨/阿塞拜疆/印尼/瑞士）旧版必然为空 |
| 54 | 代理池显示"可用"，新建环境检测 IP 却失败 | 致命 | "可用"判据是 testProxyUsable（能连 example.com），与"出口 IP 真的变了"不是一回事 | 已解决 | 同步最终验证改出口 IP 取证（同 IP 只留 1 个）；checkProxy 失败时自动救援并告知换成了哪个 |
| 55 | 用了海外代理仍打不开 Google/YouTube | 高 | 免费代理多数只做端口转发，出口仍在国内（客观限制）；旧界面无法让用户区分"代理坏了"和"代理不能翻墙" | 已解决 | 检测页新增 10 站点实时测速 + 四档结论（全通/部分/只能访问普通网站/链路故障） |
| 56 | 换 IP / 换环境响应太慢 | 高 | 换节点是"切一个→取证 12s→失败再切"（4 个候选最坏 48s）；代理候选串行 8×9s=72s | 已解决 | 节点先并行探活（各 2s）再切，出口复验 12s→7s；代理候选分组并行 3 个，最坏约 21s |
| 57 | 启动的是"谷歌浏览器"而非自己的产品 | 中 | 架构决定：驱动真实 Chrome，不重编译 Chromium | 已处理 | 标题品牌化（产品名+环境名）+ 新增 --app 独立窗口模式；README/FAQ 说明取舍 |
| 58 | 检测页缺少海外站点测速与快捷访问 | 中 | 原检测页只有 3 个站点且无跳转入口 | 已解决 | 10 站点实时测速 + 打开按钮 + 重测 |
| 59 | 缺完整开发/使用/维护文档 | 高 | 文档只有内部进度日志，不适合开源交付 | 已解决 | README + ARCHITECTURE/USER_GUIDE/MAINTENANCE/DEVELOPMENT/FAQ/RELEASE + CONTRIBUTING + LICENSE + 3 张图 |
| 60 | 缺 Windows 一键安装包 | 高 | 只有开发模式运行 | 已解决 | electron-builder：NSIS 安装包 + 便携版，内置内核走 extraResources |
| 61 | 缺 GitHub 开源工程化 | 高 | 无 git 仓库、无 .gitignore、大文件无法入库 | 已解决 | git 仓库 + .gitignore（排除内核/用户数据/临时产物）+ scripts/fetch-mihomo.js 一键下载内核 |

## 已知固有限制（非缺陷，如实记录）
1. JS 注入式指纹伪装弱于 Chromium 源码级修改（商业产品如 AdsPower 为源码级）。缓解：UA 主版本与真实内核一致、CDP 主世界注入、噪声恒定。
2. 字体枚举类检测只能部分伪装（受 OS 实际字体限制，可叠加 measureText 噪声）。
3. TLS/JA3 指纹跟随 Electron 内置 Chromium（与声称的 UA 主版本一致，自洽）。
4. Electron 43 WebContentsView 的 `webContents.findInPage` 不触发 found-in-page 事件 → 页面查找用 DOM JS 方案（tabs:findJs）实现。
5. Chromium 强制 loopback（127.0.0.1/localhost）流量不走代理（安全设计）→ 代理仅对非回环目标生效；如需访问本地服务需直连。
6. 自定义 mirage:// 协议未实现扩展 API；仅内部页面使用，不影响外部网站。

## v2.4.0（2026-11-02）一环境一独立 IP 改造问题单

| ID | 描述 | 严重级 | 根因 | 状态 | 验证 |
|----|------|--------|------|------|------|
| 40 | 代理 IP 不生效（用户核心诉求） | 致命 | 全环境共用 mixed-port + 全局节点组，无法一环境一 IP | 已解决 | 每环境独立 listener + select 组，双环境实测 IP 不同 |
| 41 | 认证代理（用户名密码）完全不可用 | 致命 | relay 认证头拼在 `\r\n\r\n` 之后落进 body → 上游 407 | 已解决 | test-relay 断言上游收到正确 Proxy-Authorization |
| 42 | 中继隧道建立后立刻不可用 | 致命 | 移除 data 监听前未 `pause()`，unshift 的 TLS 数据被丢弃 | 已解决 | test-relay CONNECT 双向透传通过 |
| 43 | 通道配置重复累积、每次白热加载 | 高 | `buildConfig` 未清空 `this.channels` | 已解决 | 通道数稳定、syncChannels 比较一致 |
| 44 | 换 IP 经常失败 | 高 | `switchNode` 只试 1 个节点；未校验出口 IP 是否真变 | 已解决 | 最多试 4 个候选且强制校验 IP 变化 |
| 45 | 环境被钉死在失效节点 | 高 | ensureChannel 重试失败后未回退 `ch.node` | 已解决 | 失败时回退原节点并返回明确错误 |
| 46 | 无痕环境与源环境同 IP | 高 | 直接复制 `proxy.channel`（含端口） | 已解决 | 清空 channel 后重新 prepareProxy + 出口 IP 校验 |
| 47 | 手动代理填了不生效 | 致命 | 只写 settings.manualProxy，无环境引用 | 已解决 | 新增 `profiles:applyManualProxy`（取证→中继→写入环境→重启） |
| 48 | 单代理测试误判可用 | 高 | 只看 CONNECT 200 | 已解决 | 改为出口 IP 取证，出口 IP == 本机 IP 判失败 |
| 49 | 启动即全量网络检测导致卡顿 | 中 | bootstrap 每次刷新都 checkAllEnvProxies | 已解决 | 仅首次自动、其余手动 |
| 50 | `sanitizeSdp` 正则疑似双转义 | 低 | **核实为非 bug**：模板字符串消费一层 | 关闭（非缺陷） | 实测注入脚本为 `[^\s]+`，样例清洗正确 |
