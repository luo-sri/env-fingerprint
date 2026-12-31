/**
 * profile-manager.js — 身份管理器（v2 架构适配版）
 *
 * 复用原有 profiles.js 逻辑，增加 user-data-dir 路径管理
 * 每身份 = seed + 指纹配置 + 代理 + Chrome user-data-dir
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const fpGen = require('../shared/fp-gen');
const { SecretStore } = require('./store');

const DEFAULT_PROXY = () => ({
  mode: 'none',
  fixed: { scheme: 'http', host: '', port: 0, username: '', password: '' },
  pool: [],
  poolStrategy: 'round_robin',
  poolIndex: 0
});

const DEFAULT_OPTIONS = () => ({
  webrtc: 'protected',
  timezone: 'auto',
  language: 'auto',
  geolocation: null,
  clearOnSwitch: false
});

class ProfileManager {
  constructor(dataDir, logger, chromeVersion) {
    this.dataDir = dataDir;
    this.logger = logger;
    this.chromeVersion = chromeVersion;
    // v2.4.5：用 SecretStore —— 环境里代理密码落盘加密（内存仍是明文，业务无感）
    this.store = new SecretStore(dataDir);
    const data = this.store.read('profiles', null);
    this.data = data || { profiles: [], defaultProfileId: null, counter: 0 };

    // 自愈：修复历史 language=auto 问题；v3.0 为旧环境补齐 webgpu / locale 字段（其它指纹维度保持原样，不改变已有身份）
    let changed = false;
    for (const p of this.data.profiles) {
      const fp = p && p.fingerprint;
      if (fp && fp.languages && (fp.languages[0] === 'auto' || fp.languages[0] == null)) {
        p.fingerprint = this._generateFor(p);
        changed = true;
        continue;
      }
      if (p && p.seed && fp) {
        const fresh = this._generateFor(p);
        for (const k of ['webgpu', 'locale']) {
          if (fp[k] === undefined || fp[k] === null) {
            fp[k] = fresh[k];
            changed = true;
          }
        }
      }
    }
    if (changed) this._save();

    if (!this.data.profiles.length) {
      const p = this._buildProfile({ name: '默认身份' });
      this.data.profiles.push(p);
      this.data.defaultProfileId = p.id;
      this._save();
    }
  }

  _save() {
    this.store.write('profiles', this.data);
  }

  _buildProfile(opts) {
    const o = opts || {};
    const st = this.store.read('settings', {}) || {};
    const proxyInput = o.proxy || st.proxyTemplate || {};
    const optionsInput = Object.assign({}, o.options || {});
    if (!optionsInput.timezone && st.defaultTimezone) optionsInput.timezone = st.defaultTimezone;
    if (!optionsInput.language) {
      // v2.6（需求10）：「默认语言」已改为应用界面语言；新环境默认语言跟随界面语言
      // （旧的 defaultLanguage 仅作历史兼容，不再作为独立的新环境语言设置）。
      const ui = st.uiLanguage || (st.defaultLanguage && st.defaultLanguage !== 'auto' ? st.defaultLanguage : '') || 'zh-CN';
      optionsInput.language = ui;
    }
    this.data.counter = (this.data.counter || 0) + 1;
    const seed = fpGen.randomSeed();
    const profile = {
      id: 'p_' + crypto.randomBytes(8).toString('hex'),
      name: o.name || `身份 ${this.data.counter}`,
      group: o.group || '',
      note: o.note || '',
      seed,
      machineId: fpGen.machineIdFromSeed(seed),
      proxy: Object.assign(DEFAULT_PROXY(), proxyInput),
      options: Object.assign(DEFAULT_OPTIONS(), optionsInput),
      ephemeral: !!o.ephemeral,
      createdAt: new Date().toISOString(),
      lastUsedAt: null
    };
    profile.fingerprint = this._generateFor(profile);
    return profile;
  }

  _generateFor(profile) {
    return fpGen.generateFingerprint(profile.seed, this.chromeVersion, {
      timezone: profile.options.timezone,
      language: profile.options.language,
      geolocation: profile.options.geolocation,
      webrtc: profile.options.webrtc
    });
  }

  /** user-data-dir 路径（每身份独立 Chrome 数据目录） */
  userDataDir(profileId) {
    return path.join(this.dataDir, 'chrome-profiles', profileId);
  }

  list() {
    return this.data.profiles.map((p) => this._public(p));
  }

  _public(p) {
    return {
      id: p.id,
      name: p.name,
      group: p.group,
      note: p.note,
      machineId: p.machineId,
      proxy: p.proxy,
      options: p.options,
      ephemeral: p.ephemeral,
      createdAt: p.createdAt,
      lastUsedAt: p.lastUsedAt,
      fingerprint: {
        userAgent: p.fingerprint.userAgent,
        uaFullVersion: p.fingerprint.uaFullVersion,
        platform: p.fingerprint.platform,
        languages: p.fingerprint.languages,
        timezone: p.fingerprint.timezone,
        locale: p.fingerprint.locale || (p.fingerprint.languages && p.fingerprint.languages[0]) || '',
        hardwareConcurrency: p.fingerprint.hardwareConcurrency,
        deviceMemory: p.fingerprint.deviceMemory,
        screen: p.fingerprint.screen,
        webgl: p.fingerprint.webgl,
        webgpu: p.fingerprint.webgpu || null
      }
    };
  }

  get(id) {
    return this.data.profiles.find((p) => p.id === id) || null;
  }

  getDefault() {
    return this.get(this.data.defaultProfileId) || this.data.profiles[0];
  }

  setDefault(id) {
    if (!this.get(id)) throw new Error('身份不存在: ' + id);
    this.data.defaultProfileId = id;
    this._save();
    return this.get(id);
  }

  create(opts) {
    const p = this._buildProfile(opts || {});
    this.data.profiles.push(p);
    this._save();
    this.logger.action('创建身份', { id: p.id, name: p.name });
    return p;
  }

  remove(id) {
    const idx = this.data.profiles.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    this.data.profiles.splice(idx, 1);
    if (this.data.defaultProfileId === id) {
      this.data.defaultProfileId = this.data.profiles[0] ? this.data.profiles[0].id : null;
    }
    this._save();
    // 清理该环境的浏览器数据目录（v2.5.1：独立环境浏览器数据 + 旧版 Chrome 配置目录）
    // 进程退出后 Windows 可能短暂占用缓存文件 → 延迟 + 多次重试，确保目录被删干净
    try {
      const dirs = [
        path.join(this.dataDir, 'env-browsers', id),
        this.userDataDir(id)
      ];
      const removeDir = (dir, left) => {
        try {
          if (!fs.existsSync(dir)) return;
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
          if (fs.existsSync(dir) && left > 0) {
            if (this.logger) this.logger.warn('环境数据目录未删净，稍后重试', { dir: path.basename(dir), left });
            setTimeout(() => removeDir(dir, left - 1), 1200);
          }
        } catch (e) {
          if (this.logger) this.logger.warn('删除环境数据目录失败，稍后重试', { dir: path.basename(dir), left, err: String(e && e.code || e) });
          if (left > 0) setTimeout(() => removeDir(dir, left - 1), 1200);
        }
      };
      for (const dir of dirs) {
        if (fs.existsSync(dir)) setTimeout(() => removeDir(dir, 12), 1500);
      }
    } catch (e) {}
    return true;
  }

  update(id, patch) {
    const p = this.get(id);
    if (!p) return null;
    if (patch.name !== undefined) p.name = patch.name;
    if (patch.group !== undefined) p.group = patch.group;
    if (patch.note !== undefined) p.note = patch.note;
    if (patch.options) {
      p.options = Object.assign({}, p.options, patch.options);
      // options（时区/语言/地理/WebRTC）决定指纹 → 必须重新生成，
      // 否则出现"配置是东京时区、指纹却是随机时区"的不一致状态
      p.fingerprint = this._generateFor(p);
    }
    if (patch.proxy) p.proxy = Object.assign({}, p.proxy, patch.proxy);
    this._save();
    return p;
  }

  /** 一键换环境：重新生成指纹（换种子） */
  regenerate(id) {
    const p = this.get(id);
    if (!p) return null;
    p.seed = fpGen.randomSeed();
    p.machineId = fpGen.machineIdFromSeed(p.seed);
    p.fingerprint = this._generateFor(p);
    this._save();
    this.logger.action('一键换环境', { id, machineId: p.machineId });
    return p;
  }

  _uniqueName(base) {
    const nm = String(base || '环境').slice(0, 60);
    const used = new Set(this.data.profiles.map(p => p && p.name));
    if (!used.has(nm)) return nm;
    for (let i = 2; i < 1000; i++) {
      const cand = (nm + ' (' + i + ')').slice(0, 60);
      if (!used.has(cand)) return cand;
    }
    return (nm + ' ' + Date.now()).slice(0, 60);
  }

  /** 复制环境：代理/选项/分组/备注照搬，使用全新种子与机器码（避免身份重叠） */
  duplicate(id) {
    const src = this.get(id);
    if (!src) return null;
    const clone = JSON.parse(JSON.stringify(src));
    clone.id = 'p_' + crypto.randomBytes(8).toString('hex');
    clone.name = this._uniqueName((src.name || '环境') + ' 副本');
    clone.seed = fpGen.randomSeed();
    clone.machineId = fpGen.machineIdFromSeed(clone.seed);
    clone.ephemeral = false;
    clone.createdAt = new Date().toISOString();
    clone.lastUsedAt = null;
    clone.options = Object.assign(DEFAULT_OPTIONS(), clone.options || {});
    clone.proxy = Object.assign(DEFAULT_PROXY(), clone.proxy || {});
    clone.proxy.channel = null;
    clone.proxy.poolIndex = 0;
    clone.proxy.pool = Array.isArray(clone.proxy.pool) ? clone.proxy.pool.slice(0, 50) : [];
    clone.fingerprint = this._generateFor(clone);
    this.data.profiles.push(clone);
    this._save();
    if (this.logger && this.logger.action) this.logger.action('复制环境', { sourceId: id, id: clone.id, name: clone.name });
    return clone;
  }

  /**
   * 从备份导入环境：始终分配新 ID / 不覆盖现有环境；若种子对应的机器码已存在则自动换新种子；
   * 返回创建出的完整档案数组。
   */
  importBackupProfiles(list, opts) {
    const arr = Array.isArray(list) ? list : [];
    const regenerate = !!(opts && opts.regenerate);
    const usedMachine = new Set(this.data.profiles.map(p => p && p.machineId).filter(Boolean));
    const created = [];
    for (const draft of arr) {
      if (!draft || typeof draft !== 'object') continue;
      let seed = (!regenerate && draft.seed && /^[a-f0-9]{16,128}$/i.test(draft.seed)) ? draft.seed : fpGen.randomSeed();
      let machineId = fpGen.machineIdFromSeed(seed);
      if (usedMachine.has(machineId)) {
        seed = fpGen.randomSeed();
        machineId = fpGen.machineIdFromSeed(seed);
      }
      usedMachine.add(machineId);
      const options = Object.assign(DEFAULT_OPTIONS(), draft.options || {});
      const proxy = Object.assign(DEFAULT_PROXY(), JSON.parse(JSON.stringify(draft.proxy || {})));
      proxy.channel = null;
      proxy.poolIndex = 0;
      proxy.pool = Array.isArray(proxy.pool) ? proxy.pool.slice(0, 50) : [];
      const p = {
        id: 'p_' + crypto.randomBytes(8).toString('hex'),
        name: this._uniqueName(draft.name || '导入环境'),
        group: String(draft.group || '').slice(0, 40),
        note: String(draft.note || '').slice(0, 200),
        seed, machineId, proxy, options,
        ephemeral: false,
        createdAt: new Date().toISOString(),
        lastUsedAt: null
      };
      p.fingerprint = this._generateFor(p);
      this.data.profiles.push(p);
      created.push(p);
    }
    if (created.length) {
      this._save();
      if (this.logger && this.logger.action) this.logger.action('导入备份环境', { count: created.length });
    }
    return created;
  }

  currentProxy(profile) {
    if (!profile) return null;
    if (profile.proxy.mode === 'fixed') return profile.proxy.fixed;
    if (profile.proxy.mode === 'pool' && profile.proxy.pool.length > 0) {
      return profile.proxy.pool[profile.proxy.poolIndex || 0];
    }
    return null;
  }

  rotateProxy(id) {
    const p = this.get(id);
    if (!p || p.proxy.mode !== 'pool' || p.proxy.pool.length === 0) return null;
    p.proxy.poolIndex = (p.proxy.poolIndex + 1) % p.proxy.pool.length;
    this._save();
    return this.currentProxy(p);
  }
}

module.exports = { ProfileManager };
