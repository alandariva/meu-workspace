'use strict';
// Local HTTP bridge that lets AI agents show interactive UI to the user.
//
//   agent (inside claude / codex) -> CLI -> workspace_ui MCP server (stdio,
//   src/main/mcp/workspace-ui-mcp.js, spawned by the CLI with mcpServerSpec())
//   -> POST http://127.0.0.1:<port>/v1/ui  (Authorization: Bearer <token>)
//   -> UiBridge emits 'request' -> main process shows the UI in the renderer
//   -> UiBridge.resolve(requestId, result) -> HTTP response -> MCP tool result
//
// The UI payload (A2UI messages or ask_user questions) is passed through as-is.
//
// Events:
//   'request' { requestId, sessionId, tool: 'render_ui'|'ask_user', title, messages, questions, wait, timeoutMs, ts }
//             title/messages/questions are null when absent (messages only for render_ui, questions only for ask_user).
//             Only requests with wait === true become pending and can be resolve()d.
//   'cancel'  { requestId, sessionId, reason: 'timeout'|'disconnected'|'session closed'|'stopped' }
//             The UI for that request should be closed; resolve() for it now returns false.
//
// HTTP API (the only route):
//   POST /v1/ui  body { sessionId, tool, title?, messages?, questions?, wait, timeoutMs }
//     wait=false -> 200 { status: 'shown', requestId }
//     wait=true  -> held until resolve(): 200 { ...result, requestId }
//                   or timeout:           200 { status: 'timeout', requestId }
//   401 bad/missing token, 413 body > 2 MB, 400 invalid body, 404 anything else.

const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { EventEmitter } = require('events');

// The CLIs spawn this script as a separate process, so in a packaged build it must be a
// real file: electron-builder unpacks it (asarUnpack) next to app.asar.
const MCP_SERVER_SCRIPT = path.join(__dirname, 'mcp', 'workspace-ui-mcp.js')
  .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
// The kb MCP server (knowledge base) talks to the app through this same bridge (POST /v1/kb).
const KB_MCP_SCRIPT = path.join(__dirname, 'mcp', 'kb-mcp.js')
  .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
const TOOLS = new Set(['render_ui', 'ask_user']);

const DEFAULTS = {
  minTimeoutMs: 5 * 1000,
  maxTimeoutMs: 6 * 60 * 60 * 1000,
  defaultTimeoutMs: 10 * 60 * 1000,
  maxBodyBytes: 2 * 1024 * 1024,
};

function positive(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

class UiBridge extends EventEmitter {
  // Private so the token never shows up when the bridge object is logged or serialized.
  #token = null;

  /**
   * @param {object} [options]
   * @param {number} [options.minTimeoutMs=5000]      lower clamp for timeoutMs
   * @param {number} [options.maxTimeoutMs=21600000]  upper clamp for timeoutMs (6 h)
   * @param {number} [options.defaultTimeoutMs=600000] used when timeoutMs is missing/invalid (10 min)
   * @param {number} [options.maxBodyBytes=2097152]   request body limit (2 MB)
   */
  constructor(options = {}) {
    super();
    this.minTimeoutMs = positive(options.minTimeoutMs, DEFAULTS.minTimeoutMs);
    this.maxTimeoutMs = Math.max(this.minTimeoutMs, positive(options.maxTimeoutMs, DEFAULTS.maxTimeoutMs));
    this.defaultTimeoutMs = positive(options.defaultTimeoutMs, DEFAULTS.defaultTimeoutMs);
    this.maxBodyBytes = positive(options.maxBodyBytes, DEFAULTS.maxBodyBytes);
    this.server = null;
    this.url = null;
    this.pending = new Map(); // requestId -> { desc, res, timer }
    this.routes = new Map(); // extra POST routes: path -> async (body) => JSON (see route())
    this._starting = null;
  }

  /** Starts the server (idempotent). @returns {Promise<{ url: string, token: string }>} */
  async start() {
    if (this.url) return { url: this.url, token: this.#token };
    if (!this._starting) {
      this._starting = this._listen().finally(() => { this._starting = null; });
    }
    return this._starting;
  }

  async _listen() {
    const token = crypto.randomBytes(32).toString('hex');
    const server = http.createServer((req, res) => {
      try { this._handle(req, res); } catch (e) {
        console.error('[ui-bridge] request handling failed:', e && e.message);
        this._reply(res, 500, { error: 'internal error' });
      }
    });
    // requestTimeout only bounds *receiving* the request; held responses are not affected.
    server.requestTimeout = 30 * 1000;
    server.headersTimeout = 15 * 1000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    server.on('error', (e) => console.error('[ui-bridge] server error:', e && e.message));
    this.server = server;
    this.#token = token;
    this.url = `http://127.0.0.1:${server.address().port}`;
    return { url: this.url, token };
  }

  /**
   * Adds a JSON route (same auth and body limits as /v1/ui). The handler gets the parsed body
   * and returns the JSON answer; a thrown error becomes HTTP 500 { error }.
   */
  route(pathname, handler) {
    this.routes.set(pathname, handler);
  }

  /** How a CLI should spawn the workspace_ui (or another bridge) MCP server for one session. Requires start(). */
  mcpServerSpec(sessionId, script = MCP_SERVER_SCRIPT) {
    if (!this.url || !this.#token) throw new Error('UiBridge.start() must be called before mcpServerSpec()');
    return {
      command: process.execPath,
      args: [script],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        MW_BRIDGE_URL: this.url,
        MW_BRIDGE_TOKEN: this.#token,
        MW_SESSION_ID: String(sessionId),
      },
    };
  }

  /**
   * Answers a pending (wait=true) request.
   * @param {string} requestId
   * @param {{ status: 'submitted'|'dismissed', action?: object, answers?: object }} result
   * @returns {boolean} true if the request was still pending
   */
  resolve(requestId, result) {
    const body = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
    return this._settle(requestId, body, null);
  }

  /** Descriptors (same shape as the 'request' event) of the requests still waiting for an answer. */
  pendingFor(sessionId) {
    const out = [];
    for (const { desc } of this.pending.values()) {
      if (sessionId === undefined || desc.sessionId === sessionId) out.push({ ...desc });
    }
    return out;
  }

  /** Dismisses every pending request of a session. @returns {number} how many were dismissed */
  cancelSession(sessionId) {
    let n = 0;
    for (const [requestId, { desc }] of [...this.pending]) {
      if (desc.sessionId !== sessionId) continue;
      if (this._settle(requestId, { status: 'dismissed', reason: 'session closed' }, 'session closed')) n++;
    }
    return n;
  }

  async stop() {
    if (this._starting) await this._starting.catch(() => {});
    for (const requestId of [...this.pending.keys()]) {
      this._settle(requestId, { status: 'dismissed', reason: 'app closing' }, 'stopped');
    }
    const server = this.server;
    this.server = null;
    this.url = null;
    this.#token = null;
    if (!server) return;
    await new Promise((resolve) => {
      const force = setTimeout(() => { try { server.closeAllConnections(); } catch { /* ignore */ } }, 1000);
      force.unref();
      server.close(() => { clearTimeout(force); resolve(); });
      try { server.closeIdleConnections(); } catch { /* ignore */ }
    });
  }

  // --- internals ---

  _handle(req, res) {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch { /* leave empty */ }
    const route = this.routes.get(pathname);
    if (req.method !== 'POST' || (pathname !== '/v1/ui' && !route)) return this._reply(res, 404, { error: 'not found' });
    if (!this._authorized(req.headers.authorization)) return this._reply(res, 401, { error: 'unauthorized' });

    const declared = Number(req.headers['content-length']);
    // Unread bodies are drained by node after the response ends, so the client still sees the status.
    if (declared > this.maxBodyBytes) return this._reply(res, 413, { error: `body larger than ${this.maxBodyBytes} bytes` });

    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return; // keep draining, discard
      size += chunk.length;
      if (size > this.maxBodyBytes) {
        done = true;
        chunks.length = 0;
        this._reply(res, 413, { error: `body larger than ${this.maxBodyBytes} bytes` });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (route) this._route(route, Buffer.concat(chunks), res);
      else this._accept(Buffer.concat(chunks), res);
    });
    req.on('error', () => { done = true; });
  }

  _accept(buf, res) {
    let body;
    try { body = JSON.parse(buf.toString('utf8')); } catch { return this._reply(res, 400, { error: 'invalid JSON body' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return this._reply(res, 400, { error: 'body must be a JSON object' });
    const { sessionId, tool } = body;
    if (typeof sessionId !== 'string' || !sessionId) return this._reply(res, 400, { error: 'sessionId is required' });
    if (!TOOLS.has(tool)) return this._reply(res, 400, { error: `unknown tool: ${String(tool)}` });
    if (tool === 'render_ui' && !Array.isArray(body.messages)) return this._reply(res, 400, { error: 'messages must be an array' });
    if (tool === 'ask_user' && !Array.isArray(body.questions)) return this._reply(res, 400, { error: 'questions must be an array' });

    const requestId = crypto.randomUUID();
    const desc = {
      requestId,
      sessionId,
      tool,
      title: typeof body.title === 'string' ? body.title : null,
      messages: tool === 'render_ui' ? body.messages : null,
      questions: tool === 'ask_user' ? body.questions : null,
      wait: body.wait !== false,
      timeoutMs: this._clampTimeout(body.timeoutMs),
      ts: Date.now(),
    };

    if (!desc.wait) {
      this._reply(res, 200, { status: 'shown', requestId });
      this._emitSafe('request', { ...desc });
      return;
    }

    const entry = { desc, res, timer: null };
    entry.timer = setTimeout(() => this._settle(requestId, { status: 'timeout' }, 'timeout'), desc.timeoutMs);
    // 'close' fires on normal completion too; only a still-pending entry means the client went away.
    res.on('close', () => {
      if (this.pending.get(requestId) !== entry) return;
      this.pending.delete(requestId);
      clearTimeout(entry.timer);
      this._emitSafe('cancel', { requestId, sessionId, reason: 'disconnected' });
    });
    this.pending.set(requestId, entry); // before emitting, so a listener may resolve synchronously
    this._emitSafe('request', { ...desc });
  }

  async _route(handler, buf, res) {
    let body;
    try { body = JSON.parse(buf.toString('utf8')); } catch { return this._reply(res, 400, { error: 'invalid JSON body' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return this._reply(res, 400, { error: 'body must be a JSON object' });
    try {
      this._reply(res, 200, await handler(body));
    } catch (e) {
      this._reply(res, 500, { error: e && e.message ? e.message : String(e) });
    }
  }

  _settle(requestId, body, cancelReason) {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    this._reply(entry.res, 200, { ...body, requestId });
    if (cancelReason) this._emitSafe('cancel', { requestId, sessionId: entry.desc.sessionId, reason: cancelReason });
    return true;
  }

  _clampTimeout(value) {
    const ms = typeof value === 'number' && Number.isFinite(value) ? value : this.defaultTimeoutMs;
    return Math.round(Math.min(this.maxTimeoutMs, Math.max(this.minTimeoutMs, ms)));
  }

  _authorized(header) {
    const token = this.#token;
    if (!token || typeof header !== 'string') return false;
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
    if (!m) return false;
    // Hash both sides so timingSafeEqual gets equal lengths and the length is not leaked.
    const given = crypto.createHash('sha256').update(m[1]).digest();
    const expected = crypto.createHash('sha256').update(token).digest();
    return crypto.timingSafeEqual(given, expected);
  }

  _reply(res, status, obj) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const data = JSON.stringify(obj);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(data),
      'cache-control': 'no-store',
    });
    res.end(data);
  }

  _emitSafe(event, payload) {
    try { this.emit(event, payload); } catch (e) {
      console.error(`[ui-bridge] '${event}' listener failed:`, e && e.stack ? e.stack : e);
    }
  }
}

module.exports = { UiBridge, MCP_SERVER_SCRIPT, KB_MCP_SCRIPT };
