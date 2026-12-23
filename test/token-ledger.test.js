'use strict';
// Session token total (src/main/token-ledger.js). Run: node test/token-ledger.test.js
const assert = require('assert');
const { apply, codexReading, sum } = require('../src/main/token-ledger');
const { ClaudeProvider } = require('../src/main/providers/claude');
const { CodexProvider } = require('../src/main/providers/codex');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { process.exitCode = 1; console.error(`  FAIL ${name}\n       ${e.stack}`); }
}
const meta = (provider, extra) => ({ id: 't', provider, cwd: process.cwd(), model: 'default', effort: 'default', permissionMode: 'ask', ...extra });
const usage = (n) => ({ m: { inputTokens: n } });

function claude(m = meta('claude')) {
  const p = new ClaudeProvider(m, {});
  const costs = [];
  p.on('event', (e) => {
    if (e.kind === 'counters') apply(m, e);
    if (e.kind === 'usage' && e.scope === 'turn') costs.push(e.costUsd);
  });
  return {
    m, costs,
    spawn: () => { p.countersReady = false; p.lastCost = 0; },
    poll: (n) => p.readCounters({ total_cost_usd: n, model_usage: n ? usage(n) : {} }),
    result: (n, turn = 1) => p.onResult({ type: 'result', total_cost_usd: n, usage: { input_tokens: turn }, modelUsage: usage(n), duration_ms: 1 }),
    total: () => sum(m.tokenTotal),
  };
}

console.log('total de tokens da sessão');

test('claude: counts what the turn usage leaves out (subagents), once', () => {
  const c = claude();
  c.spawn(); c.poll(0); c.result(100, 10); c.poll(100); c.result(150, 10);
  assert.strictEqual(c.total(), 150);
  assert.ok(!c.m.tokenTotal.partial);
});

test('claude: resume with counters restored, restored from an old save, or at zero', () => {
  const c = claude();
  c.spawn(); c.poll(0); c.result(100);
  c.spawn(); c.poll(100); c.result(130); // restored: +30
  c.spawn(); c.poll(100); c.result(120); // older save: +20
  c.spawn(); c.poll(0); c.result(5);     // zero: +5
  assert.strictEqual(c.total(), 155);
  assert.deepStrictEqual(c.costs, [100, 30, 20, 5]);
});

test('claude: work saved by the CLI after the last reading is added on resume', () => {
  const c = claude();
  c.spawn(); c.poll(0); c.result(100);
  c.spawn(); c.poll(140); c.result(150);
  assert.strictEqual(c.total(), 150);
});

test('claude: a late get_usage answer does not count again', () => {
  const c = claude();
  c.spawn(); c.poll(0); c.result(100); c.poll(60); c.result(110);
  assert.strictEqual(c.total(), 110);
});

test('claude: a result before the first get_usage takes its own baseline', () => {
  const c = claude();
  c.spawn(); c.poll(0); c.result(100);
  c.spawn(); c.result(120, 20); c.poll(120);
  assert.strictEqual(c.total(), 120);
});

test('claude: a session older than the ledger starts from the best known value, as a minimum', () => {
  const old = (n) => claude(meta('claude', { turns: 3, toolModeStats: { direct: { inputNew: n } } }));
  const a = old(80); a.spawn(); a.poll(200); a.result(210);
  assert.strictEqual(a.total(), 210);
  assert.strictEqual(a.m.tokenTotal.partial, true);
  const b = old(80); b.spawn(); b.poll(0); b.result(10);
  assert.strictEqual(b.total(), 90);
});

test('codex: thread and subagent totals, replayed after a restart', () => {
  const m = meta('codex', { nativeId: 'main' });
  const p = new CodexProvider(m, {});
  p.on('event', (e) => { if (e.kind === 'counters') apply(m, e); });
  const send = (id, n, last) => {
    const u = (x) => ({ inputTokens: x, cachedInputTokens: x / 2, outputTokens: 1, totalTokens: x + 1 });
    const params = { threadId: id, tokenUsage: { total: u(n), last: u(last) } };
    if (id === 'main') p.onNotification('thread/tokenUsage/updated', params);
    else p.onAgentNotification(id, 'thread/tokenUsage/updated', params);
  };
  p.updateAgent = () => {};
  send('main', 100, 100); send('child', 40, 40); send('main', 100, 100); send('main', 160, 60);
  assert.strictEqual(sum(m.tokenTotal), 160 + 1 + 40 + 1);
  send('main', 20, 20); // the counter restarted: only the request it reports
  assert.strictEqual(sum(m.tokenTotal), 202 + 21);
});

test('codex: cached input is not counted twice', () => {
  assert.strictEqual(sum(codexReading({ inputTokens: 100, cachedInputTokens: 70, cacheWriteInputTokens: 10, outputTokens: 5, reasoningOutputTokens: 3 })), 105);
});

console.log(`${passed} ok`);
