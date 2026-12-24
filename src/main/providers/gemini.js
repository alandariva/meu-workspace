'use strict';
// Gemini adapter (experimental): drives the official `gemini` CLI (Gemini CLI),
// logged in with the user's Google account, in headless stream-json mode.
//
//   gemini -p "<prompt>" --output-format stream-json [--resume <session>] [-m model] [--approval-mode X]
//
// Headless mode runs one process per turn. Event types handled: init, message,
// tool_use, tool_result, error, result (+ thought/thinking if the CLI emits them).
// The Gemini CLI does not report plan limits or a context breakdown, so those
// panels say so instead of guessing.

const path = require('path');
const { BaseProvider, toolKind, toolTitle } = require('./base');
const attach = require('../attachments');
const toolImages = require('../tool-images');

const APPROVAL = { ask: 'default', acceptEdits: 'auto_edit', auto: 'auto_edit', plan: 'plan', bypass: 'yolo' };
const DEFAULT_WINDOW = 1048576;
const EXIT_WAIT_MS = 5000; // after the result, for the CLI to save the session and leave

const inside = (dir, file) => { const r = path.relative(dir, file); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };

// Attachments go through the CLI's @-file inclusion (`@<path>` in the prompt). The CLI only reads
// files inside its workspace, so folders outside the cwd are added with --include-directories.
// Paths with whitespace can't be written as an @-reference portably (escaping differs by
// platform/version): those are listed for the agent to open with read_file instead.
function geminiPrompt(text, attachments, cwd) {
  const files = attachments || [];
  if (!files.length) return { prompt: text, dirs: [] };
  const dirs = [];
  for (const f of files) {
    const d = path.dirname(f.path);
    if (!(cwd && inside(cwd, f.path)) && !dirs.includes(d)) dirs.push(d);
  }
  const at = files.filter((f) => !/\s/.test(f.path));
  const plain = files.filter((f) => /\s/.test(f.path));
  const refs = at.map((f) => `@${f.path.replace(/\\/g, '/')}`).join(' ');
  return { prompt: attach.joinText(text, refs, attach.pathsBlock(plain)), dirs };
}

class GeminiProvider extends BaseProvider {
  constructor(meta, options) {
    super(meta, options);
    this.turnSeq = 0;
    this.blockSeq = 0;
    this.textBlock = null;
    this.thoughtBlock = null;
    this.turnStartedAt = 0;
    this.imageReadInputs = new Map();
  }

  async start() {
    this.status('ready', 'Pronto (um processo por mensagem)');
    this.event('info', {
      models: [
        { id: 'default', label: 'Padrão do CLI' },
        { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
        { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
      ],
    });
    this.event('limits', { windows: [], note: 'O Gemini CLI não informa os limites da assinatura no modo headless.' });
  }

  async send(text, attachments = []) {
    if (this.busy) throw new Error('Já existe um turno em andamento.');
    const { prompt, dirs } = geminiPrompt(text, attachments, this.meta.cwd);
    this.busy = true;
    this.turnId = `g${++this.turnSeq}`;
    this.turnStartedAt = Date.now();
    this.imageReadInputs.clear();
    this.textBlock = null;
    this.thoughtBlock = null;
    this.event('turn.start', { turnId: this.turnId });
    this.status('running', 'Iniciando gemini CLI…');
    const args = ['-p', prompt, '--output-format', 'stream-json'];
    for (const d of dirs) args.push('--include-directories', d);
    if (this.meta.model && this.meta.model !== 'default') args.push('-m', this.meta.model);
    args.push('--approval-mode', APPROVAL[this.meta.permissionMode] || 'default');
    if (this.meta.nativeId) args.push('--resume', this.meta.nativeId);
    this.result = null;
    this.interrupted = false;
    try {
      this.proc = this.spawnProcess(args, {
        stdin: 'ignore',
        onLine: (msg, line) => this.onMessage(msg, line),
        onExit: (code) => this.onExit(code),
      });
    } catch (e) { // e.g. a prompt longer than the system's command line
      this.endTurn({ isError: true, error: e.message });
      throw e;
    }
  }

  /**
   * The turn ends with its process, not with the `result` line: the next message starts another
   * process on the same conversation, which must be free (and saved) by then.
   */
  onExit(code) {
    clearTimeout(this.exitTimer);
    if (this.result) { this.endTurn(this.result); return; }
    if (this.interrupted) { this.endTurn({ stopReason: 'interrupted', isError: false }); return; }
    const failed = code !== 0;
    this.endTurn({ isError: failed, error: failed ? (code == null ? 'o gemini CLI não terminou o turno' : `gemini saiu com código ${code}`) : null });
    if (failed && code != null) this.event('notice', { level: 'error', text: `O gemini CLI terminou com código ${code}. Veja os logs (stderr).` });
  }

  endTurn(end) {
    if (!this.busy) return;
    this.closeBlocks();
    this.busy = false;
    this.event('turn.end', { turnId: this.turnId, durationMs: Date.now() - this.turnStartedAt, ...end });
    this.status('ready', 'Pronto');
  }

  async interrupt() {
    if (!this.busy || !this.alive()) return;
    this.interrupted = !this.result; // with the result in, the turn is over: only the process is left
    this.proc.kill();
    if (this.interrupted) this.event('notice', { level: 'warn', text: 'Turno interrompido (processo encerrado).' });
  }

  async update(patch) { Object.assign(this.meta, patch); }

  closeBlocks() {
    if (this.thoughtBlock) { this.event('block.end', { blockId: this.thoughtBlock }); this.thoughtBlock = null; }
    if (this.textBlock) { this.event('block.end', { blockId: this.textBlock }); this.textBlock = null; }
  }

  onMessage(m, line) {
    if (!m) { this.log('debug', line, 'stdout'); return; }
    switch (m.type) {
      case 'init':
        if (m.session_id) this.meta.nativeId = m.session_id;
        this.event('info', { nativeId: m.session_id, model: m.model, cwd: this.meta.cwd });
        this.status('running', `Modelo ${m.model || ''} — aguardando resposta…`);
        return;
      case 'message': {
        if (m.role !== 'assistant') return;
        if (m.thought || m.subtype === 'thought') return this.thought(m.content || '');
        if (this.thoughtBlock) { this.event('block.end', { blockId: this.thoughtBlock }); this.thoughtBlock = null; }
        if (!this.textBlock) {
          this.textBlock = `${this.turnId}:t${++this.blockSeq}`;
          this.event('block.start', { blockId: this.textBlock, blockType: 'text' });
          this.status('writing', 'Escrevendo resposta…');
        }
        this.event('block.delta', { blockId: this.textBlock, text: m.content || '' });
        return;
      }
      case 'thought':
      case 'thinking':
        return this.thought(m.content || m.text || m.subject || '');
      case 'tool_use':
        this.closeBlocks();
        if (toolKind(m.tool_name) === 'read') this.imageReadInputs.set(m.tool_id, m.parameters);
        this.event('tool.start', { toolId: m.tool_id, name: m.tool_name, input: m.parameters, title: toolTitle(m.tool_name, m.parameters), category: toolKind(m.tool_name) });
        this.status('tool', `Executando ${toolTitle(m.tool_name, m.parameters)}`);
        return;
      case 'tool_result': {
        const isError = m.status !== 'success';
        const input = isError ? null : this.imageReadInputs.get(m.tool_id);
        this.imageReadInputs.delete(m.tool_id);
        const images = toolImages.imagesFor([m.output, m.images], input, this.options.makeThumb, this.meta.cwd);
        this.event('tool.end', { toolId: m.tool_id, output: m.output ?? m.error?.message ?? '', isError, images });
        this.status('running', 'Processando resultado…');
        return;
      }
      case 'error':
        this.event('notice', { level: m.severity === 'warning' ? 'warn' : 'error', text: m.message || JSON.stringify(m) });
        return;
      case 'result': {
        this.closeBlocks();
        const s = m.stats || {};
        this.event('usage', {
          scope: 'turn', input: s.input_tokens || 0, output: s.output_tokens || 0,
          cacheRead: s.cached || s.cached_tokens || 0, reasoning: s.thoughts_tokens || s.thought_tokens || 0,
          contextUsed: s.input_tokens || 0, contextWindow: DEFAULT_WINDOW, approximate: true,
        });
        this.result = {
          durationMs: s.duration_ms || Date.now() - this.turnStartedAt,
          isError: m.status !== 'success', error: m.status !== 'success' ? (m.error?.message || m.status) : null,
          toolCalls: s.tool_calls,
        };
        // A CLI that stays open after answering (an MCP server holding it, say) must not hold the turn.
        clearTimeout(this.exitTimer);
        this.exitTimer = setTimeout(() => { if (this.alive()) this.proc.kill(); }, EXIT_WAIT_MS);
        this.exitTimer.unref?.();
        return;
      }
      default:
        this.log('debug', `evento não mapeado: ${m.type}`);
    }
  }

  thought(text) {
    if (!this.thoughtBlock) {
      this.thoughtBlock = `${this.turnId}:th${++this.blockSeq}`;
      this.event('block.start', { blockId: this.thoughtBlock, blockType: 'thinking' });
      this.status('thinking', 'Pensando…');
    }
    this.event('block.delta', { blockId: this.thoughtBlock, text });
  }
}

module.exports = { GeminiProvider, geminiPrompt };
