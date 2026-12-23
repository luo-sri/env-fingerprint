# 维护手册

> 给项目维护者（包括未来的你）看的：出问题先查这里，别急着重装。

---

## 1. 常用维护命令

```bash
npm start              # 启动控制器
npm test               # 单元测试（29 项）
npm run test:relay     # 认证代理中继（12 项）
npm run test:egress    # 出口 IP 取证"必须有返回"（5 项）
npm run test:sources   # 代理源巡检（6 项）
npm run test:channel   # 一环境一通道端到端（需要网络）
npm run test:chrome    # 真实 Chrome 端到端（需要本机 Chrome）
npm run build:win      # 打 Windows 安装包 + 便携版
```

---

## 2. 关键路径

| 内容 | 路径 |
|---|---|
| 环境配置 | `%APPDATA%\浏览器环境指纹插件\mirage-data\profiles.json` |
| 设置 | `%APPDATA%\浏览器环境指纹插件\mirage-data\settings.json` |
| 代理池 | `%APPDATA%\浏览器环境指纹插件\mirage-data\proxypool.json` |
| 日志 | `%APPDATA%\浏览器环境指纹插件\mirage-data\controller.log` |
| Chrome 数据 | `%APPDATA%\浏览器环境指纹插件\mirage-data\chrome-profiles\<id>\` |
| 内核工作目录 | `%APPDATA%\浏览器环境指纹插件\mirage-data\proxy-core\`（含运行时生成的 `config.yaml`、日志） |
| 内置内核 | `<安装目录>\resources\mihomo\mihomo.exe`（开发态：`resources/mihomo/`） |

---

## 3. 日志怎么读

`controller.log` 是逐行 JSON 风格日志，关键字段：

| 关键字 | 含义 |
|---|---|
| `启动 Chrome` | 打印完整启动参数（含代理端口），排查代理问题第一现场 |
| `明文代理取证通过` | 该环境最终使用的代理与出口 IP |
| `环境通道就绪` | 内核通道端口 / 节点 / 出口 IP |
| `代理取证失败` | 某个候选代理为什么被淘汰（超时 / 无 IP / 同本机 IP） |
| `检测时自动救援代理成功` | 环境原代理失效，已自动换掉 |
| `内核配置已热加载` / `内核热加载失败` | 订阅节点变更是否生效 |
| `[代理池] 出口 IP 取证通过` | 同步时真正可用的代理数量 |

常用检索：

```bash
# 看某环境最近发生了什么
grep "profileId\":\"<id>" controller.log | tail -50

# 看代理失败原因分布
grep "代理取证失败" controller.log | tail -30
```

---

## 4. 故障排查表

### 4.1 启动相关

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 启动失败：`未找到 Chrome` | 没装 Chrome / 装在非标准路径 | 设置里手动指定 `chrome.exe`，或点「重新探测」 |
| 启动失败：`尝试了 N 个代理均无法改变出口 IP` | 池里代理全部失效 | 重新同步代理；或导入订阅 |
| 启动失败：`出口 IP 与本机真实 IP 相同` | 代理是透明代理 / 假代理 | 换代理，不要用这类 |
| 启动后浏览器白屏、`localhost` 打不开检测页 | 加了 `<-loopback>` 或 bypass 列表被改坏 | 检查 `chrome-launcher.js` 的 `--proxy-bypass-list` |
| 启动很慢（>30s） | 代理响应慢 / 候选多 | 看日志里每个候选的取证耗时；用订阅节点替代免费代理 |

### 4.2 代理与内核

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 导入订阅提示解析失败 | 订阅链接失效 / 需要 UA / 返回的是 base64 | 用「粘贴节点链接」方式导入；或浏览器打开订阅链接确认内容 |
| 内核起不来 | 残留 `mihomo.exe` 占用端口 / 配置非法 | 任务管理器结束 `mihomo.exe`；删 `proxy-core` 目录重导 |
| 日志出现 `duplicate name` | 订阅里节点重名 | 已在导入时去重（加 `#2` 后缀），若仍出现请贴日志 |
| 日志出现 `DNS ResolverRule invalid domain` | 订阅 YAML 有非法 DNS 通配符 | 已有清理逻辑（`+.bilivideo.+` → `.com`），若仍出现请贴订阅片段 |
| 订阅节点全部不可用 | 机场节点入口被墙 / 订阅过期 | 换节点或换订阅；日志里搜 `dial tcp` 看是否 `i/o timeout` |
| 全局代理开启后上不了网 | 内核已停但系统代理仍指向 7897 | 「设置 → 全局代理」关一次（会恢复系统代理），或重开应用 |

### 4.3 代理池

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 同步后一个代理都没有 | 源全挂 / 网络被墙 / 系统代理异常 | 先确认能访问 `cdn.jsdelivr.net`；关掉全局代理再同步 |
| 同步成功但池里很少（<10） | 免费代理当期存活率低 | 正常现象，多同步几次；长期方案用订阅 |
| 代理不显示地区 | `ip-api.com` 被限流 | 点「🌍 补全地区」重试；仍不行看日志 `[地区标注]` |
| 显示可用但进环境失效 | 免费代理分钟级失效 | 已做自动救援；根因是免费代理本身，换订阅 |

### 4.4 指纹

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 指纹全变回真实值 | CDP 注入失败 / 页面是已加载状态未 reload | 看日志 `CDP 注入`；确认注入后有 `Page.reload` |
| 时区与代理地区不符 | 环境是用旧代理生成的指纹 | 在该环境点「换 IP」或「重新生成指纹」 |
| 语言不是中文 | 指纹被改过 | 语言固定 `zh-CN`，检查 `applyRegionFingerprint` |

### 4.5 打包

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 打包后启动报「找不到 mihomo」 | `extraResources` 未包含 / 路径判断错 | 确认 `resources/mihomo/*` 存在，`proxy-core.js` 用 `process.resourcesPath` |
| 安装包体积过大 | 内核 50MB + geodata 12MB 必然 | 可在 Release 里分开提供，或改用运行时下载（需要网络） |

---

## 5. 备份与恢复

### 备份

```powershell
# 只备份配置（几十 KB）
Copy-Item "$env:APPDATA\浏览器环境指纹插件\mirage-data\*.json" D:\backup\mirage\ -Force

# 连 Chrome 数据一起备份（体积大，含登录态）
Compress-Archive "$env:APPDATA\浏览器环境指纹插件\mirage-data" D:\backup\mirage-full.zip
```

### 恢复

1. 关闭应用（确认任务管理器里没有 `electron.exe` / 应用进程）；
2. 把备份解压回 `%APPDATA%\浏览器环境指纹插件\`；
3. 启动应用。

> ⚠️ **应用运行时写配置文件会被内存覆盖**：任何脚本改 JSON 前必须先退出应用。

---

## 6. 升级与回滚

- 应用：覆盖安装即可，`mirage-data` 不会被删；
- 内核：`resources/mihomo/mihomo.exe` 可单独替换（保持文件名一致），替换后重启应用；
- 回滚：保留上一版安装包 + 一份 `mirage-data` 备份，出问题直接覆盖安装再解压数据。

---

## 7. 定期维护建议

| 频率 | 动作 |
|---|---|
| 每周 | 看一次 `controller.log` 是否有异常堆积；清理 `chrome-profiles` 里已删除环境的目录 |
| 每月 | 检查 `mihomo.exe` 是否有新版本（安全修复）；备份一次配置 |
| 每季度 | 复核订阅节点有效性；清理不再用的环境 |

---

## 7.1 工作区清理规范（v2.4.5 整理后）

**必须保留（删了会丢功能或数据）**
```
src/                源码
tests/              单测 + 集成脚本
docs/               文档（PROJECT_STATUS 是单一事实来源）
resources/mihomo/   内核三件套（61MB，缺了订阅节点全废）
assets/             README 用的架构图
package.json / package-lock.json / app-icon.ico
一键配置订阅.bat/.js   含订阅 token，gitignore，用户的运维脚本
启动浏览器.bat        开发模式一键启动
_archive/           历史归档（0.6MB，v1 备份 + 旧测试脚本 + 审计报告）
```

**可以安全删除（都能重新生成）**
```
dist/win-unpacked/                    打包中间目录（409MB，下次 build 会重建）
dist/*-旧版本号.exe                    旧安装包（新版本打包后即可删）
.tmp/*                                调试脚本、旧 chrome profile、日志（每次调试后清）
node_modules/                         需要时 npm install 重装
```

**交付物（只留当前版本的两个）**
```
dist/浏览器环境指纹插件-安装包-x.y.z.exe      安装包（推荐给普通用户）
dist/浏览器环境指纹插件-便携版-x.y.z.exe       免安装便携版
```

**不是交付物（可删，每次打包会自动重新生成）**
```
dist/builder-debug.yml     electron-builder 的构建快照（记录本次打进了哪些文件、排除了什么），
                           只在排查"打包后才出现的问题"时用来对照，正常运行不需要
dist/*.exe.blockmap        安装包的块哈希索引，只给 electron-updater 做增量（差量）更新用：
                           升级时只下载变化的那几个块。本项目没有接自动更新，所以无用途（约 130KB）
```

**清理命令（Windows PowerShell）**
```powershell
$root = $PWD.Path   # 项目根目录（在仓库根目录下执行）
# 1) 删打包中间目录
Remove-Item "$root\dist\win-unpacked" -Recurse -Force -ErrorAction SilentlyContinue
# 2) 删旧版本安装包（示例：只留 2.4.5）
Get-ChildItem "$root\dist\*.exe" | Where-Object { $_.Name -notlike "*2.4.5*" } | Remove-Item -Force
# 3) 清临时目录（保留用户数据备份）
Get-ChildItem "$root\.tmp" -Force | Where-Object { $_.Name -notlike "userdata-backup*" } | Remove-Item -Recurse -Force
```

**注意**
- `.tmp` 与 `dist` 都在 `.gitignore` 里，不会进版本库，但会占磁盘；
- 若删除 `.tmp` 里的文件时报"正由另一进程使用"，通常是 Windows Defender 正在扫描 `.asar`/`.exe`，等 1~2 分钟或重启后重试即可；
- 用户数据备份（`.tmp/userdata-backup-YYYYMMDD`）建议在升级后确认环境正常再删。

---

## 8. 已知限制（不是 bug）

1. 任务栏图标/名称是 Chrome 的——内核是真实 Chrome，不重编译 Chromium；
2. 免费代理不能稳定翻墙；
3. 免费代理时效分钟级，池子会持续"变少"；
4. JS 注入式指纹弱于 Chromium 源码级修改（商业产品如 AdsPower 是源码级）；
5. Chromium 强制 loopback 直连，本地服务不走代理；
6. TUN 模式需要管理员权限。
