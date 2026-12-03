'use strict';
// End-to-end check of the agent UI bridge: UiBridge (HTTP, in-process) +
// workspace_ui MCP server (spawned child, stdio JSON-RPC).
// Run with: node test/bridge.test.js
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const { UiBridge, MCP_SERVER_SCRIPT } = require('../src/main/ui-bridge');

const watchdog = setTimeout(() => {
  console.error('  FAIL watchdog: test run exceeded 19 s');
  process.exit(1);
}, 19000);
watchdog.unref();

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) {
    console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`);
    process.exitCode = 1;
  }
}

const once = (emitter, event, ms = 5000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { emitter.off(event, on); reject(new Error(`timed out waiting for '${event}'`)); }, ms);
  function on(payload) { clearTimeout(t); resolve(payload); }
  emitter.once(event, on);
});

// Minimal newline-delimited JSON-RPC client over a child's stdio.
class McpClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.waiting = new Map();
    this.stderr = '';
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line); // throws (and fails the run) if stdout is polluted
        const w = this.waiting.get(msg.id);
        if (w) { this.waiting.delete(msg.id); clearTimeout(w.timer); w.resolve(msg); }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { this.stderr += c; });
  }
  request(method, params, ms = 6000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`no reply to ${method} in ${ms} ms`)); }, ms);
      this.waiting.set(id, { resolve, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
  callTool(name, args, ms) {
    return this.request('tools/call', { name, arguments: args }, ms);
  }
}

function spawnMcp(spec, envOverride = {}) {
  return spawn(process.execPath, spec.args, {
    env: { ...process.env, ...spec.env, ...envOverride },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

// Direct HTTP call to the bridge. Resolves { status, json } or { error }.
function post(url, { token, body, path = '/v1/ui', method = 'POST', raw } = {}) {
  return new Promise((resolve) => {
    const u = new URL(path, url);
    const data = raw !== undefined ? raw : Buffer.from(JSON.stringify(body || {}));
    const headers = { 'content-type': 'application/json', 'content-length': data.length };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', (error) => resolve({ error }));
    req.end(data);
    post.last = req;
  });
}

const textOf = (reply) => reply.result.content[0].text;

async function main() {
  const t0 = Date.now();
  const bridge = new UiBridge();
  const requests = [];
  const cancels = [];
  bridge.on('request', (e) => requests.push(e));
  bridge.on('cancel', (e) => cancels.push(e));
  let child = null;
  let client = null;

  console.log('UiBridge');
  const started = await bridge.start();
  await test('start() returns a 127.0.0.1 url and a token; idempotent', async () => {
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(typeof started.token === 'string' && started.token.length >= 32);
    const again = await bridge.start();
    assert.deepStrictEqual(again, started);
    assert.ok(!JSON.stringify(bridge).includes(started.token), 'token leaks through JSON.stringify(bridge)');
  });

  const spec = bridge.mcpServerSpec('sess-1');
  await test('mcpServerSpec() shape', () => {
    assert.strictEqual(spec.command, process.execPath);
    assert.deepStrictEqual(spec.args, [MCP_SERVER_SCRIPT]);
    assert.deepStrictEqual(spec.env, {
      ELECTRON_RUN_AS_NODE: '1', MW_BRIDGE_URL: started.url, MW_BRIDGE_TOKEN: started.token, MW_SESSION_ID: 'sess-1',
    });
    assert.throws(() => new UiBridge().mcpServerSpec('x'), /start\(\)/);
  });

  await test('wrong or missing token -> 401', async () => {
    const body = { sessionId: 's', tool: 'render_ui', messages: [{}], wait: false };
    assert.strictEqual((await post(started.url, { token: 'nope', body })).status, 401);
    assert.strictEqual((await post(started.url, { token: started.token + 'x', body })).status, 401);
    assert.strictEqual((await post(started.url, { body })).status, 401);
    assert.strictEqual(requests.length, 0);
  });

  await test('other paths / methods -> 404', async () => {
    assert.strictEqual((await post(started.url, { token: started.token, path: '/v1/other', body: {} })).status, 404);
    assert.strictEqual((await post(started.url, { token: started.token, method: 'PUT', body: {} })).status, 404);
  });

  await test('body over 2 MB -> 413', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024 + 10, 0x20);
    const r = await post(started.url, { token: started.token, raw: big });
    // The server answers 413 and closes the socket; a client still uploading may only
    // see the reset. Either way the oversized body was refused.
    const reset = r.error && /ECONNRESET|EPIPE|socket hang up/i.test(`${r.error.code} ${r.error.message}`);
    assert.ok(r.status === 413 || reset, r.error ? r.error.message : `status ${r.status}`);
    assert.strictEqual(requests.length, 0);
  });

  await test('invalid body -> 400', async () => {
    assert.strictEqual((await post(started.url, { token: started.token, raw: Buffer.from('{oops') })).status, 400);
    assert.strictEqual((await post(started.url, { token: started.token, body: { sessionId: 's', tool: 'nope' } })).status, 400);
    assert.strictEqual((await post(started.url, { token: started.token, body: { sessionId: 's', tool: 'ask_user' } })).status, 400);
  });

  await test('timeoutMs is clamped to [5 s, 6 h], default 10 min', async () => {
    const cases = [[1, 5000], [1e12, 6 * 3600 * 1000], [undefined, 600000], [42000, 42000]];
    for (const [given, expected] of cases) {
      const ev = once(bridge, 'request');
      const pending = post(started.url, { token: started.token, body: { sessionId: 'clamp', tool: 'ask_user', questions: [{ id: 'a', question: '?' }], wait: true, timeoutMs: given } });
      const e = await ev;
      assert.strictEqual(e.timeoutMs, expected, `timeoutMs ${given}`);
      assert.ok(bridge.resolve(e.requestId, { status: 'dismissed' }));
      const r = await pending;
      assert.deepStrictEqual(r.json, { status: 'dismissed', requestId: e.requestId });
    }
    assert.strictEqual(bridge.resolve('no-such-id', { status: 'submitted' }), false);
  });

  await test('HTTP client disconnect -> cancel "disconnected"', async () => {
    const ev = once(bridge, 'request');
    const pending = post(started.url, { token: started.token, body: { sessionId: 'dc', tool: 'ask_user', questions: [{ id: 'a', question: '?' }], wait: true, timeoutMs: 60000 } });
    const req = post.last;
    const e = await ev;
    assert.strictEqual(bridge.pendingFor('dc').length, 1);
    const cancelled = once(bridge, 'cancel');
    req.destroy();
    await pending;
    const c = await cancelled;
    assert.deepStrictEqual(c, { requestId: e.requestId, sessionId: 'dc', reason: 'disconnected' });
    assert.strictEqual(bridge.pendingFor('dc').length, 0);
    assert.strictEqual(bridge.resolve(e.requestId, { status: 'submitted' }), false);
  });

  await test('cancelSession() dismisses only that session', async () => {
    const evA = once(bridge, 'request');
    const a = post(started.url, { token: started.token, body: { sessionId: 'closing', tool: 'render_ui', messages: [{ x: 1 }], wait: true, timeoutMs: 60000 } });
    await evA;
    const evB = once(bridge, 'request');
    const b = post(started.url, { token: started.token, body: { sessionId: 'other', tool: 'render_ui', messages: [{ x: 1 }], wait: true, timeoutMs: 60000 } });
    const eb = await evB;
    assert.strictEqual(bridge.cancelSession('closing'), 1);
    const ra = await a;
    assert.strictEqual(ra.json.status, 'dismissed');
    assert.strictEqual(ra.json.reason, 'session closed');
    assert.strictEqual(bridge.pendingFor('other').length, 1);
    bridge.resolve(eb.requestId, { status: 'submitted', action: { name: 'ok' } });
    assert.deepStrictEqual((await b).json, { status: 'submitted', action: { name: 'ok' }, requestId: eb.requestId });
  });

  await test('timeout (minTimeoutMs override) -> { status: "timeout" } + cancel "timeout"', async () => {
    const fast = new UiBridge({ minTimeoutMs: 50 });
    const { url, token } = await fast.start();
    const cancelled = once(fast, 'cancel');
    const ev = once(fast, 'request');
    const t = Date.now();
    const r = await post(url, { token, body: { sessionId: 'to', tool: 'ask_user', questions: [{ id: 'a', question: '?' }], wait: true, timeoutMs: 200 } });
    const elapsed = Date.now() - t;
    const e = await ev;
    assert.strictEqual(e.timeoutMs, 200);
    assert.deepStrictEqual(r.json, { status: 'timeout', requestId: e.requestId });
    assert.ok(elapsed >= 180 && elapsed < 3000, `elapsed ${elapsed} ms`);
    assert.deepStrictEqual(await cancelled, { requestId: e.requestId, sessionId: 'to', reason: 'timeout' });
    assert.strictEqual(fast.pendingFor('to').length, 0);
    await fast.stop();
  });

  console.log('workspace_ui MCP server');
  child = spawnMcp(spec);
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  client = new McpClient(child);

  await test('initialize echoes a supported protocolVersion', async () => {
    const r = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.strictEqual(r.result.protocolVersion, '2025-03-26');
    assert.deepStrictEqual(r.result.capabilities, { tools: {} });
    assert.deepStrictEqual(r.result.serverInfo, { name: 'workspace_ui', version: '0.1.0' });
    assert.ok(typeof r.result.instructions === 'string' && r.result.instructions.length > 20);
    const r2 = await client.request('initialize', { protocolVersion: '1999-01-01' });
    assert.strictEqual(r2.result.protocolVersion, '2025-06-18');
    client.notify('notifications/initialized', {});
  });

  await test('ping -> {} ; unknown method -> -32601', async () => {
    assert.deepStrictEqual((await client.request('ping')).result, {});
    const r = await client.request('resources/list', {});
    assert.strictEqual(r.error.code, -32601);
  });

  await test('tools/list has render_ui and ask_user', async () => {
    const r = await client.request('tools/list', {});
    const byName = Object.fromEntries(r.result.tools.map((t) => [t.name, t]));
    assert.deepStrictEqual(Object.keys(byName).sort(), ['ask_user', 'render_ui']);
    assert.deepStrictEqual(byName.render_ui.inputSchema.required, ['messages']);
    assert.deepStrictEqual(byName.ask_user.inputSchema.required, ['questions']);
    assert.deepStrictEqual(byName.ask_user.inputSchema.properties.questions.items.required, ['id', 'question']);
    assert.ok(byName.render_ui.description && byName.ask_user.description);
  });

  await test('ask_user round trip through the bridge', async () => {
    const questions = [{ id: 'q1', question: 'Pick one', header: 'Choice', options: [{ label: 'A' }, { label: 'B', description: 'bee' }] }];
    let seen = null;
    const onReq = (e) => {
      seen = e;
      assert.strictEqual(bridge.pendingFor('sess-1').length, 1);
      setTimeout(() => bridge.resolve(e.requestId, { status: 'submitted', answers: { q1: ['A'] } }), 30);
    };
    bridge.once('request', onReq);
    const r = await client.callTool('ask_user', { title: 'Hi', questions, timeout_seconds: 30 });
    assert.ok(seen, 'no request event');
    assert.strictEqual(seen.sessionId, 'sess-1');
    assert.strictEqual(seen.tool, 'ask_user');
    assert.strictEqual(seen.title, 'Hi');
    assert.deepStrictEqual(seen.questions, questions);
    assert.strictEqual(seen.messages, null);
    assert.strictEqual(seen.wait, true);
    assert.strictEqual(seen.timeoutMs, 30000);
    assert.ok(typeof seen.ts === 'number');
    assert.strictEqual(r.result.isError, false);
    const out = JSON.parse(textOf(r));
    assert.deepStrictEqual(out, { status: 'submitted', answers: { q1: ['A'] }, requestId: seen.requestId });
    assert.strictEqual(bridge.pendingFor('sess-1').length, 0);
  });

  await test('render_ui with wait_for_action:false -> status "shown"', async () => {
    const messages = [{ beginRendering: { surfaceId: 'main', root: 'r' } }];
    const ev = once(bridge, 'request');
    const r = await client.callTool('render_ui', { messages, wait_for_action: false });
    const e = await ev;
    assert.strictEqual(r.result.isError, false);
    assert.deepStrictEqual(JSON.parse(textOf(r)), { status: 'shown', requestId: e.requestId });
    assert.strictEqual(e.wait, false);
    assert.deepStrictEqual(e.messages, messages);
    assert.strictEqual(e.timeoutMs, 600000);
    assert.strictEqual(bridge.pendingFor('sess-1').length, 0);
  });

  await test('invalid arguments -> isError, nothing reaches the bridge', async () => {
    const before = requests.length;
    for (const [name, args] of [
      ['ask_user', {}],
      ['ask_user', { questions: [] }],
      ['ask_user', { questions: [{ id: 'a' }] }],
      ['render_ui', { messages: [] }],
      ['render_ui', {}],
    ]) {
      const r = await client.callTool(name, args);
      assert.strictEqual(r.result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(textOf(r), /Invalid arguments/);
    }
    assert.strictEqual(requests.length, before);
    const unknown = await client.callTool('nope', {});
    assert.strictEqual(unknown.error.code, -32602);
  });

  await test('notifications/cancelled aborts the call -> bridge cancel "disconnected"', async () => {
    const ev = once(bridge, 'request');
    const id = client.nextId;
    const call = client.callTool('ask_user', { questions: [{ id: 'z', question: '?' }] }, 1500).catch((e) => e);
    const e = await ev;
    const cancelled = once(bridge, 'cancel');
    client.notify('notifications/cancelled', { requestId: id, reason: 'user pressed Esc' });
    assert.deepStrictEqual(await cancelled, { requestId: e.requestId, sessionId: 'sess-1', reason: 'disconnected' });
    const res = await call;
    assert.ok(res instanceof Error && /no reply/.test(res.message), 'a cancelled request must not get a reply');
  });

  await test('bridge unreachable -> isError', async () => {
    const dead = spawnMcp(spec, { MW_BRIDGE_URL: 'http://127.0.0.1:1' });
    const c = new McpClient(dead);
    try {
      await c.request('initialize', { protocolVersion: '2025-06-18' });
      const r = await c.callTool('render_ui', { messages: [{ a: 1 }] });
      assert.strictEqual(r.result.isError, true);
      assert.match(textOf(r), /Could not reach Minha Workspace/);
    } finally { dead.kill(); }
  });

  await test('stdin end -> exit code 0', async () => {
    child.stdin.end();
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('still running'), 3000).unref())]);
    assert.strictEqual(code, 0);
    assert.ok(!client.stderr.includes(started.token), 'token printed on stderr');
  });

  if (child.exitCode === null) child.kill();
  await bridge.stop();
  await test('stop() closes the server', async () => {
    const r = await post(started.url, { token: started.token, body: {} });
    assert.ok(r.error, 'server still answering after stop()');
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''} in ${Date.now() - t0} ms`);
}

main().catch((e) => { console.error('  FAIL unexpected:', e); process.exitCode = 1; });
