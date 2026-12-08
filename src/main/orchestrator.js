'use strict';
// Delegation between agents. A coordinator (a Claude or Codex session) starts workers (sessions of
// any installed CLI) through the agents MCP server (src/main/mcp/agents-mcp.js, POST /v1/agents on
// the UI bridge), talks to them, and gets their reports without polling:
//
//   delegate -> a new session (SessionManager.create) with meta.delegation, its first prompt sent
//               in the background; the tool answers at once with the task id
//   worker turn.end -> its last top-level text is the report (no "done" tool): saved in
//               delegation.result and handed to the coordinator with SessionManager.deliver
//               (idle: a new turn; busy: steer; else when its turn ends)
//   message  -> coordinator to worker (resumes a finished one, D7) or worker to coordinator
//   status / stop
//
// The only durable state is meta.delegation of each worker (persisted with the session): the link
// to the coordinator, the status and the last report with whether it was delivered. Everything
// else here (texts being written, timers, batches) is rebuilt from events and may be lost.
// No Electron dependency: the tests drive it with fake providers and a fake clock.

const crypto = require('crypto');
const { AGENTS_MCP_SCRIPT } = require('./ui-bridge');
const { ALL_TOOLS } = require('./mcp/agents-mcp');

const ACTIVE = new Set(['starting', 'running', 'waiting']);
// CLIs whose sessions can run the agents MCP server (as coordinators, or as workers to reach theirs).
const MCP_CLIS = new Set(['claude', 'codex']);
const CLIS = ['claude', 'codex', 'gemini'];
const REPORT_CAP = 6000;
const MAX_WORKERS = 8;
const DEFAULT_WORKERS = 3;
const DEFAULTS = {
  batchMs: 1500,              // reports to one coordinator within this window go as one message
  waitNoticeMs: 60 * 1000,    // a worker waiting this long for the user is reported (once per wait)
  idleStopMs: 10 * 60 * 1000, // a worker's process is closed this long after its report was delivered
};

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

/** The text a coordinator gets: cut at 6000 characters, with how to read the rest. */
function clip(text, taskId) {
  const t = String(text || '');
  if (t.length <= REPORT_CAP) return t;
  return `${t.slice(0, REPORT_CAP)}\n(truncated: call status with task="${taskId}" and full=true for the whole text)`;
}

/** One CLI's models for the "models" tool: "id (efforts: a, b)", the default first. */
function modelLines(agent, list) {
  if (!list || !list.length) return `${agent}: the CLI did not report its models; omit "model" to use its default.`;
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

/** The hint each CLI gets in its instructions (Claude Code keeps MCP tools behind ToolSearch). */
function hintFor(worker, provider, agents = CLIS) {
  const load = provider === 'claude' ? ' (load them with ToolSearch)' : '';
  const names = agents.map((a) => a[0].toUpperCase() + a.slice(1)).join(', ') || 'none installed';
  return worker
    ? `You are a worker agent started by another agent (your coordinator); your final message of each turn is your report to it. To ask it something you cannot proceed without, use the agents MCP tool "message" with to="parent"${load} and end your turn.`
    : `The agents MCP tools (delegate, message, status, stop, models)${load} start other agents (${names}) as workers on self-contained tasks; their reports arrive on their own as messages starting with "[agent". Each worker uses the user's subscription quota: delegate only when it pays off.`;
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
   * @param {{ get: (provider: string) => Promise<object[]|null>, note: (provider: string, models: object[]) => void }} [o.models]  model-catalog.js
   * @param {{ now: () => number, setTimeout: Function, clearTimeout: Function }} [o.clock]
   * @param {Partial<typeof DEFAULTS>} [o.options]
   */
  constructor({ sessions, uiBridge, getSettings, createWorktree, discardWorktree, availableAgents, models, clock, options }) {
    this.sessions = sessions;
    this.uiBridge = uiBridge || null;
    this.getSettings = getSettings || (() => ({}));
    this.createWorktree = createWorktree || null;
    this.discardWorktree = discardWorktree || (async () => {});
    this.availableAgents = availableAgents || (() => CLIS);
    this.models = models || null; // what each CLI offers to the account; null: models are not checked
    this.clock = clock || { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };
    this.opts = { ...DEFAULTS, ...(options || {}) };
    this.live = new Map();         // worker id -> what is known of its current turn (track())
    this.outbox = new Map();       // coordinator id -> { items: [{ workerId, text, report }], timer }
    this.pendingReady = new Set(); // coordinators with reports to hand over once they are ready and idle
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
   * How this session's CLI spawns the agents MCP server (SessionManager.ensureProvider), or null:
   * delegation off, a CLI without MCP, or no bridge. Coordinators get the four tools, workers
   * only `message` (depth 1, D9).
   */
  async agentsServerSpec(id) {
    const meta = this.sessions.metas.get(id);
    const cfg = this.config();
    if (!meta || !this.uiBridge || !cfg.enabled || !MCP_CLIS.has(meta.provider)) return null;
    const worker = !!meta.delegation;
    const tools = worker ? ['message'] : ALL_TOOLS;
    const agents = await this.agents();
    await this.uiBridge.start();
    const spec = this.uiBridge.mcpServerSpec(id, AGENTS_MCP_SCRIPT, {
      MW_AGENTS_TOOLS: tools.join(','), MW_AGENTS_AGENTS: agents.join(','), MW_AGENTS_MAX: String(cfg.maxWorkers),
    });
    return { ...spec, tools, hint: hintFor(worker, meta.provider, agents) };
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

  track(id) {
    let w = this.live.get(id);
    if (!w) {
      w = { text: '', blocks: new Map(), stop: null, waiting: new Map(), waitTimer: null, waitNotified: false, idleTimer: null };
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
    const agent = String(args.agent || '').trim().toLowerCase();
    const agents = await this.agents();
    if (!agents.includes(agent)) return fail(`agent "${agent}" is not available. Installed: ${agents.join(', ') || 'none'}.`);
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return fail('prompt is required: the whole task, self-contained.');
    if (args.workspace !== undefined && args.workspace !== 'shared' && args.workspace !== 'worktree') return fail('workspace must be "shared" or "worktree".');
    // Checked against what the CLI offers to this account, so a wrong name fails here, with the
    // valid ones, instead of in the worker's first turn.
    const picked = pickModel(agent, await this.modelsOf(agent), args.model, args.effort);
    if (picked.error) return fail(picked.error);
    // Model and effort go to the CLI as arguments: names only.
    for (const k of ['model', 'effort']) {
      if (picked[k] && !NAME_RE.test(picked[k])) return fail(`invalid ${k}: "${picked[k]}".`);
    }
    if (this.activeWorkers(parent.id).length >= cfg.maxWorkers) return fail(this.limitText(this.activeWorkers(parent.id), cfg.maxWorkers));
    const workspace = args.workspace === 'worktree' ? 'worktree' : 'shared';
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
    if (active.length >= cfg.maxWorkers) {
      if (wt) await this.discardWorktree(wt).catch(() => {});
      return fail(this.limitText(active, cfg.maxWorkers));
    }
    const now = this.clock.now();
    let meta;
    try {
      meta = this.sessions.create({
        provider: agent, cwd: wt ? wt.cwd : parent.cwd, title,
        model: picked.model || undefined, effort: picked.effort || undefined,
        permissionMode: parent.permissionMode, // D10: the worker asks the user as its coordinator would
        ...(wt ? { worktree: { path: wt.path, branch: wt.branch, base: wt.base, newBranch: wt.newBranch, repo: wt.repo, from: parent.worktree?.from || parent.cwd, createdAt: now } } : {}),
        delegation: { parentId: parent.id, taskId, status: 'starting', workspace, createdAt: now, updatedAt: now, startedAt: now, runs: 1 },
      }, { id });
    } catch (e) {
      if (wt) await this.discardWorktree(wt).catch(() => {});
      return fail(e.message);
    }
    this.track(meta.id);
    this.emitUpdate(meta);
    // In the background: the CLI may take seconds to start, the coordinator goes on meanwhile.
    void this.run(meta, `${PREAMBLE}\n${prompt}`, parent);
    return ok(JSON.stringify({
      task: taskId, agent, status: 'started', ...(wt ? { workspace: 'worktree', branch: wt.branch, path: wt.cwd } : {}),
      note: `Do not poll: the report arrives as a message starting with "[agent ${taskId}".`,
    }));
  }

  /** Sends a prompt to the worker for a new run; a failure to start becomes a failed report. */
  async run(meta, text, parent) {
    try {
      await this.sessions.deliver(meta.id, text, { origin: 'agent', from: this.ref(parent) });
    } catch (e) {
      if (this.sessions.metas.get(meta.id) === meta && ACTIVE.has(meta.delegation.status)) {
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
      this.update(worker, { runs: (d.runs || 0) + 1, status: 'running', note: undefined, startedAt: this.clock.now() });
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

  async listModels(caller, args) {
    if (caller.delegation) return fail('workers cannot delegate (depth limit 1).');
    const agents = await this.agents();
    const asked = String(args.agent || '').trim().toLowerCase();
    if (asked && !agents.includes(asked)) return fail(`agent "${asked}" is not available. Installed: ${agents.join(', ') || 'none'}.`);
    const out = [];
    for (const a of asked ? [asked] : agents) out.push(modelLines(a, await this.modelsOf(a)));
    return ok(out.join('\n\n') || 'No agent is installed.');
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
        return `${d.taskId} · ${m.provider} · ${d.status}${pending} · ${m.title} · ${age(now - d.createdAt)}`;
      }).join('\n'));
    }
    const worker = this.findWorker(caller.id, args.task);
    if (!worker) return fail(this.unknownTask(caller.id, args.task));
    const d = worker.delegation;
    const model = worker.resolvedModel || (worker.model && worker.model !== 'default' ? worker.model : null);
    const lines = [
      `task ${d.taskId} · ${worker.provider}${model ? ` (${model})` : ''} · ${d.status} · runs ${d.runs || 0} · ${d.workspace}${worker.worktree ? ` (branch ${worker.worktree.branch}, ${worker.cwd})` : ''}`,
      `title: ${worker.title}`,
    ];
    if (d.note) lines.push(`note: ${d.note}`);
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
    if (!ACTIVE.has(d.status)) return ok(`Worker ${d.taskId} is not running (${d.status}). Nothing to stop.`);
    await this.halt(worker, 'coordinator');
    return ok(`Stopping worker ${d.taskId}. It can be resumed later with message.`);
  }

  /** The user's "Parar" in the app: the coordinator is told the worker was stopped by the user. */
  async userStop(id) {
    const worker = this.sessions.metas.get(id);
    if (!worker?.delegation) throw new Error('Esta sessão não foi delegada por outro agente.');
    if (!ACTIVE.has(worker.delegation.status)) return false;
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
    return `${this.header(meta, state)}\n${clip(d.result?.text || '', d.taskId)}`;
  }

  /** The run ended: the report is saved as not delivered, then handed to the coordinator. */
  finish(meta, status, text, isError, { notify = true, note } = {}) {
    const now = this.clock.now();
    this.clearWait(this.track(meta.id));
    const parentId = meta.delegation.parentId;
    const tell = notify && !!parentId && this.sessions.metas.has(parentId);
    this.update(meta, { status, note, result: { text: String(text || ''), isError: !!isError, at: now }, deliveredAt: tell ? null : now });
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
    if (!box.timer) box.timer = this.clock.setTimeout(() => { void this.flushOutbox(parentId); }, this.opts.batchMs);
  }

  async flushOutbox(parentId) {
    const box = this.outbox.get(parentId);
    if (!box || this.disposed) return;
    this.outbox.delete(parentId);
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
    const queued = new Set((this.outbox.get(parentId)?.items || []).filter((i) => i.report).map((i) => i.workerId));
    for (const m of this.workersOf(parentId)) {
      if (m.delegation.deliveredAt !== null || queued.has(m.id) || ACTIVE.has(m.delegation.status)) continue;
      this.enqueue(parentId, m, this.reportFor(m), true);
    }
  }

  // ---- what happens in the sessions -----------------------------------------------------------

  onEvent(id, ev) {
    if (this.disposed) return;
    switch (ev.kind) {
      case 'raw': case 'log': case 'delegation.update': return;
      case 'session.removed': this.onRemoved(id, ev.meta); return;
      case 'held.dropped': this.onDropped(id, ev.items || []); return;
      default:
    }
    const meta = this.sessions.metas.get(id);
    if (!meta) return;
    if (ev.kind === 'status' && ev.state === 'ready' && this.pendingReady.has(id)) {
      // After the provider has finished what it does around 'ready' (it may be ending a turn).
      this.clock.setTimeout(() => { if (this.pendingReady.has(id)) this.deliverPending(id); }, 0);
    }
    // Every CLI reports its models when it starts: the freshest list there is.
    if (ev.kind === 'info' && Array.isArray(ev.models) && this.models) {
      try { this.models.note(meta.provider, ev.models); } catch { /* the catalog is a convenience */ }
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
        this.clearIdle(w);
        if (d.status === 'starting') this.update(meta, { status: 'running' });
        // A stop asked while the CLI was starting (halt): the run already ended as stopped.
        if (w.stop && !ACTIVE.has(d.status)) void this.sessions.interrupt(meta.id).catch(() => {});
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
    // Not a run of the coordinator's (the user wrote in a finished worker, or a stopped start).
    if (!ACTIVE.has(d.status)) { this.scheduleIdle(meta); return; }
    if (stop === 'coordinator') return this.finish(meta, 'stopped', text || '(stopped before its final message)', false, { notify: false });
    if (ev.limitReached) {
      const at = ev.limitReached.resetsAt;
      const when = at ? `resets ${localTime(at)}` : undefined;
      return this.finish(meta, 'limit', `The turn was refused by the usage limit of the user's ${meta.provider} subscription${when ? ` (${when})` : ''}.${text ? `\n\nLast message:\n${text}` : ''}`, true, { note: when });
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
    if (w) { this.clearWait(w); this.clearIdle(w); this.live.delete(id); }
    const box = this.outbox.get(id);
    if (box?.timer) this.clock.clearTimeout(box.timer);
    this.outbox.delete(id);
    this.pendingReady.delete(id);
    // A coordinator deleted: its active workers stop and every worker loses the link.
    for (const m of this.workersOf(id)) {
      const active = ACTIVE.has(m.delegation.status);
      if (active) {
        this.track(m.id).stop = 'coordinator';
        if (this.busy(m.id)) void this.sessions.interrupt(m.id).catch(() => {});
      }
      this.update(m, {
        parentId: null,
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
   * Nothing is started here.
   */
  reconcile() {
    const now = this.clock.now();
    for (const meta of this.sessions.metas.values()) {
      const d = meta.delegation;
      if (!d) continue;
      let dirty = false;
      if (d.parentId && !this.sessions.metas.has(d.parentId)) { d.parentId = null; dirty = true; }
      if (ACTIVE.has(d.status)) {
        Object.assign(d, { status: 'interrupted', note: 'app restarted', deliveredAt: d.parentId ? null : now, updatedAt: now });
        dirty = true;
      }
      if (d.deliveredAt === null && !d.parentId) { d.deliveredAt = now; dirty = true; }
      if (d.deliveredAt === null && d.parentId) this.pendingReady.add(d.parentId);
      if (dirty) this.save(meta);
    }
  }

  dispose() {
    this.disposed = true;
    for (const w of this.live.values()) { this.clearWait(w); this.clearIdle(w); }
    for (const box of this.outbox.values()) if (box.timer) this.clock.clearTimeout(box.timer);
    this.outbox.clear();
  }
}

module.exports = { Orchestrator, PREAMBLE, hintFor, pickModel, closest, modelLines, slug, clip, ACTIVE, REPORT_CAP };
