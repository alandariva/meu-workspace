'use strict';
// workspace_ui: a dependency-free MCP server (stdio) that lets the agent show
// interactive UI to the user of Minha Workspace and get the answer back.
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
const DESCRIPTIONS = {
  instructions: [
    'workspace_ui lets you show interactive UI to the user of Minha Workspace (the IDE you are running in) and receive their response as the tool result.',
    'Use ask_user for clarifying questions, choosing between alternatives and confirmations. Use render_ui when a richer interface helps: forms with several fields, previews, comparisons, tables or small dashboards, described as A2UI messages.',
    'Results are JSON text with a "status" field: "submitted" (the user answered; see "answers" or "action"), "dismissed" (the user closed the UI without answering), "timeout" (no answer in time) or "shown" (display-only render_ui).',
    'On "dismissed" or "timeout" do not immediately ask the same thing again: continue with a sensible default or ask in plain text.',
    'Ask everything you need in one call rather than many sequential calls.',
  ].join('\n'),

  render_ui: [
    'Render an interactive UI surface for the user inside the Minha Workspace IDE, described with A2UI v1.0 (Agent-to-User Interface, a2ui.org), and by default wait for the user to act on it. For plain questions or choosing among options, prefer ask_user.',
    '',
    '`messages` is an ordered array of A2UI v1.0 agent-to-renderer messages. Each has "version":"1.0" and one of: createSurface {surfaceId, catalogId?, dataModel?, components?}, updateComponents {surfaceId, components}, updateDataModel {surfaceId, path (JSON Pointer), value}, deleteSurface {surfaceId}.',
    'Components are a FLAT list: {"id", "component":"<Type>", ...props}. Exactly one has id "root"; list root first and parents before children. Ids are identifiers (letters, digits, underscore). Children: "child":"id" or "children":["a","b"] (or a template {"componentId","path"} over an array).',
    'Basic catalog: Text{text (Markdown, use # for headings), variant caption|body}, Image{url}, Icon{name}, Row/Column{children, justify, align}, List{children, direction}, Card{child}, Tabs{tabs:[{title,child}]}, Modal{trigger,content}, Divider, Button{child (a Text id), action, variant default|primary|borderless}, TextField{label, value, placeholder, variant shortText|longText|number|obscured}, CheckBox{label, value}, ChoicePicker{label, options:[{label,value}], value (string array), variant mutuallyExclusive|multipleSelection}, Slider{min,max,value}, DateTimeInput{label, value, enableDate, enableTime}.',
    'Values are literals or bindings {"@path":"/form/name"}; inputs write their value into the data model at that path. "@checks":[{"condition":{"@call":"required","args":{"value":{"@path":"/form/name"}}},"message":"..."}] disables a Button until satisfied.',
    'A Button sends data back with "action":{"event":{"name":"submit","context":{"name":{"@path":"/form/name"}}}}.',
    '',
    'Example (one surface, one field, one button):',
    '[{"version":"1.0","createSurface":{"surfaceId":"f1","dataModel":{"form":{"name":""}},"components":[{"id":"root","component":"Column","children":["t","name","ok"]},{"id":"t","component":"Text","text":"## Novo projeto"},{"id":"name","component":"TextField","label":"Nome","value":{"@path":"/form/name"}},{"id":"ok","component":"Button","child":"ok_label","variant":"primary","action":{"event":{"name":"create","context":{"name":{"@path":"/form/name"}}}}},{"id":"ok_label","component":"Text","text":"Criar"}]}}]',
    '',
    'Result (JSON text): {"status":"submitted","action":{"name","surfaceId","sourceComponentId","context"},"dataModel":{...}} when the user presses a button; {"status":"dismissed"} if they close it; {"status":"timeout"}; {"status":"error","errors":[...]} if the surface is invalid — fix it and call again. With wait_for_action=false it returns {"status":"shown"} immediately (display-only).',
    'Write user-facing text in the user\'s language.',
  ].join('\n'),

  ask_user: [
    'Ask the user one or more structured questions in the Minha Workspace IDE and wait for the answers.',
    'Each question needs a unique `id` and the `question` text; `header` is an optional very short label (a few words). Give `options` (each with a `label` and an optional `description`) when there is a known set of choices; set multi_select=true to allow choosing several; set allow_free_text=true to also let the user type their own answer. A question without options is answered with free text.',
    'Returns {"status":"submitted","answers":{"<id>":["<chosen label or typed text>", ...]}} (one array of strings per question), or {"status":"dismissed"} if the user closed the dialog, or {"status":"timeout"}.',
    'Ask all related questions in a single call.',
  ].join('\n'),
};

const SERVER_INFO = { name: 'workspace_ui', version: '0.1.0' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-06-18';
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // same limit the bridge enforces
const TIMEOUT_DESCRIPTION = `How long to wait for the user, in seconds (default ${DEFAULT_TIMEOUT_SECONDS}; clamped to 5..21600).`;

const TOOLS = [
  {
    name: 'render_ui',
    title: 'Show interactive UI',
    description: DESCRIPTIONS.render_ui,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title shown above the surface.' },
        messages: { type: 'array', items: { type: 'object' }, description: 'A2UI server-to-client messages, in order' },
        wait_for_action: { type: 'boolean', default: true, description: 'Wait for the user to act (default true). false = display only, returns immediately.' },
        timeout_seconds: { type: 'number', description: TIMEOUT_DESCRIPTION },
      },
      required: ['messages'],
    },
  },
  {
    name: 'ask_user',
    title: 'Ask the user',
    description: DESCRIPTIONS.ask_user,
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
              multi_select: { type: 'boolean' },
              allow_free_text: { type: 'boolean' },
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

function validateCommon(args) {
  if (args.title !== undefined && typeof args.title !== 'string') return '`title` must be a string.';
  if (args.timeout_seconds !== undefined && args.timeout_seconds !== null
    && !(typeof args.timeout_seconds === 'number' && Number.isFinite(args.timeout_seconds) && args.timeout_seconds > 0)) {
    return '`timeout_seconds` must be a positive number of seconds.';
  }
  return null;
}

function validateRenderUi(args) {
  const messages = maybeParse(args.messages);
  if (!Array.isArray(messages) || messages.length === 0) {
    return { error: '`messages` is required: a non-empty array of A2UI server-to-client message objects, in order.' };
  }
  const bad = messages.findIndex((m) => !isObj(m));
  if (bad >= 0) return { error: `messages[${bad}] must be a JSON object (an A2UI message).` };
  if (args.wait_for_action !== undefined && typeof args.wait_for_action !== 'boolean') {
    return { error: '`wait_for_action` must be a boolean.' };
  }
  const common = validateCommon(args);
  if (common) return { error: common };
  return { messages };
}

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
  const common = validateCommon(args);
  if (common) return { error: common };
  return { questions };
}

// --- bridge client ---------------------------------------------------------

function postToBridge(payload, { timeoutMs, signal }) {
  const base = process.env.MW_BRIDGE_URL;
  const token = process.env.MW_BRIDGE_TOKEN;
  if (!base || !token) {
    return Promise.reject(new Error('MW_BRIDGE_URL / MW_BRIDGE_TOKEN are not set; this server must be started by Minha Workspace.'));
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

async function callTool(name, rawArgs, signal) {
  const args = isObj(rawArgs) ? rawArgs : {};
  const v = name === 'render_ui' ? validateRenderUi(args) : validateAskUser(args);
  if (v.error) return toolError(`Invalid arguments for ${name}: ${v.error}`);

  const seconds = typeof args.timeout_seconds === 'number' ? args.timeout_seconds : DEFAULT_TIMEOUT_SECONDS;
  const payload = {
    sessionId: process.env.MW_SESSION_ID || '',
    tool: name,
    title: typeof args.title === 'string' ? args.title : undefined,
    wait: name === 'render_ui' ? args.wait_for_action !== false : true,
    timeoutMs: seconds * 1000,
  };
  if (name === 'render_ui') payload.messages = v.messages;
  else payload.questions = v.questions;

  const size = Buffer.byteLength(JSON.stringify(payload));
  if (size > MAX_PAYLOAD_BYTES) {
    return toolError(`The ${name} payload is ${Math.round(size / 1024)} KB; the limit is ${MAX_PAYLOAD_BYTES / 1024} KB. Send a smaller UI.`);
  }

  // The bridge clamps the wait to 6 h; never give up on our side before it does.
  const timeoutMs = payload.wait ? Math.min(seconds * 1000, 6 * 3600 * 1000) + 30 * 1000 : 30 * 1000;
  let reply;
  try {
    reply = await postToBridge(payload, { timeoutMs: Math.max(timeoutMs, 35 * 1000), signal });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    const reason = e && e.code === 'ECONNREFUSED'
      ? 'Could not reach Minha Workspace (connection refused). The app may have been closed.'
      : `Could not reach Minha Workspace: ${e && e.message ? e.message : e}`;
    return toolError(`${name} failed. ${reason}`);
  }
  if (reply.status !== 200 || !reply.json) {
    const detail = reply.json && reply.json.error ? reply.json.error : reply.text.slice(0, 300);
    return toolError(`${name} failed: the workspace UI bridge answered HTTP ${reply.status}${detail ? ` (${detail})` : ''}.`);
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
        instructions: DESCRIPTIONS.instructions,
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call': {
      const name = params.name;
      if (!TOOLS.some((t) => t.name === name)) {
        throw Object.assign(new Error(`Unknown tool: ${String(name)}`), { rpcCode: -32602 });
      }
      const key = JSON.stringify(id);
      const controller = new AbortController();
      inflight.set(key, controller);
      try {
        return await callTool(name, params.arguments, controller.signal);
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

module.exports = { DESCRIPTIONS, TOOLS, SERVER_INFO, SUPPORTED_PROTOCOLS, validateRenderUi, validateAskUser };
