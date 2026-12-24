'use strict';
// Claude adapter: drives the official `claude` CLI (Claude Code) in its SDK
// stream-json mode, logged in with the user's Claude subscription.
//
//   claude -p --input-format stream-json --output-format stream-json --verbose
//          --include-partial-messages --permission-prompt-tool stdio
//
// One long-lived process per session. User messages and control requests go in
// on stdin; every event (partial deltas, tool calls, usage, rate limits) comes
// out on stdout. Control requests used here:
//   initialize, interrupt, set_model, set_permission_mode,
//   get_context_usage (the /context breakdown), get_usage (plan limits),
//   stop_task (stops a background task; kill_task is not supported)
// and the CLI asks us `can_use_tool` for permission prompts.

const fs = require('fs');
const { BaseProvider, toolKind, toolTitle } = require('./base');
const { statusDetails } = require('../mcp/status-details');
const attach = require('../attachments');
const toolImages = require('../tool-images');
const { TOOL_NAMES: KB_TOOLS } = require('../kb/schema');
const TM = require('../tool-modes/claude');
const { VALIDATED } = require('../validated-versions');
const toolModes = require('../tool-modes');
const { findTranscriptFile } = require('../history/claude-history');
const { looksLikeLimit, resetFromText } = require('../limit-reset');
const ledger = require('../token-ledger');
const { instructions: openUiInstructions } = require('./openui-instructions.json');

const clip = (t, n) => (typeof t === 'string' && t.length > n ? `${t.slice(0, n)}… [${(t.length - n).toLocaleString('pt-BR')} caracteres omitidos]` : t);

const TASK_OUTPUT_TAIL = 64 * 1024;
// Inline attachment limits: the API takes images up to 5 MB (base64), and the whole request must
// stay well under 32 MB. Anything bigger goes as a path the agent opens with Read.
const INLINE_IMAGE_MAX = 3.75 * 1024 * 1024;
const INLINE_PDF_MAX = 10 * 1024 * 1024;
const INLINE_TOTAL_MAX = 20 * 1024 * 1024;

const MODE_FLAGS = {
  ask: null,                       // CLI default: asks for anything not pre-approved
  acceptEdits: 'acceptEdits',
  plan: 'plan',
  auto: 'auto',
  bypass: 'bypassPermissions',
};

class ClaudeProvider extends BaseProvider {
  constructor(meta, options) {
    super(meta, options);
    this.reqSeq = 0;
    this.pending = new Map();        // control request id -> { resolve, reject, timer }
    this.permissions = new Map();    // request id -> original request
    this.blocks = new Map();         // `${msgId}:${index}` -> { blockId, type, toolId, partial }
    this.msgState = new Map();       // msgId -> { texts: [], thinking: [] }
    this.toolNames = new Map();      // toolId -> name
    this.taskOutputs = new Map();    // background task id -> output file (from the CLI, never from the renderer)
    this.agentCalls = new Map();     // tool use id -> latest task identity and lifecycle state
    this.toolInputs = new Map();     // tool use id -> last input seen (fallback image path on tool.end)
    this.agentTasks = new Map();     // task id -> tool use id, if known
    this.agentMessages = new Map();  // tool use id -> current streamed message id
    this.currentMsgId = null;
    this.contextWindow = null;       // the window shown: /context's when known (see turnWindow)
    this.cliContext = null;          // last get_context_usage: { model, max }
    this.notified = new Set();       // CLI notifications already shown by this process
    this.lastCost = 0;
    this.needsRestart = false;
    // Tool Execution Mode (see tool-modes/claude.js). sessionMode: the mode the CLI session
    // started in (it keeps it when resumed); programs: REPL executions seen live, keyed by the
    // model request that made them ("repl-msg:<message id>") until the transcript links them.
    this.tm = {
      requested: meta.toolMode || 'auto', sessionMode: null, effective: null, source: null, model: null, cliVersion: null,
      file: null, tail: null, scan: null, linked: new Set(), programs: new Map(), virtualParent: new Map(), launched: null,
      // msgParts: the top-level parts each model message showed in the stream, in order (msgId ->
      // { blocks, tools, all }); places the REPL scripts that called no tool (no live part).
      msgParts: new Map(),
    };
    this.turnSeq = 0;
    this.turnId = null;
    this.turnStartedAt = 0;
  }

  buildArgs() {
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio',
      // In print mode the CLI omits thinking text by default (only token counts arrive).
      // "summarized" streams the model's reasoning summary as thinking_delta events.
      '--thinking-display', 'summarized',
      // The agents server's hint: Claude Code lists MCP tools only through ToolSearch, so the
      // model must be told the delegation tools exist.
      '--append-system-prompt', this.options.agentsServer?.hint ? `${openUiInstructions}\n\n${this.options.agentsServer.hint}` : openUiInstructions,
    ];
    const mode = MODE_FLAGS[this.meta.permissionMode];
    if (this.meta.permissionMode === 'bypass') args.push('--dangerously-skip-permissions');
    else if (mode) args.push('--permission-mode', mode);
    if (this.meta.model && this.meta.model !== 'default') args.push('--model', this.meta.model);
    if (this.meta.effort && this.meta.effort !== 'default') args.push('--effort', this.meta.effort);
    // Code Mode can only be asked for through --settings in print mode. A resumed session keeps
    // the mode it started in (without it the CLI moves a Code Mode session to the ordinary tools).
    this.tm.launched = this.tm.sessionMode || this.tm.requested;
    const tmSettings = TM.settingsFor(this.tm.launched);
    if (tmSettings) args.push('--settings', JSON.stringify(tmSettings));
    if (this.meta.nativeId) {
      // Resumes otherwise reuse the recorded prompt, which may predate this integration.
      args.push('--resume', this.meta.nativeId, '--system-prompt-snapshot', 'off');
      // The original is in use elsewhere (e.g. an open Claude Code window): continue in a copy.
      if (this.meta.forkOnResume) args.push('--fork-session');
    }
    const ui = this.options.uiServer;
    const kb = this.options.kbServer;
    const agents = this.options.agentsServer;
    const servers = {};
    const allowed = [];
    if (ui) {
      servers.workspace_ui = { type: 'stdio', command: ui.command, args: ui.args, env: ui.env };
      // Asking the user a question should not itself need a permission prompt.
      allowed.push('mcp__workspace_ui__ask_user');
    }
    if (kb) {
      // kb: the user's knowledge base; the agent reads and records notes on its own.
      servers.kb = { type: 'stdio', command: kb.command, args: kb.args, env: kb.env };
      allowed.push(...KB_TOOLS.map((t) => `mcp__kb__${t}`));
    }
    if (agents) {
      // agents: delegation to other agents (orchestrator.js). Its tools only start sessions the
      // user sees and can stop; each worker asks for its own permissions.
      servers.agents = { type: 'stdio', command: agents.command, args: agents.args, env: agents.env };
      allowed.push(...(agents.tools || []).map((t) => `mcp__agents__${t}`));
    }
    if (Object.keys(servers).length) args.push('--mcp-config', JSON.stringify({ mcpServers: servers }));
    if (allowed.length) args.push('--allowedTools', allowed.join(','));
    return args;
  }

  async start() {
    if (this.alive()) return;
    this.lastCost = 0; // set by the first reading of the process (readCounters)
    this.countersReady = false;
    this.notified.clear();
    this.status('starting', 'Iniciando claude CLI…');
    await this.readSessionToolMode();
    this.proc = this.spawnProcess(this.buildArgs(), {
      onlyCurrent: true,
      // The outbound message is logged already, with attachments elided.
      showIncoming: (msg) => msg?.type === 'user' && msg.isReplay
        ? JSON.stringify({ ...msg, message: { role: 'user', content: '[confirmação de envio]' } })
        : null,
      env: {
        // A form the agent shows can wait for the user for a long time.
        ...(this.options.uiServer ? { MCP_TOOL_TIMEOUT: String(6 * 3600 * 1000) } : {}),
        // With --mcp-config the CLI's policy is "explicit_mcp_config": the first turn waits for
        // EVERY pending MCP server (a slow user server held it 17 s in tests). As the host we cap
        // that wait; servers still connecting keep going in the background and their tools
        // appear via ToolSearch when ready. workspace_ui connects in ~0.2 s, well inside the cap.
        CLAUDE_CODE_MCP_STARTUP_WAIT_MS: String(this.options.mcpStartupWaitMs ?? 1500),
        // Startup phase timings in system/init and time_to_request phases in each result.
        CLAUDE_CODE_EMIT_STARTUP_TIMING: '1',
      },
      onLine: (msg, line) => this.onMessage(msg, line),
      onExit: (code) => this.onExit(code),
    });
    try {
      const init = await this.control({ subtype: 'initialize' }, 60000);
      this.tm.cliVersion = init.claude_code_version || this.tm.cliVersion;
      this.checkCliVersion(init.claude_code_version);
      this.emitToolMode();
      this.event('info', {
        account: init.account ? {
          email: init.account.email,
          plan: init.account.subscriptionType,
          org: init.account.organization,
          provider: init.account.apiProvider,
        } : null,
        models: (init.models || []).map((m) => ({
          id: m.value, label: m.displayName || m.value, description: m.description,
          resolved: m.resolvedModel, efforts: m.supportedEffortLevels || [],
        })),
        commands: (init.commands || []).map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint })),
        version: init.claude_code_version,
        permissionMode: init.current_permission_mode,
        pid: init.pid,
        outputStyle: init.output_style,
        fastMode: init.fast_mode_state,
      });
      this.remote = { available: !!init.remote_control_available, autoEnable: !!init.remote_control_auto_enable, enabled: false, state: 'off', url: null };
      this.event('remote', { ...this.remote });
      this.status('ready', 'Pronto');
      this.refresh().catch(() => {});
      this.pollMcp().catch(() => {});
      // Sessions started by an SDK host are not on Remote Control unless the host turns it on.
      // Mirror the user's own "remoteControlAtStartup" choice, or this session's toggle.
      if (this.remote.available && (this.meta.remoteControl || this.remote.autoEnable)) {
        this.setRemoteControl(true).catch((e) => this.log('warn', `remote control: ${e.message}`));
      }
    } catch (e) {
      // Without a process there is no session: the caller hears it (a message must not be "sent").
      if (!this.alive()) throw new Error(`o claude CLI não está em execução (${e.message})`);
      this.status('error', `Falha ao inicializar: ${e.message}`);
      this.event('notice', { level: 'error', text: `O claude CLI não respondeu ao initialize: ${e.message}` });
    }
  }

  // ---- MCP server status (answers in ~1 ms, even while the turn is being prepared) ----
  async pollMcp() {
    if (!this.alive()) return;
    const r = await this.control({ subtype: 'mcp_status' }, 5000);
    const list = (r.mcpServers || r.servers || []).map((s) => ({
      name: s.name, status: s.status, scope: s.scope || s.source, transport: s.transport,
      ...statusDetails(s, this.options),
      tools: Array.isArray(s.tools) ? s.tools.length : undefined, error: s.error || null,
    }));
    this.mcpSeen = this.mcpSeen || new Map();
    const now = Date.now();
    for (const s of list) {
      const prev = this.mcpSeen.get(s.name);
      if (!prev) { this.mcpSeen.set(s.name, { status: s.status, since: now }); continue; }
      if (prev.status !== s.status) {
        const took = now - prev.since;
        this.log(s.status === 'failed' ? 'warn' : 'info', `MCP ${s.name}: ${prev.status} → ${s.status} (${(took / 1000).toFixed(1)} s)`, 'mcp');
        this.event('timeline', { icon: s.status === 'connected' ? '🔌' : '⚠', label: `MCP ${s.name}: ${s.status}`, durationMs: prev.status === 'pending' ? took : undefined });
        this.mcpSeen.set(s.name, { status: s.status, since: now });
      }
    }
    this.event('info', { mcpServers: list, mcpUpdatedAt: now });
    // Servers still connecting in the background: keep their status fresh until they settle
    // (outside a turn's preparation, which polls on its own), for at most 3 minutes.
    const pending = list.some((s) => s.status === 'pending');
    if (pending && !this.prepWatch && !this.mcpRepoll) {
      this.mcpRepollUntil = this.mcpRepollUntil || now + 180000;
      if (now < this.mcpRepollUntil) {
        this.mcpRepoll = setTimeout(() => { this.mcpRepoll = null; this.pollMcp().catch(() => {}); }, 2500);
      }
    }
    if (!pending) this.mcpRepollUntil = null;
    return list;
  }

  refreshMcp() { return this.pollMcp(); }

  // Between sending a prompt and the first output the CLI prepares the turn (hooks, MCP
  // servers, system prompt). Poll MCP status meanwhile so that wait is visible.
  startPrepWatch() {
    this.stopPrepWatch();
    this.prepStartedAt = Date.now();
    const { turnId } = this;
    const tick = async () => {
      if (!this.prepWatch) return;
      try {
        const list = await this.pollMcp();
        if (!this.prepWatch || this.turnId !== turnId) return; // the answer came, or the turn ended, meanwhile
        const pending = (list || []).filter((s) => s.status === 'pending').map((s) => s.name);
        const secs = ((Date.now() - this.prepStartedAt) / 1000).toFixed(0);
        this.status('running', pending.length ? `Preparando o turno (${secs} s) — servidores MCP ainda conectando: ${pending.join(', ')}` : `Preparando o turno (${secs} s)…`);
      } catch { /* the CLI may be busy; try again */ }
      if (this.prepWatch && Date.now() - this.prepStartedAt < 120000) this.prepWatch = setTimeout(tick, 700);
    };
    this.prepWatch = setTimeout(tick, 400);
  }

  stopPrepWatch() {
    if (this.prepWatch) clearTimeout(this.prepWatch);
    this.prepWatch = null;
  }

  // Turn Remote Control (claude.ai / mobile app) on or off for this session.
  async setRemoteControl(enabled) {
    if (!this.alive()) await this.start();
    this.meta.remoteControl = !!enabled;
    if (enabled && this.remote && !this.remote.available) throw new Error('Remote Control não está disponível para esta conta/CLI.');
    this.event('remote', { ...(this.remote || {}), enabled: !!enabled, state: enabled ? 'connecting' : 'off' });
    const res = await this.control({
      subtype: 'remote_control',
      enabled: !!enabled,
      ...(enabled ? { name: this.meta.title && this.meta.title !== 'Nova sessão' ? `Meu Workspace · ${this.meta.title}`.slice(0, 80) : 'Meu Workspace' } : {}),
    }, 30000);
    this.remote = { ...(this.remote || {}), enabled: !!enabled, url: enabled ? res.session_url || null : null, bridgeSessionId: enabled ? res.bridge_session_id || null : null, state: enabled ? (this.remote?.state === 'connected' ? 'connected' : 'ready') : 'off' };
    this.event('remote', { ...this.remote });
    this.event('notice', { level: 'info', text: enabled ? `Remote Control ligado — a sessão aparece no claude.ai/app: ${this.remote.url || ''}` : 'Remote Control desligado.' });
    return this.remote;
  }

  onExit(code) {
    this.stopPrepWatch();
    if (this.mcpRepoll) { clearTimeout(this.mcpRepoll); this.mcpRepoll = null; }
    if (this.remote) { this.remote = { ...this.remote, enabled: false, state: 'off', url: null }; this.event('remote', { ...this.remote }); }
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('processo encerrado')); }
    this.pending.clear();
    this.agentCalls.clear();
    this.agentTasks.clear();
    this.agentMessages.clear();
    if (this.busy) {
      this.busy = false;
      this.event('turn.end', { turnId: this.turnId, isError: true, error: `CLI encerrou (code=${code})`, durationMs: Date.now() - this.turnStartedAt });
    }
    if (!this.disposed && !this.restarting) this.status('stopped', `Processo encerrado (code=${code}). Será reiniciado no próximo envio.`);
  }

  control(request, timeoutMs = 30000) {
    const id = `req_${++this.reqSeq}_${Date.now().toString(36)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout em ${request.subtype}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, subtype: request.subtype });
      try {
        this.writeLine(this.proc, { type: 'control_request', request_id: id, request });
      } catch (e) {
        clearTimeout(timer); this.pending.delete(id); reject(e);
      }
    });
  }

  async restart() {
    this.restarting = true;
    const old = this.proc;
    this.proc = null;
    if (old && old.exitCode === null && !old.signalCode) {
      await new Promise((resolve) => {
        const late = setTimeout(() => {
          try { old.kill(); } catch { /* ignore */ }
          this.onExit(null); // its own 'exit' may come when the new process is already in place
          resolve();
        }, 3000);
        old.once('exit', () => { clearTimeout(late); resolve(); });
        try { old.stdin.end(); } catch { /* the timer ends it */ }
      });
    }
    this.restarting = false;
    this.needsRestart = false;
    await this.start();
  }

  async send(text, attachments = []) {
    if (this.needsRestart && this.alive()) await this.restart();
    if (!this.alive()) await this.start();
    const { content, shown } = this.userContent(text, attachments);
    this.busy = true;
    this.turnId = `t${++this.turnSeq}`;
    this.turnStartedAt = Date.now();
    this.event('turn.start', { turnId: this.turnId });
    this.status('running', 'Enviando mensagem…');
    try { this.writeUser(content, shown); } catch (e) {
      this.busy = false;
      this.event('turn.end', { turnId: this.turnId, isError: true, error: e.message, durationMs: Date.now() - this.turnStartedAt });
      throw e;
    }
    this.startPrepWatch();
  }

  writeUser(content, shown, messageId) {
    const msg = (c) => ({
      type: 'user', message: { role: 'user', content: c }, parent_tool_use_id: null, session_id: this.meta.nativeId || '',
      ...(messageId ? { uuid: messageId } : {}),
    });
    this.writeLine(this.proc, msg(content), shown && msg(shown));
  }

  // Redirect the running turn: a user message written on stdin while a turn runs is held by the
  // CLI and handed to the model with the next tool result, in the same turn (one `result`, no
  // interruption). With no tool call left in the turn, the CLI runs it as a turn of its own right
  // after (it then shows up as a turn we did not start, see message_start).
  // Returns { mode: 'steered' | 'started' }.
  async steer(text, attachments = [], messageId) {
    if (!this.alive() || !this.busy) {
      await this.send(text, attachments);
      return { mode: 'started' };
    }
    const { content, shown } = this.userContent(text, attachments);
    this.writeUser(content, shown, messageId);
    this.log('info', 'mensagem escrita no stdin durante o turno: o CLI a entrega com o próximo resultado de ferramenta');
    this.status('running', 'Aguardando o Claude Code processar a mensagem…');
    return { mode: 'steered', awaitingDelivery: !!messageId };
  }

  // Prompt content: plain text, or (with attachments) image/PDF blocks in base64 plus a text block
  // that lists the other files by path. `shown` is the same content with the base64 elided, for
  // the raw-protocol log.
  userContent(text, attachments) {
    if (!attachments || !attachments.length) return { content: text, shown: null };
    const blocks = [];
    const shown = [];
    const byPath = [];
    let budget = INLINE_TOTAL_MAX;
    for (const f of attachments) {
      const image = attach.INLINE_IMAGE.has(f.mime);
      const pdf = f.mime === 'application/pdf';
      const max = image ? INLINE_IMAGE_MAX : pdf ? INLINE_PDF_MAX : 0;
      if (!max) { byPath.push(f); continue; }
      if (f.size > max || f.size > budget) {
        byPath.push(f);
        this.event('notice', { level: 'warn', text: `"${f.name}" é grande demais para ir junto com a mensagem (${(f.size / 1048576).toFixed(1)} MB); o caminho foi passado ao agente para ele abrir o arquivo.` });
        continue;
      }
      let data;
      try { data = fs.readFileSync(f.path).toString('base64'); } catch (e) {
        this.event('notice', { level: 'error', text: `Não foi possível ler o anexo "${f.name}": ${e.message}` });
        continue;
      }
      budget -= f.size;
      const type = image ? 'image' : 'document';
      blocks.push({ type, source: { type: 'base64', media_type: f.mime, data } });
      shown.push({ type, source: { type: 'base64', media_type: f.mime, data: `<${data.length} caracteres base64: ${f.name}>` } });
    }
    const body = attach.joinText(text, attach.pathsBlock(byPath));
    if (body) { blocks.push({ type: 'text', text: body }); shown.push({ type: 'text', text: body }); }
    if (!blocks.length) throw new Error('Nenhum anexo pôde ser lido.');
    return { content: blocks, shown };
  }

  async interrupt() {
    if (!this.alive()) return;
    this.status('running', 'Interrompendo…');
    try { await this.control({ subtype: 'interrupt' }, 10000); } catch (e) { this.log('warn', `interrupt: ${e.message}`); }
  }

  async update(patch) {
    const prev = { ...this.meta };
    Object.assign(this.meta, patch);
    if (patch.toolMode !== undefined && patch.toolMode !== this.tm.requested) {
      this.tm.requested = patch.toolMode;
      if (this.tm.sessionMode && this.meta.nativeId) {
        // Locked: reported by emitToolMode; the preference applies to new sessions.
      } else if (this.alive()) {
        this.needsRestart = true;
        this.event('notice', { level: 'info', text: `Modo de execução "${toolModes.label(patch.toolMode)}" será aplicado na próxima mensagem (o CLI é reiniciado).` });
      }
      this.emitToolMode();
    }
    if (patch.model !== undefined && patch.model !== prev.model) { this.tm.model = null; this.emitToolMode(); }
    if (!this.alive()) return;
    if (patch.model !== undefined && patch.model !== prev.model) {
      try {
        await this.control({ subtype: 'set_model', model: patch.model === 'default' ? undefined : patch.model });
        this.event('notice', { level: 'info', text: `Modelo alterado para ${patch.model}` });
        this.refresh(); // the new model's context window, before its first turn ends
      } catch (e) { this.needsRestart = true; this.log('warn', `set_model falhou, reiniciando no próximo envio: ${e.message}`); }
    }
    if (patch.permissionMode !== undefined && patch.permissionMode !== prev.permissionMode) {
      if (patch.permissionMode === 'bypass' || prev.permissionMode === 'bypass') {
        this.needsRestart = true;
      } else {
        try {
          await this.control({ subtype: 'set_permission_mode', mode: MODE_FLAGS[patch.permissionMode] || 'default' });
          this.event('notice', { level: 'info', text: `Modo de permissão: ${patch.permissionMode}` });
        } catch (e) { this.needsRestart = true; this.log('warn', `set_permission_mode falhou: ${e.message}`); }
      }
    }
    if (patch.effort !== undefined && patch.effort !== prev.effort) {
      // Effort is a launch flag; the session is resumed with the new value on the next message.
      this.needsRestart = true;
      this.event('notice', { level: 'info', text: `Esforço "${patch.effort}" será aplicado na próxima mensagem (o CLI é reiniciado com --resume).` });
    }
  }

  // ---- Tool Execution Mode -----------------------------------------------------------------

  // Tool calls a REPL script makes reach the stream as synthetic tool_use blocks (`toolu_cc_*`)
  // without a parent. They are attached to a REPL execution part of the model request that
  // made the call ("repl-msg:<message id>"); the transcript gives the exact link at turn end.
  event(kind, payload = {}) {
    if (kind === 'tool.start' && TM.isVirtualToolId(payload.toolId) && !payload.parentToolId) {
      let pid = this.tm.virtualParent.get(payload.toolId);
      if (!pid) {
        const msgId = payload.msgId || this.currentMsgId || 'm';
        pid = `repl-msg:${msgId}`;
        this.tm.virtualParent.set(payload.toolId, pid);
        if (!this.tm.programs.has(pid)) {
          this.tm.programs.set(pid, { startedAt: Date.now(), open: true, msgId });
          super.event('tool.start', {
            toolId: pid, name: 'REPL', category: 'program', programPending: true,
            title: 'Code Mode · script REPL (JavaScript)', input: { code: null },
          });
          this.observeToolMode('code_only', 'chamadas virtuais (toolu_cc_*) no stream');
        }
      }
      payload = { ...payload, parentToolId: pid };
    }
    if (!payload.parentToolId) this.notePart(kind, payload);
    if (kind === 'tool.start' && payload.toolId && payload.input != null) this.toolInputs.set(payload.toolId, payload.input);
    if (kind === 'tool.end') this.attachImages(payload);
    if (kind === 'turn.end') this.toolInputs.clear();
    super.event(kind, payload);
    if (kind === 'tool.start') this.onAgentToolStart(payload);
    if (kind === 'tool.end' && payload.parentToolId && this.agentCalls.has(payload.parentToolId)) {
      this.updateAgent(payload.parentToolId, null, {
        activity: { id: payload.toolId, status: payload.isError ? 'failed' : 'completed', detail: payload.output?.slice(0, 1200) },
      });
    }
  }

  /** Images in a finished tool result (inline base64 or the file it opened) ride the tool.end event. */
  attachImages(payload) {
    try {
      const name = this.toolNames.get(payload.toolId);
      const input = !payload.isError && name && toolKind(name) === 'read' ? this.toolInputs.get(payload.toolId) : null;
      const images = toolImages.imagesFor(payload._content ?? payload.output, input, this.options.makeThumb, this.meta.cwd);
      if (images?.length) payload.images = images;
    } catch { /* a thumbnail/extraction hiccup never breaks the turn */ }
    delete payload._content;
    this.toolInputs.delete(payload.toolId);
  }

  /** Remembers which model message a top-level part came from (block ids start with it). */
  notePart(kind, payload) {
    let msgId = null; let id = null; let tool = false;
    if (kind === 'block.start' && typeof payload.blockId === 'string') { id = payload.blockId; msgId = id.split(':')[0]; }
    else if (kind === 'tool.start' && payload.msgId && payload.toolId) { id = payload.toolId; msgId = payload.msgId; tool = true; }
    if (!msgId || !id) return;
    const parts = this.tm.msgParts;
    let m = parts.get(msgId);
    if (!m) {
      m = { blocks: [], tools: [], all: [] };
      parts.set(msgId, m);
      if (parts.size > 500) parts.delete(parts.keys().next().value);
    }
    if (m.all.includes(id)) return; // tool.start repeats as input arrives
    m.all.push(id);
    (tool ? m.tools : m.blocks).push(id);
  }

  /**
   * Where a REPL script that had no live part goes: after the text of its own message, before
   * that message's tool calls, or after the last part of the closest earlier message shown.
   */
  anchorFor(msgId) {
    const parts = this.tm.msgParts;
    const own = msgId && parts.get(msgId);
    if (own?.blocks.length) return { after: own.blocks[own.blocks.length - 1] };
    if (own?.tools.length) return { before: own.tools[0] };
    const seq = this.tm.scan?.msgSeq || [];
    for (let i = seq.lastIndexOf(msgId) - 1; i >= 0 && msgId; i--) {
      const m = parts.get(seq[i]);
      if (m?.all.length) return { after: m.all[m.all.length - 1] };
    }
    return null;
  }

  /** Ends the live REPL execution parts of requests other than `keepMsgId` (null: all). */
  closePrograms(keepMsgId) {
    for (const [pid, p] of this.tm.programs) {
      if (!p.open || p.msgId === keepMsgId) continue;
      p.open = false;
      super.event('tool.end', { toolId: pid, output: '', isError: false, durationMs: Date.now() - p.startedAt, programPending: true });
    }
  }

  /** The mode a resumed session started in, from the CLI's transcript (`repl-mode` records). */
  async readSessionToolMode() {
    if (!this.meta.nativeId || this.tm.file) return;
    try {
      const file = await findTranscriptFile(this.meta.nativeId, this.meta.cwd);
      const { replMode, size } = await TM.initialScan(file);
      this.tm.file = file;
      this.tm.tail = new TM.JsonlTail(file);
      this.tm.tail.offset = size;
      this.tm.scan = { replMode, repl: new Map(), ranBy: new Map() };
      this.tm.sessionMode = replMode === true ? 'code_only' : 'direct';
      this.observeToolMode(this.tm.sessionMode, replMode === true ? 'transcript do CLI (registro repl-mode)' : 'transcript do CLI (sem registro repl-mode)');
    } catch (e) { this.log('debug', `modo de execução: transcript não lido (${e.message})`); }
  }

  /**
   * After a turn: reads the new transcript lines, learns the session's mode and emits
   * `program.link` with each REPL execution's JavaScript, exact times, output and the calls it
   * ran (`ranByToolUseId`).
   */
  async linkPrograms() {
    if (!this.meta.nativeId) return;
    if (!this.tm.file) {
      this.tm.file = await findTranscriptFile(this.meta.nativeId, this.meta.cwd);
      this.tm.tail = new TM.JsonlTail(this.tm.file);
      this.tm.scan = { replMode: null, repl: new Map(), ranBy: new Map() };
    }
    const records = await this.tm.tail.read();
    TM.scanTranscript(records, this.tm.scan);
    if (!this.tm.sessionMode && (records.length || this.tm.scan.replMode !== null)) {
      this.tm.sessionMode = this.tm.scan.replMode === true ? 'code_only' : 'direct';
    }
    if (this.tm.sessionMode) {
      this.observeToolMode(this.tm.sessionMode, this.tm.scan.replMode === true ? 'transcript do CLI (registro repl-mode)' : 'transcript do CLI (sem registro repl-mode)');
    }
    const byMsg = new Map();
    for (const call of this.tm.scan.repl.values()) {
      if (this.tm.linked.has(call.id) || call.endedAt == null) continue;
      this.tm.linked.add(call.id);
      const k = call.messageId || call.id;
      if (!byMsg.has(k)) byMsg.set(k, []);
      byMsg.get(k).push(call);
    }
    for (const [msgId, calls] of byMsg) {
      const pid = `repl-msg:${msgId}`;
      const live = this.tm.programs.has(pid);
      const anchor = live ? null : this.anchorFor(calls[0].messageId);
      const programs = calls.map((c) => ({
        toolId: `repl:${c.id}`, replId: c.id, code: c.code, startedAt: c.startedAt, endedAt: c.endedAt,
        durationMs: typeof c.durationMs === 'number' ? c.durationMs : c.startedAt && c.endedAt ? c.endedAt - c.startedAt : null, isError: !!c.isError,
        output: clip(c.output || '', 20000),
        toolIds: [...this.tm.scan.ranBy].filter(([, by]) => by === c.id).map(([id]) => id),
        ...(anchor ? { anchor } : {}),
      }));
      this.event('program.link', { provisionalId: live ? pid : null, programs });
    }
    this.emitToolMode();
  }

  observeToolMode(mode, source) {
    if (this.tm.effective === mode && this.tm.source === source) return;
    this.tm.effective = mode;
    this.tm.source = source;
    this.emitToolMode();
  }

  emitToolMode() {
    const model = this.tm.model || (this.meta.model && this.meta.model !== 'default' ? this.meta.model : null);
    const requested = this.tm.requested;
    const caps = TM.capabilities(model, requested);
    const sm = this.tm.sessionMode;
    const locked = sm && this.meta.nativeId
      ? `Esta sessão começou ${sm === 'code_only' ? 'em Code Mode' : 'com chamadas diretas'} e o Claude Code mantém esse modo ao retomá-la (comportamento validado no Claude Code ${VALIDATED.claude.version}). A preferência vale para novas sessões.`
      : null;
    const notes = [...caps.notes];
    let overriddenBy = caps.overriddenBy || null;
    if (locked && requested !== 'auto' && requested !== sm) {
      overriddenBy = 'session';
      notes.unshift(`Pedido: ${toolModes.label(requested)}; a sessão segue em ${toolModes.label(sm)}.`);
    }
    const programmatic = this.tm.effective === 'code_only';
    this.event('toolmode', toolModes.state('claude', {
      requested, model, modelLabel: caps.modelLabel, supported: caps.supported,
      predicted: locked ? sm : caps.predicted, predictedReason: locked ? 'Modo fixado pela sessão.' : caps.predictedReason,
      effective: this.tm.effective, effectiveSource: this.tm.source, overriddenBy, notes, locked,
      grouping: programmatic ? (this.tm.linked.size ? 'exact' : 'live') : 'unavailable',
      groupingNote: programmatic
        ? 'Ao vivo, as chamadas de um script são agrupadas pela requisição do modelo que chamou o REPL (o stream não diz qual REPL as fez). No fim do turno o transcript do CLI dá o vínculo exato, o código e a duração de cada execução.'
        : null,
      mechanism: TM.MECHANISM, cliVersion: this.tm.cliVersion,
    }));
  }

  async refresh() {
    if (!this.alive()) return;
    const [ctx, usage] = await Promise.allSettled([
      this.control({ subtype: 'get_context_usage' }, 20000),
      // skip_behaviors avoids scanning every transcript from the last 7 days (can take over a
      // minute); detached keeps prompts sent meanwhile from queueing behind this read.
      this.control({ subtype: 'get_usage', skip_behaviors: true, detached: true }, 60000),
    ]);
    if (ctx.status === 'fulfilled') this.emitContext(ctx.value);
    else this.log('debug', `get_context_usage: ${ctx.reason && ctx.reason.message}`);
    if (usage.status === 'fulfilled') {
      this.readCounters(usage.value?.session);
      this.emitLimits(usage.value);
    }
    else this.log('debug', `get_usage: ${usage.reason && usage.reason.message}`);
  }

  /**
   * get_usage's session counters. A resumed CLI may restore them from its last save, so the first
   * reading of the process is where this process starts, for the tokens and for the cost.
   */
  readCounters(session) {
    if (!session) return;
    const total = ledger.claudeReading(session.model_usage);
    if (!this.countersReady) {
      this.countersReady = true;
      this.lastCost = session.total_cost_usd || 0;
      this.event('counters', { key: 'claude', baseline: true, total: total || ledger.claudeReading({ none: {} }) });
    } else if (total) this.event('counters', { key: 'claude', poll: true, total });
  }

  emitContext(c) {
    if (!c) return;
    this.contextWindow = c.maxTokens || this.contextWindow;
    if (c.maxTokens) this.cliContext = { model: c.model, max: c.maxTokens };
    this.event('context', {
      total: c.totalTokens,
      max: c.maxTokens,
      percent: c.percentage,
      model: c.model,
      autocompactSource: c.autocompactSource,
      categories: (c.categories || []).map((x) => ({ id: x.id, name: x.name, tokens: x.tokens, kind: x.kind, deferred: !!x.isDeferred })),
      details: {
        memoryFiles: (c.memoryFiles || []).map((f) => ({ path: f.path, tokens: f.tokens, type: f.type })),
        mcpTools: (c.mcpTools || []).map((t) => ({ name: t.name, server: t.serverName, tokens: t.tokens, loaded: t.isLoaded })),
        agents: (c.agents || []).map((a) => ({ name: a.agentType || a.name, tokens: a.tokens })),
        skills: c.skills ? { total: c.skills.totalSkills, tokens: c.skills.tokens, items: (c.skills.skillFrontmatter || []).map((s) => ({ name: s.name, tokens: s.tokens })) } : null,
        slashCommands: c.slashCommands || null,
      },
    });
  }

  emitLimits(u) {
    if (!u) return;
    const windows = [];
    const labelFor = (l) => {
      if (l.kind === 'session') return 'Sessão (5 h)';
      if (l.kind === 'weekly_all') return 'Semanal (todos os modelos)';
      if (l.kind === 'weekly_scoped') return `Semanal (${l.scope?.model?.display_name || l.scope?.surface || 'escopo'})`;
      return l.kind;
    };
    if (Array.isArray(u.limits) && u.limits.length) {
      for (const l of u.limits) {
        const windowMs = l.kind === 'session' ? 5 * 3600e3 : String(l.kind).startsWith('weekly') ? 7 * 86400e3 : null;
        windows.push({ id: l.kind + (l.scope?.model?.display_name || ''), label: labelFor(l), usedPercent: l.percent_precise ?? l.percent, resetsAt: l.resets_at ? Date.parse(l.resets_at) : null, windowMs, severity: l.severity, active: l.is_active });
      }
    } else if (u.rate_limits) {
      const r = u.rate_limits;
      if (r.five_hour) windows.push({ id: 'five_hour', label: 'Sessão (5 h)', usedPercent: r.five_hour.utilization_precise ?? r.five_hour.utilization, resetsAt: Date.parse(r.five_hour.resets_at), windowMs: 5 * 3600e3 });
      if (r.seven_day) windows.push({ id: 'seven_day', label: 'Semanal', usedPercent: r.seven_day.utilization_precise ?? r.seven_day.utilization, resetsAt: Date.parse(r.seven_day.resets_at), windowMs: 7 * 86400e3 });
    }
    this.event('limits', {
      plan: u.subscription_type,
      windows,
      extraUsage: u.extra_usage ? { enabled: u.extra_usage.is_enabled, used: u.extra_usage.used_credits, limit: u.extra_usage.monthly_limit } : null,
      session: u.session ? { costUsd: u.session.total_cost_usd, apiMs: u.session.total_api_duration_ms, wallMs: u.session.total_duration_ms, linesAdded: u.session.total_lines_added, linesRemoved: u.session.total_lines_removed } : null,
    });
  }

  // ---------------------------------------------------------------- events
  onMessage(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'control_response': return this.onControlResponse(m);
      case 'control_request': return this.onControlRequest(m);
      case 'control_cancel_request':
        this.permissions.delete(m.request_id);
        this.event('permission.resolved', { requestId: m.request_id, cancelled: true });
        return;
      case 'system': return this.onSystem(m);
      case 'stream_event': return this.onStreamEvent(m);
      case 'assistant': return this.onAssistant(m);
      case 'user': return this.onUser(m);
      case 'result': return this.onResult(m);
      case 'rate_limit_event': return this.onRateLimit(m);
      case 'prompt_suggestion':
        this.event('suggestion', { text: m.suggestion || m.text || m.prompt || '' });
        return;
      case 'keep_alive': return;
      default:
        this.log('debug', `evento não mapeado: ${m.type}${m.subtype ? '/' + m.subtype : ''}`);
    }
  }

  onControlResponse(m) {
    const r = m.response || {};
    const p = this.pending.get(r.request_id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(r.request_id);
    if (r.subtype === 'success') p.resolve(r.response || {});
    else p.reject(new Error(r.error || 'erro no control_request'));
  }

  onControlRequest(m) {
    const req = m.request || {};
    if (req.subtype === 'can_use_tool') {
      this.permissions.set(m.request_id, req);
      const name = req.tool_name;
      let kind = 'tool';
      let questions = null;
      if (name === 'AskUserQuestion' && Array.isArray(req.input?.questions)) {
        kind = 'question';
        questions = req.input.questions.map((q, i) => ({
          id: q.question || String(i), header: q.header, question: q.question, multiSelect: !!q.multiSelect,
          options: (q.options || []).map((o) => ({ label: o.label, description: o.description })),
        }));
      } else if (name === 'ExitPlanMode') {
        kind = 'plan';
      }
      const options = kind === 'plan'
        ? [{ id: 'allow', label: 'Aprovar plano e executar', style: 'primary' }, { id: 'deny', label: 'Continuar planejando', style: 'danger' }]
        : kind === 'question'
        ? [{ id: 'allow', label: 'Responder', style: 'primary' }, { id: 'deny', label: 'Pular', style: 'danger' }]
        : [
          { id: 'allow', label: 'Permitir', style: 'primary' },
          ...(Array.isArray(req.permission_suggestions) && req.permission_suggestions.length ? [{ id: 'always', label: 'Sempre permitir (regra)', style: 'secondary' }] : []),
          { id: 'deny', label: 'Negar', style: 'danger' },
        ];
      this.event('permission', {
        requestId: m.request_id, permKind: kind, toolName: name, toolId: req.tool_use_id,
        title: req.title || toolTitle(name, req.input), input: req.input,
        reason: req.decision_reason || req.description || req.blocked_path || '',
        suggestions: req.permission_suggestions || null,
        options, questions,
      });
      this.status('waiting', `Aguardando sua aprovação: ${name}`);
      return;
    }
    // Requests this host does not implement (hooks, MCP bridging, dialogs...).
    this.log('warn', `control_request não suportado: ${req.subtype}`);
    try {
      this.writeLine(this.proc, { type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `Host não suporta ${req.subtype}` } });
    } catch { /* ignore */ }
  }

  async respondPermission(requestId, response) {
    const req = this.permissions.get(requestId);
    if (!req) return;
    this.permissions.delete(requestId);
    let payload;
    if (response.decision === 'allow' || response.decision === 'always') {
      let updatedInput = req.input || {};
      if (response.answers) {
        // AskUserQuestion expects { "<question text>": "<answer>" }; multi-select answers are comma-joined.
        const answers = Object.fromEntries(Object.entries(response.answers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)]));
        updatedInput = { ...updatedInput, answers };
      }
      payload = { behavior: 'allow', updatedInput };
      if (response.decision === 'always' && req.permission_suggestions) payload.updatedPermissions = req.permission_suggestions;
    } else {
      payload = { behavior: 'deny', message: response.message || 'O usuário negou esta ação.' };
    }
    this.writeLine(this.proc, { type: 'control_response', response: { subtype: 'success', request_id: requestId, response: payload } });
    this.event('permission.resolved', { requestId, decision: response.decision });
    this.status('running', response.decision === 'deny' ? 'Ação negada, continuando…' : `Executando ${req.tool_name}…`);
  }

  onSystem(m) {
    switch (m.subtype) {
      case 'init':
        if (m.session_id && m.session_id !== this.meta.nativeId) {
          if (this.meta.forkOnResume) {
            this.event('notice', { level: 'info', text: `Continuando numa cópia (fork) da sessão ${this.meta.nativeId} — a original segue intacta.` });
            this.meta.forkOnResume = false; // restarts now resume the copy
          }
          this.meta.nativeId = m.session_id;
        }
        this.tm.model = m.model || this.tm.model;
        this.tm.cliVersion = m.claude_code_version || this.tm.cliVersion;
        if (m.claude_code_version) this.checkCliVersion(m.claude_code_version);
        this.emitToolMode();
        this.event('info', {
          nativeId: m.session_id, model: m.model, cwd: m.cwd, version: m.claude_code_version,
          tools: m.tools || [], permissionMode: m.permissionMode, apiKeySource: m.apiKeySource,
          mcpServers: (m.mcp_servers || []).map((s) => ({ name: s.name, status: s.status })),
          slashCommands: m.slash_commands || [], agents: m.agents || [], skills: m.skills || [],
          plugins: (m.plugins || []).map((p) => p.name || p), outputStyle: m.output_style,
          fastMode: m.fast_mode_state,
        });
        // The turn is prepared: init is emitted right before the first API request.
        if (this.prepWatch) {
          this.stopPrepWatch();
          this.lastPrepMs = Date.now() - this.prepStartedAt;
          this.event('timeline', { icon: '⚙', label: 'Turno preparado pelo CLI', durationMs: this.lastPrepMs });
        }
        if (m.startup_timing?.phases) {
          const ph = m.startup_timing.phases;
          this.event('startup', {
            phases: ph,
            readyMs: ph.input_ready_ms,
            mcpWaitMs: ph.mcp_prewait_ms,
            prepMs: this.prepStartedAt ? Date.now() - this.prepStartedAt : undefined,
            pendingAtStart: (m.mcp_servers || []).filter((s) => s.status === 'pending').map((s) => s.name),
          });
        }
        return;
      case 'status':
        if (m.status === 'requesting') this.status('running', 'Aguardando resposta do modelo…');
        else if (m.status === 'compacting') this.status('compacting', 'Compactando contexto…');
        else if (m.status) this.status('running', m.status);
        return;
      case 'compact_boundary': {
        const meta = m.compact_metadata || {};
        this.event('notice', { level: 'warn', text: `Contexto compactado (${meta.trigger || 'auto'}) — antes: ${meta.pre_tokens ? meta.pre_tokens.toLocaleString('pt-BR') + ' tokens' : '?'}` });
        return;
      }
      case 'api_retry':
        this.event('notice', { level: 'warn', text: `Erro da API (${m.error_status || m.error || '?'}) — tentativa ${m.attempt}/${m.max_retries}, nova tentativa em ${Math.round((m.retry_delay_ms || 0) / 1000)}s` });
        this.status('running', `Repetindo requisição (tentativa ${m.attempt})…`);
        return;
      case 'model_fallback':
      case 'model_refusal_fallback':
        this.event('notice', { level: 'warn', text: `Modelo trocado: ${m.from_model || m.original_model || '?'} → ${m.to_model || m.fallback_model || '?'}` });
        return;
      case 'hook_started':
        this.log('info', `hook ${m.hook_event} iniciado: ${m.hook_name}`, 'hooks');
        return;
      case 'hook_response':
        this.log(m.outcome === 'success' ? 'info' : 'warn', `hook ${m.hook_name} → ${m.outcome} (exit ${m.exit_code})${m.stderr ? '\n' + m.stderr : ''}`, 'hooks');
        return;
      case 'task_summary':
        if (m.detail && this.busy) this.status('running', m.detail);
        return;
      case 'post_turn_summary':
        this.log('info', `resumo do turno: ${m.status_detail || ''}`, 'claude');
        return;
      case 'commands_changed':
        this.event('info', { commands: (m.commands || []).map((c) => ({ name: c.name, description: c.description })) });
        return;
      case 'task_started':
      case 'task_progress':
      case 'task_notification':
      case 'task_updated':
        this.log('info', `${m.subtype}: ${m.description || m.summary || m.status || m.patch?.status || ''}`, 'subagentes');
        this.onTask(m);
        return;
      case 'background_tasks_changed':
        this.event('bg.list', {
          tasks: (Array.isArray(m.tasks) ? m.tasks : []).filter((t) => t && t.task_id).map((t) => compact({ taskId: t.task_id, taskType: t.task_type, description: t.description })),
        });
        for (const task of Array.isArray(m.tasks) ? m.tasks : []) this.onAgentTask({ ...task, is_backgrounded: true });
        return;
      case 'notification':
        this.onNotification(m);
        return;
      case 'informational':
        this.onInformational(m);
        return;
      case 'thinking_tokens':
        this.log('debug', `thinking_tokens: ${JSON.stringify(m).slice(0, 300)}`);
        return;
      case 'bridge_state':
      case 'bridge_status':
        // Remote Control link state: ready / connected / disconnected / error ...
        this.remote = { ...(this.remote || {}), state: m.state || m.status || 'desconhecido', epoch: m.bridge_epoch };
        if (m.state === 'connected' || m.state === 'ready') this.remote.enabled = true;
        this.event('remote', { ...this.remote });
        this.log('info', `remote control: ${m.state || m.status}${m.error ? ' — ' + m.error : ''}`, 'remote');
        return;
      default:
        this.log('debug', `system/${m.subtype}`);
    }
  }

  // Background tasks (Bash run_in_background, background agents): system/task_* messages
  onTask(m) {
    const taskId = m.task_id;
    if (!taskId) return;
    this.onAgentTask(m);
    switch (m.subtype) {
      case 'task_started':
        this.event('bg.start', compact({ taskId, toolId: m.tool_use_id, description: m.description, taskType: m.task_type, backgrounded: !!m.is_backgrounded }));
        return;
      case 'task_updated': {
        const p = m.patch && typeof m.patch === 'object' ? m.patch : {};
        const ev = compact({
          taskId, status: p.status, endedAt: p.end_time,
          description: typeof p.description === 'string' ? p.description : undefined,
          error: typeof p.error === 'string' ? p.error : undefined,
        });
        if (Object.keys(ev).length > 1) this.event('bg.update', ev);
        return;
      }
      case 'task_progress': {
        const progress = progressText(m);
        if (progress) this.event('bg.update', { taskId, progress });
        return;
      }
      case 'task_notification':
        if (m.output_file) this.taskOutputs.set(taskId, m.output_file);
        this.event('bg.end', compact({ taskId, toolId: m.tool_use_id, status: m.status, summary: m.summary, outputFile: m.output_file }));
        return;
    }
  }

  updateAgent(toolId, taskId, fields) {
    toolId ||= this.agentTasks.get(taskId);
    if (toolId) {
      const call = this.agentCalls.get(toolId) || {};
      if (taskId && call.taskId !== taskId) call.taskId = taskId;
      if (fields.status) call.status = fields.status;
      this.agentCalls.set(toolId, call);
      taskId = call.taskId;
    }
    if (taskId) this.agentTasks.set(taskId, toolId);
    const id = taskId || toolId;
    if (id) this.event('subagent.update', { agent: compact({ id, toolId, ...fields }) });
  }

  onAgentTask(m) {
    const taskId = m.task_id;
    const toolId = m.tool_use_id || this.agentTasks.get(taskId);
    if (!taskId || !(this.agentTasks.has(taskId) || this.agentCalls.has(toolId) ||
      m.task_type === 'local_agent' || m.task_type === 'remote_agent' || m.subagent_type)) return;
    const patch = m.patch || {};
    const started = m.subtype === 'task_started' || !m.subtype;
    const state = m.status || patch.status || (started ? 'running' : undefined);
    if (toolId && (m.is_backgrounded || patch.is_backgrounded)) {
      this.agentCalls.set(toolId, { ...this.agentCalls.get(toolId), backgrounded: true });
    }
    this.updateAgent(toolId, taskId, {
      parentId: m.parent_task_id,
      name: m.subagent_type,
      description: m.description || patch.description,
      status: state === 'killed' ? 'stopped' : state,
      endedAt: patch.end_time,
      totalTokens: m.usage?.total_tokens,
      toolUses: m.usage?.tool_uses,
      durationMs: m.usage?.duration_ms ?? m.duration_ms,
      lastTool: m.last_tool_name,
      progress: m.subtype === 'task_progress' ? m.summary : undefined,
      summary: m.subtype === 'task_notification' ? m.summary : patch.error,
    });
  }

  onAgentToolStart({ toolId, name, input, parentToolId }) {
    if (name === 'Agent' || name === 'Task') {
      const first = !this.agentCalls.has(toolId);
      this.updateAgent(toolId, input?.resume, {
        parentId: this.agentCalls.get(parentToolId)?.taskId || (this.agentCalls.has(parentToolId) ? parentToolId : undefined),
        name: input?.name || input?.subagent_type,
        model: input?.model,
        description: input?.description,
        prompt: typeof input?.prompt === 'string' ? input.prompt.slice(0, 4000) : undefined,
        status: first ? 'running' : undefined,
      });
    }
    if (parentToolId && this.agentCalls.has(parentToolId)) {
      const title = toolTitle(name, input);
      this.updateAgent(parentToolId, null, { lastTool: title, activity: { id: toolId, label: title, status: 'running' } });
    }
  }

  agentUsage(toolId, taskId, msg, msgId) {
    const u = msg.usage || {};
    const input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    let observedTokens;
    if (msgId && (input > 0 || u.output_tokens > 0)) {
      // Start, delta and complete can repeat the same request's counts.
      const message = this.msg(msgId);
      const prev = message.agentUsage || { input: 0, output: 0 };
      const current = { input: Math.max(prev.input, input), output: Math.max(prev.output, u.output_tokens || 0) };
      message.agentUsage = current;
      const call = this.agentCalls.get(toolId) || {};
      call.observedTokens = (call.observedTokens || 0) + current.input + current.output - prev.input - prev.output;
      this.agentCalls.set(toolId, call);
      observedTokens = call.observedTokens;
    }
    if (input <= 0 && observedTokens == null && !taskId) return;
    this.updateAgent(toolId, taskId, {
      model: msg.model, contextUsed: input > 0 ? input : undefined, contextIsInput: input > 0 ? true : undefined,
      observedTokens,
    });
  }

  async stopTask(taskId) {
    if (!taskId) throw new Error('Tarefa não informada.');
    if (!this.alive()) throw new Error('O processo do Claude não está em execução — a tarefa já foi encerrada.');
    return this.control({ subtype: 'stop_task', task_id: String(taskId) }, 10000);
  }

  // Tail of a background task's output. Only files the CLI itself reported are read.
  async taskOutput(taskId) {
    const outputFile = this.taskOutputs.get(taskId);
    if (!outputFile) throw new Error('Saída desta tarefa não encontrada.');
    let fh;
    try {
      fh = await fs.promises.open(outputFile, 'r');
    } catch (e) {
      if (e.code === 'ENOENT') return { taskId, outputFile, size: 0, content: '', missing: true };
      throw e;
    }
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, TASK_OUTPUT_TAIL);
      const buf = Buffer.alloc(len);
      let read = 0;
      while (read < len) {
        const { bytesRead } = await fh.read(buf, read, len - read, size - len + read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      let content = buf.subarray(0, read).toString('utf8');
      const truncated = size > len;
      if (truncated) {
        const nl = content.indexOf('\n');
        if (nl >= 0) content = content.slice(nl + 1);
      }
      return { taskId, outputFile, size, content, truncated };
    } finally {
      await fh.close().catch(() => {});
    }
  }

  msg(msgId) {
    if (!this.msgState.has(msgId)) this.msgState.set(msgId, { texts: [], thinking: [] });
    return this.msgState.get(msgId);
  }

  // The complete `assistant` message can arrive before content_block_stop, so a
  // block counts as streamed if it is finished *or* still open with the same text.
  streamedHas(msgId, type, text) {
    const st = this.msg(msgId);
    const done = type === 'text' ? st.texts : st.thinking;
    if (done.some((t) => t === text)) return true;
    for (const [key, b] of this.blocks) {
      if (key.startsWith(`${msgId}:`) && b.type === type && (b.text === text || (b.text && text.startsWith(b.text)))) return true;
    }
    return false;
  }

  onStreamEvent(m) {
    const e = m.event || {};
    const parentToolId = m.parent_tool_use_id || null;
    switch (e.type) {
      case 'message_start': {
        const msg = e.message || {};
        if (!parentToolId) this.stopPrepWatch();
        if (!this.busy && !parentToolId) {
          // A turn we did not start (e.g. a prompt sent through Remote Control).
          this.busy = true;
          this.turnId = `t${++this.turnSeq}`;
          this.turnStartedAt = Date.now();
          this.event('turn.start', { turnId: this.turnId, external: true });
        }
        const msgId = msg.id || m.api_message_id || `m${Date.now()}`;
        if (parentToolId) {
          this.agentMessages.set(parentToolId, msgId);
          this.agentUsage(parentToolId, m.agent_id, msg, msgId);
        } else {
          this.currentMsgId = msgId;
          this.closePrograms(msgId);
        }
        this.msg(msgId);
        const u = msg.usage || {};
        const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        // Code Mode replays each tool call a REPL script makes as a message of its own: same id
        // as the request that ran the script, usage all zeros. No request was sent, so its usage
        // (and its message_delta's) is not a sample: it would drop the context chart to 0.
        const synthetic = ctx === 0;
        (this.syntheticStream ||= new Map()).set(parentToolId, synthetic);
        if (!synthetic) this.event('usage', {
          scope: 'request', model: msg.model, parentToolId,
          input: u.input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
          output: u.output_tokens || 0, contextUsed: parentToolId ? undefined : ctx, contextWindow: this.contextWindow, ttftMs: m.ttft_ms,
        });
        return;
      }
      case 'content_block_start': {
        const msgId = m.api_message_id || (parentToolId ? this.agentMessages.get(parentToolId) : this.currentMsgId);
        const key = `${msgId}:${e.index}`;
        const cb = e.content_block || {};
        if (cb.type === 'text') {
          this.blocks.set(key, { blockId: key, type: 'text', text: '' });
          this.event('block.start', { blockId: key, blockType: 'text', parentToolId });
          if (!parentToolId) this.status('writing', 'Escrevendo resposta…');
        } else if (cb.type === 'thinking' || cb.type === 'redacted_thinking') {
          this.blocks.set(key, { blockId: key, type: 'thinking', text: '' });
          this.event('block.start', { blockId: key, blockType: 'thinking', redacted: cb.type === 'redacted_thinking', parentToolId });
          if (!parentToolId) this.status('thinking', 'Pensando…');
        } else if (cb.type === 'tool_use' || cb.type === 'server_tool_use' || cb.type === 'mcp_tool_use') {
          this.blocks.set(key, { blockId: key, type: 'tool', toolId: cb.id, partial: '' });
          this.toolNames.set(cb.id, cb.name);
          this.event('tool.start', { toolId: cb.id, name: cb.name, input: cb.input && Object.keys(cb.input).length ? cb.input : null, category: toolKind(cb.name), parentToolId, server: cb.type === 'server_tool_use', msgId });
          if (!parentToolId) this.status('tool', `Preparando ${cb.name}…`);
        } else {
          this.log('debug', `content_block não mapeado: ${cb.type}`);
        }
        return;
      }
      case 'content_block_delta': {
        const msgId = m.api_message_id || (parentToolId ? this.agentMessages.get(parentToolId) : this.currentMsgId);
        const key = `${msgId}:${e.index}`;
        const b = this.blocks.get(key);
        const d = e.delta || {};
        if (!b) return;
        if (d.type === 'text_delta') {
          b.text += d.text || '';
          this.event('block.delta', { blockId: key, text: d.text || '' });
          if (parentToolId && d.text) this.updateAgent(parentToolId, m.agent_id, { activity: { id: key, label: 'Mensagem', delta: d.text } });
        } else if (d.type === 'thinking_delta') {
          b.text += d.thinking || '';
          this.event('block.delta', { blockId: key, text: d.thinking || '', estTokens: d.estimated_tokens ?? undefined });
        } else if (d.type === 'input_json_delta') {
          b.partial += d.partial_json || '';
          this.event('tool.input', { toolId: b.toolId, partial: b.partial });
        } else if (d.type === 'citations_delta' || d.type === 'signature_delta') {
          // not shown
        }
        return;
      }
      case 'content_block_stop': {
        const msgId = m.api_message_id || (parentToolId ? this.agentMessages.get(parentToolId) : this.currentMsgId);
        const key = `${msgId}:${e.index}`;
        const b = this.blocks.get(key);
        if (!b) return;
        if (b.type === 'text' || b.type === 'thinking') {
          const st = this.msg(msgId);
          (b.type === 'text' ? st.texts : st.thinking).push(b.text);
          this.event('block.end', { blockId: key });
        } else if (b.type === 'tool') {
          let input = null;
          try { input = b.partial ? JSON.parse(b.partial) : null; } catch { /* partial */ }
          if (input) this.event('tool.start', { toolId: b.toolId, name: this.toolNames.get(b.toolId), input, title: toolTitle(this.toolNames.get(b.toolId), input), category: toolKind(this.toolNames.get(b.toolId)), parentToolId });
        }
        return;
      }
      case 'message_delta': {
        const u = e.usage || {};
        if (parentToolId && !this.syntheticStream?.get(parentToolId)) {
          this.agentUsage(parentToolId, m.agent_id, e, this.agentMessages.get(parentToolId));
        }
        if (!this.syntheticStream?.get(parentToolId)) this.event('usage', {
          scope: 'request-final', parentToolId,
          input: u.input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
          output: u.output_tokens || 0, reasoning: u.output_tokens_details?.thinking_tokens || 0,
          stopReason: e.delta?.stop_reason,
        });
        if (e.context_management?.applied_edits?.length) {
          this.event('notice', { level: 'info', text: `Gerenciamento de contexto aplicou ${e.context_management.applied_edits.length} edição(ões)` });
        }
        return;
      }
      case 'message_stop':
        if (parentToolId) this.agentMessages.delete(parentToolId);
        return;
      default:
        this.log('debug', `stream_event não mapeado: ${e.type}`);
    }
  }

  onAssistant(m) {
    const msg = m.message || {};
    // The CLI answers a request refused by the subscription limit with an assistant message
    // (error: 'rate_limit') whose text says when the limit resets.
    if (!m.parent_tool_use_id) {
      const text = (msg.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      // Only a message made by the CLI itself counts: the model may well write about limits. An
      // answer of the model after it means the request went through in the end.
      const refused = m.error === 'rate_limit' || (msg.model === '<synthetic>' && looksLikeLimit(text));
      if (refused) this.turnLimit = { text };
      else if (msg.model !== '<synthetic>') this.turnLimit = null;
    }
    const msgId = msg.id;
    const st = this.msg(msgId);
    const parentToolId = m.parent_tool_use_id || null;
    if (parentToolId) this.agentUsage(parentToolId, m.agent_id, msg, msgId);
    for (const c of msg.content || []) {
      if (c.type === 'tool_use' || c.type === 'server_tool_use' || c.type === 'mcp_tool_use') {
        this.toolNames.set(c.id, c.name);
        this.event('tool.start', { toolId: c.id, name: c.name, input: c.input, title: toolTitle(c.name, c.input), category: toolKind(c.name), parentToolId, msgId });
        if (!parentToolId) this.status('tool', `Executando ${toolTitle(c.name, c.input)}`);
        if (c.name === 'TodoWrite' && Array.isArray(c.input?.todos)) {
          this.event('plan', { steps: c.input.todos.map((t) => ({ text: t.content || t.activeForm, status: t.status })) });
        }
      } else if (c.type === 'text' && c.text) {
        if (!this.streamedHas(msgId, 'text', c.text)) {
          const id = `${msgId}:full:${st.texts.length}`;
          st.texts.push(c.text);
          this.event('block.start', { blockId: id, blockType: 'text', parentToolId });
          this.event('block.delta', { blockId: id, text: c.text });
          this.event('block.end', { blockId: id });
          if (parentToolId) this.updateAgent(parentToolId, m.agent_id, { activity: { id, label: 'Mensagem', detail: c.text } });
        }
      } else if (c.type === 'thinking' && c.thinking) {
        // Thinking that only shows up in the final message fills the empty streamed block.
        const emptyKey = [...this.blocks.entries()].find(([k, b]) => k.startsWith(`${msgId}:`) && b.type === 'thinking' && !b.text)?.[0];
        if (emptyKey && !this.streamedHas(msgId, 'thinking', c.thinking)) {
          this.blocks.get(emptyKey).text = c.thinking;
          this.event('block.delta', { blockId: emptyKey, text: c.thinking });
          continue;
        }
        if (!this.streamedHas(msgId, 'thinking', c.thinking)) {
          const id = `${msgId}:fullthink:${st.thinking.length}`;
          st.thinking.push(c.thinking);
          this.event('block.start', { blockId: id, blockType: 'thinking', parentToolId });
          this.event('block.delta', { blockId: id, text: c.thinking });
          this.event('block.end', { blockId: id });
        }
      } else if (c.type?.endsWith('_tool_result')) {
        this.event('tool.end', { toolId: c.tool_use_id, output: stringify(c.content), isError: false, parentToolId, _content: c.content });
      }
    }
    if (msg.usage && !m.parent_tool_use_id) {
      // complete per-request usage once the message is finished
    }
  }

  onUser(m) {
    // Echoes acknowledge a local input. They are not external messages or tool results.
    if (m.isReplay) {
      if (m.uuid) this.event('user.delivered', { messageId: m.uuid });
      return;
    }
    const content = m.message?.content;
    // A user prompt we did not write on stdin: typed in claude.ai / the mobile app
    // through Remote Control, or injected by the CLI itself.
    const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter((c) => c.type === 'text').map((c) => c.text) : [];
    if (!m.parent_tool_use_id && texts.length && !(Array.isArray(content) && content.some((c) => c.type === 'tool_result'))) {
      const text = texts.join('\n');
      if (!m.isSynthetic && !m.isMeta && !/^<(local-command|command-|system-reminder)/.test(text.trim())) {
        this.event('user.external', { text, origin: this.remote?.enabled ? 'remote' : 'cli' });
      } else {
        this.log('debug', `mensagem de usuário sintética: ${text.slice(0, 200)}`);
      }
      return;
    }
    if (!Array.isArray(content)) return;
    for (const c of content) {
      if (c.type === 'tool_result') {
        const output = stringify(c.content);
        this.event('tool.end', {
          toolId: c.tool_use_id,
          output,
          isError: !!c.is_error,
          _content: c.content,
          structured: m.tool_use_result && typeof m.tool_use_result === 'object' ? trimStructured(m.tool_use_result) : undefined,
          parentToolId: m.parent_tool_use_id || null,
        });
        const agentResult = m.tool_use_result && typeof m.tool_use_result === 'object' ? m.tool_use_result : null;
        const bgId = agentResult?.backgroundTaskId;
        const agentCall = this.agentCalls.get(c.tool_use_id);
        if (agentCall && (bgId || agentResult?.status === 'async_launched')) {
          agentCall.backgrounded = true;
          this.updateAgent(c.tool_use_id, bgId || agentResult.agentId, { model: agentResult?.resolvedModel });
        } else if (agentCall && !agentCall.backgrounded) {
          this.updateAgent(c.tool_use_id, agentResult?.agentId, {
            ...(['completed', 'failed', 'stopped'].includes(agentCall.status) ? {} : { status: c.is_error ? 'failed' : 'completed' }),
            durationMs: agentResult?.totalDurationMs, toolUses: agentResult?.totalToolUseCount, model: agentResult?.resolvedModel,
            activity: { id: `result:${c.tool_use_id}`, label: 'Resultado', detail: output.slice(0, 4000) },
          });
        }
        if (bgId) {
          const outputFile = parseOutputFile(output);
          if (outputFile) {
            this.taskOutputs.set(bgId, outputFile);
            this.event('bg.update', { taskId: bgId, outputFile });
          }
        }
        if (!m.parent_tool_use_id) this.status('running', 'Processando resultado da ferramenta…');
      }
    }
  }

  onResult(m) {
    if (Array.isArray(m.user_message_uuids)) {
      for (const messageId of m.user_message_uuids) this.event('user.delivered', { messageId });
    }
    this.busy = false;
    this.closePrograms(null);
    setTimeout(() => { this.linkPrograms().catch((e) => this.log('debug', `tool mode: vínculo REPL: ${e.message}`)); }, 400);
    // modelUsage lists every model this process has used (set_model, subagents): pick the current one.
    const used = Object.keys(m.modelUsage || {});
    const model = used.find((k) => k === this.tm.model) || used[0];
    const mu = model ? m.modelUsage[model] : null;
    this.contextWindow = this.turnWindow(model, mu) || this.contextWindow;
    // total_cost_usd and modelUsage are cumulative (after --resume, from the baseline that
    // readCounters took); `usage` is per turn. Report the turn's own cost.
    const processCost = typeof m.total_cost_usd === 'number' ? m.total_cost_usd : null;
    let cost = null;
    if (processCost != null) {
      cost = processCost >= this.lastCost ? processCost - this.lastCost : processCost;
      this.lastCost = processCost;
    }
    const u = m.usage || {};
    const counters = ledger.claudeReading(m.modelUsage);
    if (counters) {
      if (!this.countersReady) {
        // No answer to get_usage yet: what was there before this turn is the baseline.
        this.countersReady = true;
        const turn = { input: u.input_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, output: u.output_tokens };
        this.event('counters', { key: 'claude', baseline: true, total: ledger.minus(counters, turn) });
      }
      this.event('counters', { key: 'claude', total: counters });
    }
    this.event('usage', {
      scope: 'turn', model,
      input: u.input_tokens || 0, output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
      reasoning: u.output_tokens_details?.thinking_tokens || 0,
      contextWindow: this.contextWindow, costUsd: cost, processCostUsd: processCost,
      webSearches: u.server_tool_use?.web_search_requests || 0,
      modelUsage: m.modelUsage,
    });
    // An interrupted turn comes back as error_during_execution, with terminal_reason aborted_*:
    // the user stopped it, it did not fail (the same as Codex's 'interrupted').
    const interrupted = /^aborted/.test(m.terminal_reason || '');
    const failed = !!m.is_error && !interrupted;
    this.event('turn.end', {
      turnId: this.turnId,
      limitReached: this.limitReachedOf(m),
      durationMs: m.duration_ms, apiMs: m.duration_api_ms, ttftMs: m.ttft_ms,
      costUsd: cost, numTurns: m.num_turns, stopReason: interrupted ? 'interrupted' : m.stop_reason || m.terminal_reason,
      isError: failed, error: failed ? (m.result || m.subtype || m.api_error_status) : null,
      subtype: m.subtype, permissionDenials: m.permission_denials || [],
      // duration_ms is counted by the CLI; wallMs is what the user waited, prep included.
      wallMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined,
      prepMs: this.lastPrepMs, timeToRequestMs: m.time_to_request_ms,
      requestPhases: m.time_to_request_phases_ms || null,
    });
    this.lastPrepMs = undefined;
    this.turnLimit = null;
    this.stopPrepWatch();
    this.pollMcp().catch(() => {});
    if (interrupted) this.event('notice', { level: 'warn', text: 'Turno interrompido.' });
    if (failed) this.event('notice', { level: 'error', text: `Turno terminou com erro: ${m.subtype}${m.result ? ' — ' + m.result : ''}` });
    this.status('ready', 'Pronto');
    this.msgState.clear();
    this.blocks.clear();
    this.refresh().catch(() => {});
  }

  /**
   * The context window after a turn. /context's maximum counts the auto-compact limit (e.g. 400k
   * on a 1M model), while result.modelUsage reports the model's whole capacity: the latter is only
   * used until the CLI has answered get_context_usage for this model.
   */
  turnWindow(model, usage) {
    const base = (id) => String(id || '').replace(/\[.*\]$/, '');
    if (this.cliContext && base(this.cliContext.model) === base(model)) return this.cliContext.max;
    return usage?.contextWindow || null;
  }

  // Messages the CLI writes for the user. Code Mode ones (why a session is not using it) and
  // warnings go to the conversation; the rest to the logs.
  onNotification(m) {
    const text = String(m.text || '');
    if (!text) return;
    if (m.key !== 'code-mode-opt-in') {
      this.log('info', `notificação (${m.key || '?'}): ${text}`, 'claude');
      return;
    }
    if (this.notified.has(text)) return;
    this.notified.add(text);
    this.event('notice', { level: m.code_mode_refusal || m.priority === 'high' ? 'warn' : 'info', text: `Claude Code: ${text}` });
  }

  onInformational(m) {
    const text = String(m.content || '');
    if (!text) return;
    if (m.level === 'warning' || m.level === 'error') this.event('notice', { level: m.level === 'error' ? 'error' : 'warn', text: `Claude Code: ${text}` });
    else this.log('info', text, 'claude');
  }

  /** turn.end's limitReached: the turn was refused by the subscription limit (null otherwise). */
  limitReachedOf(m) {
    // A turn that ended well was not refused, whatever its text says.
    const failed = !!m.is_error && !/^aborted/.test(m.terminal_reason || '');
    if (!this.turnLimit && !failed) return null;
    const text = this.turnLimit?.text || (typeof m.result === 'string' ? m.result : '');
    const rejected = this.limitRejected && Date.now() - this.limitRejected.at < 15 * 60e3 ? this.limitRejected : null;
    if (!looksLikeLimit(text) && !rejected) return null;
    const resetsAt = (rejected && rejected.resetsAt) || resetFromText(text) || null;
    return { resetsAt, kind: rejected?.type || null, text: String(text || '').slice(0, 300) };
  }

  onRateLimit(m) {
    const info = m.rate_limit_info || {};
    if (info.status === 'rejected') {
      const w = info.rateLimitType && info.unifiedWindows?.[info.rateLimitType];
      const at = info.resetsAt || w?.resetsAt;
      this.limitRejected = { resetsAt: at ? at * 1000 : null, type: info.rateLimitType || null, at: Date.now() };
    } else if (info.status) this.limitRejected = null;
    const windows = [];
    const uw = info.unifiedWindows || {};
    const names = { five_hour: 'Sessão (5 h)', seven_day: 'Semanal', seven_day_opus: 'Semanal (Opus)', seven_day_sonnet: 'Semanal (Sonnet)' };
    for (const [k, w] of Object.entries(uw)) {
      windows.push({ id: k, label: names[k] || k, usedPercent: (w.utilization || 0) * 100, resetsAt: w.resetsAt ? w.resetsAt * 1000 : null, windowMs: k === 'five_hour' ? 5 * 3600e3 : k.startsWith('seven_day') ? 7 * 86400e3 : null, severity: w.status === 'allowed' ? 'normal' : w.status });
    }
    this.event('limits', { windows, partial: true, status: info.status, overage: info.isUsingOverage });
    if (info.status && info.status !== 'allowed') {
      this.event('notice', { level: 'warn', text: `Limite da assinatura: ${info.status} (${info.rateLimitType}, ${Math.round((info.utilization || 0) * 100)}% usado)` });
    }
  }
}

function stringify(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c.type === 'text' ? c.text : c.type === 'image' ? '[imagem]' : JSON.stringify(c))).join('\n');
  }
  return JSON.stringify(content, null, 2);
}

function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
}

// "Command running in background with ID: x. Output is being written to: C:\...\x.output. You will be notified ..."
// The path may contain spaces, so prefer the one ending in ".output"; fall back to the next whitespace.
function parseOutputFile(text) {
  const m = /Output is being written to: (.+?\.output)(?=\.?(?:\s|$))/.exec(text) || /Output is being written to: (\S+?)\.?(?:\s|$)/.exec(text);
  return m ? m[1].trim() : null;
}

// Prefer the most descriptive text across supported CLI versions.
function progressText(m) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const text = [m.summary, m.description, m.message, m.status_detail, m.detail, m.progress].map(str).find(Boolean);
  const toolUses = m.usage && typeof m.usage.tool_uses === 'number' ? `${m.usage.tool_uses} ferramenta(s)` : null;
  return [text, str(m.last_tool_name), toolUses].filter(Boolean).join(' · ').slice(0, 500);
}

function trimStructured(obj) {
  const s = JSON.stringify(obj);
  if (s.length < 60000) return obj;
  return { truncated: true, preview: s.slice(0, 60000) };
}

module.exports = { ClaudeProvider };
