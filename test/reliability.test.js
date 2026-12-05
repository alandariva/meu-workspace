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
  await test('saved and reloaded; leftovers removed at start', () => {
    const m = make();
    const meta = m.create({ provider: 'claude', cwd: tmp });
    m.saveSnapshot(meta.id, { items: [{ id: 'u1' }] });
    fs.writeFileSync(path.join(userData, 'sessions', `${meta.id}.json.9.9.tmp`), '{"meta"');
    const again = make();
    assert.strictEqual(again.load(meta.id).snapshot.items[0].id, 'u1');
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
  await test('a session that cannot be read is never replaced by an empty one', async () => {
    const m = make();
    const meta = m.create({ provider: 'claude', cwd: tmp });
    const f = m.file(meta.id);
    const damaged = '{"meta":{"id":"' + meta.id + '"},"snapshot":{"items":[{"text":"importante"';
    fs.writeFileSync(f, damaged);
    assert.throws(() => m.load(meta.id));
    assert.throws(() => m.saveSnapshot(meta.id, { items: [] }));
    await assert.rejects(() => m.update(meta.id, { title: 'novo' }));
    // A read refused for a moment (antivirus) is not an empty session either.
    assert.throws(() => withFs('readFileSync', () => fail('EBUSY'), () => m.saveSnapshot(meta.id, { items: [] })), /EBUSY/);
    assert.strictEqual(read(f), damaged);
    const warnings = [];
    console.warn = (t) => warnings.push(t);
    try { assert.ok(!make().metas.has(meta.id)); } finally { console.warn = warn; }
    assert.ok(warnings.some((w) => w.includes(f)), 'the damaged file is reported');
    assert.strictEqual(read(f), damaged);
  });
  await test('a failed write during a turn does not take the event stream down', () => {
    const m = make();
    const meta = m.create({ provider: 'gemini', cwd: tmp });
    const error = console.error;
    console.error = () => {};
    try {
      withFs('renameSync', () => fail('EBUSY'), () => assert.doesNotThrow(() => m.onProviderEvent(meta.id, { meta: {} }, { kind: 'turn.end', ts: Date.now() })));
    } finally { console.error = error; clearTimeout(m.flushTimer); }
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
