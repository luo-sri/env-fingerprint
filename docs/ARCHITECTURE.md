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

事件（主进程 → 渲染层）：`chrome:exited`、`proxypool:syncProgress`、`proxypool:coreDownloadProgress`。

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
