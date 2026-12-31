/**
 * preload.js — 浏览器环境指纹插件 安全桥接
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const channels = [
  'profiles:list', 'profiles:getDefault', 'profiles:create', 'profiles:remove',
  'profiles:update', 'profiles:setDefault', 'profiles:regenerate', 'profiles:rotateProxy', 'profiles:switchProxy', 'profiles:checkProxy', 'profiles:checkAllProxies',
  'profiles:duplicate', 'backup:export', 'backup:import',
  'profiles:proxyNodes', 'profiles:setNode', 'profiles:applyManualProxy',
  'profiles:fallbackCandidates', 'profiles:applyFallback',
  'chrome:launch', 'chrome:close', 'chrome:incognito', 'chrome:switchEnv', 'chrome:fpcheck', 'chrome:fpAudit',
  'chrome:cookiesExport', 'chrome:cookiesImport', 'chrome:cookiesClear',
  'chrome:check', 'chrome:selectPath', 'chrome:openDownload', 'chrome:redetect', 'chrome:status',
  'window:minimize', 'window:close', 'window:maximize', 'window:isMaximized', 'window:closeAction',
  'settings:get', 'settings:set',
  'manager:state', 'manager:switch', 'manager:closeEnv', 'manager:setSidebar',
  'util:readClipboard',
  'proxypool:get', 'proxypool:set', 'proxypool:saveManual', 'proxypool:test', 'proxypool:testAll', 'proxypool:probe', 'proxypool:reset', 'proxypool:sync', 'proxypool:cleanFailed',
  'proxypool:parseSubscription', 'proxypool:importSubscription', 'proxypool:importContent',
  'proxypool:coreStatus', 'proxypool:coreDownload', 'proxypool:coreGroups', 'proxypool:coreSwitchNode', 'proxypool:coreRestart',
  'proxypool:globalProxyStatus', 'proxypool:globalProxyEnable', 'proxypool:globalProxyDisable',
  'proxypool:tagRegions', 'proxypool:healthCheck',
  'app:version', 'app:checkUpdate', 'app:downloadUpdate', 'app:restartUpdate', 'app:openRepo', 'app:repairRuntime', 'app:uninstall'
];

contextBridge.exposeInMainWorld('mirage', {
  invoke: (channel, ...args) => {
    if (channels.includes(channel)) return ipcRenderer.invoke(channel, ...args);
    return Promise.reject(new Error('未知通道: ' + channel));
  },
  on: (channel, callback) => {
    if (channel === 'chrome:exited') {
      ipcRenderer.on('chrome:exited', (e, profileId) => callback(profileId));
    }
    if (channel === 'proxypool:syncProgress') {
      ipcRenderer.on('proxypool:syncProgress', (e, data) => callback(data));
    }
    if (channel === 'proxypool:coreDownloadProgress') {
      ipcRenderer.on('proxypool:coreDownloadProgress', (e, data) => callback(data));
    }
    if (channel === 'proxypool:testProgress') {
      ipcRenderer.on('proxypool:testProgress', (e, data) => callback(data));
    }
    if (channel === 'app:updateProgress') {
      ipcRenderer.on('app:updateProgress', (e, data) => callback(data));
    }
    if (channel === 'window:maximized') {
      ipcRenderer.on('window:maximized', (e, flag) => callback(flag));
    }
    if (channel === 'window:closeAsk') {
      ipcRenderer.on('window:closeAsk', (e, data) => callback(data));
    }
    if (channel === 'manager:stateChanged') {
      ipcRenderer.on('manager:stateChanged', (e, data) => callback(data));
    }
  }
});
