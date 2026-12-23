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
| `package.json` | `"version": "2.6.0"`（窗口版本徽章由 `app:version` 自动读取，无需手改 HTML） |
| `package-lock.json` | 根 `version` 同步更新 |
| `docs/PROJECT_CHANGELOG.md` | 顶部新增 `## v2.6.0（日期 简述）` |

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

产物（`dist/`，本地产物保留中文名便于辨别）：

| 文件 | 说明 |
|---|---|
| `指纹环境浏览器-安装包-x.y.z.exe` | NSIS 安装包（可选安装目录、建桌面/开始菜单快捷方式、免 UAC、带自定义卸载选择页） |
| `指纹环境浏览器-便携版-x.y.z.exe` | 便携版，双击即用（免 UAC） |
| `win-unpacked/` | 解包目录，用于排查"打包后才出现"的问题 |

### 1.4 冒烟测试（必做）

1. 静默安装到临时目录（`/S /D=D:\mirage-test-install`，全程不弹 UAC）→ 桌面快捷方式指向正确；
2. 启动已安装应用（建议用 `MIRAGE_DATA_DIR` 隔离）→ 版本号显示正确、检测页正常打开；
3. 覆盖安装一次新版 → 确认原有 JSON 配置与订阅 `subscription.yaml` SHA-256 完全不变、旧品牌失效快捷方式被清理；
4. 卸载用 `/S /KEEPUSERDATA`（或未加删除参数的默认卸载）→ 应用文件与快捷方式移除，个人数据保留；
5. 检查 `<安装目录>\resources\mihomo\` 里三个文件都在；
6. **`/DELETEUSERDATA` 只允许在完全隔离/虚拟机环境测试**，切勿在存有真实用户数据的电脑上运行。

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

或用 `gh` CLI（**必须先复制为英文附件名再上传**）：

```bash
mkdir -p .tmp/release-upload
cp "dist/指纹环境浏览器-安装包-x.y.z.exe" .tmp/release-upload/browser-env-fingerprint-Setup-x.y.z.exe
cp "dist/指纹环境浏览器-便携版-x.y.z.exe" .tmp/release-upload/browser-env-fingerprint-Portable-x.y.z.exe
gh release create "v2.6.0" \
  .tmp/release-upload/browser-env-fingerprint-Setup-2.6.0.exe \
  .tmp/release-upload/browser-env-fingerprint-Portable-2.6.0.exe \
  --title "v2.6.0" \
  --notes-file docs/RELEASE_NOTES_2.6.0.md
```

> **关键约束（不可违反）**：
> 1. GitHub 会把非 ASCII 附件名清洗成 `-.` 乱码，`gh release upload` 上传中文名也会乱码；
> 2. 应用内更新器 `src/controller/updater.js` 固定匹配 `browser-env-fingerprint-Setup-<version>.exe`（正则 `/Setup.*\.exe$/i`），下载地址也是按此英文名拼出的。
> 因此 Release 附件名必须是 `browser-env-fingerprint-Setup-x.y.z.exe` 与 `browser-env-fingerprint-Portable-x.y.z.exe`。仓库 slug 若修改必须同步改 `updater.js` 的 `DEFAULT_REPO` 并重新打包，否则旧用户应用内更新会失效。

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
