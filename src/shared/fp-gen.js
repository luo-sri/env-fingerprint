/**
 * fp-gen.js — 种子确定性指纹生成器（纯函数，可单元测试）
 *
 * 设计原则（来自市场调研结论）：
 * 1. 同种子 → 完全相同的指纹配置（同身份恒定，避免"每次刷新都变"被风控判定作弊）
 * 2. 不同种子 → 全维度互异
 * 3. 维度间自洽：UA 主版本 = 真实 Chromium 主版本；语言与 Accept-Language 头一致；
 *    GPU 字符串与 Windows 平台一致；时区 offset 由注入脚本动态计算（自动含夏令时）
 */
'use strict';

const DATA = require('./fp-data');

// ---------- 基础随机原语 ----------
function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(seed, scope) {
  return mulberry32(hashString(seed + '::' + scope));
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function pickWeighted(rng, arr, weightKey) {
  const total = arr.reduce((s, x) => s + (x[weightKey] || 1), 0);
  let r = rng() * total;
  for (const x of arr) {
    r -= (x[weightKey] || 1);
    if (r <= 0) return x;
  }
  return arr[arr.length - 1];
}

function pickInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function randomHex(rng, len) {
  let s = '';
  for (let i = 0; i < len; i++) s += '0123456789abcdef'[Math.floor(rng() * 16)];
  return s;
}

function randomSeed() {
  return require('crypto').randomBytes(16).toString('hex');
}

// ---------- 机器码（虚拟硬件身份标识）----------
function machineIdFromSeed(seed) {
  const rng = makeRng(seed, 'machineId');
  const h = (n) => randomHex(rng, n);
  // 仿 Windows 机器 GUID 格式
  return `${h(8)}-${h(4)}-${h(4)}-${h(4)}-${h(12)}`.toUpperCase();
}

// ---------- UA 生成（主版本与真实内核一致，仅随机 build/patch）----------
function buildUa(seed, chromeVersion) {
  const rng = makeRng(seed, 'ua');
  const realMajor = parseInt(String(chromeVersion || '120.0.0.0').split('.')[0], 10) || 120;
  // 主版本与真实内核一致；build 在真实值附近浮动
  const realParts = String(chromeVersion || '120.0.6099.0').split('.').map((x) => parseInt(x, 10) || 0);
  const major = realMajor;
  const build = Math.max(6000, Math.min(7600, (realParts[2] || 6500) + pickInt(rng, -300, 300)));
  const patch = pickInt(rng, 40, 220);
  const fullVersion = `${major}.0.${build}.${patch}`;
  const userAgent =
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ` +
    `(KHTML, like Gecko) Chrome/${fullVersion} Safari/537.36`;
  const brands = [
    { brand: 'Not_A Brand', version: '24' },
    { brand: 'Chromium', version: String(major) },
    { brand: 'Google Chrome', version: String(major) }
  ];
  const fullVersionList = [
    { brand: 'Not_A Brand', version: '24.0.0.0' },
    { brand: 'Chromium', version: fullVersion },
    { brand: 'Google Chrome', version: fullVersion }
  ];
  return { major, fullVersion, userAgent, brands, fullVersionList };
}

// ---------- 主生成函数 ----------
/** 计算目标时区当前的标准偏移（分钟）。Node 环境下用 Intl 计算，失败回退 UTC+8 */
function timezoneOffsetMinutes(timezone) {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric'
    });
    const parts = dtf.formatToParts(new Date());
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const asUTC = Date.UTC(+map.year, +map.month - 1, +map.day, +map.hour, +map.minute, +map.second);
    return Math.round((asUTC - Date.now()) / 60000);
  } catch (e) {
    return -480; // UTC+8 兜底
  }
}
/**
 * @param {string} seed 身份种子（16字节hex）
 * @param {string} chromeVersion Electron 实际 Chromium 版本（process.versions.chrome）
 * @param {object} [overrides] 用户自定义覆盖（timezone/language/geolocation/webrtc 等）
 */
function generateFingerprint(seed, chromeVersion, overrides) {
  if (!seed || typeof seed !== 'string') throw new Error('seed 必须为非空字符串');
  const o = overrides || {};

  const ua = buildUa(seed, chromeVersion);

  const gpuRng = makeRng(seed, 'gpu');
  const gpu = pick(gpuRng, DATA.GPU_POOL);
  const unmaskedVendor = `Google Inc. (${gpu.vendor})`;
  // WebGPU 适配器信息与 WebGL 指向同一块显卡（真实 PCI ID / 微架构），避免 WebGL ↔ WebGPU 交叉校验识破
  const webgpu = gpu.webgpu ? {
    vendor: gpu.webgpu.vendor,
    architecture: gpu.webgpu.architecture,
    device: gpu.webgpu.device,
    description: gpu.webgpu.description
  } : { vendor: '', architecture: '', device: '', description: '' };

  const scrRng = makeRng(seed, 'screen');
  const scr = pick(scrRng, DATA.SCREEN_POOL);
  const taskbar = pick(scrRng, [40, 40, 48, 48, 56]);

  const langRng = makeRng(seed, 'lang');
  let lang;
  if (o.language && o.language !== 'auto') {
    const primary = o.language;
    if (primary.includes('-')) {
      // 如 zh-CN → ['zh-CN', 'zh']
      lang = { languages: [primary, primary.split('-')[0]], header: `${primary},${primary.split('-')[0]};q=0.9` };
    } else {
      // 如 ja/ko/de/fr/ru（无地区后缀）→ 补充地区变体，避免 ['ja','ja'] 重复
      const regionMap = { ja: 'JP', ko: 'KR', de: 'DE', fr: 'FR', es: 'ES', ru: 'RU', en: 'US', zh: 'CN', hi: 'IN', pt: 'BR', it: 'IT', nl: 'NL', tr: 'TR', vi: 'VN' };
      const region = regionMap[primary] || primary.toUpperCase();
      lang = { languages: [primary, primary + '-' + region], header: `${primary},${primary + '-' + region};q=0.9` };
    }
  } else {
    lang = pick(langRng, DATA.LANGUAGE_POOL);
  }

  const tzRng = makeRng(seed, 'tz');
  const timezone = o.timezone && o.timezone !== 'auto' ? o.timezone : pickWeighted(tzRng, DATA.TIMEZONE_POOL, 'weight').id;

  const hwRng = makeRng(seed, 'hw');
  const hardwareConcurrency = pick(hwRng, DATA.HARDWARE_CONCURRENCY_POOL);
  const deviceMemory = pick(hwRng, DATA.DEVICE_MEMORY_POOL);

  const pvRng = makeRng(seed, 'pv');
  const platformVersion = pickWeighted(pvRng, DATA.PLATFORM_VERSION_POOL, 'weight').v;

  const batRng = makeRng(seed, 'battery');
  const battery = {
    charging: batRng() > 0.4,
    chargingTime: batRng() > 0.5 ? 0 : pickInt(batRng, 1200, 9000),
    dischargingTime: pickInt(batRng, 7200, 36000),
    level: Math.round((0.35 + batRng() * 0.65) * 100) / 100
  };

  const netRng = makeRng(seed, 'net');
  // 自洽性修复：downlink 必须与 effectiveType='4g' 一致（4g 对应 downlink ≥ 10 Mbps）。
  // 原实现 downlink 在 1.5~15 随机，当 <10 时与 '4g' 矛盾，风控交叉验证可识破。
  const connection = {
    effectiveType: '4g',
    downlink: Math.round((10 + netRng() * 10) * 10) / 10, // 10~20 Mbps，与 4g 自洽
    rtt: pick(netRng, [50, 50, 75, 100, 100, 150, 200]),
    saveData: false
  };

  const mdRng = makeRng(seed, 'media');
  const mediaDevices = {
    audioinput: pickInt(mdRng, 1, 2),
    videoinput: pickInt(mdRng, 0, 1),
    audiooutput: pickInt(mdRng, 1, 2),
    deviceIds: [randomHex(mdRng, 32), randomHex(mdRng, 32), randomHex(mdRng, 32), randomHex(mdRng, 32), randomHex(mdRng, 32)],
    groupIds: [randomHex(mdRng, 32), randomHex(mdRng, 32)]
  };

  const quotaRng = makeRng(seed, 'quota');
  const storageQuota = pick(quotaRng, [268435456000, 286331153000, 322122547200, 536870912000, 107374182400]);

  const voiceRng = makeRng(seed, 'voices');
  const voiceCount = pickInt(voiceRng, 3, DATA.SPEECH_VOICES.length);
  const shuffled = [...DATA.SPEECH_VOICES].sort(() => voiceRng() - 0.5);
  const voices = shuffled.slice(0, voiceCount);

  // 窗口外框尺寸（outerWidth - innerWidth 等），同身份恒定
  const winRng = makeRng(seed, 'window');
  const windowChrome = { dx: pickInt(winRng, 8, 16), dy: pickInt(winRng, 78, 96) };

  return {
    seed,
    machineId: machineIdFromSeed(seed),
    userAgent: ua.userAgent,
    uaFullVersion: ua.fullVersion,
    uaMajor: ua.major,
    uaBrands: ua.brands,
    uaFullVersionList: ua.fullVersionList,
    uaPlatform: 'Windows',
    uaPlatformVersion: platformVersion,
    uaArchitecture: 'x86',
    uaBitness: '64',
    uaModel: '',
    uaMobile: false,
    uaWow64: false,
    platform: 'Win32',
    vendor: 'Google Inc.',
    locale: lang.languages[0],
    languages: lang.languages,
    acceptLanguage: lang.header,
    hardwareConcurrency,
    deviceMemory,
    maxTouchPoints: 0,
    screen: {
      width: scr.width,
      height: scr.height,
      availWidth: scr.width,
      availHeight: scr.height - taskbar,
      colorDepth: 24,
      pixelDepth: 24,
      dpr: scr.dpr
    },
    windowChrome,
    webgl: {
      unmaskedVendor,
      unmaskedRenderer: gpu.renderer
    },
    webgpu,
    timezone,
    tzOffset: timezoneOffsetMinutes(timezone),
    geolocation: o.geolocation || null, // {latitude, longitude, accuracy}
    webrtc: o.webrtc || 'protected',    // protected | disabled
    battery,
    connection,
    mediaDevices,
    storageQuota,
    voices,
    noise: {
      canvas: hashString(seed + '::noise:canvas'),
      audio: hashString(seed + '::noise:audio'),
      text: hashString(seed + '::noise:text'),
      domRect: hashString(seed + '::noise:domrect')
    }
  };
}

/** 重新生成（一键切换）：换种子 → 全新身份 */
function regenerateSeed() {
  return randomSeed();
}

module.exports = {
  generateFingerprint,
  randomSeed,
  regenerateSeed,
  machineIdFromSeed,
  // 暴露原语供单测
  _internal: { hashString, mulberry32, makeRng }
};
