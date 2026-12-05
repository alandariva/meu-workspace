// "Atividade" list and the attention marks (precisa de você / não lida).
import assert from 'node:assert';

const { attentionOf, permissionText, needsYou, attentionCounts, activityIds, stableOrder } = await import('../src/renderer/src/lib/attention.js');

let passed = 0;
const test = (name, fn) => { try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; } };

console.log('attentionOf');
test('nothing pending: null', () => assert.strictEqual(attentionOf({}), null));
test('a permission asks for approval', () => assert.deepStrictEqual(attentionOf({ permission: { permKind: 'command', ts: 5 } }), { kind: 'approval', text: 'aprovar comando', ts: 5 }));
test('a question permission is a question', () => assert.strictEqual(permissionText({ permKind: 'elicitation' }).kind, 'question'));
test('a tool without a known kind names the tool', () => assert.strictEqual(permissionText({ permKind: 'tool', toolName: 'Write' }).text, 'aprovar Write'));
test('a pending interface is a question', () => assert.deepStrictEqual(attentionOf({ ui: { ts: 7 } }), { kind: 'question', text: 'responder pergunta', ts: 7 }));
test('waiting for the user wins over unread', () => assert.strictEqual(attentionOf({ permission: { permKind: 'plan' }, unseen: { kind: 'done', ts: 1 } }).kind, 'approval'));
test('unread error keeps a short detail', () => {
  const a = attentionOf({ unseen: { kind: 'error', ts: 3, detail: 'x'.repeat(200) } });
  assert.strictEqual(a.kind, 'error');
  assert.ok(a.text.startsWith('erro: ') && a.text.length <= 6 + 80);
});
test('unread done', () => assert.deepStrictEqual(attentionOf({ unseen: { kind: 'done', ts: 9 } }), { kind: 'done', text: 'terminou, não visto', ts: 9 }));
test('needsYou: approvals and questions only', () => {
  assert.ok(needsYou({ kind: 'approval' }) && needsYou({ kind: 'question' }));
  assert.ok(!needsYou({ kind: 'done' }) && !needsYou({ kind: 'error' }) && !needsYou(null));
});
test('attentionCounts splits needs and unread', () => assert.deepStrictEqual(
  attentionCounts([{ kind: 'approval' }, null, { kind: 'done' }, { kind: 'error' }, { kind: 'question' }]),
  { needs: 2, unread: 2 },
));

console.log('activityIds');
const metas = [
  { id: 'a', t: 10 }, { id: 'b', t: 30 }, { id: 'c', t: 20, archivedAt: 5 }, { id: 'd', t: 40 }, { id: 'e', t: 5 },
];
test('newest first, archived left out, limited', () => assert.deepStrictEqual(activityIds(metas, { recency: (m) => m.t, limit: 3 }), ['d', 'b', 'a']));
test('default limit is 10', () => assert.strictEqual(activityIds(Array.from({ length: 15 }, (_, i) => ({ id: String(i) })), { recency: () => 0 }).length, 10));

console.log('stableOrder');
test('without a held order the new one is used', () => assert.deepStrictEqual(stableOrder(null, ['x', 'y'], new Set(['x', 'y'])), ['x', 'y']));
test('held rows keep their places when the live order changes', () => assert.deepStrictEqual(stableOrder(['a', 'b', 'c'], ['c', 'a', 'b'], new Set(['a', 'b', 'c'])), ['a', 'b', 'c']));
test('a row that left the live top stays while still eligible', () => assert.deepStrictEqual(stableOrder(['a', 'b', 'c'], ['n', 'a', 'b'], new Set(['a', 'b', 'c', 'n'])), ['a', 'b', 'c', 'n']));
test('new rows go to the end', () => assert.deepStrictEqual(stableOrder(['a', 'b'], ['n', 'a', 'b'], new Set(['a', 'b', 'n'])), ['a', 'b', 'n']));
test('deleted or archived rows leave', () => assert.deepStrictEqual(stableOrder(['a', 'b', 'c'], ['a', 'c'], new Set(['a', 'c'])), ['a', 'c']));

console.log(`\n${passed} passed`);
