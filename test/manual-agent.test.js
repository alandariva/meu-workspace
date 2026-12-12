'use strict';
// The manual agent (src/main/providers/manual.js): the user answers each message, and the answer
// reaches whoever asked (the session itself, a coordinator that delegated, a connected session).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { SessionManager } = require('../src/main/session-manager');
const { SessionConnections } = require('../src/main/session-connections');
const { Orchestrator } = require('../src/main/orchestrator');
const { FakeProvider, tick } = require('./fake-provider');

const temporary = new Set();
after(() => { for (const dir of temporary) fs.rmSync(dir, { recursive: true, force: true }); });

async function waitFor(predicate, what = 'the condition') {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await tick(10);
  }
}

function setup(t, { userData, orchestration = false } = {}) {
  if (!userData) {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-manual-'));
    temporary.add(userData);
  }
  FakeProvider.reset();
  const events = [];
  let orchestrator;
  const sessions = new SessionManager({
    userData, emit: (batch) => events.push(...batch), getCommandPath: () => null,
    providerClasses: { claude: FakeProvider, codex: FakeProvider },
    agentsServerSpec: (id) => orchestrator.agentsServerSpec(id),
  });
  const connections = new SessionConnections({ sessions, file: path.join(userData, 'session-connections.json') });
  const uiBridge = { route() {}, async start() {}, mcpServerSpec: (_, script, env) => ({ command: process.execPath, args: [script], env }) };
  orchestrator = new Orchestrator({
    sessions, connections, uiBridge, availableAgents: () => ['claude', 'codex'],
    getSettings: () => ({ orchestration: { enabled: orchestration }, agentPersonas: [] }),
    options: { batchMs: 0 },
  });
  orchestrator.reconcile();
  const tool = (session, name, args) => orchestrator.onTool({ sessionId: session.id, tool: name, args });
  const of = (session, kind) => { sessions.flush(); return events.filter((e) => e.sessionId === session.id && e.kind === kind); };
  t.after(async () => { orchestrator.dispose(); await sessions.disposeAll(); });
  return { userData, sessions, connections, orchestrator, tool, of };
}

test('a manual session waits for the answer, keeps it across a restart and ends the turn with it', async (t) => {
  const first = setup(t);
  const meta = first.sessions.create({ provider: 'manual', cwd: first.userData, title: 'Consulta' });
  assert.equal(meta.delegationTargets, undefined);
  await first.sessions.send(meta.id, 'Qual a capital da Austrália?');
  const pending = first.sessions.metas.get(meta.id).manualPending;
  assert.equal(pending.text, 'Qual a capital da Austrália?');
  assert.equal(first.sessions.providers.get(meta.id).busy, true);
  await assert.rejects(first.sessions.send(meta.id, 'Outra'), /aguardando resposta/);
  await first.sessions.writeMeta(meta.id);
  await first.sessions.disposeAll();

  // Another run of the app: the message is still waiting and can be answered.
  const second = setup(t, { userData: first.userData });
  assert.equal(second.sessions.metas.get(meta.id).manualPending.requestId, pending.requestId);
  await assert.rejects(second.sessions.respondManual(meta.id, 'outro-id', 'x'), /já foi respondida/);
  await second.sessions.respondManual(meta.id, pending.requestId, 'Canberra.');
  assert.equal(second.sessions.metas.get(meta.id).manualPending, undefined);
  assert.equal(second.sessions.providers.get(meta.id).busy, false);
  const text = second.of({ id: meta.id }, 'block.end').map((e) => e.text);
  assert.deepEqual(text, ['Canberra.']);
  assert.equal(second.of({ id: meta.id }, 'turn.end').length, 1);
});

test('stopping a manual turn cancels the waiting message', async (t) => {
  const env = setup(t);
  const meta = env.sessions.create({ provider: 'manual', cwd: env.userData });
  await env.sessions.send(meta.id, 'Pergunta');
  await env.sessions.interrupt(meta.id);
  assert.equal(env.sessions.metas.get(meta.id).manualPending, undefined);
  assert.match(env.of(meta, 'turn.end')[0].stopReason, /interrupt/);
});

test('a question from a connected session reaches the user as is and the answer goes back as its reply', async (t) => {
  const env = setup(t);
  const asker = env.sessions.create({ provider: 'claude', cwd: env.userData, title: 'Implementação' });
  const manual = env.sessions.create({ provider: 'manual', cwd: env.userData, title: 'Especialista' });
  env.connections.connect(asker.id, manual.id);
  await env.sessions.ensureProvider(asker.id);
  assert.match(env.orchestrator.agentsOffer ? (await env.orchestrator.agentsOffer(asker.id)).hint : '', /"manual"/);

  // Information needs nothing from the user: no turn opens.
  await env.tool(asker, 'send_to_session', { to: manual.id, text: 'Só avisando.', expectReply: false });
  await waitFor(() => env.of(manual, 'connection.message').length === 1, 'the information');
  assert.equal(env.sessions.metas.get(manual.id).manualPending, undefined);

  await env.tool(asker, 'send_to_session', { to: manual.id, text: 'Qual porta o serviço usa?' });
  await waitFor(() => env.sessions.metas.get(manual.id).manualPending, 'the manual question');
  const pending = env.sessions.metas.get(manual.id).manualPending;
  assert.equal(pending.text, 'Qual porta o serviço usa?');
  const question = env.of(manual, 'connection.message').at(-1).connection.id;

  await env.sessions.respondManual(manual.id, pending.requestId, 'A 8443.');
  const target = FakeProvider.of(asker.id);
  await waitFor(() => target.calls.some(([method, text]) => method === 'send' && /A 8443\./.test(text)), 'the reply');
  const reply = env.of(asker, 'connection.message').find((e) => e.connection.direction === 'incoming');
  assert.equal(reply.connection.type, 'reply');
  assert.equal(reply.connection.replyTo, question);
  assert.equal(env.connections.requests.length, 0);
});

test('a coordinator delegates to the manual agent only when enabled, and the answer is its report', async (t) => {
  const env = setup(t, { orchestration: true });
  const plain = env.sessions.create({ provider: 'claude', cwd: env.userData, title: 'Sem seleção' });
  assert.equal((await env.tool(plain, 'delegate', { agent: 'manual', prompt: 'Algo' })).isError, true);

  const parent = env.sessions.create({ provider: 'claude', cwd: env.userData, title: 'Coordenador', delegationTargets: { personas: [], agents: ['manual'] } });
  const list = await env.tool(parent, 'models', {});
  assert.match(list.text, /manual · Manual · Answered by the user/);
  const started = await env.tool(parent, 'delegate', { agent: 'manual', prompt: 'Revise este trecho: x = 1', workspace: 'worktree' });
  assert.ok(!started.isError, started.text);
  const worker = [...env.sessions.metas.values()].find((m) => m.delegation?.parentId === parent.id);
  assert.equal(worker.provider, 'manual');
  assert.equal(worker.delegation.workspace, 'shared');
  await waitFor(() => worker.manualPending, 'the delegated task');
  assert.equal(worker.manualPending.text, 'Revise este trecho: x = 1');

  await env.sessions.respondManual(worker.id, worker.manualPending.requestId, 'Está correto.');
  await waitFor(() => worker.delegation.status === 'completed', 'the report');
  assert.equal(worker.delegation.result.text, 'Está correto.');
  await waitFor(() => FakeProvider.of(parent.id)?.calls.some(([method, text]) => method === 'send' && /Está correto\./.test(text)), 'the delivery');
});
