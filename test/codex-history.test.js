'use strict';
// Tests for src/main/history/codex-history.js.
//   1. Offline, against a fake JSON-RPC (`rpc` injection) with synthetic data.
//   2. A read-only smoke check against the installed `codex app-server`
//      (skipped when codex is not found; CODEX_HISTORY_SMOKE=0 skips it too).
//      Folder: CODEX_HISTORY_SMOKE_DIR, else the repo root. It prints only counts,
//      ids, titles cut to 40 chars and timings — never message contents.
// Run with: node test/codex-history.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const history = require('../src/main/history/codex-history');

const { CodexCatalog, createCatalog, READ_ONLY_METHODS, _internal } = history;
const { toMs, makeFolderMatcher, FastLineSplitter } = _internal;

const watchdog = setTimeout(() => { console.error('  FAIL watchdog: test run exceeded 60 s'); process.exit(1); }, 60000);
watchdog.unref();

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) {
    console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`);
    process.exitCode = 1;
  }
}

// ------------------------------------------------------------------ fake server

const kindOf = (src) => (typeof src === 'string' ? src : Object.keys(src || {})[0]);
const KIND_OF_SUB = { review: 'subAgentReview', compact: 'subAgentCompact', thread_spawn: 'subAgentThreadSpawn', memory_consolidation: 'subAgentOther', other: 'subAgentOther' };

function fakeCodex({ threads = [], turnsByThread = {}, summaryOnly = new Set(), failTurnsFor = new Set() } = {}) {
  const calls = [];
  const views = (turn, view) => {
    if (view === 'notLoaded') return { ...turn, items: [], itemsView: 'notLoaded' };
    if (view === 'full' && !summaryOnly.has(turn.id)) return { ...turn, itemsView: 'full' };
    const items = turn.items || [];
    const first = items.find((i) => i.type === 'userMessage');
    const last = [...items].reverse().find((i) => i.type === 'agentMessage');
    return { ...turn, items: [first, last].filter(Boolean), itemsView: 'summary' };
  };
  async function rpc(method, params = {}) {
    calls.push({ method, params });
    await null;
    switch (method) {
      case 'thread/list': {
        let list = threads.filter((t) => !t.archived);
        const kinds = params.sourceKinds && params.sourceKinds.length ? params.sourceKinds : ['cli', 'vscode'];
        list = list.filter((t) => {
          const k = kindOf(t.source);
          if (k === 'subAgent') { const sub = t.source.subAgent; const sk = typeof sub === 'string' ? sub : Object.keys(sub)[0]; return kinds.includes('subAgent') || kinds.includes(KIND_OF_SUB[sk]); }
          return kinds.includes(k);
        });
        list.sort((a, b) => b.updatedAt - a.updatedAt);
        const start = params.cursor ? Number(params.cursor) : 0;
        const limit = params.limit || 25;
        const data = list.slice(start, start + limit);
        return { data, nextCursor: start + limit < list.length ? String(start + limit) : null, backwardsCursor: null };
      }
      case 'thread/turns/list': {
        if (failTurnsFor.has(params.threadId)) throw new Error('thread/turns/list: not supported for legacy threads');
        const turns = turnsByThread[params.threadId];
        if (!turns) throw new Error(`thread/turns/list: thread not found: ${params.threadId}`);
        const ordered = params.sortDirection === 'asc' ? [...turns] : [...turns].reverse();
        const start = params.cursor ? Number(String(params.cursor).replace(/^c/, '')) : 0;
        const limit = params.limit || 25;
        const data = ordered.slice(start, start + limit).map((t) => views(t, params.itemsView || 'summary'));
        return { data, nextCursor: start + limit < ordered.length ? `c${start + limit}` : null, backwardsCursor: null };
      }
      case 'thread/items/list': {
        const turn = (turnsByThread[params.threadId] || []).find((t) => t.id === params.turnId);
        if (!turn) throw new Error('thread/items/list: turn not found');
        const start = params.cursor ? Number(params.cursor) : 0;
        const limit = params.limit || 50;
        const data = turn.items.slice(start, start + limit).map((item) => {
          const { startedAtMs, completedAtMs, ...rest } = item; // the entry carries the times
          return { turnId: turn.id, item: rest, startedAtMs: startedAtMs ?? null, completedAtMs: completedAtMs ?? null };
        });
        return { data, nextCursor: start + limit < turn.items.length ? String(start + limit) : null, backwardsCursor: null };
      }
      case 'thread/read': {
        const th = threads.find((t) => t.id === params.threadId) || { id: params.threadId };
        return { thread: { ...th, turns: params.includeTurns ? (turnsByThread[params.threadId] || []).map((t) => ({ ...t, itemsView: 'full' })) : [] } };
      }
      default:
        throw new Error(`fake codex: unexpected method ${method}`);
    }
  }
  return { rpc, calls };
}

let idSeq = 0;
function thread(over = {}) {
  idSeq++;
  return {
    id: `019a0000-0000-7000-8000-${String(idSeq).padStart(12, '0')}`, sessionId: 's', forkedFromId: null, parentThreadId: null,
    preview: `Pedido sintético ${idSeq}`, ephemeral: false, historyMode: 'paginated', modelProvider: 'openai', model: 'gpt-test', reasoningEffort: null,
    createdAt: 1790000000 + idSeq * 10, updatedAt: 1790000000 + idSeq * 10 + 5, recencyAt: null, status: { type: 'notLoaded' }, path: null,
    cwd: 'D:\\Outro\\Lugar', cliVersion: '0.167.0', originator: 'codex-tui', source: 'cli', gitInfo: null, name: null, turns: [],
    ...over,
  };
}

function simpleTurns(n, prefix = 't') {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`, rootTurnId: null, itemsView: 'full', status: 'completed', error: null,
    startedAt: 1790000000 + i * 60, completedAt: 1790000000 + i * 60 + 30, durationMs: 30000,
    items: [
      { type: 'userMessage', id: `${prefix}u${i}`, clientId: null, content: [{ type: 'text', text: `pergunta ${i}`, text_elements: [] }], startedAtMs: (1790000000 + i * 60) * 1000 + 1 },
      { type: 'agentMessage', id: `${prefix}a${i}`, text: `resposta ${i}`, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null, startedAtMs: (1790000000 + i * 60) * 1000 + 500 },
    ],
  }));
}

const onlyReadOnly = (calls) => calls.every((c) => READ_ONLY_METHODS.has(c.method));
const allParts = (items) => items.filter((i) => i.type === 'assistant').flatMap((i) => i.parts);
const findTool = (items, id) => allParts(items).find((p) => p.type === 'tool' && p.toolId === `h_${id}`);

// ------------------------------------------------------------------ offline tests

async function offline() {
  console.log('codex-history (offline, fake rpc)');

  await test('timestamp units: seconds -> ms, ms kept, junk -> null', () => {
    assert.strictEqual(toMs(1790000000), 1790000000000);
    assert.strictEqual(toMs(1790000000123), 1790000000123);
    assert.strictEqual(toMs('1790000000'), 1790000000000);
    assert.strictEqual(toMs(null), null);
    assert.strictEqual(toMs(0), null);
    assert.strictEqual(toMs('x'), null);
  });

  await test('folder matching (win32): case, slashes, subfolders, siblings, \\\\?\\ and roots', () => {
    const m = makeFolderMatcher('C:\\Proj\\App', 'win32');
    assert.ok(m('C:\\Proj\\App'));
    assert.ok(m('c:/proj/app'));
    assert.ok(m('C:\\PROJ\\APP\\src\\deep'));
    assert.ok(m('C:\\Proj\\App\\'));
    assert.ok(m('\\\\?\\C:\\Proj\\App\\x'));
    assert.ok(!m('C:\\Proj\\App-old'));
    assert.ok(!m('C:\\Proj\\Application'));
    assert.ok(!m('C:\\Proj'));
    assert.ok(!m('D:\\Proj\\App'));
    assert.ok(!m(null));
    assert.ok(makeFolderMatcher('C:\\Proj\\App\\', 'win32')('c:\\proj\\app\\sub'));
    assert.ok(makeFolderMatcher('C:\\', 'win32')('c:\\anything\\here'));
    assert.ok(makeFolderMatcher('C:', 'win32')('C:\\x'));
    assert.ok(makeFolderMatcher('\\\\srv\\share\\proj', 'win32')('\\\\SRV\\Share\\Proj\\a'));
  });

  await test('folder matching (posix): case-sensitive, siblings excluded', () => {
    const m = makeFolderMatcher('/home/u/app/', 'linux');
    assert.ok(m('/home/u/app'));
    assert.ok(m('/home/u/app/sub/x'));
    assert.ok(!m('/home/u/App'));
    assert.ok(!m('/home/u/app-old'));
    assert.ok(makeFolderMatcher('/', 'linux')('/anything'));
  });

  await test('linear line splitter: chunked lines, CRLF, huge line', () => {
    const lines = [];
    const sp = new FastLineSplitter();
    sp.push('{"a":1}\r\n{"b"', (l) => lines.push(l));
    sp.push(':2}\n\n', (l) => lines.push(l));
    const big = 'x'.repeat(3 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 65536) sp.push(big.slice(i, i + 65536), (l) => lines.push(l));
    sp.push('\n', (l) => lines.push(l));
    assert.deepStrictEqual(lines.slice(0, 2), ['{"a":1}', '{"b":2}']);
    assert.strictEqual(lines[2].length, big.length);
    let overflow = 0;
    const small = new FastLineSplitter(10);
    const got = [];
    small.push('0123456789ABC', (l) => got.push(l), () => overflow++);
    small.push('DEF\nok\n', (l) => got.push(l), () => overflow++);
    assert.strictEqual(overflow, 1);
    assert.deepStrictEqual(got, ['ok']);
  });

  // Synthetic catalog: 260 threads spread over folders, newest = highest idSeq.
  idSeq = 0;
  const FOLDER = 'C:\\Users\\Dev\\Projetos\\App';
  const threads = [];
  for (let i = 0; i < 230; i++) threads.push(thread({ cwd: i % 3 === 0 ? 'D:\\Outro\\Lugar' : 'C:\\Users\\Dev\\Projetos\\Outro' }));
  const root = thread({ cwd: FOLDER, name: '  Sessão   nomeada  ', preview: 'ignorado', gitInfo: { sha: null, branch: 'feature/x', originUrl: null }, originator: 'Codex Desktop', source: 'vscode', status: { type: 'active', activeFlags: ['waitingOnApproval'] }, recencyAt: 1790009999 });
  const sub = thread({ cwd: 'c:/users/dev/projetos/app/src/lib', preview: 'x'.repeat(300), originator: null, source: 'exec' });
  const caseOnly = thread({ cwd: 'C:\\USERS\\DEV\\PROJETOS\\APP\\Docs', originator: 'meu_workspace', source: 'vscode' });
  const sibling = thread({ cwd: 'C:\\Users\\Dev\\Projetos\\App-old', preview: 'irmã' });
  const ephemeral = thread({ cwd: FOLDER, ephemeral: true });
  const spawned = thread({ cwd: FOLDER, source: { subAgent: { thread_spawn: { parent_thread_id: root.id, depth: 1, agent_path: null, agent_nickname: 'n', agent_role: 'r' } } } });
  const spawned2 = thread({ cwd: FOLDER, parentThreadId: root.id, source: { subAgent: 'review' } });
  const otherSub = thread({ cwd: FOLDER, source: { subAgent: { other: 'memory' } } });
  const archived = thread({ cwd: FOLDER, archived: true });
  const msThread = thread({ cwd: FOLDER + '\\ms', createdAt: 1790000000000, updatedAt: 1790000001000 });
  threads.push(root, sub, caseOnly, sibling, ephemeral, spawned, spawned2, otherSub, archived, msThread);
  for (let i = 0; i < 20; i++) threads.push(thread({ cwd: 'E:\\Mais\\Coisas' }));
  const turnsByThread = { [root.id]: simpleTurns(3, 'r'), [sub.id]: simpleTurns(1, 's'), [caseOnly.id]: simpleTurns(0, 'c'), [msThread.id]: simpleTurns(2, 'm') };

  await test('listSessions: pagination, folder/subfolder/case, siblings + ephemeral + sub-agents excluded', async () => {
    const fake = fakeCodex({ threads, turnsByThread });
    const cat = createCatalog({ rpc: fake.rpc, platform: 'win32' });
    const list = await cat.listSessions({ folder: FOLDER });
    const ids = list.map((s) => s.nativeId);
    assert.deepStrictEqual(new Set(ids), new Set([root.id, sub.id, caseOnly.id, msThread.id]));
    assert.ok(!ids.includes(sibling.id) && !ids.includes(ephemeral.id) && !ids.includes(spawned.id) && !ids.includes(archived.id));
    const listCalls = fake.calls.filter((c) => c.method === 'thread/list');
    assert.ok(listCalls.length >= 3, `expected >= 3 pages, got ${listCalls.length}`);
    assert.ok(listCalls.every((c) => c.params.limit === 100 && c.params.useStateDbOnly === true && c.params.sortKey === 'updated_at' && !c.params.cwd));
    assert.ok(listCalls[0].params.sourceKinds.includes('subAgentThreadSpawn'));
    assert.strictEqual(cat.lastListStats.subAgents, 3);
    assert.strictEqual(cat.lastListStats.ephemeral, 1);
    assert.ok(onlyReadOnly(fake.calls));
  });

  await test('listSessions: ExternalSession mapping (title, ms timestamps, model, branch, source, inUse, counts)', async () => {
    const fake = fakeCodex({ threads, turnsByThread });
    const list = await createCatalog({ rpc: fake.rpc, platform: 'win32' }).listSessions({ folder: FOLDER });
    const by = Object.fromEntries(list.map((s) => [s.nativeId, s]));
    const r = by[root.id];
    assert.strictEqual(r.provider, 'codex');
    assert.strictEqual(r.title, 'Sessão nomeada');
    assert.strictEqual(r.cwd, FOLDER);
    assert.strictEqual(r.createdAt, root.createdAt * 1000);
    assert.strictEqual(r.updatedAt, 1790009999000, 'updatedAt = max(updatedAt, recencyAt) in ms');
    assert.strictEqual(r.model, 'gpt-test');
    assert.strictEqual(r.gitBranch, 'feature/x');
    assert.strictEqual(r.source, 'desktop');
    assert.strictEqual(r.inUse, true);
    assert.deepStrictEqual(r.extra.activeFlags, ['waitingOnApproval']);
    assert.strictEqual(r.extra.subAgents, 2);
    assert.strictEqual(r.messageCount, 6);
    assert.strictEqual(r.extra.turns, 3);
    assert.strictEqual(r.sizeBytes, null);
    const s = by[sub.id];
    assert.ok(s.title.length <= 100 && s.title.endsWith('…'));
    assert.strictEqual(s.source, 'exec');
    assert.strictEqual(s.inUse, false);
    assert.strictEqual(s.gitBranch, null);
    assert.strictEqual(by[caseOnly.id].source, 'meu-workspace');
    assert.strictEqual(by[caseOnly.id].messageCount, 0);
    assert.strictEqual(by[msThread.id].createdAt, 1790000000000, 'ms input is not multiplied again');
    for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].updatedAt >= list[i].updatedAt, 'newest first');
    for (const x of list) for (const k of ['provider', 'nativeId', 'cwd', 'title', 'createdAt', 'updatedAt', 'messageCount', 'model', 'gitBranch', 'source', 'inUse', 'sizeBytes', 'extra']) assert.ok(k in x, `missing ${k}`);
  });

  await test('listSessions: limit stops paging early; maxScan caps the scan', async () => {
    const many = [];
    idSeq = 1000;
    for (let i = 0; i < 450; i++) many.push(thread({ cwd: `C:\\P\\App\\m${i}` }));
    const fake = fakeCodex({ threads: many, turnsByThread: {} });
    const cat = createCatalog({ rpc: fake.rpc, platform: 'win32' });
    const list = await cat.listSessions({ folder: 'C:\\P\\App', limit: 120, counts: false });
    assert.strictEqual(list.length, 120);
    assert.strictEqual(fake.calls.filter((c) => c.method === 'thread/list').length, 2);
    assert.ok(cat.lastListStats.stoppedEarly);
    assert.ok(list.every((s) => s.messageCount === null), 'counts disabled -> null');
    const fake2 = fakeCodex({ threads: many });
    const cat2 = createCatalog({ rpc: fake2.rpc, platform: 'win32' });
    const none = await cat2.listSessions({ folder: 'C:\\Nada', maxScan: 200, counts: false });
    assert.strictEqual(none.length, 0);
    assert.ok(cat2.lastListStats.capped);
    assert.strictEqual(cat2.lastListStats.scanned, 200);
  });

  await test('listSessions: empty state DB falls back to one scan-mode listing', async () => {
    const fake = fakeCodex({ threads: [] });
    const list = await createCatalog({ rpc: fake.rpc, platform: 'win32' }).listSessions({ folder: 'C:\\X' });
    assert.strictEqual(list.length, 0);
    const lc = fake.calls.filter((c) => c.method === 'thread/list');
    assert.deepStrictEqual(lc.map((c) => c.params.useStateDbOnly), [true, false]);
  });

  await test('read-only guard: mutating methods are refused before reaching the server', async () => {
    const fake = fakeCodex({});
    const cat = new CodexCatalog({ rpc: fake.rpc });
    for (const m of ['thread/resume', 'turn/start', 'thread/archive', 'thread/delete', 'thread/name/set', 'thread/metadata/update', 'fs/writeFile']) {
      await assert.rejects(cat.request(m, {}), /somente leitura/);
    }
    assert.strictEqual(fake.calls.length, 0);
  });

  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-history', 'thread-full.json'), 'utf8'));
  const fxId = fx.thread.id;

  await test('loadTranscript: maps every item type like the live adapter', async () => {
    const fake = fakeCodex({ threads: [fx.thread], turnsByThread: { [fxId]: fx.turns } });
    const { items, totalMessages, truncated } = await createCatalog({ rpc: fake.rpc }).loadTranscript({ nativeId: fxId, cwd: fx.thread.cwd });
    assert.strictEqual(truncated, false);
    const types = items.map((i) => i.type);
    assert.deepStrictEqual(types, ['user', 'assistant', 'user', 'assistant', 'notice', 'assistant', 'user', 'assistant', 'notice', 'notice', 'user', 'assistant', 'notice']);
    const users = items.filter((i) => i.type === 'user');
    assert.deepStrictEqual(users.map((u) => u.text), ['Liste os arquivos do projeto\n[imagem: C:\\Fake\\shot.png]', 'Corrija o bug', 'Rode o build', 'Resuma o que foi feito']);
    assert.strictEqual(users[0].ts, 1790000000100);
    assert.strictEqual(totalMessages, 9);
    // turn 1
    const a1 = items[1];
    assert.deepStrictEqual(a1.parts.map((p) => p.type), ['thinking', 'text', 'tool', 'tool', 'text']);
    assert.strictEqual(a1.parts[0].text, 'Vou listar os arquivos.');
    assert.strictEqual(a1.parts[0].durationMs, 2500);
    assert.strictEqual(a1.parts[1].label, 'comentário');
    assert.strictEqual(a1.parts[4].label, null);
    const ok = findTool(items, 'c1');
    assert.strictEqual(ok.name, 'Shell');
    assert.strictEqual(ok.category, 'bash');
    assert.strictEqual(ok.title, 'Shell: ls -la');
    assert.deepStrictEqual(ok.input, { command: 'ls -la', cwd: 'C:\\Fake\\Proj' });
    assert.strictEqual(ok.output, 'a.txt\nb.txt\n');
    assert.strictEqual(ok.isError, false);
    assert.strictEqual(ok.exitCode, 0);
    assert.strictEqual(ok.durationMs, 120);
    assert.strictEqual(ok.startedAt, 1790000005000);
    assert.strictEqual(ok.endedAt, 1790000005120);
    const bad = findTool(items, 'c2');
    assert.strictEqual(bad.isError, true);
    assert.strictEqual(bad.exitCode, 1);
    // turn 2: hookPrompt and unknown types skipped, compaction splits the assistant output
    const a2 = items[3];
    assert.deepStrictEqual(a2.parts.map((p) => p.type), ['thinking', 'tool', 'tool', 'tool', 'tool', 'tool', 'text', 'tool', 'tool']);
    assert.strictEqual(a2.parts[0].text, '');
    const edit = findTool(items, 'f1');
    assert.strictEqual(edit.name, 'Edit');
    assert.strictEqual(edit.category, 'edit');
    assert.strictEqual(edit.title, 'Editar: src\\a.js');
    assert.ok(edit.input.changes[0].diff.includes('+const a = 2;'));
    assert.ok(edit.output.startsWith('--- src\\a.js (update)'));
    assert.strictEqual(edit.structured.status, 'completed');
    const mcp = findTool(items, 'm1');
    assert.strictEqual(mcp.name, 'docs.search');
    assert.strictEqual(mcp.category, 'mcp');
    assert.strictEqual(mcp.title, 'MCP docs.search');
    assert.deepStrictEqual(mcp.input, { q: 'streams' });
    assert.strictEqual(mcp.output, 'resultado da busca\n[imagem image/png]');
    assert.strictEqual(mcp.isError, false);
    const mcpErr = findTool(items, 'm2');
    assert.strictEqual(mcpErr.isError, true);
    assert.strictEqual(mcpErr.output, 'boom');
    const dyn = findTool(items, 'd1');
    assert.strictEqual(dyn.name, 'read_file');
    assert.strictEqual(dyn.category, 'read');
    assert.strictEqual(dyn.title, 'read_file: a.txt');
    assert.strictEqual(dyn.output, 'conteúdo de a.txt\n[imagem]');
    const web = findTool(items, 'w1');
    assert.strictEqual(web.name, 'WebSearch');
    assert.strictEqual(web.category, 'web');
    assert.strictEqual(web.title, 'Busca web: node streams backpressure');
    const plan = a2.parts.find((p) => p.type === 'text');
    assert.strictEqual(plan.label, 'plano');
    const img = findTool(items, 'ig1');
    assert.strictEqual(img.output, 'Imagem gerada: C:\\Fake\\out.png');
    assert.deepStrictEqual(img.images, [{ kind: 'path', path: 'C:\\Fake\\out.png', mime: 'image/png' }]);
    assert.strictEqual(findTool(items, 'iv1').category, 'read');
    assert.strictEqual(findTool(items, 'iv1').images?.[0]?.path, String.raw`C:\Fake\out.png`);
    assert.deepStrictEqual(items[4], { type: 'notice', id: items[4].id, level: 'info', text: 'Contexto compactado pelo Codex.', ts: 1790000110000, v: 0 });
    assert.deepStrictEqual(items[5].parts.map((p) => p.text), ['Corrigido.']);
    const blob = JSON.stringify(items);
    assert.ok(!blob.includes('SYNTHETIC_BASE64_IMAGE'), 'base64 payloads are dropped');
    assert.ok(!blob.includes('SYNTHETIC HOOK PROMPT'), 'hook prompts are skipped');
    assert.ok(!blob.includes('environment_context'), 'injected context is skipped');
    // turn 3: interrupted, error, in-progress command of a finished turn is an error
    const running = findTool(items, 'c3');
    assert.strictEqual(running.isError, true);
    assert.strictEqual(running.exitCode, null);
    assert.strictEqual(items[8].level, 'warn');
    assert.strictEqual(items[8].text, 'Turno interrompido.');
    assert.strictEqual(items[9].text, 'Erro: Conexão perdida — stream reset');
    // final notice + shape invariants
    const last = items[items.length - 1];
    assert.strictEqual(last.type, 'notice');
    assert.strictEqual(last.text, 'Histórico importado do Codex — 9 mensagens. Novas mensagens continuam esta sessão.');
    const ids = new Set();
    for (const it of items) {
      assert.ok(typeof it.id === 'string' && it.id.startsWith('h_') && !ids.has(it.id), `bad id ${it.id}`);
      ids.add(it.id);
      assert.strictEqual(it.v, 0);
      assert.ok(Number.isFinite(it.ts) && it.ts > 1e12, `ts in ms: ${it.ts}`);
    }
    for (const p of allParts(items)) {
      const pid = p.toolId || p.blockId;
      assert.ok(pid.startsWith('h_') && !ids.has(pid), `bad part id ${pid}`);
      ids.add(pid);
      assert.strictEqual(p.done, true);
      assert.strictEqual(p.v, 0);
      if (p.type === 'tool') for (const k of ['toolId', 'name', 'input', 'title', 'category', 'output', 'isError', 'exitCode', 'startedAt', 'endedAt', 'durationMs', 'structured']) assert.ok(k in p, `tool part missing ${k}`);
    }
    const turnCalls = fake.calls.filter((c) => c.method === 'thread/turns/list');
    assert.ok(turnCalls.every((c) => c.params.itemsView === 'full'));
    assert.ok(onlyReadOnly(fake.calls));
  });

  await test('loadTranscript: turns not served in full are fetched with thread/items/list', async () => {
    const fake = fakeCodex({ threads: [fx.thread], turnsByThread: { [fxId]: fx.turns }, summaryOnly: new Set(['turn-2']) });
    const { items } = await createCatalog({ rpc: fake.rpc }).loadTranscript({ nativeId: fxId });
    const itemCalls = fake.calls.filter((c) => c.method === 'thread/items/list');
    assert.strictEqual(itemCalls.length, 1);
    assert.strictEqual(itemCalls[0].params.turnId, 'turn-2');
    assert.ok(findTool(items, 'm1') && findTool(items, 'f1'), 'full turn-2 items present');
    assert.strictEqual(findTool(items, 'm1').startedAt, 1790000104000, 'entry timestamps used');
  });

  await test('loadTranscript: keeps the most recent maxItems, top notice counts omitted messages', async () => {
    const id = 'big-thread';
    const fake = fakeCodex({ turnsByThread: { [id]: simpleTurns(400, 'b') } });
    const { items, totalMessages, truncated } = await createCatalog({ rpc: fake.rpc }).loadTranscript({ nativeId: id, maxItems: 50 });
    assert.strictEqual(truncated, true);
    assert.strictEqual(totalMessages, 800);
    assert.strictEqual(items.length, 52);
    assert.strictEqual(items[0].type, 'notice');
    assert.strictEqual(items[0].text, '750 mensagens anteriores foram omitidas — mostrando as mais recentes.');
    assert.strictEqual(items[items.length - 2].parts[0].text, 'resposta 399');
    assert.strictEqual(items[items.length - 3].text, 'pergunta 399');
    assert.strictEqual(items[1].text, 'pergunta 375');
    assert.match(items[items.length - 1].text, /^Histórico importado do Codex — 800 mensagens\./);
    const full = fake.calls.filter((c) => c.method === 'thread/turns/list' && c.params.itemsView === 'full');
    const counted = fake.calls.filter((c) => c.method === 'thread/turns/list' && c.params.itemsView === 'notLoaded');
    const pageTurns = full[0].params.limit;
    assert.ok(full.length <= Math.ceil(50 / 2 / pageTurns) + 1, `fetched only what is needed (${full.length} full pages of ${pageTurns} turns)`);
    assert.ok(counted.length >= 1, 'older turns are only counted');
  });

  await test('loadTranscript: long outputs and inputs are truncated with a note', async () => {
    const id = 'long-output';
    const huge = 'L'.repeat(30000) + 'FIM_DA_SAIDA';
    const turns = [{
      id: 'lt', itemsView: 'full', status: 'completed', error: null, startedAt: 1790000000, completedAt: 1790000001, durationMs: 1000,
      items: [
        { type: 'userMessage', id: 'lu', content: [{ type: 'text', text: 'rode', text_elements: [] }] },
        { type: 'commandExecution', id: 'lc', command: 'cat big.log', cwd: 'C:\\x', status: 'completed', aggregatedOutput: huge, exitCode: 0, durationMs: 5 },
        { type: 'mcpToolCall', id: 'lm', server: 's', tool: 't', status: 'completed', arguments: { blob: 'B'.repeat(50000) }, result: { content: [] }, error: null },
        { type: 'agentMessage', id: 'la', text: 'T'.repeat(150000), phase: null },
      ],
    }];
    const fake = fakeCodex({ turnsByThread: { [id]: turns } });
    const { items } = await createCatalog({ rpc: fake.rpc }).loadTranscript({ nativeId: id });
    const out = findTool(items, 'lc').output;
    assert.ok(out.length < 20500, `output clipped (${out.length})`);
    assert.ok(out.includes('saída truncada') && out.endsWith('FIM_DA_SAIDA'), 'keeps head + tail with a note');
    const inp = findTool(items, 'lm').input;
    assert.ok(inp._truncado && inp.preview.length <= 20001);
    const text = allParts(items).find((p) => p.type === 'text').text;
    assert.ok(text.length < 100200 && text.includes('[truncado:'));
    assert.strictEqual(items[0].ts, 1790000000000, 'falls back to the turn start (seconds -> ms)');
  });

  await test('loadTranscript: legacy threads fall back to thread/read includeTurns', async () => {
    const id = 'legacy';
    const fake = fakeCodex({ threads: [{ id }], turnsByThread: { [id]: simpleTurns(2, 'g') }, failTurnsFor: new Set([id]) });
    const { items, totalMessages } = await createCatalog({ rpc: fake.rpc }).loadTranscript({ nativeId: id });
    assert.strictEqual(totalMessages, 4);
    assert.deepStrictEqual(items.map((i) => i.type), ['user', 'assistant', 'user', 'assistant', 'notice']);
    assert.ok(fake.calls.some((c) => c.method === 'thread/read' && c.params.includeTurns === true));
  });

  await test('module API: default catalog functions + rpc injection', async () => {
    assert.strictEqual(typeof history.listSessions, 'function');
    assert.strictEqual(typeof history.loadTranscript, 'function');
    const a = history.getDefaultCatalog();
    assert.strictEqual(history.getDefaultCatalog(), a);
    const b = history.getDefaultCatalog({ codexPath: 'C:\\outro\\codex.exe' });
    assert.notStrictEqual(a, b);
    assert.strictEqual(b.codexPath, 'C:\\outro\\codex.exe');
    history.closeDefaultCatalog();
    assert.strictEqual(new CodexCatalog('X:\\codex.exe').codexPath, 'X:\\codex.exe');
  });
}

// ------------------------------------------------------------------ real smoke

function findCodex() {
  if (process.env.CODEX_PATH && fs.existsSync(process.env.CODEX_PATH)) return process.env.CODEX_PATH;
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const candidates = process.platform === 'win32'
    ? [path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'), path.join(home, '.local', 'bin', 'codex.exe'), path.join(appData, 'npm', 'codex.cmd')]
    : [path.join(home, '.local', 'bin', 'codex'), '/usr/local/bin/codex', '/opt/homebrew/bin/codex'];
  const hit = candidates.find((p) => fs.existsSync(p));
  if (hit) return hit;
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['codex'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return lines.find((l) => /\.exe$/i.test(l)) || lines[0] || null;
  } catch { return null; }
}

async function smoke() {
  console.log('codex-history (real codex, read-only)');
  if (process.env.CODEX_HISTORY_SMOKE === '0') { console.log('  skip disabled by CODEX_HISTORY_SMOKE=0'); return; }
  const codex = findCodex();
  if (!codex) { console.log('  skip codex not found'); return; }
  const folder = process.env.CODEX_HISTORY_SMOKE_DIR || path.resolve(__dirname, '..');
  const cat = createCatalog({ codexPath: codex, idleMs: 5000 });
  try {
    await test('real: listSessions + loadTranscript without resuming anything', async () => {
      let t = Date.now();
      const list = await cat.listSessions({ folder });
      const coldMs = Date.now() - t;
      const st = cat.lastListStats;
      console.log(`       list: ${list.length} sessions in ${coldMs} ms cold (spawn+init ${cat.serverInfo?.startedInMs} ms; scanned ${st.scanned} threads / ${st.pages} pages; sub-agents ${st.subAgents}, ephemeral ${st.ephemeral}; counts ${st.countMs} ms)`);
      for (const s of list.slice(0, 10)) {
        console.log(`       - ${s.nativeId} | ${s.title.slice(0, 40)} | msgs ${s.messageCount} | ${s.source} | ${new Date(s.createdAt).toISOString()} | inUse ${s.inUse}${s.extra.subAgents ? ' | sub ' + s.extra.subAgents : ''}`);
        assert.ok(s.createdAt > 1.5e12 && s.updatedAt >= s.createdAt - 1000, 'timestamps in ms');
      }
      t = Date.now();
      await cat.listSessions({ folder });
      console.log(`       list again (warm, same app-server): ${Date.now() - t} ms`);
      if (!list.length) return;
      const target = list[0];
      t = Date.now();
      const tr = await cat.loadTranscript({ nativeId: target.nativeId, cwd: target.cwd });
      const kinds = {};
      for (const it of tr.items) kinds[it.type] = (kinds[it.type] || 0) + 1;
      const partKinds = {};
      for (const p of allParts(tr.items)) { const k = p.type === 'tool' ? `tool:${p.name}` : p.type; partKinds[k] = (partKinds[k] || 0) + 1; }
      console.log(`       transcript ${target.nativeId}: ${tr.items.length} items in ${Date.now() - t} ms; totalMessages ${tr.totalMessages}; truncated ${tr.truncated}`);
      console.log(`       item types ${JSON.stringify(kinds)}; part types ${JSON.stringify(partKinds)}`);
      assert.strictEqual(tr.items[tr.items.length - 1].type, 'notice');
      const loaded = await cat.request('thread/loaded/list', {});
      console.log(`       threads loaded in the catalog's app-server after reading: ${(loaded.data || []).length}`);
      assert.strictEqual((loaded.data || []).length, 0, 'nothing was resumed/loaded');
    });
  } finally {
    const p = cat.proc;
    cat.close();
    if (p) {
      const exited = await new Promise((r) => { if (p.exitCode !== null) return r(true); const tm = setTimeout(() => r(false), 3000); p.once('exit', () => { clearTimeout(tm); r(true); }); });
      console.log(`       app-server closed: ${exited}`);
    }
  }
}

(async () => {
  const t0 = Date.now();
  await offline();
  await smoke();
  console.log(`${passed} passed${process.exitCode ? ', some FAILED' : ''} (${Date.now() - t0} ms)`);
})();
