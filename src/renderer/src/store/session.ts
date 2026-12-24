// Session state built from the normalized event stream (port of the original store.js).
// Every event mutates the session state and bumps version numbers; components select those
// numbers to know when to re-render.
import type { AssistantItem, Attachment, OutputBurst, BgTask, Item, Part, SessionMeta, SessionState, Subagent, SubagentActivity, SubagentStatus, TextPart, ThinkingPart, ToolPart, UiItem, UserItem, WsEvent } from './types';

const USAGE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const;

const RAW_CAP = 5000;
const LOG_CAP = 3000;
const TL_CAP = 400;
const SERIES_CAP = 600;
const BG_DONE_CAP = 30;
const SUBAGENT_DONE_CAP = 40;
const SUBAGENT_ACTIVITY_CAP = 60;
const SUBAGENT_DETAIL_CAP = 4000;
export const isSubagentActive = (status: SubagentStatus) => status === 'pending' || status === 'running' || status === 'waiting';

// Older versions wrote these diagnostics as chat notices in the session snapshot.
const LEGACY_CLI_VERSION_NOTICE = /^(?:Codex CLI|Claude Code|Gemini CLI) (?:\S+ instalado, mas o app foi validado com \S+ \(\d{4}-\d{2}-\d{2}\)\. O protocolo e os comportamentos observados podem ter mudado\.|ainda não foi validado com este app\.)$/;

let seq = 0;
const nid = (p: string) => `${p}${++seq}_${Date.now().toString(36)}`;

// Output rate while a turn runs: of the text streaming now, not the turn's average (a long
// turn spends most of its time in tools, and an average over it reads ~0 tok/s).
/** Deltas further apart than this start a new burst; with none for this long nothing is streaming. */
export const BURST_GAP_MS = 2000;

export function addToBurst(burst: OutputBurst | null | undefined, ts: number, chars: number): OutputBurst {
  if (!burst || ts - burst.lastAt > BURST_GAP_MS) return { startedAt: ts, lastAt: ts, chars };
  return { startedAt: burst.startedAt, lastAt: ts, chars: burst.chars + chars };
}

/** ~tokens/s (4 chars a token) of the current burst; null when no text is streaming. */
export function outputRate(burst: OutputBurst | null | undefined, now: number): number | null {
  if (!burst || !burst.chars || now - burst.lastAt > BURST_GAP_MS) return null;
  return burst.chars / 4 / Math.max(0.5, (now - burst.startedAt) / 1000);
}

/** The latest reset among the windows that are full (the provider did not say which one). */
function resetFromWindows(s: SessionState): number | null {
  const ws = (s.limits?.windows || []).filter((w) => w.resetsAt && (w.usedPercent || 0) >= 100);
  return ws.length ? Math.max(...ws.map((w) => w.resetsAt as number)) : null;
}

/** turn.end: the subscription limit (store/limit-resume.ts) — start (or update) the wait when the limit refused the turn; any other end clears it. */
export function noteTurnEnd(s: SessionState, ev: WsEvent) {
  const lr = ev.limitReached;
  if (!lr) {
    s.limitWait = null;
    s.limitResumes = 0;
    return;
  }
  s.limitWait = {
    resetsAt: typeof lr.resetsAt === 'number' && lr.resetsAt > 0 ? lr.resetsAt : resetFromWindows(s),
    since: ev.ts,
    text: String(lr.text || ''),
    kind: lr.kind || null,
  };
}

export function createSessionState(meta: SessionMeta, snapshot?: any): SessionState {
  const s: SessionState = {
    meta,
    status: { state: 'idle', detail: 'Sessão ainda não iniciada', since: Date.now() },
    info: { tools: [], mcpServers: [], models: [], commands: [] },
    items: [],
    blocks: new Map(),
    tools: new Map(),
    current: null,
    turn: null,
    usage: { request: null, lastTurn: null, session: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: null, turns: 0 }, providerSession: null },
    context: null,
    contextLive: null,
    limits: null,
    plan: null,
    diff: null,
    permissions: [],
    timeline: [],
    raw: [],
    logs: [],
    suggestion: null,
    bgTasks: [],
    subagents: [],
    queue: [],
    toolMode: null,
    queuePaused: false,
    awaitingTurn: false,
    autoResume: false,
    autoResumeText: '',
    limitWait: null,
    limitResumes: 0,
    manual: meta.manualPending || null,
    contextHistory: [],
    limitHistory: {},
    turnHistory: [],
    version: 0,
    rawVersion: 0,
    logVersion: 0,
  };
  if (snapshot) restore(s, snapshot);
  return s;
}

function restore(s: SessionState, snap: any) {
  s.items = (snap.items || []).filter((item: Item) =>
    item.type !== 'notice' || item.level !== 'warn' || !LEGACY_CLI_VERSION_NOTICE.test(item.text));
  s.usage = { ...s.usage, ...(snap.usage || {}) };
  s.context = snap.context || null;
  s.contextLive = snap.contextLive || null;
  s.limits = snap.limits || null;
  s.plan = snap.plan || null;
  s.diff = snap.diff || null;
  s.timeline = snap.timeline || [];
  s.contextHistory = snap.contextHistory || [];
  s.limitHistory = snap.limitHistory && typeof snap.limitHistory === 'object' ? snap.limitHistory : {};
  s.turnHistory = snap.turnHistory || [];
  s.info = { ...s.info, ...(snap.info || {}) };
  // The CLI that ran them is gone: background tasks still marked running were lost.
  s.bgTasks = (snap.bgTasks || []).map((t: BgTask) => (t.status === 'running' ? { ...t, status: 'lost' } : t));
  s.subagents = (snap.subagents || []).map((agent: Subagent) =>
    isSubagentActive(agent.status) ? { ...agent, status: 'lost' } : agent);
  // Messages still queued when the app closed: kept, but they wait for the user to resume.
  s.queue = Array.isArray(snap.queue) ? snap.queue.filter((m: any) => m && typeof m.id === 'string') : [];
  s.queuePaused = s.queue.length > 0;
  s.autoResume = snap.autoResume === true;
  s.autoResumeText = typeof snap.autoResumeText === 'string' ? snap.autoResumeText : '';
  s.limitWait = snap.limitWait && typeof snap.limitWait.since === 'number' ? snap.limitWait : null;
  s.limitResumes = typeof snap.limitResumes === 'number' ? snap.limitResumes : 0;
  // Anything that was running when the app closed is finished now.
  for (const it of s.items as any[]) {
    if (it.type === 'ui' && it.status === 'pending') { it.status = 'expired'; it.v++; }
    if (it.type !== 'assistant') continue;
    for (const p of it.parts || []) {
      if (!p.done) { p.done = true; p.interrupted = true; p.v++; }
      if (p.type === 'tool' && p.bgStatus === 'running') { p.bgStatus = 'lost'; p.v++; }
      for (const c of p.children || []) if (!c.done) { c.done = true; c.interrupted = true; p.v++; }
    }
  }
  markUnconfirmedDeliveries(s);
}

export function snapshotOf(s: SessionState) {
  return {
    items: s.items,
    usage: s.usage,
    context: s.context,
    contextLive: s.contextLive,
    limits: s.limits,
    plan: s.plan,
    diff: s.diff,
    timeline: s.timeline.slice(-TL_CAP),
    contextHistory: s.contextHistory.slice(-SERIES_CAP),
    limitHistory: s.limitHistory,
    turnHistory: s.turnHistory.slice(-SERIES_CAP),
    bgTasks: s.bgTasks,
    subagents: s.subagents,
    queue: s.queue,
    autoResume: s.autoResume,
    autoResumeText: s.autoResumeText,
    limitWait: s.limitWait,
    limitResumes: s.limitResumes,
    info: { model: s.info.model, version: s.info.version, account: s.info.account, models: s.info.models, commands: s.info.commands },
  };
}

/** Parts can change independently of their assistant message. */
export function itemSig(it: Item): number {
  let n = it.v || 0;
  if (it.type === 'assistant') for (const p of it.parts) n += p.v || 0;
  return n;
}

function tl(s: SessionState, ev: { ts?: number }, icon: string, label: string, durationMs?: number) {
  s.timeline.push({ ts: ev.ts || Date.now(), icon, label, durationMs });
  if (s.timeline.length > TL_CAP * 2) s.timeline.splice(0, s.timeline.length - TL_CAP);
}

const LIMIT_SAMPLE_CAP = 240;
const LIMIT_SAMPLE_GAP_MS = 60e3;

/** Keeps the readings of each quota window: a new window (its reset moved) starts a fresh list. */
function recordLimitSamples(s: SessionState, ts: number) {
  const h = (s.limitHistory ||= {});
  for (const w of s.limits?.windows || []) {
    if (typeof w.usedPercent !== 'number' || Number.isNaN(w.usedPercent)) continue;
    const arr = (h[w.id] ||= []);
    const last = arr[arr.length - 1];
    if (last && last.resetsAt && w.resetsAt && Math.abs(last.resetsAt - w.resetsAt) > 15 * 60e3) arr.length = 0;
    const prev = arr[arr.length - 1];
    // Readings close together with the same value only move the newest one forward.
    if (prev && prev.pct === w.usedPercent && ts - prev.ts < LIMIT_SAMPLE_GAP_MS) { prev.ts = ts; continue; }
    arr.push({ ts, pct: w.usedPercent, resetsAt: w.resetsAt });
    if (arr.length > LIMIT_SAMPLE_CAP) arr.splice(0, arr.length - LIMIT_SAMPLE_CAP);
  }
}

function pushSeries<T>(arr: T[], v: T) {
  arr.push(v);
  if (arr.length > SERIES_CAP * 2) arr.splice(0, arr.length - SERIES_CAP);
}

// ---- background tasks -------------------------------------------------------------------
const BG_END_LABEL: Record<string, string> = { completed: 'concluída', failed: 'falhou', killed: 'parada', stopped: 'parada', lost: 'perdida' };

function bgTask(s: SessionState, ev: WsEvent, id: string): BgTask {
  let t = s.bgTasks.find((x) => x.id === id);
  if (!t) {
    t = { id, description: ev.description || id, type: ev.taskType, status: 'running', startedAt: ev.ts || Date.now() };
    s.bgTasks.push(t);
    const done = s.bgTasks.filter((x) => x.status !== 'running');
    if (done.length > BG_DONE_CAP) {
      const drop = new Set(done.slice(0, done.length - BG_DONE_CAP));
      s.bgTasks = s.bgTasks.filter((x) => !drop.has(x));
    }
  }
  return t;
}

/** Mirrors the task's status onto the tool call that started it (the chat card shows it). */
function bgSyncTool(s: SessionState, t: BgTask) {
  const tool = t.toolId ? s.tools.get(t.toolId) : undefined;
  if (!tool) return;
  if (tool.bgTaskId === t.id && tool.bgStatus === t.status) return;
  tool.bgTaskId = t.id;
  tool.bgStatus = t.status;
  bump(s, tool);
  const owner = s.items.find((i) => i.type === 'assistant' && i.parts.includes(tool)) as AssistantItem | undefined;
  if (owner) owner.v++;
}

function bgFinish(s: SessionState, ev: WsEvent, t: BgTask, status: string) {
  const wasRunning = t.status === 'running';
  t.status = status;
  const endedAt = t.endedAt || ev.endedAt || ev.ts || Date.now();
  t.endedAt = endedAt;
  if (wasRunning) tl(s, ev, status === 'completed' ? '✔' : status === 'failed' ? '✖' : '⏹', `Background ${BG_END_LABEL[status] || status}: ${t.description}`, endedAt - t.startedAt);
}

function applyBg(s: SessionState, ev: WsEvent) {
  switch (ev.kind) {
    case 'bg.start': {
      // Foreground subagents also report task_started; only background work belongs here.
      if (ev.backgrounded === false && !s.bgTasks.some((x) => x.id === ev.taskId)) return;
      const t = bgTask(s, ev, ev.taskId);
      if (ev.description) t.description = ev.description;
      if (ev.taskType) t.type = ev.taskType;
      if (ev.toolId) t.toolId = ev.toolId;
      const input = t.toolId ? s.tools.get(t.toolId)?.input : null;
      if (input?.command) t.command = String(input.command);
      else if (input?.prompt && !t.command) t.command = String(input.prompt);
      tl(s, ev, '⏳', `Em background: ${t.description}`);
      bgSyncTool(s, t);
      return;
    }
    case 'bg.update': {
      const t = s.bgTasks.find((x) => x.id === ev.taskId);
      if (!t) return;
      if (ev.outputFile) t.outputFile = ev.outputFile;
      if (ev.stats) t.stats = ev.stats;
      if (ev.progress) t.progress = ev.progress;
      if (ev.description) t.description = ev.description;
      if (ev.error) t.summary = ev.error;
      if (ev.status && ev.status !== 'running') bgFinish(s, ev, t, ev.status);
      bgSyncTool(s, t);
      return;
    }
    case 'bg.end': {
      const t = bgTask(s, ev, ev.taskId);
      if (ev.toolId && !t.toolId) t.toolId = ev.toolId;
      if (ev.summary) t.summary = ev.summary;
      if (ev.outputFile) t.outputFile = ev.outputFile;
      // task_updated says 'killed' and the notification 'stopped' for the same stop: keep the first.
      if (t.status === 'running') bgFinish(s, ev, t, ev.status || 'completed');
      bgSyncTool(s, t);
      return;
    }
    case 'bg.list': {
      // Authoritative list of what is still running.
      const live = new Map<string, any>((ev.tasks || []).map((x: any) => [x.taskId, x]));
      for (const [id, x] of live) {
        const t = bgTask(s, { ...ev, description: x.description, taskType: x.taskType }, id);
        if (t.status !== 'running') { t.status = 'running'; t.endedAt = undefined; bgSyncTool(s, t); }
      }
      for (const t of s.bgTasks) if (t.status === 'running' && !live.has(t.id)) { bgFinish(s, ev, t, 'completed'); bgSyncTool(s, t); }
      return;
    }
  }
}

export const runningBg = (s: SessionState) => s.bgTasks.filter((t) => t.status === 'running');

function applySubagent(s: SessionState, ev: WsEvent) {
  const { activity, ...patch } = ev.agent as Partial<Subagent> & { activity?: Partial<SubagentActivity> & { delta?: string; at?: number } };
  if (!patch.id) return;
  const byId = s.subagents.find((agent) => agent.id === patch.id);
  // Claude can report the tool call before providing the task's native ID.
  const provisional = patch.toolId ? s.subagents.find((agent) => agent.id === patch.toolId && agent !== byId) : undefined;
  let agent = byId || provisional;
  if (byId && provisional) {
    const merged = {
      ...provisional, ...byId,
      startedAt: Math.min(provisional.startedAt, byId.startedAt),
      activity: [...new Map([...provisional.activity, ...byId.activity].map((entry) => [entry.id, entry])).values()]
        .sort((a, b) => a.ts - b.ts).slice(-SUBAGENT_ACTIVITY_CAP),
    };
    s.subagents = s.subagents.filter((entry) => entry !== provisional).map((entry) => entry === byId ? merged : entry);
    agent = merged;
  }
  if (!agent) {
    agent = { id: patch.id, status: 'pending', startedAt: ev.ts, updatedAt: ev.ts, activity: [] };
    s.subagents.push(agent);
  }
  Object.assign(agent, patch, { updatedAt: ev.ts });
  if (patch.status) {
    if (isSubagentActive(patch.status)) agent.endedAt = undefined;
    else agent.endedAt = patch.endedAt ?? agent.endedAt ?? ev.ts;
  }
  if (activity?.id) {
    let row = agent.activity.find((entry) => entry.id === activity.id);
    if (row && activity.at != null) return; // a live event already filled this item
    if (!row) {
      row = { id: activity.id, ts: activity.at ?? ev.ts, label: activity.label || 'Mensagem' };
      if (activity.at != null) agent.activity.unshift(row);
      else agent.activity.push(row);
      if (agent.activity.length > SUBAGENT_ACTIVITY_CAP) agent.activity.shift();
    }
    if (activity.label) row.label = activity.label;
    if (activity.status) row.status = activity.status;
    if (activity.detail != null) row.detail = activity.detail.slice(0, SUBAGENT_DETAIL_CAP);
    if (activity.delta) row.detail = ((row.detail || '') + activity.delta).slice(-SUBAGENT_DETAIL_CAP);
    row.ts = activity.at ?? ev.ts;
  }
  const ended = s.subagents.filter((entry) => !isSubagentActive(entry.status));
  if (ended.length > SUBAGENT_DONE_CAP) {
    const drop = new Set(ended.sort((a, b) => (b.endedAt || b.updatedAt) - (a.endedAt || a.updatedAt)).slice(SUBAGENT_DONE_CAP));
    s.subagents = s.subagents.filter((entry) => !drop.has(entry));
  }
}

function ensureAssistant(s: SessionState, ev: WsEvent): AssistantItem {
  if (s.current) return s.current;
  const item: AssistantItem = { type: 'assistant', id: nid('a'), ts: ev.ts, parts: [], v: 0, turnId: s.turn?.id };
  s.items.push(item);
  s.current = item;
  return item;
}

function addPart(s: SessionState, ev: WsEvent, part: Part) {
  if (ev.parentToolId && s.tools.has(ev.parentToolId)) {
    const parent = s.tools.get(ev.parentToolId)!;
    parent.children = parent.children || [];
    parent.children.push(part);
    part.parent = ev.parentToolId;
    parent.v++;
  } else {
    const a = ensureAssistant(s, ev);
    a.parts.push(part);
    a.v++;
  }
}

function bump(s: SessionState, part: Part) {
  part.v = (part.v || 0) + 1;
  if (part.parent && s.tools.has(part.parent)) s.tools.get(part.parent)!.v++;
}

/**
 * News of a session (lastEventAt): what moves it up in the sidebar, in "Atividade" and in the project
 * order. A message sent, a turn that starts or ends, an approval or a question, an error. Starting
 * the CLI is not news (its notices, MCP and usage reports come when a session is merely opened),
 * and neither is a reply streaming in: a working session stays put until it ends or asks for something.
 */
export function isNews(ev: WsEvent) {
  return ev.kind === 'turn.start' || ev.kind === 'turn.end' || ev.kind === 'permission' || ev.kind === 'user.external'
    || (ev.kind === 'ui.request' && ev.tool === 'ask_user') || (ev.kind === 'status' && ev.state === 'error');
}

export function applyEvent(s: SessionState, ev: WsEvent) {
  if (ev.kind !== 'raw' && (ev.kind !== 'log' || ev.level === 'error')) s.version++;
  if (isNews(ev)) s.lastEventAt = ev.ts || Date.now();
  switch (ev.kind) {
    case 'raw':
      s.raw.push(ev as any);
      if (s.raw.length > RAW_CAP) s.raw.splice(0, s.raw.length - RAW_CAP);
      s.rawVersion++;
      return;
    case 'log':
      s.logs.push(ev as any);
      if (s.logs.length > LOG_CAP) s.logs.splice(0, s.logs.length - LOG_CAP);
      s.logVersion++;
      if (ev.level === 'error') tl(s, ev, '⚠', String(ev.text).split('\n')[0]);
      return;
    case 'status':
      if (s.status.state !== ev.state) s.status = { state: ev.state, detail: ev.detail, since: ev.ts };
      else s.status.detail = ev.detail;
      if (ev.state === 'stopped') markUnconfirmedDeliveries(s);
      return;
    case 'info': {
      const { kind, ts, sessionId, mcpServer, ...rest } = ev;
      const prevMcp = new Map((s.info.mcpServers || []).map((m) => [m.name, m]));
      for (const [k, v] of Object.entries(rest)) if (v !== undefined && v !== null) s.info[k] = v;
      // MCP lists come from several sources: merge by name so a sparse update never drops details.
      const merge = (prev: any, next: any) => ({ ...(prev || {}), ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) });
      if (rest.mcpServers) s.info.mcpServers = rest.mcpServers.map((m: any) => merge(prevMcp.get(m.name), m));
      if (mcpServer) {
        const list = (s.info.mcpServers || []).filter((m) => m.name !== mcpServer.name);
        list.push(merge(prevMcp.get(mcpServer.name), mcpServer));
        s.info.mcpServers = list;
      }
      return;
    }
    case 'turn.start':
      s.awaitingTurn = false;
      s.turn = { id: ev.turnId, startedAt: ev.ts, firstTokenAt: null, outChars: 0, thinkingMs: 0, tools: 0, permissionMode: ev.permissionMode };
      s.turnAcc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
      s.suggestion = null;
      tl(s, ev, '▶', 'Turno iniciado');
      return;
    case 'turn.end': {
      const turn = s.turn;
      const a = s.current || lastOfTurn(s, turn?.startedAt);
      const lastTurnUsage = s.usage.lastTurn;
      const usage = lastTurnUsage && (lastTurnUsage.turnId === ev.turnId || ev.ts - (lastTurnUsage.ts || 0) < 5000) ? lastTurnUsage : null;
      if (a) {
        a.stats = {
          durationMs: ev.durationMs ?? (turn ? ev.ts - turn.startedAt : null),
          apiMs: ev.apiMs, ttftMs: ev.ttftMs ?? (turn?.firstTokenAt ? turn.firstTokenAt - turn.startedAt : null),
          costUsd: ev.costUsd, numTurns: ev.numTurns, stopReason: ev.stopReason, isError: ev.isError, error: ev.error,
          tools: turn?.tools, thinkingMs: turn?.thinkingMs,
          wallMs: ev.wallMs, prepMs: ev.prepMs, timeToRequestMs: ev.timeToRequestMs,
          usage, denials: ev.permissionDenials?.length || 0,
        };
        for (const p of a.parts) if (!p.done) { p.done = true; bump(s, p); }
        a.v++;
      }
      // A message sent into the running turn (steer) splits its output in several assistant
      // items: close the earlier ones too (a message cut by the redirect never gets its end).
      if (turn) {
        for (let i = s.items.length - 1; i >= 0; i--) {
          const it = s.items[i];
          if (it.ts < turn.startedAt) break;
          if (it.type !== 'assistant' || it === a) continue;
          let open = false;
          for (const p of it.parts) if (!p.done) { p.done = true; bump(s, p); open = true; }
          if (open) it.v++;
        }
      }
      pushSeries(s.turnHistory, {
        ts: ev.ts, durationMs: a?.stats?.durationMs ?? null,
        input: usage?.input || 0, output: usage?.output || 0, cacheRead: usage?.cacheRead || 0, cacheWrite: usage?.cacheWrite || 0, reasoning: usage?.reasoning || 0,
        costUsd: ev.costUsd ?? usage?.costUsd ?? null, perTurn: true,
      });
      s.turnAcc = null;
      s.usage.session.turns++;
      tl(s, ev, ev.isError ? '✖' : '■', ev.isError ? `Turno com erro: ${ev.error || ''}` : 'Turno concluído', ev.durationMs ?? (turn ? ev.ts - turn.startedAt : undefined));
      s.current = null;
      s.turn = null;
      s.awaitingTurn = false;
      s.permissions = [];
      // An interrupted or failed turn holds the queue: the user decides whether to go on.
      const interrupted = /interrupt/i.test(String(ev.stopReason || ''));
      if (s.queue.length && (ev.isError || interrupted)) s.queuePaused = true;
      if (ev.isError || interrupted || /abort/i.test(String(ev.stopReason || ''))) markUnconfirmedDeliveries(s);
      noteTurnEnd(s, ev);
      return;
    }
    case 'block.start': {
      if (s.blocks.has(ev.blockId)) return;
      const part = { type: ev.blockType, blockId: ev.blockId, text: '', label: ev.label || null, startedAt: ev.ts, done: false, v: 0, redacted: ev.redacted } as TextPart | ThinkingPart;
      s.blocks.set(ev.blockId, part);
      addPart(s, ev, part);
      return;
    }
    case 'block.delta': {
      const part = s.blocks.get(ev.blockId);
      if (!part) return;
      part.text += ev.text || '';
      if (ev.estTokens != null) (part as ThinkingPart).estTokens = ev.estTokens;
      if (s.turn && !s.turn.firstTokenAt && ev.text) s.turn.firstTokenAt = ev.ts;
      if (s.turn && part.type === 'text' && ev.text) {
        s.turn.outChars += ev.text.length;
        s.turn.burst = addToBurst(s.turn.burst, ev.ts, ev.text.length);
      }
      bump(s, part);
      if (s.current) s.current.v++;
      return;
    }
    case 'block.end': {
      const part = s.blocks.get(ev.blockId);
      if (!part) return;
      if (ev.text && ev.text.length >= part.text.length) part.text = ev.text;
      part.done = true;
      part.endedAt = ev.ts;
      if (part.type === 'thinking') {
        const ms = ev.durationMs ?? (part.endedAt - part.startedAt);
        part.durationMs = ms;
        if (s.turn) s.turn.thinkingMs += ms;
        tl(s, ev, '💭', `Pensou${part.text ? '' : ' (sem resumo)'}`, ms);
      }
      bump(s, part);
      if (s.current) s.current.v++;
      return;
    }
    case 'tool.start': {
      let t = s.tools.get(ev.toolId);
      if (t) {
        if (ev.input) t.input = ev.input;
        if (ev.title) t.title = ev.title;
        if (ev.name) t.name = ev.name;
        if (ev.category) t.category = ev.category;
        bump(s, t);
        if (s.current) s.current.v++;
        return;
      }
      t = { type: 'tool', toolId: ev.toolId, name: ev.name, input: ev.input, title: ev.title, category: ev.category, startedAt: ev.ts, done: false, v: 0, liveOutput: '' };
      if (ev.programPending) t.programPending = true;
      s.tools.set(ev.toolId, t);
      addPart(s, ev, t);
      const task = s.bgTasks.find((bg) => bg.toolId === ev.toolId);
      if (task) bgSyncTool(s, task);
      if (s.turn) s.turn.tools++;
      return;
    }
    case 'tool.input': {
      const t = s.tools.get(ev.toolId);
      if (!t) return;
      t.partial = ev.partial;
      bump(s, t);
      return;
    }
    case 'tool.output': {
      const t = s.tools.get(ev.toolId);
      if (!t) return;
      t.liveOutput = (t.liveOutput || '') + (ev.delta || '');
      if (t.liveOutput.length > 200000) t.liveOutput = t.liveOutput.slice(-200000);
      bump(s, t);
      return;
    }
    case 'tool.end': {
      let t = s.tools.get(ev.toolId);
      if (!t) {
        t = { type: 'tool', toolId: ev.toolId, name: 'ferramenta', startedAt: ev.ts, done: false, v: 0 };
        s.tools.set(ev.toolId, t);
        addPart(s, ev, t);
      }
      t.output = ev.output || t.liveOutput || '';
      t.outputLength = ev.outputLength || undefined;
      t.detailId = ev.detailId;
      if (ev.images) t.images = ev.images;
      t.detailsRemoved = undefined;
      delete t.liveOutput;
      t.isError = !!ev.isError;
      t.exitCode = ev.exitCode;
      t.structured = ev.structured;
      t.endedAt = ev.ts;
      t.durationMs = ev.durationMs ?? ev.ts - t.startedAt;
      if (ev.interrupted) t.interrupted = true;
      t.done = true;
      bump(s, t);
      if (s.current) s.current.v++;
      tl(s, ev, t.isError ? '✖' : '🔧', `${t.name}${t.title && t.title !== t.name ? ' — ' + t.title.replace(/^[^:]+:\s*/, '') : ''}`, t.durationMs);
      return;
    }
    case 'token.total':
      s.meta.tokenTotal = ev.total;
      return;
    case 'usage': {
      if (ev.parentToolId && (ev.scope === 'request' || ev.scope === 'request-final')) return;
      if (ev.scope === 'request') {
        s.usage.request = { ...ev };
        if (ev.contextUsed) {
          s.contextLive = { used: ev.contextUsed, window: ev.contextWindow || s.contextLive?.window || s.context?.max, ts: ev.ts };
          pushSeries(s.contextHistory, { ts: ev.ts, used: ev.contextUsed, window: s.contextLive.window });
        }
      } else if (ev.scope === 'request-final') {
        if (s.usage.request) Object.assign(s.usage.request, { output: ev.output, reasoning: ev.reasoning, stopReason: ev.stopReason });
        if (s.contextLive && s.usage.request) s.contextLive.used = (s.usage.request.input || 0) + (s.usage.request.cacheRead || 0) + (s.usage.request.cacheWrite || 0) + (ev.output || 0);
      } else if (ev.scope === 'turn') {
        s.usage.lastTurn = { ...ev, turnId: s.turn?.id };
        const ss = s.usage.session;
        ss.input += ev.input || 0; ss.output += ev.output || 0; ss.cacheRead += ev.cacheRead || 0; ss.cacheWrite += ev.cacheWrite || 0; ss.reasoning += ev.reasoning || 0;
        if (ev.costUsd != null) ss.costUsd = (ss.costUsd || 0) + ev.costUsd;
        if (ev.contextUsed != null) {
          s.contextLive = { used: ev.contextUsed, window: ev.contextWindow, ts: ev.ts, approximate: ev.approximate };
          pushSeries(s.contextHistory, { ts: ev.ts, used: ev.contextUsed, window: ev.contextWindow });
        } else if (ev.contextWindow && s.contextLive) s.contextLive.window = ev.contextWindow;
      } else if (ev.scope === 'session') {
        // Codex reports running thread totals: the turn's usage is what they grew by since the
        // turn started. A repeated update (same totals) adds nothing; a drop (the CLI restarted and
        // reset its totals) falls back to the request it just reported.
        const prev = s.usage.providerSession;
        s.usage.providerSession = { ...ev };
        if (s.turn) {
          const acc = (s.turnAcc ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
          const grew = !!prev && USAGE_KEYS.every((k) => (ev[k] || 0) >= (prev[k] || 0));
          for (const k of USAGE_KEYS) acc[k] = (acc[k] || 0) + (grew ? (ev[k] || 0) - (prev![k] || 0) : s.usage.request?.[k] || 0);
          s.usage.lastTurn = { ...acc, scope: 'turn-live', perTurn: true, turnId: s.turn.id, ts: ev.ts, contextWindow: ev.contextWindow };
        }
      }
      return;
    }
    case 'context':
      s.context = { ...(ev as any) };
      s.contextLive = { used: ev.total, window: ev.max, ts: ev.ts };
      pushSeries(s.contextHistory, { ts: ev.ts, used: ev.total, window: ev.max });
      return;
    case 'limits': {
      if (ev.partial && s.limits) {
        const map = new Map((s.limits.windows || []).map((w) => [w.id, w]));
        for (const w of ev.windows || []) {
          // rate_limit_event ids (five_hour/seven_day) map onto get_usage ids (session/weekly_all)
          const alias = ({ five_hour: 'session', seven_day: 'weekly_all' } as Record<string, string>)[w.id];
          const key = map.has(w.id) ? w.id : alias && map.has(alias) ? alias : w.id;
          map.set(key, { ...(map.get(key) || {}), ...w, id: key, label: map.get(key)?.label || w.label });
        }
        s.limits = { ...s.limits, windows: [...map.values()], status: ev.status, updatedAt: ev.ts };
      } else {
        s.limits = { ...(s.limits || { windows: [] }), ...(ev as any), updatedAt: ev.ts };
      }
      recordLimitSamples(s, ev.ts);
      return;
    }
    case 'permission':
      s.permissions = s.permissions.filter((p) => p.requestId !== ev.requestId);
      s.permissions.push(ev as any);
      tl(s, ev, '✋', `Permissão pedida: ${ev.toolName}`);
      return;
    case 'permission.resolved':
      s.permissions = s.permissions.filter((p) => p.requestId !== ev.requestId);
      return;
    case 'manual.awaiting':
      s.manual = { requestId: ev.requestId, text: String(ev.text || ''), attachments: ev.attachments || [], at: ev.at || ev.ts };
      s.meta.manualPending = s.manual;
      tl(s, ev, '✋', 'Aguardando sua resposta');
      return;
    case 'manual.resolved':
      if (s.manual?.requestId === ev.requestId) s.manual = null;
      if (s.meta.manualPending?.requestId === ev.requestId) delete s.meta.manualPending;
      return;
    case 'plan':
      s.plan = { steps: ev.steps, explanation: ev.explanation, ts: ev.ts };
      return;
    case 'diff':
      s.diff = ev.diff;
      return;
    case 'notice':
      if (ev.level === 'warn' && LEGACY_CLI_VERSION_NOTICE.test(ev.text)) return;
      s.items.push({ type: 'notice', id: nid('n'), level: ev.level, text: ev.text, ts: ev.ts, v: 0 });
      if (s.current) s.current = null; // later parts go into a fresh assistant block below the notice
      tl(s, ev, ev.level === 'error' ? '⚠' : 'ℹ', ev.text);
      return;
    case 'suggestion':
      s.suggestion = ev.text || null;
      return;
    case 'remote': {
      const prev = s.remote || {};
      const { kind, ts, sessionId, ...rest } = ev;
      s.remote = { ...prev, ...rest, ts };
      if (prev.state !== s.remote.state && !(prev.state === undefined && s.remote.state === 'off')) tl(s, ev, '📡', `Remote Control: ${s.remote.state}`);
      return;
    }
    case 'timeline':
      tl(s, ev, ev.icon || '•', ev.label || '', ev.durationMs);
      return;
    case 'startup': {
      s.startup = { ...(ev as any) };
      const pend = ev.pendingAtStart?.length ? ` · ainda conectando: ${ev.pendingAtStart.join(', ')}` : '';
      tl(s, ev, '🚀', `CLI pronto (espera por MCP ${ev.mcpWaitMs != null ? Math.round(ev.mcpWaitMs) + ' ms' : '—'})${pend}`, ev.readyMs);
      return;
    }
    case 'ui.request': {
      if (ev.tool !== 'ask_user' || !Array.isArray(ev.questions)) return;
      const item: UiItem = {
        type: 'ui', id: `ui_${ev.requestId}`, requestId: ev.requestId, title: ev.title || null,
        questions: ev.questions, status: 'pending', ts: ev.ts, v: 0,
      };
      s.items.push(item);
      s.current = null;
      tl(s, ev, '🧩', ev.title || 'Pergunta do agente');
      return;
    }
    case 'ui.cancel': {
      const item = s.items.find((i) => i.type === 'ui' && i.requestId === ev.requestId) as UiItem | undefined;
      if (item && item.status === 'pending') { item.status = ev.reason === 'timeout' ? 'timeout' : 'cancelled'; item.v++; }
      return;
    }
    case 'user.delivered': {
      const item = s.items.find((it): it is UserItem => it.type === 'user' && it.id === ev.messageId);
      if (item?.via === 'steer' && item.delivery !== 'delivered') setUserDelivery(s, item, 'delivered', ev.ts);
      return;
    }
    case 'user.dropped': {
      // Accepted into the turn but never received (Codex, interrupted while awaiting an approval):
      // back to the head of the queue, paused, so the user decides whether to send it again.
      const item = s.items.filter((it): it is UserItem => it.type === 'user')
        .reverse().find((it) => (ev.messageId ? it.id === ev.messageId : !it.origin && it.text === ev.text));
      if (item) removeUserMessage(s, item);
      s.queue = [{ id: nid('q'), text: item?.text ?? String(ev.text || ''), ts: ev.ts, ...(item?.attachments ? { attachments: item.attachments } : {}) }, ...s.queue];
      s.queuePaused = true;
      applyEvent(s, { sessionId: ev.sessionId, kind: 'notice', level: 'warn', ts: ev.ts, text: 'O agente não recebeu a sua mensagem antes do fim do turno: ela voltou para o início da fila.' });
      return;
    }
    case 'user.external': {
      const item: UserItem = { type: 'user', id: nid('u'), text: ev.text, ts: ev.ts, v: 0, origin: ev.origin };
      if (ev.origin === 'agent' && ev.from) item.from = { sessionId: ev.from.sessionId ?? null, title: String(ev.from.title || ''), provider: ev.from.provider ?? null };
      s.items.push(item);
      s.current = null;
      if (ev.origin === 'permission-change') tl(s, ev, '▶', 'Retomada com o novo modo de permissão');
      else tl(s, ev, ev.origin === 'agent' ? '🤝' : '📡', ev.origin === 'remote' ? 'Mensagem via Remote Control' : ev.origin === 'agent' ? `Mensagem do agente ${item.from?.title || ''}`.trim() : 'Mensagem externa');
      return;
    }
    case 'connection.message': {
      const connection = ev.connection as UserItem['connection'];
      if (!connection) return;
      const id = `connection-${connection.id}-${connection.direction}`;
      const existing = s.items.find((item): item is UserItem => item.type === 'user' && item.id === id);
      if (existing) {
        existing.connection = connection;
        existing.v++;
        return;
      }
      s.items.push({ type: 'user', id, text: ev.text, ts: ev.ts, v: 0, origin: 'connection', from: ev.from, connection });
      if (connection.direction === 'incoming') {
        s.current = null;
        tl(s, ev, '↔', `Mensagem da sessão ${ev.from?.title || ''}`.trim());
      }
      return;
    }
    case 'delegation.update':
      // The worker's link to its coordinator changed (orchestrator.js); the coordinator gets the
      // same event and only re-reads the session list (actions.ts).
      if (ev.workerId === s.meta.id) {
        if (ev.delegation) s.meta.delegation = ev.delegation; else delete s.meta.delegation;
      }
      return;
    case 'exit':
      // The old process of a restart (new effort, permission or execution mode): the message just
      // sent goes to the new one, and its turn is still to come.
      if (!ev.restarting) s.awaitingTurn = false;
      markUnconfirmedDeliveries(s);
      if (s.turn) { s.turn = null; s.current = null; if (s.queue.length) s.queuePaused = true; }
      for (const t of s.bgTasks) if (t.status === 'running') { bgFinish(s, ev, t, 'lost'); bgSyncTool(s, t); }
      for (const agent of s.subagents) {
        if (isSubagentActive(agent.status)) { agent.status = 'lost'; agent.endedAt = ev.ts; }
      }
      return;
    case 'subagent.update':
      applySubagent(s, ev);
      return;
    case 'toolmode': {
      const prev = s.toolMode;
      s.toolMode = { ...(ev as any) };
      if (ev.effective && ev.effective !== prev?.effective) tl(s, ev, '⚙', `Modo de execução efetivo: ${ev.effective}${ev.effectiveSource ? ` (${ev.effectiveSource})` : ''}`);
      return;
    }
    case 'program.link':
      linkPrograms(s, ev);
      return;
    case 'bg.start':
    case 'bg.update':
    case 'bg.end':
    case 'bg.list':
      applyBg(s, ev);
      return;
    default:
  }
}

/**
 * The exact programmatic executions behind a live 'program' part (Claude: one part per model
 * request until the transcript says which REPL call ran each tool call). One execution updates
 * the part in place; several replace it, each taking its own calls.
 */
function linkPrograms(s: SessionState, ev: WsEvent) {
  const progs: any[] = Array.isArray(ev.programs) ? ev.programs : [];
  if (!progs.length) return;
  const prov = ev.provisionalId ? s.tools.get(ev.provisionalId) : undefined;
  const fill = (t: ToolPart, p: any) => {
    t.name = 'REPL';
    t.category = 'program';
    t.title = t.title || 'Code Mode · script REPL (JavaScript)';
    t.input = { code: p.code ?? null };
    t.output = p.output ?? t.output ?? '';
    t.outputLength = p.outputLength;
    t.detailId = p.detailId;
    t.isError = !!p.isError;
    if (p.startedAt) t.startedAt = p.startedAt;
    if (p.endedAt) t.endedAt = p.endedAt;
    if (typeof p.durationMs === 'number') t.durationMs = p.durationMs;
    t.done = true;
    t.programPending = false;
  };
  const touch = (parts: ToolPart[]) => { for (const it of s.items) if (it.type === 'assistant' && parts.some((m) => it.parts.includes(m))) it.v++; };
  if (prov && progs.length === 1) {
    fill(prov, progs[0]);
    s.tools.set(progs[0].toolId, prov);
    bump(s, prov);
    touch([prov]);
    return;
  }
  const made: ToolPart[] = progs.map((p) => {
    const t: ToolPart = { type: 'tool', toolId: p.toolId, name: 'REPL', startedAt: p.startedAt || ev.ts, done: true, v: 0, children: [] };
    fill(t, p);
    s.tools.set(p.toolId, t);
    return t;
  });
  if (prov) {
    for (const c of prov.children || []) {
      const cid = c.type === 'tool' ? c.toolId : c.blockId;
      const i = progs.findIndex((p) => Array.isArray(p.toolIds) && p.toolIds.includes(cid));
      const owner = made[i >= 0 ? i : 0];
      owner.children!.push(c);
      c.parent = owner.toolId;
    }
    const host = prov.parent ? s.tools.get(prov.parent) : undefined;
    const list = host ? host.children : (s.items.find((it) => it.type === 'assistant' && it.parts.includes(prov)) as AssistantItem | undefined)?.parts;
    if (list) list.splice(list.indexOf(prov), 1, ...made);
    s.tools.delete(prov.toolId);
    if (host) host.v++;
    touch(made);
  } else {
    // Scripts that called no tool never had a live part: each goes where the provider anchored
    // it (next to its model message), or else at the end of the turn's last message.
    const placedAfter = new Map<string, Part>(); // anchor -> the last script placed after it
    made.forEach((t, i) => {
      const a = progs[i].anchor || {};
      const ref: string | undefined = a.after || a.before;
      const at = ref ? topLevelPart(s, ref) : null;
      if (at) {
        const idx = a.after ? at.item.parts.indexOf(placedAfter.get(ref!) || at.part) + 1 : at.item.parts.indexOf(at.part);
        at.item.parts.splice(idx, 0, t);
        if (a.after) placedAfter.set(ref!, t);
        at.item.v++;
        return;
      }
      const last = [...s.items].reverse().find((it) => it.type === 'assistant') as AssistantItem | undefined;
      if (last) { last.parts.push(t); last.v++; }
    });
  }
}

/** A top-level part of the latest turn (no user prompt after its message). */
function topLevelPart(s: SessionState, id: string): { item: AssistantItem; part: Part } | null {
  for (let i = s.items.length - 1; i >= 0; i--) {
    const it = s.items[i];
    if (it.type === 'user' && it.via !== 'steer') return null;
    if (it.type !== 'assistant') continue;
    const part = it.parts.find((p) => (p.type === 'tool' ? p.toolId : p.blockId) === id);
    if (part) return { item: it, part };
  }
  return null;
}

export function markUiAnswered(s: SessionState, requestId: string, status: UiItem['status'], summary?: string) {
  const item = s.items.find((i) => i.type === 'ui' && i.requestId === requestId) as UiItem | undefined;
  if (!item) return;
  item.status = status;
  item.answer = summary;
  item.v++;
  s.version++;
}

export function addUserMessage(s: SessionState, text: string, attachments?: Attachment[], via?: UserItem['via'], origin?: UserItem['origin']): UserItem {
  s.lastEventAt = Date.now();
  const item: UserItem = { type: 'user', id: via === 'steer' ? crypto.randomUUID() : nid('u'), text, ts: Date.now(), v: 0 };
  if (attachments?.length) item.attachments = attachments;
  if (via) item.via = via;
  if (origin) item.origin = origin;
  if (via === 'steer') item.delivery = 'sending';
  s.items.push(item);
  s.current = null;
  s.version++;
  return item;
}

export function setUserDelivery(s: SessionState, item: UserItem, delivery: NonNullable<UserItem['delivery']>, ts = Date.now()) {
  item.delivery = delivery;
  if (delivery === 'delivered' || delivery === 'new-turn') item.deliveredAt = ts;
  item.v++;
  s.version++;
}

/** The latest answer of the turn that is ending; none when it failed before writing anything. */
function lastOfTurn(s: SessionState, startedAt?: number): AssistantItem | undefined {
  for (let i = s.items.length - 1; i >= 0; i--) {
    const it = s.items[i];
    if (startedAt != null && it.ts < startedAt) return undefined;
    if (it.type === 'assistant') return it;
    if (startedAt == null && it.type === 'user') return undefined;
  }
  return undefined;
}

function markUnconfirmedDeliveries(s: SessionState) {
  for (const item of s.items) {
    if (item.type === 'user' && (item.delivery === 'sending' || item.delivery === 'waiting')) {
      setUserDelivery(s, item, 'unconfirmed');
    }
  }
}

/** Takes back a user message the agent never received (e.g. a redirect that failed). */
export function removeUserMessage(s: SessionState, item: UserItem) {
  const i = s.items.lastIndexOf(item);
  if (i < 0) return;
  s.items.splice(i, 1);
  s.version++;
}

// Keep timers of running parts moving even when no events arrive (thinking / tools).
export function tickRunningParts(s: SessionState): boolean {
  let changed = false;
  for (const it of s.items.slice(-3)) {
    if (it.type !== 'assistant') continue;
    for (const p of it.parts) if (!p.done && p.type !== 'text') { p.v++; changed = true; }
    if (changed) it.v++;
  }
  if (changed) s.version++;
  return changed;
}

export type { ToolPart };
