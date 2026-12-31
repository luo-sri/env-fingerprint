## v3.2.0（2026-12-31 检测页布局调整与多环境统一管理窗口）

> 用户向版本说明（Release Notes）：`docs/RELEASE_NOTES_3.2.0.md`；本版本已构建并发布 GitHub Release `v3.2.0`。

### 1. 检测页面板布局调整
- `src/ui/fp-panel.html`：
  - 「快捷导航」上移至第一行，与「代理链路」「出口 IP」并排三卡；
  - 删除「网络可用性」整块（HTML + `NET_TARGETS`/`paintNet`/`runNetCheck` 脚本与调用），其三个站点已包含在「连通性测试」中，首屏少发 3 个重复探测请求；
  - 「IP 纯净性评分」保持全宽横向（四维并排），移动到原「网络可用性」位置（连通性测试下方、系统配置上方）；
  - 卡片网格改为 6 列：常规卡占 2 列（一行 3 张）、`.card.half` 占 3 列（系统配置与浏览器指纹并排铺满末行）、`.card.wide` 占满整行；≤1060px 变两列且快捷导航整行，≤720px 单列。
- `tests/unit/native-chrome.test.js` 新增布局顺序、网络可用性移除、半宽卡与网格静态断言。

### 2. 多环境统一管理窗口（v3.2）
- 启动选择：批量启动 ≥2 个环境或已有环境在运行时弹窗选择「独立窗口 / 统一窗口管理」，可勾选记住选择；设置 → 常规新增「多环境打开方式」（每次询问 / 每个环境独立窗口 / 统一窗口管理）。
- 规则：只启动一个环境（即使设置为统一窗口）始终使用独立窗口；启动第二个环境时把已运行独立窗口一起合并进统一管理器窗口；关闭到只剩最后一个环境自动还原为独立顶层窗口并恢复三个按钮；管理器窗口关闭时弹窗四选一（退出全部环境 / 最小化到后台 / 仅关闭当前环境 / 取消）。
- 原生窗口嵌入：新增 `src/shared/manager-window-cs.js`（C# 窗口宿主源码）、`src/controller/window-host.js`（编译缓存与常驻进程封装）、`src/controller/manager-window.js`（管理器窗口生命周期）：`SetParent` 嵌入原生 Chrome 窗口（去标题栏样式转 `WS_CHILD`）、按内容区尺寸同步、切换环境显隐、`DETACH` 还原；页面全程不刷新、不丢状态。
- 遮罩：`MirageMaskOverlay` 子窗口（按 Chrome 标签栏采样色，140×41 DIP，位于当前环境 Chrome 右上角）盖住 Chrome 自绘的最小化/最大化/关闭三个按钮并拦截点击；保留标签栏/地址栏/书签栏与多标签功能。
- 隐藏启动：`hidden-launch-cs.js` 新增 `--keep-hidden` 与 `FRAME=<hwnd>` 输出；`chrome-launcher.js` 支持 `keepHidden` 并返回窗口句柄；新增 `closeAsync()` 异步优雅关闭（先 `WM_CLOSE` 再兜底），避免关闭环境时阻塞主进程。
- 管理器界面：`src/ui/manager.html|css|js` 左侧环境栏（搜索框按名称/分组过滤、环境列表、当前高亮、× 关闭、底部计数）；`preload.js` 新增 `manager:state/switch/closeEnv` 通道与 `manager:stateChanged` 事件；`main.js` 接入管理器生命周期、`chrome:launch` 的 `unified` 选项、已运行环境聚焦切换、退出清理；`index.html|css|js` 新增启动选择弹窗与设置项。
- 测试：新增 `tests/integration/test-manager-window-e2e.js`（`npm run test:manager-e2e`，40 项）与 `tests/unit/manager-window.test.js`（5 项）。

### 3. 问题修复与体验升级（第二轮）
- **任务栏图标偶发黑默认图标**：根因是隐藏启动器 / 应用内 watcher / 常驻 guard 各自加载 HICON 并比较句柄，导致每 ~350–450ms 跨进程互相覆盖 WM_SETICON，且守护进程退出后留下失效句柄。改为窗口属性 `MirageIconStamp` + `GetIconInfo` 句柄有效性校验的统一协调（`hidden-launch-cs.js`、`chrome-icon.js`、`env-icon-guard-cs.js`）；主进程 AUMID 对齐 `com.mirage.browserenv` 与安装快捷方式写入 `WinShell::SetLnkAUMI`，主窗口/管理器/托盘图标统一改用 `nativeImage`。
- **核实弹窗右侧贴边**：移除 `#verify-body` 覆盖 `.modal-body` 的 `padding-right: 4px`，恢复左右 22px 对称内边距。
- **统一窗口启动新环境闪现**：隐藏启动器支持 `--embed-parent/--embed-rect` 预嵌入，并在做图标等同步消息前先离屏（`--window-position=-32000,-32000`）+ 去可见样式 + 改父，管理器宿主接管后恢复尺寸显示，1ms 采样零可见独立窗口。
- **管理器嵌入窗口显示/拖动/遮罩**：宿主新增 `CLIENT/WINDOWRECT` 真实父客户区物理尺寸查询、圆角裁切（`SetWindowRgn`）、每 16ms 位置尺寸/显隐校正并发送 `WM_CANCELMODE` 终止拖动、遮罩持续置顶贴合；管理器所有窗口操作串行化排队，修复并发竞态与高 DPI/最大化布局。
- **复制/键盘焦点失败**：宿主 `ForceFocus` 用 `AttachThreadInput` 跨线程把焦点交给嵌入 Chrome，切换环境后 Ctrl+C 等快捷键恢复。
- **无痕/新窗口并入**：宿主发现已托管环境进程的可见顶层新窗口输出 `EVENT NEWWIN`（`WINGONE` 同步关闭），管理器通过 CDP `Target.getBrowserContexts/getTargets` 识别非默认上下文并作为「环境名 · 无痕」或「· 新窗口」附加条目嵌入；侧栏 × 关闭附加条目只关该窗口；`chrome:incognito` 在管理器打开时离屏隐藏启动后并入。
- **管理器界面美化与侧栏折叠**：圆角卡片舞台留白 + 与嵌入窗口圆角匹配；侧栏环境头像首字、分隔线、GitHub 仓库固定入口（默认浏览器打开 `luo-sri/env-fingerprint`）；新增折叠按钮（`manager:setSidebar` IPC，宽度 64px 仅显示首字图标，默认展开并持久化 `managerSidebarCollapsed`）。
- **检测页连通性测试站点**：通用网站改为百度并作为基础参考；新增亚马逊、TikTok、1688国际站（Facebook 保留）；移除 Wikipedia/Netflix/Instagram；按使用热度排序，同步判定文案与单测/E2E。
- **首页打赏**：GitHub 图标左侧新增「打赏」文字按钮与弹窗（感谢文案、Star 精神食粮说明、微信/支付宝两个收款码图片位，内置 `assets/donate-wechat.png`、`assets/donate-alipay.png`，替换图片即换码、移除时显示占位）。
- **开发模式任务栏图标修复**：桌面启动脚本以 electron.exe 运行时，窗口 AUMID 在系统里没有对应快捷方式，任务栏回退为 Electron 默认黑色图标。新增 `src/controller/dev-shortcut.js` + `src/shared/shortcut-cs.js`（C# 写入带 PKEY_AppUserModel_ID 与图标的开始菜单快捷方式，按内容字节判定是否已最新），在未打包运行的后台初始化中异步补齐；已实测 `shell:AppsFolder\com.mirage.browserenv` 能解析到应用图标。安装版 exe 内嵌应用图标 + 安装器写入 AUMID 快捷方式，不受影响。
- **设置 → 联系客服**：QQ 号一行改为居中显示（`support-qq-row`），左右与面板中心对齐。

### 4. 验证
- `npm test`：**180/180**；`test:manager-e2e`：**52/52**；`test:purity-e2e`：12/12；`test:v30-ui-e2e`：15/15（含打赏收款码渲染与客服 QQ 居中）；`test:ipc-e2e`：14/14；`test:chrome-e2e`：17/17；`test:v30-e2e`：41/41；`test:icon-guard-e2e`：12/12 全部通过。
- 构建与发布：版本 3.2.0；`指纹环境浏览器-安装包-3.2.0.exe` 125,774,915 B（SHA-256 `ca1482692c5f013805989583ce97b1c674c3a9766538232f75e49c61b0134ed4`）；`指纹环境浏览器-便携版-3.2.0.exe` 114,876,717 B（SHA-256 `c31f9f7eb41e2a37a2f0ceef639abd80d565d6feda815fe12966fcae4f2426f8`）；`verify:win-artifacts -- --expect unsigned` 通过；GitHub Release `v3.2.0`（id `505398433`），线上校验（正文、附件大小/digest、线上更新检查、安装包 SHA-256 校验）全部通过，Actions `Release Notes Check` run `52973388040` success。打包版 `test:v30-ui-e2e` 15/15（含打包内 asar 收款码渲染与客服 QQ 居中）。

## v3.1.0（2026-12-31 检测页新增 IP 纯净性评分板块）

> 用户向版本说明见 [RELEASE_NOTES_3.1.0.md](RELEASE_NOTES_3.1.0.md)。

### 1. 纯净性评分引擎
- 新增 `src/controller/purity.js`（纯函数评分 + 带缓存抓取，零新依赖）：
  - 四个公开免密钥情报源：`ipinfo.io/widget/demo/<ip>`（privacy 标记与 ASN/公司类型）、`proxycheck.io/v2/<ip>?vpn=1&asn=1&risk=1`（proxy/type/risk）、`internetdb.shodan.io/<ip>`（开放端口/tags/vulns）、`ipwho.is/<ip>`（连接类型/国家/时区兜底）。
  - 归一化与清洗：限制响应 256KB、单源超时 4.2s（+400ms 硬上限）、字段去控制字符与尖括号并截断；proxycheck 非 `ok`（限流/拒绝）按不可用处理。
  - 评分权重：网络类型 35（Tor 0 / 代理 2 / VPN·中继 4 / 机房 12 / 商业 22 / 移动 30 / 住宅 35）+ 风险与信誉 30（proxycheck risk 线性 + 类别扣分 + 威胁标签每条 -5 上限 15 + CVE 每条 -1.5 上限 8 + 可疑主机名 -3）+ 端口暴露 15（端口数量分档 + 高风险端口每个 -2 上限 8）+ 地理一致性 20（时区 12：一致 12 / 同时区偏移 8 / 同大洲 5 / 不一致 0；语言地区 8：匹配 8 / 未知中性 4 / 不匹配 0）。
  - 缺失维度跳过并按剩余权重归一化；覆盖不足 100% 时向中性分 60 收缩（避免仅拿到端口数据就报 100 分），`sourceOkCount < 2 || totalWeight < 65` 标记 `limited`；四源全失败返回 `{ok:false}` 不编造分数。
  - 缓存：按 IP 缓存原始情报 10 分钟、最多 200 条（超限按时间淘汰）；同 IP 并发请求合并为一次；`fresh:true` 绕过缓存；`checkPurity` 永不抛出，返回 `score/grade/gradeLabel/tone/category/headline/dimensions/flags/suggestions/sources/cached/latencyMs`。
- `src/controller/main.js`：面板 HTTP 服务新增 `/purity` 路由（位于 Host/Sec-Fetch-Site/Origin 同源守卫之后），严格 `purity.isValidIp` 校验（IPv4/IPv6，拒绝 URL/域名/端口/注入字符），限制 `tz/lang/region` 长度，支持 `fresh=1`；非缓存结果记录脱敏 IP（IPv4 末段打码、IPv6 仅前两段）与耗时/评分，不记录完整出口 IP。
- `src/ui/fp-panel.html`：在「出口 IP」下方新增全宽「IP 纯净性评分」卡片（评分仪表、等级/类别、风险标签、四维进度条与说明、建议列表、四源状态、缓存/耗时、重测按钮、加载骨架与错误重试）；出口 IP 解析成功后延迟 120ms 异步发起 `/purity`，不阻塞首屏与站点探测；重测携带 `fresh=1`；失败态不影响其他卡片；全部外部 API 输出经 `esc()` 转义后写入 DOM。

### 2. 测试与验证
- 新增 `tests/unit/purity.test.js`（11 项）：IPv4/IPv6 校验与非法输入拒绝、四源归一化与危险字符清洗、干净住宅 100 分、机房 67 分、Tor/VPN/开放代理低分与建议、地理不一致扣分、仅端口数据源降级（66 分 + limited）、全失败不编造、`checkPurity` 并发去重/缓存命中/fresh/单源失败/IPv6 编码。
- 新增 `tests/integration/test-purity-panel-e2e.js`（`npm run test:purity-e2e`，headless Chrome，不依赖外网，11 项）：用真实 `fp-panel.html` + 由 `purity.scorePurity` 生成的 mock `/purity` 响应，验证 `/purity` 人为延迟 1 秒时出口 IP 先渲染且评分卡先显示加载态（首屏非阻塞）、67 分/4 维度/标签/建议/四源状态渲染、重测携带 `fresh=1`、接口失败显示错误与重试按钮并可恢复、全程 0 个未捕获 JS 异常。
- 真实主进程接口实测（隔离 `MIRAGE_DATA_DIR` 临时 Electron 实例）：`/purity?ip=8.8.8.8&tz=America/Los_Angeles&lang=en-US&region=US-美国` 首次 200 返回 `score=67 一般`、四源可用；同参数二次请求 **4ms** 返回 `cached=true`；非法 IP 返回 400；`Sec-Fetch-Site: cross-site` 与伪造 Host 均返回 403。
- 回归：`npm test` **171/171**；`test:purity-e2e` 11/11；`test:ipc-e2e` 源码版与打包版均 14/14（打包版含检测页纯净性板块 DOM 断言）；`test:v30-ui-e2e` 打包版 11/11；`test:v30-e2e`（headless 41/41）、`test:chrome-e2e` 17/17、`test:manual-proxy-ui-e2e` 11/11 等未触及路径沿用 v3.0.0 验证结果。

## v3.0.0（2026-12-31 指纹体检、Worker/跨站 iframe 注入、Cookie 迁移、加密备份与批量管理）

> 用户向版本说明见 [RELEASE_NOTES_3.0.0.md](RELEASE_NOTES_3.0.0.md)。

### 1. 指纹引擎 3.0
- `src/shared/fp-data.js`：`GPU_POOL` 每项新增 `webgpu`（PCI vendor/device ID、微架构、型号）；`src/shared/fp-gen.js` 生成 `webgpu` 与 `locale` 字段，保证 WebGPU 与 WebGL 指向同一块显卡、默认区域等于第一语言。
- `src/shared/fp-script.js`：
  - 页面脚本新增 `Intl.NumberFormat/Collator/PluralRules/RelativeTimeFormat/ListFormat/DisplayNames/Segmenter` 默认区域包装；`Screen.prototype.availLeft/availTop/isExtended`、`window.screenX/Y/screenLeft/Top`；Canvas OffscreenCanvas `getImageData`/`convertToBlob` 噪声；WebGL `readPixels`（RGBA/UNSIGNED_BYTE 且 ≤4M 像素）稀疏确定性噪声；WebGPU `GPUAdapter.info`/`requestAdapter` 伪装；媒体设备 `MediaDevices.prototype.enumerateDevices`、`SpeechSynthesis.prototype.getVoices`、`StorageManager.prototype.estimate` 改到原型层并补发 `voiceschanged`；WebRTC 同步改写 `webkitRTCPeerConnection`。
  - 新增 `buildWorkerInjectionScript(config)`：Worker 专用脚本，覆盖 `WorkerNavigator`（含 `userAgentData`/`connection`）、`Intl`/`Date` 时区、`OffscreenCanvasRenderingContext2D.getImageData`、WebGL/WebGPU 适配器。
- `src/controller/cdp-client.js`：
  - 引用 `buildWorkerInjectionScript`；页面会话增加 `Emulation.setTimezoneOverride` 与 `Emulation.setLocaleOverride`（内核级时区/区域，失败不阻断）；页面级 `Target.setAutoAttach` 接管子目标。
  - 新增 Worker 分支（启动暂停阶段 `Runtime.evaluate(workerScript)` → 放行 → detach）与 OOPIF `iframe` 分支（时区/UA/脚本注册 + 当前文档补执行 + 保持会话）。
  - 新增 `auditFingerprint(port, profile)`：一次采集 32+ 项（UA、语言、Intl 区域、时区与 Date 偏移/小时、硬件、屏幕与扩展属性、窗口外框、webdriver、插件/MIME、WebGL、WebGPU、Canvas 两次一致性、UA-CH 品牌/高熵值、媒体设备、语音、存储配额、Audio 指纹、WebRTC 候选 IP），Node 端逐项与配置比对，返回 `score/passed/total/checks/mismatches/actual`；WebRTC 候选地址清洗与 `extractRtcIps` 防泄漏判定。
  - 新增 `getAllCookies/setCookie/clearCookies/clearCache`；`verifyFingerprint` 移除 `Runtime.enable` 调用；`_evalOnPage` 记录页面求值异常。
- `src/controller/profile-manager.js`：构造时为旧环境补齐缺失的 `webgpu`/`locale` 字段（保留原种子、机器码与已有维度）；`_public` 增加 `webgpu`/`locale`；新增 `duplicate(id)` 与 `importBackupProfiles(list)`（新 ID、名称去重、机器码冲突自动换新种子、清除运行期 `channel`）。

### 2. Cookie 管理与环境备份迁移
- 新增 `src/controller/cookie-utils.js`：导出兼容 Cookie-Editor 结构的纯数组 JSON（`expirationDate/hostOnly/httpOnly/sameSite/session/storeId` 等）；导入支持数组或 `{cookies:[...]}`，兼容 `expirationDate/expires`、`no_restriction/None`、`session` 等字段；拒绝非法名称/域名/路径/SameSite/过期条目，上限 10MB/10000 条；hostOnly Cookie 通过 `url` 写入、域 Cookie 通过 `.domain` 写入。
- 新增 `src/controller/backup.js`：`.miragebak` v1 格式；`createBackupPayload` 剔除临时环境、运行期 `channel` 与全部代理密码并清洗字段；`encodeBackup/decodeBackup` 支持明文与口令加密（scrypt N=16384,r=8,p=1 + AES-256-GCM，随机 salt/12B IV/16B tag，AAD 绑定格式；校验 KDF 参数范围防止恶意文件内存/CPU 拒绝服务）；`mergeProxyPool` 按 `scheme|host|port|username` 去重合并且不覆盖已有条目。
- `main.js` / `preload.js` 新增 IPC：`backup:export`、`backup:import`（仅通过系统保存/打开对话框访问文件）、`profiles:duplicate`、`chrome:fpAudit`、`chrome:cookiesExport`、`chrome:cookiesImport`、`chrome:cookiesClear`；`applyRegionFingerprint` 同步更新 `locale` 并以 `formatToParts` 重算 `tzOffset`。
- 检测页面板 `src/ui/fp-panel.html`：指纹卡片新增 Audio 指纹、WebGPU 适配器、语言列表、Intl 区域、UA-CH 平台、窗口尺寸、语音列表、媒体设备数量与 WebRTC 本地候选泄漏检测（全部本地执行）。

### 3. 界面体验与安全加固
- `src/ui/index.html` / `index.js` / `index.css`：
  - 列表新增「📦 备份 / 迁移」、批量操作栏（勾选/全选当前/取消全选当前/批量启动/批量关闭/导出所选）、卡片备注展示；搜索覆盖名称/分组/备注/机器码/节点/地区与出口 IP。
  - 详情页新增「环境工具」（复制此环境、导出/导入/清除 Cookie）与「🩺 指纹体检」报告弹窗（评分条、不一致项/已通过项/跳过项）；详情指纹项补充 WebGPU 与 Intl 区域。
  - 新增 `#backup-modal`（导出全部/仅导出已选/导入、可选口令、含代理池选项、重新生成指纹选项）。
- 安全：
  - 新增 `src/controller/panel-guard.js`：检测页面板服务强制 Host 为本机当前端口、`Sec-Fetch-Site` 仅 `same-origin`/`none`、Origin 若存在必须同源；`/probe`、`/egress`、`/favicon` 校验本地代理端口/上游代理属于当前已创建通道白名单（`getFpPanelUrl` 登记）。
  - 主窗口启用内容安全策略（`script-src 'self'`、`connect-src 'none'` 等）、`sandbox: true`、`webviewTag: false`、禁止 `window.open` 与外部导航、禁止 webview 挂载、拒绝渲染层权限请求。
  - `src/controller/updater.js`：`normalizeRelease` 保留资产 `digest`（sha256）；新增 `verifyDownloadedAsset/sha256File/normalizeDigest`，`main.js` 在安装版/便携版下载完成后校验大小与 SHA-256，失败即删除更新包并拒绝安装。
- 测试：新增 `tests/unit/v30.test.js`（15 项）、`tests/integration/test-v30-fingerprint-e2e.js`（无窗口 headless Chrome，41 项断言）、`tests/integration/test-v30-ui-e2e.js`（Electron UI，11 项断言）；更新 `tests/unit/native-chrome.test.js` 静态断言与 `package.json` 脚本。`npm test` 共 **160/160 通过**。

## v2.9.0（2026-12-30 手动代理六种协议与独立弹窗 / 脱离主程序的常驻任务栏图标守护与目录快捷方式）

> 用户向版本说明见 [RELEASE_NOTES_2.9.0.md](RELEASE_NOTES_2.9.0.md)（遵循 `.github/release-template.md` 与 `scripts/check-release-notes.js` 规范）。

### 1. 手动添加代理弹窗与六种协议支持
- 新增 `src/shared/proxy-schemes.js`：统一 6 种协议元数据（`http`/`https`/`socks5`/`socks5h`/`socks4`/`socks4a`、默认端口与中文提示）、`normalizeProxyScheme`、`parseProxyUri`（兼容 `scheme://user:pass@host:port`、`user:pass@host:port`、`host:port:user:pass`、`host:port`）、`normalizeManualProxyInput`（端口 1–65535 整数校验，拒绝 CRLF 头注入）与 `chromeProxyScheme`（`socks5h→socks5`、`socks4a→socks4` 等 Chrome 参数映射）。同时支持 CommonJS 与浏览器 `window.ProxySchemes`。
- 新增 `src/controller/manual-proxy.js`：纯函数 `upsertManualProxy` / `removePoolEntry` / `mergeManualTestResult`，稳定 `mp_<hex>` id，连接参数变化时重置 `_testResult`/`_failReason`/`egressIp`，未变则保留测试结果。
- `src/controller/egress.js`：`egressViaHttpProxy` 对 `https` scheme 使用 `tls.connect`（代理跳允许自签证书）再 CONNECT；新增 `socks4Connect`（socks4 本地解析 IP / socks4a `0.0.0.x`+域名），`egressViaProxy` 支持全部 6 种协议并补 socket `close` 快速失败。`src/controller/proxy-relay.js` 上游 CONNECT 同样支持 6 种协议及 https 上游 TLS。
- `src/controller/main.js`：新增 IPC `proxypool:saveManual`（同步单次 read→upsert→write，无 `await` 交错）；`testProxyUsable`/`testSingleProxy` 支持全协议；`profiles:applyManualProxy` 与 `preparePlainProxy` 对认证或 `https/socks5h/socks4/socks4a` 自动走本地 relay，协议不再静默改写为 http，`proxyKeyOf` 纳入 scheme；`testProxyBatch`、`proxypool:tagRegions`、启动地区补全在写盘前重读最新池仅合并对应字段。`preload.js` 白名单同步新增。
- UI：`index.html` 新增 `#manual-proxy-modal`（body 末尾、`z-index:2000` 高于设置弹窗 1000），支持粘贴识别、6 协议说明、测试连接失败原因与协议提示；`#btn-pool-add` 改为仅打开弹窗不再写空 host 脏数据；保存后自动清空搜索/筛选、回第 1 页并高亮条目；`.pool-modal-edit` 弹窗编辑与 `.pe-save` 行内编辑均支持 6 协议；`#manual-scheme` 与 `#new-profile-manual-scheme` 同步 6 协议。

### 2. 独立常驻任务栏图标守护（脱离应用本体仍生效）
- 新增 `src/shared/env-icon-guard-cs.js`（纯 ASCII C#，Add-Type `WindowsApplication` 编译 PE Subsystem=2 WinExe）`mirage-env-icon-guard.exe`：命名互斥体单实例、`.stop` 信号优雅退出，450ms 巡检；WMI 匹配精确 `--user-data-dir` token + `root`/`profile` 目录集合；只处理可见 `Chrome_WidgetWin_1`+`WS_THICKFRAME` 主窗口，PropertyStore 先写 `RelaunchIconResource(pid=3)` 再写 `AppUserModel_ID(pid=5)`，窗口图标句柄缓存与 `WM_SETICON`/`WM_GETICON` 全部走 `SendMessageTimeout(SMTO_ABORTIFHUNG, 500ms)`。支持 `--ensure-shortcut`（写入图标、参数与 AUMID 并回读校验）、`--install-autorun`/`--remove-autorun`（HKCU Run `MirageEnvIconGuard`）与 `--stop`。
- `src/controller/chrome-icon.js`：新增 `ensureEnvIconGuard`（按源码 SHA-256 缓存编译）、`syncPersistentEnvIcons`（`persistentDirs` 与运行期 `targets` 合并写 state，支持 `replacePersistent` 全量同步、`autorun`、`createShortcuts`、非回环 `proxyServer` 参数）、`stopAppWatcher` 与 `stopStandaloneGuard`；PS watcher 同样升级 `SendMessageTimeout` 并校验 pid=3。`closeAll()` 只停应用内 PS watcher 并保留独立 guard，应用退出后继续守护。
- `src/controller/chrome-launcher.js`：新增 `syncProfileIconTargets`，`buildProxyArg` 全部 scheme 经 `chromeProxyScheme()` 映射。`main.js` 在启动后台（延迟 1200ms）、新建非临时环境、删除环境（防抖 300ms 调度）与自定义 Chrome 路径变更后调用 `syncAllEnvIconTargets()`；`MIRAGE_DATA_DIR` 隔离测试默认关闭 HKCU 自启写入。目录内快捷方式名为 `环境浏览器.lnk`。
- `resources/installer.nsh`：`customUnInstall` 无条件删除 HKCU `MirageEnvIconGuard` 自启值并按精确镜像名结束 `mirage-env-icon-guard.exe`（保留个人数据分支同样执行）。

### 3. 测试与验证
- 新增单元测试 `tests/unit/manual-proxy.test.js`、`tests/unit/env-icon-guard.test.js`，`npm test` 合计 **145/145 通过**。
- 新增本地 mock 集成测试 `tests/integration/test-manual-proxy-protocols.js`（`npm run test:proxy-protocols`）：6 协议出口取证、认证、远程 DNS、中继 CONNECT 与绝对 URI 透传、选错协议毫秒级快速失败共 **48/48 通过**。
- 新增真实 Electron UI 点击流 E2E `tests/integration/test-manual-proxy-ui-e2e.js`（`npm run test:manual-proxy-ui-e2e`）**11/11 通过**：弹窗层级与零脏数据、6 协议下拉、粘贴回填、非法端口拦截、保存复位筛选并渲染、DPAPI `enc:v1:` 落盘、编辑预填、失败测试提示与按钮恢复、原地更新。
- 新增 `tests/integration/test-env-icon-guard-e2e.js`（`npm run test:icon-guard-e2e`）：控制器进程退出且无 PS watcher 后，独立新进程直接启动 Chrome、模拟改写 AUMID/图标自动恢复、经 `explorer.exe` 运行目录内 `.lnk` 重开浏览器，窗口 AUMID/图标像素匹配与任务栏 `appCount=1, nativeCount=0` 全部通过，测试 Chrome 与 guard 残留均为 0。
- 回归：`test:chrome-e2e` 17/17、`test:identity-e2e` 13/13、`test:ipc-e2e` 14/14、`test:update-e2e` 5/5 通过（修复后者模拟旧进程 2.2s 寿命短于冷启动导致的偶发句柄已退出竞态，改为 5s 并补充断言细分诊断）。

## v2.8.1（2026-12-25 根治应用内更新重启反复弹命令窗口：WinExe 无控制台更新执行器）

> 用户向版本说明见 [RELEASE_NOTES_2.8.1.md](RELEASE_NOTES_2.8.1.md)。

### 根因（真实 Electron GUI 复现取证）
- 旧 `app:restartUpdate` 生成 `apply-update.cmd` / `apply-portable-update.cmd`，以 `cmd.exe /c` 且 `detached: true, windowsHide: true` 启动。`detached: true` 使命令行解释器以无控制台（DETACHED_PROCESS）方式创建，`windowsHide` 失效；循环内每秒执行 `tasklist` / `find` / `timeout` / `ping` 触发系统重新分配控制台，在 Win11 默认终端为 Windows Terminal 时弹出可见终端窗口（实测抓到正在执行 `tasklist /FI "PID eq ..."` 的可见 `CASCADIA_HOSTING_WINDOW_CLASS` 窗口）。手动关闭一个后下一轮循环又拉起新窗口。
- 便携版 `:waitloop` 无最大轮数限制且用 `tasklist ... | find "<pid>"` 字符串匹配：旧 PID 退出被新进程复用时死循环永不退出。
- 旧脚本等待循环超时或安装器返回非 0 退出码时不校验结果就盲目 `start` 应用；退出前未先调用 `cleanupBeforeQuit()`（环境 Chrome / mihomo 内核 / CDP 未主动清理），且后端无重复触发互斥。
- 补充实验确认：不能简单把 `detached` 改为 `false`，因为 Electron/Chromium 的 Job Object 会在父进程退出时连带杀死未脱离的子进程（实测脚本未自删、未执行启动步骤即被终止）。

### 修复实现
- 新增 `src/shared/update-runner-cs.js`：纯 ASCII C# 源码，编译为 `OutputType WindowsApplication`（PE Subsystem=2，GUI 子系统）的 `mirage-update-runner.exe`——进程自创建起即无控制台，永不弹命令行黑框；源码哈希缓存（stamp 校验，仅源码变化时重编译）。
- 参数通过 UTF-8 行式键值对 job 文件传递（单参数传 job 文件路径，规避命令行转义与中文路径编码问题，拒绝换行注入）。
- 等待退出：`OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE)` + `WaitForSingleObject` 按句柄精确等待旧进程实例退出（免疫 PID 复用），超过 `waitTimeoutMs`（默认 30s）仅对该精确句柄 `TerminateProcess` 兜底。
- installer 模式：`ProcessStartInfo`（`UseShellExecute=false, CreateNoWindow=true`）运行 `<installer> /S`（可选追加 `installerExtraArgs`，默认仅 `/S`）并 `WaitForExit`（默认 300s 超时）；仅 `ExitCode === 0` 才通过 `CreateProcess(CreateNoWindow=true)`（失败回退 ShellExecute）启动一次应用并清理临时安装包；非 0 / 超时只写日志并在当前桌面弹一次普通 MessageBox（不使用 DefaultDesktopOnly），绝不启动旧应用或循环。
- portable 模式：句柄等待退出后 `File.Copy` 重试 30 次替换目标 exe，成功后启动目标一次并清理新包；失败单次提示。
- `main.js` `app:restartUpdate`：installer / portable 分支全部切换到 WinExe 执行器；增加 `updateState.restarting` 互斥锁（重复调用返回 `alreadyRestarting`），准备失败自动复位；退出延时任务先执行 `cleanupBeforeQuit()`、`forceQuit=true` 后 `app.quit()` 并附 8 秒 `app.exit(0)` 硬兜底；源码模式保留 `app.relaunch()` + `app.quit()` 与 3 秒兜底。
- `updater.js` 新增 `buildUpdateJobContent` / `writeUpdateJobFile` / `ensureUpdateRunner` / `spawnUpdateRunner`；旧 `buildInstallerScript` / `spawnInstallerScript` 保留导出兼容但不再被主流程调用。

### 测试与验证
- 单测：新增 `tests/unit/update-runner.test.js`（5 项：job 生成与中文/含 = 路径/CRLF/BOM、防换行注入与参数校验、spawn 参数与 unref、真实编译 PE 子系统=GUI(2) 与哈希缓存、main.js 静态接线不再含批处理/tasklist 且有互斥与清理）。`npm test` **133/133 通过**。
- 端到端：新增 `tests/integration/test-update-runner-e2e.js`（`npm run test:update-e2e`）**5/5 通过**：① 真实 Electron GUI 调用后 200ms 退出，执行器独立存活，句柄等待旧进程退出后调 /S 安装 1 次、启动应用 1 次、清理临时包与 job；② 安装器返回 42 时 0 次启动应用、保留安装包、仅弹 1 次提示框；③ 卡死旧进程超时后精确句柄强杀并继续安装成功；④ portable 字节级替换并启动 1 次。全程高频 EnumWindows 监控（只统计测试启动后新创建进程拥有的控制台窗口）确认**可见命令/终端窗口数为 0**。测试过程中还加固了 `StartAppOnce`（UseShellExecute=true 启动控制台程序也会弹 Terminal，改为 CreateProcess CreateNoWindow）并修复了 MessageBox 误用 `DefaultDesktopOnly` 导致弹到非当前桌面的问题。
- 版本与文档：`package.json` / `package-lock.json` → `2.8.1`；同步 `win-build-signing.test.js`、`test-main-ipc-e2e.js`、`README.md`（版本徽章、下载表、FAQ、测试命令清单）并新增 `docs/RELEASE_NOTES_2.8.1.md`。

# PROJECT_CHANGELOG — 变更日志

## v2.8.0（2026-12-25 默认免登录收藏与书签栏展开 / 跨身份任务栏图标持久化 / 条件代码签名流水线与 SmartScreen 客观治理）

> 用户向版本说明见 [RELEASE_NOTES_2.8.0.md](RELEASE_NOTES_2.8.0.md)（遵循 `.github/release-template.md` 与 `scripts/check-release-notes.js` 规范）。

### 1. 免登录本地身份、书签栏默认展开与登录推广抑制
- 需求理解修正：Chrome 159 真正的 `--guest` 模式工具栏没有星标收藏按钮（实测），且 Guest Profile 书签不落盘持久化；而本地 Profile 未登录 Google 账号即可直接星标收藏并持久化。用户「需要登录才能收藏」的体感来自书签栏默认隐藏、工具栏「登录 Chrome？」推广按钮/气泡以及书签默认落到「其他书签」。因此采用「免登录本地 Profile + 默认展开书签栏 + 默认落书签栏 + 抑制登录推广」方案，保留用户手动登录权（不设 `signin.allowed=false`）。
- 新增 `src/controller/chrome-profile-prefs.js`：
  - `ensureChromeProfileDefaults(userDataDir)`：在启动 Chrome 前原子合并 `<udd>/Default/Preferences`，设置 `bookmark_bar.show_on_all_tabs=true` 及 7 个 `signin.*SignInPromoShownCount` 计数 ≥100；合并保留原有字段，JSON 损坏时不覆盖；显式 `--profile-directory=Default`。
  - 预写初始 `Default/Bookmarks`（含标准 MD5 checksum 与三根目录 UUID）：Chromium `GetParentForNewNodes()` 取 `date_folder_modified` 最新目录（并列时桌面端默认 `other_node`），故将初始空模型的 `bookmark_bar.date_modified` 设为 `now+60s` 使其成为默认收藏落点；已存在非空书签时不改动，仅在书签栏与其他书签皆空且 bar 时间较旧时提升 bar 时间。
  - `computeEnvAumid(userDataDir)`：规范化路径 SHA-256 前 16 hex → `MirageBrowser.Env.<hash>`（每环境稳定唯一的 AUMID，跨窗口/身份一致）。
- `src/controller/chrome-launcher.js`：启动参数增加 `--profile-directory=Default`、`--disable-signin-promo-on-avatar-pill-for-testing`；`launch()` 在清理残留旧进程后调用 `ensureChromeProfileDefaults`（异常仅告警不阻断启动）。`close`/`closeAll` 在强杀前调用 `iconManager.requestGracefulClose` 发 `WM_CLOSE` 让 Chrome 先落盘书签/Preferences。

### 2. 跨身份任务栏图标守护（AUMID + RelaunchIconResource + PropertyStore）
- 图标回退机制：Chrome 启动/切换身份时会给窗口写入 `Chrome.<资料>.Default` 显式 AppUserModelID，Windows 11 任务栏按 AUMID 分组并优先使用 `RelaunchIconResource` 图标；仅发 `WM_SETICON` 会在 AUMID 改变后失效（实测把 AUMID 改回 `"Chrome"` 后窗口立即脱离自有任务栏分组）。
- `src/shared/hidden-launch-cs.js`（C# `MirageHiddenChromeLauncher`）：
  - 新增 `SHGetPropertyStoreForWindow` / `IPropertyStore` COM 调用，`EnsureTaskbarIdentity` 先写 `RelaunchIconResource`（pid 3，值 `<iconPath>,0`）再写 `AppUserModel_ID`（pid 5）并 `Commit` + `SetWindowPos(SWP_FRAMECHANGED)`；不设 `PreventPinning`（pid 9 会导致忽略 RelaunchIconResource）。随后保留 `WM_SETICON` 与 `ShowWindow`，并持续巡检满 15 秒覆盖后续弹出的主窗口，最后 `WaitForSingleObject` 与浏览器主进程同生命周期。
  - 新增 `--close-pids <csv>` 模式：枚举指定 PID 的可见主窗口发送 `WM_CLOSE` 实现优雅退出。
- `src/controller/chrome-icon.js`：
  - `buildWatcherScript()`：watcher 仅匹配 `Chrome_WidgetWin_1` 且带 `WS_THICKFRAME`（`0x00040000`）的可见主窗口（排除气泡等辅助窗口）；读取窗口当前 AUMID，一旦发现被 Chrome 改写则恢复 AUMID、大小图标句柄并刷新框架，轮询间隔 350ms。
  - `_writeState()` 每个 target 携带 `{ userDataDir, iconPath, aumid }`；新增 `requestGracefulClose(browserPids, graceMs)`（调缓存的 helper exe `--close-pids` 并用 `Atomics.wait` 同步等待）；`buildFocusScript` 同样限定主窗口样式。

### 3. SmartScreen 客观边界与条件签名打包流水线
- 官方事实核查（微软文档）：
  - 2024 年起 EV 证书不再绕过 SmartScreen，OV 与 EV 均需下载量积累信誉；未签名文件哈希信誉随每个新版本清零。Azure Artifact Signing 约 $9.99/月，Public Trust 个人仅限美/加身份，仍需积累信誉。自签名证书与无签名表现相同。
  - SignPath Foundation 免费签名要求非商业闭源组件条款、发布者显示 SignPath Foundation 且指纹浏览器属审核敏感品类，不确定过审，未采用。
  - 结论：本机无证书、无环境凭据时，不存在能诚实、合规地彻底消除 SmartScreen 弹窗的手段；拒绝自签冒充或篡改 MOTW/关闭安全机制的绕过方案。本次做元数据一致化、签名就绪流水线、自动校验与诚实的公开说明。
- `package.json`：`version` → `2.8.0`（`package-lock.json` 同步）；`author` 改为 `{ "name": "luo-sri" }`，`description` 精简为短句（作为 NSIS `FileDescription`），`build.copyright` 统一为 `Copyright © 2026 luo-sri`；`win` 显式声明 `signAndEditExecutable:true`、`forceCodeSigning:false`、`signExts:["!mihomo.exe"]`、`requestedExecutionLevel:"asInvoker"`。
- 新增 `scripts/build-win.js`：
  - 纯函数 `resolveSigningPlan(baseConfig, env, opts)` 支持三种模式：传统证书（`certificateFile`/`WIN_CSC_LINK`/`certificateSha1`/`certificateSubjectName`，SHA-256 + RFC3161 时间戳 + `forceCodeSigning:true`）、Azure Artifact Signing（`azureSignOptions` 四参数齐备，`fileDigest: SHA256`，不与 `signtoolOptions` 混用，`forceCodeSigning:true`；参数部分缺失直接抛错拒绝降级）、未签名（打印 SmartScreen 提示）；支持 `requireSigned`/`REQUIRE_CODE_SIGNING=1` 拒绝未签名发布。
  - 调用 electron-builder 编程式 `build()`；`afterPack` 钩子串行 + 逐文件重试复制 `mihomo.exe`/`GeoSite.dat`/`geoip.metadb`（规避 50MB 无签名二进制并发写入触发杀软扫描 `EBUSY` 锁）；`moveStaleWinUnpacked` 先改名挪开旧目录并做退避重试（规避批量删除守卫与目录改名瞬时锁）；整轮构建对 `EBUSY/EPERM` 自动退避重试最多 3 轮。
- 新增 `scripts/verify-win-artifacts.js`：只读校验 NSIS/便携版/主程序 exe 的 `FileVersion`/`CompanyName`/`FileDescription`、内嵌 `asInvoker` 清单、Node crypto SHA-256 与 PowerShell `Get-AuthenticodeSignature` 状态；支持 `--expect signed`（全部 `Valid` + 有 TSA 时间戳 + 可选发布者匹配）、`--expect unsigned`（全部 `NotSigned`）及 `any`（强制签名状态一致性，禁止半签名包流出）。

### 4. 文档、模板与测试
- 更新 `README.md`（徽章/下载表 2.8.0、免登录收藏与跨身份图标特性、SmartScreen 真实边界与官方链接、SAC 风险说明、FAQ 新增两条、命令清单）、`.github/release-template.md`、`docs/RELEASE.md`（§1.3 条件签名说明、SmartScreen 合规边界、校验清单）；新增 `docs/RELEASE_NOTES_2.8.0.md` 并通过 `npm run check:release-notes`（7/7）。
- 测试更新：
  - `tests/unit/win-build-signing.test.js`（11 个用例：签名计划三种模式、强制签名拒绝降级、Azure 部分参数报错、`mihomo` 串行复制落地、`package.json` 静态约束），`npm test` 合计 **128/128 通过**。
  - `tests/unit/native-chrome.test.js` 新增 Preferences/Bookmarks 预写与 AUMID/watcher/优雅关闭断言。
  - 新增 `tests/integration/test-profile-identity-e2e.js`（npm `test:identity-e2e`）：13/13 通过（真实 Chrome 159、UIA 真实点击星标和气泡「完成」按钮、无登录推广按钮、书签落 `bookmark_bar`、优雅关闭后重启书签栏 `IsOffscreen=false` 可见；任务栏图标通过与真实 `app-icon.ico`/`chrome.exe` 图标做 24/32px 模板匹配统计 `appCount`/`nativeCount`，并用 `PrintWindow(Shell_TrayWnd)` 取位图避开屏幕 DC BitBlt 失效；模拟 Chrome 把 AUMID 改回 `"Chrome"` 后恢复；同 UDD 真实拉起 `--guest` 与 `--profile-directory=Profile 1` 共 3 个主窗口，全部保持应用 AUMID 与图标且任务栏原生 Chrome 图标数保持基线 1；测试进程清零）。
  - 原 `test:chrome-e2e` **17/17 通过**（截图改用 `PrintWindow` 任务栏位图，规避当前系统屏幕 DC BitBlt `ERROR_INVALID_HANDLE`）；`test:ipc-e2e` 源码与 `win-unpacked` 打包版均 **14/14 通过**（版本断言同步更新为 2.8.0）。
  - `npm run build:win` 构建成功，`npm run verify:win-artifacts -- --expect unsigned` 通过；真实 NSIS 冒烟（中文路径 `/S /D=...` 静默安装、快捷方式指向校验、覆盖安装、默认静默卸载）5/5 通过，24 个真实 AppData JSON/YAML 文件 SHA-256 前后 0 变化（卸载器异步自删采用轮询等待完成确认）。

## v2.7.0（2026-12-24 环境浏览器回归原生 Google Chrome 独立实例、任务栏应用图标、IP 检测首页与发布文案规范化）

> 用户向版本说明见 [RELEASE_NOTES_2.7.0.md](RELEASE_NOTES_2.7.0.md)（遵循 `.github/release-template.md` 与 `scripts/check-release-notes.js` 规范）。

### 1. 原生 Chrome 启动器与任务栏图标
- 移除 Electron 自绘环境浏览器外壳（删除 `src/browser/` 下 `env-browser*`、`env-newtab.html`、`fp-preload.js` 及 `src/controller/env-browser-launcher.js`）；`main.js` 不再处理 `--env-browser` 模式，重新使用 `ChromeLauncher`。
- `src/controller/chrome-launcher.js`：通过 PowerShell 查询注册表 App Paths 与默认路径定位 `chrome.exe`（不依赖沙箱黑名单中的 `reg.exe`）；`readChromeVersion` 读取 `VersionInfo.ProductVersion`（避免安装目录残留旧版本目录导致误判）；支持 `setChromePath` 自定义路径、`clearVersionCache`、public `killStale`、`focusWindow`。
  - 数据目录固定为 `chrome-profiles/<环境ID>`；启动前精确清理同 `--user-data-dir` 残留进程（`killProcessesForUserDataDir` 只匹配精确的 `--user-data-dir=` 参数 token，绝不按镜像名批量结束 Chrome）；关闭时 `taskkill /PID /T /F` 进程树 + 兜底目录清理；`child.on('exit')` 幂等校验 `instances.get(id) === instance`。
  - 代理启用但 `buildProxyArg` 为空时抛错拒绝直连启动；默认参数保留原生沙箱与扩展机制，WebRTC/DNS 预取/QUIC 防泄漏与 `--proxy-bypass-list=127.0.0.1;localhost`。
- 新增 `src/controller/chrome-icon.js`（`ChromeIconManager`）：在 `dataDir/runtime/` 生成纯 ASCII PowerShell 脚本并复制 `app-icon.ico`（脱离 `app.asar` 供外部 `LoadImage` 使用）；通过原子写 `chrome-icon-targets.json` 传递 `targets` 与心跳；后台 watcher 每 1.5 秒对匹配窗口发送 `WM_SETICON`（ICON_BIG 32×32 / ICON_SMALL 16×16）与 `WM_GETICON` 比对恢复，心跳超过 20 秒或控制器退出自动结束；提供窗口 `focus`。
- **零任务栏图标闪现（v2.7.0 补充强化）**：新增 `src/shared/hidden-launch-cs.js`（C# `CreateProcessW` + `STARTF_USESHOWWINDOW` + `wShowWindow=0` 使 Chrome 首主窗口隐藏创建 → 先 `WM_SETICON` 写入应用图标 → 再 `ShowWindow(SW_SHOWNORMAL)` 显示并置前；只匹配 `Chrome_WidgetWin_1` 且带 `WS_THICKFRAME` 的主窗口；`WaitForSingleObject` 等浏览器主进程句柄退出后启动器才退出，使 Node 侧 `child` 的 `exit` 事件与真实 Chrome 生命周期一致）。`ChromeIconManager.ensureLauncherHelper` 在 `dataDir/runtime/` 用系统自带 `Add-Type` 编译缓存（按源码 SHA-256 哈希失效；先编译临时 exe 再 Move 避免覆盖运行中 exe）；`launch()` 在拉起 Chrome 前先 `addTarget` 预注册后台图标看护，若隐藏启动器编译或拉起失败自动回退直接 `spawn(chrome.exe)` 保底。

### 2. CDP autoAttach 注入与 IP 检测首页
- `src/controller/cdp-client.js`：改为 browser-level WS `Target.setAutoAttach({autoAttach:true, waitForDebuggerOnStart:true, flatten:true})` + 顶层 `sessionId` 命令（`Page.enable`/`Network.enable`/`Network.setUserAgentOverride`/`Page.addScriptToEvaluateOnNewDocument`），保持会话常驻直至 `Runtime.runIfWaitingForDebugger` 后也不 detach；非注入目标放行并 detach；代理带 `username` 时才在该 session 开启 `Fetch` 域认证应答。
- 新增 `ensurePanelPage(port, url)`、`bringToFront(port)`、`_stateForPort`/`preferredTargetId`（确保校验与取证落在当前检测页而非其他标签）；`chrome:launch`/`restartChrome`/`chrome:switchEnv`/`chrome:incognito` 统一在 `cdp.connect` 后调用 `ensurePanelPage` 打开 IP 检测页。
- `main.js`：`chrome:check`/`chrome:redetect` 返回真实 Chrome 路径与版本；`chrome:selectPath` 弹窗选择并保存 `settings.chromePath`；`chrome:openDownload` 打开 Chrome 官方下载页；`launcher.onExit` 同步断开对应 CDP 连接；`ProfileManager` 的 `chromeVersion` 使用真实 Chrome 版本。

### 3. 内容清理与发布规范
- `src/ui/fp-panel.html`：快捷导航 `QUICK_NAV` 保留作者自定义的两个入口不变；下方原「海外站点连通性」板块更名为「连通性测试」，新增 Bing、Cloudflare、Microsoft 三个 `ref: true` 基础连通性参考站点（`siteBaseTitle` 文案同步说明不计入海外全通判定），SITES 共 14 个站点。
- 重写 `README.md`（去除用户反馈条数复盘、根因口语化叙述与自绘壳描述，统一为产品能力与使用说明）；重写 `docs/RELEASE_NOTES_2.4.5.md`～`2.6.0.md` 并通过远端 GitHub Releases 同步更新（标题统一 `vX.Y.Z`，正文采用「新增功能 / 优化与改善 / 已知问题修复 / 下载与安装」），回读核对远端 body 与本地一致、SHA-256 真实准确。
- 更新 GitHub 仓库 About 描述与 `chrome` topic；新增 `.github/release-template.md`、`scripts/check-release-notes.js`（零依赖禁用词/隐私红线检查，npm 脚本 `npm run check:release-notes`）与 `.github/workflows/release-notes-check.yml`（CI 自动执行文案检查）；`docs/RELEASE.md` 新增 §1.7 Release 说明规范。
- 重新生成 `assets/screenshots/01`～`05` 共 5 张预览图：全部使用隔离临时 `MIRAGE_DATA_DIR` + 中性合成演示数据 + 持续 DOM 脱敏，版本角标为 `v2.7.0`；`05-detection.png` 直接通过目标 Chrome `Page.captureScreenshot` 捕获标签页像素（避免桌面其他窗口串入）。

### 4. 测试与验证
- 单测更新：`tests/unit/v26.test.js` 替换 2 项自绘壳测试为原生 Chrome 架构断言；`tests/unit/favicon.test.js` 改用 `chrome-launcher.js` 的 `buildProxyServer`；新增 `tests/unit/native-chrome.test.js` 并加入 `npm test`（合计 **115/115 通过**）；`npm run check:release-notes` 6/6 通过。
- 组件级真实 Chrome E2E（`tests/integration/test-native-chrome-e2e.js`，npm 脚本 `test:chrome-e2e`）：17 项断言全部通过（双 Chrome 159 进程隔离、原生设置页、双代理出口隔离与绕过、内联脚本执行瞬间即读到伪装值 `sawAtScript=true`、全维度指纹校验、新标签无 reload 注入、Cookie/Storage 隔离、任务栏图标像素匹配与 favicon 更新后保持、关 A 不影响 B、测试进程与 watcher 清零）。
- 整机 IPC 级真实 Electron + Chrome E2E（新增 `tests/integration/test-main-ipc-e2e.js`，npm 脚本 `test:ipc-e2e`）：14 项检查全部通过（真实 `chrome:launch` IPC 启动原生 Chrome 并打开 `fp-panel` 检测首页、指纹校验 `matched:true`、重复启动 `alreadyRunning` 不重复起进程、必失败手动代理拒绝启动且不直连降级、`chrome:close` 后 Chrome 进程数为 0）。

## v2.6.0（2026-12-23 二十项用户反馈专项修复：免 UAC 与卸载数据保护 / 订阅内核与 45 节点全量入库 / 指定节点强制可用 / 换 IP 自选与机选 / 界面语言真实生效 / 关闭询问 / 一键修复 / 客服页 / 三态主题 / 提示版本记忆 / preload 主世界指纹注入 / 完整多标签·无痕·收藏栏 / 官方站点图标 / 宣传与截图更新）

> 详细发布说明、20 项对照表与 SHA-256 见 [RELEASE_NOTES_2.6.0.md](RELEASE_NOTES_2.6.0.md)。

### 1. 安装/升级/卸载与数据保留（#1 #5 #6 #12）
- `package.json` NSIS：`perMachine:false`、`allowElevation:false`、`packElevateHelper:false`、`deleteAppDataOnUninstall:false`、`include: resources/installer.nsh`；`win.requestedExecutionLevel: "asInvoker"`；本地安装/便携产物名改为 `指纹环境浏览器-安装包/便携版-${version}.exe`。
- 新增 `resources/installer.nsh`：
  - `customInit` 在旧版卸载器运行前只读备份 `%APPDATA%` 下当前与历史品牌（`指纹环境浏览器`、`浏览器环境指纹插件`、`MirageBrowser`）的 `mirage-data/*.json*` 与 `subscription.yaml` 到 `$TEMP\mirage-install-backup-$PID`；`customInstall` 恢复备份，删除桌面与开始菜单 `浏览器环境指纹插件*.lnk` 旧品牌快捷方式并重建指向 `$INSTDIR` 的快捷方式。
  - `customUnWelcomePage` 提供「仅卸载应用保留个人数据（默认）/ 同时删除全部个人数据」单选页；`customUnInit` 解析 `/DELETEUSERDATA`、`/KEEPUSERDATA`、`--delete-app-data`；`customUnInstall` 所有 `RMDir` 仅在 `$MirageDeleteData == "1"` 时执行且只删本应用专属目录。
- `main.js` 新增 `app:uninstall` IPC（`preload.js` 同步白名单）：关于页「卸载本应用」按钮 + 是否含个人数据勾选 → 清理环境浏览器与内核 → 临时 `.cmd` 等待主进程退出后启动 `Uninstall 指纹环境浏览器.exe` 并传 `/DELETEUSERDATA` 或 `/KEEPUSERDATA`（便携版与源码模式安全提示）。
- 实测：2.5.1→2.6.0 覆盖安装、重装、`/S /KEEPUSERDATA` 与默认 `/S` 卸载均退出码 0、无 UAC；真实 AppData 14 项配置哈希 0 差异；旧品牌失效快捷方式清理与新快捷方式指向验证通过；便携版隔离启动冒烟通过。

### 2. 代理内核、订阅落盘与 45 节点全量导入（#3 #7 #8）
- 移除设置里可误触关闭内核的按钮（保留内核运行状态与「重启内核」）。
- 根治订阅导入三处根因：
  1) 写 `subscription.yaml` 前强制 `fs.mkdirSync(proxyCore.workDir, { recursive: true })`，修复全新数据目录下 ENOENT 导致订阅文件未落盘、环境回落免费代理/默认组；
  2) mihomo `proxy-groups` 追加块列表缩进统一为 2 空格，修复与订阅 4 空格缩进冲突导致的 `did not find expected key`；
  3) `coreStartError` 提升到 `if (encrypted.length > 0 ...)` 块外声明（修复导入已入库却抛 `ReferenceError: coreStartError is not defined`），`currentEgressIp()` 加异常捕获。
- 导入按内核/解析最长清单去重，45 个节点逐节点写入 `source:'subscription'` 带 `node` 的记录（外加聚合条目并清理下线旧节点）；订阅记录只存 `urlMasked`（所有 query 值替换为 `***`），不存明文 token。
- 指定订阅节点严格走 core 独立 listener（`env-<key>` select 组）取证，禁止静默换节点与静默降级免费代理。

### 3. 代理池操作（#4 #16）
- 新增 `#btn-pool-clean`「清理失效IP」按钮；原「重置」改为 `#btn-pool-reset`「清空代理」（带确认弹窗，清空后不再自动拉免费代理，需免费代理由用户自行点「同步代理」）。
- 无订阅提示条新增右上角关闭按钮 `#btn-subscribe-hint-close`：记录 `dismissedHintVersion`（应用版本号），同版本重启不再提示，版本升级或重装后再次提示。独立三进程重启实测 3/3 通过。

### 4. 换 IP 自选/机选与详情页去重（#9）
- 卡片「换 IP」不再静默自动更换，统一打开 `#node-modal` 弹窗：节点列表自选 + 「随机更换可用 IP」按钮。
- 详情页「换 IP / 选节点 / 更换代理」去重为单一「换 IP / 选节点」，并新增「启动环境」按钮。

### 5. 界面语言、关闭询问、一键修复、客服页、三态主题（#10 #11 #13 #14 #15）
- 新增 `src/ui/i18n.js`：常规页「默认语言」正名为界面语言并支持中/英界面文案真实切换；新环境默认语言跟随界面语言（`profile-manager` 在未设置时回退 `'zh-CN'`，不再落入 `auto` 随机到 `zh-HK`）；`applyRegionFingerprint` 尊重非 `auto` 的已设语言。
- 常规页 `closeAction` 设置 + 右上角叉号首次/每次询问弹窗 `#close-ask-modal`（最小化到托盘或彻底退出 + 不再询问勾选）；最小化分支 `mainWindow.hide()`。
- 「环境浏览器」子页新增「一键修复 bug」按钮与确认弹窗（明确告知修复默认运行配置、保留个人环境与代理）：`app:repairRuntime` 保留 `subscription.yaml` 与 geodata、重置运行配置并重启内核。
- 设置新增「联系客服」页签：QQ `2831392974`（可复制）与「一般在 3 - 7 个工作日内响应并处理」说明。
- 右上角主题快捷按钮三态图标：亮色太阳、暗色月亮、跟随系统显示器 SVG，随主题即时变化。

### 6. 环境浏览器完整浏览器能力与指纹主世界注入（#19 #20 #18）
- `src/browser/env-browser.js` + `env-browser.html` + 新增 `env-newtab.html`：完整多标签栏（新建/切换/关闭标签、`+` 按钮）、无痕标签（独立内存 session `mirage-incognito-<tabId>`，不读写磁盘 cookie）、地址栏修改导航、后退/前进/刷新、收藏栏（`Ctrl+D` 收藏当前页、持久化到 `env-browsers/<id>/bookmarks.json`）。每环境独立进程 + 独立 `userData` 互不影响。
- 新增 `src/browser/fp-preload.js`：内容视图 `webPreferences` 配 `preload: fp-preload.js`（`contextIsolation:false, sandbox:false, nodeIntegration:false, nodeIntegrationInSubFrames:true`），用 `vm.runInThisContext(cfg.fpScript)` 在主世界于页面脚本执行前注入指纹；不暴露任何桥接能力给页面。`env-browser-launcher.js` 将 `fpScript` 与 `acceptLanguageHeader` 写入 `browser-config.json`。
- `applyProxyToSession` 返回 `setProxy` Promise，初始 `loadURL` 等待代理就绪后执行，防止无痕/新 session 首请求直连；`ses.webRequest.onBeforeSendHeaders` 注入带权重的 `Accept-Language` HTTP 头。
- `cdp-client.js` 兜底修正：`Network.setUserAgentOverride` 独立 try/catch 且补齐 `architecture/bitness/mobile/wow64` 等 CDP 必填字段默认值；`acceptLanguage` 传干净 tag 列表（不带 `;q=`，避免污染 `navigator.languages`）；`addScriptToEvaluateOnNewDocument` 后增加当前文档未注入时的立即 `Runtime.evaluate` 兜底。
- 官方图标：`favicon-cache.js` 优先抓站点首页 `<link rel="icon">` 官方声明图标（白名单补 `oaistatic|openai`，覆盖 ChatGPT CDN 图标）→ `/favicon.ico` 与 `apple-touch-icon` → Google s2 / DuckDuckGo，魔数嗅探拒绝 HTML；面板 `buildFavicon` 带 `port`/`up` 经环境代理抓取并缓存。
- `#confirm-message` 增加 `white-space: pre-line` 支持多行确认文案。

### 7. 宣传、文档、截图与测试（#17）
- 重写 `README.md`：主标题突出「免费 · 不限环境数量 · 高自定义」、新增与商业指纹浏览器对比表、更新核心特性/架构/安装与卸载数据安全表/FAQ/客服信息、英文 Release 附件名与中文本地产物名对照、SmartScreen 与 UAC 客观说明及 SHA-256 校验指引。
- 重截 `assets/screenshots/01~05` 五张新版截图（真实 45 节点订阅隔离实例、持续打码 IP/机器码、强制泄漏断言）；更新 GitHub 仓库 `description` 与 `topics`（slug 保持 `env-fingerprint` 以保护自动更新）。
- 新增 `tests/unit/v26.test.js` 回归测试，单测总数 106 → **109 项全部通过**。

---

## v2.5.1（2026-12-23 八项体验与架构优化：专业图标 / 官方图标缓存 / 改名与独立环境浏览器 / 设置窗口统一 / 移除独立窗口 / 滚动隔离 / GitHub 入口 / 界面美化）

### 1. 标题栏图标与最大化
- 全部改用统一 16px 线性 SVG 图标（GitHub / 版本号 / 主题 / 设置 / 最小化 / 最大化 / 关闭），关闭按钮悬停红色；`.win-btn svg` 统一 16×16。
- 修复最大化：`window:maximize` 返回值 + `window:isMaximized` + 主进程 `maximize/unmaximize` 事件 → 按钮图标在最大化/还原间切换；支持双击标题栏空白处切换。
- 新增 GitHub 图标按钮（版本号左侧）→ IPC `app:openRepo` → `shell.openExternal('https://github.com/luo-sri/env-fingerprint')`。

### 2. 官方站点图标 + 本地缓存
- 新增 `src/controller/favicon-cache.js`：`getFavicon()` 先读 `<dataDir>/favicon-cache/<key>.bin` 缓存；未命中时经环境代理端口（`port`/`up`）抓取站点官方 `/favicon.ico`、`/apple-touch-icon.png`（并行竞速），失败回退 Google s2 / DuckDuckGo 官方图标服务；按魔数校验 ico/png/jpeg/gif/webp/svg，拒绝 HTML 错误页；同 key 并发去重；缓存 90 天。
- 面板服务新增 `/favicon` 端点；检测页 `buildFavicon` 改为同源 `/favicon?domain=&key=&port=&up=`，站点与快捷导航统一走缓存接口，失败降级字母徽标。

### 3. 应用改名 + 独立环境浏览器
- 应用更名为「指纹环境浏览器」：`package.json productName/build.productName/shortcutName/artifactName`、窗口标题、托盘、检测页标题、关于/欢迎/引导文案；`getDataDir()` 兼容旧版 `%APPDATA%\浏览器环境指纹插件\mirage-data`（新目录不存在时继续用旧目录）。
- 新增 `src/browser/env-browser.js`、`env-browser.html`、`env-browser-preload.js`：`--env-browser` 模式以 `BaseWindow + WebContentsView` 创建独立环境浏览器（应用图标、标题「指纹环境浏览器 · 环境名」、顶部工具栏含后退/前进/刷新/地址栏/检测首页）；`app.setPath('userData', env-browsers/<id>)` 进程级隔离；`--proxy-server`、`--lang`、WebRTC 策略随环境配置生效。
- 新增 `src/controller/env-browser-launcher.js`：替代系统 Chrome 启动器；写 `browser-config.json`，spawn 本应用可执行文件 `--env-browser --env-config=... --remote-debugging-port=...`；等待 CDP + 内容页 target；清理残留进程；`killStale` 用于删除环境。
- `CdpClient` 目标选择跳过工具栏页面（`env-browser.html`）；指纹注入/取证/校验链路不变。
- `profile-manager.remove` 删除 `env-browsers/<id>` 与旧 `chrome-profiles/<id>`（延迟 + 多次重试）；`profiles:remove` 关闭环境浏览器并 `killStale`。
- 设置页「Chrome 配置」改为「环境浏览器」信息页；`chrome:check/redetect/selectPath/openDownload` 适配内置内核。

### 4/5/6. 设置弹窗统一尺寸、滚动隔离、移除独立窗口、说明修复
- `#settings-modal .modal-content` 固定 920×660（max 94vw/88vh）；`.settings-layout` 占满高度；仅 `.settings-panel` 内部滚动，`.settings-nav` 固定不随内容滚动。
- 移除「独立窗口模式」HTML/JS/`appMode` 读取逻辑（环境浏览器固定带工具栏）。
- 全局代理卡片重构：标题行 + 左对齐说明；悬浮说明改为 `#app-tooltip` 全局 fixed 气泡（JS 计算位置、自动避让视口、不被滚动容器裁切），移除 CSS `::after` 方案。

### 7. GitHub 入口
- 标题栏 GitHub SVG 图标按钮，点击打开仓库（`app:openRepo`）；preload 白名单与 `channels.test.js` 同步。

### 8. 界面美化
- 重写 `src/ui/index.css`：统一设计令牌（亮/暗）、标题栏品牌区、渐变强调线卡片、统一按钮/输入框/标签/开关、设置弹窗分区、代理池卡片、动效与滚动条；保持全部原有 ID 与交互逻辑不变。

### 验证
- `npm test` 92/92；Electron E2E 17/17（含应用改名、图标尺寸、最大化/还原、设置四页尺寸一致、滚动隔离、悬浮气泡视口内、环境浏览器进程/数据目录/图标/工具栏、删除清理、`/favicon` 缓存与代理抓取）；截图人工复核。
- 构建 `dist/指纹环境浏览器-安装包-2.5.1.exe`、`dist/指纹环境浏览器-便携版-2.5.1.exe`。

---

## v2.5.0（2026-12-23 九项用户反馈专项修复：订阅逐节点导入 / 禁止静默降级 / 浏览器隔离加固 / 连通性检测 / 图标与快捷导航 / 新建自动检测 / 性能 / 检测页重构 / 自动更新）

### 1. 订阅导入：识别全部节点，导入后只剩一小部分
- **根因**：`installSubscriptionText` 把加密节点折叠成「订阅-自动选择 + 每地区一条」，N 个节点只产生几条代理池条目；且新建环境只传地区不传具体节点。
- **修复**：每个解析节点逐条写入代理池（`source=subscription`、`host=127.0.0.1`、`node=<节点名>`、`region`），保留自动选择与地区聚合；重复导入按节点名更新并清理已下线节点；修复 base64 换行订阅与块状 Clash YAML 解析（节点名含逗号也可解析）；`prepareProxy`/新建向导传递并持久化 `node`，`setNode`/换 IP 同步更新锁定节点。

### 2. 新建环境后 IP 自动降级；6. 新建后自动检测 IP
- **根因**：`channels.ensureChannel` 在节点出口取证失败时自动切到探活通过的节点；`checkProxy`/`checkProxyForUi` 调 `ensureChannel` 并调用 `rescuePlainProxy` 静默换代理；`preparePlainProxy` 指定代理失效时自动救援；启动时 `loadProfiles({autoCheck:true})` 触发上述逻辑。
- **修复**：
  - `ensureChannel` 不再自动切换：失败返回 `needFallback + failedNode + candidates`；指定节点不存在/不可达/直连型都只报错不改配置。
  - `checkProxy` 改为只读检测（`inspectProfileProxy`）；移除 `rescuePlainProxy`；`preparePlainProxy` 指定代理失败只返回候选，不救援。
  - 新增 IPC：`profiles:fallbackCandidates`（候选节点探活/候选代理 TCP 排序）、`profiles:applyFallback`（用户确认后应用）。
  - 新增设置 `autoFallbackEnabled`（默认关闭）+ UI 开关；开启后失败弹窗列出候选，用户选择并确认才切换；关闭时仅提示失败并提供手动选择入口。
  - 新建环境后自动调用 `checkOneProxy` 检测 IP，失败按上述弹窗流程处理。

### 3. 启动的浏览器像原生浏览器、代理未生效；独立窗口/全局代理无说明
- **根因**：Chrome 若存在占用同一 `user-data-dir` 的残留进程，新启动的 `chrome.exe` 会把命令行交给旧进程（旧进程无新代理参数）；启动前未强制校验 `--proxy-server`；两项设置仅有名称无说明。
- **修复**：`ChromeLauncher` 启动前检测 `DevToolsActivePort` 是否仍存活，存活则按命令行精确清理残留 Chrome；`launch` 内若已启用代理却生成不出 `--proxy-server` 直接拒绝启动；日志记录 `proxyArg/userDataDir`；独立窗口模式、全局代理均加 `?` 悬浮说明（作用、何时需要打开、影响范围）。说明：本应用架构是驱动真实 Chrome + 独立配置目录 + CDP 注入，任务栏显示 Chrome 图标属正常现象，但数据目录与代理完全独立于日常 Chrome。

### 4. 检测页连通性误报不可达
- **根因**：检测页一次性并发 14+ 请求、7s 超时、无重试，`httpbin.org` 等慢服务拖累；浏览器侧 fetch 受并发/缓存/ORB 影响。
- **修复**：面板服务新增 `/probe`（经环境代理端口 CONNECT+TLS+GET，任意 HTTP 状态即视为可达）与 `/egress`；检测页改为**服务端通道探测优先、浏览器 fetch 复核**，并发 6、超时 6s；出口 IP 多 CORS 服务竞速 + `/egress` 兜底；归属地多源降级。

### 5. 站点图标 + 两个快捷导航
- 11 个站点与快捷导航全部加真实 favicon（`<img>` → Google s2 favicon → 字母徽标三级降级）；新增通用开发参考快捷导航（开发文档与网络参考站点），独立快捷导航卡、不计入海外站点判定。

### 7. 应用响应速度优化
- 默认开启硬件加速（旧版无条件禁用导致软件渲染卡顿）；GPU 连续崩溃 2 次自动记录 `disableGpu` 下次降级；
- `app.whenReady` 不再等待内核恢复/地区补全/定时器：窗口先显示，重型初始化放 `initBackground`；
- `readSystemProxy` 改 `reg.exe` + 5s 缓存（不再每次同步 PowerShell）；`coreStatus` 出口 IP 缓存 60s；
- UI：列表重绘合并到 `requestAnimationFrame`，搜索/代理池筛选防抖，启动自动检测延后 900ms。

### 8. 启动与检测页提速 + 检测页美化
- 启动链路：共享本机 IP 缓存（10 分钟 + 并发去重）；出口取证/指纹校验/外网探测并行；页面内 `fetch` 取证（`getEgressIpFast`/`checkExternalFast`）替代整页来回导航；检测页在指纹注入前只渲染占位（`__mirageFpApplied` 检测），不加载外部图标，reload 注入更快；修复 `navigateTo` 冗余 `Page.enable` 与 `rAF` 后台暂停导致检测不启动的问题。
- 检测页重构：渐变头部 + 响应式卡片网格 + 深色模式 + 骨架屏 + 状态动效，保留全部原有卡片/功能/参数。

### 9. 版本号与自动更新
- 新增 `src/controller/updater.js`：语义化版本比较、Release + main 分支双源检查、安装包附件选择、多镜像下载（进度）、PowerShell 解压、源码覆盖（排除数据/依赖）、静默安装脚本、便携版替换脚本；
- 标题栏版本徽章：当前版本；发现新版本变红并显示 `v当前 → v最新`；点击弹窗确认更新 → 下载（安装版 Setup / 便携版 Portable / 源码 zip）→ 提示重启 → 确认后自动应用并重启；
- 新增 IPC：`app:version`、`app:checkUpdate`、`app:downloadUpdate`、`app:restartUpdate` + 进度事件 `app:updateProgress`。

### 验证
- `npm test` 89/89（新增 updater 31、fallback 5、订阅解析 2）
- Electron 端到端 30/30（隔离数据目录）：版本徽章/更新弹窗、开关默认关闭/保存、悬浮说明、8 节点订阅全部入库、只读检测不切换、降级弹窗（开/关两种形态）、`/probe` 与 `/egress`、真实 Chrome 启动 + 指纹校验 + 检测页快捷导航/图标/卡片/IP 填充
- 安装版（win-unpacked）验证 `isPackaged=true` + 检查更新 + 下载 21MB Setup 安装包成功
- 构建：`dist/浏览器环境指纹插件-安装包-2.5.0.exe`、`dist/浏览器环境指纹插件-便携版-2.5.0.exe`

---

## v2.4.6（2026-12-08 用户反馈四项修复：出口 IP 泄漏 / 代理列表可观测性 / DeepSeek 入口 / 检测页稳定）

### 一、选了代理，出口 IP 仍是真实 IP（隐私级）

**排查（先验证假设再动手）**：先用 mihomo 做了 3 个决定性用例，确认「listener.proxy 与 rules 谁优先」——
`listener→DIRECT 组 + rules=[MATCH,REJECT]` 仍能正常请求，`listener→REJECT 组` 被拒 →
**listener 优先于 rules**，因此"订阅自带 rules 绕过节点"的假设被推翻，转而查通道取证与启动校验。

定位到两个真实缺陷：

| 缺陷 | 说明 |
|---|---|
| A（核心） | `ensureChannel` 的出口取证只判"能不能取到 IP"，**不判"IP 是否等于本机真实 IP"**。机场常见的"直连/回国中转"节点出口 = 本机 IP → 取证被判成功 → 浏览器走该节点 → 检测页就是真实 IP；且 `browserIp === prepared.egressIp` 让启动校验也通过 |
| B | 启动时"出口是否等于本机"的校验依赖 `getLocalPublicIp()`，而它**串行**请求 3 个国外 IP 服务（8s/个，国内常全失败）→ `localIp` 恒为空 → `if (localIp && …)` 整段跳过，泄漏无法拦截 |

**修复**：
- `directEgressIp` 改为 **5 源并行**（新增 `myip.ipip.net` 等国内可达源），实测 705ms 出结果（旧实现最坏 24s 且常为 0）
- `ensureChannel` 取证后比对本机 IP：**出口 = 本机 IP 的节点判定为"直连型"，换下一个**；全部如此则报错并返回 `directRejected`
- `prepareProxy` 收到 `directRejected` 时**禁止回退免费代理**（否则真实原因会被"尝试了 N 个代理"的错误盖掉，属于静默降级）
- `chrome:launch` 增加期望 IP 兜底提示；`localIp` 取不到时明确告知"无法自动比对，请以检测页为准"

**验证**：用本地 SOCKS5 伪装成"出口=本机 IP"的订阅节点 → **1.44 秒内拒绝并报出本机 IP**（旧逻辑会放行，或 21s 后回退到免费代理）。

### 二、代理列表看不到连通性 / 速度 / 来源

| 根因 | 修复 |
|---|---|
| 新建向导只保留 `_testResult` 为 ok/unknown 的条目，而**内置默认代理根本没有这个字段** → 列表直接显示"暂无可用代理" | 改为只排除明确 `fail` 的条目，可用性交给实时测速判断 |
| 列表项只有名称/地区，`latency` 字段大多为空且从不实测 | 新增 IPC `proxypool:probe`（10 并发 TCP 探活，3s 超时）；新建向导打开时实时测速并重排 |

- 新建向导显示：`✓ 26ms · 免费 · 代理-1 · 115.239.234.43:7302 [中国]`，按"可达优先 → 延迟升序 → 订阅优先"排序
- 节点选择弹窗（换 IP / 选节点）改为 `profiles:proxyNodes(probe:true)`，显示 `✓/✗ + 延迟 + 地区 + 占用环境数`，当前节点置顶

**验证**：隔离实例 36 个候选 → 可达 12 个，首项 `✓ 26ms`，顺序正确。

### 三、检测页缺少 DeepSeek 快捷入口

新增 `https://chat.deepseek.com`；标记 `domestic`，**不计入"海外站点全通"判定**（否则国内可达的站点会在被墙时拉高结论，误导用户）。

**验证**：站点数 11、含 DeepSeek、海外统计仍为 9。

### 四、检测页不停变化 / 刷新

| 根因 | 修复 |
|---|---|
| `runSiteTest` 每次都 `renderSiteList()` 重建整表 → 10 行同时闪 | 列表只渲染一次，之后只重置/更新状态文本 |
| `showIp` 用 `innerHTML +=` 追加归属地 → 整卡高度跳变 | 归属地先占位，查询完只更新这一格 |
| `netCheck` 先 append 再 `setTimeout` 删除占位 → 行数变化 | 固定 3 行，只更新值 |
| 站点行宽度随延迟数字变化 | 行固定 `min-height`，延迟列 `min-width: 58px` + `tabular-nums` |

**验证**：间隔 3 秒连截 3 帧，MD5 **完全一致**；无残留"待测"/"检测中"。

### 交付
- 新增 IPC：`proxypool:probe`（已同步 preload 白名单，`channels.test.js` 通过）
- 修改：`src/controller/egress.js`、`proxy-channel.js`、`main.js`、`preload.js`、`src/ui/index.js`、`src/ui/fp-panel.html`
- 测试：`npm test` **51/51**；问题一 端到端 PASS；UI 两项 PASS

---

## v2.4.5（2026-12-07 稳定性加固：地区标注多源降级 / 凭据加密 / 写盘自愈 / 批量测试并发 / 代理池分页）

### 背景
用户要求：把上一轮全项目分析发现的问题**全部修掉**，先推理方案可行性、确认无问题再改，改完必须测到通过。

### 逐项修复（全部附实测证据）

| # | 问题 | 根因 | 处理 | 验证 |
|---|---|---|---|---|
| 1 | 代理池 38 条全显示"未知地区"，日志却是 `tagged:0 failed:0` | 只依赖 ip-api 一个 HTTP 批量接口；request 错误/非数组响应被 `resolve([])` 吞掉，`failed` 永远记 0 | 新增 `src/controller/geo.js`：① ip-api 12s 超时 + 失败重试 1 次；② 未命中的用 `api.country.is` 并发 12 补国家；③ 两个来源都查不到才计入 `errors/failed`；④ 过滤回环/私网/CGNAT（订阅代理 host=127.0.0.1 不再浪费配额） | 真实网络：38/38 标注成功、797ms；强制 ip-api 失败 → country.is 兜底 3/3、1.3s，errors 记录「响应非数组：请求频率超限」。单测 7 项 |
| 2 | 点「换 IP」失败只看到一句红字，永远等不到"去导入订阅" | `profiles:switchProxy` 的 core 失败分支没返回 `needSubscription`，而 UI 的引导弹窗正是靠它 | core 失败与明文失败分支都补 `needSubscription: !channels.hasSubscription()` | 代码路径一致性 + UI 分支已有判断 |
| 3 | 代理密码 / 订阅 token 明文落盘 | 直接 JSON 序列化 | 新增 `secrets.js`（Electron safeStorage/DPAPI）+ `SecretStore`：`profiles/proxypool/settings` 的密码与订阅链接落盘加密，内存仍明文；旧明文自动兼容、下次写盘转密文 | 真实 Electron 验证 `scripts/verify-secrets.js`：**10/10 PASS**（磁盘无明文、读回可还原、enc:v1 前缀） |
| 4 | 「测试全部」串行 + 每条都全量写盘/重绘，几百条时代码等同卡死 | UI 层串行调用单条测试 | 新增 `proxypool:testAll`：主进程 8 并发、进度事件 `proxypool:testProgress`、结束后一次写盘；UI 只显示进度 | 真机 CDP 端到端：38 条 → 28 可用，**47.5s**（旧逻辑串行约 6 分钟以上），收到 10 次进度事件 |
| 5 | `profiles.json` 写坏 → 自动新建"默认身份"覆盖，全部环境消失 | `Store.read` 解析失败直接返回 fallback，无备份 | `Store` 写前备份 `xxx.json.bak`；读失败自动用备份恢复并修复主文件；只有备份也坏才用 fallback | 单测 3 项 + Electron 端到端：写坏主文件 → 自动恢复到上一次内容 |
| 6 | 日志只增不减（已 474KB，长期会到几百 MB） | 无轮转 | `Logger` 启动时 >5MB 滚成 `controller.log.1` | 单元结构审查，阈值常量导出 |
| 7 | 代理池无分页，几百条一次性建 DOM；筛选后页码可能越界 | 全量 `forEach` 渲染 | 每页 60 条 + 上下页；筛选条件变化自动回第 1 页；失败徽章带 `title` 显示具体原因 | UI 渲染路径审查（38 条不触发分页，逻辑对 0/1/N 页均安全） |

### 顺手修掉的两处
- **UI 硬编码 2 小时自动同步**：即使用户关掉「自动同步」，UI 仍每 2 小时扒一次代理池，与主进程定时器叠加 → 已移除，统一由主进程按设置执行；同步完成由 `syncProgress.stage==='done'` 触发刷新。
- **`main.js` 体积**：地区标注（179 行）拆到 `geo.js`，主进程 2934 → 2754 行，且可单测。

### 测试结果
```
npm test                         51 / 51 通过（新增 storage 7 项 + geo 7 项）
npx electron scripts/verify-secrets.js   10 / 10 PASS（真实 DPAPI）
node tests/integration/test-region-tagging.js   38/38，797ms，PASS
CDP 端到端 proxypool:testAll      ok, 38 条, 28 可用, 47.5s, 进度 10 次
应用启动                          无 ERROR、无未捕获异常；环境数 2 未变；.bak 正常生成
```

### 交付
- **开源发布材料**（GitHub 用）：README 增加 5 张真实界面截图（IP / 机器码 / 显卡型号 / Canvas 指纹哈希均已在页面层脱敏）、「从 0 到 1」构造逻辑图与取舍表；新增 `docs/PROJECT_ANALYSIS.md`（项目分析：需求拆解、分层、数据模型、关键决策、风险、演进史）与 `DISCLAIMER.md`（免责声明与使用边界）；`docs/DEVELOPMENT.md` 补「存储与加密」「地区标注」两组必踩坑；文档中 19 个真实 IP 统一按 RFC 5737 替换为 `203.0.113.x`
- **安装包改为中文命名**（用户要求便于辨别）：`浏览器环境指纹插件-安装包-2.4.5.exe`（NSIS 安装包）、`浏览器环境指纹插件-便携版-2.4.5.exe`（免安装）；旧的 `BrowserEnvFingerprint-*` 英文名产物已删除。规则见 `docs/MAINTENANCE.md` 7.1
- 新增：`src/controller/secrets.js`、`src/controller/geo.js`、`tests/unit/storage.test.js`、`tests/unit/geo.test.js`、`tests/integration/test-region-tagging.js`、`scripts/verify-secrets.js`
- 修改：`store.js`、`logger.js`、`main.js`、`preload.js`、`profile-manager.js`、`src/ui/index.js`、`package.json`（2.4.5）

## v2.4.4（2026-11-02 状态一致性 / 禁止静默降级 / 提速 / 订阅兜底 / 文件整理 / 交接总表）

### 用户提的 6 个问题，逐条落地

| # | 问题 | 根因 | 处理 |
|---|---|---|---|
| 1 | 新建环境选的代理，卡片显示变了、地区没了 | `applyCandidate` / `rescuePlainProxy` 把 `profile.proxy.pool` 覆盖成"实际用到的那条"，用户的订阅节点被销毁 → `isCoreProxy` 恒假 → 永久退化到免费代理；挑节点还不看用户选的地区；UI 通道分支不显示 region | channel 成为唯一事实来源，绝不覆盖 `pool/mode/pinned`；新增 `regionHintOf()` 把地区偏好传给挑节点；卡片补 `[地区]` 与「⚠临时降级」标记 |
| 2 | 检测页「代理链路」不显示地区 | `getFpPanelUrl` 没带 region，面板也没渲染 | URL 增加 `region/kind/up`；面板新增「地区」「上游代理」行，入口按通道类型分别显示 |
| 3 | 换环境/换 IP 后出口 IP 还是 203.0.113.10、海外 0/9 | ① `ai` 模式下订阅节点失败会**静默降级**到免费代理池；② 该环境根本没有订阅（`hasSubscription()=false`），"海外节点"其实是标着[瑞士]的免费代理 | ① 用户选了订阅节点时**禁止降级**，直接报错提示换节点；② UI 把免费代理标为「免费·不可翻墙」并在新建向导提示；③ 订阅抓取加 DoH + 经代理三层兜底 |
| 4 | 点卡片延迟长 | `ensureChannel` 串行"切一个→取证 12s→失败再切"（最坏 36s）；`verifyFingerprint` 固定等 2s | 先并行探活（2s / 8 并发）再切、取证降到 6s；取证已导航则指纹校验跳过死等；`getEgressIp` 20s→12s。最坏 36s → 约 8s |
| 5 | 项目文件太乱 | 40+ 一次性调试脚本散落 | 保留 11 个测试脚本 + 11 篇文档，其余归档到 `_archive/`；临时产物直接删除 |
| 6 | 要工作进度表格供交接 | — | 新增 `docs/PROJECT_STATUS.md`（进度总表 / 做不到清单 / 待做 / 未完成需求 / 关键文件地图 / 接手须知） |

### 顺手修掉的真 bug
- `getActiveProxy` 对 relay 通道拿上游端口去测（有认证必然 407 → 误判失效 → 反复救援换代理）；对 upstream 通道拿 `127.0.0.1:远端端口` 去测（必然不通）→ 现按 kind 取正确入口
- `allChannels()` 把明文通道的远端端口（8080/1080）当内核 listener 写进 mihomo 配置 → 现只认 `kind==='core'`
- `allocatePort()` 会复用明文通道的远端端口 → 现加 41000–42999 区间校验
- 订阅抓取只走系统 DNS + 直连 → 机场域名被 DNS 污染（投毒 203.0.113.11）+ SNI 阻断时永远导入失败 → 现三层兜底：直连 → DoH（doh.pub / 360 / alidns 并查、逐个 IP 试）→ 经代理池代理抓取

### 实测数据
- `npm test` **37/37 全绿**（新增 8 项状态一致性单测）
- 真机验证 `verify-channel-proxy-and-panel.js` **8/8 通过**：`--proxy-server` 取自 channel 而非 pool；面板实测渲染「地区 香港 / 上游代理 / 实际出口 IP / ✓ 代理已生效」；浏览器出口 IP ≠ 本机 IP
- 免费代理客观上限实测：20 个代理中 18 个能取出口 IP，**0 个能访问 Google**（全部 ECONNRESET）；同一代理多次连接出口 IP 会变（轮换出口）

### 未解决（需用户配合）
- 导入订阅：机场 API 域名 DNS 污染 + SNI 阻断，本机无可用代理 → 需在能访问机场后台的网络下复制订阅内容用「粘贴订阅内容」导入，或关闭应用后跑 `一键配置订阅.bat`
- GitHub 推送：等仓库地址 + Token

## v2.4.3（2026-11-02 地区显示 / 可用性一致性 / 换 IP 提速 / 品牌与测速面板 / 开源文档与打包）

### 用户提的 9 个问题，逐条落地

| # | 问题 | 根因 | 处理 |
|---|---|---|---|
| 1 | 同步新代理不显示地区 | 同步代码只标注**前 100 个**代理，且映射表只有 **17 个国家**；其余国家 `region` 直接为空 | 改用 `tagProxyRegions`（ip-api 批量 + `CODE_TO_REGION` 覆盖 100+ 国家 + countryCode 回退），全部代理都标注；UI 补「待标注」兜底并在同步后自动补全 |
| 2 | 显示"可用"但进环境检测 IP 失败 | 同步时的"可用"= 能连 example.com，与"出口 IP 真的变了"不是一回事 | 同步最终验证改为**出口 IP 取证**（并发 40 / 6s，同 IP 只留 1 个）；`profiles:checkProxy` 失败时**当场自动救援**换池内可用代理并告知 |
| 3 | 用了海外代理还是打不开 Google/YouTube | 免费代理多数只做端口转发，出口仍在国内（客观限制） | 检测页新增「海外站点连通性」实测 + 明确结论（全通 / 部分 / 只能访问普通网站 / 链路故障），把原因说清楚而不是让用户猜 |
| 4 | 换 IP / 换环境很慢 | 换节点是"切一个→取证 12s→失败再切"，4 个候选最坏 48s；代理候选也是串行 8×9s=72s | 换节点前用内核 `/proxies/:name/delay` **并行探活**（各 2s）再切；代理候选改**分组并行取证**（3 个一组）；取证超时 9s→6/7s |
| 5 | 启动的是"谷歌浏览器"不是自己的产品 | 架构决定：驱动真实 Chrome，不重编译 Chromium | 检测页标题带产品名+环境名；新增「独立窗口模式」（`--app`，无地址栏/标签栏）；文档明确解释取舍 |
| 6 | 检测页要加海外站点测速 + 快捷访问 | — | 新增 10 个站点（Google/YouTube/ChatGPT/X/Facebook/Instagram/Wikipedia/GitHub/Netflix + 对照组），实时测速、点击直达、可重测 |
| 7 | 要完整开发/使用/维护/二次开发文档 | — | 新增 README + docs/ARCHITECTURE、USER_GUIDE、MAINTENANCE、DEVELOPMENT、FAQ + CONTRIBUTING + LICENSE + 3 张架构/流程/界图（SVG） |
| 8 | 要 Windows 一键安装包 | — | 配好 electron-builder（NSIS 安装包 + 便携版，含内置内核 extraResources），`npm run build:win` |
| 9 | 要上传 GitHub 开源 | — | 初始化 git、.gitignore（排除大文件/用户数据）、`scripts/fetch-mihomo.js` 供新克隆自动下载内核 |

### 关键代码改动
- `main.js`：`doProxySync` 最终验证改出口取证；地区标注走 `tagProxyRegions`；`preparePlainProxy` 拆分 `probe`/`applyCandidate` 并并行化（最坏 72s → 约 21s）；新增 `rescuePlainProxy`；新增 `browserLaunchOpts` 统一启动参数
- `proxy-core.js`：新增 `nodeDelay` / `probeNodes`（内核 delay 接口）；`egressIpViaPort` 补绝对超时
- `proxy-channel.js`：`switchNode` 先并行探活再切，出口复验超时 12s→7s
- `chrome-launcher.js`：支持 `--app` 独立窗口模式
- `fp-panel.html`：新增海外站点测速卡 + 快捷访问 + 重测按钮 + 标题品牌化
- `index.html/index.js`：新增「独立窗口模式」设置项；同步完成提示地区标注数量并自动补全

### 实测验证
```
地区标注：6 个取证通过的代理 → 6/6 标注成功；
          其中 4 个（柬埔寨/阿塞拜疆/印度尼西亚/瑞士）在旧 17 国表里不存在
          → 旧版必然显示"未知地区"，新版正常显示
同步链路：34 源 → 去重 4575 → 抽样 1200（国内保底 111）→ TCP 通过 164
          → 出口取证真实可用 29（约 24%）
单测/集成：npm test 29/29、test:relay 12/12、test:egress 5/5
```

## v2.4.2（2026-11-02 修复出口 IP 取证可能永不返回 → 浏览器启动/批量巡检卡死）

### 怎么发现的
v2.4.1 收尾时跑完整同步模拟（1200 抽样 → 164 个 TCP 通过 → 取 120 个做出口 IP 取证），
日志停在「本机出口 IP = ...」之后 **4 分半没有任何输出**，进程一直不退出。
加探针重跑后发现：每批 20 个代理都恰好耗时 **14.0s = 我设的硬性上限**，说明每批里都有
代理让 `egressViaProxy` 超过 14s 还没返回。

### 根因（两层）
1. **socket 空闲超时会被数据活动重置**：`sock.setTimeout(ms)` 是 idle 计时器，只要对端
   吐来 1 个字节就重新计时。遇到"慢速滴流"或"先静默后挂起"的代理，计时器永远不触发。
   - `egressViaHttpProxy`：CONNECT 响应头凑不齐 `\r\n\r\n` 时，每来 1 字节就重置一次。
   - `socks5Connect`：方法协商/CONNECT 应答只回了一半时，同上。
2. **多服务叠加超时**：`egressViaHttpProxy` 对 2 个 IP 回显服务各给一份接近完整的预算
   （`max(2500, deadline - now)`），首个服务耗光时间后第二个服务还能再耗一份 → 最坏 ≈ 2×timeout。

### 影响面（为什么必须修）
`chrome:launch` / `chrome:switchEnv` / `profiles:checkProxy` / 代理池同步都 `await` 它：
- 单次检测：UI"检测中"一直转圈，用户以为卡死；
- 批量同步 `Promise.all`：一个代理挂住 = 整轮同步卡死；
- 启动浏览器：内核节点抖动时启动会长时间无响应。

### 修复
1. `src/controller/egress.js`
   - `egressViaHttpProxy.tryOne` 增加**绝对计时器**（不受数据活动影响），`finish()` 里 clearTimeout
   - `socks5Connect` 同样增加绝对计时器
   - `egressViaProxy` 顶层加 **timeout + 800ms 硬上限**（Promise.race），保证"一定返回"
2. `src/controller/main.js` `testProxyUsable` 增加同样的绝对计时器（`TIMEOUT + 600ms`）
   —— 同步筛选/启动校验/批量巡检都走它，同类风险
3. 新增回归测试 `tests/integration/test-egress.js`（`npm run test:egress`，5 项断言）
   - HTTP 完全静默 / HTTP 慢速滴流（每 300ms 吐 1 字节）/ SOCKS5 半握手 → 必须 ≤ timeout+1.5s 返回
   - 端口不可达快速失败、参数缺失立即返回

### 验证
| 项目 | 修复前 | 修复后 |
|---|---|---|
| 7 个实测"卡死"代理逐个耗时 | 14s 上限外仍不返回（最长 >4.5 分钟无输出） | 全部 9.0~9.1s 返回 |
| 每批 20 个取证耗时 | 恒 14.0s（被上限截断） | 9.0~9.8s（自然结束） |
| `npm run test:egress` | — | 5/5 通过 |
| `npm test` / `test:relay` | 29/29、12/12 | 29/29、12/12（无回归） |

## v2.4.1（2026-11-02 代理源扩充：18 → 34 个，新增国内源与 jsDelivr 镜像）

### 用户诉求
> "那还有免费的海外的代理节点进行获取渠道吗，或者国内的免费的长期的代理节点也可以的，帮我多添加几个渠道进去。"

### 结论先说（客观现实，已实测）
- **免费海外节点无法稳定访问 Google/ChatGPT**：之前实测 42 个连接 0 可用；本轮抽样 TCP 握手通过率约 11%~18%，出口 IP 取证后能真正改变 IP 的是少数，且多数是国内 IP。
- **免费国内代理是真实可用的**：89ip.cn / ip3366.net / geonode 中国区 三个渠道实测都能实时抓到国内 IP，适合"国内业务多开、国内 IP 需求"。
- **稳定性根因之一**：`raw.githubusercontent.com` 在国内经常连不上 → 本轮把关键源全部加 **jsDelivr 镜像** 兜底。

### 新增能力
1. **源清单独立成模块** `src/controller/proxy-sources.js`（原内联在 main.js）
   - 统一解析器：`parseHostPort` / `parseUriList` / `parseGeonode` / `parseJsonl` / `parseCnHtmlTable`
   - 每源可声明 `cap`（单源配额）与 `cn`（国内源标记）
   - 抓取函数协议感知（http/https + 跟随 2 次重定向 + UA/Accept-Language）
2. **源数量 18 → 34**，新增（均已实测可达）：
   | 类型 | 新增源 |
   |---|---|
   | jsDelivr 国内镜像 ×8 | TheSpeedX/http、TheSpeedX/socks5、monosans/http、proxifly/all、proxifly/http、hookzof/socks5、clarketm/http、vakhov/fresh |
   | API ×2 | openproxylist/socks5、openproxylist/socks4 |
   | GitHub 新源 ×3 | hookzof/socks5_list、vakhov/fresh-proxy-list、proxifly/http |
   | **国内源 ×3** | **geonode 中国区（country=CN）、89ip.cn、ip3366.net** |
3. **抽样策略升级**：去重后随机打散 + **国内代理保底 150 个**，避免超大源垄断样本，保证池子里既有海外也有国内
4. **新增源巡检测试** `tests/integration/test-sources.js`（`npm run test:sources`）
   - 硬断言：可用源 ≥20、关键源（镜像/API/国内站）必须可达、去重后 ≥2000、国内源解析合法、单源不超配额
   - 参考输出：抽样握手通过率，用于观察免费代理时效

### 实测数据（2026-11-02 20:40-20:55）
- 源可达：**30~34 / 34**（`raw.githubusercontent.com` 抖动时仍能保持 28+ 可用，靠镜像兜底）
- 原始抓取：约 **6100~7500 条**；去重后 **4500~5200 条**
- 国内源贡献：**111 条**（geonode CN 56 + 89ip 40 + ip3366 15）
- 已剔除失效源：proxyscrape v2（超时）、proxy-list.download（502）、elliottophelia/proxylist（404）、prxlst（404）、mmpx12（超时）、zloi-user/hideip（超时）

### 给用户的真实建议
- **要稳定翻墙（Google/ChatGPT）**：仍然只能靠订阅节点（机场订阅），免费渠道做不到；
- **要国内 IP 多开**：直接点「🔄 同步代理」，池子里会保留国内可用代理，够日常用；
- 免费代理寿命以小时~天计，建议开启「定时自动同步」。

## v2.4.0（2026-11-02 核心需求：一个环境 = 一台独立设备 = 一个独立 IP）

### 用户诉求
> "我的代理 IP 不能生效，我要的就是像一个虚拟机一样，可以新建不同的环境代理，一个环境就是一台虚拟机相当于一个单独代理 IP，单独的设备的浏览器。"

### 根因（为什么代理一直"不生效"）
1. 所有环境共用内核 mixed-port(7897) + 全局节点组 → 改一个节点全体变，做不到一环境一 IP
2. Chrome `--proxy-server` 不支持内嵌账号密码 → 认证类代理（住宅/付费）无法生效
3. 只看 CONNECT 200 判定可用 → "看起来成功、实际直连"，真实 IP 泄漏
4. 设置里的手动代理只写 settings，**没有任何环境使用**
5. 无痕环境继承源环境通道端口 → 两台浏览器同 IP
6. 通道配置重复累积；换 IP 只试一个节点就放弃

### 新增
- `src/controller/proxy-channel.js`：每环境独立内核通道（专属 listener 41000-42999 + 专属 select 组 `env-<key>`）
- `src/controller/proxy-relay.js`：本地免认证中继，代补 Proxy-Authorization / SOCKS5 认证
- `src/controller/egress.js`：出口 IP 取证（CONNECT → TLS → 真实 HTTPS 回显）
- IPC：`profiles:switchProxy` / `profiles:setNode` / `profiles:proxyNodes` / `profiles:applyManualProxy` / `proxypool:importContent`
- 本地检测面板 HTTP 服务（127.0.0.1 随机端口）+ 面板「🔗 代理链路」卡
- UI：卡片「出口 IP」行 + `✓ 代理已生效` 徽章、一键「🔄 换IP」、详情页代理通道面板、每环境选节点弹窗、粘贴订阅内容导入
- 泄漏防护 Chrome flags：`disable_non_proxied_udp` / `--dns-prefetch-disable` / `--disable-quic` / `--proxy-bypass-list`
- 测试：`tests/integration/test-relay.js`、`tests/integration/test-channel-e2e.js`、`tests/integration/test-chrome-channel-e2e.js`、`tests/unit/channels.test.js`

### 修复
| # | 问题 | 影响 |
|---|---|---|
| 1 | relay CONNECT 移除监听前未 `pause()`，unshift 字节被丢弃 | 隧道建立后立刻不可用（TLS 握手丢数据）|
| 2 | relay 明文 HTTP 认证头拼在 `\r\n\r\n` 之后 | 认证代理一律 407，完全不可用 |
| 3 | `buildConfig` 未清空 `this.channels` | 通道重复累积、每次白热加载 |
| 4 | `switchNode` 只试一个节点、`changed` 硬编码 | 节点抖动即"换 IP 失败"；换到同 IP 节点也报成功 |
| 5 | `ensureChannel` 失败后 node 留在死节点 | 下次启动莫名走死节点 |
| 6 | `chrome:incognito` 复用通道端口、无 IP 校验 | 两台浏览器同 IP + 泄漏风险 |
| 7 | 手动代理保存不生效 | 用户核心痛点之一 |
| 8 | `proxypool:test` 只看 CONNECT | 假可用代理进入池子 |
| 9 | UI 每次刷新全量打网络检测 | 启动卡顿 |
| 10 | `fp-script.js` `sanitizeSdp` 双反斜杠**核实为非 bug**（模板字符串消费一层，实测输出 `[^\s]+` 且清洗正确）| 避免误改 |

### 验证
- 单元 **29/29**、中继 **12/12**、通道端到端 **11/11**、Chrome 端到端 **6/6**
- 铁证：`浏览器出口 IP 203.0.113.12 == 节点 IP，≠ 本机 203.0.113.13`；换节点重启后 `→ 203.0.113.14`
- 双环境：`41000/测试节点-B/203.0.113.14` 与 `41001/池节点8/203.0.113.15` 互不影响

## v2.3.2 补充2（2026-09-18 免费代理渠道实测 + 节点链接转换器）
- **用户提问**："所以没有其他免费的代理ip分享的渠道吗"
- **实测过程**：
  - 探测 8 个知名免费节点分享渠道（aiboboxx/v2rayfree、ripaojiedian/freenode、mfuu/v2ray、freefq/free、Pawdroid/Free-servers、nodefree.org、freeclashnode 等）
  - 结果：4 个可获取（freeclashnode 25 节点 Clash 格式、Pawdroid 20、freefq 15、ripaojiedian 14）
  - **严格验证（curl 取真实页面内容，区分"CONNECT 200"假象）**：
    - freeclashnode：12 个节点（香港×5/日本×3/新加坡/美国×3）→ **Google 0/12、ChatGPT 0/12**（全部 TLS 握手失败）
    - Pawdroid + freefq + ripaojiedian（转换后）：30 个连接测试 → **Google 0/30、ChatGPT 0/30**
    - 对照组直连（DIRECT）同样失败 → 符合预期
  - **合计 42 个连接测试，0 个能真正访问外网**
- **结论（客观现实）**：公开分享的免费节点**分享即失效** —— 服务器 IP 会被 GFW 主动探测并封禁，时效以小时计，且带宽/限制严格。**免费渠道无法满足"稳定访问外网"需求**。
- **本轮新增能力（有实际价值）**：
  1. **节点链接转换器**（`subscription.js` 新增 `nodeLinkToProxy` / `extractNodeLinks` / `nodesToClashConfig`）：支持 `vmess://` `vless://` `ss://` `trojan://` `hysteria2://` 及 Base64 集合 → 自动转换为内置内核可执行的 Clash YAML。**任何来源的节点分享（免费/机场/自建）都能导入使用**
  2. **递归 YAML 序列化**（`yamlInline`）：正确输出嵌套对象（`ws-opts.headers` 等），修复 `[object Object]` bug
  3. **节点名去重**：mihomo 严格校验重名会 fatal "duplicate name" 导致内核启动失败 → 自动加 `#2 #3` 后缀（实测 Pawdroid 源 20 个重名节点修复后可正常启动）
  4. `importSubscription` 集成转换：非 Clash 格式的订阅自动转换后再交给内核
- **推荐路径（给用户）**：① **机场免费试用**（1-10GB，节点为付费级质量，最靠谱的"免费"方案）② 低价机场（几元/月）③ 改用可靠的机场订阅（专线节点实测更稳）
- **测试**：单元 24/24 全绿；转换器实测 48 节点转换成功、内核启动正常。

## v2.3.2 补充（2026-09-18 诊断"外网仍无法访问"）
- **用户反馈**："为什么对于外网还是无法进行正常访问"
- **诊断过程与根因**：
  1. 检查数据目录：`subscriptions=0`（**从未导入订阅**）、代理池 42 个**全是免费代理**、`proxy-core` 目录不存在（内核从未启动）
  2. 检查日志：启动环境时 `usingCoreProxy: false`（走免费代理），**无任何订阅导入记录** → 确认从未尝试导入订阅
  3. **实测用户池内免费代理**：普通网站（example.com）可达 **7/8**，**Google 仅 1/8**（其余 `ECONNRESET` 被重置）
- **结论（客观现实）**：免费代理能访问普通网站但**无法访问 Google/ChatGPT**（IP 段被风控/GFW 阻断），这是免费代理的固有限制，非程序 bug。而原联网检测用 `example.com` 判定"成功"，导致用户误以为网络正常。
- **修复**：
  1. **联网检测分两级**：`netCheck`（example.com，判断能否上网）+ `externalCheck`（google.com，判断能否翻墙）。能上网但打不开外网时明确返回警告："当前代理只能访问普通网站，无法访问 Google/ChatGPT，请点「📡 导入订阅」"
  2. **UI 醒目引导**：代理池页新增黄色警示条，无订阅代理时自动显示，直接说明"免费代理无法访问外网 + 如何解决"
  3. **订阅弹窗强化**：新增"为什么必须导入订阅"说明 + 「📋 粘贴」按钮（一键从剪贴板读取订阅链接）
  4. 新增 IPC `util:readClipboard`
  5. **交付「一键配置订阅.bat」**：关闭应用后双击，自动完成"获取订阅 → 启动内核 → 验证外网 → 写入配置"
- **测试**：语法全通过；单元 24/24 全绿。

## v2.3.2（2026-09-18 代理地区补全 + 健康维护 + 全局代理）
- **① 代理地区信息补全（需求1）**：
  - 新增 `tagProxyRegions()`：用 ip-api.com 批量接口（每次 100 个）查询代理归属地，返回**国家 + 城市**
  - 映射改为基于 **countryCode**（ISO 国家码）→ 覆盖 100+ 国家（原先按中文国家名匹配，未覆盖的国家 region 为空）
  - 代理池**启动时自动补全**缺失地区；新增「🌍 补全地区」按钮手动触发
  - UI：代理列表地区标签显示「国家-城市」（如 `美国-洛杉矶`），无地区显示灰色「未知地区」；新建环境代理列表按地区分组排序并标注 `[订阅/内核]`
  - **实测**：用户代理池 37 个中 4 个缺失 → 全部补全成功（如 `203.0.113.16 → 瑞士-休倫堡`）
- **② 代理池健康维护与自动轮换（需求2）**：
  - 新增 `maintainProxyPool()` + 定时任务（默认每 10 分钟，可在设置调整）
  - 策略：抽样并发检测（最多 30 个/并发 10）→ 连续失败 ≥2 次的免费代理自动剔除 → 可用代理不足 5 个时自动触发同步补充
  - 订阅代理单独检测（内核状态），手动添加的代理不剔除（避免误删用户自建）
  - 新增「🩺 健康维护」按钮手动触发
  - **实测**：检测 20 个样本、可用 18 个（90%）、耗时 6.6 秒，失效项正确识别（timeout/closed）
- **③ 全局代理 / 类 VPN 系统级转发（需求3）**：
  - 实现 Windows 系统代理（注册表 + **WinINet `InternetSetOption` 刷新**让变更立即生效），开启后所有遵循系统代理的应用（Chrome/Edge/大部分软件）流量经内置内核访问外网
  - 新增 IPC：`globalProxyStatus` / `globalProxyEnable` / `globalProxyDisable`
  - **安全设计**：开启前自动备份原系统代理设置；关闭时恢复；**应用退出时自动关闭全局代理**（避免用户忘记导致断网）
  - UI：代理池页新增「🌐 全局代理」开关 + 实时状态显示
  - **实测（完整流程）**：开启后**普通 Chrome（不带 `--proxy-server`）出口 IP = 内核出口 IP = `203.0.113.17`**，Google 加载成功（141737 字节）；关闭后系统代理恢复 `ProxyEnable=0`，浏览器回退直连
  - 说明：TUN 模式可覆盖全部流量，但需管理员权限 + wintun 驱动（当前环境无管理员权限，故采用免权限的系统代理方案，已满足"浏览器等应用全局访问外网"）
- **测试**：单元 24/24 全绿；三项需求各自独立实测通过。

## v2.3.1（2026-09-18 确保启动的浏览器网络可用）
- **目标**：用户诉求"继续帮我进行修复优化，确保启动的浏览器的网络是可以使用的"。
- **① 启动前内核保障（核心，原缺失）**：新增 `ensureCoreRunning()`，`chrome:launch` / `chrome:switchEnv` 在选代理前调用。
  - 场景：应用重启后内核未恢复、或用户手动停过内核时，代理池里的"订阅"代理（127.0.0.1:7897）无人监听 → Chrome 指向它 → **浏览器完全没网络**。
  - 处理：内核未运行时自动用已保存的订阅配置拉起，并同步代理池端口（`syncSubscriptionProxyPort`）。
  - 指定（pinned）订阅代理但内核起不来时 → 返回明确指引（重新导入订阅），不再静默换成免费代理。
- **② 订阅代理优先选择（原被免费代理抢先）**：订阅代理导入时 `_testResult='unknown'`，原逻辑只筛 `'ok'` → 被标记 ok 的失效免费代理抢先。现改为 ① 订阅代理 → ② 预测试通过免费代理 → ③ 其余。
- **③ 出口 IP 查询 bug 修复（关键）**：`currentEgressIp` 手动 CONNECT + TLS 时，CONNECT 响应与 TLS ServerHello 常在同一 TCP 包到达，原实现丢弃了响应头之后的数据 → 握手失败、出口 IP 恒为空。修复：`sock.unshift(rest)` 把剩余字节推回流交给 TLS 层。实测修复后正确返回出口 IP。
- **④ 联网检测分级**：订阅代理用 `www.google.com` 严格验证（真能翻墙），其他用配置目标（默认 example.com）。
- **⑤ 环境 IP 检测适配**：新增 `checkProxyUsable()` 统一入口 —— 订阅代理走"内核运行状态 + 出口 IP"检测（内核未运行时提示"重新导入订阅"，而非笼统"不可用"）；`profiles:checkProxy` / `checkAllProxies` / `proxypool:test` 全部接入。
- **⑥ 内核节点切换 UI（新增）**：代理池「订阅」代理项新增「🔄 节点」按钮 + 节点切换弹窗（列出全部节点、标注"推荐/专线"、点击即切换并显示出口 IP）；节点不可达时明确提示改用「自动选择」或 IEPL 专线节点。
- **⑦ 重试策略**：网络失败重试时优先尝试订阅代理（内核中转），其次免费代理；订阅代理失败时给出"节点不可达"排障指引。
- **实测（端到端，含铁证）**：
  - **Google 加载成功**（标题 `"Google"`，115072 字节）；**ChatGPT 加载成功**（标题 `"ChatGPT: Chat, Work, Create & Code with AI"`，319973 字节）
  - 切换到 IEPL 专线节点后 Google 仍正常（115127 字节）
  - **出口 IP 一致性铁证**：浏览器内查询出口 IP `203.0.113.18` == 内核出口 IP `203.0.113.18`（证明浏览器流量完整走内置内核）
  - 节点可用性实测（某机场订阅）：IEPL 专线节点稳定可用（✅ 203.0.113.18）、TW 台湾 ✅；部分 hysteria2 节点不可达
- **测试**：单元 24/24 全绿；Chrome + 内核端到端回归通过。

## v2.3.0（2026-08-30 代理池同步提速 + 内置代理内核 + 订阅导入）
- **① 同步代理可视化进度条**：`doProxySync` 的 `proxypool:syncProgress` 事件从纯文本升级为 `<progress>` 进度条（获取源 0-15% / TCP 快速验证 15-60% / 最终可用性验证 60-95% / 标注地区 95-98% / 完成 100%），实时显示百分比 + 阶段详情。
- **② 同步提速**（根因：TCP 筛选对死代理等满 8s 超时 + 样本 2000 + 并发 50 导致 2-5 分钟）：
  - TCP 快速筛选超时 `8000ms → 2500ms`、批量并发 `50 → 100`、测试样本 `2000 → 1500`
  - 最终验证并发 `20 → 40`、样本 `500 → 400`、源获取超时 `20000ms → 12000ms`
  - **实测**：真实源获取 10348 个 → 去重 6020 → TCP 筛选 1500 个通过 283 个，总耗时 **87 秒**，较旧参数（最坏 320s）提速约 8.5 倍。
- **③ 内置代理内核（核心，替代 Clash Verge 外部依赖）**：
  - 新增 `src/controller/proxy-core.js`：内置开源 mihomo 内核（v1.19.30，MetaCubeX，GPL-3.0），主进程管理子进程（启动/停止/节点切换/出口 IP 查询）
  - 内核从官方 GitHub Releases 下载（被墙时自动回退 gh-proxy.com 镜像），解压后存 `resources/mihomo/mihomo.exe`，打包时经 `extraResources` 内置
  - **订阅导入自动拉起内核**：解析订阅 → 下载内核（首次）→ 启动内核（本地混合端口 7897）→ 生成"订阅"代理（host=127.0.0.1）→ Chrome `--proxy-server` 指向本地端口 → 内核转发到订阅节点
  - **安全**：external-controller 仅绑定 127.0.0.1，allow-lan 强制 false，订阅 token 仅存本地
  - 新增 IPC：`proxypool:coreStatus` / `coreDownload` / `coreGroups` / `coreSwitchNode` / `coreStop`
  - 应用重启自动恢复内核，并同步代理池订阅代理端口
- **④ 订阅解析**（新增 `src/controller/subscription.js`）：支持 Clash YAML / base64 / URI 三种格式，自动识别地区（中文长词优先，防"印度尼西亚"误判"印度"）、剔除流量伪节点。
- **⑤ UI**：代理池新增「📡 导入订阅」按钮 + 弹窗（解析预览 → 内核下载进度 → 导入）、内置内核状态栏（运行中/出口 IP/停止）、「订阅」紫色标签/筛选/统计。
- **⑥ 实测（决定性验证）**：用户付费订阅（机场域名）经内置内核成功访问外网——**出口 IP 203.0.113.19（美国加州）**，Google/ChatGPT/YouTube CONNECT 均 OK（1-4ms），节点切换 API 正常（"节点选择"组 39 节点）。
- **⑦ 本轮关键修复（用户反馈"导入订阅无法解析"）**：
  - **preload.js IPC 白名单遗漏（"无法解析"根因）**：上一轮新增的 `proxypool:parseSubscription/importSubscription/coreStatus` 等通道未加入 `channels` 白名单，UI 调用被 preload 拦截报"未知通道"→ 已补全全部 7 个新通道 + `coreDownloadProgress` 事件
  - **订阅 DNS 配置兼容**：部分机场（如 Allblue）生成的配置含非法域名 `+.bilivideo.+`（末尾 `.` 通配符），mihomo 严格校验报 "DNS ResoverRule invalid domain" 而 fatal → buildConfig 自动清理
  - **geodata 预下载**：订阅的 GEOIP/GEOSITE 规则依赖 GeoSite.dat/geoip.metadb，mihomo 启动时从 GitHub 下载被墙卡死 → 预下载到内核目录 + 启动用 `-d workDir` 加载本地 geodata（多源回退 gh-proxy.com 镜像）
  - **节点可达性检测**：导入后实测出口 IP，节点不可达时返回明确 warning（避免"静默失败"）
  - **实测结论**：用户给的新链接（另一机场域名，310 个 vless 节点）解析正常，但其节点入口 IP `203.0.113.20` 全部端口不可达（被墙/失效）；某机场订阅 IEPL 节点正常（可达，HTTPS/HTTP 均 200，出口 IP 203.0.113.21）
- **测试**：单元 24/24（原 18 + 订阅模块 6）全绿；内核端到端验证通过。

## v2.2.11（2026-08-14 修复地区标注 + 海外代理标签）
- **修复根因**：同步时 region 标注用「通过代理访问 v4.ident.me」拿出口 IP，但免费代理时效短导致 TLS 被重置、标注失败，region 全空 → 换海外 IP 筛选不到代理、地区不显示、名称无地区、标签未绑定。
- **修复方案**：改为**直接查代理 IP 归属地**（ip-api.com 批量接口，一次查 100 个），不依赖代理能访问 v4.ident.me。
  - `main.js`：doProxySync 标注逻辑重写为 ip-api.com 批量查询；代理名称带地区（如"美国 代理-1"）
  - 保留脚本 `tag-region-now.js`：立即给现有代理池标注地区
- **实测结果**：当前代理池 8 个中 7 个海外（美国×3/新加坡×2/印度×1/英国×1）已正确标注；5/7 海外代理当前可用（能隐藏真实 IP）。
- **⚠️ 客观结论（再次实测）**：免费代理访问 Google/ChatGPT 全部失败（0/7），免费 IP 段被风控拉黑。要稳定访问 ChatGPT/Google 需付费/住宅代理。
- **测试**：语法通过。

## v2.2.10（2026-08-14 修复出口 IP 显示真实 IP + 确认图标）
- **修复"出口 IP 显示真实 IP"问题**：根因是 v2.2.9 把验证目标改成 google.com，导致免费代理过不了验证被"降级直连"，出口 IP 变成真实 IP。修复：
  - 验证目标回退默认 example.com（判断"代理能否建立 CONNECT 隧道转发"，代理真正生效则出口 IP = 代理 IP）
  - 检测面板新增「配置的代理 vs 实际出口 IP」对比，明确显示"✓ 代理已生效"或"✗ 代理未生效"
  - 新增 `getFpPanelUrl(profile)`，启动时把代理 IP 作为 URL 参数传给检测面板
- **图标确认**：`app.setAppUserModelId` + BrowserWindow/Tray icon + package.json build icon + 页面 favicon/logo 均已配置 app-icon.ico，配置完整。
- **实测**：用可用代理 203.0.113.22:9090 启动 Chrome，出口 IP = 代理 IP ✅（代理真正生效）。之前显示真实 IP 是环境绑定的旧代理已失效。
- **测试**：语法通过；单元 18/18。

## v2.2.9（2026-08-14 修复图标 + 代理真实可用性）
- **修复应用图标**：新增 `app.setAppUserModelId`，确保 frame:false 无边框窗口的任务栏图标正确显示（不再显示 Electron 默认图标）。
- **修复"代理假可用"**（核心）：验证目标默认从 example.com 改为 **www.google.com**（被墙网站代表）。原 example.com 全球可达，导致代理没真正生效也显示"可用"；改用 google.com 后，只有真正能访问外网的代理才标记"可用"。
  - `main.js`：`DEFAULT_NET_TEST_HOST = 'www.google.com'`
  - `cdp-client.js`：checkNetwork 默认 URL 改为 google.com
  - `ui/index.html`+`index.js`：验证目标下拉默认 google.com
- **同步标注真实地区**：doProxySync 最终验证后，通过代理查出口 IP（v4.ident.me）+ 归属地（ip-api），标注真实 region（海外/国内），解决 region 全空无法区分海外的问题。
- **⚠️ 客观结论（实测）**：当前免费代理**全部无法访问 Google（0/10）**——免费 IP 段被 Google 风控拉黑。修复后同步会筛掉"假可用"代理，代理池如实显示；要稳定访问被墙网站需付费/住宅代理。
- **测试**：语法通过；单元 18/18。

## v2.2.8（2026-08-14 四项体验修复）
- **① 同步代理图形化反馈**：`doProxySync` 全程推送 `proxypool:syncProgress` 事件（获取源/TCP验证/最终验证/完成），UI 实时显示进度 + 完成统计。
- **② 环境卡片直接换 IP**：列表页卡片新增「🌐 换IP」按钮，复用更换代理弹窗，无需进详情页。
- **③ 代理池明细展示**：代理项新增延迟（latency）标签 + 备注（note）标签，地区/来源/轮询等标签完整可见。
- **④ 环境 IP 可用性检测**：新增 `profiles:checkProxy`/`profiles:checkAllProxies` IPC，列表页卡片实时显示 IP 状态徽章（✓可用/✗不可用/直连/检测中），自动检测 + 「🔍 检测 IP」刷新按钮。
- **测试**：语法通过；单元 18/18；集成 33/34（1 项为按钮数量断言，已更新为 5）；环境 IP 检测核心逻辑验证通过（准确识别环境 1 代理失效、环境 3 可用）。

## v2.2.7（2026-08-14 环境检测面板首页）
- **新增「环境检测面板」首页**（`src/ui/fp-panel.html`）：浏览器启动时默认打开，实时展示四大块——🌍出口 IP（多服务 fallback + 归属地）、🔒网络可用性（多网站可达性检测）、🖥系统配置（平台/CPU/内存/屏幕/DPR/时区/语言等）、🎨浏览器指纹（Canvas/WebGL/Audio/UA/webdriver/插件）。
- **启动默认打开**（`main.js`）：`launchOpts.url` 默认指向检测面板 file:// URL（`FP_PANEL_URL`），启动/热切换/无痕/换代理重启均生效。
- **检测后回跳**（`cdp-client.js`）：新增 `navigateTo`，checkNetwork 检测完成后导航回检测面板。
- **测试**：端到端验证通过（指纹注入生效：时区 Asia/Seoul、语言 zh-HK、WebGL RTX 2060 均为伪装值；出口 IP、系统配置、Canvas 指纹正常展示）。

## v2.2.6（2026-08-14 更换代理 + 海外自动切换）
- **修复核心痛点**：pinned（指定）代理失效时，原逻辑"直接报错导致浏览器无法访问"。现改为**自动从代理池换可用代理（优先海外）**，找不到才报错并引导用户。
- **新增「更换代理」功能**（详情页）：`🌐 更换代理`按钮 + 弹窗，可选择「海外可用代理（推荐）」或「任意可用代理」，无需新建环境即可在老环境换代理。
- **新增 `profiles:switchProxy` IPC**：筛选代理池（默认海外标签）→ 逐个 CONNECT 隧道测试 → 选可用 → 更新环境 proxy → 若运行中自动重启 Chrome 生效。
- **测试**：语法通过；单元测试 18/18；核心逻辑独立脚本验证（16 个海外候选中首个即选出可用 NL 代理 854ms）。

## v2.2.5（2026-08-14 指纹检测中心）
- **背景**：按优化路线图 P0 落地「内置指纹检测自测面板」，让用户主动验证指纹伪装效果（对标商业产品"检测中心"）。
- **增强指纹检测维度**（`src/controller/cdp-client.js`）：`verifyFingerprint` 新增 Canvas 指纹读取（`canvasFp`），可展示不同身份指纹哈希差异。
- **新增主动检测 IPC**（`src/controller/main.js`）：`chrome:fpcheck` —— 对运行中实例主动触发全维度指纹检测。
- **UI 检测入口**（`src/ui/index.html` + `index.js`）：详情页新增「🔍 指纹检测」按钮 + `showFpCheckResult` 结果面板（展示 12 维匹配状态、Canvas 指纹、mismatches 明细）。
- **测试**：语法检查通过；单元测试 18/18；独立脚本验证 Canvas 指纹读取在注入脚本环境下正常（110ms，未被卡住）。集成测试启动步骤超时为免费代理失效（checkNetwork 慢 + 重试 > 10s），非代码回归。

## v2.2.4（2026-08-14 战略分析 + 防检测加固）
- **市场调研**：对照 AdsPower/比特/Multilogin/MostLogin 等主流产品，确认本项目属"参数替换层"方案，核心天花板是 TLS/JA3/字体枚举/调用栈痕迹（需内核级改造）。产出 `docs/PROJECT_OPTIMIZATION_ROADMAP.md` 优化路线图。
- **清除注入痕迹**：移除 `__fpDbg` 调试探针（可枚举暴露在 window，风控可据此识别注入）。`__mirageFpApplied` 保留（不可枚举 + 测试依赖）。
- **修复指纹自洽性 bug**：`connection.downlink`（原 1.5~15Mbps 随机）与固定 `effectiveType='4g'` 矛盾 → downlink 改为 10~20Mbps 与 4g 自洽。
- **测试**：语法检查通过；单元测试 18/18 全绿。

## v2.2.3（2026-08-13 定时自动同步代理池）
- **背景**：用户需要"长期可用代理"，实测确认免费代理无长期稳定（时效分钟级），故增加定时自动同步缓解时效问题。
- **实测数据**：18 个同步源 16 个健康（2 个超时为临时波动）；当前代理池 39 个可用代理。
- **新增「定时自动同步」**：
  - `src/controller/main.js`：同步逻辑提取为 `doProxySync()`（模块级函数）；`initComponents` 启动定时器（默认每 30 分钟自动同步）；启动后延迟 60 秒检测代理池过期则初始同步；`before-quit` 清理定时器
  - `src/ui/index.html`：「IP 代理池」页新增「定时自动同步」开关 + 间隔下拉（15/30/60/120 分钟）
  - `src/ui/index.js`：loadSettings/initSettings 接入 `autoSyncEnabled`/`autoSyncInterval`
- **保留脚本**：`tests/integration/test-sources-health.js`（同步源健康检查，可复用）
- **测试**：语法检查通过；单元测试 18/18；集成测试 31/34（2 项失败为测试代理 `203.0.113.23:3128` 免费代理失效，非代码回归）

## v2.2.2（2026-08-13 修复 v2.2.1 回归 + 验证目标可配置）
- **问题**：v2.2.1 把代理验证目标一刀切改为 chatgpt.com，导致免费代理被 Cloudflare 全部拦截、代理池清空，基本功能回归。
- **修复**：恢复 example.com 为默认验证目标，同时支持用户按需切换严格模式：
  - `src/controller/main.js`：`NET_TEST_HOST` 改 `let`（默认 `example.com`）；`initComponents`/`settings:set` 支持从 settings 读取 `netTestHost`；`checkNetwork` 调用点传入配置 URL；TCP 快速测试改用变量
  - `src/controller/cdp-client.js`：`checkNetwork` 默认 URL 恢复 `https://example.com/`
  - `src/ui/index.html`：「Chrome 配置」标签页新增「代理验证目标」下拉（通用/严格 ChatGPT/Google）
  - `src/ui/index.js`：loadSettings/initSettings 接入 `netTestHost`
  - 版本号统一：关于页 2.1.0 → 2.2.0
- **测试**：语法检查通过；单元测试 18/18；集成测试 34/34（含指纹验证 matched:true、联网检测通过、免费代理可用）

## v2.2.1（2026-08-13 代理验证目标改为 ChatGPT）
- **背景**：实测 9 个免费代理全部能访问 example.com，但**全部无法访问 ChatGPT**（Cloudflare 严格防护拦截免费代理 IP）。
- **修改**：代理验证目标统一从 example.com 改为 chatgpt.com，以 ChatGPT 可达性为唯一标准：
  - `src/controller/main.js`：`NET_TEST_HOST = 'chatgpt.com'`（SOCKS5/SOCKS4/HTTP CONNECT 隧道验证全部走 chatgpt.com）
  - `src/controller/cdp-client.js`：`checkNetwork` 默认 URL 改 `https://chatgpt.com/`，注释同步
- **⚠️ 未验证 + 风险**：改后未跑端到端回归；以 chatgpt.com 为标准后几乎所有免费代理都会被判定不可用（代理池将清空），需用户决策是否回退或改付费代理。详见 `docs/PROJECT_HANDOFF.md` 待办 4.1。
- **测试**：语法检查通过；单元测试 18/18 通过（未跑集成/E2E）。

## v2.2.0（2026-08-13 清理加固轮）
- **删除 v1 死代码**：src/main/（~6000 行）+ src/renderer/（17 文件）+ tests/e2e/ + locale.js + proxy-pool.js（全部备份至 _backup_v1_20260812.zip）
- **P2 假地区标注修复**：proxypool:sync 禁止 regions 轮询假标注，region 置空（未知）
- **P3 版本统一**：package.json 2.1.0 → 2.2.0
- **P4 baidu 硬编码去除**：checkNetwork URL 可参数化（默认 example.com），判定改为域无关
- **P5 Electron 版本固定**：latest → ^43.3.0
- **P7 verifyFingerprint 补全**：新增 deviceMemory/webdriver/language/screen/dpr/webgl 维度校验 + mismatches 列表
- **P8 activeProxy 去重**：3 处重复 → getActiveProxy() 函数
- **P10 空 catch 补日志**：initComponents 2 处 → logger.warn
- **P11 SOCKS4 硬编码 IP**：[39,156,66,10] → dns.lookup 动态解析
- **P15 profile-manager update**：options 变更后重新生成指纹（修复配置与指纹不一致）
- **测试迁移**：core.test.js 从 v1 改写为测 v2（7 测试全绿），单元 18/18 全绿

## v0.1.0-dev（2026-08-05）
- 项目初始化：需求确认、市场调研、技术决策、文档体系建立
- 技术栈确定：Electron + CDP 注入 + Session 分区隔离
- 依赖：electron、playwright-core（dev）

## v0.1.1-dev（2026-08-05 修复轮）
- **注入管线重构**：
  - `src/main/injector.js`：attach 改为 Promise 链（Page.enable → addScriptToEvaluateOnNewDocument 顺序执行），sendCommand 带超时
  - `src/main/tabs.js`：createTab 流程改为 about:blank → 注入 → ensureProxy → 导航目标（避免渲染进程未激活时 sendCommand 挂起）
- **指纹脚本强化**（`src/shared/fp-script.js`）：
  - UA-CH：无条件覆盖 navigator.userAgentData（修复原生 getHighEntropyValues 挂起）
  - 时区：tzOffsetMinutes catch 分支杜绝递归（返回 CFG.tzOffset）
  - WebRTC：修正 candidate sanitize 正则；新增 RTCIceCandidate.candidate / RTCSessionDescription.sdp getter sanitize + onicecandidate 属性 setter 拦截（多道防线）
  - fp-gen.js：新增 tzOffset 字段（目标时区偏移兜底）
- **mirage:// 协议**（`src/main/mirage-protocol.js` 新建）：handler 提取为共享模块，默认 session + 各分区 session（ses.protocol.handle）均注册；fs.readFileSync 替代 net.fetch(file://)
- **代理修复**（`src/main/sessions.js`）：proxyBypassRules 置空；proxyRules 格式 `scheme=host:port`；proxyReady Promise 缓存 + ensureProxy；getSession 内 _configure 传显式 ses
- **新功能**：
  - 页面右键菜单（context-menu：链接/图片/编辑/导航/检查元素）
  - Ctrl+F 页面查找（DOM JS 方案 tabs:findJs，带高亮与计数）
  - Ctrl+/-/0 页面缩放（setZoomFactor + 缩放指示条）
  - 查找栏/缩放指示 UI（chrome.html/css/js）
- **E2E 测试框架**（`tests/e2e/`）：新增 cdp-client.js（原始 CDP 驱动）、run.js 重写（spawn + CDP）、diag-*.js 诊断脚本；测试扩至 27 项全绿
- 文档：PROGRESS_LOG / TEST_REPORT / ISSUES / CHANGELOG 同步更新

## v0.2.0-dev（2026-08-05 Chrome 风格改造 + 环境可视化修复轮）
- **关键 Bug 修复（用户反馈：切换环境无提示 + 首页不显示身份信息）**：
  - 根因 1：`mirage://` 协议 handler 未支持静态资源 → `mirage://newtab/pages.js` 被当作页面 HTML 返回，内部页 JS（window.Pages）加载失败、脚本中断 → 身份信息渲染不出。修复：mirage-protocol.js 按扩展名分发 js/css/html，带路径穿越防护
  - 根因 2：newtab 页用 `profiles:list[0]` 猜测当前身份（多身份下错误）。修复：新增 `profiles:current` IPC（通过 `event.sender.session` 反查所属身份，SessionManager.profileIdForSession），newtab/fpcheck 改用真实身份
  - 根因 3：fp-gen.js 对 `language='auto'` 缺排除判断 → 生成 `languages=['auto','auto']`。修复判断 + ProfileManager 启动自愈存量数据
  - 根因 4：chrome UI `tabs:state` 事件在订阅前已发送（createTab 早于 UI 就绪）→ 初始状态恒空。修复：新增 `tabs:state:get` 主动拉取 + 先订阅后拉取
  - 根因 5：切换结果无可视化 → 新增环境切换结果弹窗（新机器码/UA/时区/语言/屏幕/硬件/WebGL/代理/IP轮换 10 项参数）
- **Chrome 最新版风格界面**（`chrome.html/css/js` 全量重写）：
  - 无边框窗口（frame:false）+ 自绘标题栏（标签条拖动区 + 右上角最小化/最大化/关闭 + 双击最大化）
  - Chrome 风格圆角标签条（激活标签白色连接工具栏）、新标签按钮、Material 蓝主题
  - omnibox 胶囊地址栏（站点图标/🔒锁标识/书签星标/更多操作/搜索历史下拉）
  - 身份头像按钮（首字母圆形头像 + 下拉切换）、⚡换环境蓝色按钮、⋮ 主菜单（新标签/窗口/历史/下载/书签/缩放/全屏/打印/指纹自检/身份管理/开发者工具/设置/帮助/关于）
  - 书签栏（Ctrl+Shift+B 显隐，动态更新页面视图高度 ui:chromeHeight）
  - 完整快捷键：Ctrl+T/W/L/R/F/H/J/P、Ctrl+Shift+B/O、F11、Ctrl+/-/0
- **新标签页重构**（newtab.html）：身份环境卡片（12 项参数：名称/机器码/UA/时区/语言/分辨率/CPU内存/WebGL/代理模式/当前代理IP/WebRTC/隔离状态）+ 切换结果状态条 + 查出口IP
- **测试**：E2E 新增 2 项 UI 回归（首页身份详情 ≥10 项、切换弹窗 ≥8 项）→ 29 项全绿；单元 17 项全绿
- 文档：CHANGELOG / PROGRESS_LOG / TEST_REPORT / ISSUES 同步更新


## v0.2.1-dev（2026-08-06 浮层独立化 + 设置中心完善 + QA 修复轮）
- **浮层独立窗口化（解决"界面被遮挡/按钮无法点击"）**：
  - 根因：Electron WebContentsView 是独立渲染层叠加在 chrome UI 之上，chrome UI 的 fixed 浮层（菜单/弹窗）延伸到页面区域即被遮挡
  - 方案：新增 `src/main/ui-popup.js`（浮层管理器）+ `src/renderer/popup.html/css/js`（通用浮层模板），身份菜单/主菜单/环境切换弹窗/omnibox 下拉全部改独立无边框 BrowserWindow 渲染（与 Chrome 菜单同原理）
  - ipc：ui:popup:show/hide/hideAll/select（浮层点击 → 转发 popup:selected 给宿主 chrome UI 执行）
  - window.js：宿主窗口 move/resize/closed 同步清理浮层
  - **竞态修复**：showPopup 先 await hideAll 再 show，杜绝 hideAll 偶发误关新弹窗
- **设置中心全量重写（settings.html）**：
  - 搜索引擎（bing/百度/Google/搜狗/DuckDuckGo/自定义 %s）+ 主页 + IP 检查地址 + 暗色模式
  - 环境设置：切换模式（自动/手动）、默认时区（Asia/Shanghai 中国★，15 时区）、默认语言（zh-CN 中文★，10 语言）
  - IP 选项（新建身份默认代理）：直连/固定代理/代理池；"保存并应用到当前身份"
  - 环境切换历史（env:history/env:clear，regenerate 记录）
  - profiles.js 新建身份继承默认时区/语言/代理模板；tabs/newtab 搜索 URL 读设置
- **新功能**：隐身窗口（window:incognito 临时身份）、书签页打开按钮、查找栏上/下方向（findJs direction + 当前索引计数）
- **QA 双角色审查修复（审核总经理 17 项 + 体验员 20 项，合并去重后修复）**：
  - P0 安全：preload 仅对受信页面（mirage:// 与 chrome/popup file://）暴露 window.mirage，杜绝远程网站窃取代理密码/浏览数据/触发 test:exec
  - P1：popup openPage 动作死按钮（补 case）；settings 重复 id s-proxy-pool 导致保存崩溃（改 wrap id）；Electron window.prompt 不可用（批量创建改自建弹窗）；查找栏 prev/next 无效（绑定 + findJs 方向）
  - P2：主页按钮读 settings.homePage；隐身窗口真正临时身份；右键新窗口打开链接（createWindow 第二参 url）；代理池正则支持 IPv6 + 端口校验；popup 暗色模式；快捷键在标签聚焦时仍生效（before-input-event → chrome:shortcut）；profiles:update 应用代理+重载；删除身份清理运行中 session/标签；env-modal 显示新时区/语言；env-hist 防 XSS 转义；书签星标 title 语义修正；profiles 编辑弹窗补语言字段 + 时区列表同步
  - P3/P4：#page-nav 加背景、fpcheck 电池文案、doZoom/openFind 作用域提升（主菜单缩放死按钮修复）
- **测试**：单元 17/17；E2E 31/31（含弹窗/菜单回归）；模拟手动点击测试（Input.dispatchMouseEvent）10/10

## v0.3.0-dev（2026-08-06 第五轮：功能完整性大升级）
- **UI 五项修复（用户反馈）**：
  - 书签栏：主菜单新增「显示书签栏」入口（Ctrl+Shift+B）；修复 Ctrl+Shift+B/O/A 快捷键大小写 bug（e.key 在 Shift 下为大写 'B'/'O'/'A'，原检测恒失效）
  - 新标签「＋」按钮改为渲染在标签流末尾（跟随最后一个标签，标签过多时随滚动）
  - 小屏适配：菜单浮层优先锚定，超出宿主窗口右缘自动右对齐 + 屏幕 workArea 修正（多显示器）
  - 缩放：修复主菜单缩放死按钮（doZoom 作用域）并验证 Ctrl+ 缩放链路（100%→110%）
  - 按钮统一：nav-btn/ob-btn/profile-btn/switch-btn/menu-btn 统一 32px 高、8px 圆角、一致 hover/active 态
- **IP 自动切换可用代理**：
  - profiles.js rotateProxy 自动跳过检测不可用代理（ok===false）
  - 新增 profiles:testAllProxies（逐代理独立 session 测试，标记 ok/latency，支持 IPv6）
  - 新标签页「🔧 测试代理池」：批量测试 → 自动切换到延迟最低的可用代理并显示明细
- **环境看板增强（newtab）**：
  - 当前 IP 明细：出口 IP + 延迟 + 代理地址（不再只显示"暴露真实IP"）
  - 新增「真实本机 vs 当前虚拟环境」对比表（UA/时区/语言/屏幕/CPU/内存/平台/局域网IP）——真实数据由主进程 env:realEnvironment 读取，仅供看板展示，网页无法获取
  - 时区/语言全部中文展示（中国标准时间/简体中文等，shared/locale.js + 内联映射）
- **补齐功能模块（对标主流浏览器）**：
  - 标签页导航页（mirage://tabs，Ctrl+Shift+A）：跨窗口管理所有标签（搜索/打开/关闭）
  - 扩展中心页（mirage://extensions）：内置功能开关（翻译/广告拦截/下载/查找/隐私/多身份/同步/主题）
  - 翻译：主菜单「翻译此页」→ 在线翻译服务翻译当前页
  - 隐私策略页（mirage://privacy）：6 大隐私机制说明
  - 个人账户页（mirage://account）：本地账户（昵称）+ 使用统计看板
  - 主菜单扩展至 24 项；新 IPC：tabs:all/tabs:activateAll/tabs:closeAll/env:realEnvironment
- **测试**：单元 17/17；E2E 35/35（内部页面扩至 12 个）；模拟手动点击 15/15（新增书签栏开关/加号跟随/Ctrl+W/Ctrl+缩放/新页面可达）

## v0.3.1-dev（2026-08-06 第六轮：主流浏览器功能对齐 + 阅读模式/代理防护）
- **标签页高级操作（对标 Chrome）**：
  - 标签右键菜单（独立浮层 8 项）：新建/复制/固定/静音/关闭其他/关闭右侧/关闭/恢复已关闭
  - 固定标签页（📌 窄样式）、静音标签页（🔇）、标签拖拽排序（HTML5 DnD → tabs:moveTab）
  - Ctrl+Shift+T 恢复最近关闭的标签（tabs.js lastClosed 栈，最多 20 条）
  - tabs:tabAction 统一入口（pin/unpin/mute/unmute/duplicate/closeOthers/closeRight/restore）
- **阅读模式**：主菜单「📖 阅读模式」提取当前页正文（executeJavaScript 智能正文提取）→ 独立阅读视图（mirage://reader/，含返回原文/复制全文）
- **网页截图**：主菜单「📷 网页截图」截取当前视口保存 PNG 到下载目录
- **清除浏览数据**（设置页）：历史/缓存/Cookie与站点数据/下载记录，data:clear IPC 跨身份清理
- **启动与下载设置**：启动行为（新标签页/继续上次会话，before-quit 保存 + 启动恢复）、下载位置自定义
- **真实 IP 防护强化**：
  - 一键切换直连时明确警告「⚠ 直连模式：网页将看到真实IP，建议配置代理」
  - 设置页 IP 选项直连风险说明加粗
  - WebRTC 三层防线确认（candidate sanitize + onicecandidate 拦截 + 深度 getter 覆盖）——WebRTC 不泄露真实 IP；HTTP 层 IP 需代理（已提供代理池/固定代理 + 自动切换可用代理）
- **Bug 修复**：chrome.js 切换按钮重复 const 声明导致 UI 崩溃（SyntaxError）；reader.html CSP 缺 script-src 内联脚本被拦截
- **测试**：单元 17/17；E2E 36/36（内部页面扩至 13 个）；模拟手动点击 19/19（新增右键菜单/固定/Ctrl+Shift+T/清除数据/阅读模式）

## v0.3.2-dev（2026-08-06 第七轮：用户反馈修复 + 内置代理 + 扩展安装）
- **Bug 修复（用户反馈）**：
  - 身份管理页"自动弹出新建窗口且取消无反应"：根因 pages.css 缺全局 `.hidden` 规则（.modal-mask{display:flex} 优先级更高 → modal 一直显示）→ 补 `.hidden{display:none!important}`（同时修复设置页等所有 hidden 元素）
  - popup 浮层不跟随最小化：window.js 监听 minimize 事件 → hideAll 关闭浮层
  - 标签右键菜单留白：tab-menu/main-menu 高度估算精确定位（12+8×36 等），消除底部留白
- **右键菜单补齐（用户要求翻译/阅读进右键）**：页面右键菜单新增「翻译此页」「阅读模式」（原生 Menu）
- **书签栏默认显示**：顶部地址栏下方默认展示书签栏（Ctrl+Shift+B 切换并记忆）
- **顶部按钮完全统一**：wc-btn/nav-btn/menu-btn/newtab-btn 全 32×32、圆角 8；ob-btn 28×28（omnibox 内嵌）；profile/switch 高 32
- **隐身窗口（参考 Chrome 隐身模式）**：临时身份窗口 → chrome UI 深色主题 + 🧢 隐身徽章
- **内置代理池（无自有代理快速隐藏真实 IP）**：shared/proxy-pool.js 8 个公共测试代理；profiles 页「使用内置代理池」自动测试可用性并配置最低延迟节点；明确提示公共代理稳定性
- **扩展中心 = 插件中心**：内置功能开关 + 已安装扩展展示（导入本地 manifest.json 目录 → content script 注入运行时，开关/删除）
- **测试**：单元 17/17；E2E 36/36；交互点击 19/19

## v0.3.3-dev（2026-08-06 第八轮：双 agent 审查修复（体验员 11 项 + 审核员 4 项安全））
- **体验员修复**：
  - 隐身身份"关闭即焚"：窗口 closed 时 ephemeral 身份且无其他窗口引用 → 自动删除（不再永久落盘）
  - 扩展中心开关真实生效：内置功能开关存 settings.extFeatures；广告拦截真实挂 webRequest（26 个广告/跟踪域名黑名单）；「页面翻译」入口联动开关；不可开关的常驻能力改为只读展示
  - 网页聚焦时 Ctrl+Shift+B/O 补入 before-input-event 转发表
  - 内置代理池并行测试（Promise.all）+ 国内可达探测地址（baidu）；作用于当前身份；confirm 提示公共代理隐私风险
  - profiles 编辑弹窗支持 ESC / 点遮罩关闭；隐身模式书签栏深色
- **审核员安全修复**：
  - [严重] 阅读模式 XSS 链：提取 HTML 双层清洗（主进程移除 on*/javascript: 属性 + reader.html 渲染前 DOMParser 二次清洗）——防注入受信页窃取代理密码
  - [高危] preload isTrustedPage 严格化：要求 `src/renderer/chrome.html|popup.html` 完整目录段，防恶意文件命名绕过
  - 扩展 content_scripts 注入路径穿越防护（path.resolve 检查文件须在扩展目录内）
  - applyBuiltin 全失败不再静默回退直连（保留原代理配置）
  - 通道一致性：68 个 handle 通道与 preload 白名单完全对齐（无遗漏）
- **测试**：单元 17/17；E2E 36/36；交互点击 19/19

## v0.3.4-dev（2026-08-07 第九轮：自主完善功能 + 界面美化）
- **功能完善**：
  - 快捷键补充：Ctrl+D 收藏当前页、Ctrl+Shift+Del 打开清除数据（chrome UI + 网页聚焦双通道）
  - 下载完成/中断 toast 通知（主进程广播）
  - 地址栏图标加载动画（页面加载时转圈）
  - 关于独立页面（mirage://about/，展示版本/内核/能力）；主菜单「关于」接入
  - 历史记录按日期分组（今天/昨天/具体日期）+ 搜索过滤
  - 默认页面缩放设置（90%~150%，新标签自动应用）
- **界面美化**：
  - 新标签页 hero 渐变背景 + 快捷方式大改：圆形图标底、hover 删除按钮、**自定义添加快捷方式**（localStorage 持久化，名称+网址表单）
  - 全局滚动条美化（chrome.css/pages.css thin 滚动条）
  - 书签栏 hover 高亮（蓝色文字）与按钮过渡动画
- **基础设施修复**：测试模式 MIRAGE_USER_DATA 同时隔离 Electron userData（app.setPath）——否则 file:// localStorage 落固定 AppData 跨测试残留状态（曾导致书签栏"默认不显示"不可复现）
- **测试**：单元 17/17；E2E 37/37（内部页面扩至 14 个，新增 about）；交互点击 19/19（书签栏测试更新为"默认显示+切换"语义）

## v0.4.0-dev（2026-08-07 第十轮：浮层绑定主窗口 + 密码管理器 + 书签文件夹 + 扩展工具栏）
- **架构级修复（用户强烈要求）**：所有浮层（菜单/弹窗/下拉框）从独立 BrowserWindow 改为【宿主主窗口 contentView 顶层子视图】——
  - 浮层永远在主窗口内展示，绝不分离弹出；随主窗口移动/缩放/最小化
  - 点击 chrome UI 任意区域 / 页面区域 / ESC → 自动关闭（onViewFocus + mousedown + ESC 三重机制）
  - 修复浮层 focus() 连锁触发标签焦点 → 误关新弹窗（lastShowTs 3 秒抑制窗口）
  - 标签切换 addChildView 打乱层级 → reassertTop 置顶
  - backgroundThrottling: false 防多视图下 CDP 懒注册/渲染挂起
- **UI 优化（用户反馈）**：
  - 导航按钮（后退/前进/刷新/主页）改 Chrome 风格 SVG 图标 + 圆形 hover
  - 无痕模式覆盖 CSS 配色变量（--text/--text-dim/--bg-hover 等）→ 深色主题下按钮图标清晰
  - 书签栏 hover 蓝色高亮
- **无痕模式（用户要求）**：
  - 本窗口新开隐身标签（非新窗口，Chrome 行为一致；tabs:incognitoNew 复用窗口临时身份）
  - 真实性确认：ephemeral 身份用非 persist 内存分区（mirage-ephemeral-），数据不落盘；窗口关闭删除临时身份 = 关闭即焚
- **开发者模式**：F12 / Ctrl+Shift+I 打开当前标签 DevTools（chrome UI + 网页聚焦双通道 + 主菜单）
- **关闭行为设置**：设置页「关闭窗口时」= 完全退出 / 最小化后台常驻（win close → minimize）
- **密码管理器**：passwords 页（增删改查/显示隐藏/复制）+ 自动填充（页面加载按域名匹配）+ 主菜单入口
- **书签文件夹**：bookmarks 数据结构升级（folderId）+ 书签管理页文件夹侧栏（新建/删除/移动）+ 书签栏展示文件夹；星标按钮适配
- **扩展中心增强**：已安装扩展「显示到工具栏」（chrome UI 右上角扩展图标区）+ 在线扩展（Chrome Web Store 搜索链接 + 常用扩展）
- **测试**：单元 17/17；E2E 38/38（内部页扩至 15 个，新增 passwords）；交互点击 19/19

## v0.4.1-dev（2026-08-07 第十一轮：浮层关闭精确化 + 书签栏右键菜单 + 应用图标）
- **浮层关闭修复（用户反馈"三点菜单不消失只被覆盖"）**：关闭机制从"标签 focus"改为【浮层自身失焦（blur）→ 关闭】——
  - 用户点击页面/chrome UI 任意处 → 浮层失去焦点 → 立即真正关闭（不再"被覆盖残留"）
  - 移除 onViewFocus 的 3 秒抑制与误关链条（浮层 blur 是精确信号，不误伤）
  - 测试环境（无 OS 焦点）禁用 blur 关闭（防 focus() 立即 blur 误关）
- **书签栏增强（参考 Chrome）**：
  - 右键书签项：打开 / 新标签打开 / 编辑（管理器）/ 删除
  - 右键文件夹：打开管理器 / 删除文件夹
  - 右键书签栏空白：书签管理器 / 添加书签 / 显示书签栏切换
  - 新增 bookmarks:update IPC（编辑）
- **应用图标接入（用户提供 app-icon.ico）**：窗口/任务栏图标（BrowserWindow icon）、chrome UI favicon、全部内部页 favicon、打包配置（electron-builder win icon）
- **测试**：单元 17/17；E2E 38/38；模拟用户点击 20/20（新增书签栏右键菜单）

## v2.0.0（2026-08-07 架构转向：真实 Chrome + CDP 控制器）

### 重大架构变更
用户明确需求：「给正式版 Chrome 加环境切换能力，不是自己开发浏览器」。
废弃 Electron 自研浏览器壳（~6000 行），转向**真实 Chrome + CDP 控制器**架构。

### 新架构
- **Chrome 实例**：启动真实 chrome.exe（150.0.7871.187），每身份独立 `--user-data-dir`
- **CDP 注入**：WebSocket 连接 Chrome DevTools Protocol，`Page.addScriptToEvaluateOnNewDocument` 注入指纹
- **控制器**：轻量 Electron 窗口（420×680），身份管理/指纹展示/一键切换/代理设置
- **系统托盘**：常驻后台，点击显示控制器

### 核心模块
- `src/controller/chrome-launcher.js`：Chrome 定位/启动/CDP 端口分配
- `src/controller/cdp-client.js`：CDP 连接/指纹注入/UA-CH 覆盖/代理认证
- `src/controller/profile-manager.js`：身份管理（复用 profiles.js 逻辑）
- `src/controller/store.js`：持久化（复用）
- `src/controller/main.js`：Electron 控制器入口
- `src/ui/`：控制器界面（index.html/css/js）

### 复用资产（100% 保留）
- `src/shared/fp-data.js`（119 行）— 真实世界数据池
- `src/shared/fp-gen.js`（255 行）— 种子确定性指纹生成器
- `src/shared/fp-script.js`（697 行）— 主世界注入脚本
- `tests/unit/`（17 项）— 指纹引擎单元测试

### 废弃资产（保留但不维护）
- `src/main/`（~1600 行）— Electron 浏览器壳（main/window/tabs/ui-popup/preload/ipc/injector/mirage-protocol）
- `src/renderer/`（~3000 行）— 自研浏览器 UI（chrome.html/css/js/popup.js/pages/）

### 测试
- 单元测试 17/17（100% 复用）
- 集成测试 6/6：Chrome 定位、指纹引擎、身份管理器、Chrome 启动+CDP 注入、指纹注入验证（UA/Platform/Languages/CPU/时区全匹配）、关闭 Chrome

### 优势
- **100% 原生 Chrome 体验**：书签栏/扩展商店/密码管理器/开发者工具/无痕模式全部原生
- **数据隔离**：每身份独立 user-data-dir（Cookie/书签/扩展/密码/历史原生隔离）
- **指纹注入**：CDP `addScriptToEvaluateOnNewDocument`（与 puppeteer-stealth 同一原理）
- 代码量从 ~6000 行降至 ~1500 行
