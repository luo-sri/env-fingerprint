#!/usr/bin/env node
/**
 * check-release-notes.js — Release 说明文案规范性检查
 *
 * 用法：
 *   node scripts/check-release-notes.js [file1.md file2.md ...]
 *   不带参数时默认检查 docs/RELEASE_NOTES_*.md
 *
 * 仅依赖 Node.js 内置模块。检查失败退出码为 1，全部通过为 0。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

// 禁止写入公开 Release 说明的措辞与隐私信息正则。
// 覆盖：内部协作/AI 对话痕迹、需求编号复述、根因调试复盘、不专业口语、本机路径与隐私号码。
const FORBIDDEN_PATTERNS = [
  { label: '内部称呼或代写口吻', regex: /老板|作者让我/g },
  { label: '复述用户原话', regex: /用户原话/g },
  { label: 'AI 对话或任务提示词痕迹', regex: /需求理解|方案与可行性|帮我优化|我觉得/g },
  { label: '根因调试复盘或 AI 提示词', regex: /根因定位|根因排查|调试日记|AI\s*提示|提示词|\bprompts?\b/gi },
  { label: '需求条目编号或反馈条数复述', regex: /需求\s*#?\s*\d+|反馈专项|\d+\s*项[^\n]{0,8}反馈|需求逐项/g },
  { label: '口语化或不专业措辞', regex: /血泪|偷偷|误触|图标丑|一键修复\s*bug/gi },
  { label: 'Windows 本机盘符路径', regex: /\b[A-Za-z]:[\\/][^\s`"')]+/g },
  { label: '本机用户目录路径', regex: /C:[\\/]Users/gi },
  { label: '客服 QQ 号码（Release 不重复宣传）', regex: /2831392974/g },
  { label: '疑似订阅 token 参数', regex: /[?&]token=[A-Za-z0-9_-]{8,}/gi },
  { label: '特定机场域名', regex: /kutumu\.one/gi },
];

/** 将 HTML 注释替换为空白并保留换行，避免模板注释触发误判且行号不变。 */
function stripHtmlComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

function getDefaultFiles() {
  const docsDir = path.join(ROOT_DIR, 'docs');
  return fs.readdirSync(docsDir)
    .filter((name) => /^RELEASE_NOTES_.+\.md$/i.test(name))
    .sort()
    .map((name) => path.join(docsDir, name));
}

function checkFile(filePath) {
  const errors = [];
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return [`无法读取文件：${err.message}`];
  }

  if (!raw.trim()) {
    return ['文件为空'];
  }

  const text = stripHtmlComments(raw);

  // a) 必须包含「新增功能 / 优化 / 修复」类专业段落标题（兼容仅有修复段的历史版本）
  const hasProfessionalHeading = /^#{2,4}\s*[^\n]*(新增功能|优化|修复)[^\n]*$/m.test(text);
  if (!hasProfessionalHeading) {
    errors.push('缺少「新增功能 / 优化 / 已知问题修复」类专业段落标题');
  }

  // 必须包含实质条目（排除「无」「暂无」等占位凑数）
  const substantiveBullets = (text.match(/^\s*[-*]\s+(.+)$/gm) || []).filter((line) => {
    const body = line.replace(/^\s*[-*]\s+/, '').replace(/[`*_。\s]/g, '');
    return body.length > 0 && !/^(无|暂无|没有|N\/A|None)$/i.test(body);
  });
  if (substantiveBullets.length === 0) {
    errors.push('正文缺少实质性变更条目（- 列表项）');
  }

  // b) 禁止词与隐私红线检查
  for (const { label, regex } of FORBIDDEN_PATTERNS) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      const lineNo = text.slice(0, match.index).split('\n').length;
      errors.push(`${label}：命中「${match[0]}」（第 ${lineNo} 行）`);
    }
  }

  return errors;
}

function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const files = args.length > 0
    ? args.map((p) => path.resolve(process.cwd(), p))
    : getDefaultFiles();

  if (files.length === 0) {
    console.error('[FAIL] 未找到需要检查的 Release 说明文件（docs/RELEASE_NOTES_*.md）');
    process.exit(1);
  }

  let failedCount = 0;
  for (const file of files) {
    const errors = checkFile(file);
    const display = path.relative(process.cwd(), file) || file;
    if (errors.length > 0) {
      failedCount += 1;
      console.error(`[FAIL] ${display}`);
      for (const e of errors) console.error(`  - ${e}`);
    } else {
      console.log(`[OK] ${display}`);
    }
  }

  if (failedCount > 0) {
    console.error(`\nRelease 说明检查未通过：${failedCount}/${files.length} 个文件存在违规项。`);
    process.exit(1);
  }

  console.log(`\nRelease 说明检查全部通过（共 ${files.length} 个文件）。`);
  process.exit(0);
}

main();
