'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { SessionManager } = require('../src/main/session-manager');
const { SessionConnections } = require('../src/main/session-connections');
const { Orchestrator } = require('../src/main/orchestrator');
const { buildTools } = require('../src/main/mcp/agents-mcp');
const { FakeProvider, tick } = require('./fake-provider');

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for the connected-session delivery');
    await tick(10);
  }
}

const temporary = new Set();
after(() => { for (const dir of temporary) fs.rmSync(dir, { recursive: true, force: true }); });

function setup(t, userData) {
  if (!userData) {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-connections-'));
    temporary.add(userData);
  }
  const events = [];
  let orchestrator;
  const sessions = new SessionManager({
    userData, emit: (batch) => events.push(...batch), getCommandPath: () => null,
    providerClasses: { claude: FakeProvider, codex: FakeProvider, api: FakeProvider },
    apiAgents: { get: (id) => ({ id, name: 'Agente de teste', kind: 'openai' }), resolve: () => ({ kind: 'openai' }) },
    agentsServerSpec: (id) => orchestrator.agentsServerSpec(id),
  });
  const connections = new SessionConnections({ sessions, file: path.join(userData, 'session-connections.json') });
  const uiBridge = {
    route() {}, async start() {}, mcpServerSpec: (_, script, env) => ({ command: process.execPath, args: [script], env }),
  };
  orchestrator = new Orchestrator({ sessions, connections, uiBridge, getSettings: () => ({ orchestration: { enabled: false } }) });
  const create = (title, provider = 'claude') => sessions.create({ title, provider, cwd: userData, agentId: 'fake' });
  const tool = (session, name, args) => orchestrator.onTool({ sessionId: session.id, tool: name, args });
  const send = (from, to, text, options) => tool(from, 'send_to_session', { to: to.id, text, ...options });
  const messages = (session) => {
    sessions.flush();
    return events.filter((e) => e.sessionId === session.id && e.kind === 'connection.message');
  };
  const close = async () => { orchestrator.dispose(); await sessions.disposeAll(); };
  t.after(close);
  return { create, sessions, connections, messages, tool, send, close, userData };
}

test('connected sessions exchange a correlated question and reply across providers without creating a worker', async (t) => {
  const env = setup(t);
  const a = env.create('Implementação', 'codex');
  const b = env.create('Revisão');
  const c = env.create('Outra sessão', 'api');
  const provider = await env.sessions.ensureProvider(a.id);
  assert.deepEqual(buildTools(provider.options.agentsServer.env).map((tool) => tool.name), ['connected_sessions', 'send_to_session']);
  assert.match((await env.tool(a, 'connected_sessions')).text, /No sessions/);
  env.connections.connect(a.id, b.id);
  env.connections.connect(b.id, c.id);
  assert.deepEqual(JSON.parse((await env.tool(a, 'connected_sessions')).text).map((peer) => peer.sessionId), [b.id]);
  assert.equal((await env.send(a, c, 'Envio indireto')).isError, true);

  await env.sessions.send(b.id, 'Trabalho que já estava acontecendo');
  const target = FakeProvider.of(b.id);
  target.refuseSteer = true;
  const question = await env.send(a, b, 'Quais contratos precisam ser preservados?');
  assert.match(question.text, /Queued/);
  await tick(20);
  assert.equal(env.messages(a).at(-1).connection.status, 'queued');
  assert.equal(env.messages(b).length, 0);
  assert.ok(target.calls.some(([method]) => method === 'steer'));
  target.endTurn('Trabalho anterior concluído.');
  await waitFor(() => env.messages(b).length === 1);
  const incoming = env.messages(b)[0];
  const id = incoming.connection.id;
  assert.equal(incoming.from.sessionId, a.id);
  assert.equal(incoming.connection.type, 'question');
  assert.match(target.calls.at(-1)[1], new RegExp(`replyTo="${id}"`));
  assert.equal((await env.send(c, b, 'Resposta indevida', { replyTo: id })).isError, true);

  assert.match((await env.send(b, a, 'Preserve o formato do endpoint.', { replyTo: id })).text, /Queued/);
  await waitFor(() => env.messages(a).some((e) => e.connection.type === 'reply'));
  const answer = env.messages(a).find((e) => e.connection.type === 'reply');
  assert.equal(answer.from.sessionId, b.id);
  assert.equal(answer.connection.replyTo, id);
  assert.equal(answer.text, 'Preserve o formato do endpoint.');
  assert.equal((await env.send(b, a, 'Duplicada', { replyTo: id })).isError, true);
  assert.equal((await env.send(a, b, 'Resposta de resposta', { replyTo: answer.connection.id })).isError, true);
  assert.equal(env.sessions.metas.size, 3);
});

test('disconnect cancels queued sends, including one waiting on provider startup', async (t) => {
  const env = setup(t);
  const a = env.create('Origem');
  const b = env.create('Destino', 'codex');
  FakeProvider.plan[b.id] = { startDelay: 80 };
  env.connections.connect(a.id, b.id);
  await env.send(a, b, 'Mensagem que será cancelada', { expectReply: false });
  await waitFor(() => !!FakeProvider.of(b.id));
  env.connections.disconnect(b.id, a.id);
  assert.deepEqual(env.connections.peers(a.id), []);
  assert.deepEqual(env.connections.peers(b.id), []);
  assert.equal(env.messages(a).at(-1).connection.status, 'canceled');
  env.connections.connect(a.id, b.id);
  await env.send(a, b, 'Nova conexão', { expectReply: false });
  await waitFor(() => env.messages(b).length === 1);
  assert.equal(env.messages(b)[0].text, 'Nova conexão');
  assert.equal(env.messages(b)[0].connection.type, 'message');
  assert.equal(FakeProvider.of(b.id).calls.filter(([method]) => method === 'send').length, 1);
});

test('links and delivered questions survive restart, and prior queued cards show cancellation', async (t) => {
  const env = setup(t);
  const a = env.create('Origem');
  const b = env.create('Destino');
  env.connections.connect(a.id, b.id);
  await env.send(a, b, 'Pode revisar os contratos?');
  await waitFor(() => env.messages(a).at(-1)?.connection.status === 'delivered');
  const delivered = env.messages(a).at(-1).connection;
  FakeProvider.of(b.id).refuseSteer = true;
  await env.send(a, b, 'Mensagem que ficou na fila');
  const queued = env.messages(a).at(-1).connection;
  await env.close();

  const reopened = setup(t, env.userData);
  assert.deepEqual(reopened.connections.peers(b.id), [a.id]);
  const snapshot = reopened.connections.reconcileSnapshot({ items: [{ connection: delivered }, { connection: queued }] });
  assert.deepEqual(snapshot.items.map((item) => item.connection.status), ['delivered', 'canceled']);
  assert.match((await reopened.send(b, a, 'Resposta após reabrir', { replyTo: delivered.id })).text, /Queued/);
  await waitFor(() => reopened.messages(a).some((event) => event.text === 'Resposta após reabrir'));
  assert.ok(!FakeProvider.of(b.id).calls.some((call) => call[1]?.includes('ficou na fila')));
});

test('archiving or removing a session cancels queued delivery and enforces eligibility', async (t) => {
  const env = setup(t);
  const a = env.create('Origem');
  const b = env.create('Destino');
  const gemini = env.create('Sem MCP', 'gemini');
  assert.throws(() => env.connections.connect(a.id, gemini.id), /Escolha duas sessões/);
  assert.throws(() => env.connections.connect(a.id, a.id), /Escolha duas sessões/);
  env.connections.connect(a.id, b.id);
  FakeProvider.plan[b.id] = { refuseSteer: true };
  await env.sessions.send(b.id, 'Em andamento');
  await env.send(a, b, 'Será cancelada ao arquivar');
  await env.sessions.update(b.id, { archivedAt: Date.now() });
  assert.equal(env.messages(a).at(-1).connection.status, 'canceled');
  assert.equal((await env.send(a, b, 'Destino arquivado')).isError, true);
  await env.sessions.update(b.id, { archivedAt: null });
  await env.send(a, b, 'Será cancelada ao excluir');
  await env.sessions.remove(b.id);
  assert.deepEqual(env.connections.peers(a.id), []);
  assert.equal(env.messages(a).at(-1).connection.status, 'canceled');
  assert.equal(env.messages(a).at(-1).from.title, 'Destino');
});

test('a reply rejected by the destination turn can be submitted again', async (t) => {
  const env = setup(t);
  const a = env.create('Origem');
  const b = env.create('Destino', 'codex');
  env.connections.connect(a.id, b.id);
  const destination = await env.sessions.ensureProvider(a.id);
  await env.send(a, b, 'Você pode responder?');
  await waitFor(() => env.messages(a).at(-1)?.connection.status === 'delivered');
  const replyTo = env.messages(a)[0].connection.id;

  const originalSend = destination.send;
  destination.send = async () => destination.event('turn.end', { isError: true, error: 'Turno recusado.' });
  await env.send(b, a, 'Primeira tentativa', { replyTo });
  await waitFor(() => env.messages(b).at(-1)?.connection.status === 'failed');
  assert.equal(env.messages(b).at(-1).connection.detail, 'Turno recusado.');

  destination.send = originalSend;
  assert.match((await env.send(b, a, 'Segunda tentativa', { replyTo })).text, /Queued/);
  await waitFor(() => env.messages(b).at(-1)?.connection.status === 'delivered');
  assert.equal(env.messages(a).at(-1).text, 'Segunda tentativa');
});

test('a busy destination gets the message in the running turn, and the reply reaches a busy asker', async (t) => {
  const env = setup(t);
  const a = env.create('Origem');
  const b = env.create('Destino', 'codex');
  env.connections.connect(a.id, b.id);
  await env.sessions.send(a.id, 'Trabalho da origem');
  await env.sessions.send(b.id, 'Trabalho do destino');
  const origin = FakeProvider.of(a.id);
  const target = FakeProvider.of(b.id);

  await env.send(a, b, 'Qual é o formato do endpoint?');
  await waitFor(() => env.messages(a).at(-1).connection.status === 'delivered');
  const [method, text] = target.calls.at(-1);
  assert.equal(method, 'steer');
  assert.equal(env.messages(b).at(-1).connection.status, 'delivered');
  const replyTo = env.messages(b).at(-1).connection.id;
  assert.match(text, new RegExp(`replyTo="${replyTo}"`));
  assert.ok(target.busy);

  await env.send(b, a, 'JSON.', { replyTo });
  await waitFor(() => env.messages(b).at(-1).connection.status === 'delivered' && env.messages(b).at(-1).connection.direction === 'outgoing');
  assert.equal(origin.calls.at(-1)[0], 'steer');
  assert.match(origin.calls.at(-1)[1], /JSON\./);
  assert.equal(env.connections.requests.length, 0);
});

test('without steer the message waits for the turn to end', async (t) => {
  const env = setup(t);
  const a = env.create('Origem');
  const b = env.create('Destino', 'codex');
  env.connections.connect(a.id, b.id);
  await env.sessions.send(b.id, 'Em andamento');
  const target = FakeProvider.of(b.id);
  target.steer = undefined;
  await env.send(a, b, 'Aguarde a vez');
  await tick(20);
  assert.equal(env.messages(b).length, 0);
  assert.equal(env.connections.requests.length, 0);
  target.endTurn('Pronto.');
  await waitFor(() => env.messages(b).length === 1);
  assert.equal(target.calls.at(-1)[0], 'send');
});

test('a steer the turn never received goes back to the queue, unless the session was stopped', async (t) => {
  const env = setup(t);
  const a = env.create('Origem');
  const b = env.create('Destino', 'codex');
  env.connections.connect(a.id, b.id);
  await env.sessions.send(b.id, 'Em andamento');
  const target = FakeProvider.of(b.id);
  let settle;
  target.steer = async (text) => {
    target.calls.push(['steer', text]);
    return { mode: 'steered', consumed: new Promise((resolve) => { settle = resolve; }) };
  };

  await env.send(a, b, 'Pode revisar?');
  await waitFor(() => !!settle);
  assert.equal(env.messages(a).at(-1).connection.status, 'queued');
  assert.equal(env.messages(b).length, 0);
  target.endTurn(null, { stopReason: 'interrupted' });
  settle(false);
  await waitFor(() => env.messages(b).length === 1);
  assert.equal(target.calls.at(-1)[0], 'send');
  assert.equal(env.messages(a).at(-1).connection.status, 'delivered');
  assert.equal(env.connections.requests.length, 1);

  settle = null;
  await env.send(a, b, 'Só avisando', { expectReply: false });
  await waitFor(() => !!settle);
  await env.sessions.stop(b.id);
  settle(false);
  await waitFor(() => env.messages(a).at(-1).connection.status === 'canceled');
  assert.equal(env.messages(b).length, 1);
});
