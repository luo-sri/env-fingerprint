'use strict';
/** 测试用 ProfileManager 最小替身（只实现 ProxyChannelManager 需要的接口） */
class ProxyManagerMock {
  constructor(list) {
    this.data = { profiles: list || [], defaultProfileId: (list && list[0] && list[0].id) || null };
  }
  _save() { this.saved = (this.saved || 0) + 1; }
  get(id) { return this.data.profiles.find(p => p.id === id) || null; }
  list() { return this.data.profiles.slice(); }
}

module.exports = { ProxyManagerMock };
