# 指纹环境浏览器

![version](https://img.shields.io/badge/version-3.2.0-blue)
![platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D6)
![browser](https://img.shields.io/badge/browser-Google%20Chrome-4285F4)
![kernel](https://img.shields.io/badge/mihomo-内置代理内核-FF6B35)
![license](https://img.shields.io/badge/license-MIT-green)

基于**原生 Google Chrome 独立实例**的开源多环境指纹与代理隔离工具（MIT 开源、不限环境数量、不绑定代理供应商、全部数据保存在本地）。

每个环境卡片对应一台独立的 Chrome 浏览器：独立的浏览器进程、独立的 `--user-data-dir` 数据目录、独立的代理出口 IP 与独立的设备指纹。浏览体验、扩展生态、书签收藏、下载管理与快捷键均与官方 Google Chrome 一致。

<p align="center">
  <img src="assets/architecture.svg" alt="整体架构" width="880">
</p>

## 界面预览

> 以下截图来自真实运行界面（隔离演示数据生成），图中的出口 IP、本机 IP、代理地址、机器码、显卡型号与指纹哈希均已脱敏。

| 环境列表 | 环境详情 |
|---|---|
| <img src="assets/screenshots/01-profiles.png" alt="环境列表"><br><sub>环境列表：一卡一环境，展示时区、语言、UA 与代理状态，支持启动、换 IP、换环境与详情查看</sub> | <img src="assets/screenshots/02-detail.png" alt="环境详情"><br><sub>环境详情：代理通道状态、换 IP / 选节点入口与指纹参数明细</sub> |

| 新建环境 | 代理池管理 |
|---|---|
| <img src="assets/screenshots/03-new-wizard.png" alt="新建环境"><br><sub>新建环境向导：配置名称、时区模板、语言、代理方式与分组</sub> | <img src="assets/screenshots/04-proxy-pool.png" alt="代理池管理"><br><sub>IP 代理池：订阅节点与免费代理分类管理、失效清理、批量测试</sub> |

<p align="center">
  <img src="assets/screenshots/05-detection.png" alt="IP 环境检测页" width="960">
</p>

> **IP 环境检测首页**：环境启动后自动在原生 Chrome 中打开检测页，展示代理链路、出口 IP 一致性、连通性测试、站点官方图标与设备指纹参数。

---

## 目录

- [核心功能](#核心功能)
- [下载与安装](#下载与安装)
- [快速上手](#快速上手)
- [升级、卸载与数据安全](#升级卸载与数据安全)
- [工作原理与目录结构](#工作原理与目录结构)
- [数据存放位置](#数据存放位置)
- [常见问题](#常见问题)
- [文档与二次开发](#文档与二次开发)
- [支持与反馈](#支持与反馈)
- [免责声明](#免责声明)

---

## 核心功能

### 原生 Chrome 独立环境

- **一个环境 = 一个原生 Google Chrome 实例**：直接启动本机安装的 Google Chrome，使用完整原生界面与全部原生能力（多标签页、多窗口、书签栏、扩展管理、下载管理、密码管理、开发者工具与全部系统快捷键），不套用自绘浏览器外壳。
- **进程与数据强隔离**：每个环境使用独立的 `--user-data-dir`（`chrome-profiles/<环境ID>`）与独立进程，Cookie、缓存、LocalStorage、书签、扩展与登录态互不共享。不同环境可同时运行并互不影响，删除环境时自动关闭对应 Chrome 进程并清理其数据目录。
- **独立任务栏图标（零闪现 + 跨身份持久保持 + 脱离主程序常驻守护 + 防回退）**：环境浏览器窗口在 Windows 任务栏显示本应用图标。启动时先以隐藏状态创建主窗口、写入应用图标后再显示；同时为每个环境窗口写入独立的 AppUserModelID 与 RelaunchIconResource。隐藏启动器、应用内看护与**独立无窗口图标守护程序**（首次同步后写入当前用户 `HKCU` 开机自启，免 UAC，卸载时自动移除自启与后台进程）统一按「图标戳 + 句柄有效性」协调：不再跨进程反复争抢 WM_SETICON，也不会在持有者退出后留下失效图标（避免任务栏偶发变回默认黑图标）；应用窗口/托盘统一用 NativeImage 加载图标，应用 AUMID 与安装快捷方式 AUMID 对齐。即使不打开本应用，直接双击运行环境数据目录里的 `chrome.exe` 或环境目录内的 `环境浏览器.lnk` 快捷方式，任务栏同样显示本应用图标并保持独立 AUMID 分组。
- **默认免登录收藏与书签栏展开**：默认使用免登录的本地 `Default` Profile（无需登录 Google 账号即可直接用星标收藏网站与本地功能），自动展开书签栏，首次收藏默认落入「书签栏」目录；同时抑制 Chrome 工具栏「登录 Chrome？」等登录推广提示，用户仍可自主选择手动登录。
- **自动打开 IP 检测首页**：启动后自动打开内置的 IP 与指纹检测页（本地回环 HTTP 服务提供，绕过代理直连，确保面板自身始终可达）；环境已在运行时再次点击「启动」会将该窗口聚焦到前台，不重复创建进程。

### 指纹伪装与注入

- **30+ 项一致性指纹**：User-Agent、Client Hints（网络层 `Sec-CH-UA-*` + `navigator.userAgentData` 高熵值）、platform、CPU 核数、内存、屏幕/可用分辨率/DPR/外框与多屏属性、WebGL 厂商与渲染器、WebGPU 适配器（与 WebGL 指向同一显卡的 PCI ID/架构/型号）、Canvas 与 OffscreenCanvas 确定性噪声、AudioContext、WebGL `readPixels` 微噪声、时区、语言与 `Intl` 默认区域、媒体设备、语音列表、存储配额、电池、网络信息、插件/MIME 类型、`navigator.webdriver` 与 WebRTC 防泄漏策略。
- **文档脚本执行前注入**：采用 CDP `Target.setAutoAttach`（`waitForDebuggerOnStart: true`、flatten 会话常驻）在目标渲染上下文暂停阶段注册脚本、UA 覆盖与 `Emulation.setTimezoneOverride` / `setLocaleOverride` 内核级时区/区域覆盖，随后放行执行。对新标签页、跨站跳转与 iframe 均生效，避免首帧未注入或注入后整页重刷。
- **Worker 与跨域 iframe 同步注入**：页面级 `Target.setAutoAttach` 接管 Dedicated Worker、Shared Worker 与 OOPIF（跨站 iframe），在 Worker 启动暂停阶段注入 Worker 专用脚本，使 Worker/OffscreenCanvas 内的 `navigator`、时区、语言与主页面保持一致。
- **指纹体检**：详情页「🩺 指纹体检」对运行中的环境实时采集 30+ 项真实可见特征并与环境配置逐项比对，输出 0–100 评分、不一致项与跳过项；检测页同步展示 WebGPU、Intl 区域、UA-CH、Audio 指纹、语音/媒体设备数量与 WebRTC 泄漏检查。
- **IP 纯净性评分（v3.1）**：环境检测页新增「IP 纯净性评分」板块，聚合 ipinfo、proxycheck、Shodan InternetDB、ipwho.is 四个公开 IP 情报源，从网络类型（住宅/商业/移动/机房/VPN/代理/Tor）、风险与信誉、开放端口暴露、IP 与浏览器环境的时区/语言一致性四个维度计算 0–100 分，给出等级、分项条、风险标签与改进建议；异步加载不阻塞出口 IP 与连通性检测首屏，原始情报按 IP 缓存 10 分钟，支持一键重测（绕过缓存）。
- **时区与语言策略**：时区默认跟随代理出口 IP 所在地区；新建环境语言默认跟随应用界面语言，也可在创建时单独指定。
- **指纹热切换**：支持不关闭 Chrome 更新指纹配置（重连 CDP 并刷新当前文档），以及「一键换环境」生成全新种子与机器码。

### 环境管理、迁移与安全（v3.0）

- **批量管理**：环境卡片支持勾选与「全选当前筛选」，可批量启动、批量关闭、仅导出所选环境；搜索覆盖名称、分组、备注、机器码、节点、地区与出口 IP。
- **备份与迁移（`.miragebak`）**：可导出全部或已选环境的配置（名称、分组、备注、指纹种子、代理配置与可选代理池）；支持口令加密（scrypt + AES-256-GCM，随机 salt/IV 与完整性认证）。备份不包含 Cookie、缓存与任何明文代理密码，导入时始终创建新环境、不覆盖现有环境。
- **Cookie 导入导出与清除**：运行中的环境可通过「环境工具」导出通用 Cookie JSON（兼容常见 Cookie 扩展字段），在另一环境导入迁移登录态，或一键清除本环境全部 Cookie；导入时严格校验域名、路径、SameSite 与过期时间。
- **复制环境**：一键复制代理、分组、选项与备注，同时生成全新的种子、机器码与指纹（不复用原身份）。
- **多环境统一管理窗口（v3.2）**：同时启动多个环境或已有环境在运行时，弹窗选择「独立窗口」或「统一窗口管理」，可勾选记住选择（设置 → 常规 可随时修改）。单个环境始终以独立窗口启动；启动第二个环境时才把已运行窗口一起合并进统一管理器窗口：左侧环境栏（搜索、点击切换、× 关闭、当前高亮、环境间分隔线、可折叠为仅首字图标、底部 GitHub 仓库入口点击跳转默认浏览器），右侧为嵌入的原生 Chrome 窗口（保留标签栏/地址栏/书签栏，仅遮住 Chrome 自绘的最小化/最大化/关闭按钮且不可点击；圆角边框卡片式舞台与侧栏协调统一）。
- **统一窗口体验细节**：新环境在屏幕外隐藏启动并在 Chrome 首次显示前预嵌入管理器，无独立窗口闪现；嵌入窗口固定不可拖动（宿主周期校正 + 取消移动循环），遮罩持久置顶随窗口缩放贴合；切换环境后键盘焦点真正交给 Chrome（Ctrl+C 等复制/快捷键正常）；环境内新建窗口（Ctrl+N 与 Ctrl+Shift+N 无痕窗口）自动并入管理器为「环境名 · 无痕 / 新窗口」附加条目，应用内无痕环境在管理器打开时同样并入；任务栏只显示一个管理器窗口；每个环境仍是独立进程、独立指纹与代理，合并/切换/还原全程不刷新页面、不丢登录态；关闭到只剩最后一个环境/窗口时自动还原为独立顶层窗口并恢复三个按钮。关闭管理器窗口时弹窗选择：退出全部环境 / 最小化到后台 / 仅关闭当前环境 / 取消。
- **顶部打赏入口**：主界面 GitHub 图标左侧提供「打赏」按钮，弹窗感谢支持并说明 Star 收藏也是精神食粮，内置微信 / 支付宝收款码（`assets/donate-wechat.png`、`assets/donate-alipay.png`；若替换或移除图片会自动切换为占位样式）。
- **开发模式任务栏图标一致**：未打包直接以 electron.exe 运行时，应用会在后台写入一条带相同 AppUserModelID 与应用图标的开始菜单快捷方式，任务栏按该标识解析到应用图标，不再回退为 Electron 默认黑色图标（安装版/便携版仍由安装器写入快捷方式，exe 内嵌应用图标）。
- **连通性测试站点**：按综合使用热度排序，包含 Google、YouTube、Facebook、亚马逊、TikTok、百度（基础参考站点）、ChatGPT、X、Microsoft、Bing、GitHub、Cloudflare、1688国际站、DeepSeek；已移除 Wikipedia、Netflix、Instagram。
- **安全加固**：检测页本机 HTTP 服务增加 Host / `Sec-Fetch-Site` / Origin 同源校验与代理端口白名单，拒绝恶意网页借道访问本地接口；控制器界面启用 CSP、渲染沙箱、禁止外部导航与新窗口；应用内更新下载完成后校验文件大小与 GitHub Release 公布的 SHA-256（digest）。

### 代理与订阅（内置 mihomo 内核）

- **无需外部代理客户端**：内置 mihomo（Clash Meta）内核直接消费订阅 YAML（hysteria2 / vless / vmess / ss / trojan 等协议），自动处理规则分组与 geo 数据。
- **一环境一独立出口**：为每个环境分配独立的内核监听端口（41000–42999）与独立节点组，切换环境 A 的节点不影响环境 B。
- **逐节点管理与自选/随机换 IP**：订阅节点逐条入库；点击「换 IP」可弹出节点选择器，按名称或地区搜索后自选节点，或一键随机更换为可用节点。
- **禁止静默降级**：指定节点或手动代理失效时返回候选列表由用户确认，绝不自动替换为其他免费代理；只要启用了代理，取不到出口 IP 或出口 IP 与本机真实公网 IP 相同时，拒绝启动并关闭浏览器，避免真实 IP 暴露。
- **多协议手动代理与代理池维护**：手动添加/编辑代理支持 `http`、`https`、`socks5`、`socks5h`、`socks4`、`socks4a` 六种协议（支持粘贴 `协议://用户:密码@地址:端口` 一键识别回填、协议选择说明与测试连接失败原因提示）；HTTPS 代理先 TLS 连接再 CONNECT，SOCKS4/4a 原生握手，认证、HTTPS 与需保远程 DNS 语义的协议由本地中继自动补全凭据；保存时原子写库并自动复位筛选条件确保条目立即可见。支持「清理失效 IP」「清空代理」、地区补全与健康维护，后台批量测速不会覆盖新添加的代理。

### 安全、界面与运维

- **凭据本地加密**：代理密码与订阅链接中的敏感参数通过 Windows DPAPI（Electron `safeStorage`）加密落盘；订阅地址仅保存脱敏摘要；配置写入前自动备份并支持损坏自愈。
- **个性化设置**：支持中文（简/繁）、英、日、韩等多语言界面切换；浅色、深色、跟随系统三态主题；关闭窗口行为可选（每次询问 / 最小化到托盘 / 直接退出）。
- **运行配置修复**：设置 →「环境浏览器 → 一键修复」可在保留环境列表、订阅与代理池的前提下，重置默认运行参数并重启内核。

---

## 下载与安装

### 系统要求

- **操作系统**：Windows 10 / Windows 11（x64）。
- **浏览器依赖**：本机需安装 **Google Chrome**（[官方下载页](https://www.google.com/chrome/)）。应用会自动从注册表或默认安装路径查找 Chrome；如安装在非标准位置，可在「设置 → 环境浏览器 → 选择 Chrome 路径」手动指定 `chrome.exe`。

### 下载安装包

前往 [GitHub Releases](https://github.com/luo-sri/env-fingerprint/releases) 下载最新版本（`v3.1.0`）：

| Release 附件（英文文件名） | 本地构建产物（中文文件名） | 说明 |
|---|---|---|
| `browser-env-fingerprint-Setup-3.1.0.exe` | `指纹环境浏览器-安装包-3.1.0.exe` | NSIS 安装版（推荐）：可选安装目录、自动备份恢复配置、卸载可选是否保留个人数据 |
| `browser-env-fingerprint-Portable-3.1.0.exe` | `指纹环境浏览器-便携版-3.1.0.exe` | 免安装便携版，双击直接运行 |

> Release 附件统一使用英文文件名（避免平台对非 ASCII 字符的清洗），本地中文名仅供辨认，两者内容一致。

### 权限与 SmartScreen 说明

1. **免 UAC 提权**：安装与覆盖升级以当前普通用户权限执行（主程序、安装包、便携版内嵌清单均为 `asInvoker`），不弹出管理员提权窗口。
2. **关于 SmartScreen 的真实边界**：当前版本未配置付费/受信任代码签名证书，安装包**未做 Authenticode 数字签名**，因此首次从浏览器下载时 Windows SmartScreen 仍可能提示「Windows 已保护你的电脑（未知发布者）」。微软自 2024 年起 OV 与 EV 证书均已无即时信誉豁免，即使购买证书，信誉也需随下载量逐步积累；Azure Artifact Signing 个人版仅限美/加身份。本项目不使用自签名证书冒充受信签名，也不修改下载标记或引导关闭安全软件。
3. **安全核对与放行**：每个 Release 均公布真实计算并核对过的 SHA-256。下载后可在 PowerShell 执行 `Get-FileHash <文件> -Algorithm SHA256` 核对一致，确认文件完整无误后再点击「更多信息」→「仍要运行」。若设备启用了 Windows 11 **Smart App Control（智能应用控制）**，未签名且无信誉的程序可能被直接拦截，需在「Windows 安全中心 → 应用和浏览器控制」中了解该设置（建议谨慎调整系统安全策略）。详见 [Microsoft 关于 SmartScreen 的说明](https://learn.microsoft.com/en-us/windows/apps/smartscreen/overview)。
4. **已内置代码签名就绪流水线**：`npm run build:win` 已接入条件签名构建包装脚本，维护者一旦配置受信任证书（`CSC_LINK` / 证书库指纹 / Azure Artifact Signing），会自动开启强制签名、SHA-256 与 RFC 3161 时间戳，并可用 `npm run verify:win-artifacts -- --expect signed` 自动核验发布产物；详见 [发布流程](docs/RELEASE.md)。
5. **应用内更新**：安装版与便携版支持标题栏版本徽章检查 GitHub Release 更新并自动下载升级，升级过程保留本地配置。

### 从源码运行

```bash
git clone https://github.com/luo-sri/env-fingerprint.git
cd env-fingerprint
npm install
npm run fetch:mihomo   # 下载内置 mihomo 内核与 geodata 资源（不纳入 git）
npm start
```

运行前请确认本机已安装 Google Chrome。

---

## 快速上手

1. **配置代理（可选但推荐用于海外业务）**：进入「IP 代理池 → 导入订阅」，粘贴订阅链接或订阅 YAML 内容。订阅中的节点会逐条导入；未导入订阅时可点击「同步代理」拉取公开免费代理（仅建议用于国内多开）。
2. **新建环境**：点击「+ 新建环境」，设置名称、时区模板（或跟随指纹）、语言、代理方式与分组。
3. **启动并核对检测页**：点击卡片「启动」，等待原生 Chrome 打开并自动进入「IP 环境检测页」，核对出口 IP 是否与节点一致、连通性测试结果是否正常。
4. **环境内自由使用**：在窗口中正常使用原生 Chrome 的所有功能（多开标签、安装扩展、收藏书签等）；按 `Ctrl+Shift+N` 打开的无痕窗口同样走该环境的代理出口。需要切换出口时，回控制器点击「换 IP」（浏览器会自动重启使新出口生效）。

> 从 v2.5.x～v2.6.x 升级的用户：原有环境配置、订阅与代理池全部保留。v2.7.0 起环境改用 Chrome 原生数据目录 `chrome-profiles/<环境ID>`，与旧版内置浏览器目录（`env-browsers`）相互独立，旧目录不会自动删除；旧内置浏览器里的收藏数据不会自动导入 Chrome 书签栏。

---

## 升级、卸载与数据安全

| 场景 | 行为 |
|---|---|
| **覆盖安装 / 应用内更新** | 安装初始化时只读备份历史配置与订阅文件，安装后合并恢复；不删除 `mirage-data` 数据目录 |
| **系统卸载程序卸载** | 默认选中「仅卸载应用，保留个人数据」；也可手动选择「同时删除全部个人数据」或「删除卸载项」（默认不删除个人配置） |
| **应用内卸载** | 「设置 → 关于 → 卸载本应用」提供是否同时删除个人数据的明确选项 |
| **静默参数** | `/S /KEEPUSERDATA`（保留数据）或 `/S /DELETEUSERDATA`（删除本应用专属数据目录，仅显式指定时生效） |

---

## 工作原理与目录结构

### 启动链路

```text
点击「启动」
  → prepareProxy：分配独立 mihomo 监听端口（41xxx）+ 独立节点组（或明文代理通道），并预先取证出口 IP
  → ChromeLauncher：以独立 --user-data-dir（chrome-profiles/<环境ID>）与 --proxy-server 启动原生 Chrome（先打开 about:blank）
  → ChromeIconManager：后台图标看护进程对本环境窗口设置 WM_SETICON，将任务栏图标设为应用图标（仅匹配精确 user-data-dir）
  → CdpClient：通过 Target.setAutoAttach(waitForDebuggerOnStart, flatten) 注册指纹脚本与 UA/Client-Hints 覆盖，保持会话存活
  → 导航至 IP 环境检测页（127.0.0.1:<随机端口>/panel?...，通过 --proxy-bypass-list 直连）
  → 浏览器内出口 IP 二次取证与指纹校验：若出口等于本机真实 IP 或代理失效，关闭浏览器并报错
```

### 代码结构

```text
src/
├── controller/        # Electron 主进程与核心逻辑
│   ├── main.js        # 窗口、IPC、启动流程编排与安全护栏
│   ├── chrome-launcher.js  # 原生 Chrome 定位、版本读取、独立进程启停与代理参数构建
│   ├── chrome-icon.js      # 任务栏图标双层看护（PS watcher + 常驻 WinExe 守护、持久目标与快捷方式）
│   ├── cdp-client.js       # CDP autoAttach 会话注入（页面 / Worker / 跨域 iframe）、UA/时区/区域覆盖、指纹体检与 Cookie 读写
│   ├── proxy-core.js / proxy-channel.js / proxy-relay.js  # mihomo 内核、独立通道与认证中继
│   ├── subscription.js / egress.js / favicon-cache.js     # 订阅解析、出口取证与官方图标缓存
│   ├── manual-proxy.js / proxy-schemes.js(shared)         # 手动代理增删改与 6 协议解析、Chrome 代理参数映射
│   ├── backup.js / cookie-utils.js / panel-guard.js       # 加密备份格式、Cookie 规范化与检测页同源守卫
│   ├── purity.js          # 出口 IP 纯净性评分（四源情报聚合、10 分钟缓存、四维评分与降级）
│   ├── dev-shortcut.js    # 未打包运行为任务栏图标解析补齐同 AUMID 开始菜单快捷方式
│   ├── manager-window.js  # 多环境统一管理窗口（管理器窗口、原生 Chrome 嵌入/切换/关闭/独立化、关闭四选弹窗）
│   ├── window-host.js     # 原生窗口宿主（常驻子进程，attach/detach/resize/show/hide/focus/遮罩）
│   ├── profile-manager.js / store.js / secrets.js         # 环境配置、复制/导入与 DPAPI 加密存储
│   └── updater.js     # GitHub Release 自动更新与更新包 SHA-256 完整性校验
├── ui/                # 控制器界面（index.html/css/js、i18n.js）、检测页（fp-panel.html）与多环境管理侧栏（manager.html/css/js）
└── shared/            # 指纹生成与注入引擎（fp-data.js / fp-gen.js / fp-script.js）与窗口宿主 C# 源码（manager-window-cs.js）
resources/             # 内置 mihomo 资源与 NSIS 自定义安装/卸载脚本
scripts/               # 内核下载、发布推送与 Release 文案检查脚本
tests/                 # 单元测试与端到端集成测试
```

---

## 数据存放位置

默认根目录：`%APPDATA%\指纹环境浏览器\mirage-data\`（兼容旧品牌目录 `%APPDATA%\浏览器环境指纹插件\mirage-data`，仅当新目录不存在时自动沿用）。

| 内容 | 路径 |
|---|---|
| 环境配置 / 代理池 / 设置 | `profiles.json` / `proxypool.json` / `settings.json`（附带 `.bak` 自动备份与损坏自愈） |
| 各环境 Chrome 用户数据目录 | `chrome-profiles\<环境ID>\`（原生 Chrome 配置、Cookie、书签、扩展与缓存） |
| 运行日志 | `controller.log` |
| 运行时辅助组件缓存 | `runtime\`（自动编译缓存的无窗口图标看护脚本与 WinExe 更新执行器；按需重建） |
| 站点官方图标缓存 | `favicon-cache\` |
| 内核订阅原文与运行配置 | `proxy-core\subscription.yaml`（包含节点连接信息，请勿公开或提交到仓库） |

迁移到新电脑：退出应用后整体复制 `mirage-data` 目录即可（`chrome-profiles` 体积较大，可按需精简缓存子目录）。由于配置中的代理密码与订阅参数使用本机 DPAPI 加密，跨 Windows 用户/机器迁移时部分凭据需要重新输入。

---

## 常见问题

<details>
<summary><b>应用内更新完成点重启后不停弹出命令窗口怎么办？</b></summary>

该问题在 v2.8.1 已根治：自动更新不再生成和执行 `.cmd` 批处理脚本，改为使用无控制台窗口的更新执行器（按进程句柄精确等待旧应用退出、校验安装程序退出码成功后再启动应用一次），全程不会弹出命令行或终端窗口。

注意：应用内更新重启时执行的是**旧版本自身的更新程序**。若你正使用 v2.8.0 或更早版本，建议本次直接在本页 Release 下载最新的 `browser-env-fingerprint-Setup-3.1.0.exe` 手动双击覆盖安装一次（个人配置与数据默认保留，手动覆盖安装不经过更新脚本，不会弹命令窗口）；升级到 v2.8.1 及以上版本之后，再使用应用内「检查更新 → 立即重启并完成更新」即全程无命令窗口。
</details>

<details>
<summary><b>未检测到 Google Chrome 或需要指定自定义安装路径怎么办？</b></summary>

应用会自动查找注册表 App Paths 以及常见安装路径（`Program Files`、`Program Files (x86)` 与当前用户目录下的 Google Chrome）。若 Chrome 安装在自定义位置，打开「设置 → 环境浏览器 → 选择 Chrome 路径」，选中 `chrome.exe` 即可；也可点「重新检测 Chrome」或「下载 Chrome」跳转官网。
</details>

<details>
<summary><b>指定了订阅节点，为什么节点不通时提示选择候选而不是自动换一个？</b></summary>

为避免环境 IP 与地区在后台被悄悄替换，指定模式下节点不可用时会返回失败并列出可用候选供确认，绝不静默更换代理或退回免费代理。点「换 IP」在弹窗里选择其他节点即可。
</details>

<details>
<summary><b>为什么需要手动管理代理密码，代理认证怎么处理？</b></summary>

Chrome 的 `--proxy-server` 参数不支持内嵌账号密码。应用对带认证的代理自动启动本地免认证中继（或在 CDP 会话中应答认证挑战），对浏览器进程传入本地中继端口；代理密码使用 DPAPI 加密保存。
</details>

<details>
<summary><b>用了免费代理，为什么打不开 Google / ChatGPT？</b></summary>

公开免费代理大多仅在国内可达性较好、海外出口受限或大量 IP 已被风控。环境检测页会单独展示连通性测试（含 Bing、Cloudflare、Microsoft 基础参考站点与海外目标站点）；需要稳定访问海外站点时，请在「IP 代理池 → 导入订阅」导入你自己的海外代理订阅。项目拒绝出口 IP 等于本机 IP 的直连型节点。
</details>

<details>
<summary><b>收藏网站需要登录浏览器账号或切换访客身份吗？切换后任务栏图标会变吗？</b></summary>

不需要。环境默认使用未登录 Google 账号的本地 `Default` Profile，工具栏星标可直接收藏网站（无需开启 `--guest`；Chrome 真正的访客模式反而没有工具栏星标且书签不持久）。书签栏默认展开，收藏默认进入书签栏；若手动切换访客窗口、登录账号或打开其他个人资料窗口，任务栏仍保持本应用图标并独立分组。
</details>

<details>
<summary><b>从 GitHub 下载安装包提示 Windows SmartScreen「Windows 已保护你的电脑」怎么办？</b></summary>

当前发布包未购买商业代码签名证书，无 Authenticode 数字签名，Windows 对低下载量或无签名文件的信誉策略会导致该提示。自 2024 年起 OV/EV 证书也无即时信誉豁免。请先按「权限与 SmartScreen 说明」中的 SHA-256 核对文件完整性，确认无误后点击「更多信息」→「仍要运行」；若电脑开启了 Smart App Control，未签名文件可能被直接硬拦截。
</details>

---

## 文档与二次开发

| 文档 | 内容 |
|---|---|
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | 使用教程 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构设计与运行链路 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 二次开发指南与调试注意事项 |
| [docs/FAQ.md](docs/FAQ.md) | 常见故障排查 |
| [docs/RELEASE.md](docs/RELEASE.md) | 构建、发布流程与 Release 说明规范 |
| [docs/PROJECT_CHANGELOG.md](docs/PROJECT_CHANGELOG.md) | 历史版本变更日志 |
| [.github/release-template.md](.github/release-template.md) | 标准 Release 说明模板 |
| [DISCLAIMER.md](DISCLAIMER.md) | 免责声明 |

常用开发命令：

```bash
npm test                     # 单元测试（当前 180 项全部通过）
npm run check:release-notes  # 校验 Release 说明格式与敏感信息红线
npm run check:public-push    # 推送前检查公开仓库边界与敏感信息
npm run test:proxy-protocols # 六种代理协议出口取证、认证、远程 DNS 与中继透传集成测试（本地 mock）
npm run test:manual-proxy-ui-e2e # 代理池手动添加弹窗真实 Electron UI 点击流端到端测试
npm run test:v30-e2e         # v3.0 指纹 E2E（headless Chrome：Worker/跨站 iframe/WebGPU/体检/Cookie）
npm run test:v30-ui-e2e      # v3.0 新界面 Electron E2E（15 项：批量/搜索/备份弹窗/复制环境/体检报告/核实弹窗间距/打赏弹窗/QQ 行居中）
npm run test:purity-e2e      # v3.1 IP 纯净性评分面板 E2E（headless Chrome：首屏非阻塞/渲染/重测/失败重试）
npm run test:manager-e2e     # v3.2 多环境统一管理窗口 E2E（真实 Electron + Chrome，52 项：弹窗/合并/遮罩/切换/关闭四选/独立化/无闪现/防拖动/焦点/折叠/无痕并入）
npm run test:icon-guard-e2e  # 脱离主程序的常驻图标守护与目录快捷方式任务栏图标端到端测试
npm run test:chrome-e2e      # 原生 Chrome 组件级端到端测试（真实启动 Chrome）
npm run test:identity-e2e    # 免登录默认身份、书签收藏与跨身份任务栏图标持久化端到端测试
npm run test:update-e2e      # 自动更新重启端到端测试（验证安装/失败/超时/便携替换与零命令窗口）
npm run test:ipc-e2e         # 控制器整机 IPC 端到端测试（真实 Electron + Chrome）
npm run build:win            # 条件签名打包 NSIS 安装包与便携版到 dist/
npm run verify:win-artifacts # 校验产物元数据、asInvoker、SHA-256 与签名状态一致性
```

---

## 支持与反馈

- **应用内反馈入口**：「设置 → 联系客服」，提供问题现象、操作步骤与版本号可加快定位。
- **GitHub Issues**：欢迎提交 Bug 报告与功能建议：[Issues](https://github.com/luo-sri/env-fingerprint/issues)。

---

## 免责声明

本项目仅用于技术研究、隐私保护与跨区域业务测试。请遵守所在地区的法律法规以及目标网站的服务条款。公开免费代理来源复杂、安全性无法保证，请勿用于登录敏感账号。使用本项目产生的后果由使用者自行承担，完整条款见 [DISCLAIMER.md](DISCLAIMER.md)。

## License

[MIT](LICENSE) © 2026 luo-sri
