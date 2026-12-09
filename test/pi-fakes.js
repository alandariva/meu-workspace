'use strict';
// Fakes shared by the API-agent tests (api-provider, api-delegation, api-repl): a local server
// that plays the Anthropic Messages API and the OpenAI Chat Completions API (scripted SSE), and
// helpers to drive an ApiProvider (the real pi host process). Not a test by itself.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { ApiProvider } = require('../src/main/providers/api');

const kinds = (evs, k) => evs.filter((e) => e.kind === k);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 20000, what = 'condição') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout esperando ' + what);
    await tick(15);
  }
}

const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write((e.event ? 'event: ' + e.event + '\n' : '') + 'data: ' + (typeof e.data === 'string' ? e.data : JSON.stringify(e.data)) + '\n\n');
  res.end();
};

let msgSeq = 0;
const start = (input) => ({ event: 'message_start', data: { type: 'message_start', message: { id: 'msg_' + (++msgSeq), type: 'message', role: 'assistant', content: [], model: 'claude-test', stop_reason: null, usage: { input_tokens: input, cache_read_input_tokens: 0, output_tokens: 1 } } } });

/** An Anthropic reply with a thinking block and one tool call. */
function anthropicToolTurn(toolId, name, input) {
  const json = JSON.stringify(input);
  return (_b, res) => sse(res, [
    start(1200),
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Vou usar ' + name + '.' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: toolId, name, input: {} } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(0, 5) } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(5) } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } } },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}

/** An Anthropic reply with text only. */
function anthropicText(text) {
  return (_b, res) => sse(res, [
    start(1400),
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, 4) } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(4) } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } } },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}

/** An OpenAI Chat Completions reply with text only (usage in the last chunk). */
function openaiText(text) {
  return (_b, res) => sse(res, [
    { data: { id: 'c1', model: 'gpt-test', choices: [{ index: 0, delta: { role: 'assistant', content: text } }] } },
    { data: { id: 'c1', model: 'gpt-test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } },
    { data: { id: 'c1', model: 'gpt-test', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 8 } } },
    { data: '[DONE]' },
  ]);
}

/**
 * The fake model API. POSTs take the next handler of api.script (body, res) => void, in order;
 * GETs answer a model list (under /oa: OpenAI shape; else Anthropic's).
 */
async function modelServer() {
  const api = { requests: [], script: [] };
  api.server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.url.startsWith('/oa') ? { data: [{ id: 'gpt-test' }] } : { data: [{ id: 'claude-test', display_name: 'Claude Test', max_input_tokens: 200000 }], has_more: false }));
        return;
      }
      api.requests.push({ url: req.url, headers: req.headers, body });
      const h = api.script.shift();
      if (!h) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'no script' } })); return; }
      h(body, res);
    });
  });
  await new Promise((r) => api.server.listen(0, '127.0.0.1', r));
  api.base = 'http://127.0.0.1:' + api.server.address().port;
  api.close = () => new Promise((r) => api.server.close(r));
  api.lastBody = () => api.requests[api.requests.length - 1].body;
  return api;
}

const toolNames = (body) => (body.tools || []).map((t) => t.name);
const systemText = (body) => JSON.stringify(body.system || '');

/** A fresh working folder with hello.txt, and the pi folders (agent dir, sessions) of the test. */
function workspace(tmp, name = 'projeto') {
  const work = path.join(tmp, name);
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'hello.txt'), 'linha um\nlinha dois\n');
  return work;
}

/** ApiProvider factory bound to a temp folder: makeProvider(agent, metaPatch, options) -> { p, events }. */
function providerFactory(tmp, work) {
  const providers = [];
  let seq = 0;
  function makeProvider(agent, extraMeta = {}, extraOptions = {}) {
    const meta = { id: 's' + (++seq), provider: 'api', cwd: work, model: 'default', effort: 'default', permissionMode: 'ask', ...extraMeta };
    const { sessionKey, ...options } = extraOptions;
    const p = new ApiProvider(meta, {
      agent, agentDir: path.join(tmp, 'pi', 'agent'), sessionDir: path.join(tmp, 'pi', 'sessions', sessionKey || meta.id), ...options,
    });
    const events = [];
    p.on('event', (e) => events.push(e));
    providers.push(p);
    return { p, events };
  }
  makeProvider.disposeAll = async () => { for (const p of providers) await p.dispose().catch(() => {}); };
  return makeProvider;
}

/** Sends a message and waits for the turn it starts to end; returns that turn.end. */
async function turn(p, events, text, ms = 20000) {
  const before = kinds(events, 'turn.end').length;
  await p.send(text);
  await waitFor(() => kinds(events, 'turn.end').length > before, ms, 'turn.end');
  return kinds(events, 'turn.end').pop();
}

/** The test runner the API tests share. */
function runner() {
  const r = { passed: 0, failed: 0 };
  r.test = async (name, fn) => {
    try { await fn(); r.passed++; console.log('  ok  ' + name); } catch (e) { r.failed++; console.error('  FAIL ' + name + '\n       ' + (e.stack || e.message)); }
  };
  r.done = () => {
    console.log('\n' + r.passed + ' ok, ' + r.failed + ' falha(s)');
    if (r.failed) process.exitCode = 1;
    // Children of the pi host (MCP servers) may take a moment to go; do not wait for them.
    setTimeout(() => process.exit(process.exitCode || 0), 2500).unref();
  };
  return r;
}

module.exports = {
  kinds, tick, waitFor, sse, anthropicToolTurn, anthropicText, openaiText, modelServer,
  toolNames, systemText, workspace, providerFactory, turn, runner,
};
