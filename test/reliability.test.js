'use strict';
// Data safety and window handling: atomic writes (including a process killed in the middle
// of them), sessions that cannot be read are never overwritten, taskbar attention and focus.
// Run: node test/reliability.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { writeFileAtomic, removeLeftovers } = require('../src/main/atomic-write');
const { SessionManager } = require('../src/main/session-manager');
const { StorageService } = require('../src/main/storage');
const { SearchHost } = require('../src/main/search/host');
const { focusWindow, requestAttention, stopAttentionOnFocus } = require('../src/main/window-attention');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-rel-'));
const read = (f) => fs.readFileSync(f, 'utf8');
const leftovers = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));

// Runs fn with fs[name] replaced.
function withFs(name, impl, fn) {
  const original = fs[name];
  fs[name] = (...args) => impl(original, ...args);
  try { return fn(); } finally { fs[name] = original; }
}
const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

(async () => {
  console.log('gravação atômica');
  const dir = path.join(tmp, 'a');
  const file = path.join(dir, 'sub', 'dados.json');
  await test('creates folders, writes and replaces without leaving temporary files', () => {
    writeFileAtomic(file, 'um');
    writeFileAtomic(file, 'dois');
    assert.strictEqual(read(file), 'dois');
    assert.deepStrictEqual(leftovers(path.dirname(file)), []);
  });
  await test('a failure while writing (full disk) keeps the old content', () => {
    assert.throws(() => withFs('fsyncSync', () => fail('ENOSPC'), () => writeFileAtomic(file, 'três')), /ENOSPC/);
    assert.strictEqual(read(file), 'dois');
    assert.deepStrictEqual(leftovers(path.dirname(file)), []);
  });
  await test('a file held by another program is retried; if it stays held, the old content stays', () => {
    let calls = 0;
    withFs('renameSync', (real, ...a) => (++calls < 3 ? fail('EPERM') : real(...a)), () => writeFileAtomic(file, 'quatro'));
    assert.strictEqual(calls, 3);
    assert.strictEqual(read(file), 'quatro');
    assert.throws(() => withFs('renameSync', () => fail('EBUSY'), () => writeFileAtomic(file, 'cinco')), /EBUSY/);
    assert.strictEqual(read(file), 'quatro');
    assert.deepStrictEqual(leftovers(path.dirname(file)), []);
  });
  await test('killing the process in the middle of writes never leaves a partial file', async () => {
    const target = path.join(tmp, 'kill.json');
    const script = path.join(tmp, 'writer.js');
    fs.writeFileSync(script, `
      const { writeFileAtomic } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'main', 'atomic-write'))});
      const docs = ['a', 'b'].map((c) => JSON.stringify({ c, text: c.repeat(4e6) }));
      writeFileAtomic(process.argv[2], docs[0]);
      process.stdout.write('go');
      for (let i = 1; ; i++) writeFileAtomic(process.argv[2], docs[i % 2]);`);
    for (let round = 0; round < 8; round++) {
      const child = spawn(process.execPath, [script, target], { stdio: ['ignore', 'pipe', 'inherit'] });
      const exited = new Promise((r) => child.once('exit', r));
      await new Promise((r) => child.stdout.once('data', r));
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 200));
      child.kill('SIGKILL');
      await exited;
      const doc = JSON.parse(read(target));
      assert.strictEqual(doc.text.length, 4e6);
    }
    removeLeftovers(tmp);
    assert.deepStrictEqual(leftovers(tmp), []);
  });
  await test('only the app\'s own unfinished writes are cleaned up', () => {
    const d = path.join(tmp, 'clean');
    fs.mkdirSync(d);
    for (const n of ['x.json', 'x.json.123.4.tmp', 'notas.tmp', 'x.json.bak']) fs.writeFileSync(path.join(d, n), '1');
    removeLeftovers(d);
    assert.deepStrictEqual(fs.readdirSync(d).sort(), ['notas.tmp', 'x.json', 'x.json.bak']);
  });

  console.log('sessões');
  const userData = path.join(tmp, 'userData');
  const make = () => new SessionManager({ userData, emit: () => {}, getCommandPath: () => 'claude' });
  const warn = console.warn;
  await test('saved and reloaded; leftovers removed at start', async () => {
    const m = make();
    const meta = m.create({ provider: 'claude', cwd: tmp });
    await m.saveSnapshot(meta.id, { fields: {}, length: 1, changed: [[0, { id: 'u1' }]] });
    fs.writeFileSync(path.join(userData, 'sessions', `${meta.id}.json.9.9.tmp`), '{"meta"');
    const again = make();
    assert.strictEqual((await again.load(meta.id)).snapshot.items[0].id, 'u1');
    assert.deepStrictEqual(leftovers(path.join(userData, 'sessions')), []);
  });
  await test('archiving is kept in the session metadata and undone with null', async () => {
    const m = make();
    const meta = m.create({ provider: 'claude', cwd: tmp });
    await m.update(meta.id, { archivedAt: 1234 });
    assert.strictEqual(make().metas.get(meta.id).archivedAt, 1234);
    await m.update(meta.id, { archivedAt: 'ontem' });
    assert.strictEqual(make().metas.get(meta.id).archivedAt, 1234, 'not a time: ignored');
    await m.update(meta.id, { archivedAt: null });
    assert.ok(!('archivedAt' in make().metas.get(meta.id)));
  });
  await test('waiting for the usage limit is known without opening the session', async () => {
    const m = make();
    const meta = m.create({ provider: 'claude', cwd: tmp });
    const save = (fields) => m.saveSnapshot(meta.id, { fields, length: 0, changed: [] });
    await save({ autoResume: false, limitWait: { since: 1 } });
    assert.ok(!('limitResume' in make().metas.get(meta.id)));
    await save({ autoResume: true, limitWait: { since: 1 } });
    assert.strictEqual(make().metas.get(meta.id).limitResume, true);
    await save({ autoResume: true, limitWait: null });
    assert.ok(!('limitResume' in make().metas.get(meta.id)));
  });
  await test('a session that cannot be read is never replaced by an empty one', async () => {
    const m = make();
    const meta = m.create({ provider: 'claude', cwd: tmp });
    const f = m.file(meta.id);
    const damaged = '{"meta":{"id":"' + meta.id + '"},"snapshot":{"items":[{"text":"importante"';
    fs.writeFileSync(f, damaged);
    await assert.rejects(() => m.load(meta.id));
    await assert.rejects(() => m.saveSnapshot(meta.id, { fields: {}, length: 0, changed: [] }));
    assert.strictEqual(read(f), damaged);
    const warnings = [];
    console.warn = (t) => warnings.push(t);
    try { assert.ok(!make().metas.has(meta.id)); } finally { console.warn = warn; }
    assert.ok(warnings.some((w) => w.includes(f)), 'the damaged file is reported');
    // Metadata updates have their own file and cannot overwrite a damaged transcript.
    await m.update(meta.id, { title: 'novo' });
    assert.strictEqual(read(f), damaged);
  });
  await test('a failed write during a turn does not take the event stream down', async () => {
    const events = [];
    const m = new SessionManager({ userData, emit: (batch) => events.push(...batch), getCommandPath: () => null });
    const meta = m.create({ provider: 'gemini', cwd: tmp });
    const error = console.error;
    console.error = () => {};
    try {
      m.writeMeta = async () => { throw fail('EBUSY'); };
      m.onProviderEvent(meta.id, { meta: {} }, { kind: 'turn.end', ts: Date.now() });
      await m.disposeAll();
      assert.strictEqual(events[0].kind, 'turn.end');
    } finally { console.error = error; }
  });

  await test('turn metadata leaves the transcript in place and queued patches preserve other messages', async () => {
    const m = make();
    const meta = m.create({ provider: 'gemini', cwd: tmp });
    const unchanged = { id: 'u0', type: 'user', text: 'primeira mensagem' };
    await m.saveSnapshot(meta.id, { fields: {}, length: 1, changed: [[0, unchanged]] });
    const before = read(m.file(meta.id));
    m.onProviderEvent(meta.id, { meta: {} }, { kind: 'turn.end', ts: Date.now() });
    assert.strictEqual(read(m.file(meta.id)), before);
    await m.transcripts.drain();
    assert.strictEqual(make().metas.get(meta.id).turns, 1);
    const append = m.saveSnapshot(meta.id, { fields: {}, length: 2, changed: [[1, { id: 'a0', text: 'rascunho' }]] });
    const finish = m.saveSnapshot(meta.id, { fields: {}, length: 2, changed: [[1, { id: 'a0', text: 'final' }]] });
    await Promise.all([append, finish]);
    assert.deepStrictEqual((await m.load(meta.id)).snapshot.items, [unchanged, { id: 'a0', text: 'final' }]);
    await m.disposeAll();
  });

  await test('legacy tool results stay available on demand and are pruned without erasing chat or previews', async () => {
    const root = path.join(tmp, 'storage');
    const m = new SessionManager({ userData: root, emit: () => {}, getCommandPath: () => null });
    const search = new SearchHost({ userData: root, getCodexPath: () => null });
    const storage = new StorageService({ sessions: m, search, getSettings: () => ({}) });
    const meta = m.create({ provider: 'gemini', cwd: tmp });
    const output = 'prévia do resultado\n' + 'x'.repeat(9000) + '\npalavrararabusca';
    const tool = { type: 'tool', toolId: 't0', name: 'Bash', done: true, input: { command: 'test' }, output, structured: { stderr: 'stderr' } };
    const user = { id: 'u0', type: 'user', text: 'mensagem preservada' };
    m.writeData(meta.id, { meta, snapshot: { items: [user, { id: 'a0', type: 'assistant', parts: [tool] }] } });
    try {
      const { snapshot } = await m.load(meta.id);
      const compact = snapshot.items[1].parts[0];
      assert.ok(compact.output.length < output.length && compact.detailId);
      assert.deepStrictEqual(await m.toolResult(meta.id, compact.detailId), { output, structured: { stderr: 'stderr' } });
      await search.refresh(meta.id);
      const query = { q: 'palavrararabusca', key: `app:${meta.id}` };
      assert.strictEqual((await search.search(query)).groups.length, 1);
      const plan = await storage.plan({ kind: 'details', sessionId: meta.id });
      assert.ok(plan.bytes > 0 && plan.count === 1);
      const clean = await storage.clean(plan.token);
      assert.deepStrictEqual(clean.details[meta.id], [compact.detailId]);
      assert.deepStrictEqual(clean.errors, []);
      assert.strictEqual(await m.toolResult(meta.id, compact.detailId), null);
      assert.strictEqual((await search.search(query)).groups.length, 0);
      const pruned = (await m.load(meta.id)).snapshot.items;
      assert.deepStrictEqual(pruned[0], user);
      assert.strictEqual(pruned[1].parts[0].output, compact.output);
      assert.deepStrictEqual(pruned[1].parts[0].input, tool.input);
      assert.strictEqual(pruned[1].parts[0].detailsRemoved, true);
      const cache = await storage.plan({ kind: 'search' });
      assert.strictEqual((await storage.clean(cache.token)).count, 1);
      assert.ok(!fs.existsSync(search.dbFile));
      assert.strictEqual((await m.load(meta.id)).snapshot.items[0].text, user.text);
      await search.refresh(meta.id);
      assert.strictEqual((await search.search({ ...query, q: user.text })).groups.length, 1);
    } finally { await search.dispose(); await m.disposeAll(); }
  });

  await test('log cleanup respects age, active sessions and changes since confirmation', async () => {
    const m = make();
    const search = new SearchHost({ userData, getCodexPath: () => null });
    let retention = 0;
    const storage = new StorageService({ sessions: m, search, getSettings: () => ({ logRetentionDays: retention }) });
    const ids = ['old', 'changed', 'busy', 'recent'];
    for (const id of ids) fs.writeFileSync(m.logFile(id), id);
    const old = new Date(Date.now() - 35 * 86400000);
    for (const id of ids.slice(0, 3)) fs.utimesSync(m.logFile(id), old, old);
    m.providers.set('busy', { busy: true });
    const plan = await storage.plan({ kind: 'logs', days: 30 });
    assert.strictEqual(plan.count, 2);
    fs.appendFileSync(m.logFile('changed'), '\nnew');
    const result = await storage.clean(plan.token);
    assert.strictEqual(result.count, 1);
    assert.strictEqual(result.skipped, 1);
    assert.ok(!fs.existsSync(m.logFile('old')));
    for (const id of ids.slice(1)) assert.ok(fs.existsSync(m.logFile(id)));
    m.providers.clear();
    await storage.retainLogs();
    assert.ok(fs.existsSync(m.logFile('busy')));
    retention = 30;
    await storage.retainLogs();
    assert.ok(!fs.existsSync(m.logFile('busy')));

    const logAt = (id, daysAgo) => {
      const file = m.logFile(id);
      fs.writeFileSync(file, id);
      const date = new Date(Date.now() - daysAgo * 86400000);
      fs.utimesSync(file, date, date);
      return file;
    };
    const weekOld = logAt('week-old', 8);
    const sixDaysOld = logAt('six-days-old', 6);
    await storage.retainLogs();
    assert.ok(fs.existsSync(weekOld), 'explicit 30-day retention takes precedence over the default');
    retention = undefined;
    await storage.retainLogs();
    assert.ok(!fs.existsSync(weekOld), 'an unset retention policy defaults to seven days');
    assert.ok(fs.existsSync(sixDaysOld));
  });

  console.log('janela');
  const fakeWin = (state) => {
    const calls = [];
    const handlers = {};
    return {
      calls, handlers,
      isDestroyed: () => !!state.destroyed, isMinimized: () => !!state.minimized, isVisible: () => !state.hidden, isFocused: () => !!state.focused,
      restore: () => calls.push('restore'), show: () => calls.push('show'), focus: () => calls.push('focus'),
      flashFrame: (on) => calls.push(`flash:${on}`), on: (ev, fn) => { handlers[ev] = fn; },
    };
  };
  await test('focus restores a minimized or hidden window', () => {
    const w = fakeWin({ minimized: true, hidden: true });
    assert.strictEqual(focusWindow(w), true);
    assert.deepStrictEqual(w.calls, ['restore', 'show', 'focus']);
    assert.strictEqual(focusWindow(null), false);
    assert.strictEqual(focusWindow(fakeWin({ destroyed: true })), false);
  });
  await test('attention only while unfocused, and it stops on focus', () => {
    const w = fakeWin({});
    stopAttentionOnFocus(w);
    assert.strictEqual(requestAttention(w), true);
    w.handlers.focus();
    assert.deepStrictEqual(w.calls, ['flash:true', 'flash:false']);
    assert.strictEqual(requestAttention(fakeWin({ focused: true })), false);
  });

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may still hold a handle */ }
  console.log(`\n${passed} ok, ${failed} falhas`);
  process.exit(failed ? 1 : 0);
})();
