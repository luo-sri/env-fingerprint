/**
 * fp-preload.js — 环境浏览器内容视图指纹预加载脚本
 *
 * 运行在 content WebContentsView 中（webPreferences: contextIsolation:false, sandbox:false, nodeIntegration:false），
 * 在每个 document 的任何页面脚本之前执行，覆盖主世界（main world）。
 * 相比外部 CDP Page.addScriptToEvaluateOnNewDocument：
 *   - 不依赖外部控制器 WS 连接时序（不会因跨进程导航 / about:blank 初始页 / 200ms 延迟加载而漏注入）；
 *   - 普通标签、新建标签、无痕标签、file:// 新标签页、跨进程导航、iframe 子框架均同样生效。
 * 仅向主世界注入指纹补丁，不向 window 暴露任何 Node / Electron 能力。
 */
'use strict';

try {
  const fs = require('fs');
  const vm = require('vm');
  const arg = (process.argv || []).find(a => a && a.indexOf('--env-config=') === 0);
  const cfgPath = arg ? arg.slice('--env-config='.length) : '';
  if (cfgPath && fs.existsSync(cfgPath)) {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (cfg && cfg.fpScript) {
      vm.runInThisContext(String(cfg.fpScript), { filename: 'mirage-fp-preload.js' });
    }
  }
} catch (e) {
  // 指纹补丁异常不能影响页面正常加载
}
