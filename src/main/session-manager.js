'use strict';
// Owns sessions: creates provider adapters, persists metadata and transcripts,
// writes every raw protocol line to a per-session log file, and forwards the
// normalized event stream to the renderer in small batches.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ClaudeProvider } = require('./providers/claude');
const { CodexProvider } = require('./providers/codex');
const { GeminiProvider } = require('./providers/gemini');

const PROVIDER_CLASSES = { claude: ClaudeProvider, codex: CodexProvider, gemini: GeminiProvider };

class SessionManager {
  constructor({ userData, emit, getCommandPath, uiBridge, getSettings }) {
    this.dir = path.join(userData, 'sessions');
    this.logDir = path.join(userData, 'logs');
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.logDir, { recursive: true });
    this.emitToRenderer = emit;
    this.getCommandPath = getCommandPath;
    this.uiBridge = uiBridge || null; // lets agents show A2UI surfaces (see ui-bridge.js)
    this.getSettings = getSettings || (() => ({}));
    this.metas = new Map();
    this.providers = new Map();
    this.logStreams = new Map();
    this.queue = [];
    this.flushTimer = null;
    this.loadAll();
  }

  loadAll() {
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        if (data.meta?.id) this.metas.set(data.meta.id, data.meta);
      } catch { /* skip corrupt file */ }
    }
  }

  file(id) { return path.join(this.dir, `${id}.json`); }
  logFile(id) { return path.join(this.logDir, `${id}.jsonl`); }

  readFile(id) {
    try { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')); } catch { return { meta: this.metas.get(id), snapshot: null }; }
  }

  writeMeta(id) {
    const meta = this.metas.get(id);
    if (!meta) return;
    const data = this.readFile(id);
    data.meta = meta;
    fs.writeFileSync(this.file(id), JSON.stringify(data));
  }

  list() {
    return [...this.metas.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((m) => ({
      ...m, running: this.providers.has(m.id) && !!this.providers.get(m.id).busy,
    }));
  }

  create({ provider, cwd, model, effort, permissionMode, title, remoteControl }) {
    if (!PROVIDER_CLASSES[provider]) throw new Error(`Provedor desconhecido: ${provider}`);
    const id = crypto.randomUUID();
    const now = Date.now();
    const meta = {
      id, provider, cwd, title: title || 'Nova sessão', model: model || 'default', effort: effort || 'default',
      permissionMode: permissionMode || 'ask', remoteControl: !!remoteControl, nativeId: null, createdAt: now, updatedAt: now, logFile: this.logFile(id),
    };
    this.metas.set(id, meta);
    fs.writeFileSync(this.file(id), JSON.stringify({ meta, snapshot: null }));
    return meta;
  }

  // A session found in a CLI's own history (created outside the app): register it with its
  // native id so it resumes, and keep the converted history as the transcript snapshot.
  // fork: the original looks in use elsewhere, so the first resume creates a copy.
  createImported(desc, transcript) {
    const existing = [...this.metas.values()].find((m) => m.provider === desc.provider && (m.nativeId === desc.nativeId || m.imported?.nativeId === desc.nativeId));
    if (existing && !desc.fork) return existing;
    const id = crypto.randomUUID();
    const now = Date.now();
    const meta = {
      id, provider: desc.provider, cwd: desc.cwd, title: (desc.title || 'Sessão importada').slice(0, 100),
      model: 'default', effort: 'default', permissionMode: 'ask',
      nativeId: desc.nativeId, forkOnResume: !!desc.fork,
      imported: { from: desc.provider, nativeId: desc.nativeId, at: now, messages: transcript?.totalMessages ?? desc.messageCount ?? null, fork: !!desc.fork },
      createdAt: desc.createdAt || now, updatedAt: desc.updatedAt || now, logFile: this.logFile(id),
    };
    this.metas.set(id, meta);
    fs.writeFileSync(this.file(id), JSON.stringify({ meta, snapshot: { items: transcript?.items || [] } }));
    return meta;
  }

  load(id) {
    const data = this.readFile(id);
    return { meta: this.metas.get(id) || data.meta, snapshot: data.snapshot || null };
  }

  saveSnapshot(id, snapshot) {
    const data = this.readFile(id);
    data.meta = this.metas.get(id) || data.meta;
    data.snapshot = snapshot;
    fs.writeFileSync(this.file(id), JSON.stringify(data));
  }

  async ensureProvider(id) {
    if (this.providers.has(id)) return this.providers.get(id);
    this.starting = this.starting || new Map();
    if (this.starting.has(id)) return this.starting.get(id);
    const meta = this.metas.get(id);
    if (!meta) throw new Error('Sessão não encontrada');
    const Cls = PROVIDER_CLASSES[meta.provider];
    let provider = null;
    const promise = (async () => {
      try {
        let uiServer = null;
        if (this.uiBridge) {
          try { await this.uiBridge.start(); uiServer = this.uiBridge.mcpServerSpec(id); } catch { uiServer = null; }
        }
        const settings = this.getSettings() || {};
        provider = new Cls({ ...meta }, { commandPath: this.getCommandPath(meta.provider), uiServer, mcpStartupWaitMs: settings.claudeMcpStartupWaitMs });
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
    if (ev.kind === 'raw' || ev.kind === 'log') this.appendLog(id, ev);
    if (meta) {
      let dirty = false;
      if (ev.kind === 'info' && ev.nativeId && ev.nativeId !== meta.nativeId) {
        // After a fork the CLI reports the copy's id: from now on resume the copy, not the original.
        if (meta.forkOnResume) { meta.forkOnResume = false; meta.forkedFrom = meta.nativeId; }
        meta.nativeId = ev.nativeId;
        dirty = true;
      }
      if (ev.kind === 'info' && ev.model && ev.model !== meta.resolvedModel) { meta.resolvedModel = ev.model; dirty = true; }
      if (ev.kind === 'turn.end') { meta.updatedAt = Date.now(); meta.turns = (meta.turns || 0) + 1; dirty = true; }
      // Per-session totals kept in the metadata so project pages can sum them without loading transcripts.
      if (ev.kind === 'usage' && ev.scope === 'turn' && typeof ev.costUsd === 'number') meta.costUsd = (meta.costUsd || 0) + ev.costUsd;
      if (provider.meta.nativeId && provider.meta.nativeId !== meta.nativeId) { meta.nativeId = provider.meta.nativeId; dirty = true; }
      if (dirty) this.writeMeta(id);
    }
    this.queue.push({ sessionId: id, ...ev });
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 24);
  }

  flush() {
    this.flushTimer = null;
    if (!this.queue.length) return;
    const batch = this.queue;
    this.queue = [];
    this.emitToRenderer(batch);
  }

  appendLog(id, ev) {
    let s = this.logStreams.get(id);
    if (!s) {
      s = fs.createWriteStream(this.logFile(id), { flags: 'a' });
      this.logStreams.set(id, s);
    }
    s.write(JSON.stringify({ ts: ev.ts, kind: ev.kind, dir: ev.dir, level: ev.level, source: ev.source, line: ev.line, text: ev.text }) + '\n');
  }

  async send(id, text) {
    const meta = this.metas.get(id);
    if (meta) {
      if (meta.title === 'Nova sessão' || !meta.title) meta.title = text.replace(/\s+/g, ' ').trim().slice(0, 70) || 'Sessão';
      meta.updatedAt = Date.now(); // a message sent is the session's latest event (projects sort by it)
      this.writeMeta(id);
    }
    const p = await this.ensureProvider(id);
    await p.send(text);
    return this.metas.get(id);
  }

  async interrupt(id) {
    const p = this.providers.get(id);
    if (p) await p.interrupt();
  }

  async permission(id, requestId, response) {
    const p = this.providers.get(id);
    if (p) await p.respondPermission(requestId, response);
  }

  async update(id, patch) {
    const meta = this.metas.get(id);
    if (!meta) return null;
    const allowed = ['title', 'model', 'effort', 'permissionMode', 'cwd', 'pinned', 'remoteControl'];
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k)));
    Object.assign(meta, clean);
    this.writeMeta(id);
    const p = this.providers.get(id);
    if (p) await p.update(clean);
    return meta;
  }

  async refresh(id) {
    const p = await this.ensureProvider(id);
    await p.refresh();
  }

  async action(id, name, arg) {
    const p = await this.ensureProvider(id);
    if (name === 'setupSandbox' && p.setupSandbox) return p.setupSandbox();
    if (name === 'mcpRefresh') {
      if (!p.refreshMcp) throw new Error('Este provedor não informa o estado dos servidores MCP.');
      return p.refreshMcp();
    }
    if (name === 'remoteControl') {
      if (!p.setRemoteControl) throw new Error('Remote Control só existe para sessões do Claude.');
      const meta = this.metas.get(id);
      if (meta) { meta.remoteControl = !!arg; this.writeMeta(id); }
      return p.setRemoteControl(!!arg);
    }
    throw new Error(`Ação desconhecida: ${name}`);
  }

  // ---- A2UI requests coming from the agent's workspace_ui MCP tool -------------
  uiRequest(req) {
    this.uiRequests = this.uiRequests || new Map();
    this.uiRequests.set(req.requestId, req.sessionId);
    const p = this.providers.get(req.sessionId) || { meta: {} };
    this.onProviderEvent(req.sessionId, p, { kind: 'ui.request', ts: Date.now(), ...req, ts0: req.ts });
    this.onProviderEvent(req.sessionId, p, { kind: 'log', ts: Date.now(), level: 'info', source: 'a2ui', text: `${req.tool} pedido pelo agente (${req.wait ? 'aguardando resposta' : 'só exibição'})${req.title ? ': ' + req.title : ''}` });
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
      this.onProviderEvent(sessionId, p, { kind: 'log', ts: Date.now(), level: 'info', source: 'a2ui', text: `resposta enviada ao agente: ${JSON.stringify(result).slice(0, 400)}` });
    }
    return ok;
  }

  async stop(id) {
    if (this.uiBridge) this.uiBridge.cancelSession(id);
    const p = this.providers.get(id);
    if (!p) return;
    this.providers.delete(id);
    await p.dispose();
    this.onProviderEvent(id, p, { kind: 'status', ts: Date.now(), state: 'stopped', detail: 'Processo parado pelo usuário' });
  }

  async remove(id) {
    await this.stop(id);
    this.metas.delete(id);
    try { fs.unlinkSync(this.file(id)); } catch { /* ignore */ }
    const s = this.logStreams.get(id);
    if (s) { s.end(); this.logStreams.delete(id); }
  }

  async disposeAll() {
    for (const [, p] of this.providers) { try { await p.dispose(); } catch { /* ignore */ } }
    this.providers.clear();
    for (const [, s] of this.logStreams) s.end();
    this.logStreams.clear();
  }
}

module.exports = { SessionManager };
