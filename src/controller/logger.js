/**
 * logger.js — 简易日志器（带启动轮转）
 *
 * v2.4.5：日志只增不减，长期使用会到几百 MB（实测已 474KB，且每次启动继续追加）。
 * 启动时若超过 MAX_BYTES 就滚成 controller.log.1（只保留上一份），
 * 既保留排障需要的近期历史，又不会无限膨胀。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 5 * 1024 * 1024; // 5MB

class Logger {
  constructor(logDir) {
    this.logFile = logDir ? path.join(logDir, 'controller.log') : null;
    if (this.logFile) {
      try {
        fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
        this._rotateIfNeeded();
      } catch (e) {}
    }
  }

  /** 超过上限就把当前日志滚存为 .1（覆盖旧 .1） */
  _rotateIfNeeded() {
    try {
      const st = fs.statSync(this.logFile);
      if (!st || st.size < MAX_BYTES) return;
    } catch (e) {
      return; // 文件不存在
    }
    const old = this.logFile + '.1';
    try {
      if (fs.existsSync(old)) fs.unlinkSync(old); // Windows 上 rename 到已存在文件会失败
      fs.renameSync(this.logFile, old);
    } catch (e) {
      // 轮转失败不影响写日志：退回直接追加
    }
  }

  _write(level, msg, meta) {
    const ts = new Date().toISOString();
    const line = `[${ts}] [${level}] ${msg}` + (meta ? ' ' + JSON.stringify(meta) : '');
    console.log(line);
    if (this.logFile) {
      try { fs.appendFileSync(this.logFile, line + '\n'); } catch (e) {}
    }
  }

  info(msg, meta) { this._write('INFO', msg, meta); }
  warn(msg, meta) { this._write('WARN', msg, meta); }
  error(msg, meta) { this._write('ERROR', msg, meta); }
  action(msg, meta) { this._write('ACTION', msg, meta); }
}

module.exports = { Logger, MAX_BYTES };
