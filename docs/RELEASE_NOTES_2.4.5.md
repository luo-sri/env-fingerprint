# v2.4.5

给**真实 Chrome** 加一层多环境隔离：每个环境 = 独立浏览器身份 + 独立代理出口 IP + 独立设备指纹 + 独立 Cookie/书签/扩展。

一句话：**一个环境 = 一台虚拟机 = 一个独立 IP = 一个独立设备指纹**。

---

## 这个版本做了什么

### 稳定性加固
- **地区标注多源降级**：ip-api（12s + 失败重试）→ `api.country.is` 并发兜底；两个来源都查不到才报错，失败原因可见。过滤回环/私网地址，不再拿 `127.0.0.1` 浪费查询配额
- **凭据落盘加密**：代理密码、订阅链接（含 token）使用 Windows DPAPI（Electron `safeStorage`）加密，磁盘上为 `enc:v1:` 密文；旧明文数据自动兼容
- **存储自愈**：写盘前自动备份 `.bak`，主文件损坏时用备份恢复并修复（防止配置写坏导致"环境全部消失"）
- **批量测试并发**：代理池「测试全部」改为 8 并发 + 进度事件，38 条从数分钟降到约 50 秒
- **代理池分页**：每页 60 条，筛选变化自动回到第 1 页，失败徽章可悬停查看原因
- **日志轮转**：超过 5MB 自动滚为 `controller.log.1`
- **换 IP 失败引导**：没有订阅时明确提示去导入，而不是只留一句报错

### 新增能力
- `MIRAGE_DATA_DIR` 环境变量：可把数据目录放到指定位置（便携版放 U 盘、多实例隔离调试）
- `scripts/capture-screenshots.js`：CDP 截取界面并**在页面层自动脱敏**（IP / 机器码 / 显卡型号 / 指纹哈希）

---

## 下载哪个

| 文件 | 说明 |
|---|---|
| `browser-env-fingerprint-Setup-2.4.5.exe` | **推荐**。NSIS 安装包，可选安装目录、创建桌面/开始菜单快捷方式、可从"程序和功能"卸载 |
| `browser-env-fingerprint-Portable-2.4.5.exe` | 免安装，双击直接运行，可放 U 盘，不写注册表 |

> 本地构建产物是中文名（`浏览器环境指纹插件-安装包-x.y.z.exe` / `-便携版-x.y.z.exe`），与上面两个附件是同一文件。
> GitHub Release 会清洗附件名中的非 ASCII 字符（中文会变成 `-.`），所以上传时使用英文名。

**系统要求**：Windows 10/11（x64）；本机需已安装正式版 Google Chrome；首次启动会自动探测 Chrome 路径，探测失败可在「设置 → Chrome 路径」手动指定。

---

## 三步上手

1. **导入代理**（决定能不能上外网）：打开「IP 代理池 → 导入订阅」，粘贴机场订阅链接或 Clash YAML。
   > 内置免费代理只能满足「换 IP」，**不能稳定访问 Google / ChatGPT**——要翻墙请用付费订阅节点。
2. **新建环境**：选地区模板、代理模式，保存。
3. **启动并验证**：自动打开检测页，看「出口 IP」是否等于代理 IP、10 个海外站点测速是否正常。

数据目录：`%APPDATA%\浏览器环境指纹插件\mirage-data\`（迁移电脑时拷走整个目录即可）。

---

## 已知限制（不是 bug）

1. 免费代理时效为分钟级，且绝大多数不具备翻墙能力（实测 20 个中 0 个能访问 Google）；
2. 指纹伪装采用 JS 注入方式，弱于 Chromium 源码级修改，无法保证通过任何特定平台的风控；
3. 任务栏图标与名称仍显示 Chrome —— 内核是真实 Chrome，本项目不重编译 Chromium；
4. 使用本项目需遵守所在地法律法规与目标平台服务条款，详见 [免责声明](https://github.com/luo-sri/env-fingerprint/blob/main/DISCLAIMER.md)。

---

## 完整变更

见 [CHANGELOG](https://github.com/luo-sri/env-fingerprint/blob/main/docs/PROJECT_CHANGELOG.md) 与 [项目分析](https://github.com/luo-sri/env-fingerprint/blob/main/docs/PROJECT_ANALYSIS.md)。
