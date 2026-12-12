'use strict';
// Codex history: discover the threads the official `codex` CLI already has for a
// project folder (and its subfolders) and convert one thread's history into the
// app's transcript items, so it can be read and then continued with thread/resume.
//
// Talks JSON-RPC to ONE long-lived `codex app-server` (spawned lazily, closed
// after ~3 minutes idle). Catalog requests are limited to READ_ONLY_METHODS.
// The explicit Claude import below uses a separate connection.
//
// Protocol facts (validated Codex version: src/main/validated-versions.js):
//   - Thread.createdAt / updatedAt / recencyAt and Turn.startedAt / completedAt are
//     Unix SECONDS; ThreadItem.startedAtMs / completedAtMs and durationMs are ms.
//   - thread/list filters by exact cwd only, so we page through every thread
//     (sortKey updated_at, newest first) and match folders client-side.
//     `useStateDbOnly: true` reads the state DB (~15 ms per 100 threads) instead
//     of scanning/repairing rollout files (~200 ms per page, and it may write).
//   - thread/list returns sub-agent threads with parentThreadId = null; the parent
//     is only in source.subAgent.thread_spawn.parent_thread_id. Ephemeral threads
//     are never materialized, so they normally do not show up at all.
//   - thread/turns/list defaults to itemsView 'summary' (first user message + final
//     answer only); 'full' returns every item; 'notLoaded' returns none (cheap,
//     used to count turns). None of these load/resume the thread.
//   - A single turn can be tens of MB on one JSON line (base64 images), so stdout is
//     split with a linear-time splitter (base.js LineSplitter is quadratic there).

const { spawn } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const { pipeline } = require('stream/promises');
const os = require('os');
const path = require('path');
const { cleanEnv, resolveSpawn, toolKind, toolTitle } = require('../providers/base');
const toolImages = require('../tool-images');

const READ_ONLY_METHODS = new Set(['initialize', 'thread/list', 'thread/read', 'thread/turns/list', 'thread/items/list', 'thread/loaded/list']);
const TOP_LEVEL_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'unknown'];
const SUB_AGENT_KINDS = ['subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther'];
const DEFAULT_IDLE_MS = 3 * 60 * 1000;
const OUTPUT_MAX = 20000;
const INPUT_MAX = 20000;
const TEXT_MAX = 100000;
const MAX_PARTS_PER_TURN = 500;
const MAX_LINE_CHARS = 400 * 1024 * 1024;

const ORIGINATORS = {
  'codex desktop': 'desktop', codex_desktop: 'desktop', 'codex-tui': 'cli', codex_cli_rs: 'cli', codex_cli: 'cli',
  codex_vscode: 'vscode', codex_exec: 'exec', codex_sdk_ts: 'sdk', codex_sdk: 'sdk', meu_workspace: 'meu-workspace',
};

// Context Codex injects as user messages in older histories; never a real prompt.
const NOISE_USER = /^\s*(<environment_context>|<user_instructions>|<INSTRUCTIONS>|# AGENTS\.md instructions|<turn_aborted>|<permissions instructions>)/i;

// ------------------------------------------------------------------ helpers

// Unix seconds or ms -> ms. 1e11 s is year 5138 and 1e11 ms is 1973, so the split is safe.
function toMs(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

function normalizePath(p, platform = process.platform) {
  if (typeof p !== 'string' || !p.trim()) return '';
  if (platform === 'win32') {
    let s = p.trim().replace(/\//g, '\\');
    if (/^\\\\\?\\UNC\\/i.test(s)) s = '\\\\' + s.slice(8);
    else if (s.startsWith('\\\\?\\') || s.startsWith('\\\\.\\')) s = s.slice(4);
    if (/^[a-z]:$/i.test(s)) s += '\\';
    s = path.win32.normalize(s);
    if (s.length > 1 && s.endsWith('\\') && !/^[a-z]:\\$/i.test(s)) s = s.replace(/\\+$/, '');
    if (/^[a-z]:\\$/i.test(s)) s = s.slice(0, 2);
    return s.toLowerCase();
  }
  let s = path.posix.normalize(p.trim());
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

// (cwd) => true when cwd is `folder` or inside it. Case-insensitive on Windows; `app-old` never matches `app`.
function makeFolderMatcher(folder, platform = process.platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  const f = normalizePath(folder, platform);
  if (!f) return () => false;
  const prefix = f.endsWith(sep) ? f : f + sep;
  return (cwd) => {
    const c = normalizePath(cwd, platform);
    return !!c && (c === f || c.startsWith(prefix));
  };
}

function sourceKind(src) {
  if (!src) return null;
  if (typeof src === 'string') return src;
  if (typeof src === 'object') return Object.keys(src)[0] || null;
  return null;
}

function isSubAgent(th) {
  return !!(th.parentThreadId || (th.source && typeof th.source === 'object' && th.source.subAgent));
}

function parentOf(th) {
  if (th.parentThreadId) return th.parentThreadId;
  const sa = th.source && typeof th.source === 'object' ? th.source.subAgent : null;
  return (sa && typeof sa === 'object' && sa.thread_spawn && sa.thread_spawn.parent_thread_id) || null;
}

function sourceOf(th) {
  const o = typeof th.originator === 'string' ? th.originator.trim() : '';
  if (o && ORIGINATORS[o.toLowerCase()]) return ORIGINATORS[o.toLowerCase()];
  if (o) return o;
  const k = sourceKind(th.source);
  if (k === 'custom' && th.source && typeof th.source.custom === 'string') return th.source.custom;
  return k && k !== 'unknown' ? k : null;
}

function oneLine(s, max = 100) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}

function titleOf(th) {
  if (th.name && th.name.trim()) return oneLine(th.name);
  const preview = String(th.preview || '');
  if (preview.trim() && !NOISE_USER.test(preview)) return oneLine(preview);
  return '(sem título)';
}

function clipText(s, max = TEXT_MAX) {
  const t = s == null ? '' : String(s);
  if (t.length <= max) return t;
  return `${t.slice(0, max)}\n\n… [truncado: ${(t.length - max).toLocaleString('pt-BR')} caracteres omitidos]`;
}

// Long tool output: keep the head and the tail (errors are usually at the end).
function clipOutput(s, max = OUTPUT_MAX) {
  const t = s == null ? '' : String(s);
  if (t.length <= max) return t;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${t.slice(0, head)}\n\n… [saída truncada: ${(t.length - max).toLocaleString('pt-BR')} caracteres omitidos] …\n\n${t.slice(-tail)}`;
}

function clipJson(v, max = INPUT_MAX) {
  if (v == null) return v;
  let s;
  try { s = JSON.stringify(v); } catch { return { _truncado: 'entrada não serializável' }; }
  if (s === undefined || s.length <= max) return v;
  return { _truncado: `${s.length.toLocaleString('pt-BR')} caracteres`, preview: s.slice(0, max) + '…' };
}

function isDataUrl(s) { return typeof s === 'string' && /^data:/i.test(s); }

async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, list.length)) }, async () => {
    while (next < list.length) {
      const k = next++;
      out[k] = await fn(list[k], k);
    }
  });
  await Promise.all(workers);
  return out;
}

// Newline-delimited JSON splitter that stays linear for huge lines (only the new
// chunk is searched for '\n').
class FastLineSplitter {
  constructor(maxLine = MAX_LINE_CHARS) { this.parts = []; this.len = 0; this.max = maxLine; this.skipping = false; }
  push(chunk, onLine, onOverflow) {
    let start = 0;
    let i;
    while ((i = chunk.indexOf('\n', start)) >= 0) {
      const piece = chunk.slice(start, i);
      start = i + 1;
      if (this.skipping) { this.skipping = false; this.parts = []; this.len = 0; continue; }
      let line = this.parts.length ? this.parts.join('') + piece : piece;
      this.parts = [];
      this.len = 0;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length) onLine(line);
    }
    if (start < chunk.length && !this.skipping) {
      const rest = chunk.slice(start);
      this.len += rest.length;
      if (this.len > this.max) { this.skipping = true; this.parts = []; this.len = 0; if (onOverflow) onOverflow(); } else this.parts.push(rest);
    }
  }
}

// ------------------------------------------------------- transcript mapping

function userText(content) {
  const out = [];
  for (const c of Array.isArray(content) ? content : []) {
    if (!c || typeof c !== 'object') continue;
    switch (c.type) {
      case 'text': if (c.text) out.push(c.text); break;
      case 'image': out.push('[imagem]'); break;
      case 'localImage': out.push(`[imagem: ${c.path}]`); break;
      case 'audio': out.push('[áudio]'); break;
      case 'localAudio': out.push(`[áudio: ${c.path}]`); break;
      case 'skill': out.push(`[skill: ${c.name}]`); break;
      case 'mention': out.push(`[@${c.name}]`); break;
      default: break;
    }
  }
  return out.join('\n').trim();
}

function mcpOutput(item) {
  if (item.error) return item.error.message || JSON.stringify(item.error);
  const content = item.result && Array.isArray(item.result.content) ? item.result.content : [];
  return content.map((c) => {
    if (!c || typeof c !== 'object') return String(c);
    if (c.type === 'text') return c.text || '';
    if (c.type === 'image') return `[imagem${c.mimeType ? ' ' + c.mimeType : ''}]`;
    if (c.type === 'audio') return '[áudio]';
    if (c.type === 'resource' || c.type === 'resource_link') return `[recurso ${c.resource?.uri || c.uri || ''}]`;
    return JSON.stringify(c);
  }).join('\n');
}

function contentItemsText(items) {
  if (typeof items === 'string') return items;
  if (!Array.isArray(items)) return items == null ? '' : JSON.stringify(items);
  return items.map((c) => {
    if (!c || typeof c !== 'object') return String(c);
    if (typeof c.text === 'string') return c.text;
    if (c.type === 'image' || c.type === 'inputImage' || c.type === 'input_image') return `[imagem${c.imageUrl && !isDataUrl(c.imageUrl) ? ': ' + c.imageUrl : ''}]`;
    if (c.type === 'inputAudio' || c.type === 'input_audio') return '[áudio]';
    return JSON.stringify(c);
  }).join('\n');
}

class TranscriptBuilder {
  constructor(makeThumb = null, cwd) { this.ids = new Set(); this.skipped = {}; this.makeThumb = makeThumb; this.cwd = cwd; }

  uid(base) {
    let id = base;
    for (let n = 2; this.ids.has(id); n++) id = `${base}_${n}`;
    this.ids.add(id);
    return id;
  }

  // One turn -> transcript items: user prompt(s), one assistant item per run of
  // output, and notices (compaction, interruption, errors) that split the run.
  convertTurn(turn, items) {
    const out = [];
    const turnTs = toMs(turn.startedAt);
    let lastTs = turnTs || 0;
    let cur = null;
    let seg = 0;
    const flush = () => {
      if (cur && cur.parts.length) {
        const meaningful = cur.parts.some((p) => p.type !== 'thinking' || (p.text && p.text.trim()));
        if (meaningful) {
          if (cur.parts.length > MAX_PARTS_PER_TURN) {
            const omitted = cur.parts.length - MAX_PARTS_PER_TURN;
            cur.parts = cur.parts.slice(-MAX_PARTS_PER_TURN);
            out.push(this.notice('info', `${omitted} atividades anteriores desta resposta foram omitidas.`, cur.ts));
          }
          out.push(cur);
        }
      }
      cur = null;
    };
    const assistant = (ts) => {
      if (!cur) cur = { type: 'assistant', id: this.uid(`h_a_${turn.id || 'turn'}${seg++ ? '_' + seg : ''}`), ts, v: 0, parts: [] };
      return cur;
    };
    for (const raw of Array.isArray(items) ? items : []) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw;
      const started = toMs(item.startedAtMs) || lastTs || turnTs || 0;
      lastTs = started || lastTs;
      const t = item.type;
      if (t === 'userMessage') {
        flush();
        const text = userText(item.content);
        if (!text || NOISE_USER.test(text)) continue;
        out.push({ type: 'user', id: this.uid(`h_u_${item.id}`), text: clipText(text), ts: started, v: 0 });
        continue;
      }
      if (t === 'hookPrompt') continue; // synthetic prompt injected by a hook
      if (t === 'contextCompaction') {
        flush();
        out.push(this.notice('info', 'Contexto compactado pelo Codex.', started));
        continue;
      }
      if (t === 'enteredReviewMode') {
        flush();
        out.push(this.notice('info', `Revisão de código iniciada${item.review ? ': ' + oneLine(item.review, 200) : ''}.`, started));
        continue;
      }
      const part = this.part(item, started, turn);
      if (part) assistant(started).parts.push(part);
      else if (part === undefined) this.skipped[t] = (this.skipped[t] || 0) + 1;
    }
    flush();
    const endTs = toMs(turn.completedAt) || lastTs;
    if (turn.status === 'interrupted') out.push(this.notice('warn', 'Turno interrompido.', endTs));
    if (turn.error && turn.error.message) {
      out.push(this.notice('warn', `Erro: ${turn.error.message}${turn.error.additionalDetails ? ' — ' + turn.error.additionalDetails : ''}`, endTs));
    }
    if (turn.status === 'inProgress') out.push(this.notice('info', 'Este turno ainda estava em andamento no Codex quando o histórico foi importado.', endTs));
    return out;
  }

  notice(level, text, ts) {
    return { type: 'notice', id: this.uid('h_n'), level, text, ts: ts || 0, v: 0 };
  }

  // Returns a Part, null for an intentionally empty item, or undefined for an unknown type.
  part(item, started, turn) {
    const completed = toMs(item.completedAtMs);
    const dur = typeof item.durationMs === 'number' ? item.durationMs : (completed && toMs(item.startedAtMs) ? completed - toMs(item.startedAtMs) : null);
    const ended = completed || (dur != null && started ? started + dur : started);
    const text = (blockId, body, label = null) => ({ type: 'text', blockId: this.uid(blockId), text: clipText(body), label, done: true, v: 0, startedAt: started });
    const tool = (fields) => ({
      type: 'tool', toolId: this.uid(`h_${item.id}`), name: fields.name, input: fields.input, title: fields.title || fields.name,
      category: fields.category || toolKind(fields.name), output: clipOutput(fields.output), isError: !!fields.isError,
      exitCode: fields.exitCode ?? null, done: true, v: 0, startedAt: started, endedAt: ended, durationMs: dur, structured: fields.structured ?? null,
      ...(fields.images?.length ? { images: fields.images } : {}),
    });
    const stillRunning = turn && turn.status === 'inProgress';
    switch (item.type) {
      case 'agentMessage':
        if (!item.text || !String(item.text).trim()) return null;
        return text(`h_${item.id}`, item.text, item.phase === 'commentary' ? 'comentário' : null);
      case 'plan':
        if (!item.text || !String(item.text).trim()) return null;
        return text(`h_${item.id}`, item.text, 'plano');
      case 'exitedReviewMode':
        if (!item.review || !String(item.review).trim()) return null;
        return text(`h_${item.id}`, item.review, 'revisão');
      case 'reasoning': {
        const summary = Array.isArray(item.summary) ? item.summary.filter(Boolean) : [];
        const content = Array.isArray(item.content) ? item.content.filter(Boolean) : [];
        const body = summary.length ? summary.join('\n\n') : content.join('\n\n');
        return { type: 'thinking', blockId: this.uid(`h_${item.id}`), text: clipText(body), done: true, v: 0, startedAt: started, endedAt: ended, durationMs: dur };
      }
      case 'commandExecution': {
        const command = Array.isArray(item.command) ? item.command.join(' ') : String(item.command || '');
        const input = { command: clipText(command, 10000), cwd: item.cwd || null };
        const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null;
        const pending = item.status === 'inProgress' && stillRunning;
        let output = item.aggregatedOutput || '';
        if (!output && item.status === 'declined') output = 'Comando recusado.';
        return tool({
          name: 'Shell', category: toolKind('Shell'), input, title: toolTitle('Shell', input), output, exitCode,
          isError: !pending && (item.status !== 'completed' || (exitCode != null && exitCode !== 0)),
        });
      }
      case 'fileChange': {
        const changes = (Array.isArray(item.changes) ? item.changes : []).slice(0, 200).map((c) => ({ path: c.path, kind: c.kind, diff: clipOutput(c.diff || '') }));
        const paths = changes.map((c) => c.path).join(', ');
        return tool({
          name: 'Edit', category: toolKind('Edit'), input: { changes }, title: oneLine(`Editar: ${paths}`, 200),
          output: changes.map((c) => `--- ${c.path} (${c.kind?.type || ''})\n${c.diff || ''}`).join('\n'),
          isError: item.status === 'failed' || item.status === 'declined',
          structured: { changes, status: item.status },
        });
      }
      case 'mcpToolCall':
        return tool({
          name: `${item.server}.${item.tool}`, category: 'mcp', input: clipJson(item.arguments), title: `MCP ${item.server}.${item.tool}`,
          output: mcpOutput(item), isError: !!item.error || item.status === 'failed',
          images: toolImages.imagesFor(item.result?.content, null, this.makeThumb, this.cwd),
        });
      case 'dynamicToolCall': {
        const name = item.tool || 'ferramenta';
        const input = clipJson(item.arguments);
        const category = toolKind(name);
        const isError = item.success === false || item.status === 'failed';
        const images = toolImages.imagesFor(item.contentItems, !isError && category === 'read' ? item.arguments : null, this.makeThumb, this.cwd);
        return tool({ name, category, input, title: toolTitle(name, input), output: contentItemsText(item.contentItems), isError, images });
      }
      case 'functionCallOutput': {
        const name = item.namespace ? `${item.namespace}.${item.name}` : (item.name || 'ferramenta');
        return tool({ name, category: toolKind(name), input: {}, title: name, output: contentItemsText(item.output), images: toolImages.imagesFor(item.output, null, this.makeThumb, this.cwd) });
      }
      case 'webSearch': {
        const a = item.action || {};
        const query = item.query || a.query || (Array.isArray(a.queries) ? a.queries.join(' | ') : '') || a.url || '';
        const input = { query, ...(a.type && a.type !== 'search' ? { action: a.type, url: a.url || null, pattern: a.pattern || null } : {}) };
        let output = query;
        if (Array.isArray(item.results) && item.results.length) { try { output = JSON.stringify(item.results, null, 2); } catch { /* keep query */ } }
        return tool({ name: 'WebSearch', category: 'web', input, title: `Busca web: ${oneLine(query, 140)}`, output, isError: false });
      }
      case 'imageView':
        return tool({ name: 'ViewImage', category: 'read', input: { path: item.path }, title: toolTitle('ViewImage', { path: item.path }), output: String(item.path || ''), images: toolImages.imagesFor(null, item, this.makeThumb, this.cwd) });
      case 'imageGeneration': {
        // Never carry the base64 `result` into the transcript.
        const failed = !!item.failure || item.status === 'failed';
        const prompt = item.revisedPrompt || '';
        return tool({
          name: 'ImageGeneration', category: 'other', input: { prompt: clipText(prompt, 4000) }, title: prompt ? `Gerar imagem: ${oneLine(prompt, 120)}` : 'Gerar imagem',
          output: failed ? `Falha ao gerar imagem: ${item.failure?.message || JSON.stringify(item.failure || item.status)}` : (item.savedPath ? `Imagem gerada: ${item.savedPath}` : `Imagem gerada (${item.status || 'ok'})`),
          isError: failed,
        });
      }
      case 'collabAgentToolCall': {
        const input = { tool: item.tool, prompt: item.prompt ? clipText(item.prompt, 10000) : null, model: item.model || null, receivers: item.receiverThreadIds || [] };
        let output = '';
        try { output = JSON.stringify({ status: item.status, agentsStates: item.agentsStates || {} }, null, 2); } catch { /* ignore */ }
        return tool({
          name: 'Subagente', category: 'task', input, title: item.prompt ? toolTitle('Subagente', { prompt: item.prompt }) : `Subagente: ${item.tool}`,
          output, isError: item.status === 'failed',
        });
      }
      case 'subAgentActivity':
        return tool({
          name: 'Subagente', category: 'task', input: { kind: item.kind, agentPath: item.agentPath, model: item.model || null },
          title: `Subagente: ${item.agentPath || item.agentThreadId || ''} (${item.kind})`, output: `${item.kind}${item.agentThreadId ? ' — ' + item.agentThreadId : ''}`,
        });
      case 'sleep':
        return tool({ name: 'Sleep', category: 'other', input: { durationMs: item.durationMs }, title: 'Aguardar', output: '' });
      default:
        return undefined;
    }
  }
}

// ------------------------------------------------------------------ catalog

class CodexCatalog {
  // new CodexCatalog('C:/…/codex.exe') or new CodexCatalog({ codexPath, rpc, idleMs, timeoutMs, platform, log })
  constructor(opts = {}) {
    if (typeof opts === 'string') opts = { codexPath: opts };
    this.codexPath = opts.codexPath || opts.commandPath || 'codex';
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.timeoutMs = opts.timeoutMs ?? 60000;
    this.turnPageSize = Math.max(1, opts.turnPageSize || 4);
    this.platform = opts.platform || process.platform;
    this.logFn = typeof opts.log === 'function' ? opts.log : null;
    this.injected = typeof opts.rpc === 'function' ? opts.rpc : null;
    this.proc = null;
    this.ready = null;
    this.pending = new Map();
    this.seq = 0;
    this.idleTimer = null;
    this.stderrTail = '';
    this.serverInfo = null;
    this.noSourceKinds = false;
    this.lastListStats = null;
    this.onNotification = null;
  }

  log(level, text) { if (this.logFn) { try { this.logFn(level, text); } catch { /* ignore */ } } }

  get running() { return !!(this.proc && this.proc.exitCode === null && !this.proc.killed); }

  // ---------------------------------------------------------------- rpc
  async request(method, params = {}, timeoutMs = this.timeoutMs) {
    if (!READ_ONLY_METHODS.has(method)) throw new Error(`codex-history: método não permitido (somente leitura): ${method}`);
    if (this.injected) return this.injected(method, params);
    this.clearIdle();
    await this.ensureServer();
    return this.send(method, params, timeoutMs);
  }

  ensureServer() {
    if (this.ready && this.running) return this.ready;
    const ready = this.startServer();
    this.ready = ready;
    ready.catch(() => { if (this.ready === ready) this.teardown(); });
    return ready;
  }

  async startServer() {
    const spec = resolveSpawn(this.codexPath);
    if (!spec) throw new Error('codex-history: caminho do codex não configurado');
    const t0 = Date.now();
    // Arguments are constants (no user text), so the .cmd fallback that needs a
    // shell is safe; normal installs (codex.exe / node entry) run without one.
    const proc = spawn(spec.command, [...spec.prefixArgs, 'app-server'], {
      cwd: os.homedir(), env: cleanEnv(), shell: !!spec.shell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    this.stderrTail = '';
    const splitter = new FastLineSplitter();
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => splitter.push(chunk, (line) => this.onLine(line), () => this.failAll(new Error('resposta do codex app-server grande demais'))));
    proc.stderr.on('data', (chunk) => { this.stderrTail = (this.stderrTail + chunk).slice(-4000); });
    proc.stdin.on('error', (e) => this.log('warn', `codex-history stdin: ${e.message}`));
    proc.on('error', (e) => {
      this.log('error', `codex-history: falha ao iniciar ${this.codexPath}: ${e.message}`);
      if (this.proc === proc) this.failAll(new Error(`Não foi possível iniciar o codex (${this.codexPath}): ${e.message}`));
    });
    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return;
      const tail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ');
      this.failAll(new Error(`codex app-server encerrou (code=${code}${signal ? ', ' + signal : ''})${tail ? ': ' + tail : ''}`));
      this.proc = null;
      this.ready = null;
      this.clearIdle();
    });
    const init = await this.send('initialize', {
      clientInfo: { name: 'meu_workspace', title: 'Meu Workspace (histórico)', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }, 30000);
    this.write({ jsonrpc: '2.0', method: 'initialized' });
    this.serverInfo = { userAgent: init?.userAgent || null, codexHome: init?.codexHome || null, startedInMs: Date.now() - t0 };
    this.log('info', `codex-history: app-server pronto em ${Date.now() - t0} ms`);
    return this.serverInfo;
  }

  write(obj) {
    const p = this.proc;
    if (!p || !p.stdin || p.stdin.destroyed) throw new Error('codex app-server não está em execução');
    p.stdin.write(JSON.stringify(obj) + '\n');
  }

  send(method, params, timeoutMs) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); this.settled(); reject(new Error(`codex-history: timeout em ${method} (${timeoutMs} ms)`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.setRef(true);
      try { this.write({ jsonrpc: '2.0', id, method, params }); } catch (e) { clearTimeout(timer); this.pending.delete(id); this.settled(); reject(e); }
    });
  }

  onLine(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.id != null && !m.method) {
      const p = this.pending.get(m.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(`${p.method}: ${m.error.message || JSON.stringify(m.error)}`));
      else p.resolve(m.result);
      this.settled();
      return;
    }
    // We never start turns, so the server has nothing legitimate to ask; refuse anything.
    if (m.id != null && m.method) {
      try { this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Meu Workspace (histórico) é somente leitura' } }); } catch { /* ignore */ }
    } else if (m.method) {
      this.onNotification?.(m);
    }
  }

  failAll(err) {
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    this.settled();
  }

  // After each response: drop the event-loop ref when idle and arm the idle shutdown.
  settled() {
    if (this.pending.size) return;
    this.setRef(false);
    this.armIdle();
  }

  setRef(on) {
    const p = this.proc;
    if (!p) return;
    for (const h of [p, p.stdin, p.stdout, p.stderr]) {
      try { if (h && typeof h.ref === 'function') (on ? h.ref() : h.unref()); } catch { /* ignore */ }
    }
  }

  armIdle() {
    this.clearIdle();
    if (!this.proc || !this.idleMs) return;
    this.idleTimer = setTimeout(() => { if (!this.pending.size) { this.log('info', 'codex-history: app-server ocioso, encerrando'); this.close(); } }, this.idleMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  clearIdle() { if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; } }

  teardown() {
    const p = this.proc;
    this.proc = null;
    this.ready = null;
    this.clearIdle();
    if (!p) return;
    try { p.stdin.end(); } catch { /* ignore */ }
    const killer = setTimeout(() => { try { if (p.exitCode === null && !p.killed) p.kill(); } catch { /* ignore */ } }, 800);
    if (killer.unref) killer.unref();
    for (const h of [p, p.stdin, p.stdout, p.stderr]) { try { if (h && h.unref) h.unref(); } catch { /* ignore */ } }
  }

  close() {
    this.failAll(new Error('codex-history: catálogo fechado'));
    this.teardown();
  }

  // ----------------------------------------------------------- listing
  async listPage(params) {
    const kinds = this.noSourceKinds ? {} : { sourceKinds: [...TOP_LEVEL_KINDS, ...SUB_AGENT_KINDS] };
    try {
      return await this.request('thread/list', { ...params, ...kinds });
    } catch (e) {
      if (this.noSourceKinds || !/sourceKinds|unknown variant/i.test(e.message)) throw e;
      this.noSourceKinds = true; // older server: fall back to its default (interactive) sources
      return this.request('thread/list', params);
    }
  }

  async countTurns(threadId, maxPages = 20) {
    let n = 0;
    let cursor = null;
    for (let page = 0; page < maxPages; page++) {
      const r = await this.request('thread/turns/list', { threadId, limit: 100, itemsView: 'notLoaded', ...(cursor ? { cursor } : {}) });
      n += (r && Array.isArray(r.data)) ? r.data.length : 0;
      cursor = r && r.nextCursor;
      if (!cursor) break;
    }
    return n;
  }

  // allFolders: every thread, whatever its folder (the conversation search).
  async listSessions({ folder, alsoFolders = [], allFolders = false, limit = 200, maxScan = 2000, counts = true, countBudgetMs = 5000 } = {}) {
    if (!allFolders && (!folder || typeof folder !== 'string')) throw new Error('codex-history: folder é obrigatório');
    const t0 = Date.now();
    limit = Math.max(1, Math.min(Number(limit) || 200, 5000));
    // alsoFolders: where the folder was before it moved (threads keep the cwd they were recorded in).
    const matchers = allFolders ? [] : [folder, ...alsoFolders.filter((f) => f && typeof f === 'string')].map((f) => makeFolderMatcher(f, this.platform));
    const match = allFolders ? () => true : (cwd) => matchers.some((m) => m(cwd));
    const stats = { folder, pages: 0, scanned: 0, topLevelScanned: 0, matched: 0, subAgents: 0, ephemeral: 0, capped: false, stoppedEarly: false, stateDbOnly: true, ms: 0, countMs: 0 };
    const matched = [];
    const subByParent = new Map();
    const seen = new Set();
    let cursor = null;
    let stateDbOnly = true;
    for (;;) {
      const res = await this.listPage({ limit: 100, sortKey: 'updated_at', sortDirection: 'desc', useStateDbOnly: stateDbOnly, ...(cursor ? { cursor } : {}) });
      const data = res && Array.isArray(res.data) ? res.data : [];
      stats.pages++;
      // Empty state DB (fresh install / never indexed): retry once letting the server scan rollouts.
      if (stats.pages === 1 && !data.length && stateDbOnly && !cursor) { stateDbOnly = false; stats.stateDbOnly = false; continue; }
      for (const th of data) {
        if (!th || !th.id || seen.has(th.id)) continue;
        seen.add(th.id);
        stats.scanned++;
        if (isSubAgent(th)) {
          stats.subAgents++;
          const parent = parentOf(th);
          if (parent) subByParent.set(parent, (subByParent.get(parent) || 0) + 1);
          continue;
        }
        if (th.ephemeral) { stats.ephemeral++; continue; }
        stats.topLevelScanned++;
        if (match(th.cwd)) matched.push(th);
      }
      cursor = res && res.nextCursor;
      if (!cursor) break;
      if (matched.length >= limit) { stats.stoppedEarly = true; break; } // pages are newest-first
      if (stats.topLevelScanned >= maxScan || stats.scanned >= maxScan * 4) { stats.capped = true; break; }
    }
    stats.matched = matched.length;
    const sessions = matched.slice(0, limit).map((th) => this.toSession(th, subByParent.get(th.id) || 0));

    const tc = Date.now();
    const deadline = tc + countBudgetMs;
    await mapLimit(sessions, 8, async (s, i) => {
      const th = matched[i];
      if (th.path) {
        try { s.sizeBytes = (await fs.promises.stat(th.path)).size; } catch { /* missing rollout */ }
      }
      if (!counts || Date.now() > deadline) return;
      try {
        const turns = await this.countTurns(s.nativeId);
        s.extra.turns = turns;
        s.messageCount = turns * 2; // one prompt + one answer per turn (approximate)
      } catch (e) {
        s.extra.countError = oneLine(e.message, 120);
      }
    });
    stats.countMs = Date.now() - tc;
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    stats.ms = Date.now() - t0;
    this.lastListStats = stats;
    this.log('info', `codex-history: ${sessions.length} sessões em ${stats.ms} ms (${stats.scanned} threads lidas, ${stats.pages} páginas)`);
    return sessions;
  }

  toSession(th, subAgents = 0) {
    const createdAt = toMs(th.createdAt) || 0;
    const updatedAt = Math.max(toMs(th.updatedAt) || 0, toMs(th.recencyAt) || 0) || createdAt;
    const status = th.status && th.status.type ? th.status.type : null;
    const extra = {
      originator: th.originator || null,
      sessionSource: sourceKind(th.source),
      cliVersion: th.cliVersion || null,
      modelProvider: th.modelProvider || null,
      reasoningEffort: th.reasoningEffort || null,
      historyMode: th.historyMode || null,
      status,
      named: !!(th.name && th.name.trim()),
    };
    if (status === 'active' && Array.isArray(th.status.activeFlags) && th.status.activeFlags.length) extra.activeFlags = th.status.activeFlags;
    if (th.forkedFromId) extra.forkedFromId = th.forkedFromId;
    if (subAgents) extra.subAgents = subAgents;
    return {
      provider: 'codex',
      nativeId: th.id,
      cwd: th.cwd || null,
      title: titleOf(th),
      createdAt,
      updatedAt,
      messageCount: null, // filled by listSessions (turns x 2) when counting succeeds
      model: th.model || null,
      gitBranch: (th.gitInfo && th.gitInfo.branch) || null,
      source: sourceOf(th),
      inUse: status === 'active',
      sizeBytes: null,
      extra,
    };
  }

  // -------------------------------------------------------- transcript
  async turnItems(threadId, turnId) {
    const items = [];
    let cursor = null;
    for (let page = 0; page < 100; page++) {
      const r = await this.request('thread/items/list', { threadId, turnId, limit: 200, sortDirection: 'asc', ...(cursor ? { cursor } : {}) }, 120000);
      for (const e of (r && r.data) || []) {
        if (!e || !e.item) continue;
        items.push({ ...e.item, startedAtMs: e.item.startedAtMs ?? e.startedAtMs ?? null, completedAtMs: e.item.completedAtMs ?? e.completedAtMs ?? null });
      }
      cursor = r && r.nextCursor;
      if (!cursor) break;
    }
    return items;
  }

  async countRemainingTurns(threadId, cursor, knownIds) {
    try {
      let n = 0;
      for (let page = 0; cursor && page < 200; page++) {
        const r = await this.request('thread/turns/list', { threadId, cursor, limit: 100, sortDirection: 'desc', itemsView: 'notLoaded' });
        n += ((r && r.data) || []).filter((t) => !knownIds.has(t.id)).length;
        cursor = r && r.nextCursor;
      }
      return n;
    } catch {
      // The cursor may be tied to the items view: recount from scratch.
      let n = 0;
      let c = null;
      for (let page = 0; page < 200; page++) {
        const r = await this.request('thread/turns/list', { threadId, limit: 100, itemsView: 'notLoaded', ...(c ? { cursor: c } : {}) });
        n += ((r && r.data) || []).filter((t) => !knownIds.has(t.id)).length;
        c = r && r.nextCursor;
        if (!c) break;
      }
      return n;
    }
  }

  async loadTranscript({ nativeId, cwd, maxItems = 600, makeThumb = null } = {}) {
    if (!nativeId) throw new Error('codex-history: nativeId é obrigatório');
    maxItems = Math.max(1, Number(maxItems) || 600);
    const builder = new TranscriptBuilder(makeThumb, cwd);
    const convertedDesc = []; // per turn, newest first
    const knownIds = new Set();
    let built = 0;
    let remainingTurns = 0;
    let cursor = null;
    let pages = 0;
    try {
      for (;;) {
        // Small pages: one turn with generated images can be >10 MB of JSON, so this bounds peak memory.
        const res = await this.request('thread/turns/list', { threadId: nativeId, limit: this.turnPageSize, sortDirection: 'desc', itemsView: 'full', ...(cursor ? { cursor } : {}) }, 120000);
        pages++;
        for (const turn of (res && res.data) || []) {
          if (!turn || knownIds.has(turn.id)) continue;
          knownIds.add(turn.id);
          const items = turn.itemsView === 'full' ? turn.items : await this.turnItems(nativeId, turn.id);
          const conv = builder.convertTurn(turn, items);
          convertedDesc.push(conv);
          built += conv.length;
        }
        cursor = res && res.nextCursor;
        if (!cursor) break;
        if (built >= maxItems) { remainingTurns = await this.countRemainingTurns(nativeId, cursor, knownIds); break; }
        if (pages >= 1000) break;
      }
    } catch (e) {
      if (pages > 0) throw e;
      // Older (legacy) threads may not support paginated turns: hydrate with thread/read.
      const r = await this.request('thread/read', { threadId: nativeId, includeTurns: true }, 120000).catch(() => { throw e; });
      const turns = (r && r.thread && Array.isArray(r.thread.turns)) ? r.thread.turns : [];
      for (let i = turns.length - 1; i >= 0; i--) convertedDesc.push(builder.convertTurn(turns[i], turns[i].items));
    }

    const body = [];
    for (let i = convertedDesc.length - 1; i >= 0; i--) body.push(...convertedDesc[i]);
    const isMsg = (it) => it.type === 'user' || it.type === 'assistant';
    const fetchedMessages = body.filter(isMsg).length;
    const estimatedEarlier = remainingTurns * 2;
    let dropped = [];
    if (body.length > maxItems) dropped = body.splice(0, body.length - maxItems);
    const omitted = dropped.filter(isMsg).length + estimatedEarlier;
    const truncated = dropped.length > 0 || remainingTurns > 0;
    const totalMessages = fetchedMessages + estimatedEarlier;
    const items = [];
    if (truncated) {
      const firstTs = body.length ? body[0].ts : 0;
      items.push(builder.notice('info', `${omitted.toLocaleString('pt-BR')} mensagens anteriores foram omitidas — mostrando as mais recentes.`, firstTs));
    }
    items.push(...body);
    const lastTs = body.length ? body[body.length - 1].ts : Date.now();
    items.push(builder.notice('info', `Histórico importado do Codex — ${totalMessages.toLocaleString('pt-BR')} mensagens. Novas mensagens continuam esta sessão.`, lastTs));
    const skipped = Object.keys(builder.skipped).length ? builder.skipped : null;
    if (skipped) this.log('debug', `codex-history: itens não mapeados ${JSON.stringify(skipped)}`);
    return { items, totalMessages, truncated };
  }
}

// ------------------------------------------------------- module-level API

let defaultCatalog = null;

function createCatalog(opts) { return new CodexCatalog(opts); }

/** Explicit import uses its own connection. The shared history RPC remains read-only. */
async function importClaudeSession({ codexPath, sourcePath, cwd }) {
  const source = await fs.promises.realpath(sourcePath);
  const client = new CodexCatalog({ codexPath, idleMs: 0 });
  const method = 'externalAgentConfig/import';
  const completions = new Map();
  let receive;
  let timeout;
  client.onNotification = ({ method: name, params }) => {
    if (name !== `${method}/completed` || !params?.importId) return;
    completions.set(params.importId, params);
    receive?.(params);
  };
  try {
    const { codexHome } = await client.ensureServer();
    const { importId } = await client.send(method, {
      source: 'claude-code',
      migrationItems: [{
        itemType: 'SESSIONS',
        description: 'Importar conversa do Claude Code',
        cwd: null,
        details: { sessions: [{ path: source, cwd, title: null }], plugins: [], mcpServers: [], hooks: [], subagents: [], commands: [] },
      }],
    }, client.timeoutMs);
    if (!importId) throw new Error('O Codex não retornou o identificador da importação.');
    const result = completions.get(importId) || await new Promise((resolve, reject) => {
      receive = (params) => { if (params.importId === importId) resolve(params); };
      timeout = setTimeout(() => reject(new Error('O Codex não confirmou a importação a tempo.')), client.timeoutMs);
    });
    const session = result.itemTypeResults?.find((item) => item.itemType === 'SESSIONS');
    const imported = session?.successes?.find((item) => typeof item.target === 'string');
    if (imported) return imported.target;
    if (session?.failures?.length) throw new Error(session.failures[0].message || 'O Codex recusou a importação desta conversa.');

    // A repeated import can return no entries. Reopen only a copy of this exact transcript.
    if (codexHome) {
      const ledger = await fs.promises.readFile(path.join(codexHome, 'external_agent_session_imports.json'), 'utf8')
        .then(JSON.parse, (err) => { if (err.code !== 'ENOENT') throw err; return null; });
      if (Array.isArray(ledger?.records)) {
        const hash = createHash('sha256');
        await pipeline(fs.createReadStream(source), hash);
        const digest = hash.digest('hex');
        const record = ledger.records.findLast((entry) =>
          normalizePath(entry.source_path || '') === normalizePath(source) &&
          entry.content_sha256 === digest && typeof entry.imported_thread_id === 'string');
        if (record) return record.imported_thread_id;
      }
    }
    throw new Error('O Codex não criou uma sessão para este histórico.');
  } finally {
    clearTimeout(timeout);
    client.close();
  }
}

// Shared catalog for the module functions. Passing a different codexPath replaces it.
function getDefaultCatalog(opts) {
  if (typeof opts === 'string') opts = { codexPath: opts };
  const wanted = opts && (opts.codexPath || opts.commandPath);
  if (defaultCatalog && wanted && wanted !== defaultCatalog.codexPath) { defaultCatalog.close(); defaultCatalog = null; }
  if (!defaultCatalog) defaultCatalog = new CodexCatalog(opts || {});
  return defaultCatalog;
}

function closeDefaultCatalog() {
  if (defaultCatalog) defaultCatalog.close();
  defaultCatalog = null;
}

// listSessions({ folder, limit = 200, codexPath? }) -> ExternalSession[] (newest first)
async function listSessions(args = {}) {
  const { codexPath, ...rest } = args;
  return getDefaultCatalog(codexPath ? { codexPath } : undefined).listSessions(rest);
}

// loadTranscript({ nativeId, cwd, maxItems = 600, codexPath? }) -> { items, totalMessages, truncated }
async function loadTranscript(args = {}) {
  const { codexPath, ...rest } = args;
  return getDefaultCatalog(codexPath ? { codexPath } : undefined).loadTranscript(rest);
}

module.exports = {
  importClaudeSession,
  CodexCatalog,
  createCatalog,
  getDefaultCatalog,
  closeDefaultCatalog,
  listSessions,
  loadTranscript,
  READ_ONLY_METHODS,
  // exposed for tests
  _internal: { toMs, normalizePath, makeFolderMatcher, isSubAgent, parentOf, sourceOf, titleOf, clipOutput, clipText, clipJson, userText, TranscriptBuilder, FastLineSplitter },
};
