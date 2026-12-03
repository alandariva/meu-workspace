'use strict';
const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

contextBridge.exposeInMainWorld('api', {
  appInfo: () => call('app:info'),
  getSettings: () => call('settings:get'),
  setSettings: (patch) => call('settings:set', patch),
  detectProviders: (force) => call('providers:detect', force),

  listSessions: () => call('session:list'),
  createSession: (opts) => call('session:create', opts),
  loadSession: (id) => call('session:load', id),
  startSession: (id) => call('session:start', id),
  send: (id, text) => call('session:send', id, text),
  interrupt: (id) => call('session:interrupt', id),
  respondPermission: (id, requestId, response) => call('session:permission', id, requestId, response),
  updateSession: (id, patch) => call('session:update', id, patch),
  saveSnapshot: (id, snapshot) => call('session:saveSnapshot', id, snapshot),
  refreshSession: (id) => call('session:refresh', id),
  sessionAction: (id, name, arg) => call('session:action', id, name, arg),
  stopSession: (id) => call('session:stop', id),
  removeSession: (id) => call('session:remove', id),
  openLog: (id) => call('session:openLog', id),
  resolveUi: (requestId, result) => call('ui:resolve', requestId, result),

  listProjects: () => call('projects:list'),
  addProject: (folder, name) => call('projects:add', folder, name),
  updateProject: (id, patch) => call('projects:update', id, patch),
  removeProject: (id) => call('projects:remove', id),
  listHistory: (projectId, force) => call('history:list', projectId, force),
  importHistory: (desc) => call('history:import', desc),

  pickFolder: (defaultPath) => call('dialog:pickFolder', defaultPath),
  listDir: (dir) => call('fs:list', dir),
  readFile: (file) => call('fs:read', file),
  writeFile: (file, content) => call('fs:write', file, content),
  stat: (file) => call('fs:stat', file),
  reveal: (p) => call('shell:reveal', p),
  openPath: (p) => call('shell:openPath', p),
  openExternal: (url) => call('shell:openExternal', url),

  termCreate: (opts) => call('term:create', opts),
  termWrite: (id, data) => call('term:write', id, data),
  termResize: (id, cols, rows) => call('term:resize', id, cols, rows),
  termKill: (id) => call('term:kill', id),
  onTermData: (cb) => {
    const listener = (_e, msg) => cb(msg);
    ipcRenderer.on('term:data', listener);
    return () => ipcRenderer.removeListener('term:data', listener);
  },
  onTermExit: (cb) => {
    const listener = (_e, msg) => cb(msg);
    ipcRenderer.on('term:exit', listener);
    return () => ipcRenderer.removeListener('term:exit', listener);
  },
  debugCapture: (file) => call('debug:capture', file),

  onEvents: (cb) => {
    const listener = (_e, batch) => cb(batch);
    ipcRenderer.on('session:events', listener);
    return () => ipcRenderer.removeListener('session:events', listener);
  },
});
