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

### 1.3 打包与签名（条件签名流水线）

```bash
npm run build:win
npm run verify:win-artifacts            # 自动按实际签名/未签名一致性校验元数据、asInvoker、SHA-256
```

`npm run build:win` 已改为调用 `scripts/build-win.js`（electron-builder 编程式包装器）：

- **无签名凭据时**：正常执行未签名构建并保留图标/版本元数据（`signAndEditExecutable: true`），控制台明确警告 SmartScreen 风险；`win.signExts` 默认含 `"!mihomo.exe"`（不给上游 mihomo 二进制附加签名）。
- **有受信任传统代码签名证书时**（任选其一）：
  - 环境变量 `WIN_CSC_LINK` 或 `CSC_LINK`（PFX 路径或 https 地址）+ `WIN_CSC_KEY_PASSWORD` / `CSC_KEY_PASSWORD`；
  - 或 `npm run build:win -- --certificate-file <pfx路径>`（或 `--certificate-sha1 <证书库指纹>` / `--certificate-subject <Subject>`）。
  - 自动设置 `forceCodeSigning: true`（签不上直接构建失败，绝不静默降级为未签名）、`signingHashAlgorithms: ['sha256']` 与 RFC 3161 时间戳（默认 `http://timestamp.digicert.com`，可用 `--tsa-url` 覆盖）。
  - 构建后用 `npm run verify:win-artifacts -- --expect signed --publisher-substr "证书CN或组织名"` 校验主程序、安装包、便携版三者签名状态均为 `Valid` 且带时间戳。
- **Azure Artifact Signing（Trusted Signing）**：四个参数必须同时提供（CLI 或环境变量 `AZURE_SIGN_ENDPOINT`、`AZURE_CODE_SIGNING_ACCOUNT_NAME`、`AZURE_CERTIFICATE_PROFILE_NAME`、`AZURE_PUBLISHER_NAME`），并配置 Entra 凭据 `AZURE_TENANT_ID` / `AZURE_CLIENT_ID` / `AZURE_CLIENT_SECRET`（或默认凭据链）；与 `signtoolOptions` 互斥，仅传其一。注意：个人 Public Trust 证书仅限美国/加拿大身份，中国大陆个人不可用；Azure 签名同样需要下载量积累信誉。
- **CI/正式发布强制签名保护**：设置 `--require-signed` 或环境变量 `REQUIRE_CODE_SIGNING=1` 后，若无任何凭据会直接报错退出，防止误发未签名包。`npm run build:dir` 仍用于仅产出 `win-unpacked` 目录。

产物（`dist/`，本地产物保留中文名便于辨别）：

| 文件 | 说明 |
|---|---|
| `指纹环境浏览器-安装包-x.y.z.exe` | NSIS 安装包（可选安装目录、建桌面/开始菜单快捷方式、免 UAC、带自定义卸载选择页） |
| `指纹环境浏览器-便携版-x.y.z.exe` | 便携版，双击即用（免 UAC） |
| `win-unpacked/` | 解包目录，用于排查"打包后才出现"的问题（包装脚本会先把旧目录改名挪开并对并发杀软扫描锁做退避重试） |

> **SmartScreen 合规边界（不可违背）**：不使用自签名证书冒充受信签名，不用 `Unblock-File`/修改 MOTW/关闭 Defender 或 Smart App Control 等方式绕过 Windows 安全机制。无受信证书时，安装包无法保证零 SmartScreen 弹窗，发布说明与 README 必须如实写明，并提供真实 SHA-256 供用户核对。元数据一致性（`author.name` 统一为发布者、`description` 精简、`OriginalFilename`/`FileDescription` 正常）有助于减少「未知/乱码发布者信息」的观感，但不能替代数字签名信誉。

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

先按 [1.7 Release 说明规范](#17-release-说明规范) 编写 `docs/RELEASE_NOTES_<version>.md` 并通过检查脚本，再创建 Release。

网页操作：**Releases → Draft a new release** → 选对应 tag → 上传 `dist/` 里两个 exe（重命名为标准英文附件名）→ 粘贴 `docs/RELEASE_NOTES_<version>.md` 全文（不要直接粘贴含根因分析的 CHANGELOG 内部段落）→ Publish。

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

### 1.7 Release 说明规范

Release 标题保持简洁：`vX.Y.Z`（或 `vX.Y.Z — 指纹环境浏览器`），不带「N 项反馈专项修复」等副标题。

正文模板见 [`.github/release-template.md`](../.github/release-template.md)，结构固定为：

1. `## 新增功能`：新增了哪些功能（没有实质内容时整段省略，不写「无」凑数）；
2. `## 优化与改善`：交互、性能、稳定性、兼容性、界面体验等做了什么优化与改善；
3. `## 已知问题修复`：修复了哪些已知问题（只写问题现象与修复结果）；
4. `## 下载与安装`：英文附件名（Setup / Portable）、系统要求、覆盖升级与数据保留说明、按真实签名状态撰写的 SmartScreen 客观提示（含 SHA-256 核对与 Smart App Control 边界说明，不得承诺未签名可免弹窗）；如有真实核对过的 SHA-256 则附上代码块（可用 `Get-FileHash <file> -Algorithm SHA256` 或 `npm run verify:win-artifacts` 计算）。

**明确禁止写入的内容**：

- 需求来源、用户原话、「用户要求」「内部人员要求」等内部称呼；
- 需求条目编号复述（如「需求13」「需求 7」）、「N 项反馈专项修复」表格或问题清单复盘；
- AI 对话或提示词痕迹（如「需求理解 → 根因定位 → 方案与可行性推理」「prompt」）；
- 根因排查过程、代码级调试日记、沙箱/测试环境踩坑备忘（这类内容放内部开发记录，不进公开 Release）；
- 本机盘符路径（`C:\Users\...`、`D:\...`）、个人目录、订阅链接或 token、特定机场域名、客服 QQ 号码（产品内已有入口，Release 不重复宣传）；
- 夸大口号、拉踩同行的营销话术或「图标丑」「误触」「一键修复 bug」等口语化措辞。

发布前必须运行文案检查脚本（零外部依赖）：

```bash
node scripts/check-release-notes.js
# 或检查指定文件：
node scripts/check-release-notes.js docs/RELEASE_NOTES_x.y.z.md
```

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
- [ ] `docs/PROJECT_CHANGELOG.md` 已记录本次版本变更
- [ ] `npm run build:win` 成功，且 `npm run verify:win-artifacts` 通过（未签名发布核对 `--expect unsigned`，配置证书后核对 `--expect signed`）
- [ ] 安装包冒烟测试通过（免 UAC、覆盖升级保留配置、默认卸载保留个人数据）
- [ ] `docs/RELEASE_NOTES_<version>.md` 按「新增功能 / 优化与改善 / 已知问题修复 / 下载与安装」结构编写，且 `node scripts/check-release-notes.js` 退出码为 0
- [ ] Release 标题简洁（仅版本号），附件已重命名为标准英文名并上传
- [ ] 如正文附 SHA-256，已用 `Get-FileHash` 实测核对与上传附件一致（未核对则不写）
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
