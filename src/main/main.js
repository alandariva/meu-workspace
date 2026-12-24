'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, nativeImage, nativeTheme, safeStorage, net, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { fileURLToPath } = require('node:url');
const { SessionManager } = require('./session-manager');
const { MobileServer, RequestError } = require('./mobile-server');
const { findCli, detectAll, detectOne, readVersion, npmFor } = require('./cli-detect');
const { spawnLogged } = require('./providers/base');
const { TaskRegistry } = require('./app-tasks');
const { CliUpdates } = require('./cli-updates');
const { SkillsManager } = require('./skills-manager');
const { claudeConfigDir } = require('./history/claude-history');
const fsService = require('./fs-service');
const gitService = require('./git-service');
const gitWorktree = require('./git-worktree');
const gitDiscard = require('./git-discard');
const attachments = require('./attachments');
const { THUMB_MAX } = require('./tool-images');
const { guardClose, unsavedMessage } = require('./close-guard');

// Thumbnail for an image a model read through a tool: from its file path or its data URL,
// 320px on the longest side as a PNG/JPEG data URL (null when Electron cannot decode it).
function thumbFor(src) {
  try {
    const img = typeof src === 'string' && /^data:/i.test(src) ? nativeImage.createFromDataURL(src) : nativeImage.createFromPath(src);
    if (!img || img.isEmpty()) return null;
    const { width, height } = img.getSize();
    if (!width || !height) return null;
    const r = Math.min(1, THUMB_MAX / Math.max(width, height));
    const t = r < 1 ? img.resize({ width: Math.max(1, Math.round(width * r)), height: Math.max(1, Math.round(height * r)), quality: 'good' }) : img;
    return t.toDataURL();
  } catch { return null; }
}
const { UiBridge } = require('./ui-bridge');
const { Orchestrator } = require('./orchestrator');
const { SessionConnections } = require('./session-connections');
const { ModelCatalog } = require('./model-catalog');
const { ProjectStore, remapPath, contains } = require('./projects');
const noProject = require('./no-project');
const { ProjectMover } = require('./project-move');
const { relocateConversations } = require('./cli-relocate');
const { HistoryService } = require('./history');
const { TerminalManager } = require('./terminal');
const { ensureShellPath } = require('./shell-env');
const { writeFileAtomic } = require('./atomic-write');
const { DEFAULT_THEME, normalizeTheme, applyTheme, windowColors, followTheme } = require('./theme');
const { focusWindow, requestAttention, stopAttentionOnFocus } = require('./window-attention');
const { ApiAgentStore } = require('./api-agents');
const { KbHost } = require('./kb/host');
const { SearchHost } = require('./search/host');
const { StorageService, LOG_AGES, DEFAULT_LOG_RETENTION_DAYS } = require('./storage');
const { listModels, KINDS: API_KINDS } = require('./providers/api/catalog');

// Linux/macOS: pick up the login shell's PATH (CLIs in ~/.local/bin, nvm, …) before detecting the CLIs.
const shellPathReady = ensureShellPath();

const isDev = process.argv.includes('--dev');
const argValue = (name) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
// Debug switches: --profile=<dir> isolates app data; --script=<file.js> runs JS in the
// renderer after load (with window.__ws and window.__capture available) and prints the result.
const profileDir = argValue('profile');
const scriptFile = argValue('script');
if (profileDir) app.setPath('userData', path.resolve(profileDir));
// One instance per data folder: two of them would overwrite each other's sessions and settings.
// (The lock belongs to the data folder, so --profile runs side by side.)
const primary = app.requestSingleInstanceLock();
if (!primary) {
  console.log('Meu Workspace já está aberto com estes dados: a janela existente vai para a frente.');
  app.exit(0); // at once: a second instance must not even touch the caches the first one holds
}
let quitting = false;
let win = null;
let sessions = null;
let uiBridge = null;
let orchestrator = null; // delegation between agents (orchestrator.js)
let connections = null;
let projects = null;
let history = null;
let terminals = null;
let apiAgents = null;
let kbHost = null;
let search = null;
let storage = null;
let storageTimer = null;
let mover = null;
let tasks = null;
let updates = null;
let skills = null;

function commandPathFor(provider) {
  const override = readSettings().paths?.[provider];
  if (override) return override;
  return knownPaths[provider] || provider;
}
// Where the last detection found each CLI. Kept while a new detection runs: the bare name would only
// start what PATH resolves to an .exe (not npm's .cmd).
let knownPaths = {};
let providersCache = null;
let providersPending = null;

function setProviders(r) {
  providersCache = r;
  knownPaths = Object.fromEntries(Object.values(r).filter((p) => p.path).map((p) => [p.id, p.path]));
}

/**
 * Right after the app opens, a session may start before the detection ends: finds where its CLI is,
 * without waiting for every CLI to tell its version and login.
 */
async function locateCli(provider) {
  if (!provider || providersCache || knownPaths[provider] || readSettings().paths?.[provider]) return;
  await shellPathReady;
  const found = await findCli(provider).catch(() => null);
  if (found) knownPaths[provider] ??= found;
}

/** Detected CLIs. One detection at a time: startup, the window and the update check share it. */
function getProviders(force = false) {
  if (providersCache && !force) return Promise.resolve(providersCache);
  if (providersPending && !force) return providersPending;
  const p = shellPathReady
    .then(() => detectAll(readSettings().paths || {}))
    .then((r) => { if (providersPending === p) { setProviders(r); providersPending = null; } return r; },
      (e) => { if (providersPending === p) providersPending = null; throw e; });
  providersPending = p;
  return p;
}

/** Re-detects one CLI (after an update) and tells the window. */
async function refreshProvider(id) {
  const one = await detectOne(id, readSettings().paths?.[id]);
  const all = await getProviders();
  setProviders({ ...all, [id]: one });
  sendToWindow('providers:changed', providersCache);
  return one;
}

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
// claudeMcpStartupWaitMs: cap (ms) on how long the Claude CLI's first turn waits for MCP servers.
const DEFAULT_SETTINGS = {
  paths: {}, defaultCwd: null, recentFolders: [], theme: DEFAULT_THEME, claudeMcpStartupWaitMs: 1500,
  logRetentionDays: DEFAULT_LOG_RETENTION_DAYS,
  // Delegation between agents: on by default, at most maxWorkers (1..8) running per coordinator.
  orchestration: { enabled: true, maxWorkers: 3 },
};

function readSettings() {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { return { ...DEFAULT_SETTINGS }; }
}
function writeSettings(s) {
  writeFileAtomic(settingsFile(), JSON.stringify(s, null, 2));
}

function createWindow() {
  const devUrl = process.env.MW_DEV_URL || null;
  const built = path.join(__dirname, '..', '..', 'dist', 'renderer', 'index.html');
  const hasBuild = fs.existsSync(built);
  const integratedTitleBar = process.platform !== 'darwin' && Boolean(devUrl || hasBuild);
  const colors = windowColors(nativeTheme);
  win = new BrowserWindow({
    width: 1560,
    height: 980,
    minWidth: 1100,
    minHeight: 680,
    backgroundColor: colors.background,
    title: 'Meu Workspace',
    ...(integratedTitleBar && {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: colors.surface, symbolColor: colors.foreground, height: 36 },
    }),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // Live telemetry must keep updating while the window is in the background.
      backgroundThrottling: false,
    },
  });
  // The renderer is a React app built by Vite: the dev server during development
  // (npm run dev sets MW_DEV_URL), else the build in dist/renderer.
  if (devUrl) win.loadURL(devUrl);
  else if (hasBuild) win.loadFile(built);
  else {
    const c = windowColors(nativeTheme);
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<body style="background:${c.background};color:${c.foreground};font:14px 'Segoe UI',system-ui,sans-serif;padding:40px"><h2>Interface ainda não compilada</h2><p>Rode <code>npm run build</code> (ou <code>npm run dev</code> para desenvolver) e abra de novo.</p></body>`)}`);
  }
  followTheme(nativeTheme, win, integratedTitleBar);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // A reload or a crashed renderer leaves its shells without a screen: end them.
  win.webContents.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument && terminals) terminals.killAll(); });
  win.webContents.on('render-process-gone', () => { if (terminals) terminals.killAll(); });
  win.webContents.on('will-navigate', (e, url) => {
    const ownPage = url.startsWith('file://') || (devUrl && url.startsWith(devUrl));
    if (!ownPage) { e.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); }
  });
  if (isDev) win.webContents.openDevTools({ mode: 'detach' });
  if (isDev || scriptFile) {
    win.webContents.on('console-message', (e) => console.log(`[renderer:${e.level}] ${e.message}`));
  }
  if (scriptFile) {
    win.webContents.once('did-finish-load', async () => {
      try {
        const code = fs.readFileSync(path.resolve(scriptFile), 'utf8');
        const result = await win.webContents.executeJavaScript(`(async () => { ${code} })()`, true);
        console.log('[script:result]', JSON.stringify(result));
      } catch (err) {
        console.log('[script:error]', err && err.stack ? err.stack : String(err));
      }
      if (process.argv.includes('--quit-after-script')) app.quit();
    });
  }
  stopAttentionOnFocus(win);
  const window = win;
  guardClose(window, {
    // A scripted run has nobody to answer the question.
    unsaved: async () => (scriptFile ? [] : window.webContents.executeJavaScript('window.__ws?.unsaved?.() ?? []')),
    confirm: async (names) => (await dialog.showMessageBox(window, unsavedMessage(names))).response === 0,
    onKeep: () => { quitting = false; },
    drain: async () => {
      if (sessions.flushTimer) clearTimeout(sessions.flushTimer);
      sessions.flush();
      await sessions.forwarding;
      await window.webContents.executeJavaScript('window.__ws?.flushSnapshots()');
      await sessions.transcripts.drain();
    },
  });
  win.on('closed', () => { win = null; });
}

function emit(batch) {
  if (win && !win.isDestroyed()) win.webContents.send('session:events', batch);
}

function sendToWindow(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

const mobile = new MobileServer({
  directory: path.join(__dirname, '..', '..', 'dist', 'renderer'),
  async dispatch(action, id, payload) {
    if (!win || win.isDestroyed()) throw new RequestError(503, 'Abra o Meu Workspace no computador.');
    const args = JSON.stringify(JSON.stringify([action, id, payload]));
    const reply = await win.webContents.executeJavaScript(`window.__mobileSession?.(...JSON.parse(${args}))`);
    if (!reply) throw new RequestError(503, 'O Meu Workspace está iniciando.');
    if (!reply.ok) throw new RequestError(409, reply.error);
    return reply.data;
  },
});

// Channels that start processes (CLIs, shells) wait for the login shell's PATH (Linux/macOS).
const NEEDS_SHELL_PATH = new Set(['updates:check', 'updates:preflight', 'updates:run', 'term:create', 'session:create', 'session:start', 'session:send', 'session:steer', 'session:action', 'history:list', 'history:import', 'history:transfer', 'search:sync', 'search:describe', 'git:status', 'git:diff', 'git:worktreeInfo', 'git:discard', 'git:undoDiscard', 'session:removeWithWorktree', 'skills:list', 'skills:search', 'skills:preview', 'skills:check', 'skills:run', 'skills:library', 'skills:syncLibrary']);

const STARTS_CLI = new Set(['session:start', 'session:send', 'session:steer', 'session:action', 'session:refresh']);

function registerIpc() {
  const handle = (channel, fn) => ipcMain.handle(channel, async (_e, ...args) => {
    try {
      if (NEEDS_SHELL_PATH.has(channel)) await shellPathReady;
      if (STARTS_CLI.has(channel)) await locateCli(sessions.metas.get(args[0])?.provider);
      return { ok: true, data: await fn(...args) };
    } catch (err) { return { ok: false, error: err && err.message ? err.message : String(err) }; }
  });

  handle('app:info', () => ({
    version: app.getVersion(), userData: app.getPath('userData'), platform: process.platform,
    electron: process.versions.electron, node: process.versions.node, home: app.getPath('home'), cwd: process.cwd(),
    osRelease: require('os').release(), // xterm uses the Windows build number to tune ConPTY handling
  }));
  handle('settings:get', () => readSettings());
  handle('mobile:status', () => mobile.status());
  handle('mobile:enable', (enabled, options) => mobile.setEnabled(enabled === true, options));
  handle('settings:set', (patch) => {
    const before = readSettings();
    const s = { ...before, ...patch };
    if ('theme' in patch) { s.theme = normalizeTheme(s.theme); applyTheme(nativeTheme, s.theme); }
    if ('logRetentionDays' in patch && s.logRetentionDays !== 0 && !LOG_AGES.includes(s.logRetentionDays)) throw new Error('Retenção de logs inválida.');
    if ('orchestration' in patch) {
      const o = patch.orchestration || {};
      const n = Math.round(Number(o.maxWorkers));
      s.orchestration = { enabled: o.enabled !== false, maxWorkers: n >= 1 && n <= 8 ? n : DEFAULT_SETTINGS.orchestration.maxWorkers };
    }
    writeSettings(s);
    if ('paths' in patch) { // only this changes what a detection finds
      for (const id of Object.keys(knownPaths)) if (s.paths?.[id] !== before.paths?.[id]) delete knownPaths[id];
      providersCache = null;
      providersPending = null;
    }
    return s;
  });

  handle('providers:detect', (force) => getProviders(!!force));
  handle('providers:models', async (provider) => {
    if (provider !== 'claude' && provider !== 'codex') return [];
    await shellPathReady;
    return await orchestrator.modelsOf(provider) || [];
  });

  // App tasks (bottom drawer "Tarefas") and CLI updates: checked at startup, installed only on request.
  handle('tasks:list', () => tasks.list());
  handle('tasks:cancel', (id) => tasks.cancel(id));
  handle('updates:state', () => updates.state());
  handle('updates:check', () => updates.checkAll('manual').taskId);
  handle('updates:preflight', (cli) => updates.preflight(cli));
  handle('updates:run', async (cli) => (await updates.update(cli)).taskId);

  // Skills of the agents, through the skills.sh CLI (src/main/skills-manager.js). Reads run at once;
  // changes run as tasks, only after the window's confirmation. The library syncs at startup.
  handle('skills:state', () => skills.state());
  handle('skills:list', (scope, cwd) => skills.list(scope, cwd));
  handle('skills:search', (q) => skills.search(q));
  handle('skills:preview', (source) => skills.preview(source));
  handle('skills:check', (scope, cwd) => skills.check(scope, cwd));
  handle('skills:preflight', (op) => ({
    ...skills.preflight(op),
    liveSessions: ['claude', 'codex', 'gemini'].flatMap((cli) => sessions.liveFor(cli).map((s) => ({ ...s, provider: cli }))),
  }));
  handle('skills:run', (op) => skills.run(op).taskId);
  handle('skills:library', () => skills.libraryStatus());
  handle('skills:configureLibrary', (patch) => skills.configureLibrary(patch || {}));
  handle('skills:syncLibrary', () => { const s = skills.syncLibrary('manual'); return s ? s.taskId : null; });

  handle('session:list', () => sessions.list().map((meta) => ({ ...meta, connectedSessionIds: connections.peers(meta.id) })));
  handle('session:create', async (opts) => {
    // remember: false (e.g. organizing the knowledge base) leaves the default/recent folders alone.
    // No folder, or the one of a "Sem projeto" session: nothing to remember and no project to add.
    const loose = !opts.cwd || noProject.isNoProject(app.getPath('userData'), opts.cwd);
    if (opts.remember !== false && !loose) {
      const s = readSettings();
      s.recentFolders = [opts.cwd, ...(s.recentFolders || []).filter((f) => f !== opts.cwd)].slice(0, 12);
      s.defaultCwd = opts.cwd;
      writeSettings(s);
    }
    // A session in a folder outside every project starts a project for that folder (unless declined).
    if (opts.addProject !== false && !loose && !projects.projectFor(opts.cwd)) {
      try { projects.add(opts.cwd); } catch { /* folder missing: the session still gets created */ }
    }
    // delegation: only the orchestrator links sessions (a window cannot make a worker).
    const { addProject, remember, worktree, delegation, delegationTargets = { personas: [], agents: [] }, ...rest } = opts;
    if (!worktree) return sessions.create({ ...rest, delegationTargets });
    // Worktree: the session works in a checkout of its own (a branch of its own, beside the
    // repository); the project, the recent folders and the default folder stay the original ones.
    const wt = await gitWorktree.create({ cwd: opts.cwd, branch: worktree.branch, base: worktree.base });
    try {
      return sessions.create({
        ...rest, cwd: wt.cwd, delegationTargets,
        worktree: { path: wt.path, branch: wt.branch, base: wt.base, newBranch: wt.newBranch, repo: wt.repo, from: wt.from, createdAt: Date.now() },
      });
    } catch (e) {
      await gitWorktree.discard(wt);
      throw e;
    }
  });
  // Deleting a session that has a worktree may delete the worktree too (its folder; the branch
  // stays). With uncommitted files and no `force`, nothing is removed: { removed: false, dirty: true }.
  handle('session:removeWithWorktree', async (id, force) => {
    const m = sessions.metas.get(id);
    if (!m || !m.worktree) throw new Error('Esta sessão não tem worktree.');
    const wt = m.worktree;
    const others = [...sessions.metas.values()].filter((x) => x.id !== id && (contains(wt.path, x.cwd) || (x.worktree && contains(wt.path, x.worktree.path))));
    if (others.length) throw new Error(`O worktree também é usado por: ${others.map((x) => `"${x.title}"`).join(', ')}. Exclua só a sessão, ou exclua as outras antes.`);
    // Asked before anything stops: the answer may be to keep the session as it is.
    if (!force && await gitWorktree.dirty(wt.path)) return { removed: false, dirty: true };
    // Nothing of the app may hold the folder: the session's CLI and terminals opened in it.
    const hadProcess = sessions.providers.has(id);
    await sessions.stop(id);
    const terms = terminals ? terminals.list().filter((t) => contains(wt.path, t.cwd)) : [];
    for (const t of terms) terminals.kill(t.id);
    if (hadProcess || terms.length) await new Promise((r) => setTimeout(r, 300)); // exiting processes release the folder
    const r = await gitWorktree.remove({ path: wt.path, repo: wt.repo, force: !!force });
    if (r.removed) await sessions.remove(id);
    return r;
  });

  // API agents (OpenAI / Anthropic / Ollama with an API key). Keys stay in this process.
  handle('apiAgents:list', () => ({
    agents: apiAgents.list(),
    kinds: Object.fromEntries(Object.entries(API_KINDS).map(([id, k]) => [id, { label: k.label, defaultBaseUrl: k.defaultBaseUrl, needsKey: k.needsKey }])),
    keychain: safeStorage.isEncryptionAvailable(),
  }));
  handle('apiAgents:save', async (agent) => {
    const saved = apiAgents.save(agent);
    if (agent && agent.id) await sessions.apiAgentChanged(saved.id);
    return saved;
  });
  handle('apiAgents:remove', async (id) => {
    const ok = apiAgents.remove(id);
    if (ok) await sessions.apiAgentChanged(id, true);
    return ok;
  });
  // Lists the models of a saved agent or of the form being edited (doubles as a connection test).
  handle('apiAgents:models', (draft) => listModels(apiAgents.connection(draft || {})));

  // Sessions that already exist in the CLIs for a project folder (created outside the app).
  handle('history:list', async (projectId, force) => {
    const p = projects.get(projectId);
    if (!p) throw new Error('Projeto não encontrado');
    const knownNative = new Map();
    for (const m of sessions.list()) {
      if (m.nativeId) knownNative.set(`${m.provider}:${m.nativeId}`, m.id);
      if (m.imported?.nativeId) knownNative.set(`${m.provider}:${m.imported.nativeId}`, m.id);
    }
    return history.list(p.path, { knownNative, force: !!force, previousPaths: p.previousPaths || [], movedAt: p.movedAt || {} });
  });
  // Import one of them: its history becomes the transcript and the CLI resumes it (or a fork of it).
  handle('history:import', async (desc) => {
    if (!desc || !['claude', 'codex'].includes(desc.provider) || !desc.nativeId || !desc.cwd) throw new Error('Sessão inválida');
    const transcript = await history.transcript(desc);
    // Recorded before its project folder moved (e.g. a search result): continue it at the new path.
    const meta = sessions.createImported({ ...desc, cwd: projects.resolveMoved(desc.cwd) }, transcript);
    history.invalidate();
    return meta;
  });
  const transfers = new Map();
  handle('history:transfer', async (id, provider, options) => {
    const source = sessions.metas.get(id);
    if (!source?.nativeId) throw new Error('A sessão de origem ainda não tem histórico salvo pelo CLI.');
    const key = `${id}:${provider}`;
    if (transfers.has(key)) return transfers.get(key);
    const title = `Continuação de ${source.title}`.slice(0, 100);
    const pending = history.transfer(source, provider, title).then(({ nativeId, transcript }) => {
      const meta = sessions.createImported({ provider, nativeId, cwd: source.cwd, title, transferredFrom: source.provider }, transcript, options);
      history.invalidate();
      return meta;
    });
    transfers.set(key, pending);
    try { return await pending; } finally { transfers.delete(key); }
  });
  // Integrated terminal (node-pty). Output and exit are pushed to the window.
  handle('term:create', (opts) => terminals.create(opts || {}));
  handle('term:write', (id, data) => terminals.write(id, data));
  handle('term:resize', (id, cols, rows) => terminals.resize(id, cols, rows));
  handle('term:kill', (id) => terminals.kill(id));
  handle('term:openLink', async (value) => {
    if (typeof value !== 'string' || !/^(https?|file):\/\//i.test(value)) {
      throw new Error('URL não permitida');
    }
    const url = new URL(value);
    if (url.protocol === 'file:') {
      const error = await shell.openPath(fileURLToPath(url));
      if (error) throw new Error(error);
    } else {
      await shell.openExternal(url.href);
    }
  });
  handle('projects:list', () => projects.list());
  handle('projects:add', (folder, name) => projects.add(folder, name));
  handle('projects:update', (id, patch) => projects.update(id, patch));
  handle('projects:remove', (id) => projects.remove(id));
  handle('planning:change', (target, change) => {
    if (target?.kind === 'project') return projects.updatePlanningNote(target.id, change);
    if (target?.kind === 'session') return sessions.updatePlanningNote(target.id, change);
    throw new Error('Escolha um projeto ou sessão.');
  });
  // Rename/move a project's folder (or point it at a folder already moved): preview, then do it.
  handle('projects:planMove', (id, target, mode) => mover.plan(id, target, mode));
  handle('projects:move', (id, target, mode, opts) => mover.execute(id, target, mode, opts || {}));
  handle('session:load', async (id) => {
    const data = await sessions.load(id);
    connections.reconcileSnapshot(data.snapshot);
    return data;
  });
  handle('session:start', async (id) => { await sessions.ensureProvider(id); return true; });
  handle('session:send', (id, text, files) => sessions.send(id, text, files));
  handle('session:steer', (id, text, files, messageId) => sessions.steer(id, text, files, messageId));
  handle('session:interrupt', (id) => sessions.interrupt(id));
  handle('session:restartCodexTurn', (id, turnId, permissionMode) => sessions.restartCodexTurn(id, turnId, permissionMode));
  handle('agents:stop', (id) => orchestrator.userStop(id));
  handle('session:connect', (from, to) => connections.connect(from, to));
  handle('session:disconnect', (from, to) => connections.disconnect(from, to));
  handle('session:permission', (id, requestId, response) => sessions.permission(id, requestId, response));
  handle('session:manualRespond', (id, requestId, text, files) => sessions.respondManual(id, requestId, text, files));
  handle('clipboard:copyImage', (p) => {
    const image = nativeImage.createFromPath(String(p || ''));
    if (image.isEmpty()) throw new Error('Não foi possível ler a imagem.');
    clipboard.writeImage(image);
    return true;
  });
  handle('session:update', (id, patch) => sessions.update(id, patch));
  handle('session:saveSnapshot', (id, snapshot) => sessions.saveSnapshot(id, snapshot));
  handle('session:toolResult', (id, ref, imageIndex) => sessions.toolResult(id, ref, imageIndex));
  handle('session:refresh', (id) => sessions.refresh(id));
  handle('session:action', (id, name, arg) => sessions.action(id, name, arg));
  handle('session:stop', (id) => sessions.stop(id));
  handle('session:remove', (id) => sessions.remove(id));
  handle('session:openLog', (id) => shell.showItemInFolder(sessions.logFile(id)));
  handle('ui:resolve', (requestId, result) => sessions.uiResolve(requestId, result));
  handle('window:focus', () => focusWindow(win));
  handle('window:attention', () => requestAttention(win));
  kbHost.registerIpc(handle, { openPath: (p) => shell.openPath(p) });
  search.registerIpc(handle);
  handle('storage:usage', () => storage.usage());
  handle('storage:plan', (options) => storage.plan(options));
  handle('storage:clean', (token) => storage.clean(token));

  handle('dialog:pickFolder', async (defaultPath) => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: defaultPath || undefined });
    return r.canceled ? null : r.filePaths[0];
  });
  // Chat attachments: picked / dropped paths or pasted bytes → [{ path, name, mime, size, isImage, thumb? }].
  const described = (list) => list.map((d) => attachments.withThumb(d, nativeImage));
  handle('attach:pick', async (defaultPath) => {
    const r = await dialog.showOpenDialog(win, { title: 'Anexar arquivos', properties: ['openFile', 'multiSelections'], defaultPath: defaultPath || undefined });
    return r.canceled ? [] : described(r.filePaths.map(attachments.describe));
  });
  handle('attach:describe', (paths) => described((Array.isArray(paths) ? paths : []).map(attachments.describe)));
  handle('attach:save', (id, name, bytes) => described([sessions.saveAttachment(id, name, bytes)])[0]);
  // Uncommitted changes of a folder (right panel and diff tab): git, read only.
  handle('git:status', (cwd) => gitService.status(cwd));
  handle('git:diff', (cwd, file, from) => gitService.diff(cwd, file, from));
  handle('git:worktreeInfo', (cwd) => gitWorktree.info(cwd));
  // "Descartar alterações": the changes go to git's stash, "Desfazer" brings them back (git-discard.js).
  handle('git:discard', (cwd, opts) => gitDiscard.discard(cwd, opts || {}));
  handle('git:undoDiscard', (cwd, stash) => gitDiscard.undoDiscard(cwd, stash));
  handle('fs:list', (dir) => fsService.list(dir));
  handle('fs:read', (file) => fsService.read(file));
  handle('fs:write', (file, content, opts) => fsService.write(file, content, opts || {}));
  handle('fs:stat', (file) => fsService.stat(file));
  handle('fs:createFile', (dir, name) => fsService.createFile(dir, name));
  handle('fs:count', (dir) => fsService.countEntries(dir));
  handle('fs:trash', (p) => fsService.trash(p, (f) => shell.trashItem(f)));
  handle('fs:readImage', (file) => fsService.readImage(file));
  handle('fs:locate', (base, p) => fsService.locate(base, p));
  handle('shell:reveal', (p) => shell.showItemInFolder(p));
  handle('shell:openPath', (p) => shell.openPath(p));
  handle('shell:openExternal', (url) => { if (/^https?:\/\//.test(url)) return shell.openExternal(url); throw new Error('URL não permitida'); });
  if (isDev || scriptFile) {
    handle('debug:capture', async (file) => {
      win.webContents.invalidate();
      await new Promise((r) => setTimeout(r, 150));
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.resolve(file), img.toPNG());
      return path.resolve(file);
    });
  }
}

app.on('second-instance', () => {
  if (isDev || scriptFile) console.log('[second-instance]');
  // Launched again while this one is still closing: start over once it is gone.
  if (quitting) { app.relaunch(); return; }
  if (!focusWindow(win) && sessions) createWindow();
});

app.whenReady().then(() => {
  if (!primary) return;
  Menu.setApplicationMenu(null);
  applyTheme(nativeTheme, readSettings().theme); // before the window: it starts in the right colors
  uiBridge = new UiBridge();
  apiAgents = new ApiAgentStore(path.join(app.getPath('userData'), 'api-agents.json'), {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (text) => safeStorage.encryptString(text).toString('base64'),
    decrypt: (b64) => safeStorage.decryptString(Buffer.from(b64, 'base64')),
  });
  sessions = new SessionManager({
    apiAgents,
    userData: app.getPath('userData'),
    emit,
    uiBridge,
    getSettings: readSettings,
    getCommandPath: commandPathFor,
    kbServerSpec: (id) => kbHost.kbServerSpec(id),
    agentsServerSpec: (id) => (orchestrator ? orchestrator.agentsServerSpec(id) : null),
    thumbFor,
  });
  connections = new SessionConnections({ sessions, file: path.join(app.getPath('userData'), 'session-connections.json') });
  orchestrator = new Orchestrator({
    sessions,
    connections,
    uiBridge,
    getSettings: readSettings,
    createWorktree: (o) => gitWorktree.create(o),
    discardWorktree: (wt) => gitWorktree.discard(wt),
    availableAgents: async () => {
      const all = await getProviders();
      return Object.keys(all).filter((k) => all[k] && all[k].installed);
    },
    // API agents are delegate targets too: agent="api" (or "api:<id>") by agent name/id.
    apiAgents: () => apiAgents.list(),
    // The models each CLI offers to the account (asked to the CLI itself), for delegate / models.
    models: new ModelCatalog({ file: path.join(app.getPath('userData'), 'agent-models.json'), getCommandPath: commandPathFor }),
  });
  // Workers that were running when the app closed: marked interrupted, their coordinators told
  // once they are opened again (nothing is started now).
  orchestrator.reconcile();
  history = new HistoryService({ getCommandPath: commandPathFor, makeThumb: thumbFor });
  terminals = new TerminalManager({
    onData: (id, data) => sendToWindow('term:data', { id, data }),
    onExit: (id, exitCode, signal) => sendToWindow('term:exit', { id, exitCode, signal }),
  });
  uiBridge.on('request', (req) => sessions.uiRequest(req));
  uiBridge.on('cancel', (c) => sessions.uiCancel(c));
  uiBridge.start().catch((e) => console.error('ui bridge:', e.message));
  projects = new ProjectStore(path.join(app.getPath('userData'), 'projects.json'));
  projects.migrateFromSessions(sessions.list());
  mover = new ProjectMover({
    projects,
    sessions,
    terminals,
    // Folders this process keeps open: Windows refuses to move a folder that contains them.
    protectedPaths: () => [
      { path: app.getPath('userData'), label: 'A pasta de dados do app' },
      { path: app.getAppPath(), label: 'O próprio app' },
      { path: process.cwd(), label: 'A pasta em que o app foi iniciado' },
      ...(kbHost && kbHost.config().enabled ? [{ path: kbHost.config().dir, label: 'A base de conhecimento' }] : []),
    ],
    relocateConversations: (list) => relocateConversations(list, { codexPath: commandPathFor('codex') }),
    afterMove: (from, to, { sessions: changed }) => {
      history.invalidate();
      const s = readSettings();
      const re = (p) => remapPath(p, from, to) || p;
      s.recentFolders = [...new Set((s.recentFolders || []).map(re))];
      if (s.defaultCwd) s.defaultCwd = re(s.defaultCwd);
      writeSettings(s);
      // Sessions already indexed by the search get their new folder (only if the index is open).
      if (search && search.worker) for (const id of changed) search.refresh(id).catch(() => {});
    },
  });
  // Knowledge base: one vault (Documentos\Base de Conhecimento by default), shared by every session.
  kbHost = new KbHost({
    getSettings: readSettings,
    saveSettings: (patch) => writeSettings({ ...readSettings(), ...patch }),
    documentsDir: app.getPath('documents'),
    uiBridge,
    send: sendToWindow,
    sessionInfo: (id) => {
      const m = sessions.metas.get(id);
      if (!m) return null;
      const p = m.noProject ? null : projects.projectFor(m.worktree?.from || m.cwd);
      return { title: m.title, provider: m.provider, cwd: m.cwd, project: p ? { name: p.name } : null, ...(m.worktree ? { worktree: { branch: m.worktree.branch, path: m.worktree.path } } : {}) };
    },
  });
  kbHost.ensure().catch((e) => console.error('kb:', e.message));
  // Search over every conversation (app sessions and the CLIs' history), indexed in a worker.
  search = new SearchHost({ userData: app.getPath('userData'), getCodexPath: () => commandPathFor('codex'), send: sendToWindow });
  storage = new StorageService({ sessions, search, getSettings: readSettings });
  const retainLogs = () => void storage.retainLogs().catch(console.warn);
  retainLogs();
  storageTimer = setInterval(retainLogs, 60 * 60 * 1000);
  storageTimer.unref();
  tasks = new TaskRegistry({ send: sendToWindow });
  updates = new CliUpdates({
    tasks,
    getProviders: () => getProviders(),
    refreshProvider,
    readVersion,
    npmFor,
    spawnLogged,
    claudeSettingsFile: () => path.join(claudeConfigDir(), 'settings.json'),
    liveSessions: (cli) => sessions.liveFor(cli),
    send: sendToWindow,
    // Electron's net uses the system proxy settings.
    fetchJson: async (url) => {
      const r = await net.fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON: reported by the status / missing tags */ }
      return { status: r.status, ok: r.ok, json };
    },
  });
  skills = new SkillsManager({
    tasks,
    spawnLogged,
    getSettings: readSettings,
    saveSettings: (patch) => writeSettings({ ...readSettings(), ...patch }),
    getProviders: () => getProviders(),
    send: sendToWindow,
  });
  registerIpc();
  // Detect the CLIs, then look for updates (read only: nothing is installed without the user's click)
  // and bring the agents' global skills in line with the skills library folder (when there is one).
  getProviders().then(() => {
    updates.checkAll('startup');
    if (skills.libraryConfig().syncOnStartup) skills.syncLibrary('startup');
  }).catch(() => {});
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', async () => {
  quitting = quitting || process.platform !== 'darwin';
  await mobile.setEnabled(false);
  // Before the processes end: a worker killed by the shutdown is not a report to deliver (it is
  // marked interrupted at the next start).
  if (orchestrator && quitting) orchestrator.dispose();
  if (!quitting) connections?.cancelQueued();
  if (sessions) await sessions.disposeAll();
  if (quitting) app.quit();
});

let kbFlushed = false;
app.on('before-quit', (e) => {
  quitting = true;
  // Quitting with the window open (Cmd+Q): it closes first, the usual way, so unsaved edits are
  // asked about while everything still runs; `window-all-closed` then quits for good.
  if (win && !win.isDestroyed()) { e.preventDefault(); win.close(); return; }
  void mobile.setEnabled(false);
  clearInterval(storageTimer);
  // Pending knowledge-base commits are written before the app exits (at most a few seconds),
  // and the search worker closes its index.
  if (kbHost && !kbFlushed) {
    e.preventDefault();
    kbFlushed = true;
    Promise.race([Promise.allSettled([kbHost.dispose(), search?.dispose()]), new Promise((r) => setTimeout(r, 5000))]).finally(() => app.quit());
    return;
  }
  if (orchestrator) orchestrator.dispose();
  if (sessions) sessions.disposeAll(); if (uiBridge) uiBridge.stop().catch(() => {}); if (history) history.dispose(); if (terminals) terminals.killAll(); if (tasks) tasks.dispose();
});
