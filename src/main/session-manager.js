'use strict';
const { cleanSelection } = require('./delegation-targets');
const noProject = require('./no-project');
// Owns sessions: creates provider adapters, persists metadata and transcripts,
// writes every raw protocol line to a per-session log file, and forwards the
// normalized event stream to the renderer in small batches.
//
// Messages reach a session through one path at a time (see serial()): the user's send and steer
// and the app's own deliveries (deliver(), used by the agent orchestrator) are queued per session
// from preparing the message until the provider has taken it, so two of them never both start a
// turn on an idle provider.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { on } = require('events');
const { ClaudeProvider } = require('./providers/claude');
const { CodexProvider } = require('./providers/codex');
const { GeminiProvider } = require('./providers/gemini');
const { ApiProvider } = require('./providers/api');
const { ManualProvider } = require('./providers/manual');
const attach = require('./attachments');
const { writeFileAtomic, removeLeftovers } = require('./atomic-write');
const { metadataFile, parseFile, separateResult, validId } = require('./transcript-data');
const { TranscriptHost } = require('./transcript-host');
const { changePlanningNotes } = require('./planning-notes');
const toolModes = require('./tool-modes');
const { contains, remapPath } = require('./projects');
const { ownedConversation } = require('./cli-relocate');
const toolModeStats = require('./tool-modes/stats');
const tokenLedger = require('./token-ledger');
const TM_ADAPTERS = { codex: require('./tool-modes/codex'), claude: require('./tool-modes/claude'), api: require('./tool-modes/api') };

// 'api': sessions of an API agent (OpenAI / Anthropic / Ollama with a key), see api-agents.js.
// 'manual': the user answers each message (providers/manual.js).
const PROVIDER_CLASSES = { claude: ClaudeProvider, codex: CodexProvider, gemini: GeminiProvider, api: ApiProvider, manual: ManualProvider };

class SessionManager {
  constructor({ userData, emit, getCommandPath, uiBridge, getSettings, apiAgents, kbServerSpec, agentsServerSpec, providerClasses, thumbFor }) {
    this.userData = userData;
    this.dir = path.join(userData, 'sessions');
    this.logDir = path.join(userData, 'logs');
    this.apiDir = path.join(userData, 'api-conversations'); // legacy API conversations, migrated by pi on first open
    // API agents run on pi: its config folder (app-owned, not ~/.pi) and one folder per session.
    this.piDir = path.join(userData, 'pi');
    this.apiAgents = apiAgents || null;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.logDir, { recursive: true });
    this.emitToRenderer = emit;
    this.getCommandPath = getCommandPath;
    this.uiBridge = uiBridge || null; // lets agents show OpenUI surfaces (see ui-bridge.js)
    this.kbServerSpec = kbServerSpec || (() => null); // id -> kb MCP server spec, or null when the KB is off
    // id -> agents MCP server spec (orchestrator.js), or null when delegation is off.
    this.agentsServerSpec = agentsServerSpec || (() => null);
    // Tests swap in fake adapters; the app always uses the real ones.
    this.providerClasses = { ...PROVIDER_CLASSES, ...(providerClasses || {}) };
    this.thumbFor = thumbFor || null; // (pathOrDataUrl) -> thumbnail data URL, made with Electron's nativeImage
    // One observer of every session's events (the orchestrator), called before the renderer gets
    // them. It also hears app-only events: 'interrupt.requested', 'session.removed', 'held.dropped'
    // (deliveries dropped by stop()) and 'ui.resolved' (an ask_user answered).
    this.eventListener = null;
    this.chains = new Map(); // session id -> tail of its message queue (serial())
    this.permissionRestarts = new Map(); // session id -> Codex turn being replaced
    this.held = new Map(); // session id -> deliveries waiting for the running turn to end
    this.unconfirmed = new Map(); // session id -> deliveries steered but not yet in the conversation
    this.getSettings = getSettings || (() => ({}));
    this.metas = new Map();
    this.providers = new Map();
    this.logStreams = new Map();
    this.trackers = new Map(); // session id -> tool mode metrics tracker (tool-modes/stats.js)
    this.queue = [];
    this.transcripts = new TranscriptHost(userData);
    this.detailsInFlight = new Map();
    this.background = new Map();
    this.closing = new Set();
    this.sending = new Map();
    this.flushTimer = null;
    this.loadAll();
  }

  loadAll() {
    removeLeftovers(this.dir);
    removeLeftovers(path.join(this.userData, 'session-meta'));
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const id = f.slice(0, -5);
        if (!validId(id)) continue;
        const meta = parseFile(metadataFile(this.userData, id)) || this.readFile(id).meta;
        if (meta?.id === id) this.metas.set(id, meta);
      } catch (e) { console.warn(`sessão ilegível, mantida no disco: ${path.join(this.dir, f)} (${e.message})`); }
    }
    noProject.sweep(this.userData, (name) => validId(name) && fs.existsSync(this.file(name)));
  }

  file(id) { return path.join(this.dir, `${id}.json`); }
  logFile(id) { return path.join(this.logDir, `${id}.jsonl`); }
  apiConversationFile(id) { return path.join(this.apiDir, `${id}.json`); }
  /** pi's folder for one API session: its conversation (JSONL) and models.json. */
  apiSessionDir(id) { return path.join(this.piDir, 'sessions', id); }

  // Only a missing file counts as empty. A file that cannot be read or parsed throws, so
  // that no write ever replaces a conversation with nothing.
  readFile(id) {
    let text;
    try { text = fs.readFileSync(this.file(id), 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return { meta: this.metas.get(id), snapshot: null };
      throw e;
    }
    return JSON.parse(text);
  }

  writeData(id, data) { writeFileAtomic(this.file(id), JSON.stringify(data)); }

  writeMeta(id) {
    const meta = this.metas.get(id);
    if (!meta || this.closing.has(id)) return Promise.resolve();
    return this.transcripts.call('metadata', id, { meta });
  }

  list() {
    return [...this.metas.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((m) => ({
      ...m, running: this.providers.has(m.id) && !!this.providers.get(m.id).busy,
    }));
  }

  // internal.id: the id to use (the orchestrator names a worker's worktree branch after it before
  // the session exists). Kept out of the first argument, which comes from the renderer.
  create({ provider, cwd, model, effort, permissionMode, title, remoteControl, agentId, toolMode: askedMode, worktree, delegation, delegationTargets }, internal = {}) {
    if (!this.providerClasses[provider]) throw new Error(`Provedor desconhecido: ${provider}`);
    let agent = null;
    if (provider === 'api') {
      agent = this.apiAgents && agentId ? this.apiAgents.get(agentId) : null;
      if (!agent) throw new Error('Escolha um agente de API.');
    }
    const id = typeof internal.id === 'string' && validId(internal.id) && !this.metas.has(internal.id) ? internal.id : crypto.randomUUID();
    const now = Date.now();
    // Tool Execution Mode, fixed per session: the one asked for (the dialog or a profile), else
    // the provider's saved preference (settings.toolModes), which asking does not change.
    const savedMode = (this.getSettings() || {}).toolModes?.[provider];
    const toolMode = toolModes.adapterFor(provider) ? [askedMode, savedMode].find(toolModes.isMode) || 'auto' : undefined;
    const folder = cwd || noProject.createFolder(this.userData, id);
    const meta = {
      id, provider, cwd: folder, title: title || 'Nova sessão', model: model || 'default', effort: effort || 'default',
      ...(toolMode ? { toolMode } : {}),
      permissionMode: permissionMode || 'ask', remoteControl: provider === 'claude' && !!remoteControl, nativeId: null, createdAt: now, updatedAt: now, logFile: this.logFile(id),
      ...(agent ? { agentId: agent.id, agentName: agent.name, agentKind: agent.kind } : {}),
      // A git worktree made for this session (main.js): cwd is inside it, `from` is where it was asked.
      ...(worktree ? { worktree } : {}),
      ...(noProject.isNoProject(this.userData, folder) ? { noProject: true } : {}),
      // A worker started by another agent (orchestrator.js): its link to the coordinator.
      ...(delegation ? { delegation } : {}),
      ...(delegationTargets && !delegation && provider !== 'manual' ? { delegationTargets: cleanSelection(delegationTargets) } : {}),
    };
    this.metas.set(id, meta);
    this.writeData(id, { meta, snapshot: null });
    return meta;
  }

  // A session found in a CLI's own history (created outside the app): register it with its
  // native id so it resumes, and keep the converted history as the transcript snapshot.
  // fork: the original looks in use elsewhere, so the first resume creates a copy.
  createImported(desc, transcript, options = {}) {
    const existing = [...this.metas.values()].find((m) => m.provider === desc.provider && (m.nativeId === desc.nativeId || m.imported?.nativeId === desc.nativeId));
    if (existing && !desc.fork) return existing;
    const id = crypto.randomUUID();
    const now = Date.now();
    const meta = {
      id, provider: desc.provider, cwd: desc.cwd, title: (desc.title || 'Sessão importada').slice(0, 100),
      model: options.model || 'default', effort: options.effort || 'default', permissionMode: options.permissionMode || 'ask',
      delegationTargets: cleanSelection(options.delegationTargets),
      ...(noProject.isNoProject(this.userData, desc.cwd) ? { noProject: true } : {}),
      ...(toolModes.isMode(options.toolMode) ? { toolMode: options.toolMode } : {}),
      ...(desc.provider === 'claude' && options.remoteControl ? { remoteControl: true } : {}),
      nativeId: desc.nativeId, forkOnResume: !!desc.fork,
      imported: {
        from: desc.provider, nativeId: desc.nativeId, at: now,
        messages: transcript?.totalMessages ?? desc.messageCount ?? null, fork: !!desc.fork,
        ...(desc.transferredFrom ? { transferredFrom: desc.transferredFrom } : {}),
      },
      createdAt: desc.createdAt || now, updatedAt: desc.updatedAt || now, logFile: this.logFile(id),
    };
    this.writeData(id, { meta, snapshot: { items: transcript?.items || [] } });
    this.metas.set(id, meta);
    return meta;
  }

  async load(id) {
    if (!this.metas.has(id)) throw new Error('Sessão não encontrada.');
    const data = await this.transcripts.call('load', id);
    if (!data) throw new Error('Sessão não encontrada.');
    return { meta: this.metas.get(id) || data.meta, snapshot: data.snapshot || null };
  }

  saveSnapshot(id, patch) {
    const meta = this.metas.get(id);
    if (!meta || this.closing.has(id)) return Promise.reject(new Error('Sessão indisponível.'));
    // In the metadata too: the window opens these sessions on its own to continue them.
    const waiting = !!(patch.fields?.autoResume && patch.fields.limitWait);
    if (waiting !== !!meta.limitResume) {
      if (waiting) meta.limitResume = true; else delete meta.limitResume;
      void this.writeMeta(id).catch((e) => console.error(`não foi possível salvar a sessão ${id}: ${e.message}`));
    }
    return this.transcripts.call('save', id, { meta, patch });
  }

  toolResult(id, ref, imageIndex) {
    if (!this.metas.has(id) || !validId(ref)) throw new Error('Resultado inválido.');
    return this.transcripts.call('result', id, { ref, imageIndex });
  }

  async updatePlanningNote(id, change) {
    const meta = this.metas.get(id);
    if (!meta) throw new Error('Sessão não encontrada');
    const previous = meta.planningNotes;
    const notes = changePlanningNotes(previous, change);
    meta.planningNotes = notes;
    try { await this.writeMeta(id); } catch (e) {
      if (meta.planningNotes === notes) meta.planningNotes = previous;
      throw e;
    }
    return notes;
  }

  async ensureProvider(id) {
    if (this.providers.has(id)) return this.providers.get(id);
    this.starting = this.starting || new Map();
    if (this.starting.has(id)) return this.starting.get(id);
    const meta = this.metas.get(id);
    if (!meta) throw new Error('Sessão não encontrada');
    const Cls = this.providerClasses[meta.provider];
    let provider = null;
    const promise = (async () => {
      try {
        // A manual session runs nothing: no MCP servers, no CLI.
        if (meta.provider === 'manual') {
          provider = new Cls({ ...meta }, {});
          provider.on('event', (ev) => this.onProviderEvent(id, provider, ev));
          await provider.start();
          this.providers.set(id, provider);
          return provider;
        }
        let uiServer = null;
        if (this.uiBridge) {
          try { await this.uiBridge.start(); uiServer = this.uiBridge.mcpServerSpec(id); } catch { uiServer = null; }
        }
        let kbServer = null;
        try { kbServer = await this.kbServerSpec(id); } catch { kbServer = null; }
        let agentsServer = null;
        try { agentsServer = await this.agentsServerSpec(id); } catch { agentsServer = null; }
        const settings = this.getSettings() || {};
        const thumbOpt = this.thumbFor ? { makeThumb: this.thumbFor } : {};
        // API sessions run on pi (providers/api), with their own MCP configuration.
        const extra = meta.provider === 'api'
          ? {
            ...thumbOpt,
            agent: this.apiAgents ? this.apiAgents.resolve(meta.agentId) : null,
            agentDir: path.join(this.piDir, 'agent'), sessionDir: this.apiSessionDir(id),
            legacyConversationFile: this.apiConversationFile(id),
            uiServer, kbServer, agentsServer,
            apiWebSearch: settings.apiWebSearch !== false,
          }
          : { ...thumbOpt, commandPath: this.getCommandPath(meta.provider), uiServer, kbServer, agentsServer, mcpStartupWaitMs: settings.claudeMcpStartupWaitMs };
        provider = new Cls({ ...meta }, extra);
        provider.on('event', (ev) => this.onProviderEvent(id, provider, ev));
        await provider.start();
        this.providers.set(id, provider);
        return provider;
      } catch (e) {
        if (provider) provider.dispose().catch(() => {});
        const stub = provider || { meta: {} };
        this.onProviderEvent(id, stub, { kind: 'status', ts: Date.now(), state: 'error', detail: e.message });
        this.onProviderEvent(id, stub, { kind: 'notice', ts: Date.now(), level: 'error', text: `Falha ao iniciar ${meta.provider}: ${e.message}` });
        throw e;
      } finally {
        this.starting.delete(id);
      }
    })();
    this.starting.set(id, promise);
    return promise;
  }

  onProviderEvent(id, provider, ev) {
    const meta = this.metas.get(id);
    // A stopped process still talks while it ends (up to 1.5 s), when a new one may be running the
    // session already: its last turn was closed by stop(), so only its logs matter now.
    if (provider.detached && (!meta || (ev.kind !== 'raw' && ev.kind !== 'log'))) return;
    if (ev.kind === 'turn.start') provider.openTurn = { id: ev.turnId, at: ev.ts };
    else if (ev.kind === 'turn.end') provider.openTurn = null;
    if (ev.kind === 'raw' || ev.kind === 'log') this.appendLog(id, ev);
    if (ev.kind === 'counters') {
      if (!meta || !tokenLedger.apply(meta, ev)) return;
      // During a turn its end saves the metadata.
      if (!provider.busy) void this.writeMeta(id).catch((e) => console.error(`não foi possível salvar a sessão ${id}: ${e.message}`));
      ev = { kind: 'token.total', ts: ev.ts, total: tokenLedger.publicTotal(meta) };
    }
    if (meta) {
      if (ev.kind === 'bg.list') {
        const tasks = new Set((ev.tasks || []).map((task) => task.taskId));
        if (tasks.size) this.background.set(id, tasks); else this.background.delete(id);
      } else if (ev.kind === 'bg.start' && ev.backgrounded !== false) {
        const tasks = this.background.get(id) || new Set();
        tasks.add(ev.taskId);
        this.background.set(id, tasks);
      } else if (ev.kind === 'bg.end' || (ev.kind === 'bg.update' && ev.status && ev.status !== 'running')) {
        const tasks = this.background.get(id);
        if (tasks?.delete(ev.taskId) && !tasks.size) this.background.delete(id);
      } else if (ev.kind === 'exit' || (ev.kind === 'status' && ev.state === 'stopped')) {
        this.background.delete(id);
      }
      let dirty = false;
      if (ev.kind === 'info' && ev.model && ev.model !== meta.resolvedModel) { meta.resolvedModel = ev.model; dirty = true; }
      if (ev.kind === 'turn.end') { meta.updatedAt = Date.now(); meta.turns = (meta.turns || 0) + 1; dirty = true; }
      // A manual session's message waiting for the user: kept so it can be answered after a restart.
      if (ev.kind === 'manual.awaiting') {
        meta.manualPending = { requestId: ev.requestId, text: ev.text, attachments: ev.attachments || [], at: ev.at || ev.ts };
        dirty = true;
      }
      if (ev.kind === 'manual.resolved' && meta.manualPending?.requestId === ev.requestId) { delete meta.manualPending; dirty = true; }
      if (toolModes.adapterFor(meta.provider)) {
        let tr = this.trackers.get(id);
        if (!tr) { tr = toolModeStats.createTracker(); this.trackers.set(id, tr); }
        if (toolModeStats.apply(tr, meta, ev, TM_ADAPTERS)) dirty = true;
      }
      // Per-session totals kept in the metadata so project pages can sum them without loading transcripts.
      if (ev.kind === 'usage' && ev.scope === 'turn' && typeof ev.costUsd === 'number') meta.costUsd = (meta.costUsd || 0) + ev.costUsd;
      // The id comes in an info event, but the provider may hold it already when another event
      // arrives first (Claude emits the tool mode before the info): one place handles both.
      const nativeId = (ev.kind === 'info' && ev.nativeId) || provider.meta.nativeId;
      if (nativeId && nativeId !== meta.nativeId) {
        // After a fork the CLI reports the copy's id: from now on resume the copy, not the original.
        if (meta.forkOnResume) { meta.forkOnResume = false; meta.forkedFrom = meta.nativeId; }
        meta.nativeId = nativeId;
        dirty = true;
      }
      // A failed write must not take the event stream down; the next change tries again.
      if (dirty) void this.writeMeta(id).catch((e) => console.error(`não foi possível salvar a sessão ${id}: ${e.message}`));
    }
    const restart = this.permissionRestarts.get(id);
    // A delegated run ends only if replacing its interrupted turn fails.
    if (restart && meta?.delegation && ev.kind === 'turn.end' && ev.turnId === restart.turnId && ev.stopReason === 'interrupted') restart.workerEnd = ev;
    else this.observe(id, ev);
    // Deliveries held while the turn ran go out now, after the provider has finished the turn
    // (it still updates its state right after emitting turn.end).
    if (ev.kind === 'turn.end' && this.held.has(id)) setTimeout(() => this.flushHeld(id), 0);
    this.queue.push({ sessionId: id, ...ev });
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 24);
  }

  flush() {
    this.flushTimer = null;
    if (!this.queue.length) return;
    const batch = this.queue;
    this.queue = [];
    const entries = new Map();
    const original = new Map();
    const preview = (id, event) => {
      const compact = separateResult(event.output, event.structured, (ref, body) => {
        if (!entries.has(id)) entries.set(id, []);
        entries.get(id).push([ref, body]);
      }, event.images);
      if (!compact) return event;
      return { ...event, ...compact, structured: undefined };
    };
    const cooked = batch.map((ev) => {
      if (ev.kind === 'tool.end') return preview(ev.sessionId, ev);
      if (ev.kind === 'program.link') return { ...ev, programs: (ev.programs || []).map((program) => preview(ev.sessionId, program)) };
      return ev;
    });
    for (const id of entries.keys()) this.detailsInFlight.set(id, (this.detailsInFlight.get(id) || 0) + 1);
    const run = async () => {
      await Promise.all([...entries].map(async ([id, results]) => {
        try { await this.transcripts.call('store', id, { entries: results }); }
        catch (e) { original.set(id, true); console.error(`Falha ao guardar resultados da sessão ${id}: ${e.message}`); }
        finally {
          const count = this.detailsInFlight.get(id);
          if (count === 1) this.detailsInFlight.delete(id); else this.detailsInFlight.set(id, count - 1);
        }
      }));
      this.emitToRenderer(cooked.map((ev, i) => original.has(ev.sessionId) ? batch[i] : ev));
    };
    // A compact result reaches the renderer only after its full version is durable.
    if (!entries.size && !this.forwarding) { this.emitToRenderer(batch); return; }
    const forwarding = (this.forwarding || Promise.resolve()).then(run);
    this.forwarding = forwarding;
    void forwarding.finally(() => { if (this.forwarding === forwarding) this.forwarding = null; }).catch(console.error);
  }

  appendLog(id, ev) {
    let s = this.logStreams.get(id);
    if (!s) {
      s = fs.createWriteStream(this.logFile(id), { flags: 'a' });
      this.logStreams.set(id, s);
      s.on('error', (error) => {
        if (this.logStreams.get(id) === s) this.logStreams.delete(id);
        console.error(`Falha no log da sessão ${id}: ${error.message}`);
      });
    }
    s.write(JSON.stringify({ ts: ev.ts, kind: ev.kind, dir: ev.dir, level: ev.level, source: ev.source, line: ev.line, text: ev.text }) + '\n');
  }

  // Validates a prompt and records it on the session's metadata (title, last activity).
  async prepareMessage(id, text, attachments) {
    text = typeof text === 'string' ? text : '';
    const files = attach.normalize(attachments); // re-read from disk; throws on a missing file
    if (!text.trim() && !files.length) throw new Error('Mensagem vazia.');
    const meta = this.metas.get(id);
    if (meta) {
      if (meta.title === 'Nova sessão' || !meta.title) meta.title = (text.replace(/\s+/g, ' ').trim() || attach.titleFor(files)).slice(0, 70) || 'Sessão';
      meta.updatedAt = Date.now(); // a message sent is the session's latest event (projects sort by it)
      await this.writeMeta(id);
    }
    return { text, files };
  }

  /**
   * Runs fn after every message already queued for this session (send, steer, deliver): from
   * preparing the message until the provider has taken it. A provider marks itself busy only after
   * its process is up, so without this a delivery and a send arriving together would both see an
   * idle provider and start two turns (two turn/start on one Codex thread).
   */
  serial(id, fn) {
    const run = (this.chains.get(id) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    this.chains.set(id, tail);
    void tail.then(() => { if (this.chains.get(id) === tail) this.chains.delete(id); });
    return run;
  }

  async send(id, text, attachments) {
    this.sending.set(id, (this.sending.get(id) || 0) + 1);
    try {
      return await this.serial(id, async () => {
        const msg = await this.prepareMessage(id, text, attachments);
        const p = await this.ensureProvider(id);
        const files = msg.files.length ? [msg.files] : [];
        // A delivery started a turn while this message waited: join that turn instead of
        // starting a second one (the provider would refuse or run them on top of each other).
        if (p.busy && typeof p.steer === 'function') {
          const r = await p.steer(msg.text, ...files);
          if (r?.consumed) this.confirmSteer(id, r.consumed, { text });
        } else await p.send(msg.text, ...files);
        return this.metas.get(id);
      });
    } finally {
      const count = this.sending.get(id);
      if (count === 1) this.sending.delete(id); else this.sending.set(id, count - 1);
    }
  }

  /**
   * The user's message was accepted by the running turn, but only `consumed` tells whether it
   * got into the conversation (Codex). When it did not, the interface takes it back to the queue.
   */
  confirmSteer(id, consumed, { messageId, text }) {
    void consumed.then((ok) => this.emitEvent(id, { kind: ok ? 'user.delivered' : 'user.dropped', messageId, ...(ok ? {} : { text }) }));
  }

  /** Whether this session's provider can redirect a running turn (see BaseProvider.steer). */
  canSteer(id) {
    const running = this.providers.get(id);
    const Cls = this.providerClasses[running?.meta?.provider || this.metas.get(id)?.provider];
    return typeof (running ? running.steer : Cls?.prototype.steer) === 'function';
  }

  /**
   * Message for the running turn (Ctrl+Enter). Returns { mode, meta }: 'steered' (joined the
   * running turn), 'started' (no turn was running: sent normally) or 'unsupported' (nothing was
   * sent: the provider has no native way to do it; the app queues the message instead).
   */
  async steer(id, text, attachments, messageId) {
    if (!this.canSteer(id)) return { mode: 'unsupported', meta: this.metas.get(id) };
    return this.serial(id, async () => {
      const msg = await this.prepareMessage(id, text, attachments);
      const running = this.providers.get(id);
      if (!running || !running.busy) {
        const p = await this.ensureProvider(id);
        if (msg.files.length) await p.send(msg.text, msg.files); else await p.send(msg.text);
        return { mode: 'started', meta: this.metas.get(id) };
      }
      const r = await running.steer(msg.text, msg.files, messageId);
      if (r?.consumed) {
        this.confirmSteer(id, r.consumed, { messageId, text });
        return { mode: 'steered', awaitingDelivery: !!messageId, meta: this.metas.get(id) };
      }
      return { mode: r?.mode || 'steered', awaitingDelivery: r?.awaitingDelivery, meta: this.metas.get(id) };
    });
  }

  /**
   * A message from the app itself (another agent's report or question, see orchestrator.js). It
   * shows in the transcript as a user message of origin `origin` (`from`: { sessionId, title,
   * provider } of the agent that sent it) and reaches the agent the only way that does not cut
   * its work: an idle session starts a turn with it (send), a busy one gets it in the running
   * turn (steer), and a provider without steer, or one that refuses it, gets it when the turn
   * ends. Resolves { mode: 'sent' | 'steered' | 'held', messageId? } (messageId: a 'user.delivered'
   * event with it follows once the agent has the message).
   */
  deliver(id, text, { origin = 'agent', from = null } = {}) {
    if (!this.metas.has(id)) return Promise.reject(new Error('Sessão não encontrada.'));
    if (typeof text !== 'string' || !text.trim()) return Promise.reject(new Error('Mensagem vazia.'));
    return this.serial(id, () => this.deliverNow(id, [{ text, origin, from }]));
  }

  /**
   * A message from a connected session (session-connections.js): an idle session starts a turn
   * with it, a busy one gets it in the running turn (steer). `record` runs before the CLI gets
   * the text and `show` puts it in the transcript. Resolves 'sent', 'steered', 'canceled' or
   * 'held' (no steer, or refused: `undo` takes the record back and the caller tries again when
   * the turn ends). A provider that only learns later whether the running turn got the text
   * (Codex) resolves { consumed: Promise<boolean> } instead: the caller shows or undoes it.
   */
  sendToPeer(id, text, { canSend, record, undo, show }) {
    return this.serial(id, async () => {
      const meta = this.metas.get(id);
      if (!meta || !canSend()) return 'canceled';
      const provider = await this.ensureProvider(id);
      if (!canSend()) return 'canceled';
      const busy = provider.busy;
      if (busy && typeof provider.steer !== 'function') return 'held';
      record();
      let error = null;
      const onEvent = (ev) => {
        if (ev.kind === 'turn.end' && (ev.isError || ev.limitReached)) error = ev.error || 'O agente encerrou o turno antes de aceitar a mensagem.';
      };
      let mode = 'sent';
      if (busy) {
        try {
          const r = await provider.steer(text, []);
          if (r?.mode === 'unsupported') { undo(); return 'held'; }
          if (r?.consumed) return { consumed: r.consumed };
          mode = r?.mode === 'started' ? 'sent' : 'steered';
        } catch (e) {
          undo();
          this.emitEvent(id, { kind: 'log', level: 'info', source: 'agents', text: `mensagem de sessão conectada aguardando o fim do turno (${e.message})` });
          return 'held';
        }
        show();
      } else {
        show();
        provider.on('event', onEvent);
        try { await provider.send(text); } finally { provider.off('event', onEvent); }
      }
      meta.updatedAt = Date.now();
      void this.writeMeta(id).catch(() => {});
      if (error) throw new Error(error);
      return mode;
    });
  }

  // Inside serial(). Several held messages go together, as one prompt.
  async deliverNow(id, items) {
    const meta = this.metas.get(id);
    if (!meta || this.closing.has(id)) throw new Error('Sessão indisponível.');
    const text = items.map((m) => m.text).join('\n\n');
    const shown = () => { for (const m of items) this.emitEvent(id, { kind: 'user.external', text: m.text, origin: m.origin, from: m.from }); };
    const running = this.providers.get(id);
    if (running && running.busy) {
      if (typeof running.steer === 'function') {
        try {
          // With the id, Claude Code says ('user.delivered') when the message gets into the conversation.
          const messageId = crypto.randomUUID();
          const r = await running.steer(text, [], messageId);
          if (r?.consumed) { this.awaitSteer(id, r.consumed, items, shown); return { mode: 'steered' }; }
          if (r?.mode !== 'unsupported') {
            shown();
            return { mode: r?.mode === 'started' ? 'sent' : 'steered', ...(r?.awaitingDelivery ? { messageId } : {}) };
          }
        } catch (e) {
          this.emitEvent(id, { kind: 'log', level: 'info', source: 'agents', text: `mensagem de agente aguardando o fim do turno (${e.message})` });
        }
      }
      const list = this.held.get(id) || [];
      list.push(...items);
      this.held.set(id, list);
      return { mode: 'held' };
    }
    meta.updatedAt = Date.now(); // like a message sent: the session's latest event
    void this.writeMeta(id).catch(() => {});
    const p = await this.ensureProvider(id);
    // A provider that became busy while it started (an external turn) takes it like above.
    if (p.busy) return this.deliverNow(id, items);
    shown();
    await p.send(text);
    return { mode: 'sent' };
  }

  /** App messages steered into a turn that may still drop them (see confirmSteer). */
  awaitSteer(id, consumed, items, shown) {
    const waiting = this.unconfirmed.get(id) || new Set();
    this.unconfirmed.set(id, waiting.add(items));
    void consumed.then((ok) => {
      if (!waiting.delete(items)) return; // stop() took them over
      if (ok) return shown();
      if (this.closing.has(id) || this.disposing) return;
      this.held.set(id, [...items, ...(this.held.get(id) || [])]);
      return this.flushHeld(id); // the turn is over: nothing else would send them
    });
  }

  flushHeld(id) {
    const items = this.held.get(id);
    if (!items || !items.length) { this.held.delete(id); return Promise.resolve(null); }
    this.held.delete(id);
    return this.serial(id, () => this.deliverNow(id, items)).catch((e) => {
      console.error(`não foi possível entregar mensagens à sessão ${id}: ${e.message}`);
      this.emitEvent(id, { kind: 'notice', level: 'error', text: `Não foi possível entregar uma mensagem de agente: ${e.message}` });
    });
  }

  /** An event made by the app (not the CLI) for this session: same path as the provider's own. */
  emitEvent(id, ev) {
    if (!this.metas.has(id)) return;
    this.onProviderEvent(id, this.providers.get(id) || { meta: {} }, { ts: Date.now(), ...ev });
  }

  // The orchestrator watches every session; a failure there must not stop the event stream.
  observe(id, ev) {
    if (!this.eventListener) return;
    try { this.eventListener(id, ev); } catch (e) { console.error(`observador de eventos falhou: ${e.stack || e.message}`); }
  }

  /** Pasted bytes (a clipboard image) saved as a file of this session, ready to attach. */
  saveAttachment(id, name, bytes) {
    if (!this.metas.has(id)) throw new Error('Sessão não encontrada.');
    return attach.saveBytes(this.userData, id, name, bytes);
  }

  async interrupt(id) {
    const restart = this.permissionRestarts.get(id);
    if (restart) restart.canceled = true;
    this.observe(id, { kind: 'interrupt.requested', ts: Date.now() });
    const p = this.providers.get(id);
    if (p) await p.interrupt();
  }

  restartCodexTurn(id, turnId, permissionMode) {
    return this.serial(id, async () => {
      const meta = this.metas.get(id);
      const provider = this.providers.get(id);
      if (meta?.provider !== 'codex' || meta.permissionMode !== permissionMode || this.closing.has(id)) return false;
      if (!provider?.busy || !provider.turnId || (turnId && provider.turnId !== turnId)) return false;
      if (provider.turnPermissionMode === permissionMode) return false;
      const target = provider.turnId;
      const restart = { turnId: target, canceled: false, workerEnd: null };
      this.permissionRestarts.set(id, restart);
      const controller = new AbortController();
      const timeout = AbortSignal.timeout(30000);
      const signal = AbortSignal.any([controller.signal, timeout]);
      const ended = (async () => {
        for await (const [event] of on(provider, 'event', { signal })) {
          if (event.kind === 'turn.end' && event.turnId === target) return event;
        }
      })();
      try {
        const [turn] = await Promise.all([ended, provider.interrupt(target)]);
        if (turn.stopReason !== 'interrupted' || provider.busy || restart.canceled) return false;
        if (this.providers.get(id) !== provider || this.closing.has(id) || meta.permissionMode !== permissionMode) return false;
        const text = 'Continue de onde parou no turno anterior, aproveitando o que já foi feito.';
        this.emitEvent(id, { kind: 'user.external', text, origin: 'permission-change' });
        await provider.send(text);
        restart.workerEnd = null;
        return true;
      } catch (error) {
        if (timeout.aborted && error.name === 'AbortError') throw new Error('O Codex não confirmou a interrupção do turno a tempo.');
        throw error;
      } finally {
        controller.abort();
        this.permissionRestarts.delete(id);
        if (restart.workerEnd) this.observe(id, restart.workerEnd);
      }
    });
  }

  /** The user's answer to a manual session's pending message (providers/manual.js). */
  async respondManual(id, requestId, text, attachments) {
    const meta = this.metas.get(id);
    if (!meta || meta.provider !== 'manual') throw new Error('Sessão manual não encontrada.');
    const files = attach.normalize(attachments);
    text = typeof text === 'string' ? text : '';
    if (!text.trim() && !files.length) throw new Error('Resposta vazia.');
    const p = await this.ensureProvider(id);
    await p.respond(requestId, text, files);
    return this.metas.get(id);
  }

  async permission(id, requestId, response) {
    const p = this.providers.get(id);
    if (p) await p.respondPermission(requestId, response);
  }

  async update(id, patch) {
    const meta = this.metas.get(id);
    if (!meta) return null;
    const allowed = ['title', 'model', 'effort', 'permissionMode', 'cwd', 'pinned', 'remoteControl', 'toolMode', 'archivedAt', 'delegationTargets'];
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k)));
    if (meta.delegation?.readOnly) delete clean.permissionMode;
    if ('delegationTargets' in clean) {
      if (meta.delegation) delete clean.delegationTargets;
      else clean.delegationTargets = cleanSelection(clean.delegationTargets);
    }
    if ('toolMode' in clean && (!toolModes.adapterFor(meta.provider) || !toolModes.isMode(clean.toolMode))) delete clean.toolMode;
    // Archived (out of the sidebar, listed on the project page): when it was, or null to bring it back.
    if ('archivedAt' in clean && clean.archivedAt !== null && !(Number.isFinite(clean.archivedAt) && clean.archivedAt > 0)) delete clean.archivedAt;
    Object.assign(meta, clean);
    if (meta.archivedAt === null) delete meta.archivedAt;
    if ('archivedAt' in clean && meta.archivedAt) this.observe(id, { kind: 'session.archived', ts: Date.now() });
    await this.writeMeta(id);
    // Archiving is the app's own business: the CLI never hears about it.
    const { archivedAt: _archived, delegationTargets: _targets, ...forProvider } = clean;
    // A provider still starting was built from the old metadata: it gets the patch once ready.
    let p = this.providers.get(id);
    if (!p && this.starting?.has(id)) p = await this.starting.get(id).catch(() => null);
    if (p && Object.keys(forProvider).length) await p.update(forProvider);
    return meta;
  }

  async refresh(id) {
    const p = await this.ensureProvider(id);
    await p.refresh();
  }

  async action(id, name, arg) {
    if (name === 'stopTask' || name === 'taskOutput') {
      // Background tasks live inside the running CLI process: never start one just for this.
      if (typeof arg !== 'string' || !arg) throw new Error('Tarefa não informada.');
      const running = this.providers.get(id);
      const provider = running?.meta?.provider || this.metas.get(id)?.provider;
      const handler = running ? running[name] : this.providerClasses[provider]?.prototype[name];
      if (typeof handler !== 'function') throw new Error(name === 'stopTask' ? 'Este provedor não permite parar tarefas em background.' : 'Este provedor não disponibiliza a saída de tarefas em background.');
      if (!running) throw new Error(name === 'stopTask' ? 'O processo desta sessão não está em execução — a tarefa já foi encerrada.' : 'Saída desta tarefa não encontrada.');
      return running[name](arg);
    }
    const p = await this.ensureProvider(id);
    if (name === 'setupSandbox' && p.setupSandbox) return p.setupSandbox();
    if (name === 'mcpRefresh') {
      if (!p.refreshMcp) throw new Error('Este provedor não informa o estado dos servidores MCP.');
      return p.refreshMcp();
    }
    if (name === 'remoteControl') {
      if (!p.setRemoteControl) throw new Error('Remote Control só existe para sessões do Claude.');
      const meta = this.metas.get(id);
      if (meta) { meta.remoteControl = !!arg; await this.writeMeta(id); }
      return p.setRemoteControl(!!arg);
    }
    throw new Error(`Ação desconhecida: ${name}`);
  }

  // ---- Questions from workspace_ui.ask_user --------------------------------------------
  uiRequest(req) {
    this.uiRequests = this.uiRequests || new Map();
    this.uiRequests.set(req.requestId, req.sessionId);
    const p = this.providers.get(req.sessionId) || { meta: {} };
    this.onProviderEvent(req.sessionId, p, { kind: 'ui.request', ts: Date.now(), ...req, ts0: req.ts });
    this.onProviderEvent(req.sessionId, p, { kind: 'log', ts: Date.now(), level: 'info', source: 'workspace_ui', text: `ask_user aguardando resposta${req.title ? ': ' + req.title : ''}` });
  }

  uiCancel({ requestId, reason }) {
    const sessionId = this.uiRequests?.get(requestId);
    if (!sessionId) return;
    this.uiRequests.delete(requestId);
    const p = this.providers.get(sessionId) || { meta: {} };
    this.onProviderEvent(sessionId, p, { kind: 'ui.cancel', ts: Date.now(), requestId, reason });
  }

  uiResolve(requestId, result) {
    const sessionId = this.uiRequests?.get(requestId);
    const ok = this.uiBridge ? this.uiBridge.resolve(requestId, result) : false;
    if (sessionId) {
      this.uiRequests.delete(requestId);
      const p = this.providers.get(sessionId) || { meta: {} };
      this.onProviderEvent(sessionId, p, { kind: 'log', ts: Date.now(), level: 'info', source: 'workspace_ui', text: `resposta enviada ao agente: ${JSON.stringify(result).slice(0, 400)}` });
      // The renderer drops the form on its own; the orchestrator needs to know the wait is over.
      this.observe(sessionId, { kind: 'ui.resolved', ts: Date.now(), requestId });
    }
    return ok;
  }

  async stop(id, detail = 'Processo parado pelo usuário') {
    this.observe(id, { kind: 'session.stopping', ts: Date.now() });
    if (this.uiBridge) this.uiBridge.cancelSession(id);
    // Deliveries waiting for the turn to end must not start the process again when it does: the
    // orchestrator hands its reports over once more when the session is next ready.
    const waiting = this.unconfirmed.get(id);
    const held = [...[...(waiting || [])].flat(), ...(this.held.get(id) || [])];
    waiting?.clear();
    if (held.length) { this.held.delete(id); this.observe(id, { kind: 'held.dropped', ts: Date.now(), items: held }); }
    // A turn cut by stopping the process was stopped by the user (not a failure of the agent).
    if (this.providers.get(id)?.busy) this.observe(id, { kind: 'interrupt.requested', ts: Date.now() });
    if (!this.providers.has(id) && this.starting?.has(id)) await this.starting.get(id).catch(() => null);
    const p = this.providers.get(id);
    if (!p) return;
    this.providers.delete(id);
    await p.dispose();
    this.detach(id, p, { state: 'stopped', detail });
  }

  /**
   * The last events of a provider taken out of its session: the end of the turn it was running
   * (nobody else would report it) and the end of its process. Nothing else it says counts.
   */
  detach(id, p, status) {
    const ts = Date.now();
    // A manual session's pending message stays open: it can still be answered. A deleted session
    // has no turn to report.
    if (p.openTurn && p.meta?.provider !== 'manual' && !this.closing.has(id)) {
      const { id: turnId, at } = p.openTurn;
      this.onProviderEvent(id, p, { kind: 'turn.end', ts, turnId, stopReason: 'interrupted', isError: false, durationMs: at ? ts - at : undefined });
    }
    this.onProviderEvent(id, p, { kind: 'exit', ts, code: null, signal: null });
    this.onProviderEvent(id, p, { kind: 'status', ts, ...status });
    p.detached = true;
  }

  /** Sessions of this CLI whose process is running or starting (they keep the old version after an update). */
  liveFor(provider) {
    return [...this.metas.values()]
      .filter((m) => m.provider === provider && (this.providers.has(m.id) || !!this.starting?.has(m.id)))
      .map((m) => ({ id: m.id, title: m.title, busy: !!this.providers.get(m.id)?.busy }));
  }

  /** Sessions working in `folder` or below it, with the state of their CLI process. */
  inFolder(folder) {
    return [...this.metas.values()].filter((m) => contains(folder, m.cwd)).map((m) => {
      const p = this.providers.get(m.id);
      return {
        id: m.id, title: m.title, provider: m.provider, cwd: m.cwd, process: !!p || !!this.starting?.has(m.id), busy: !!p?.busy,
        nativeId: m.nativeId || null, owned: ownedConversation(m), // owned: the CLI conversation was created by the app
      };
    });
  }

  /**
   * The folder `from` moved to `to` (project-move.js, after stopping their processes): the
   * sessions in it work in the new path from now on. Returns the ids that changed.
   */
  async relocate(from, to) {
    const changed = [];
    const writes = [];
    for (const meta of this.metas.values()) {
      let touched = false;
      const next = remapPath(meta.cwd, from, to);
      if (next && next !== meta.cwd) { meta.cwd = next; touched = true; }
      // A worktree session belongs to the folder it was asked in (its repository), which may move.
      const wt = meta.worktree;
      if (wt) {
        const moved = { from: remapPath(wt.from, from, to), repo: remapPath(wt.repo, from, to), path: remapPath(wt.path, from, to) };
        if (moved.from || moved.repo || moved.path) {
          meta.worktree = { ...wt, from: moved.from || wt.from, repo: moved.repo || wt.repo, path: moved.path || wt.path };
          touched = true;
        }
      }
      if (!touched) continue;
      writes.push(this.writeMeta(meta.id).catch((e) => console.error(`não foi possível salvar a sessão ${meta.id}: ${e.message}`)));
      changed.push(meta.id);
    }
    await Promise.all(writes);
    return changed;
  }

  async remove(id) {
    if (!this.metas.has(id) || this.closing.has(id)) return;
    // As it was before stopping (the observer learns what the session was doing when deleted).
    const meta = structuredClone(this.metas.get(id));
    this.closing.add(id);
    const proc = this.providers.get(id)?.proc;
    try {
      await this.stop(id);
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.flush();
      await this.forwarding;
      await this.transcripts.call('remove', id);
      this.metas.delete(id);
      this.background.delete(id);
      this.held.delete(id);
    } finally { this.closing.delete(id); }
    this.observe(id, { kind: 'session.removed', ts: Date.now(), meta });
    this.releaseFolder(meta.cwd, proc);
    try { fs.unlinkSync(this.apiConversationFile(id)); } catch { /* not an API session */ }
    try { fs.rmSync(this.apiSessionDir(id), { recursive: true, force: true }); } catch { /* not an API session */ }
    if (/^[\w.-]+$/.test(id)) fs.rmSync(path.join(this.userData, 'attachments', id), { recursive: true, force: true }); // pasted images
    const s = this.logStreams.get(id);
    if (s) { s.end(); this.logStreams.delete(id); }
  }

  /**
   * Removes the empty folder of a deleted "Sem projeto" session. Its CLI may take a moment to end,
   * and Windows keeps a folder while a process works in it: tried again after that.
   */
  releaseFolder(cwd, proc) {
    const clean = () => {
      if ([...this.metas.values()].some((m) => m.cwd === cwd)) return true;
      return noProject.removeIfEmpty(this.userData, cwd);
    };
    if (clean() || !proc || proc.exitCode !== null || proc.signalCode) return;
    proc.once('exit', () => { for (const ms of [50, 1000, 5000]) setTimeout(clean, ms).unref(); });
  }

  /**
   * An API agent was edited or removed: its idle sessions drop their running adapter so the
   * next message starts with the new settings (key, URL, instructions). Busy ones keep going.
   */
  async apiAgentChanged(agentId, removed = false) {
    const agent = !removed && this.apiAgents ? this.apiAgents.get(agentId) : null;
    for (const meta of this.metas.values()) {
      if (meta.provider !== 'api' || meta.agentId !== agentId) continue;
      if (agent && (meta.agentName !== agent.name || meta.agentKind !== agent.kind)) {
        meta.agentName = agent.name;
        meta.agentKind = agent.kind;
        await this.writeMeta(meta.id);
      }
      const p = this.providers.get(meta.id);
      if (p && !p.busy) {
        this.providers.delete(meta.id);
        await p.dispose();
        this.detach(meta.id, p, { state: 'idle', detail: removed ? 'Agente removido' : 'Agente atualizado: reinicia na próxima mensagem' });
      }
    }
  }

  async disposeAll() {
    this.disposing = true; // no delivery may start a process again from here on
    for (const [, p] of this.providers) { try { await p.dispose(); } catch { /* ignore */ } }
    this.providers.clear();
    this.background.clear();
    for (const [, s] of this.logStreams) s.end();
    this.logStreams.clear();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flush();
    await this.forwarding;
    await this.transcripts.drain();
  }
}

module.exports = { SessionManager };
