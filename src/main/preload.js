'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

function listen(channel, cb) {
  const listener = (_e, msg) => cb(msg);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('api', {
  appInfo: () => call('app:info'),
  getSettings: () => call('settings:get'),
  setSettings: (patch) => call('settings:set', patch),
  mobileStatus: () => call('mobile:status'),
  enableMobile: (enabled, options) => call('mobile:enable', enabled, options),
  detectProviders: (force) => call('providers:detect', force),
  getProviderModels: (provider) => call('providers:models', provider),
  onProvidersChanged: (cb) => listen('providers:changed', cb),

  // App tasks (bottom drawer "Tarefas") and CLI updates (src/main/app-tasks.js, cli-updates.js).
  listTasks: () => call('tasks:list'),
  cancelTask: (id) => call('tasks:cancel', id),
  onTaskUpdate: (cb) => listen('tasks:update', cb),
  onTaskOutput: (cb) => listen('tasks:output', cb),
  getUpdates: () => call('updates:state'),
  checkUpdates: () => call('updates:check'),
  updatePreflight: (cli) => call('updates:preflight', cli),
  runUpdate: (cli) => call('updates:run', cli),
  onUpdatesState: (cb) => listen('updates:state', cb),

  // Skills of the agents through the skills.sh CLI (src/main/skills-manager.js).
  skillsState: () => call('skills:state'),
  listSkills: (scope, cwd) => call('skills:list', scope, cwd),
  searchSkills: (q) => call('skills:search', q),
  previewSkills: (source) => call('skills:preview', source),
  checkSkills: (scope, cwd) => call('skills:check', scope, cwd),
  skillsPreflight: (op) => call('skills:preflight', op),
  runSkills: (op) => call('skills:run', op),
  skillsLibrary: () => call('skills:library'),
  configureSkillsLibrary: (patch) => call('skills:configureLibrary', patch),
  syncSkillsLibrary: () => call('skills:syncLibrary'),
  onSkillsState: (cb) => listen('skills:state', cb),

  listSessions: () => call('session:list'),
  createSession: (opts) => call('session:create', opts),
  loadSession: (id) => call('session:load', id),
  startSession: (id) => call('session:start', id),
  send: (id, text, attachments) => call('session:send', id, text, attachments),
  steer: (id, text, attachments, messageId) => call('session:steer', id, text, attachments, messageId),
  interrupt: (id) => call('session:interrupt', id),
  restartCodexTurn: (id, turnId, permissionMode) => call('session:restartCodexTurn', id, turnId, permissionMode),
  stopWorker: (id) => call('agents:stop', id),
  connectSessions: (from, to) => call('session:connect', from, to),
  disconnectSessions: (from, to) => call('session:disconnect', from, to),
  respondPermission: (id, requestId, response) => call('session:permission', id, requestId, response),
  respondManual: (id, requestId, text, attachments) => call('session:manualRespond', id, requestId, text, attachments),
  copyImage: (p) => call('clipboard:copyImage', p),
  updateSession: (id, patch) => call('session:update', id, patch),
  saveSnapshot: (id, snapshot) => call('session:saveSnapshot', id, snapshot),
  toolResult: (id, ref, imageIndex) => call('session:toolResult', id, ref, imageIndex),
  storageUsage: () => call('storage:usage'),
  storagePlan: (options) => call('storage:plan', options),
  storageClean: (token) => call('storage:clean', token),
  refreshSession: (id) => call('session:refresh', id),
  sessionAction: (id, name, arg) => call('session:action', id, name, arg),
  stopSession: (id) => call('session:stop', id),
  removeSession: (id) => call('session:remove', id),
  removeSessionWithWorktree: (id, force) => call('session:removeWithWorktree', id, force),
  openLog: (id) => call('session:openLog', id),
  resolveUi: (requestId, result) => call('ui:resolve', requestId, result),
  focusWindow: () => call('window:focus'),
  requestAttention: () => call('window:attention'),

  listApiAgents: () => call('apiAgents:list'),
  saveApiAgent: (agent) => call('apiAgents:save', agent),
  removeApiAgent: (id) => call('apiAgents:remove', id),
  apiAgentModels: (draft) => call('apiAgents:models', draft),

  listProjects: () => call('projects:list'),
  addProject: (folder, name) => call('projects:add', folder, name),
  updateProject: (id, patch) => call('projects:update', id, patch),
  changePlanningNote: (target, change) => call('planning:change', target, change),
  removeProject: (id) => call('projects:remove', id),
  planProjectMove: (id, target, mode) => call('projects:planMove', id, target, mode),
  moveProject: (id, target, mode, opts) => call('projects:move', id, target, mode, opts),
  listHistory: (projectId, force) => call('history:list', projectId, force),
  importHistory: (desc) => call('history:import', desc),
  transferHistory: (id, provider, options) => call('history:transfer', id, provider, options),

  pickFolder: (defaultPath) => call('dialog:pickFolder', defaultPath),
  pickAttachments: (defaultPath) => call('attach:pick', defaultPath),
  describeAttachments: (paths) => call('attach:describe', paths),
  saveAttachment: (id, name, bytes) => call('attach:save', id, name, bytes),
  // Electron dropped File.path: the real path of a dropped/pasted File ('' when it has none).
  pathForFile: (file) => { try { return webUtils.getPathForFile(file) || ''; } catch { return ''; } },
  gitStatus: (cwd) => call('git:status', cwd),
  gitDiff: (cwd, file, from) => call('git:diff', cwd, file, from),
  gitWorktreeInfo: (cwd) => call('git:worktreeInfo', cwd),
  gitDiscard: (cwd, opts) => call('git:discard', cwd, opts),
  gitUndoDiscard: (cwd, stash) => call('git:undoDiscard', cwd, stash),
  listDir: (dir) => call('fs:list', dir),
  readFile: (file) => call('fs:read', file),
  writeFile: (file, content, opts) => call('fs:write', file, content, opts),
  stat: (file) => call('fs:stat', file),
  createFile: (dir, name) => call('fs:createFile', dir, name),
  trash: (p) => call('fs:trash', p),
  countEntries: (dir) => call('fs:count', dir),
  readImage: (file) => call('fs:readImage', file),
  locate: (base, p) => call('fs:locate', base, p),
  reveal: (p) => call('shell:reveal', p),
  openPath: (p) => call('shell:openPath', p),
  openExternal: (url) => call('shell:openExternal', url),

  termCreate: (opts) => call('term:create', opts),
  termWrite: (id, data) => call('term:write', id, data),
  termResize: (id, cols, rows) => call('term:resize', id, cols, rows),
  termKill: (id) => call('term:kill', id),
  termOpenLink: (url) => call('term:openLink', url),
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

  // Search over every conversation (src/main/search).
  searchSync: () => call('search:sync'),
  searchRefresh: (sessionId) => call('search:refresh', sessionId),
  searchQuery: (opts) => call('search:query', opts),
  searchDescribe: (key) => call('search:describe', key),
  onSearchStatus: (cb) => {
    const listener = (_e, msg) => cb(msg);
    ipcRenderer.on('search:status', listener);
    return () => ipcRenderer.removeListener('search:status', listener);
  },

  // Knowledge base (src/main/kb): one vault shared by every session.
  kbStatus: () => call('kb:status'),
  kbConfigure: (patch) => call('kb:configure', patch),
  kbList: () => call('kb:list'),
  kbRead: (rel, dir) => call('kb:read', rel, dir),
  kbSave: (rel, text, base, dir) => call('kb:save', rel, text, base, dir),
  kbCreate: (opts) => call('kb:create', opts),
  kbDiary: (date) => call('kb:diary', date),
  kbDelete: (rel, dir) => call('kb:delete', rel, dir),
  kbSearch: (q, opts) => call('kb:search', q, opts),
  kbTasks: (filters) => call('kb:tasks', filters),
  kbToggleTask: (rel, line, done, dir) => call('kb:toggleTask', rel, line, done, dir),
  kbHistory: (limit) => call('kb:history', limit),
  kbShow: (sha) => call('kb:show', sha),
  kbRevert: (sha) => call('kb:revert', sha),
  kbOpenFolder: (rel) => call('kb:openFolder', rel),
  onKbChanged: (cb) => {
    const listener = (_e, msg) => cb(msg);
    ipcRenderer.on('kb:changed', listener);
    return () => ipcRenderer.removeListener('kb:changed', listener);
  },

  onEvents: (cb) => {
    const listener = (_e, batch) => cb(batch);
    ipcRenderer.on('session:events', listener);
    return () => ipcRenderer.removeListener('session:events', listener);
  },
});
