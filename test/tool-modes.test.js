'use strict';
// Tool Execution Modes (src/main/tool-modes): adapters, metrics, and the providers' grouping of
// programmatic executions. Run: node test/tool-modes.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A fake Codex home with a model catalog (one model per tool_mode value).
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-tm-'));
fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({
  client_version: '0.167.0',
  models: [
    { slug: 'm-only', display_name: 'M Only', tool_mode: 'code_mode_only' },
    { slug: 'm-hybrid', display_name: 'M Hybrid', tool_mode: 'code_mode' },
    { slug: 'm-direct', display_name: 'M Direct', tool_mode: 'direct' },
    { slug: 'm-null', display_name: 'M Null', tool_mode: null },
  ],
}));
process.env.CODEX_HOME = home;

const codex = require('../src/main/tool-modes/codex');
const claude = require('../src/main/tool-modes/claude');
const toolModes = require('../src/main/tool-modes');
const stats = require('../src/main/tool-modes/stats');
const { CodexProvider } = require('../src/main/providers/codex');
const { ClaudeProvider } = require('../src/main/providers/claude');

let passed = 0;
const pending = [];
function test(name, fn) {
  const run = async () => {
    try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
  };
  pending.push(run);
}
const ids = (caps) => caps.supported.map((s) => s.id);

console.log('Codex adapter');
test('code_mode_only model: only auto and code_only, direct/hybrid overridden by the model', () => {
  const c = codex.capabilities('m-only', 'direct');
  assert.deepStrictEqual(ids(c), ['auto', 'code_only']);
  assert.strictEqual(c.predicted, 'code_only');
  assert.strictEqual(c.overriddenBy, 'model');
  assert.deepStrictEqual(codex.launchArgs('code_only', 'm-only'), []); // flags proven irrelevant
});
test('direct / undeclared model: every mode, flags per mode', () => {
  assert.deepStrictEqual(ids(codex.capabilities('m-direct', 'auto')), ['auto', 'direct', 'hybrid', 'code_only']);
  assert.deepStrictEqual(ids(codex.capabilities('m-null', 'auto')), ['auto', 'direct', 'hybrid', 'code_only']);
  assert.deepStrictEqual(codex.launchArgs('hybrid', 'm-direct'), ['-c', 'features.code_mode=true', '-c', 'features.code_mode_only=false']);
  assert.deepStrictEqual(codex.launchArgs('code_only', 'm-null'), ['-c', 'features.code_mode=true', '-c', 'features.code_mode_only=true']);
  assert.deepStrictEqual(codex.launchArgs('direct', 'm-direct'), ['-c', 'features.code_mode=false', '-c', 'features.code_mode_only=false']);
  assert.deepStrictEqual(codex.launchArgs('auto', 'm-direct'), []);
});
test('code_mode model: hybrid and code_only offered, no direct', () => {
  assert.deepStrictEqual(ids(codex.capabilities('m-hybrid', 'auto')), ['auto', 'hybrid', 'code_only']);
});
test('unknown model: only auto, nothing passed', () => {
  assert.deepStrictEqual(ids(codex.capabilities('nope', 'hybrid')), ['auto']);
  assert.deepStrictEqual(codex.launchArgs('hybrid', 'nope'), []);
  assert.deepStrictEqual(ids(codex.capabilities(null, 'auto')), ['auto']);
});
test('exposed tools classify the effective mode', () => {
  const only = ['functions.exec', 'functions.wait', 'functions.request_user_input', 'clock.sleep', 'collaboration.spawn_agent', 'functions.list_agent_models'];
  assert.strictEqual(codex.classifyExposure(only).mode, 'code_only');
  assert.strictEqual(codex.classifyExposure([...only, 'functions.exec_command']).mode, 'hybrid');
  assert.strictEqual(codex.classifyExposure(['functions.exec_command', 'functions.apply_patch']).mode, 'direct');
  assert.deepStrictEqual(codex.flattenTools([{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }, { type: 'web_search' }]), ['functions.exec', 'web_search']);
});
test('exec output: status and wall time', () => {
  const r = codex.parseExecOutput([{ type: 'input_text', text: 'Script completed\nWall time 1.3 seconds\nOutput:\n' }, { type: 'input_text', text: '{"exit_code":0}' }]);
  assert.strictEqual(r.status, 'completed');
  assert.strictEqual(r.wallMs, 1300);
  assert.strictEqual(codex.parseExecOutput('Script failed\nboom').status, 'failed');
});
test('rollout exposure: the last additional_tools item', async () => {
  const f = path.join(home, 'rollout.jsonl');
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ name: 'functions', tools: [{ name: 'exec_command' }] }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ name: 'functions', tools: [{ name: 'exec' }, { name: 'wait' }] }] } }),
  ].join('\n') + '\n');
  assert.deepStrictEqual(await codex.readRolloutExposure(f), ['functions.exec', 'functions.wait']);
});

console.log('Claude adapter');
test('accepted models mirror the CLI rule (5.5+, Fable/Mythos 5.2+)', () => {
  assert.strictEqual(claude.acceptedModel('claude-opus-5-5'), true);
  assert.strictEqual(claude.acceptedModel('claude-haiku-5-5-20260101'), true);
  assert.strictEqual(claude.acceptedModel('claude-fable-5-2'), true);
  assert.strictEqual(claude.acceptedModel('claude-sonnet-5'), false);
  assert.strictEqual(claude.acceptedModel('claude-opus-4-1'), false);
  assert.strictEqual(claude.acceptedModel('opus'), null);
});
test('no hybrid; code mode only for accepted models; --settings env', () => {
  assert.deepStrictEqual(ids(claude.capabilities('claude-opus-5-5', 'auto')), ['auto', 'direct', 'code_only']);
  const old = claude.capabilities('claude-opus-4-1', 'code_only');
  assert.deepStrictEqual(ids(old), ['auto', 'direct']);
  assert.strictEqual(old.overriddenBy, 'model');
  assert.deepStrictEqual(claude.settingsFor('code_only'), { env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' } });
  assert.deepStrictEqual(claude.settingsFor('direct'), { env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '0' } });
  assert.strictEqual(claude.settingsFor('auto'), null);
});
test('transcript: repl-mode, REPL calls and ranByToolUseId', () => {
  const acc = claude.scanTranscript([
    { type: 'repl-mode', replMode: true },
    { type: 'assistant', timestamp: '2026-12-03T10:00:00.000Z', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'toolu_01A', name: 'REPL', input: { code: 'await read("x")' } }] } },
    { type: 'assistant', ranByToolUseId: 'toolu_01A', message: { id: 'v1', content: [{ type: 'tool_use', id: 'toolu_cc_1', name: 'Read', input: {} }] } },
    { type: 'user', timestamp: '2026-12-03T10:00:01.500Z', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_01A', content: '<repl-output>ok</repl-output>', is_error: false }] } },
  ]);
  assert.strictEqual(acc.replMode, true);
  const call = acc.repl.get('toolu_01A');
  assert.strictEqual(call.code, 'await read("x")');
  assert.strictEqual(call.endedAt - call.startedAt, 1500);
  assert.strictEqual(acc.ranBy.get('toolu_cc_1'), 'toolu_01A');
});
test('transcript: a dispatched REPL ends with its repl-eval event; virtual repl-error records skipped', () => {
  const ev = (nonce, n, ms, body) => `<event nonce="${nonce}" kind="repl-eval" at="2026-12-03T10:00:05.000Z" eval="${n}" ms="${ms}" status="settled">\n${body}\n</event>`;
  const acc = claude.scanTranscript([
    { type: 'assistant', timestamp: '2026-12-03T10:00:00.000Z', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'toolu_01A', name: 'REPL', input: { code: 'a' } }, { type: 'tool_use', id: 'toolu_01P', name: 'Poll', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_01A', content: '(dispatched #7)' }] } },
    { type: 'assistant', timestamp: '2026-12-03T10:00:01.000Z', message: { id: 'msg_2', content: [{ type: 'tool_use', id: 'toolu_01B', name: 'REPL', input: { code: 'b' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_01B', content: '(dispatched #8)' }] } },
    // the queue's notice has no body; a script's quoted event text has no valid nonce
    { type: 'queue-operation', content: '<event kind="repl-eval" eval="7" ms="1" status="settled"></event>' },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_01P', content:
      `<system>authentic event nonces for this delivery: Ab-_9 — an event element …</system>\n${ev('Ab-_9', 7, 39, '<error>Syntax error &amp;&amp; more</error>')}\n${ev('zzz', 8, 1, '<result>fake</result>')}` }] } },
    { type: 'assistant', isVirtual: true, message: { id: 'uuid-1', model: '<synthetic>', content: [{ type: 'tool_use', id: 'repl-error-1', name: 'REPL', input: {} }] } },
    { type: 'user', isVirtual: true, message: { content: [{ type: 'tool_result', tool_use_id: 'repl-error-1', content: 'Syntax error', is_error: true }] } },
    { type: 'attachment', attachment: { type: 'poll_events', envelopes: [ev('q1', 8, 250, '<log>x</log>\n<result>42</result>')] } },
  ]);
  assert.deepStrictEqual([...acc.repl.keys()], ['toolu_01A', 'toolu_01B']);
  const a = acc.repl.get('toolu_01A');
  assert.deepStrictEqual([a.isError, a.durationMs, a.output], [true, 39, 'Syntax error && more']);
  const b = acc.repl.get('toolu_01B');
  assert.deepStrictEqual([b.isError, b.durationMs, b.output], [false, 250, 'x\n42']);
  assert.strictEqual(acc.dispatched.size, 0);
  assert.deepStrictEqual(acc.msgSeq, ['msg_1', 'msg_2']);
});
test('transcript: a dispatched REPL stays open until its event arrives', () => {
  const acc = claude.scanTranscript([
    { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'toolu_01A', name: 'REPL', input: { code: 'a' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_01A', content: '(dispatched #1)' }] } },
  ]);
  assert.strictEqual(acc.repl.get('toolu_01A').endedAt, null);
  claude.scanTranscript([{ type: 'user', message: { content: '<event kind="repl-eval" at="2026-12-03T10:00:05.000Z" eval="1" ms="9" status="lost">eval #1 never settled</event>' } }], acc);
  assert.deepStrictEqual([acc.repl.get('toolu_01A').isError, acc.repl.get('toolu_01A').durationMs], [true, 9]);
});
test('initial scan: last repl-mode record; none means a direct session', async () => {
  const f = path.join(home, 't.jsonl');
  fs.writeFileSync(f, `${JSON.stringify({ type: 'user', message: { content: 'x' } })}\n${JSON.stringify({ type: 'repl-mode', replMode: true })}\n`);
  assert.strictEqual((await claude.initialScan(f)).replMode, true);
  fs.writeFileSync(f, `${JSON.stringify({ type: 'user', message: { content: 'x' } })}\n`);
  assert.strictEqual((await claude.initialScan(f)).replMode, null);
});

console.log('Common state');
test('unsupported request is reported as overridden by the model', () => {
  const st = toolModes.state('codex', { requested: 'hybrid', supported: [{ id: 'auto' }, { id: 'code_only' }], effective: 'code_only', modelLabel: 'M Only' });
  assert.strictEqual(st.overriddenBy, 'model');
  assert.match(st.notes[0], /não é suportado/);
});
test('effective different from a supported request: overridden by the CLI', () => {
  const st = toolModes.state('claude', { requested: 'code_only', supported: [{ id: 'auto' }, { id: 'direct' }, { id: 'code_only' }], effective: 'direct' });
  assert.strictEqual(st.overriddenBy, 'cli');
});

console.log('Metrics');
test('a turn waits for its effective mode, then counts there', () => {
  const tr = stats.createTracker();
  const meta = { provider: 'claude' };
  const A = { codex, claude };
  const ev = (kind, p = {}) => stats.apply(tr, meta, { kind, ts: Date.now(), ...p }, A);
  ev('turn.start');
  ev('usage', { scope: 'request' });
  ev('usage', { scope: 'request' });
  ev('tool.start', { toolId: 'repl-msg:m1', category: 'program', programPending: true });
  ev('tool.start', { toolId: 'toolu_cc_1', parentToolId: 'repl-msg:m1', category: 'read' });
  ev('tool.start', { toolId: 'toolu_cc_1', parentToolId: 'repl-msg:m1', category: 'read' }); // repeated
  ev('tool.start', { toolId: 'toolu_01B', category: 'bash' });
  ev('usage', { scope: 'turn', input: 10, cacheRead: 100, cacheWrite: 5, output: 20 });
  ev('turn.end', { durationMs: 3000 });
  assert.strictEqual(meta.toolModeStats, undefined); // mode not known yet
  ev('program.link', { provisionalId: 'repl-msg:m1', programs: [{ toolId: 'repl:A', durationMs: 900 }] });
  ev('toolmode', { requested: 'code_only', effective: 'code_only' });
  const b = meta.toolModeStats.code_only;
  assert.deepStrictEqual(
    [b.turns, b.requests, b.direct, b.programmatic, b.programs, b.programsLive, b.programMs, b.inputNew, b.cacheRead, b.output, b.durationMs],
    [1, 2, 1, 1, 1, 0, 900, 10, 100, 20, 3000],
  );
});
test('codex: request usage summed per turn, input without the cached part; quota deltas', () => {
  const tr = stats.createTracker();
  const meta = { provider: 'codex', toolModeEffective: 'code_only' };
  const A = { codex, claude };
  const t0 = Date.now();
  const ev = (kind, p = {}) => stats.apply(tr, meta, { kind, ts: t0, ...p }, A);
  ev('limits', { windows: [{ id: 'primary', usedPercent: 10, resetsAt: 5 }] });
  ev('turn.start');
  ev('usage', { scope: 'request', input: 1000, cacheRead: 800, output: 50 });
  ev('usage', { scope: 'request', input: 1200, cacheRead: 1000, output: 30 });
  ev('limits', { windows: [{ id: 'primary', usedPercent: 12, resetsAt: 5 }] });
  ev('turn.end', { durationMs: 2000 });
  ev('limits', { windows: [{ id: 'primary', usedPercent: 13, resetsAt: 5 }] }); // right after the turn: counted
  const b = meta.toolModeStats.code_only;
  assert.deepStrictEqual([b.requests, b.inputNew, b.cacheRead, b.output, b.quota.primary], [2, 400, 1800, 80, 3]);
  tr.turnEndedAt = 0;
  ev('limits', { windows: [{ id: 'primary', usedPercent: 20, resetsAt: 5 }] }); // long after: not this session's
  assert.strictEqual(meta.toolModeStats.code_only.quota.primary, 3);
});

console.log('Providers');
test('codex: an exec cell becomes a program part; its tool items are its children', () => {
  const p = new CodexProvider({ id: 's', provider: 'codex', cwd: '.', model: 'm-only', permissionMode: 'ask', toolMode: 'auto' }, {});
  const evs = [];
  p.on('event', (e) => evs.push(e));
  p.refreshMcp = async () => {};
  p.refreshBackgroundTerminals = () => {};
  p.tm.rawEvents = true;
  p.onNotification('turn/started', { turn: { id: 't1' } });
  p.onNotification('rawResponseItem/completed', { item: { type: 'additional_tools', tools: [{ name: 'functions', tools: [{ name: 'exec' }, { name: 'wait' }] }] } });
  p.onNotification('rawResponseItem/completed', { item: { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'text(await tools.exec_command({cmd:"ls"}))' } });
  p.onNotification('item/started', { item: { id: 'i1', type: 'commandExecution', command: 'ls', cwd: '.' } });
  p.onNotification('item/completed', { item: { id: 'i1', type: 'commandExecution', command: 'ls', status: 'completed', exitCode: 0, aggregatedOutput: 'a' } });
  p.onNotification('rawResponseItem/completed', { item: { type: 'custom_tool_call_output', call_id: 'c1', output: 'Script completed\nWall time 0.4 seconds' } });
  p.onNotification('item/started', { item: { id: 'i2', type: 'commandExecution', command: 'pwd', cwd: '.' } });
  const starts = evs.filter((e) => e.kind === 'tool.start');
  const prog = starts.find((e) => e.category === 'program');
  assert.ok(prog && prog.toolId === 'cell:c1' && /exec_command/.test(prog.input.code));
  assert.strictEqual(starts.find((e) => e.toolId === 'i1').parentToolId, 'cell:c1');
  assert.strictEqual(starts.find((e) => e.toolId === 'i2').parentToolId, undefined); // after the cell ended
  const end = evs.find((e) => e.kind === 'tool.end' && e.toolId === 'cell:c1');
  assert.strictEqual(end.durationMs, 400);
  const tm = evs.filter((e) => e.kind === 'toolmode').pop();
  assert.strictEqual(tm.effective, 'code_only');
  assert.strictEqual(tm.grouping, 'exact');
});
test('claude: virtual calls of one request are grouped under a live REPL part', () => {
  const p = new ClaudeProvider({ id: 's', provider: 'claude', cwd: '.', model: 'claude-opus-5-5', permissionMode: 'ask', toolMode: 'code_only' }, {});
  const evs = [];
  p.on('event', (e) => evs.push(e));
  assert.ok(p.buildArgs().includes('{"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"}}'));
  p.busy = true;
  p.onStreamEvent({ event: { type: 'message_start', message: { id: 'msg_A', usage: {} } } });
  p.onStreamEvent({ api_message_id: 'msg_A', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_cc_1', name: 'Read', input: {} } } });
  p.onStreamEvent({ api_message_id: 'msg_A', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_cc_2', name: 'Read', input: {} } } });
  p.onStreamEvent({ event: { type: 'message_start', message: { id: 'msg_B', usage: {} } } });
  const prog = evs.filter((e) => e.kind === 'tool.start' && e.category === 'program');
  assert.strictEqual(prog.length, 1);
  assert.strictEqual(prog[0].toolId, 'repl-msg:msg_A');
  assert.ok(evs.filter((e) => e.kind === 'tool.start' && /^toolu_cc_/.test(e.toolId)).every((e) => e.parentToolId === 'repl-msg:msg_A'));
  assert.ok(evs.some((e) => e.kind === 'tool.end' && e.toolId === 'repl-msg:msg_A')); // closed by the next request
  assert.strictEqual(evs.filter((e) => e.kind === 'toolmode').pop().effective, 'code_only');
});
test('claude: Code Mode replays of a REPL script\'s tool calls are not context samples', () => {
  const p = new ClaudeProvider({ id: 's', provider: 'claude', cwd: '.', model: 'claude-opus-5-5', permissionMode: 'ask', toolMode: 'code_only' }, {});
  const evs = [];
  p.on('event', (e) => evs.push(e));
  p.busy = true;
  const real = { input_tokens: 2, cache_read_input_tokens: 145138, cache_creation_input_tokens: 1139, output_tokens: 1 };
  p.onStreamEvent({ ttft_ms: 900, event: { type: 'message_start', message: { id: 'msg_A', usage: real } } });
  p.onStreamEvent({ event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { ...real, output_tokens: 320 } } });
  // the CLI then replays each call the script makes: same id, usage all zeros
  p.onStreamEvent({ event: { type: 'message_start', message: { id: 'msg_A', usage: { input_tokens: 0, output_tokens: 0 } } } });
  p.onStreamEvent({ event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_cc_9', name: 'Bash', input: {} } } });
  p.onStreamEvent({ event: { type: 'message_delta', usage: { input_tokens: 0, output_tokens: 0 } } });
  const usage = evs.filter((e) => e.kind === 'usage');
  assert.deepStrictEqual(usage.map((e) => e.scope), ['request', 'request-final']);
  assert.strictEqual(usage[0].contextUsed, 146279);
  assert.strictEqual(usage[1].output, 320);
  assert.ok(evs.some((e) => e.kind === 'tool.start' && e.toolId === 'toolu_cc_9')); // the call itself still shows
  // the next real request is sampled again
  p.onStreamEvent({ event: { type: 'message_start', message: { id: 'msg_B', usage: { ...real, cache_read_input_tokens: 146277 } } } });
  assert.strictEqual(evs.filter((e) => e.kind === 'usage').pop().contextUsed, 147418);
});
test('claude: a resumed session keeps the mode it started in', () => {
  const p = new ClaudeProvider({ id: 's', provider: 'claude', cwd: '.', model: 'claude-opus-5-5', permissionMode: 'ask', toolMode: 'direct', nativeId: 'abc' }, {});
  p.tm.sessionMode = 'code_only';
  assert.ok(p.buildArgs().includes('{"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"}}'));
  const evs = [];
  p.on('event', (e) => evs.push(e));
  p.emitToolMode();
  const st = evs.pop();
  assert.ok(st.locked);
  assert.strictEqual(st.overriddenBy, 'session');
});

(async () => {
  for (const run of pending) await run();
  fs.rmSync(home, { recursive: true, force: true });
  console.log(`\n${passed} verificações dos modos de execução ${process.exitCode ? 'com FALHAS' : 'ok'}`);
})();
