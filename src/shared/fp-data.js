/**
 * fp-data.js — 真实世界数据池
 * 所有数据来源于真实存在的设备/浏览器上报值，保证生成的指纹"像一台真实设备"。
 * 纯数据模块，主进程与测试共用。
 */
'use strict';

// ---- WebGL ANGLE 渲染器（Windows D3D11 真实字符串）+ WebGPU 适配器信息 ----
// 每项: { vendor(ANGLE), renderer, webgpu: { vendor, architecture, device, description } }
// webgpu 字段按真实显卡公开的 PCI ID / 微架构填写，保证 WebGL 与 WebGPU 指向同一块显卡。
const GPU_POOL = [
  { vendor: 'NVIDIA', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002503) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x10de', architecture: 'ampere', device: '0x2503', description: 'NVIDIA GeForce RTX 3060' } },
  { vendor: 'NVIDIA', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 (0x00002882) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x10de', architecture: 'ada', device: '0x2882', description: 'NVIDIA GeForce RTX 4060' } },
  { vendor: 'NVIDIA', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER (0x000021C4) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x10de', architecture: 'turing', device: '0x21c4', description: 'NVIDIA GeForce GTX 1660 SUPER' } },
  { vendor: 'NVIDIA', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x10de', architecture: 'ampere', device: '0x2484', description: 'NVIDIA GeForce RTX 3070' } },
  { vendor: 'NVIDIA', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1050 Ti (0x00001C82) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x10de', architecture: 'pascal', device: '0x1c82', description: 'NVIDIA GeForce GTX 1050 Ti' } },
  { vendor: 'NVIDIA', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 2060 (0x00001F08) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x10de', architecture: 'turing', device: '0x1f08', description: 'NVIDIA GeForce RTX 2060' } },
  { vendor: 'Intel', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E92) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x8086', architecture: 'gen-9', device: '0x3e92', description: 'Intel(R) UHD Graphics 630' } },
  { vendor: 'Intel', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 (0x00004680) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x8086', architecture: 'gen-12lp', device: '0x4680', description: 'Intel(R) UHD Graphics 770' } },
  { vendor: 'Intel', renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x8086', architecture: 'gen-12lp', device: '0x9a49', description: 'Intel(R) Iris(R) Xe Graphics' } },
  { vendor: 'Intel', renderer: 'ANGLE (Intel, Intel(R) HD Graphics 620 (0x00005916) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x8086', architecture: 'gen-9', device: '0x5916', description: 'Intel(R) HD Graphics 620' } },
  { vendor: 'AMD', renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x1002', architecture: 'rdna-2', device: '0x73ff', description: 'AMD Radeon RX 6600' } },
  { vendor: 'AMD', renderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x1002', architecture: 'rdna-2', device: '0x1638', description: 'AMD Radeon(TM) Graphics' } },
  { vendor: 'AMD', renderer: 'ANGLE (AMD, AMD Radeon RX 580 2048SP (0x00006FDF) Direct3D11 vs_5_0 ps_5_0, D3D11)', webgpu: { vendor: '0x1002', architecture: 'gcn-4', device: '0x6fdf', description: 'AMD Radeon RX 580 2048SP' } }
];

// ---- 屏幕（分辨率 + DPR 自洽组合）----
const SCREEN_POOL = [
  { width: 1920, height: 1080, dpr: 1 },
  { width: 1920, height: 1080, dpr: 1.25 },  // 实际逻辑分辨率 1536x864
  { width: 1366, height: 768, dpr: 1 },
  { width: 1536, height: 864, dpr: 1 },
  { width: 2560, height: 1440, dpr: 1 },
  { width: 2560, height: 1440, dpr: 1.5 },
  { width: 1440, height: 900, dpr: 1 },
  { width: 1600, height: 900, dpr: 1 },
  { width: 1280, height: 720, dpr: 1 },
  { width: 1680, height: 1050, dpr: 1 },
  { width: 3840, height: 2160, dpr: 1.5 }
];

// ---- 语言（navigator.languages 与 Accept-Language 头自洽）----
const LANGUAGE_POOL = [
  { languages: ['zh-CN', 'zh'], header: 'zh-CN,zh;q=0.9' },
  { languages: ['zh-CN', 'zh', 'en'], header: 'zh-CN,zh;q=0.9,en;q=0.8' },
  { languages: ['zh-CN', 'zh', 'en-US', 'en'], header: 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7' },
  { languages: ['zh-CN', 'zh', 'en-GB', 'en'], header: 'zh-CN,zh;q=0.9,en-GB;q=0.8,en;q=0.7' },
  { languages: ['en-US', 'en'], header: 'en-US,en;q=0.9' },
  { languages: ['zh-TW', 'zh', 'zh-CN', 'en'], header: 'zh-TW,zh;q=0.9,zh-CN;q=0.8,en;q=0.7' },
  { languages: ['zh-HK', 'zh', 'zh-CN', 'en'], header: 'zh-HK,zh;q=0.9,zh-CN;q=0.8,en;q=0.7' }
];

// ---- 时区池（IANA 名称，offset 由注入脚本按 Intl 动态计算，自动处理夏令时）----
const TIMEZONE_POOL = [
  { id: 'Asia/Shanghai', weight: 40 },
  { id: 'Asia/Chongqing', weight: 5 },
  { id: 'Asia/Hong_Kong', weight: 8 },
  { id: 'Asia/Taipei', weight: 6 },
  { id: 'Asia/Singapore', weight: 6 },
  { id: 'Asia/Tokyo', weight: 5 },
  { id: 'Asia/Seoul', weight: 4 },
  { id: 'Asia/Kuala_Lumpur', weight: 3 },
  { id: 'Australia/Sydney', weight: 3 },
  { id: 'Europe/London', weight: 4 },
  { id: 'Europe/Berlin', weight: 3 },
  { id: 'Europe/Paris', weight: 3 },
  { id: 'America/New_York', weight: 4 },
  { id: 'America/Chicago', weight: 2 },
  { id: 'America/Denver', weight: 1 },
  { id: 'America/Los_Angeles', weight: 3 }
];

// ---- 硬件并发 / 内存（deviceMemory 浏览器上限为 8）----
const HARDWARE_CONCURRENCY_POOL = [4, 6, 8, 8, 8, 12, 12, 16, 16, 20, 24];
const DEVICE_MEMORY_POOL = [4, 8, 8, 8, 4, 8, 2];

// ---- UA-CH platformVersion（Windows 10 → 10.0.0，Windows 11 → 15.0.0+）----
const PLATFORM_VERSION_POOL = [
  { v: '10.0.0', weight: 55 },
  { v: '15.0.0', weight: 15 },
  { v: '16.0.0', weight: 10 },
  { v: '17.0.0', weight: 10 },
  { v: '19.0.0', weight: 10 }
];

// ---- Chrome 标准插件（现代 Chrome 恒定返回这 5 个 PDF 相关插件）----
const CHROME_PLUGINS = [
  { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
  { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
  { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
  { name: 'Microsoft Edge PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
  { name: 'WebKit built-in PDF', filename: 'internal-pdf-viewer', description: 'Portable Document Format' }
];
const CHROME_MIMETYPES = [
  { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
  { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format' }
];

// ---- 语音合成列表（Windows 常见 SAPI 声音）----
const SPEECH_VOICES = [
  { name: 'Microsoft Huihui - Chinese (Simplified, PRC)', lang: 'zh-CN' },
  { name: 'Microsoft Kangkang - Chinese (Simplified, PRC)', lang: 'zh-CN' },
  { name: 'Microsoft Yaoyao - Chinese (Simplified, PRC)', lang: 'zh-CN' },
  { name: 'Microsoft Zira - English (United States)', lang: 'en-US' },
  { name: 'Microsoft David - English (United States)', lang: 'en-US' },
  { name: 'Microsoft Mark - English (United States)', lang: 'en-US' }
];

module.exports = {
  GPU_POOL,
  SCREEN_POOL,
  LANGUAGE_POOL,
  TIMEZONE_POOL,
  HARDWARE_CONCURRENCY_POOL,
  DEVICE_MEMORY_POOL,
  PLATFORM_VERSION_POOL,
  CHROME_PLUGINS,
  CHROME_MIMETYPES,
  SPEECH_VOICES
};
