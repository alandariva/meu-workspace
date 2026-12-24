'use strict';
// API agents on pi: drives the real pi host process (src/main/providers/api/pi-host.mjs) through
// the ApiProvider against local fakes of the Anthropic Messages API and the OpenAI Chat
// Completions API (test/pi-fakes.js). Covers pi-config, the event translation, permissions (ask /
// acceptEdits / plan / interrupt), steering, resuming the pi session, relaunches and API errors.
// Code Mode is in api-repl.test.js; delegation in api-delegation.test.js. Run with: npm run check
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const assert = require('assert');
const { resultText, scriptTitle } = require('../src/main/providers/api');
const { buildHostConfig, providerFor, thinkingFor } = require('../src/main/providers/api/pi-config');
const { ApiAgentStore } = require('../src/main/api-agents');
const F = require('./pi-fakes');

const { kinds, waitFor, turn, anthropicToolTurn, anthropicText, openaiText, toolNames } = F;
const { test, done } = F.runner();
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mw-pi-')));
const work = F.workspace(tmp);
const makeProvider = F.providerFactory(tmp, work);

(async () => {
  const api = await F.modelServer();
  const anthropicAgent = { id: 'ag1', name: 'Claude API', kind: 'anthropic', baseUrl: api.base, apiKey: 'sk-ant-test', model: 'claude-test', systemPrompt: 'Responda sempre em português.' };
  const openaiAgent = { id: 'ag2', name: 'Compatível', kind: 'openai', baseUrl: api.base + '/oa', apiKey: 'sk-oa-test', model: 'gpt-test' };

  console.log('Configuração do pi (pi-config.js)');
  await test('o modelo declarado sempre permite raciocínio; o nível da sessão decide o envio', () => {
    const m = providerFor({ kind: 'openai', name: 'Meta', baseUrl: 'https://api.meta.ai/v1', apiKey: 'k' }, 'muse-1');
    assert.strictEqual(m.config.models[0].reasoning, true);
    assert.deepStrictEqual(m.config.models[0].thinkingLevelMap, { xhigh: 'xhigh', max: 'max' }, 'xhigh/max declarados: sem o mapa o pi os trunca para high em silêncio');
    const fb = providerFor({ kind: 'anthropic', name: 'A', apiKey: 'k' }, 'claude-x');
    assert.strictEqual(fb.fallbackModel.reasoning, true);
    assert.deepStrictEqual(fb.fallbackModel.thinkingLevelMap, { xhigh: 'xhigh', max: 'max' });
    const def = buildHostConfig({ agent: anthropicAgent, meta: { cwd: work, effort: 'default' }, modelId: 'claude-test', toolMode: 'direct', agentDir: 'A', sessionDir: 'S' });
    assert.strictEqual(def.config.thinkingLevel, 'off', "effort 'default' vira 'off' explícito (o endpoint decide)");
    const none = buildHostConfig({ agent: anthropicAgent, meta: { cwd: work, effort: 'none' }, modelId: 'claude-test', toolMode: 'direct', agentDir: 'A', sessionDir: 'S' });
    assert.strictEqual(none.config.thinkingLevel, 'off');
  });
  await test('URL oficial usa o provedor embutido; outra URL vira mw-api com a API do tipo', () => {
    const off = providerFor({ kind: 'anthropic', name: 'A', apiKey: 'k' }, 'claude-x');
    assert.strictEqual(off.id, 'anthropic');
    assert.strictEqual(off.fallbackModel.api, 'anthropic-messages');
    assert.strictEqual(providerFor({ kind: 'openai', baseUrl: 'https://api.openai.com/v1/', apiKey: 'k' }, 'gpt-x').id, 'openai');
    const or = providerFor({ kind: 'openai', name: 'OR', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'k' }, 'meta/x');
    assert.strictEqual(or.id, 'mw-api');
    assert.strictEqual(or.config.api, 'openai-completions');
    assert.strictEqual(or.config.baseUrl, 'https://openrouter.ai/api/v1');
    assert.strictEqual(or.config.apiKey, undefined, 'a chave não vai na configuração');
    const ol = providerFor({ kind: 'ollama', name: 'L' }, 'llama3');
    assert.strictEqual(ol.config.baseUrl, 'http://localhost:11434/v1');
    assert.strictEqual(ol.config.apiKey, 'ollama');
  });
  await test('a configuração omite a chave; MCP do app com ferramentas pré-aprovadas; esforço vira nível de raciocínio', () => {
    const spec = (n) => ({ command: 'node', args: [n], env: { MW_BRIDGE_TOKEN: 'segredo' } });
    const { config, env } = buildHostConfig({
      agent: anthropicAgent, meta: { cwd: work, effort: 'high', permissionMode: 'acceptEdits' }, modelId: 'claude-test', toolMode: 'hybrid',
      agentDir: 'A', sessionDir: 'S', uiServer: spec('ui'), kbServer: spec('kb'), agentsServer: { ...spec('ag'), tools: ['delegate', 'status'], hint: 'DICA' },
    });
    assert.ok(!JSON.stringify(env).includes('sk-ant-test'), 'a chave não aparece no ambiente');
    assert.strictEqual(env.PI_OFFLINE, '1');
    assert.deepStrictEqual(Object.keys(config.mcpServers), ['workspace_ui', 'kb', 'agents']);
    assert.strictEqual(config.mcpServers.agents.exposure, 'direct');
    assert.ok(config.preapproved.includes('mcp__workspace_ui__ask_user'));
    assert.ok(config.preapproved.includes('mcp__kb__kb_search'));
    assert.ok(config.preapproved.includes('mcp__agents__delegate'));
    assert.strictEqual(config.permissionMode, 'acceptEdits');
    assert.strictEqual(config.thinkingLevel, 'high');
    assert.match(config.appendSystemPrompt, /DICA/);
    assert.match(config.appendSystemPrompt, /Responda sempre em português/);
    assert.strictEqual(thinkingFor('default'), undefined);
    assert.strictEqual(thinkingFor('none'), 'off');
  });
  await test('contexto manual do agente: declarado no mw-api e modelOverrides no oficial', () => {
    const { knownWindow } = require('../src/main/providers/api/catalog');
    assert.strictEqual(knownWindow('muse-ember-1.1'), 1048576);
    assert.strictEqual(knownWindow('meta/muse-ember-1.1:free'), 1048576);
    assert.strictEqual(knownWindow('muse-glimmer-30b'), 131072);
    const mw = providerFor(openaiAgent, 'muse-ember-1.1', { contextWindow: 500000, manual: true });
    assert.strictEqual(mw.config.models[0].contextWindow, 500000);
    const off = providerFor({ kind: 'anthropic', apiKey: 'k' }, 'claude-x', { contextWindow: 500000, manual: true });
    assert.deepStrictEqual(off.config.modelOverrides, { 'claude-x': { contextWindow: 500000 } }, 'o manual vence o catálogo embutido do pi');
    assert.strictEqual(off.fallbackModel.contextWindow, 500000);
    const auto = providerFor({ kind: 'anthropic', apiKey: 'k' }, 'claude-x', { contextWindow: 500000 });
    assert.deepStrictEqual(auto.config, {}, 'sem manual, o catálogo do pi não é sobrescrito');
  });
  await test('Free Search entra como MCP direto e usa as permissões da sessão', () => {
    const { config } = buildHostConfig({
      agent: anthropicAgent, meta: { cwd: work }, modelId: 'claude-test',
      toolMode: 'direct', apiWebSearch: true,
    });
    const server = config.mcpServers.free_search;
    assert.strictEqual(server.command, 'uvx');
    assert.deepStrictEqual(server.args, ['free-search-mcp==0.18.2']);
    assert.strictEqual(server.exposure, 'direct');
    assert.strictEqual(server.env.SEARCH_MCP_TOOLS, 'search,fetch');
    assert.ok(!config.preapproved.some((name) => name.startsWith('mcp__free_search__')));
  });
  await test('máx. de saída manual: declarado no mw-api, modelOverrides no oficial, 32k sem ele', () => {
    assert.strictEqual(providerFor(openaiAgent, 'muse-ember-1.1', {}).config.models[0].maxTokens, 32000);
    const mw = providerFor(openaiAgent, 'muse-ember-1.1', { maxTokens: 131072 });
    assert.strictEqual(mw.config.models[0].maxTokens, 131072);
    const off = providerFor({ kind: 'anthropic', apiKey: 'k' }, 'claude-x', { maxTokens: 64000 });
    assert.deepStrictEqual(off.config.modelOverrides, { 'claude-x': { maxTokens: 64000 } }, 'vence o catálogo embutido do pi');
    assert.strictEqual(off.fallbackModel.maxTokens, 64000);
    const both = providerFor({ kind: 'openai', apiKey: 'k' }, 'gpt-x', { contextWindow: 400000, manual: true, maxTokens: 100000 });
    assert.deepStrictEqual(both.config.modelOverrides, { 'gpt-x': { contextWindow: 400000, maxTokens: 100000 } });
    const autoWin = providerFor({ kind: 'openai', apiKey: 'k' }, 'gpt-x', { contextWindow: 400000, maxTokens: 100000 });
    assert.deepStrictEqual(autoWin.config.modelOverrides, { 'gpt-x': { maxTokens: 100000 } }, 'janela detectada não vira override');
  });
  await test('resultText e scriptTitle', () => {
    assert.strictEqual(resultText({ content: [{ type: 'text', text: 'a' }, { type: 'image', mimeType: 'image/png' }] }), 'a\n[imagem image/png]');
    assert.strictEqual(scriptTitle({ code: '// @options: {}\nconst x = 1;' }), 'codemode: const x = 1;');
  });

  console.log('Sessão no pi (Anthropic Messages)');
  const a = makeProvider(anthropicAgent);
  await test('inicia o pi: info com a versão, ferramentas e modo de execução', async () => {
    await a.p.start();
    await waitFor(() => kinds(a.events, 'info').some((e) => Array.isArray(e.tools)), 20000, 'ferramentas');
    const tools = kinds(a.events, 'info').find((e) => Array.isArray(e.tools)).tools;
    for (const t of ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']) assert.ok(tools.includes(t), t);
    assert.ok(!tools.includes('codemode'));
    assert.ok(kinds(a.events, 'info').some((e) => /^pi \d/.test(e.version || '')), 'versão do pi');
    assert.strictEqual(kinds(a.events, 'toolmode').pop().effective, 'direct');
    assert.strictEqual(kinds(a.events, 'status').pop().state, 'ready');
  });
  await test('turno com ferramenta: pensamento, tool.start/end, texto, uso, contexto e chave no cabeçalho', async () => {
    api.script = [anthropicToolTurn('toolu_1', 'read', { path: 'hello.txt' }), anthropicText('O arquivo tem duas linhas.')];
    api.requests.length = 0;
    const end = await turn(a.p, a.events, 'quantas linhas tem hello.txt?');
    assert.ok(!end.isError, end.error);
    assert.strictEqual(end.numTurns, 2);
    assert.strictEqual(api.requests[0].headers['x-api-key'], 'sk-ant-test');
    assert.match(F.systemText(api.requests[0].body), /Meu Workspace/);
    assert.match(F.systemText(api.requests[0].body), /Responda sempre em português/);
    assert.ok(kinds(a.events, 'block.start').some((e) => e.blockType === 'thinking'));
    const toolEnd = kinds(a.events, 'tool.end').find((e) => e.toolId === 'toolu_1');
    assert.ok(toolEnd && !toolEnd.isError && /linha dois/.test(toolEnd.output), JSON.stringify(toolEnd));
    const toolStart = kinds(a.events, 'tool.start').filter((e) => e.toolId === 'toolu_1').pop();
    assert.strictEqual(toolStart.title, 'read: hello.txt');
    assert.ok(kinds(a.events, 'tool.input').some((e) => e.toolId === 'toolu_1' && e.partial === '{"path":"hello.txt"}'));
    const text = kinds(a.events, 'block.delta').map((e) => e.text).join('');
    assert.match(text, /O arquivo tem duas linhas\./);
    const reqUsage = kinds(a.events, 'usage').filter((e) => e.scope === 'request');
    assert.strictEqual(reqUsage.length, 2);
    assert.strictEqual(reqUsage[0].input, 1200);
    const turnUsage = kinds(a.events, 'usage').filter((e) => e.scope === 'turn').pop();
    assert.strictEqual(turnUsage.input, 2600);
    await waitFor(() => kinds(a.events, 'context').length, 5000, 'contexto');
    const ctx = kinds(a.events, 'context').pop();
    assert.ok(ctx.max > 0 && ctx.total > 0, JSON.stringify(ctx));
  });
  await test('a chave enviada ao runtime não chega ao bash, aos eventos nem aos arquivos de configuração', async () => {
    const r = makeProvider(anthropicAgent, { permissionMode: 'auto' });
    try {
      await r.p.start();
      api.script = [anthropicToolTurn('toolu_env', 'bash', {
        command: 'test "${MW_PI_API_KEY+x}" != x && printf "ambiente isolado"',
      }), anthropicText('Verificado.')];
      const end = await turn(r.p, r.events, 'verifique o ambiente do shell');
      assert.ok(!end.isError, end.error);
      const tool = kinds(r.events, 'tool.end').find((e) => e.toolId === 'toolu_env');
      assert.ok(tool && !tool.isError, tool?.output);
      assert.match(tool.output, /ambiente isolado/);
      assert.strictEqual(api.requests.at(-1).headers['x-api-key'], anthropicAgent.apiKey);
      for (const file of fs.readdirSync(r.p.options.sessionDir)) {
        const data = fs.readFileSync(path.join(r.p.options.sessionDir, file), 'utf8');
        assert.ok(!data.includes(anthropicAgent.apiKey), file);
      }
      assert.ok(!JSON.stringify(r.events).includes(anthropicAgent.apiKey));
    } finally { await r.p.dispose(); }
  });
  await test('apagar fora do projeto é bloqueado em qualquer modo, sem perguntar; dentro do projeto roda', async () => {
    // Nonexistent targets: if the guard ever failed, nothing real would be deleted.
    const outside = process.platform === 'win32' ? '/c/__mw_guard_inexistente__' : '/__mw_guard_inexistente__';
    fs.mkdirSync(path.join(work, 'lixo-guard'), { recursive: true });
    const r = makeProvider(anthropicAgent, { permissionMode: 'bypass' });
    try {
      await r.p.start();
      api.script = [
        anthropicToolTurn('toolu_guard', 'bash', { command: `git status && rm -rf ${outside} && echo EXECUTOU` }),
        anthropicToolTurn('toolu_guard_ok', 'bash', { command: 'rm -rf lixo-guard && echo LIMPO' }),
        anthropicText('Ok.'),
      ];
      const end = await turn(r.p, r.events, 'limpe a pasta');
      assert.ok(!end.isError, end.error);
      assert.strictEqual(kinds(r.events, 'permission').length, 0, 'nada é perguntado');
      const blocked = kinds(r.events, 'tool.end').find((e) => e.toolId === 'toolu_guard');
      assert.ok(blocked && blocked.isError, blocked?.output);
      assert.match(blocked.output, /Bloqueado pelo Meu Workspace/);
      assert.ok(!/EXECUTOU/.test(blocked.output));
      assert.match(JSON.stringify(api.lastBody().messages), /Bloqueado pelo Meu Workspace/);
      const ok = kinds(r.events, 'tool.end').find((e) => e.toolId === 'toolu_guard_ok');
      assert.ok(ok && !ok.isError && /LIMPO/.test(ok.output), ok?.output);
      assert.ok(!fs.existsSync(path.join(work, 'lixo-guard')));
    } finally { await r.p.dispose(); }
  });
  await test('modo perguntar: write pede permissão; negar devolve erro ao modelo e não grava', async () => {
    api.script = [anthropicToolTurn('toolu_w', 'write', { path: 'novo.txt', content: 'oi' }), anthropicText('Entendido.')];
    const before = kinds(a.events, 'turn.end').length;
    await a.p.send('crie novo.txt');
    await waitFor(() => kinds(a.events, 'permission').some((e) => e.toolId === 'toolu_w'), 20000, 'permissão');
    const perm = kinds(a.events, 'permission').find((e) => e.toolId === 'toolu_w');
    assert.strictEqual(perm.toolName, 'write');
    assert.strictEqual(perm.title, 'write: novo.txt');
    assert.deepStrictEqual(perm.options.map((o) => o.id), ['allow', 'always', 'deny']);
    await a.p.respondPermission(perm.requestId, { decision: 'deny' });
    await waitFor(() => kinds(a.events, 'turn.end').length > before, 20000, 'turn.end');
    const end = kinds(a.events, 'tool.end').find((e) => e.toolId === 'toolu_w');
    assert.ok(end.isError && /negou/.test(end.output), end.output);
    assert.ok(!fs.existsSync(path.join(work, 'novo.txt')));
    assert.match(JSON.stringify(api.lastBody().messages), /negou/);
  });
  await test('"sempre permitir" vale para as próximas chamadas da mesma ferramenta', async () => {
    const a = makeProvider(anthropicAgent);
    await a.p.start();
    api.script = [anthropicToolTurn('toolu_s1', 'write', { path: 'sempre.txt', content: '1' }), anthropicText('Um.')];
    const before = kinds(a.events, 'turn.end').length;
    await a.p.send('crie sempre.txt');
    await waitFor(() => kinds(a.events, 'permission').some((e) => e.toolId === 'toolu_s1'), 20000, 'permissão');
    await a.p.respondPermission(kinds(a.events, 'permission').find((e) => e.toolId === 'toolu_s1').requestId, { decision: 'always' });
    await waitFor(() => kinds(a.events, 'turn.end').length > before, 20000, 'turn.end');
    assert.strictEqual(fs.readFileSync(path.join(work, 'sempre.txt'), 'utf8'), '1');
    const permsBefore = kinds(a.events, 'permission').length;
    api.script = [anthropicToolTurn('toolu_s2', 'write', { path: 'sempre.txt', content: '2' }), anthropicText('Dois.')];
    await turn(a.p, a.events, 'troque para 2');
    assert.strictEqual(kinds(a.events, 'permission').length, permsBefore);
    assert.strictEqual(fs.readFileSync(path.join(work, 'sempre.txt'), 'utf8'), '2');
    // Fora da pasta da sessão, "sempre" não vale: pergunta de novo.
    const outside = path.join(tmp, 'fora-sempre.txt');
    api.script = [anthropicToolTurn('toolu_s3', 'write', { path: outside, content: '3' }), anthropicText('Três.')];
    const before2 = kinds(a.events, 'turn.end').length;
    await a.p.send('crie fora');
    await waitFor(() => kinds(a.events, 'permission').some((e) => e.toolId === 'toolu_s3'), 20000, 'permissão fora da pasta');
    await a.p.respondPermission(kinds(a.events, 'permission').find((e) => e.toolId === 'toolu_s3').requestId, { decision: 'deny' });
    await waitFor(() => kinds(a.events, 'turn.end').length > before2, 20000, 'turn.end');
    assert.ok(!fs.existsSync(outside));
    await a.p.dispose();
  });
  await test('aceitar edições (mudado durante a sessão): edit dentro da pasta roda sem perguntar; fora, pergunta', async () => {
    await a.p.update({ permissionMode: 'acceptEdits' });
    api.script = [anthropicToolTurn('toolu_e1', 'edit', { path: 'hello.txt', edits: [{ oldText: 'linha um', newText: 'linha 1' }] }), anthropicText('Editado.')];
    const permsBefore = kinds(a.events, 'permission').length;
    const end = await turn(a.p, a.events, 'troque um por 1');
    assert.ok(!end.isError, end.error);
    assert.strictEqual(kinds(a.events, 'permission').length, permsBefore);
    assert.match(fs.readFileSync(path.join(work, 'hello.txt'), 'utf8'), /linha 1/);
    const outside = path.join(tmp, 'fora.txt');
    api.script = [anthropicToolTurn('toolu_e2', 'write', { path: outside, content: 'x' }), anthropicText('Ok.')];
    const before = kinds(a.events, 'turn.end').length;
    await a.p.send('crie um arquivo fora');
    await waitFor(() => kinds(a.events, 'permission').some((e) => e.toolId === 'toolu_e2'), 20000, 'permissão');
    const perm = kinds(a.events, 'permission').find((e) => e.toolId === 'toolu_e2');
    assert.match(perm.reason, /fora da pasta/);
    await a.p.respondPermission(perm.requestId, { decision: 'deny' });
    await waitFor(() => kinds(a.events, 'turn.end').length > before, 20000, 'turn.end');
    assert.ok(!fs.existsSync(outside));
  });
  await test('aceitar edições exige aprovação para URLs de arquivo e links que apontam para fora', async () => {
    const outside = path.join(tmp, 'destino-externo');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(work, 'link-externo'), process.platform === 'win32' ? 'junction' : 'dir');
    const cases = [
      ['toolu_file_url', `@${pathToFileURL(path.join(outside, 'arquivo.txt')).href}`, 'arquivo.txt'],
      ['toolu_link', 'link-externo/nova-pasta/arquivo.txt', 'nova-pasta/arquivo.txt'],
    ];
    for (const [id, target, relative] of cases) {
      api.script = [anthropicToolTurn(id, 'write', { path: target, content: 'x' }), anthropicText('Entendido.')];
      const before = kinds(a.events, 'turn.end').length;
      await a.p.send('tente gravar o arquivo');
      await waitFor(() => kinds(a.events, 'permission').some((e) => e.toolId === id), 20000, 'permissão fora da pasta');
      const permission = kinds(a.events, 'permission').find((e) => e.toolId === id);
      assert.match(permission.reason, /fora da pasta/);
      await a.p.respondPermission(permission.requestId, { decision: 'deny' });
      await waitFor(() => kinds(a.events, 'turn.end').length > before, 20000, 'turn.end');
      assert.ok(!fs.existsSync(path.join(outside, relative)));
    }
  });
  await test('modo plano: write é recusado sem perguntar e o prompt ganha a seção do plano', async () => {
    await a.p.update({ permissionMode: 'plan' });
    api.script = [anthropicToolTurn('toolu_w3', 'write', { path: 'plano.txt', content: 'x' }), anthropicText('Segue o plano.')];
    const permsBefore = kinds(a.events, 'permission').length;
    api.requests.length = 0;
    await turn(a.p, a.events, 'crie plano.txt');
    assert.strictEqual(kinds(a.events, 'permission').length, permsBefore);
    const end = kinds(a.events, 'tool.end').find((e) => e.toolId === 'toolu_w3');
    assert.ok(end.isError && /Modo plano/.test(end.output), end.output);
    assert.ok(!fs.existsSync(path.join(work, 'plano.txt')));
    assert.match(JSON.stringify(api.requests[0].body), /Plan mode is on/);
    await a.p.update({ permissionMode: 'ask' });
  });
  await test('mensagem durante o turno vai pela fila de steering do pi', async () => {
    api.script = [anthropicToolTurn('toolu_w4', 'write', { path: 'steer.txt', content: 'x' }), anthropicText('Ok, mudei de ideia.')];
    api.requests.length = 0;
    const before = kinds(a.events, 'turn.end').length;
    await a.p.send('crie steer.txt');
    await waitFor(() => kinds(a.events, 'permission').some((e) => e.toolId === 'toolu_w4'), 20000, 'permissão');
    const r = await a.p.steer('na verdade, não crie nada');
    assert.deepStrictEqual(r, { mode: 'steered' });
    const perm = kinds(a.events, 'permission').find((e) => e.toolId === 'toolu_w4');
    await a.p.respondPermission(perm.requestId, { decision: 'deny' });
    await waitFor(() => kinds(a.events, 'turn.end').length > before, 20000, 'turn.end');
    assert.match(JSON.stringify(api.requests[1].body.messages), /na verdade, não crie nada/);
  });
  await test('interromper durante a permissão encerra o turno como interrompido', async () => {
    api.script = [anthropicToolTurn('toolu_w5', 'write', { path: 'int.txt', content: 'x' }), anthropicText('...')];
    const before = kinds(a.events, 'turn.end').length;
    await a.p.send('crie int.txt');
    await waitFor(() => kinds(a.events, 'permission').some((e) => e.toolId === 'toolu_w5'), 20000, 'permissão');
    await a.p.interrupt();
    await waitFor(() => kinds(a.events, 'turn.end').length > before, 20000, 'turn.end');
    assert.strictEqual(kinds(a.events, 'turn.end').pop().stopReason, 'interrupted');
    const perm = kinds(a.events, 'permission').find((e) => e.toolId === 'toolu_w5');
    assert.ok(kinds(a.events, 'permission.resolved').some((e) => e.requestId === perm.requestId && e.cancelled));
    assert.ok(!fs.existsSync(path.join(work, 'int.txt')));
    api.script = [];
  });
  await test('a conversa é retomada por outro processo do pi na mesma pasta da sessão', async () => {
    const r1 = makeProvider(anthropicAgent, {}, { sessionKey: 'retomar' });
    await r1.p.start();
    api.script = [anthropicText('Anotado: 42.')];
    await turn(r1.p, r1.events, 'lembre do número 42');
    await r1.p.dispose();
    const r2 = makeProvider(anthropicAgent, {}, { sessionKey: 'retomar' });
    await r2.p.start();
    api.script = [anthropicText('Era 42.')];
    api.requests.length = 0;
    await turn(r2.p, r2.events, 'qual era o número?');
    const msgs = api.requests[0].body.messages;
    assert.ok(msgs.length >= 3, JSON.stringify(msgs).slice(0, 400));
    assert.match(JSON.stringify(msgs), /lembre do número 42/);
    await r2.p.dispose();
  });
  await test('importa a conversa Anthropic anterior ao pi e a retoma uma única vez', async () => {
    const legacyConversationFile = path.join(tmp, 'legado-anthropic.json');
    const legacy = JSON.stringify({ version: 1, kind: 'anthropic', agentId: anthropicAgent.id, messages: [
      { role: 'user', content: [{ type: 'text', text: 'Registre a chave de teste ALFA.' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_legacy', name: 'Read', input: { file_path: 'hello.txt' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_legacy', content: 'resultado antigo', is_error: true }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ALFA registrada.' }] },
    ] });
    fs.writeFileSync(legacyConversationFile, legacy);
    const options = { sessionKey: 'legado-anthropic', legacyConversationFile };
    const first = makeProvider(anthropicAgent, {}, options);
    try {
      await first.p.start();
      api.script = [anthropicText('Era ALFA.')];
      assert.ok(!(await turn(first.p, first.events, 'Qual era a chave?')).isError);
      const blocks = api.lastBody().messages.flatMap((m) => m.content);
      assert.ok(blocks.some((b) => b.text === 'Registre a chave de teste ALFA.'));
      const call = blocks.find((b) => b.type === 'tool_use');
      const result = blocks.find((b) => b.type === 'tool_result');
      assert.strictEqual(call.name, 'Read');
      assert.strictEqual(result.tool_use_id, call.id);
      assert.strictEqual(result.is_error, true);
      assert.match(JSON.stringify(result.content), /resultado antigo/);
    } finally { await first.p.dispose(); }

    const resumed = makeProvider(anthropicAgent, {}, options);
    try {
      await resumed.p.start();
      api.script = [anthropicText('Continuação.')];
      assert.ok(!(await turn(resumed.p, resumed.events, 'Continue.')).isError);
      const blocks = api.lastBody().messages.flatMap((m) => m.content);
      assert.strictEqual(blocks.filter((b) => b.text === 'Registre a chave de teste ALFA.').length, 1);
      assert.ok(blocks.some((b) => b.text === 'Era ALFA.'));
      assert.strictEqual(fs.readFileSync(legacyConversationFile, 'utf8'), legacy);
    } finally { await resumed.p.dispose(); }
  });
  await test('uma nova tentativa bem-sucedida conclui o turno sem erro', async () => {
    const r = makeProvider(anthropicAgent);
    try {
      await r.p.start();
      api.script = [(_body, res) => {
        res.writeHead(529, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      }, anthropicText('Resposta recuperada.')];
      api.requests.length = 0;
      const end = await turn(r.p, r.events, 'teste de repetição');
      assert.strictEqual(api.requests.length, 2);
      assert.match(kinds(r.events, 'block.delta').map((e) => e.text).join(''), /Resposta recuperada/);
      assert.strictEqual(end.isError, false);
      assert.strictEqual(end.error, null);
      assert.ok(!kinds(r.events, 'notice').some((e) => e.level === 'error'));
    } finally { await r.p.dispose(); }
  });
  await test('trocar o modelo reinicia o pi com o modelo novo e retoma a conversa', async () => {
    const exitsBefore = kinds(a.events, 'exit').length;
    await a.p.update({ model: 'claude-novo' });
    api.script = [anthropicText('Com o modelo novo.')];
    api.requests.length = 0;
    await turn(a.p, a.events, 'oi de novo');
    assert.strictEqual(api.requests[0].body.model, 'claude-novo');
    assert.match(JSON.stringify(api.requests[0].body.messages), /quantas linhas tem hello\.txt/);
    assert.strictEqual(kinds(a.events, 'exit').length, exitsBefore, 'a parada proposital não vira evento exit');
  });
  await test('esforço: definir, trocar de nível e voltar ao padrão não reinicia o pi', async () => {
    const pid = a.p.proc.pid;
    await a.p.update({ effort: 'high' });
    assert.strictEqual(a.p.proc.pid, pid, 'sem reinício');
    api.script = [anthropicText('Pensando mais.')];
    api.requests.length = 0;
    await turn(a.p, a.events, 'pense bem');
    const high = api.requests[0].body.thinking;
    assert.ok(high && high.type !== 'disabled', JSON.stringify(api.requests[0].body).slice(0, 300));
    const pid2 = a.p.proc.pid;
    await a.p.update({ effort: 'low' });
    assert.strictEqual(a.p.proc.pid, pid2, 'sem reinício');
    api.script = [anthropicText('Pensando menos.')];
    api.requests.length = 0;
    await turn(a.p, a.events, 'pense pouco');
    assert.notDeepStrictEqual(api.requests[0].body.thinking, high);
    await a.p.update({ effort: 'default' });
  });
  await test('o processo do pi caiu: aviso claro e a próxima mensagem o inicia de novo', async () => {
    a.p.proc.kill();
    await waitFor(() => !a.p.proc, 10000, 'processo encerrado');
    assert.ok(kinds(a.events, 'notice').some((n) => /encerrou inesperadamente/.test(n.text)));
    api.script = [anthropicText('De volta.')];
    const end = await turn(a.p, a.events, 'ainda aí?');
    assert.ok(!end.isError, end.error);
  });

  console.log('OpenAI-compatível (Chat Completions)');
  await test('importa a conversa OpenAI anterior ao pi com chamada e retorno de ferramenta', async () => {
    const legacyConversationFile = path.join(tmp, 'legado-openai.json');
    fs.writeFileSync(legacyConversationFile, JSON.stringify({ version: 1, kind: 'openai', agentId: openaiAgent.id, messages: [
      { role: 'user', content: 'O projeto se chama BETA.' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_legacy', type: 'function', function: { name: 'Read', arguments: '{"file_path":"hello.txt"}' } }] },
      { role: 'tool', tool_call_id: 'call_legacy', content: 'resultado BETA' },
      { role: 'assistant', content: 'BETA registrado.' },
    ] }));
    const r = makeProvider(openaiAgent, {}, { legacyConversationFile });
    try {
      await r.p.start();
      api.script = [openaiText('Era BETA.')];
      const end = await turn(r.p, r.events, 'Qual o nome do projeto?');
      assert.ok(!end.isError, end.error);
      const messages = api.lastBody().messages;
      assert.match(JSON.stringify(messages), /O projeto se chama BETA\./);
      const call = messages.find((m) => m.tool_calls).tool_calls[0];
      const result = messages.find((m) => m.role === 'tool');
      assert.strictEqual(call.function.name, 'Read');
      assert.strictEqual(call.function.arguments, '{"file_path":"hello.txt"}');
      assert.strictEqual(result.tool_call_id, call.id);
      assert.strictEqual(result.content, 'resultado BETA');
    } finally { await r.p.dispose(); }
  });
  await test('URL própria: openai-completions com Bearer, texto e uso', async () => {
    const o = makeProvider(openaiAgent);
    await o.p.start();
    api.script = [openaiText('Olá do modelo compatível.')];
    api.requests.length = 0;
    const end = await turn(o.p, o.events, 'diga olá');
    assert.ok(!end.isError, end.error);
    assert.strictEqual(api.requests[0].url, '/oa/chat/completions');
    assert.strictEqual(api.requests[0].headers.authorization, 'Bearer sk-oa-test');
    assert.strictEqual(api.requests[0].body.model, 'gpt-test');
    assert.ok(toolNames(api.requests[0].body).length === 0 || api.requests[0].body.tools.every((t) => t.type === 'function'));
    assert.match(kinds(o.events, 'block.delta').map((e) => e.text).join(''), /compatível/);
    assert.strictEqual(kinds(o.events, 'usage').filter((e) => e.scope === 'request').pop().input, 1000);
    await o.p.dispose();
  });
  await test('effort definido vai para a requisição: reasoning_effort no OpenAI-compatível, sem reiniciar ao trocar de nível', async () => {
    const o = makeProvider(openaiAgent, {});
    try {
      await o.p.start();
      const state = await o.p.command({ type: 'get_state' });
      assert.strictEqual(state.thinkingLevel, 'off', "effort 'default' inicia no pi como 'off' (endpoint decide)");
      api.script = [openaiText('Sem nível.')];
      await turn(o.p, o.events, 'oi');
      assert.strictEqual(api.requests[0].body.reasoning_effort, undefined, 'padrão: nada é enviado');
      const pid = o.p.proc.pid;
      await o.p.update({ effort: 'high' });
      assert.strictEqual(o.p.proc.pid, pid, 'sem reinício ao definir o effort');
      api.script = [openaiText('Nível alto.')];
      api.requests.length = 0;
      await turn(o.p, o.events, 'pense');
      assert.strictEqual(api.requests[0].body.reasoning_effort, 'high');
      await o.p.update({ effort: 'low' });
      api.script = [openaiText('Nível baixo.')];
      api.requests.length = 0;
      await turn(o.p, o.events, 'pense pouco');
      assert.strictEqual(api.requests[0].body.reasoning_effort, 'low');
      // O nível escolhido vai como está: nada de downgrade silencioso para 'high'.
      for (const level of ['xhigh', 'max']) {
        await o.p.update({ effort: level });
        const state = await o.p.command({ type: 'get_state' });
        assert.strictEqual(state.thinkingLevel, level, `pi mantém ${level}`);
        api.script = [openaiText(`Nível ${level}.`)];
        api.requests.length = 0;
        await turn(o.p, o.events, 'pense a fundo');
        assert.strictEqual(api.requests[0].body.reasoning_effort, level);
      }
      await o.p.update({ effort: 'default' });
      api.script = [openaiText('Padrão de novo.')];
      api.requests.length = 0;
      await turn(o.p, o.events, 'oi de novo');
      assert.strictEqual(api.requests[0].body.reasoning_effort, undefined);
    } finally { await o.p.dispose(); }
  });
  await test('erro da API vira aviso claro e turn.end com erro', async () => {
    const o = makeProvider(openaiAgent);
    await o.p.start();
    api.script = [(_b, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } })); }];
    const end = await turn(o.p, o.events, 'oi');
    assert.ok(end.isError, JSON.stringify(end));
    assert.ok(kinds(o.events, 'notice').some((n) => n.level === 'error' && /chave/.test(n.text)), JSON.stringify(kinds(o.events, 'notice')));
    await o.p.dispose();
  });
  await test('custo: modelo declarado usa a tabela de preços do app; sem preço, fica desconhecido (não zero)', async () => {
    const priced = makeProvider({ ...anthropicAgent, model: 'claude-sonnet-4-5' });
    await priced.p.start();
    api.script = [anthropicText('Com preço.')];
    await turn(priced.p, priced.events, 'oi');
    const req = kinds(priced.events, 'usage').filter((e) => e.scope === 'request').pop();
    assert.ok(Math.abs(req.costUsd - (1400 * 3 + 12 * 15) / 1e6) < 1e-9, String(req.costUsd));
    assert.ok(Math.abs(kinds(priced.events, 'turn.end').pop().costUsd - req.costUsd) < 1e-12);
    await priced.p.dispose();
    const unknown = makeProvider(anthropicAgent);
    await unknown.p.start();
    api.script = [anthropicText('Sem preço.')];
    await turn(unknown.p, unknown.events, 'oi');
    assert.strictEqual(kinds(unknown.events, 'usage').filter((e) => e.scope === 'request').pop().costUsd, null);
    assert.strictEqual(kinds(unknown.events, 'turn.end').pop().costUsd, null);
    await unknown.p.dispose();
  });
  await test('agente sem chave nem URL não inicia, com mensagem clara', async () => {
    const o = makeProvider({ id: 'x', name: 'Sem chave', kind: 'anthropic', model: 'claude-test' });
    await assert.rejects(o.p.start(), /não tem chave de API/);
  });

  console.log('Outros');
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
    store.save({ id: a.id, name: 'Renomeado', kind: 'openai', apiKey: 'sk-secret-123456' });
    const moved = store.save({ id: a.id, name: 'Renomeado', kind: 'anthropic' }); // another service: the key stays behind
    assert.strictEqual(moved.hasKey, false);
    assert.strictEqual(moved.keyHint, undefined);
    assert.strictEqual(store.resolve(a.id).apiKey, '');
    store.save({ id: a.id, name: 'Renomeado', kind: 'openai', apiKey: 'sk-nova-12345678' });
    assert.strictEqual(store.resolve(a.id).apiKey, 'sk-nova-12345678');
    assert.throws(() => store.save({ name: 'x', kind: 'nada' }));
    assert.throws(() => store.save({ name: 'x', kind: 'ollama', baseUrl: 'ftp://x' }));
    assert.ok(store.remove(a.id));
  });
  await test('armazenamento: contexto manual normalizado, persistido e limpo com 0/vazio', () => {
    const file = path.join(tmp, 'agents-context.json');
    const cipher = { available: () => true, encrypt: (t) => Buffer.from(`enc:${t}`).toString('base64'), decrypt: (b) => Buffer.from(b, 'base64').toString().slice(4) };
    const store = new ApiAgentStore(file, cipher);
    const a = store.save({ name: 'Meta', kind: 'openai', apiKey: 'sk-x', model: 'muse-ember-1.1', contextWindow: 1048576 });
    assert.strictEqual(a.contextWindow, 1048576);
    assert.strictEqual(new ApiAgentStore(file, cipher).resolve(a.id).contextWindow, 1048576);
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', contextWindow: '1M' }).contextWindow, 1000000);
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', contextWindow: '128k' }).contextWindow, 128000);
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', contextWindow: '1.048.576' }).contextWindow, 1048576);
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', contextWindow: '' }).contextWindow, null, 'vazio limpa');
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai' }).contextWindow, null, 'omitido mantém limpo');
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', contextWindow: 50 }).contextWindow, 1024, 'mínimo saneado');
  });
  await test('armazenamento: máx. de saída manual normalizado, persistido e limpo com vazio', () => {
    const file = path.join(tmp, 'agents-max-output.json');
    const store = new ApiAgentStore(file, null);
    const a = store.save({ name: 'Meta', kind: 'openai', model: 'muse-ember-1.1', maxOutput: '128k' });
    assert.strictEqual(a.maxOutput, 128000);
    assert.strictEqual(new ApiAgentStore(file, null).resolve(a.id).maxOutput, 128000);
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', contextWindow: '1M' }).maxOutput, 128000, 'omitido mantém');
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', maxOutput: 524288 }).maxOutput, 524288);
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', maxOutput: 10 }).maxOutput, 256, 'mínimo saneado');
    assert.strictEqual(store.save({ id: a.id, name: 'Meta', kind: 'openai', maxOutput: '' }).maxOutput, null, 'vazio limpa');
  });

  await makeProvider.disposeAll();
  await api.close();
  done();
})();
