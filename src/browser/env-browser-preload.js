'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('envbrowser', {
  act: (action, payload) => ipcRenderer.invoke('envbrowser:action', action, payload),
  onState: (cb) => {
    if (typeof cb === 'function') ipcRenderer.on('envbrowser:state', (e, state) => cb(state));
  }
});
