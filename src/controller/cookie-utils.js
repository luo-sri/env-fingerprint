/**
 * cookie-utils.js — Cookie 导入/导出规范化（纯函数，无 Electron 依赖）
 * 导出格式兼容 Cookie-Editor / EditThisCookie 等常见 JSON 字段；导入同时兼容多个字段别名。
 */
'use strict';

const LIMITS = { maxFileBytes: 10 * 1024 * 1024, maxCookies: 10000, maxName: 512, maxValue: 16384, maxErrors: 20 };

function toBool(v) { return v === true || v === 1 || v === 'true' || v === '1'; }
function isFiniteNum(v) { return typeof v === 'number' && Number.isFinite(v); }

function safeDomain(d) {
  let s = String(d || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('.')) s = s.slice(1);
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(s) && !/^\[?[0-9a-f:]+\]?$/.test(s)) return '';
  if (s.length > 253) return '';
  return s;
}

function normalizeSameSite(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s || s === 'unspecified' || s === 'no-restriction') return s === 'no-restriction' ? 'None' : '';
  if (s === 'strict') return 'Strict';
  if (s === 'lax') return 'Lax';
  if (s === 'none' || s === 'no_restriction') return 'None';
  return 'INVALID';
}

/** CDP 导出的 cookie → 兼容常见扩展的导出结构 */
function toExportCookie(c) {
  const expires = isFiniteNum(c.expirationDate) ? c.expirationDate : (isFiniteNum(c.expires) ? c.expires : -1);
  const session = expires <= 0;
  const domain = String(c.domain || '');
  return {
    domain,
    expirationDate: session ? undefined : expires,
    hostOnly: typeof c.hostOnly === 'boolean' ? c.hostOnly : !domain.startsWith('.'),
    httpOnly: !!c.httpOnly,
    name: String(c.name || ''),
    path: String(c.path || '/'),
    sameSite: c.sameSite === 'None' ? 'no_restriction' : (c.sameSite ? String(c.sameSite).toLowerCase() : 'unspecified'),
    secure: !!c.secure,
    session,
    storeId: String(c.storeId == null ? '0' : c.storeId),
    value: String(c.value == null ? '' : c.value)
  };
}

/** 解析导入的原始条目 → 可直接交给 CDP Network.setCookie 的参数 */
function normalizeImportedCookie(raw, nowSec) {
  const now = isFiniteNum(nowSec) ? nowSec : Math.floor(Date.now() / 1000);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '条目不是对象' };
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!name || name.length > LIMITS.maxName || /[\u0000-\u001f\u007f;]/.test(name)) return { ok: false, error: 'Cookie 名称缺失或非法' };
  const value = typeof raw.value === 'string' ? raw.value : (raw.value == null ? '' : String(raw.value));
  if (value.length > LIMITS.maxValue) return { ok: false, error: 'Cookie 值过长' };
  const host = safeDomain(raw.domain);
  if (!host) return { ok: false, error: '域名非法' };
  let path = typeof raw.path === 'string' && raw.path ? raw.path : '/';
  if (!path.startsWith('/') || path.length > 1024 || /[\u0000-\u001f\u007f]/.test(path)) return { ok: false, error: '路径非法' };
  const secure = toBool(raw.secure);
  const httpOnly = toBool(raw.httpOnly);
  const sameSite = normalizeSameSite(raw.sameSite);
  if (sameSite === 'INVALID') return { ok: false, error: 'sameSite 取值非法' };
  if (sameSite === 'None' && !secure) return { ok: false, error: 'SameSite=None 必须同时为 Secure' };

  const rawExp = raw.expirationDate !== undefined ? raw.expirationDate : raw.expires;
  let expires;
  if (toBool(raw.session)) {
    expires = undefined;
  } else if (rawExp !== undefined && rawExp !== null && rawExp !== '') {
    const n = Number(rawExp);
    if (!Number.isFinite(n)) return { ok: false, error: '过期时间非法' };
    if (n > 0) {
      if (n * 1000 <= now * 1000) return { ok: false, error: 'Cookie 已过期' };
      expires = Math.floor(n);
    }
  }

  const hostOnly = raw.hostOnly === true || (raw.hostOnly === undefined && !String(raw.domain || '').trim().startsWith('.'));
  const scheme = secure ? 'https' : 'http';
  const url = scheme + '://' + host + (path.startsWith('/') ? path : '/');
  const cookie = {
    name, value,
    path,
    secure, httpOnly
  };
  if (sameSite) cookie.sameSite = sameSite;
  if (expires !== undefined) cookie.expires = expires;
  if (hostOnly) {
    cookie.url = url;
  } else {
    cookie.domain = '.' + host;
    cookie.url = url;
  }
  return { ok: true, cookie, host };
}

/** 解析上传的 Cookie JSON 文本（数组或 {cookies:[...]}） */
function parseCookieFile(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: '文件为空', cookies: [], errors: [] };
  if (Buffer.byteLength(text, 'utf8') > LIMITS.maxFileBytes) return { ok: false, error: '文件过大（上限 10MB）', cookies: [], errors: [] };
  let data;
  try { data = JSON.parse(text); } catch (e) { return { ok: false, error: '不是有效的 JSON 文件', cookies: [], errors: [] }; }
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.cookies) ? data.cookies : null);
  if (!list) return { ok: false, error: '需要 Cookie 数组或 {"cookies":[...]} 结构', cookies: [], errors: [] };
  if (list.length > LIMITS.maxCookies) return { ok: false, error: 'Cookie 数量超过上限 ' + LIMITS.maxCookies, cookies: [], errors: [] };
  const cookies = [];
  const errors = [];
  let skipped = 0;
  for (let i = 0; i < list.length; i++) {
    const r = normalizeImportedCookie(list[i]);
    if (r.ok) cookies.push(r.cookie);
    else {
      skipped++;
      if (errors.length < LIMITS.maxErrors) errors.push('第 ' + (i + 1) + ' 条：' + r.error);
    }
  }
  return { ok: true, cookies, errors, skipped, total: list.length };
}

/** 导出为 Cookie-Editor 兼容的纯数组 JSON（可直接被同类工具/本应用导入） */
function buildCookieFile(cookies) {
  const list = (Array.isArray(cookies) ? cookies : []).map(toExportCookie).filter(c => c.name && c.domain);
  return JSON.stringify(list, null, 2);
}

module.exports = {
  LIMITS,
  toExportCookie,
  normalizeImportedCookie,
  parseCookieFile,
  buildCookieFile,
  _internal: { safeDomain, normalizeSameSite }
};
