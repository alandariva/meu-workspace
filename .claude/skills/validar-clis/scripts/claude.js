'use strict';
// Claude Code protocol, through the app's adapter. Calls Haiku 5.5 only (spends a little quota;
// turns Remote Control on and off for a throwaway session).
// Run: node .claude/skills/validar-clis/scripts/claude.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const { harness, run } = require('./lib');

run(async () => {
  const h = await harness('claude'); const { sm, sleep, check, HAIKU, MARK } = h;
  const cwd = h.dir(`cwd-claude-${Date.now()}`);
  const id = sm.create({ provider: 'claude', cwd, model: 'haiku', title: 'validacao' }).id;
  const exists = (f) => fs.existsSync(path.join(cwd, f));
  const last = (k, pred) => h.last(id, k, pred);

  await check('initialize + 1º turno (streaming, thinking summarized)', async () => {
    const r = await h.turn(id, 'Think step by step: what is 37*43? Then answer with the number only.');
    assert.ok(!r.end.isError, r.end.error); assert.match(r.text, /1591/);
    const i = last('info', (e) => e.models);
    assert.ok(r.evs.some((e) => e.kind === 'block.delta'), 'sem deltas');
    return { version: i && i.version, models: i && i.models.map((m) => m.id), thinkingChars: r.thinking.length, stop: r.end.stopReason };
  });
  await check('get_context_usage / get_usage / mcp_status', async () => {
    await sm.refresh(id); await sleep(2000);
    const c = last('context'), l = last('limits', (e) => !e.partial);
    assert.ok(c, 'sem evento context'); assert.ok(l, 'sem evento limits');
    const m = last('info', (e) => e.mcpServers);
    return { context: JSON.stringify(c).slice(0, 400), limits: JSON.stringify(l.windows).slice(0, 300), mcp: m && m.mcpServers.map((x) => x.name + ':' + x.status) };
  });
  await check('permissão: permitir', async () => {
    h.setPolicy(() => 'allow'); const i = h.events.length;
    await h.turn(id, 'Use the Write tool to create the file allow.txt containing ok. Then reply done.');
    const p = h.since(i, id).find((e) => e.kind === 'permission');
    assert.ok(p, 'nenhum pedido de permissão'); assert.ok(exists('allow.txt'), 'arquivo não criado');
    return { tool: p.toolName, options: p.options.map((o) => o.id) };
  });
  await check('permissão: negar', async () => {
    h.setPolicy(() => 'deny'); const i = h.events.length;
    const r = await h.turn(id, 'Use the Write tool to create the file deny.txt containing ok. If it is refused, do not retry; reply REFUSED.');
    assert.ok(h.since(i, id).some((e) => e.kind === 'permission'), 'sem pedido'); assert.ok(!exists('deny.txt'), 'arquivo criado apesar da negação');
    return r.text.slice(0, 80);
  });
  h.setPolicy(() => 'allow');
  await check('set_permission_mode (acceptEdits)', async () => {
    await sm.update(id, { permissionMode: 'acceptEdits' }); await sleep(1000); const i = h.events.length;
    await h.turn(id, 'Use the Write tool to create the file auto.txt containing ok. Then reply done.');
    assert.ok(exists('auto.txt')); assert.ok(!h.since(i, id).some((e) => e.kind === 'permission'), 'ainda pediu permissão');
  });
  await check('Enviar agora (stdin durante o turno, mesmo turno)', async () => {
    h.setPolicy(() => 'allow'); const i = h.events.length; const uuid = crypto.randomUUID();
    const tool = h.wait((e) => e.sessionId === id && e.kind === 'tool.start', 60000, 'tool.start');
    const end = h.wait((e) => e.sessionId === id && e.kind === 'turn.end', 120000, 'turn.end');
    await sm.send(id, 'Run the shell command "sleep 8; echo finished" (foreground). When it returns, reply with one short sentence.');
    await tool; await sleep(2500);
    const r = await sm.steer(id, 'Also include the word BANANA in that sentence.', [], uuid);
    await end; await sleep(3000);
    const evs = h.since(i, id); const t = h.textOf(evs).text;
    assert.strictEqual(r.mode, 'steered'); assert.match(t, /BANANA/i);
    assert.strictEqual(evs.filter((e) => e.kind === 'turn.end').length, 1, 'turn.end != 1');
    assert.ok(evs.some((e) => e.kind === 'user.delivered' && e.messageId === uuid), 'sem confirmação de entrega');
  });
  await check('interrupt', async () => {
    const tool = h.wait((e) => e.sessionId === id && e.kind === 'tool.start', 60000, 'tool.start');
    const end = h.wait((e) => e.sessionId === id && e.kind === 'turn.end', 60000, 'turn.end');
    await sm.send(id, `Run this command in the foreground, not in the background: node -e "setTimeout(()=>0,60000)" ${MARK}\nThen reply done.`);
    await tool; await sleep(5000); const t0 = Date.now(); await sm.interrupt(id); const e = await end;
    assert.ok(Date.now() - t0 < 15000, 'demorou');
    await sleep(1500);
    assert.deepStrictEqual([e.stopReason, e.isError], ['interrupted', false], 'o app não marcou como interrompido (a ferramenta estava mesmo rodando?)');
    return { subtype: e.subtype };
  });
  await check('tarefa em background: bg.start, taskOutput, stop_task', async () => {
    const start = h.wait((e) => e.sessionId === id && e.kind === 'bg.start', 90000, 'bg.start');
    const r = await h.turn(id, 'Run the shell command "node -e \\"setTimeout(()=>0,180000)\\" ' + MARK + '" with run_in_background set to true. Do not wait for it. Reply done.');
    const b = await start;
    await sleep(1500);
    let out = null; try { out = await sm.action(id, 'taskOutput', b.taskId); } catch (e) { out = 'erro: ' + e.message; }
    const endBg = h.wait((e) => e.sessionId === id && (e.kind === 'bg.end' || (e.kind === 'bg.update' && e.status && e.status !== 'running')), 30000, 'bg.end');
    await sm.action(id, 'stopTask', b.taskId); const x = await endBg;
    return { task: b.taskType, output: JSON.stringify(out).slice(0, 150), final: x.status };
  });
  await sleep(4000);
  await check('set_model (alias -> id do mesmo Haiku) e janela de contexto relida', async () => {
    const i = h.events.length; await sm.update(id, { model: HAIKU }); await sleep(5000);
    const ctx = h.since(i, id).filter((e) => e.kind === 'context').pop();
    assert.ok(ctx, 'get_context_usage não respondeu depois do set_model');
    const r = await h.turn(id, 'Reply with the single word ok.');
    const u = r.evs.find((e) => e.kind === 'usage' && e.scope === 'turn');
    assert.strictEqual(u.model, HAIKU);
    return { janela: ctx.max, contextWindowDoResult: u.modelUsage[u.model]?.contextWindow };
  });
  await check('modelUsage cumulativo por processo', async () => {
    const out = [];
    for (const q of ['Reply ok.', 'Reply ok again.']) {
      const u = (await h.turn(id, q)).evs.find((e) => e.kind === 'usage' && e.scope === 'turn');
      out.push(u.modelUsage[u.model].outputTokens);
    }
    assert.ok(out[1] > out[0]); return { acumulado: out };
  });
  await check('effort: reinicia com --resume e mantém a conversa', async () => {
    await sm.update(id, { effort: 'low' });
    const r = await h.turn(id, 'Which extra word did I ask you to include earlier? Reply with that word only.');
    assert.match(r.text, /BANANA/i); return { nativeId: sm.metas.get(id).nativeId };
  });
  await check('Remote Control liga/desliga', async () => {
    const i = h.events.length; const on = await sm.action(id, 'remoteControl', true); await sleep(6000);
    const states = h.since(i, id).filter((e) => e.kind === 'remote').map((e) => e.state);
    assert.ok(on.url, 'sem session_url'); assert.ok(on.bridgeSessionId, 'sem bridge_session_id');
    const off = await sm.action(id, 'remoteControl', false);
    assert.strictEqual(off.enabled, false);
    return { states, hasUrl: !!on.url };
  });
  await check('--fork-session', async () => {
    const before = sm.metas.get(id).nativeId;
    await sm.stop(id); sm.metas.get(id).forkOnResume = true;
    const r = await h.turn(id, 'Which extra word did I ask you to include earlier? Reply with that word only.');
    const after = sm.metas.get(id).nativeId;
    assert.notStrictEqual(after, before); assert.match(r.text, /BANANA/i);
    assert.strictEqual(sm.metas.get(id).forkOnResume, false, 'continuaria criando forks');
    return { before, after };
  });
  const native = sm.metas.get(id).nativeId;
  await sm.stop(id);
  const hist = require(h.R + 'history/claude-history');
  await check('histórico: listSessions + loadTranscript', async () => {
    const list = await hist.listSessions({ folder: cwd, limit: 20 });
    assert.ok(list.some((x) => x.nativeId === native), 'sessão não listada');
    const t = await hist.loadTranscript({ nativeId: native, cwd });
    assert.ok(t.items.length > 0); return { sessions: list.length, items: t.items.length };
  });
  const other = h.dir(`cwd-other-${Date.now()}`);
  const oldFile = await hist.findTranscriptFile(native, cwd);
  await check('--resume a partir de outro cwd (transcript fica na pasta antiga, cwd novo)', async () => {
    sm.metas.get(id).cwd = other;
    const r = await h.turn(id, 'Which extra word did I ask you to include earlier? Reply with that word only.');
    assert.match(r.text, /BANANA/i); assert.strictEqual(sm.metas.get(id).nativeId, native, 'id mudou');
    const lines = fs.readFileSync(oldFile, 'utf8').trim().split('\n').map(JSON.parse);
    const lastCwd = [...lines].reverse().find((l) => l.cwd).cwd;
    assert.strictEqual(path.resolve(lastCwd).toLowerCase(), path.resolve(other).toLowerCase());
  });
  await sm.stop(id);
  await check('transcript movido + linha "relocated": --resume continua no arquivo movido', async () => {
    const third = h.dir(`cwd-third-${Date.now()}`);
    const { relocateClaude } = require(h.R + 'cli-relocate');
    await sleep(6000);
    const rr = await relocateClaude(native, third, { oldCwd: cwd });
    assert.strictEqual(rr.status, 'moved', JSON.stringify(rr));
    const dest = path.join(hist.projectsDir(), hist.encodeProjectPath(path.resolve(third)), native + '.jsonl');
    const size = fs.statSync(dest).size;
    sm.metas.get(id).cwd = third;
    const r = await h.turn(id, 'Which extra word did I ask you to include earlier? Reply with that word only.');
    await sm.stop(id);
    assert.match(r.text, /BANANA/i); assert.ok(fs.statSync(dest).size > size, 'arquivo movido não cresceu');
    assert.ok(!fs.existsSync(oldFile), 'recriou na pasta antiga');
  });
  await check('--resume com a pasta original renomeada', async () => {
    const a = h.dir(`cwd-ren-${Date.now()}`);
    const s = sm.create({ provider: 'claude', cwd: a, model: HAIKU }).id;
    await h.turn(s, 'Remember the word KIWI. Reply ok.'); await sm.stop(s); await sleep(5000);
    const n = sm.metas.get(s).nativeId; const f = await hist.findTranscriptFile(n, a);
    fs.renameSync(a, `${a}-renomeada`); sm.metas.get(s).cwd = `${a}-renomeada`;
    const r = await h.turn(s, 'Which word did I ask you to remember? Reply with it only.');
    assert.match(r.text, /KIWI/i); assert.strictEqual(sm.metas.get(s).nativeId, n);
    assert.strictEqual(await hist.findTranscriptFile(n, a), f);
  });
  await h.done();
});
