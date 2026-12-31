## 新增功能
- **指纹体检**：在环境详情页对运行中的环境执行 30+ 项真实指纹采集与逐项比对，输出 0–100 评分，并分别列出不一致项、已通过项与跳过项。
- **WebGPU 与更多指纹维度**：新增与 WebGL 指向同一显卡的 WebGPU 适配器信息伪装（厂商/架构/设备 ID/型号）、`Intl` 默认区域一致化、OffscreenCanvas 与 WebGL `readPixels` 噪声、媒体设备/语音列表/存储配额原型级补丁，以及 WebRTC 候选地址清洗校验。
- **Worker 与跨站 iframe 一致性注入**：Dedicated Worker、Shared Worker 与跨站 iframe（OOPIF）中的 `navigator`、时区、语言和 OffscreenCanvas 现在与主页面保持一致。
- **Cookie 导入导出与清除**：在「环境工具」中可导出通用 Cookie JSON（兼容常见 Cookie 扩展字段）、导入到其他环境迁移登录态，或一键清除当前环境全部 Cookie；导入时自动校验域名、路径、SameSite 与过期时间。
- **备份与迁移（`.miragebak`）**：支持导出全部或已选环境，可选附带代理池；可设置口令加密（scrypt + AES-256-GCM）。备份不包含 Cookie、缓存与明文代理密码，导入时始终创建新环境且不覆盖现有环境。
- **批量管理**：环境卡片支持多选与全选当前筛选结果，可批量启动、批量关闭、仅导出所选环境。
- **复制环境**：一键复制分组、备注、选项与代理配置，并生成全新种子、机器码与指纹。

## 优化与改善
- 代理地区联动时同步更新环境的默认 `Intl` 区域与当前时区偏移，避免语言列表与时区/区域不一致。
- 检测页面板新增 Audio 指纹、WebGPU 适配器、Intl 区域、UA-CH 平台、窗口尺寸、语音列表、媒体设备数量与 WebRTC 泄漏检查。
- 列表搜索范围扩展到名称、分组、备注、机器码、节点、地区与出口 IP；无匹配结果时给出明确提示。
- 旧版本环境在升级后自动补齐 WebGPU 与区域字段，不改变已有种子、机器码与其余指纹维度。
- 初始指纹校验不再调用 `Runtime.enable`，减少不必要的自动化特征暴露。

## 已知问题修复
- 修复媒体设备枚举中 `deviceId` 读取自引用导致设备列表不可用的问题。
- 修复切换代理地区后环境 `locale` 与语言列表不同步的问题。
- 修复应用内更新下载后仅校验文件大小、未校验内容摘要的问题：现在同时校验文件大小与 GitHub Release 提供的 SHA-256（digest）。
- 修复本机检测页面板 HTTP 接口未限制来源的问题：增加 Host / `Sec-Fetch-Site` / Origin 同源校验与代理端口白名单。
- 修复主窗口未限制外部导航与新窗口的问题：启用内容安全策略（CSP）、渲染沙箱并禁止外部导航、新窗口与 `webview` 挂载。

## 下载与安装
- 安装版：`browser-env-fingerprint-Setup-3.0.0.exe`（推荐，支持覆盖安装、卸载默认保留个人数据）
- 便携版：`browser-env-fingerprint-Portable-3.0.0.exe`（免安装，双击运行）
- 升级与数据安全：直接覆盖安装即可保留原有环境、订阅与配置；如需彻底卸载，可在卸载向导或应用内「关于」页选择是否删除个人数据。
- 系统要求：Windows 10/11（x64），本机需安装 Google Chrome。
- 关于 Windows SmartScreen：当前版本未配置商业代码签名证书，首次从浏览器下载仍可能出现 SmartScreen「未知发布者」提示。请先核对下方 SHA-256，确认文件完整后再点击「更多信息」→「仍要运行」；开启 Windows 11 Smart App Control 的设备可能直接拦截未签名程序。

SHA-256：
```text
163ab3dd115300c4eea1b99bb73cd4ccbcfad494713eeb3357b07ec0fdaad24e  browser-env-fingerprint-Setup-3.0.0.exe
b875c18254da37c760a7c316a07b4491b4d9546e1f9ab9777cae008d027ce612  browser-env-fingerprint-Portable-3.0.0.exe
```
