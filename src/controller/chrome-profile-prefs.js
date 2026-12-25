/**
 * chrome-profile-prefs.js — 环境 Chrome 本地免登录身份与书签栏默认配置
 *
 * 设计要点（均基于 Chrome 159 实测与 Chromium 源码行为）：
 *   1. 不使用 --guest：Chrome 原生 Guest 模式会移除工具栏书签星标，且 Guest Profile 不持久保存书签。
 *      默认使用环境独立的本地 Default Profile（未登录 Google 账号），书签、扩展、网站登录态均可正常持久化。
 *   2. 预写 Default/Preferences：
 *      - bookmark_bar.show_on_all_tabs = true：默认展开书签栏；
 *      - 提高登录推广展示计数：抑制书签/地址栏/密码等场景的“登录 Chrome”推广气泡；
 *      - 不设置 signin.allowed=false：用户后续若想手动登录浏览器账号仍然可以。
 *   3. 空书签初始模型：Chromium GetParentForNewNodes() 选择 date_folder_modified 最新的目录，
 *      桌面未登录并列默认项是 other（其他书签）。初始无收藏时让 bookmark_bar 的修改时间最新，
 *      用户点击星标即可直接收藏到书签栏；已有收藏后尊重 Chrome 自身的最近目录记忆。
 *   4. 只写指定环境的 user-data-dir，不修改系统注册表策略或用户日常 Chrome 配置。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PROMO_COUNT_KEYS = [
  'BookmarkSignInPromoShownCount',
  'BookmarkSignInPromoShownCountForLimitsExperiment',
  'BookmarkManagerSignInPromoShownCount',
  'AddressSignInPromoShownCount',
  'AddressSignInPromoShownCountForLimitsExperiment',
  'PasswordSignInPromoShownCount',
  'PasswordSignInPromoShownCountForLimitsExperiment'
];

/** 计算每个环境稳定的任务栏 AppUserModelID（同环境多窗口/切换资料后仍归同一图标组） */
function computeEnvAumid(userDataDir) {
  const norm = path.resolve(String(userDataDir || '')).replace(/[\\/]+$/, '').toLowerCase();
  const digest = crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 16);
  return 'MirageBrowser.Env.' + digest;
}

function chromeTimeNow() {
  return (BigInt(Date.now()) + 11644473600000n) * 1000n;
}

/** Chromium BookmarkCodec 兼容的 MD5 校验和（前序遍历；title 为 UTF-16LE 字节） */
function computeBookmarkChecksum(roots) {
  const md5 = crypto.createHash('md5');
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const id = String(node.id == null ? '' : node.id);
    const name = String(node.name == null ? '' : node.name);
    md5.update(Buffer.from(id, 'utf8'));
    md5.update(Buffer.from(name, 'utf16le'));
    if (node.type === 'url') {
      md5.update(Buffer.from('url', 'utf8'));
      md5.update(Buffer.from(String(node.url || ''), 'utf8'));
    } else {
      md5.update(Buffer.from('folder', 'utf8'));
      const kids = Array.isArray(node.children) ? node.children : [];
      for (const child of kids) visit(child);
    }
  };
  for (const key of ['bookmark_bar', 'other', 'synced']) {
    if (roots && roots[key]) visit(roots[key]);
  }
  return md5.digest('hex');
}

function buildInitialBookmarks(nowOverride) {
  const now = nowOverride != null ? BigInt(nowOverride) : chromeTimeNow();
  const dayAgo = now - 86400000000n;
  const folder = (id, name, modified) => ({
    children: [],
    date_added: String(dayAgo),
    date_modified: String(modified),
    guid: crypto.randomUUID(),
    id: String(id),
    name,
    type: 'folder'
  });
  const roots = {
    bookmark_bar: folder(1, 'Bookmarks bar', now + 60000000000n),
    other: folder(2, 'Other bookmarks', dayAgo),
    synced: folder(3, 'Mobile bookmarks', dayAgo - 60000000000n)
  };
  return {
    version: 1,
    roots,
    checksum: computeBookmarkChecksum(roots)
  };
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.renameSync(tmp, filePath); } catch (e2) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw e2;
    }
  }
}

/**
 * 在 Chrome 启动前（且旧残留进程已清理后）写入默认 Preferences 与初始书签模型。
 * 返回写入结果摘要，供日志与测试检查。
 */
function ensureChromeProfileDefaults(userDataDir, options) {
  if (!userDataDir) throw new Error('userDataDir 不能为空');
  const opts = options || {};
  const profileDir = path.join(userDataDir, opts.profileDirectory || 'Default');
  fs.mkdirSync(profileDir, { recursive: true });
  const summary = { preferencesUpdated: false, bookmarksSeeded: false };

  const prefPath = path.join(profileDir, 'Preferences');
  let prefs = {};
  let prefExisted = false;
  try {
    if (fs.existsSync(prefPath)) {
      prefExisted = true;
      prefs = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
      if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) prefs = {};
    }
  } catch (e) {
    // 现有 Preferences 解析失败时不覆盖，避免破坏 Chrome 原文件（交给 Chrome 自身备份恢复）
    prefs = null;
  }

  if (prefs) {
    if (!prefs.bookmark_bar || typeof prefs.bookmark_bar !== 'object') prefs.bookmark_bar = {};
    prefs.bookmark_bar.show_on_all_tabs = true;

    if (!prefs.signin || typeof prefs.signin !== 'object') prefs.signin = {};
    for (const key of PROMO_COUNT_KEYS) {
      const cur = Number(prefs.signin[key]);
      prefs.signin[key] = Number.isFinite(cur) && cur > 100 ? cur : 100;
    }
    // 避免无意义重写触发文件锁冲突
    const serialized = JSON.stringify(prefs);
    let needWrite = !prefExisted;
    if (prefExisted) {
      try { needWrite = fs.readFileSync(prefPath, 'utf8') !== serialized; } catch (e) { needWrite = true; }
    }
    if (needWrite) {
      atomicWriteJson(prefPath, prefs);
      summary.preferencesUpdated = true;
    }
  }

  const bmPath = path.join(profileDir, 'Bookmarks');
  try {
    if (!fs.existsSync(bmPath)) {
      atomicWriteJson(bmPath, buildInitialBookmarks());
      summary.bookmarksSeeded = true;
    } else {
      const raw = fs.readFileSync(bmPath, 'utf8');
      const bm = JSON.parse(raw);
      const roots = bm && bm.roots;
      if (bm && bm.version === 1 && roots && roots.bookmark_bar && roots.other) {
        const barKids = Array.isArray(roots.bookmark_bar.children) ? roots.bookmark_bar.children.length : 0;
        const otherKids = Array.isArray(roots.other.children) ? roots.other.children.length : 0;
        if (barKids === 0 && otherKids === 0) {
          // 两侧都为空：让书签栏成为默认收藏落点（数值字符串比较转 BigInt）
          const barMod = BigInt(String(roots.bookmark_bar.date_modified || '0') || '0');
          const otherMod = BigInt(String(roots.other.date_modified || '0') || '0');
          const target = (barMod > otherMod ? barMod : otherMod) + 60000000000n;
          if (barMod <= otherMod) {
            roots.bookmark_bar.date_modified = String(target);
            bm.checksum = computeBookmarkChecksum(roots);
            atomicWriteJson(bmPath, bm);
            summary.bookmarksSeeded = true;
          }
        }
      }
    }
  } catch (e) {
    // 书签文件读取失败时保持原文件，不破坏用户已有收藏
  }

  return summary;
}

module.exports = {
  computeEnvAumid,
  computeBookmarkChecksum,
  buildInitialBookmarks,
  ensureChromeProfileDefaults
};
