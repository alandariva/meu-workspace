'use strict';
// Codex, through the app's adapter. One model (lib.js CODEX_MODEL), low effort.
// Run: node .claude/skills/validar-clis/scripts/codex.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { harness, run } = require('./lib');

run(async () => {
  const h = await harness('codex');
  const { sm, sleep, check, CODEX_MODEL, MARK } = h;
  const cwd = h.dir(`cwd-codex-${Date.now()}`);
  const exists = (f) => fs.existsSync(path.join(cwd, f));
  const create = (extra) => sm.create({ provider: 'codex', cwd, model: CODEX_MODEL, effort: 'low', ...extra }).id;
  const id = create({ title: 'validacao' });
  const prov = () => sm.providers.get(id);
  const nativeId = () => sm.metas.get(id).nativeId;
  const ASK_WORD = 'Which extra word did I ask you to include earlier? Reply with that word only.';

  await check('initialize, thread/start, turn/start, streaming', async () => {
    const r = await h.turn(id, 'What is 37*43? Answer with the number only.');
    assert.ok(!r.end.isError, r.end.error); assert.match(r.text, /1591/); assert.ok(r.evs.some((e) => e.kind === 'block.delta'));
    const i = h.last(id, 'info', (e) => e.nativeId);
    return { model: i.model, approval: i.approvalPolicy, stop: r.end.stopReason };
  });
  await check('account/read, rateLimits, uso/contexto, mcpServerStatus', async () => {
    await sm.refresh(id); await sleep(3000);
    const limits = h.last(id, 'limits'); const account = h.last(id, 'info', (e) => e.account); const mcp = h.last(id, 'info', (e) => e.mcpServers);
    assert.ok(limits, 'sem limits'); assert.ok(account, 'sem account'); assert.ok(mcp, 'sem mcp'); assert.ok(h.last(id, 'context') || h.last(id, 'usage'), 'sem uso');
    return { plan: account.account.plan, mcp: mcp.mcpServers.map((s) => `${s.name}:${s.status}`) };
  });
  await check('aprovação: permitir', async () => {
    h.setPolicy(() => 'allow'); const i = h.events.length;
    await h.turn(id, 'Create the file allow.txt containing ok in the current directory, then reply done.');
    const p = h.since(i, id).find((e) => e.kind === 'permission');
    assert.ok(p, 'sem pedido de aprovação'); assert.ok(exists('allow.txt'));
    return { tool: p.toolName, options: p.options.map((o) => o.id) };
  });
  await check('aprovação: negar', async () => {
    h.setPolicy(() => 'deny'); const i = h.events.length;
    await h.turn(id, 'Create the file deny.txt containing ok. If refused, do not retry or work around it; reply REFUSED.');
    assert.ok(h.since(i, id).some((e) => e.kind === 'permission'), 'sem pedido'); assert.ok(!exists('deny.txt'), 'criado apesar de negado');
  });
  h.setPolicy(() => 'allow');
  await check('turn/steer no turno em andamento, sem cancelar', async () => {
    const i = h.events.length;
    const tool = h.on(id, 'tool.start', 90000); const end = h.on(id, 'turn.end', 180000);
    await sm.send(id, `Run this command and wait for it: node -e "setTimeout(()=>console.log('finished'),12000)" ${MARK}\nThen reply with one short sentence.`);
    await tool; await sleep(2000);
    const r = await sm.steer(id, 'Also include the word BANANA in that sentence.', []);
    const e = await end; await sleep(1500);
    const evs = h.since(i, id);
    assert.strictEqual(r.mode, 'steered'); assert.match(h.textOf(evs).text, /BANANA/i);
    assert.strictEqual(evs.filter((x) => x.kind === 'turn.end').length, 1); assert.strictEqual(e.stopReason, 'completed');
  });
  await check('turn/interrupt', async () => {
    const tool = h.on(id, 'tool.start', 90000); const end = h.on(id, 'turn.end', 120000);
    await sm.send(id, `Run this command and wait for it to finish: node -e "setTimeout(()=>0,60000)" ${MARK}`);
    await tool; await sleep(3000); await sm.interrupt(id);
    assert.strictEqual((await end).stopReason, 'interrupted');
  });
  await check('itens brutos (thread/start): células exec com fim e agrupamento exato', async () => {
    const evs = h.since(0, id);
    const cells = evs.filter((e) => e.kind === 'tool.start' && e.category === 'program');
    const t = h.last(id, 'toolmode');
    assert.ok(cells.length, 'sem célula exec');
    assert.ok(cells.every((c) => evs.some((e) => e.kind === 'tool.end' && e.toolId === c.toolId)), 'célula sem fim');
    return { cells: cells.length, grouping: t.grouping, effective: t.effective, source: t.effectiveSource };
  });
  await check('thread/backgroundTerminals: list e terminate', async () => {
    const b = create({});
    const start = h.on(b, 'bg.start', 120000);
    await h.turn(b, `Using exec_command with a short yield_time_ms (not Start-Process, not &), start: node -e "setInterval(()=>{},1000)" ${MARK}\nLeave it running (do not poll, wait or kill it). Then reply done.`);
    const task = await start; await sleep(4000);
    const end = h.on(b, 'bg.end', 30000);
    await sm.action(b, 'stopTask', task.taskId);
    const status = (await end).status;
    await sm.stop(b);
    return status;
  });
  await check('account/usage/read com threadId (comparar threadUsage com covers)', async () => {
    const r = await prov().rpc('account/usage/read', { threadId: prov().threadId });
    return { keys: Object.keys(r), threadUsage: r.threadUsage };
  });
  await check('model/list (catálogo do app)', async () => {
    const list = await require(h.R + 'model-catalog').probeCodex(h.det.codex.path);
    assert.ok(list.some((m) => m.id === CODEX_MODEL), `${CODEX_MODEL} não está no catálogo: troque CODEX_MODEL em lib.js`);
    return list.map((m) => m.id);
  });
  await check('models_cache.json: tool_mode dos modelos', async () => {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const d = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    return { client: d.client_version, modes: [...new Set(d.models.map((m) => m.tool_mode))] };
  });
  const native = nativeId();
  await check('thread/resume: conversa mantida, modo lido do rollout, sem itens brutos', async () => {
    await sm.stop(id);
    const r = await h.turn(id, ASK_WORD);
    assert.match(r.text, /BANANA/i); assert.strictEqual(nativeId(), native);
    assert.strictEqual(prov().tm.rawEvents, false);
    return { effective: h.last(id, 'toolmode')?.effective };
  });
  await check('thread/fork', async () => {
    await sm.stop(id); sm.metas.get(id).forkOnResume = true;
    assert.match((await h.turn(id, ASK_WORD)).text, /BANANA/i);
    assert.notStrictEqual(nativeId(), native);
    assert.strictEqual(sm.metas.get(id).forkOnResume, false, 'continuaria criando forks');
  });
  await sm.stop(id);
  const catalog = require(h.R + 'history/codex-history').createCatalog({ codexPath: h.det.codex.path });
  await check('histórico: thread/list + thread/turns/list', async () => {
    const list = await catalog.listSessions({ folder: cwd });
    assert.ok(list.some((s) => s.nativeId === native), 'thread original não listada');
    const t = await catalog.loadTranscript({ nativeId: native, cwd });
    assert.ok(t.items.length); return { sessions: list.length, items: t.items.length };
  });
  await check('relocate: thread/resume { threadId, cwd } troca só o banco de estado', async () => {
    const other = h.dir(`cwd-codex-moved-${Date.now()}`);
    const same = (a, b) => String(a).replace(/^\\\\\?\\/, '').toLowerCase() === path.resolve(b).toLowerCase();
    const rollout = (await catalog.request('thread/read', { threadId: native })).thread.path;
    const settings = () => {
      const t = fs.readFileSync(rollout, 'utf8').trim().split('\n').map(JSON.parse).filter((l) => l.type === 'turn_context').pop().payload;
      return { approval: t.approval_policy, sandbox: t.sandbox_policy.type, model: t.model };
    };
    const before = settings();
    const { relocateCodex } = require(h.R + 'cli-relocate');
    const r = await relocateCodex([{ nativeId: native, cwd: other }], h.det.codex.path);
    assert.strictEqual(r.get(native).status, 'moved', JSON.stringify(r.get(native)));
    assert.ok(same((await catalog.request('thread/read', { threadId: native })).thread.cwd, other), 'thread/read não mudou');
    const db = (await catalog.request('thread/list', { useStateDbOnly: true, limit: 50 })).data.find((t) => t.id === native);
    assert.ok(db && same(db.cwd, other), 'banco de estado não mudou');
    assert.ok(same(JSON.parse(fs.readFileSync(rollout, 'utf8').split('\n')[0]).payload.cwd, cwd), 'session_meta mudou');
    assert.deepStrictEqual(settings(), before);
    return before;
  });
  catalog.close();
  await h.done();
});
