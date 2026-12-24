'use strict';
// Knowledge base: frontmatter/markdown helpers, KbService writes (validation, dedup, ownership,
// tasks, atomic writes), the index, git history, the agent tool layer and the kb MCP server
// end to end (MCP stdio -> UI bridge -> KbService).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const fm = require('../src/main/kb/frontmatter');
const md = require('../src/main/kb/markdown');
const { KbService } = require('../src/main/kb/service');
const { KbHost } = require('../src/main/kb/host');
const { runTool } = require('../src/main/kb/tools');
const { UiBridge, KB_MCP_SCRIPT } = require('../src/main/ui-bridge');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-kb-'));
const read = (kb, rel) => fs.readFileSync(path.join(kb.dir, rel), 'utf8');

(async () => {
  console.log('frontmatter');
  await test('parses scalars, inline and block lists, links; keeps unknown YAML verbatim', () => {
    const src = '---\ntipo: pessoa\ntimes: [infra, "[[dados]]"]\ncuida_de:\n  - servidores\n  - VPN\nprojeto: [[x]]\naninhado:\n  a: 1\n---\n# Ana\n';
    const { entries, body } = fm.split(src);
    const o = fm.toObject(entries);
    assert.deepStrictEqual(o.times, ['infra', '[[dados]]']);
    assert.deepStrictEqual(o.cuida_de, ['servidores', 'VPN']);
    assert.strictEqual(o.projeto, '[[x]]');
    assert.strictEqual(o.aninhado, undefined);
    assert.strictEqual(body, '# Ana\n');
    fm.set(entries, 'papel', 'analista: infra');
    const out = fm.join(entries, body);
    assert.ok(out.includes('aninhado:\n  a: 1'), 'nested map kept');
    assert.ok(out.includes('papel: "analista: infra"'), 'value with ": " quoted');
    assert.deepStrictEqual(fm.toObject(fm.split(out).entries).papel, 'analista: infra');
  });
  await test('notes without frontmatter stay untouched', () => {
    const { entries, body } = fm.split('# Só texto\n\nolá');
    assert.strictEqual(entries, null);
    assert.strictEqual(fm.join(entries, body), '# Só texto\n\nolá');
  });
  await test('CRLF files keep CRLF', () => {
    const { entries, body, eol } = fm.split('---\r\ntipo: nota\r\n---\r\n# A\r\n');
    assert.strictEqual(eol, '\r\n');
    assert.strictEqual(fm.join(entries, body.replace(/\r\n/g, '\n'), eol), '---\r\ntipo: nota\r\n---\r\n# A\r\n');
  });

  console.log('markdown');
  await test('slugify folds accents and punctuation', () => assert.strictEqual(md.slugify('Solicitação de Usuário/Serviço!'), 'solicitacao-de-usuario-servico'));
  await test('sections: read, outline, append (list continues, new section created)', () => {
    let body = '# T\n\n## Passos\n\n- um\n- dois\n\n## Armadilhas\n\ntexto\n';
    assert.strictEqual(md.readSection(body, 'passos'), '## Passos\n\n- um\n- dois');
    body = md.appendToSection(body, 'Passos', '- três');
    assert.ok(body.includes('- dois\n- três\n\n## Armadilhas'), body);
    body = md.appendToSection(body, 'Histórico', 'novo');
    assert.ok(body.endsWith('## Histórico\n\nnovo\n'), body);
    assert.deepStrictEqual(md.outline(body).map((h) => h.title), ['T', 'Passos', 'Armadilhas', 'Histórico']);
  });
  await test('headings inside code fences are ignored', () => {
    assert.deepStrictEqual(md.headings('```\n# not\n```\n## yes').map((h) => h.title), ['yes']);
  });
  await test('wikilinks and tasks', () => {
    assert.deepStrictEqual(md.links('ver [[Ana Souza|Ana]] e [[procedimentos/Pedir VM#passos]]'), ['ana-souza', 'pedir-vm']);
    const [t] = md.tasks('- [ ] cobrar Ana 📅 2026-12-08 ^t-abc123');
    assert.deepStrictEqual([t.text, t.due, t.id, t.done], ['cobrar Ana', '2026-12-08', 't-abc123', false]);
    assert.strictEqual(md.setTaskDone('- [ ] x 📅 2026-12-08 ^t-1', true, '2026-12-09'), '- [x] x 📅 2026-12-08 ✅ 2026-12-09 ^t-1');
    assert.strictEqual(md.setTaskDone('- [x] x ✅ 2026-12-09 ^t-1', false, '2026-12-10'), '- [ ] x ^t-1');
  });

  console.log('KbService');
  const dir = path.join(tmp, 'vault');
  const sessions = { s1: { title: 'Ajustar build', provider: 'claude', project: { name: 'Meu Workspace' } }, s2: { title: 'Avulsa', provider: 'codex', project: null } };
  const kb = new KbService({ dir, sessionInfo: (id) => sessions[id] || null, commitDelayMs: 50, watch: false });
  await kb.open();
  const ia = { author: 'ia', sessionId: 's1' };

  await test('open creates the layout, KB.md and .gitignore', () => {
    for (const f of ['KB.md', '.gitignore', 'notas', 'pessoas', 'procedimentos', 'diario']) assert.ok(fs.existsSync(path.join(dir, f)), f);
    assert.ok(read(kb, '.gitignore').includes('.kb/'));
  });

  let r;
  await test('kb_note: folder and name from type + session project; fields filled by the app', async () => {
    r = await kb.note({ tipo: 'nota', titulo: 'node-pty precisa ser compilado no Linux', resumo: 'O pty.node do Windows não serve no Linux; rodar npm ci lá', texto: 'Rodar `npm ci` no Linux antes do `dist:linux`.', tags: ['linux', 'build'] }, ia);
    assert.strictEqual(r.status, 'criada');
    assert.strictEqual(r.caminho, 'projetos/meu-workspace/notas/node-pty-precisa-ser-compilado-no-linux.md');
    const f = fm.toObject(fm.split(read(kb, r.caminho)).entries);
    assert.strictEqual(f.tipo, 'nota');
    assert.strictEqual(f.dono, 'ia');
    assert.strictEqual(f.projeto, '[[meu-workspace]]');
    assert.deepStrictEqual(f.tags, ['linux', 'build']);
    assert.deepStrictEqual(f.fonte, ['sessao:s1']);
    assert.ok(fs.existsSync(path.join(dir, 'projetos/meu-workspace/meu-workspace.md')), 'project note created on first use');
  });
  await test('kb_note: resumo is required for the AI; bad type/status rejected', async () => {
    await assert.rejects(kb.note({ titulo: 'x' }, ia), /resumo/);
    await assert.rejects(kb.note({ tipo: 'chamado', titulo: 'x', resumo: 'y' }, ia), /tipo inválido/);
    await assert.rejects(kb.note({ tipo: 'decisao', titulo: 'x', resumo: 'y', status: 'talvez' }, ia), /status inválido/);
  });
  await test('kb_note: a same-topic note is not written; candidates come back with sections', async () => {
    const before = kb.list().length;
    const d = await kb.note({ tipo: 'nota', titulo: 'node-pty compilado no Linux', resumo: 'pty.node do Windows não serve no Linux' }, ia);
    assert.strictEqual(d.status, 'parecidas');
    assert.strictEqual(d.parecidas[0].nota, 'node-pty-precisa-ser-compilado-no-linux');
    assert.strictEqual(kb.list().length, before);
    const forced = await kb.note({ tipo: 'nota', titulo: 'node-pty compilado no Linux', resumo: 'outro assunto', nova: true }, ia);
    assert.strictEqual(forced.status, 'criada');
  });
  await test('people and teams: links normalized, members derived from people', async () => {
    await kb.note({ tipo: 'time', titulo: 'Infra', resumo: 'Time de infraestrutura', campos: { cuida_de: 'servidores, rede' } }, ia);
    const p = await kb.note({ tipo: 'pessoa', titulo: 'Ana Souza', resumo: 'Analista de infra; cuida de servidores e VPN', campos: { times: 'Infra', papel: 'analista', cuida_de: ['servidores', 'VPN'] } }, ia);
    assert.strictEqual(p.caminho, 'pessoas/ana-souza.md');
    assert.deepStrictEqual(fm.toObject(fm.split(read(kb, p.caminho)).entries).times, ['[[infra]]']);
    const t = kb.read('infra');
    assert.deepStrictEqual(t.extra.membros.map((m) => m.slug), ['ana-souza']);
    assert.deepStrictEqual(kb.query({ tipo: 'pessoa', campo: { cuida_de: 'VPN' } }).map((n) => n.slug), ['ana-souza']);
    assert.deepStrictEqual(kb.query({ campo: { times: '[[infra]]' } }).map((n) => n.slug), ['ana-souza']);
  });
  await test('search is accent-insensitive and filters by type', async () => {
    await kb.note({ tipo: 'procedimento', titulo: 'Solicitar usuário de serviço', resumo: 'Como pedir um usuário de serviço para um sistema', campos: { atendido_por: ['infra'] }, secoes: { 'Passo a passo': '1. Abrir pedido no portal' } }, ia);
    assert.strictEqual(kb.search('solicitacao usuario servico')[0]?.slug, 'solicitar-usuario-de-servico');
    assert.strictEqual(kb.search('usuario', { tipo: 'pessoa' }).length, 0);
  });
  await test('kb_append adds to a section; replace needs the exact, unique passage', async () => {
    await kb.append({ nota: 'solicitar-usuario-de-servico', secao: 'Armadilhas', texto: '- exige aprovação do gestor de segurança' }, ia);
    let t = read(kb, 'procedimentos/solicitar-usuario-de-servico.md');
    assert.ok(t.includes('## Armadilhas\n\n- exige aprovação do gestor de segurança'));
    await assert.rejects(kb.replace({ nota: 'solicitar-usuario-de-servico', antigo: 'não existe', novo: 'x' }, ia), /não encontrado/);
    await kb.replace({ nota: 'solicitar-usuario-de-servico', antigo: '1. Abrir pedido no portal', novo: '1. Abrir pedido no portal (Acessos → Usuário de serviço)' }, ia);
    t = read(kb, 'procedimentos/solicitar-usuario-de-servico.md');
    assert.ok(t.includes('(Acessos → Usuário de serviço)'));
  });
  await test('user-owned notes: AI text goes to "Notas da IA"; replace/set refused', async () => {
    fs.writeFileSync(path.join(dir, 'notas', 'minha.md'), '# Minha nota\n\nescrita à mão\n');
    kb.scan();
    const a = await kb.append({ nota: 'minha', secao: 'Qualquer', texto: 'sugestão da IA' }, ia);
    assert.strictEqual(a.secao, 'Notas da IA');
    assert.ok(read(kb, 'notas/minha.md').startsWith('# Minha nota\n\nescrita à mão\n\n## Notas da IA\n\nsugestão da IA'));
    await assert.rejects(kb.replace({ nota: 'minha', antigo: 'escrita', novo: 'x' }, ia), /dono: humano/);
    await assert.rejects(kb.set({ nota: 'minha', campos: { status: 'ativo' } }, ia), /dono: humano/);
  });
  await test('decisions: dated names; kb_set marks the old one replaced', async () => {
    const d = await kb.note({ tipo: 'decisao', titulo: 'Usar SQLite no índice', resumo: 'Índice local em SQLite FTS5' }, ia);
    assert.match(d.caminho, /^projetos\/meu-workspace\/decisoes\/\d{4}-\d{2}-\d{2}-usar-sqlite-no-indice\.md$/);
    await kb.set({ nota: d.nota, campos: { status: 'substituida', substituida_por: 'Nova decisão' } }, ia);
    const f = fm.toObject(fm.split(read(kb, d.caminho)).entries);
    assert.strictEqual(f.status, 'substituida');
    assert.strictEqual(f.substituida_por, '[[nova-decisao]]');
    await assert.rejects(kb.set({ nota: d.nota, campos: { dono: 'humano' } }, ia), /dono e criado/);
  });
  await test('dedup also catches a shared identifier (hml02) worded differently', async () => {
    await kb.note({ tipo: 'decisao', titulo: 'Homologação passa a ser o hml02', resumo: 'A partir de segunda o servidor de homologação é o hml02' }, ia);
    const d = await kb.note({ tipo: 'decisao', titulo: 'hml02 confirmado para segunda', resumo: 'confirmado em reunião' }, ia);
    assert.strictEqual(d.status, 'parecidas');
    assert.match(d.parecidas[0].motivo, /hml02/);
    const res = await runTool(kb, 'kb_note', { tipo: 'decisao', titulo: 'hml02 confirmado para segunda', resumo: 'confirmado em reunião' }, { sessionId: 's1' });
    assert.match(res.text, /\| menciona "hml02"/);
  });
  await test('kb_append keeps added headings below the target section', async () => {
    await kb.append({ nota: 'minha', texto: '## Organizado pela IA\n\n- [[infra]]' }, ia);
    const t = read(kb, 'notas/minha.md');
    assert.ok(t.includes('## Notas da IA') && t.includes('### Organizado pela IA'), t);
  });
  await test('tasks: created in the session project, listed by due date, closed by id', async () => {
    const t1 = await kb.task({ texto: 'cobrar retorno da Ana', prazo: '2026-12-08' }, ia);
    assert.strictEqual(t1.nota, 'meu-workspace');
    const t2 = await kb.task({ texto: 'tarefa solta' }, { author: 'ia', sessionId: 's2' });
    assert.strictEqual(t2.nota, 'tarefas');
    assert.deepStrictEqual(kb.tasks({ ate: '2026-12-31' }).map((t) => t.texto), ['cobrar retorno da Ana']);
    await kb.task({ id: t1.id, feito: true }, ia);
    assert.ok(kb.tasks({ abertas: false }).some((t) => t.id === t1.id));
    assert.match(read(kb, 'projetos/meu-workspace/meu-workspace.md'), /- \[x\] cobrar retorno da Ana 📅 2026-12-08 ✅ \d{4}-\d{2}-\d{2} \^t-/);
  });
  await test('reading a big note returns the outline; a section on request', async () => {
    const long = Array.from({ length: 120 }, (_, i) => `linha de texto número ${i} com algum conteúdo`).join('\n');
    await kb.note({ titulo: 'Nota grande', resumo: 'teste de leitura', secoes: { Parte1: long, Parte2: 'curta' } }, ia);
    const o = kb.read('nota-grande');
    assert.strictEqual(o.mode, 'outline');
    assert.deepStrictEqual(o.outline.map((h) => h.title), ['Nota grande', 'Parte1', 'Parte2']);
    assert.strictEqual(kb.read('nota-grande', { secao: 'parte2' }).text, '## Parte2\n\ncurta');
  });
  await test('paths outside the vault are refused', () => {
    assert.throws(() => kb.abs('../fora.md'), /fora da base/);
  });
  await test('diary of the day: created once from the template, owned by the user', async () => {
    const rel = await kb.diary('2026-12-03');
    assert.strictEqual(rel, 'diario/2026-12-03.md');
    assert.strictEqual(await kb.diary('2026-12-03'), rel);
    const t = read(kb, rel);
    assert.ok(t.includes('dono: humano') && t.includes('## Registro'), t);
  });
  await test('git: AI writes are committed as kb(ia) with the session label; revert undoes', async () => {
    if (!kb.git.available) { console.log('       (git não disponível: pulado)'); return; }
    await kb.git.flush();
    const h = await kb.history(20);
    const mine = h.find((c) => c.ia && c.assunto.includes('"Ajustar build" (claude)'));
    assert.ok(mine, JSON.stringify(h.map((c) => c.assunto)));
    assert.ok(mine.arquivos.length >= 1);
    const n = await kb.note({ titulo: 'Para desfazer', resumo: 'será revertida', nova: true }, ia);
    await kb.git.flush();
    const last = (await kb.history(1))[0];
    assert.ok(last.arquivos.includes(n.caminho));
    await kb.revert(last.sha);
    assert.ok(!fs.existsSync(path.join(dir, n.caminho)), 'file removed by revert');
    assert.ok(!kb.list().some((x) => x.path === n.caminho), 'index updated');
  });
  await test('files written by hand are never replaced by what the app creates on its own', async () => {
    const v = path.join(tmp, 'by-hand');
    const own = {
      'Tarefas.md': '# Minhas tarefas\n\n- [ ] renovar o domínio\n',
      'projetos/meu-workspace/meu-workspace.md': '# Notas do projeto\n\ntexto meu\n',
      'diario/2026-12-05.md': 'dia corrido\n',
    };
    for (const [rel, text] of Object.entries(own)) { fs.mkdirSync(path.dirname(path.join(v, rel)), { recursive: true }); fs.writeFileSync(path.join(v, rel), text); }
    const k = new KbService({ dir: v, sessionInfo: (id) => sessions[id] || null, commitDelayMs: 50, watch: false });
    await k.open();
    try {
      await k.task({ texto: 'tarefa solta' }, { author: 'ia', sessionId: 's2' });
      await k.task({ texto: 'tarefa do projeto' }, ia);
      await k.note({ titulo: 'Qualquer', resumo: 'uma nota do projeto' }, ia);
      assert.strictEqual(await k.diary('2026-12-05'), 'diario/2026-12-05.md');
      for (const [rel, text] of Object.entries(own)) assert.ok(read(k, rel).startsWith(text.trimEnd()), `${rel}: ${read(k, rel)}`);
      assert.match(read(k, 'Tarefas.md'), /tarefa solta/);
      assert.match(read(k, 'projetos/meu-workspace/meu-workspace.md'), /tarefa do projeto/);
      // On disk but not indexed yet (the watcher takes a moment): a new note gets another name.
      fs.writeFileSync(path.join(v, 'notas', 'recente.md'), 'meu texto\n');
      const n = await k.note({ titulo: 'Recente', resumo: 'outra nota' }, { author: 'ia', sessionId: 's2' });
      assert.strictEqual(n.caminho, 'notas/recente-2.md');
      assert.strictEqual(read(k, 'notas/recente.md'), 'meu texto\n');
    } finally { await k.dispose(); }
  });
  await test('saving from the editor does not replace a note that changed meanwhile', async () => {
    const rel = 'notas/editada.md';
    await kb.saveRaw(rel, 'um\n');
    assert.strictEqual((await kb.saveRaw(rel, 'dois\n', undefined, 'um\n')).status, 'ok');
    await kb.append({ nota: 'editada', texto: 'da IA' }, ia);
    const now = read(kb, rel);
    assert.strictEqual((await kb.saveRaw(rel, 'três\n', undefined, 'dois\n')).status, 'conflito');
    assert.strictEqual(read(kb, rel), now);
    fs.rmSync(path.join(dir, rel));
    assert.deepStrictEqual(await kb.saveRaw(rel, 'três\n', undefined, now), { status: 'conflito', path: rel, apagada: true });
    assert.ok(!fs.existsSync(path.join(dir, rel)));
    await kb.saveRaw(rel, 'três\n');
    assert.strictEqual(read(kb, rel), 'três\n');
    assert.strictEqual((await kb.saveRaw(rel, 'três\n', undefined, 'dois\n')).status, 'ok'); // already what was typed
  });
  await test('the window only touches notes of the vault it is showing', async () => {
    const [one, two] = ['v1', 'v2'].map((n) => path.join(tmp, n));
    for (const d of [one, two]) { fs.mkdirSync(path.join(d, 'notas'), { recursive: true }); fs.writeFileSync(path.join(d, 'notas', 'igual.md'), '- [ ] x\n'); }
    let settings = { kb: { dir: one } };
    const ipc = {};
    const host = new KbHost({ getSettings: () => settings, saveSettings: (p) => { settings = { ...settings, ...p }; }, documentsDir: tmp, uiBridge: { route() {} }, sessionInfo: () => null, send() {} });
    host.registerIpc((name, fn) => { ipc[name] = fn; }, { openPath() {} });
    try {
      const { dir: showing } = await ipc['kb:status']();
      const rel = 'notas/igual.md';
      assert.strictEqual((await ipc['kb:read'](rel, showing)).text, '- [ ] x\n');
      await ipc['kb:configure']({ dir: two });
      for (const [name, ...args] of [['kb:read', rel], ['kb:save', rel, 'rascunho', '- [ ] x\n'], ['kb:toggleTask', rel, 1, true], ['kb:delete', rel]]) {
        await assert.rejects(ipc[name](...args, showing), /mudou/, name);
      }
      assert.strictEqual(fs.readFileSync(path.join(two, rel), 'utf8'), '- [ ] x\n');
      await ipc['kb:configure']({ dir: one });
      assert.strictEqual((await ipc['kb:save'](rel, 'rascunho', '- [ ] x\n', showing)).status, 'ok');
    } finally { await host.dispose(); }
  });
  await test('git: names with accents or brackets, and a note that came and went, do not lose the commit', async () => {
    if (!kb.git.available) { console.log('       (git não disponível: pulado)'); return; }
    await kb.git.flush();
    const made = ['notas/Reunião de março.md', 'notas/lista [1].md'];
    for (const rel of made) await kb.saveRaw(rel, 'x\n');
    await kb.saveRaw('notas/passageira.md', 'x\n');
    await kb.deleteNote('notas/passageira.md');
    await kb.git.flush();
    assert.deepStrictEqual((await kb.history(1))[0].arquivos.sort(), [...made].sort());
    assert.strictEqual((await kb.git.run(['status', '--porcelain'])).stdout, '');
  });
  await test('git: files of a commit that failed go with the next one', async () => {
    if (!kb.git.available) return;
    const lock = path.join(dir, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    await kb.saveRaw('notas/travada.md', 'x\n');
    const warn = kb.git.log;
    kb.git.log = () => {};
    await kb.git.flush();
    kb.git.log = warn;
    fs.rmSync(lock);
    await kb.saveRaw('notas/seguinte.md', 'x\n');
    await kb.git.flush();
    assert.deepStrictEqual((await kb.history(1))[0].arquivos.sort(), ['notas/seguinte.md', 'notas/travada.md']);
  });
  await test('index survives a restart and rebuilds from files when deleted', async () => {
    const count = kb.list().length;
    await kb.dispose();
    fs.rmSync(path.join(dir, '.kb'), { recursive: true, force: true });
    const again = new KbService({ dir, sessionInfo: () => null, commitDelayMs: 50, watch: false });
    await again.open();
    assert.strictEqual(again.list().length, count);
    await again.dispose();
  });

  console.log('agent tools (compact text)');
  const kb2 = new KbService({ dir, sessionInfo: (id) => sessions[id] || null, commitDelayMs: 50, watch: false });
  await kb2.open();
  await test('kb_search answers one line per note', async () => {
    const res = await runTool(kb2, 'kb_search', { consulta: 'usuario de servico' }, { sessionId: 's1' });
    assert.strictEqual(res.isError, false);
    assert.match(res.text, /^- solicitar-usuario-de-servico · procedimento — Solicitar usuário de serviço: Como pedir/m);
  });
  await test('kb_note duplicate answer tells the agent what to do', async () => {
    const res = await runTool(kb2, 'kb_note', { tipo: 'pessoa', titulo: 'Ana Souza', resumo: 'analista' }, { sessionId: 's1' });
    assert.match(res.text, /^NÃO gravado/);
    assert.match(res.text, /- ana-souza — Ana Souza/);
  });
  await test('links to notes that do not exist yet are pointed out', async () => {
    const res = await runTool(kb2, 'kb_note', { titulo: 'Reunião de alinhamento', resumo: 'alinhamento com o João', texto: 'Com [[João Silva]] e [[infra]].' }, { sessionId: 's1' });
    assert.match(res.text, /links sem nota: \[\[joao-silva\]\] \(crie/);
    assert.ok(!res.text.includes('[[infra]]'), res.text);
  });
  await test('errors come back as isError text, not exceptions', async () => {
    const res = await runTool(kb2, 'kb_read', { nota: 'nao-existe' }, {});
    assert.strictEqual(res.isError, true);
    assert.match(res.text, /^erro: nota não encontrada/);
  });
  await test('kb_read of a team lists members', async () => {
    const res = await runTool(kb2, 'kb_read', { nota: '[[infra]]' }, {});
    assert.match(res.text, /Membros \(gerado das notas de pessoa\): \[\[ana-souza\]\] \(analista\)/);
  });

  console.log('kb MCP server end to end');
  const bridge = new UiBridge();
  bridge.route('/v1/kb', (body) => runTool(kb2, body.tool, body.args, { sessionId: body.sessionId }));
  await bridge.start();
  const spec = bridge.mcpServerSpec('s1', KB_MCP_SCRIPT);
  await test('initialize, tools/list and a tools/call through the bridge', async () => {
    const child = spawn(process.execPath, [KB_MCP_SCRIPT], { env: { ...process.env, ...spec.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
    const replies = new Map();
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); replies.set(m.id, m); }
    });
    const ask = (id, method, params) => new Promise((resolve, reject) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const t0 = Date.now();
      const poll = setInterval(() => {
        if (replies.has(id)) { clearInterval(poll); resolve(replies.get(id)); } else if (Date.now() - t0 > 10000) { clearInterval(poll); reject(new Error(`timeout ${method}`)); }
      }, 10);
    });
    try {
    const init = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.strictEqual(init.result.serverInfo.name, 'kb');
    assert.match(init.result.instructions, /REGISTRE/);
    const list = await ask(2, 'tools/list', {});
    assert.deepStrictEqual(list.result.tools.map((t) => t.name), require('../src/main/kb/schema').TOOL_NAMES);
    const call = await ask(3, 'tools/call', { name: 'kb_note', arguments: { titulo: 'Criada via MCP', resumo: 'nota criada pelo teste de ponta a ponta', nova: true } });
    assert.strictEqual(call.result.isError, false);
    assert.match(call.result.content[0].text, /^criada: criada-via-mcp \(projetos\/meu-workspace\/notas\/criada-via-mcp\.md\)/);
    const bad = await ask(4, 'tools/call', { name: 'kb_set', arguments: { nota: 'nao-existe', campos: { a: 1 } } });
    assert.strictEqual(bad.result.isError, true);
    } finally {
      child.stdin.end();
      setTimeout(() => child.kill(), 2000).unref();
      await new Promise((r) => child.on('exit', r));
    }
  });
  await test('frontmatter: a "#" or a comma inside quotes is text, outside it starts a comment', () => {
    const v = (line) => fm.toObject(fm.split(`---\nx: ${line}\n---\n`).entries).x;
    assert.strictEqual(v('"Chamado #123 aberto no SAP"'), 'Chamado #123 aberto no SAP');
    assert.strictEqual(v('"diz \\"a #1\\"" # nota'), 'diz "a #1"');
    assert.strictEqual(v("'d''água #2' # nota"), "d'água #2");
    assert.strictEqual(v("caixa d'água # nota"), "caixa d'água");
    assert.deepStrictEqual(v('["a #1, b", d\'água, \'c #2\'] # nota'), ['a #1, b', "d'água", 'c #2']);
    for (const s of ['Chamado #123', 'diz "a, b"', "d'água # x"]) assert.strictEqual(v(fm.fmtValue(s)), s);
    assert.deepStrictEqual(v(fm.fmtValue(['um "a, b" #1', 'dois'])), ['um "a, b" #1', 'dois']);
  });
  await test('hand-made note with Windows line ends: its tasks are seen and keep the line ends', async () => {
    fs.writeFileSync(path.join(kb2.dir, 'notas', 'crlf.md'), '# Dia\r\n\r\n- [ ] ligar para o contador\r\n');
    kb2.scan();
    const t = kb2.tasks({}).find((x) => /contador/.test(x.texto));
    assert.ok(t);
    await kb2.toggleTaskAt('notas/crlf.md', 2, true);
    assert.match(read(kb2, 'notas/crlf.md'), /^# Dia\r\n\r\n- \[x\] ligar para o contador ✅ [\d-]+\r\n$/);
  });
  await test('a folder renamed or deleted outside the app: the notes follow', async () => {
    const vault = path.join(tmp, 'vigiada');
    const w = new KbService({ dir: vault, log: () => {}, commitDelayMs: 60000 });
    await w.open();
    const paths = () => w.index.search('xilofone', { limit: 9 }).map((n) => n.path).sort();
    const until = async (want) => {
      for (let i = 0; i < 100 && JSON.stringify(paths()) !== JSON.stringify(want); i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepStrictEqual(paths(), want);
    };
    const events = [];
    w.on('changed', (c) => events.push(c));
    fs.mkdirSync(path.join(vault, 'pasta', 'dentro'), { recursive: true });
    fs.writeFileSync(path.join(vault, 'pasta', 'dentro', 'um.md'), '# Um\n\nxilofone\n');
    await until(['pasta/dentro/um.md']);
    fs.renameSync(path.join(vault, 'pasta'), path.join(vault, 'Outra'));
    await until(['Outra/dentro/um.md']);
    fs.renameSync(path.join(vault, 'Outra'), path.join(vault, 'outra')); // only the case
    await until(['outra/dentro/um.md']);
    assert.ok(events.every((e) => e.author === 'externo'));
    fs.rmSync(path.join(vault, 'outra'), { recursive: true });
    await until([]);
    await w.dispose();
  });
  await test('the bridge refuses kb calls without the token', async () => {
    const res = await fetch(`${bridge.url}/v1/kb`, { method: 'POST', body: '{}' });
    assert.strictEqual(res.status, 401);
  });
  await bridge.stop();
  await kb2.dispose();

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
