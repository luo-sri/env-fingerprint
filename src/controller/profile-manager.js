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

    // 自愈：修复历史 language=auto 问题
    let changed = false;
    for (const p of this.data.profiles) {
      const fp = p && p.fingerprint;
      if (fp && fp.languages && (fp.languages[0] === 'auto' || fp.languages[0] == null)) {
        p.fingerprint = this._generateFor(p);
        changed = true;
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
    if (!optionsInput.language && st.defaultLanguage) optionsInput.language = st.defaultLanguage;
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
        hardwareConcurrency: p.fingerprint.hardwareConcurrency,
        deviceMemory: p.fingerprint.deviceMemory,
        screen: p.fingerprint.screen,
        webgl: p.fingerprint.webgl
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
    // 清理 user-data-dir（异步，不阻塞）
    try {
      const dir = this.userDataDir(id);
      if (fs.existsSync(dir)) {
        // 延迟删除，避免 Chrome 仍占用文件
        setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }, 3000);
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
