'use strict';
// API agent: a session driven straight through a model API (OpenAI, Anthropic or Ollama) with
// an API key, instead of an official CLI. The app runs the agent loop itself:
//
//   user message → stream a model request → run the tool calls it asked for (asking permission
//   per the session's mode) → send the results back → … until the model answers without tools.
//
// It emits the same normalized events as the CLI adapters (see ../base.js), so the transcript,
// inspector, raw-events drawer and logs work unchanged. The conversation, in the API's own
// format, is saved to <userData>/api-conversations/<sessionId>.json so a session resumes after
// the app restarts.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { BaseProvider, toolKind, toolTitle } = require('../base');
const { TOOL_DEFS, runTool, decide } = require('./tools');
const { KINDS, listModels, ollamaContext, knownWindow, costFor } = require('./catalog');
const { HttpError } = require('./http');
const { createAnthropicAdapter } = require('./anthropic');
const { createOpenAiAdapter } = require('./openai');

const MAX_STEPS = 100;          // model requests per turn
const RETRIES = 3;              // on 429 / 5xx / network errors before any output
const RAW_MAX = 256 * 1024;
const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504, 520, 522, 524, 529]);
const PROJECT_FILES = ['AGENTS.md', 'CLAUDE.md'];

const capRaw = (line) => (line.length > RAW_MAX ? `${line.slice(0, RAW_MAX)}… [linha truncada: ${line.length.toLocaleString('pt-BR')} caracteres]` : line);
const estTokens = (chars) => Math.ceil(chars / 4);

// Copy of the messages for the raw log, with base64 payloads replaced by their size.
function elide(value) {
  if (Array.isArray(value)) return value.map(elide);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'data' && typeof v === 'string' && v.length > 512) out[k] = `[base64: ${v.length.toLocaleString('pt-BR')} caracteres]`;
    else if (k === 'url' && typeof v === 'string' && v.startsWith('data:') && v.length > 512) out[k] = `${v.slice(0, v.indexOf(',') + 1)}[${v.length.toLocaleString('pt-BR')} caracteres]`;
    else out[k] = elide(v);
  }
  return out;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason || new Error('aborted')); }, { once: true });
  });
}

class ApiProvider extends BaseProvider {
  /**
   * meta: session metadata (provider 'api', agentId, model, effort, permissionMode, cwd…)
   * options.agent: { id, name, kind, baseUrl, apiKey, model, systemPrompt } (key decrypted)
   * options.conversationFile: where the API-format conversation is kept
   */
  constructor(meta, options = {}) {
    super(meta, options);
    this.agent = options.agent || null;
    this.convFile = options.conversationFile || null;
    this.messages = [];
    this.adapter = null;
    this.turnSeq = 0;
    this.blockSeq = 0;
    this.permSeq = 0;
    this.pending = new Map();   // permission requestId -> { resolve, call }
    this.allowed = new Set();   // tools the user allowed for the rest of the session
    this.models = [];
    this.windows = new Map();   // model -> context window
    this.abort = null;
    this.lastContext = null;
  }

  get kind() { return this.agent?.kind; }

  model() {
    return (this.meta.model && this.meta.model !== 'default' ? this.meta.model : this.agent?.model) || '';
  }

  async start() {
    const a = this.agent;
    if (!a) throw new Error('Agente de API não encontrado. Ele pode ter sido removido: crie outra sessão com um agente existente.');
    if (!KINDS[a.kind]) throw new Error(`Tipo de API desconhecido: ${a.kind}`);
    if (KINDS[a.kind].needsKey && !a.apiKey && !a.baseUrl) throw new Error(`O agente "${a.name}" não tem chave de API. Edite o agente e informe a chave.`);
    this.adapter = a.kind === 'anthropic' ? createAnthropicAdapter(a) : createOpenAiAdapter(a);
    this.load();
    this.meta.nativeId = this.meta.id;
    this.event('info', {
      nativeId: this.meta.id, model: this.model() || null, cwd: this.meta.cwd,
      version: `${KINDS[a.kind].label} API`, permissionMode: this.meta.permissionMode,
      tools: TOOL_DEFS.map((t) => t.name), account: a.name,
      apiAgent: { id: a.id, name: a.name, kind: a.kind, baseUrl: a.baseUrl || KINDS[a.kind].defaultBaseUrl },
      models: [{ id: 'default', label: a.model ? `Padrão do agente (${a.model})` : 'Padrão do agente' }],
    });
    this.event('limits', {
      windows: [],
      note: a.kind === 'ollama'
        ? 'Modelo local (Ollama): sem limites de plano nem custo por token.'
        : 'Agente via API: cobrança por token na sua conta da API, sem janelas de uso de assinatura. O custo exibido é uma estimativa pela tabela de preços conhecida.',
    });
    if (this.messages.length) this.log('info', `conversa retomada: ${this.messages.length} mensagens salvas`, 'api');
    this.status('ready', `Pronto · ${a.name}`);
    this.loadModels().catch(() => {});
  }

  // ---- persistence ----------------------------------------------------------------------
  load() {
    if (!this.convFile) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.convFile, 'utf8'));
      const sameFormat = (data.kind === 'anthropic') === (this.kind === 'anthropic');
      if (Array.isArray(data.messages) && sameFormat) this.messages = data.messages;
      else if (Array.isArray(data.messages) && data.messages.length) {
        this.event('notice', { level: 'warn', text: 'O tipo de API do agente mudou: o histórico salvo não é compatível e o modelo começa sem ele (o transcript continua visível).' });
      }
    } catch { /* no saved conversation yet */ }
  }

  save() {
    if (!this.convFile) return;
    try {
      fs.mkdirSync(path.dirname(this.convFile), { recursive: true });
      fs.writeFileSync(this.convFile, JSON.stringify({ version: 1, kind: this.kind, agentId: this.agent.id, messages: this.messages }));
    } catch (e) { this.log('warn', `não foi possível salvar a conversa: ${e.message}`, 'api'); }
  }

  // ---- models and context window ----------------------------------------------------------
  async loadModels() {
    try {
      this.models = await listModels(this.agent);
      for (const m of this.models) if (m.contextWindow) this.windows.set(m.id, m.contextWindow);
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
    await this.resolveWindow();
  }

  async resolveWindow() {
    const model = this.model();
    if (!model) return null;
    if (this.windows.has(model)) return this.windows.get(model);
    let w = null;
    if (this.kind === 'ollama') {
      const c = await ollamaContext(this.agent, model);
      w = c?.max || null;
    }
    w = w || knownWindow(model);
    if (w) this.windows.set(model, w);
    return w;
  }

  // ---- prompt ---------------------------------------------------------------------------
  systemPrompt() {
    const a = this.agent;
    const cwd = this.meta.cwd || process.cwd();
    const isWin = process.platform === 'win32';
    const lines = [
      `You are "${a.name}", an AI coding agent running inside Minha Workspace, a desktop IDE. You help the user with software tasks in their project folder, using the tools provided to read, search and edit files and to run commands.`,
      '',
      '# Environment',
      `- Working directory: ${cwd}`,
      `- Platform: ${isWin ? 'Windows' : process.platform} (${os.release()}); the Bash tool runs ${isWin ? 'PowerShell' : 'a POSIX shell'}.`,
      `- Today's date: ${new Date().toISOString().slice(0, 10)}`,
      '',
      '# How to work',
      '- Look before you change: read the relevant files (Read, Grep, Glob, LS) before editing them.',
      '- Prefer Edit for changes to existing files; use Write for new files or full rewrites. Relative paths are resolved from the working directory.',
      '- Run commands with Bash when useful (tests, builds, git). Do not run destructive commands unless the user asked for them.',
      '- The user sees every tool call and its output, and may deny a call: if that happens, adjust instead of retrying the same call.',
      '- Be concise. Reply in the language the user writes in (usually Brazilian Portuguese).',
    ];
    if (this.meta.permissionMode === 'plan') {
      lines.push('', '# Plan mode', 'Plan mode is on: only read-only tools are allowed. Investigate, then present a step-by-step plan for the user to approve; do not modify files or run commands.');
    }
    if (a.systemPrompt && a.systemPrompt.trim()) lines.push('', '# Agent instructions', a.systemPrompt.trim());
    for (const name of PROJECT_FILES) {
      try {
        const text = fs.readFileSync(path.join(cwd, name), 'utf8');
        if (text.trim()) {
          lines.push('', `# Project instructions (${name})`, text.length > 20000 ? `${text.slice(0, 20000)}\n… [truncado]` : text);
          break;
        }
      } catch { /* not present */ }
    }
    return lines.join('\n');
  }

  // ---- turn -----------------------------------------------------------------------------
  async send(text, attachments = []) {
    if (this.busy) throw new Error('Já existe um turno em andamento.');
    if (!this.adapter) throw new Error('Sessão não iniciada.');
    if (!this.model()) throw new Error(`Nenhum modelo definido. Escolha um modelo no seletor da sessão ou edite o agente "${this.agent.name}".`);
    const { message } = this.adapter.userMessage(text || '', attachments || []);
    this.messages.push(message);
    this.save();
    this.busy = true;
    this.runTurn().catch((e) => this.log('error', `falha no turno: ${e.stack || e}`, 'api'));
  }

  async runTurn() {
    const turnId = `a${++this.turnSeq}`;
    this.turnId = turnId;
    const t0 = Date.now();
    const abort = new AbortController();
    this.abort = abort;
    this.event('turn.start', { turnId });
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    let cost = 0;
    let costKnown = true;
    let apiMs = 0;
    let ttftMs = null;
    let requests = 0;
    let approximate = false;
    let stopReason = null;
    let error = null;
    let model = this.model();
    try {
      for (let step = 0; ; step++) {
        if (step >= MAX_STEPS) {
          this.event('notice', { level: 'warn', text: `O agente parou após ${MAX_STEPS} chamadas ao modelo neste turno. Mande "continue" para seguir.` });
          stopReason = 'max_steps';
          break;
        }
        this.status('running', step ? 'Enviando os resultados ao modelo…' : `Aguardando ${model}…`);
        const reqStart = Date.now();
        const res = await this.requestWithRetry(model, abort.signal, () => { if (ttftMs == null) ttftMs = Date.now() - t0; });
        apiMs += Date.now() - reqStart;
        requests++;
        if (res.model) model = res.model;
        const window = this.windows.get(this.model()) || (await this.resolveWindow());
        // Usage: as reported, else estimated from the conversation size.
        const usage = res.usage || {
          input: estTokens(this.systemPrompt().length + JSON.stringify(TOOL_DEFS).length + this.messages.reduce((n, m) => n + this.adapter.sizeOf(m), 0)),
          output: res.estimated?.output || 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, approximate: true,
        };
        for (const k of Object.keys(total)) total[k] += usage[k] || 0;
        if (usage.approximate) approximate = true;
        const reqCost = costFor(this.kind, model, usage);
        if (reqCost == null) costKnown = false; else cost += reqCost;
        const contextUsed = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0) + (usage.output || 0);
        this.lastContext = { used: contextUsed, window };
        this.event('usage', { scope: 'request', ...usage, contextUsed, contextWindow: window || undefined, costUsd: reqCost, model });
        this.emitContext(contextUsed, window, model);

        this.messages.push(res.message);
        this.save();
        stopReason = res.stopReason;
        if (res.stopReason === 'refusal') {
          const cat = res.stopDetails?.category ? ` (${res.stopDetails.category})` : '';
          this.event('notice', { level: 'warn', text: `O modelo recusou a solicitação${cat}.${res.stopDetails?.explanation ? ' ' + res.stopDetails.explanation : ''}` });
        }
        if (res.stopReason === 'max_tokens' || res.stopReason === 'length') {
          this.event('notice', { level: 'warn', text: 'A resposta foi cortada no limite de tokens de saída.' });
        }
        if (!res.toolCalls.length) break;

        const results = [];
        for (const call of res.toolCalls) {
          if (abort.signal.aborted) {
            results.push({ id: call.id, output: 'Não executado: o usuário interrompeu o turno.', isError: true });
            this.event('tool.end', { toolId: call.id, output: 'Interrompido', isError: true });
            continue;
          }
          results.push(await this.runCall(call, abort.signal, res.stopReason));
        }
        this.messages.push(...this.adapter.toolResultsMessages(results));
        this.save();
        if (abort.signal.aborted) { stopReason = 'interrupted'; break; }
      }
    } catch (e) {
      this.closeBlock();
      if (abort.signal.aborted) {
        stopReason = 'interrupted';
        // Keep what the model had written, so it knows what it already said.
        if (this.partialText) {
          this.messages.push(this.kind === 'anthropic'
            ? { role: 'assistant', content: [{ type: 'text', text: this.partialText }] }
            : { role: 'assistant', content: this.partialText });
          this.save();
        }
      } else {
        error = e.message || String(e);
        this.event('notice', { level: 'error', text: this.explainError(e) });
        this.log('error', e.stack || String(e), 'api');
      }
    } finally {
      this.closeBlock();
      for (const [requestId, p] of this.pending) { p.resolve({ decision: 'deny', interrupted: true }); this.event('permission.resolved', { requestId, cancelled: true }); }
      this.pending.clear();
      const costUsd = costKnown ? cost : null;
      this.event('usage', {
        scope: 'turn', ...total, costUsd, model,
        contextUsed: this.lastContext?.used, contextWindow: this.lastContext?.window || undefined,
        approximate: approximate || undefined,
      });
      this.event('turn.end', {
        turnId, durationMs: Date.now() - t0, apiMs, ttftMs, costUsd, numTurns: requests,
        stopReason, isError: !!error, error,
      });
      this.abort = null;
      this.busy = false;
      this.status('ready', 'Pronto');
    }
  }

  explainError(e) {
    if (e instanceof HttpError) {
      if (e.status === 401 || e.status === 403) return `A API recusou a chave do agente "${this.agent.name}" (${e.status}). Confira a chave em Agentes de API. ${e.message}`;
      if (e.status === 404) return `Endpoint ou modelo não encontrado (404). Confira a URL e o modelo "${this.model()}". ${e.message}`;
      if (e.status === 429) return `Limite de requisições ou de créditos da API atingido (429). ${e.message}`;
      return `Erro da API: ${e.message}`;
    }
    if (e.network && this.kind === 'ollama') return `${e.message}. O Ollama está rodando? (ollama serve)`;
    return `Erro: ${e.message || e}`;
  }

  async requestWithRetry(model, signal, onFirstToken) {
    const system = this.systemPrompt();
    for (let attempt = 0; ; attempt++) {
      let output = false;
      this.partialText = '';
      const cb = {
        blockStart: (kind, extra = {}) => {
          output = true;
          this.closeBlock();
          const blockId = `${this.turnId}:b${++this.blockSeq}`;
          this.block = { id: blockId, kind, chars: 0 };
          this.event('block.start', { blockId, blockType: kind, ...extra });
          this.status(kind === 'thinking' ? 'thinking' : 'writing', kind === 'thinking' ? 'Pensando…' : 'Escrevendo resposta…');
        },
        blockDelta: (text) => {
          if (!this.block || !text) return;
          onFirstToken();
          this.block.chars += text.length;
          if (this.block.kind === 'text') this.partialText += text;
          this.event('block.delta', { blockId: this.block.id, text, ...(this.block.kind === 'thinking' ? { estTokens: estTokens(this.block.chars) } : {}) });
        },
        blockEnd: () => this.closeBlock(),
        toolStart: (toolId, name) => {
          output = true;
          this.closeBlock();
          onFirstToken();
          this.event('tool.start', { toolId, name, input: {}, title: name, category: toolKind(name) });
          this.status('tool', `Preparando ${name}…`);
        },
        toolInput: (toolId, partial) => this.event('tool.input', { toolId, partial }),
        notice: (level, text) => this.event('notice', { level, text }),
      };
      try {
        return await this.adapter.request({
          model, effort: this.meta.effort, system, messages: this.messages, shownMessages: elide(this.messages),
          tools: TOOL_DEFS, signal, cb,
          onRaw: (dir, line) => this.raw(dir, capRaw(line)),
        });
      } catch (e) {
        if (signal.aborted) throw e;
        const retryable = (e instanceof HttpError && RETRYABLE.has(e.status)) || e.network;
        if (!retryable || output || attempt >= RETRIES) throw e;
        const wait = 2000 * 2 ** attempt;
        this.event('notice', { level: 'warn', text: `${e.message} — tentando de novo em ${wait / 1000} s (${attempt + 1}/${RETRIES})` });
        this.status('running', `Nova tentativa em ${wait / 1000} s…`);
        await sleep(wait, signal);
      }
    }
  }

  closeBlock() {
    if (!this.block) return;
    this.event('block.end', { blockId: this.block.id });
    this.block = null;
  }

  emitContext(used, window, model) {
    if (!window) return;
    const sys = estTokens(this.systemPrompt().length);
    const tools = estTokens(JSON.stringify(TOOL_DEFS).length);
    const msgs = Math.max(0, used - sys - tools);
    this.event('context', {
      total: used, max: window, percent: Math.round((used / window) * 1000) / 10, model,
      categories: [
        { name: 'Prompt do sistema (estimado)', tokens: sys, kind: 'used' },
        { name: 'Ferramentas (estimado)', tokens: tools, kind: 'used' },
        { name: 'Mensagens', tokens: msgs, kind: 'used' },
        { name: 'Espaço livre', tokens: Math.max(0, window - used), kind: 'free' },
      ],
      details: { source: 'api', note: 'Total informado pela API; a divisão entre sistema e ferramentas é estimada (~4 caracteres por token).' },
    });
  }

  async runCall(call, signal, stopReason) {
    const started = Date.now();
    const title = toolTitle(call.name, call.input);
    this.event('tool.start', { toolId: call.id, name: call.name, input: call.input, title, category: toolKind(call.name) });
    const end = (output, isError, extra = {}) => {
      this.event('tool.end', { toolId: call.id, output, isError, durationMs: Date.now() - started, ...extra });
      return { id: call.id, output, isError };
    };
    if (call.invalid) {
      const cut = stopReason === 'max_tokens' || stopReason === 'length' ? ' (a resposta foi cortada no limite de tokens)' : '';
      return end(`${call.invalid}${cut}. Envie a chamada de novo com JSON válido.`, true);
    }
    const d = decide(call.name, call.input, { permissionMode: this.meta.permissionMode, cwd: this.meta.cwd, allowed: this.allowed });
    if (d.decision === 'deny') return end(`Negado: ${d.reason}`, true);
    if (d.decision === 'ask') {
      const resp = await this.askPermission(call, title, d.reason);
      if (resp.decision !== 'allow' && resp.decision !== 'always') {
        if (resp.interrupted) return end('Não executado: o usuário interrompeu o turno.', true);
        return end(`O usuário negou esta ação.${resp.message ? ' Motivo: ' + resp.message : ''} Não tente de novo da mesma forma; pergunte ou siga outro caminho.`, true);
      }
    }
    this.status('tool', `Executando ${title}`);
    const r = await runTool(call.name, call.input, {
      cwd: this.meta.cwd, signal,
      onOutput: (delta) => this.event('tool.output', { toolId: call.id, delta }),
    });
    return end(r.output, r.isError, r.exitCode !== undefined ? { exitCode: r.exitCode } : {});
  }

  askPermission(call, title, reason) {
    const requestId = `perm-${this.turnId}-${++this.permSeq}`;
    const def = TOOL_DEFS.find((t) => t.name === call.name);
    this.event('permission', {
      requestId, permKind: def?.access === 'exec' ? 'command' : 'tool', toolName: call.name, toolId: call.id,
      title, input: call.input, reason: reason || '',
      options: [
        { id: 'allow', label: 'Permitir', style: 'primary' },
        { id: 'always', label: `Sempre permitir ${call.name} nesta sessão`, style: 'secondary' },
        { id: 'deny', label: 'Negar', style: 'danger' },
      ],
    });
    this.status('waiting', `Aguardando sua aprovação: ${call.name}`);
    return new Promise((resolve) => this.pending.set(requestId, { resolve, call }));
  }

  async respondPermission(requestId, response = {}) {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    if (response.decision === 'always') this.allowed.add(p.call.name);
    this.event('permission.resolved', { requestId, decision: response.decision });
    p.resolve(response);
  }

  async interrupt() {
    if (!this.abort) return;
    this.abort.abort(new Error('Interrompido pelo usuário'));
    for (const [requestId, p] of this.pending) { p.resolve({ decision: 'deny', interrupted: true }); this.event('permission.resolved', { requestId, cancelled: true }); }
    this.pending.clear();
    this.event('notice', { level: 'warn', text: 'Turno interrompido.' });
  }

  async update(patch) {
    const prevModel = this.model();
    Object.assign(this.meta, patch);
    if (patch.permissionMode !== undefined) this.event('info', { permissionMode: patch.permissionMode });
    if (this.model() !== prevModel) {
      this.event('info', { model: this.model() });
      const w = await this.resolveWindow();
      if (w && this.lastContext) this.emitContext(this.lastContext.used, w, this.model());
    }
  }

  async refresh() {
    await this.loadModels();
    if (this.lastContext) this.emitContext(this.lastContext.used, this.windows.get(this.model()) || this.lastContext.window, this.model());
  }

  async dispose() {
    this.disposed = true;
    if (this.abort) this.abort.abort(new Error('Sessão encerrada'));
    for (const [, p] of this.pending) p.resolve({ decision: 'deny', interrupted: true });
    this.pending.clear();
  }
}

module.exports = { ApiProvider, elide };
