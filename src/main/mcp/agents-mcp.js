'use strict';
// agents: a dependency-free MCP server (stdio) that lets an agent delegate work to other agents
// (sessions of any CLI, or of a configured API agent) and talk to them. It holds no logic: each tools/call is forwarded to
// POST ${MW_BRIDGE_URL}/v1/agents and the app (src/main/orchestrator.js) answers with text.
//
// Spawned by the claude / codex CLIs like kb and workspace_ui:
//   <electron.exe|node> agents-mcp.js   (ELECTRON_RUN_AS_NODE=1)
//   env MW_BRIDGE_URL, MW_BRIDGE_TOKEN, MW_SESSION_ID, and from the app, fixed at spawn:
//     MW_AGENTS_TOOLS   which tools this session gets: "delegate,message,status,stop,models" (a
//                       coordinator) or "message" (a worker, which only talks to its coordinator)
//     MW_AGENTS_AGENTS  the CLIs installed, e.g. "claude,codex"
//     MW_AGENTS_MAX     how many workers may be active at a time
// Descriptions are short on purpose: every token goes into the model's prompt.

const http = require('http');

const SERVER_INFO = {
  name: 'agents',
  title: 'Agentes (Meu Workspace)',
  description: 'Delega tarefas a outros agentes e troca mensagens com sessões conectadas pelo usuário.',
  version: '1.0.0',
};
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-06-18';
const ALL_TOOLS = ['delegate', 'message', 'status', 'stop', 'models'];
const CONNECTION_TOOLS = ['connected_sessions', 'send_to_session'];

/** The tools of one session, from the spawn environment. */
function buildTools(env = process.env) {
  const asked = String(env.MW_AGENTS_TOOLS || 'message').split(',').map((s) => s.trim()).filter((t) => ALL_TOOLS.includes(t) || CONNECTION_TOOLS.includes(t));
  const coordinator = asked.includes('delegate');
  const agents = env.MW_AGENTS_DYNAMIC === '1' ? [] : String(env.MW_AGENTS_AGENTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const max = Math.max(1, Number(env.MW_AGENTS_MAX) || 3);
  const task = { type: 'string', description: 'Task id returned by delegate (8 characters).' };
  const defs = {
    delegate: {
      name: 'delegate',
      title: 'Delegate a task',
      description: [
        'Start a task in a separate agent session (a worker) and return at once with its task id.',
        'The worker cannot see this conversation: write a self-contained prompt.',
        "Each worker runs on the user's own credentials (subscription quota for CLIs, API key billing for API agents): delegate only when it pays off (parallel work, a provider the user asked for, a second opinion).",
        `At most ${max} active workers at a time.`,
        'Do not poll: the report arrives later as a message starting with "[agent <task>"; end your turn or keep working meanwhile.',
        'Use workspace "worktree" only when two agents will edit the same files in parallel.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', ...(agents.length ? { enum: agents } : {}), description: 'Delegation target id. Call models to see the targets currently enabled in this session.' },
          prompt: { type: 'string', description: 'The whole task, self-contained.' },
          title: { type: 'string', description: 'Short title shown to the user.' },
          model: { type: 'string', description: "Model id (the models tool lists them). Omit for the agent's default." },
          effort: { type: 'string', description: 'Reasoning effort, from the models tool (e.g. low, medium, high). Omit for the default.' },
          workspace: { type: 'string', enum: ['shared', 'worktree'], description: 'shared (default): your folder; worktree: a git checkout of its own, on a new branch.' },
        },
        required: ['agent', 'prompt'],
      },
    },
    message: coordinator ? {
      name: 'message',
      title: 'Message a worker',
      description: 'Send a message to one of your workers. Asynchronous: its answer arrives later as a message. A finished, failed, stopped or usage-limited worker resumes with its whole context and starts a new turn (counts toward the active limit).',
      inputSchema: {
        type: 'object',
        properties: { to: task, text: { type: 'string' } },
        required: ['to', 'text'],
      },
    } : {
      name: 'message',
      title: 'Message the coordinator',
      description: 'Send a message to the agent that started you (to = "parent"), e.g. a question you cannot proceed without; then end your turn. Its answer arrives as a message. Your final message of each turn already reaches it as your report.',
      inputSchema: {
        type: 'object',
        properties: { to: { type: 'string', enum: ['parent'] }, text: { type: 'string' } },
        required: ['text'],
      },
    },
    status: {
      name: 'status',
      title: 'Workers status',
      description: 'Without task: one line per worker you started (id, agent, effort, state, context used/window when reported, title, age), old ones included. With task: the same details plus its last report (cut at 6000 characters; full=true for the whole text).',
      inputSchema: {
        type: 'object',
        properties: { task, full: { type: 'boolean' } },
      },
      annotations: { readOnlyHint: true },
    },
    models: {
      name: 'models',
      title: 'Models of an agent',
      description: 'Without agent, list the targets enabled for delegation, including personas and saved profiles. With a target id, show its model and effort settings.',
      inputSchema: { type: 'object', properties: { agent: { type: 'string', ...(agents.length ? { enum: agents } : {}) } } },
      annotations: { readOnlyHint: true },
    },
    stop: {
      name: 'stop',
      title: 'Stop a worker',
      description: "Interrupt a worker's current turn, or cancel the automatic resume of a worker stopped by a usage limit. It can be resumed later with message.",
      inputSchema: { type: 'object', properties: { task }, required: ['task'] },
    },
    connected_sessions: {
      name: 'connected_sessions',
      title: 'List connected sessions',
      description: 'List the existing sessions directly connected to this conversation by the user. Use their sessionId with send_to_session.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
    send_to_session: {
      name: 'send_to_session',
      title: 'Message a connected session',
      description: 'Send a question, reply or information to a connected session. Delivery and any reply are asynchronous. Do not poll or send acknowledgments to replies.',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Session id from connected_sessions or from the received question.' },
          text: { type: 'string', minLength: 1, maxLength: 16000, description: 'Only the context needed for this exchange.' },
          replyTo: { type: 'string', description: 'For a reply, the question id included in the received message.' },
          expectReply: { type: 'boolean', description: 'Defaults to true for a question. Use false to share information without asking for a reply.' },
        },
        required: ['to', 'text'],
      },
    },
  };
  return asked.map((t) => defs[t]);
}

const TOOLS = buildTools();

function instructionsFor(tools) {
  const instructions = [];
  if (tools.some((t) => t.name === 'delegate')) {
    instructions.push('agents: start other agents (workers) on self-contained tasks and talk to them. Reports arrive on their own as messages starting with "[agent"; never poll.');
  } else if (tools.some((t) => t.name === 'message')) {
    instructions.push('agents: you are a worker started by another agent (the coordinator). Your final message of each turn is your report to it; use message only to ask it something.');
  }
  if (tools.some((t) => t.name === 'connected_sessions')) {
    instructions.push('Use connected_sessions to discover the sessions the user connected. Use send_to_session with replyTo to answer a specific received question.');
  }
  return instructions.join(' ');
}

// --- bridge client ---------------------------------------------------------

function postToBridge(payload, signal) {
  const base = process.env.MW_BRIDGE_URL;
  const token = process.env.MW_BRIDGE_TOKEN;
  if (!base || !token) return Promise.reject(new Error('MW_BRIDGE_URL / MW_BRIDGE_TOKEN are not set; this server must be started by Meu Workspace.'));
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(base.replace(/\/+$/, '') + '/v1/agents'); } catch { return reject(new Error('MW_BRIDGE_URL is not a valid URL.')); }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', agent: false, signal,
      headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, authorization: `Bearer ${token}` },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    // Creating a worktree for a big repository takes a while; the CLIs wait 120 s for a tool.
    req.setTimeout(110 * 1000, () => req.destroy(new Error('timed out talking to the app')));
    req.on('error', reject);
    req.end(body);
  });
}

async function callTool(name, args, signal) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  let reply;
  try {
    reply = await postToBridge({ sessionId: process.env.MW_SESSION_ID || '', tool: name, args: a }, signal);
  } catch (e) {
    if (signal && signal.aborted) throw e;
    const why = e && e.code === 'ECONNREFUSED' ? 'the app seems to be closed' : (e && e.message) || String(e);
    return { content: [{ type: 'text', text: `error: could not reach Meu Workspace (${why})` }], isError: true };
  }
  if (reply.status !== 200 || !reply.json || typeof reply.json.text !== 'string') {
    const detail = reply.json && reply.json.error ? reply.json.error : reply.text.slice(0, 300);
    return { content: [{ type: 'text', text: `error: the app answered HTTP ${reply.status} (${detail})` }], isError: true };
  }
  return { content: [{ type: 'text', text: reply.json.text }], isError: !!reply.json.isError };
}

// --- JSON-RPC over stdio (same shape as kb-mcp.js) -------------------------

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const inflight = new Map();

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }; }

async function handleRequest(msg) {
  const { id, method } = msg;
  const params = isObj(msg.params) ? msg.params : {};
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: instructionsFor(TOOLS),
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call': {
      const name = params.name;
      if (!TOOLS.some((t) => t.name === name)) throw Object.assign(new Error(`Unknown tool: ${String(name)}`), { rpcCode: -32602 });
      const key = JSON.stringify(id);
      const controller = new AbortController();
      inflight.set(key, controller);
      try { return await callTool(name, params.arguments, controller.signal); } finally { if (inflight.get(key) === controller) inflight.delete(key); }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${String(method)}`), { rpcCode: -32601 });
  }
}

async function processMessage(msg) {
  if (!isObj(msg) || msg.jsonrpc !== '2.0') return rpcError(isObj(msg) ? msg.id : null, -32600, 'Invalid Request');
  if (typeof msg.method !== 'string') return null;
  if (!('id' in msg)) {
    if (msg.method === 'notifications/cancelled') {
      const c = inflight.get(JSON.stringify(isObj(msg.params) ? msg.params.requestId : undefined));
      if (c) c.abort();
    }
    return null;
  }
  try {
    return { jsonrpc: '2.0', id: msg.id, result: await handleRequest(msg) };
  } catch (e) {
    const c = inflight.get(JSON.stringify(msg.id));
    if (e && (e.name === 'AbortError' || (c && c.signal.aborted))) return null;
    if (e && e.rpcCode) return rpcError(msg.id, e.rpcCode, e.message);
    process.stderr.write(`[agents] ${msg.method} failed: ${e && e.stack ? e.stack : e}\n`);
    return rpcError(msg.id, -32603, `Internal error: ${e && e.message ? e.message : e}`);
  }
}

async function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { send(rpcError(null, -32700, 'Parse error')); return; }
  if (Array.isArray(msg)) {
    if (!msg.length) { send(rpcError(null, -32600, 'Invalid Request')); return; }
    const replies = (await Promise.all(msg.map(processMessage))).filter(Boolean);
    if (replies.length) send(replies);
    return;
  }
  const reply = await processMessage(msg);
  if (reply) send(reply);
}

function main() {
  console.log = console.info = console.debug = (...a) => console.error(...a);
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) handleLine(line).catch((e) => process.stderr.write(`[agents] ${e && e.stack ? e.stack : e}\n`));
    }
  });
  process.stdin.on('end', () => {
    for (const c of inflight.values()) c.abort();
    process.stdout.write('', () => process.exit(0));
  });
  process.stdout.on('error', () => process.exit(0));
}

if (require.main === module) main();

module.exports = { TOOLS, ALL_TOOLS, CONNECTION_TOOLS, buildTools, instructionsFor, SERVER_INFO };
