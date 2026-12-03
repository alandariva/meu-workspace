'use strict';
// Search over every conversation (src/main/search): what is indexed, the query syntax, the
// FTS index, incremental indexing of app sessions + Claude Code + Codex (synthetic histories,
// read-only), and the worker end to end.
// Run: node test/search.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { docsOfTranscript, parseQuery, snippetOf } = require('../src/main/search/text');
const { SearchIndex } = require('../src/main/search/index-db');
const { SearchIndexer, knownNative } = require('../src/main/search/indexer');
const { SearchHost } = require('../src/main/search/host');
const claudeHistory = require('../src/main/history/claude-history');
const codexHistory = require('../src/main/history/codex-history');
const { HistoryService } = require('../src/main/history');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-search-'));
const userData = path.join(tmp, 'userData');
const claudeDir = path.join(tmp, 'claude');
const work = path.join(tmp, 'work', 'app');
process.env.CLAUDE_CONFIG_DIR = claudeDir;
fs.mkdirSync(path.join(userData, 'sessions'), { recursive: true });
fs.mkdirSync(work, { recursive: true });

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0);

// ------------------------------------------------------------------ fixtures

const ITEMS = [
  { type: 'user', id: 'u1', ts: T0, v: 0, text: 'Por que a migração do banco falhou?', attachments: [{ path: 'C:\\logs\\deploy.log', name: 'deploy.log' }] },
  { type: 'assistant', id: 'a1', ts: T0 + 1, v: 0, parts: [
    { type: 'thinking', blockId: 'th1', text: 'Vou olhar o esquema antes', startedAt: T0 + 1, done: true, v: 0 },
    { type: 'tool', toolId: 't1', name: 'Bash', category: 'bash', title: 'Bash: npm run migrate', input: { command: 'npm run migrate' }, output: 'ERR_PG_42P07: relation "users" already exists', isError: true, startedAt: T0 + 2, done: true, v: 0 },
    { type: 'tool', toolId: 't2', name: 'Edit', category: 'edit', input: { file_path: 'src/db/migrations/003.sql', old_string: 'CREATE TABLE users', new_string: 'CREATE TABLE IF NOT EXISTS users' }, output: 'ok', startedAt: T0 + 3, done: true, v: 0 },
    { type: 'tool', toolId: 'task', name: 'Agent', category: 'task', input: { prompt: 'procure usos' }, output: '', startedAt: T0 + 4, done: true, v: 0, children: [
      { type: 'tool', toolId: 'kid', name: 'Grep', category: 'search', input: { pattern: 'xyzzyKid' }, output: 'nada', startedAt: T0 + 5, done: true, v: 0 },
    ] },
    { type: 'text', blockId: 'x1', text: 'A tabela já existia; tornei a migração idempotente.', startedAt: T0 + 6, done: true, v: 0 },
  ] },
  { type: 'notice', id: 'n1', ts: T0 + 7, v: 0, level: 'error', text: 'Falha ao enviar: socket pendurado' },
  { type: 'notice', id: 'h_n_imported', ts: T0 + 8, v: 0, level: 'info', text: 'Histórico importado do Claude Code — 3 mensagens.' },
  { type: 'ui', id: 'ui_1', ts: T0 + 9, v: 0, title: 'Escolha o ambiente', questions: [{ question: 'Onde publicar?', options: [{ label: 'homologação' }] }] },
];

function writeAppSession(id, meta, items) {
  fs.writeFileSync(path.join(userData, 'sessions', `${id}.json`), JSON.stringify({ meta: { id, provider: 'claude', cwd: work, title: `Sessão ${id}`, createdAt: T0, updatedAt: T0, ...meta }, snapshot: { items } }));
}

function writeClaude(id, prompts, { cwd = work, t0 = T0 } = {}) {
  const dir = path.join(claudeDir, 'projects', claudeHistory.encodeProjectPath(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  prompts.forEach((p, i) => {
    const ts = (n) => new Date(t0 + i * 10000 + n * 1000).toISOString();
    lines.push({ type: 'user', uuid: `${id}-u${i}`, parentUuid: null, isSidechain: false, timestamp: ts(0), cwd, sessionId: id, message: { role: 'user', content: p } });
    lines.push({ type: 'assistant', uuid: `${id}-a${i}`, parentUuid: `${id}-u${i}`, isSidechain: false, timestamp: ts(1), cwd, sessionId: id, message: { id: `msg${i}`, model: 'claude-test', content: [{ type: 'text', text: `resposta ${i}` }] } });
  });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

const codex = { threads: [], fail: false, loads: 0 };
const fakeRpc = async (method, params) => {
  if (codex.fail) throw new Error('codex indisponível');
  if (method === 'thread/list') return { data: codex.threads.map((t) => t.thread), nextCursor: null };
  const t = codex.threads.find((x) => x.thread.id === params.threadId);
  if (method === 'thread/turns/list') { codex.loads++; return { data: t.turns, nextCursor: null }; }
  if (method === 'thread/read') return { thread: { status: { type: 'idle' } } };
  throw new Error(`inesperado: ${method}`);
};
const addThread = (id, prompt, updatedAt = T0 / 1000) => codex.threads.push({
  thread: { id, cwd: work, preview: prompt, createdAt: updatedAt, updatedAt },
  turns: [{ id: `${id}-turn`, itemsView: 'full', startedAt: updatedAt, completedAt: updatedAt, status: 'completed', items: [
    { id: 'item-1', type: 'userMessage', content: [{ type: 'text', text: prompt }] },
    { id: 'item-2', type: 'commandExecution', command: 'cargo build', aggregatedOutput: 'error[E0502]: cannot borrow', exitCode: 101, status: 'completed' },
  ] }],
});

(async () => {
  console.log('texto e consulta');
  await test('documents: one per message / part, nested activity with its parents, files apart', () => {
    const docs = docsOfTranscript(ITEMS);
    assert.deepStrictEqual(docs.map((d) => `${d.kind}:${d.part || d.item}`), ['user:u1', 'thinking:th1', 'tool:t1', 'tool:t2', 'tool:task', 'tool:kid', 'assistant:x1', 'notice:n1', 'ui:ui_1']);
    const kid = docs.find((d) => d.part === 'kid');
    assert.deepStrictEqual(kid.parents, ['task']);
    assert.strictEqual(kid.item, 'a1');
    const edit = docs.find((d) => d.part === 't2');
    assert.strictEqual(edit.file, 'src/db/migrations/003.sql');
    assert.ok(edit.cmd.includes('CREATE TABLE IF NOT EXISTS users'));
    assert.ok(docs.find((d) => d.item === 'u1').file.includes('deploy.log'));
    assert.ok(docs.find((d) => d.item === 'ui_1').msg.includes('homologação'));
  });
  await test('long outputs keep head and tail', () => {
    const [d] = docsOfTranscript([{ type: 'assistant', id: 'a', ts: 1, parts: [{ type: 'tool', toolId: 't', name: 'Bash', output: `inicio ${'x '.repeat(40000)} fimDoErro`, done: true }] }]);
    assert.ok(d.out.length < 17000 && d.out.startsWith('inicio') && d.out.endsWith('fimDoErro'));
  });
  await test('query: words by prefix, quoted phrases exact, punctuation in sequence, scope', () => {
    assert.strictEqual(parseQuery('migra "banco falhou"').match, '"migra"* AND "banco falhou"');
    assert.strictEqual(parseQuery('src/db/003.sql').match, '"src db 003 sql"*');
    assert.strictEqual(parseQuery('erro', 'out').match, '{out} : ("erro"*)');
    assert.strictEqual(parseQuery('a'), null);
    assert.strictEqual(parseQuery('  "" () * '), null);
  });

  await test('snippet: the column with most terms, accents ignored, word starts only, cut with …', () => {
    const terms = parseQuery('migracao banco').terms;
    const s = snippetOf({ msg: 'só banco aqui', out: `${'lixo '.repeat(100)}a Migração do banco falhou; emigracao não ${'fim '.repeat(100)}` }, terms);
    assert.strictEqual(s.column, 'out');
    assert.ok(s.snippet.startsWith('…') && s.snippet.endsWith('…') && s.snippet.length < 280, s.snippet);
    assert.ok(s.snippet.includes('\u0002Migração\u0003 do \u0002banco\u0003'), s.snippet);
    assert.ok(!s.snippet.includes('e\u0002migracao'));
    assert.strictEqual(snippetOf({ msg: 'src/db.sql' }, parseQuery('"src db"').terms).snippet, '\u0002src/db\u0003.sql');
  });

  console.log('índice');
  const index = new SearchIndex(':memory:');
  index.replace({ key: 'app:s1', origin: 'app', provider: 'claude', sessionId: 's1', cwd: work, title: 'Banco', updatedAt: T0, items: ITEMS.length }, docsOfTranscript(ITEMS));
  index.replace({ key: 'codex:c1', origin: 'cli', provider: 'codex', nativeId: 'c1', title: 'Outra', updatedAt: T0 + 100000, items: 1 },
    docsOfTranscript([{ type: 'user', id: 'q', ts: T0 + 100000, text: 'migração das filas' }]));
  const one = (q, o) => index.search({ q, ...o });
  await test('finds without accents, marks the match and points to the exact part', () => {
    const r = one('ERR_PG_42P07');
    assert.strictEqual(r.hits, 1);
    const h = r.groups[0].hits[0];
    assert.deepStrictEqual([h.item, h.part, h.column, h.error, h.label], ['a1', 't1', 'out', true, 'Bash']);
    assert.ok(h.snippet.includes('\u0002ERR_PG_42P07\u0003'), h.snippet);
    assert.strictEqual(one('migracao').conversations, 2);
    assert.strictEqual(one('idempot').groups[0].hits[0].part, 'x1');
    assert.strictEqual(one('xyzzyKid').groups[0].hits[0].parents[0], 'task');
  });
  await test('every word in the same stretch; command + output of one call count together', () => {
    assert.strictEqual(one('npm already exists').groups[0].hits[0].part, 't1');
    assert.strictEqual(one('idempotente ERR_PG_42P07').hits, 0);
  });
  await test('scope, provider and origin filters', () => {
    assert.strictEqual(one('migrations', { scope: 'file' }).groups[0].hits[0].part, 't2');
    assert.strictEqual(one('already', { scope: 'cmd' }).hits, 0);
    assert.strictEqual(one('already', { scope: 'out' }).hits, 1);
    assert.strictEqual(one('esquema', { scope: 'think' }).hits, 1);
    assert.strictEqual(one('migra', { provider: 'codex' }).conversations, 1);
    assert.strictEqual(one('migra', { origin: 'app' }).groups[0].key, 'app:s1');
  });
  await test('groups by conversation, sorts by recency, limits hits and expands one', () => {
    const r = one('migra', { sort: 'recent', perConversation: 1 });
    assert.deepStrictEqual(r.groups.map((g) => g.key), ['codex:c1', 'app:s1']);
    assert.ok(r.groups[1].count > 1);
    assert.strictEqual(r.groups[1].hits.length, 1);
    assert.strictEqual(one('migra', { key: 'app:s1', perConversation: 50 }).groups[0].hits.length, r.groups[1].count);
    assert.strictEqual(one('migra', { limit: 1 }).conversations, 2);
  });
  await test('a folder narrows the search (nested projects left out); titles can be left out', () => {
    const scoped = new SearchIndex(':memory:');
    const root = path.normalize(process.platform === 'win32' ? 'E:/proj/Loja' : '/proj/loja');
    const sub = (...p) => path.join(root, ...p);
    const add = (key, cwd) => scoped.replace({ key, origin: 'cli', provider: 'claude', cwd, title: 'lontra', updatedAt: T0, items: 1 },
      [{ item: '', ord: 0, kind: 'title', ts: T0, msg: 'lontra' }, ...docsOfTranscript([{ type: 'user', id: 'u', ts: T0, text: 'lontra' }])]);
    add('raiz', root); add('dentro', sub('api')); add('aninhado', sub('web', 'x')); add('vizinho', `${root}-old`); add('sem', null);
    const keys = (o) => scoped.search({ q: 'lontra', ...o }).groups.map((g) => g.key).sort();
    assert.deepStrictEqual(keys({ folder: root }), ['aninhado', 'dentro', 'raiz']);
    assert.deepStrictEqual(keys({ folder: `${root}${path.sep}`, exclude: [sub('web')] }), ['dentro', 'raiz']);
    // A moved project searches its current and previous paths (a folder list matches any of them).
    assert.deepStrictEqual(keys({ folder: [path.join(path.dirname(root), 'nao-existe'), root], exclude: [sub('web')] }), ['dentro', 'raiz']);
    if (process.platform === 'win32') assert.deepStrictEqual(keys({ folder: 'e:/PROJ/loja' }), ['aninhado', 'dentro', 'raiz']);
    assert.strictEqual(scoped.search({ q: 'lontra', key: 'raiz' }).hits, 2);
    assert.strictEqual(scoped.search({ q: 'lontra', key: 'raiz', titles: false }).hits, 1);
    scoped.close();
  });
  await test('FTS operators typed by the user are just words', () => {
    for (const q of ['NEAR( OR AND', 'migra*"', '-- NOT:', 'a:b {msg}']) assert.doesNotThrow(() => one(q), q);
  });
  await test('removing a conversation removes its text', () => {
    index.remove('app:s1');
    assert.strictEqual(one('ERR_PG_42P07').hits, 0);
    assert.strictEqual(index.stats().conversations, 1);
    index.close();
  });

  console.log('indexador');
  writeAppSession('s1', { nativeId: 'native-in-app' }, ITEMS);
  writeClaude('native-in-app', ['esta cópia do CLI não deve aparecer: jabuticaba']);
  const manyFile = writeClaude('only-cli', ['pergunta antiquíssima: ornitorrinco', ...Array.from({ length: 400 }, (_, i) => `pergunta ${i}`)]);
  addThread('thread-1', 'compilar o serviço em rust');
  const claudeBefore = fs.statSync(manyFile).mtimeMs;
  const db = new SearchIndex(path.join(userData, 'search-index.sqlite'));
  const statuses = [];
  const indexer = new SearchIndexer({ index: db, userData, onStatus: (s) => statuses.push(s), createCodexCatalog: () => codexHistory.createCatalog({ rpc: fakeRpc }) });
  const sync = () => indexer.sync({ codexPath: 'codex' });
  const find = (q, o) => db.search({ q, ...o });

  await test('indexes app sessions, Claude Code and Codex; reports progress', async () => {
    await sync();
    assert.strictEqual(find('ERR_PG_42P07').groups[0].origin, 'app');
    assert.strictEqual(find('ornitorrinco').groups[0].key, 'claude:only-cli');
    assert.strictEqual(find('cannot borrow').groups[0].key, 'codex:thread-1');
    const last = statuses[statuses.length - 1];
    assert.strictEqual(last.running, false);
    assert.strictEqual(last.done, last.total);
    assert.deepStrictEqual(last.errors, {});
  });
  await test('a session the app already has is not repeated from the CLI', () => {
    assert.strictEqual(find('jabuticaba').hits, 0);
  });
  await test('found by title', () => {
    assert.strictEqual(find('Sessão s1').groups[0].hits[0].kind, 'title');
  });
  await test('second pass reads nothing again', async () => {
    const loads = codex.loads;
    await sync();
    assert.strictEqual(statuses[statuses.length - 1].total, 0);
    assert.strictEqual(codex.loads, loads);
  });
  await test('an old CLI message is indexed, and importing from the result includes it', async () => {
    const g = find('ornitorrinco').groups[0];
    const hit = g.hits.find((h) => h.kind === 'user');
    const desc = await indexer.describe(g.key);
    assert.strictEqual(desc.cwd, work);
    assert.strictEqual(desc.inUse, true); // just written
    const history = new HistoryService({ getCommandPath: () => 'codex' });
    const short = await history.transcript(desc);
    assert.ok(!short.items.some((i) => i.id === hit.item), 'beyond the usual window');
    const long = await history.transcript({ ...desc, maxItems: g.items - hit.ord + 50 });
    assert.ok(long.items.some((i) => i.id === hit.item), 'same id in the imported transcript');
  });
  await test('never writes to the CLI data', () => assert.strictEqual(fs.statSync(manyFile).mtimeMs, claudeBefore));
  await test('changes, new sessions and removals are picked up', async () => {
    writeAppSession('s1', { nativeId: 'native-in-app' }, [...ITEMS, { type: 'user', id: 'u9', ts: T0 + 20, text: 'agora um capivara' }]);
    writeAppSession('s2', { provider: 'codex', nativeId: 'thread-1' }, [{ type: 'user', id: 'u1', ts: T0, text: 'importada: tamanduá' }]);
    await sync();
    assert.strictEqual(find('capivara').hits, 1);
    assert.strictEqual(find('tamandua').hits >= 1, true);
    assert.strictEqual(find('cannot borrow').hits, 0, 'the CLI copy gives way to the imported session');
    fs.unlinkSync(path.join(userData, 'sessions', 's2.json'));
    fs.unlinkSync(manyFile);
    await sync();
    assert.strictEqual(find('tamandua').hits, 0);
    assert.strictEqual(find('ornitorrinco').hits, 0);
    assert.strictEqual(find('cannot borrow').hits > 0, true, 'back as a CLI-only conversation');
  });
  await test('Codex failing keeps what was indexed; a broken session file is retried', async () => {
    codex.fail = true;
    fs.writeFileSync(path.join(userData, 'sessions', 'half.json'), '{"meta":{"id":"half"');
    await sync();
    let last = statuses[statuses.length - 1];
    assert.ok(last.errors.codex.includes('indisponível'));
    assert.strictEqual(last.errors.failed, 1);
    assert.strictEqual(find('cannot borrow').hits > 0, true);
    codex.fail = false;
    writeAppSession('half', {}, [{ type: 'user', id: 'u1', ts: T0, text: 'completo quati' }]);
    await sync();
    last = statuses[statuses.length - 1];
    assert.deepStrictEqual(last.errors, {});
    assert.strictEqual(find('quati').hits, 1);
  });
  await test('one session can be read right away, without a full pass', async () => {
    writeAppSession('agora', {}, [{ type: 'user', id: 'u1', ts: T0, text: 'recém digitado: preguiça' }]);
    assert.strictEqual(await indexer.indexSession('agora'), true);
    assert.strictEqual(find('preguica', { key: 'app:agora' }).hits, 1);
    assert.strictEqual(await indexer.indexSession('agora'), false, 'unchanged');
    fs.unlinkSync(path.join(userData, 'sessions', 'agora.json'));
    await indexer.indexSession('agora');
    assert.strictEqual(find('preguica').hits, 0);
    await assert.rejects(() => indexer.indexSession('../settings'), /inválida/);
  });
  await test('pending forks and forked imports leave the original searchable', () => {
    const conv = (nativeId, extra) => ({ origin: 'app', provider: 'claude', nativeId, extra });
    assert.deepStrictEqual([...knownNative([
      conv('a', {}), conv('orig', { forkOnResume: true, imported: { nativeId: 'orig', fork: true } }),
      conv('copy', { imported: { nativeId: 'orig2', fork: true } }), conv('new', { imported: { nativeId: 'old', fork: false } }),
    ])].sort(), ['claude:a', 'claude:copy', 'claude:new', 'claude:old']);
  });
  indexer.close();
  db.close();

  console.log('thread de busca');
  await test('worker: sync, progress, search, describe, close', async () => {
    writeClaude('worker-cli', ['pergunta do worker: suçuarana']);
    const events = [];
    let done;
    const finished = new Promise((r) => { done = r; });
    const host = new SearchHost({ userData: path.join(tmp, 'host'), getCodexPath: () => '', send: (ch, s) => { events.push([ch, s]); if (!s.running) done(); } });
    try {
      await host.sync();
      await finished;
      const r = await host.search({ q: 'sucuarana' });
      assert.strictEqual(r.groups[0].key, 'claude:worker-cli');
      assert.strictEqual((await host.describe('claude:worker-cli')).provider, 'claude');
      assert.strictEqual(await host.describe('claude:nope'), null);
      assert.ok(events.every(([ch]) => ch === 'search:status'));
    } finally {
      await host.dispose();
    }
    assert.strictEqual(host.worker, null);
  });

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may still hold a handle */ }
  console.log(`\n${passed} ok, ${failed} falhas`);
  process.exit(failed ? 1 : 0);
})();
