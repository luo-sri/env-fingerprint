# 二次开发指南

> 目标：帮助你快速了解代码结构、启动开发环境，并遵循已验证的实现约束。

---

## 1. 环境准备

```bash
npm install                 # 已配置 npmmirror 镜像
npm start                   # 启动（沙箱环境见下方说明）
npm test                    # 改动前后都跑一遍
```

### 沙箱 / CI 里的坑

某些环境会设 `ELECTRON_RUN_AS_NODE=1`，这会让 `electron.exe` 表现成普通 Node，`npm start` 直接报错或什么都不弹：

```bash
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm start
```

---

## 2. 代码地图（按"我要改什么"索引）

| 我要…… | 改这里 |
|---|---|
| 加一个新指纹维度 | `src/shared/fp-data.js`（取值池）+ `fp-gen.js`（生成）+ `fp-script.js`（注入伪装）+ `fp-panel.html`（展示） |
| 加一个地区模板 | `src/controller/main.js` 的 `REGION_FP_MAP` |
| 加一个免费代理源 | `src/controller/proxy-sources.js` 的 `PROXY_SOURCES` |
| 改订阅解析规则 | `src/controller/subscription.js` |
| 改内核配置生成 | `src/controller/proxy-core.js` 的 `buildConfig()` |
| 改一环境一通道逻辑 | `src/controller/proxy-channel.js` |
| 改代理选择/救援策略 | `main.js` 的 `preparePlainProxy()` / `rescuePlainProxy()` |
| 改出口 IP 取证 | `src/controller/egress.js` |
| 改 IP 归属地标注 | `src/controller/geo.js`（ip-api → country.is 多源降级；单测 `tests/unit/geo.test.js`） |
| 改持久化 / 凭据加密 | `src/controller/store.js`（`Store` / `SecretStore`）、`secrets.js`（字段清单） |
| 改批量测试 / 分页 | `main.js` 的 `testProxyBatch()`；`src/ui/index.js` 的 `renderProxyPool()` |
| 加一个界面按钮 | `src/ui/index.html` + `index.js` + `index.css`，**并在 `preload.js` 加通道** |
| 改检测页 | `src/ui/fp-panel.html`（单文件，内联 CSS/JS） |
| 改打包配置 | `package.json` 的 `build` 段 |

---

## 3. 常见开发任务（照着做）

### 3.1 新增一个指纹维度

以「增加 `navigator.maxTouchPoints` 伪装」为例：

1. `fp-data.js`：加取值范围
   ```js
   maxTouchPoints: [0, 0, 0, 1, 5],
   ```
2. `fp-gen.js`：生成到 fingerprint
   ```js
   fp.maxTouchPoints = pick(POOL.maxTouchPoints);
   ```
3. `fp-script.js`：注入伪装（放在 IIFE 内，和其它 getter 覆写同级）
   ```js
   def(navigator, 'maxTouchPoints', fp.maxTouchPoints);
   ```
   > `def` 是本项目已有的工具函数，内部用 `Object.defineProperty` + getter，注意别直接赋值（`Object.defineProperty` 才能盖住原生 getter）。
4. `fp-panel.html`：`sysInfo()` 里加一行展示，方便验证。

**验证**：`npm test` → 启动一个环境 → 检测页看数值是否等于 `profiles.json` 里该环境的 `fingerprint.maxTouchPoints`。

### 3.2 新增一个免费代理源

```js
// src/controller/proxy-sources.js
{ id: 'my-source', name: '某源', url: 'https://example.com/proxies.txt',
  group: 'http', scheme: 'http', cap: 300, parse: parseHostPort }
```

- `parse` 可复用：`parseHostPort`（纯 `ip:port`）、`parseUriList`（`socks5://...`）、`parseGeonode`（JSON API）、`parseJsonl`、`parseCnHtmlTable`（国内 HTML 表格）
- `cap`：单源最多取多少条（**必须设**，否则一个上万条的源会把抽样池占满）
- `cn: true`：标记国内源（抽样时会保底）
- 加完跑 `npm run test:sources`，它会断言"关键源必须可达"

### 3.3 新增一个 IPC 通道

三处**必须同时改**，漏一处就是「未知通道」：

1. `main.js`：`ipcMain.handle('域:动作', async (e, ...args) => {...})`
2. `preload.js`：`channels` 数组里加 `'域:动作'`
3. `src/ui/index.js`：`api.invoke('域:动作', ...)`

改完跑 `npm test`，`tests/unit/channels.test.js` 会做三方静态比对。

### 3.4 调试浏览器内部

```js
// 主进程里
const ip = await cdp.getEgressIp(port, 15000);          // 读浏览器出口 IP
await cdp.navigateTo(port, 'https://example.com');
const v = await cdp.verifyFingerprint(port, profile);   // 逐项比对指纹
```

也可以直接用 Chrome DevTools 连 `http://127.0.0.1:<port>/json`（启动日志里有端口）。

---

## 4. 关键实现注意事项与已知边界

> 以下约束均来自实际实现经验并有测试用例覆盖，二次开发时请遵循对应约定。

### 4.1 CDP

1. `Page.addScriptToEvaluateOnNewDocument` **只对后续导航生效** → 注入完必须 `Page.reload`，否则用户看到的还是旧指纹。
2. `Page.enable` / `Fetch` 域**只能在 target-level WebSocket** 上调用，browser-level WS 上无效。
3. `Fetch.enable` 后**必须处理 `Fetch.requestPaused`**，否则所有请求被暂停 → 浏览器卡死；而且**无认证代理绝对不要开** Fetch（每个请求 pause→continue 会引入巨大延迟）。
4. `Target.targetCreated` 事件的 `targetInfo` **不含 `webSocketDebuggerUrl`**，要另外查 `http://127.0.0.1:<port>/json/list`；注意事件字段是 `targetId`，HTTP 接口字段是 `id`。

### 4.2 超时（最容易漏）

5. `socket.setTimeout(ms)` 是**空闲计时器**，对端每吐 1 个字节就重置 → "慢速滴流 / 半握手"的代理会让超时**永不触发**。
   凡是 `await` 一个网络探测的地方，都要再压一层**绝对计时器**（`setTimeout`）或顶层 `Promise.race` 硬上限。
   > 参考 `egress.js` 的实现与 `npm run test:egress`。

### 4.3 代理

6. `--proxy-server` **不支持**内嵌账号密码 → 认证代理必须走 `proxy-relay.js`。
7. 中继里移除 `data` 监听前必须 `raw.pause()`，否则 `unshift()` 回去的 TLS 字节会被 flowing 模式丢掉。
8. 补 `Proxy-Authorization` 必须插在 `\r\n\r\n` **之前**，拼到 body 位置会导致上游一律 407。
9. 判断代理"可用"**必须做出口 IP 取证**：CONNECT 200 会假成功（fake-ip 模式），能连 example.com 也不代表能转发。
10. 免费代理是分钟级时效，"同步时可用" ≠ "启动时可用" → 启动、检测两个环节都要实时验证，并准备救援。
11. 换代理/换节点后**必须重启 Chrome**，Chrome 的 socket 池会复用旧连接。

### 4.4 mihomo 内核

12. GitHub release / raw 在国内经常不通 → 用 `gh-proxy.com` / `ghfast.top` 镜像；Windows 的 `tar` **不支持 zip**，解压用 PowerShell `Expand-Archive`。
13. 内核 `/proxies` 返回 `{proxies:{...}}`，但 `listGroups` 拿到的是 proxies 对象本身；组字段是 `all` / `now` / `type`。
14. 节点**重名会让内核 fatal**（`duplicate name`）→ 导入时必须去重。
15. 订阅 YAML 里非法 DNS 通配符（`+.bilivideo.+`）会让内核 fatal → 生成配置前清理。
16. 需要 GeoSite.dat / geoip.metadb，必须预置到 `resources/mihomo/` 并用 `-d workDir` 加载。
17. 测试/开发前**先杀掉残留 `mihomo.exe`**，否则它占着 7897，新内核会改用 7890，你会对着错误端口调试半天。

### 4.5 指纹

18. `applyRegionFingerprint` **不能写 `profile.options`**，只能改 `fingerprint`；否则降级直连后无法恢复用户配置。
19. Canvas 噪声在**同一环境内必须恒定**（用环境 ID 做种子），每次刷新都变比不伪装更可疑。
20. `fp-script.js` 里的 `\\s` 是模板字符串转义，最终注入的是 `\s` —— **不要"修"它**。

### 4.6 工程

21. 新增 IPC 漏加 `preload.js` 白名单 → UI 报"未知通道"，功能"点了没反应"。
22. 同作用域重复 `const` 声明 → 整个文件 SyntaxError → UI 全崩；改完必须 `node --check`。
23. 渲染层动态渲染的元素**不能在初始化时 `addEventListener`**，元素还不存在会抛错中断后续绑定。
24. 在自动化脚本中调用 PowerShell 时，建议将命令写入 `.ps1` 文件后执行，避免命令行多层转义问题。
25. 纯异步脚本（只有 socket 回调）可能提前退出，用 `setInterval(()=>{},1000)` 保活。

### 4.7 存储与加密（v2.4.5 新增）

26. `secrets.js` 的字段路径**以整个存储文件的根对象为起点**：正确写法是 `profiles.*.proxy.fixed.password`，写成 `proxy.fixed.password` **不报错、只是不加密**。改完用 `npx electron scripts/verify-secrets.js` 验（它会真的检查磁盘上有没有明文）。
27. `Store` 自愈写回主文件时必须直接 `fs.writeFileSync`，**不能走 `write()`** —— `write()` 会先把"坏的主文件"复制成 `.bak`，把好备份覆盖掉。
28. `.bak` 只在"写之前"生成：一个文件第一次写入时没有备份，这是正常的；测试自愈要写两次再破坏主文件。

### 4.8 地区标注（v2.4.5 新增）

29. ip-api 国内直连可能 10s+，超时不要设太短（本项目 12s + 重试 1 次）；它限流时返回**对象**而不是数组，必须把这种情况当成"接口失败"记录，而不是"没有结果"。
30. 只查公网 IPv4：订阅代理在池里的 `host` 是 `127.0.0.1`，拿它去查归属地只会浪费配额并制造噪音（`geo.isPublicIpv4()` 已过滤回环/私网/CGNAT）。
31. 兜底接口 `https://api.country.is/<ip>` 只返回国家码，够用来补 `region`，但**不覆盖**主接口已拿到的城市。

---

## 5. 测试要求

提交前必须：

```bash
node --check src/controller/*.js src/ui/index.js   # 语法
npm test                                           # 51 项单元 + 静态一致性
npm run test:relay                                 # 12 项中继
npm run test:egress                                # 5 项取证上限
```

涉及代理/内核的改动，再跑：

```bash
npm run test:sources    # 代理源巡检
npm run test:channel    # 一环境一通道端到端（需要真实网络）
npm run test:chrome     # 真实 Chrome 端到端（需要本机 Chrome）
```

涉及存储/加密/地区标注的改动：

```bash
npx electron scripts/verify-secrets.js          # 凭据加密（真实 DPAPI，10 项）
node tests/integration/test-region-tagging.js   # 地区标注（真实网络，多源兜底）
```

> 集成测试里对免费代理的断言要**先实时取证再断言**，不要硬编码 IP（免费代理分钟级失效，硬编码必然假失败）。

---

## 6. 打包

```bash
npm run build:win
```

产物在 `dist/`：

- `浏览器环境指纹插件 Setup x.y.z.exe` —— NSIS 安装包
- `浏览器环境指纹插件 x.y.z.exe` —— 便携版

打包注意：

- `extraResources` 必须包含 `resources/mihomo/mihomo.exe`、`GeoSite.dat`、`geoip.metadb`；
- 代码里取内核路径要判断是否打包态（`app.isPackaged` / `process.resourcesPath`）；
- 图标 `app-icon.ico` 需要包含 256×256 尺寸。

---

## 7. 代码风格约定

- 纯 CommonJS（主进程） / 浏览器原生 JS（渲染层），不引入构建工具；
- 中文注释写「为什么」，英文标识符写「是什么」；
- 每个修复都在注释里留**问题现象**（"旧实现会……"），方便后来人判断能不能改；
- 日志用结构化字段：`logger.info('事件名', { key: value })`。

---

## 8. 提 PR 前自检

- [ ] `npm test` 全绿
- [ ] 新增 IPC 已在 `preload.js` 白名单
- [ ] 新增网络探测都有绝对超时
- [ ] 涉及代理的改动验证过「出口 IP 真的变了」
- [ ] 文档同步更新（README / ARCHITECTURE / 本文件）
