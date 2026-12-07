# 发布流程（GitHub 开源 / 出安装包）

> 面向维护者。按顺序做完就是一次完整发布。

---

## 0. 一次性准备

### 0.1 本地环境

```bash
node -v            # ≥ 18
npm install
npm run fetch:mihomo   # 新克隆的仓库需要：下载内置内核（约 62MB）
```

> `resources/mihomo/*.exe|*.dat|*.metadb` 不进 git（体积大）。没跑过这个脚本时 `npm start` 会因为找不到内核而报错。

### 0.2 GitHub 仓库

```bash
git init -b main          # 已初始化过就跳过
git add -A
git commit -m "feat: init"
git remote add origin https://github.com/<你的账号>/<仓库名>.git
git push -u origin main
```

> 推送需要凭据：HTTPS 用 Personal Access Token（`repo` 权限），或配置 SSH key。
> **本项目不会、也不应该把 token 写进代码或文档。**

---

## 1. 版本发布步骤

### 1.1 改版本号（三处保持一致）

| 位置 | 字段 |
|---|---|
| `package.json` | `"version": "2.4.3"` |
| `src/ui/index.html` | `<p>版本 2.4.3</p>` |
| `docs/PROJECT_CHANGELOG.md` | 顶部新增 `## v2.4.3（日期 简述）` |

### 1.2 跑测试

```bash
node --check src/controller/*.js src/ui/index.js
npm test
npm run test:relay
npm run test:egress
npm run test:sources     # 需要网络
```

全绿再继续。

### 1.3 打包

```bash
npm run build:win
```

产物（`dist/`）：

| 文件 | 说明 |
|---|---|
| `浏览器环境指纹插件-安装包-x.y.z.exe` | NSIS 安装包（可选安装目录、建桌面/开始菜单快捷方式、带卸载） |
| `浏览器环境指纹插件-便携版-x.y.z.exe` | 便携版，双击即用 |
| `win-unpacked/` | 解包目录，用于排查"打包后才出现"的问题 |

### 1.4 冒烟测试（必做）

1. 双击 `Setup` 安装到默认目录 → 桌面快捷方式能启动；
2. 界面版本号显示正确；
3. 「设置 → Chrome 路径」能探测到本机 Chrome；
4. 新建一个环境 → 启动 → 检测页能打开；
5. 检查 `<安装目录>\resources\mihomo\` 里三个文件都在；
6. 卸载 → 确认 `%APPDATA%\浏览器环境指纹插件\` 数据**没有被删**（升级不丢配置）。

### 1.5 打 tag 并推送

首次推送或换仓库，可直接用脚本（会自动校验仓库/分支/地址并设置 origin）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\push-github.ps1 -RepoUrl https://github.com/<你的用户名>/<仓库名>.git
```

> HTTPS 地址会弹出浏览器让你登录 GitHub，凭据存进 Windows 凭据管理器，**不需要把 Token 写进命令**。

手动方式：

```bash
git add -A
git commit -m "chore(release): v2.4.5"
git tag -a v2.4.5 -m "v2.4.5"
git push origin main --tags
```

### 1.6 发 GitHub Release

网页操作：**Releases → Draft a new release** → 选 `v2.4.5` → 上传 `dist/` 里两个 exe → 粘贴 CHANGELOG 对应段落 → Publish。

或用 `gh` CLI：

```bash
gh release create v2.4.5 \
  dist/浏览器环境指纹插件-安装包-2.4.5.exe \
  dist/浏览器环境指纹插件-便携版-2.4.5.exe \
  --title "v2.4.5" \
  --notes-file docs/RELEASE_NOTES_2.4.5.md
```

> 中文文件名在 GitHub Release 里会被 URL 编码，浏览器下载时显示正常；如果命令行上传遇到编码问题，可先在 `dist` 里改成英文名再传，或直接网页拖拽上传。

---

## 2. 打包常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 打包后启动提示找不到 mihomo | `extraResources` 没带上 / 路径判断错 | 确认 `resources/mihomo/*` 存在；`proxy-core.js` 里用 `process.resourcesPath` 判断打包态 |
| 安装包 200MB+ | Electron 运行时 + 内核 50MB + geodata 12MB | 正常；可用 `"compression": "maximum"` 换体积（构建更慢） |
| 构建卡在下载 electron | 国内网络 | `.npmrc` 已配 `electron_mirror`；仍失败时设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` |
| 杀软报毒 | 未签名的 Electron 应用常见误报 | 提交误报，或购买代码签名证书（`win.certificateFile`） |
| 图标不显示 | ico 缺少 256×256 | 用包含 16/32/48/256 多尺寸的 ico |

---

## 3. 发布检查清单

- [ ] 三处版本号一致
- [ ] 测试全绿（unit / relay / egress / sources）
- [ ] CHANGELOG 已写（含"为什么改"，不只写"改了什么"）
- [ ] `npm run build:win` 成功
- [ ] 安装包冒烟测试通过（含卸载不删数据）
- [ ] Release 附件已上传、说明清晰
- [ ] README 的下载链接/releases 路径可用

---

## 4. 回滚

1. 删除有问题的 Release（或标记为 Pre-release）；
2. 重新 `git tag` 上一版本号并发布；
3. 用户侧：覆盖安装旧版即可，`mirage-data` 不受影响。

---

## 5. 关于"上线"的现实约束

本项目是**桌面应用**，没有服务端。所谓"上线"= GitHub 仓库 + Release 安装包，不涉及服务器部署。

如果你要的是"能分享给别人的下载链接"，GitHub Release 就是最合适的方案；
若在国内分发，GitHub 下载可能较慢，可另外上传到对象存储/网盘，README 里附镜像地址。
