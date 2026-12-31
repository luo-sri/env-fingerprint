# 架构与运行逻辑

> 本文档解释「它到底怎么跑起来的」。看完你应该能回答：为什么每个环境有独立 IP？指纹是怎么注入的？为什么换 IP 必须重启浏览器？

---

## 1. 总体设计

```
┌──────────────────────────────────────────────────────────────┐
│ Electron 渲染层                                               │
│   index.html/index.js（控制器 UI）   fp-panel.html（检测页）    │
└───────────────────────────┬──────────────────────────────────┘
                            │ preload.js（contextBridge，通道白名单）
┌───────────────────────────▼──────────────────────────────────┐
│ Electron 主进程                                                │
│  main.js  ← 编排层：IPC、环境、代理、启动、同步                  │
│   ├─ profile-manager.js   环境 CRUD + 指纹生成                 │
│   ├─ chrome-launcher.js   启动真实 Chrome                      │
│   ├─ cdp-client.js        CDP：注入 / 校验 / 取证               │
│   ├─ proxy-core.js        mihomo 内核：配置 / 热加载 / 节点      │
│   ├─ proxy-channel.js     一环境一通道（端口 + 节点组）           │
│   ├─ proxy-relay.js       认证代理中继                          │
│   ├─ proxy-sources.js     34 个免费代理源                       │
│   ├─ subscription.js      订阅 / 节点链接解析                    │
│   ├─ egress.js            出口 IP 取证                          │
│   └─ store.js / logger.js 持久化 / 日志                        │
└──────────┬─────────────────────────────────┬─────────────────┘
           │ spawn + CDP(WebSocket)          │ HTTP API(127.0.0.1)
      ┌────▼─────────────┐             ┌─────▼──────────────┐
      │ 真实 Chrome 实例  │             │ mihomo 内核         │
      │ 每环境一个        │             │ listeners 41000+    │
      └──────────────────┘             └────────────────────┘
```

### 为什么是「原生 Chrome 独立进程 + CDP」？

自 v2.7.0 起，每个环境启动**原生 Google Chrome 独立进程**，不再使用内置 Electron `WebContentsView` 自绘壳（该自绘壳曾在 v2.5.1～v2.6.x 短暂使用）。
原生方案保证每个环境拥有独立的 `--user-data-dir` 数据目录与独立代理出口，同时完整保留 Chrome 原生的书签、扩展生态、密码管理、下载管理与自动更新能力；本项目通过启动参数 + CDP 在其上叠加环境隔离与指纹伪装。

窗口体验方面：环境启动后任务栏显示应用图标，默认首页为 IP 与指纹检测页。

---

## 2. 一环境一 IP 是怎么做到的

这是 v2.4.0 的核心改造。旧实现所有环境共用一个 `mixed-port` + 一个全局节点组 → 改一个节点全体一起变，做不到独立 IP。

### 现在的结构

```
mihomo 内核
├─ mixed-port: 7897                 （全局/系统代理用）
├─ listeners:
│   ├─ 41000  type: mixed  proxy: env-p1     ← 环境 A 专属入口
│   ├─ 41001  type: mixed  proxy: env-p2     ← 环境 B 专属入口
│   └─ 41002  ...
└─ proxy-groups:
    ├─ env-p1  type: select  all: [节点1, 节点2, ...]
    ├─ env-p2  type: select  all: [节点1, 节点2, ...]
    └─ ...
```

- 每个环境在 `listeners` 里有一个**独立入站端口**（41000-42999 由 `proxy-channel.allocatePort()` 分配）；
- 每个环境有自己的 `select` 节点组 `env-<channelKey>`，`proxy-core.switchEnvNode()` 通过 `PUT /proxies/<group>` 热切换；
- Chrome 用 `--proxy-server=http://127.0.0.1:41000` 指向自己那条入口。

**因此切换环境 A 的节点，环境 B 完全不受影响** —— 这就是「一环境一 IP」的落地点。

### 认证代理怎么办

Chrome 的 `--proxy-server` **不支持** URL 内嵌账号密码（`http://user:pass@host:port` 会被忽略）。
所以带认证的代理走 `proxy-relay.js`：本地起一个免认证端口，转发时自动补 `Proxy-Authorization`（HTTP/HTTPS）或 SOCKS5 用户名密码握手。

---

## 3. 启动链路（详细版）

对应 `main.js` 的 `chrome:launch`：

### 步骤 1：准备代理 `prepareProxy(profile)`

三种模式：

| 模式 | 行为 |
|---|---|
| `none` | 直连（不配代理，用于纯指纹隔离场景） |
| 订阅（有订阅 + `shouldUseCoreChannel`） | `channels.ensureChannel()`：分配端口 → 启动内核 → 选指定节点 → 出口 IP 取证（失败返回候选供用户确认，不静默换节点） |
| 明文代理（池 / 手动 / 指定） | `preparePlainProxy()`：自动模式对候选分组并行取证；手动/指定模式只测试指定代理，失败返回 `needFallback` 与候选列表交用户确认 |

`preparePlainProxy` 的候选顺序：手动/指定的代理优先；指定模式（`fixed` / `pinned`）只测试指定代理，绝不自动替换为池内其他代理，也不修改用户的 `pool`/`mode`/`pinned` 选择。`channel` 记录实际生效通道，是 `--proxy-server` 的唯一事实来源。

### 步骤 2：启动原生 Chrome 并设置任务栏图标

`ChromeLauncher.launch()` 拼装参数（默认先打开 `about:blank`，待 CDP 注入就绪后再导航到检测页）：

```
--user-data-dir=<dataDir>/chrome-profiles/<id>   独立数据目录（Cookie/扩展/书签隔离）
--remote-debugging-port=<随机端口>                CDP 入口
--proxy-server=http://127.0.0.1:<41xxx>          指向本环境专属通道
--force-webrtc-ip-handling-policy=disable_non_proxied_udp   WebRTC 不泄漏真实 IP
--dns-prefetch-disable --disable-quic            防 DNS 泄漏 / UDP 绕过代理
--proxy-bypass-list=127.0.0.1;localhost          本地检测页/内核端口直连
--lang=<指纹语言>                                 界面语言跟随指纹
```

> 注意：**不能**加 `<-loopback>`，否则本地回环也会塞进代理，检测页和内核 API 会打不开。
> `ChromeIconManager` 通过后台 PowerShell 看护脚本向匹配本环境 `--user-data-dir` 的 `Chrome_WidgetWin_*` 窗口发送 `WM_SETICON`，使任务栏显示应用图标；不修改注册表或系统 Chrome 图标。

### 步骤 3：CDP autoAttach 注入指纹

`CdpClient.connect()` 在 browser-level WebSocket 上启用 `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true })`，对每个新附着的页面会话（通过顶层 `sessionId` 发送命令）执行：

1. `Page.enable` / `Network.enable`；
2. `Emulation.setTimezoneOverride` / `Emulation.setLocaleOverride`（内核级时区与默认区域覆盖，确保 `Date.getHours()`、`Intl` 与配置一致）；
3. `Network.setUserAgentOverride`（含完整 `userAgentMetadata` 与不带 `;q=` 的 `acceptLanguage`）；
4. `Page.addScriptToEvaluateOnNewDocument` 注册 `buildInjectionScript(fp)`；并在页面会话上再开 `Target.setAutoAttach`，接管 Worker 与 OOPIF；
5. `Runtime.runIfWaitingForDebugger` 放行，并保持会话连接不关闭（关闭会导致脚本注册失效）。

子目标处理：`worker` / `shared_worker` 会话在启动暂停阶段用 `Runtime.evaluate(buildWorkerInjectionScript(fp))` 注入后放行并 detach；`iframe`（OOPIF，跨站 iframe）与页面走同样的时区/UA/脚本注册流程并保持会话；其余 `chrome://` / devtools / 非内容目标放行后 detach。

随后 `ensurePanelPage()` 将初始 `about:blank` 标签导航到 `http://127.0.0.1:<panelPort>/panel?...`（IP 环境检测页）。因为导航发生在脚本注册之后，首个检测页文档在页面脚本执行前就已注入指纹，无需再 `Page.reload`。带账号密码的代理仅在对应页面会话上开启 `Fetch` 域处理认证（无认证代理绝不开启 `Fetch`）。

指纹脚本来自 `src/shared/fp-script.js`，覆盖：

| 维度 | 手段 |
|---|---|
| `navigator.userAgent / platform / hardwareConcurrency / deviceMemory / languages / locale` | 重定义 getter；UA-CH 同步经 `Network.setUserAgentOverride` 与 `navigator.userAgentData` 高熵值覆盖 |
| `screen.*` / `availLeft` / `isExtended` / `devicePixelRatio` / 窗口外框 | 重定义 getter |
| WebGL `UNMASKED_VENDOR_WEBGL / UNMASKED_RENDERER_WEBGL` 与 `readPixels` | 拦截 `getParameter`，对 RGBA/UNSIGNED_BYTE 读取做稀疏确定性噪声 |
| WebGPU 适配器 `vendor/architecture/device/description` | 与 WebGL 同一显卡的 PCI ID / 微架构，拦截 `GPUAdapter.info` 与 `requestAdapter` |
| Canvas / OffscreenCanvas 指纹 | 像素级确定性微噪声（同身份恒定，避免「每次刷新都变」） |
| AudioContext 指纹 | `getChannelData`、频域数据与 OfflineAudioContext 微扰 |
| 时区 | CDP 内核级时区覆盖 + `Intl.DateTimeFormat` / `Date.prototype.getTimezoneOffset` 兜底 |
| 默认区域 | CDP `Emulation.setLocaleOverride` + 各 `Intl.*` 构造器默认区域覆写 |
| 媒体设备 / 语音 / 存储配额 / 电池 / 网络 / 插件 / 权限 | 在原型层重定义，避免实例级 own property 暴露 |
| WebRTC | 默认 `disable_non_proxied_udp` 策略 + ICE candidate / SDP 中非 mDNS IP 清洗 |
| `navigator.webdriver` / `window.chrome` | 置 `false` 并补齐常见 Chrome 对象 |

### 步骤 4：双重取证（安全底线）

1. **浏览器外**取证：用环境通道端口跑一遍 `egress`，确认能拿到 IP；
2. **浏览器内**取证：`cdp.getEgressIp()` 让浏览器自己访问 `v4.ident.me` 读页面文本。

任一环节「取不到 IP」或「IP == 本机真实 IP」⇒ 关闭浏览器 + 返回错误。
**这是硬性约束**：宁可启动失败，也不能让用户以为在走代理、实际暴露真实 IP。

---

## 4. 出口 IP 取证（唯一可信判据）

`egress.js` 的实现要点（踩过坑的地方）：

```
TCP 连接代理
  → 发 CONNECT host:443
  → 收到 200（注意：fake-ip 模式下 200 也可能是假的）
  → 把响应头之后的剩余字节 unshift 回 socket（可能含 TLS ServerHello）
  → tls.connect({ socket, servername }) 完成握手
  → 发真实 HTTPS GET 到 v4.ident.me
  → 从响应体里抠 IPv4
```

三个必须处理的问题：

1. **CONNECT 响应与 TLS 数据同包到达** → 不 `unshift` 就丢字节 → TLS 握手失败 → 出口 IP 恒空；
2. **`socket.setTimeout()` 是空闲计时器**，对端每吐 1 字节就重置 → 「慢速滴流」代理会让超时永不触发 → 必须再压一层**绝对计时器** + 顶层硬上限（`timeout + 800ms`）；
3. **多回显服务串联会叠加耗时** → 顶层 `Promise.race` 兜底，保证 `chrome:launch` 一定有返回。

> 回归测试：`npm run test:egress`（制造静默代理 / 滴流代理 / SOCKS5 半握手三种坏蛋）。

---

## 5. 换 IP / 换环境

### 换 IP（`profiles:switchProxy`）

订阅模式（不重启也能生效，但 Chrome socket 池会复用旧连接，所以仍会重启）：

```
1. channels.switchNode(profile)
   ├─ 候选：按占用数从少到多挑最多 6 个节点
   ├─ 用内核 /proxies/<name>/delay 并行探活（各 2s）→ 按延迟排序
   ├─ 切到最健康的节点 → 出口 IP 复验（必须 ≠ 旧 IP）
   └─ 全失败 → 回退原节点（不让环境被钉死在死节点上）
2. restartChrome(profile)  → 重启 + 重新注入 + 浏览器内取证
```

明文代理模式：重新 `preparePlainProxy` 挑一个能改变出口 IP 的代理 → 关掉旧 Chrome → 重启。

### 换环境（`chrome:switchEnv`）

每个环境有自己的 `--user-data-dir` 和通道端口，所以「换环境」= 启动目标环境（必要时先关掉当前环境），不存在共享状态。

---

## 6. 指纹与地区模板

`applyRegionFingerprint(profile, region)` 只改 `fingerprint`，**不改 `profile.options`**。
原因：降级/重选代理后要按用户原始配置重新生成指纹；如果覆盖了 options，环境会永久显示上一个代理的语言/时区，与用户配置不一致。

- 时区：跟随代理地区（保证「IP 在洛杉矶、时区却在上海」这种矛盾不存在）；
- 语言：默认跟随界面语言设置（v2.6.0 起支持中英文界面切换），并按地区模板生成一致的 `Accept-Language`。

---

## 7. IPC 设计

渲染层只能通过 `window.mirage.invoke(channel, ...)` 调主进程，通道必须在 `preload.js` 的 `channels` 白名单里，否则报「未知通道」。

主进程用 `ipcMain.handle()` 注册，命名约定 `<域>:<动作>`：

| 域 | 例子 |
|---|---|
| `profiles:` | `list` / `create` / `duplicate` / `checkProxy` / `switchProxy` / `setNode` / `applyManualProxy` |
| `backup:` | `export` / `import`（`.miragebak`，可选口令加密） |
| `chrome:` | `launch` / `close` / `switchEnv` / `incognito` / `fpcheck` / `fpAudit` / `cookiesExport` / `cookiesImport` / `cookiesClear` |
| `proxypool:` | `sync` / `test` / `importSubscription` / `tagRegions` / `healthCheck` / `globalProxyEnable` |
| `settings:` | `get` / `set` |
| `manager:` | `state` / `switch` / `closeEnv`（v3.2 多环境统一管理窗口） |

事件（主进程 → 渲染层）：`chrome:exited`、`manager:stateChanged`、`proxypool:syncProgress`、`proxypool:coreDownloadProgress`。

> 改代码后请跑 `npm test`，其中 `tests/unit/channels.test.js` 会做「UI 调用 ↔ preload 白名单 ↔ ipcMain.handle」三方静态一致性检查。

### 检测页面板 HTTP 服务

本机 `127.0.0.1:<随机端口>` 面板服务除 `/panel`、`/favicon`、`/probe`、`/egress` 外，v3.1 新增 `/purity`（IP 纯净性评分）：

- 入口先经过 `src/controller/panel-guard.js` 的 Host / `Sec-Fetch-Site` / Origin 同源校验；`/purity` 仅接受 `net.isIP()` 合法的 IPv4/IPv6 字符串（不接受 URL），上游固定为 4 个公开情报源（ipinfo、proxycheck、Shodan InternetDB、ipwho.is），无 SSRF 面。
- `src/controller/purity.js` 并行抓取四源（单源 4.2s 超时、响应上限 256KB），按 IP 缓存原始情报 10 分钟（最多 200 条），并发同 IP 合并为一次；评分是纯函数 `scorePurity(intel, {tz, lang, region})`，四维权重 35/30/15/20，任一源失败时该维度跳过并按剩余权重归一化，覆盖不足时向中性分 60 收缩并标记 `limited`。
- 面板在出口 IP 解析完成后延迟 120ms 异步请求 `/purity`，不阻塞首屏与站点探测；点击「重测」携带 `fresh=1` 绕过缓存；请求失败展示错误与重试按钮，不影响其他卡片。

---

## 8. 数据流：代理池同步

```
34 个源并行抓取（含 jsDelivr 镜像，防 raw.githubusercontent 断流）
  → 单源配额（cap，防超大源挤占样本）
  → 去重 host:port
  → 随机打散 + 国内源保底 150 → 取 1500 个
  → TCP/协议握手筛选（并发 100，2.5s）
  → 出口 IP 取证（并发 40，6s，同一出口 IP 只留 1 个）
  → ip-api 批量标注地区（CODE_TO_REGION 覆盖 100+ 国家）
  → 写入 proxypool.json（保留手动代理 + 订阅代理）
```

> 「可用」的语义 = **出口 IP 取证通过**，不是「能连 example.com」。这样列表里显示可用的代理，进环境才能真的用。

---

## 9. 关键不变量（改代码时别破坏）

1. 渲染层不能直接 `require` Node 模块，只能走 `window.mirage`；
2. 新增 IPC 必须同步加 `preload.js` 白名单；
3. 任何「启动浏览器」的路径都必须做出口 IP 取证，失败即关浏览器；
4. 换 IP / 换代理后必须重启 Chrome（socket 池会复用旧连接）；
5. 取证类函数必须有**绝对时间上限**，不能只依赖 `socket.setTimeout`；
6. `applyRegionFingerprint` 不得写 `profile.options`；
7. 每个环境的通道端口必须唯一（41000-42999），释放环境时要回收端口。
8. 统一管理窗口只改变「Chrome 窗口的显示位置」（Win32 子窗口嵌入），不得改变环境隔离：不重载页面、不重建进程、不动代理通道与指纹；关闭环境仍走 `launcher.closeAsync`（精确 user-data-dir 清理）。

---

## 10. 多环境统一管理窗口（v3.2）

目标：多环境同时运行时可以合并到同一个管理器窗口管理（左侧环境栏 + 搜索 + 点击切换 + × 关闭），同时保持每个环境是独立原生 Chrome 进程（指纹 / 代理 / Cookie / 登录态全部不变）。

### 规则

- **单环境始终独立**：只启动一个环境（即使设置为「统一窗口管理」）时仍是独立顶层 Chrome 窗口，标题栏与最小化/最大化/关闭三个按钮正常可用。
- **触发询问**：批量启动 ≥2 个环境，或已有环境在运行时再启动新环境，弹窗选择「独立窗口 / 统一窗口管理」，可勾选记住（`settings.multiEnvOpenMode`: `ask` | `separate` | `unified`，默认 `ask`）。
- **合并**：选择统一窗口时，先把已运行的独立窗口隐藏并嵌入管理器（不刷新页面）。新环境统一启动前先准备好隐藏的管理器窗口，Chrome 以 `--keep-hidden` + 离屏窗口位置（`--window-position=-32000,-32000`）启动，隐藏启动器在它首次显示前用 `--embed-parent/--embed-rect` 直接把窗口转为管理器子窗口（去可见样式 + `SetParent`，先做这一步再做图标等可能阻塞的跨线程消息），完成 CDP 指纹注入与出口取证后管理器接管布局显示；1ms 采样验证无可见独立窗口。
- **关闭到只剩最后一个环境**：自动 `detach` 还原为独立顶层窗口（恢复 `WS_OVERLAPPEDWINDOW` 标题栏与三个按钮，位置/大小取管理器窗口当前位置）并关闭管理器窗口。
- **关闭管理器窗口**：原生弹窗四选一 —— 退出全部环境 / 最小化到后台 / 仅关闭当前环境 / 取消。
- **遮罩**：Chrome 自绘在标签栏右上角的最小化/最大化/关闭按钮无法通过系统样式去掉，改为在管理器窗口内创建同色子窗口（`MirageMaskOverlay`，按 Chrome 标签栏采样色，140×41 DIP）盖住并拦截点击；Chrome 标签栏/地址栏/书签栏/多标签功能完整保留。

### 实现

- `src/shared/manager-window-cs.js` + `src/controller/window-host.js`：常驻 C# 窗口宿主（`mirage-window-host.exe`，运行期由系统 .NET Framework 编译缓存，零新依赖），stdin/stdout 行协议：`ATTACH`（去标题栏样式 → `SetParent` 到管理器窗口 → 定位 → 圆角裁切 → 采样标签栏颜色创建遮罩）、`SHOW/HIDE/FOCUS/RAISE/RESIZE`（`FOCUS/SHOW` 通过 `AttachThreadInput` 把键盘焦点交给嵌入 Chrome）、`DETACH`（清除圆角区域并还原顶层窗口）、`SHOWTOP`（回退显示独立窗口，离屏时自动居中）、`CLOSE`（向嵌入窗口发 `WM_CLOSE` 优雅退出）、`CLIENT/WINDOWRECT/INFO/FIND`；主循环每 ~16ms 执行 `EnforceLayout`（校验所有嵌入窗口位置/尺寸/期望显隐，移动时发送 `WM_CANCELMODE` 并归位，保持遮罩置顶贴合）与 `ScanNewWindows`（发现已托管进程的新顶层窗口、检测销毁窗口，输出 `EVENT NEWWIN/WINGONE`）。宿主主线程运行 `PeekMessage/DispatchMessage` 消息泵，保证遮罩正常绘制与拦截点击。
- `src/controller/manager-window.js`：`ManagerWindow`（Electron 管理器窗口，`frame: true` + 隐藏菜单栏，preload 复用 `preload.js`，图标使用 `nativeImage`）；全部原生窗口操作经内部串行队列 `_enqueue` 执行，避免切换/布局/并入并发竞态；`prepareHiddenEmbed` / `releaseWindow` / `addEnv` / `switchTo` / `closeEnvById`（附加窗口只关该窗口）/ `handleChromeExit` / `_promoteLastInQueue` / `_onCloseRequested` / `setCollapsed`；布局通过宿主 `CLIENT` 取父客户区真实物理像素，叠加侧栏宽度（展开 220 / 折叠 64 DIP）与舞台留白 12+1 DIP，按显示器 `scaleFactor` 换算；宿主事件 `EVENT NEWWIN/WINGONE` 驱动新窗口并入与丢失处理，并通过 CDP `Target.getBrowserContexts/getTargets` 识别无痕（非默认 BrowserContext）窗口命名为「环境名 · 无痕」；窗口聚焦时 `RAISE` 保证 Chrome 与遮罩位于 Electron 渲染层之上。
- `src/controller/chrome-launcher.js` + `src/shared/hidden-launch-cs.js`：隐藏启动器新增 `--keep-hidden` 与 `FRAME=<hwnd>` 输出；`launch()` 支持 `keepHidden` 并返回主窗口句柄；新增 `closeAsync()`（先发 `WM_CLOSE` 优雅退出、超时再强制清理，避免同步等待阻塞主进程）。
- `src/controller/main.js`：`chrome:launch` 支持 `opts.unified`（隐藏启动 → 取证 → `manager.addEnv`，失败回退独立显示）；`chrome:close` / `launcher.onExit` 同步管理器；已运行环境再次启动时若在管理器中则切换过去；`manager:state/switch/closeEnv` IPC；退出/更新重启时 `manager.destroy()`。
- `src/ui/manager.html|css|js`：左侧环境栏（顶部 logo/标题/折叠按钮、搜索框、环境列表：首字头像 + 名称/分组 + 分隔线 + 当前高亮 + × 关闭、底部计数与 GitHub 仓库入口按钮 `luo-sri/env-fingerprint` 点击走 `app:openRepo` 系统默认浏览器打开）；折叠态宽度 64px 仅显示首字头像，状态经 `manager:setSidebar` 持久化到 `settings.managerSidebarCollapsed` 并即时联动嵌入区域；右侧舞台为圆角卡片留白，与嵌入 Chrome 圆角裁切协调。
- `src/controller/main.js` + `preload.js`：新增 `manager:setSidebar`；`chrome:incognito` 在管理器打开时改为离屏隐藏启动并 `manager.addEnv` 并入；`prepareHiddenEmbed` 在 `chrome:launch` 统一启动前调用并把 `embedParent/embedRect` 交给启动器。
- `src/ui/index.html|css|js`：启动确认弹窗（`#launch-mode-modal`）、设置 → 常规「多环境打开方式」；`decideLaunchPlacement` 统一判定（单环境无其他运行环境 → 始终独立；启动中的环境也计入运行数，避免第一个还在启动时点第二个绕过弹窗）。
- 任务栏图标协调（v3.2 第二轮）：隐藏启动器、应用内 watcher、常驻 guard 统一以窗口属性 `MirageIconStamp` 记录「图标路径 + 文件时间戳/大小」哈希，并在写入前用 `GetIconInfo` 校验当前 `WM_GETICON` 句柄有效；一致且有效则跳过 WM_SETICON，持有者退出导致句柄失效时任一存活守护自动补设，彻底消除跨进程句柄乒乓与失效图标回退（默认黑图标）。主进程 `app.setAppUserModelId('com.mirage.browserenv')` 与 `package.json build.appId`、安装快捷方式 `WinShell::SetLnkAUMI "${APP_ID}"` 对齐；主窗口/管理器/托盘图标用 `nativeImage.createFromPath` 内存加载。
- 检测页连通性测试站点：`SITES` 更新为 Google / YouTube / Facebook / 亚马逊 / TikTok / 百度(ref) / ChatGPT / X (Twitter) / Microsoft(ref) / Bing(ref) / GitHub / Cloudflare(ref) / 1688国际站 / DeepSeek(domestic)，移除 Wikipedia / Netflix / Instagram；`verdict()` 的基础可达判定由 `siteState.baidu` 决定。
- 首页打赏：`src/ui/index.html|css|js` 顶部栏 `#btn-donate`（位于 `#btn-github` 左侧）与 `#donate-modal`；内置收款码 `assets/donate-wechat.png` / `assets/donate-alipay.png`（`package.json build.files` 含 `assets/donate-*.png`），缺失时显示占位；图片加载成功用 `has-img` 切换为原图展示。
- 开发模式任务栏图标：`src/controller/dev-shortcut.js` + `src/shared/shortcut-cs.js`——未打包运行时（`!app.isPackaged`）在 `initBackground` 中写入/刷新开始菜单 `指纹环境浏览器.lnk`（目标开发 `electron.exe` + 工作目录应用根 + 图标 `app-icon.ico` + `PKEY_AppUserModel_ID = com.mirage.browserenv`，C# 编译缓存 `mirage-shortcut.exe`，按 .lnk 字节内容判定是否最新）。原因：Windows 任务栏按钮图标按窗口 AUMID 解析同 AUMID 快捷方式图标，缺失时回退 exe 图标（electron.exe 为 Electron 默认黑色图标）。
- 测试：`tests/integration/test-manager-window-e2e.js`（52 项，含 1ms 可见性采样验证新环境零闪现、外部移位防拖动与遮罩贴合、焦点交接、侧栏折叠持久化、CDP 新无痕窗口并入与关闭、`chrome:incognito` 并入）、`tests/unit/manager-window.test.js`（5 项静态契约，覆盖新增宿主/启动器/界面契约）；`tests/integration/helpers/win-ops.ps1` 与 `flash-sampler.ps1` 为 E2E 辅助脚本。
