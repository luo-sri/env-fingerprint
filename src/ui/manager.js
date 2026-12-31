/* manager.js — 多环境统一管理窗口侧栏逻辑（搜索 / 切换 / 关闭环境 / 折叠 / GitHub） */
(function () {
  'use strict';
  var api = window.mirage;
  var appEl = document.getElementById('app');
  var listEl = document.getElementById('env-list');
  var searchEl = document.getElementById('env-search');
  var clearEl = document.getElementById('env-search-clear');
  var countEl = document.getElementById('env-count');
  var toggleEl = document.getElementById('sb-toggle');
  var githubEl = document.getElementById('sb-github');
  var state = { envs: [], activeId: null, count: 0, collapsed: false };
  var keyword = '';
  var collapsed = false;

  var AVATAR_COLORS = [
    'linear-gradient(135deg, #3b6cf6, #6b8cff)',
    'linear-gradient(135deg, #8b5cf6, #a78bfa)',
    'linear-gradient(135deg, #0ea5e9, #38bdf8)',
    'linear-gradient(135deg, #10b981, #34d399)',
    'linear-gradient(135deg, #f59e0b, #fbbf24)',
    'linear-gradient(135deg, #ef4444, #f87171)',
    'linear-gradient(135deg, #ec4899, #f472b6)',
    'linear-gradient(135deg, #14b8a6, #2dd4bf)'
  ];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      if (c === '&') return '&amp;';
      if (c === '<') return '&lt;';
      if (c === '>') return '&gt;';
      if (c === '"') return '&quot;';
      return '&#39;';
    });
  }

  function firstChar(name) {
    var s = String(name == null ? '' : name).trim();
    if (!s) return '?';
    var arr = Array.from(s);
    return arr[0].toUpperCase();
  }

  function colorFor(key) {
    var s = String(key || '');
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }

  function applyCollapsed() {
    if (appEl) appEl.classList.toggle('collapsed', !!collapsed);
    if (toggleEl) {
      toggleEl.title = collapsed ? '展开侧栏' : '折叠侧栏';
      toggleEl.setAttribute('aria-label', collapsed ? '展开侧栏' : '折叠侧栏');
      toggleEl.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
  }

  function render() {
    applyCollapsed();
    if (!listEl) return;
    var envs = Array.isArray(state.envs) ? state.envs : [];
    var kw = keyword.trim().toLowerCase();
    var filtered = kw
      ? envs.filter(function (e) {
          return String(e.name || '').toLowerCase().indexOf(kw) >= 0 || String(e.group || '').toLowerCase().indexOf(kw) >= 0;
        })
      : envs;

    listEl.innerHTML = '';
    if (!envs.length) {
      listEl.innerHTML = '<div class="env-empty">暂无运行中的环境</div>';
    } else if (!filtered.length) {
      listEl.innerHTML = '<div class="env-empty">没有匹配「' + esc(keyword.trim()) + '」的环境</div>';
    } else {
      var frag = document.createDocumentFragment();
      filtered.forEach(function (e) {
        var item = document.createElement('div');
        item.className = 'env-item' + (e.id === state.activeId ? ' active' : '') + (e.extra ? ' extra' : '');
        item.dataset.id = e.id;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', e.id === state.activeId ? 'true' : 'false');
        item.title = e.name + (e.group ? ' · ' + e.group : '') + (collapsed ? '' : '');
        item.style.setProperty('--av-bg', colorFor(e.profileId || e.id));

        var avatar = document.createElement('span');
        avatar.className = 'env-avatar';
        avatar.setAttribute('aria-hidden', 'true');
        avatar.textContent = firstChar(e.name || e.id);
        item.appendChild(avatar);

        var meta = document.createElement('div');
        meta.className = 'env-meta';
        var nm = document.createElement('div');
        nm.className = 'env-name';
        nm.textContent = e.name || e.id;
        meta.appendChild(nm);
        if (e.group) {
          var gp = document.createElement('div');
          gp.className = 'env-group';
          gp.textContent = e.group;
          meta.appendChild(gp);
        }
        item.appendChild(meta);

        var close = document.createElement('button');
        close.className = 'env-close';
        close.type = 'button';
        close.title = '关闭此环境';
        close.setAttribute('aria-label', '关闭 ' + (e.name || '环境'));
        close.dataset.close = e.id;
        close.textContent = '×';
        item.appendChild(close);

        frag.appendChild(item);
      });
      listEl.appendChild(frag);
    }

    if (countEl) {
      countEl.textContent = '共 ' + envs.length + ' 个环境' + (kw ? ' · 匹配 ' + filtered.length : '');
    }
    if (clearEl) clearEl.hidden = !keyword;
  }

  if (listEl) {
    listEl.addEventListener('click', function (ev) {
      var closeBtn = ev.target.closest ? ev.target.closest('.env-close') : null;
      if (closeBtn) {
        ev.stopPropagation();
        var cid = closeBtn.dataset.close;
        if (cid && api) api.invoke('manager:closeEnv', cid).catch(function () {});
        return;
      }
      var item = ev.target.closest ? ev.target.closest('.env-item') : null;
      if (item && item.dataset.id && api) {
        if (item.dataset.id === state.activeId) return;
        api.invoke('manager:switch', item.dataset.id).catch(function () {});
      }
    });
  }

  if (searchEl) {
    searchEl.addEventListener('input', function () {
      keyword = searchEl.value || '';
      render();
    });
    searchEl.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        searchEl.value = '';
        keyword = '';
        render();
      }
    });
  }
  if (clearEl) {
    clearEl.addEventListener('click', function () {
      if (searchEl) { searchEl.value = ''; searchEl.focus(); }
      keyword = '';
      render();
    });
  }

  if (toggleEl) {
    toggleEl.addEventListener('click', function () {
      collapsed = !collapsed;
      state.collapsed = collapsed;
      applyCollapsed();
      if (api) api.invoke('manager:setSidebar', collapsed).catch(function () {});
    });
  }

  if (githubEl) {
    githubEl.addEventListener('click', function () {
      if (api) api.invoke('app:openRepo').catch(function () {});
    });
  }

  if (api) {
    api.on('manager:stateChanged', function (s) {
      if (s && typeof s === 'object') {
        state = s;
        if (typeof s.collapsed === 'boolean') collapsed = s.collapsed;
        render();
      }
    });
    api.invoke('manager:state').then(function (s) {
      if (s && typeof s === 'object') {
        state = s;
        if (typeof s.collapsed === 'boolean') collapsed = s.collapsed;
        render();
      }
    }).catch(function () {});
    api.invoke('settings:get').then(function (s) {
      var t = (s && s.theme) || 'auto';
      document.body.dataset.theme = (t === 'light' || t === 'dark') ? t : 'auto';
    }).catch(function () {});
  }
  render();
})();
