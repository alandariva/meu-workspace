// Session reducer (src/renderer/src/store/session.ts) and token normalizer (lib/usage.ts).
// Node 24 runs the TypeScript file directly (type stripping). Run: node --no-warnings test/session-reducer.test.mjs
import assert from 'node:assert/strict';
import { createSessionState, applyEvent, snapshotOf } from '../src/renderer/src/store/session.ts';
import { splitUsage } from '../src/renderer/src/lib/usage.ts';

let passed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
};

const meta = (provider) => ({ id: 's1', provider, cwd: '.', title: 't', model: '', effort: '', permissionMode: 'ask', nativeId: null, createdAt: 0, updatedAt: 0 });
function session(provider) {
  const s = createSessionState(meta(provider));
  let ts = 1000;
  const ev = (kind, p = {}) => applyEvent(s, { sessionId: 's1', kind, ts: (ts += 10), ...p });
  return { s, ev };
}
const tokens = (input, output, extra = {}) => ({ input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0, ...extra });
const pairs = (s) => s.turnHistory.map((t) => [t.input, t.output]);

check('codex: turn usage is the growth of the thread totals', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't0' });
  ev('usage', { scope: 'request', ...tokens(1000, 100) });
  ev('usage', { scope: 'session', ...tokens(1000, 100) });
  ev('turn.end', { turnId: 't0' });
  ev('turn.start', { turnId: 't1' });
  ev('usage', { scope: 'request', ...tokens(2000, 50) });
  ev('usage', { scope: 'session', ...tokens(3000, 150) });
  ev('usage', { scope: 'request', ...tokens(2500, 70, { reasoning: 30 }) });
  ev('usage', { scope: 'session', ...tokens(5500, 220, { reasoning: 30 }) });
  assert.equal(s.usage.lastTurn.input, 4500, 'live turn usage while the turn runs');
  ev('turn.end', { turnId: 't1' });
  assert.deepEqual(pairs(s), [[1000, 100], [4500, 120]]);
  assert.equal(s.turnHistory[1].reasoning, 30);
  assert.ok(s.turnHistory.every((t) => t.perTurn));
  const a = s.items.filter((i) => i.type === 'assistant');
  assert.equal(a.length, 0, 'no assistant items were created by usage alone');
});

check('codex: a repeated totals update adds nothing', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't1' });
  for (let i = 0; i < 3; i++) {
    ev('usage', { scope: 'request', ...tokens(2000, 50) });
    ev('usage', { scope: 'session', ...tokens(2000, 50) });
  }
  ev('turn.end', { turnId: 't1' });
  assert.deepEqual(pairs(s), [[2000, 50]]);
});

check('codex: totals reset by a CLI restart fall back to the request', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't1' });
  ev('usage', { scope: 'request', ...tokens(9000, 900) });
  ev('usage', { scope: 'session', ...tokens(9000, 900) });
  ev('turn.end', { turnId: 't1' });
  ev('turn.start', { turnId: 't2' });
  ev('usage', { scope: 'request', ...tokens(400, 10) });
  ev('usage', { scope: 'session', ...tokens(400, 10) });
  ev('turn.end', { turnId: 't2' });
  assert.deepEqual(pairs(s), [[9000, 900], [400, 10]]);
});

check('claude: turn usage is reported per turn and summed into the session', () => {
  const { s, ev } = session('claude');
  for (const [i, o] of [[10, 5], [20, 7]]) {
    ev('turn.start', { turnId: `t${i}` });
    ev('usage', { scope: 'turn', ...tokens(i, o), costUsd: 0.01 });
    ev('turn.end', { turnId: `t${i}`, costUsd: 0.01 });
  }
  assert.deepEqual(pairs(s), [[10, 5], [20, 7]]);
  assert.equal(s.usage.session.input, 30);
  assert.equal(s.usage.session.turns, 2);
  assert.ok(Math.abs(s.usage.session.costUsd - 0.02) < 1e-9);
});

check('streaming text and a tool end up in one assistant item', () => {
  const { s, ev } = session('claude');
  ev('turn.start', { turnId: 't1' });
  ev('block.start', { blockId: 'b1', blockType: 'text' });
  ev('block.delta', { blockId: 'b1', text: 'Olá, ' });
  ev('block.delta', { blockId: 'b1', text: 'mundo' });
  ev('block.end', { blockId: 'b1' });
  ev('tool.start', { toolId: 'x1', name: 'Bash', input: { command: 'ls' } });
  ev('tool.end', { toolId: 'x1', output: 'a\nb', isError: false });
  ev('turn.end', { turnId: 't1' });
  const items = s.items.filter((i) => i.type === 'assistant');
  assert.equal(items.length, 1);
  const [text, tool] = items[0].parts;
  assert.equal(text.text, 'Olá, mundo');
  assert.equal(tool.name, 'Bash');
  assert.equal(tool.output, 'a\nb');
  assert.ok(tool.done && text.done);
});

check('a snapshot restores the transcript and the chart series', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't1' });
  ev('usage', { scope: 'request', ...tokens(100, 10), contextUsed: 110, contextWindow: 1000 });
  ev('usage', { scope: 'session', ...tokens(100, 10) });
  ev('turn.end', { turnId: 't1' });
  const snap = JSON.parse(JSON.stringify(snapshotOf(s)));
  const r = createSessionState(meta('codex'), snap);
  assert.deepEqual(pairs(r), [[100, 10]]);
  assert.equal(r.contextHistory.at(-1).used, 110);
});

check('token split: one vocabulary for the three CLIs', () => {
  // Claude: input excludes the cache, output includes thinking
  assert.deepEqual(splitUsage('claude', { input: 2, cacheRead: 100, cacheWrite: 50, output: 40, reasoning: 30 }),
    { input: 2, cacheRead: 100, cacheWrite: 50, output: 10, reasoning: 30, inputTotal: 152, outputTotal: 40 });
  // Codex: input includes the cache, output includes reasoning (the e2e turn: 122 new + 22.272 cached)
  assert.deepEqual(splitUsage('codex', { input: 22394, cacheRead: 22272, cacheWrite: 0, output: 6, reasoning: 0 }),
    { input: 122, cacheRead: 22272, cacheWrite: 0, output: 6, reasoning: 0, inputTotal: 22394, outputTotal: 6 });
  // Gemini: input includes the cache, thoughts are not part of output
  assert.deepEqual(splitUsage('gemini', { input: 1000, cacheRead: 400, output: 50, reasoning: 20 }),
    { input: 600, cacheRead: 400, cacheWrite: 0, output: 50, reasoning: 20, inputTotal: 1000, outputTotal: 70 });
  assert.equal(splitUsage('codex', null).inputTotal, 0);
});

console.log(`\n${passed} verificações do redutor de sessão ${process.exitCode ? 'com FALHAS' : 'ok'}`);
