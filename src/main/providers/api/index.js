'use strict';
// Agente de API: uma sessão conduzida pelo pi (@earendil-works/pi-coding-agent) com a chave de
// API do agente, em vez de um CLI oficial. O loop do agente, as ferramentas (read, bash, edit,
// write, grep, find, ls), o codemode e o cliente MCP são os do pi; este adaptador só:
//
//   - inicia o processo hospedeiro (pi-host.mjs) com a configuração da sessão (pi-config.js);
//   - conversa com ele pelo protocolo RPC do pi (JSONL: comandos, respostas e eventos);
//   - traduz os eventos do pi nos eventos normalizados do app (../base.js), para que transcript,
//     inspetor, eventos brutos e logs funcionem como nas sessões dos CLIs;
//   - responde aos pedidos de permissão que a extensão do app (no hospedeiro) faz pelo
//     subprotocolo de UI de extensões.
//
// A conversa fica no formato do pi em <userData>/pi/sessions/<id da sessão>/ e é retomada quando o
// processo reinicia (troca de modelo ou de modo de execução, reinício do app).

const fs = require('fs');
const path = require('path');
const { BaseProvider, toolKind, toolTitle, killTree } = require('../base');
const toolModes = require('../../tool-modes');
const apiToolMode = require('../../tool-modes/api');
const attach = require('../../attachments');
const toolImages = require('../../tool-images');
const { KINDS, listModels, ollamaContext, knownWindow, priceFor } = require('./catalog');
const { buildHostConfig, thinkingFor } = require('./pi-config');

// The host runs as a separate process: in a packaged build it must be a real file.
const HOST_SCRIPT = path.join(__dirname, 'pi-host.mjs').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
const PERMISSION_TITLE = 'mw:permission ';
const START_TIMEOUT_MS = 60000;
const COMMAND_TIMEOUT_MS = 30000;
const MAX_INLINE_BYTES = 5 * 1024 * 1024;
const estTokens = (chars) => Math.ceil(chars / 4);
/** Images of a pi tool result (inline base64 blocks or image paths), thumbed for the transcript. */
function resultImages(result, input, makeThumb, cwd) {
  try { return toolImages.imagesFor(result?.content, input, makeThumb, cwd); } catch { return undefined; }
}

/** Text of a pi tool result (content blocks), images named instead of inlined. */
function resultText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.map((c) => (c && c.type === 'text' ? c.text : c && c.type === 'image' ? `[imagem ${c.mimeType || ''}]` : '')).filter(Boolean).join('\n');
  if (text) return text;
  if (typeof result.structuredContent === 'string') return result.structuredContent;
  return '';
}

const exitCodeOf = (result) => {
  const s = result && (result.structuredContent || result.details);
  const v = s && (s.exit_code ?? s.exitCode);
  return Number.isInteger(v) ? v : undefined;
};

/** The first line of a codemode script, for its card title. */
function scriptTitle(args) {
  const code = typeof args === 'string' ? args : args && (args.code || args.script || args.source || '');
  const line = String(code || '').split('\n').find((l) => l.trim() && !l.startsWith('// @options')) || '';
  return `codemode: ${line.trim().slice(0, 100) || 'script (JavaScript)'}`;
}

class ApiProvider extends BaseProvider {
  /**
   * meta: session metadata (provider 'api', agentId, model, effort, permissionMode, toolMode, cwd…)
   * options.agent: { id, name, kind, baseUrl, apiKey, model, systemPrompt } (key decrypted)
   * options.agentDir / options.sessionDir: pi's config folder (app-owned) and this session's folder
   * options.uiServer / kbServer / agentsServer: the app's MCP servers for this session, or null
   * options.apiWebSearch: register Free Search MCP for this session
   */
  constructor(meta, options = {}) {
    super(meta, { ...options, commandPath: options.commandPath || process.execPath });
    this.agent = options.agent || null;
    this.cmdSeq = 0;
    this.commands = new Map();   // command id -> { resolve, reject, timer }
    this.permissions = new Map(); // app requestId -> { uiId, toolName }
    this.permSeq = 0;
    this.turnSeq = 0;
    this.blockSeq = 0;
    this.turn = null;
    this.models = [];
    this.windows = new Map();
    this.relaunchWanted = false;
    this.piVersion = null;
    this.quietExits = 0;         // processes stopped on purpose: their 'exit' is not news
  }

  event(kind, payload) {
    if (kind === 'exit' && this.quietExits > 0) { this.quietExits--; return; }
    super.event(kind, payload);
  }

  get kind() { return this.agent?.kind; }

  model() {
    return (this.meta.model && this.meta.model !== 'default' ? this.meta.model : this.agent?.model) || '';
  }

  requestedToolMode() { return toolModes.isMode(this.meta.toolMode) ? this.meta.toolMode : 'auto'; }
  effectiveToolMode() { return apiToolMode.effectiveFor(this.requestedToolMode()); }

  emitToolMode() {
    const requested = this.requestedToolMode();
    const model = this.model() || null;
    const caps = apiToolMode.capabilities(model, requested);
    this.event('toolmode', toolModes.state('api', {
      requested, model, modelLabel: caps.modelLabel, supported: caps.supported,
      predicted: caps.predicted, predictedReason: caps.predictedReason,
      effective: this.effectiveToolMode(), effectiveSource: 'pi (ferramentas ativas definidas pelo app ao iniciar o processo)',
      overriddenBy: caps.overriddenBy, notes: caps.notes, locked: null,
      grouping: 'exact',
      groupingNote: 'As chamadas que um script do codemode faz chegam do pi com o id do script (parentToolCallId) e aparecem como filhas dele.',
      mechanism: apiToolMode.MECHANISM, cliVersion: this.piVersion,
    }));
  }

  // ---- lifecycle ---------------------------------------------------------------------------
  async start() {
    const a = this.agent;
    if (!a) throw new Error('Agente de API não encontrado. Ele pode ter sido removido: crie outra sessão com um agente existente.');
    if (!KINDS[a.kind]) throw new Error(`Tipo de API desconhecido: ${a.kind}`);
    if (KINDS[a.kind].needsKey && !a.apiKey && !a.baseUrl) throw new Error(`O agente "${a.name}" não tem chave de API. Edite o agente e informe a chave.`);
    if (!this.model()) throw new Error(`Nenhum modelo definido. Escolha um modelo no seletor da sessão ou edite o agente "${a.name}".`);
    this.meta.nativeId = this.meta.id;
    this.event('info', {
      nativeId: this.meta.id, model: this.model(), cwd: this.meta.cwd,
      version: 'pi', permissionMode: this.meta.permissionMode, account: a.name,
      apiAgent: { id: a.id, name: a.name, kind: a.kind, baseUrl: a.baseUrl || KINDS[a.kind].defaultBaseUrl },
      models: [{ id: 'default', label: a.model ? `Padrão do agente (${a.model})` : 'Padrão do agente' }],
    });
    this.event('limits', {
      windows: [],
      note: a.kind === 'ollama'
        ? 'Modelo local (Ollama): sem limites de plano nem custo por token.'
        : 'Agente via API (pi): cobrança por token na sua conta da API, sem janelas de uso de assinatura. O custo é o que o pi calcula pela tabela de preços do modelo.',
    });
    this.emitToolMode();
    await this.launch();
    this.status('ready', `Pronto · ${a.name}`);
    this.loadModels().catch(() => {});
  }

  /**
   * What the app knows of the current model, for declaring it when pi's catalog does not.
   * Precedence for the window: the agent's manual value (the user's word, wins over
   * everything) → the endpoint's own listing → the built-in family table → the 128k default
   * in pi-config. `manual` marks the first tier so pi-config also overrides pi's catalog.
   * maxTokens (output limit per response) is only ever the agent's manual value: without it pi's
   * catalog decides for the official providers, and pi-config's default for the others.
   */
  async modelInfo(model) {
    let contextWindow = this.agent?.contextWindow || null;
    const manual = !!contextWindow;
    if (!contextWindow) contextWindow = this.windows.get(model) || knownWindow(model) || null;
    if (!contextWindow && this.kind === 'ollama') {
      try { contextWindow = (await ollamaContext(this.agent, model))?.max || null; } catch { contextWindow = null; }
    }
    return { contextWindow, manual, maxTokens: this.agent?.maxOutput || null, cost: priceFor(this.kind, model) };
  }

  async launch() {
    const model = this.model();
    const { env } = buildHostConfig({
      agent: this.agent, meta: this.meta, modelId: model, toolMode: this.effectiveToolMode(),
      agentDir: this.options.agentDir, sessionDir: this.options.sessionDir,
      legacyConversationFile: this.options.legacyConversationFile,
      modelInfo: await this.modelInfo(model),
      uiServer: this.options.uiServer, kbServer: this.options.kbServer, agentsServer: this.options.agentsServer,
      apiWebSearch: this.options.apiWebSearch,
      mcpStartupWaitMs: this.options.mcpStartupWaitMs,
    });
    this.status('starting', 'Iniciando o pi…');
    const proc = this.spawnProcess([HOST_SCRIPT], {
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      ipc: true,
      onLine: (msg) => { if (this.proc === proc) this.onMessage(msg); },
      onExit: (code, signal) => this.onExit(proc, code, signal),
    });
    this.proc = proc;
    this.relaunchWanted = false;
    // Send credentials over the private bootstrap channel, outside the logged JSONL protocol.
    await new Promise((resolve, reject) => {
      proc.send({ apiKey: this.agent.apiKey || '' }, (error) => error ? reject(error) : resolve());
    });
    const state = await this.command({ type: 'get_state' }, START_TIMEOUT_MS);
    this.sessionState = state || {};
    const m = state && state.model;
    // Only a listing-sourced window is trusted here: pi merely echoes the value it was
    // declared with, so recording it back would lock in the 128k default as if discovered
    // (the `manual` value needs no recording either — it comes from the agent every launch).
    if (m && m.contextWindow && !this.agent?.contextWindow && knownWindow(m.id)) this.windows.set(m.id, m.contextWindow);
    else if (m && m.contextWindow) this.windows.delete(m.id);
    // A model with no price (declared by the app without one): pi counts zero; the app shows unknown.
    const c = m && m.cost;
    this.priceUnknown = !!c && !c.input && !c.output && this.kind !== 'ollama';
    this.event('info', {
      model: m ? m.id : model,
      ...(m ? { modelLabel: m.name } : {}),
    });
    return state;
  }

  stopProcess() {
    const proc = this.proc;
    this.proc = null;
    for (const [, c] of this.commands) { clearTimeout(c.timer); c.reject(new Error('O processo do pi foi encerrado.')); }
    this.commands.clear();
    if (!proc) return;
    proc.stopping = true;
    if (proc.exitCode === null && !proc.signalCode) this.quietExits++;
    try { proc.stdin && proc.stdin.end(); } catch { /* gone */ }
    // An orderly shutdown takes a moment; past that, end the whole tree (bash, MCP servers).
    setTimeout(() => killTree(proc), 1500).unref?.();
  }

  onExit(proc, code, signal) {
    if (proc.stopping || this.disposed) return;
    if (this.proc === proc) this.proc = null;
    for (const [, c] of this.commands) { clearTimeout(c.timer); c.reject(new Error(`O processo do pi encerrou (código ${code ?? signal}).`)); }
    this.commands.clear();
    const text = `O processo do pi encerrou inesperadamente (código ${code ?? signal}). A próxima mensagem o inicia de novo e retoma a conversa.`;
    if (this.turn) this.endTurn({ error: text });
    else this.event('notice', { level: 'error', text });
    this.status('ready', 'Pronto (o pi será reiniciado)');
  }

  async ensureProcess() {
    if (this.proc) return;
    await this.launch();
  }

  // ---- protocol ----------------------------------------------------------------------------
  command(obj, timeoutMs = COMMAND_TIMEOUT_MS) {
    const id = `c${++this.cmdSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.commands.delete(id);
        reject(new Error(`O pi não respondeu a ${obj.type} em ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      this.commands.set(id, { resolve, reject, timer });
      try {
        // Images are logged by size, not their base64.
        const shown = obj.images ? { ...obj, id, images: obj.images.map((i) => ({ ...i, data: `[base64: ${i.data.length} caracteres]` })) } : null;
        this.writeLine(this.proc, { ...obj, id }, shown);
      } catch (e) {
        clearTimeout(timer);
        this.commands.delete(id);
        reject(e);
      }
    });
  }

  onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'response') {
      const c = msg.id ? this.commands.get(msg.id) : null;
      if (!c) return;
      this.commands.delete(msg.id);
      clearTimeout(c.timer);
      if (msg.success) c.resolve(msg.data);
      else c.reject(new Error(msg.error || `${msg.command} falhou`));
      return;
    }
    if (msg.type === 'extension_ui_request') { this.onUiRequest(msg); return; }
    this.onSessionEvent(msg);
  }

  onUiRequest(r) {
    if (r.method === 'setStatus' && r.statusKey === 'mw') {
      let data = {};
      try { data = JSON.parse(r.statusText || '{}'); } catch { return; }
      if (data.version && data.version !== this.piVersion) {
        this.piVersion = data.version;
        this.event('info', { version: `pi ${data.version}` });
        this.emitToolMode();
      }
      this.event('info', {
        ...(Array.isArray(data.tools) ? { tools: data.tools } : {}),
        ...(Array.isArray(data.mcpServers) ? { mcpServers: data.mcpServers.map((s) => ({ name: s.name, status: s.status || 'registered' })) } : {}),
      });
      return;
    }
    if (r.method === 'select' && typeof r.title === 'string' && r.title.startsWith(PERMISSION_TITLE)) {
      let ask = {};
      try { ask = JSON.parse(r.title.slice(PERMISSION_TITLE.length)); } catch { /* shown as is */ }
      const requestId = `perm-${this.turn ? this.turn.id : 'x'}-${++this.permSeq}`;
      this.permissions.set(requestId, { uiId: r.id, toolName: ask.toolName });
      this.event('permission', {
        requestId, permKind: ask.kind === 'command' ? 'command' : 'tool', toolName: ask.toolName, toolId: ask.toolCallId,
        title: toolTitle(ask.toolName, ask.input), input: ask.input || {}, reason: ask.reason || '',
        options: [
          { id: 'allow', label: 'Permitir', style: 'primary' },
          { id: 'always', label: `Sempre permitir ${ask.toolName} nesta sessão`, style: 'secondary' },
          { id: 'deny', label: 'Negar', style: 'danger' },
        ],
      });
      this.status('waiting', `Aguardando sua aprovação: ${ask.toolName}`);
      return;
    }
    if (r.method === 'notify') {
      const level = r.notifyType === 'error' ? 'error' : r.notifyType === 'warning' ? 'warn' : 'info';
      this.event('notice', { level, text: String(r.message || '') });
      return;
    }
    // Other dialogs: no extension of this session asks them; answer so nothing waits forever.
    if (['select', 'confirm', 'input', 'editor'].includes(r.method)) {
      this.log('warn', `pedido de UI não suportado (${r.method}: ${r.title || ''}): cancelado`, 'pi');
      this.reply({ type: 'extension_ui_response', id: r.id, cancelled: true });
    }
  }

  reply(obj) {
    try { this.writeLine(this.proc, obj); } catch (e) { this.log('warn', `não foi possível responder ao pi: ${e.message}`, 'pi'); }
  }

  // ---- turn --------------------------------------------------------------------------------
  beginTurn() {
    if (this.turn) return this.turn;
    const id = `a${++this.turnSeq}`;
    this.turn = {
      id, t0: Date.now(), apiMs: 0, ttftMs: null, requests: 0, reqStart: null,
      total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      cost: 0, costKnown: true, stopReason: null, error: null, model: this.model(), lastContext: null,
      blocks: new Map(), // contentIndex -> { kind, id }
      partial: new Map(), // toolCallId -> accumulated arguments JSON
      outputs: new Map(), // toolCallId -> last partial output text
      toolInputs: new Map(), // toolCallId -> last args seen (fallback image path)
    };
    this.busy = true;
    this.event('turn.start', { turnId: id });
    this.status('running', `Aguardando ${this.model()}…`);
    return this.turn;
  }

  closeBlocks() {
    const t = this.turn;
    if (!t) return;
    for (const b of t.blocks.values()) if (b.kind !== 'tool' && !b.closed) { b.closed = true; this.event('block.end', { blockId: b.id }); }
    t.blocks.clear();
  }

  endTurn({ aborted = false, error = null } = {}) {
    const t = this.turn;
    if (!t) return;
    this.closeBlocks();
    this.cancelPermissions();
    if (error) t.error = error;
    if (t.error && !aborted) this.event('notice', { level: 'error', text: this.explainError(t.error) });
    const costUsd = t.costKnown ? t.cost : null;
    this.event('usage', {
      scope: 'turn', ...t.total, costUsd, model: t.model,
      contextUsed: t.lastContext?.used, contextWindow: t.lastContext?.window || undefined,
    });
    const limit = t.error && /\b429\b|rate.?limit|quota|insufficient|credit/i.test(t.error);
    this.event('turn.end', {
      turnId: t.id, durationMs: Date.now() - t.t0, apiMs: t.apiMs, ttftMs: t.ttftMs, costUsd, numTurns: t.requests,
      stopReason: aborted ? 'interrupted' : t.stopReason, isError: !!t.error && !aborted, error: aborted ? null : t.error,
      ...(limit && !aborted ? { limitReached: { resetsAt: null, kind: 'api', text: String(t.error).slice(0, 300) } } : {}),
    });
    this.turn = null;
    this.busy = false;
    this.status('ready', 'Pronto');
    this.refreshContext().catch(() => {});
    if (this.relaunchWanted && !this.disposed) this.relaunch().catch((e) => this.log('warn', `reinício do pi: ${e.message}`, 'pi'));
  }

  explainError(text) {
    const s = String(text || '');
    const name = this.agent?.name || '';
    if (/\b(401|403)\b|invalid.{0,20}(api.?key|x-api-key)|authentication|unauthori[sz]ed/i.test(s)) return `A API recusou a chave do agente "${name}". Confira a chave em Agentes de API. ${s}`;
    if (/\b404\b|not.?found/i.test(s)) return `Endpoint ou modelo não encontrado. Confira a URL e o modelo "${this.model()}". ${s}`;
    if (/\b429\b|rate.?limit|quota|insufficient/i.test(s)) return `Limite de requisições ou de créditos da API atingido. ${s}`;
    if (this.kind === 'ollama' && /ECONNREFUSED|fetch failed|connect/i.test(s)) return `${s}. O Ollama está rodando? (ollama serve)`;
    return s.startsWith('O processo do pi') ? s : `Erro da API: ${s}`;
  }

  onSessionEvent(ev) {
    const t = this.turn;
    switch (ev.type) {
      case 'agent_start':
        this.beginTurn();
        return;
      case 'turn_start':
        if (t) this.status('running', t.requests ? 'Enviando os resultados ao modelo…' : `Aguardando ${this.model()}…`);
        return;
      case 'message_start':
        if (t && ev.message && ev.message.role === 'assistant') { t.reqStart = Date.now(); t.blocks.clear(); }
        return;
      case 'message_update':
        if (t) this.onAssistantDelta(t, ev.assistantMessageEvent || {});
        return;
      case 'message_end':
        if (t && ev.message && ev.message.role === 'assistant') this.onAssistantEnd(t, ev.message);
        return;
      case 'tool_execution_start': {
        if (t) t.toolInputs.set(ev.toolCallId, ev.args ?? {});
        const program = ev.toolName === 'codemode';
        this.event('tool.start', {
          toolId: ev.toolCallId, name: ev.toolName, input: ev.args ?? {},
          title: program ? scriptTitle(ev.args) : toolTitle(ev.toolName, ev.args),
          category: program ? 'program' : toolKind(ev.toolName),
          ...(ev.parentToolCallId ? { parentToolId: ev.parentToolCallId } : {}),
        });
        this.status('tool', `Executando ${program ? 'codemode' : toolTitle(ev.toolName, ev.args)}`);
        return;
      }
      case 'tool_execution_update': {
        if (!t) return;
        const text = resultText(ev.partialResult);
        const prev = t.outputs.get(ev.toolCallId) || '';
        if (text && text.startsWith(prev) && text.length > prev.length) this.event('tool.output', { toolId: ev.toolCallId, delta: text.slice(prev.length) });
        t.outputs.set(ev.toolCallId, text);
        return;
      }
      case 'tool_execution_end': {
        const exitCode = exitCodeOf(ev.result);
        const input = !ev.isError && toolKind(ev.toolName) === 'read' ? t?.toolInputs.get(ev.toolCallId) : null;
        const endImages = resultImages(ev.result, input, this.options.makeThumb, this.meta.cwd);
        if (t) t.toolInputs.delete(ev.toolCallId);
        this.event('tool.end', {
          toolId: ev.toolCallId, output: resultText(ev.result), isError: !!ev.isError, ...(endImages ? { images: endImages } : {}),
          ...(ev.durationMs != null ? { durationMs: ev.durationMs } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        });
        if (t) { t.outputs.delete(ev.toolCallId); this.status('running', 'Enviando os resultados ao modelo…'); }
        return;
      }
      case 'auto_retry_start':
        this.event('notice', { level: 'warn', text: `${ev.errorMessage || 'Falha temporária da API'} — tentando de novo em ${Math.round((ev.delayMs || 0) / 1000)} s (${ev.attempt}/${ev.maxAttempts})` });
        this.status('running', 'Nova tentativa…');
        return;
      case 'auto_retry_end':
        if (!ev.success && ev.finalError && t) t.error = ev.finalError;
        return;
      case 'compaction_start':
        this.event('notice', { level: 'info', text: ev.reason === 'manual' ? 'Compactando o contexto…' : 'O contexto está quase cheio: o pi está compactando a conversa…' });
        this.status('running', 'Compactando o contexto…');
        return;
      case 'compaction_end':
        if (ev.result) this.event('notice', { level: 'info', text: `Contexto compactado: ${(ev.result.tokensBefore || 0).toLocaleString('pt-BR')} → ~${(ev.result.estimatedTokensAfter || 0).toLocaleString('pt-BR')} tokens.` });
        else if (ev.errorMessage) this.event('notice', { level: 'warn', text: `A compactação falhou: ${ev.errorMessage}` });
        return;
      case 'agent_settled':
        if (t) this.endTurn({ aborted: !!ev.aborted });
        return;
      case 'extension_error':
        this.log('error', `extensão ${ev.extensionPath || ''} (${ev.event || ''}): ${ev.error || ''}`, 'pi');
        return;
      default:
    }
  }

  onAssistantDelta(t, a) {
    const firstToken = () => { if (t.ttftMs == null) t.ttftMs = Date.now() - t.t0; };
    const block = (kind) => {
      const b = { kind, id: `${t.id}:b${++this.blockSeq}`, chars: 0 };
      t.blocks.set(a.contentIndex, b);
      this.event('block.start', { blockId: b.id, blockType: kind });
      this.status(kind === 'thinking' ? 'thinking' : 'writing', kind === 'thinking' ? 'Pensando…' : 'Escrevendo resposta…');
      return b;
    };
    switch (a.type) {
      case 'text_start': block('text'); return;
      case 'thinking_start': block('thinking'); return;
      case 'text_delta':
      case 'thinking_delta': {
        const b = t.blocks.get(a.contentIndex) || block(a.type === 'text_delta' ? 'text' : 'thinking');
        if (!a.delta) return;
        firstToken();
        b.chars += a.delta.length;
        this.event('block.delta', { blockId: b.id, text: a.delta, ...(b.kind === 'thinking' ? { estTokens: estTokens(b.chars) } : {}) });
        return;
      }
      case 'text_end':
      case 'thinking_end': {
        const b = t.blocks.get(a.contentIndex);
        if (b && !b.closed) { b.closed = true; this.event('block.end', { blockId: b.id }); }
        return;
      }
      case 'toolcall_start': {
        firstToken();
        t.blocks.set(a.contentIndex, { kind: 'tool', id: a.id });
        t.partial.set(a.id, '');
        const program = a.toolName === 'codemode';
        this.event('tool.start', {
          toolId: a.id, name: a.toolName, input: {}, title: program ? 'codemode · script (JavaScript)' : a.toolName,
          category: program ? 'program' : toolKind(a.toolName),
        });
        this.status('tool', `Preparando ${a.toolName}…`);
        return;
      }
      case 'toolcall_delta': {
        const b = t.blocks.get(a.contentIndex);
        if (!b || b.kind !== 'tool' || !a.delta) return;
        const partial = (t.partial.get(b.id) || '') + a.delta;
        t.partial.set(b.id, partial);
        this.event('tool.input', { toolId: b.id, partial });
        return;
      }
      default:
    }
  }

  onAssistantEnd(t, m) {
    this.closeBlocks();
    if (t.reqStart) { t.apiMs += Date.now() - t.reqStart; t.reqStart = null; }
    t.requests++;
    if (m.model) t.model = m.model;
    const u = m.usage || {};
    const usage = { input: u.input || 0, output: u.output || 0, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0, reasoning: 0 };
    for (const k of Object.keys(t.total)) t.total[k] += usage[k] || 0;
    const reqCost = !this.priceUnknown && u.cost && typeof u.cost.total === 'number' ? u.cost.total : null;
    if (reqCost == null) t.costKnown = false; else t.cost += reqCost;
    const window = this.agent?.contextWindow || this.windows.get(t.model) || this.windows.get(this.model()) || null;
    const contextUsed = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
    t.lastContext = { used: contextUsed, window };
    this.event('usage', { scope: 'request', ...usage, contextUsed, contextWindow: window || undefined, costUsd: reqCost, model: t.model });
    t.stopReason = m.stopReason || t.stopReason;
    t.error = m.stopReason === 'error' ? m.errorMessage || 'Falha na resposta da API.' : null;
    if (m.stopReason === 'length') this.event('notice', { level: 'warn', text: 'A resposta foi cortada no limite de tokens de saída.' });
  }

  async refreshContext() {
    if (!this.proc) return;
    const stats = await this.command({ type: 'get_session_stats' });
    const c = stats && stats.contextUsage;
    if (!c || !c.contextWindow) return;
    // The manual window is the user's word: pi's echo of it must never overwrite it in
    // `windows` (a stale pi process would otherwise re-seed the old default on relaunch).
    if (this.model() && !this.agent?.contextWindow) this.windows.set(this.model(), c.contextWindow);
    const shown = this.agent?.contextWindow || c.contextWindow;
    if (c.tokens == null) return;
    this.event('context', {
      total: c.tokens, max: shown, percent: Math.round((c.tokens / shown) * 1000) / 10, model: this.model(),
      categories: [
        { name: 'Conversa (sistema, ferramentas e mensagens)', tokens: c.tokens, kind: 'used' },
        { name: 'Espaço livre', tokens: Math.max(0, shown - c.tokens), kind: 'free' },
      ],
      details: { source: 'pi', note: this.agent?.contextWindow ? `Janela definida manualmente no agente (${shown} tokens). Estimativa do pi (a mesma que decide a compactação automática).` : 'Estimativa do pi (a mesma que decide a compactação automática).', sessionCostUsd: stats.cost },
    });
  }

  // ---- input -------------------------------------------------------------------------------
  /** pi prompt fields for a message: images inline, other files listed by path. */
  promptOf(text, attachments = []) {
    const images = [];
    const listed = [];
    for (const f of attachments || []) {
      if (attach.INLINE_IMAGE.has(f.mime) && f.size <= MAX_INLINE_BYTES) {
        try { images.push({ type: 'image', data: fs.readFileSync(f.path).toString('base64'), mimeType: f.mime }); continue; } catch { /* listed instead */ }
      }
      listed.push(f);
    }
    const message = attach.joinText(text || '', attach.pathsBlock(listed)) || '(anexos)';
    return { message, ...(images.length ? { images } : {}) };
  }

  async send(text, attachments = []) {
    if (this.busy) throw new Error('Já existe um turno em andamento.');
    await this.ensureProcess();
    this.beginTurn();
    try {
      const r = await this.command({ type: 'prompt', ...this.promptOf(text, attachments) });
      if (r && r.disposition === 'handled') this.endTurn();
    } catch (e) {
      this.endTurn({ error: e.message });
    }
  }

  /** Delivers a message to the running turn (pi's steering queue), or starts one when idle. */
  async steer(text, attachments = []) {
    if (!this.busy || !this.proc) { await this.send(text, attachments); return { mode: 'started' }; }
    await this.command({ type: 'steer', ...this.promptOf(text, attachments) });
    return { mode: 'steered' };
  }

  cancelPermissions() {
    for (const [requestId, p] of this.permissions) {
      this.reply({ type: 'extension_ui_response', id: p.uiId, cancelled: true });
      this.event('permission.resolved', { requestId, cancelled: true });
    }
    this.permissions.clear();
  }

  async respondPermission(requestId, response = {}) {
    const p = this.permissions.get(requestId);
    if (!p) return;
    this.permissions.delete(requestId);
    const value = response.decision === 'always' ? 'always' : response.decision === 'allow' ? 'allow' : 'deny';
    this.reply({ type: 'extension_ui_response', id: p.uiId, value });
    this.event('permission.resolved', { requestId, decision: response.decision });
    if (this.turn) this.status('tool', `Executando ${p.toolName}`);
  }

  async interrupt() {
    if (!this.turn || !this.proc) return;
    this.cancelPermissions();
    this.event('notice', { level: 'warn', text: 'Turno interrompido.' });
    try { await this.command({ type: 'abort' }, 15000); } catch (e) { this.log('warn', `abort: ${e.message}`, 'pi'); }
  }

  /** Restarts the pi process so a new model or tool mode takes effect; the conversation resumes. */
  async relaunch() {
    this.relaunchWanted = false;
    this.stopProcess();
    await this.launch();
    this.status('ready', 'Pronto');
  }

  async update(patch) {
    const prevModel = this.model();
    const prevMode = this.effectiveToolMode();
    Object.assign(this.meta, patch);
    if (patch.permissionMode !== undefined) {
      this.event('info', { permissionMode: patch.permissionMode });
      if (this.proc) {
        try { await this.command({ type: 'prompt', message: `/mw-config ${JSON.stringify({ permissionMode: patch.permissionMode })}` }); }
        catch (e) { this.log('warn', `modo de permissão: ${e.message}`, 'pi'); }
      }
    }
    if (patch.effort !== undefined && this.proc) {
      // 'default' has no pi level: 'off' is what omits reasoning_effort (endpoint default).
      const level = thinkingFor(patch.effort) || 'off';
      try { await this.command({ type: 'set_thinking_level', level }); } catch (e) { this.log('warn', `esforço: ${e.message}`, 'pi'); }
    }
    const modelChanged = this.model() !== prevModel;
    const modeChanged = patch.toolMode !== undefined && this.effectiveToolMode() !== prevMode;
    // Restarting for an effort change is never needed: the declared model always allows
    // reasoning and set_thinking_level applies on the next request (official catalog models
    // included). This also covers a session resumed at a level an older build clamped to off.
    if (patch.toolMode !== undefined) this.emitToolMode();
    if (modelChanged) this.event('info', { model: this.model() });
    if ((modelChanged || modeChanged) && this.proc) {
      // pi fixes the provider definition and the codemode setup when the process starts.
      this.relaunchWanted = true;
      if (!this.busy) await this.relaunch();
      else this.event('notice', { level: 'info', text: 'A mudança vale a partir do próximo turno (o pi reinicia ao fim deste e retoma a conversa).' });
    }
  }

  // ---- models ------------------------------------------------------------------------------
  async loadModels() {
    try {
      this.models = await listModels(this.agent);
      for (const m of this.models) if (m.contextWindow) this.windows.set(m.id, m.contextWindow);
      // Listing-sourced windows only take effect on the next pi (re)launch: if the endpoint
      // now reports a different window for the model this session runs, restart pi (between
      // turns) so the declaration — and the auto-compaction it drives — catches up. A manual
      // window already wins everywhere, so no relaunch is owed for it.
      if (this.proc && !this.agent?.contextWindow && !this.busy && !this.disposed) {
        const cur = this.stateModelWindow();
        const want = this.windows.get(this.model()) || null;
        if (cur && want && cur !== want) {
          this.relaunchWanted = true;
          void this.relaunch().catch((e) => this.log('warn', `reinício do pi: ${e.message}`, 'pi'));
        }
      }
      const def = this.agent.model;
      this.event('info', {
        models: [
          { id: 'default', label: def ? `Padrão do agente (${def})` : 'Padrão do agente' },
          ...this.models.filter((m) => m.id !== 'default').map((m) => ({ id: m.id, label: m.label || m.id, description: m.description })),
        ],
      });
      this.log('info', `${this.models.length} modelos disponíveis na API`, 'api');
    } catch (e) {
      this.log('warn', `não foi possível listar os modelos: ${e.message}`, 'api');
    }
  }

  /** The window pi currently runs this session's model with, per the last get_state. */
  stateModelWindow() {
    const m = this.sessionState && this.sessionState.model;
    return m && m.id === this.model() && m.contextWindow ? m.contextWindow : null;
  }

  async refresh() {
    await this.loadModels();
    await this.refreshContext().catch(() => {});
  }

  async dispose() {
    this.disposed = true;
    if (this.turn) { this.cancelPermissions(); this.turn = null; this.busy = false; }
    this.stopProcess();
  }
}

module.exports = { ApiProvider, resultText, resultImages, scriptTitle, HOST_SCRIPT };
