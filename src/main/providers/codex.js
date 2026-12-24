'use strict';
// Codex adapter: drives the official `codex` CLI through `codex app-server`,
// the JSON-RPC protocol the Codex IDE extensions use, logged in with ChatGPT.
//
// Client -> server requests used: initialize, account/read, account/rateLimits/read,
//   model/list, thread/start, thread/resume, turn/start, turn/steer, turn/interrupt,
//   windowsSandbox/readiness, windowsSandbox/setupStart, thread/backgroundTerminals/{list,terminate}
// Server -> client requests answered: command/file-change/permission approvals,
//   tool user input, MCP elicitation.

const { BaseProvider, toolKind } = require('./base');
const { statusDetails } = require('../mcp/status-details');
const attach = require('../attachments');
const toolImages = require('../tool-images');
const { imageGenerationResult } = require('../codex-generated-images');
const TMC = require('../tool-modes/codex');
const toolModes = require('../tool-modes');
const { codexResetAt, codexIsUsageLimit } = require('../limit-reset');
const { codexReading } = require('../token-ledger');

function toolResultText(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : JSON.stringify(content ?? []);
  return content.map((block) => {
    if (typeof block?.text === 'string') return block.text;
    if (['image', 'inputImage', 'input_image'].includes(block?.type)) return '[imagem]';
    if (block?.type === 'resource' && block.resource?.blob) return '[recurso]';
    return JSON.stringify(block);
  }).join('\n');
}
const { instructions: openUiInstructions } = require('./openui-instructions.json');
const BACKGROUND_POLL_MS = 2000;
const AGENT_STATUS = {
  pendingInit: 'pending', running: 'running', completed: 'completed', errored: 'failed',
  interrupted: 'stopped', shutdown: 'stopped', notFound: 'lost',
};

// UI permission mode -> Codex approval policy + sandbox.
const MODES = {
  ask: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  acceptEdits: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  auto: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  plan: { approvalPolicy: 'on-request', sandbox: 'read-only' },
  bypass: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
};

// Codex MCP states -> the app's common vocabulary:
// connected | pending | needs-auth | failed | disabled | cancelled | idle | unknown
function codexMcpStatus(runtime, s = {}, fromEvents) {
  const map = { connected: 'connected', ready: 'connected', starting: 'pending', notStarted: 'idle', authenticationRequired: 'needs-auth', failed: 'failed', cancelled: 'cancelled', disabled: 'disabled' };
  if (runtime && map[runtime]) return map[runtime];
  if (fromEvents && map[fromEvents]) return map[fromEvents];
  if (s.authStatus === 'notLoggedIn') return 'needs-auth';
  if (s.toolsError) return 'failed';
  if (s.tools && Object.keys(s.tools).length) return 'connected';
  return 'idle';
}

function sandboxPolicy(mode, cwd) {
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (mode === 'read-only') return { type: 'readOnly', networkAccess: false };
  // The thread's cwd is always writable; writableRoots only lists *extra* roots.
  void cwd;
  return { type: 'workspaceWrite', writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

// turn/start input: images as `localImage` items (the CLI reads and encodes them), every other
// file as a path in the text for the agent to open with its tools.
function userInput(text, attachments) {
  const files = attachments || [];
  const images = files.filter((f) => attach.INLINE_IMAGE.has(f.mime));
  const body = attach.joinText(text, attach.pathsBlock(files.filter((f) => !images.includes(f))));
  const input = body || !images.length ? [{ type: 'text', text: body, text_elements: [] }] : [];
  for (const f of images) input.push({ type: 'localImage', path: f.path });
  return input;
}

const inputText = (input) => (input || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

function agentItemActivity(item, done) {
  let label;
  let detail;
  switch (item.type) {
    case 'commandExecution': label = 'Shell'; detail = item.command; break;
    case 'fileChange': label = 'Editar arquivos'; detail = (item.changes || []).map((change) => change.path).join('\n'); break;
    case 'imageView': label = 'Ver imagem'; detail = item.path; break;
    case 'webSearch': label = 'Buscar na web'; detail = item.query; break;
    case 'mcpToolCall': label = `${item.server}.${item.tool}`; break;
    case 'dynamicToolCall': label = item.tool; break;
    case 'agentMessage': label = 'Mensagem'; detail = item.text || undefined; break;
    case 'plan': label = 'Plano'; detail = item.text || undefined; break;
    case 'contextCompaction': label = 'Compactar contexto'; break;
    default: return null;
  }
  const stopped = ['interrupted', 'declined'].includes(item.status);
  const failed = item.status === 'failed' || !!item.error || item.success === false || (item.exitCode != null && item.exitCode !== 0);
  return {
    id: item.id, label, detail: typeof detail === 'string' ? detail.slice(0, 4000) : undefined,
    status: !done ? 'running' : stopped ? 'stopped' : failed ? 'failed' : 'completed',
  };
}

class CodexProvider extends BaseProvider {
  constructor(meta, options) {
    super(meta, options);
    this.seq = 0;
    this.pending = new Map();      // rpc id -> { resolve, reject, timer, method }
    this.serverRequests = new Map(); // rpc id (as string) -> { method, params }
    this.items = new Map();        // itemId -> item
    this.agents = new Map();       // child thread ID -> observation state
    this.threadId = meta.nativeId || null;
    this.turnId = null;
    this.steers = new Set();       // accepted steers not yet in the conversation
    this.contextWindow = null;
    this.rateLimits = null;
    this.backgroundTerminals = new Map();
    this.backgroundStops = new Set();
    this.backgroundRevision = 0;
    this.backgroundPoll = null;
    this.backgroundRefresh = null;
    this.backgroundRefreshRequested = false;
    // Tool Execution Mode (see tool-modes/codex.js). cells: `exec` executions (Code Mode) by
    // call id; openCell: the one whose tool calls are arriving now.
    this.tm = {
      requested: meta.toolMode || 'auto', model: null, effective: null, source: null, launchedArgs: [],
      rawEvents: false, rolloutPath: null, cliVersion: null, tail: null, cells: new Map(), openCell: null, needsRestart: false, respawned: false,
    };
  }

  /** Model the next turn runs with: the session's choice, or the one the thread resolved. */
  toolModeModel() {
    if (this.meta.model && this.meta.model !== 'default') return this.meta.model;
    return this.tm.model || this.meta.resolvedModel || null;
  }

  toolModeArgs() { return TMC.launchArgs(this.tm.requested, this.toolModeModel()); }

  rpc(method, params = {}, timeoutMs = 60000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout em ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        const request = { jsonrpc: '2.0', id, method, params };
        const shown = params.config?.developer_instructions
          ? { ...request, params: { ...params, config: { ...params.config, developer_instructions: '[instruções]' } } }
          : undefined;
        this.writeLine(this.proc, request, shown);
      } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this.writeLine(this.proc, msg);
  }

  reply(id, result) { this.writeLine(this.proc, { jsonrpc: '2.0', id, result }); }
  replyError(id, message) { this.writeLine(this.proc, { jsonrpc: '2.0', id, error: { code: -32601, message } }); }

  async start() {
    if (this.alive() && this.threadId) return;
    this.status('starting', 'Iniciando codex app-server…');
    if (!this.alive()) {
      this.tm.launchedArgs = this.toolModeArgs();
      this.proc = this.spawnProcess(['app-server', ...this.uiServerArgs(), ...this.tm.launchedArgs], {
        onlyCurrent: true,
        showIncoming: (msg) => msg?.id != null && !msg.method && (msg.result?.config || this.pending.get(msg.id)?.method === 'config/read')
          ? JSON.stringify({ id: msg.id, method: 'config/read', status: msg.error ? 'error' : 'ok' })
          : null,
        onLine: (msg) => this.onMessage(msg),
        onExit: (code) => this.onExit(code),
      });
      const init = await this.rpc('initialize', {
        clientInfo: { name: 'meu_workspace', title: 'Meu Workspace', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      this.notify('initialized');
      this.event('info', { userAgent: init.userAgent, codexHome: init.codexHome, platform: init.platformOs });
      // userAgent: "<client>/<codex version> (...)".
      this.tm.cliVersion = this.checkCliVersion(init.userAgent).installed || this.tm.cliVersion;
      const [acct, limits, models, sandbox] = await Promise.allSettled([
        this.rpc('account/read', {}),
        this.rpc('account/rateLimits/read', {}),
        this.rpc('model/list', {}),
        process.platform === 'win32' ? this.rpc('windowsSandbox/readiness', {}, 15000) : Promise.resolve(null),
      ]);
      if (acct.status === 'fulfilled' && acct.value) {
        const a = acct.value.account;
        this.event('info', { account: a ? { email: a.email, plan: a.planType, type: a.type, workspace: a.workspaceName } : null, requiresAuth: acct.value.requiresOpenaiAuth });
        if (!a) this.event('notice', { level: 'error', text: 'Codex não está logado. Rode `codex login` no terminal e entre com sua conta ChatGPT.' });
      }
      if (limits.status === 'fulfilled') this.emitLimits(limits.value.rateLimits, limits.value);
      if (models.status === 'fulfilled') {
        const list = (models.value.data || []).filter((m) => !m.hidden);
        this.event('info', {
          models: list.map((m) => ({
            id: m.model, label: m.displayName, description: m.description, isDefault: m.isDefault,
            efforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort,
          })),
        });
      }
      if (sandbox.status === 'fulfilled' && sandbox.value) {
        this.event('info', { windowsSandbox: sandbox.value.status });
        this.log('info', `windows sandbox: ${JSON.stringify(sandbox.value.status)}`);
      }
    }
    const mode = MODES[this.meta.permissionMode] || MODES.ask;
    const common = {
      cwd: this.meta.cwd,
      approvalPolicy: mode.approvalPolicy,
      sandbox: mode.sandbox,
      ...(this.meta.model && this.meta.model !== 'default' ? { model: this.meta.model } : {}),
      ...await this.openUiConfig(),
    };
    let res;
    if (this.threadId && this.meta.forkOnResume) {
      // The original thread is active elsewhere: continue in a fork, leaving it untouched.
      try {
        const from = this.threadId;
        res = await this.rpc('thread/fork', { threadId: from, ...common, excludeTurns: true });
        this.meta.forkOnResume = false;
        this.event('notice', { level: 'info', text: `Continuando numa cópia (fork) da thread ${from} — a original segue intacta.` });
      } catch (e) {
        this.event('notice', { level: 'warn', text: `Não foi possível criar a cópia da thread ${this.threadId}: ${e.message}. Tentando retomar a original.` });
      }
    }
    if (this.threadId && !res) {
      try {
        res = await this.rpc('thread/resume', { threadId: this.threadId, ...common, excludeTurns: true });
      } catch (e) {
        if (this.meta.imported?.transferredFrom) throw e;
        this.event('notice', { level: 'warn', text: `Não foi possível retomar a thread ${this.threadId}: ${e.message}. Iniciando nova thread.` });
        this.threadId = null;
      }
    }
    // experimentalRawEvents: the exposed tools and each Code Mode `exec` cell arrive as raw
    // items (thread/start only; resumed threads go without, see tool-modes/codex.js).
    this.tm.rawEvents = false;
    if (!res) { res = await this.rpc('thread/start', { ...common, experimentalRawEvents: true }); this.tm.rawEvents = true; }
    this.threadId = res.thread.id;
    this.tm.model = res.model || this.tm.model;
    this.tm.rolloutPath = res.thread.path || null;
    this.emitToolMode();
    if (!this.tm.rawEvents) this.readRolloutToolMode(true);
    else if (!this.tm.respawned && this.toolModeArgs().join(' ') !== this.tm.launchedArgs.join(' ')) {
      // The default model is only known now and needs other flags: restart before any turn.
      this.tm.respawned = true;
      this.log('info', `modo de execução: reiniciando o app-server com ${this.toolModeArgs().join(' ') || 'sem flags'} para ${this.tm.model}`);
      this.threadId = null;
      await this.restartProcess();
      return;
    }
    this.meta.nativeId = this.threadId;
    this.event('info', {
      nativeId: this.threadId, model: res.model, cwd: res.cwd, provider: res.modelProvider,
      reasoningEffort: res.reasoningEffort, approvalPolicy: res.approvalPolicy, sandbox: res.sandbox,
      instructionSources: res.instructionSources, serviceTier: res.serviceTier,
    });
    this.status('ready', 'Pronto');
    this.refreshMcp().catch((e) => this.log('debug', `mcpServerStatus/list: ${e.message}`));
  }

  async openUiConfig() {
    try {
      const { config } = await this.rpc('config/read', { cwd: this.meta.cwd }, 5000);
      const current = config?.developer_instructions;
      const hint = this.options.agentsServer?.hint;
      const instructions = [typeof current === 'string' ? current : '', openUiInstructions, hint || ''].filter(Boolean).join('\n\n');
      // Override only this key for the thread. The model prompt and config files stay native.
      return { config: { developer_instructions: instructions } };
    } catch {
      this.log('warn', 'Configuração de instruções do Codex indisponível. OpenUI não foi adicionado ao prompt.', 'openui');
      return {};
    }
  }

  // Process-level overrides register workspace_ui (ask_user), the knowledge base and the agents
  // (delegation) server.
  uiServerArgs() {
    const str = (s) => (String(s).includes("'") ? JSON.stringify(String(s)) : `'${s}'`);
    const server = (name, spec, toolTimeoutSec) => {
      if (!spec) return [];
      const env = Object.entries(spec.env || {}).map(([k, v]) => `${k}=${str(v)}`).join(', ');
      const base = `mcp_servers.${name}`;
      return [
        '-c', `${base}.command=${str(spec.command)}`,
        '-c', `${base}.args=[${(spec.args || []).map(str).join(', ')}]`,
        '-c', `${base}.env={ ${env} }`,
        '-c', `${base}.startup_timeout_sec=30`,
        '-c', `${base}.tool_timeout_sec=${toolTimeoutSec}`,
      ];
    };
    return [
      ...server('workspace_ui', this.options.uiServer, 6 * 3600),
      ...server('kb', this.options.kbServer, 120),
      ...server('agents', this.options.agentsServer, 120),
    ];
  }

  onExit(code) {
    this.settleSteers(false);
    this.clearBackgroundPoll();
    this.agents.clear();
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('processo encerrado')); }
    this.pending.clear();
    if (this.busy) {
      this.busy = false;
      this.event('turn.end', { turnId: this.turnId, isError: true, error: `app-server encerrou (code=${code})` });
    }
    if (!this.disposed && !this.restarting) this.status('stopped', `app-server encerrado (code=${code}). Será reiniciado no próximo envio.`);
  }

  async dispose() {
    this.settleSteers(false);
    this.clearBackgroundPoll();
    await super.dispose();
  }

  clearBackgroundPoll() {
    clearTimeout(this.backgroundPoll);
    this.backgroundPoll = null;
    this.backgroundRefreshRequested = false;
    this.backgroundTerminals.clear();
    this.backgroundRevision++;
  }

  refreshBackgroundTerminals() {
    if (this.disposed || !this.alive() || !this.threadId) return;
    clearTimeout(this.backgroundPoll);
    this.backgroundPoll = null;
    this.backgroundRefreshRequested = true;
    if (!this.backgroundRefresh) {
      this.backgroundRefresh = this.pollBackgroundTerminals().finally(() => {
        this.backgroundRefresh = null;
        if (this.backgroundRefreshRequested) return this.refreshBackgroundTerminals();
        if (!this.disposed && this.alive() && this.backgroundTerminals.size) {
          this.backgroundPoll = setTimeout(() => this.refreshBackgroundTerminals(), BACKGROUND_POLL_MS);
          this.backgroundPoll.unref();
        }
      });
    }
    return this.backgroundRefresh;
  }

  async pollBackgroundTerminals() {
    while (this.backgroundRefreshRequested) {
      this.backgroundRefreshRequested = false;
      if (this.backgroundStops.size) continue;
      const { proc, threadId, backgroundRevision } = this;
      const isCurrent = () => !this.disposed && this.alive() && this.proc === proc && this.threadId === threadId && this.backgroundRevision === backgroundRevision;
      try {
        const terminals = new Map();
        let cursor;
        do {
          const page = await this.rpc('thread/backgroundTerminals/list', { threadId, ...(cursor == null ? {} : { cursor }) }, 10000);
          if (!isCurrent()) break;
          for (const terminal of page.data) terminals.set(terminal.processId, terminal);
          cursor = page.nextCursor;
        } while (cursor != null);
        // A stop in flight must publish its final status before a list can remove it.
        if (!isCurrent()) continue;
        this.applyBackgroundTerminals(terminals);
      } catch (e) {
        if (isCurrent()) this.log('debug', `thread/backgroundTerminals/list: ${e.message}`);
      }
    }
  }

  applyBackgroundTerminals(terminals) {
    const tasks = [];
    for (const [taskId, terminal] of terminals) {
      const { itemId: toolId, command, cpuPercent, rssKb, osPid } = terminal;
      const shortCommand = command.replace(/\s+/g, ' ').trim();
      const description = shortCommand.length > 140 ? `${shortCommand.slice(0, 139)}…` : shortCommand || 'Comando em background';
      const task = { taskId, taskType: 'local_bash', description };
      if (!this.backgroundTerminals.has(taskId)) this.event('bg.start', { ...task, toolId, backgrounded: true });
      this.event('bg.update', { taskId, stats: { cpuPercent, rssKb, osPid } });
      tasks.push(task);
    }
    for (const [taskId, { itemId: toolId }] of this.backgroundTerminals) {
      if (terminals.has(taskId)) continue;
      const item = this.items.get(toolId);
      if (item?.exitCode != null) this.event('bg.end', { taskId, toolId, status: item.exitCode === 0 ? 'completed' : 'failed' });
    }
    this.backgroundTerminals = terminals;
    this.event('bg.list', { tasks });
  }

  async stopTask(taskId) {
    if (!taskId) throw new Error('Tarefa não informada.');
    if (this.disposed || !this.alive() || !this.threadId) throw new Error('O processo do Codex não está em execução.');
    if (this.backgroundStops.has(taskId)) throw new Error('Esta tarefa já está sendo parada.');
    const { proc, threadId } = this;
    this.backgroundStops.add(taskId);
    this.backgroundRevision++;
    try {
      const { terminated } = await this.rpc('thread/backgroundTerminals/terminate', { threadId, processId: taskId }, 10000);
      if (!terminated) throw new Error('Não foi possível parar a tarefa em background. Ela pode já ter terminado.');
      if (!this.disposed && this.proc === proc && this.threadId === threadId) {
        const toolId = this.backgroundTerminals.get(taskId)?.itemId;
        this.backgroundTerminals.delete(taskId);
        this.event('bg.end', { taskId, toolId, status: 'stopped' });
      }
    } finally {
      this.backgroundStops.delete(taskId);
      if (this.proc === proc && this.threadId === threadId) await this.refreshBackgroundTerminals();
    }
  }

  async send(text, attachments = []) {
    if (this.tm.needsRestart && this.alive()) await this.restartProcess();
    if (!this.alive() || !this.threadId) await this.start();
    this.busy = true;
    this.turnPermissionMode = this.meta.permissionMode;
    const mode = MODES[this.turnPermissionMode] || MODES.ask;
    this.status('running', 'Enviando mensagem…');
    const params = {
      threadId: this.threadId,
      input: userInput(text, attachments),
      approvalPolicy: mode.approvalPolicy,
      sandboxPolicy: sandboxPolicy(mode.sandbox, this.meta.cwd),
      summary: 'detailed',
    };
    if (this.meta.model && this.meta.model !== 'default') params.model = this.meta.model;
    if (this.meta.effort && this.meta.effort !== 'default') params.effort = this.meta.effort;
    // Until turn/start answers, `turnId` still names the previous turn: steer() waits on this.
    const starting = this.rpc('turn/start', params);
    this.turnStarting = starting;
    try {
      const res = await starting;
      this.turnId = res.turn?.id || this.turnId;
    } catch (e) {
      this.busy = false;
      this.turnPermissionMode = null;
      this.event('notice', { level: 'error', text: `turn/start falhou: ${e.message}` });
      this.event('turn.end', { isError: true, error: e.message });
      this.status('ready', 'Pronto');
    } finally {
      if (this.turnStarting === starting) this.turnStarting = null;
    }
  }

  // Redirect the running turn with Codex's native turn/steer: the input joins the active turn
  // (the model sees it at its next step) without interrupting it. `expectedTurnId` makes the
  // server refuse if that turn already ended; then the message starts a new turn instead.
  // Returns { mode: 'steered' | 'started' }; throws when the turn can't take input (e.g. a
  // review or compaction turn: CodexErrorInfo.activeTurnNotSteerable).
  async steer(text, attachments = []) {
    if (this.turnStarting) await this.turnStarting.catch(() => {});
    if (!this.alive() || !this.threadId || !this.busy || !this.turnId) {
      await this.send(text, attachments);
      return { mode: 'started' };
    }
    const turnId = this.turnId;
    // Accepted is not received: interrupting a turn that waits for an approval drops the input.
    // It is in the conversation once its userMessage item shows up.
    const input = userInput(text, attachments);
    const waiting = { text: inputText(input) };
    const consumed = new Promise((resolve) => { waiting.settle = resolve; });
    this.steers.add(waiting);
    try {
      const res = await this.rpc('turn/steer', { threadId: this.threadId, input, expectedTurnId: turnId });
      this.log('info', `turn/steer aceito (turno ${res?.turnId || turnId})`);
      this.status('running', 'Mensagem entregue ao turno em andamento…');
      return { mode: 'steered', turnId: res?.turnId || turnId, consumed };
    } catch (e) {
      this.steers.delete(waiting);
      if (!this.busy) { // the turn finished while the request was in flight
        this.log('info', `turn/steer recusado (${e.message}); o turno já terminou, iniciando um novo`);
        await this.send(text, attachments);
        return { mode: 'started' };
      }
      this.log('warn', `turn/steer falhou: ${e.message}`);
      throw e;
    }
  }

  /** Resolves the steer waiting for `text` (all of them without it) as received or not. */
  settleSteers(received, text) {
    for (const waiting of this.steers) {
      if (text !== undefined && waiting.text !== text) continue;
      this.steers.delete(waiting);
      waiting.settle(received);
      if (text !== undefined) return;
    }
  }

  async interrupt(expectedTurnId) {
    if (!this.alive() || !this.turnId) return;
    if (expectedTurnId && (!this.busy || this.turnId !== expectedTurnId)) return;
    this.status('running', 'Interrompendo…');
    try {
      await this.rpc('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 15000);
    } catch (e) {
      this.log('warn', `interrupt: ${e.message}`);
      if (expectedTurnId) throw e;
    }
  }

  async update(patch) {
    Object.assign(this.meta, patch);
    if (patch.model || patch.effort || patch.permissionMode) {
      this.event('notice', { level: 'info', text: 'Configuração aplicada a partir do próximo turno.' });
    }
    if (patch.toolMode !== undefined) this.tm.requested = patch.toolMode;
    if (patch.toolMode !== undefined || patch.model !== undefined) {
      if (this.alive() && this.toolModeArgs().join(' ') !== this.tm.launchedArgs.join(' ')) {
        this.tm.needsRestart = true;
        this.event('notice', {
          level: 'info',
          text: `Modo de execução "${toolModes.label(this.tm.requested)}": o app-server será reiniciado na próxima mensagem e a thread retomada (feature flags valem para o processo). Threads retomadas não enviam os itens brutos: o agrupamento por execução fica indisponível nesta sessão.`,
        });
      }
      this.emitToolMode();
    }
  }

  async restartProcess() {
    this.tm.needsRestart = false;
    const old = this.proc;
    this.restarting = true;
    this.proc = null;
    if (old && old.exitCode === null && !old.signalCode) {
      await new Promise((resolve) => {
        // Its own 'exit' may come when the new process is already in place.
        const late = setTimeout(() => { this.onExit(null); resolve(); }, 3000);
        old.once('exit', () => { clearTimeout(late); resolve(); });
        try { old.kill(); } catch { /* the timer goes on without it */ }
      });
    }
    this.restarting = false;
    await this.start();
  }

  // ---- Tool Execution Mode -----------------------------------------------------------------

  // Items that run while an `exec` cell is open were called by its JavaScript.
  event(kind, payload = {}) {
    if (kind === 'tool.start' && this.tm?.openCell && !payload.parentToolId && payload.category !== 'program') {
      payload = { ...payload, parentToolId: this.tm.openCell.toolId };
    }
    super.event(kind, payload);
  }

  /** rawResponseItem/completed (threads started with experimentalRawEvents). */
  onRawItem(item) {
    if (item.type === 'additional_tools') {
      const names = TMC.flattenTools(item.tools);
      const c = TMC.classifyExposure(names);
      this.observeToolMode(c.mode, `ferramentas expostas ao modelo: ${names.length} (${c.work.length ? `diretas: ${c.work.slice(0, 6).join(', ')}${c.work.length > 6 ? '…' : ''}` : 'só exec/wait e interação'})`);
      return;
    }
    if (item.type === 'custom_tool_call' && item.name === 'exec') {
      const toolId = `cell:${item.call_id || item.id}`;
      const cell = { toolId, callId: item.call_id, startedAt: Date.now(), yielded: false };
      this.tm.cells.set(item.call_id, cell);
      this.tm.openCell = cell;
      this.observeToolMode(this.tm.effective === 'hybrid' ? 'hybrid' : 'code_only', this.tm.source || 'célula exec (Code Mode) no stream');
      this.event('tool.start', {
        toolId, name: 'exec', category: 'program', title: 'Code Mode · célula exec (JavaScript)',
        input: { code: typeof item.input === 'string' ? item.input : JSON.stringify(item.input ?? '') },
      });
      this.status('tool', 'Executando script (Code Mode)…');
      return;
    }
    if ((item.type === 'custom_tool_call' || item.type === 'function_call') && item.name === 'wait') {
      // `wait` resumes a cell that yielded: its tool calls belong to that cell again.
      const y = [...this.tm.cells.values()].reverse().find((c) => c.yielded);
      if (y) this.tm.openCell = y;
      return;
    }
    if (item.type === 'custom_tool_call_output' || item.type === 'function_call_output') {
      const cell = this.tm.cells.get(item.call_id);
      const target = cell || (this.tm.openCell?.yielded ? this.tm.openCell : null);
      if (!target) return;
      const r = TMC.parseExecOutput(item.output);
      if (r.status === 'running') { target.yielded = true; if (this.tm.openCell === target) this.tm.openCell = null; return; }
      this.closeCell(target, r);
    }
  }

  closeCell(cell, r = {}) {
    this.tm.cells.delete(cell.callId);
    if (this.tm.openCell === cell) this.tm.openCell = null;
    this.event('tool.end', {
      toolId: cell.toolId, output: r.text ? r.text.slice(0, 20000) : (r.first || ''), isError: r.status === 'failed',
      durationMs: r.wallMs ?? Date.now() - cell.startedAt, interrupted: !!r.interrupted,
    });
  }

  /** Exposed tools of a resumed thread, from its rollout file (first call: whole file). */
  async readRolloutToolMode(initial = false) {
    const file = this.tm.rolloutPath;
    if (!file) return;
    try {
      let names = null;
      if (initial || !this.tm.tail) {
        names = await TMC.readRolloutExposure(file);
        this.tm.tail = new TMC.JsonlTail(file);
        try { this.tm.tail.offset = (await require('fs').promises.stat(file)).size; } catch { /* new file */ }
      } else {
        for (const r of await this.tm.tail.read()) if (r?.payload?.type === 'additional_tools') names = TMC.flattenTools(r.payload.tools);
      }
      if (names) {
        const c = TMC.classifyExposure(names);
        this.observeToolMode(c.mode, `rollout da thread: ${names.length} ferramentas expostas (${c.work.length ? `diretas: ${c.work.slice(0, 6).join(', ')}` : 'só exec/wait e interação'})`);
      }
    } catch (e) { this.log('debug', `modo de execução: rollout não lido (${e.message})`); }
  }

  observeToolMode(mode, source) {
    if (this.tm.effective === mode && this.tm.source === source) return;
    this.tm.effective = mode;
    this.tm.source = source;
    this.emitToolMode();
  }

  emitToolMode() {
    const model = this.toolModeModel();
    const caps = TMC.capabilities(model, this.tm.requested);
    const programmatic = this.tm.effective === 'code_only' || this.tm.effective === 'hybrid';
    this.event('toolmode', toolModes.state('codex', {
      requested: this.tm.requested, model, modelLabel: caps.modelLabel, supported: caps.supported,
      predicted: caps.predicted, predictedReason: caps.predictedReason,
      effective: this.tm.effective, effectiveSource: this.tm.source, overriddenBy: caps.overriddenBy || null, notes: caps.notes,
      locked: null,
      grouping: !programmatic ? 'unavailable' : this.tm.rawEvents ? 'exact' : 'unavailable',
      groupingNote: programmatic
        ? (this.tm.rawEvents
          ? 'Cada célula exec (o JavaScript que o modelo escreveu) agrupa as chamadas que ela fez; os itens brutos vêm do app-server (experimentalRawEvents).'
          : 'Thread retomada: o app-server só envia os itens brutos em thread/start, então as chamadas não podem ser agrupadas por célula nesta sessão.')
        : null,
      mechanism: TMC.MECHANISM, cliVersion: this.tm.cliVersion || TMC.catalog().clientVersion,
    }));
  }

  // Full MCP server list for this thread: runtime state, auth, tool count and errors.
  async refreshMcp() {
    if (!this.alive()) return;
    const data = [];
    let cursor = null;
    for (let page = 0; page < 10; page++) {
      const r = await this.rpc('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', ...(this.threadId ? { threadId: this.threadId } : {}), ...(cursor ? { cursor } : {}) }, 20000);
      data.push(...(r.data || []));
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    this.mcpRuntime = this.mcpRuntime || new Map();
    const list = data.map((s) => {
      const fromEvents = this.mcpRuntime.get(s.name);
      return {
        name: s.name,
        ...statusDetails(s, this.options),
        status: codexMcpStatus(s.runtimeStatus, s, fromEvents),
        rawStatus: s.runtimeStatus || fromEvents || null,
        auth: s.authStatus,
        tools: s.tools ? Object.keys(s.tools).length : 0,
        error: s.toolsError || null,
        scope: s.pluginId ? `plugin ${s.pluginId}` : s.httpOrigin ? 'http' : 'config',
        transport: s.httpOrigin ? 'http' : 'stdio',
      };
    });
    this.event('info', { mcpServers: list, mcpUpdatedAt: Date.now() });
    return list;
  }

  async refresh() {
    this.refreshMcp().catch((e) => this.log('debug', `mcpServerStatus/list: ${e.message}`));
    if (!this.alive()) return;
    try {
      const r = await this.rpc('account/rateLimits/read', {}, 20000);
      this.emitLimits(r.rateLimits, r);
    } catch (e) { this.log('debug', `rateLimits: ${e.message}`); }
  }

  async setupSandbox() {
    if (!this.alive()) await this.start();
    this.event('notice', { level: 'info', text: 'Iniciando configuração do sandbox do Windows (pode abrir um prompt do UAC)…' });
    const r = await this.rpc('windowsSandbox/setupStart', { mode: 'elevated', cwd: this.meta.cwd }, 120000);
    this.log('info', `setupStart: ${JSON.stringify(r)}`);
  }

  emitLimits(rl, full) {
    if (!rl) return;
    const merged = { ...(this.rateLimits || {}), ...Object.fromEntries(Object.entries(rl).filter(([, v]) => v != null)) };
    this.rateLimits = merged;
    const label = (w) => {
      if (!w?.windowDurationMins) return 'Janela';
      const m = w.windowDurationMins;
      if (m === 300) return 'Sessão (5 h)';
      if (m === 10080) return 'Semanal';
      if (m % 1440 === 0) return `${m / 1440} dia(s)`;
      if (m % 60 === 0) return `${m / 60} h`;
      return `${m} min`;
    };
    const windows = [];
    if (merged.primary) windows.push({ id: 'primary', label: label(merged.primary), usedPercent: merged.primary.usedPercent, resetsAt: merged.primary.resetsAt ? merged.primary.resetsAt * 1000 : null, windowMs: merged.primary.windowDurationMins ? merged.primary.windowDurationMins * 60e3 : null });
    if (merged.secondary) windows.push({ id: 'secondary', label: label(merged.secondary), usedPercent: merged.secondary.usedPercent, resetsAt: merged.secondary.resetsAt ? merged.secondary.resetsAt * 1000 : null, windowMs: merged.secondary.windowDurationMins ? merged.secondary.windowDurationMins * 60e3 : null });
    this.event('limits', {
      plan: merged.planType, windows,
      credits: merged.credits ? { has: merged.credits.hasCredits, unlimited: merged.credits.unlimited, balance: merged.credits.balance } : null,
      reached: merged.rateLimitReachedType || null,
      allowed: full?.ordinaryUsageAllowed,
    });
  }

  // -------------------------------------------------------------- protocol
  updateAgent(id, fields) {
    const agent = this.agents.get(id);
    if (!agent) return;
    if (fields.status) agent.status = fields.status;
    if (fields.name) agent.name = fields.name;
    if (fields.model) agent.model = fields.model;
    this.event('subagent.update', {
      agent: { id, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null)) },
    });
  }

  discoverAgent(id, fields) {
    if (!id || id === this.threadId) return;
    const existing = this.agents.get(id);
    if (!existing) this.agents.set(id, { watching: false, status: 'pending' });
    this.updateAgent(id, fields);
    if (!existing || fields.status === 'pending' || fields.status === 'running') this.watchAgent(id);
  }

  watchAgent(id) {
    const agent = this.agents.get(id);
    if (agent.watching || agent.retryAt > Date.now() || !this.alive() || this.disposed) return;
    agent.watching = true;
    // Rejoin the child on the same server. No turn is started and no settings are supplied.
    this.rpc('thread/resume', { threadId: id, excludeTurns: true }, 10000).then((result) => {
      if (this.agents.get(id) !== agent) return;
      const child = result.thread;
      this.updateAgent(id, {
        name: child?.agentNickname || child?.name || child?.agentRole,
        model: child?.model || result.model, effort: child?.reasoningEffort || result.reasoningEffort,
        observationError: false,
      });
      void this.readAgentActivity(id, agent);
    }).catch((error) => {
      if (this.agents.get(id) !== agent) return;
      agent.watching = false;
      agent.retryAt = Date.now() + 2000;
      this.updateAgent(id, { observationError: true });
      this.log('debug', `subagente ${id}: ${error.message}`, 'subagentes');
      void this.readAgentActivity(id, agent);
    });
  }

  async readAgentActivity(id, agent) {
    // A fast child can produce items before the live subscription is installed.
    try {
      const page = await this.rpc('thread/items/list', { threadId: id, limit: 30, sortDirection: 'desc' }, 5000);
      if (this.agents.get(id) !== agent) return;
      for (const entry of page.data || []) {
        if (!entry.item?.id || this.items.has(entry.item.id)) continue;
        const activity = agentItemActivity(entry.item, entry.item.status !== 'inProgress');
        if (activity) this.updateAgent(id, { activity: { ...activity, at: entry.completedAtMs ?? entry.startedAtMs ?? 0 } });
      }
    } catch (error) {
      if (this.agents.get(id) === agent) this.log('debug', `histórico do subagente ${id}: ${error.message}`, 'subagentes');
    }
  }

  onAgentLifecycle(item, threadId) {
    const parentId = item.senderThreadId || threadId;
    const parent = this.agents.has(parentId) ? parentId : undefined;
    if (item.type === 'subAgentActivity') {
      const agent = this.agents.get(item.agentThreadId);
      const status = { started: 'running', completed: 'completed', interrupted: 'stopped' }[item.kind];
      // The activity event can arrive before the response to the spawn tool.
      const alreadyFailed = status === 'completed' && ['failed', 'stopped'].includes(agent?.status);
      const staleStart = status === 'running' && ['completed', 'failed', 'stopped', 'lost'].includes(agent?.status);
      this.discoverAgent(item.agentThreadId, {
        parentId: parent, name: agent?.name ? undefined : item.agentPath, model: item.model, effort: item.reasoningEffort,
        status: alreadyFailed || staleStart ? undefined : status,
      });
      return;
    }
    if (item.type !== 'collabAgentToolCall') return;
    const spawn = item.tool === 'spawnAgent';
    const ids = new Set([...(item.receiverThreadIds || []), ...Object.keys(item.agentsStates || {})]);
    for (const id of ids) {
      const state = item.agentsStates?.[id];
      const agent = this.agents.get(id);
      const status = AGENT_STATUS[state?.status];
      const staleSpawn = spawn && ['pending', 'running'].includes(status) && ['completed', 'failed', 'stopped', 'lost'].includes(agent?.status);
      const message = typeof state?.message === 'string' ? state.message.slice(0, 4000) : undefined;
      this.discoverAgent(id, {
        parentId: spawn ? parent : undefined,
        prompt: spawn && typeof item.prompt === 'string' ? item.prompt.slice(0, 4000) : undefined,
        model: spawn && !agent?.model ? item.model : undefined, effort: spawn ? item.reasoningEffort : undefined,
        status: staleSpawn ? undefined : status, summary: status === 'completed' || status === 'failed' ? message : undefined,
      });
    }
  }

  onAgentNotification(id, method, p) {
    switch (method) {
      case 'turn/started':
        return this.updateAgent(id, { status: 'running' });
      case 'turn/completed': {
        const { status, error, durationMs } = p.turn || {};
        return this.updateAgent(id, {
          status: AGENT_STATUS[status] || (status === 'failed' ? 'failed' : undefined),
          summary: error?.message, durationMs,
        });
      }
      case 'thread/status/changed': {
        const status = p.status?.type;
        if (status === 'systemError') return this.updateAgent(id, { status: 'failed' });
        if (status === 'active') return this.updateAgent(id, { status: p.status.activeFlags?.length ? 'waiting' : 'running' });
        return;
      }
      case 'thread/closed': {
        const agent = this.agents.get(id);
        agent.watching = false;
        if (['pending', 'waiting', 'running'].includes(agent.status)) this.updateAgent(id, { status: 'lost' });
        return;
      }
      case 'thread/tokenUsage/updated': {
        const { last, total, modelContextWindow } = p.tokenUsage || {};
        this.event('counters', { key: id, total: codexReading(total), last: codexReading(last) });
        return this.updateAgent(id, {
          contextUsed: last?.totalTokens, contextWindow: modelContextWindow,
          totalTokens: total?.totalTokens, inputTokens: total?.inputTokens, outputTokens: total?.outputTokens,
          cachedTokens: total?.cachedInputTokens, reasoningTokens: total?.reasoningOutputTokens, observationError: false,
        });
      }
      case 'thread/settings/updated':
        return this.updateAgent(id, { model: p.threadSettings?.model, effort: p.threadSettings?.effort });
      case 'item/started':
      case 'item/completed': {
        if (!p.item?.id) return;
        // Approval requests use the regular approval UI and need the originating tool's metadata.
        this.items.set(p.item.id, p.item);
        const activity = agentItemActivity(p.item, method === 'item/completed');
        if (activity) this.updateAgent(id, { activity, observationError: false });
        return;
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
        if (p.itemId && p.delta) this.updateAgent(id, {
          activity: { id: p.itemId, label: method === 'item/plan/delta' ? 'Plano' : 'Mensagem', delta: p.delta },
        });
        return;
      default:
    }
  }

  onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.id != null && !m.method) {
      const p = this.pending.get(m.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
      else p.resolve(m.result);
      return;
    }
    if (m.id != null && m.method) return this.onServerRequest(m);
    if (m.method) return this.onNotification(m.method, m.params || {});
  }

  onServerRequest(m) {
    const { id, method, params = {} } = m;
    const requestId = String(id);
    this.serverRequests.set(requestId, { id, method, params });
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'execCommandApproval': {
        const cmd = params.command || (Array.isArray(params.command) ? params.command.join(' ') : '');
        this.event('permission', {
          requestId, permKind: 'command', toolName: 'Shell', toolId: params.itemId || params.callId,
          title: cmd || 'Executar comando', input: { command: cmd, cwd: params.cwd, actions: params.commandActions },
          reason: params.reason || '',
          options: [
            { id: 'allow', label: 'Permitir', style: 'primary' },
            { id: 'always', label: 'Permitir nesta sessão', style: 'secondary' },
            { id: 'deny', label: 'Negar', style: 'danger' },
            { id: 'abort', label: 'Negar e parar', style: 'danger' },
          ],
        });
        this.status('waiting', 'Aguardando sua aprovação para executar comando');
        return;
      }
      case 'item/fileChange/requestApproval':
      case 'applyPatchApproval': {
        const item = this.items.get(params.itemId);
        this.event('permission', {
          requestId, permKind: 'patch', toolName: 'Edit', toolId: params.itemId,
          title: item?.changes?.map((c) => c.path).join(', ') || 'Aplicar alterações em arquivos',
          input: { changes: item?.changes || params.fileChanges || null, grantRoot: params.grantRoot },
          reason: params.reason || '',
          options: [
            { id: 'allow', label: 'Aplicar', style: 'primary' },
            { id: 'always', label: 'Aplicar nesta sessão', style: 'secondary' },
            { id: 'deny', label: 'Recusar', style: 'danger' },
          ],
        });
        this.status('waiting', 'Aguardando sua aprovação para editar arquivos');
        return;
      }
      case 'item/permissions/requestApproval':
        this.event('permission', {
          requestId, permKind: 'permissions', toolName: 'Permissões', title: 'O agente pede permissões adicionais',
          input: params.permissions, reason: params.reason || '',
          options: [
            { id: 'allow', label: 'Conceder neste turno', style: 'primary' },
            { id: 'always', label: 'Conceder nesta sessão', style: 'secondary' },
            { id: 'deny', label: 'Negar', style: 'danger' },
          ],
        });
        this.status('waiting', 'Aguardando sua aprovação de permissões');
        return;
      case 'item/tool/requestUserInput':
        this.event('permission', {
          requestId, permKind: 'question', toolName: 'Pergunta', title: 'O agente fez uma pergunta',
          questions: (params.questions || []).map((q) => ({ id: q.id, header: q.header, question: q.question, options: q.options || [], secret: q.isSecret, allowOther: q.isOther })),
          options: [{ id: 'allow', label: 'Responder', style: 'primary' }, { id: 'deny', label: 'Pular', style: 'danger' }],
        });
        this.status('waiting', 'Aguardando sua resposta');
        return;
      case 'mcpServer/elicitation/request':
        // An MCP server (or Codex on its behalf) asks the user for structured input:
        // a form described by a JSON schema, or a URL to open. Rendered as an OpenUI form.
        if (params._meta?.codex_approval_kind === 'mcp_tool_call') {
          const m = params._meta;
          if ((params.serverName === 'workspace_ui' && m.tool_name === 'ask_user') || params.serverName === 'kb' || params.serverName === 'agents') {
            // Asking the user a question / using the knowledge base / delegating must not need
            // approval (same as --allowedTools on Claude); workers ask for their own permissions.
            this.reply(id, { action: 'accept', content: {}, _meta: { persist: 'session' } });
            this.serverRequests.delete(requestId);
            this.log('info', `aprovação automática: ${params.serverName}.${m.tool_name}`, 'openui');
            return;
          }
          this.event('permission', {
            requestId, permKind: 'tool', toolName: `MCP ${params.serverName}.${m.tool_name}`,
            title: `${params.serverName}.${m.tool_name}${m.tool_title ? ' — ' + m.tool_title : ''}`,
            input: m.tool_params ?? null, reason: (m.tool_description || '').split('\n')[0].slice(0, 300),
            options: [
              { id: 'allow', label: 'Permitir', style: 'primary' },
              ...((m.persist || []).includes('session') ? [{ id: 'always', label: 'Permitir nesta sessão', style: 'secondary' }] : []),
              { id: 'deny', label: 'Negar', style: 'danger' },
            ],
          });
          this.status('waiting', `Aguardando sua aprovação: MCP ${params.serverName}.${m.tool_name}`);
          return;
        }
        if (params.mode === 'url') {
          this.event('permission', {
            requestId, permKind: 'url', toolName: `MCP ${params.serverName}`, title: params.message || 'Abrir link',
            input: { url: params.url }, reason: '',
            options: [{ id: 'allow', label: 'Abrir e continuar', style: 'primary' }, { id: 'deny', label: 'Recusar', style: 'danger' }],
          });
        } else {
          this.event('permission', {
            requestId, permKind: 'elicitation', toolName: `MCP ${params.serverName}`, title: params.message || 'O servidor MCP pede informações',
            schema: params.requestedSchema || null, input: params._meta || null, reason: '',
            options: [{ id: 'allow', label: 'Enviar', style: 'primary' }, { id: 'deny', label: 'Recusar', style: 'danger' }, { id: 'abort', label: 'Cancelar', style: 'secondary' }],
          });
        }
        this.status('waiting', `Aguardando sua resposta (MCP ${params.serverName})`);
        return;
      default:
        this.log('warn', `requisição do servidor não suportada: ${method}`);
        this.replyError(id, `Meu Workspace não suporta ${method}`);
        this.serverRequests.delete(requestId);
    }
  }

  async respondPermission(requestId, response) {
    const req = this.serverRequests.get(requestId);
    if (!req) return;
    this.serverRequests.delete(requestId);
    const d = response.decision;
    const { id, method, params } = req;
    let result;
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      result = { decision: d === 'allow' ? 'accept' : d === 'always' ? 'acceptForSession' : d === 'abort' ? 'cancel' : 'decline' };
    } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      result = { decision: d === 'allow' ? 'approved' : d === 'always' ? 'approved_for_session' : d === 'abort' ? 'abort' : { denied: { rejection: response.message || 'Negado pelo usuário' } } };
    } else if (method === 'item/permissions/requestApproval') {
      result = d === 'deny' ? { permissions: {}, scope: 'turn' } : { permissions: params.permissions || {}, scope: d === 'always' ? 'session' : 'turn' };
    } else if (method === 'mcpServer/elicitation/request' && params._meta?.codex_approval_kind === 'mcp_tool_call') {
      result = d === 'allow' || d === 'always'
        ? { action: 'accept', content: {}, _meta: d === 'always' ? { persist: 'session' } : null }
        : { action: 'decline', content: null, _meta: null };
    } else if (method === 'mcpServer/elicitation/request') {
      result = d === 'allow'
        ? { action: 'accept', content: params.mode === 'url' ? null : (response.values || {}), _meta: null }
        : { action: d === 'abort' ? 'cancel' : 'decline', content: null, _meta: null };
    } else if (method === 'item/tool/requestUserInput') {
      const answers = {};
      if (d !== 'deny' && response.answers) {
        for (const [k, v] of Object.entries(response.answers)) answers[k] = { answers: Array.isArray(v) ? v : [String(v)] };
      }
      result = { answers };
    } else {
      result = {};
    }
    this.reply(id, result);
    this.event('permission.resolved', { requestId, decision: d });
    this.status('running', d === 'deny' ? 'Recusado, continuando…' : 'Continuando…');
  }

  onNotification(method, p) {
    if (method === 'thread/started') {
      const thread = p.thread;
      const spawn = thread?.source?.subAgent?.thread_spawn;
      const parentId = thread?.parentThreadId || spawn?.parent_thread_id;
      if (parentId && (parentId === this.threadId || this.agents.has(parentId))) this.discoverAgent(thread.id, {
        parentId: parentId === this.threadId ? undefined : parentId,
        name: thread.agentNickname || thread.name || spawn?.agent_nickname || thread.agentRole || spawn?.agent_role,
        model: thread.model, effort: thread.reasoningEffort,
      });
      return;
    }
    const threadId = p.threadId;
    const child = this.threadId && threadId && threadId !== this.threadId;
    if (child && !this.agents.has(threadId)) return;
    if (method === 'item/started' || method === 'item/completed') this.onAgentLifecycle(p.item || {}, threadId);
    if (child) return this.onAgentNotification(threadId, method, p);
    switch (method) {
      case 'turn/started':
        this.turnId = p.turn?.id;
        this.busy = true;
        this.gotOutput = false;
        this.event('turn.start', { turnId: this.turnId, permissionMode: this.turnPermissionMode });
        this.status('running', 'Aguardando resposta do modelo…');
        return;
      case 'turn/completed': {
        const t = p.turn || {};
        this.busy = false;
        this.turnPermissionMode = null;
        this.settleSteers(false);
        for (const cell of [...this.tm.cells.values()]) this.closeCell(cell, { first: t.status === 'interrupted' ? 'Interrompida com o turno.' : '', interrupted: t.status === 'interrupted' });
        if (!this.tm.rawEvents) this.readRolloutToolMode(false);
        const limitHit = t.status === 'failed' && (codexIsUsageLimit(t.error?.codexErrorInfo) || this.turnLimitHit);
        this.turnLimitHit = false;
        this.event('turn.end', {
          turnId: t.id, durationMs: t.durationMs, stopReason: t.status,
          isError: t.status === 'failed', error: t.error?.message || null,
          limitReached: limitHit ? { resetsAt: codexResetAt(this.rateLimits), kind: this.rateLimits?.rateLimitReachedType || null, text: String(t.error?.message || '').slice(0, 300) } : null,
        });
        if (t.status === 'interrupted') this.event('notice', { level: 'warn', text: 'Turno interrompido.' });
        if (t.error) this.event('notice', { level: 'error', text: `Erro: ${t.error.message}${t.error.additionalDetails ? ' — ' + t.error.additionalDetails : ''}` });
        this.status('ready', 'Pronto');
        this.refreshMcp().catch(() => {});
        this.refreshBackgroundTerminals();
        return;
      }
      case 'rawResponseItem/completed':
        return this.onRawItem(p.item || {});
      case 'thread/status/changed':
        if (p.status?.type === 'systemError') this.status('error', 'Erro de sistema na thread');
        return;
      case 'item/started': return this.onItemStarted(p.item || {});
      case 'item/completed': return this.onItemCompleted(p.item || {});
      case 'item/agentMessage/delta':
        this.event('block.delta', { blockId: p.itemId, text: p.delta || '' });
        return;
      case 'item/reasoning/summaryTextDelta':
        this.event('block.delta', { blockId: p.itemId, text: p.delta || '' });
        return;
      case 'item/reasoning/summaryPartAdded':
        this.event('block.delta', { blockId: p.itemId, text: '\n\n' });
        return;
      case 'item/reasoning/textDelta':
        this.event('block.delta', { blockId: p.itemId, text: p.delta || '', raw: true });
        return;
      case 'item/plan/delta':
        this.event('block.delta', { blockId: p.itemId, text: p.delta || '' });
        return;
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
        this.event('tool.output', { toolId: p.itemId, delta: p.delta || '' });
        return;
      case 'item/commandExecution/terminalInteraction':
        this.refreshBackgroundTerminals();
        return;
      case 'item/mcpToolCall/progress':
        this.event('tool.output', { toolId: p.itemId, delta: (p.message || JSON.stringify(p)) + '\n' });
        return;
      case 'turn/plan/updated':
        this.event('plan', { explanation: p.explanation, steps: (p.plan || []).map((s) => ({ text: s.step, status: s.status })) });
        return;
      case 'turn/diff/updated':
        this.event('diff', { diff: p.diff });
        return;
      case 'thread/tokenUsage/updated': {
        const tu = p.tokenUsage || {};
        const last = tu.last || {};
        const total = tu.total || {};
        if (tu.modelContextWindow) this.contextWindow = tu.modelContextWindow;
        this.event('counters', { key: p.threadId || this.threadId || 'codex', total: codexReading(tu.total), last: codexReading(tu.last) });
        this.event('usage', {
          scope: 'request',
          input: last.inputTokens || 0, cacheRead: last.cachedInputTokens || 0, cacheWrite: last.cacheWriteInputTokens || 0,
          output: last.outputTokens || 0, reasoning: last.reasoningOutputTokens || 0,
          contextUsed: last.totalTokens || (last.inputTokens || 0) + (last.outputTokens || 0),
          contextWindow: this.contextWindow,
        });
        this.event('usage', {
          scope: 'session',
          input: total.inputTokens || 0, cacheRead: total.cachedInputTokens || 0, cacheWrite: total.cacheWriteInputTokens || 0,
          output: total.outputTokens || 0, reasoning: total.reasoningOutputTokens || 0, total: total.totalTokens || 0,
          contextWindow: this.contextWindow,
        });
        if (this.contextWindow) {
          const used = last.totalTokens || 0;
          this.event('context', {
            total: used, max: this.contextWindow, percent: Math.round((used / this.contextWindow) * 100),
            categories: [
              { name: 'Entrada (cache)', tokens: last.cachedInputTokens || 0, kind: 'used' },
              { name: 'Entrada (nova)', tokens: Math.max(0, (last.inputTokens || 0) - (last.cachedInputTokens || 0)), kind: 'used' },
              { name: 'Saída', tokens: Math.max(0, (last.outputTokens || 0) - (last.reasoningOutputTokens || 0)), kind: 'used' },
              { name: 'Raciocínio', tokens: last.reasoningOutputTokens || 0, kind: 'used' },
            ],
          });
        }
        return;
      }
      case 'account/rateLimits/updated':
        this.emitLimits(p.rateLimits);
        return;
      case 'account/updated':
        this.event('info', { account: { plan: p.planType, type: p.authMode } });
        return;
      case 'thread/settings/updated': {
        const s = p.threadSettings || {};
        this.event('info', { model: s.model, reasoningEffort: s.effort, approvalPolicy: s.approvalPolicy, sandbox: s.sandboxPolicy, serviceTier: s.serviceTier, reasoningSummary: s.summary });
        return;
      }
      case 'mcpServer/startupStatus/updated': {
        this.mcpRuntime = this.mcpRuntime || new Map();
        this.mcpRuntime.set(p.name, p.status);
        const status = p.failureReason === 'reauthenticationRequired' ? 'needs-auth' : codexMcpStatus(p.status);
        this.event('info', { mcpServer: { name: p.name, status, rawStatus: p.status, error: p.error || null }, mcpUpdatedAt: Date.now() });
        this.log(p.status === 'failed' ? 'warn' : 'info', `MCP ${p.name}: ${p.status}${p.error ? ' — ' + p.error : ''}`, 'mcp');
        // Make the start-up wait visible: which MCP servers are still coming up.
        this.mcpStarting = this.mcpStarting || new Map();
        if (p.status === 'starting') this.mcpStarting.set(p.name, Date.now());
        else if (this.mcpStarting.has(p.name)) {
          const took = Date.now() - this.mcpStarting.get(p.name);
          this.mcpStarting.delete(p.name);
          this.event('timeline', { icon: p.status === 'failed' ? '⚠' : '🔌', label: `MCP ${p.name}: ${p.status}`, durationMs: took });
        }
        if (this.busy && !this.gotOutput) {
          const pending = [...this.mcpStarting.keys()];
          this.status('running', pending.length ? `Preparando o turno — servidores MCP iniciando: ${pending.join(', ')}` : 'Aguardando resposta do modelo…');
        }
        return;
      }
      case 'hook/started':
        this.log('info', `hook ${p.run?.eventName} iniciado (${p.run?.sourcePath || ''})`, 'hooks');
        if (this.busy) this.status('running', `Executando hook ${p.run?.eventName}…`);
        return;
      case 'hook/completed':
        this.log(p.run?.status === 'completed' ? 'info' : 'warn', `hook ${p.run?.eventName} → ${p.run?.status} (${p.run?.durationMs ?? '?'} ms)`, 'hooks');
        return;
      case 'thread/compacted':
        this.event('notice', { level: 'warn', text: 'Contexto compactado pelo Codex.' });
        return;
      case 'model/rerouted':
        this.event('notice', { level: 'warn', text: `Modelo redirecionado: ${p.fromModel} → ${p.toModel} (${JSON.stringify(p.reason)})` });
        return;
      case 'error':
        if (!p.willRetry && codexIsUsageLimit(p.error?.codexErrorInfo)) this.turnLimitHit = true;
        this.event('notice', { level: p.willRetry ? 'warn' : 'error', text: `${p.willRetry ? 'Erro (vai tentar de novo)' : 'Erro'}: ${p.error?.message || JSON.stringify(p)}` });
        return;
      case 'warning':
      case 'configWarning':
      case 'deprecationNotice':
      case 'guardianWarning':
        this.log('warn', `${method}: ${p.message || p.summary || JSON.stringify(p)}`);
        return;
      case 'serverRequest/resolved':
        this.event('permission.resolved', { requestId: String(p.requestId ?? p.id ?? '') });
        return;
      case 'windowsSandbox/setupCompleted':
        this.event('notice', { level: p.success ? 'info' : 'error', text: p.success ? 'Sandbox do Windows configurado.' : `Falha ao configurar sandbox: ${p.error}` });
        return;
      case 'windows/worldWritableWarning':
        this.log('warn', `windows: ${JSON.stringify(p)}`);
        return;
      case 'turn/moderationMetadata':
      case 'thread/readState/changed':
      case 'remoteControl/status/changed':
        return; // noise; still visible in the raw event log
      default:
        this.log('debug', `notificação: ${method}`);
    }
  }

  onItemStarted(item) {
    const firstObservation = !this.items.has(item.id);
    this.items.set(item.id, item);
    if (item.type !== 'userMessage' && item.type !== 'hookPrompt') this.gotOutput = true;
    switch (item.type) {
      case 'userMessage':
        this.settleSteers(true, inputText(item.content));
        return;
      case 'hookPrompt':
        return;
      case 'agentMessage':
        this.event('block.start', { blockId: item.id, blockType: 'text', label: item.phase === 'commentary' ? 'comentário' : null });
        // A client joining mid-turn can receive item/started with text already streamed.
        if (firstObservation && item.text) this.event('block.delta', { blockId: item.id, text: item.text });
        this.status('writing', 'Escrevendo resposta…');
        return;
      case 'reasoning':
        this.event('block.start', { blockId: item.id, blockType: 'thinking' });
        this.status('thinking', 'Raciocinando…');
        return;
      case 'plan':
        this.event('block.start', { blockId: item.id, blockType: 'text', label: 'plano' });
        return;
      case 'commandExecution':
        this.event('tool.start', { toolId: item.id, name: 'Shell', category: 'bash', input: { command: item.command, cwd: item.cwd }, title: `Shell: ${item.command}` });
        if (firstObservation && item.aggregatedOutput) this.event('tool.output', { toolId: item.id, delta: item.aggregatedOutput });
        this.status('tool', `Executando: ${item.command}`);
        return;
      case 'fileChange':
        this.event('tool.start', { toolId: item.id, name: 'Edit', category: 'edit', input: { changes: item.changes }, title: `Editar: ${(item.changes || []).map((c) => c.path).join(', ')}` });
        this.status('tool', 'Aplicando alterações em arquivos…');
        return;
      case 'mcpToolCall':
        this.event('tool.start', { toolId: item.id, name: `${item.server}.${item.tool}`, category: 'mcp', input: item.arguments, title: `MCP ${item.server}.${item.tool}` });
        this.status('tool', `MCP ${item.server}.${item.tool}`);
        return;
      case 'dynamicToolCall':
        this.event('tool.start', { toolId: item.id, name: item.tool, category: toolKind(item.tool), input: item.arguments });
        return;
      case 'webSearch':
        this.event('tool.start', { toolId: item.id, name: 'WebSearch', category: 'web', input: { query: item.query }, title: `Busca web: ${item.query || ''}` });
        this.status('tool', `Buscando na web: ${item.query || ''}`);
        return;
      case 'imageView':
        this.event('tool.start', { toolId: item.id, name: 'ViewImage', category: 'read', input: { path: item.path } });
        return;
      case 'imageGeneration':
        this.event('tool.start', { toolId: item.id, name: 'ImageGeneration', category: 'other', title: 'Gerar imagem' });
        return;
      case 'collabAgentToolCall':
      case 'subAgentActivity':
        this.event('tool.start', { toolId: item.id, name: 'Subagente', category: 'task', input: { prompt: item.prompt, model: item.model, kind: item.kind } });
        return;
      case 'contextCompaction':
        this.event('notice', { level: 'warn', text: 'Compactando contexto…' });
        this.status('compacting', 'Compactando contexto…');
        return;
      default:
        this.log('debug', `item não mapeado: ${item.type}`);
    }
  }

  onItemCompleted(item) {
    const prev = this.items.get(item.id) || {};
    this.items.set(item.id, { ...prev, ...item });
    const dur = item.durationMs ?? (item.completedAtMs && item.startedAtMs ? item.completedAtMs - item.startedAtMs : undefined);
    switch (item.type) {
      case 'agentMessage':
        this.event('block.end', { blockId: item.id, text: item.text });
        return;
      case 'reasoning': {
        const text = (item.summary || []).join('\n\n') || (item.content || []).join('\n\n');
        this.event('block.end', { blockId: item.id, text: text || undefined, durationMs: dur });
        return;
      }
      case 'plan':
        this.event('block.end', { blockId: item.id, text: item.text });
        return;
      case 'commandExecution':
        this.event('tool.end', {
          toolId: item.id, output: item.aggregatedOutput || '', exitCode: item.exitCode, durationMs: dur,
          isError: item.status !== 'completed' || (item.exitCode != null && item.exitCode !== 0),
        });
        this.status('running', 'Processando resultado…');
        this.refreshBackgroundTerminals();
        return;
      case 'fileChange':
        this.event('tool.end', {
          toolId: item.id, durationMs: dur, isError: item.status === 'failed' || item.status === 'declined',
          output: (item.changes || []).map((c) => `--- ${c.path} (${c.kind?.type || ''})\n${c.diff || ''}`).join('\n'),
          structured: { changes: item.changes, status: item.status },
        });
        return;
      case 'mcpToolCall':
        this.event('tool.end', {
          toolId: item.id, durationMs: dur, isError: !!item.error || item.status === 'failed',
          output: item.error ? item.error.message : toolResultText(item.result?.content),
          images: toolImages.imagesFor(item.result?.content, null, this.options.makeThumb, this.meta.cwd),
        });
        return;
      case 'dynamicToolCall': {
        const isError = item.success === false || item.status === 'failed';
        const input = !isError && toolKind(item.tool) === 'read' ? item.arguments : null;
        const images = toolImages.imagesFor(item.contentItems, input, this.options.makeThumb, this.meta.cwd);
        this.event('tool.end', { toolId: item.id, durationMs: dur, isError, output: toolResultText(item.contentItems), images });
        return;
      }
      case 'webSearch':
        this.event('tool.end', { toolId: item.id, output: item.results ? JSON.stringify(item.results, null, 2) : (item.query || ''), isError: false });
        return;
      case 'imageView':
        this.event('tool.end', { toolId: item.id, output: String(item.path || ''), isError: false, images: toolImages.imagesFor(null, item, this.options.makeThumb, this.meta.cwd) });
        return;
      case 'imageGeneration':
        this.event('tool.end', {
          toolId: item.id, durationMs: dur,
          ...imageGenerationResult(item, this.options.makeThumb, this.meta.cwd),
        });
        return;
      case 'collabAgentToolCall':
      case 'subAgentActivity':
        this.event('tool.end', { toolId: item.id, output: JSON.stringify(item, null, 2), isError: false });
        return;
      case 'contextCompaction':
        this.event('notice', { level: 'info', text: 'Compactação de contexto concluída.' });
        return;
      default:
    }
  }
}

module.exports = { CodexProvider };
