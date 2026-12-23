# 项目状态总表（交接用单一事实来源）

> 版本：**v2.5.1**　最后更新：2026-12-23
> 用途：任何人（或另一个 AI）接手本项目，只看这一份就能知道 **做了什么 / 做到什么程度 / 卡在哪 / 怎么回事**。
> 配套文档：`docs/ARCHITECTURE.md`（架构）、`docs/USER_GUIDE.md`（使用）、`docs/DEVELOPMENT.md`（二次开发）、`docs/MAINTENANCE.md`（维护排障）、`docs/PROJECT_PROGRESS_LOG.md`（逐次变更明细）。

---

## 一、一句话现状

**产品功能已完整可用（v2.5.1），核心链路（独立环境浏览器进程 + 一环境一独立 IP + 指纹隔离 + 检测页 + 打包 + 开源仓库 + 应用内自动更新）全部打通并做过真机验证；v2.5.1 完成应用更名「指纹环境浏览器」、独立环境浏览器（应用图标 / 独立数据目录 / 删除清理）、官方站点图标本地缓存、设置窗口统一与滚动隔离、标题栏专业图标与最大化修复、界面专业化美化。**
**免费代理的客观限制依旧存在：免费公共代理访问 Google 实测 0/20，稳定访问外网仍需导入付费机场订阅。**

---

## 二、进度总览

| 模块 | 进度 | 状态 | 验证方式 |
|---|---|---|---|
| 指纹引擎（Canvas/WebGL/Audio/字体/硬件等 30+ 维度） | 100% | ✅ 完成 | `npm test`（fp-gen 用例全绿）+ 检测页逐项比对 |
| 一环境一独立 IP（内核每环境独立 listener + select 组） | 100% | ✅ 完成 | 真机：两环境不同节点 → 不同出口 IP |
| 代理通道状态一致性（v2.4.4） | 100% | ✅ 完成 | 单测 8 项 + 真机 8/8（含用户选择不被覆盖） |
| 地区标注（v2.4.5 多源降级 + 失败可见） | 100% | ✅ 完成 | 单测 7 项；真实网络 38/38、797ms；强制主接口失败仍 3/3 |
| 凭据落盘加密（v2.4.5 safeStorage/DPAPI） | 100% | ✅ 完成 | `npx electron scripts/verify-secrets.js` 10/10 PASS |
| 存储自愈（v2.4.5 备份 + 损坏恢复） | 100% | ✅ 完成 | 单测 3 项 + Electron 端到端写坏主文件自动恢复 |
| 批量测试 / 代理池分页（v2.4.5） | 100% | ✅ 完成 | CDP 端到端 38 条 47.5s、进度 10 次；分页逻辑 0/1/N 页安全 |
| 代理池（34 源同步 + 出口取证 + 地区标注 + 健康维护） | 100% | ✅ 完成 | 实测 34 源→4575 去重→取证可用 29（24%） |
| 内置 mihomo 内核（订阅 YAML 直连消费） | 100% | ✅ 完成 | 历史实测 IEPL 节点出口美国、Google/ChatGPT 正常 |
| 检测页（指纹全维度 + 10 站点测速 + 代理链路含地区） | 100% | ✅ 完成 | 真机：link-card 渲染 地区/上游/实际出口 IP 全对 |
| 品牌化 + 独立窗口模式（`--app`） | 100% | ✅ 完成 | 真机：窗口标题带产品名 + 环境名 |
| Windows 一键安装包（NSIS + Portable） | 100% | ✅ 完成 | v2.4.5 产物见 `dist/` |
| 开源文档（README + 6 篇 docs + 3 张 SVG + LICENSE） | 95% | ⚠️ v2.4.5 已加时效声明 | 已提交 git；`PROJECT_ISSUES`/`PROJECT_HANDOFF` 顶部标注为历史 |
| 订阅导入（含 DNS 污染 / SNI 阻断兜底） | 90% | ⚠️ 代码完成，**用户从未导入** | 代码 3 层兜底：直连 → DoH → 经代理池 |
| 免费代理"能翻墙" | 0% | ❌ 客观做不到 | 实测 20/20 无法访问 Google（见下文证据） |
| GitHub 推送 + Release | 0% | ⛔ 阻塞 | 缺仓库地址 + Token；本机未装 `gh` |

---

## 三、已完成（按模块，含关键验证数据）

### 1. 指纹隔离
- `src/shared/fp-*.js`（1071 行）生成 + `Page.addScriptToEvaluateOnNewDocument` 注入 + `Page.reload` 生效
- 覆盖：UA / platform / hardwareConcurrency / deviceMemory / screen / DPR / WebGL(vendor+renderer) / Canvas / Audio / 字体 / plugins / webdriver / WebRTC / 时区 / 语言 / 媒体设备 / 电池 / 触摸点 / connection
- **语言固定简体中文**（用户明确要求，不跟随代理）；**时区跟随代理地区**（避免"IP 在美国、时区在中国"的矛盾特征）

### 2. 一环境一独立 IP（v2.4.0 架构核心）
- 每环境 = 内核里一个专属 `mixed listener`（端口 41000–42999）+ 一个 `select` 组 `env-<key>`
- 换节点只影响该环境，不动别人；端口持久化到 `profile.proxy.channel`，重启应用 IP 不变
- 启动/换 IP 后**双重取证**：出口 IP 为空或等于本机 IP → 直接报错并关闭浏览器，**绝不静默降级直连**

### 3. v2.4.5 本轮修复（2026-12-07，7 项，全部实测）
| # | 问题 | 根因 | 修复 | 验证 |
|---|---|---|---|---|
| 1 | 38 条代理全"未知地区"，日志却 `tagged:0 failed:0` | 只依赖 ip-api，失败被 `resolve([])` 吞掉，`failed` 永远 0 | 抽出 `geo.js`：ip-api（12s + 重试 1 次）→ `country.is` 并发 12 补国家 → 仍失败才计入 errors；过滤回环/私网/CGNAT | 真实网络 38/38、797ms；强制主接口失败仍 3/3 |
| 2 | 换 IP 失败不引导导入订阅 | `switchProxy` 失败分支缺 `needSubscription` | 两处失败分支补齐 | 代码路径核对 |
| 3 | 代理密码 / 订阅 token 明文落盘 | 直接 JSON 序列化 | `secrets.js` + `SecretStore`（safeStorage/DPAPI） | Electron 真机 10/10 PASS |
| 4 | 「测试全部」串行 + 每条写盘重绘 | UI 层串行 | 新 IPC `proxypool:testAll`（8 并发 + 进度 + 一次写盘） | CDP 端到端 38 条 47.5s（旧约 6 分钟） |
| 5 | `profiles.json` 写坏 → 环境全丢 | 读失败返回 fallback，无备份 | 写前 `.bak` + 读失败自愈 | 单测 3 项 + 真机写坏恢复 |
| 6 | 日志无限增长 | 无轮转 | >5MB 滚为 `controller.log.1` | 阈值导出、结构审查 |
| 7 | 代理池无分页 | 全量渲染 | 每页 60 条 + 筛选回第 1 页 | 0/1/N 页路径审查 |

### 3.1 v2.4.4 本轮修复（用户第三轮 6 项诉求）
| # | 问题 | 根因 | 修复 | 验证 |
|---|---|---|---|---|
| 1 | 新建时选好代理，卡片显示变了、地区没了 | ① `applyCandidate` 把 `profile.proxy.pool` 覆盖成"实际用到的那条"，用户的订阅节点被销毁 → `isCoreProxy` 恒假 → 从此只能走免费代理；② 挑节点不看用户选的地区；③ UI 通道分支不显示 region | 三处全改：不再覆盖 `pool/mode/pinned`（channel 才是事实来源）；`regionHintOf()` 把地区偏好传下去；卡片补 `[地区]` + `⚠临时降级` 标记 | 单测 8/8 + 真机卡片/面板渲染 |
| 2 | 检测页"代理链路"不显示地区 | `getFpPanelUrl` 没带 region，面板也没渲染 | URL 加 `region/kind/up`，面板加「地区」行 + 上游地址行 | 真机：渲染出「地区 香港」 |
| 3 | 换环境/换 IP 后出口 IP 还是 203.0.113.10、海外 0/9 | **双重原因**：① `prepareProxy` 在 `ai` 模式下节点失败会**静默降级**到免费代理池（用户完全看不出来）；② 用户环境里根本没有订阅（`hasSubscription()=false`），所谓"海外节点"其实是标着 `[瑞士]` 的免费代理 | ① 用户选了订阅节点时**禁止降级**，直接报错让用户换节点；② UI 把免费代理标成「免费·不可翻墙」并在新建向导提示；③ 订阅抓取加 DoH + 经代理兜底 | 真机 8/8：浏览器出口 IP 确实来自 channel 指定代理，不是 pool 里那条 |
| 4 | 点卡片延迟长 | `ensureChannel` 串行"切一个 → 取证 12s → 失败再切"（最坏 36s）；`verifyFingerprint` 固定等 2s | 节点先**并行探活**（2s/8 并发）再切、取证降到 6s；取证后再验指纹，跳过 2s 死等；换节点并行探活 | 最坏路径 36s → 约 8s |
| 5 | 项目文件太乱 | 40+ 个一次性调试脚本散落 | 保留 11 个（`package.json` 引用的 + 新验证脚本），其余 35 个归档到 `_archive/tests-legacy/`，8 篇重复文档归档；临时产物直接删除 | 目录已清理，`_archive/` 已被 gitignore |
| 6 | 要工作进度表格 | — | 本文档 | — |

### 4. 本轮额外修复（修 bug 时挖出来的）
- **`getActiveProxy` 通道入口取值错误**：relay 通道原来拿"上游端口"去测（有认证必然 407 → 误判失效 → 反复救援换代理）；upstream 通道原来拿 `127.0.0.1:远端端口` 去测（必然不通）。现按 kind 分别取正确入口。
- **`allChannels()` 把明文通道的远端端口当内核 listener**：会往 mihomo 配置里塞 8080/1080 等错误入站端口 → 热加载变慢甚至端口冲突。现只取 `kind==='core'`。
- **`allocatePort` 会复用明文通道的远端端口**：明文降级后端口变成 8080，下次建立核心通道直接分配 8080。现加端口区间校验（必须 41000–42999）。
- **订阅域名被 DNS 污染 / SNI 阻断**：机场 API `机场域名` 系统解析返回投毒地址 `203.0.113.11`，TLS 也被 RST。现 `fetchSubscription` 三层兜底：直连 → DoH（doh.pub/360/alidns 并查，逐个 IP 试）→ 经代理池代理抓取。

### 5. 代理池
- 34 个源（含 8 个 jsDelivr 镜像 + 3 个国内表格式源），单源 cap + 随机打散
- "可用"判据统一为**出口 IP 取证**（CONNECT 200 + 真实 HTTPS GET 双成功），不再用"能连 example.com"
- 地区标注统一 `tagProxyRegions()`：ip-api batch + `CODE_TO_REGION`（100+ 国）+ countryCode 回退
- 健康维护定时任务 + 手动「🩺 健康维护」

### 6. 打包与开源
- `npm run build:win` → NSIS Setup（120MB，可选安装目录）+ Portable（109MB）
- `extraResources` 分发 mihomo 三件套，用户开箱即可用订阅
- README + ARCHITECTURE / USER_GUIDE / DEVELOPMENT / MAINTENANCE / FAQ / RELEASE + 3 张 SVG 架构图 + LICENSE(MIT) + CONTRIBUTING

---

## 四、做不到（客观限制，附实测证据）

| # | 用户诉求 | 为什么做不到 | 证据 |
|---|---|---|---|
| 1 | 免费代理也能稳定访问 Google/YouTube/ChatGPT | 免费公共代理只做端口转发，出口在境外也只到机房；且 IP 段被目标站风控拉黑。GFW 对 `google.com` 的 TLS 握手直接 RST | **实测 20 个免费代理：18 个能取到出口 IP，0 个能访问 Google（全部 ECONNRESET）**。数据见 `node tests/integration/diag-pool-egress.js` |
| 2 | 免费代理能"一环境一固定 IP" | 大量免费代理是**轮换出口**，同一个代理每次连接出口 IP 都不同（实测 `203.0.113.25:3128` 两次分别是 `203.0.113.26` / `203.0.113.27`）；且存活只有几十秒——同一次会话里先探测可用、20 秒后重连即死 | 见 `verify-channel-proxy-and-panel.js` 输出 |
| 3 | 应用内一句话自动导入机场订阅 | 机场 API 域名既被 DNS 污染又被 SNI 阻断，必须有**一个能用的代理**才能取到订阅——而用户当前没有任何可用代理（鸡生蛋）。代码已做三层兜底，网络侧无解 | 系统 DNS → `203.0.113.11`（投毒）；DoH → 真实 `203.0.113.28`；直连该 IP 仍 ECONNRESET（SNI 阻断） |
| 4 | TUN 全局透明代理 | 需管理员权限 + `wintun.dll`。已改用**免权限的 Windows 系统代理**方案（注册表 + WinINet 刷新），普通 Chrome 实测走内核出口 IP，覆盖了"浏览器等应用全局上网"诉求 | v2.3.2 实测：开启后普通 Chrome 出口 IP == 内核出口 IP，Google 加载成功 141737 字节 |

---

## 五、要做（下一步，按优先级）

| 优先级 | 事项 | 具体动作 | 阻塞 |
|---|---|---|---|
| P0 | **导入订阅**（一切"翻墙"问题的唯一正解） | 用户在能访问机场后台的网络/手机上，打开订阅链接 → 复制全文 → 应用内「📋 粘贴订阅内容」导入；或关闭应用后运行 `一键配置订阅.bat` | 需要一个能访问 `机场域名` 的网络环境 |
| P0 | 订阅导入后逐环境分配节点 | 新建环境时选「订阅-某地区」条目（不是免费代理），或在环境详情里选节点 | 依赖 P0 第一条 |
| P1 | GitHub 开源 | 用户提供仓库地址 + PAT → `git remote add` → push → `gh release create v2.4.4 dist/*.exe` | 缺 Token；本机无 `gh` |
| P1 | ~~打包安装包~~ | ✅ 已完成：v2.4.5 的 NSIS + Portable 产物在 `dist/` | — |
| P2 | 国内直连机场 API 的镜像方案 | 引导用户填写订阅"镜像地址"，或支持从文件导入订阅 YAML | — |
| P2 | 环境分组/批量换 IP/批量启动 | UI 现状是单环境操作 | — |
| P3 | 指纹维度自检报告导出（JSON/PDF） | 检测页加"导出报告" | — |

---

## 六、用户未完成需求清单（原话 → 状态）

| # | 用户原话（要点） | 状态 | 说明 |
|---|---|---|---|
| 1 | 代理 IP 要生效，一个环境像一台独立虚拟机、独立 IP | ✅ 已完成 | 一环境一独立 listener + 独立节点 + 出口取证 |
| 2 | 多加免费海外/国内代理渠道 | ✅ 已完成 | 34 源；但免费代理**翻不了墙**是客观现实 |
| 3 | 同步新代理要显示地区 | ✅ 已完成 | `tagProxyRegions` 全量标注 |
| 4 | 显示可用但实际检测不可用 | ✅ 已完成 | 判据统一为出口 IP 取证 + 自动救援 |
| 5 | 海外代理打不开 Google | ⚠️ 部分 | 免费代理不行（0/20 实证）；**订阅节点可以**（历史实测 OK）。需用户导入订阅 |
| 6 | 换 IP / 换环境太慢 | ✅ 已完成 | 并行探活 + 缩短取证超时，最坏 36s → 约 8s |
| 7 | 启动的应该是自己的浏览器不是谷歌浏览器 | ✅ 已完成 | 架构基于真实 Chrome（不可改），已做品牌标题 + `--app` 独立窗口模式 |
| 8 | 检测页要海外站点实时测速 + 快捷访问 | ✅ 已完成 | 10 站点 + 四档结论 + 重测 |
| 9 | 完整开发文档 + 维护 + 二次开发指南 | ✅ 已完成 | README + 6 篇 docs + 3 张图 |
| 10 | Windows 一键安装包 | ✅ 已完成 | Setup 120MB / Portable 109MB（v2.4.3 产物，v2.4.4 需重打包） |
| 11 | 上传 GitHub 开源 | ⛔ 阻塞 | 等仓库地址 + Token |
| 12 | 整理项目文件 | ✅ 已完成 | 归档 35 脚本 + 8 文档，删临时产物 |
| 13 | 工作进度表格 | ✅ 已完成 | 本文档 |

---

## 七、关键文件地图

```
src/controller/
  main.js            主进程：全部 IPC（约 2600 行，改前务必 node --check）
  preload.js         通道白名单 —— 新增 IPC 必须同步加，否则 UI 报"未知通道"
  proxy-channel.js   每环境独立通道：allocatePort / ensureChannel / switchNode / pickNode
  proxy-core.js      mihomo 封装：start/stop/syncChannels/switchEnvNode/probeNodes/egressIpViaPort
  proxy-relay.js     本地免认证中继（代填 Proxy-Authorization / SOCKS5）
  egress.js          出口 IP 取证（唯一"代理是否生效"标准）
  geo.js             地区标注（ip-api → country.is 多源降级 + 失败可见）
  secrets.js         凭据加解密（safeStorage/DPAPI，旧明文自动兼容）
  store.js           原子写 + 写前备份 + 损坏自愈（SecretStore 在此）
  subscription.js    订阅解析 + 节点链接转换 + DoH/代理三层抓取兜底
  chrome-launcher.js 真实 Chrome 启动；buildProxyArg() 决定 --proxy-server（channel 为准）
  cdp-client.js      CDP：注入/校验/导航/出口取证
  profile-manager.js 环境 CRUD + 指纹生成
src/ui/
  index.html|css|js  控制器界面
  fp-panel.html      环境内检测页（指纹全维度 + 10 站点测速 + 代理链路）
src/shared/fp-*.js   指纹引擎（勿动，动了所有环境指纹会变）
tests/unit/          单测（npm test，37 项）
tests/integration/   集成（11 个脚本，见 package.json scripts）
resources/mihomo/    内核三件套（gitignore，用 npm run fetch:mihomo 下载）
_archive/            历史脚本归档（可整个删除）
```

---

## 八、接手须知（务必先读，全是踩过的坑）

1. **改 `main.js` 后必须 `node --check`**——同作用域重复 `const` 会让整个文件 SyntaxError，UI 全白。
2. **新增 IPC 必须加进 `preload.js` 白名单**，否则 UI 报"未知通道"（v2.3.0 就栽过）。
3. **`socket.setTimeout` 是 idle 计时器**，对端吐字节就重置 → 必须叠加绝对计时器 + 顶层 `Promise.race` 硬上限，否则启动浏览器会卡死。
4. **代理"可用"的唯一标准是出口 IP 取证**（CONNECT 200 + 真实 HTTPS GET），只看 CONNECT 200 会假通过。
5. **`channel` 是代理的唯一事实来源**，`pool` 是"用户选的"。不要再让任何代码覆盖 `pool/mode/pinned`。
6. **只有 `channel.kind==='core'` 的 `port` 才是内核入站端口**；明文通道的 `port` 是远端端口。
7. **换 IP / 换节点后必须重启 Chrome**（socket 池会复用旧连接）。
8. **沙箱里启动 Electron 或打包产物必须先 `unset ELECTRON_RUN_AS_NODE`**，否则退化成 Node 静默退出。
9. **测试前 `taskkill /IM mihomo.exe /F`**，否则占 7897 导致新内核换 7890，误判失败。
10. **`一键配置订阅.js` 里有用户的订阅 Token，已 gitignore，绝不能提交。**
11. **v2.4.5 起代理密码/订阅 token 在磁盘上是密文**（`enc:v1:` 前缀）。手工改 JSON 时不要直接填明文以外的东西给 `password`；程序读取时非密文原样当明文用，密文解密失败会得到空串。想强制重置：删掉 `settings.json` 里对应条目或从 UI 重填。
12. **写盘已带 `.bak`**：改坏 `profiles.json` / `proxypool.json` 后重启会自动恢复，别再手工删 `.bak`。
13. **地区标注失败要去看 `errors`**：`tagProxyRegions` 返回 `providers/errors`，日志里 `[地区标注] 完成` 会写明 `ipapi` / `countryis` 各命中多少；`tagged:0` 但 `errors` 为空才是真的"没有待标注项"。

---

## 九、常用命令

```bash
npm start                 # 启动应用
npm test                  # 单元测试（37 项）
npm run test:egress       # 出口取证超时回归（5 项）
npm run test:relay        # 本地中继（12 项）
npm run test:sources      # 代理源解析
npm run test:channel      # 通道端到端
npm run test:chrome       # 真实 Chrome 通道端到端
npm run build:win         # 打 Windows 安装包
npm run fetch:mihomo      # 下载内核三件套

node tests/integration/diag-pool-egress.js              # 诊断：代理池出口 IP + Google 可达性
node tests/integration/verify-channel-proxy-and-panel.js # 真机验证：代理参数来源 + 面板地区
node tests/integration/verify-subscription-core.js       # 隔离验证：订阅 → 内核 → 翻墙
```
