/**
 * panel-guard.js — 本机 IP 检测页面板 HTTP 服务的同源/端口白名单守卫（纯函数，便于单测）
 *
 * 威胁模型：环境浏览器里打开的任意网站（或本机其他进程构造的网页）尝试访问 127.0.0.1:<panelPort>
 * 的 /probe、/egress、/favicon 接口，借道发起 SSRF、扫描本机端口或探测当前代理入口。
 * 防线：
 *  1. Host 必须为 127.0.0.1:<port> 或 localhost:<port>（防 DNS Rebinding）；
 *  2. Sec-Fetch-Site 仅允许 same-origin / none（直接导航）；缺失（非浏览器客户端/测试）放行；
 *  3. Origin 若存在必须同源；
 *  4. 请求参数中的本地代理端口 / 上游代理必须属于当前已创建环境通道的白名单。
 */
'use strict';

function isAllowedPanelRequest(headers, srvPort) {
  const h = headers || {};
  const port = Number(srvPort) || 0;
  if (!port) return { ok: false, reason: 'server not ready' };
  const okHosts = ['127.0.0.1:' + port, 'localhost:' + port];
  const host = String(h.host || '').toLowerCase();
  if (!okHosts.includes(host)) return { ok: false, reason: 'forbidden host' };
  const site = String(h['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return { ok: false, reason: 'cross-site request blocked' };
  const origin = String(h.origin || '').toLowerCase();
  if (origin && !okHosts.map(x => 'http://' + x).includes(origin)) return { ok: false, reason: 'cross-origin request blocked' };
  return { ok: true, reason: '' };
}

function isAllowedPanelPort(port, allowedPorts) {
  const n = parseInt(port, 10) || 0;
  if (!n) return true;
  return !!(allowedPorts && typeof allowedPorts.has === 'function' && allowedPorts.has(n));
}

function isAllowedPanelUp(up, allowedUps) {
  const s = String(up || '');
  if (!s) return true;
  return !!(allowedUps && typeof allowedUps.has === 'function' && allowedUps.has(s));
}

module.exports = { isAllowedPanelRequest, isAllowedPanelPort, isAllowedPanelUp };
