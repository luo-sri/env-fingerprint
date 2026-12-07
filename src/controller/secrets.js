/**
 * secrets.js — 落盘凭据保护（Windows DPAPI / Electron safeStorage）
 *
 * 目标：磁盘上的代理密码、订阅 token 不再明文。内存里仍然是明文（业务需要，
 * 例如本地中继要向上游补 Proxy-Authorization、内核配置要读订阅原文）。
 *
 * 设计要点：
 *   1. 只保护"落盘"这一层：Store 的 write/read 边界调用 protect/reveal；
 *   2. 密文带 `enc:v1:` 前缀，旧版明文条目原样兼容（读取后照常使用，
 *      下次写盘自动变成密文，无需迁移脚本）；
 *   3. safeStorage 不可用（极少数系统/无 keyring）时自动退化为明文，
 *      功能不受影响，只在日志里给出警告——绝不因为加密导致代理不可用；
 *   4. 解密失败返回空串而不是乱码，避免把乱码当成密码去连代理。
 */
'use strict';

const PREFIX = 'enc:v1:';

let safeStorage = null;
try {
  // 纯 Node 环境（单测）下 require('electron') 返回可执行文件路径字符串，没有 safeStorage
  const electron = require('electron');
  if (electron && electron.safeStorage) safeStorage = electron.safeStorage;
} catch (e) { /* 非 Electron 环境 */ }

let _available = null;
function available() {
  if (_available !== null) return _available;
  try {
    _available = !!(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
  } catch (e) { _available = false; }
  return _available;
}

/** 加密一个字符串（空串/已加密/不可用 → 原样返回） */
function protect(value) {
  const v = typeof value === 'string' ? value : (value == null ? '' : String(value));
  if (!v || v.startsWith(PREFIX)) return v;
  if (!available()) return v;
  try {
    return PREFIX + safeStorage.encryptString(v).toString('base64');
  } catch (e) {
    return v;
  }
}

/** 解密一个字符串（非密文原样返回；解密失败返回空串） */
function reveal(value) {
  const v = typeof value === 'string' ? value : (value == null ? '' : String(value));
  if (!v.startsWith(PREFIX)) return v;
  try {
    if (!available()) return '';
    return safeStorage.decryptString(Buffer.from(v.slice(PREFIX.length), 'base64'));
  } catch (e) {
    return '';
  }
}

/** 深拷贝（只保留 JSON 可表达结构，与落盘行为一致） */
function cloneJson(obj) {
  if (obj == null || typeof obj !== 'object') return obj;
  try { return JSON.parse(JSON.stringify(obj)); } catch (e) { return obj; }
}

/**
 * 按路径就地变换对象里的字段。
 * 路径语法：'a.b.c'，数组用 '*' 通配，如 'proxies.*.password'。
 */
function applyPath(node, parts, fn) {
  if (!node || typeof node !== 'object') return;
  const key = parts[0];
  const rest = parts.slice(1);
  if (key === '*') {
    if (!Array.isArray(node)) return;
    if (!rest.length) {
      for (let i = 0; i < node.length; i++) node[i] = fn(node[i]);
      return;
    }
    for (const item of node) applyPath(item, rest, fn);
    return;
  }
  if (!rest.length) {
    if (Object.prototype.hasOwnProperty.call(node, key)) {
      const next = fn(node[key]);
      if (next !== undefined) node[key] = next;
    }
    return;
  }
  applyPath(node[key], rest, fn);
}

function transformFields(obj, paths, fn) {
  const copy = cloneJson(obj);
  if (!copy || typeof copy !== 'object') return copy;
  for (const p of paths || []) applyPath(copy, p.split('.'), fn);
  return copy;
}

/** 需要加密的字段（按存储文件名区分；路径以整个文件的根对象为起点） */
const SECRET_FIELDS = {
  profiles: [
    'profiles.*.proxy.fixed.password',
    'profiles.*.proxy.channel.upstream.password',
    'profiles.*.proxy.channel.password',
    'profiles.*.proxy.pool.*.password'
  ],
  proxypool: [
    'proxies.*.password'
  ],
  settings: [
    'subscriptions.*.url',
    'manualProxy.password'
  ]
};

/** 落盘前：返回加密后的深拷贝（不污染内存对象） */
function protectForDisk(name, data) {
  const paths = SECRET_FIELDS[name];
  if (!paths || !data) return data;
  return transformFields(data, paths, protect);
}

/** 读盘后：返回解密后的深拷贝 */
function revealFromDisk(name, data) {
  const paths = SECRET_FIELDS[name];
  if (!paths || !data) return data;
  return transformFields(data, paths, reveal);
}

/** 该存储文件是否含凭据（供日志/自检） */
function hasSecrets(name) {
  return !!SECRET_FIELDS[name];
}

module.exports = {
  PREFIX,
  available,
  protect,
  reveal,
  protectForDisk,
  revealFromDisk,
  hasSecrets,
  SECRET_FIELDS,
  // 供单测使用：不带 Electron 依赖的纯变换
  _internal: { applyPath, transformFields, cloneJson }
};
