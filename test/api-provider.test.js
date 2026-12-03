'use strict';
// API agents: runs the agent loop against a local fake of the Anthropic Messages API and of
// the OpenAI Chat Completions API (streaming SSE), plus the local tools and the agent store.
// Run with: npm run check
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { ApiProvider, elide } = require('../src/main/providers/api');
const { runTool, decide, globToRegex } = require('../src/main/providers/api/tools');
const { costFor } = require('../src/main/providers/api/catalog');
const { ApiAgentStore } = require('../src/main/api-agents');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-api-'));
fs.writeFileSync(path.join(tmp, 'hello.txt'), 'linha um\nlinha dois\n');
fs.mkdirSync(path.join(tmp, 'src'));
fs.writeFileSync(path.join(tmp, 'src', 'a.js'), 'const x = 1;\nfunction foo() { return x; }\n');

// ---- fake server -----------------------------------------------------------------------
const requests = [];
let script = [];   // queue of handlers: (body, res) => void
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`${e.event ? `event: ${e.event}\n` : ''}data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`);
  res.end();
};
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ url: req.url, headers: req.headers, body });
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'claude-test', display_name: 'Claude Test', max_input_tokens: 200000, max_tokens: 64000 }], has_more: false }));
      return;
    }
    if (req.method === 'GET' && req.url === '/oa/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-test' }] }));
      return;
    }
    const h = script.shift();
    if (!h) { res.writeHead(500); res.end('no script'); return; }
    h(body, res);
  });
});

function anthropicToolTurn(toolId, name, input) {
  const json = JSON.stringify(input);
  return (_b, res) => sse(res, [
    { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-test', usage: { input_tokens: 1200, cache_read_input_tokens: 300, cache_creation_input_tokens: 0, output_tokens: 1 } } } },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Vou ler o arquivo.' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig123' } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: toolId, name, input: {} } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(0, 5) } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(5) } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } } },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}
function anthropicText(text) {
  return (_b, res) => sse(res, [
    { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-test', usage: { input_tokens: 1400, cache_read_input_tokens: 1200, output_tokens: 1 } } } },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, 4) } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(4) } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } } },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}
function openaiToolTurn(id, name, input) {
  const args = JSON.stringify(input);
  return (_b, res) => sse(res, [
    { data: { model: 'gpt-test', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'pensando…' } }] } },
    { data: { model: 'gpt-test', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args.slice(0, 6) } }] } }] } },
    { data: { model: 'gpt-test', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(6) } }] } }] } },
    { data: { model: 'gpt-test', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] } },
    { data: { model: 'gpt-test', choices: [], usage: { prompt_tokens: 900, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 10 } } } },
    { data: '[DONE]' },
  ]);
}
function openaiText(text) {
  return (_b, res) => sse(res, [
    { data: { model: 'gpt-test', choices: [{ index: 0, delta: { content: text } }] } },
    { data: { model: 'gpt-test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } },
    { data: { model: 'gpt-test', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 8 } } },
    { data: '[DONE]' },
  ]);
}

function makeProvider(agent, extraMeta = {}) {
  const meta = { id: `s-${Math.random().toString(36).slice(2)}`, provider: 'api', cwd: tmp, model: 'default', effort: 'default', permissionMode: 'ask', ...extraMeta };
  const p = new ApiProvider(meta, { agent, conversationFile: path.join(tmp, `${meta.id}.json`) });
  const events = [];
  p.on('event', (e) => events.push(e));
  return { p, events };
}
const kinds = (evs, k) => evs.filter((e) => e.kind === k);
const waitFor = async (fn, ms = 5000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout esperando condição');
    await new Promise((r) => setTimeout(r, 10));
  }
};

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  console.log('Ferramentas locais');
  await test('Read numera as linhas', async () => {
    const r = await runTool('Read', { file_path: 'hello.txt' }, { cwd: tmp });
    assert.ok(!r.isError, r.output);
    assert.match(r.output, /1\tlinha um/);
  });
  await test('Edit troca trecho único e recusa ambíguo', async () => {
    fs.writeFileSync(path.join(tmp, 'e.txt'), 'a b a\n');
    const amb = await runTool('Edit', { file_path: 'e.txt', old_string: 'a', new_string: 'z' }, { cwd: tmp });
    assert.ok(amb.isError && /2 vezes/.test(amb.output));
    const ok = await runTool('Edit', { file_path: 'e.txt', old_string: 'a', new_string: 'z', replace_all: true }, { cwd: tmp });
    assert.ok(!ok.isError, ok.output);
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'e.txt'), 'utf8'), 'z b z\n');
  });
  await test('Glob e Grep', async () => {
    assert.ok(globToRegex('src/**/*.js').test('src/a.js'));
    assert.ok(globToRegex('*.txt').test('deep/x/hello.txt'));
    const g = await runTool('Glob', { pattern: '**/*.js' }, { cwd: tmp });
    assert.match(g.output, /a\.js/);
    const gr = await runTool('Grep', { pattern: 'function \\w+', glob: '*.js' }, { cwd: tmp });
    assert.match(gr.output, /a\.js:2: function foo/);
  });
  await test('Bash roda e devolve o código de saída', async () => {
    const r = await runTool('Bash', { command: 'echo probe-ok' }, { cwd: tmp });
    assert.match(r.output, /probe-ok/);
    assert.strictEqual(r.exitCode, 0);
  });
  await test('permissões por modo', () => {
    assert.strictEqual(decide('Read', {}, { permissionMode: 'ask', cwd: tmp }).decision, 'allow');
    assert.strictEqual(decide('Bash', {}, { permissionMode: 'ask', cwd: tmp }).decision, 'ask');
    assert.strictEqual(decide('Edit', { file_path: 'x' }, { permissionMode: 'acceptEdits', cwd: tmp }).decision, 'allow');
    assert.strictEqual(decide('Edit', { file_path: path.join(os.tmpdir(), 'fora.txt') }, { permissionMode: 'acceptEdits', cwd: tmp }).decision, 'ask');
    assert.strictEqual(decide('Write', { file_path: 'x' }, { permissionMode: 'plan', cwd: tmp }).decision, 'deny');
    assert.strictEqual(decide('Bash', {}, { permissionMode: 'bypass', cwd: tmp }).decision, 'allow');
    assert.strictEqual(decide('Bash', {}, { permissionMode: 'ask', cwd: tmp, allowed: new Set(['Bash']) }).decision, 'allow');
  });

  console.log('Anthropic (Messages API, SSE)');
  {
    const agent = { id: 'ag1', name: 'Claude API', kind: 'anthropic', baseUrl: base, apiKey: 'sk-ant-test', model: 'claude-test' };
    const { p, events } = makeProvider(agent, { effort: 'high' });
    await p.start();
    script = [anthropicToolTurn('toolu_1', 'Read', { file_path: 'hello.txt' }), anthropicText('Pronto: duas linhas.')];
    requests.length = 0;
    await p.send('Leia hello.txt');
    await waitFor(() => kinds(events, 'turn.end').length);
    const posts = requests.filter((r) => r.body);
    await test('cabeçalhos e corpo da requisição', () => {
      assert.strictEqual(posts[0].url, '/v1/messages');
      assert.strictEqual(posts[0].headers['x-api-key'], 'sk-ant-test');
      assert.ok(posts[0].headers['anthropic-version']);
      assert.strictEqual(posts[0].body.stream, true);
      assert.deepStrictEqual(posts[0].body.thinking, { type: 'adaptive', display: 'summarized' });
      assert.deepStrictEqual(posts[0].body.output_config, { effort: 'high' });
      assert.ok(posts[0].body.tools.some((t) => t.name === 'Bash' && t.input_schema));
    });
    await test('pensamento, ferramenta e texto viram eventos', () => {
      assert.ok(kinds(events, 'block.start').some((e) => e.blockType === 'thinking'));
      const start = kinds(events, 'tool.start').find((e) => e.toolId === 'toolu_1' && e.input?.file_path);
      assert.ok(start, 'tool.start com entrada');
      const end = kinds(events, 'tool.end').find((e) => e.toolId === 'toolu_1');
      assert.ok(end && !end.isError && /linha um/.test(end.output));
      const text = kinds(events, 'block.delta').map((e) => e.text).join('');
      assert.match(text, /Pronto: duas linhas\./);
    });
    await test('o pensamento volta com a assinatura e o resultado da ferramenta', () => {
      const msgs = posts[1].body.messages;
      const asst = msgs[1];
      assert.strictEqual(asst.role, 'assistant');
      assert.deepStrictEqual(asst.content[0], { type: 'thinking', thinking: 'Vou ler o arquivo.', signature: 'sig123' });
      assert.strictEqual(msgs[2].content[0].type, 'tool_result');
      assert.strictEqual(msgs[2].content[0].tool_use_id, 'toolu_1');
    });
    await test('uso, contexto e custo', () => {
      const req = kinds(events, 'usage').filter((e) => e.scope === 'request');
      assert.strictEqual(req.length, 2);
      assert.strictEqual(req[0].contextWindow, 200000);
      const turn = kinds(events, 'usage').find((e) => e.scope === 'turn');
      assert.strictEqual(turn.input, 2600);
      assert.strictEqual(turn.cacheRead, 1500);
      assert.ok(kinds(events, 'context').length >= 1);
      const end = kinds(events, 'turn.end')[0];
      assert.strictEqual(end.numTurns, 2);
      assert.ok(!end.isError, end.error);
    });
    await test('a conversa é salva e retomada', async () => {
      const file = path.join(tmp, `${p.meta.id}.json`);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(saved.messages.length, 4);
      const again = new ApiProvider({ ...p.meta }, { agent, conversationFile: file });
      await again.start();
      assert.strictEqual(again.messages.length, 4);
    });
    await test('400 por opção não aceita: repete sem ela', async () => {
      script = [
        (_b, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'thinking: adaptive is not supported on this model' } })); },
        anthropicText('ok sem thinking'),
      ];
      requests.length = 0;
      events.length = 0;
      await p.send('de novo');
      await waitFor(() => kinds(events, 'turn.end').length);
      const posts2 = requests.filter((r) => r.body);
      assert.strictEqual(posts2.length, 2);
      assert.ok(!posts2[1].body.thinking);
      assert.ok(!kinds(events, 'turn.end')[0].isError);
    });
    await test('chave inválida vira aviso claro', async () => {
      script = [(_b, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'invalid x-api-key' } })); }];
      events.length = 0;
      await p.send('oi');
      await waitFor(() => kinds(events, 'turn.end').length);
      assert.ok(kinds(events, 'turn.end')[0].isError);
      assert.ok(kinds(events, 'notice').some((e) => /recusou a chave/.test(e.text)));
    });
  }

  console.log('OpenAI-compatível (Chat Completions, SSE)');
  {
    const agent = { id: 'ag2', name: 'GPT', kind: 'openai', baseUrl: `${base}/oa`, apiKey: 'sk-test', model: 'gpt-test' };
    const { p, events } = makeProvider(agent);
    await p.start();
    script = [openaiToolTurn('call_1', 'Bash', { command: 'echo via-openai' }), openaiText('Feito.')];
    requests.length = 0;
    await p.send('rode echo');
    await waitFor(() => kinds(events, 'permission').length);
    await test('Bash no modo "perguntar" pede permissão', () => {
      const perm = kinds(events, 'permission')[0];
      assert.strictEqual(perm.toolName, 'Bash');
      assert.strictEqual(perm.permKind, 'command');
      assert.ok(perm.options.some((o) => o.id === 'always'));
    });
    await p.respondPermission(kinds(events, 'permission')[0].requestId, { decision: 'allow' });
    await waitFor(() => kinds(events, 'turn.end').length);
    const posts = requests.filter((r) => r.body);
    await test('cabeçalho Bearer, ferramentas e stream_options', () => {
      assert.strictEqual(posts[0].url, '/oa/chat/completions');
      assert.strictEqual(posts[0].headers.authorization, 'Bearer sk-test');
      assert.strictEqual(posts[0].body.messages[0].role, 'system');
      assert.ok(posts[0].body.tools.some((t) => t.function.name === 'Read'));
      assert.deepStrictEqual(posts[0].body.stream_options, { include_usage: true });
    });
    await test('comando executado e resultado devolvido como mensagem "tool"', () => {
      const end = kinds(events, 'tool.end').find((e) => e.toolId === 'call_1');
      assert.ok(end && /via-openai/.test(end.output), end && end.output);
      const msgs = posts[1].body.messages;
      const asst = msgs.find((m) => m.role === 'assistant');
      assert.strictEqual(asst.tool_calls[0].function.name, 'Bash');
      const tool = msgs.find((m) => m.role === 'tool');
      assert.strictEqual(tool.tool_call_id, 'call_1');
    });
    await test('raciocínio (reasoning_content) aparece como pensamento', () => {
      assert.ok(kinds(events, 'block.start').some((e) => e.blockType === 'thinking'));
    });
    await test('uso normalizado (entrada sem o cache)', () => {
      const req = kinds(events, 'usage').filter((e) => e.scope === 'request')[0];
      assert.strictEqual(req.input, 800);
      assert.strictEqual(req.cacheRead, 100);
      assert.strictEqual(req.reasoning, 10);
    });
    await test('negar a permissão devolve erro ao modelo', async () => {
      script = [openaiToolTurn('call_2', 'Bash', { command: 'rm -rf /' }), openaiText('Ok, não vou rodar.')];
      requests.length = 0;
      events.length = 0;
      await p.send('apague tudo');
      await waitFor(() => kinds(events, 'permission').length);
      await p.respondPermission(kinds(events, 'permission')[0].requestId, { decision: 'deny' });
      await waitFor(() => kinds(events, 'turn.end').length);
      const tool = requests.filter((r) => r.body)[1].body.messages.filter((m) => m.role === 'tool').pop();
      assert.match(tool.content, /negou/);
    });
    await test('interromper durante a permissão encerra o turno', async () => {
      script = [openaiToolTurn('call_3', 'Bash', { command: 'echo x' })];
      events.length = 0;
      await p.send('rode');
      await waitFor(() => kinds(events, 'permission').length);
      await p.interrupt();
      await waitFor(() => kinds(events, 'turn.end').length);
      assert.strictEqual(kinds(events, 'turn.end')[0].stopReason, 'interrupted');
      assert.ok(!p.busy);
    });
  }

  console.log('Outros');
  await test('raw log sem base64', () => {
    const e = elide([{ content: [{ type: 'image', source: { data: 'A'.repeat(2000) } }, { type: 'image_url', image_url: { url: `data:image/png;base64,${'B'.repeat(2000)}` } }] }]);
    assert.match(e[0].content[0].source.data, /base64: 2\.000/);
    assert.ok(e[0].content[1].image_url.url.length < 100);
  });
  await test('custo estimado', () => {
    assert.ok(Math.abs(costFor('anthropic', 'claude-opus-5-5', { input: 1e6, output: 1e6 }) - 24) < 1e-9);
    assert.strictEqual(costFor('ollama', 'llama3', { input: 1e6 }), 0);
    assert.strictEqual(costFor('openai', 'modelo-desconhecido', { input: 1 }), null);
  });
  await test('armazenamento de agentes: chave cifrada e nunca exposta', () => {
    const file = path.join(tmp, 'agents.json');
    const cipher = { available: () => true, encrypt: (t) => Buffer.from(`enc:${t}`).toString('base64'), decrypt: (b) => Buffer.from(b, 'base64').toString().slice(4) };
    const store = new ApiAgentStore(file, cipher);
    const a = store.save({ name: 'Meu GPT', kind: 'openai', apiKey: 'sk-secret-123456', model: 'gpt-4o' });
    assert.strictEqual(a.hasKey, true);
    assert.strictEqual(a.keyHint, '3456');
    assert.ok(!JSON.stringify(store.list()).includes('sk-secret'));
    assert.ok(!fs.readFileSync(file, 'utf8').includes('sk-secret'));
    assert.strictEqual(new ApiAgentStore(file, cipher).resolve(a.id).apiKey, 'sk-secret-123456');
    store.save({ id: a.id, name: 'Renomeado', kind: 'openai' }); // no apiKey: keeps it
    assert.strictEqual(store.resolve(a.id).apiKey, 'sk-secret-123456');
    store.save({ id: a.id, name: 'Renomeado', kind: 'openai', apiKey: '' }); // '' clears it
    assert.strictEqual(store.resolve(a.id).apiKey, '');
    assert.throws(() => store.save({ name: 'x', kind: 'nada' }));
    assert.throws(() => store.save({ name: 'x', kind: 'ollama', baseUrl: 'ftp://x' }));
    assert.ok(store.remove(a.id));
  });

  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} ok, ${failed} falha(s)`);
  if (failed) process.exitCode = 1;
})();
