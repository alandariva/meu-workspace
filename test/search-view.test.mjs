// Renderer side of the conversation search (src/renderer/src/lib/search.ts): locating a result
// in a transcript, snippets and the highlighted words.
// Run: node --no-warnings test/search-view.test.mjs
import assert from 'node:assert/strict';
import { locateHit, splitSnippet, findMatches, foldSameLength } from '../src/renderer/src/lib/search.ts';

let passed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
};

const kid = { type: 'tool', toolId: 'kid', startedAt: 30 };
const task = { type: 'tool', toolId: 'task', startedAt: 20, children: [kid] };
const items = [
  { type: 'user', id: 'u1', ts: 1 },
  { type: 'assistant', id: 'a1', ts: 10, parts: [{ type: 'text', blockId: 'x', startedAt: 10 }, task] },
  { type: 'notice', id: 'h_n', ts: 40 },
  { type: 'notice', id: 'h_n_2', ts: 50 },
];
const ids = (r) => r && [r.item.id, r.chain.map((p) => p.toolId || p.blockId).join('>')];

check('locate: by item and part, with the path down to nested activity', () => {
  assert.deepEqual(ids(locateHit(items, { item: 'a1', part: 'kid', ts: 30, kind: 'tool' })), ['a1', 'task>kid']);
  assert.deepEqual(ids(locateHit(items, { item: 'u1', part: null, ts: 1, kind: 'user' })), ['u1', '']);
});
check('locate: renumbered histories fall back to the part, then to the time', () => {
  assert.deepEqual(ids(locateHit(items, { item: 'other', part: 'x', ts: 10, kind: 'assistant' })), ['a1', 'x']);
  assert.deepEqual(ids(locateHit(items, { item: 'h_n', part: null, ts: 50, kind: 'notice' })), ['h_n', '']); // id wins
  assert.deepEqual(ids(locateHit(items, { item: 'h_n_9', part: null, ts: 50, kind: 'notice' })), ['h_n_2', '']);
  assert.deepEqual(ids(locateHit(items, { item: 'gone', part: 'gone', ts: 20, kind: 'tool' })), ['a1', 'task']);
  assert.equal(locateHit(items, { item: 'gone', part: null, ts: 999, kind: 'user' }), null);
});
check('snippet: marked runs', () => {
  assert.deepEqual(splitSnippet('a \u0002bc\u0003 d').map((s) => [s.text, s.mark]), [['a ', false], ['bc', true], [' d', false]]);
});
check('matches: accents and case ignored, offsets preserved, prefix vs exact, pieces in sequence', () => {
  const text = 'A Migração (src/db) migrou; emigrar não.';
  assert.equal(foldSameLength(text).length, text.length);
  const words = (terms) => findMatches(text, terms).map(([a, b]) => text.slice(a, b));
  assert.deepEqual(words([{ tokens: ['migra'], exact: false }]), ['Migra']);
  assert.deepEqual(words([{ tokens: ['migr'], exact: false }]), ['Migr', 'migr']);
  assert.deepEqual(words([{ tokens: ['migr'], exact: true }]), []);
  assert.deepEqual(words([{ tokens: ['migração'], exact: true }]), ['Migração']);
  assert.deepEqual(words([{ tokens: ['src', 'db'], exact: false }]), ['src/db']);
});

console.log(`\n${passed} verificações`);
