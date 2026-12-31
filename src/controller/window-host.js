/**
 * window-host.js — 多环境统一管理窗口的原生窗口宿主（Node 侧封装）
 *
 * - ensureHelper：把 manager-window-cs.js 的 C# 源码编译到 dataDir/runtime（按源码哈希缓存）
 * - WindowHost：常驻子进程 + 行协议（stdin/stdout），提供 attach/detach/resize/show/hide/focus/raise/find/state
 *   client/windowRect/info/close 及异步事件（EVENT NEWWIN / EVENT WINGONE）
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildWindowHostCSharp } = require('../shared/manager-window-cs');

function ensureHelper(logger, dataDir) {
  const runtimeDir = path.join(dataDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const csPath = path.join(runtimeDir, 'mirage-window-host.cs');
  const exePath = path.join(runtimeDir, 'mirage-window-host.exe');
  const stampPath = path.join(runtimeDir, 'mirage-window-host.sha256');
  const compileScript = path.join(runtimeDir, 'compile-window-host.ps1');
  const csSrc = buildWindowHostCSharp();
  const hash = crypto.createHash('sha256').update(csSrc, 'utf8').digest('hex');
  fs.writeFileSync(csPath, csSrc, 'ascii');
  let stamp = '';
  try { stamp = fs.readFileSync(stampPath, 'utf8').trim(); } catch (e) {}
  if (stamp === hash && fs.existsSync(exePath) && fs.statSync(exePath).size > 0) return exePath;

  const ps = [
    'param([string]$CsPath, [string]$OutExe)',
    "$ErrorActionPreference = 'Stop'",
    '$dir = Split-Path $OutExe',
    "$tmpExe = Join-Path $dir ('mirage-window-host-build-' + $PID + '.exe')",
    'if (Test-Path $tmpExe) { Remove-Item $tmpExe -Force }',
    'Add-Type -Path $CsPath -OutputAssembly $tmpExe -OutputType ConsoleApplication -ReferencedAssemblies System, System.Core, mscorlib, System.Drawing',
    'try { Move-Item $tmpExe $OutExe -Force -ErrorAction Stop } catch { if (-not (Test-Path $OutExe)) { throw } }'
  ].join('\r\n');
  fs.writeFileSync(compileScript, ps, 'ascii');

  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', compileScript, '-CsPath', csPath, '-OutExe', exePath
  ], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  if (!fs.existsSync(exePath) || fs.statSync(exePath).size === 0) {
    throw new Error('窗口宿主编译失败: ' + String(r.stderr || r.stdout || (r.error && r.error.message) || 'unknown').slice(0, 200));
  }
  try { fs.writeFileSync(stampPath, hash, 'ascii'); } catch (e) {}
  return exePath;
}

class WindowHost {
  constructor(parentHwnd, opts) {
    const o = opts || {};
    this.logger = o.logger || { info() {}, warn() {}, error() {} };
    this.exePath = o.exePath || ensureHelper(this.logger, o.dataDir);
    this.parentHwnd = String(parentHwnd);
    this.proc = null;
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.ready = false;
    this.closed = false;
    this.onEvent = null;
    this._readyPromise = null;
  }

  start() {
    if (this._readyPromise) return this._readyPromise;
    this._readyPromise = new Promise((resolve, reject) => {
      try {
        this.proc = spawn(this.exePath, ['--parent', this.parentHwnd], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) { reject(e); return; }
      const timer = setTimeout(() => reject(new Error('窗口宿主启动超时')), 8000);
      this.proc.stdout.on('data', (d) => {
        this.buf += d.toString('utf8');
        let idx;
        while ((idx = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          if (line.startsWith('READY')) { this.ready = true; clearTimeout(timer); resolve(true); continue; }
          if (line.startsWith('EVENT ')) {
            try { if (typeof this.onEvent === 'function') this.onEvent(line); } catch (e) { this.logger.warn('窗口宿主事件处理失败', { err: String(e) }); }
            continue;
          }
          const m = /^(OK|ERR) (\d+) ?(.*)$/.exec(line);
          if (m && this.pending.has(m[2])) {
            const p = this.pending.get(m[2]);
            this.pending.delete(m[2]);
            if (m[1] === 'OK') p.resolve(m[3] || '');
            else p.reject(new Error(m[3] || 'window-host error'));
          }
        }
      });
      this.proc.stderr.on('data', (d) => this.logger.warn('窗口宿主 stderr', { msg: d.toString().slice(0, 300) }));
      this.proc.on('exit', (code) => {
        this.ready = false;
        for (const [, p] of this.pending) { try { p.reject(new Error('窗口宿主已退出')); } catch (e) {} }
        this.pending.clear();
        if (!this.closed) this.logger.warn('窗口宿主进程退出', { code });
      });
      this.proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    return this._readyPromise;
  }

  call(cmd) {
    if (this.closed || !this.proc || !this.ready) return Promise.reject(new Error('窗口宿主未就绪'));
    const id = String(++this.seq);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const sp = cmd.indexOf(' ');
      const line = sp >= 0 ? (cmd.slice(0, sp) + ' ' + id + cmd.slice(sp)) : (cmd + ' ' + id);
      try { this.proc.stdin.write(line + '\n'); } catch (e) { this.pending.delete(id); reject(e); return; }
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('窗口宿主响应超时: ' + cmd.split(' ')[0])); }
      }, 6000);
    });
  }

  attach(hwnd, rect) { return this.call('ATTACH ' + hwnd + ' ' + rect.x + ' ' + rect.y + ' ' + rect.w + ' ' + rect.h); }
  detach(hwnd, rect) { return this.call('DETACH ' + hwnd + ' ' + rect.x + ' ' + rect.y + ' ' + rect.w + ' ' + rect.h); }
  resize(hwnd, rect) { return this.call('RESIZE ' + hwnd + ' ' + rect.x + ' ' + rect.y + ' ' + rect.w + ' ' + rect.h); }
  show(hwnd) { return this.call('SHOW ' + hwnd); }
  hide(hwnd) { return this.call('HIDE ' + hwnd); }
  focus(hwnd) { return this.call('FOCUS ' + hwnd); }
  showTop(hwnd) { return this.call('SHOWTOP ' + hwnd); }
  postClose(hwnd) { return this.call('CLOSE ' + hwnd); }
  raise() { return this.call('RAISE'); }
  find(pid) { return this.call('FIND ' + pid); }
  info(hwnd) { return this.call('INFO ' + hwnd); }
  state(hwnd) { return this.call('STATE ' + hwnd); }
  async clientSize() {
    const r = await this.call('CLIENT');
    const m = /^CLIENT (\d+) (\d+)$/.exec(String(r || '').trim());
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
  }
  async windowRect() {
    const r = await this.call('WINDOWRECT');
    const m = /^RECT (-?\d+) (-?\d+) (-?\d+) (-?\d+)$/.exec(String(r || '').trim());
    return m ? { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]) - Number(m[1]), h: Number(m[4]) - Number(m[2]) } : null;
  }

  close() {
    this.closed = true;
    try { if (this.proc) this.proc.stdin.write('EXIT 0\n'); } catch (e) {}
    try { if (this.proc) this.proc.kill(); } catch (e) {}
  }
}

module.exports = { ensureHelper, WindowHost };
