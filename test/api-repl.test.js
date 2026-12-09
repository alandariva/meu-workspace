'use strict';
// Code Mode for API sessions: pi's codemode extension (@earendil-works/pi-codemode, a QuickJS
// sandbox) turned on by the app in the pi host. The model writes JavaScript that calls the
// session's tools (tools.read, tools.write…) and returns a filtered result. Covers the tool-mode
// mapping, hybrid and code-only sessions, the permission gate for calls made from a script, and
// switching modes mid-session, against a fake Anthropic API (test/pi-fakes.js).
// Run with: npm run check
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const toolModes = require('../src/main/tool-modes');
const apiMode = require('../src/main/tool-modes/api');
const F = require('./pi-fakes');

const { kinds, waitFor, turn, anthropicToolTurn, anthropicText, toolNames } = F;
const { test, done } = F.runner();
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mw-pi-code-')));
const work = F.workspace(tmp);
const makeProvider = F.providerFactory(tmp, work);

(async () => {
  const api = await F.modelServer();
  const agent = { id: 'ag1', name: 'Claude API', kind: 'anthropic', baseUrl: api.base, apiKey: 'sk-ant-test', model: 'claude-test' };

  console.log('modo de execução de ferramentas (tool-modes/api.js)');
  await test('automático e direto = ferramentas diretas; híbrido e somente código = codemode', () => {
    assert.strictEqual(apiMode.effectiveFor('auto'), 'direct');
    assert.strictEqual(apiMode.effectiveFor('direct'), 'direct');
    assert.strictEqual(apiMode.effectiveFor('hybrid'), 'hybrid');
    assert.strictEqual(apiMode.effectiveFor('code_only'), 'code_only');
    assert.match(apiMode.MECHANISM, /pi-codemode/);
    for (const m of ['auto', 'direct', 'hybrid', 'code_only']) assert.ok(toolModes.isMode(m), m);
  });

  console.log('codemode no pi');
  await test('híbrido: codemode junto das ferramentas; chamadas do script são filhas dele e o resultado volta ao modelo', async () => {
    const h = makeProvider(agent, { toolMode: 'hybrid', permissionMode: 'ask' });
    await h.p.start();
    const code = "const t = await tools.read({ path: 'hello.txt' }); return t.includes('dois') ? 'ACHEI' : 'nada';";
    api.script = [anthropicToolTurn('toolu_c', 'codemode', { code }), anthropicText('Achei.')];
    api.requests.length = 0;
    const end = await turn(h.p, h.events, 'procure dois com um script');
    assert.ok(!end.isError, end.error);
    const names = toolNames(api.requests[0].body);
    assert.ok(names.includes('codemode') && names.includes('read'), names.join(','));
    const program = kinds(h.events, 'tool.start').filter((e) => e.toolId === 'toolu_c').pop();
    assert.strictEqual(program.category, 'program');
    assert.match(program.title, /^codemode: const t = await tools\.read/);
    const child = kinds(h.events, 'tool.start').find((e) => e.parentToolId === 'toolu_c');
    assert.ok(child && child.name === 'read', JSON.stringify(child));
    assert.ok(kinds(h.events, 'tool.end').some((e) => e.toolId === child.toolId && !e.isError));
    const out = kinds(h.events, 'tool.end').find((e) => e.toolId === 'toolu_c');
    assert.ok(out && !out.isError && /ACHEI/.test(out.output), out && out.output);
    assert.match(JSON.stringify(api.requests[1].body.messages), /ACHEI/);
    assert.strictEqual(kinds(h.events, 'permission').length, 0, 'leitura não pede permissão');
    assert.strictEqual(kinds(h.events, 'toolmode').pop().effective, 'hybrid');
    await h.p.dispose();
  });
  await test('uma escrita feita pelo script passa pela mesma permissão; negada, o script recebe o erro', async () => {
    const h = makeProvider(agent, { toolMode: 'hybrid', permissionMode: 'ask' });
    await h.p.start();
    const code = "try { await tools.write({ path: 'via-script.txt', content: 'x' }); return 'GRAVOU'; } catch (e) { return 'ERRO: ' + e.message; }";
    api.script = [anthropicToolTurn('toolu_cw', 'codemode', { code }), anthropicText('Ok.')];
    const before = kinds(h.events, 'turn.end').length;
    await h.p.send('grave pelo script');
    await waitFor(() => kinds(h.events, 'permission').length > 0, 20000, 'permissão');
    const perm = kinds(h.events, 'permission')[0];
    assert.strictEqual(perm.toolName, 'write');
    await h.p.respondPermission(perm.requestId, { decision: 'deny' });
    await waitFor(() => kinds(h.events, 'turn.end').length > before, 20000, 'turn.end');
    assert.ok(!fs.existsSync(path.join(work, 'via-script.txt')));
    const out = kinds(h.events, 'tool.end').find((e) => e.toolId === 'toolu_cw');
    assert.ok(out && !/GRAVOU/.test(out.output), out && out.output);
    await h.p.dispose();
  });
  await test('modo plano: o script lê, mas não escreve', async () => {
    const h = makeProvider(agent, { toolMode: 'hybrid', permissionMode: 'plan' });
    await h.p.start();
    const code = "const t = await tools.read({ path: 'hello.txt' }); try { await tools.write({ path: 'plano-script.txt', content: t }); return 'GRAVOU'; } catch (e) { return 'BLOQUEADO: ' + e.message; }";
    api.script = [anthropicToolTurn('toolu_cp', 'codemode', { code }), anthropicText('Plano pronto.')];
    await turn(h.p, h.events, 'planeje');
    assert.strictEqual(kinds(h.events, 'permission').length, 0);
    assert.ok(!fs.existsSync(path.join(work, 'plano-script.txt')));
    const out = kinds(h.events, 'tool.end').find((e) => e.toolId === 'toolu_cp');
    assert.ok(out && /Modo plano/.test(out.output) && !/GRAVOU/.test(out.output), out && out.output);
    await h.p.dispose();
  });
  await test('somente Code Mode: o modelo só vê o codemode, e o script ainda alcança as ferramentas', async () => {
    const c = makeProvider(agent, { toolMode: 'code_only' });
    await c.p.start();
    const code = "return (await tools.read({ path: 'hello.txt' })).split('\\n').length;";
    api.script = [anthropicToolTurn('toolu_co', 'codemode', { code }), anthropicText('Três.')];
    api.requests.length = 0;
    await turn(c.p, c.events, 'conte as linhas');
    assert.deepStrictEqual(toolNames(api.requests[0].body), ['codemode']);
    const out = kinds(c.events, 'tool.end').find((e) => e.toolId === 'toolu_co');
    assert.ok(out && !out.isError && /3/.test(out.output), out && out.output);
    assert.strictEqual(kinds(c.events, 'toolmode').pop().effective, 'code_only');
    await c.p.dispose();
  });
  await test('trocar o modo no meio da sessão reinicia o pi com as ferramentas novas e mantém a conversa', async () => {
    const s = makeProvider(agent, { toolMode: 'direct' });
    await s.p.start();
    api.script = [anthropicText('Primeira.')];
    api.requests.length = 0;
    await turn(s.p, s.events, 'mensagem um');
    assert.ok(!toolNames(api.requests[0].body).includes('codemode'));
    const pid = s.p.proc.pid;
    await s.p.update({ toolMode: 'hybrid' });
    assert.notStrictEqual(s.p.proc.pid, pid);
    assert.strictEqual(kinds(s.events, 'toolmode').pop().effective, 'hybrid');
    api.script = [anthropicText('Segunda.')];
    api.requests.length = 0;
    await turn(s.p, s.events, 'mensagem dois');
    assert.ok(toolNames(api.requests[0].body).includes('codemode'));
    assert.match(JSON.stringify(api.requests[0].body.messages), /mensagem um/);
    const pid2 = s.p.proc.pid;
    await s.p.update({ toolMode: 'auto' }); // auto = direct for API: no change, no restart
    await s.p.update({ toolMode: 'direct' });
    assert.notStrictEqual(s.p.proc.pid, pid2);
    await s.p.dispose();
  });

  await makeProvider.disposeAll();
  await api.close();
  done();
})();
