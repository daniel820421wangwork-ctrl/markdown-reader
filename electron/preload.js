'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);
const on = (name) => (fn) => { ipcRenderer.on(name, (_e, data) => fn(data)); };

contextBridge.exposeInMainWorld('desktop', {
  platform: process.platform,
  pickOpen: call('pick-open'), pickFolder: call('pick-folder'), pickSave: call('pick-save'),
  read: call('read'), write: call('write'), list: call('list'), isFolder: call('is-folder'), resolve: call('resolve'),
  takeOpened: call('take-opened'), setDirty: call('set-dirty'), closeNow: call('close-now'),
  exportPdf: call('export-pdf'),
  findOpen: call('find-open'), findClose: call('find-close'), find: call('find'),
  pathOf: (file) => webUtils.getPathForFile(file),
  onOpened: on('opened'), onClosing: on('closing'), onFound: on('found'), onFindFocus: on('find-focus'),
});
