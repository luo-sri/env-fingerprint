# 项目交接文档（PROJECT_HANDOFF）

> ⚠️ **已过期（v2.4.5，2026-12-07 标注）**
> 本文档生成于 2026-08-13（v2.2 时期）。其中「Electron 壳 / `mirage://` 内部页 /
> `WebContentsView` / `ui-popup.js`」等描述已被 **v2 架构（真实 Chrome + CDP 注入）** 取代。
> 接手请优先阅读：
> - `docs/PROJECT_STATUS.md` —— 单一事实来源（做到了什么、卡在哪、怎么验证）
> - `docs/PROJECT_CHANGELOG.md` —— 最新变更（当前 v2.4.5）
> - `docs/ARCHITECTURE.md` —— 现行架构
> 本文仅作历史留档。

> 生成时间：2026-08-13  
> 用途：用户即将切换软件继续开发，本文档完整记录项目现状、已完成工作、待办事项、技术架构与运行方式，供新工具/新会话无缝接手。

---

## 一、项目概览

| 项目   | 内容                                       |
| ---- | ---------------------------------------- |
| 项目名  | 浏览器环境指纹插件（原 MirageBrowser 幻影浏览器）         |
| 工作区  | 本地 clone 目录（自行 clone `luo-sri/env-fingerprint`） |
| 当前版本 | **v2.2.2**（验证目标可配置）                      |
| 启动日期 | 2026-08-05                               |
| 核心目标 | 给「真实 Chrome」加多身份环境切换能力：一键切换指纹 / 机器码 / IP |

## 二、技术路线（重要）

**v2.0（当前）**：真实 Chrome + CDP 控制器架构。

- 启动真实 `chrome.exe`，每身份独立 `--user-data-dir`（Cookie/书签/扩展/密码/历史原生隔离）
- 通过 CDP（Chrome DevTools Protocol，WebSocket）注入指纹
- 指纹引擎 100% 复用：`src/shared/fp-data.js` + `fp-gen.js` + `fp-script.js`（1071 行）

**v1（已废弃）**：基于 Electron 自研浏览器壳（~6000 行），因书签/扩展/密码无法与 Chrome 对齐被用户否决。已删除并备份至 `_backup_v1_20260812.zip`。

## 三、已完成工作（全部里程碑）

| 版本          | 里程碑                                                  | 测试状态                        |
| ----------- | ---------------------------------------------------- | --------------------------- |
| v0.1~v0.4.1 | Electron 自研浏览器壳（指纹引擎 + UI + 标签/书签/密码/扩展/无痕）          | 单元 17/17，E2E 38/38，点击 20/20 |
| v2.0.0      | **架构转向**：真实 Chrome + CDP 控制器                         | 单元 17/17，集成 6/6             |
| v2.0.2      | 热切换 / 响应式 Grid / 主题系统 / 指纹验证弹窗 / 代理认证修复              | 全绿                          |
| v2.2.0      | 删除 v1 死代码 ~6000 行 + 修复 P2/P3/P4/P5/P7/P8/P10/P11/P15 | 单元 18/18                    |

### 指纹引擎能力（20+ 维度）

UA / UA-CH / 平台 / CPU 核数 / 内存 / GPU(WebGL) / 屏幕分辨率 / DPR / 时区 / 语言 / Canvas / Audio / 字体 / 电池 / 网络信息 / 媒体设备 / 语音 / 插件 / 权限 / webdriver=false / WebRTC 防泄露。

### 代理能力

- 每身份独立代理（HTTP/HTTPS/SOCKS5/SOCKS4）
- 代理池（GFW 可用 15 个同步源，一次同步 ~10000 代理）
- CONNECT 隧道验证（非明文转发，支持 HTTPS 网站）
- 一键轮换 / 自动切换可用代理 / 浏览器内联网兜底检测

---

## 四、待办事项（换软件后需继续）

### 4.1 🔴 本轮未完成（最高优先级）

**1. ✅ 已解决：代理验证目标（v2.2.2 已修复）**

- 背景：实测 9 个代理全部能访问 example.com，但全部无法访问 ChatGPT（Cloudflare 拦截免费代理）。
- **已修复方案（方案 B）**：恢复 example.com 为默认验证目标，同时支持 `settings.netTestHost` 可配置切换。UI「Chrome 配置」页新增「代理验证目标」下拉：通用网站（example.com）/ 严格模式（chatgpt.com）/ Google。
- 用户需访问 ChatGPT 时，在设置中切换到严格模式并改用付费/住宅代理即可。

**2. 免费代理 Cloudflare 拦截问题（资源层面，非代码问题）**

- 免费代理访问 ChatGPT/Cloudflare 防护站点基本全部失败，是免费代理 IP 段被拉黑的固有特性，代码无法绕过。
- 需访问 ChatGPT 请使用付费/住宅代理（应用已支持手动配置固定代理）。

### 4.2 🟡 历史 pending（已基本被后续版本覆盖，仅剩收尾）

TaskList 中 #41~#51、#60~#62 等 pending 任务，绝大部分已在 v0.3.x~v2.2.0 完成。剩余零星收尾：

| 项              | 状态             |
| -------------- | -------------- |
| 无痕模式完整性回归      | 部分完成，建议抽查      |
| 启动首页 / 热切换边界   | 热切换已做，启动首页建议确认 |
| 双 agent 最终回归审查 | 未做完整一轮         |

### 4.3 🟢 可选增强（非必须）

- TLS/JA3 指纹跟随真实 Chrome（源码级改造才可隐藏，当前方案为 CDP 注入，如实标注为已知限制）
- 打包分发（electron-builder 配置已有，未实际出包）
- 付费代理 API 对接

---

## 五、运行与测试命令

```bash
# 启动应用（注意：沙箱环境需先清除 ELECTRON_RUN_AS_NODE / NODE_OPTIONS）
npm start
# 更稳妥的启动（沙箱环境）：
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm start

# 单元测试（18/18）
node --test tests/unit/fp-gen.test.js tests/unit/core.test.js

# 模拟点击集成测试
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS node tests/integration/simulate-click.js

# 语法检查
node --check src/controller/main.js src/controller/cdp-client.js
```

## 六、目录结构

```
src/
  shared/                # 指纹引擎（100% 复用，勿改动）
    fp-data.js  fp-gen.js  fp-script.js
  controller/            # v2 主进程
    main.js              # Electron 入口 + 代理验证逻辑（本轮已改 NET_TEST_HOST）
    chrome-launcher.js   # Chrome 定位/启动/CDP 端口分配
    cdp-client.js        # CDP 连接/指纹注入/checkNetwork（本轮已改默认 URL）
    profile-manager.js   # 身份管理
    store.js  logger.js  ipc.js  preload.js
  ui/                    # 控制器界面（index.html/css/js）
tests/
  unit/                  # 单元测试
  integration/           # 集成/模拟点击
docs/                    # 全部文档
_backup_v1_20260812.zip  # v1 死代码备份
```

## 七、关键坑（复用价值，来自项目记忆）

1. 沙箱环境 `ELECTRON_RUN_AS_NODE=1` 让 electron.exe 表现为 Node → 启动前必须 unset
2. CDP `Page.addScriptToEvaluateOnNewDocument` 只对后续导航生效，已加载页面需 `Page.reload`
3. CDP `Page.enable`/`Fetch` 域只能在 target-level WS 上调用，不能在 browser-level WS 上
4. `Fetch.enable` 启用后必须处理 `Fetch.requestPaused`，否则所有请求卡死
5. `Fetch.enable` 对无认证代理完全不需要（`urlPattern:'*'` 引入巨大延迟）→ 只在代理有 username 时启用
6. 免费代理验证必须用 HTTPS CONNECT 隧道（非明文 HTTP 转发）；必须收到 CONNECT 200/407 才通过（socket close/end 不能误判）
7. 免费代理时效分钟级，单次验证通过 ≠ 浏览器真正能上网 → 需浏览器内 checkNetwork 联网兜底
8. 代理出口 IP 验证：导航 `https://v4.ident.me`（IPv4 专属，避免本机 IPv6 干扰）
9. 语言固定 `['zh-CN','zh']`（用户要求不跟随代理），时区跟随代理地区
10. CDP `Target.targetCreated` 的 targetInfo 不含 webSocketDebuggerUrl → 新标签注入须从 `/json/list` 轮询（字段名是 `id` 非 `targetId`）
11. 代理池保留手动代理用 `source === 'manual'`（旧版无 source 字段的失效代理会误保留）
12. 真实数据目录 `%APPDATA%\浏览器环境指纹插件\mirage-data\`（Electron userData = productName），非旧版 `MirageBrowser`
13. JS 模板字符串内正则须双反斜杠；HTML 内联 `</script>` 会截断脚本；同作用域重复 const → 整文件 JS 崩溃（改代码后必须 `node --check`）

## 八、关键架构决策（docs/PROJECT_DECISIONS.md）

- **D1** Electron 代替编译 Chromium 源码（编译需 ~100GB + 数小时，不可行）
- **D2** CDP 注入而非 preload（contextIsolation 下 preload 无法改主世界）
- **D3** 噪声恒定而非每次随机（防风控判定作弊）
- **D4** 零运行时依赖（手写原生 JS，最小供应链攻击面）
  - **D5** Session 分区做身份隔离（v1）/ user-data-dir 目录隔离（v2）
- **D7** 代理 IP 资源由用户自备（软件提供绑定/轮换/防泄露/测速）

## 九、已知固有限制（如实记录，非缺陷）

1. JS 注入式指纹伪装弱于 Chromium 源码级修改（商业产品 AdsPower 为源码级）
2. 字体枚举类检测只能部分伪装（受 OS 实际字体限制）
3. 免费代理无法过 Cloudflare 防护（ChatGPT 等站点）
4. Chromium 强制 loopback 流量不走代理（安全设计）
