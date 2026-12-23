# v2.6.0 — 指纹环境浏览器 · 免费不限环境 · 20 项体验、订阅代理与指纹注入专项修复

本版本围绕用户实测反馈的 20 个问题逐项完成「需求理解 → 根因定位 → 方案与可行性推理 → 修复 → 真实环境端到端验证」，重点根治了**订阅内核导入失败、指定订阅节点误判不可用、指纹脚本漏注入、环境浏览器缺少完整浏览器能力**等核心问题，并补齐卸载/升级数据保护、清理/清空代理池、换 IP 自选与机选、界面语言跟随、关闭询问、一键修复、客服反馈、三态主题、官方站点图标与仓库宣传物料。

## 下载附件

GitHub Release 附件统一使用英文名（GitHub 会清洗非 ASCII 附件名；同时应用内自动更新器固定识别 `Setup` 英文名附件）：

| 附件名 | 适用场景 | 大小 |
|---|---|---|
| `browser-env-fingerprint-Setup-2.6.0.exe` | **推荐**：NSIS 安装版（免 UAC 提权、可选安装目录、支持应用内更新覆盖升级） | 约 119.2 MB |
| `browser-env-fingerprint-Portable-2.6.0.exe` | 便携版，双击即用（免 UAC 提权，不写安装注册表） | 约 108.8 MB |

本仓库本地产物对应中文名：`指纹环境浏览器-安装包-2.6.0.exe`（`124,952,644` 字节）与 `指纹环境浏览器-便携版-2.6.0.exe`（`114,088,886` 字节）。

### SHA-256 校验值

```text
4f284ce9e283879ea444e07a4a1a1d832ea8b0fdb8c13417117aa856bb398c6b  browser-env-fingerprint-Setup-2.6.0.exe
31de394cf8a0d499a14b4c1a22dc6cd7f631d6aa82e210393eef1343b214a146  browser-env-fingerprint-Portable-2.6.0.exe
```

Windows 可用 PowerShell 核对：`Get-FileHash .\browser-env-fingerprint-Setup-2.6.0.exe -Algorithm SHA256`。

## 关于「安装包不安全警告」与 UAC 提权的客观说明（务必阅读）

1. **UAC 管理员提权提示已彻底消除**：安装包与便携版均配置为当前用户权限运行（`perMachine: false`、`allowElevation: false`、`packElevateHelper: false`、`requestedExecutionLevel: "asInvoker"`）。实测静默安装、覆盖升级、卸载全过程退出码均为 0，**不再弹出 Windows「用户账户控制 (UAC)」黄/蓝提权框**。
2. **SmartScreen「Windows 已保护你的电脑」蓝色信誉提示说明**：这是微软对**未购买商业 OV/EV 代码签名证书 + 缺少下载信誉积累**的所有软件（包括大量开源软件）执行的信誉策略，与安装器本身是否安全无关。本项目未采购付费商业代码签名证书，因此浏览器首次下载后双击仍可能看到 SmartScreen 蓝屏：
   - 点击 **「更多信息」→「仍要运行」** 即可继续（只需操作一次）；
   - 或先按上方 **SHA-256** 值核对文件未被篡改后再运行；
   - 通过**应用内「检查更新」**下载的更新包由应用直接拉起安装（不携带浏览器下载的 Mark-of-the-Web 网络来源标记），通常不会再触发该提示。

---

## 20 项需求逐项处理结果

| # | 需求摘要 | 根因定位 | 修复方案与实现 | 真实验证结果 |
|---|---|---|---|---|
| 1 | 安装包不安全警告影响信任度 | 混淆了 UAC 管理员提权与 SmartScreen 未签名信誉提示；旧 NSIS 配置存在提权 helper | `perMachine:false` + `allowElevation:false` + `packElevateHelper:false` + `asInvoker`；README 与 Release Notes 写明 SmartScreen 客观限制及应对 | 2.5.1→2.6.0 覆盖安装、卸载全程无 UAC，退出码 0；签名与哈希说明公开透明 |
| 2 | 安装后默认像全屏，板块不自适应 | 默认窗口尺寸过大/记忆最大化尺寸，小窗口下布局溢出 | 默认非最大化窗口（1360×860 级别，小于屏幕工作区）+ 响应式栅格与自适应面板 | 实测默认窗口非最大化（< 工作区 1920×1032）；缩放到 980×700 无横向溢出 |
| 3 | 设置里误点「内核代理」关掉内核且重装仍「启动内核失败」 | 提供可误触的停止入口；订阅落盘目录未先创建导致 `subscription.yaml` ENOENT；写入 YAML 缩进错位 | 移除「停止内核/关闭内核」按钮（仅保留状态与「重启内核」）；写盘前 `fs.mkdirSync(proxyCore.workDir, {recursive:true})`；修复 `proxy-groups` 块缩进统一为 2 空格 | 界面无关闭内核入口；全新隔离数据目录导入订阅 `coreStarted:true`，应用重启后免重导自动恢复内核运行 |
| 4 | 代理池需「清理失效 IP」，「重置」改「清空当前代理」 | 原「重置」会自动补回免费代理，与用户预期不符 | 新增 `#btn-pool-clean`（清理检测失败/标记失效/不可用 IP）；原「重置」改为 `#btn-pool-reset`「清空代理」并弹确认框，不再自动拉免费代理 | UI 实测清理失效生效；确认后池清空为 0 且不自动回填；需要免费代理时点「同步代理」 |
| 5 | 老版快捷方式残留；重装/应用内更新不能丢配置 | 旧品牌快捷方式未清理；旧卸载器升级时可能清配置 | NSIS `customInit` 安装前只读备份各历史品牌 JSON/YAML 到独立临时目录，`customInstall` 恢复备份、删除 `浏览器环境指纹插件*.lnk` 并重建指向新目录的快捷方式；`deleteAppDataOnUninstall:false` | 真实 2.5.1→2.6.0 覆盖升级：14 项真实 AppData 配置文件哈希 **0 差异**；预置失效旧快捷方式被删除；新快捷方式指向 2.6.0 安装目录；HKCU 卸载项正常维护 |
| 6 | 卸载时让用户选保留个人数据还是全部删除 | 默认卸载器无清晰中文单选说明，易误删 | `customUnWelcomePage` 自定义单选页（默认「仅卸载应用，保留个人数据」）；`customUnInstall` 所有 `RMDir` 严格包在 `$MirageDeleteData == "1"` 条件内，且只针对本应用专属目录；支持 `/KEEPUSERDATA`、`/DELETEUSERDATA` | 实测 `/S /KEEPUSERDATA` 与默认 `/S` 卸载：应用本体与快捷方式清除、HKCU 卸载项清除、真实 AppData 配置 0 差异；`/DELETEUSERDATA` 分支受条件守卫与单测保护（为保护本机真实数据未在宿主机执行删数据分支） |
| 7 | 订阅可用但指定订阅 IP 后总提示不可用、不换不能启动 | ①订阅文件未落盘 → `hasSubscription()` false → 回落免费/混合端口默认组取证；②`coreStartError` 作用域错误抛 ReferenceError；③将 core 本地 listener 误当直连明文节点 | 修复 `subscription.yaml` 落盘与 `coreStartError` 声明位置；core 通道按 `env-<key>` select 组绑定指定节点独立 listener 取证；禁止静默换节点与静默降级免费代理 | 用 45 节点真实订阅实测：指定 US 节点 `checkProxy` `ok:true, usable:true, nodeMatch:true`，出口 `23.237.50.27` ≠ 本机真实 IP；重启后免重导新建日本节点环境出口 `188.241.6.130` |
| 8 | 识别出 45 个节点没全部显示、没全部入池 | 导入流程未把内核解析出的全部节点逐条写入代理池/展示 | 以 `kernelNames`/`parsedNames` 最长清单去重，逐节点写入 45 条 `source:'subscription'` 且带 `node` 字段的记录，外加聚合/自动条目，并清理下线旧节点 | 实测导入返回 `nodeEntries:45, coreNodes:45`；`proxypool:get` 落盘去重后**恰好 45 个唯一节点**全部展示可检索 |
| 9 | 卡片「换 IP」不要自动换；详情页三个换代理入口去重；详情页加启动按钮 | 卡片直接调自动换 IP；详情页有「换 IP / 选节点 / 更换代理」多个重复入口；缺启动按钮 | 卡片「换 IP」与详情页统一弹窗 `#node-modal`：用户自选节点（含节点列表）或点击「随机更换可用 IP」；详情页合并为单一「换 IP / 选节点」并新增「启动环境」按钮 | UI 实测详情页按钮为 `▶ 启动环境` / `🔄 换IP / 选节点`（无重复项）；弹窗含自选列表与随机按钮；实测随机切换 US01→US04 出口 IP 真实改变并重启生效 |
| 10 | 常规页「默认语言」实为界面语言；新环境语言跟随且切换真实生效 | 只存设置未切换 DOM 文案；`uiLanguage` 为空时落到 `auto` 随机语言池（曾随机出 `zh-HK`） | 新增 `src/ui/i18n.js` 界面语言字典与动态切换；常规页选项明确为「界面语言」；`profile-manager` 新环境默认语言取界面语言（空值回退 `'zh-CN'`），`applyRegionFingerprint` 尊重已设语言 | 实测切换 English 后界面文案真实变英文，新环境语言 `en-US`；默认中文界面下新环境语言 `['zh-CN','zh']`（不再随机 `zh-HK`） |
| 11 | 首次点叉号弹窗选最小化还是彻底退出，可勾选不再询问；设置页可设定 | 默认直接退出或固定行为 | 新增 `#close-ask-modal`（最小化到托盘 / 彻底退出 + 「不再询问」勾选，不勾选每次询问）；常规页设置 `closeAction`（每次询问/最小化/退出） | UI 实测未记住时每次询问、勾选记住后持久化 `closeAction='minimize'` 且不再询问；设置页下拉可改 |
| 12 | 关于页加「卸载本应用」按钮，可勾选完整卸载并自动启动卸载程序 | 缺少应用内卸载入口 | 关于页新增卸载按钮与「同时删除个人数据」勾选；`app:uninstall` IPC 清理环境浏览器与内核进程后生成临时脚本等待本进程退出，再拉起卸载程序并传 `/DELETEUSERDATA` 或 `/KEEPUSERDATA` | UI 实测勾选确认弹窗正确、源码模式安全返回提示；卸载器参数解析经真实卸载验证 |
| 13 | 环境浏览器子页加「一键修复 bug」按钮，仅修默认配置且先告知确认 | 用户误触配置导致内核起不来时缺乏自救手段 | 「设置 → 环境浏览器」新增「一键修复 bug」：弹窗明确告知修复范围（默认运行配置、内核与订阅配置保留，不动个人环境与代理）并确认；`app:repairRuntime` 重置运行状态/默认配置并重启内核 | UI 实测弹确认与真实执行完成；修复后订阅 `subscription.yaml` 与 45 节点保留、内核恢复运行、个人环境未删 |
| 14 | 新增「联系客服反馈 bug」子页（QQ `2831392974`，处理 3-7 个工作日） | 缺少反馈渠道页 | 设置左侧导航新增「联系客服」页签，展示客服 QQ `2831392974`（支持复制）及「一般在 3 - 7 个工作日内响应并处理，请耐心等待」说明 | UI 实测页签与 QQ 号码、时长文案完整显示 |
| 15 | 右上角主题按钮图标随主题变化（亮太阳/暗月亮/跟随系统显示器） | 图标固定不变 | 主题按钮支持浅色（太阳 SVG）/ 深色（月亮 SVG）/ 跟随系统（显示器 SVG）三态，图标随当前模式即时切换 | UI 实测三种主题下按钮 SVG/图标状态正确切换 |
| 16 | 「未导入订阅正在用免费代理」提示可关闭，关闭后重启不再提示，仅版本更新/重装后再提示 | 提示条无关闭记忆或记忆永久有效 | 右上角加关闭按钮 `#btn-subscribe-hint-close`，记录关闭时的应用版本号 `dismissedHintVersion`：同版本重启不再显示，升级版本后重新提示 | 独立三进程重启实测 **3/3 PASS**：关闭 → 重启不再提示 → 改版本号升级后再提示 |
| 17 | GitHub 仓库名称与简介宣传卖点、对比竞品、更新界面预览截图 | 仓库简介仍是旧版描述；截图未体现新界面与新功能 | README 重写标题与卖点（免费 MIT · 不限环境数量 · 高自定义 · 不绑机场 · 完整浏览器能力），新增与常见商业指纹浏览器的公平对比表；更新 GitHub `description` 与 `topics`；重截 5 张新版截图（IP/机器码全脱敏）。仓库 slug 保持 `env-fingerprint` 不变以保护 `updater.js` 自动更新地址和既有链接 | 5 张截图（环境列表、详情、新建向导、45 节点代理池、带标签栏/收藏栏的环境浏览器检测页）人工逐张复核通过 |
| 18 | 「海外站点连通性」「快捷导航」图标用网站公开官方图标 | 仅猜 `/favicon.ico` 失败后用字母徽标；部分站点图标不在根路径，ChatGPT 图标在 `cdn.oaistatic.com` 被白名单漏掉 | `favicon-cache.js` 优先解析首页 `<link rel="icon...">` 官方声明图标（同源与官方 CDN 白名单，补 `oaistatic`），再 `/favicon.ico`/`apple-touch-icon`，最后 Google s2 / DuckDuckGo 官方图标聚合兜底；魔数校验拒绝 HTML 并缓存 90 天 | 经真实代理实测：Google/YouTube/ChatGPT/DeepSeek/X/Instagram/Facebook/Wikipedia/GitHub/Netflix 与快捷导航均拿到真实官方图片图标（非自定义文字），截图中全部可见 |
| 19 | 用给定订阅实测节点真实生效、环境用节点地区 IP 与指纹并访问海外网站 | 历史上因订阅未落盘/回落通道导致出口或指纹校验不通过 | 本版本一并修复上述订阅与指纹链路，并在真实订阅上做完整应用级与页面级验证 | **18/18 PASS**：出口 IP `23.237.50.27`（≠ 本机）、时区 `America/New_York`、指纹 UA 生效 `fingerprintVerified:true`、`__mirageFpApplied:true`；检测页实测 **海外站点 9/9 全通** |
| 20 | 环境浏览器像正常浏览器：顶部新建标签、无痕、改地址、收藏到收藏栏，且环境间独立 | 早期仅单 WebContentsView 简易工具栏；外部 CDP 注入在新建标签/about:blank/file:// 跨进程下漏注入；无痕内存 session 代理异步未等就绪即加载导致首请求直连 | 环境浏览器支持多标签视图管理（新建/切换/关闭标签、后退/前进/刷新/地址栏导航、`Ctrl+D` 收藏到本环境收藏栏持久化、独立内存 session 无痕标签）；指纹改为原生 `src/browser/fp-preload.js` 主世界 `vm.runInThisContext` 注入（覆盖所有标签/无痕/iframe/跨进程导航），初始加载等待 `session.setProxy` Promise 完成 | 实测 `+` 新建标签数 +1、标题「新标签页」、地址栏可导航；普通标签、NTP 与无痕标签 `__mirageFpApplied:true`、UA/时区一致；无痕出口 `23.237.50.27`（非本机）；收藏持久化到本环境 `bookmarks.json`；删除环境清理独立目录互不影响 |

---

## 关键架构与根因修复备忘（供后续维护者）

1. **订阅导入三处连环 Bug（#3 #7 #8）**：
   - `workDir` 目录不存在时 `writeFileSync('subscription.yaml')` 报 ENOENT 被吞 → 订阅未落盘 → `hasSubscription()` 为 false → 环境错误回落到免费代理或混合端口默认组。修复：写文件前强制 `mkdirSync(..., { recursive: true })`。
   - `proxy-groups` YAML 追加块缩进与订阅原缩进（如 4 空格）不一致导致 mihomo 启动报 `did not find expected key`。修复：`appendToBlock` 统一块内列表项为 2 空格缩进。
   - `let coreStartError = ''` 写在 `if (encrypted.length > 0 ...)` 块内却在块外 return 对象引用 → 导入数据其实已经入库成功却抛 `ReferenceError` 返回 `{ok:false}`。修复：提升到条件块之前声明，`currentEgressIp()` 加 try/catch 容错。
2. **指纹注入主通道改为原生 preload 主世界注入（#19 #20）**：
   - 旧方式依赖外部 CDP `Page.addScriptToEvaluateOnNewDocument` + 仅对 `http(s)` 做 `Page.reload`：面对环境浏览器延迟加载、`about:blank` 跨进程切换、`file://` 新标签页、无痕新 session 时存在漏注入竞态，实测出现 `fingerprintVerified:false`。
   - 新增 `src/browser/fp-preload.js`：内容视图 `webPreferences.preload` 指向它，在每个文档页面脚本执行前用 `vm.runInThisContext(cfg.fpScript)` 注入主世界；不通过 `contextBridge` 或 `ipcRenderer` 向页面暴露任何特权接口。
   - 初始加载先 `await applyProxyToSession(ses)`（`ses.setProxy` 返回的 Promise）再 `loadURL`，杜绝首请求直连泄漏。
   - CDP `Network.setUserAgentOverride` 参数全部补齐 CDP 必填字段默认值（`architecture`、`bitness`、`mobile`、`wow64` 等）并独立 try/catch；`acceptLanguage` 传干净的 tag 列表（`zh-CN,zh`），HTTP `Accept-Language` 带权重头改由 `ses.webRequest.onBeforeSendHeaders` 写入，避免把 `zh;q=0.9` 整段污染进 `navigator.languages`。
3. **测试环境干扰隔离经验**：
   - 新数据目录启动后 60 秒若有后台自动同步（`autoSyncEnabled` 默认开启），会抓取数千免费代理并写回刚清空的代理池，干扰「清空代理」测试；测试应预置 `settings.json` 关闭 `autoSyncEnabled` 与 `healthCheckEnabled`。
   - 对 `location.reload()` 使用 `Runtime.evaluate(awaitPromise:true)` 会因上下文销毁永不返回，重启验证建议新进程重连。
4. **沙箱安全限制说明**：本机测试沙箱将只读系统代理查询 `reg.exe` 列入黑名单（应用内部已 `try/catch` 兼容，不影响功能）；截图采用纯 CDP screencast + Canvas 拼接工具栏与页面，未调用系统屏幕截取 COM/Add-Type。

---

## 验证汇总

```text
npm test 单元测试                                109 / 109 PASS
真实订阅全链路端到端测试（隔离数据目录）              18 / 18 PASS
订阅 token 全盘明文扫描（导入后与全流程结束两次）      0 处落盘
UI 场景与交互断言（含独立三进程重启测试 #16）          16+ 场景全部通过，Runtime.exceptionThrown = 0
官方图标真实代理抓取                               Google/YouTube/ChatGPT 等核心站点全部命中官方图标
NSIS 真实安装/覆盖升级/卸载测试（2.5.1 → 2.6.0）      退出码均 0、全程免 UAC、AppData 14 项配置 SHA-256 0 差异
便携版启动冒烟测试                                 PASS（CDP Chromium 150.0.7871.212 就绪，隔离数据目录正常）
README 5 张新版界面截图                              已逐张人工目视复核 + 脚本强制隐私泄漏断言（0 订阅 token/域名）
```
