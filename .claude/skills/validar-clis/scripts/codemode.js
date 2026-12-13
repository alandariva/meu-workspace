'use strict';
// Claude Code's Code Mode, through the app. Calls Haiku 5.5 only.
// Run: node .claude/skills/validar-clis/scripts/codemode.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');
const { harness, run } = require('./lib');

run(async () => {
  const h = await harness('codemode');
  const { sm, sleep, check, HAIKU, MARK } = h;
  const hist = require(h.R + 'history/claude-history');
  const { cleanEnv } = require(h.R + 'providers/base');
  const { ClaudeProvider } = require(h.R + 'providers/claude');
  const cwd = h.dir(`cwd-cm-${Date.now()}`);
  fs.writeFileSync(path.join(cwd, 'a.txt'), '17');
  fs.writeFileSync(path.join(cwd, 'b.txt'), '25');
  const mode = (id) => { const t = h.last(id, 'toolmode') || {}; return { requested: t.requested, effective: t.effective, overriddenBy: t.overriddenBy }; };
  const synthetic = (evs) => evs.filter((e) => e.kind === 'tool.start' && String(e.toolId).startsWith('toolu_cc_'));
  const transcript = async (id) => fs.readFileSync(await hist.findTranscriptFile(sm.metas.get(id).nativeId, cwd), 'utf8');
  const create = (extra) => sm.create({ provider: 'claude', cwd, model: HAIKU, ...extra }).id;
  // The CLI resumed outside the app, to see what it does with the setting the app would not send.
  const resume = (native, value) => {
    const r = cp.spawnSync(h.det.claude.path, ['-p', 'Reply with ok.', '--resume', native, '--fork-session', '--model', HAIKU,
      '--settings', JSON.stringify({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: value } }), '--output-format', 'stream-json', '--verbose'],
    { cwd, env: cleanEnv(), encoding: 'utf8', input: '', timeout: 120000 });
    const messages = r.stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
    const init = messages.find((m) => m.subtype === 'init');
    assert.ok(init, `sem system/init: ${(r.stderr + r.stdout).slice(-300)}`);
    return { init, messages };
  };

  // 'auto' permissions: in 'ask' mode the REPL waits for its script and never detaches.
  const code = create({ toolMode: 'code_only', permissionMode: 'auto' });
  await check('Code Mode aceito pelo Haiku 5.5: toolu_cc_*, repl-mode, ranByToolUseId, program.link', async () => {
    const r = await h.turn(code, 'Read a.txt and b.txt and reply with the sum of the two numbers, number only.');
    await sleep(3000);
    assert.match(r.text, /42/);
    assert.ok(synthetic(h.since(0, code)).length, `sem chamadas sintéticas: ${r.tools}`);
    const t = await transcript(code);
    const has = { replMode: t.includes('repl-mode'), repl: /"name":"REPL"/.test(t), ranBy: t.includes('ranByToolUseId'), hostHidden: t.includes('hostHiddenToolUseIds') };
    assert.ok(has.replMode && has.repl && has.ranBy, JSON.stringify(has));
    assert.ok(h.last(code, 'program.link')?.programs.length, 'sem program.link');
    return { ...mode(code), ...has };
  });

  const background = (label, script, marker, fails) => check(label, async () => {
    const i = h.events.length;
    await h.turn(code, `In the REPL tool, run exactly this code in one call, with no timeout parameter:\n${script}\nWait for it to finish (use Poll if needed), do not retry, then report briefly.`, 300000);
    await sleep(20000);
    const t = await transcript(code);
    const link = h.since(i, code).filter((e) => e.kind === 'program.link').pop();
    const p = link?.programs.find((x) => (x.code || '').includes('45000'));
    assert.ok(p, 'programa não encontrado (o modelo rodou outro código?)');
    const seen = { dispatched: t.includes('(dispatched #'), replEval: /kind=\\*"repl-eval/.test(t), virtualError: t.includes('repl-error-') };
    assert.ok(seen.dispatched && seen.replEval, `não desanexou: ${JSON.stringify(seen)}`);
    assert.strictEqual(!!p.isError, fails);
    assert.ok(String(p.output).includes(marker), String(p.output).slice(0, 120));
    assert.ok(!link.programs.some((x) => JSON.stringify(x).includes('repl-error-')), 'o REPL virtual virou execução');
    return seen;
  });
  await background('REPL em segundo plano: (dispatched) e repl-eval com o resultado',
    `const r = await $\`node -e "setTimeout(()=>console.log('LATE'+'-OK'),45000)" ${MARK}\`.text(); r`, 'LATE-OK', false);
  await background('REPL em segundo plano que falha: erro real, REPL virtual repl-error-* ignorado',
    `await $\`node -e "setTimeout(()=>0,45000)" ${MARK}\`; throw new Error("BOOM"+"-XYZ")`, 'BOOM-XYZ', true);

  await check('sessão de Code Mode retomada pelo app mantém o modo (mesmo pedindo Direto)', async () => {
    await sm.stop(code); await sm.update(code, { toolMode: 'direct' });
    const r = await h.turn(code, 'Read a.txt and reply with its content only.');
    assert.ok(!r.end.isError, r.end.error); assert.match(r.text, /17/);
    assert.ok(synthetic(r.evs).length, 'não seguiu em Code Mode');
    return mode(code);
  });
  await sm.stop(code);
  await check('retomada sem Code Mode, fora do app: o que o CLI faz (comparar com covers)', async () => {
    const { init, messages } = resume(sm.metas.get(code).nativeId, '0');
    const note = messages.find((m) => m.subtype === 'informational' && /code mode/i.test(m.content || ''));
    assert.ok(!init.tools.includes('REPL'), 'continuou com REPL');
    assert.ok(note, 'sem aviso system/informational');
    const notices = [];
    const p = new ClaudeProvider({ id: 't', provider: 'claude', cwd }, {});
    p.on('event', (e) => e.kind === 'notice' && notices.push(e.level));
    p.onMessage(note);
    assert.deepStrictEqual(notices, ['warn']);
    return note.content.slice(0, 140);
  });

  await check('sessão direta retomada com Code Mode pedido continua direta', async () => {
    const d = create({ toolMode: 'direct' });
    await h.turn(d, 'Reply with ok.'); await sm.stop(d);
    assert.ok(!resume(sm.metas.get(d).nativeId, '1').init.tools.includes('REPL'), 'ganhou REPL');
  });
  await h.done();
});
