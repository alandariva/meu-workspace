'use strict';
// Base class shared by every provider adapter.
//
// Each adapter talks to an official CLI (claude, codex, gemini) that is already
// logged in with the user's subscription, and translates that CLI's protocol into
// one normalized event stream. The renderer only understands normalized events:
//
//   status            { state, detail }
//   info              { model, nativeId, cwd, version, tools, mcpServers, permissionMode, account, models, ... }
//   turn.start        { turnId }
//   turn.end          { turnId, durationMs, apiMs, ttftMs, costUsd, stopReason, isError, error, numTurns }
//   block.start       { blockId, blockType: 'text'|'thinking', label?, parentToolId? }
//   block.delta       { blockId, text, estTokens? }
//   block.end         { blockId, text?, tokens? }
//   tool.start        { toolId, name, input, title?, category?, parentToolId? }
//   tool.input        { toolId, partial }
//   tool.output       { toolId, delta }
//   tool.end          { toolId, output, isError, durationMs?, exitCode?, structured? }
//   usage             { scope: 'request'|'turn'|'session', input, output, cacheRead, cacheWrite, reasoning, contextUsed, contextWindow, costUsd, model }
//   counters          { key, total, last?, baseline?, poll? }  cumulative token counters (token-ledger.js; the
//                       renderer gets the session's total instead: token.total { total })
//   subagent.update   { agent: { id, toolId?, parentId?, status?, ...telemetry, activity?: { id, label?, detail?, delta?, status? } } }
//   context           { total, max, percent, categories: [{ name, tokens, kind }], details }
//   limits            { plan, windows: [{ id, label, usedPercent, resetsAt, severity }], note? }
//   permission        { requestId, permKind, toolName, title, input, reason, options, questions? }
//   permission.resolved { requestId }
//   plan              { steps: [{ text, status }], explanation? }
//   diff              { diff }
//   notice            { level, text }        -> shown inline in the transcript
//   log               { level, source, text } -> shown in the logs drawer
//   raw               { dir: 'in'|'out'|'err', line } -> every protocol line, verbatim
//   exit              { code, signal }
//   toolmode          Tool Execution Mode state (see tool-modes/index.js): requested / effective / supported...
//   program.link      { provisionalId, programs: [{ toolId, code, startedAt, endedAt, durationMs, isError, output, toolIds, anchor? }] }
//                     the exact programmatic executions behind a provisional 'program' part (Claude);
//                     without one, anchor { after | before: part id } says where each goes
// A programmatic execution (Codex `exec` cell, Claude REPL script) is a tool part with
// category 'program'; the tool calls it makes carry its id as parentToolId.

const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { checkVersion } = require('../validated-versions');

// Splits a stream into lines in linear time: only the new chunk is searched for '\n' and a
// partial line is kept as a list of pieces (re-scanning one growing string was quadratic —
// a 92 MB JSON line from codex took ~50 s instead of milliseconds).
class LineSplitter {
  constructor() { this.parts = []; }
  push(chunk) {
    const lines = [];
    let start = 0;
    let i;
    while ((i = chunk.indexOf('\n', start)) >= 0) {
      this.parts.push(chunk.slice(start, i));
      const line = (this.parts.length === 1 ? this.parts[0] : this.parts.join('')).replace(/\r$/, '');
      this.parts = [];
      if (line.trim()) lines.push(line);
      start = i + 1;
    }
    if (start < chunk.length) this.parts.push(chunk.slice(start));
    return lines;
  }
  flush() {
    const rest = this.parts.join('').trim();
    this.parts = [];
    return rest ? [rest] : [];
  }
}

// Raw protocol lines go to the renderer and the log file; cap giant ones (e.g. base64 images).
const RAW_MAX = 256 * 1024;
const capRaw = (line) => (line.length > RAW_MAX ? `${line.slice(0, RAW_MAX)}… [linha truncada: ${line.length.toLocaleString('pt-BR')} caracteres]` : line);

// Environment variables a parent Claude Code session injects. When this app is
// launched from inside Claude Code, passing them through would make the child
// CLI think it is a nested host session (and route through the host's proxy).
const HOST_ENV_PATTERNS = [
  /^CLAUDECODE$/, /^CLAUDE_PID$/, /^CLAUDE_AGENT_SDK_/, /^CLAUDE_CODE_ENTRYPOINT$/,
  /^CLAUDE_CODE_SESSION_/, /^CLAUDE_CODE_HOST_/, /^CLAUDE_CODE_MESSAGING_/, /^CLAUDE_CODE_CHILD_/,
  /^CLAUDE_CODE_DESKTOP_APP_VERSION$/, /^CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH$/, /^CLAUDE_CODE_SIMPLE$/,
  /^CLAUDE_CODE_ACCOUNT_UUID$/, /^CLAUDE_CODE_ORGANIZATION_UUID$/, /^CLAUDE_CODE_USER_EMAIL$/,
  /^CLAUDE_CODE_REPORT_FINDINGS$/, /^CLAUDE_CODE_TERMINAL_MCP_TOOLS$/, /^CLAUDE_CODE_STARTUP_FAILURE_RESULTS$/,
  /^CLAUDE_CODE_EMIT_/, /^CLAUDE_CODE_EAGER_FLUSH$/, /^CLAUDE_CODE_DISABLE_CRON$/, /^CLAUDE_CODE_DISABLE_TERMINAL_TITLE$/,
  /^CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING$/, /^CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL$/, /^CLAUDE_PREVIEW_/,
  /^ELECTRON_RUN_AS_NODE$/,
];

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  const insideHost = !!(env.CLAUDECODE || env.CLAUDE_CODE_HOST_SESSION_ID || env.CLAUDE_CODE_SESSION_ID);
  for (const key of Object.keys(env)) {
    if (HOST_ENV_PATTERNS.some((re) => re.test(key))) delete env[key];
  }
  // The host proxy URL only works with the host's auth; drop it when we were started inside a host.
  if (insideHost && env.ANTHROPIC_BASE_URL && /127\.0\.0\.1|localhost/.test(env.ANTHROPIC_BASE_URL)) delete env.ANTHROPIC_BASE_URL;
  return { ...env, ...extra };
}

// Resolve how to spawn a command without going through a shell. npm installs
// CLIs as .cmd shims on Windows; spawning those needs a shell, which would make
// prompt text subject to cmd.exe parsing. Instead, read the shim and run the
// JavaScript entry point with node directly.
function resolveSpawn(commandPath) {
  if (!commandPath) return null;
  const lower = commandPath.toLowerCase();
  if (process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    try {
      const text = fs.readFileSync(commandPath, 'utf8');
      const m = text.match(/"%(?:~)?dp0%\\([^"]+?\.(?:js|mjs|cjs))"/i);
      if (m) {
        const script = path.join(path.dirname(commandPath), m[1]);
        if (fs.existsSync(script)) return { command: 'node', prefixArgs: [script], viaNode: true };
      }
    } catch { /* fall through */ }
    return { command: commandPath, prefixArgs: [], shell: true };
  }
  return { command: commandPath, prefixArgs: [] };
}

class BaseProvider extends EventEmitter {
  constructor(meta, options = {}) {
    super();
    this.meta = meta;            // { id, provider, cwd, model, effort, permissionMode, nativeId }
    this.options = options;      // { commandPath, logFile }
    this.proc = null;
    this.busy = false;
    this.disposed = false;
  }

  event(kind, payload = {}) {
    this.emit('event', { ...payload, kind, ts: Date.now() });
  }

  status(state, detail = '') {
    this.event('status', { state, detail });
  }

  log(level, text, source = this.meta.provider) {
    this.event('log', { level, source, text: String(text) });
  }

  /** Report each installed version to the inspector and logs. */
  checkCliVersion(text) {
    const r = checkVersion(this.meta.provider, text);
    if (!r.installed || this.versionChecked === r.installed) return r;
    this.versionChecked = r.installed;
    this.event('info', { versionCheck: r });
    this.log(r.status === 'validated' ? 'info' : 'warn', r.message, 'versão');
    return r;
  }

  raw(dir, line) {
    this.event('raw', { dir, line });
  }

  /**
   * `onExit(code, signal)` runs once, also when the CLI could not be started at all (code null).
   * `onlyCurrent`: once another process took this one's place in `this.proc` (a restart whose old
   * process takes long to end), what the old one still says is only logged.
   */
  spawnProcess(args, { onLine, onExit, showIncoming, env = {}, stdin = 'pipe', ipc = false, onlyCurrent = false } = {}) {
    const spec = resolveSpawn(this.options.commandPath);
    if (!spec) throw new Error(`CLI do ${this.meta.provider} não encontrado. Configure o caminho em Configurações.`);
    const fullArgs = [...spec.prefixArgs, ...args];
    const cwd = this.meta.cwd && fs.existsSync(this.meta.cwd) ? this.meta.cwd : process.cwd();
    let shown = `$ ${spec.command} ${fullArgs.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(' ')}\n  cwd: ${cwd}`;
    for (const s of [this.options.uiServer, this.options.kbServer, this.options.agentsServer]) {
      const secret = s?.env?.MW_BRIDGE_TOKEN;
      if (secret) shown = shown.split(secret).join('***');
    }
    this.log('info', shown, 'spawn');
    const proc = spawn(spec.command, fullArgs, {
      cwd,
      env: cleanEnv(env),
      shell: !!spec.shell,
      windowsHide: true,
      stdio: [stdin, 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])],
    });
    const out = new LineSplitter();
    const err = new LineSplitter();
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    const replaced = () => onlyCurrent && !!this.proc && this.proc !== proc;
    const readLine = (line) => {
      let msg = null;
      try { msg = JSON.parse(line); } catch { /* not json */ }
      this.raw('in', capRaw(showIncoming?.(msg) ?? line));
      if (replaced()) return;
      try { onLine?.(msg, line); } catch (e) { this.log('error', `Falha ao processar evento: ${e.stack || e}`); }
    };
    proc.stdout.on('data', (chunk) => out.push(chunk).forEach(readLine));
    proc.stderr.on('data', (chunk) => {
      for (const line of err.push(chunk)) {
        this.raw('err', capRaw(line));
        this.log(/error|fatal|panic/i.test(line) ? 'error' : 'debug', line, 'stderr');
      }
    });
    let ended = false;
    const end = (code, signal) => {
      if (ended) return;
      ended = true;
      if (replaced()) return;
      // First the provider closes the turn, saying how it ended: Gemini's ends well with its process,
      // while an 'exit' in the middle of a turn means the turn was cut (the window pauses the queue).
      try { onExit?.(code, signal); } catch (e) { this.log('error', `Falha ao encerrar o turno: ${e.stack || e}`); }
      // restarting: a new process takes its place for the message being sent.
      this.event('exit', { code, signal, ...(this.restarting ? { restarting: true } : {}) });
    };
    proc.on('error', (e) => {
      if (proc.pid) { this.log('warn', `processo: ${e.message}`, 'spawn'); return; } // it runs: a signal or message failed
      this.log('error', `Erro ao iniciar processo: ${e.message}`);
      this.event('notice', { level: 'error', text: `Não foi possível iniciar o CLI: ${e.message}` });
      this.status('error', e.message);
      end(null, null); // no process, so no 'exit' event: whoever waits for it would wait forever
    });
    proc.on('exit', (code, signal) => {
      out.flush().forEach(readLine);
      this.log(code === 0 ? 'info' : 'warn', `processo encerrado (code=${code}, signal=${signal || '-'})`, 'spawn');
      end(code, signal);
    });
    if (proc.stdin) proc.stdin.on('error', (e) => this.log('warn', `stdin: ${e.message}`));
    return proc;
  }

  /** Whether this.proc is running (a process ended by a signal has a signalCode and no exitCode). */
  alive() {
    const p = this.proc;
    return !!p && p.exitCode === null && !p.signalCode && !p.killed;
  }

  // `shown`: optional stand-in for the raw log (e.g. the message with base64 attachments elided).
  writeLine(proc, obj, shown) {
    if (!proc || !proc.stdin || proc.stdin.destroyed) throw new Error('Processo do CLI não está em execução.');
    const line = JSON.stringify(obj);
    this.raw('out', capRaw(shown ? JSON.stringify(shown) : line));
    proc.stdin.write(line + '\n');
  }

  // --- interface each provider implements ---
  async start() {}
  // attachments: [{ path, name, mime, size, isImage }] (validated by attachments.normalize)
  async send(_text, _attachments) { throw new Error('not implemented'); }
  // Optional: `async steer(text, attachments)` delivers a message to the RUNNING turn without
  // interrupting it, using the CLI's own mechanism, and returns { mode: 'steered' | 'started' }.
  // Providers without a native mechanism leave it undefined (the app queues the message instead).
  async interrupt() {}
  async respondPermission(_requestId, _response) {}
  async update(_patch) {}
  async refresh() {}
  async dispose() {
    this.disposed = true;
    if (this.proc && !this.proc.killed) {
      try { this.proc.stdin && this.proc.stdin.end(); } catch { /* ignore */ }
      const p = this.proc;
      setTimeout(() => { try { if (!p.killed) p.kill(); } catch { /* ignore */ } }, 1500);
    }
  }
}

function toolKind(name = '') {
  const n = name.toLowerCase();
  if (/bash|shell|powershell|exec|command/.test(n)) return 'bash';
  if (/edit|write|patch|filechange|notebook/.test(n)) return 'edit';
  if (/read|view|cat/.test(n)) return 'read';
  if (/grep|glob|search|find|ls/.test(n)) return 'search';
  if (/web|fetch|url/.test(n)) return 'web';
  if (/task|agent/.test(n)) return 'task';
  if (/todo|plan/.test(n)) return 'plan';
  if (n.startsWith('mcp')) return 'mcp';
  return 'other';
}

function toolTitle(name, input = {}) {
  if (!input || typeof input !== 'object') return name;
  const v = input.command || input.file_path || input.path || input.pattern || input.url || input.query || input.description || input.prompt;
  if (typeof v === 'string') return `${name}: ${v.length > 140 ? v.slice(0, 140) + '…' : v}`;
  return name;
}

// Ends a process and everything it started (Windows: taskkill /T; elsewhere: its process group,
// so the child must have been spawned with detached: true).
function killTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-proc.pid, 'SIGKILL');
  } catch { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
}

/**
 * Runs a command with no stdin and hands each output line to onLine (stdout and stderr, as they
 * come; terminal progress redraws keep only their last state). Colors are turned off.
 * Returns { kill(), done } where done resolves { code, signal, timedOut, error } and never rejects.
 */
function spawnLogged({ command, args = [], shell = false, cwd, env, onLine = () => {}, timeoutMs = 0 }) {
  let proc = null;
  let timer = null;
  let timedOut = false;
  const out = new LineSplitter();
  const err = new LineSplitter();
  const emit = (line, stream) => {
    const last = String(line).split('\r').filter((s) => s.trim()).pop();
    if (last) onLine(last, stream);
  };
  const done = new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const l of out.flush()) emit(l, 'out');
      for (const l of err.flush()) emit(l, 'err');
      resolve({ timedOut, ...r });
    };
    try {
      proc = spawn(command, args, {
        cwd, shell, windowsHide: true,
        env: env || cleanEnv({ NO_COLOR: '1', FORCE_COLOR: '0' }),
        detached: process.platform !== 'win32', // own process group: killTree can end the whole tree
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) { finish({ code: null, signal: null, error: e.message }); return; }
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (c) => { for (const l of out.push(c)) emit(l, 'out'); });
    proc.stderr.on('data', (c) => { for (const l of err.push(c)) emit(l, 'err'); });
    proc.on('error', (e) => finish({ code: null, signal: null, error: e.message }));
    proc.on('close', (code, signal) => finish({ code, signal, error: null }));
    if (timeoutMs) timer = setTimeout(() => { timedOut = true; killTree(proc); }, timeoutMs);
  });
  return { kill: () => killTree(proc), done, get pid() { return proc ? proc.pid : null; } };
}

module.exports = { BaseProvider, LineSplitter, cleanEnv, resolveSpawn, killTree, spawnLogged, toolKind, toolTitle };
