/**
 * manual-proxy.js — 代理池手动条目的原子增删改纯函数（不读盘、不写盘、不改原对象）
 *
 * 供 main.js 的 proxypool:saveManual IPC 调用：主进程在单次同步 read → upsert → write 中完成，
 * 避免前端“读整个池→改→写整个池”与后台 healthCheck/tagRegions/testAll 互相覆盖。
 */
'use strict';

const crypto = require('crypto');
const {
  normalizeManualProxyInput,
  normalizeProxyScheme
} = require('../shared/proxy-schemes');

function makeId(existingList) {
  const used = new Set((existingList || []).map(p => p && p.id).filter(Boolean));
  for (let i = 0; i < 10; i++) {
    const id = 'mp_' + crypto.randomBytes(8).toString('hex');
    if (!used.has(id)) return id;
  }
  return 'mp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function sameConnection(a, b) {
  if (!a || !b) return false;
  const schemeA = normalizeProxyScheme(a.scheme || 'http') || 'http';
  const schemeB = normalizeProxyScheme(b.scheme || 'http') || 'http';
  return schemeA === schemeB
    && String(a.host || '').toLowerCase() === String(b.host || '').toLowerCase()
    && Number(a.port) === Number(b.port)
    && String(a.username || '') === String(b.username || '')
    && String(b.password == null ? '' : b.password) === String(a.password == null ? '' : a.password);
}

/**
 * 新增或更新手动代理（不可变更新，返回新 pool 对象与新数组，不修改入参引用）。
 * @param {{proxies?:Array}|Array} poolData
 * @param {object} input 表单字段（name/scheme/host/port/username/password/region/note/rotate）
 * @param {{index?:number, id?:string}} opts 编辑目标定位（优先 id，其次 index；都不传则新增）
 * @returns {{ok:boolean, pool?:object, proxies?:Array, proxy?:object, index?:number, isNew?:boolean, error?:string}}
 */
function upsertManualProxy(poolData, input, opts) {
  const o = opts || {};
  const list = Array.isArray(poolData)
    ? poolData
    : (poolData && Array.isArray(poolData.proxies) ? poolData.proxies : []);

  const norm = normalizeManualProxyInput(input);
  if (!norm.ok) return { ok: false, error: norm.error };
  const v = norm.value;

  let targetIdx = -1;
  if (o.id != null && o.id !== '') {
    targetIdx = list.findIndex(p => p && String(p.id) === String(o.id));
  }
  if (targetIdx < 0 && o.index != null && o.index !== '') {
    const i = Number(o.index);
    if (Number.isInteger(i) && i >= 0 && i < list.length) targetIdx = i;
  }

  let nextList;
  let entry;
  let index;

  if (targetIdx >= 0) {
    const old = list[targetIdx] || {};
    entry = Object.assign({}, old, v);
    // 保留原有非 manual 来源标记（如订阅/AI 条目被行内编辑时不改变其归属来源），其余统一 manual
    entry.source = old.source || 'manual';
    if (old.id) entry.id = old.id;
    else entry.id = makeId(list);

    if (sameConnection(old, v)) {
      // 连接参数未变：保留原有测试结果与出口取证信息（上方 Object.assign 已拷贝 _testResult 等）
    } else {
      // 连接参数变化：重置为未测试，清除失败原因与旧出口 IP/延迟/死亡标记
      delete entry._testResult;
      delete entry._failReason;
      delete entry.egressIp;
      delete entry.latency;
      delete entry._deadAt;
      delete entry._testedAt;
    }
    // 清理行内/外部传入但不应残留的脏值
    if (entry._testResult === '') delete entry._testResult;
    nextList = list.slice();
    nextList[targetIdx] = entry;
    index = targetIdx;
  } else {
    entry = Object.assign({}, v, { id: makeId(list) });
    // 新增条目放到最前面，配合前端 poolPage=1 立即可见
    nextList = [entry, ...list];
    index = 0;
  }

  const pool = Array.isArray(poolData)
    ? nextList
    : Object.assign({}, poolData || {}, { proxies: nextList });
  return {
    ok: true,
    pool,
    proxies: nextList,
    proxy: entry,
    index,
    isNew: targetIdx < 0
  };
}

/**
 * 按 id 或 index 删除代理池条目（不可变更新）。
 */
function removePoolEntry(poolData, opts) {
  const o = opts || {};
  const list = Array.isArray(poolData)
    ? poolData
    : (poolData && Array.isArray(poolData.proxies) ? poolData.proxies : []);
  let idx = -1;
  if (o.id != null && o.id !== '') {
    idx = list.findIndex(p => p && String(p.id) === String(o.id));
  }
  if (idx < 0 && o.index != null && o.index !== '') {
    const i = Number(o.index);
    if (Number.isInteger(i) && i >= 0 && i < list.length) idx = i;
  }
  if (idx < 0) return { ok: false, error: '未找到要删除的代理条目' };
  const removed = list[idx];
  const nextList = list.slice(0, idx).concat(list.slice(idx + 1));
  const pool = Array.isArray(poolData)
    ? nextList
    : Object.assign({}, poolData || {}, { proxies: nextList });
  return { ok: true, pool, proxies: nextList, removed, index: idx };
}

/**
 * 把单条测试结果合并到代理条目上（返回新条目对象，不修改原条目）。
 * 支持 mergeManualTestResult(entry, testResult) 或
 * mergeManualTestResult(poolData, {index/id}, testResult) 形式。
 */
function mergeManualTestResult(a, b, c) {
  if (c !== undefined || (a && Array.isArray(a.proxies) && b && (b.id != null || b.index != null))) {
    const poolData = a;
    const opts = b || {};
    const list = poolData.proxies || [];
    let idx = -1;
    if (opts.id != null) idx = list.findIndex(p => p && String(p.id) === String(opts.id));
    if (idx < 0 && opts.index != null) idx = Number(opts.index);
    if (!list[idx]) return { ok: false, error: '未找到代理条目' };
    const nextList = list.slice();
    nextList[idx] = mergeManualTestResultEntryOnly(list[idx], c || {});
    return Object.assign({}, poolData, { proxies: nextList });
  }
  return mergeManualTestResultEntryOnly(a || {}, b || {});
}

function mergeManualTestResultEntryOnly(entry, testResult) {
  const out = Object.assign({}, entry);
  const ok = !!(testResult && testResult.ok);
  out._testResult = ok ? 'ok' : 'fail';
  if (ok) {
    delete out._failReason;
    delete out._deadAt;
    if (testResult.egressIp) out.egressIp = testResult.egressIp;
    if (testResult.latency != null) out.latency = testResult.latency;
  } else {
    out._failReason = String((testResult && testResult.error) || '测试失败').slice(0, 200);
    if (testResult && testResult.egressIp) out.egressIp = testResult.egressIp;
  }
  out._testedAt = new Date().toISOString();
  return out;
}

module.exports = {
  upsertManualProxy,
  removePoolEntry,
  mergeManualTestResult
};
