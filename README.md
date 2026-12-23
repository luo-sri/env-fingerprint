# 指纹环境浏览器 —— 免费 · 不限环境数量 · 高自定义的多账号指纹隔离浏览器

![version](https://img.shields.io/badge/version-2.6.0-blue)
![platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D6)
![electron](https://img.shields.io/badge/Electron-43-47848F)
![kernel](https://img.shields.io/badge/mihomo-内置代理内核-FF6B35)
![license](https://img.shields.io/badge/license-MIT-green)

> **免费开源（MIT）· 环境数量不设上限 · 代理源/机场不绑定 · 功能不阉割 · 数据全本地**
> 一句话：**一个环境 = 一个独立进程 + 一份独立指纹 + 一个独立出口 IP + 一套完全独立的 Cookie / 书签 / 无痕会话**。

<p align="center">
  <img src="assets/architecture.svg" alt="整体架构" width="880">
</p>

<p align="center">
  <img src="assets/screenshots/01-profiles.png" alt="环境列表" width="420">
  <img src="assets/screenshots/04-proxy-pool.png" alt="IP 代理池" width="420">
</p>

> 所有截图均来自真实运行界面；图中的 **IP、机器码、显卡型号、指纹哈希** 已自动脱敏（详见 [界面预览](#界面预览)）。

---

## 为什么选择我们（对比常见商业指纹浏览器）

我们做的是**你能完全掌控的本地指纹隔离浏览器**，不是按账号/环境数按月收费的订阅服务：

| 对比维度 | 部分商业指纹浏览器（常见套餐模式） | 指纹环境浏览器（本项目） |
|---|---|---|
| **价格与授权** | 免费版常限环境数 / 限成员数，高级功能按套餐解锁 | **MIT 开源、完全免费**，无账号登录、无激活码、无订阅墙 |
| **环境数量** | 套餐限制环境槽位，扩槽需付费 | **不设环境数量上限**（只受你本机磁盘与内存约束） |
| **代理自由度** | 部分绑定指定代理商城或要求特定格式 | **自由导入任意 Clash YAML / 节点链接 / 订阅地址**，也可同步 **34 个免费代理源**；不绑定任何机场 |
| **浏览器完整度** | 有些为了伪装砍掉或改造浏览器原生能力 | **完整多标签页、独立无痕标签、收藏栏、后退/前进/刷新、地址栏、快捷键**全部保留；`target=_blank` 在同一环境内开新标签 |
| **环境隔离强度** | 同进程多上下文或共享浏览器实例 | **每环境独立浏览器进程 + 独立 `userData` 数据目录 + 独立内核监听端口（41xxx）+ 独立节点组** |
| **指纹注入可靠性** | 依赖外部注入时机，新标签/跨域跳转偶发漏注入 | **原生 preload 主世界预注入（`fp-preload`）**：首屏、新标签、无痕标签、iframe、跨进程导航在页面任何脚本执行前生效，另叠加 CDP 网络层 Client Hints |
| **配置与隐私** | 配置可能上传厂商云端同步 | **全部数据保存在你自己的电脑上**；代理密码、订阅敏感参数落盘 **Windows DPAPI 加密**（`safeStorage`）；订阅记录仅存脱敏串 |
| **出问题可自救** | 客服工单排队 | 内置「**一键修复运行配置**」（保留你的环境/订阅/代理池）+ 自检检测页 + 开源代码可自行审计 |

> 我们不黑任何具体品牌——上述左列是行业常见套餐限制模式；如果你需要的是**无限环境 + 零订阅费 + 数据不出本机**，本项目就是为此而生。

---

## 目录

- [核心特性](#核心特性)
- [界面预览](#界面预览)
- [快速开始与安装说明](#快速开始与安装说明)
- [升级、重装、卸载与数据安全](#升级重装卸载与数据安全)
- [工作原理与目录结构](#工作原理与目录结构)
- [数据存放位置](#数据存放位置)
- [常见问题](#常见问题)
- [联系客服与反馈](#联系客服与反馈)
- [文档索引](#文档索引)
- [参与开发](#参与开发)
- [免责声明](#免责声明)

---

## 核心特性

### 🧭 环境隔离与浏览器完整度（该有的功能一个不少）
- **独立环境浏览器进程**：每个环境启动本应用内置 Chromium 内核的独立进程，使用应用自己的图标与独立 `userData` 目录，不依赖也不污染系统 Chrome；删除环境自动关闭进程并清理其数据目录。
- **正常浏览器的完整交互**：
  - 顶部多标签栏（`+` 新建标签 / 点击切换 / `×` 关闭 / `Ctrl+T`、`Ctrl+W`），新标签打开独立的新标签页（带快捷入口与搜索框）；
  - **独立无痕标签**（`🕶 无痕` 或 `Ctrl+Shift+N`）：使用内存会话，**同样继承本环境专属代理出口 IP、WebRTC 防泄漏策略与指纹伪装**，关闭标签即清除 Cookie/缓存，不写盘；
  - **收藏栏**：`☆` 一键收藏当前页（`Ctrl+D`）到本环境专属收藏栏、点击打开、`×` 移除，持久化到本环境目录；
  - 地址栏可直接改网址/搜索、后退/前进/刷新、快捷键 `Ctrl+L` / `F5` / `Alt+←` / `Alt+→`；关闭最后一个标签正常退出窗口。
- **全维度设备指纹**：UA、Client Hints、platform、CPU 核数、deviceMemory、屏幕/DPR、WebGL 厂商与渲染器、Canvas 噪声、音频指纹、时区、语言、字体、WebRTC、`webdriver=false` 等。
- **时区跟随代理、语言跟随界面**：时区默认跟随出口 IP 所在地区；语言不再乱随代理跳成繁体，新环境默认语言跟随「设置 → 常规 → 界面语言」。
- **热切换与随机换环境**：支持热切换指纹、克隆环境、一次性无痕环境（关闭即销毁整个环境数据目录）。

### 🌐 代理与订阅（内置内核，自由度高）
- **一环境一独立 IP 通道**：内置 mihomo（Clash Meta）内核，直接消费订阅 YAML（hysteria2 / vless / vmess / ss / trojan 等），**无需安装或开启 Clash Verge 等外部客户端**。
- **全量逐节点导入**：订阅解析出多少真实节点就入库多少（自动剔除“剩余流量/套餐到期”等伪节点信息项），**每个节点单独一条代理记录**，选环境代理时能精确指定到某一个节点；代理池分开显示「订阅节点」与「聚合入口」数量。
- **自选或机选换 IP**：点击卡片「换 IP」或详情页「换 IP / 选节点」会弹出节点选择窗口——既支持按名称/地区搜索后**自己挑节点**，也支持「🎲 随机更换可用 IP」；详情页保留唯一的换 IP 入口并内置「▶ 启动环境」按钮。
- **代理池清理与重置**：
  - 「🧹 清理失效 IP」一键移除检测失败、被标记失效或连续不可用的代理；
  - 原「重置」改为「🗑 清空代理」，确认后直接清空当前代理池（需要免费 IP 时再点「同步代理」即可）。
- **禁止静默换节点与防直连红线**：指定节点失效时不偷偷换成别的节点（尤其不会偷换成免费代理导致地区漂移），弹出候选让你确认；只要启用代理，取不到出口 IP 或出口 IP 等于本机真实 IP 就拒绝启动并关闭浏览器。
- **认证代理自动补认证**：内置本地中继与 `Fetch` 域协同处理需要账号密码的上游代理。

### 🖥 界面、窗口与个性化
- **默认窗口化**：主窗口默认非全屏（约 1180×760，按工作区自动收敛并记忆普通窗口尺寸），各板块随窗口大小自适应。
- **三态主题快捷按钮**：右上角主题按钮图标随主题实时变化——亮色太阳、暗色月亮、跟随系统显示器图标。
- **界面语言真实生效**：常规页的「界面语言」支持简中 / 繁中 / 英 / 日 / 韩 / 德 / 法 / 西 / 俄，切换即时更新界面文案，新建环境默认语言同步跟随。
- **关闭行为可定制**：首次点右上角 `×` 弹窗让你选「最小化到后台」或「彻底退出应用」，可勾选「后续不再询问」（不勾选则每次询问）；也可在设置 → 常规中直接修改。
- **订阅提示可关闭且不再打扰**：IP 代理池顶部的「当前没有导入订阅，正在使用免费代理」提示支持点 `×` 关闭——关闭后同版本重启不再出现，只有版本更新或重装后才重新提醒。
- **官方站点图标检测页**：检测页「海外站点连通性」与「快捷导航」的图标经环境代理抓取站点 `<link rel="icon">` 声明的官方图标或 `/favicon.ico`（含 ico/png/svg/webp 魔数校验与本地 90 天缓存），不再显示自定义字母文字图标。

### 🛠 自救与客服
- **内核防误关**：设置里不再提供可被误点的「停止内核」按钮，只保留「重启 / 启动内核」；内核启动配置做了 YAML 序列缩进归一化，杜绝因订阅分组缩进不一致导致 `yaml: line N` 解析失败、重启或重装也恢复不了的问题。
- **一键修复运行配置**：设置 → 环境浏览器 →「🛠 一键修复」，执行前先弹窗告知影响范围并征得确认；只清理系统代理残留、运行缓存与内核临时配置并重建内核，**不动你的环境列表、指纹、订阅与代理池**。
- **联系客服子页**：设置 →「联系客服」直接展示客服 QQ 与处理时效（3-7 个工作日），一键复制 QQ 号。

---

## 界面预览

> 截图取自 **v2.6.0** 真实运行界面（已导入 45 节点测试订阅、指定节点真实生效）。按隐私要求，图中的 **出口 IP / 本机 IP / 机器码 / 显卡型号 / Canvas 哈希** 已全部脱敏。

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/01-profiles.png" alt="环境列表"><br><sub><b>环境列表</b>：卡片展示机器码、时区、UA、代理方式与状态；一键启动 / 换 IP（弹窗自选或随机）/ 换环境 / 详情</sub></td>
    <td width="50%"><img src="assets/screenshots/02-detail.png" alt="环境详情"><br><sub><b>环境详情</b>：去重后的换 IP 入口 + 启动环境按钮，代理通道信息与指纹全维度明细</sub></td>
  </tr>
  <tr>
    <td><img src="assets/screenshots/03-new-wizard.png" alt="新建环境"><br><sub><b>新建环境向导</b>：名称、模板、时区、语言（默认跟随应用界面语言）、代理方式（AI 自动 / 指定代理池节点 / 手动）与分组</sub></td>
    <td><img src="assets/screenshots/04-proxy-pool.png" alt="IP 代理池"><br><sub><b>IP 代理池</b>：订阅 45 个节点逐条入库，清理失效 IP、清空代理、单条检测、来源/地区/状态筛选</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="assets/screenshots/05-detection.png" alt="环境检测页" width="860"><br><sub><b>环境浏览器与检测页</b>（启动环境实拍：顶部标签页 + 无痕 + 地址栏 + 收藏栏，下方自动打开检测页）：代理链路、出口 IP 一致性、海外站点与快捷导航官方公开图标、9/9 海外站点全通（IP 已脱敏）</sub></td>
  </tr>
</table>

---

## 快速开始与安装说明

### 普通用户（推荐直接下载安装包）

到 [GitHub Releases](https://github.com/luo-sri/env-fingerprint/releases) 下载最新 `v2.6.0`：

| Release 附件（英文文件名，避免非 ASCII 被平台清洗） | 本地构建对应中文名 | 说明 |
|---|---|---|
| `browser-env-fingerprint-Setup-2.6.0.exe` | `指纹环境浏览器-安装包-2.6.0.exe` | **推荐**。NSIS 安装包：可选安装目录、自动清理旧版失效快捷方式、带卸载数据选择 |
| `browser-env-fingerprint-Portable-2.6.0.exe` | `指纹环境浏览器-便携版-2.6.0.exe` | 免安装便携版，双击即用 |

**安装权限与安全提示（请务必先看，诚实透明）**：
1. **不再弹 UAC 管理员提权框**：本应用采用当前用户安装（`perMachine:false`、`allowElevation:false`、`requestedExecutionLevel:asInvoker`），安装、升级、应用内更新全程以普通用户权限运行。
2. **关于 Windows SmartScreen（微软 Defender SmartScreen）蓝色提示**：去除了 UAC 提权并不等于拥有商业代码签名证书。由于本项目免费开源、**未购买 OV/EV 代码签名证书**（年费数千元且需企业主体审核），通过浏览器首次下载 exe 时，Windows SmartScreen 仍可能基于“未知发布者信誉”弹出「Windows 已保护你的电脑」。
   - 处理方法：点击 **「更多信息」→「仍要运行」**（仅首次下载运行需要，安装与应用内更新不再触发管理员提权）。
   - 信任校验：每个 Release 说明均附带安装包 **SHA-256 哈希**，可在 PowerShell 执行 `Get-FileHash <下载文件> -Algorithm SHA256` 核对与官方构建完全一致。
   - 应用内更新由程序直接通过 GitHub API/镜像下载安装包并静默升级（不经浏览器下载标记），也不会影响已有配置。

### 三步上手

1. **导入代理**：打开「设置 → IP 代理池 → 导入订阅」，粘贴你的订阅链接（或选「粘贴订阅内容」导入 YAML / 分享链接）。识别出 45 个节点就会把 45 个节点全部导入。
2. **新建环境**：点「+ 新建环境」，代理方式可选 AI 自动分配或指定订阅节点。
3. **启动并验证**：点卡片「启动」（或详情页「▶ 启动环境」）→ 自动打开环境检测页 → 确认出口 IP 为节点地区 IP、时区一致、海外站点连通性与官方图标正常。

### 开发者源码运行

```bash
git clone https://github.com/luo-sri/env-fingerprint.git
cd env-fingerprint
npm install          # 已配置 npmmirror 镜像
npm run fetch:mihomo # 下载内置 mihomo 内核与 geodata（不进 git）
npm start
```

---

## 升级、重装、卸载与数据安全

| 场景 | 行为 |
|---|---|
| **新版本覆盖安装 / 重装** | 安装初始化阶段只读备份各历史版本目录下的 `*.json*` 配置与 `proxy-core/subscription.yaml`；安装后自动合并恢复；自动清除桌面与开始菜单中旧品牌名（`浏览器环境指纹插件*.lnk`）的失效快捷方式，刷新为指向新安装目录的 `指纹环境浏览器.lnk` |
| **应用内一键更新** | 以 `/S` 静默方式安装新版本，不带任何删除用户数据参数，同时享受上述配置备份与恢复双保险 |
| **运行 Windows 卸载程序** | 自定义卸载选项页二选一（默认选中推荐项）：<br>① **仅卸载应用，保留个人数据**（方便下次安装继续使用）<br>② **同时删除全部个人数据**<br>只有明确选择②才会删除本应用专属 AppData 目录，绝不触碰系统目录或其他软件数据 |
| **应用内主动卸载** | 设置 → 关于 →「卸载本应用」：可勾选“完整卸载（含个人数据）”，点击并确认后自动退出应用并启动卸载程序执行对应模式 |
| **静默参数支持** | `/S /KEEPUSERDATA` 保留个人数据；`/S /DELETEUSERDATA` 删除个人数据（仅命令行显式传入时生效） |

---

## 工作原理与目录结构

```
点「启动」
  → prepareProxy：订阅/模式判定 → ensureChannel 为该环境分配专属 listener 端口（41xxx）+ 专属节点组
  → 内核出口 IP 取证（CONNECT → TLS → 真实 HTTPS GET 回显 IP）；不符预期不静默换节点，弹候选让用户决定
  → EnvBrowserLauncher 启动独立环境浏览器进程（--env-browser --env-config=... --proxy-server=...）
  → fp-preload 在每个文档主世界最前端注入指纹脚本（含 iframe / 无痕 / 新标签）
  → CDP 叠加 Network.setUserAgentOverride（UA-CH Client Hints）与持续 WS 会话
  → 浏览器内二次取证出口 IP 与指纹校验 → 打开环境检测页
```

关键目录：

```
src/
├── controller/        # 主进程：main.js / cdp-client.js / proxy-core.js / proxy-channel.js /
│                      # proxy-relay.js / subscription.js / egress.js / favicon-cache.js /
│                      # env-browser-launcher.js / updater.js / store.js / secrets.js
├── browser/           # 独立环境浏览器进程：env-browser.js / env-browser.html /
│                      # env-browser-preload.js / env-newtab.html / fp-preload.js
├── shared/            # 指纹引擎：fp-data.js / fp-gen.js / fp-script.js
└── ui/                # 控制器界面（index.html/css/js、i18n.js）与检测页（fp-panel.html）
resources/             # 内置 mihomo 内核资源与 NSIS 自定义脚本 installer.nsh
tests/                 # 单元测试与集成测试
```

---

## 数据存放位置

默认数据根目录：`%APPDATA%\指纹环境浏览器\mirage-data\`（若旧版 `%APPDATA%\浏览器环境指纹插件\mirage-data` 存在且新目录尚未建立，会自动沿用旧目录不丢配置）。

| 内容 | 路径 |
|---|---|
| 环境配置 / 代理池 / 设置 | `profiles.json` / `proxypool.json` / `settings.json`（同目录 `.bak` 自动写前备份 + 损坏自愈） |
| 运行日志 | `controller.log` |
| 各环境浏览器数据与收藏 | `env-browsers\<环境ID>\`（含本环境 `bookmarks.json`） |
| 站点官方图标缓存 | `favicon-cache\` |
| 内核工作配置与订阅原文 | `proxy-core\subscription.yaml`（注意：此文件包含订阅节点信息，**不要上传到公开仓库或群聊**） |

> 迁移到新电脑：退出应用后整体复制 `mirage-data` 目录即可（`env-browsers` 缓存体积大，可按需精简）。

---

## 常见问题

<details>
<summary><b>订阅明明显示可用，为什么指定节点后提示 IP 不可用或没走节点？</b></summary>

v2.6.0 已修复该类链路的三个根因：
1. 订阅 YAML 分组缩进不一致导致 mihomo 启动失败（`did not find expected key`），重装后旧配置又触发同样错误 → 现已统一块内序列缩进为 2 空格并做单测覆盖；
2. 全新数据目录下 `proxy-core/` 目录不存在就写 `subscription.yaml` 导致文件未落盘，环境退化成普通明文代理（连到默认混合端口而非所选节点）→ 现已先建目录并校验落盘；
3. 内核启动失败抛异常被外层吞成导入失败 → 现在节点入库与内核启动解耦，且导入后按内核实际加载清单逐节点入库。

若个别节点本身暂时拥塞，请点「换 IP」在弹窗里换同地区的其他节点（不会偷偷替你切到免费代理）。
</details>

<details>
<summary><b>为什么新建环境有时语言变成繁体或外语？</b></summary>

旧版「默认语言」被误解为环境语言或随机语言池。现在设置里的选项明确为「界面语言」；新建环境未单独指定语言时直接跟随界面语言（默认简体中文 `zh-CN`）。
</details>

<details>
<summary><b>无痕标签会不会还是本机 IP？</b></summary>

不会。每个环境浏览器进程启动时带 `--proxy-server` 进程级参数，无痕标签的内存 `session` 也会显式 `setProxy` 并 **await 代理设置完成后才发起首次加载**，同时禁用非代理 UDP（WebRTC 防泄漏）。关闭无痕标签即清理存储数据。
</details>

<details>
<summary><b>用了海外代理，为什么打不开 Google / ChatGPT？</b></summary>

看检测页的「海外站点连通性」：如果通用网站通、海外全红，通常是节点是“直连/回国中转”类型或线路被封。本项目会拒绝出口 IP 等于本机 IP 的直连型节点，但免费代理本身大多只能国内多开、无法稳定翻墙——请使用你自己的海外机场订阅。
</details>

---

## 联系客服与反馈

- **客服 QQ**：`2831392974`（应用内：设置 → 联系客服 → 一键复制）
- **处理时长**：一般在 **3 - 7 个工作日** 内响应并处理，请耐心等待。
- 反馈时建议附上：问题现象、操作步骤、应用版本号（标题栏可见）与报错截图。

---

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/RELEASE_NOTES_2.6.0.md](docs/RELEASE_NOTES_2.6.0.md) | 本次 20 项需求逐条修复与验证报告 |
| [docs/PROJECT_CHANGELOG.md](docs/PROJECT_CHANGELOG.md) | 完整变更日志（含根因说明） |
| [docs/PROJECT_PROGRESS_LOG.md](docs/PROJECT_PROGRESS_LOG.md) | 项目进度与执行记录日志 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构与完整运行逻辑 |
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | 使用教程 |
| [docs/MAINTENANCE.md](docs/MAINTENANCE.md) | 维护手册（日志、备份、升级与回滚） |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 二次开发指南 |
| [docs/RELEASE.md](docs/RELEASE.md) | 发布流程说明 |
| [DISCLAIMER.md](DISCLAIMER.md) | 免责声明与使用边界 |

---

## 参与开发

```bash
npm test              # 单元测试（109 项）
npm run test:relay    # 本地中继集成测试
npm run test:egress   # 出口 IP 取证回归测试
npm run build:win     # 打包 Windows 安装包与便携版到 dist/
```

提交前请确保 `npm test` 全绿，并阅读 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) 的「必踩的坑」章节。

---

## 免责声明

本项目仅用于**技术研究、隐私保护、跨区域业务测试**；请遵守你所在地区的法律法规以及目标网站的服务条款；免费代理来自公开渠道、安全性未知，**不要用它们登录重要账号**；使用本项目造成的任何后果由使用者自行承担。

完整条款见 **[DISCLAIMER.md](DISCLAIMER.md)**。

---

## License

[MIT](LICENSE) © 2026 Browser Env Fingerprint Plugin contributors
