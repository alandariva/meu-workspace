'use strict';
// App tasks (src/main/app-tasks.js): lifecycle, revisions, output tail and deltas, retention,
// cancellation. Run: node test/app-tasks.test.js
const assert = require('assert');
const { TaskRegistry } = require('../src/main/app-tasks');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

function registry(opts = {}) {
  const sent = [];
  const reg = new TaskRegistry({ send: (channel, payload) => sent.push({ channel, payload }), flushMs: 0, ...opts });
  return { reg, sent, updates: () => sent.filter((s) => s.channel === 'tasks:update').map((s) => s.payload), outputs: () => sent.filter((s) => s.channel === 'tasks:output').map((s) => s.payload) };
}

(async () => {
  await test('a task goes from running to finished, with a revision per change', () => {
    const { reg, updates } = registry();
    const id = reg.start({ kind: 'k', title: 'Tarefa', detail: 'd' });
    reg.progress(id, 'passo 1');
    reg.progress(id, 'passo 1'); // same text: no event
    reg.finish(id, { status: 'completed', summary: 'pronto' });
    reg.finish(id, { status: 'failed' }); // already finished: ignored
    const u = updates();
    assert.deepStrictEqual(u.map((x) => x.task.rev), [1, 2, 3]);
    const last = u[2].task;
    assert.strictEqual(last.status, 'completed');
    assert.strictEqual(last.summary, 'pronto');
    assert.strictEqual(last.progress, null);
    assert.ok(last.endedAt >= last.startedAt);
    assert.ok(!('output' in last) && !('canceller' in last), 'metadata events carry no output nor functions');
  });

  await test('output goes out as numbered deltas and list() has the whole tail', () => {
    const { reg, outputs } = registry();
    const id = reg.start({ kind: 'k', title: 't' });
    reg.log(id, 'linha 1');
    reg.log(id, 'linha 2\n');
    assert.deepStrictEqual(outputs(), [{ id, seq: 1, text: 'linha 1\n' }, { id, seq: 2, text: 'linha 2\n' }]);
    const [t] = reg.list();
    assert.strictEqual(t.output, 'linha 1\nlinha 2\n');
    assert.strictEqual(t.outputSeq, 2);
  });

  await test('deltas are batched while a flush is pending', async () => {
    const { reg, outputs } = registry({ flushMs: 20 });
    const id = reg.start({ kind: 'k', title: 't' });
    reg.log(id, 'a');
    reg.log(id, 'b');
    assert.strictEqual(outputs().length, 0);
    await new Promise((r) => setTimeout(r, 60));
    assert.deepStrictEqual(outputs(), [{ id, seq: 1, text: 'a\nb\n' }]);
    reg.log(id, 'c');
    reg.finish(id); // finishing flushes first
    assert.deepStrictEqual(outputs()[1], { id, seq: 2, text: 'c\n' });
    reg.dispose();
  });

  await test('only the tail of a long output is kept', () => {
    const { reg } = registry({ maxOutput: 10 });
    const id = reg.start({ kind: 'k', title: 't' });
    reg.log(id, '0123456789');
    reg.log(id, 'abc');
    const [t] = reg.list();
    assert.strictEqual(t.output.length, 10);
    assert.ok(t.output.endsWith('abc\n'));
    assert.strictEqual(t.outputDropped, 5);
  });

  await test('finished tasks beyond the limit are dropped (running ones never)', () => {
    const { reg, updates } = registry({ keep: 2 });
    const running = reg.start({ kind: 'k', title: 'rodando' });
    const ids = [1, 2, 3].map((n) => reg.start({ kind: 'k', title: `t${n}` }));
    for (const id of ids) reg.finish(id);
    assert.deepStrictEqual(reg.list().map((t) => t.title), ['rodando', 't2', 't3']);
    assert.deepStrictEqual(updates().find((u) => u.removed)?.removed, [ids[0]]);
    assert.strictEqual(reg.get(running).status, 'running');
  });

  await test('the latest retained result survives pruning until a newer check finishes', () => {
    const { reg, updates } = registry({ keep: 2 });
    const check = () => reg.start({ kind: 'updates-check', title: 'Verificação', keepLatest: true });
    const first = check();
    reg.finish(first);
    const next = check();
    const olderTask = reg.start({ kind: 'k', title: 'Tarefa anterior' });
    const newerTask = reg.start({ kind: 'k', title: 'Tarefa recente' });
    reg.finish(olderTask);
    reg.finish(newerTask);
    assert.deepStrictEqual(reg.list().map((t) => t.id), [first, next, newerTask]);

    reg.finish(next);
    assert.deepStrictEqual(reg.list().map((t) => t.id), [next, newerTask]);
    assert.deepStrictEqual(updates().at(-1).removed, [first]);
  });

  await test('cancel calls the owner once; tasks without a canceller cannot be canceled', () => {
    const { reg } = registry();
    let calls = 0;
    const id = reg.start({ kind: 'k', title: 't', cancel: () => { calls++; } });
    assert.strictEqual(reg.get(id).cancelable, true);
    assert.strictEqual(reg.cancel(id), true);
    assert.strictEqual(reg.cancel(id), false, 'second request while canceling');
    assert.strictEqual(calls, 1);
    assert.strictEqual(reg.get(id).canceling, true);
    reg.finish(id, { status: 'canceled' });
    assert.strictEqual(reg.get(id).cancelable, false);
    const plain = reg.start({ kind: 'k', title: 'sem cancelar' });
    assert.strictEqual(reg.cancel(plain), false);
    assert.strictEqual(reg.cancel('nao-existe'), false);
  });

  console.log(`\n${passed} verificações das tarefas do app ${failed ? `com ${failed} FALHAS` : 'ok'}`);
  if (failed) process.exitCode = 1;
})();
