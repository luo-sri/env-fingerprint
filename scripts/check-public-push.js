#!/usr/bin/env node
/**
 * check-public-push.js — 推送公开 GitHub 仓库前的隐私与工作区隔离检查
 *
 * 用法：node scripts/check-public-push.js
 * 零外部依赖，仅检查 git 当前跟踪的文件列表与文本内容：
 *   1. 私有工作区/交接/进度文档、临时目录、构建产物绝不被跟踪；
 *   2. 公开源码与文档中不含高熵订阅 token、内部协作称呼。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const BLOCKED_PREFIXES = [
  'local-docs/',
  'local-backups/',
  '.workbuddy/',
  '.tmp/',
  'dist/',
  'node_modules/',
  '_archive/'
];

const BLOCKED_FILES = new Set([
  'LOCAL_WORKSPACE_GUIDE.md',
  'docs/PROJECT_PROGRESS_LOG.md',
  'docs/PROJECT_HANDOFF.md',
  'docs/PROJECT_STATUS.md',
  'docs/PROJECT_ANALYSIS.md',
  'docs/PROJECT_DECISIONS.md',
  'docs/PROJECT_ISSUES.md',
  '一键配置订阅.js',
  '一键配置订阅.bat'
]);

const TEXT_EXT_RE = /\.(js|md|json|yml|yaml|nsh|html|css|ps1|sh|txt)$/i;

function listTrackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return out.split('\0').filter(Boolean);
}

function main() {
  const errors = [];
  const files = listTrackedFiles();

  for (const f of files) {
    const norm = f.replace(/\\/g, '/');
    if (BLOCKED_FILES.has(norm) || BLOCKED_PREFIXES.some((p) => norm.startsWith(p))) {
      errors.push('私有或本地产物文件被 Git 跟踪：' + norm);
      continue;
    }
    const abs = path.join(ROOT, norm);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024 || !TEXT_EXT_RE.test(norm)) continue;
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }
    // 真实订阅 token 一般是无省略号的 24 位以上随机串（README 的示例 token=… 不会命中）
    const tokenMatch = text.match(/[?&]token=[A-Za-z0-9_-]{24,}/);
    if (tokenMatch) {
      errors.push('疑似真实订阅 token：' + norm + '（命中片段长度 ' + tokenMatch[0].length + '）');
    }
    // 内部称呼（用 unicode 转义避免本检查器源码自身命中）
    const aliasRe = new RegExp('\\u8001\\u677f');
    if (aliasRe.test(text) && norm !== 'scripts/check-release-notes.js') {
      errors.push('公开跟踪文件出现内部称呼字样：' + norm);
    }
    if (/\/local-docs\/|LOCAL_WORKSPACE_GUIDE\.md/.test(text) && /^src\//.test(norm)) {
      errors.push('应用运行代码引用了本地私有交接目录（运行包内不存在该目录）：' + norm);
    }
  }

  if (errors.length) {
    console.error('[FAIL] 公开推送检查未通过：');
    for (const e of errors) console.error('  - ' + e);
    process.exit(1);
  }
  console.log('[OK] 公开推送检查通过：' + files.length + ' 个跟踪文件无私有工作区配置、无高熵订阅 token 与内部称呼泄漏。');
  process.exit(0);
}

main();
