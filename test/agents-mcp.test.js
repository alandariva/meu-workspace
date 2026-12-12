'use strict';
// The agents MCP server (src/main/mcp/agents-mcp.js): the tools each role gets, and a real stdio
// round trip through the UI bridge's /v1/agents route (answered here by a stub, not the orchestrator).
// Run: node test/agents-mcp.test.js

const assert = require('assert');
const { spawn } = require('child_process');
const { UiBridge, AGENTS_MCP_SCRIPT } = require('../src/main/ui-bridge');
const { buildTools, instructionsFor } = require('../src/main/mcp/agents-mcp');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { process.exitCode = 1; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

/** Spawns the server and talks JSON-RPC lines with it. */
function startServer(env) {
  const proc = spawn(process.execPath, [AGENTS_MCP_SCRIPT], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let buf = '';
  let stderr = '';
  proc.stderr.on('data', (c) => { stderr += c; });
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const w = waiting.get(msg.id);
      if (w) { waiting.delete(msg.id); w(msg); }
    }
  });
  let seq = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`no answer to ${method}; stderr: ${stderr}`)), 10000);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { proc, request, close: () => new Promise((r) => { proc.once('exit', r); proc.stdin.end(); }) };
}

(async () => {
  console.log('servidor MCP agents');

  await test('a coordinator gets delegate, message, status, stop and models; a worker only message to its parent', () => {
    const coord = buildTools({ MW_AGENTS_TOOLS: 'delegate,message,status,stop,models', MW_AGENTS_AGENTS: 'claude,codex', MW_AGENTS_MAX: '4' });
    assert.deepStrictEqual(coord.map((t) => t.name), ['delegate', 'message', 'status', 'stop', 'models']);
    const del = coord[0];
    assert.match(del.inputSchema.properties.model.description, /models tool/);
    assert.deepStrictEqual(del.inputSchema.properties.agent.enum, ['claude', 'codex']);
    assert.deepStrictEqual(del.inputSchema.required, ['agent', 'prompt']);
    assert.match(del.description, /self-contained/);
    assert.match(del.description, /quota/);
    assert.match(del.description, /At most 4 active workers/);
    assert.match(del.description, /Do not poll/);
    assert.deepStrictEqual(coord[1].inputSchema.required, ['to', 'text']);
    const worker = buildTools({ MW_AGENTS_TOOLS: 'message' });
    assert.deepStrictEqual(worker.map((t) => t.name), ['message']);
    assert.deepStrictEqual(worker[0].inputSchema.properties.to.enum, ['parent']);
    assert.deepStrictEqual(buildTools({}).map((t) => t.name), ['message']); // nothing asked: the least
    assert.match(instructionsFor(coord), /never poll/);
    assert.match(instructionsFor(worker), /you are a worker/);
  });

  const bridge = new UiBridge();
  await bridge.start();
  const seen = [];
  bridge.route('/v1/agents', async (body) => {
    seen.push(body);
    if (body.tool === 'stop') return { text: 'error: unknown task "x".', isError: true };
    return { text: `ok ${body.tool}`, isError: false };
  });

  await test('a connection-only session exposes its peer tools over stdio', async () => {
    const spec = bridge.mcpServerSpec('peer-a', AGENTS_MCP_SCRIPT, { MW_AGENTS_TOOLS: 'connected_sessions,send_to_session' });
    const server = startServer(spec.env);
    try {
      const init = await server.request('initialize', { protocolVersion: '2025-06-18' });
      assert.match(init.result.instructions, /replyTo/);
      assert.doesNotMatch(init.result.instructions, /coordinator/);
      const list = await server.request('tools/list', {});
      assert.deepStrictEqual(list.result.tools.map((tool) => tool.name), ['connected_sessions', 'send_to_session']);
      const args = { to: 'peer-b', text: 'Resposta', replyTo: 'question-1' };
      const response = await server.request('tools/call', { name: 'send_to_session', arguments: args });
      assert.strictEqual(response.result.isError, false);
      assert.deepStrictEqual(seen.pop(), { sessionId: 'peer-a', tool: 'send_to_session', args });
    } finally { await server.close(); }
  });

  await test('stdio round trip: initialize, tools/list per role, tools/call forwarded to the app', async () => {
    const spec = bridge.mcpServerSpec('sessao-1', AGENTS_MCP_SCRIPT, { MW_AGENTS_TOOLS: 'delegate,message,status,stop', MW_AGENTS_AGENTS: 'codex', MW_AGENTS_MAX: '3' });
    assert.strictEqual(spec.args[0], AGENTS_MCP_SCRIPT);
    const s = startServer(spec.env);
    try {
      const init = await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      assert.strictEqual(init.result.serverInfo.name, 'agents');
      assert.strictEqual(init.result.protocolVersion, '2025-06-18');
      const list = await s.request('tools/list', {});
      assert.deepStrictEqual(list.result.tools.map((t) => t.name), ['delegate', 'message', 'status', 'stop']);
      const r = await s.request('tools/call', { name: 'delegate', arguments: { agent: 'codex', prompt: 'p' } });
      assert.deepStrictEqual(r.result, { content: [{ type: 'text', text: 'ok delegate' }], isError: false });
      assert.deepStrictEqual(seen.pop(), { sessionId: 'sessao-1', tool: 'delegate', args: { agent: 'codex', prompt: 'p' } });
      const e = await s.request('tools/call', { name: 'stop', arguments: { task: 'x' } });
      assert.strictEqual(e.result.isError, true);
      assert.match(e.result.content[0].text, /unknown task/);
    } finally { await s.close(); }
  });

  await test('a worker cannot call what it was not given, and a wrong token is refused', async () => {
    const spec = bridge.mcpServerSpec('w-1', AGENTS_MCP_SCRIPT, { MW_AGENTS_TOOLS: 'message' });
    const s = startServer(spec.env);
    try {
      const list = await s.request('tools/list', {});
      assert.deepStrictEqual(list.result.tools.map((t) => t.name), ['message']);
      const r = await s.request('tools/call', { name: 'delegate', arguments: {} });
      assert.strictEqual(r.error.code, -32602);
    } finally { await s.close(); }
    const bad = startServer({ ...spec.env, MW_BRIDGE_TOKEN: 'errado' });
    try {
      const r = await bad.request('tools/call', { name: 'message', arguments: { to: 'parent', text: 'oi' } });
      assert.strictEqual(r.result.isError, true);
      assert.match(r.result.content[0].text, /HTTP 401/);
    } finally { await bad.close(); }
  });

  await bridge.stop();
  console.log(`\n${passed} testes passaram${process.exitCode ? ', com falhas' : ''}`);
})();
