'use strict';
// Delegation between agents. A coordinator (a Claude, Codex or API session) starts workers —
// sessions of any installed CLI, or of a configured API agent (`api`, or `api:<agentId>` for a
// specific one) — through the agents MCP server (src/main/mcp/agents-mcp.js, POST /v1/agents on
// the UI bridge; API sessions run on pi, which connects it like the CLIs do), talks to them, and
// gets their reports without polling:
//
//   delegate -> a new session (SessionManager.create) with meta.delegation, its first prompt sent
//               in the background; the tool answers at once with the task id
//   worker turn.end -> its last top-level text is the report (no "done" tool): saved in
//               delegation.result and handed to the coordinator with SessionManager.deliver
//               (idle: a new turn; busy: steer; else when its turn ends)
//   message  -> coordinator to worker (resumes a finished one, D7) or worker to coordinator
//   status / stop
//   coordinator out of quota -> reports handed over in a refused turn are pending again and nothing
//               is sent until its next turn starts (the user's, or its own automatic resume)
//   usage limit -> the worker ends as 'limit' and, when the reset time is known, resumes on its
//               own after it (delegation.resumeAt); stop cancels that, message resumes at once
//
// The only durable state is meta.delegation of each worker (persisted with the session): the link
// to the coordinator, the status and the last report with whether it was delivered. Everything
// else here (texts being written, timers, batches) is rebuilt from events and may be lost.
// No Electron dependency: the tests drive it with fake providers and a fake clock.

const crypto = require('crypto');
const { AGENTS_MCP_SCRIPT } = require('./ui-bridge');
const { ALL_TOOLS, CONNECTION_TOOLS } = require('./mcp/agents-mcp');
const { CONNECTION_HINT } = require('./session-connections');
const { KINDS } = require('./providers/api/catalog'); // which API agent kinds need a key
const { configuredTargets } = require('./delegation-targets');

const ACTIVE = new Set(['starting', 'running', 'waiting']);
// Providers whose sessions can run the agents MCP server (as coordinators, or as workers to reach
// theirs). 'api' is pi (providers/api), which connects MCP servers like the CLIs.
const MCP_CLIS = new Set(['claude', 'codex', 'api']);
const CLIS = ['claude', 'codex', 'gemini'];
// The manual agent (providers/manual.js): the user relays each task and brings the answer back.
const MANUAL = 'manual';
const REPORT_CAP = 6000;
const MAX_WORKERS = 8;
const DEFAULT_WORKERS = 3;
const DEFAULTS = {
  batchMs: 1500,              // reports to one coordinator within this window go as one message
  waitNoticeMs: 60 * 1000,    // a worker waiting this long for the user is reported (once per wait)
  idleStopMs: 10 * 60 * 1000, // a worker's process is closed this long after its report was delivered
  resumeGraceMs: 60 * 1000,   // a worker stopped by a usage limit resumes this long after the reset
  resumeRetryMs: 5 * 60 * 1000, // an automatic resume that cannot start yet (worker cap, busy) is tried again
};
// Automatic resumes in a row that hit the limit again before the worker gives up resuming on its own.
const MAX_AUTO_RESUMES = 3;
// setTimeout fires at once past ~24.8 days: long waits are armed in steps.
const MAX_TIMER_MS = 6 * 60 * 60 * 1000;
const RESUME_TEXT = '[from app] The usage limit has reset. Continue your task where you left off; your final message is your report to the coordinator, as before.';

const PREAMBLE = [
  'You are a worker agent started by another agent (the coordinator), which cannot see this conversation.',
  'Your final message of each turn is your report to it: say what you did, what you found and what is left, briefly.',
  'If you cannot proceed without the coordinator, ask with the agents "message" tool (to="parent") and end your turn.',
  '',
  'Task:',
].join('\n');

const HEADER_STATE = {
  completed: 'completed',
  failed: 'failed',
  stopped: 'stopped by the user',
  interrupted: 'interrupted (app restarted)',
  limit: 'usage limit reached',
};

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const ok = (text) => ({ text, isError: false });
const fail = (text) => ({ text: `error: ${text}`, isError: true });
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const NAME_RE = /^[\w.:/[\]-]{1,80}$/;

/** "agents/<slug>-<task>": the branch of a worker's worktree. */
function slug(text) {
  const s = String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');
  return s || 'task';
}

function age(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

function localTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** A worker's effort for status text: 'default' (or unset) is the CLI/endpoint's own choice, said as such. */
function effortOf(meta) {
  return meta && meta.effort && meta.effort !== 'default' ? meta.effort : 'default effort';
}

/** Compact token count for status text: 12345 -> "12.3k", 1234567 -> "1.23M". */
function fmtTok(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1e6) return (n / 1e6).toFixed(2).replace(/\.0+$|\.(\d)0$/, '.$1') + 'M';
  if (n >= 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  if (n >= 1e3) return (n / 1e3).toFixed(2).replace(/0$/, '') + 'k';
  return String(Math.round(n));
}

/** "context 12.3k/200k (6%)" from a worker's last reading, or '' when nothing was reported yet. */
function contextText(ctx) {
  if (!ctx || !Number.isFinite(ctx.used)) return '';
  const used = fmtTok(ctx.used);
  const hasWin = Number.isFinite(ctx.window) && ctx.window > 0;
  const win = hasWin ? fmtTok(ctx.window) : null;
  const pct = hasWin ? ' (' + Math.round((ctx.used / ctx.window) * 100) + '%)' : '';
  const approx = ctx.approximate ? ' approx' : '';
  return 'context ' + used + (win ? '/' + win : '') + pct + approx;
}

/** The text a coordinator gets: cut at 6000 characters, with how to read the rest. */
function clip(text, taskId) {
  const t = String(text || '');
  if (t.length <= REPORT_CAP) return t;
  return `${t.slice(0, REPORT_CAP)}\n(truncated: call status with task="${taskId}" and full=true for the whole text)`;
}

/** One agent's models for the "models" tool: "id (efforts: a, b)", the default first. */
function modelLines(agent, list, fallbackModel) {
  if (!list || !list.length) {
    return fallbackModel
      ? `${agent}: default model is ${fallbackModel} (omit "model" to use it; other ids the endpoint serves are accepted as given).`
      : `${agent}: the CLI did not report its models; omit "model" to use its default.`;
  }
  const rows = list.map((m) => {
    const notes = [m.isDefault ? 'default' : '', m.resolved && m.resolved !== m.id ? `= ${m.resolved}` : '', m.efforts.length ? `efforts: ${m.efforts.join(", ")}` : ''].filter(Boolean).join('; ');
    return `  ${m.id}${notes ? ` (${notes})` : ""}`;
  });
  return `${agent}:\n${rows.join("\n")}`;
}

// Edit distance between two short names.
function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** Up to three ids that look like the name asked for ("6.2-terra" -> gpt-6.1-terra), nearest first. */
function closest(name, list) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = norm(name);
  if (!want) return [];
  return list.map((m) => {
    const d = Math.min(...[m.id, m.label, m.resolved].filter(Boolean).map((s) => {
      const have = norm(s);
      // A name that is part of the id (or the other way round) is the same model written short.
      return have.includes(want) || want.includes(have) ? 0 : distance(want, have.length > want.length ? have.slice(-want.length) : have);
    }));
    return { id: m.id, d };
  }).filter((x) => x.d <= (want.length < 4 ? 0 : Math.floor(want.length / 3))).sort((a, b) => a.d - b.d).slice(0, 3).map((x) => x.id);
}

/**
 * The model and effort a worker starts with, checked against its CLI's list (null: unknown, taken
 * as given). Resolves { model, effort } with the CLI's own spelling of the id, or { error }.
 */
function pickModel(agent, list, model, effort) {
  // API agents have no effort levels of their own and accept any model id their endpoint
  // serves; the list from listModels is advisory there (see pickApiModel).
  if (agent === 'api') return pickApiModel(list, model, effort);
  const wantModel = typeof model === 'string' && model.trim() ? model.trim() : '';
  const wantEffort = typeof effort === 'string' && effort.trim() ? effort.trim().toLowerCase() : '';
  if (!list || !list.length) return { model: wantModel, effort: wantEffort };
  let entry = null;
  if (wantModel && wantModel.toLowerCase() !== 'default') {
    const low = wantModel.toLowerCase();
    entry = list.find((m) => m.id.toLowerCase() === low) || list.find((m) => (m.resolved || '').toLowerCase() === low || (m.label || '').toLowerCase() === low);
    if (!entry) {
      const near = closest(wantModel, list);
      return { error: `model "${wantModel}" is not available for ${agent} on this account.${near.length ? ` Closest: ${near.join(', ')}.` : ''} If it is another one, call models for the list; omit "model" to use the default.` };
    }
  }
  const base = entry || list.find((m) => m.isDefault) || null;
  if (wantEffort && wantEffort !== 'default' && base && base.efforts.length && !base.efforts.includes(wantEffort)) {
    return { error: `effort "${wantEffort}" is not available for ${agent} ${base.id}. Valid: ${base.efforts.join(", ")}. Omit "effort" to use the default.` };
  }
  return { model: entry && entry.id !== 'default' ? entry.id : '', effort: wantEffort === 'default' ? '' : wantEffort };
}

/**
 * An API worker's model: unlike a CLI, an API endpoint serves whatever ids it serves and the
 * app only knows the list opportunistically (the agent's configured default, plus what running
 * sessions reported, per agent) — so an unknown id is NOT refused here, it is taken as given
 * and the worker's first turn surfaces any real error. A known list only fixes the casing of
 * an exact match. The effort is passed through as given: the app's effort levels map onto the
 * endpoint's reasoning parameter by the API provider.
 */
function pickApiModel(list, model, effort) {
  const wantModel = typeof model === 'string' && model.trim() ? model.trim() : '';
  const wantEffort = typeof effort === 'string' && effort.trim() ? effort.trim().toLowerCase() : '';
  const effortOut = wantEffort === 'default' ? '' : wantEffort;
  if (!wantModel || wantModel.toLowerCase() === 'default') return { model: '', effort: effortOut };
  // Only the casing is fixed, never the id: a near match ("gpt-5.5" vs "gpt-5.5-mini") is
  // another model, and swapping it silently would run the worker on what was not asked for.
  if (Array.isArray(list) && list.length) {
    const low = wantModel.toLowerCase();
    const exact = list.find((m) => String(m.id).toLowerCase() === low);
    if (exact) return { model: exact.id === 'default' ? '' : exact.id, effort: effortOut };
  }
  return { model: wantModel, effort: effortOut };
}

/**
 * The hint each session gets in its instructions (Claude Code keeps MCP tools behind ToolSearch).
 * `agents` entries are the delegate targets:
 * CLI ids, plus `api` (and `api:<agentId>` forms) when API agents are configured; `apiNames`
 * maps an agent id to its display name, so the model sees "OpenRouter (api:<id>)", not a bare id.
 */
function hintFor(worker, provider, agents = CLIS, apiNames = {}) {
  const load = provider === 'claude' ? ' (load them with ToolSearch)' : '';
  const via = 'agents MCP';
  const label = (a) => {
    if (a === 'api') return 'API agents';
    if (a.startsWith('api:')) { const n = apiNames[a.slice(4)]; return n ? `${n} (${a})` : a; }
    return a[0].toUpperCase() + a.slice(1);
  };
  const names = agents.map(label).join(', ') || 'none installed';
  return worker
    ? `You are a worker agent started by another agent (your coordinator); your final message of each turn is your report to it. To ask it something you cannot proceed without, use the ${via} "message" tool with to="parent"${load} and end your turn.`
    : `The ${via} tools (delegate, message, status, stop, models)${load} start other agents (${names}) as workers on self-contained tasks; their reports arrive on their own as messages starting with "[agent". Each worker runs on the user's own credentials (subscription quota for CLIs, API key billing for API agents): delegate only when it pays off.`;
}

class Orchestrator {
  /**
   * @param {object} o
   * @param {import('./session-manager').SessionManager} o.sessions
   * @param {import('./ui-bridge').UiBridge} [o.uiBridge]
   * @param {() => object} o.getSettings           settings.orchestration: { enabled, maxWorkers }
   * @param {(o: { cwd: string, branch: string }) => Promise<object>} [o.createWorktree]  git-worktree.js create()
   * @param {(wt: object) => Promise<void>} [o.discardWorktree]
   * @param {() => string[] | Promise<string[]>} [o.availableAgents]  the CLIs installed
   * @param {() => Array<{id: string, name: string, model?: string}> | Promise<...>} [o.apiAgents]  the configured API agents (delegate targets `api` / `api:<id>`)
   * @param {{ get: (provider: string) => Promise<object[]|null>, note: (provider: string, models: object[]) => void }} [o.models]  model-catalog.js
   * @param {{ now: () => number, setTimeout: Function, clearTimeout: Function }} [o.clock]
   * @param {Partial<typeof DEFAULTS>} [o.options]
   */
  constructor({ sessions, uiBridge, getSettings, createWorktree, discardWorktree, availableAgents, apiAgents, models, connections, clock, options }) {
    this.sessions = sessions;
    this.uiBridge = uiBridge || null;
    this.getSettings = getSettings || (() => ({}));
    this.createWorktree = createWorktree || null;
    this.discardWorktree = discardWorktree || (async () => {});
    // The configured API agents (api-agents.js views): delegate targets `api` / `api:<id>`.
    this.apiAgentList = apiAgents || (async () => []);
    this.availableAgents = availableAgents || (() => CLIS);
    this.models = models || null; // what each CLI offers to the account; null: models are not checked
    this.connections = connections;
    this.clock = clock || { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };
    this.opts = { ...DEFAULTS, ...(options || {}) };
    this.live = new Map();         // worker id -> what is known of its current turn (track())
    this.outbox = new Map();       // coordinator id -> { items: [{ workerId, text, report }], timer }
    this.pendingReady = new Set(); // coordinators with reports to hand over once they are ready and idle
    // Coordinators whose last turn was refused by the usage limit: nothing is sent to them (it would
    // only be refused again) until their next turn starts — the user's, or the app's automatic
    // "continue" when the session has that option on. Reports stay pending (deliveredAt null).
    this.limited = new Set();
    this.deferred = new Map();     // coordinator id -> messages (not reports) held while it is limited
    this.sentInTurn = new Map();   // coordinator id -> outbox items handed over since its last turn ended
    this.disposed = false;         // the app is closing: events and tools are ignored
    if (this.uiBridge) this.uiBridge.route('/v1/agents', (body) => this.onTool(body));
    sessions.eventListener = (id, ev) => this.onEvent(id, ev);
  }

  // ---- configuration --------------------------------------------------------------------------

  config() {
    const o = (this.getSettings() || {}).orchestration || {};
    const n = Number(o.maxWorkers);
    return { enabled: o.enabled !== false, maxWorkers: Number.isFinite(n) && n > 0 ? Math.min(MAX_WORKERS, Math.max(1, Math.round(n))) : DEFAULT_WORKERS };
  }

  async agents() {
    try {
      const list = await this.availableAgents();
      return CLIS.filter((c) => (list || []).includes(c));
    } catch { return []; }
  }

  /**
   * The configured API agents that can run a worker, best-effort (a broken getter means no API
   * targets). An agent whose kind needs a key and has none is left out: offered, it would only
   * fail on the worker's first turn.
   */
  async apiAgentsList() {
    try {
      const list = await this.apiAgentList();
      return (Array.isArray(list) ? list : []).filter((a) => a && a.id && (a.hasKey || KINDS[a.kind]?.needsKey === false));
    } catch { return []; }
  }

  /**
   * Every delegate target this coordinator may name: the installed CLIs, then `api` when any
   * API agent exists, then one `api:<agentId>` per configured agent (named by its display name
   * in hints). The plain `api` form resolves to the coordinator's own API agent when it has one.
   */
  async targets() {
    const clis = await this.agents();
    const apiAgents = await this.apiAgentsList();
    const out = [...clis];
    if (apiAgents.length) {
      out.push('api');
      for (const a of apiAgents) out.push(`api:${a.id}`);
    }
    return { clis, apiAgents, all: out };
  }

  /**
   * Resolves a delegate `agent` argument to the session to create: { provider, agentId? } for a
   * CLI or an API agent, or { error } naming what is available. `api` alone means "an API
   * agent": the coordinator's own when it is one, else the only configured one, else the first.
   */
  async resolveTarget(raw, parent) {
    const wanted = String(raw || '').trim().toLowerCase();
    const { clis, apiAgents } = await this.targets();
    const avail = [...clis, ...(apiAgents.length ? ['api', ...apiAgents.map((a) => `api:${a.id}`)] : [])];
    const failIt = () => ({ error: `agent "${String(raw || '')}" is not available. Available: ${avail.join(', ') || 'none'}. For API agents use agent="api" (your own, if you are one) or "api:<agentId>"; the models tool lists their models.` });
    if (!wanted) return failIt();
    if (wanted === MANUAL) return { provider: MANUAL };
    if (CLIS.includes(wanted)) return clis.includes(wanted) ? { provider: wanted } : failIt();
    if (wanted === 'api' || wanted.startsWith('api:')) {
      if (!apiAgents.length) return failIt();
      if (wanted === 'api:') return failIt();
      let chosen = null;
      if (wanted === 'api') {
        if (parent.provider === 'api' && parent.agentId) chosen = apiAgents.find((a) => a.id === parent.agentId) || null;
        chosen = chosen || apiAgents[0];
      } else {
        const id = wanted.slice(4);
        chosen = apiAgents.find((a) => a.id === id) || apiAgents.find((a) => String(a.name || '').toLowerCase() === id) || null;
        if (!chosen) return failIt();
      }
      return { provider: 'api', agentId: chosen.id, agentRecord: chosen };
    }
    return failIt();
  }

  /**
   * What this session may delegate: the tool names, the targets and the worker cap. Null when
   * delegation is off for this session, or the provider cannot use the tools at all (Gemini has
   * no MCP). Coordinators get the five tools, workers only `message` (depth 1, D9).
   */
  async agentsOffer(id) {
    const meta = this.sessions.metas.get(id);
    const cfg = this.config();
    if (!meta || !MCP_CLIS.has(meta.provider)) return null;
    const peerTools = this.connections?.supports(id) ? CONNECTION_TOOLS : [];
    if (!cfg.enabled) return peerTools.length ? { tools: peerTools, agents: [], maxWorkers: cfg.maxWorkers, hint: CONNECTION_HINT } : null;
    const worker = !!meta.delegation;
    const tools = worker ? ['message'] : [...ALL_TOOLS, ...peerTools];
    const withConnectionHint = (hint) => peerTools.length ? `${hint}\n\n${CONNECTION_HINT}` : hint;
    if (!worker && meta.delegationTargets) {
      return { worker, tools, agents: [], maxWorkers: cfg.maxWorkers, hint: withConnectionHint('Use the agents MCP models tool to discover the delegation targets enabled in this session, including personas and saved profiles. Pass the returned target id as agent to delegate. Reports arrive asynchronously; do not poll.') };
    }
    const { all: agents, apiAgents } = await this.targets();
    const apiNames = Object.fromEntries(apiAgents.map((a) => [a.id, a.name || a.id]));
    return { worker, tools, agents, maxWorkers: cfg.maxWorkers, hint: withConnectionHint(hintFor(worker, meta.provider, agents, apiNames)) };
  }

  /**
   * How this session's CLI (or pi, for API sessions) spawns the agents MCP server
   * (SessionManager.ensureProvider), or null: delegation off, a provider without MCP, or no bridge.
   */
  async agentsServerSpec(id) {
    const meta = this.sessions.metas.get(id);
    if (!meta || !this.uiBridge || !MCP_CLIS.has(meta.provider)) return null;
    const offer = await this.agentsOffer(id);
    if (!offer) return null;
    await this.uiBridge.start();
    const spec = this.uiBridge.mcpServerSpec(id, AGENTS_MCP_SCRIPT, {
      MW_AGENTS_TOOLS: offer.tools.join(','), MW_AGENTS_AGENTS: offer.agents.join(','), MW_AGENTS_MAX: String(offer.maxWorkers),
      MW_AGENTS_DYNAMIC: '1',
    });
    return { ...spec, tools: offer.tools, hint: offer.hint };
  }

  // ---- lookups --------------------------------------------------------------------------------

  workersOf(parentId) {
    return [...this.sessions.metas.values()].filter((m) => m.delegation && m.delegation.parentId === parentId)
      .sort((a, b) => a.delegation.createdAt - b.delegation.createdAt);
  }

  activeWorkers(parentId) {
    return this.workersOf(parentId).filter((m) => ACTIVE.has(m.delegation.status));
  }

  findWorker(parentId, task) {
    const t = String(task || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
    if (!t) return null;
    return this.workersOf(parentId).filter((m) => m.delegation.taskId === t || m.id === t).pop() || null;
  }

  ref(meta) { return { sessionId: meta.id, title: meta.title, provider: meta.provider }; }

  // unread: ids of coordinator messages steered into a running turn and not confirmed yet. reopen:
  // a coordinator message starts the next turn. Both make a finished worker's next turn a new run.
  track(id) {
    let w = this.live.get(id);
    if (!w) {
      w = { text: '', blocks: new Map(), stop: null, waiting: new Map(), waitTimer: null, waitNotified: false, idleTimer: null, resumeTimer: null, context: null, unread: new Set(), reopen: false };
      this.live.set(id, w);
    }
    return w;
  }

  busy(id) { return !!this.sessions.providers.get(id)?.busy; }

  // ---- persistence and the renderer -----------------------------------------------------------

  save(meta) {
    Promise.resolve(this.sessions.writeMeta(meta.id))
      .catch((e) => console.error(`orquestrador: não foi possível salvar a sessão ${meta.id}: ${e.message}`));
  }

  /** delegation.update on the worker and on its coordinator: the renderer re-reads the session list. */
  emitUpdate(meta, parentId = meta.delegation?.parentId) {
    const ev = { kind: 'delegation.update', workerId: meta.id, delegation: meta.delegation ? { ...meta.delegation } : null };
    this.sessions.emitEvent(meta.id, ev);
    if (parentId && this.sessions.metas.has(parentId)) this.sessions.emitEvent(parentId, ev);
  }

  update(meta, patch) {
    Object.assign(meta.delegation, patch, { updatedAt: this.clock.now() });
    for (const k of Object.keys(meta.delegation)) if (meta.delegation[k] === undefined) delete meta.delegation[k];
    this.save(meta);
    this.emitUpdate(meta);
  }

  // ---- tools ----------------------------------------------------------------------------------

  async onTool(body) {
    if (this.disposed) return fail('the app is closing.');
    const id = typeof body?.sessionId === 'string' ? body.sessionId : '';
    const meta = this.sessions.metas.get(id);
    if (!meta) return fail('this session is not known to Meu Workspace.');
    const args = isObj(body.args) ? body.args : {};
    if (this.connections && CONNECTION_TOOLS.includes(body.tool)) {
      try { return this.connections.tool(meta, body.tool, args); } catch (e) { return fail(e.message); }
    }
    try {
      switch (body.tool) {
        case 'delegate': return await this.delegate(meta, args);
        case 'message': return await this.message(meta, args);
        case 'status': return this.status(meta, args);
        case 'models': return await this.listModels(meta, args);
        case 'stop': return await this.stop(meta, args);
        default: return fail(`unknown tool: ${String(body.tool)}`);
      }
    } catch (e) {
      console.error(`orquestrador: ${body.tool} falhou: ${e.stack || e.message}`);
      return fail(e.message);
    }
  }

  limitText(active, max) {
    const list = active.map((m) => `${m.delegation.taskId} (${m.provider}, ${m.delegation.status}) ${m.title}`).join('; ');
    return `limit reached: ${active.length} of ${max} workers are active (${list}). Wait for a report, stop one with stop, or ask the user to raise the limit in the app settings.`;
  }

  unknownTask(parentId, task) {
    const known = this.workersOf(parentId).map((m) => m.delegation.taskId);
    return `unknown task "${String(task || '')}". ${known.length ? `Your workers: ${known.join(', ')}.` : 'You have no workers.'}`;
  }

  async delegate(parent, args) {
    if (parent.delegation) return fail('workers cannot delegate (depth limit 1). If you need more help, ask your coordinator with message(to="parent").');
    const cfg = this.config();
    if (!cfg.enabled) return fail('delegation between agents is turned off in the app settings.');
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return fail('prompt is required: the whole task, self-contained.');
    if (args.workspace !== undefined && args.workspace !== 'shared' && args.workspace !== 'worktree') return fail('workspace must be "shared" or "worktree".');
    const selection = parent.delegationTargets;
    const key = String(args.agent || '').trim();
    const direct = selection ? await this.directTargets() : null;
    const choice = direct ? configuredTargets(this.getSettings() || {}, parent, direct).get(key) : undefined;
    if (direct && !choice) return fail('This target is not enabled in the session. Call models to list its delegation targets.');
    if (choice && !choice.available) return fail(`${choice.name || key}: its agent or saved profile is unavailable. Update the target in Meu Workspace.`);
    // A manual agent is offered only through the session's delegation targets (opt-in).
    if (!choice && key.toLowerCase() === MANUAL) return fail('The manual agent is available only when it is enabled in the session\'s delegation targets.');
    const target = await this.resolveTarget(choice?.target || args.agent, parent);
    if (target.error) return fail(choice ? `${choice.name || key}: its agent is unavailable.` : target.error);
    const agent = target.provider;
    const manual = agent === MANUAL;
    if (choice?.readOnly && args.workspace === 'worktree') return fail('Read-only targets use the shared workspace.');
    // Checked against what the target offers, so a wrong CLI model name fails here, with the
    // valid ones, instead of in the worker's first turn. API workers take the model as given.
    const picked = manual ? { model: '', effort: '' } : pickModel(agent, await this.modelsOf(target.agentId ? `api:${target.agentId}` : agent),
      choice?.name ? choice.model : args.model, choice?.name ? choice.effort : args.effort);
    if (picked.error) return fail(picked.error);
    // Model and effort go to the CLI as arguments: names only.
    for (const k of ['model', 'effort']) {
      if (picked[k] && !NAME_RE.test(picked[k])) return fail(`invalid ${k}: "${picked[k]}".`);
    }
    if (this.activeWorkers(parent.id).length >= cfg.maxWorkers) return fail(this.limitText(this.activeWorkers(parent.id), cfg.maxWorkers));
    // The manual agent has no access to the project: a worktree would be of no use to it.
    const workspace = args.workspace === 'worktree' && !manual ? 'worktree' : 'shared';
    const id = crypto.randomUUID();
    const taskId = id.slice(0, 8);
    const title = oneLine(args.title).slice(0, 80) || oneLine(prompt.split(/\r?\n/).find((l) => l.trim())).slice(0, 70) || `Tarefa ${taskId}`;
    let wt = null;
    if (workspace === 'worktree') {
      if (!this.createWorktree) return fail('worktrees are not available here; use workspace "shared".');
      try {
        wt = await this.createWorktree({ cwd: parent.cwd, branch: `agents/${slug(title)}-${taskId}` });
      } catch (e) {
        return fail(`could not create the worktree (${e.message}). Use workspace "shared" or ask the user.`);
      }
    }
    // Checked again: another delegation may have started while the worktree was being made.
    const active = this.activeWorkers(parent.id);
    const current = direct ? configuredTargets(this.getSettings() || {}, parent, direct).get(key) : undefined;
    const latest = this.config();
    if (parent.delegationTargets !== selection || this.sessions.metas.get(parent.id) !== parent || !latest.enabled || JSON.stringify(current) !== JSON.stringify(choice)) {
      if (wt) await this.discardWorktree(wt).catch(() => {});
      return fail('Delegation settings changed. Call models and try again.');
    }
    if (active.length >= latest.maxWorkers) {
      if (wt) await this.discardWorktree(wt).catch(() => {});
      return fail(this.limitText(active, latest.maxWorkers));
    }
    const now = this.clock.now();
    let meta;
    try {
      meta = this.sessions.create({
        provider: agent, ...(target.agentId ? { agentId: target.agentId } : {}),
        cwd: wt ? wt.cwd : parent.cwd, title,
        model: picked.model || undefined, effort: picked.effort || undefined,
        permissionMode: choice?.readOnly ? 'plan' : parent.permissionMode,
        toolMode: choice?.toolMode,
        ...(wt ? { worktree: { path: wt.path, branch: wt.branch, base: wt.base, newBranch: wt.newBranch, repo: wt.repo, from: parent.worktree?.from || parent.cwd, createdAt: now } } : {}),
        delegation: { parentId: parent.id, taskId, status: 'starting', workspace, createdAt: now, updatedAt: now, startedAt: now, runs: 1,
          ...(choice?.name ? { targetName: choice.name } : {}),
          ...(choice?.readOnly ? { readOnly: true } : {}),
        },
      }, { id });
    } catch (e) {
      if (wt) await this.discardWorktree(wt).catch(() => {});
      return fail(e.message);
    }
    this.track(meta.id);
    this.emitUpdate(meta);
    // In the background: the CLI may take seconds to start, the coordinator goes on meanwhile.
    const role = choice?.instructions ? `\n\nRole: ${choice.name}\n${choice.instructions}` : '';
    // A person reads the manual agent's task (and relays it): no worker preamble or tool hints.
    const first = manual
      ? (choice?.instructions ? `${choice.instructions}\n\n${prompt}` : prompt)
      : role ? `${PREAMBLE}${role}\n\nTask:\n${prompt}` : `${PREAMBLE}\n${prompt}`;
    void this.run(meta, first, parent);
    return ok(JSON.stringify({
      task: taskId, agent, ...(choice?.name ? { target: key, targetName: choice.name } : {}),
      ...(target.agentId ? { agentId: target.agentId, agentName: target.agentRecord?.name } : {}),
      status: 'started', ...(wt ? { workspace: 'worktree', branch: wt.branch, path: wt.cwd } : {}),
      note: `Do not poll: the report arrives as a message starting with "[agent ${taskId}".`,
    }));
  }

  /** Sends a prompt to the worker for a new run; a failure to start becomes a failed report. */
  async run(meta, text, parent) {
    const w = this.track(meta.id);
    try {
      const { messageId } = await this.sessions.deliver(meta.id, text, { origin: 'agent', from: this.ref(parent) });
      if (messageId) w.unread.add(messageId);
    } catch (e) {
      if (this.sessions.metas.get(meta.id) === meta && (ACTIVE.has(meta.delegation.status) || w.reopen)) {
        w.reopen = false;
        this.finish(meta, 'failed', `The worker could not start: ${e.message}`, true);
      }
    }
  }

  async message(caller, args) {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text) return fail('text is required.');
    if (caller.delegation) {
      const to = args.to === undefined || args.to === null || args.to === '' ? 'parent' : String(args.to);
      if (to !== 'parent') return fail('a worker can only message its coordinator: to="parent".');
      const parentId = caller.delegation.parentId;
      if (!parentId || !this.sessions.metas.has(parentId)) return fail('your coordinator session no longer exists. Finish with your report.');
      this.enqueue(parentId, caller, `${this.header(caller, 'message')}\n${clip(text, caller.delegation.taskId)}`, false);
      return ok('Sent to the coordinator. Its answer arrives as a message; end your turn if you cannot go on without it.');
    }
    if (String(args.to || '').trim() === 'parent') return fail('you were not started by another agent: "to" must be a task id from delegate.');
    const worker = this.findWorker(caller.id, args.to);
    if (!worker) return fail(this.unknownTask(caller.id, args.to));
    const d = worker.delegation;
    const resuming = !ACTIVE.has(d.status);
    if (resuming) {
      const cfg = this.config();
      if (!cfg.enabled) return fail('delegation between agents is turned off in the app settings.');
      const active = this.activeWorkers(caller.id);
      if (active.length >= cfg.maxWorkers) return fail(this.limitText(active, cfg.maxWorkers));
    }
    const w = this.track(worker.id);
    this.clearIdle(w);
    if (resuming) {
      w.stop = null;
      this.clearResume(w);
      this.update(worker, { runs: (d.runs || 0) + 1, status: 'running', note: undefined, resumeAt: undefined, autoResumes: undefined, startedAt: this.clock.now() });
    }
    void this.run(worker, `[from coordinator] ${text}`, caller);
    return ok(resuming
      ? `Sent. Worker ${d.taskId} resumes with its whole context; its report arrives as a message starting with "[agent ${d.taskId}".`
      : `Sent to worker ${d.taskId}, which is working; it sees the message at its next step.`);
  }

  async modelsOf(agent) {
    if (!this.models) return null;
    try { return await this.models.get(agent); } catch { return null; }
  }

  async configuredChoices(parent) {
    return configuredTargets(this.getSettings() || {}, parent, await this.directTargets());
  }

  /** Targets a session's delegation selection may name: every agent, plus the manual one. */
  async directTargets() {
    return [...(await this.targets()).all, MANUAL];
  }

  async listModels(caller, args) {
    if (caller.delegation) return fail('workers cannot delegate (depth limit 1).');
    if (caller.delegationTargets) {
      if (!this.config().enabled) return fail('delegation between agents is turned off in the app settings.');
      const choices = await this.configuredChoices(caller);
      const key = String(args.agent || '').trim();
      if (!key) {
        const list = [...choices].map(([id, choice]) => [id, choice.name, choice.description, !choice.available && 'unavailable'].filter(Boolean).join(' · '));
        return ok(list.join('\n') || 'No delegation target is enabled in this session.');
      }
      const choice = choices.get(key);
      if (!choice) return fail('This target is not enabled in the session. Call models without agent to list targets.');
      if (!choice.available) return fail(`${choice.name || key}: its agent or saved profile is unavailable. Update the target in Meu Workspace.`);
      const resolved = await this.resolveTarget(choice.target, caller);
      if (resolved.error) return fail(`${choice.name || key}: its agent is unavailable.`);
      if (resolved.provider === MANUAL) return ok([key, choice.name, choice.description, 'no model or effort to choose'].filter(Boolean).join(' · '));
      if (choice.name) return ok([key, choice.name, choice.description, `model: ${choice.model || 'default'}, effort: ${choice.effort || 'default'}`].filter(Boolean).join(' · '));
      return ok(modelLines(key, await this.modelsOf(key), resolved.agentRecord?.model));
    }
    const { clis, apiAgents, all } = await this.targets();
    const asked = String(args.agent || '').trim().toLowerCase();
    const out = [];
    if (!asked) {
      for (const a of clis) out.push(modelLines(a, await this.modelsOf(a)));
      if (apiAgents.length) {
        out.push(`api: API agents (${apiAgents.map((a) => a.name).join(', ')}). Use agent="api:<agentId>" with delegate; omit "model" for the agent's default.`);
        for (const a of apiAgents) out.push(modelLines(`api:${a.id}`, await this.modelsOf(`api:${a.id}`), a.model || undefined));
      }
      return ok(out.join('\n\n') || 'No agent is installed.');
    }
    if (CLIS.includes(asked)) {
      if (!clis.includes(asked)) return fail(`agent "${asked}" is not available. Installed: ${clis.join(', ') || 'none'}.`);
      return ok(modelLines(asked, await this.modelsOf(asked)));
    }
    if (asked === 'api' || asked.startsWith('api:')) {
      if (!apiAgents.length) return fail(`agent "${asked}" is not available. No API agent is configured.`);
      const resolved = await this.resolveTarget(asked, caller);
      if (resolved.error) return fail(resolved.error);
      return ok(modelLines(`api:${resolved.agentId}`, await this.modelsOf(`api:${resolved.agentId}`), resolved.agentRecord?.model || undefined));
    }
    return fail(`agent "${asked}" is not available. Available: ${all.join(', ') || 'none'}.`);
  }

  status(caller, args) {
    if (caller.delegation) return fail('status is for coordinators.');
    const now = this.clock.now();
    if (args.task === undefined || args.task === null || args.task === '') {
      const list = this.workersOf(caller.id);
      if (!list.length) return ok('No workers yet.');
      return ok(list.map((m) => {
        const d = m.delegation;
        const pending = d.deliveredAt === null ? ' (report not delivered yet)' : '';
        const resume = d.resumeAt ? ` (resumes on its own at ${localTime(d.resumeAt)})` : '';
        const ctx = contextText(this.live.get(m.id)?.context);
        const label = d.targetName ? `${d.targetName} · ${m.provider}` : m.provider;
        return `${d.taskId} · ${label} · ${effortOf(m)} · ${d.status}${resume}${pending}${ctx ? ` · ${ctx}` : ''} · ${m.title} · ${age(now - d.createdAt)}`;
      }).join('\n'));
    }
    const worker = this.findWorker(caller.id, args.task);
    if (!worker) return fail(this.unknownTask(caller.id, args.task));
    const d = worker.delegation;
    const model = worker.resolvedModel || (worker.model && worker.model !== 'default' ? worker.model : null);
    const lines = [
      `task ${d.taskId} · ${worker.provider}${model ? ` (${model})` : ''} · ${effortOf(worker)} · ${d.status} · runs ${d.runs || 0} · ${d.workspace}${worker.worktree ? ` (branch ${worker.worktree.branch}, ${worker.cwd})` : ''}`,
      `title: ${worker.title}`,
    ];
    const ctxLine = contextText(this.live.get(worker.id)?.context);
    if (ctxLine) lines.push(ctxLine);
    if (d.note) lines.push(`note: ${d.note}`);
    if (d.resumeAt) lines.push(`resumes on its own at ${localTime(d.resumeAt)} (stop cancels it; message resumes it now)`);
    if (d.result) {
      const t = args.full === true ? d.result.text : clip(d.result.text, d.taskId);
      lines.push(`last report (${age(now - d.result.at)} ago${d.result.isError ? ', error' : ''}):`, t);
    } else lines.push('no report yet.');
    return ok(lines.join('\n'));
  }

  async stop(caller, args) {
    if (caller.delegation) return fail('stop is for coordinators.');
    const worker = this.findWorker(caller.id, args.task);
    if (!worker) return fail(this.unknownTask(caller.id, args.task));
    const d = worker.delegation;
    if (!ACTIVE.has(d.status)) {
      if (d.resumeAt) {
        this.cancelResume(worker, 'automatic resume canceled by the coordinator');
        return ok(`Canceled the automatic resume of worker ${d.taskId}. It stays stopped at the usage limit with its whole context; resume it later with message.`);
      }
      return ok(`Worker ${d.taskId} is not running (${d.status}). Nothing to stop.`);
    }
    await this.halt(worker, 'coordinator');
    return ok(`Stopping worker ${d.taskId}. It can be resumed later with message.`);
  }

  /** The user's "Parar" in the app: the coordinator is told the worker was stopped by the user. */
  async userStop(id) {
    const worker = this.sessions.metas.get(id);
    if (!worker?.delegation) throw new Error('Esta sessão não foi delegada por outro agente.');
    if (!ACTIVE.has(worker.delegation.status)) {
      if (!worker.delegation.resumeAt) return false;
      // Waiting to resume after a usage limit: the user cancels it and the coordinator is told.
      this.cancelResume(worker, 'automatic resume canceled by the user');
      const parentId = worker.delegation.parentId;
      if (parentId && this.sessions.metas.has(parentId)) {
        this.enqueue(parentId, worker, `${this.header(worker, HEADER_STATE.stopped)}\nThe user canceled the automatic resume after the usage limit. Its task is not finished; it resumes only if you send it a message.`, false);
      }
      return true;
    }
    await this.halt(worker, 'user');
    return true;
  }

  // Interrupts the running turn. A turn not started yet (its CLI still starting) ends at once as
  // stopped; the turn is interrupted as soon as it starts (turn.start).
  async halt(worker, by) {
    const w = this.track(worker.id);
    w.stop = by;
    if (this.busy(worker.id)) { await this.sessions.interrupt(worker.id); return; }
    this.finish(worker, 'stopped', w.text || '(stopped before its first answer)', false, { notify: by === 'user' });
  }

  // ---- reports --------------------------------------------------------------------------------

  header(meta, state) {
    return `[agent ${meta.delegation.taskId} · ${meta.provider} · ${state}] ${meta.title}`;
  }

  /** What the coordinator gets for this worker's state and last report. */
  reportFor(meta) {
    const d = meta.delegation;
    if (d.status === 'interrupted') {
      return `${this.header(meta, HEADER_STATE.interrupted)}\nThe app was closed while this worker was running; its turn did not finish. Send it a message to resume it.`;
    }
    const state = d.status === 'limit' && d.note ? `${HEADER_STATE.limit}, ${d.note}` : HEADER_STATE[d.status] || d.status;
    const next = d.status === 'limit' ? `\n\n${this.limitNext(meta)}` : '';
    return `${this.header(meta, state)}\n${clip(d.result?.text || '', d.taskId)}${next}`;
  }

  /** What happens next to a worker stopped by a usage limit, for its coordinator. */
  limitNext(meta) {
    const d = meta.delegation;
    if (d.resumeAt) {
      return `Its task is not finished. It resumes on its own at ${localTime(d.resumeAt)} with its whole context, and its report arrives as usual. To cancel that, call stop with task="${d.taskId}"; to resume it now or with other instructions, use message.`;
    }
    const why = (d.autoResumes || 0) >= MAX_AUTO_RESUMES
      ? `It was resumed on its own ${d.autoResumes} times and hit the limit each time, so it is not resumed on its own again`
      : d.result?.limitResetsAt ? 'It is not resumed on its own' : 'The reset time is unknown, so it is not resumed on its own';
    return `Its task is not finished. ${why}: send it a message to resume it when the limit allows (tell the user meanwhile).`;
  }

  /** The run ended: the report is saved as not delivered, then handed to the coordinator. */
  finish(meta, status, text, isError, { notify = true, note, resumeAt, limitResetsAt } = {}) {
    const now = this.clock.now();
    const w = this.track(meta.id);
    this.clearWait(w);
    this.clearResume(w);
    const parentId = meta.delegation.parentId;
    const tell = notify && !!parentId && this.sessions.metas.has(parentId);
    this.update(meta, {
      status, note, resumeAt,
      // Counts automatic resumes in a row; any other ending starts over.
      ...(status === 'limit' ? {} : { autoResumes: undefined }),
      result: { text: String(text || ''), isError: !!isError, at: now, ...(limitResetsAt ? { limitResetsAt } : {}) },
      deliveredAt: tell ? null : now,
    });
    if (resumeAt) this.armResume(meta);
    if (tell) this.enqueue(parentId, meta, this.reportFor(meta), true);
    else this.scheduleIdle(meta);
  }

  /** Messages for one coordinator within batchMs go together (several reports, one turn). */
  enqueue(parentId, worker, text, report) {
    let box = this.outbox.get(parentId);
    if (!box) { box = { items: [], timer: null }; this.outbox.set(parentId, box); }
    const workerId = worker.id;
    // A newer report of the same worker replaces the one not sent yet.
    if (report) box.items = box.items.filter((i) => !(i.report && i.workerId === workerId));
    box.items.push({ workerId, ref: this.ref(worker), text, report });
    this.armOutbox(parentId, box);
  }

  armOutbox(parentId, box) {
    if (!box.timer) box.timer = this.clock.setTimeout(() => { void this.flushOutbox(parentId); }, this.opts.batchMs);
  }

  async flushOutbox(parentId) {
    const box = this.outbox.get(parentId);
    if (!box || this.disposed) return;
    this.outbox.delete(parentId);
    if (this.limited.has(parentId)) {
      // Refused by the usage limit: reports stay pending, messages wait with them (release()).
      const msgs = box.items.filter((i) => !i.report);
      if (msgs.length) this.deferred.set(parentId, [...(this.deferred.get(parentId) || []), ...msgs]);
      return;
    }
    const parent = this.sessions.metas.get(parentId);
    if (!parent || !box.items.length) return;
    const refs = [...new Map(box.items.map((i) => [i.workerId, i.ref])).values()];
    const ids = refs.map((r) => r.sessionId);
    const from = refs.length === 1
      ? { ...refs[0], sessionId: this.sessions.metas.has(ids[0]) ? ids[0] : null, workers: ids }
      : { sessionId: null, title: refs.map((r) => r.title).join(', '), provider: null, workers: ids };
    const sentAt = this.clock.now();
    try {
      await this.sessions.deliver(parentId, box.items.map((i) => i.text).join('\n\n'), { origin: 'agent', from });
    } catch (e) {
      // Not delivered (the coordinator's CLI did not start): tried again once it is ready.
      console.error(`orquestrador: relatório não entregue à sessão ${parentId}: ${e.message}`);
      if (box.items.some((i) => i.report)) this.pendingReady.add(parentId);
      return;
    }
    this.sentInTurn.set(parentId, [...(this.sentInTurn.get(parentId) || []), ...box.items]);
    for (const item of box.items) {
      if (!item.report) continue;
      const m = this.sessions.metas.get(item.workerId);
      if (!m?.delegation || m.delegation.deliveredAt !== null || (m.delegation.result?.at || 0) > sentAt) continue;
      this.update(m, { deliveredAt: this.clock.now() });
      this.scheduleIdle(m);
    }
  }

  /** Reports still to hand over (after a restart, or dropped with a stopped process): one message. */
  deliverPending(parentId) {
    if (!this.sessions.metas.has(parentId)) { this.pendingReady.delete(parentId); return; }
    if (this.busy(parentId)) return; // idle only: the next 'ready' tries again
    this.pendingReady.delete(parentId);
    if (this.limited.has(parentId)) return; // they go with its next turn (release())
    this.queuePending(parentId);
  }

  queuePending(parentId) {
    const queued = new Set((this.outbox.get(parentId)?.items || []).filter((i) => i.report).map((i) => i.workerId));
    for (const m of this.workersOf(parentId)) {
      if (m.delegation.deliveredAt !== null || queued.has(m.id) || ACTIVE.has(m.delegation.status)) continue;
      this.enqueue(parentId, m, this.reportFor(m), true);
    }
  }

  // ---- a coordinator out of quota ---------------------------------------------------------------

  /** A coordinator's turn: refused by the usage limit, what it was handed in it is pending again. */
  onCoordinatorTurn(meta, ev) {
    const id = meta.id;
    if (ev.kind === 'turn.start') {
      if (this.limited.delete(id)) this.release(id);
      return;
    }
    const sent = this.sentInTurn.get(id) || [];
    this.sentInTurn.delete(id);
    if (!ev.limitReached) return;
    this.limited.add(id);
    const msgs = [];
    for (const item of sent) {
      if (!item.report) { msgs.push(item); continue; }
      const m = this.sessions.metas.get(item.workerId);
      if (m?.delegation?.parentId === id && m.delegation.result && m.delegation.deliveredAt !== null) this.update(m, { deliveredAt: null });
    }
    if (msgs.length) this.deferred.set(id, [...msgs, ...(this.deferred.get(id) || [])]);
  }

  /** The limited coordinator has a turn again: pending reports and held messages join it. */
  release(parentId) {
    if (!this.sessions.metas.has(parentId)) return;
    const msgs = this.deferred.get(parentId) || [];
    this.deferred.delete(parentId);
    this.pendingReady.delete(parentId);
    this.queuePending(parentId);
    if (!msgs.length) return;
    let box = this.outbox.get(parentId);
    if (!box) { box = { items: [], timer: null }; this.outbox.set(parentId, box); }
    box.items.push(...msgs);
    this.armOutbox(parentId, box);
  }

  // ---- what happens in the sessions -----------------------------------------------------------

  onEvent(id, ev) {
    if (this.disposed) return;
    if (ev.kind === 'raw' || ev.kind === 'log' || ev.kind === 'delegation.update' || ev.kind === 'connection.message' || ev.kind === 'connection.update') return;
    this.connections?.onEvent(id, ev);
    switch (ev.kind) {
      case 'session.removed': this.onRemoved(id, ev.meta); return;
      case 'held.dropped': this.onDropped(id, ev.items || []); return;
      default:
    }
    const meta = this.sessions.metas.get(id);
    if (!meta) return;
    if (!meta.delegation && (ev.kind === 'turn.start' || ev.kind === 'turn.end')) this.onCoordinatorTurn(meta, ev);
    if (ev.kind === 'status' && ev.state === 'ready' && this.pendingReady.has(id)) {
      // After the provider has finished what it does around 'ready' (it may be ending a turn).
      this.clock.setTimeout(() => { if (this.pendingReady.has(id)) this.deliverPending(id); }, 0);
    }
    // Every CLI reports its models when it starts: the freshest list there is. API sessions
    // report their own agent's endpoint, so the list is kept per agent (`api:<agentId>`): one
    // agent's ids say nothing about another's. Their 'default' entry is the agent's own
    // default, not a model id.
    if (ev.kind === 'info' && Array.isArray(ev.models) && this.models) {
      const key = meta.provider === 'api' ? (meta.agentId ? `api:${meta.agentId}` : null) : meta.provider;
      const list = meta.provider === 'api' ? ev.models.filter((m) => m && m.id !== 'default') : ev.models;
      if (key && list.length) {
        try { this.models.note(key, list); } catch { /* the catalog is a convenience */ }
      }
    }
    if (meta.delegation) this.onWorkerEvent(meta, ev);
  }

  onWorkerEvent(meta, ev) {
    const d = meta.delegation;
    const w = this.track(meta.id);
    switch (ev.kind) {
      case 'turn.start':
        w.text = '';
        w.blocks.clear();
        this.clearWait(w);
        this.clearIdle(w);
        if (d.status === 'starting' || d.status === 'waiting') this.update(meta, { status: 'running' });
        // The user continued a worker stopped by the limit in its own chat: no automatic resume on top.
        if (d.status === 'limit' && d.resumeAt) this.cancelResume(meta, 'automatic resume canceled: the user continued the session');
        // The coordinator's message came too late for the turn that ended: this one answers it.
        if (!w.stop && !ACTIVE.has(d.status) && (w.reopen || w.unread.size)) {
          this.update(meta, { runs: (d.runs || 0) + 1, status: 'running', note: undefined, startedAt: this.clock.now() });
        }
        w.reopen = false;
        // A stop asked while the CLI was starting (halt): the run already ended as stopped.
        if (w.stop && !ACTIVE.has(d.status)) void this.sessions.interrupt(meta.id).catch(() => {});
        return;
      case 'user.external':
        // What a finished worker gets from an agent is a message that waited for its turn to end.
        if (ev.origin === 'agent' && !ACTIVE.has(d.status)) w.reopen = true;
        return;
      case 'user.delivered':
        if (w.unread.delete(ev.messageId) && !ACTIVE.has(d.status)) w.reopen = true;
        return;
      case 'exit': // what the process had not read is gone with it
        w.unread.clear();
        return;
      case 'block.start':
        if (ev.blockType === 'text' && !ev.parentToolId && ev.label !== 'plano') w.blocks.set(ev.blockId, '');
        return;
      case 'block.delta':
        if (w.blocks.has(ev.blockId)) w.blocks.set(ev.blockId, w.blocks.get(ev.blockId) + (ev.text || ''));
        return;
      case 'block.end': {
        if (!w.blocks.has(ev.blockId)) return;
        const streamed = w.blocks.get(ev.blockId);
        w.blocks.delete(ev.blockId);
        const text = (typeof ev.text === 'string' && ev.text.length >= streamed.length ? ev.text : streamed).trim();
        if (text) w.text = text;
        return;
      }
      case 'permission':
        this.waitFor(meta, w, `p:${ev.requestId}`, ev.title || ev.toolName || 'a permission');
        return;
      case 'ui.request':
        this.waitFor(meta, w, `ui:${ev.requestId}`, ev.title || 'a question');
        return;
      case 'usage':
        // A usage with parentToolId is a native subagent's request, not this session's window.
        if (!ev.parentToolId && ev.contextUsed != null && (ev.scope === 'request' || ev.scope === 'turn' || ev.scope === undefined)) {
          w.context = { used: ev.contextUsed, window: ev.contextWindow || w.context?.window, approximate: !!ev.approximate };
        }
        return;
      case 'context':
        if (ev.total != null && (ev.max || w.context?.window)) {
          w.context = { used: ev.total, window: ev.max || w.context?.window, approximate: false };
        }
        return;
      case 'permission.resolved':
        this.waitDone(meta, w, `p:${ev.requestId}`);
        return;
      case 'ui.cancel': case 'ui.resolved':
        this.waitDone(meta, w, `ui:${ev.requestId}`);
        return;
      case 'interrupt.requested':
        // Someone pressed stop in the worker's own chat: its coordinator hears "stopped by the user".
        if (!w.stop && ACTIVE.has(d.status) && this.busy(meta.id)) w.stop = 'user';
        return;
      case 'turn.end':
        this.onTurnEnd(meta, w, ev);
        return;
      default:
    }
  }

  onTurnEnd(meta, w, ev) {
    const d = meta.delegation;
    const stop = w.stop;
    const text = w.text;
    w.stop = null;
    w.text = '';
    w.blocks.clear();
    this.clearWait(w);
    w.reopen = false;
    if (stop) w.unread.clear();
    // Not a run of the coordinator's (the user wrote in a finished worker, or a stopped start).
    if (!ACTIVE.has(d.status)) { this.scheduleIdle(meta); return; }
    if (stop === 'coordinator') return this.finish(meta, 'stopped', text || '(stopped before its final message)', false, { notify: false });
    if (ev.limitReached) {
      const at = ev.limitReached.resetsAt;
      const when = at ? `resets ${localTime(at)}` : undefined;
      const who = meta.provider === 'api' ? 'API usage limit' : `the usage limit of the user's ${meta.provider} subscription`;
      // Resumed on its own after the reset, unless it already hit the limit again
      // MAX_AUTO_RESUMES times in a row or nobody waits for its report.
      const resumeAt = at && d.parentId && (d.autoResumes || 0) < MAX_AUTO_RESUMES
        ? Math.max(at, this.clock.now()) + this.opts.resumeGraceMs : undefined;
      return this.finish(meta, 'limit', `The turn was refused by ${who}${when ? ` (${when})` : ''}.${text ? `\n\nLast message:\n${text}` : ''}`, true, { note: when, resumeAt, limitResetsAt: at || undefined });
    }
    if (stop === 'user' || /interrupt/i.test(String(ev.stopReason || ''))) {
      return this.finish(meta, 'stopped', text || '(stopped before its final message)', false);
    }
    if (ev.isError) return this.finish(meta, 'failed', `${ev.error || 'the turn failed'}${text ? `\n\nLast message:\n${text}` : ''}`, true);
    return this.finish(meta, 'completed', text || '(the worker ended its turn without a final message)', false);
  }

  // A permission or a question for the user: after waitNoticeMs the coordinator is told, once.
  waitFor(meta, w, key, what) {
    if (!ACTIVE.has(meta.delegation.status)) return;
    w.waiting.set(key, oneLine(what).slice(0, 200));
    if (meta.delegation.status !== 'waiting') this.update(meta, { status: 'waiting' });
    if (w.waitTimer || w.waitNotified) return;
    w.waitTimer = this.clock.setTimeout(() => {
      w.waitTimer = null;
      if (!w.waiting.size || meta.delegation.status !== 'waiting') return;
      w.waitNotified = true;
      const parentId = meta.delegation.parentId;
      if (!parentId || !this.sessions.metas.has(parentId)) return;
      const asks = [...w.waiting.values()].join('; ');
      this.enqueue(parentId, meta, `${this.header(meta, 'waiting for the user')}\nIt waits for the user to answer: ${asks}. Its report follows when it goes on.`, false);
    }, this.opts.waitNoticeMs);
  }

  waitDone(meta, w, key) {
    if (!w.waiting.delete(key) || w.waiting.size) return;
    this.clearWait(w);
    if (meta.delegation.status === 'waiting') this.update(meta, { status: 'running' });
  }

  clearWait(w) {
    if (w.waitTimer) this.clock.clearTimeout(w.waitTimer);
    w.waitTimer = null;
    w.waiting.clear();
    w.waitNotified = false;
  }

  // A finished worker keeps no CLI process running for long: it comes back with message (D7).
  scheduleIdle(meta) {
    const w = this.track(meta.id);
    this.clearIdle(w);
    w.idleTimer = this.clock.setTimeout(() => {
      w.idleTimer = null;
      const m = this.sessions.metas.get(meta.id);
      if (!m?.delegation || ACTIVE.has(m.delegation.status) || this.busy(m.id) || !this.sessions.providers.has(m.id)) return;
      void this.sessions.stop(m.id, 'Processo encerrado: agente delegado sem uso há 10 min (volta com uma nova mensagem)').catch(() => {});
    }, this.opts.idleStopMs);
  }

  clearIdle(w) {
    if (w.idleTimer) this.clock.clearTimeout(w.idleTimer);
    w.idleTimer = null;
  }

  // ---- automatic resume after a usage limit ---------------------------------------------------
  // delegation.resumeAt (persisted) is when a worker stopped by a usage limit resumes on its own;
  // stop (coordinator) or the app's stop button (user) cancel it, message resumes it at once.

  /** Arms the resume timer of delegation.resumeAt, not before minDelay from now. */
  armResume(meta, minDelay = 0) {
    const w = this.track(meta.id);
    this.clearResume(w);
    const at = meta.delegation?.resumeAt;
    if (!at) return;
    const wait = Math.min(Math.max(minDelay, at - this.clock.now()), MAX_TIMER_MS);
    w.resumeTimer = this.clock.setTimeout(() => {

      w.resumeTimer = null;
      if (this.clock.now() < at) { this.armResume(meta); return; }
      void this.autoResume(meta.id);
    }, wait);
  }

  clearResume(w) {
    if (w.resumeTimer) this.clock.clearTimeout(w.resumeTimer);
    w.resumeTimer = null;
  }

  cancelResume(meta, note) {
    this.clearResume(this.track(meta.id));
    this.update(meta, { resumeAt: undefined, note });
  }

  async autoResume(id) {
    const meta = this.sessions.metas.get(id);
    if (this.disposed || !meta?.delegation) return;
    const d = meta.delegation;
    if (d.status !== 'limit' || !d.resumeAt) return;
    const parent = d.parentId ? this.sessions.metas.get(d.parentId) : null;
    if (!parent) { this.update(meta, { resumeAt: undefined }); return; }
    const cfg = this.config();
    if (!cfg.enabled) { this.cancelResume(meta, 'not resumed: delegation is turned off'); return; }
    // The worker cap is full, or the user is talking to the worker: tried again later.
    if (this.activeWorkers(parent.id).length >= cfg.maxWorkers || this.busy(id)) {
      this.update(meta, { resumeAt: this.clock.now() + this.opts.resumeRetryMs });
      this.armResume(meta);
      return;
    }
    const w = this.track(id);
    this.clearIdle(w);
    w.stop = null;
    this.update(meta, {
      status: 'running', runs: (d.runs || 0) + 1, note: 'resumed after the usage limit', resumeAt: undefined,
      autoResumes: (d.autoResumes || 0) + 1, startedAt: this.clock.now(),
    });
    await this.run(meta, RESUME_TEXT, parent);
  }

  // Reports held for a coordinator whose process was stopped: handed over again when it is ready.
  onDropped(id, items) {
    let again = false;
    for (const item of items) {
      for (const workerId of item.from?.workers || []) {
        const m = this.sessions.metas.get(workerId);
        if (!m?.delegation || m.delegation.parentId !== id || !m.delegation.result) continue;
        if (m.delegation.deliveredAt !== null) this.update(m, { deliveredAt: null });
        again = true;
      }
    }
    if (again) this.pendingReady.add(id);
  }

  onRemoved(id, meta) {
    const w = this.live.get(id);
    if (w) { this.clearWait(w); this.clearIdle(w); this.clearResume(w); this.live.delete(id); }
    const box = this.outbox.get(id);
    if (box?.timer) this.clock.clearTimeout(box.timer);
    this.outbox.delete(id);
    this.pendingReady.delete(id);
    this.limited.delete(id);
    this.deferred.delete(id);
    this.sentInTurn.delete(id);
    // A coordinator deleted: its active workers stop and every worker loses the link.
    for (const m of this.workersOf(id)) {
      const active = ACTIVE.has(m.delegation.status);
      if (active) {
        this.track(m.id).stop = 'coordinator';
        if (this.busy(m.id)) void this.sessions.interrupt(m.id).catch(() => {});
      }
      this.clearResume(this.track(m.id));
      this.update(m, {
        parentId: null, resumeAt: undefined,
        ...(active ? { status: 'stopped', note: 'coordinator deleted' } : {}),
        ...(m.delegation.deliveredAt === null ? { deliveredAt: this.clock.now() } : {}),
      });
    }
    // A worker deleted: what it had not sent yet is replaced by the news, so that its coordinator
    // does not wait for a report that will not come.
    for (const b of this.outbox.values()) b.items = b.items.filter((i) => i.workerId !== id);
    const d = meta?.delegation;
    if (d?.parentId && this.sessions.metas.has(d.parentId) && (ACTIVE.has(d.status) || d.deliveredAt === null)) {
      // No "status full=true" for a deleted session: the report is only cut.
      const last = d.result?.text && d.deliveredAt === null ? `\n\nIts last report:\n${d.result.text.slice(0, REPORT_CAP)}` : '';
      this.enqueue(d.parentId, meta, `${this.header(meta, HEADER_STATE.stopped)}\nThe user deleted this worker's session.${last}`, false);
    }
  }

  /**
   * At startup (no CLI process runs yet): workers that were running are marked interrupted and
   * their coordinators will be told, with every report not delivered, once they are ready and idle.
   * Nothing is started here; automatic resumes after a usage limit are armed again.
   */
  reconcile() {
    const now = this.clock.now();
    for (const meta of this.sessions.metas.values()) {
      const d = meta.delegation;
      if (!d) continue;
      let dirty = false;
      if (d.parentId && !this.sessions.metas.has(d.parentId)) { d.parentId = null; dirty = true; }
      if (d.resumeAt && (!d.parentId || d.status !== 'limit')) { delete d.resumeAt; dirty = true; }
      // A manual worker still waiting for the user's answer goes on waiting (it is answerable after the restart).
      if (ACTIVE.has(d.status) && !(meta.provider === MANUAL && meta.manualPending)) {
        Object.assign(d, { status: 'interrupted', note: 'app restarted', deliveredAt: d.parentId ? null : now, updatedAt: now });
        dirty = true;
      }
      if (d.deliveredAt === null && !d.parentId) { d.deliveredAt = now; dirty = true; }
      if (d.deliveredAt === null && d.parentId) this.pendingReady.add(d.parentId);
      if (dirty) this.save(meta);
      // A resume due while the app was closed runs a little after startup, not during it.
      if (d.resumeAt) this.armResume(meta, this.opts.resumeGraceMs);
    }
  }

  dispose() {
    this.disposed = true;
    this.connections?.dispose();
    for (const w of this.live.values()) { this.clearWait(w); this.clearIdle(w); this.clearResume(w); }
    for (const box of this.outbox.values()) if (box.timer) this.clock.clearTimeout(box.timer);
    this.outbox.clear();
  }
}

module.exports = { Orchestrator, PREAMBLE, RESUME_TEXT, MAX_AUTO_RESUMES, hintFor, pickModel, closest, modelLines, slug, clip, ACTIVE, REPORT_CAP };
