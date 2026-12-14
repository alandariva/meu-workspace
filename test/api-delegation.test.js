'use strict';
// Delegation for API sessions on pi: like the CLIs, an API session gets the app's agents MCP
// server (src/main/mcp/agents-mcp.js), which pi connects through its MCP extension
// (@earendil-works/pi-mcp). Covers the Orchestrator/SessionManager side (the server spec and
// the pi folders handed to the API provider), the pi side against a fake bridge (pre-approved
// tools, plan mode, calls from a codemode script), and a full round trip: a pi coordinator
// delegates to a (fake) Codex worker through the real UiBridge and Orchestrator and gets its report.
// Run with: npm run check
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { ApiProvider } = require('../src/main/providers/api');
const { SessionManager } = require('../src/main/session-manager');
const { Orchestrator } = require('../src/main/orchestrator');
const { UiBridge, AGENTS_MCP_SCRIPT } = require('../src/main/ui-bridge');
const { FakeProvider, tick } = require('./fake-provider');
const F = require('./pi-fakes');

const { kinds, waitFor, turn, anthropicToolTurn, anthropicText, toolNames } = F;
const { test, done } = F.runner();
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mw-pi-del-')));
const work = F.workspace(tmp);
const makeProvider = F.providerFactory(tmp, work);
const ALL_TOOLS = ['delegate', 'message', 'status', 'stop', 'models'];

/** SessionManager + Orchestrator with fake providers and a fake bridge (no processes). */
function fakeSetup() {
  FakeProvider.reset();
  const dir = fs.mkdtempSync(path.join(tmp, 'u-'));
  const settings = { orchestration: {} };
  let orch = null;
  const agent = { id: 'ag1', name: 'Agente API', kind: 'anthropic', hasKey: true, model: 'claude-test' };
  const sm = new SessionManager({
    userData: dir, emit: () => {}, getCommandPath: () => null, getSettings: () => settings,
    apiAgents: { get: () => agent, resolve: () => agent },
    providerClasses: { claude: FakeProvider, codex: FakeProvider, api: FakeProvider },
    agentsServerSpec: (id) => (orch ? orch.agentsServerSpec(id) : null),
  });
  const bridge = {
    routes: new Map(),
    route(p, h) { this.routes.set(p, h); },
    async start() {},
    mcpServerSpec: (id, script, env) => ({ command: 'node', args: [script], env: { ...env, MW_SESSION_ID: id } }),
  };
  orch = new Orchestrator({ sessions: sm, uiBridge: bridge, getSettings: () => settings, availableAgents: async () => ['claude', 'codex'], apiAgents: async () => [agent] });
  return { dir, sm, orch, settings };
}

/** A fake app bridge for the agents MCP server: records calls, answers like the Orchestrator. */
async function fakeBridge() {
  const b = { calls: [] };
  b.server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      b.calls.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      const text = body.tool === 'status' ? JSON.stringify({ workers: [] }) : JSON.stringify({ task: 'ab12cd34', agent: 'codex', status: 'started' });
      res.end(JSON.stringify({ text }));
    });
  });
  await new Promise((r) => b.server.listen(0, '127.0.0.1', r));
  b.spec = (sessionId = 'coord-1', tools = ALL_TOOLS) => ({
    command: process.execPath, args: [AGENTS_MCP_SCRIPT],
    env: {
      MW_BRIDGE_URL: 'http://127.0.0.1:' + b.server.address().port, MW_BRIDGE_TOKEN: 'tok-123', MW_SESSION_ID: sessionId,
      MW_AGENTS_TOOLS: tools.join(','), MW_AGENTS_AGENTS: 'claude,codex', MW_AGENTS_MAX: '3',
    },
    tools, hint: 'DICA-DE-DELEGACAO',
  });
  b.close = () => new Promise((r) => b.server.close(r));
  return b;
}

(async () => {
  const api = await F.modelServer();
  const bridge = await fakeBridge();
  const agent = { id: 'ag1', name: 'Claude API', kind: 'anthropic', baseUrl: api.base, apiKey: 'sk-ant-test', model: 'claude-test' };

  console.log('orquestrador: sessões API recebem o servidor agents (MCP), como os CLIs');
  await test('coordenador API: cinco ferramentas e a dica do MCP; trabalhador API: só message; desligado: nada', async () => {
    const { sm, orch, settings } = fakeSetup();
    const coord = sm.create({ provider: 'api', cwd: tmp, title: 'Coordenador API', agentId: 'ag1' });
    const spec = await orch.agentsServerSpec(coord.id);
    assert.deepStrictEqual(spec.tools, ALL_TOOLS);
    assert.strictEqual(spec.env.MW_AGENTS_TOOLS, ALL_TOOLS.join(','));
    assert.strictEqual(spec.args[0], AGENTS_MCP_SCRIPT);
    assert.match(spec.hint, /The agents MCP tools \(delegate/);
    assert.doesNotMatch(spec.hint, /ToolSearch/);
    const worker = sm.create({ provider: 'api', cwd: tmp, title: 'Worker API', agentId: 'ag1', delegation: { parentId: coord.id, taskId: 'wapi1234', status: 'running', workspace: 'shared', createdAt: Date.now(), updatedAt: Date.now(), runs: 1 } });
    const wSpec = await orch.agentsServerSpec(worker.id);
    assert.deepStrictEqual(wSpec.tools, ['message']);
    assert.match(wSpec.hint, /worker agent/);
    const msg = await orch.onTool({ sessionId: worker.id, tool: 'message', args: { to: 'parent', text: 'Qual pasta?' } });
    assert.match(msg.text, /Sent to the coordinator/);
    settings.orchestration.enabled = false;
    assert.strictEqual(await orch.agentsServerSpec(coord.id), null);
    await sm.disposeAll();
  });
  await test('o SessionManager entrega ao provedor API o servidor agents e as pastas do pi; apagar a sessão apaga a pasta dela', async () => {
    const { dir, sm } = fakeSetup();
    const coord = sm.create({ provider: 'api', cwd: tmp, title: 'Coord', agentId: 'ag1' });
    await sm.ensureProvider(coord.id);
    const opts = FakeProvider.of(coord.id).options;
    assert.deepStrictEqual(opts.agentsServer.tools, ALL_TOOLS);
    assert.strictEqual(opts.apiWebSearch, true);
    assert.strictEqual(opts.agent.id, 'ag1');
    assert.strictEqual(opts.agentDir, path.join(dir, 'pi', 'agent'));
    assert.strictEqual(opts.sessionDir, path.join(dir, 'pi', 'sessions', coord.id));
    assert.strictEqual(opts.legacyConversationFile, path.join(dir, 'api-conversations', `${coord.id}.json`));
    fs.mkdirSync(opts.sessionDir, { recursive: true });
    fs.writeFileSync(path.join(opts.sessionDir, 'x.jsonl'), '{}\n');
    await sm.remove(coord.id);
    assert.ok(!fs.existsSync(opts.sessionDir));
    await sm.disposeAll();
  });
  await test('Free Search pode ser desligado nas sessões de API pelo perfil', async () => {
    const { sm, settings } = fakeSetup();
    settings.apiWebSearch = false;
    const session = sm.create({ provider: 'api', cwd: tmp, title: 'API', agentId: 'ag1' });
    await sm.ensureProvider(session.id);
    assert.strictEqual(FakeProvider.of(session.id).options.apiWebSearch, false);
    await sm.disposeAll();
  });

  console.log('pi + servidor agents (ponte falsa)');
  await test('delegate roda sem pedir permissão e chega à ponte com o token da sessão', async () => {
    const d = makeProvider(agent, {}, { agentsServer: bridge.spec() });
    await d.p.start();
    api.script = [anthropicToolTurn('toolu_d', 'mcp__agents__delegate', { agent: 'codex', prompt: 'conte os arquivos' }), anthropicText('Deleguei.')];
    api.requests.length = 0;
    const end = await turn(d.p, d.events, 'delegue a contagem ao codex');
    assert.ok(!end.isError, end.error);
    const names = toolNames(api.requests[0].body);
    for (const t of ALL_TOOLS) assert.ok(names.includes('mcp__agents__' + t), names.join(','));
    assert.match(F.systemText(api.requests[0].body), /DICA-DE-DELEGACAO/);
    assert.strictEqual(kinds(d.events, 'permission').length, 0);
    const call = bridge.calls.find((c) => c.body.tool === 'delegate');
    assert.ok(call, JSON.stringify(bridge.calls));
    assert.strictEqual(call.url, '/v1/agents');
    assert.strictEqual(call.auth, 'Bearer tok-123');
    assert.strictEqual(call.body.sessionId, 'coord-1');
    assert.deepStrictEqual(call.body.args, { agent: 'codex', prompt: 'conte os arquivos' });
    const out = kinds(d.events, 'tool.end').find((e) => e.toolId === 'toolu_d');
    assert.ok(out && !out.isError && /ab12cd34/.test(out.output), out && out.output);
    const info = kinds(d.events, 'info').filter((e) => Array.isArray(e.mcpServers)).pop();
    assert.ok(info && info.mcpServers.some((s) => s.name === 'agents'), JSON.stringify(info));
    await d.p.dispose();
  });
  await test('no modo plano, delegate é recusado antes de chegar à ponte', async () => {
    const d = makeProvider(agent, { permissionMode: 'plan' }, { agentsServer: bridge.spec() });
    await d.p.start();
    bridge.calls.length = 0;
    api.script = [anthropicToolTurn('toolu_dp', 'mcp__agents__delegate', { agent: 'codex', prompt: 'x' }), anthropicText('Só o plano.')];
    await turn(d.p, d.events, 'delegue');
    const out = kinds(d.events, 'tool.end').find((e) => e.toolId === 'toolu_dp');
    assert.ok(out && out.isError && /Modo plano/.test(out.output), out && out.output);
    assert.strictEqual(bridge.calls.length, 0);
    await d.p.dispose();
  });
  await test('um script do codemode também alcança o servidor agents', async () => {
    const d = makeProvider(agent, { toolMode: 'hybrid' }, { agentsServer: bridge.spec() });
    await d.p.start();
    bridge.calls.length = 0;
    const code = "const r = await tools.mcp__agents__status({}); return 'STATUS: ' + JSON.stringify(r);";
    api.script = [anthropicToolTurn('toolu_ds', 'codemode', { code }), anthropicText('Nenhum trabalhador.')];
    await turn(d.p, d.events, 'veja os trabalhadores');
    const out = kinds(d.events, 'tool.end').find((e) => e.toolId === 'toolu_ds');
    assert.ok(out && !out.isError && /STATUS:.*workers/.test(out.output), out && out.output);
    assert.ok(bridge.calls.some((c) => c.body.tool === 'status'));
    await d.p.dispose();
  });
  await test('sem delegação a sessão não recebe as ferramentas agents nem a dica', async () => {
    const d = makeProvider(agent);
    await d.p.start();
    api.script = [anthropicText('Oi.')];
    api.requests.length = 0;
    await turn(d.p, d.events, 'oi');
    assert.ok(!toolNames(api.requests[0].body).some((n) => n.startsWith('mcp__agents__')));
    assert.doesNotMatch(F.systemText(api.requests[0].body), /# Delegation/);
    await d.p.dispose();
  });

  console.log('ida e volta: coordenador no pi -> trabalhador -> relatório');
  await test('o coordenador API delega ao Codex pela ponte real e recebe o relatório como nova mensagem', async () => {
    FakeProvider.reset();
    const dir = fs.mkdtempSync(path.join(tmp, 'e2e-'));
    const uiBridge = new UiBridge();
    await uiBridge.start();
    let orch = null;
    const sm = new SessionManager({
      userData: dir, emit: () => {}, getCommandPath: () => null, uiBridge,
      apiAgents: { get: () => agent, resolve: () => agent },
      providerClasses: { claude: FakeProvider, codex: FakeProvider, api: ApiProvider },
      agentsServerSpec: (id) => (orch ? orch.agentsServerSpec(id) : null),
    });
    orch = new Orchestrator({
      sessions: sm, uiBridge, getSettings: () => ({ orchestration: {} }),
      availableAgents: async () => ['claude', 'codex'], apiAgents: async () => [agent], options: { batchMs: 50 },
    });
    try {
      const coord = sm.create({ provider: 'api', cwd: work, title: 'Coordenador', agentId: 'ag1', permissionMode: 'ask' });
      api.script = [anthropicToolTurn('toolu_e2e', 'mcp__agents__delegate', { agent: 'codex', prompt: 'conte os arquivos .txt' }), anthropicText('Deleguei ao Codex.')];
      api.requests.length = 0;
      await sm.send(coord.id, 'peça ao codex para contar os arquivos');
      let worker = null;
      await waitFor(() => (worker = [...sm.metas.values()].find((m) => m.delegation && m.delegation.parentId === coord.id)), 30000, 'trabalhador');
      assert.strictEqual(worker.provider, 'codex');
      await waitFor(() => FakeProvider.of(worker.id) && FakeProvider.of(worker.id).busy, 10000, 'turno do trabalhador');
      assert.match(FakeProvider.of(worker.id).calls.find((c) => c[0] === 'send')[1], /conte os arquivos \.txt/);
      await waitFor(() => api.requests.length >= 2 && !sm.providers.get(coord.id).busy, 20000, 'fim do turno do coordenador');
      api.script = [anthropicText('Recebi: 1 arquivo.')];
      FakeProvider.of(worker.id).endTurn('Há 1 arquivo .txt.');
      await waitFor(() => api.requests.some((r) => /\[agent /.test(JSON.stringify(r.body.messages)) && /Há 1 arquivo/.test(JSON.stringify(r.body.messages))), 20000, 'relatório no pi');
      await waitFor(() => worker.delegation.deliveredAt > 0, 10000, 'entrega');
      assert.strictEqual(worker.delegation.status, 'completed');
    } finally {
      await sm.disposeAll();
      await uiBridge.stop();
    }
  });

  await makeProvider.disposeAll();
  await bridge.close();
  await api.close();
  done();
})();
