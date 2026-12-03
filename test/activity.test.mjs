// Transcript view modes (src/renderer/src/lib/activity.ts): grouping and summaries.
// Run: node --no-warnings test/activity.test.mjs
import assert from 'node:assert/strict';
import { segmentParts, summarizeGroup, isRelevantError, activityKind } from '../src/renderer/src/lib/activity.ts';
import { createSessionState, applyEvent } from '../src/renderer/src/store/session.ts';

let passed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
};

const text = (id, t = 'x') => ({ type: 'text', blockId: id, text: t, startedAt: 0, done: true, v: 0 });
const think = (id, startedAt, endedAt, done = true) => ({ type: 'thinking', blockId: id, text: '', startedAt, endedAt, done, v: 0 });
const tool = (id, category, startedAt, endedAt, extra = {}) => ({ type: 'tool', toolId: id, name: category, category, startedAt, endedAt, durationMs: endedAt - startedAt, done: true, v: 0, ...extra });

check('segments: activities between texts become one group each', () => {
  const segs = segmentParts([think('a', 0, 1), tool('b', 'bash', 1, 2), text('t1'), tool('c', 'read', 3, 4), tool('d', 'edit', 4, 5), text('t2')]);
  assert.deepEqual(segs.map((s) => s.kind === 'text' ? s.key : `${s.key}[${s.parts.length}]`), ['grp:a[2]', 't1', 'grp:c[2]', 't2']);
});

check('segments: the group key stays the same while it grows (live)', () => {
  const parts = [text('t'), tool('x', 'bash', 0, 1)];
  const k1 = segmentParts(parts)[1].key;
  parts.push(tool('y', 'read', 1, 2));
  assert.equal(segmentParts(parts)[1].key, k1);
});

check('summary: counts by kind, wall-clock span, ok status', () => {
  const s = summarizeGroup([think('a', 1000, 2000), tool('b', 'bash', 2000, 5000), tool('c', 'bash', 2500, 3000), tool('d', 'read', 5000, 5500)]);
  assert.deepEqual(s.counts.map((c) => c.label), ['1 raciocínio', '2 comandos', '1 leitura']);
  assert.equal(s.durationMs, 4500); // 1000 → 5500, the parallel command is not counted twice
  assert.equal(s.status, 'ok');
  assert.equal(s.total, 4);
});

check('summary: running group uses now, shows the current activity, waits for approval', () => {
  const running = { ...tool('b', 'bash', 1000, 0, { title: 'Shell: npm test' }), done: false, endedAt: undefined };
  const s = summarizeGroup([tool('a', 'read', 0, 500), running], 3000);
  assert.equal(s.status, 'running');
  assert.equal(s.durationMs, 3000);
  assert.equal(s.current, 'Shell: npm test');
  assert.equal(summarizeGroup([running], 3000, new Set(['b'])).status, 'waiting');
  // Tail of a running turn, between two commands: still in progress, timed up to now.
  const gap = summarizeGroup([tool('a', 'read', 0, 500)], 2000, undefined, true);
  assert.equal(gap.status, 'running');
  assert.equal(gap.durationMs, 2000);
});

check('summary: relevant errors only (interrupted and empty grep are not)', () => {
  const failed = tool('e', 'bash', 0, 1, { isError: true, exitCode: 2, output: 'boom' });
  const grepNothing = tool('g', 'search', 0, 1, { isError: true, exitCode: 1, output: '' });
  const cut = tool('i', 'bash', 0, 1, { isError: true, interrupted: true });
  assert.ok(isRelevantError(failed));
  assert.ok(!isRelevantError(grepNothing));
  assert.ok(!isRelevantError(cut));
  const s = summarizeGroup([failed, grepNothing, cut]);
  assert.deepEqual(s.errors.map((e) => e.toolId), ['e']);
  assert.equal(s.status, 'error');
  assert.equal(summarizeGroup([cut]).status, 'interrupted');
});

check('kinds: unknown tool categories count as tools', () => {
  assert.equal(activityKind(tool('x', 'weird', 0, 1)), 'other');
  assert.equal(activityKind(think('t', 0, 1)), 'thinking');
});

check('grouping follows the event stream and never changes the parts', () => {
  const s = createSessionState({ id: 's', provider: 'claude', cwd: '.', title: '', model: '', effort: '', permissionMode: 'ask', nativeId: null, createdAt: 0, updatedAt: 0 });
  let ts = 0;
  const ev = (kind, p = {}) => applyEvent(s, { sessionId: 's', kind, ts: (ts += 10), ...p });
  ev('turn.start', { turnId: 't' });
  ev('block.start', { blockId: 'th', blockType: 'thinking' });
  ev('block.end', { blockId: 'th' });
  ev('tool.start', { toolId: 'b1', name: 'Bash', category: 'bash', input: { command: 'ls' } });
  const item = s.items[0];
  let segs = segmentParts(item.parts);
  assert.equal(segs.length, 1);
  assert.equal(summarizeGroup(segs[0].parts, ts).status, 'running');
  ev('tool.end', { toolId: 'b1', output: 'ok' });
  ev('block.start', { blockId: 'tx', blockType: 'text' });
  ev('block.delta', { blockId: 'tx', text: 'Pronto.' });
  segs = segmentParts(item.parts);
  assert.deepEqual(segs.map((x) => x.kind), ['group', 'text']);
  assert.equal(summarizeGroup(segs[0].parts, ts).status, 'ok');
  const before = JSON.stringify(item.parts);
  segmentParts(item.parts); summarizeGroup(segs[0].parts);
  assert.equal(JSON.stringify(item.parts), before);
});

console.log(`\n${passed} verificações dos modos de visualização ${process.exitCode ? 'com FALHAS' : 'ok'}`);
