// Every user action and the event pipeline (port of the original app.js). Components call
// these; none of them talk to window.api directly for anything stateful.
import { toast } from 'sonner';
import { api } from './api';
import { bumpSessions, getApp, sessions, setApp } from './app-store';
import { addUserMessage, applyEvent, createSessionState, markUiAnswered, snapshotOf, tickRunningParts } from './session';
import type { ApiAgentDraft, Attachment, CliId, ExternalSession, Permission, ProviderId, SessionMeta, SessionState, UiItem, WsEvent } from './types';
// Pure JS modules shared with the node tests.
import { projectFor } from '@/lib/projects.js';
import { answersFromAction } from '@/a2ui/convert.js';

export const PROVIDER_SHORT: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', api: 'API' };

export const active = (): SessionState | null => { const id = getApp().activeId; return id ? sessions.get(id) || null : null; };
export const activeProject = () => { const st = getApp(); return st.projects.find((p) => p.id === st.activeProjectId) || null; };

// ------------------------------------------------------------------ confirm dialog
export function confirm(title: string, text: string, okLabel = 'Confirmar', danger = true): Promise<boolean> {
  getApp().confirm?.resolve(false); // a newer question replaces a pending one: that one is a "no"
  return new Promise((resolve) => {
    const done = (ok: boolean) => { if (getApp().confirm?.resolve === done) setApp({ confirm: null }); resolve(ok); };
    setApp({ confirm: { title, text, okLabel, danger, resolve: done } });
  });
}

// ------------------------------------------------------------------ init
let started = false;
export async function init() {
  if (started) return;
  started = true;
  const [settings, metas, projects] = await Promise.all([api.getSettings(), api.listSessions(), api.listProjects()]);
  setApp({
    settings, metas, projects,
    expanded: settings.expandedProjects || projects.map((p) => p.id),
    projectSort: settings.projectSort === 'name' ? 'name' : 'activity',
    ready: true,
  });
  api.onEvents(onEvents);
  detectProviders(false);
  void loadApiAgents();
  const lastSession = metas.find((m) => m.id === settings.lastSessionId);
  if (lastSession) await selectSession(lastSession.id);
  else if (settings.lastProjectId && projects.some((p) => p.id === settings.lastProjectId)) selectProject(settings.lastProjectId);
  else if (metas.length) await selectSession(metas[0].id);
  setInterval(tick, 500);
  setInterval(autosave, 20000);
  window.addEventListener('beforeunload', () => { for (const id of sessions.keys()) saveNow(id); });
}

export async function detectProviders(force: boolean) {
  try { setApp({ providers: await api.detectProviders(force) }); } catch (e: any) { toast.error(`Falha ao detectar CLIs: ${e.message}`); }
}

// ------------------------------------------------------------------ API agents
export async function loadApiAgents() {
  try {
    const r = await api.listApiAgents();
    setApp({ apiAgents: r.agents, apiKinds: r.kinds, keychain: r.keychain });
  } catch (e: any) { toast.error(`Falha ao carregar os agentes de API: ${e.message}`); }
}

export async function saveApiAgent(draft: ApiAgentDraft) {
  const saved = await api.saveApiAgent(draft);
  await loadApiAgents();
  // Sessions show the agent's name: keep the open ones in sync with a rename.
  for (const s of sessions.values()) {
    if (s.meta.agentId === saved.id && s.meta.agentName !== saved.name) { s.meta.agentName = saved.name; s.meta.agentKind = saved.kind; bumpSessions([s.meta.id]); }
  }
  refreshMetas();
  return saved;
}

export async function removeApiAgent(id: string) {
  const a = getApp().apiAgents.find((x) => x.id === id);
  const used = getApp().metas.filter((m) => m.agentId === id).length;
  const ok = await confirm(
    `Remover o agente "${a?.name || ''}"?`,
    `A chave de API salva para ele será apagada.${used ? ` ${used} sessão(ões) usam este agente: o histórico continua visível, mas elas não poderão mais enviar mensagens.` : ''}`,
    'Remover',
  );
  if (!ok) return false;
  await api.removeApiAgent(id);
  await loadApiAgents();
  return true;
}

export async function setProviderPath(id: CliId, path: string | null) {
  const paths = { ...(getApp().settings.paths || {}) };
  if (path) paths[id] = path; else delete paths[id];
  setApp({ settings: await api.setSettings({ paths }) });
  await detectProviders(true);
}

// ------------------------------------------------------------------ event pipeline
let pendingTicks = new Set<string>();
let tickTimer: any = null;
function flushTicks() {
  tickTimer = null;
  const ids = pendingTicks;
  pendingTicks = new Set();
  bumpSessions(ids);
}

function onEvents(batch: WsEvent[]) {
  let listDirty = false;
  for (const ev of batch) {
    const s = sessions.get(ev.sessionId);
    if (!s) continue;
    applyEvent(s, ev);
    pendingTicks.add(ev.sessionId);
    if (['turn.end', 'turn.start', 'permission', 'permission.resolved', 'status'].includes(ev.kind)) listDirty = true;
    if (ev.kind === 'turn.end') { scheduleSave(ev.sessionId); refreshMetas(); notifyDone(s, ev); }
    if (ev.kind === 'permission' && !document.hasFocus()) notify(`${s.meta.provider === 'api' ? s.meta.agentName || 'API' : PROVIDER_SHORT[s.meta.provider]}: aprovação necessária`, ev.title || ev.toolName);
    if (ev.kind === 'info' && ev.nativeId) s.meta.nativeId = ev.nativeId;
    if (ev.kind === 'tool.end') onToolFinished(s, ev);
  }
  // Coalesce renders: at most one store update per animation frame.
  if (!tickTimer) tickTimer = requestAnimationFrame(flushTicks);
  setTimeout(() => { if (tickTimer) { cancelAnimationFrame(tickTimer); flushTicks(); } }, 120);
  if (listDirty) setApp((st) => ({ listTick: st.listTick + 1 }));
}

function onToolFinished(s: SessionState, ev: WsEvent) {
  const t = s.tools.get(ev.toolId);
  if (!t || !t.input) return;
  const paths: string[] = [];
  if (t.input.file_path) paths.push(t.input.file_path);
  if (Array.isArray(t.input.changes)) for (const c of t.input.changes) if (c.path) paths.push(c.path);
  if (t.category === 'edit' || t.category === 'bash') {
    const now = Date.now();
    setApp((st) => ({
      externalChanges: [...st.externalChanges.filter((c) => now - c.at < 10000), ...paths.map((path) => ({ path, at: now }))],
      fileTreeTick: s.meta.id === st.activeId ? st.fileTreeTick + 1 : st.fileTreeTick,
    }));
  }
}

function notify(title: string, body?: string) {
  try { new Notification(title, { body: String(body || '').slice(0, 200) }); } catch { /* ignore */ }
}
function notifyDone(s: SessionState, ev: WsEvent) {
  if (document.hasFocus() && s.meta.id === getApp().activeId) return;
  notify(`${s.meta.provider === 'api' ? s.meta.agentName || 'API' : PROVIDER_SHORT[s.meta.provider]}: turno concluído`, ev.isError ? `Erro: ${ev.error || ''}` : s.meta.title);
}

function tick() {
  const s = active();
  let running = false;
  for (const st of sessions.values()) if (st.turn || st.permissions.length || st.bgTasks.some((t) => t.status === 'running')) { running = true; break; }
  if (s && (s.turn || (s.status.state !== 'ready' && s.status.state !== 'idle' && s.status.state !== 'stopped'))) {
    if (tickRunningParts(s)) bumpSessions([s.meta.id]);
    running = true;
  }
  if (running) setApp((st) => ({ clock: st.clock + 1 }));
}

// ------------------------------------------------------------------ persistence
const saveTimers = new Map<string, any>();
const savedVersion = new Map<string, number>();
export function scheduleSave(id: string) {
  clearTimeout(saveTimers.get(id));
  saveTimers.set(id, setTimeout(() => saveNow(id), 1500));
}
export function saveNow(id: string) {
  const s = sessions.get(id);
  if (!s || savedVersion.get(id) === s.version) return;
  savedVersion.set(id, s.version);
  api.saveSnapshot(id, JSON.parse(JSON.stringify(snapshotOf(s)))).catch(() => {});
}
function autosave() { for (const id of sessions.keys()) saveNow(id); }

function persistSelection() {
  const st = getApp();
  api.setSettings({ lastSessionId: st.activeId || null, lastProjectId: st.activeProjectId || null, expandedProjects: st.expanded }).catch(() => {});
}

// ------------------------------------------------------------------ sessions
export async function refreshMetas() {
  const metas = await api.listSessions();
  for (const m of metas) {
    const s = sessions.get(m.id);
    if (s) { s.meta.title = m.title; s.meta.nativeId = m.nativeId; s.meta.updatedAt = m.updatedAt; s.meta.turns = m.turns; s.meta.costUsd = m.costUsd; }
  }
  setApp((st) => ({ metas, listTick: st.listTick + 1 }));
}

export async function selectSession(id: string) {
  const st = getApp();
  if (st.activeId && st.activeId !== id) saveNow(st.activeId);
  if (!sessions.has(id)) {
    const { meta, snapshot } = await api.loadSession(id);
    if (!meta) { toast.error('Sessão não encontrada'); return; }
    sessions.set(id, createSessionState(meta, snapshot));
  }
  const s = sessions.get(id)!;
  const proj = projectFor(s.meta.cwd, getApp().projects);
  setApp((cur) => ({
    activeId: id,
    activeProjectId: proj ? proj.id : null,
    expanded: proj && !cur.expanded.includes(proj.id) ? [...cur.expanded, proj.id] : cur.expanded,
    activeTab: 'chat',
    mcpOpen: false,
  }));
  bumpSessions([id]);
  persistSelection();
  if (s.status.state === 'idle' || s.status.state === 'stopped') {
    api.startSession(id).catch((e) => toast.error(`Não foi possível iniciar: ${e.message}`, { duration: 7000 }));
  }
}

export function openNewSession(preset: { provider?: ProviderId; cwd?: string; agentId?: string } = {}) {
  const proj = activeProject() || (active() && projectFor(active()!.meta.cwd, getApp().projects));
  setApp({ newSession: { ...preset, cwd: preset.cwd || proj?.path || getApp().settings.defaultCwd || undefined } });
}

export async function createSession(opts: Parameters<typeof api.createSession>[0]) {
  const meta = await api.createSession(opts);
  const [settings, metas] = await Promise.all([api.getSettings(), api.listSessions()]);
  setApp({ settings, metas, newSession: null });
  await refreshProjects();
  await selectSession(meta.id);
  return meta;
}

export async function send(text: string, attachments: Attachment[] = []) {
  const s = active();
  if (!s || (!text.trim() && !attachments.length)) return;
  addUserMessage(s, text, attachments);
  bumpSessions([s.meta.id]);
  try {
    // Thumbnails stay in the transcript; the main process only needs the paths.
    const files = attachments.map(({ thumb: _thumb, ...a }) => a);
    const meta = await (files.length ? api.send(s.meta.id, text, files) : api.send(s.meta.id, text));
    if (meta?.title && meta.title !== s.meta.title) { s.meta.title = meta.title; refreshMetas(); }
  } catch (e: any) {
    applyEvent(s, { sessionId: s.meta.id, kind: 'notice', level: 'error', text: `Falha ao enviar: ${e.message}`, ts: Date.now() });
    bumpSessions([s.meta.id]);
  }
}

export async function interrupt() {
  const s = active();
  if (s) await api.interrupt(s.meta.id).catch((e) => toast.error(e.message));
}

export async function updateSession(patch: Partial<SessionMeta>) {
  const s = active();
  if (!s) return;
  if (patch.permissionMode === 'bypass' && !(await confirm('Desativar todas as confirmações?', 'No modo "Sem restrições" o agente roda comandos e edita arquivos sem pedir sua aprovação. Use apenas em pastas descartáveis.', 'Ativar mesmo assim'))) return;
  Object.assign(s.meta, patch);
  bumpSessions([s.meta.id]);
  try { await api.updateSession(s.meta.id, patch); } catch (e: any) { toast.error(e.message); }
  refreshMetas();
}

export async function respondPermission(p: Permission, response: any) {
  const s = active();
  if (!s) return;
  s.permissions = s.permissions.filter((x) => x.requestId !== p.requestId);
  s.version++;
  bumpSessions([s.meta.id]);
  await api.respondPermission(s.meta.id, p.requestId, response).catch((e) => toast.error(e.message));
}

// The user answered (or dismissed) an A2UI surface the agent showed with workspace_ui.
export async function onUiAction(item: UiItem, action: any | null) {
  const s = active();
  if (!s) return;
  if (item.status !== 'pending') {
    if (item.status === 'shown') toast('O agente exibiu esta interface sem aguardar resposta; a ação não é enviada.');
    return;
  }
  let result: any;
  let summary: string | undefined;
  if (!action) result = { status: 'dismissed' };
  else if (item.questions) {
    const answers = answersFromAction(action, item.questions);
    if (!answers) result = { status: 'dismissed' };
    else {
      result = { status: 'submitted', answers };
      summary = Object.entries(answers).map(([k, v]) => `${k}: ${([] as any[]).concat(v).join(', ')}`).join(' · ');
    }
  } else {
    result = { status: 'submitted', action: { name: action.name, surfaceId: action.surfaceId, sourceComponentId: action.sourceComponentId, context: action.context || {} }, dataModel: action.dataModel || null };
    summary = `${action.name}${action.context && Object.keys(action.context).length ? ' ' + JSON.stringify(action.context) : ''}`;
  }
  markUiAnswered(s, item.requestId, result.status, summary);
  bumpSessions([s.meta.id]);
  try {
    const ok = await api.resolveUi(item.requestId, result);
    if (!ok) toast.error('O agente não está mais aguardando esta resposta.');
  } catch (e: any) { toast.error(e.message); }
}

// The surface the agent sent is invalid: tell it so it can fix and retry.
export async function onUiError(item: UiItem, errors: any[]) {
  const s = active();
  if (!s || item.status !== 'pending') return;
  markUiAnswered(s, item.requestId, 'error', `${errors.length} erro(s) de validação enviados ao agente`);
  bumpSessions([s.meta.id]);
  await api.resolveUi(item.requestId, { status: 'error', errors: errors.slice(0, 20) }).catch(() => {});
}

export async function refreshSession(id?: string) {
  const sid = id || getApp().activeId;
  if (sid) await api.refreshSession(sid).catch((e) => toast.error(e.message));
}

export async function refreshMcp() {
  const s = active();
  if (!s || s.meta.provider === 'gemini' || s.meta.provider === 'api') return;
  try { await api.sessionAction(s.meta.id, 'mcpRefresh'); } catch (e: any) { toast.error(`MCP: ${e.message}`); }
}

/** Opens/closes the MCP panel under the session header; opening asks the CLI for fresh status. */
export function toggleMcp(open?: boolean) {
  const next = open ?? !getApp().mcpOpen;
  setApp({ mcpOpen: next });
  if (next) void refreshMcp();
}

export async function toggleRemote(id?: string) {
  const s = id ? sessions.get(id) : active();
  if (!s) return;
  try { await api.sessionAction(s.meta.id, 'remoteControl', !s.remote?.enabled); } catch (e: any) { toast.error(e.message, { duration: 7000 }); }
}

export async function sessionAction(name: string, arg?: any) {
  const s = active();
  if (!s) return;
  try { await api.sessionAction(s.meta.id, name, arg); } catch (e: any) { toast.error(e.message, { duration: 7000 }); }
}

// ------------------------------------------------------------------ background tasks
export async function stopBgTask(taskId: string, sessionId?: string) {
  const s = sessionId ? sessions.get(sessionId) : active();
  if (!s) return;
  try { await api.sessionAction(s.meta.id, 'stopTask', taskId); } catch (e: any) { toast.error(`Não foi possível parar a tarefa: ${e.message}`, { duration: 7000 }); }
}

export interface BgOutput { taskId: string; outputFile?: string; size: number; content: string; truncated?: boolean; missing?: boolean }
export function readBgOutput(taskId: string, sessionId: string): Promise<BgOutput> {
  return api.sessionAction(sessionId, 'taskOutput', taskId);
}

export function showBgTasks() {
  if (!getApp().panels.inspector) togglePanel('inspector');
  requestAnimationFrame(() => document.querySelector('[data-section="bg"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

export async function stopSession(id?: string) {
  const sid = id || getApp().activeId;
  if (sid) await api.stopSession(sid).catch((e) => toast.error(e.message));
}

export async function removeSession(meta: SessionMeta) {
  if (!(await confirm('Excluir sessão?', `"${meta.title}" será removida desta lista (a conversa continua salva no histórico do próprio CLI).`, 'Excluir'))) return;
  await api.removeSession(meta.id);
  sessions.delete(meta.id);
  const metas = await api.listSessions();
  const wasActive = getApp().activeId === meta.id;
  setApp((st) => ({ metas, activeId: wasActive ? null : st.activeId, listTick: st.listTick + 1 }));
  if (wasActive) { persistSelection(); if (!activeProject() && metas[0]) await selectSession(metas[0].id); }
}

export const openLog = (id: string) => api.openLog(id);

// ------------------------------------------------------------------ projects
export async function refreshProjects() {
  const projects = await api.listProjects();
  setApp((st) => ({ projects, activeProjectId: projects.some((p) => p.id === st.activeProjectId) ? st.activeProjectId : null }));
}

export function selectProject(id: string) {
  loadExternal(id);
  const st = getApp();
  if (st.activeId) saveNow(st.activeId);
  setApp((cur) => ({ activeProjectId: id, activeId: null, mcpOpen: false, activeTab: 'chat', expanded: cur.expanded.includes(id) ? cur.expanded : [...cur.expanded, id] }));
  persistSelection();
}

export function toggleProject(id: string) {
  setApp((st) => ({ expanded: st.expanded.includes(id) ? st.expanded.filter((x) => x !== id) : [...st.expanded, id] }));
  api.setSettings({ expandedProjects: getApp().expanded }).catch(() => {});
}

export function setProjectSort(mode: 'activity' | 'name') {
  setApp({ projectSort: mode });
  api.setSettings({ projectSort: mode }).catch(() => {});
}

export async function addProjectFromFolder() {
  const folder = await api.pickFolder(activeProject()?.path || getApp().settings.defaultCwd || undefined);
  if (!folder) return;
  try {
    const p = await api.addProject(folder);
    await refreshProjects();
    selectProject(p.id);
    toast.success(`Projeto "${p.name}" aberto.`);
  } catch (e: any) { toast.error(e.message); }
}

export async function createProjectFromFolder(folder: string) {
  try {
    const p = await api.addProject(folder);
    await refreshProjects();
    setApp((st) => ({ expanded: st.expanded.includes(p.id) ? st.expanded : [...st.expanded, p.id], listTick: st.listTick + 1 }));
    toast.success(`Projeto "${p.name}" criado.`);
  } catch (e: any) { toast.error(e.message); }
}

export async function renameProject(id: string, name: string) {
  try { await api.updateProject(id, { name }); await refreshProjects(); } catch (e: any) { toast.error(e.message); }
}

export async function pinProject(id: string, pinned: boolean) {
  await api.updateProject(id, { pinned });
  await refreshProjects();
}

export async function removeProject(id: string) {
  const p = getApp().projects.find((x) => x.id === id);
  if (!p) return;
  if (!(await confirm('Remover projeto?', `"${p.name}" sai da lista de projetos. As sessões e os arquivos da pasta não são apagados; as sessões passam para "Sem projeto".`, 'Remover'))) return;
  await api.removeProject(id);
  setApp((st) => ({ expanded: st.expanded.filter((x) => x !== id) }));
  await refreshProjects();
  if (getApp().activeProjectId === id) setApp({ activeProjectId: null });
  persistSelection();
}

// Sessions found in the CLIs' own history for a project folder (created outside the app).
export async function loadExternal(projectId: string, force = false) {
  const prev = getApp().external[projectId];
  if (prev?.loading) return; // a scan is already running; its result will show up
  if (!force && prev && Date.now() - (prev.scannedAt || 0) < 30000) return;
  setApp((st) => ({ external: { ...st.external, [projectId]: { ...(prev || { sessions: [] }), loading: true } } }));
  try {
    const r = await api.listHistory(projectId, force);
    setApp((st) => ({ external: { ...st.external, [projectId]: { ...r, loading: false } } }));
  } catch (e: any) {
    setApp((st) => ({ external: { ...st.external, [projectId]: { sessions: prev?.sessions || [], errors: { app: e.message }, loading: false, scannedAt: Date.now() } } }));
  }
}

export async function openExternal(s: ExternalSession) {
  if (s.importedId) return selectSession(s.importedId);
  let fork = false;
  if (s.inUse) {
    const ok = await confirm('Sessão em uso em outro lugar',
      `"${s.title || s.nativeId}" parece aberta agora no ${s.provider === 'claude' ? 'Claude Code' : 'Codex'}. Para não conflitar, o app vai continuar numa cópia (fork): o histórico é o mesmo e a sessão original fica intacta.`,
      'Abrir cópia', false);
    if (!ok) return;
    fork = true;
  }
  const t = toast.loading(`Importando histórico do ${s.provider === 'claude' ? 'Claude Code' : 'Codex'}…`);
  try {
    const meta = await api.importHistory({ ...s, fork });
    const metas = await api.listSessions();
    const pid = getApp().activeProjectId;
    setApp((st) => {
      const ext = pid ? st.external[pid] : null;
      return {
        metas,
        external: ext && !fork && pid ? { ...st.external, [pid]: { ...ext, sessions: ext.sessions.map((x) => (x.provider === s.provider && x.nativeId === s.nativeId ? { ...x, importedId: meta.id } : x)) } } : st.external,
      };
    });
    toast.dismiss(t);
    await selectSession(meta.id);
  } catch (e: any) {
    toast.dismiss(t);
    toast.error(`Não foi possível importar: ${e.message}`, { duration: 8000 });
  }
}

// ------------------------------------------------------------------ files / tabs / layout
export function openFile(path: string) {
  if (!path) return;
  setApp((st) => ({ tabs: st.tabs.includes(path) ? st.tabs : [...st.tabs, path], activeTab: path }));
}

export function switchTab(tab: string) { setApp({ activeTab: tab }); }

export async function closeTab(path: string) {
  if (path === 'kb') {
    setApp((st) => ({ kbOpen: false, activeTab: st.activeTab === 'kb' ? st.tabs[st.tabs.length - 1] || 'chat' : st.activeTab }));
    return;
  }
  if (getApp().dirtyFiles.includes(path) && !(await confirm('Descartar alterações?', `${path.split(/[\\/]/).pop()} tem alterações não salvas.`, 'Descartar'))) return;
  setApp((st) => {
    const tabs = st.tabs.filter((t) => t !== path);
    return { tabs, dirtyFiles: st.dirtyFiles.filter((d) => d !== path), activeTab: st.activeTab === path ? tabs[tabs.length - 1] || (st.kbOpen ? 'kb' : 'chat') : st.activeTab };
  });
}

export function setDirty(path: string, dirty: boolean) {
  setApp((st) => ({ dirtyFiles: dirty ? (st.dirtyFiles.includes(path) ? st.dirtyFiles : [...st.dirtyFiles, path]) : st.dirtyFiles.filter((d) => d !== path) }));
}

export function toggleDrawer(tab?: 'raw' | 'logs' | 'terminal') {
  setApp((st) => ({ drawer: tab && tab !== st.drawer.tab ? { open: true, tab } : { open: !st.drawer.open, tab: tab || st.drawer.tab } }));
}

export function togglePanel(name: 'sidebar' | 'inspector') {
  setApp((st) => ({ panels: { ...st.panels, [name]: !st.panels[name] } }));
}

export function setCommandOpen(open: boolean) { setApp({ commandOpen: open }); }

/** Folder the file tree / terminal should use: the active session's cwd, else the active project. */
export function currentFolder(): string | null {
  return active()?.meta.cwd || activeProject()?.path || null;
}
