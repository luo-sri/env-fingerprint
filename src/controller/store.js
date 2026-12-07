/**
 * store.js — JSON 持久化（原子写入 + 写前备份 + 损坏自愈 + 凭据加密）
 *
 * v2.4.5 加固（"配置莫名丢了"的根因）：
 *   旧实现只做了原子写：一旦 JSON 被写坏（断电、杀进程、手改格式），
 *   `read` 直接返回 fallback → ProfileManager 看到空列表就新建"默认身份"并
 *   `_save()` 覆盖原文件 → 用户所有环境永久消失。
 *   现在：写前把上一份完好的内容留成 `xxx.json.bak`；读失败时自动用备份恢复
 *   并写回主文件（自愈），只有备份也坏才返回 fallback。
 *
 * 同时新增 SecretStore：落盘时加密代理密码 / 订阅 token，读盘时解密。
 * 内存里始终是明文（业务需要），只有磁盘上是密文。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const secrets = require('./secrets');

const MAX_BACKUP_BYTES = 20 * 1024 * 1024; // 超过 20MB 不做备份（异常文件不复制）

class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  file(name) {
    return path.join(this.dir, name + '.json');
  }

  backupFile(name) {
    return this.file(name) + '.bak';
  }

  /** 读取并解析某个 JSON 文件（不抛异常，返回诊断信息） */
  _readJson(file) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      return { ok: false, missing: !!(e && e.code === 'ENOENT'), error: String(e) };
    }
    if (!raw || !raw.trim()) return { ok: false, empty: true, error: '文件为空' };
    try {
      return { ok: true, data: JSON.parse(raw) };
    } catch (e) {
      return { ok: false, corrupt: true, error: String(e) };
    }
  }

  read(name, fallback) {
    const target = this.file(name);
    const primary = this._readJson(target);
    if (primary.ok) return primary.data;

    // 文件不存在（首次启动）→ 正常使用 fallback，不尝试备份
    if (primary.missing) return fallback;

    // 主文件损坏：尝试用上一次的备份自愈
    const bak = this._readJson(this.backupFile(name));
    if (bak.ok) {
      console.error('[store] 主文件损坏，已用备份恢复: ' + target + ' (' + (primary.error || '') + ')');
      // 关键：这里必须直接写主文件，不能走 write()，否则会把好备份覆盖成坏文件
      try {
        fs.writeFileSync(target, JSON.stringify(bak.data, null, 2), 'utf8');
      } catch (e) { /* 写不回也不影响本次读取 */ }
      return bak.data;
    }

    console.error('[store] 主文件与备份均不可用，返回默认值: ' + target + ' (' + (primary.error || '') + ')');
    return fallback;
  }

  write(name, data) {
    const target = this.file(name);
    // 1) 写前备份：保留上一份可用的完整文件
    try {
      if (fs.existsSync(target)) {
        const st = fs.statSync(target);
        if (st.size > 0 && st.size <= MAX_BACKUP_BYTES) {
          fs.copyFileSync(target, this.backupFile(name));
        }
      }
    } catch (e) { /* 备份失败不阻塞写入 */ }

    // 2) 原子写：临时文件 + rename
    const tmp = target + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, target);
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      return false;
    }
  }

  delete(name) {
    try { fs.unlinkSync(this.file(name)); return true; } catch (e) { return false; }
  }
}

/**
 * SecretStore — 与 Store 完全同接口，只在读写边界做凭据加解密。
 * profiles / proxypool / settings 三个文件的敏感字段见 secrets.SECRET_FIELDS。
 */
class SecretStore extends Store {
  read(name, fallback) {
    return secrets.revealFromDisk(name, super.read(name, fallback));
  }

  write(name, data) {
    return super.write(name, secrets.protectForDisk(name, data));
  }
}

module.exports = { Store, SecretStore };
