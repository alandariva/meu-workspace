'use strict';
// API sessions as workers: a coordinator (CLI or API) delegates with agent="api" or
// agent="api:<agentId>" and gets a normal worker session of provider 'api' whose report comes
// back through the usual delegation flow. Covers target resolution, model picking for API
// workers, the `models` tool over API agents, and a full delegate->report round trip driven
// through a SessionManager whose API provider is a fake (the loop itself is covered by
// api-provider/api-delegation tests). Run with: npm run check

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionManager } = require('../src/main/session-manager');
const { Orchestrator, pickModel } = require('../src/main/orchestrator');
const { FakeProvider, tick } = require('./fake-provider');
const { ModelCatalog } = require('../src/main/model-catalog');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mw-api-worker-')));

const API_AGENTS = [
  { id: 'ag-openrouter', name: 'OpenRouter', kind: 'openai', model: 'meta/muse-ember-1.1:free', hasKey: true },
  { id: 'ag-claude', name: 'Claude API', kind: 'anthropic', model: 'claude-sonnet-5-5', hasKey: true },
];

function setup({ apiAgents = API_AGENTS, orchestration = {}, models = undefined } = {}) {
  FakeProvider.reset();
  const dir = fs.mkdtempSync(path.join(tmp, 'u-'));
  const events = [];
  const settings = { orchestration: { ...orchestration } };
  let orch = null;
  const sm = new SessionManager({
    userData: dir, emit: (batch) => events.push(...batch), getCommandPath: () => null,
    apiAgents: {
      get: (id) => API_AGENTS.find((a) => a.id === id) || null,
      resolve: (id) => API_AGENTS.find((a) => a.id === id) || null,
    },
    providerClasses: { claude: FakeProvider, codex: FakeProvider, gemini: FakeProvider, api: FakeProvider },
    agentsServerSpec: (id) => (orch ? orch.agentsServerSpec(id) : null),
  });
  const bridge = {
    routes: new Map(),
    route(p, h) { this.routes.set(p, h); },
    async start() {},
    mcpServerSpec: (id, script, env) => ({ command: 'node', args: [script], env: { ...env, MW_SESSION_ID: id } }),
  };
  orch = new Orchestrator({
    sessions: sm, uiBridge: bridge, getSettings: () => settings,
    availableAgents: async () => ['claude', 'codex'],
    apiAgents: async () => apiAgents,
    models,
    options: { batchMs: 50, idleStopMs: 60000 },
  });
  const call = (sessionId, tool, args = {}) => orch.onTool({ sessionId, tool, args });
  return { sm, orch, call, events, settings };
}

const workerOf = (sm, taskId) => [...sm.metas.values()].find((m) => m.delegation && m.delegation.taskId === taskId);

(async () => {
  console.log('sessões API como trabalhadoras');

  await test('pickModel para API: modelo desconhecido é aceito como dado; effort passa como dado', () => {
    assert.deepStrictEqual(pickModel('api', null, 'qualquer/modelo', 'high'), { model: 'qualquer/modelo', effort: 'high' });
    assert.deepStrictEqual(pickModel('api', null, '', 'high'), { model: '', effort: 'high' });
    assert.deepStrictEqual(pickModel('api', null, 'default', ''), { model: '', effort: '' });
    assert.deepStrictEqual(pickModel('api', null, 'default', 'default'), { model: '', effort: '' });
    const list = [{ id: 'GPT-4O', label: 'GPT-4o', efforts: [] }, { id: 'claude-sonnet-5-5', efforts: [] }];
    assert.deepStrictEqual(pickModel('api', list, 'gpt-4o', ''), { model: 'GPT-4O', effort: '' });
    // Parecido não é igual: o id pedido vai como foi dado, nunca trocado por outro modelo.
    assert.deepStrictEqual(pickModel('api', list, 'claude-sonnet-5-4', ''), { model: 'claude-sonnet-5-4', effort: '' });
    const mini = [{ id: 'gpt-5.5-mini', efforts: [] }];
    assert.deepStrictEqual(pickModel('api', mini, 'gpt-5.5', ''), { model: 'gpt-5.5', effort: '' });
    // CLI continua recusando o que não existe.
    assert.ok(pickModel('codex', [{ id: 'gpt-x', efforts: [] }], 'gpt-y', '').error);
  });

  await test('resolveTarget: api = o agente da própria sessão; api:<id ou nome> = aquele agente', async () => {
    const env = setup();
    const coordApi = env.sm.create({ provider: 'api', cwd: tmp, title: 'Coord API', agentId: 'ag-claude' });
    assert.deepStrictEqual(
      (({ provider, agentId }) => ({ provider, agentId }))(await env.orch.resolveTarget('api', coordApi)),
      { provider: 'api', agentId: 'ag-claude' });
    const coordCli = env.sm.create({ provider: 'codex', cwd: tmp, title: 'Coord CLI' });
    assert.strictEqual((await env.orch.resolveTarget('api', coordCli)).agentId, 'ag-openrouter');
    assert.strictEqual((await env.orch.resolveTarget('api:ag-claude', coordCli)).agentId, 'ag-claude');
    assert.strictEqual((await env.orch.resolveTarget('api:claude api', coordCli)).agentId, 'ag-claude');
    assert.strictEqual((await env.orch.resolveTarget('codex', coordCli)).provider, 'codex');
    assert.match((await env.orch.resolveTarget('api:nao-existe', coordCli)).error, /Available: claude, codex, api, api:ag-openrouter, api:ag-claude/);
    assert.match((await env.orch.resolveTarget('banana', coordCli)).error, /is not available\. Available:/);
    await env.sm.disposeAll();
  });

  await test('sem agente de API configurado, "api" é recusado com o que há disponível', async () => {
    const env = setup({ apiAgents: [] });
    const coord = env.sm.create({ provider: 'claude', cwd: tmp, title: 'Coord' });
    const r = await env.call(coord.id, 'delegate', { agent: 'api', prompt: 'x' });
    assert.strictEqual(r.isError, true);
    assert.match(r.text, /Available: claude, codex\./);
    const m = await env.call(coord.id, 'models', { agent: 'api' });
    assert.strictEqual(m.isError, true);
    await env.sm.disposeAll();
  });

  await test('delegate para API: cria sessão worker provider=api com agentId/modelo e o relatório volta', async () => {
    const env = setup();
    const coord = env.sm.create({ provider: 'claude', cwd: tmp, title: 'Coord CLI', permissionMode: 'acceptEdits' });
    const r = await env.call(coord.id, 'delegate', { agent: 'api:ag-openrouter', prompt: 'Conte os arquivos .txt', model: 'meta/muse-ember-1.1:free' });
    assert.strictEqual(r.isError, false, r.text);
    const started = JSON.parse(r.text);
    assert.strictEqual(started.agent, 'api');
    assert.strictEqual(started.agentId, 'ag-openrouter');
    await tick(30);
    const worker = workerOf(env.sm, started.task);
    assert.ok(worker, 'worker session created');
    assert.strictEqual(worker.provider, 'api');
    assert.strictEqual(worker.agentId, 'ag-openrouter');
    assert.strictEqual(worker.agentName, 'OpenRouter');
    assert.strictEqual(worker.model, 'meta/muse-ember-1.1:free');
    assert.strictEqual(worker.permissionMode, 'acceptEdits');
    assert.strictEqual(worker.delegation.parentId, coord.id);
    // O trabalhador roda (o fake aceita a entrega) e termina; o relatório chega ao coordenador.
    const fake = FakeProvider.of(worker.id);
    assert.ok(fake && fake.calls.some((c) => c[0] === 'send'));
    fake.endTurn('Há 3 arquivos .txt.');
    await tick(400); // batchMs curto do setup (50 ms) + folga
    const coordSends = (FakeProvider.of(coord.id)?.calls || []).filter((c) => c[0] === 'send').map((c) => c[1]);
    assert.ok(coordSends.some((t) => /^\[agent /.test(t) && t.includes('api') && /Há 3 arquivos/.test(t)), JSON.stringify(coordSends));
    assert.strictEqual(worker.delegation.status, 'completed');
    assert.ok(worker.delegation.deliveredAt > 0);
    await env.sm.disposeAll();
  });

  await test('delegate agent="api" a partir de uma sessão API usa o agente dela; modelo omitido = padrão do agente', async () => {
    const env = setup();
    const coord = env.sm.create({ provider: 'api', cwd: tmp, title: 'Coord API', agentId: 'ag-claude' });
    const r = await env.call(coord.id, 'delegate', { agent: 'api', prompt: 'resuma o README' });
    assert.strictEqual(r.isError, false, r.text);
    const started = JSON.parse(r.text);
    await tick(30);
    const worker = workerOf(env.sm, started.task);
    assert.ok(worker);
    assert.strictEqual(worker.agentId, 'ag-claude');
    assert.strictEqual(worker.model, 'default');
    // Trabalhador API só fala com o coordenador (message pelo servidor agents), como os demais.
    const spec = await env.orch.agentsServerSpec(worker.id);
    assert.deepStrictEqual(spec.tools, ['message']);
    const msg = await env.call(worker.id, 'message', { to: 'parent', text: 'Qual pasta?' });
    assert.match(msg.text, /Sent to the coordinator/);
    await env.sm.disposeAll();
  });

  await test('models: lista os agentes de API com seus padrões; agent="api:<id>" detalha um agente', async () => {
    const env = setup();
    const coord = env.sm.create({ provider: 'codex', cwd: tmp, title: 'Coord' });
    const all = await env.call(coord.id, 'models', {});
    assert.strictEqual(all.isError, false, all.text);
    assert.match(all.text, /api: API agents \(OpenRouter, Claude API\)/);
    assert.match(all.text, /api:ag-openrouter/);
    assert.match(all.text, /meta\/muse-ember-1\.1:free/);
    const one = await env.call(coord.id, 'models', { agent: 'api:ag-claude' });
    assert.strictEqual(one.isError, false, one.text);
    assert.match(one.text, /api:ag-claude/);
    assert.match(one.text, /claude-sonnet-5-5/);
    const plain = await env.call(coord.id, 'models', { agent: 'api' });
    assert.strictEqual(plain.isError, false, plain.text);
    assert.match(plain.text, /api:ag-openrouter/); // CLI coordinator: first configured agent
    await env.sm.disposeAll();
  });

  await test('a oferta ao coordenador anuncia os alvos de API (enum/hint), e o MCP idem', async () => {
    const env = setup();
    const coord = env.sm.create({ provider: 'api', cwd: tmp, title: 'Coord', agentId: 'ag-openrouter' });
    const offer = await env.orch.agentsOffer(coord.id);
    assert.deepStrictEqual(offer.agents, ['claude', 'codex', 'api', 'api:ag-openrouter', 'api:ag-claude']);
    assert.match(offer.hint, /API agents/);
    // O modelo vê o nome de cada agente junto do id que deve usar.
    assert.match(offer.hint, /OpenRouter \(api:ag-openrouter\), Claude API \(api:ag-claude\)/);
    const cliCoord = env.sm.create({ provider: 'codex', cwd: tmp, title: 'Coord CLI' });
    const spec = await env.orch.agentsServerSpec(cliCoord.id);
    assert.strictEqual(spec.env.MW_AGENTS_AGENTS, 'claude,codex,api,api:ag-openrouter,api:ag-claude');
    await env.sm.disposeAll();
  });

  await test('agente sem chave não é alvo (exceto tipos que não pedem chave, como Ollama)', async () => {
    const env = setup({ apiAgents: [
      ...API_AGENTS,
      { id: 'ag-semchave', name: 'Sem chave', kind: 'openai', model: 'gpt-x', hasKey: false },
      { id: 'ag-ollama', name: 'Local', kind: 'ollama', model: 'llama', hasKey: false },
    ] });
    const coord = env.sm.create({ provider: 'codex', cwd: tmp, title: 'Coord' });
    const offer = await env.orch.agentsOffer(coord.id);
    assert.ok(!offer.agents.includes('api:ag-semchave'), offer.agents.join(','));
    assert.ok(offer.agents.includes('api:ag-ollama'), offer.agents.join(','));
    const r = await env.call(coord.id, 'delegate', { agent: 'api:ag-semchave', prompt: 'x' });
    assert.strictEqual(r.isError, true);
    assert.match(r.text, /is not available/);
    await env.sm.disposeAll();
  });

  await test('modelos de API ficam por agente: a lista de um não troca o modelo pedido a outro', async () => {
    // O catálogo real, sem arquivo (o get de 'api:<id>' não sonda nenhum CLI).
    const models = new ModelCatalog({ getCommandPath: () => null });
    const lists = models.lists;
    const env = setup({ models });
    const sess = env.sm.create({ provider: 'api', cwd: tmp, title: 'Sessão Claude API', agentId: 'ag-claude' });
    // O que a sessão de ag-claude relata ao listar os modelos do endpoint dela.
    env.orch.onEvent(sess.id, { kind: 'info', ts: Date.now(), models: [{ id: 'default', label: 'Padrão' }, { id: 'Claude-Opus-5-5', label: 'Claude Opus' }] });
    assert.ok(!lists.api, 'nada vai para o balde genérico "api"');
    assert.deepStrictEqual(lists['api:ag-claude'].models.map((m) => m.id), ['Claude-Opus-5-5']);
    const coord = env.sm.create({ provider: 'codex', cwd: tmp, title: 'Coord' });
    const own = JSON.parse((await env.call(coord.id, 'delegate', { agent: 'api:ag-claude', prompt: 'a', model: 'claude-opus-5-5' })).text);
    const other = JSON.parse((await env.call(coord.id, 'delegate', { agent: 'api:ag-openrouter', prompt: 'b', model: 'claude-opus-5-5' })).text);
    await tick(30);
    assert.strictEqual(workerOf(env.sm, own.task).model, 'Claude-Opus-5-5'); // grafia do próprio agente
    assert.strictEqual(workerOf(env.sm, other.task).model, 'claude-opus-5-5'); // outro agente: como foi pedido
    const m = await env.call(coord.id, 'models', { agent: 'api:ag-claude' });
    assert.match(m.text, /Claude-Opus-5-5/);
    await env.sm.disposeAll();
  });

  console.log(`\n${passed} ok, ${failed} falha(s)`);
  if (failed) process.exitCode = 1;
})();
