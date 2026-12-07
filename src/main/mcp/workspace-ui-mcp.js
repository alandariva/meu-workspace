'use strict';
// workspace_ui: a dependency-free MCP server (stdio) for questions in the current workspace.
//
// Spawned by the claude / codex CLIs with the spec from UiBridge.mcpServerSpec():
//   <electron.exe|node> workspace-ui-mcp.js   (ELECTRON_RUN_AS_NODE=1)
//   env MW_BRIDGE_URL, MW_BRIDGE_TOKEN, MW_SESSION_ID
//
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout (one object per line).
// stdout carries protocol messages only; diagnostics go to stderr.
// Each tools/call is forwarded to POST ${MW_BRIDGE_URL}/v1/ui and the bridge's JSON
// answer is returned to the agent as the tool result text.

// ---------------------------------------------------------------------------
// Texts shown to the model. Edit freely; nothing else depends on the wording.
// ---------------------------------------------------------------------------
const DESCRIPTION = [
  'Ask the user in this workspace for a decision or missing information. Waits for a reply. Group related questions.',
  'Offer choices when useful. Without options, the user answers in free text.',
  'Returns submitted with answer arrays keyed by question ID, dismissed, or timeout. After dismissal or timeout, continue if possible without repeating the question.',
].join(' ');

const SERVER_INFO = {
  name: 'workspace_ui',
  title: 'Interface do Meu Workspace',
  description: 'Faz perguntas ao usuário no workspace e recebe respostas abertas ou por opções.',
  version: '0.1.0',
};
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-06-18';
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // same limit the bridge enforces
const TIMEOUT_DESCRIPTION = `How long to wait for the user, in seconds (default ${DEFAULT_TIMEOUT_SECONDS}; clamped to 5..21600).`;

const TOOLS = [
  {
    name: 'ask_user',
    title: 'Ask the user',
    description: DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional title for the whole set of questions.' },
        questions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              question: { type: 'string' },
              header: { type: 'string' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { label: { type: 'string' }, description: { type: 'string' } },
                  required: ['label'],
                },
              },
              multi_select: { type: 'boolean', description: 'Allow multiple choices.' },
              allow_free_text: { type: 'boolean', description: 'Offer a typed answer alongside the choices.' },
            },
            required: ['id', 'question'],
          },
        },
        timeout_seconds: { type: 'number', description: TIMEOUT_DESCRIPTION },
      },
      required: ['questions'],
    },
  },
];

const http = require('http');

// --- argument validation (minimal, no schema library) ---------------------

// Some models send arrays as JSON strings; accept that.
function maybeParse(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

function validateAskUser(args) {
  const questions = maybeParse(args.questions);
  if (!Array.isArray(questions) || questions.length === 0) {
    return { error: '`questions` is required: a non-empty array of { id, question, header?, options?, multi_select?, allow_free_text? }.' };
  }
  const ids = new Set();
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const at = `questions[${i}]`;
    if (!isObj(q)) return { error: `${at} must be an object.` };
    if (!nonEmptyString(q.id)) return { error: `${at}.id must be a non-empty string.` };
    if (ids.has(q.id)) return { error: `${at}.id "${q.id}" is duplicated; ids must be unique.` };
    ids.add(q.id);
    if (!nonEmptyString(q.question)) return { error: `${at}.question must be a non-empty string.` };
    if (q.header !== undefined && typeof q.header !== 'string') return { error: `${at}.header must be a string.` };
    if (q.options !== undefined) {
      if (!Array.isArray(q.options)) return { error: `${at}.options must be an array of { label, description? }.` };
      for (let j = 0; j < q.options.length; j++) {
        const o = q.options[j];
        if (!isObj(o) || !nonEmptyString(o.label)) return { error: `${at}.options[${j}] must be an object with a non-empty "label".` };
        if (o.description !== undefined && typeof o.description !== 'string') return { error: `${at}.options[${j}].description must be a string.` };
      }
    }
    for (const flag of ['multi_select', 'allow_free_text']) {
      if (q[flag] !== undefined && typeof q[flag] !== 'boolean') return { error: `${at}.${flag} must be a boolean.` };
    }
  }
  if (args.title !== undefined && typeof args.title !== 'string') return { error: '`title` must be a string.' };
  if (args.timeout_seconds != null && !(Number.isFinite(args.timeout_seconds) && args.timeout_seconds > 0)) {
    return { error: '`timeout_seconds` must be a positive number of seconds.' };
  }
  return { questions };
}

// --- bridge client ---------------------------------------------------------

function postToBridge(payload, { timeoutMs, signal }) {
  const base = process.env.MW_BRIDGE_URL;
  const token = process.env.MW_BRIDGE_TOKEN;
  if (!base || !token) {
    return Promise.reject(new Error('MW_BRIDGE_URL / MW_BRIDGE_TOKEN are not set; this server must be started by Meu Workspace.'));
  }
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(base.replace(/\/+$/, '') + '/v1/ui'); } catch { return reject(new Error('MW_BRIDGE_URL is not a valid URL.')); }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      agent: false, // dedicated connection; no keep-alive pool timeouts
      signal,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': body.length,
        authorization: `Bearer ${token}`,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    // Idle-socket timeout, always above the requested wait so the bridge decides the timeout.
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer from the workspace UI bridge after ${Math.round(timeoutMs / 1000)} s`)));
    req.on('error', reject);
    req.end(body);
  });
}

function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

async function askUser(rawArgs, signal) {
  const args = isObj(rawArgs) ? rawArgs : {};
  const v = validateAskUser(args);
  if (v.error) return toolError(`Invalid arguments for ask_user: ${v.error}`);

  const seconds = typeof args.timeout_seconds === 'number' ? args.timeout_seconds : DEFAULT_TIMEOUT_SECONDS;
  const payload = {
    sessionId: process.env.MW_SESSION_ID || '',
    tool: 'ask_user',
    title: args.title,
    questions: v.questions,
    timeoutMs: seconds * 1000,
  };

  const size = Buffer.byteLength(JSON.stringify(payload));
  if (size > MAX_PAYLOAD_BYTES) {
    return toolError(`The ask_user payload is ${Math.round(size / 1024)} KB; the limit is ${MAX_PAYLOAD_BYTES / 1024} KB. Send fewer or shorter questions.`);
  }

  // The bridge clamps the wait to 6 h; never give up on our side before it does.
  const timeoutMs = Math.min(seconds * 1000, 6 * 3600 * 1000) + 30 * 1000;
  let reply;
  try {
    reply = await postToBridge(payload, { timeoutMs: Math.max(timeoutMs, 35 * 1000), signal });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    const reason = e && e.code === 'ECONNREFUSED'
      ? 'Could not reach the current workspace (connection refused).'
      : `Could not reach the current workspace: ${e && e.message ? e.message : e}`;
    return toolError(`ask_user failed. ${reason}`);
  }
  if (reply.status !== 200 || !reply.json) {
    const detail = reply.json && reply.json.error ? reply.json.error : reply.text.slice(0, 300);
    return toolError(`ask_user failed: the workspace UI bridge answered HTTP ${reply.status}${detail ? ` (${detail})` : ''}.`);
  }
  return { content: [{ type: 'text', text: JSON.stringify(reply.json) }], isError: false };
}

// --- JSON-RPC over stdio -----------------------------------------------------

const inflight = new Map(); // JSON-RPC id (as key string) -> AbortController

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

async function handleRequest(msg) {
  const { id, method } = msg;
  const params = isObj(msg.params) ? msg.params : {};
  switch (method) {
    case 'initialize': {
      const requested = params.protocolVersion;
      return {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call': {
      const name = params.name;
      if (name !== 'ask_user') {
        throw Object.assign(new Error(`Unknown tool: ${String(name)}`), { rpcCode: -32602 });
      }
      const key = JSON.stringify(id);
      const controller = new AbortController();
      inflight.set(key, controller);
      try {
        return await askUser(params.arguments, controller.signal);
      } finally {
        if (inflight.get(key) === controller) inflight.delete(key);
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${String(method)}`), { rpcCode: -32601 });
  }
}

function handleNotification(msg) {
  if (msg.method === 'notifications/cancelled') {
    const params = isObj(msg.params) ? msg.params : {};
    const controller = inflight.get(JSON.stringify(params.requestId));
    if (controller) controller.abort(); // the bridge sees the disconnect and closes the UI
  }
  // notifications/initialized and anything else: nothing to do
}

// Returns the response object for a request, or null for notifications / suppressed replies.
async function processMessage(msg) {
  if (!isObj(msg) || msg.jsonrpc !== '2.0') return rpcError(isObj(msg) ? msg.id : null, -32600, 'Invalid Request');
  if (typeof msg.method !== 'string') return null; // a response to something we never sent; ignore
  const isNotification = !('id' in msg);
  if (isNotification) { handleNotification(msg); return null; }
  try {
    const result = await handleRequest(msg);
    return { jsonrpc: '2.0', id: msg.id, result };
  } catch (e) {
    const controller = inflight.get(JSON.stringify(msg.id));
    if (e && (e.name === 'AbortError' || (controller && controller.signal.aborted))) return null; // cancelled: no reply
    if (e && e.rpcCode) return rpcError(msg.id, e.rpcCode, e.message);
    process.stderr.write(`[workspace_ui] ${msg.method} failed: ${e && e.stack ? e.stack : e}\n`);
    return rpcError(msg.id, -32603, `Internal error: ${e && e.message ? e.message : e}`);
  }
}

async function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch {
    send(rpcError(null, -32700, 'Parse error'));
    return;
  }
  if (Array.isArray(msg)) { // JSON-RPC batch (allowed by 2025-03-26)
    if (msg.length === 0) { send(rpcError(null, -32600, 'Invalid Request')); return; }
    const replies = (await Promise.all(msg.map(processMessage))).filter(Boolean);
    if (replies.length) send(replies);
    return;
  }
  const reply = await processMessage(msg);
  if (reply) send(reply);
}

function main() {
  // Keep stdout clean for the protocol even if something calls console.log.
  console.log = console.info = console.debug = (...a) => console.error(...a);

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) handleLine(line).catch((e) => process.stderr.write(`[workspace_ui] ${e && e.stack ? e.stack : e}\n`));
    }
  });
  process.stdin.on('end', () => {
    for (const c of inflight.values()) c.abort();
    process.stdout.write('', () => process.exit(0));
  });
  process.stdout.on('error', () => process.exit(0)); // client went away
  if (!process.env.MW_BRIDGE_URL || !process.env.MW_BRIDGE_TOKEN) {
    process.stderr.write('[workspace_ui] warning: MW_BRIDGE_URL / MW_BRIDGE_TOKEN not set; tool calls will fail.\n');
  }
}

if (require.main === module) main();

module.exports = { TOOLS, SERVER_INFO, SUPPORTED_PROTOCOLS, validateAskUser };
