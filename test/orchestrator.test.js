'use strict';
// Delegation between agents (src/main/orchestrator.js) over a real SessionManager whose CLIs are
// fake adapters (test/fake-provider.js) and whose timers run on a fake clock.
// Run: node test/orchestrator.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { SessionManager } = require('../src/main/session-manager');
const { Orchestrator, closest, PREAMBLE, RESUME_TEXT, MAX_AUTO_RESUMES } = require('../src/main/orchestrator');
const { ModelCatalog } = require('../src/main/model-catalog');
const gitWorktree = require('../src/main/git-worktree');
const { FakeProvider, FakeNoSteer, tick } = require('./fake-provider');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { process.exitCode = 1; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n       ') : e}`); }
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mw-orch-')));
// The worktree test must not depend on (nor change) the user's git configuration.
const gitConfig = path.join(tmp, 'gitconfig');
fs.writeFileSync(gitConfig, '[user]\n  name = t\n  email = t@example.com\n[core]\n  autocrlf = false\n');
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = tmp;

/** Timers that run only when the test moves the clock (promises get real time to settle). */
function fakeClock() {
  let now = Date.UTC(2026, 11, 8, 12, 0, 0);
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + (ms || 0), fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    async advance(ms = 0) {
      const end = now + ms;
      await tick(5);
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].fn();
        await tick(5);
      }
      now = end;
      await tick(5);
    },
  };
}

const CLASSES = { claude: FakeProvider, codex: FakeProvider, gemini: FakeNoSteer };

function setup({ orchestration = {}, agents = ['claude', 'codex', 'gemini'], userData, worktrees = false, models = null } = {}) {
  if (!userData) FakeProvider.reset();
  const dir = userData || fs.mkdtempSync(path.join(tmp, 'u-'));
  const clock = fakeClock();
  const events = [];
  const settings = { orchestration: { ...orchestration } };
  let orch = null;
  const sm = new SessionManager({
    userData: dir, emit: (batch) => events.push(...batch), getCommandPath: () => null,
    providerClasses: CLASSES, agentsServerSpec: (id) => orch.agentsServerSpec(id),
  });
  const bridge = {
    routes: new Map(),
    route(p, h) { this.routes.set(p, h); },
    async start() {},
    mcpServerSpec: (id, script, env) => ({ command: 'node', args: [script], env: { ...env, MW_SESSION_ID: id, MW_BRIDGE_TOKEN: 'segredo' } }),
  };
  orch = new Orchestrator({
    sessions: sm, uiBridge: bridge, getSettings: () => settings, availableAgents: () => agents, clock, ...(models ? { models } : {}),
    ...(worktrees ? { createWorktree: (o) => gitWorktree.create(o), discardWorktree: (wt) => gitWorktree.discard(wt) } : {}),
  });
  const call = (sessionId, tool, args = {}) => bridge.routes.get('/v1/agents')({ sessionId, tool, args });
  const coordinator = (extra = {}) => sm.create({ provider: 'claude', cwd: tmp, title: 'Coordenador', permissionMode: 'acceptEdits', ...extra });
  return { sm, orch, clock, call, events, settings, coordinator, dir };
}

/** Starts a worker and lets its CLI start; returns its meta. */
async function delegate(env, parent, args) {
  const r = await env.call(parent.id, 'delegate', { agent: 'codex', prompt: 'Conte os arquivos .txt', ...args });
  assert.strictEqual(r.isError, false, r.text);
  const { task } = JSON.parse(r.text);
  await env.clock.advance(0);
  return [...env.sm.metas.values()].find((m) => m.delegation && m.delegation.taskId === task);
}

const texts = (id) => (FakeProvider.of(id)?.calls || []).filter((c) => c[0] === 'send' || c[0] === 'steer').map((c) => c[1]);
const agentEvents = (env, id) => { env.sm.flush(); return env.events.filter((e) => e.sessionId === id && e.kind === 'user.external' && e.origin === 'agent'); };

(async () => {
  console.log('orquestração de agentes');

  await test('the session catalog starts with personas; disabled targets cannot be delegated', async () => {
    const env = setup();
    const parent = env.coordinator({ delegationTargets: { personas: 'all', agents: [] } });
    const catalog = await env.call(parent.id, 'models');
    assert.match(catalog.text, /persona:junior · Júnior/);
    assert.match(catalog.text, /persona:senior-revisor · Sênior Revisor/);
    assert.doesNotMatch(catalog.text, /codex/);
    assert.strictEqual((await env.call(parent.id, 'delegate', { agent: 'codex', prompt: 'Revise o diff' })).isError, true);
    const worker = await delegate(env, parent, { agent: 'persona:senior-revisor' });
    assert.strictEqual(worker.permissionMode, 'plan');
    assert.strictEqual(worker.delegation.targetName, 'Sênior Revisor');
    assert.match(texts(worker.id)[0], /Role: Sênior Revisor[\s\S]*Revise o diff e os testes sem modificar arquivos/);
    await env.sm.update(worker.id, { permissionMode: 'bypass' });
    assert.strictEqual(worker.permissionMode, 'plan');
    await env.sm.update(parent.id, { delegationTargets: { personas: [], agents: [] } });
    assert.match((await env.call(parent.id, 'models')).text, /No delegation target/);
    assert.strictEqual((await env.call(parent.id, 'delegate', { agent: 'persona:senior-revisor', prompt: 'Revise o diff' })).isError, true);
    assert.strictEqual((await env.call(parent.id, 'message', { to: worker.delegation.taskId, text: 'Verifique também os testes.' })).isError, false);
  });

  await test('delegation by profile and persona uses the saved profile settings at dispatch', async () => {
    const env = setup();
    const parent = env.coordinator({ delegationTargets: { personas: ['custom'], agents: ['profile:low'] } });
    env.settings.sessionProfiles = [{ id: 'low', name: 'Low', provider: 'codex', model: 'first', effort: 'low', permissionMode: 'bypass' }];
    env.settings.agentPersonas = [{ id: 'custom', name: 'Implementador', target: 'profile:low', instructions: 'Teste a mudança.' }];
    const direct = await delegate(env, parent, { agent: 'profile:low', model: 'override', effort: 'high' });
    assert.strictEqual(direct.model, 'first');
    assert.strictEqual(direct.effort, 'low');
    assert.strictEqual(direct.permissionMode, parent.permissionMode);
    env.settings.sessionProfiles[0].model = 'updated';
    const worker = await delegate(env, parent, { agent: 'persona:custom' });
    assert.strictEqual(worker.model, 'updated');
    assert.match(texts(worker.id)[0], /Teste a mudança/);
    env.settings.sessionProfiles = [];
    assert.strictEqual((await env.call(parent.id, 'delegate', { agent: 'persona:custom', prompt: 'Implemente' })).isError, true);
  });

  await test('personas keep their saved order and delegate without additional instructions', async () => {
    const env = setup();
    const parent = env.coordinator({ delegationTargets: { personas: ['first', 'second'], agents: [] } });
    env.settings.agentPersonas = [
      { id: 'second', name: 'Revisor', target: 'codex', instructions: '   ' },
      { id: 'first', name: 'Implementador', target: 'claude' },
    ];
    const catalog = await env.call(parent.id, 'models');
    assert.deepStrictEqual(catalog.text.split('\n'), ['persona:second · Revisor', 'persona:first · Implementador']);
    for (const id of ['second', 'first']) {
      const worker = await delegate(env, parent, { agent: `persona:${id}`, prompt: 'Confira o resultado.' });
      assert.strictEqual(texts(worker.id)[0], `${PREAMBLE}\nConfira o resultado.`);
    }
  });

  // ---- models ---------------------------------------------------------------------------------
  const CODEX_MODELS = [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: true, efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['low', 'high'] },
  ];

  await test('models: delegate refuses a model the CLI does not offer, with the valid ids, and starts nothing', async () => {
    let probes = 0;
    const models = new ModelCatalog({ probes: { codex: async () => { probes++; return CODEX_MODELS; } } });
    const env = setup({ models });
    const parent = env.coordinator();
    const bad = await env.call(parent.id, 'delegate', { agent: 'codex', prompt: 'x', model: '6.2-terra' });
    assert.strictEqual(bad.isError, true);
    assert.match(bad.text, /model "6\.2-terra" is not available for codex/);
    assert.match(bad.text, /Closest: gpt-6\.1-terra\. If it is another one, call models for the list/);
    assert.deepStrictEqual(closest('terra', CODEX_MODELS), ['gpt-6.1-terra']);
    assert.deepStrictEqual(closest('gpt-6.2', CODEX_MODELS), ['gpt-6.2-sol']);
    assert.deepStrictEqual(closest('banana', CODEX_MODELS), []);
    assert.strictEqual(env.orch.workersOf(parent.id).length, 0);
    const effort = await env.call(parent.id, 'delegate', { agent: 'codex', prompt: 'x', model: 'gpt-6.1-terra', effort: 'medium' });
    assert.match(effort.text, /effort "medium" is not available for codex gpt-6\.1-terra\. Valid: low, high/);
    // The CLI's own spelling is used, whatever the case or the display name given.
    const worker = await delegate(env, parent, { model: 'GPT-6.1 Terra', effort: 'HIGH' });
    assert.strictEqual(worker.model, 'gpt-6.1-terra');
    assert.strictEqual(worker.effort, 'high');
    assert.strictEqual(probes, 1); // asked once, then remembered
    // A CLI that cannot say (Gemini has no probe) takes the name as given.
    const g = await env.call(parent.id, 'delegate', { agent: 'gemini', prompt: 'x', model: 'gemini-9' });
    assert.strictEqual(g.isError, false, g.text);
  });

  await test('models: the tool lists each CLI; the list a session reports replaces the probed one; it is kept in a file', async () => {
    const file = path.join(fs.mkdtempSync(path.join(tmp, 'm-')), 'agent-models.json');
    const models = new ModelCatalog({ file, probes: { codex: async () => CODEX_MODELS, claude: async () => null } });
    const env = setup({ models });
    const parent = env.coordinator();
    const all = await env.call(parent.id, 'models', {});
    assert.strictEqual(all.isError, false);
    assert.match(all.text, /codex:\n {2}gpt-6\.2-sol \(default; efforts: low, medium, high\)\n {2}gpt-6\.1-terra \(efforts: low, high\)/);
    assert.match(all.text, /claude: the CLI did not report its models/);
    // Claude reports its list when a session starts (the 'info' event every provider emits).
    env.sm.onProviderEvent(parent.id, { meta: {} }, { kind: 'info', ts: 1, models: [{ id: 'default', label: 'Default', resolved: 'claude-opus-5-5', efforts: ['low'] }, { id: 'haiku', resolved: 'claude-haiku-5-5', efforts: [] }] });
    const one = await env.call(parent.id, 'models', { agent: 'claude' });
    assert.match(one.text, /claude:\n {2}default \(default; = claude-opus-5-5; efforts: low\)\n {2}haiku \(= claude-haiku-5-5\)/);
    // A full id is accepted and sent as the CLI's own id; "default" means no model at all.
    const w = await delegate(env, parent, { agent: 'claude', model: 'claude-haiku-5-5' });
    assert.strictEqual(w.model, 'haiku');
    const d = await delegate(env, parent, { agent: 'claude', model: 'default' });
    assert.strictEqual(d.model, 'default');
    const again = new ModelCatalog({ file, probes: {} });
    assert.deepStrictEqual((await again.get('codex')).map((m) => m.id), ['gpt-6.2-sol', 'gpt-6.1-terra']);
    const worker = await delegate(env, parent, {});
    assert.strictEqual((await env.call(worker.id, 'models', {})).isError, true); // workers do not delegate
  });

  // ---- M1 -------------------------------------------------------------------------------------

  await test('the agents server: five tools for a coordinator, only message for a worker, none when off', async () => {
    const env = setup({ orchestration: { maxWorkers: 20 } });
    const parent = env.coordinator();
    const spec = await env.orch.agentsServerSpec(parent.id);
    assert.deepStrictEqual(spec.tools, ['delegate', 'message', 'status', 'stop', 'models']);
    assert.strictEqual(spec.env.MW_AGENTS_TOOLS, 'delegate,message,status,stop,models');
    assert.strictEqual(spec.env.MW_AGENTS_AGENTS, 'claude,codex,gemini');
    assert.strictEqual(spec.env.MW_AGENTS_MAX, '8'); // clamped
    assert.match(spec.hint, /ToolSearch/);
    const worker = await delegate(env, parent, {});
    const w = await env.orch.agentsServerSpec(worker.id);
    assert.deepStrictEqual(w.tools, ['message']);
    assert.doesNotMatch(w.hint, /ToolSearch/); // codex lists MCP tools itself
    assert.deepStrictEqual(FakeProvider.of(worker.id).options.agentsServer.tools, ['message']);
    const gemini = env.sm.create({ provider: 'gemini', cwd: tmp, title: 'g' });
    assert.strictEqual(await env.orch.agentsServerSpec(gemini.id), null);
    env.settings.orchestration.enabled = false;
    assert.strictEqual(await env.orch.agentsServerSpec(parent.id), null);
    await env.sm.disposeAll();
  });

  await test('delegate starts a worker (preamble, inherited permission mode) and its report reaches the idle coordinator', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'Contar arquivos' });
    const d = worker.delegation;
    assert.strictEqual(d.parentId, parent.id);
    assert.strictEqual(d.taskId, worker.id.slice(0, 8));
    assert.strictEqual(d.status, 'running');
    assert.strictEqual(worker.provider, 'codex');
    assert.strictEqual(worker.permissionMode, 'acceptEdits');
    assert.strictEqual(worker.title, 'Contar arquivos');
    const first = texts(worker.id)[0];
    assert.match(first, /^You are a worker agent started by another agent/);
    assert.match(first, /Task:\nConte os arquivos \.txt$/);
    const shown = agentEvents(env, worker.id);
    assert.deepStrictEqual(shown[0].from, { sessionId: parent.id, title: 'Coordenador', provider: 'claude' });

    FakeProvider.of(worker.id).endTurn('Há 3 arquivos .txt.');
    assert.strictEqual(worker.delegation.status, 'completed');
    assert.strictEqual(worker.delegation.result.text, 'Há 3 arquivos .txt.');
    assert.strictEqual(worker.delegation.deliveredAt, null);
    assert.deepStrictEqual(texts(parent.id), []); // batched for 1.5 s
    await env.clock.advance(1500);
    assert.deepStrictEqual(texts(parent.id), [`[agent ${d.taskId} · codex · completed] Contar arquivos\nHá 3 arquivos .txt.`]);
    assert.ok(worker.delegation.deliveredAt > 0);
    const ev = agentEvents(env, parent.id);
    assert.strictEqual(ev.length, 1);
    assert.strictEqual(ev[0].from.sessionId, worker.id);
    await env.sm.disposeAll();
  });

  await test('a busy coordinator gets the report in its running turn (steer)', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, {});
    await env.sm.send(parent.id, 'continue trabalhando');
    FakeProvider.of(worker.id).endTurn('feito');
    await env.clock.advance(1500);
    const calls = FakeProvider.of(parent.id).calls.filter((c) => c[0] === 'send' || c[0] === 'steer');
    assert.deepStrictEqual(calls.map((c) => c[0]), ['send', 'steer']);
    assert.match(calls[1][1], /· completed\] .*\nfeito$/);
    await env.sm.disposeAll();
  });

  await test('the limit of active workers refuses delegate with a clear message', async () => {
    const env = setup({ orchestration: { maxWorkers: 1 } });
    const parent = env.coordinator();
    const a = await delegate(env, parent, { title: 'A' });
    const r = await env.call(parent.id, 'delegate', { agent: 'claude', prompt: 'outra' });
    assert.strictEqual(r.isError, true);
    assert.match(r.text, /^error: limit reached: 1 of 1 workers are active/);
    assert.ok(r.text.includes(a.delegation.taskId));
    FakeProvider.of(a.id).endTurn('ok');
    const b = await env.call(parent.id, 'delegate', { agent: 'claude', prompt: 'outra' });
    assert.strictEqual(b.isError, false);
    await env.sm.disposeAll();
  });

  await test('a worker cannot delegate, nor see status, nor message anyone but its coordinator', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, {});
    const r = await env.call(worker.id, 'delegate', { agent: 'claude', prompt: 'x' });
    assert.strictEqual(r.isError, true);
    assert.match(r.text, /workers cannot delegate/);
    assert.match((await env.call(worker.id, 'status')).text, /^error: status is for coordinators/);
    assert.match((await env.call(worker.id, 'message', { to: 'abc', text: 'oi' })).text, /^error: a worker can only message its coordinator/);
    assert.strictEqual([...env.sm.metas.values()].filter((m) => m.delegation).length, 1);
    await env.sm.disposeAll();
  });

  await test('status reports each worker effort and live context (usage and context events)', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { effort: 'high', title: 'Ctx' });
    const task = worker.delegation.taskId;
    // Nothing reported yet: effort shows, and no context claim is made.
    let st = await env.call(parent.id, 'status');
    assert.match(st.text, new RegExp(task + ' · codex · high · running'));
    assert.doesNotMatch(st.text, /context \d/);
    // A request-level usage (as the CLIs emit mid-turn) becomes the worker's context.
    FakeProvider.of(worker.id).event('usage', { scope: 'request', input: 12000, output: 300, contextUsed: 12300, contextWindow: 200000 });
    st = await env.call(parent.id, 'status');
    assert.match(st.text, /context 12\.3k\/200k \(6%\)/);
    const one = await env.call(parent.id, 'status', { task });
    assert.match(one.text, /codex[^\n]*· high · running/);
    assert.match(one.text, /^context 12\.3k\/200k \(6%\)$/m);
    // A /context-style breakdown refreshes the same reading.
    FakeProvider.of(worker.id).event('context', { total: 50000, max: 200000 });
    st = await env.call(parent.id, 'status', { task });
    assert.match(st.text, /^context 50k\/200k \(25%\)$/m);
    // A native subagent's usage (parentToolId) is not the worker's own window.
    FakeProvider.of(worker.id).event('usage', { scope: 'request', parentToolId: 'call1', contextUsed: 999, contextWindow: 200000 });
    st = await env.call(parent.id, 'status', { task });
    assert.match(st.text, /^context 50k\/200k \(25%\)$/m);
    // Without an explicit effort the worker runs on the CLI default, and status says so.
    const dflt = await delegate(env, parent, { title: 'Sem esforço' });
    const st2 = await env.call(parent.id, 'status');
    assert.match(st2.text, new RegExp(dflt.delegation.taskId + ' · codex · default effort · '));
    await env.sm.disposeAll();
  });

  await test('bad arguments and unknown agents or tasks are refused', async () => {
    const env = setup({ agents: ['claude', 'codex'] });
    const parent = env.coordinator();
    assert.match((await env.call(parent.id, 'delegate', { agent: 'gemini', prompt: 'x' })).text, /agent "gemini" is not available\. Available: claude, codex/);
    assert.match((await env.call(parent.id, 'delegate', { agent: 'claude', prompt: '  ' })).text, /prompt is required/);
    assert.match((await env.call(parent.id, 'delegate', { agent: 'claude', prompt: 'x', model: 'a b; rm' })).text, /invalid model/);
    assert.match((await env.call(parent.id, 'message', { to: 'nada', text: 'x' })).text, /unknown task "nada"\. You have no workers/);
    assert.match((await env.call('nope', 'status')).text, /not known/);
    env.settings.orchestration.enabled = false;
    assert.match((await env.call(parent.id, 'delegate', { agent: 'claude', prompt: 'x' })).text, /turned off/);
    await env.sm.disposeAll();
  });

  await test('message resumes a finished worker with its context and brings a second report', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'T' });
    FakeProvider.of(worker.id).endTurn('primeiro');
    await env.clock.advance(1500);
    const r = await env.call(parent.id, 'message', { to: worker.delegation.taskId, text: 'agora conte os .md' });
    assert.strictEqual(r.isError, false);
    assert.match(r.text, /resumes with its whole context/);
    assert.strictEqual(worker.delegation.status, 'running');
    assert.strictEqual(worker.delegation.runs, 2);
    await env.clock.advance(0);
    assert.strictEqual(texts(worker.id).pop(), '[from coordinator] agora conte os .md');
    assert.strictEqual(FakeProvider.instances.filter((p) => p.meta.id === worker.id).length, 1); // same process, same context
    FakeProvider.of(worker.id).endTurn('segundo');
    await env.clock.advance(1500);
    const got = texts(parent.id);
    assert.strictEqual(got.length, 2);
    assert.match(got[1], /· completed\] T\nsegundo$/);
    await env.sm.disposeAll();
  });

  await test('message to a working worker joins its turn and does not count as a new run', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, {});
    await env.call(parent.id, 'message', { to: worker.delegation.taskId, text: 'use só a pasta src' });
    await env.clock.advance(0);
    const last = FakeProvider.of(worker.id).calls.pop();
    assert.deepStrictEqual(last, ['steer', '[from coordinator] use só a pasta src']);
    assert.strictEqual(worker.delegation.runs, 1);
    await env.sm.disposeAll();
  });

  await test('a message that misses the end of the turn starts a new run, and its answer is reported', async () => {
    const env = setup();
    const parent = env.coordinator();
    // Claude Code: the steer is accepted, and the CLI says later when it was read.
    const worker = await delegate(env, parent, { agent: 'claude', title: 'T' });
    const cli = FakeProvider.of(worker.id);
    const ids = [];
    cli.steer = async (_text, _files, messageId) => { ids.push(messageId); return { mode: 'steered', awaitingDelivery: true }; };
    const say = (text) => env.call(parent.id, 'message', { to: worker.delegation.taskId, text });
    await say('lida neste turno');
    await env.clock.advance(0);
    cli.event('user.delivered', { messageId: ids[0] });
    await say('chegou tarde');
    await env.clock.advance(0);
    cli.endTurn('primeiro');
    await env.clock.advance(1500);
    assert.strictEqual(worker.delegation.status, 'completed');
    // The CLI runs the message as a turn of its own.
    cli.busy = true;
    cli.event('turn.start', { turnId: 'x2', external: true });
    cli.event('user.delivered', { messageId: ids[1] });
    assert.strictEqual(worker.delegation.status, 'running');
    assert.strictEqual(worker.delegation.runs, 2);
    cli.endTurn('segundo');
    await env.clock.advance(1500);
    assert.match(texts(parent.id).pop(), /· completed\] T\nsegundo$/);
    // The user writes in the worker's own chat: nobody else's business.
    const reports = texts(parent.id).length;
    await env.sm.send(worker.id, 'só entre nós');
    assert.strictEqual(worker.delegation.status, 'completed');
    cli.endTurn('certo');
    await env.clock.advance(1500);
    assert.strictEqual(texts(parent.id).length, reports);
    await env.sm.disposeAll();
  });

  await test('a message held until the turn ends (CLI without steer) is answered with a report too', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { agent: 'gemini', title: 'G' });
    await env.call(parent.id, 'message', { to: worker.delegation.taskId, text: 'mais isto' });
    await env.clock.advance(0);
    FakeProvider.of(worker.id).endTurn('primeiro');
    await env.clock.advance(1500);
    assert.strictEqual(texts(worker.id).pop(), '[from coordinator] mais isto');
    assert.strictEqual(worker.delegation.status, 'running');
    FakeProvider.of(worker.id).endTurn('segundo');
    await env.clock.advance(1500);
    assert.match(texts(parent.id).pop(), /· completed\] G\nsegundo$/);
    await env.sm.disposeAll();
  });

  await test('a worker asks its coordinator with message(to="parent")', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'Pergunta' });
    const r = await env.call(worker.id, 'message', { to: 'parent', text: 'Qual pasta?' });
    assert.strictEqual(r.isError, false);
    await env.clock.advance(1500);
    assert.deepStrictEqual(texts(parent.id), [`[agent ${worker.delegation.taskId} · codex · message] Pergunta\nQual pasta?`]);
    assert.strictEqual(worker.delegation.status, 'running');
    await env.sm.disposeAll();
  });

  await test('stop by the coordinator interrupts the worker and sends no report', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, {});
    const r = await env.call(parent.id, 'stop', { task: worker.delegation.taskId });
    assert.strictEqual(r.isError, false);
    assert.ok(FakeProvider.of(worker.id).calls.some((c) => c[0] === 'interrupt'));
    assert.strictEqual(worker.delegation.status, 'stopped');
    assert.ok(worker.delegation.deliveredAt > 0);
    await env.clock.advance(5000);
    assert.deepStrictEqual(texts(parent.id), []);
    assert.match((await env.call(parent.id, 'stop', { task: worker.delegation.taskId })).text, /is not running \(stopped\)/);
    await env.sm.disposeAll();
  });

  await test('a failure to start the worker is reported as failed', async () => {
    const env = setup();
    const parent = env.coordinator();
    FakeProvider.plan.falha = { startError: 'codex sem login' };
    const worker = await delegate(env, parent, { title: 'falha' });
    await env.clock.advance(0);
    assert.strictEqual(worker.delegation.status, 'failed');
    assert.strictEqual(worker.delegation.result.isError, true);
    await env.clock.advance(1500);
    assert.match(texts(parent.id)[0], /· failed\] falha\nThe worker could not start: codex sem login/);
    await env.sm.disposeAll();
  });

  await test('reports that end close together reach the coordinator as one message', async () => {
    const env = setup();
    const parent = env.coordinator();
    const a = await delegate(env, parent, { title: 'A' });
    const b = await delegate(env, parent, { agent: 'claude', title: 'B' });
    FakeProvider.of(a.id).endTurn('resultado A');
    await env.clock.advance(700);
    FakeProvider.of(b.id).endTurn('resultado B');
    await env.clock.advance(1500);
    const got = texts(parent.id);
    assert.strictEqual(got.length, 1);
    assert.match(got[0], /· codex · completed\] A\nresultado A\n\n\[agent .* · claude · completed\] B\nresultado B$/);
    const ev = agentEvents(env, parent.id);
    assert.strictEqual(ev.length, 1);
    assert.strictEqual(ev[0].from.sessionId, null);
    assert.strictEqual(ev[0].from.title, 'A, B');
    assert.ok(a.delegation.deliveredAt > 0 && b.delegation.deliveredAt > 0);
    await env.sm.disposeAll();
  });

  await test('a long report is cut at 6000 characters; status full=true gives it whole', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, {});
    const long = 'x'.repeat(7000);
    FakeProvider.of(worker.id).endTurn(long);
    await env.clock.advance(1500);
    const task = worker.delegation.taskId;
    assert.ok(texts(parent.id)[0].endsWith(`(truncated: call status with task="${task}" and full=true for the whole text)`));
    assert.ok(!texts(parent.id)[0].includes(long));
    const full = await env.call(parent.id, 'status', { task, full: true });
    assert.ok(full.text.includes(long));
    const list = await env.call(parent.id, 'status');
    assert.match(list.text, new RegExp(`^${task} · codex · default effort · completed · `));
    await env.sm.disposeAll();
  });

  await test('only the last top-level text is the report (not tool texts, not plans)', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, {});
    const p = FakeProvider.of(worker.id);
    p.event('block.start', { blockId: 'x1', blockType: 'text' });
    p.event('block.end', { blockId: 'x1', text: 'Vou olhar os arquivos.' });
    p.event('block.start', { blockId: 'x2', blockType: 'text', parentToolId: 'tool1' });
    p.event('block.end', { blockId: 'x2', text: 'texto de um subagente' });
    p.event('block.start', { blockId: 'x3', blockType: 'text', label: 'plano' });
    p.event('block.end', { blockId: 'x3', text: '1. ler 2. contar' });
    p.endTurn(null);
    assert.strictEqual(worker.delegation.result.text, 'Vou olhar os arquivos.');
    await env.sm.disposeAll();
  });

  // ---- M3 -------------------------------------------------------------------------------------

  await test('a worker waiting for the user for 60 s is reported once; answered, it runs again', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'Apagar' });
    FakeProvider.of(worker.id).event('permission', { requestId: 'r1', toolName: 'Bash', title: 'Bash: rm -rf build' });
    assert.strictEqual(worker.delegation.status, 'waiting');
    await env.clock.advance(59 * 1000);
    assert.deepStrictEqual(texts(parent.id), []);
    await env.clock.advance(1000 + 1500);
    assert.deepStrictEqual(texts(parent.id), [`[agent ${worker.delegation.taskId} · codex · waiting for the user] Apagar\nIt waits for the user to answer: Bash: rm -rf build. Its report follows when it goes on.`]);
    await env.clock.advance(5 * 60 * 1000);
    assert.strictEqual(texts(parent.id).length, 1); // once per wait
    FakeProvider.of(worker.id).event('permission.resolved', { requestId: 'r1' });
    assert.strictEqual(worker.delegation.status, 'running');
    // An ask_user question is a wait too, over when it is answered.
    env.sm.uiRequest({ requestId: 'u1', sessionId: worker.id, tool: 'ask_user', title: 'Qual ambiente?' });
    assert.strictEqual(worker.delegation.status, 'waiting');
    env.sm.uiResolve('u1', { status: 'submitted', answers: {} });
    assert.strictEqual(worker.delegation.status, 'running');
    await env.clock.advance(2 * 60 * 1000);
    assert.strictEqual(texts(parent.id).length, 1);
    await env.sm.disposeAll();
  });

  await test('the usage limit ends the run as limit, with when it resets', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'L' });
    const resetsAt = new Date(2026, 11, 8, 15, 30).getTime();
    FakeProvider.of(worker.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt } });
    assert.strictEqual(worker.delegation.status, 'limit');
    await env.clock.advance(1500);
    assert.match(texts(parent.id)[0], /· codex · usage limit reached, resets 2026-12-08 15:30\] L\nThe turn was refused by the usage limit/);
    await env.sm.disposeAll();
  });

  await test('a worker stopped by the usage limit resumes on its own after the reset, and the coordinator is told so', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'L' });
    const resetsAt = env.clock.now() + 2 * 60 * 60 * 1000;
    FakeProvider.of(worker.id).endTurn('metade feita', { isError: true, error: 'limit', limitReached: { resetsAt } });
    assert.strictEqual(worker.delegation.status, 'limit');
    assert.strictEqual(worker.delegation.resumeAt, resetsAt + 60 * 1000);
    await env.clock.advance(1500);
    const report = texts(parent.id)[0];
    assert.match(report, /Last message:\nmetade feita/);
    assert.match(report, new RegExp(`It resumes on its own at .* To cancel that, call stop with task="${worker.delegation.taskId}"`));
    const st = await env.call(parent.id, 'status', {});
    assert.match(st.text, /limit \(resumes on its own at /);
    await env.clock.advance(2 * 60 * 60 * 1000);
    assert.strictEqual(worker.delegation.status, 'limit'); // not before the grace
    assert.ok(!env.sm.providers.has(worker.id)); // its idle process was closed meanwhile
    await env.clock.advance(60 * 1000);
    assert.strictEqual(texts(worker.id).pop(), RESUME_TEXT); // a new process, with the session resumed
    assert.strictEqual(worker.delegation.status, 'running');
    assert.strictEqual(worker.delegation.runs, 2);
    assert.strictEqual(worker.delegation.resumeAt, undefined);
    assert.strictEqual(worker.delegation.autoResumes, 1);
    FakeProvider.of(worker.id).endTurn('tudo feito');
    await env.clock.advance(1500);
    assert.match(texts(parent.id).pop(), /· codex · completed\] L\ntudo feito/);
    assert.strictEqual(worker.delegation.autoResumes, undefined);
    await env.sm.disposeAll();
  });

  await test('stop cancels the automatic resume; without a reset time there is none', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'L' });
    FakeProvider.of(worker.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt: env.clock.now() + 1000 } });
    const r = await env.call(parent.id, 'stop', { task: worker.delegation.taskId });
    assert.match(r.text, /Canceled the automatic resume/);
    assert.strictEqual(worker.delegation.resumeAt, undefined);
    const sent = texts(worker.id).length;
    await env.clock.advance(10 * 60 * 1000);
    assert.strictEqual(texts(worker.id).length, sent);
    assert.strictEqual(worker.delegation.status, 'limit');
    // The coordinator can still resume it by hand.
    const m = await env.call(parent.id, 'message', { to: worker.delegation.taskId, text: 'continue' });
    assert.match(m.text, /resumes with its whole context/);
    assert.strictEqual(worker.delegation.status, 'running');

    const other = await delegate(env, parent, { title: 'M' });
    FakeProvider.of(other.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt: null } });
    assert.strictEqual(other.delegation.resumeAt, undefined);
    await env.clock.advance(1500);
    assert.match(texts(parent.id).pop(), /M\nThe turn was refused[\s\S]*The reset time is unknown, so it is not resumed on its own/);
    await env.sm.disposeAll();
  });

  await test('the user canceling the resume in the app tells the coordinator', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'L' });
    FakeProvider.of(worker.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt: env.clock.now() + 1000 } });
    await env.clock.advance(1500);
    assert.strictEqual(await env.orch.userStop(worker.id), true);
    assert.strictEqual(worker.delegation.resumeAt, undefined);
    await env.clock.advance(1500);
    assert.match(texts(parent.id).pop(), /stopped by the user\] L\nThe user canceled the automatic resume/);
    assert.strictEqual(await env.orch.userStop(worker.id), false);
    await env.sm.disposeAll();
  });

  await test('the user continuing a limited worker in its own chat cancels the automatic resume', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'L' });
    FakeProvider.of(worker.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt: env.clock.now() + 1000 } });
    await env.clock.advance(1500);
    await env.sm.send(worker.id, 'continua');
    await env.clock.advance(0);
    assert.strictEqual(worker.delegation.resumeAt, undefined);
    FakeProvider.of(worker.id).endTurn('ok');
    await env.clock.advance(10 * 60 * 1000);
    assert.ok(!texts(worker.id).includes(RESUME_TEXT));
    await env.sm.disposeAll();
  });

  await test('a coordinator out of quota: reports are held as pending and join its next turn', async () => {
    const env = setup();
    const parent = env.coordinator();
    const a = await delegate(env, parent, { title: 'A' });
    const b = await delegate(env, parent, { title: 'B' });
    FakeProvider.of(a.id).endTurn('resultado A');
    await env.clock.advance(1500);
    assert.match(texts(parent.id)[0], /completed\] A\nresultado A/);
    // The turn the report opened is refused by the coordinator's own limit.
    FakeProvider.of(parent.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt: env.clock.now() + 3600e3 } });
    await env.clock.advance(0);
    assert.strictEqual(a.delegation.deliveredAt, null);
    // A report that ends meanwhile is not sent (it would be refused too).
    FakeProvider.of(b.id).endTurn('resultado B');
    await env.clock.advance(1500);
    assert.strictEqual(texts(parent.id).length, 1);
    assert.strictEqual(b.delegation.deliveredAt, null);
    // Its next turn (the user's here; or its automatic resume) brings both.
    await env.sm.send(parent.id, 'e aí?');
    await env.clock.advance(1500);
    const got = texts(parent.id);
    assert.strictEqual(got[1], 'e aí?');
    assert.strictEqual(got.length, 3);
    assert.match(got[2], /completed\] A\nresultado A/);
    assert.match(got[2], /completed\] B\nresultado B/);
    assert.ok(a.delegation.deliveredAt > 0 && b.delegation.deliveredAt > 0);
    await env.sm.disposeAll();
  });

  await test('after MAX_AUTO_RESUMES limits in a row the worker is not resumed on its own again', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'L' });
    for (let i = 0; i < MAX_AUTO_RESUMES; i++) {
      FakeProvider.of(worker.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt: env.clock.now() + 1000 } });
      assert.ok(worker.delegation.resumeAt, `resume ${i + 1}`);
      await env.clock.advance(2 * 60 * 1000);
      assert.strictEqual(worker.delegation.status, 'running');
    }
    FakeProvider.of(worker.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt: env.clock.now() + 1000 } });
    assert.strictEqual(worker.delegation.resumeAt, undefined);
    await env.clock.advance(1500);
    assert.match(texts(parent.id).pop(), new RegExp(`resumed on its own ${MAX_AUTO_RESUMES} times`));
    await env.sm.disposeAll();
  });

  await test('an automatic resume survives a restart and runs a little after startup', async () => {
    FakeProvider.reset();
    const first = setup({ userData: fs.mkdtempSync(path.join(tmp, 'u-')) });
    const parent = first.coordinator();
    const a = await delegate(first, parent, { title: 'A' });
    FakeProvider.of(a.id).endTurn(null, { isError: true, error: 'limit', limitReached: { resetsAt: first.clock.now() + 1000 } });
    await first.clock.advance(1500);
    first.orch.dispose();
    await first.sm.disposeAll();
    await tick(50);
    FakeProvider.reset();
    const env = setup({ userData: first.dir });
    env.orch.reconcile();
    const a2 = env.sm.metas.get(a.id);
    assert.ok(a2.delegation.resumeAt);
    assert.strictEqual(FakeProvider.instances.length, 0);
    await env.clock.advance(2 * 60 * 1000);
    assert.strictEqual(a2.delegation.status, 'running');
    assert.strictEqual(texts(a.id).pop(), RESUME_TEXT);
    await env.sm.disposeAll();
  });

  await test('the user stopping a worker (app button or its own chat) is reported as stopped by the user', async () => {
    const env = setup();
    const parent = env.coordinator();
    const a = await delegate(env, parent, { title: 'A' });
    assert.strictEqual(await env.orch.userStop(a.id), true);
    assert.strictEqual(a.delegation.status, 'stopped');
    assert.strictEqual(await env.orch.userStop(a.id), false);
    await env.clock.advance(1500);
    assert.match(texts(parent.id)[0], /· codex · stopped by the user\] A\n/);
    const b = await delegate(env, parent, { title: 'B' });
    await env.sm.interrupt(b.id);
    await env.clock.advance(1500);
    assert.match(texts(parent.id).pop(), /· codex · stopped by the user\] B\n/);
    await assert.rejects(env.orch.userStop(parent.id), /não foi delegada/);
    await env.sm.disposeAll();
  });

  await test('workspace worktree: the worker runs in its own checkout on agents/<slug>-<task>', async () => {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git('add', '-A');
    git('commit', '-qm', 'first');
    const env = setup({ worktrees: true });
    const parent = env.coordinator({ cwd: repo });
    const r = await env.call(parent.id, 'delegate', { agent: 'codex', prompt: 'Revise a.txt', title: 'Revisão de código', workspace: 'worktree' });
    assert.strictEqual(r.isError, false, r.text);
    const out = JSON.parse(r.text);
    assert.strictEqual(out.branch, `agents/revisao-de-codigo-${out.task}`);
    const worker = [...env.sm.metas.values()].find((m) => m.delegation && m.delegation.taskId === out.task);
    assert.strictEqual(worker.delegation.workspace, 'worktree');
    assert.strictEqual(worker.worktree.branch, out.branch);
    assert.strictEqual(path.resolve(worker.worktree.from).toLowerCase(), path.resolve(repo).toLowerCase());
    assert.ok(fs.existsSync(path.join(worker.cwd, 'a.txt')));
    assert.notStrictEqual(path.resolve(worker.cwd).toLowerCase(), path.resolve(repo).toLowerCase());
    assert.match(git('branch', '--list', out.branch), /agents\/revisao-de-codigo/);
    // Outside git: refused with a way out, nothing created.
    const plain = env.coordinator({ cwd: tmp });
    const bad = await env.call(plain.id, 'delegate', { agent: 'codex', prompt: 'x', workspace: 'worktree' });
    assert.strictEqual(bad.isError, true);
    assert.match(bad.text, /could not create the worktree .*Use workspace "shared"/);
    await env.sm.disposeAll();
  });

  // ---- M4 -------------------------------------------------------------------------------------

  await test('after a restart, running workers become interrupted and the coordinator gets every pending report in one message once ready', async () => {
    FakeProvider.reset();
    const first = setup({ userData: fs.mkdtempSync(path.join(tmp, 'u-')) });
    const parent = first.coordinator();
    const a = await delegate(first, parent, { title: 'A' });
    const b = await delegate(first, parent, { title: 'B' });
    FakeProvider.of(b.id).endTurn('resultado B'); // finished, but the app closes before it is delivered
    first.orch.dispose();
    await first.sm.disposeAll();
    await tick(50);

    FakeProvider.reset();
    const env = setup({ userData: first.dir });
    env.orch.reconcile();
    const a2 = env.sm.metas.get(a.id);
    const b2 = env.sm.metas.get(b.id);
    assert.strictEqual(a2.delegation.status, 'interrupted');
    assert.strictEqual(a2.delegation.note, 'app restarted');
    assert.strictEqual(a2.delegation.deliveredAt, null);
    assert.strictEqual(b2.delegation.status, 'completed');
    assert.strictEqual(b2.delegation.deliveredAt, null);
    assert.strictEqual(FakeProvider.instances.length, 0); // nothing started by the reconciliation
    await env.sm.ensureProvider(parent.id); // the user opens the coordinator
    await env.clock.advance(1500);
    const got = texts(parent.id);
    assert.strictEqual(got.length, 1);
    assert.match(got[0], /· codex · interrupted \(app restarted\)\] A\nThe app was closed while this worker was running/);
    assert.match(got[0], /· codex · completed\] B\nresultado B/);
    assert.ok(a2.delegation.deliveredAt > 0 && b2.delegation.deliveredAt > 0);
    await env.sm.disposeAll();
  });

  await test('the coordinator busy when ready gets pending reports when its turn ends', async () => {
    FakeProvider.reset();
    const first = setup({ userData: fs.mkdtempSync(path.join(tmp, 'u-')) });
    const parent = first.coordinator();
    const a = await delegate(first, parent, { title: 'A' });
    first.orch.dispose();
    await first.sm.disposeAll();
    await tick(50);
    FakeProvider.reset();
    const env = setup({ userData: first.dir });
    env.orch.reconcile();
    await env.sm.send(parent.id, 'oi'); // starts (ready), then busy with the user's turn
    await env.clock.advance(1500);
    assert.deepStrictEqual(texts(parent.id), ['oi']);
    FakeProvider.of(parent.id).endTurn('olá');
    await env.clock.advance(1500);
    assert.match(texts(parent.id)[1], /interrupted \(app restarted\)\] A/);
    assert.ok(env.sm.metas.get(a.id).delegation.deliveredAt > 0);
    await env.sm.disposeAll();
  });

  await test('a report held for a busy coordinator whose process is stopped is handed over when it is back', async () => {
    const env = setup();
    const parent = env.coordinator();
    FakeProvider.plan[parent.id] = { refuseSteer: true };
    const worker = await delegate(env, parent, { title: 'R' });
    await env.sm.send(parent.id, 'trabalho longo');
    FakeProvider.of(worker.id).endTurn('relatório R');
    await env.clock.advance(1500);
    const sends = () => FakeProvider.of(parent.id).calls.filter((c) => c[0] === 'send').map((c) => c[1]);
    assert.deepStrictEqual(sends(), ['trabalho longo']); // steer refused: held
    assert.ok(worker.delegation.deliveredAt > 0);
    await env.sm.stop(parent.id);
    assert.strictEqual(worker.delegation.deliveredAt, null);
    await env.sm.send(parent.id, 'voltei');
    await env.clock.advance(1500);
    FakeProvider.of(parent.id).endTurn('ok');
    await env.clock.advance(1500);
    const got = sends();
    assert.strictEqual(got.length, 2, JSON.stringify(got)); // 'voltei', then the report alone
    assert.match(got[1], /· codex · completed\] R\nrelatório R$/);
    assert.ok(worker.delegation.deliveredAt > 0);
    await env.sm.disposeAll();
  });

  await test('a worker idle for 10 min after its report is delivered has its process closed', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, {});
    FakeProvider.of(worker.id).endTurn('pronto');
    await env.clock.advance(1500);
    await env.clock.advance(9 * 60 * 1000);
    assert.ok(env.sm.providers.has(worker.id));
    await env.clock.advance(60 * 1000 + 100);
    assert.strictEqual(env.sm.providers.has(worker.id), false);
    assert.strictEqual(FakeProvider.of(worker.id).disposed, true);
    // message brings it back (a new process resuming the conversation).
    await env.call(parent.id, 'message', { to: worker.delegation.taskId, text: 'mais uma' });
    await env.clock.advance(0);
    assert.ok(env.sm.providers.has(worker.id));
    assert.strictEqual(worker.delegation.status, 'running');
    await env.sm.disposeAll();
  });

  await test('stopping a busy worker\'s process is a stop by the user, not a failure', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'P' });
    await env.sm.stop(worker.id);
    assert.strictEqual(worker.delegation.status, 'stopped');
    await env.clock.advance(1500);
    assert.match(texts(parent.id)[0], /· codex · stopped by the user\] P\n/);
    await env.sm.disposeAll();
  });

  await test('stopping a process that says nothing more still ends the run', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'Mudo' });
    FakeProvider.of(worker.id).dispose = async () => {};
    await env.sm.stop(worker.id);
    assert.strictEqual(worker.delegation.status, 'stopped');
    FakeProvider.of(worker.id).event('turn.end', { turnId: 't1', isError: true, error: 'atrasado' });
    await env.clock.advance(1500);
    assert.strictEqual(texts(parent.id).length, 1);
    assert.match(texts(parent.id)[0], /stopped by the user\] Mudo/);
    await env.sm.disposeAll();
  });

  await test('deleting a running worker tells its coordinator, once', async () => {
    const env = setup();
    const parent = env.coordinator();
    const worker = await delegate(env, parent, { title: 'Apagado' });
    const task = worker.delegation.taskId;
    await env.sm.remove(worker.id);
    await env.clock.advance(1500);
    const got = texts(parent.id);
    assert.strictEqual(got.length, 1, JSON.stringify(got));
    assert.strictEqual(got[0], `[agent ${task} · codex · stopped by the user] Apagado\nThe user deleted this worker's session.`);
    const ev = agentEvents(env, parent.id);
    assert.strictEqual(ev[0].from.sessionId, null); // nothing to open any more
    assert.strictEqual(ev[0].from.title, 'Apagado');
    await env.sm.disposeAll();
  });

  await test('deleting the coordinator stops its workers and unlinks them', async () => {
    const env = setup();
    const parent = env.coordinator();
    const a = await delegate(env, parent, {});
    const b = await delegate(env, parent, {});
    FakeProvider.of(b.id).endTurn('feito');
    await env.sm.remove(parent.id);
    await env.clock.advance(1500);
    assert.strictEqual(a.delegation.parentId, null);
    assert.strictEqual(a.delegation.status, 'stopped');
    assert.strictEqual(b.delegation.parentId, null);
    assert.strictEqual(b.delegation.status, 'completed');
    assert.ok(FakeProvider.of(a.id).calls.some((c) => c[0] === 'interrupt'));
    await env.sm.disposeAll();
  });

  console.log(`\n${passed} testes passaram${process.exitCode ? ', com falhas' : ''}`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* a file still held: the OS cleans the temp folder */ }
  setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
