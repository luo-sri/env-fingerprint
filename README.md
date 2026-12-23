# 指纹环境浏览器（Browser Env Fingerprint Plugin）

![version](https://img.shields.io/badge/version-2.5.1-blue)
![platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D6)
![electron](https://img.shields.io/badge/Electron-43-47848F)
![chrome](https://img.shields.io/badge/Chrome-real%20browser-4285F4)
![license](https://img.shields.io/badge/license-MIT-green)

> 给**正式版 Chrome** 加一层「多环境隔离」能力：每个环境 = 独立浏览器身份 + 独立代理出口 IP + 独立指纹 + 独立 Cookie/书签/扩展。
> 一句话：**一个环境 = 一台虚拟机 = 一个独立 IP = 一个独立设备指纹**。

<p align="center">
  <img src="assets/architecture.svg" alt="整体架构" width="880">
</p>

<p align="center">
  <img src="assets/screenshots/01-profiles.png" alt="环境列表" width="420">
  <img src="assets/screenshots/04-proxy-pool.png" alt="IP 代理池" width="420">
</p>

> 所有截图均来自真实运行界面；图中的 **IP、机器码、显卡型号、指纹哈希已脱敏**（详见 [界面预览](#界面预览)）。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [核心特性](#核心特性)
- [界面预览](#界面预览)
- [从 0 到 1：项目是怎么搭起来的](#从-0-到-1项目是怎么搭起来的)
- [工作原理](#工作原理)
- [快速开始](#快速开始)
- [目录结构](#目录结构)
- [数据存放位置](#数据存放位置)
- [常见问题](#常见问题)
- [文档索引](#文档索引)
- [参与开发](#参与开发)
- [免责声明](#免责声明)
- [License](#license)

---

## 它解决什么问题

做跨境电商、社媒多账号、广告投放、海外业务验证时，经常需要**同时登录同一个网站的多个账号**。
普通 Chrome 的做法（无痕窗口 / 多用户）有两个致命问题：

| 问题 | 后果 |
|---|---|
| 多个窗口共用同一个出口 IP | 平台一眼看出「这些账号在同一台机器上」→ 关联封号 |
| 指纹完全一致（UA、Canvas、WebGL、时区、字体…） | 设备指纹被聚合，账号被批量标记 |

本项目的做法：

1. **每个环境一个独立的 Chrome 数据目录**（Cookie / 缓存 / 书签 / 扩展 / 密码全部隔离）；
2. **每个环境一个独立的代理入口**（内置 mihomo 内核为每个环境开一个专属入站端口 + 专属节点组），做到「换环境 = 换 IP」，互不影响；
3. **启动前注入完整指纹**（UA、platform、hardwareConcurrency、deviceMemory、screen、WebGL、Canvas 噪声、时区、语言、字体、WebRTC…）；
4. **启动后用出口 IP 取证**证明「流量真的走了代理」——取不到 IP 或 IP 等于本机，就**直接关闭浏览器并报错**，绝不静默降级直连。

---

## 核心特性

### 环境与指纹
- 🧭 **独立环境浏览器**：每个环境一个独立浏览器进程（内置 Chromium 内核 + 应用图标 + 独立数据目录），不再启动系统 Chrome；删除环境会同时关闭进程并删除其数据目录
- 🌐 **多环境管理**：卡片式环境列表，一键启动 / 停止 / 克隆 / 删除
- 🎭 **全维度指纹**：UA、平台、CPU 核数、内存、屏幕、DPR、WebGL 厂商/渲染器、Canvas 噪声、音频指纹、时区、语言、字体列表、插件、`webdriver=false`
- 🌍 **地区模板**：中/美/日/港/台/英/韩/新/德/法/俄…（时区跟随代理地区，语言固定简体中文）
- 🔄 **热切换指纹**：不重启浏览器即可换一套指纹（断 CDP → 重新生成 → 重连）
- 🕶 **无痕环境**：一次性环境，关闭后自动清理数据目录

### 代理与 IP
- 🔗 **一环境一 IP**：内置 mihomo 内核为每个环境分配独立 `listeners` 端口（41000-42999）+ 独立 `select` 节点组
- 📦 **订阅导入（逐节点入库）**：支持 Clash YAML（行内/块状）/ base64 / 节点分享链接，解析出的**每个节点**都会写入代理池，可在新建环境或选节点时直接指定
- 🧦 **认证代理**：Chrome 不支持带账号密码的代理 → 内置本地中继自动补 `Proxy-Authorization` / SOCKS5 认证
- 🔍 **出口 IP 取证**：CONNECT 隧道 → TLS → 真实 HTTPS GET 回显 IP，只有「IP 真的变了」才算代理生效
- 🛡 **禁止静默降级**：节点/代理不可用时**不会自动换节点**；检测只读、不改配置；可在设置中开启「自动降级可用节点」（默认关闭），开启后也需弹窗确认并选择目标节点
- 🆓 **34 个免费代理源**：含 jsDelivr 国内镜像、8 个国内/国外 API、3 个国内免费代理站，单源配额 + 国内保底抽样
- 🌐 **全局代理（系统代理模式）**：可选功能，把 Windows 系统代理指向内核，让其他遵循系统代理的软件也走代理（退出自动恢复）；环境浏览器各自独立走代理，平时无需开启

### 检测与诊断
- 📊 **环境检测页**：出口 IP、归属地、时区/语言、WebGL/Canvas 指纹、webdriver 状态；现代卡片式布局、官方站点图标（本地缓存）、快捷导航
- 🚀 **海外站点实时测速**：Google / YouTube / ChatGPT / X / Facebook / Instagram / Wikipedia / GitHub / Netflix，一键点击直达，并给出「能不能翻墙」的明确结论（服务端经环境代理通道兜底探测，减少误报）
- 🏷 **版本号与自动更新**：标题栏显示当前版本；GitHub 仓库有新版本时版本号变红提醒，点击确认后自动下载，重启应用完成更新（无需手动运行安装程序）

---

## 快速开始

### 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11（主要支持）；macOS / Linux 未完整验证 |
| Node.js | ≥ 18（推荐 20+） |
| 环境浏览器 | **无需安装 Google Chrome**：每个环境启动本应用内置的独立环境浏览器进程（Chromium 内核 + 应用图标 + 独立数据目录） |
| 网络 | 首次安装依赖建议用国内镜像（仓库内 `.npmrc` 已配置 npmmirror） |

### 安装与运行（开发模式）

```bash
git clone <your-repo-url>
cd 自动指纹重置浏览器

npm install          # 已配置 npmmirror，国内可直接装
npm start            # 启动控制器
```

> ⚠️ 如果你在**沙箱 / CI** 里运行，先清掉 Electron 的环境变量，否则 `electron` 会退化成 Node：
> ```bash
> env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm start
> ```

### 安装包（普通用户）

到 [Releases](../../releases) 下载：

- `指纹环境浏览器-安装包-x.y.z.exe` —— 一键安装（NSIS，可自选目录、建桌面/开始菜单快捷方式、带卸载）
- `指纹环境浏览器-便携版-x.y.z.exe` —— 免安装便携版，双击即用，可放 U 盘

双击安装 → 桌面快捷方式 → 打开即用。首次启动会在 `%APPDATA%\指纹环境浏览器\` 下创建数据目录（旧版 `%APPDATA%\浏览器环境指纹插件\mirage-data\` 会自动兼容读取，不丢数据）。

### 三步上手

1. **导入代理**（决定能不能上外网）
   打开「IP 代理池 → 导入订阅」，粘贴机场订阅链接（或 Clash YAML / 节点分享链接）。
   > 免费代理只能满足「换 IP」，**不能稳定访问 Google / ChatGPT**；要翻墙请用订阅节点。

2. **新建环境**
   点「+ 新建环境」→ 选地区模板 → 选代理模式（自动 / 指定节点）→ 保存。

3. **启动并验证**
   点卡片上的「启动」→ 自动打开检测页 → 看「出口 IP」是否等于代理 IP、看「海外站点连通性」是否全绿。

---

## 界面预览

> 截图取自 v2.4.5 真实运行界面（示例环境为直连模式、未导入订阅）。按隐私要求，图中的 **出口 IP / 本机 IP / 代理地址 / 机器码 / 显卡型号 / Canvas 指纹哈希** 已全部脱敏为 `***` 或「已脱敏」。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/01-profiles.png" alt="环境列表"><br><sub><b>环境列表</b>：卡片显示机器码、时区、UA、代理方式、出口 IP；一键启动 / 换 IP / 换环境 / 详情 / 删除</sub></td>
    <td width="50%"><img src="assets/screenshots/02-detail.png" alt="环境详情"><br><sub><b>环境详情</b>：代理通道判定（直连 / 独立通道 / 中转 / 上游）+ 指纹全维度（UA、平台、CPU、内存、屏幕、GPU、DPR）</sub></td>
  </tr>
  <tr>
    <td><img src="assets/screenshots/03-new-wizard.png" alt="新建环境"><br><sub><b>新建环境向导</b>：名称、地区模板（时区/语言联动）、代理方式（直连 / AI 自动 / 指定节点 / 手动）</sub></td>
    <td><img src="assets/screenshots/04-proxy-pool.png" alt="IP 代理池"><br><sub><b>IP 代理池</b>：34 源同步、订阅导入、按来源/地区/状态筛选、单条测试、健康维护、补全地区、全局代理</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="assets/screenshots/05-detection.png" alt="环境检测页" width="760"><br><sub><b>环境检测页</b>（每个环境启动后自动打开）：代理链路、出口 IP、10 个海外站点实时测速、系统配置、浏览器指纹，并给出「能不能翻墙」的明确结论</sub></td>
  </tr>
</table>

---

## 界面结构（区域职责）

<p align="center">
  <img src="assets/ui-overview.svg" alt="控制器界面结构" width="880">
</p>

| 区域 | 作用 |
|---|---|
| 环境列表 | 环境卡片：名称 / 分组 / 机器码 / 时区 / UA / 代理 / 出口 IP / 运行状态 |
| 环境详情 | 指纹明细、代理通道（类型 / 入口 / 节点 / 地区 / 出口 IP）、节点选择、检测入口 |
| IP 代理池 | 同步免费代理、导入订阅、筛选、单条检测、批量测试、健康维护、补全地区、全局代理 |
| 设置 | 主题、语言、时区、Chrome 路径、自动同步、独立窗口模式、手动代理 |
| 环境检测页 | 运行在浏览器内的自检页：代理链路 + 出口 IP + 海外站点测速 + 指纹全维度 |

---

## 从 0 到 1：项目是怎么搭起来的

这套代码不是一次设计出来的，而是照着「**先隔离 → 再证明 → 最后保命**」的顺序长出来的。理解这个顺序，比读代码更快。

```mermaid
flowchart LR
  A["① 身份隔离<br/>独立 user-data-dir"] --> B["② 网络隔离<br/>每环境独立 listener"]
  B --> C["③ 设备隔离<br/>指纹注入 30+ 维度"]
  C --> D["④ 证明生效<br/>出口 IP 取证"]
  D --> E["⑤ 可维护<br/>通道状态 · 存储自愈 · 凭据加密"]
```

| 步骤 | 当时要解决的问题 | 关键实现 | 落在哪些文件 |
|---|---|---|---|
| ① 身份隔离 | 多账号 Cookie 串号、互相踢下线 | 每环境一个独立 Chrome 配置目录，互不共享 | `chrome-launcher.js`、`profile-manager.js` |
| ② 网络隔离 | 多账号同一出口 IP 被平台关联 | 内核给每个环境开专属入站端口（41xxx）+ 专属节点组 | `proxy-core.js`、`proxy-channel.js` |
| ③ 设备隔离 | UA/Canvas/WebGL/时区一致 → 设备指纹聚合 | 每个环境独立种子生成 30+ 维度指纹，启动前 CDP 注入 | `src/shared/fp-*.js`、`cdp-client.js` |
| ④ 证明生效 | "以为走了代理，实际直连"→ 真实 IP 泄漏 | CONNECT → TLS → 真实 HTTPS GET 回显 IP；取不到就失败 | `egress.js` |
| ⑤ 可维护 | 用户配置被程序改掉、配置写坏、密码明文 | `channel` 作为唯一事实来源、写前备份 + 自愈、DPAPI 加密 | `main.js`、`store.js`、`secrets.js` |

**三个关键取舍**（完整版见 [docs/PROJECT_ANALYSIS.md](docs/PROJECT_ANALYSIS.md) §6）：

1. **驱动真实 Chrome，而不是自己当浏览器** —— 换来真实的 TLS/JA3、扩展与书签；代价是无法做内核级伪装。
2. **每环境独立端口，而不是共用 mixed-port** —— 共用端口时"换一个环境所有环境一起变 IP"，永远做不到一环境一 IP。
3. **代理失败就报错，绝不静默降级** —— 静默降级等于真实 IP 泄漏，而且界面上看不出来；宁可让用户换节点。

---

## 工作原理

<p align="center">
  <img src="assets/flow.svg" alt="启动流程" width="880">
</p>

一句话流程：

```
点「启动」
  → 选代理（订阅节点 / 池代理 / 手动代理）
  → 内核为该环境开专属入站端口（41xxx）+ 专属节点组 env-<key>
  → 出口 IP 取证（CONNECT → TLS → HTTPS GET 回显 IP），IP 不对就报错
  → 启动真实 Chrome（独立 --user-data-dir + --proxy-server=127.0.0.1:41xxx）
  → CDP 注入指纹脚本（Page.addScriptToEvaluateOnNewDocument + reload）
  → 浏览器内二次取证 + 指纹校验
  → 打开检测页（出口 IP / 指纹 / 海外站点测速）
```

细节见 **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**。

---

## 目录结构

```
.
├── src/
│   ├── controller/                 # 主进程（Node 侧）
│   │   ├── main.js                 # 入口：窗口/托盘/IPC/代理编排/同步
│   │   ├── preload.js              # contextBridge，IPC 通道白名单
│   │   ├── chrome-launcher.js      # 启动真实 Chrome（参数、代理、生命周期）
│   │   ├── cdp-client.js           # CDP 封装：注入、导航、指纹校验、出口 IP
│   │   ├── proxy-core.js           # 内置 mihomo 内核：配置生成/热加载/节点切换
│   │   ├── proxy-channel.js        # 一环境一通道：分配端口、选节点、换 IP
│   │   ├── proxy-relay.js          # 本地中继：代补代理认证（Chrome 不支持内嵌账号）
│   │   ├── proxy-sources.js        # 34 个免费代理源 + 5 个解析器
│   │   ├── egress.js               # 出口 IP 取证（唯一可信判据）
│   │   ├── geo.js                  # IP 归属地标注（多源降级 + 失败可见）
│   │   ├── subscription.js         # 订阅解析 / 节点链接转换 / 地区识别
│   │   ├── profile-manager.js      # 环境 CRUD + 指纹生成
│   │   ├── store.js                # JSON 持久化（原子写 / 备份 / 自愈）
│   │   ├── secrets.js              # 凭据加解密（Windows DPAPI）
│   │   └── logger.js               # 滚动日志
│   ├── shared/                     # 指纹引擎（主进程与页面共用）
│   │   ├── fp-data.js              # 指纹字典（UA/GPU/字体/时区…）
│   │   ├── fp-gen.js               # 指纹生成器
│   │   └── fp-script.js            # 注入到页面的伪装脚本
│   └── ui/                         # 渲染层
│       ├── index.html / index.css / index.js   # 控制器界面
│       └── fp-panel.html                        # 环境检测页
├── resources/mihomo/               # 内置内核（mihomo.exe + GeoSite.dat + geoip.metadb）
├── tests/                          # 单元 + 集成测试
├── docs/                           # 文档（架构/使用/维护/二次开发）
├── assets/                         # 文档配图
└── package.json
```

---

## 数据存放位置

| 内容 | 路径 |
|---|---|
| 环境配置 | `%APPDATA%\指纹环境浏览器\mirage-data\profiles.json` |
| 设置 | `%APPDATA%\指纹环境浏览器\mirage-data\settings.json` |
| 代理池 | `%APPDATA%\指纹环境浏览器\mirage-data\proxypool.json` |
| 运行日志 | `%APPDATA%\指纹环境浏览器\mirage-data\controller.log` |
| 各环境独立浏览器数据 | `%APPDATA%\指纹环境浏览器\mirage-data\env-browsers\<环境ID>\`（删除环境时一并删除） |
| 站点图标本地缓存 | `%APPDATA%\指纹环境浏览器\mirage-data\favicon-cache\` |
| 内核工作目录 | `%APPDATA%\指纹环境浏览器\mirage-data\proxy-core\` |

> 迁移到新电脑：拷走整个 `mirage-data` 目录即可（`chrome-profiles` 体积大，可按需不带）。

---

## 常见问题

<details>
<summary><b>启动后显示的还是「谷歌浏览器」图标 / 名字？</b></summary>

这是架构决定的：本项目**不重编译 Chromium**，而是驱动你本机已安装的**正式版 Chrome**（这样才能用上真实的书签、扩展、密码、自动更新）。
要让任务栏显示成完全自定义的浏览器，只能自己编译 Chromium（几个 TB 源码 / 数周构建），这不在本项目范围内。
我们做的是：**检测页标题带产品名 + 环境名**，并可选「独立窗口模式」（`--app`，无地址栏/标签栏，视觉上像独立 App）。
</details>

<details>
<summary><b>用了海外代理，为什么还是打不开 Google / YouTube？</b></summary>

先打开环境检测页看「海外站点连通性」：

- **通用网站通 + 海外全红** → 这个代理只做端口转发，出口其实还是国内 IP，**它不具备翻墙能力**。免费代理绝大多数属于这一类。
- **部分绿** → 代理能出海，但被目标站风控（数据中心 IP 常被 Google/ChatGPT 拦）。
- **全绿** → 网络没问题，打不开是账号/风控/地区限制问题。

结论：**要稳定访问 Google / ChatGPT，只能用付费订阅节点**（内置内核已支持 hysteria2 / ss / trojan / vmess / vless）。
</details>

<details>
<summary><b>代理池里显示「可用」，进环境一检测却失败？</b></summary>

免费代理的生命周期是**分钟级**：同步那一刻可用，过几分钟就挂。
本项目对此做了三层兜底：

1. 同步时的「可用」判据已改成**出口 IP 取证**（不再只看能不能连 example.com）；
2. 启动环境时会**实时再验证**，失效自动从池里换一个能用的；
3. 环境里点「检测 IP」失败时，会**当场自动救援**并告诉你换成了哪个。

如果连救援都失败，说明池子整体已死 → 重新同步，或导入订阅。
</details>

<details>
<summary><b>为什么换 IP / 换环境要点好一会儿？</b></summary>

两个必然耗时：内核切换节点后要重新做**出口 IP 取证**（要走完 TLS + HTTPS 请求），浏览器重启本身也要 2~5 秒。
我们已做的优化：节点换之前**并行探活**（内核 `delay` 接口，2s 内出结果）、代理候选**分组并行取证**、取证全部加上限（不会无限等）。
如果仍然很慢，通常是代理本身响应慢——检测页里能看到具体延迟。
</details>

<details>
<summary><b>首次启动提示「未找到 Chrome」？</b></summary>

到「设置 → Chrome 路径」手动指定 `chrome.exe`（例如 `C:\Program Files\Google\Chrome\Application\chrome.exe`），或点「重新探测」。
</details>

<details>
<summary><b>内核起不来 / 订阅导入后没网络？</b></summary>

1. 检查是否有残留的 `mihomo.exe` 占用端口：任务管理器结束它后重试；
2. 看 `controller.log` 里搜 `mihomo`，常见是订阅 YAML 里有非法节点名或非法 DNS 规则（本项目已做兼容清理）；
3. 极端情况下删掉 `mirage-data\proxy-core\` 目录，重新导入订阅。
</details>

---

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/PROJECT_ANALYSIS.md](docs/PROJECT_ANALYSIS.md) | **项目分析**：从 0 到 1 的构造逻辑、分层与模块职责、数据模型、关键取舍、风险清单、演进史 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构与完整运行逻辑（启动链路、代理链路、指纹注入、IPC 设计） |
| [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) | **项目状态总表（交接必读）**：已完成/未完成/做不到/待做/进度/未完成需求 + 关键文件地图 + 接手须知 |
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | 使用教程（含每个界面的操作说明与最佳实践） |
| [docs/MAINTENANCE.md](docs/MAINTENANCE.md) | 维护手册（日志、数据备份、故障排查表、升级与回滚、工作区清理规范） |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 二次开发指南（新增指纹维度/代理源/IPC 的步骤 + 必踩的坑） |
| [docs/RELEASE.md](docs/RELEASE.md) | 发布流程（版本号、打包、冒烟测试、GitHub Release） |
| [docs/FAQ.md](docs/FAQ.md) | 常见问题合集 |
| [DISCLAIMER.md](DISCLAIMER.md) | 免责声明与使用边界（合规、第三方服务、数据、责任限制） |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献指南（分支、提交规范、测试要求） |

---

## 参与开发

```bash
npm test                                        # 单元测试（51 项）
npm run test:relay                              # 本地中继（认证代理）集成测试
npm run test:egress                             # 出口 IP 取证"必须有返回"回归测试
npm run test:sources                            # 代理源巡检测试
npm run test:channel                            # 一环境一通道端到端
npm run test:chrome                             # 真实 Chrome 端到端（需要本机 Chrome）

node tests/integration/test-region-tagging.js   # 地区标注（真实网络，含多源兜底）
npx electron scripts/verify-secrets.js          # 凭据加密（真实 DPAPI，10 项断言）
node scripts/capture-screenshots.js --debug 9225 --panel <检测面板端口>   # 重新生成 README 截图（页面层自动脱敏）
```

提交前请确保 `npm test` 全绿，并阅读 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) 的「必踩的坑」章节。

---

## 免责声明

本项目仅用于**技术研究、隐私保护、跨区域业务测试**；请遵守你所在地区的法律法规以及目标网站的服务条款；免费代理来自公开渠道、安全性未知，**不要用它们登录重要账号**；使用本项目造成的任何后果由使用者自行承担。

完整条款（性质定位、禁止用途、第三方组件风险、数据与隐私、风险提示、无担保与责任限制）见 **[DISCLAIMER.md](DISCLAIMER.md)**。

---

## License

[MIT](LICENSE) © 2026
