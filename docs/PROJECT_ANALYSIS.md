# 项目分析：从一个需求到一套多环境隔离系统

> 本文回答三个问题：**这套东西为什么长这样？每个模块为什么存在？当初做取舍时考虑了哪些代价？**
> 适合三类读者：接手的开发者、要做技术评审的人、想 fork 后二次开发的人。
> 快速了解怎么用 → [README](../README.md)；想知道怎么改 → [DEVELOPMENT.md](DEVELOPMENT.md)。

---

## 1. 定位与边界

| 维度 | 说明 |
|---|---|
| 一句话定位 | 给**本机已安装的正式版 Chrome** 套一层「多环境隔离 + 独立出口 IP + 独立设备指纹」的外壳 |
| 面向场景 | 跨境电商多店铺、社媒多账号、广告投放验证、海外站点可用性测试、隐私隔离 |
| 不做什么 | 不重编译 Chromium；不提供代理节点；不做自动破解/绕过平台风控；不承诺匿名 |
| 技术基线 | Electron（控制台外壳）+ 真实 Chrome（受控浏览器）+ CDP（注入与取证）+ mihomo（代理内核） |
| 运行形态 | Windows 桌面应用；单机运行；数据全部落在本机 |

**为什么不做"Electron 自己当浏览器"**：v1 试过。Electron 内置 Chromium 可以改一切，但代价是版本固定、扩展生态缺失、TLS/JA3 与真实 Chrome 有差异、发包体积翻倍且维护成本高。
v2 的选择是**驱动真实 Chrome**：牺牲"内核级改造"的自由度，换来真实的浏览器特征、真实的扩展/书签/密码、随 Chrome 自动更新。代价是部分伪装只能在 JS 层做——这个取舍写在 [已知限制](#9-客观限制与风险) 里。

---

## 2. 需求是怎么被拆成能力的

原始需求只有一句："**同时登录同一个网站的多个账号，且不能让平台看出是同一台机器。**"

把它拆开，会得到四个必须同时成立的子问题：

| 子问题 | 不解决会怎样 | 本项目的答案 |
|---|---|---|
| 身份隔离 | Cookie/localStorage 串号、互相踢下线 | 每个环境独立 `--user-data-dir`（完整 Chrome 配置目录） |
| 网络隔离 | 多个账号同一出口 IP → 平台直接关联 | 每个环境在内核里独立的入站端口 + 独立节点组 |
| 设备隔离 | Canvas/WebGL/UA/时区一致 → 设备指纹聚合 | 启动前注入 30+ 维度指纹，且每个环境种子不同 |
| 可验证性 | "以为走了代理，其实直连" → 真实 IP 泄漏 | 出口 IP 取证；**取不到或等于本机 IP 就直接失败** |

这四条构成了项目的骨架，下面每一层都是为它们服务的。

---

## 3. 系统分层

```mermaid
flowchart TB
  subgraph UI["渲染层 · Electron 渲染进程"]
    U1["环境列表 / 详情"]
    U2["IP 代理池 / 设置"]
    U3["环境检测页 fp-panel"]
  end

  subgraph MAIN["主进程 · Node"]
    M1["main.js<br/>IPC 编排 / 业务编排"]
    M2["profile-manager<br/>环境 CRUD + 指纹生成"]
    M3["proxy-channel<br/>每环境独立通道"]
    M4["egress / geo<br/>出口 IP 取证 / 地区标注"]
    M5["cdp-client<br/>注入 · 校验 · 导航"]
    M6["store / secrets<br/>持久化 · 凭据加密"]
  end

  subgraph CORE["代理内核层"]
    K1["mihomo<br/>listeners + select 组"]
    K2["proxy-relay<br/>认证代填"]
    K3["subscription<br/>订阅解析 / 节点转换"]
  end

  CH["真实 Chrome 实例<br/>独立 user-data-dir"]

  UI -->|"contextBridge / preload 白名单"| MAIN
  M3 --> K1
  M4 --> K1
  M5 -->|"CDP"| CH
  K1 -->|"--proxy-server=127.0.0.1:41xxx"| CH
  K2 --> CH
  K3 --> K1
```

**分层原则**：渲染层只做展示与交互，不碰网络与文件；主进程负责编排；内核层只负责"把流量按环境送出去"；浏览器是受控对象，通过 CDP 注入与取证。任何跨层调用都必须经过 `preload.js` 的白名单（这条是安全边界，见 §7）。

### 3.1 模块职责表

| 模块 | 职责 | 关键约束 |
|---|---|---|
| `main.js` | 窗口/托盘/IPC/启动编排/代理池同步 | 单一入口，40+ IPC；改动后必须 `node --check` |
| `profile-manager.js` | 环境 CRUD、种子、指纹生成 | 指纹由 seed 决定，同 seed 必须恒定 |
| `chrome-launcher.js` | 拼启动参数、拉起 Chrome、管生命周期 | `--proxy-server` 只认 `channel`（唯一事实来源） |
| `cdp-client.js` | 连接 CDP、注入指纹、校验、导航、读出口 IP | 注入只对新文档生效 → 必须 reload |
| `proxy-channel.js` | 每环境分端口、选节点、换 IP | 端口必须落在 41000–42999；换节点要校验 IP 真的变了 |
| `proxy-core.js` | 生成 mihomo 配置、热加载、探活、切节点 | 节点重名/DNS 非法会导致内核 fatal，必须清理 |
| `proxy-relay.js` | 本地免认证中继，代填 `Proxy-Authorization` | 认证头必须插在 `\r\n\r\n` 之前 |
| `egress.js` | 出口 IP 取证（CONNECT → TLS → HTTPS GET） | **唯一**的"代理是否生效"判据 |
| `geo.js` | IP 归属地标注 | 多源降级；失败必须可见，不能静默 |
| `subscription.js` | 订阅抓取/解析/节点链接转换 | 机场域名可能 DNS 污染 + SNI 阻断 → 三层兜底 |
| `store.js` | JSON 持久化 | 原子写 + 写前备份 + 损坏自愈 |
| `secrets.js` | 凭据加解密（DPAPI） | 只加密落盘，内存保持明文 |
| `src/shared/fp-*.js` | 指纹字典 / 生成 / 注入脚本 | **动了所有环境的指纹都会变**，改动需回归 |

---

## 4. 数据模型

三份 JSON，全部在 `%APPDATA%\浏览器环境指纹插件\mirage-data\`：

```jsonc
// profiles.json —— 环境（一个环境 = 一台"设备"）
{
  "profiles": [{
    "id": "p_xxxxxxxxxxxxxxxx",
    "name": "环境 2",
    "seed": "……",                 // 指纹的唯一来源，换环境 = 换 seed
    "machineId": "……",            // 由 seed 派生，用于卡片展示
    "fingerprint": { "userAgent": {}, "screen": {}, "webgl": {}, "timezone": "Asia/Shanghai", "languages": ["zh-CN","zh"], "noise": {} },
    "options": { "timezone": "auto", "language": "zh-CN", "webrtc": "protected" },   // 用户配置，不被代理覆盖
    "proxy": {
      "mode": "none | ai | pool | fixed",
      "pinned": true,             // 用户是否指定了具体条目
      "pool": [ { "host": "127.0.0.1", "port": 41000, "region": "US-美国", "source": "subscription" } ],
      "channel": {                // ← 唯一事实来源：浏览器实际在用哪个入口
        "kind": "core | relay | upstream",
        "port": 41000,            // kind=core 时才是内核入站端口
        "upstream": { "host": "…", "port": 0, "password": "enc:v1:…" },
        "region": "US-美国", "egressIp": "203.0.113.10"
      }
    }
  }]
}
```

| 字段 | 为什么要单独存在 |
|---|---|
| `pool` vs `channel` | `pool` 是**用户的选择**，`channel` 是**本次实际在用的**。降级救援会让两者不同——一旦用 `pool` 去拼启动参数，浏览器就会走一个和界面显示完全不同的代理 |
| `fingerprint` vs `options` | `options` 是用户配置，`fingerprint` 是本次生效值。代理地区会临时改写时区；如果直接改 `options`，降级直连后就"配置和实际不一致" |
| `enc:v1:` 前缀 | 密文标记。旧版明文数据原样可用，下次写盘自动转密文，不需要迁移脚本 |

---

## 5. 三条关键链路

### 5.1 启动一个环境

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant M as 主进程
  participant C as proxy-channel
  participant K as mihomo
  participant E as egress
  participant B as Chrome
  participant D as CDP

  U->>M: 点「启动」
  M->>C: prepareProxy(profile)
  C->>K: 分配专属 listener + select 组
  C->>E: 出口 IP 取证
  E-->>C: 出口 IP
  alt 取不到 IP，或 IP 等于本机
    C-->>M: ok=false
    M-->>U: 报错并关闭浏览器（禁止静默降级）
  else 取证通过
    M->>B: spawn chrome（独立 user-data-dir + --proxy-server）
    M->>D: connect(debugPort)
    D->>B: addScriptToEvaluateOnNewDocument + reload
    D->>B: 二次取证 + 指纹逐项校验
    M->>D: navigateTo(检测页)
    M-->>U: 出口 IP / 指纹校验结果 / 外网可达性
  end
```

### 5.2 换 IP

`switchNode()` 不是"随便换一个"：先从内核 `/proxies/:name/delay` **并行探活**（2s），再切过去做一次真实取证，**校验新 IP ≠ 旧 IP**；全部候选失败就回退原节点，并说明原因。换完必须重启 Chrome——socket 池会复用旧连接，不重启等于没换。

### 5.3 订阅导入

机场 API 域名常见 **DNS 污染 + SNI 阻断**（TCP 通、TLS 被 RST）。所以抓取分三层：直连 → DoH 解出真实 IP 再直连 → 经代理池代理抓取。三层都失败时，UI 明确引导「复制订阅内容 → 粘贴导入」，而不是只报一句"失败"。

---

## 6. 关键设计决策（以及付出的代价）

| 决策 | 备选方案 | 为什么选它 | 代价 |
|---|---|---|---|
| 驱动真实 Chrome | Electron 内置 Chromium / 自研壳 | 真实 TLS/JA3、真实扩展与书签、跟着 Chrome 更新 | 无法改内核级特征；任务栏显示 Chrome |
| 每环境独立 listener | 全局 mixed-port + 一个节点组 | 全局端口下"换一个环境所有环境一起变"，做不到一环境一 IP | 端口区间管理、内核配置更复杂（41000–42999） |
| 出口 IP 取证作为唯一判据 | CONNECT 200 / 能连 example.com | fake-ip 和端口转发会让"能连"假成功 | 每次启动/换 IP 多 2–7s |
| 禁止静默降级 | 代理失败自动切免费代理 | 静默降级=真实 IP 泄漏，且界面看不出来 | 节点挂了必须报错让用户换，体验"更硬" |
| 指纹走 JS 注入 | 编译期改 Chromium | 成本可控、可热切换、可逐维度调试 | 弱于源码级伪装（商业产品级别） |
| 凭据落盘加密 | 明文 JSON | 配置文件可能被拷走/上传 | safeStorage 不可用时退化为明文（有日志警告） |
| 代理池 34 个免费源 | 只支持付费订阅 | 开箱即可"换 IP"，降低上手门槛 | 免费代理**不能翻墙**（实测 20 个 0 个能访问 Google） |

---

## 7. 安全边界

1. **preload 白名单**：渲染层能调用的 IPC 全量列在 `preload.js`，未列出的通道直接 reject；`channels.test.js` 做"UI 调用 ↔ preload ↔ 主进程实现"三方静态比对。
2. **回环不代理**：`--proxy-bypass-list=127.0.0.1;localhost`，本地中继/内核端口不受代理影响；同时禁止 `<-loopback>`（那会把回环也塞进代理）。
3. **WebRTC / DNS / QUIC 泄漏防护**：`disable_non_proxied_udp`、`dns-prefetch-disable`、`--disable-quic`。
4. **凭据**：`profiles/proxypool/settings` 的密码与订阅 token 用 Electron `safeStorage`（Windows DPAPI）加密；内存中仍是明文（本地中继要用来补认证）。
5. **不采集**：项目不向任何服务器上报使用数据；唯一的外网请求是"取出口 IP / 查 IP 归属地 / 抓订阅"。

---

## 8. 质量保障

| 层次 | 手段 | 现状 |
|---|---|---|
| 单元测试 | `npm test` | **51 项全绿**（指纹确定性、订阅解析、通道状态、存储自愈、地区标注） |
| 静态一致性 | `channels.test.js` | IPC 三方比对，防止"点了没反应" |
| 网络回归 | `test:egress` / `test:relay` / `test:sources` | 取证必须有返回；中继认证正确；源可达性 |
| 真机端到端 | `test:chrome` / `verify-channel-proxy-and-panel.js` | 真实 Chrome + 真实代理 + 真实网络 |
| 加密验证 | `scripts/verify-secrets.js` | 真实 Electron 下 10 项断言（磁盘无明文、读回可还原） |
| UI 验证 | CDP 截图 + DOM 断言 | 列表/详情/向导/代理池/检测页 |

**测试原则**：凡是"网络相关"的结论，必须用真实请求验证；不用"看起来对"代替证据（这也是 `egress.js` 存在的原因）。

---

## 9. 客观限制与风险

| 限制 | 性质 | 说明 |
|---|---|---|
| 免费代理不能稳定翻墙 | 客观 | 多数只做端口转发，出口仍在国内；IP 段被目标站风控。实测 20 个中 0 个能访问 Google |
| 免费代理时效分钟级 | 客观 | 同步时可用 ≠ 启动时可用，只能靠实时验证 + 救援 |
| JS 注入弱于源码级伪装 | 技术取舍 | 高级风控可检测注入痕迹；商业产品用改内核的方式规避 |
| 指纹一致性受系统字体/驱动影响 | 客观 | 字体枚举、WebGL 部分参数依赖真实系统 |
| 合规风险 | 使用者责任 | 多账号运营可能违反目标平台条款；本项目不提供绕过风控的能力，也不对封号负责 |

---

## 10. 演进史（为什么有这么多"补丁"）

| 版本 | 关键变化 | 触发原因 |
|---|---|---|
| v1 | Electron 自渲染 + `mirage://` 内部页 | 想完全掌控浏览器 |
| v2.0 | 改为驱动真实 Chrome + CDP | v1 指纹与生态不符、维护成本高 |
| v2.3 | 内置 mihomo，订阅直连消费 | 摆脱对外部 Clash 客户端的依赖 |
| v2.4.0 | 一环境一独立 listener | "换一个环境所有环境一起变 IP" |
| v2.4.4 | channel 成为唯一事实来源、禁止静默降级 | 用户选的代理被程序改掉、出口 IP 莫名变化 |
| v2.4.5 | 地区标注多源降级、凭据加密、存储自愈、批量测试并发 | 稳定性与可维护性补课 |

> 每一条"补丁"背后都是一次真实故障。细节见 [PROJECT_CHANGELOG.md](PROJECT_CHANGELOG.md) 与 [PROJECT_ISSUES.md](PROJECT_ISSUES.md)（后者前半部分是已废弃的 v1 架构，已标注）。

---

## 11. 如果要继续往下走

按投入产出排序：

1. **订阅导入体验**（当前最大断点）：镜像地址、二维码、订阅自动更新；
2. **批量能力**：批量启动/关闭/换 IP、环境分组与排序；
3. **可观测性**：环境级「体检报告」导出（JSON/PDF）、异常自动诊断；
4. **指纹深度**：字体白名单、Client Hints 全量、WebRTC 更细粒度策略；
5. **跨平台**：macOS 已可跑，但 Chrome 路径与系统代理部分需要适配。

---

## 12. 相关文档

| 文档 | 用途 |
|---|---|
| [README](../README.md) | 项目门面：功能、截图、快速开始 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 架构细节与完整链路 |
| [DEVELOPMENT.md](DEVELOPMENT.md) | 二次开发：改哪里、怎么改、必踩的坑 |
| [MAINTENANCE.md](MAINTENANCE.md) | 维护：日志、备份、排障、清理规范 |
| [PROJECT_STATUS.md](PROJECT_STATUS.md) | 当前状态总表（做到了什么 / 卡在哪） |
| [DISCLAIMER.md](../DISCLAIMER.md) | 免责声明与使用边界 |
