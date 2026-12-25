<!--
GitHub Release 标准正文模板
使用方法：复制本模板，将占位条目替换为该版本的真实变更，并删除空段落。
发布前执行：node scripts/check-release-notes.js <本文件路径>

写作规范：
- 只写「新增了哪些功能、做了什么优化与改善、修复了哪些已知问题」，以及下载安装与校验信息。
- 不写入需求来源、用户原话、需求编号复述、AI 对话或提示词、根因排查过程、内部称呼与本机路径。
- 附件统一使用英文名（安装版 browser-env-fingerprint-Setup-x.y.z.exe，便携版 browser-env-fingerprint-Portable-x.y.z.exe）。
-->

## 新增功能
- <!-- 简述新增能力及其用途，避免宣传口号 -->

## 优化与改善
- <!-- 简述交互、性能、兼容性、稳定性或界面体验的改进 -->

## 已知问题修复
- <!-- 简述已修复的具体问题现象与修复后的表现，不写排查过程 -->

## 下载与安装
- 安装版：`browser-env-fingerprint-Setup-x.y.z.exe`（推荐，支持覆盖安装、卸载默认保留个人数据）
- 便携版：`browser-env-fingerprint-Portable-x.y.z.exe`（免安装，双击运行）
- 升级与数据安全：直接覆盖安装即可保留原有环境与配置；如需彻底卸载，可在卸载向导或应用内「关于」页选择是否删除个人数据。
- 系统要求：Windows 10/11（x64）。
- 关于 Windows SmartScreen：请按该版本真实签名情况如实说明（未签名版本说明「当前版本未配置商业代码签名证书，首次下载仍可能出现 SmartScreen 未知发布者提示」，说明先核对下方 SHA-256 确认文件完整后再点击「更多信息」→「仍要运行」，并提示开启 Smart App Control 的 Windows 11 设备可能直接拦截未签名程序；若已配置受信任证书并签名验证通过，则说明已做带时间戳的代码签名）。

<!-- 如有真实计算并核对过的 SHA-256，取消下方代码块注释并填入准确值；否则删除本代码块，严禁编造。 -->
<!--
SHA-256：
```text
<64位哈希>  browser-env-fingerprint-Setup-x.y.z.exe
<64位哈希>  browser-env-fingerprint-Portable-x.y.z.exe
```
-->
