# 贡献指南

感谢你愿意一起完善这个项目。为了减少来回返工，请先看完这几条。

---

## 1. 提 Issue 前

1. 先看 [docs/FAQ.md](docs/FAQ.md) 和 [docs/MAINTENANCE.md](docs/MAINTENANCE.md) 的故障排查表；
2. 确认不是"免费代理失效"这类环境问题（检测页会直接告诉你）；
3. Issue 里请附上：
   - 应用版本（界面左下角）+ 操作系统版本
   - 复现步骤（能稳定复现的最小操作序列）
   - `%APPDATA%\浏览器环境指纹插件\mirage-data\controller.log` 里相关片段（**请先删掉代理账号密码、订阅链接 token**）

---

## 2. 提 PR 前

- [ ] `npm test` 全绿（29 项）
- [ ] `npm run test:relay` 全绿（12 项）
- [ ] `npm run test:egress` 全绿（5 项）
- [ ] 新增 IPC 通道已加到 `src/controller/preload.js` 白名单
- [ ] 新增的网络探测都有**绝对超时**（不能只依赖 `socket.setTimeout`）
- [ ] 涉及代理的改动验证过「出口 IP 真的变了」，而不是"能连上就算通"
- [ ] 文档同步更新（README / docs/ARCHITECTURE.md / docs/DEVELOPMENT.md）

---

## 3. 分支与提交规范

```
main            保护分支，只接受 PR
feat/<简述>      新功能
fix/<简述>       修复
docs/<简述>      文档
```

提交信息（Conventional Commits 精简版）：

```
feat(proxy): 支持 SOCKS5 认证代理
fix(egress): 出口取证超时可能永不返回
docs(readme): 补充打包说明
```

一次提交只做一件事；**不要在同一个提交里混"格式化 + 逻辑改动"**。

---

## 4. 代码风格

- 主进程：CommonJS（`require` / `module.exports`），不引入构建工具；
- 渲染层：浏览器原生 JS，不用框架；
- 注释写"为什么"，尤其是**修复类注释**要说明旧实现的问题（例如 `// 旧实现会……，导致……`）；
- 日志统一：`logger.info('事件', { 字段: 值 })`；
- 不要提交 `node_modules`、`dist`、`mirage-data`、个人配置。

---

## 5. 新增依赖的要求

本项目刻意保持**极少依赖**（运行时只有 `electron` + `ws`）。新增依赖请先说明：

1. 能否用标准库实现？
2. 包的体积与维护活跃度？
3. 是否引入原生模块（会影响打包与跨平台）？

---

## 6. 安全

- 不要提交任何订阅链接、节点信息、代理账号密码；
- 不要为了"方便"给渲染层开放 Node 权限（`nodeIntegration: true`）；
- 新通道默认走 `preload.js` 白名单，不要绕过 `contextIsolation`。

---

## 7. 行为准则

- 就事论事，讨论技术不针对人；
- 不提供、不讨论用于绕过实名/欺诈/侵权的具体方案；
- 对"免费代理能不能翻墙"这类已被反复验证的问题，请先看文档再提问。
