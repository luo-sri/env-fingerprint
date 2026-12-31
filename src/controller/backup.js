/**
 * backup.js — 环境配置备份 / 迁移（.miragebak）
 *
 * 纯函数模块（不依赖 Electron），便于单测与安全审计：
 * - 导出仅包含环境与可选代理池的配置元数据，不包含浏览器 Cookie、缓存与任何明文密码；
 * - 可选口令加密：scrypt(N=16384,r=8,p=1) + AES-256-GCM（随机 salt/iv，带 AAD 绑定格式）；
 * - 导入时严格校验格式、版本、字段类型与长度上限，拒绝路径/脚本等任意字段注入。
 */
'use strict';

const crypto = require('crypto');

const FORMAT = 'mirage-env-backup';
const VERSION = 1;
const AAD = Buffer.from('mirage-env-backup:v1');
const LIMITS = {
  maxBytes: 20 * 1024 * 1024,
  maxProfiles: 1000,
  maxPoolItems: 5000,
  maxPoolPerProfile: 50
};
const PROXY_SCHEMES = new Set(['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a']);
const KDF_DEFAULTS = { N: 16384, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 };

function cleanStr(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max || 200);
}
function cleanName(v, max) { return cleanStr(v, max || 60); }
function cleanHost(v) {
  const s = cleanStr(v, 255);
  if (!s || /\s|[\/\\@]/.test(s)) return '';
  return /^[a-zA-Z0-9.\-:\[\]]+$/.test(s) ? s : '';
}
function cleanPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 0;
}
function cleanTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz === 'auto') return 'auto';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz.slice(0, 64);
  } catch (e) { return 'auto'; }
}
function cleanLanguage(lang) {
  if (typeof lang !== 'string' || !lang || lang === 'auto') return 'auto';
  return /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(lang) ? lang.slice(0, 20) : 'auto';
}
function cleanOptions(o) {
  const src = (o && typeof o === 'object') ? o : {};
  const out = {
    webrtc: src.webrtc === 'disabled' ? 'disabled' : 'protected',
    timezone: cleanTimeZone(src.timezone),
    language: cleanLanguage(src.language),
    geolocation: null,
    clearOnSwitch: !!src.clearOnSwitch
  };
  const g = src.geolocation;
  if (g && typeof g === 'object' && Number.isFinite(+g.latitude) && Number.isFinite(+g.longitude) &&
      Math.abs(+g.latitude) <= 90 && Math.abs(+g.longitude) <= 180) {
    out.geolocation = {
      latitude: +g.latitude, longitude: +g.longitude,
      accuracy: Number.isFinite(+g.accuracy) ? Math.max(1, Math.min(10000, Math.round(+g.accuracy))) : 50
    };
  }
  return out;
}
function cleanSeed(seed) {
  const s = typeof seed === 'string' ? seed.trim() : '';
  return /^[a-f0-9]{16,128}$/i.test(s) ? s : '';
}

/** 导出用：剥离运行期字段与全部代理密码 */
function sanitizeProxyForBackup(px) {
  const src = (px && typeof px === 'object') ? px : {};
  const mode = ['none', 'fixed', 'pool', 'ai'].includes(src.mode) ? src.mode : 'none';
  const out = { mode, fixed: { scheme: 'http', host: '', port: 0, username: '', password: '' }, pool: [], poolIndex: 0, poolStrategy: 'round_robin' };
  const f = src.fixed && typeof src.fixed === 'object' ? src.fixed : {};
  out.fixed = {
    scheme: PROXY_SCHEMES.has(f.scheme) ? f.scheme : 'http',
    host: cleanHost(f.host),
    port: cleanPort(f.port),
    username: cleanStr(f.username, 128),
    password: ''
  };
  out.pool = (Array.isArray(src.pool) ? src.pool : []).slice(0, LIMITS.maxPoolPerProfile).map((p) => {
    const e = (p && typeof p === 'object') ? p : {};
    return {
      name: cleanStr(e.name, 100),
      host: cleanHost(e.host), port: cleanPort(e.port),
      scheme: PROXY_SCHEMES.has(e.scheme) ? e.scheme : 'http',
      username: cleanStr(e.username, 128), password: '',
      region: cleanStr(e.region, 40), node: cleanStr(e.node, 120),
      source: cleanStr(e.source, 20), pinned: !!e.pinned
    };
  }).filter(p => p.host && p.port);
  out.poolIndex = Number.isInteger(src.poolIndex) && src.poolIndex >= 0 && src.poolIndex < Math.max(1, out.pool.length) ? src.poolIndex : 0;
  out.pinned = !!src.pinned;
  return out;
}

function sanitizeProxyPoolEntry(p) {
  const e = (p && typeof p === 'object') ? p : {};
  const host = cleanHost(e.host);
  const port = cleanPort(e.port);
  if (!host || !port) return null;
  return {
    name: cleanStr(e.name, 100) || (host + ':' + port),
    host, port,
    scheme: PROXY_SCHEMES.has(e.scheme) ? e.scheme : 'http',
    username: cleanStr(e.username, 128), password: '',
    region: cleanStr(e.region, 40), source: 'backup',
    protocol: cleanStr(e.protocol, 20) || undefined,
    note: cleanStr(e.note, 200) || undefined
  };
}

/** 构造可编码的备份载荷（未加密） */
function createBackupPayload(opts) {
  const o = opts || {};
  const list = Array.isArray(o.profiles) ? o.profiles : [];
  const profiles = list
    .filter(p => p && typeof p === 'object' && !p.ephemeral)
    .slice(0, LIMITS.maxProfiles)
    .map((p) => ({
      name: cleanName(p.name) || '环境',
      group: cleanStr(p.group, 40),
      note: cleanStr(p.note, 200),
      seed: cleanSeed(p.seed),
      machineId: cleanStr(p.machineId, 64),
      options: cleanOptions(p.options),
      proxy: sanitizeProxyForBackup(p.proxy)
    }));
  const payload = {
    format: FORMAT,
    version: VERSION,
    encrypted: false,
    createdAt: new Date().toISOString(),
    appVersion: cleanStr(o.appVersion, 32),
    profiles
  };
  if (o.includeProxyPool) {
    const pool = Array.isArray(o.proxyPool) ? o.proxyPool : [];
    payload.proxyPool = pool.slice(0, LIMITS.maxPoolItems).map(sanitizeProxyPoolEntry).filter(Boolean);
    payload.proxyPoolCount = payload.proxyPool.length;
  }
  return payload;
}

/** 加密备份载荷（scrypt + AES-256-GCM） */
function encryptBackup(payload, password) {
  const pwd = typeof password === 'string' ? password : '';
  if (pwd.length < 4) throw new Error('加密口令至少需要 4 位');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pwd, salt, KDF_DEFAULTS.keyLen, { N: KDF_DEFAULTS.N, r: KDF_DEFAULTS.r, p: KDF_DEFAULTS.p, maxmem: KDF_DEFAULTS.maxmem });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    format: FORMAT, version: VERSION, encrypted: true,
    createdAt: payload.createdAt || new Date().toISOString(),
    kdf: { name: 'scrypt', salt: salt.toString('base64'), N: KDF_DEFAULTS.N, r: KDF_DEFAULTS.r, p: KDF_DEFAULTS.p, keyLen: KDF_DEFAULTS.keyLen },
    cipher: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  };
}

/** 编码为写盘字符串；password 为空则明文 JSON（仍带 format/version 头） */
function encodeBackup(payload, password) {
  const pwd = typeof password === 'string' ? password : '';
  if (pwd) return JSON.stringify(encryptBackup(payload, pwd));
  const env = Object.assign({}, payload, { format: FORMAT, version: VERSION, encrypted: false });
  if (Array.isArray(env.profiles) && env.profiles.length === 0) throw new Error('没有可导出的环境');
  return JSON.stringify(env, null, 2);
}

/** 校验并规范化载荷（导入用） */
function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('备份内容格式错误');
  if (payload.format !== FORMAT) throw new Error('不是「指纹环境浏览器」的备份文件');
  if (payload.version !== VERSION) throw new Error('备份文件版本不受支持（需要 v' + VERSION + '）');
  if (!Array.isArray(payload.profiles)) throw new Error('备份文件缺少环境列表');
  if (payload.profiles.length > LIMITS.maxProfiles) throw new Error('备份内环境数量超过上限 ' + LIMITS.maxProfiles);
  if (payload.proxyPool !== undefined && (!Array.isArray(payload.proxyPool) || payload.proxyPool.length > LIMITS.maxPoolItems)) {
    throw new Error('备份内代理池格式错误或超过上限');
  }
  const profiles = payload.profiles.map((p) => {
    if (!p || typeof p !== 'object') throw new Error('备份内的环境条目格式错误');
    return {
      name: cleanName(p.name) || '导入环境',
      group: cleanStr(p.group, 40),
      note: cleanStr(p.note, 200),
      seed: cleanSeed(p.seed),
      options: cleanOptions(p.options),
      proxy: sanitizeProxyForBackup(p.proxy)
    };
  });
  const proxyPool = Array.isArray(payload.proxyPool)
    ? payload.proxyPool.slice(0, LIMITS.maxPoolItems).map(sanitizeProxyPoolEntry).filter(Boolean)
    : [];
  return { profiles, proxyPool, createdAt: cleanStr(payload.createdAt, 40), appVersion: cleanStr(payload.appVersion, 32) };
}

/** 解码并校验备份文本；返回 { payload, encrypted, profileCount, proxyPool } */
function decodeBackup(text, password) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('备份文件为空');
  if (Buffer.byteLength(text, 'utf8') > LIMITS.maxBytes) throw new Error('备份文件过大（上限 20MB）');
  let env;
  try { env = JSON.parse(text); } catch (e) { throw new Error('备份文件不是有效的 JSON，可能已损坏'); }
  if (!env || typeof env !== 'object') throw new Error('不是「指纹环境浏览器」的备份文件');
  if (env.format !== FORMAT) throw new Error('不是「指纹环境浏览器」的备份文件');
  if (env.version !== VERSION) throw new Error('备份文件版本不受支持（需要 v' + VERSION + '）');
  let payload = env;
  const encrypted = env.encrypted === true;
  if (encrypted) {
    const pwd = typeof password === 'string' ? password : '';
    if (!pwd) throw new Error('该备份已加密，请输入导出时设置的口令');
    const kdf = env.kdf || {};
    const salt = Buffer.from(String(kdf.salt || ''), 'base64');
    const iv = Buffer.from(String(env.iv || ''), 'base64');
    const tag = Buffer.from(String(env.tag || ''), 'base64');
    const data = Buffer.from(String(env.data || ''), 'base64');
    const N = Number(kdf.N) || KDF_DEFAULTS.N;
    const r = Number(kdf.r) || KDF_DEFAULTS.r;
    const p = Number(kdf.p) || KDF_DEFAULTS.p;
    // 限制 KDF 参数，防恶意文件制造超高内存/CPU 拒绝服务
    if (kdf.name !== 'scrypt' || !Number.isInteger(N) || N < 1024 || N > 131072 || (N & (N - 1)) !== 0 ||
        r !== 8 || p !== 1 || salt.length < 8 || iv.length !== 12 || tag.length !== 16 || !data.length) {
      throw new Error('备份文件加密头损坏或参数不受支持');
    }
    try {
      const key = crypto.scryptSync(pwd, salt, KDF_DEFAULTS.keyLen, { N, r, p, maxmem: Math.max(KDF_DEFAULTS.maxmem, 256 * N * r + 1024 * 1024) });
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      payload = JSON.parse(plain);
    } catch (e) {
      throw new Error('口令错误或备份文件已损坏');
    }
  }
  const normalized = validatePayload(payload);
  return {
    payload: normalized, encrypted,
    profileCount: normalized.profiles.length,
    proxyPool: normalized.proxyPool
  };
}

/** 合并导入的代理池：按 scheme|host|port|username 去重，不覆盖已有条目 */
function mergeProxyPool(existing, imported) {
  const out = Array.isArray(existing) ? existing.slice() : [];
  const seen = new Set(out.map(p => [String((p && p.scheme) || 'http'), String((p && p.host) || ''), String((p && p.port) || ''), String((p && p.username) || '')].join('|')));
  let added = 0;
  for (const raw of (Array.isArray(imported) ? imported : [])) {
    const e = sanitizeProxyPoolEntry(raw);
    if (!e) continue;
    const key = [e.scheme, e.host, e.port, e.username].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
    added++;
  }
  return { proxies: out, added };
}

module.exports = {
  FORMAT, VERSION, LIMITS,
  createBackupPayload,
  encodeBackup,
  encryptBackup,
  decodeBackup,
  validatePayload,
  sanitizeProxyForBackup,
  sanitizeProxyPoolEntry,
  mergeProxyPool,
  _internal: { cleanStr, cleanName, cleanHost, cleanPort, cleanTimeZone, cleanLanguage, cleanOptions, cleanSeed }
};
