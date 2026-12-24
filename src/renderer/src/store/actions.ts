// Every user action and the event pipeline (port of the original app.js). Components call
// these; none of them talk to window.api directly for anything stateful.
import { toast } from 'sonner';
import { api } from './api';
import { bumpSessions, getApp, sessions, setApp, useApp, type DrawerTab, type SettingsSection } from './app-store';
import { addUserMessage, applyEvent, createSessionState, isSubagentActive, itemSig, markUiAnswered, removeUserMessage, setUserDelivery, snapshotOf, tickRunningParts } from './session';
import * as Q from './queue';
import { MAX_AUTO_RESUMES, resumeMessage, resumeDueAt, shouldResume } from './limit-resume';
import type { ApiAgentDraft, Attachment, CliId, ExternalSession, Permission, NewSessionPreset, ProjectMoveResult, ProviderId, QueuedMessage, SessionMeta, SessionProfile, SessionState, ToolModeId, UiItem, Unseen, UserItem, WsEvent, InspectorTab } from './types';
import type { PlanningNoteChange, PlanningTarget } from './types';
import type { Item, Part, SnapshotPatch, ToolPart } from './types';
// Pure JS modules shared with the node tests.
import { delegatedChildCounts, folderKey, inFolder, initialSessionTreeLists, initialTreeLists, resolveProjectOpen, resolveSessionOpen, remapPath, subagentCountsByProject, projectOf } from '@/lib/projects.js';
import { answersFromAction } from '@/features/chat/openui-requests.js';
import type { SurfaceAction } from '@/features/chat/OpenUiForm';
import { isTranscriptMode, type TranscriptMode } from '@/lib/activity';
import { drafts } from '@/lib/drafts';
import { continuationDraft } from '@/lib/continuation';
import { readProfiles } from '@/lib/profiles';
import { themePreference, type ThemePreference } from '@/theme/preference';
import { messageStyle, type MessageStyle } from '@/lib/message-style';
import { toOverrides, type Bindings } from '@/lib/keybindings';

export const PROVIDER_SHORT: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', api: 'API', manual: 'Manual' };

export const active = (): SessionState | null => { const id = getApp().activeId; return id ? sessions.get(id) || null : null; };
export const activeProject = () => { const st = getApp(); return st.projects.find((p) => p.id === st.activeProjectId) || null; };

// ------------------------------------------------------------------ confirm dialog
export function confirm(title: string, text: string, okLabel = 'Confirmar', danger = true, cancelLabel?: string): Promise<boolean> {
  getApp().confirm?.resolve(false); // a newer question replaces a pending one: that one is a "no"
  return new Promise((resolve) => {
    const done = (ok: boolean) => { if (getApp().confirm?.resolve === done) setApp({ confirm: null }); resolve(ok); };
    setApp({ confirm: { title, text, okLabel, cancelLabel, danger, resolve: done } });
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
    ...initialTreeLists(settings, projects),
    ...initialSessionTreeLists(settings),
    projectSort: settings.projectSort === 'name' ? 'name' : 'activity',
    ready: true,
  });
  api.onEvents(onEvents);
  void loadLimitWaits(metas);
  detectProviders(false);
  void loadApiAgents();
  const lastSession = metas.find((m) => m.id === settings.lastSessionId);
  if (lastSession) await selectSession(lastSession.id);
  else if (settings.lastProjectId && projects.some((p) => p.id === settings.lastProjectId)) selectProject(settings.lastProjectId);
  else if (metas.length) await selectSession(metas[0].id);
  setInterval(tick, 500);
  setInterval(autosave, 20000);
  setInterval(checkLimitResumes, 15000);
  window.addEventListener('beforeunload', autosave);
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

// Events of sessions this window has not loaded (a worker the orchestrator started in the main
// process): kept in order while the session loads, then applied, so its transcript is complete.
const adopting = new Map<string, WsEvent[]>();
function adopt(ev: WsEvent) {
  const waiting = adopting.get(ev.sessionId);
  if (waiting) { waiting.push(ev); return; }
  adopting.set(ev.sessionId, [ev]);
  void ensureLoaded(ev.sessionId).catch(() => null).then((s) => {
    const events = adopting.get(ev.sessionId) || [];
    adopting.delete(ev.sessionId);
    // Gone (deleted meanwhile): its events go with it.
    if (s) { onEvents(events); refreshMetasSoon(); }
  });
}

let metasTimer: any = null;
/** Re-reads the session list once a burst of changes is over (delegations, adopted sessions). */
function refreshMetasSoon() {
  if (metasTimer) return;
  metasTimer = setTimeout(() => { metasTimer = null; void refreshMetas().catch(() => {}); }, 150);
}

export function onEvents(batch: WsEvent[]) {
  let listDirty = false;
  for (const ev of batch) {
    if (ev.kind === 'connection.update') { refreshMetasSoon(); continue; }
    const s = sessions.get(ev.sessionId);
    if (!s) { adopt(ev); continue; }
    applyEvent(s, ev);
    pendingTicks.add(ev.sessionId);
    // the sidebar re-sorts on news (isNews, in applyEvent) and refreshes its marks and dots;
    // subagent counts are marks too (header counter of a collapsed project), never a reorder
    if (['turn.end', 'turn.start', 'permission', 'permission.resolved', 'status', 'ui.request', 'ui.cancel', 'user.external'].includes(ev.kind)) listDirty = true;
    if (ev.kind === 'turn.start') setUnseen(ev.sessionId, null);
    if (ev.kind === 'status' && ev.state === 'error') markUnseen(s, { kind: 'error', ts: ev.ts, detail: ev.detail });
    if (ev.kind === 'turn.end') {
      scheduleSave(ev.sessionId); refreshMetas();
      setApp((st) => ({ gitTick: st.gitTick + 1 }));
      // The next queued message goes out instead of the "turn done" notification.
      if (ev.limitReached) noteLimitReached(s);
      if (s.queue.length && !s.queuePaused) drainSoon(s);
      else { notifyDone(s, ev); markUnseen(s, ev.isError ? { kind: 'error', ts: ev.ts, detail: ev.error || '' } : { kind: 'done', ts: ev.ts }); }
    }
    if (ev.kind === 'permission') callUser(s, 'aprovação necessária', ev.title || ev.toolName);
    if (ev.kind === 'ui.request' && ev.tool === 'ask_user') callUser(s, 'esperando sua resposta', ev.title || 'Pergunta do agente');
    if (ev.kind === 'info' && ev.nativeId) s.meta.nativeId = ev.nativeId;
    if (ev.kind === 'user.delivered' || ev.kind === 'user.dropped' || ev.kind === 'exit' || (ev.kind === 'status' && ev.state === 'stopped')) scheduleSave(ev.sessionId);
    if (ev.kind === 'connection.message') scheduleSave(ev.sessionId);
    if (ev.kind === 'subagent.update' && !s.turn) scheduleSave(ev.sessionId);
    if (ev.kind === 'delegation.update') { refreshMetasSoon(); listDirty = true; }
    if (ev.kind === 'subagent.update') listDirty = true;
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

// Unread news ("Atividade", project tree): what happened in sessions other than the one on screen.
function setUnseen(id: string, value: Unseen | null) {
  setApp((st) => {
    if (!value && !st.unseen[id]) return {};
    const unseen = { ...st.unseen };
    if (value) unseen[id] = value; else delete unseen[id];
    return { unseen };
  });
}
function markUnseen(s: SessionState, value: Unseen) {
  if (s.meta.id !== getApp().activeId) setUnseen(s.meta.id, value);
}
// Opening a session (from anywhere: sidebar, search, notification) means it was seen.
useApp.subscribe((st, prev) => { if (st.activeId && st.activeId !== prev.activeId) setUnseen(st.activeId, null); });

const agentOf = (s: SessionState) => (s.meta.provider === 'api' ? s.meta.agentName || 'API' : PROVIDER_SHORT[s.meta.provider]);

/** A system notification; clicking it brings the window up on that session. */
function notify(s: SessionState, what: string, body?: string) {
  const id = s.meta.id;
  try {
    const n = new Notification(`${agentOf(s)}: ${what}`, { body: String(body || '').slice(0, 200) });
    n.onclick = () => { void api.focusWindow().catch(() => {}); void selectSession(id); };
  } catch { /* ignore */ }
}
/** The agent is waiting for the user, who is elsewhere: notify and flash the taskbar. */
function callUser(s: SessionState, what: string, body?: string) {
  if (document.hasFocus()) return;
  notify(s, what, body);
  void api.requestAttention().catch(() => {});
}
function notifyDone(s: SessionState, ev: WsEvent) {
  // A worker's report goes to its coordinator, not to the user (approvals still notify).
  if (s.meta.delegation) return;
  if (document.hasFocus() && s.meta.id === getApp().activeId) return;
  notify(s, 'turno concluído', ev.isError ? `Erro: ${ev.error || ''}` : s.meta.title);
}

function tick() {
  const s = active();
  let running = false;
  for (const st of sessions.values()) {
    if (st.turn || st.permissions.length || st.bgTasks.some((t) => t.status === 'running') || st.subagents.some((agent) => isSubagentActive(agent.status))) {
      running = true;
      break;
    }
  }
  if (!running && getApp().tasks.some((t) => t.status === 'running')) running = true; // app tasks (drawer "Tarefas")
  if (s && (s.turn || (s.status.state !== 'ready' && s.status.state !== 'idle' && s.status.state !== 'stopped'))) {
    if (tickRunningParts(s)) bumpSessions([s.meta.id]);
    running = true;
  }
  if (running) setApp((st) => ({ clock: st.clock + 1 }));
}

// ------------------------------------------------------------------ persistence
const saveTimers = new Map<string, any>();
const saved = new Map<string, { version: number; items: { item: Item; sig: number }[] }>();
const saving = new Map<string, Promise<void>>();
function visitTools(parts: Part[], fn: (part: ToolPart) => boolean): boolean {
  let changed = false;
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    const updated = fn(part);
    const childUpdated = part.children ? visitTools(part.children, fn) : false;
    if (updated || childUpdated) {
      part.v = (part.v || 0) + 1;
      changed = true;
    }
  }
  return changed;
}
export function scheduleSave(id: string) {
  clearTimeout(saveTimers.get(id));
  saveTimers.set(id, setTimeout(() => {
    saveTimers.delete(id);
    void saveNow(id).catch(console.warn);
  }, 1500));
}
export function saveNow(id: string): Promise<void> {
  const s = sessions.get(id);
  if (!s) return Promise.resolve();
  const inFlight = saving.get(id);
  if (inFlight) return inFlight.then(() => saveNow(id));
  const previous = saved.get(id);
  if (previous?.version === s.version) return Promise.resolve();
  const { items, ...fields } = snapshotOf(s);
  const changed: SnapshotPatch['changed'] = [];
  const marks = items.map((item, i) => {
    const sig = itemSig(item);
    if (previous?.items[i]?.item !== item || previous.items[i].sig !== sig) changed.push([i, item]);
    return { item, sig };
  });
  const version = s.version;
  const task = api.saveSnapshot(id, { fields, length: items.length, changed }).then((compacted) => {
    if (sessions.get(id) !== s) return;
    if (compacted.length) {
      const updates = new Map(compacted.map((result) => [`${result.itemId}/${result.toolId}`, result]));
      for (const mark of marks) {
        if (mark.item.type !== 'assistant') continue;
        const before = itemSig(mark.item);
        visitTools(mark.item.parts, (part) => {
          const update = updates.get(`${mark.item.id}/${part.toolId}`);
          if (!update || part.v !== update.version) return false;
          const { detailId, output, outputLength, images } = update;
          Object.assign(part, { detailId, output, outputLength, ...(images ? { images } : {}) });
          delete part.structured;
          delete part.liveOutput;
          return true;
        });
        if (mark.sig === before) mark.sig = itemSig(mark.item);
      }
      bumpSessions([id]);
    }
    saved.set(id, { version, items: marks });
  }).finally(() => { saving.delete(id); });
  saving.set(id, task);
  return task;
}
/** Writes every open session's transcript now (the search reads them from disk). */
export const flushSnapshots = () => Promise.all([...sessions.keys()].map(saveNow));
function autosave() { for (const id of sessions.keys()) void saveNow(id).catch(console.warn); }

/** A cached transcript may stay open while its stored tool details are removed. */
export function forgetToolDetails(details: Record<string, string[]>) {
  for (const [id, refs] of Object.entries(details)) {
    const s = sessions.get(id);
    if (!s) continue;
    const removed = new Set(refs);
    for (const item of s.items) if (item.type === 'assistant') visitTools(item.parts, (part) => {
      if (!part.detailId || !removed.has(part.detailId)) return false;
      delete part.detailId;
      part.detailsRemoved = true;
      return true;
    });
  }
  bumpSessions(Object.keys(details));
}

function persistSelection() {
  const st = getApp();
  api.setSettings({ lastSessionId: st.activeId || null, lastProjectId: st.activeProjectId || null, expandedProjects: st.expanded, collapsedProjects: st.collapsed, expandedSessions: st.expandedSessions, collapsedSessions: st.collapsedSessions }).catch(() => {});
}

// ------------------------------------------------------------------ sessions
export async function refreshMetas() {
  const metas = await api.listSessions();
  for (const m of metas) {
    const s = sessions.get(m.id);
    if (!s) continue;
    const { title, nativeId, updatedAt, turns, costUsd, cwd, planningNotes, delegation, delegationTargets, worktree, resolvedModel } = m;
    Object.assign(s.meta, { title, nativeId, updatedAt, turns, costUsd, cwd, planningNotes, delegation, delegationTargets, worktree, resolvedModel });
  }
  setApp((st) => ({ metas, listTick: st.listTick + 1 }));
}

const loading = new Map<string, Promise<SessionState | null>>();
/** The session's state, loading its transcript first if this window does not have it (null: no such session). */
export function ensureLoaded(id: string): Promise<SessionState | null> {
  const have = sessions.get(id);
  if (have) return Promise.resolve(have);
  let pending = loading.get(id);
  if (!pending) {
    pending = api.loadSession(id).then(({ meta, snapshot }) => {
      if (!meta) return null;
      if (!sessions.has(id)) {
        const items = (snapshot?.items || []) as Item[];
        const marks = items.map((item) => ({ item, sig: itemSig(item) }));
        sessions.set(id, createSessionState(meta, snapshot));
        saved.set(id, { version: -1, items: marks });
      }
      return sessions.get(id)!;
    }).finally(() => { loading.delete(id); });
    loading.set(id, pending);
  }
  return pending;
}

// What the user asked to see last: a session that takes long to load does not take the screen from it.
let selection = 0;

export async function selectSession(id: string) {
  const mine = ++selection;
  const st = getApp();
  if (st.activeId && st.activeId !== id) void saveNow(st.activeId).catch(console.warn);
  let s: SessionState | null;
  try { s = await ensureLoaded(id); } catch (e: any) { toast.error(`Não foi possível abrir a sessão: ${e.message}`, { duration: 8000 }); return; }
  if (mine !== selection) return;
  if (!s) { toast.error('Sessão não encontrada'); return; }
  const proj = projectOf(s.meta, getApp().projects);
  setApp((cur) => ({
    activeId: id,
    activeProjectId: proj ? proj.id : null,
    // Opening a session does not force its project open: a collapsed project stays collapsed
    // (its header shows the work); expanding is the chevron/badge/menu, or the project page.
    activeTab: 'chat',
    mcpOpen: false,
  }));
  bumpSessions([id]);
  persistSelection();
  if (s.status.state === 'idle' || s.status.state === 'stopped') {
    api.startSession(id).catch((e) => toast.error(`Não foi possível iniciar: ${e.message}`, { duration: 7000 }));
  }
}

export function openNewSession(preset: NewSessionPreset = {}) {
  const proj = activeProject() || (active() && projectOf(active()!.meta, getApp().projects));
  const profile = preset.profileId ? readProfiles(getApp().settings.sessionProfiles).find((p) => p.id === preset.profileId) : null;
  setApp({
    newSession: {
      ...preset,
      ...(profile ? { provider: profile.provider, agentId: profile.agentId } : {}),
      // '' is a choice of its own (no folder), e.g. when coming back from the profiles dialog.
      cwd: preset.cwd ?? proj?.path ?? getApp().settings.defaultCwd ?? undefined,
    },
  });
}

export function continueInAnotherAgent(id: string) {
  const s = sessions.get(id);
  if (!s) return;
  const draft = continuationDraft(s.items);
  const { provider, agentId, title, nativeId, cwd, noProject } = s.meta;
  const target = provider === 'claude' ? 'codex' : provider === 'codex' ? 'claude' : undefined;
  if (!draft && !(target && nativeId)) { toast.message('A conversa ainda não tem histórico para levar.'); return; }
  const targetReady = target && nativeId && getApp().providers?.[target]?.installed;
  openNewSession({ cwd, noProject, provider: targetReady ? target : undefined, continuation: { source: { id, provider, agentId, title, nativeId, cwd }, draft } });
}

export async function transferHistory(...args: Parameters<typeof api.transferHistory>) {
  const meta = await api.transferHistory(...args);
  setApp({ newSession: null });
  await selectSession(meta.id);
  await refreshMetas();
}

/** "Perfis de sessão": the list, or straight into one profile (`edit`: its id, or null for a new one). */
export function openProfiles({ edit, back }: { edit?: string | null; back?: NewSessionPreset } = {}) {
  setApp({ newSession: null, profilesDialog: edit === undefined ? { mode: 'list', back } : { mode: 'edit', id: edit || undefined, back } });
}

export function closeProfiles() {
  const back = getApp().profilesDialog?.back;
  setApp({ profilesDialog: null, ...(back ? { newSession: back } : {}) });
}

export function saveSessionProfiles(sessionProfiles: SessionProfile[]) {
  setApp((st) => ({ settings: { ...st.settings, sessionProfiles } }));
  api.setSettings({ sessionProfiles }).catch((e) => toast.error(`Não foi possível salvar os perfis: ${e.message}`));
}

export async function changePlanningNote(target: PlanningTarget, change: PlanningNoteChange) {
  const planningNotes = await api.changePlanningNote(target, change);
  if (target.kind === 'project') {
    setApp((st) => ({ projects: st.projects.map((p) => p.id === target.id ? { ...p, planningNotes } : p) }));
    return;
  }
  const s = sessions.get(target.id);
  if (s) s.meta.planningNotes = planningNotes;
  setApp((st) => ({ metas: st.metas.map((m) => m.id === target.id ? { ...m, planningNotes } : m) }));
  bumpSessions([target.id]);
}

export async function createSession(opts: Parameters<typeof api.createSession>[0], draft?: string) {
  const meta = await api.createSession(opts);
  if (draft) drafts.set(meta.id, draft);
  const [settings, metas] = await Promise.all([api.getSettings(), api.listSessions()]);
  setApp({ settings, metas, newSession: null });
  await refreshProjects();
  await selectSession(meta.id);
  return meta;
}

// Thumbnails stay in the transcript; the main process only needs the paths.
const filesOf = (attachments: Attachment[]) => attachments.map(({ thumb: _thumb, ...a }) => a);

function noteTitle(s: SessionState, meta: SessionMeta | null | undefined) {
  if (meta?.title && meta.title !== s.meta.title) { s.meta.title = meta.title; refreshMetas(); }
}

/** A manual session: the user's answer to its pending message (it becomes the turn's text). */
export async function respondManual(s: SessionState, text: string, attachments: Attachment[] = []) {
  const pending = s.manual;
  if (!pending || (!text.trim() && !attachments.length)) return false;
  unarchive(s);
  try {
    const files = filesOf(attachments);
    await api.respondManual(s.meta.id, pending.requestId, text, files.length ? files : undefined);
    return true;
  } catch (e: any) {
    toast.error(`Não foi possível enviar a resposta: ${e.message}`);
    return false;
  }
}

/** Starts a turn with this message (the agent should be idle; see submit for the busy case). */
export async function send(text: string, attachments: Attachment[] = []) {
  const s = active();
  if (s) await sendTo(s, text, attachments);
}

async function sendTo(s: SessionState, text: string, attachments: Attachment[] = [], via?: UserItem['via'], origin?: UserItem['origin']): Promise<boolean> {
  if (!text.trim() && !attachments.length) return false;
  unarchive(s);
  addUserMessage(s, text, attachments, via, origin);
  s.awaitingTurn = true; // until the turn starts, Enter queues instead of sending a second prompt
  bumpSessions([s.meta.id]);
  try {
    const files = filesOf(attachments);
    noteTitle(s, await (files.length ? api.send(s.meta.id, text, files) : api.send(s.meta.id, text)));
    return true;
  } catch (e: any) {
    s.awaitingTurn = false;
    if (s.queue.length) s.queuePaused = true;
    applyEvent(s, { sessionId: s.meta.id, kind: 'notice', level: 'error', text: `Falha ao enviar: ${e.message}`, ts: Date.now() });
    bumpSessions([s.meta.id]);
    return false;
  }
}

/**
 * Providers that can redirect a running turn natively (Codex: turn/steer; Claude: a user message
 * on stdin, which the CLI delivers with the next tool result; API agents: pi's steering queue,
 * delivered after the tool calls in progress).
 */
export const STEER_PROVIDERS = new Set<ProviderId>(['codex', 'claude', 'api']);
export const canSteer = (s: SessionState) => STEER_PROVIDERS.has(s.meta.provider);

/**
 * The composer's submit. Idle agent: both keys send. Busy agent: 'queue' (Enter) waits for the
 * turn to end; 'steer' (Ctrl+Enter) goes into the running turn right away, without cancelling it.
 */
export async function submit(text: string, attachments: Attachment[], how: 'queue' | 'steer') {
  const s = active();
  return s ? submitToSession(s, text, attachments, how) : false;
}

export async function submitToSession(s: SessionState, text: string, attachments: Attachment[], how: 'queue' | 'steer') {
  if (!text.trim() && !attachments.length) return false;
  // A manual session waiting for the user: what they write is the answer.
  if (s.manual) return respondManual(s, text, attachments);
  if (!Q.isBusy(s)) return sendTo(s, text, attachments);
  if (how === 'steer') return steerTo(s, text, attachments);
  Q.enqueue(s, text, attachments);
  bumpSessions([s.meta.id]);
  scheduleSave(s.meta.id);
  return true;
}

async function steerTo(s: SessionState, text: string, attachments: Attachment[], fromQueue?: QueuedMessage): Promise<boolean> {
  unarchive(s);
  const label = PROVIDER_SHORT[s.meta.provider] || s.meta.provider;
  // Back to (or into) the queue — at its head: the user wanted this one before the others.
  const toQueue = (why: string, level: 'info' | 'error' = 'info') => {
    Q.requeueFront(s, fromQueue || Q.enqueue(s, text, attachments));
    bumpSessions([s.meta.id]);
    scheduleSave(s.meta.id);
    toast[level](why, { duration: 6000 });
  };
  if (!canSteer(s)) {
    toQueue(`${label} não aceita mensagens no meio de um turno: a mensagem foi para o início da fila e vai quando o turno terminar.`);
    return false;
  }
  if (!s.turn) {
    // Between turns (the next one is starting): nothing to redirect yet.
    toQueue('O próximo turno ainda está começando: a mensagem foi para o início da fila.');
    return false;
  }
  const item = addUserMessage(s, text, attachments, 'steer');
  bumpSessions([s.meta.id]);
  try {
    const files = filesOf(attachments);
    const r = await api.steer(s.meta.id, text, files.length ? files : undefined, item.id);
    noteTitle(s, r.meta);
    if (r.mode === 'unsupported') {
      removeUserMessage(s, item);
      toQueue(`${label} não aceita mensagens no meio de um turno: a mensagem foi para a fila.`);
      return false;
    }
    if (r.mode === 'started') {
      item.via = fromQueue ? 'queue' : undefined;
      setUserDelivery(s, item, 'new-turn');
    } else if (!r.awaitingDelivery && item.delivery !== 'delivered') {
      setUserDelivery(s, item, 'delivered');
    } else if (item.delivery === 'sending') {
      setUserDelivery(s, item, 'waiting');
    }
    bumpSessions([s.meta.id]);
    scheduleSave(s.meta.id);
    return true;
  } catch (e: any) {
    removeUserMessage(s, item);
    toQueue(`Não foi possível redirecionar o turno (${e.message}). A mensagem foi para a fila.`, 'error');
    return false;
  }
}

// ---- "Continuar quando o limite reiniciar" (per session, off by default; store/limit-resume.ts) ----
const hhmm = (ts: number) => new Date(ts).toLocaleString('pt-BR', ts - Date.now() > 20 * 3600e3
  ? { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }
  : { hour: '2-digit', minute: '2-digit' });

/** A turn was refused by the subscription limit: say when the session goes on by itself. */
function noteLimitReached(s: SessionState) {
  const w = s.limitWait;
  if (!w || !s.autoResume) return;
  if (s.limitResumes >= MAX_AUTO_RESUMES) {
    applyEvent(s, { sessionId: s.meta.id, kind: 'notice', level: 'warn', ts: Date.now(), text: `O limite continuou atingido depois de ${MAX_AUTO_RESUMES} tentativas automáticas: a sessão espera você continuar.` });
    return;
  }
  const at = resumeDueAt(w, s.limitResumes);
  applyEvent(s, { sessionId: s.meta.id, kind: 'notice', level: 'info', ts: Date.now(), text: `Limite da assinatura atingido. A sessão continua sozinha às ${hhmm(at)}${w.resetsAt ? '' : ' (horário de reinício desconhecido: nova tentativa)'}.` });
}

/** Sends the "go on" message: the limit reset (auto) or the user asked for it now. */
export async function resumeAfterLimit(id: string, manual = false) {
  const s = sessions.get(id);
  if (!s || Q.isBusy(s)) return;
  s.limitWait = null;
  if (!manual) s.limitResumes++;
  s.queuePaused = false; // queued messages follow the continuation, one per turn as usual
  s.version++;
  bumpSessions([id]);
  scheduleSave(id);
  if (!manual) toast.info(`Limite reiniciado: continuando "${s.meta.title}".`);
  await sendTo(s, resumeMessage(s), [], undefined, manual ? undefined : 'auto-resume');
}

/** After the app restarts: sessions waiting for the limit are loaded, or they would only continue once opened. */
async function loadLimitWaits(metas: SessionMeta[]) {
  for (const m of metas) {
    if (!m.limitResume || m.archivedAt || m.delegation?.parentId) continue;
    try { await ensureLoaded(m.id); } catch (e) { console.warn(e); }
  }
}

function checkLimitResumes() {
  const now = Date.now();
  for (const s of sessions.values()) if (shouldResume(s, now)) void resumeAfterLimit(s.meta.id);
}

/** The session's "Continuar quando o limite reiniciar" option. */
export function setAutoResume(id: string, on: boolean, text?: string) {
  const s = sessions.get(id);
  if (!s) return;
  const changed = s.autoResume !== on;
  s.autoResume = on;
  if (text !== undefined) s.autoResumeText = text.trim();
  if (on && changed) s.limitResumes = 0;
  s.version++;
  bumpSessions([id]);
  if (on && changed && s.limitWait) noteLimitReached(s);
  void saveNow(id).catch(console.warn);
  checkLimitResumes();
}

/** Hides the "limit reached" bar (nothing will be sent by itself). */
export function dismissLimitWait(id: string) {
  const s = sessions.get(id);
  if (!s?.limitWait) return;
  s.limitWait = null;
  s.version++;
  bumpSessions([id]);
  scheduleSave(id);
}

/** Sends the next queued message if the agent is idle and the queue is not paused. */
function drainQueue(s: SessionState) {
  const m = Q.nextToDrain(s);
  if (!m) return;
  bumpSessions([s.meta.id]);
  scheduleSave(s.meta.id);
  void sendTo(s, m.text, m.attachments || [], 'queue').then((ok) => {
    if (!ok) { Q.requeueFront(s, m); s.queuePaused = true; bumpSessions([s.meta.id]); }
  });
}
// After the event batch that ended the turn has been applied.
const drainSoon = (s: SessionState) => setTimeout(() => drainQueue(s), 0);

// ---- queue panel actions (the session is the active one) ----
function withQueue(fn: (s: SessionState) => void) {
  const s = active();
  if (!s) return;
  fn(s);
  bumpSessions([s.meta.id]);
  scheduleSave(s.meta.id);
}
export const removeQueued = (id: string) => withQueue((s) => { Q.removeQueued(s, id); });
export const moveQueued = (id: string, delta: number) => withQueue((s) => Q.moveQueued(s, id, delta));
export const moveQueuedTo = (id: string, to: number) => withQueue((s) => Q.moveQueuedTo(s, id, to));
export const editQueued = (id: string, text: string) => withQueue((s) => Q.editQueued(s, id, text));
export const clearQueue = () => withQueue((s) => { s.queue = []; s.queuePaused = false; s.version++; });
export function resumeQueue() {
  const s = active();
  if (s) resumeSessionQueue(s);
}

export function resumeSessionQueue(s: SessionState) {
  s.queuePaused = false;
  s.version++;
  bumpSessions([s.meta.id]);
  scheduleSave(s.meta.id);
  drainQueue(s);
}

/**
 * "Send now" on a queued message: into the running turn (steer) when the agent works, as a new
 * turn when it is idle. The rest of the queue keeps waiting.
 */
export async function sendQueuedNow(id: string) {
  const s = active();
  if (!s) return;
  const m = Q.removeQueued(s, id);
  if (!m) return;
  bumpSessions([s.meta.id]);
  scheduleSave(s.meta.id);
  if (Q.isBusy(s)) { await steerTo(s, m.text, m.attachments || [], m); return; }
  if (!(await sendTo(s, m.text, m.attachments || [], 'queue'))) { Q.requeueFront(s, m); s.queuePaused = true; bumpSessions([s.meta.id]); }
}

export async function interrupt() {
  const s = active();
  if (s) await interruptSession(s).catch((e) => toast.error(e.message));
}

export async function interruptSession(s: SessionState) {
  // Esc stops the work: queued messages wait for the user instead of starting the next turn.
  if (s.queue.length && !s.queuePaused) { s.queuePaused = true; s.version++; bumpSessions([s.meta.id]); }
  await api.interrupt(s.meta.id);
}

// ------------------------------------------------------------------ archive
/**
 * Archived sessions leave the sidebar; the project page lists them under "Arquivadas". A message
 * sent in one brings it back (unarchive).
 */
/** Archives every still-active session older than the given one (same instant included
 * only via recency tie-break by id, so the clicked row itself is never archived). One
 * toast with undo for the whole batch. */
export async function archiveOlderThan(anchorMeta: Pick<SessionMeta, 'id' | 'updatedAt' | 'createdAt'>, ids: string[]) {
  const key = (m: Pick<SessionMeta, 'id' | 'updatedAt' | 'createdAt'>) => (m.updatedAt || m.createdAt || 0) * 1e6 - (m.id < anchorMeta.id ? 1 : 0);
  const mine = getApp().metas.filter((m) => ids.includes(m.id) && !m.archivedAt);
  const targets = mine.filter((m) => key(m) < key(anchorMeta));
  if (!targets.length) return 0;
  const now = Date.now();
  const targetIds = new Set(targets.map((m) => m.id));
  for (const m of targets) { const st = sessions.get(m.id); if (st) st.meta.archivedAt = now; }
  setApp((st) => ({ metas: st.metas.map((m) => (targetIds.has(m.id) ? { ...m, archivedAt: now } : m)), listTick: st.listTick + 1 }));
  let failed = 0;
  await Promise.all(targets.map((m) => api.updateSession(m.id, { archivedAt: now }).catch(() => { failed++; })));
  if (failed) toast.error('Não foi possível arquivar ' + failed + (failed === 1 ? ' sessão' : ' sessões') + '.');
  await refreshMetas();
  const archived = targets.length - failed;
  if (archived > 0) {
    toast.success(archived + (archived === 1 ? ' sessão arquivada' : ' sessões arquivadas'), {
      description: 'Elas saem da barra lateral e ficam na página do projeto, em "Arquivadas".',
      action: { label: 'Desfazer', onClick: () => { void Promise.all(targets.map((m) => setArchived(m.id, false, { quiet: true }))); } },
    });
  }
  return targets.length;
}

/** Renames any session of the list, open or not (the header's double click renames the active one). */
export async function renameSession(id: string, title: string) {
  const s = sessions.get(id);
  if (s) s.meta.title = title;
  setApp((st) => ({ metas: st.metas.map((m) => (m.id === id ? { ...m, title } : m)), listTick: st.listTick + 1 }));
  if (s) bumpSessions([id]);
  try { await api.updateSession(id, { title }); } catch (e: any) { toast.error(e.message); }
  await refreshMetas();
}

export async function setArchived(id: string, archived: boolean, opts: { quiet?: boolean } = {}) {
  const archivedAt = archived ? Date.now() : null;
  const s = sessions.get(id);
  if (s) s.meta.archivedAt = archivedAt;
  setApp((st) => ({ metas: st.metas.map((m) => (m.id === id ? { ...m, archivedAt } : m)), listTick: st.listTick + 1 }));
  try { await api.updateSession(id, { archivedAt }); } catch (e: any) { toast.error(e.message); }
  await refreshMetas();
  if (opts.quiet) return;
  if (archived) {
    toast.success('Sessão arquivada', {
      description: 'Ela sai da barra lateral e fica na página do projeto, em "Arquivadas".',
      action: { label: 'Desfazer', onClick: () => { void setArchived(id, false, { quiet: true }); } },
    });
  } else toast.success('Sessão desarquivada');
}

function unarchive(s: SessionState) {
  if (s.meta.archivedAt || getApp().metas.find((m) => m.id === s.meta.id)?.archivedAt) void setArchived(s.meta.id, false, { quiet: true });
}

export async function updateSession(patch: Partial<SessionMeta>) {
  const s = active();
  if (!s) return;
  if (patch.permissionMode === 'bypass' && !(await confirm('Desativar todas as confirmações?', 'No modo "Sem restrições" o agente roda comandos e edita arquivos sem pedir sua aprovação. Use apenas em pastas descartáveis.', 'Ativar mesmo assim'))) return;
  const mode = patch.permissionMode;
  const changingCodexMode = s.meta.provider === 'codex' && !!mode && mode !== s.meta.permissionMode;
  if (changingCodexMode && s.turn) s.turn.permissionMode ??= s.meta.permissionMode;
  Object.assign(s.meta, patch);
  bumpSessions([s.meta.id]);
  try {
    await api.updateSession(s.meta.id, patch);
    if (changingCodexMode && Q.isBusy(s) && s.turn?.permissionMode !== mode) {
      const turnId = s.turn?.id;
      const restart = await confirm(
        'Aplicar o novo modo agora?',
        'O turno atual do Codex continua com as permissões anteriores. Para aplicar o novo modo agora, o app interrompe esse turno e pede ao Codex para continuar de onde parou.',
        'Interromper e continuar', true, 'Aplicar no próximo turno',
      );
      if (restart && Q.isBusy(s) && (!turnId || s.turn?.id === turnId) && s.meta.permissionMode === mode && s.turn?.permissionMode !== mode) {
        await api.restartCodexTurn(s.meta.id, s.turn?.id, mode);
      }
    }
  } catch (e: any) { toast.error(e.message); }
  refreshMetas();
}

export async function respondPermission(p: Permission, response: any) {
  const s = active();
  if (s) await respondPermissionForSession(s, p, response).catch((e) => toast.error(e.message));
}

const answering = new WeakSet<Permission>();

export async function respondPermissionForSession(s: SessionState, p: Permission, response: any) {
  if (answering.has(p) || !s.permissions.includes(p)) throw new Error('O pedido já foi respondido ou expirou.');
  answering.add(p);
  try { await api.respondPermission(s.meta.id, p.requestId, response); }
  finally { answering.delete(p); }
  s.permissions = s.permissions.filter((x) => x.requestId !== p.requestId);
  s.version++;
  bumpSessions([s.meta.id]);
}

// The user answered or dismissed a workspace_ui question.
export async function onUiAction(item: UiItem, action: SurfaceAction | null) {
  const s = active();
  if (!s?.items.includes(item) || item.status !== 'pending' || !Array.isArray(item.questions)) return;
  const answers = answersFromAction(action, item.questions);
  const result = answers ? { status: 'submitted' as const, answers } : { status: 'dismissed' as const };
  const summary = answers ? Object.entries(answers).map(([key, values]) => `${key}: ${values.join(', ')}`).join(' · ') : undefined;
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
  if (!s?.items.includes(item) || item.status !== 'pending') return;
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

/** Opens/closes the MCP dialog and asks the CLI for fresh status when opening. */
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

// ------------------------------------------------------------------ delegated agents
/** Stops a delegated agent; the agent that started it is told the user stopped it. */
export async function stopWorker(id: string) {
  try { await api.stopWorker(id); } catch (e: any) { toast.error(`Não foi possível parar o agente: ${e.message}`, { duration: 7000 }); }
}

export async function setOrchestration(patch: { enabled?: boolean; maxWorkers?: number }) {
  const next = { ...(getApp().settings.orchestration || {}), ...patch };
  setApp((st) => ({ settings: { ...st.settings, orchestration: next } }));
  try {
    const s = await api.setSettings({ orchestration: next });
    setApp((st) => ({ settings: { ...st.settings, orchestration: s.orchestration } }));
  } catch (e: any) { toast.error(`Não foi possível salvar: ${e.message}`, { duration: 7000 }); }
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

export const showBgTasks = () => revealSection('work', 'bg');

// ------------------------------------------------------------------ right panel
export function setInspectorTab(tab: InspectorTab) {
  setApp((st) => ({ settings: { ...st.settings, inspectorTab: tab } }));
  api.setSettings({ inspectorTab: tab }).catch(() => {});
}

/** Shows the right panel on this tab with the section expanded and in view. */
export function revealSection(tab: InspectorTab, section: string) {
  if (!getApp().panels.inspector) togglePanel('inspector');
  setInspectorTab(tab);
  setApp((st) => ({ reveal: { section, nonce: (st.reveal?.nonce || 0) + 1 } }));
}

// ------------------------------------------------------------------ diff tab
export function openDiff(cwd: string, path: string) {
  setApp({ diffView: { cwd, path }, activeTab: 'diff' });
}

export function setDiffLayout(layout: 'split' | 'unified') {
  setApp((st) => ({ settings: { ...st.settings, diffLayout: layout } }));
  api.setSettings({ diffLayout: layout }).catch(() => {});
}

/** Appends text to the active session's message box and brings the chat to the front. */
export function insertInComposer(text: string) {
  const id = getApp().activeId;
  if (id) setApp({ composerInsert: { sessionId: id, text }, activeTab: 'chat' });
}

export async function stopSession(id?: string) {
  const sid = id || getApp().activeId;
  if (sid) await api.stopSession(sid).catch((e) => toast.error(e.message));
}

export async function removeSession(meta: SessionMeta) {
  const keep = meta.worktree ? ` O worktree (${meta.worktree.path}, branch ${meta.worktree.branch}) continua no disco.` : '';
  if (!(await confirm('Excluir sessão?', `"${meta.title}" será removida desta lista (a conversa continua salva no histórico do próprio CLI).${keep}`, 'Excluir'))) return;
  await api.removeSession(meta.id);
  await forgetRemoved(meta);
}

/**
 * Deletes the session and its git worktree (the folder; the branch and its commits stay in the
 * repository). A worktree with uncommitted files asks again before discarding them.
 */
export async function removeSessionWithWorktree(meta: SessionMeta) {
  const wt = meta.worktree;
  if (!wt) return removeSession(meta);
  if (!(await confirm('Excluir sessão e worktree?', `"${meta.title}" será removida desta lista e a pasta ${wt.path} será apagada. A branch "${wt.branch}" e os commits feitos nela continuam no repositório.`, 'Excluir'))) return;
  try {
    let r = await api.removeSessionWithWorktree(meta.id);
    if (r.dirty) {
      if (!(await confirm('O worktree tem alterações não commitadas', `Há arquivos modificados ou novos em ${wt.path} que não estão em nenhum commit. Apagar mesmo assim descarta essas alterações.`, 'Apagar mesmo assim'))) return;
      r = await api.removeSessionWithWorktree(meta.id, true);
    }
    if (!r.removed) return;
  } catch (e: any) {
    toast.error('Não foi possível remover o worktree', { description: e?.message || String(e) });
    return;
  }
  await forgetRemoved(meta);
}

async function forgetRemoved(meta: SessionMeta) {
  sessions.delete(meta.id);
  clearTimeout(saveTimers.get(meta.id));
  saveTimers.delete(meta.id);
  saved.delete(meta.id);
  drafts.delete(meta.id);
  setUnseen(meta.id, null);
  const metas = await api.listSessions();
  const wasActive = getApp().activeId === meta.id;
  setApp((st) => ({ metas, activeId: wasActive ? null : st.activeId, listTick: st.listTick + 1, expandedSessions: st.expandedSessions.filter((x) => x !== meta.id), collapsedSessions: st.collapsedSessions.filter((x) => x !== meta.id) }));
  if (wasActive) { persistSelection(); if (!activeProject() && metas[0]) await selectSession(metas[0].id); }
}

export const openLog = (id: string) => api.openLog(id);

// ------------------------------------------------------------------ projects
export async function refreshProjects() {
  const projects = await api.listProjects();
  setApp((st) => ({ projects, activeProjectId: projects.some((p) => p.id === st.activeProjectId) ? st.activeProjectId : null }));
}

/** The by-hand lists with this project opened (reaching a session/project shows its group). */
function openProjectTreeLists(id: string | null, expanded: string[], collapsed: string[]) {
  if (!id) return {};
  return {
    expanded: expanded.includes(id) ? expanded : [...expanded, id],
    collapsed: collapsed.includes(id) ? collapsed.filter((x) => x !== id) : collapsed,
  };
}

/**
 * Opens/closes every project group in the tree, by hand (both lists are persisted, so the
 * all-open/all-closed choice survives a restart instead of falling back to the defaults).
 */
export function setAllProjectsOpen(open: boolean) {
  const ids = getApp().projects.map((p) => p.id);
  const sessionIds = [...delegatedChildCounts(getApp().metas).keys()];
  const next = open
    ? { expanded: ids, collapsed: [] as string[], expandedSessions: sessionIds, collapsedSessions: [] as string[] }
    : { expanded: [] as string[], collapsed: ids, expandedSessions: [] as string[], collapsedSessions: sessionIds };
  setApp(next);
  api.setSettings({ expandedProjects: next.expanded, collapsedProjects: next.collapsed, expandedSessions: next.expandedSessions, collapsedSessions: next.collapsedSessions }).catch(() => {});
}

/** Whether every project group is open right now, defaults included (the collapse-all button). */
export function allProjectsOpen() {
  const st = getApp();
  if (!st.projects.length) return false;
  const counts = subagentCountsByProject(st.projects, st.metas, sessions);
  if (!st.projects.every((p) => resolveProjectOpen(p.id, counts.get(p.id), st.expanded, st.collapsed))) return false;
  const kids = delegatedChildCounts(st.metas);
  return [...kids.keys()].every((id) => resolveSessionOpen(id, kids.get(id)!.total, st.expandedSessions, st.collapsedSessions));
}

export function selectProject(id: string | null) {
  selection++;
  if (id) loadExternal(id);
  const st = getApp();
  if (st.activeId) void saveNow(st.activeId).catch(console.warn);
  setApp((cur) => ({ activeProjectId: id, activeId: null, mcpOpen: false, activeTab: 'chat', ...openProjectTreeLists(id, cur.expanded, cur.collapsed) }));
  persistSelection();
}

export function toggleSession(id: string) {
  // Flipping relative to what is on screen (the default included), recorded by hand so a
  // session with subagents stays as the user left it instead of jumping back to collapsed.
  const kids = delegatedChildCounts(getApp().metas);
  setApp((st) => {
    const open = resolveSessionOpen(id, kids.get(id)?.total || 0, st.expandedSessions, st.collapsedSessions);
    return open
      ? { expandedSessions: st.expandedSessions.filter((x) => x !== id), collapsedSessions: st.collapsedSessions.includes(id) ? st.collapsedSessions : [...st.collapsedSessions, id] }
      : { expandedSessions: st.expandedSessions.includes(id) ? st.expandedSessions : [...st.expandedSessions, id], collapsedSessions: st.collapsedSessions.filter((x) => x !== id) };
  });
  const st = getApp();
  api.setSettings({ expandedSessions: st.expandedSessions, collapsedSessions: st.collapsedSessions }).catch(() => {});
}

export function toggleProject(id: string) {
  // Flipping relative to what is on screen (the default included), recorded by hand so a
  // project with subagents stays as the user left it instead of jumping back to collapsed.
  const counts = subagentCountsByProject(getApp().projects, getApp().metas, sessions);
  setApp((st) => {
    const open = resolveProjectOpen(id, counts.get(id), st.expanded, st.collapsed);
    return open
      ? { expanded: st.expanded.filter((x) => x !== id), collapsed: st.collapsed.includes(id) ? st.collapsed : [...st.collapsed, id] }
      : { expanded: st.expanded.includes(id) ? st.expanded : [...st.expanded, id], collapsed: st.collapsed.filter((x) => x !== id) };
  });
  const st = getApp();
  api.setSettings({ expandedProjects: st.expanded, collapsedProjects: st.collapsed }).catch(() => {});
}

/**
 * Tool Execution Mode of the active session. Saved as the provider's preference (new sessions
 * start with it) and sent to the session; the provider decides whether it can apply it (see
 * src/main/tool-modes) and reports requested vs effective.
 */
export async function setToolMode(mode: ToolModeId) {
  const s = active();
  if (!s || (s.meta.provider !== 'claude' && s.meta.provider !== 'codex')) return;
  const toolModes = { ...(getApp().settings.toolModes || {}), [s.meta.provider]: mode };
  setApp((st) => ({ settings: { ...st.settings, toolModes } }));
  api.setSettings({ toolModes }).catch((e) => toast.error(`Não foi possível salvar a preferência: ${e.message}`));
  await updateSession({ toolMode: mode });
}

/** How the transcript draws the agent's activity (presentation only; see lib/activity.ts). */
export function setTranscriptMode(mode: TranscriptMode) {
  if (!isTranscriptMode(mode) || getApp().settings.transcriptMode === mode) return;
  setApp((st) => ({ settings: { ...st.settings, transcriptMode: mode } }));
  api.setSettings({ transcriptMode: mode }).catch((e) => toast.error(`Não foi possível salvar a preferência: ${e.message}`));
}

/** Saving the preference is enough: the main process applies it and the interface follows. */
export function setThemePreference(theme: ThemePreference) {
  if (themePreference(getApp().settings.theme) === theme) return;
  setApp((st) => ({ settings: { ...st.settings, theme } }));
  api.setSettings({ theme }).catch((e) => toast.error(`Não foi possível salvar a preferência: ${e.message}`));
}

export function setMessageStyle(style: MessageStyle) {
  if (messageStyle(getApp().settings.messageStyle) === style) return;
  setApp((st) => ({ settings: { ...st.settings, messageStyle: style } }));
  api.setSettings({ messageStyle: style }).catch((e) => toast.error(`Não foi possível salvar a preferência: ${e.message}`));
}

/** Saves every command's shortcuts (only what differs from the defaults is stored). */
export function setKeybindings(bindings: Bindings) {
  const keybindings = toOverrides(bindings);
  setApp((st) => ({ settings: { ...st.settings, keybindings } }));
  api.setSettings({ keybindings }).catch((e) => toast.error(`Não foi possível salvar os atalhos: ${e.message}`));
}

/** Opens "Configurações" (on a section), or brings the open one to that section. */
export function openSettings(section: SettingsSection = getApp().settingsDialog?.section || 'appearance') {
  setApp({ settingsDialog: { section }, commandOpen: false });
}

export function closeSettings() {
  setApp({ settingsDialog: null });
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

export function openMoveProject(id: string) { setApp({ moveProject: { id } }); }

/**
 * Renames/moves the project's folder in the main process (or points the project at a folder that
 * was already moved: 'relink'), then makes open files and loaded sessions follow it.
 */
export async function moveProjectFolder(id: string, target: string, mode: 'move' | 'relink', renameProject: boolean): Promise<ProjectMoveResult> {
  const r = await api.moveProject(id, target, mode, { renameProject });
  const re = (p: string) => remapPath(p, r.from, r.to) || p;
  const moved: string[] = [];
  for (const [sid, s] of sessions) {
    const next = remapPath(s.meta.cwd, r.from, r.to);
    if (next) { s.meta.cwd = next; moved.push(sid); }
  }
  setApp((st) => {
    const external = { ...st.external };
    delete external[id];
    const fixed = st.activeTab === 'chat' || st.activeTab === 'kb' || st.activeTab === 'diff';
    // The diff tab belongs to the old path: closed rather than rewritten.
    return { diffView: null, tabs: st.tabs.map(re), dirtyFiles: st.dirtyFiles.map(re), activeTab: st.activeTab === 'diff' ? 'chat' : fixed ? st.activeTab : re(st.activeTab), external, fileTreeTick: st.fileTreeTick + 1 };
  });
  await Promise.all([refreshProjects(), refreshMetas()]);
  if (moved.length) bumpSessions(moved);
  if (getApp().activeProjectId === id) loadExternal(id, true);
  return r;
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
  setApp((st) => ({ expanded: st.expanded.filter((x) => x !== id), collapsed: st.collapsed.filter((x) => x !== id) }));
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

/** Opens a CLI session, importing it if needed. Resolves to the app session id (null: not opened). */
export async function openExternal(s: ExternalSession): Promise<string | null> {
  if (s.importedId) { await selectSession(s.importedId); return s.importedId; }
  let fork = false;
  if (s.inUse) {
    const ok = await confirm('Sessão em uso em outro lugar',
      `"${s.title || s.nativeId}" parece aberta agora no ${s.provider === 'claude' ? 'Claude Code' : 'Codex'}. Para não conflitar, o app vai continuar numa cópia (fork): o histórico é o mesmo e a sessão original fica intacta.`,
      'Abrir cópia', false);
    if (!ok) return null;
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
    return meta.id;
  } catch (e: any) {
    toast.dismiss(t);
    toast.error(`Não foi possível importar: ${e.message}`, { duration: 8000 });
    return null;
  }
}

// ------------------------------------------------------------------ files / tabs / layout
/** Opens the file in the center tabs (line: brought into view and given the cursor). */
export function openFile(path: string, line?: number | null) {
  if (!path) return;
  setApp((st) => {
    // The same file written another way (drive letter, case, slashes) is the tab already open.
    const open = st.tabs.find((t) => folderKey(t) === folderKey(path));
    const tab = open ?? path;
    return {
      tabs: open ? st.tabs : [...st.tabs, path],
      activeTab: tab,
      ...(line ? { editorLine: { path: tab, line, nonce: (st.editorLine?.nonce || 0) + 1 } } : {}),
    };
  });
}

/** Right panel on "Arquivos" with the tree opened down to this file or folder, which is selected. */
export function revealInFiles(path: string) {
  if (!path) return;
  if (!getApp().panels.inspector) togglePanel('inspector');
  setInspectorTab('files');
  setApp((st) => ({ fileReveal: { path, nonce: (st.fileReveal?.nonce || 0) + 1 } }));
}

/** "Novo arquivo" dialog for this folder (the folder shown in "Arquivos" when none is given). */
export function newFile(dir?: string | null) {
  const d = dir || currentFolder();
  if (d) setApp({ newFile: { dir: d } });
}

/** Creates the file, shows it in "Arquivos" and opens it in the editor. */
export async function createFile(dir: string, name: string): Promise<string> {
  const { path } = await api.createFile(dir, name);
  setApp((st) => ({ fileTreeTick: st.fileTreeTick + 1 }));
  revealInFiles(path);
  openFile(path);
  return path;
}

/** Moves a file or folder to the trash after confirming; its open editor tabs are closed. */
export async function deleteEntry(path: string, dir: boolean): Promise<boolean> {
  const st = getApp();
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
  const under = (p: string) => inFolder(path, p);
  const dirty = st.dirtyFiles.filter(under);
  const projects = dir ? st.projects.filter((p) => under(p.path)) : [];
  let contents = '';
  let link = false;
  if (dir) {
    const c = await api.countEntries(path).catch(() => null);
    link = !!c?.link;
    const n = (k: number, one: string, many: string) => `${k}${c?.truncated ? '+' : ''} ${k === 1 ? one : many}`;
    if (link) contents = 'É só um link para outra pasta: o que está nela não é apagado.';
    else if (c) contents = c.files + c.dirs ? `Ela contém ${n(c.files, 'arquivo', 'arquivos')} e ${n(c.dirs, 'subpasta', 'subpastas')}.` : 'A pasta está vazia.';
  }
  const notes = [
    `${link ? 'O link vai' : dir ? 'A pasta e tudo o que ela contém vão' : 'O arquivo vai'} para a Lixeira, de onde pode ser restaurado.`,
    contents,
    dirty.length ? `Alterações não salvas serão perdidas: ${dirty.map((d) => d.split(/[\\/]/).pop()).join(', ')}.` : '',
    projects.length ? `Pasta de projeto do app: ${projects.map((p) => p.name).join(', ')}.` : '',
  ].filter(Boolean).join('\n\n');
  if (!(await confirm(`Excluir ${dir ? 'pasta' : 'arquivo'} "${name}"?`, notes, 'Mover para a Lixeira'))) return false;
  try {
    await api.trash(path);
  } catch (e: any) {
    toast.error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    return false;
  }
  setApp((s) => {
    const tabs = s.tabs.filter((t) => !under(t));
    const activeTab = tabs.includes(s.activeTab) || s.activeTab === 'chat' || s.activeTab === 'kb' || s.activeTab === 'diff'
      ? s.activeTab : tabs[tabs.length - 1] || (s.kbOpen ? 'kb' : 'chat');
    return { tabs, activeTab, dirtyFiles: s.dirtyFiles.filter((d) => !under(d)), fileTreeTick: s.fileTreeTick + 1 };
  });
  toast.success(`${dir ? 'Pasta' : 'Arquivo'} "${name}" movido para a Lixeira.`);
  return true;
}

export function switchTab(tab: string) { setApp({ activeTab: tab }); }

export async function closeTab(path: string) {
  if (path === 'diff') {
    setApp((st) => ({ diffView: null, activeTab: st.activeTab === 'diff' ? 'chat' : st.activeTab }));
    return;
  }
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

/**
 * Closes several tabs at once ('kb', 'diff' or file paths), asking once about the unsaved ones.
 * When the active tab is among them, `fallback` (if still open) becomes active.
 */
export async function closeTabs(ids: string[], fallback?: string) {
  const st = getApp();
  const gone = new Set(ids);
  const dirty = st.tabs.filter((t) => gone.has(t) && st.dirtyFiles.includes(t));
  if (dirty.length) {
    const names = dirty.map((d) => d.split(/[\\/]/).pop()).join(', ');
    const msg = dirty.length === 1 ? `${names} tem alterações não salvas.` : `Estes arquivos têm alterações não salvas: ${names}.`;
    if (!(await confirm('Descartar alterações?', msg, 'Descartar'))) return;
  }
  setApp((s) => {
    const tabs = s.tabs.filter((t) => !gone.has(t));
    const kbOpen = s.kbOpen && !gone.has('kb');
    const diffView = gone.has('diff') ? null : s.diffView;
    const open = (t: string) => t === 'chat' || (t === 'kb' ? kbOpen : t === 'diff' ? !!diffView : tabs.includes(t));
    const activeTab = !gone.has(s.activeTab) ? s.activeTab
      : fallback && open(fallback) ? fallback : tabs[tabs.length - 1] || (kbOpen ? 'kb' : 'chat');
    return { tabs, kbOpen, diffView, activeTab, dirtyFiles: s.dirtyFiles.filter((d) => !gone.has(d)) };
  });
}

export function setDirty(path: string, dirty: boolean) {
  setApp((st) => ({ dirtyFiles: dirty ? (st.dirtyFiles.includes(path) ? st.dirtyFiles : [...st.dirtyFiles, path]) : st.dirtyFiles.filter((d) => d !== path) }));
}

// Where Ctrl+` goes back to: the drawer tab shown before the terminal, and whether it was open.
let terminalReturn: { tab: DrawerTab; open: boolean } | null = null;

/**
 * The terminal (bottom drawer, "Terminal" tab): shown and focused, or, when it is already in view,
 * back to what the drawer showed before (closed again if it was closed). The shells keep running.
 */
export function toggleTerminal() {
  const { drawer } = getApp();
  if (drawer.open && drawer.tab === 'terminal') {
    const back = terminalReturn;
    terminalReturn = null;
    // Keys typed next must not go to a shell that is no longer in view.
    const el = document.activeElement as HTMLElement | null;
    if (el?.closest('.xterm')) el.blur();
    setApp({ drawer: back && back.open && back.tab !== 'terminal' ? { open: true, tab: back.tab } : { open: false, tab: back && back.tab !== 'terminal' ? back.tab : 'raw' } });
    return;
  }
  terminalReturn = { tab: drawer.tab, open: drawer.open };
  setApp({ drawer: { open: true, tab: 'terminal' } });
}

export function toggleDrawer(tab?: DrawerTab) {
  terminalReturn = null;
  setApp((st) => ({ drawer: tab && tab !== st.drawer.tab ? { open: true, tab } : { open: !st.drawer.open, tab: tab || st.drawer.tab } }));
}

/** The left sidebar's lower part: "Atividade" or "Tarefas" (remembered). */
export function setSidebarTab(tab: 'activity' | 'tasks') {
  setApp((st) => ({ settings: { ...st.settings, sidebarTab: tab } }));
  api.setSettings({ sidebarTab: tab }).catch(() => {});
}

/** The app's tasks (CLI updates, skills…): the sidebar shown, on "Tarefas". */
export function showAppTasks() {
  if (!getApp().panels.sidebar) togglePanel('sidebar');
  setSidebarTab('tasks');
}

/** Opens the drawer on this tab (never closes it). */
export function openDrawer(tab: DrawerTab) {
  setApp({ drawer: { open: true, tab } });
}

export function togglePanel(name: 'sidebar' | 'inspector') {
  setApp((st) => ({ panels: { ...st.panels, [name]: !st.panels[name] } }));
}

export function setCommandOpen(open: boolean) { setApp({ commandOpen: open }); }
export function setSearchOpen(open: boolean) { setApp(open ? { searchOpen: true, commandOpen: false } : { searchOpen: false }); }

/** Folder the file tree / terminal should use: the active session's cwd, else the active project. */
export function currentFolder(): string | null {
  return active()?.meta.cwd || activeProject()?.path || null;
}
