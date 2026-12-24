'use strict';
// Replays recorded CLI protocol output through the adapters and checks the
// normalized events. Run with: npm run check
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { ClaudeProvider } = require('../src/main/providers/claude');
const { CodexProvider } = require('../src/main/providers/codex');
const { GeminiProvider } = require('../src/main/providers/gemini');
const { LineSplitter, resolveSpawn, cleanEnv } = require('../src/main/providers/base');
const { instructions: openUiInstructions } = require('../src/main/providers/openui-instructions.json');

function replay(provider, fixture) {
  const events = [];
  provider.on('event', (e) => events.push(e));
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', fixture), 'utf8').split('\n').filter(Boolean);
  for (const l of lines) provider.onMessage(JSON.parse(l), l);
  return events;
}
const kinds = (evs, k) => evs.filter((e) => e.kind === k);
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}

const meta = (provider) => ({ id: 't', provider, cwd: process.cwd(), model: 'default', effort: 'default', permissionMode: 'ask' });

console.log('Codex (replay ao retomar um turno ativo)');
{
  const p = new CodexProvider(meta('codex'), {});
  const events = [];
  p.on('event', (event) => events.push(event));
  const message = { id: 'message', type: 'agentMessage', text: 'Texto anterior. ' };
  const command = { id: 'command', type: 'commandExecution', command: 'echo ok', cwd: process.cwd(), aggregatedOutput: 'Saída anterior\n' };

  test('Codex restores accumulated text and command output once before live deltas', () => {
    for (const item of [message, command, message, command]) p.onNotification('item/started', { item });
    p.onNotification('item/agentMessage/delta', { itemId: message.id, delta: 'Texto novo.' });
    p.onNotification('item/commandExecution/outputDelta', { itemId: command.id, delta: 'Saída nova\n' });
    assert.deepStrictEqual(kinds(events, 'block.delta').map((event) => event.text), ['Texto anterior. ', 'Texto novo.']);
    assert.deepStrictEqual(kinds(events, 'tool.output').map((event) => event.delta), ['Saída anterior\n', 'Saída nova\n']);
    assert.ok(events.findIndex((event) => event.kind === 'block.start') < events.findIndex((event) => event.kind === 'block.delta'));
    assert.ok(events.findIndex((event) => event.kind === 'tool.start') < events.findIndex((event) => event.kind === 'tool.output'));
  });
}

console.log('Claude (interrupted turn)');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const events = [];
  p.on('event', (e) => events.push(e));
  p.onMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: 'tool_use', terminal_reason: 'aborted_streaming' });
  test('an interrupted turn ends as interrupted, not as an error', () => {
    const end = kinds(events, 'turn.end')[0];
    assert.deepStrictEqual([end.stopReason, end.isError, end.error], ['interrupted', false, null]);
    assert.deepStrictEqual(kinds(events, 'notice').map((e) => [e.level, e.text]), [['warn', 'Turno interrompido.']]);
  });
}

console.log('Claude (tool turn)');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const ev = replay(p, 'claude-tool-turn.jsonl');
  test('session id captured from system/init', () => assert.ok(kinds(ev, 'info').some((e) => e.nativeId)));
  test('tool.start for Bash with full input', () => {
    const t = kinds(ev, 'tool.start').find((e) => e.name === 'Bash' && e.input && e.input.command);
    assert.ok(t, 'no Bash tool.start with input');
    assert.match(t.input.command, /echo probe-ok/);
  });
  test('tool.end carries the command output', () => assert.ok(kinds(ev, 'tool.end').some((e) => /probe-ok/.test(e.output))));
  test('assistant text streamed once (no duplicate block)', () => {
    const starts = kinds(ev, 'block.start').filter((e) => e.blockType === 'text');
    assert.strictEqual(starts.length, 1, `got ${starts.length} text blocks`);
  });
  test('request usage reports context size', () => assert.ok(kinds(ev, 'usage').some((e) => e.scope === 'request' && e.contextUsed > 40000)));
  test('turn usage with cost', () => assert.ok(kinds(ev, 'usage').some((e) => e.scope === 'turn' && e.costUsd > 0)));
  test('turn.end with timings', () => {
    const t = kinds(ev, 'turn.end')[0];
    assert.ok(t && t.durationMs > 0 && t.apiMs > 0);
  });
  test('plan limits from rate_limit_event', () => {
    const l = kinds(ev, 'limits').find((e) => e.windows && e.windows.length);
    assert.ok(l, 'no limits');
    assert.ok(l.windows.some((w) => w.label.includes('5 h')));
  });
  // control responses only resolve pending requests, so feed the recorded ones directly
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-tool-turn.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const ctx = lines.find((m) => m.type === 'control_response' && m.response?.response?.categories);
  const usage = lines.find((m) => m.type === 'control_response' && m.response?.response?.rate_limits);
  const evs2 = [];
  p.removeAllListeners('event');
  p.on('event', (e) => evs2.push(e));
  p.emitContext(ctx.response.response);
  p.emitLimits(usage.response.response);
  test('context breakdown parsed', () => {
    const c = kinds(evs2, 'context')[0];
    assert.ok(c.max >= 200000 && c.total > 0 && c.categories.length > 3);
  });
  test('plan limits parsed from get_usage', () => {
    const l = kinds(evs2, 'limits')[0];
    assert.strictEqual(l.plan, 'max');
    assert.ok(l.windows.length >= 2);
  });
}

console.log('Claude (cost accounting)');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const ev = [];
  p.on('event', (e) => ev.push(e));
  p.lastCost = 0;
  const result = (total) => p.onResult({ type: 'result', total_cost_usd: total, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, duration_ms: 10 });
  result(0.5); result(0.8); p.lastCost = 0; result(0.1); // third call simulates a restarted CLI process
  test('per-turn cost derived from the cumulative process total', () => {
    const costs = kinds(ev, 'usage').filter((e) => e.scope === 'turn').map((e) => Math.round(e.costUsd * 100) / 100);
    assert.deepStrictEqual(costs, [0.5, 0.3, 0.1]);
  });
}

console.log('Claude (Remote Control)');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const ev = [];
  p.on('event', (e) => ev.push(e));
  p.remote = { available: true, enabled: true, state: 'ready' };
  p.onMessage({ type: 'system', subtype: 'bridge_state', state: 'connected', bridge_epoch: 1 });
  p.onMessage({ type: 'user', message: { role: 'user', content: 'oi do celular' }, parent_tool_use_id: null });
  p.onMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', usage: {} } }, parent_tool_use_id: null });
  test('bridge_state becomes a remote event', () => assert.ok(kinds(ev, 'remote').some((e) => e.state === 'connected')));
  test('prompt typed remotely shows up as an external user message', () => assert.ok(kinds(ev, 'user.external').some((e) => e.text === 'oi do celular' && e.origin === 'remote')));
  test('turn started remotely is tracked', () => assert.ok(kinds(ev, 'turn.start').some((e) => e.external)));
}

console.log('Claude (thinking turn)');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const ev = replay(p, 'claude-thinking-turn.jsonl');
  test('thinking block opened', () => assert.ok(kinds(ev, 'block.start').some((e) => e.blockType === 'thinking')));
  test('reasoning tokens reported', () => assert.ok(kinds(ev, 'usage').some((e) => e.reasoning > 0)));
  test('answer text streamed', () => assert.ok(kinds(ev, 'block.delta').map((e) => e.text).join('').includes('0.05')));
  test('status went through thinking -> writing -> ready', () => {
    const states = kinds(ev, 'status').map((e) => e.state);
    assert.ok(states.includes('thinking') && states.includes('writing') && states[states.length - 1] === 'ready', states.join(','));
  });
}

console.log('Claude (thinking summary, --thinking-display summarized)');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const ev = replay(p, 'claude-thinking-summary.jsonl');
  const thinkId = kinds(ev, 'block.start').find((e) => e.blockType === 'thinking')?.blockId;
  test('thinking text streamed as deltas', () => {
    const text = kinds(ev, 'block.delta').filter((e) => e.blockId === thinkId).map((e) => e.text).join('');
    assert.ok(text.length > 20, `thinking text: "${text}"`);
  });
  test('thinking not duplicated by the final assistant message', () => {
    assert.strictEqual(kinds(ev, 'block.start').filter((e) => e.blockType === 'thinking').length, 1);
  });
  test('launch args request summarized thinking', () => {
    const args = new ClaudeProvider(meta('claude'), {}).buildArgs();
    assert.ok(args.includes('--thinking-display') && args[args.indexOf('--thinking-display') + 1] === 'summarized');
  });
}

console.log('Claude (context window, CLI messages)');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const ev = [];
  p.on('event', (e) => ev.push(e));
  p.refresh = async () => {};
  p.pollMcp = async () => {};
  p.linkPrograms = async () => {};
  const result = () => p.onMessage({ type: 'result', subtype: 'success', usage: {}, modelUsage: { 'claude-haiku-5-5': { contextWindow: 200000 }, 'claude-sonnet-5-5': { contextWindow: 1000000 } } });
  const turnUsage = () => kinds(ev, 'usage').filter((e) => e.scope === 'turn').pop();
  p.tm.model = 'claude-sonnet-5-5';
  result();
  test('turn usage is the current model’s, not the first one the process used', () => {
    assert.strictEqual(turnUsage().model, 'claude-sonnet-5-5');
    assert.strictEqual(turnUsage().contextWindow, 1000000);
  });
  p.emitContext({ model: 'claude-sonnet-5-5', totalTokens: 30000, maxTokens: 400000 });
  result();
  test('the /context window (auto-compact limit) is not replaced by the model’s capacity', () => assert.strictEqual(turnUsage().contextWindow, 400000));
  p.tm.model = 'claude-haiku-5-5';
  result();
  test('after a model change the old /context window is not reused', () => assert.strictEqual(turnUsage().contextWindow, 200000));
  const note = { type: 'system', subtype: 'notification', key: 'code-mode-opt-in', text: "Code Mode (experimental) isn't available: for now it only works with Opus 5.5, Sonnet 5.5 and later models. Starting with the ordinary tools.", code_mode_refusal: 'model', priority: 'high' };
  p.onMessage(note);
  p.onMessage(note);
  p.onMessage({ type: 'system', subtype: 'notification', key: 'outra', text: 'qualquer aviso' });
  p.onMessage({ type: 'system', subtype: 'informational', level: 'warning', content: "Code that Claude ran failed with this error: A command wasn't run: a value was refused" });
  p.onMessage({ type: 'system', subtype: 'informational', level: 'info', content: 'só informação' });
  test('Code Mode refusal and CLI warnings become notices, once; the rest goes to the logs', () => {
    const notices = kinds(ev, 'notice');
    assert.deepStrictEqual(notices.map((e) => e.level), ['warn', 'warn']);
    assert.match(notices[0].text, /Code Mode \(experimental\) isn't available/);
    assert.match(notices[1].text, /a value was refused/);
    for (const t of ['qualquer aviso', 'só informação']) assert.ok(kinds(ev, 'log').some((e) => e.text.includes(t)), t);
  });
}

{
  const p = new ClaudeProvider(meta('claude'), {});
  let refreshed = 0;
  p.alive = () => true;
  p.control = async () => ({});
  p.refresh = async () => { refreshed++; };
  p.update({ model: 'claude-sonnet-5-5' });
  setImmediate(() => test('a model change reads the context window again', () => assert.strictEqual(refreshed, 1)));
}

console.log('Codex (app-server turn)');
{
  const p = new CodexProvider(meta('codex'), {});
  const ev = replay(p, 'codex-turn.jsonl');
  test('turn.start / turn.end', () => { assert.ok(kinds(ev, 'turn.start').length === 1); assert.ok(kinds(ev, 'turn.end').length === 1); });
  test('shell command tool with failure flagged', () => {
    const s = kinds(ev, 'tool.start').find((e) => e.name === 'Shell');
    assert.ok(s && /echo codex-ok/.test(s.input.command));
    const end = kinds(ev, 'tool.end').find((e) => e.toolId === s.toolId);
    assert.ok(end && end.isError);
  });
  test('final answer text', () => assert.ok(kinds(ev, 'block.end').some((e) => /391/.test(e.text || ''))));
  test('context window from token usage', () => assert.ok(kinds(ev, 'usage').some((e) => e.contextWindow === 475000 && e.contextUsed > 0)));
  test('context event', () => assert.ok(kinds(ev, 'context').some((e) => e.max === 475000)));
  test('rate limit windows (5 h + weekly)', () => {
    const l = kinds(ev, 'limits').pop();
    assert.deepStrictEqual(l.windows.map((w) => w.label), ['Sessão (5 h)', 'Semanal']);
  });
  test('mcp server status surfaced', () => assert.ok(kinds(ev, 'info').some((e) => e.mcpServer && e.mcpServer.status === 'failed')));
}

console.log('Gemini (synthetic stream-json)');
{
  const p = new GeminiProvider(meta('gemini'), {});
  const ev = [];
  p.on('event', (e) => ev.push(e));
  p.turnId = 'g1';
  p.busy = true;
  p.turnStartedAt = Date.now();
  const lines = [
    { type: 'init', session_id: 'abc', model: 'gemini-2.5-pro' },
    { type: 'message', role: 'user', content: 'oi' },
    { type: 'tool_use', tool_name: 'run_shell_command', tool_id: 't1', parameters: { command: 'ls' } },
    { type: 'tool_result', tool_id: 't1', status: 'success', output: 'a.txt' },
    { type: 'message', role: 'assistant', content: 'Olá', delta: true },
    { type: 'message', role: 'assistant', content: ' mundo', delta: true },
    { type: 'result', status: 'success', stats: { total_tokens: 120, input_tokens: 100, output_tokens: 20, duration_ms: 900, tool_calls: 1 } },
  ];
  for (const l of lines) p.onMessage(l, JSON.stringify(l));
  test('the turn stays open until the process ends', () => { assert.strictEqual(kinds(ev, 'turn.end').length, 0); assert.ok(p.busy); });
  p.onExit(0);
  test('session id + model', () => assert.ok(kinds(ev, 'info').some((e) => e.nativeId === 'abc' && e.model === 'gemini-2.5-pro')));
  test('tool lifecycle', () => { assert.strictEqual(kinds(ev, 'tool.start').length, 1); assert.strictEqual(kinds(ev, 'tool.end')[0].output, 'a.txt'); });
  test('text deltas', () => assert.strictEqual(kinds(ev, 'block.delta').map((e) => e.text).join(''), 'Olá mundo'));
  test('usage + turn.end', () => { assert.ok(kinds(ev, 'usage')[0].input === 100); assert.ok(kinds(ev, 'turn.end')[0].durationMs === 900); });
}

console.log('workspace_ui MCP server injection');
{
  const uiServer = { command: 'C:\\app\\electron.exe', args: ['C:\\app\\src\\main\\mcp\\workspace-ui-mcp.js'], env: { ELECTRON_RUN_AS_NODE: '1', MW_BRIDGE_URL: 'http://127.0.0.1:5000', MW_BRIDGE_TOKEN: 'secret-token', MW_SESSION_ID: 's1' } };
  const claudeArgs = new ClaudeProvider(meta('claude'), { uiServer }).buildArgs();
  test('claude gets --mcp-config with workspace_ui', () => {
    const cfg = JSON.parse(claudeArgs[claudeArgs.indexOf('--mcp-config') + 1]);
    assert.strictEqual(cfg.mcpServers.workspace_ui.command, uiServer.command);
    assert.strictEqual(cfg.mcpServers.workspace_ui.env.MW_SESSION_ID, 's1');
  });
  test('claude pre-allows only ask_user in workspace_ui', () => {
    assert.equal(claudeArgs[claudeArgs.indexOf('--allowedTools') + 1], 'mcp__workspace_ui__ask_user');
  });
  const codexArgs = new CodexProvider(meta('codex'), { uiServer }).uiServerArgs();
  test('codex gets TOML -c overrides for workspace_ui', () => {
    const joined = codexArgs.join(' ');
    assert.ok(joined.includes("mcp_servers.workspace_ui.command='C:\\app\\electron.exe'"), joined);
    assert.ok(joined.includes("MW_BRIDGE_TOKEN='secret-token'"));
    assert.ok(joined.includes('tool_timeout_sec=21600'));
  });
  test('spawn log masks the bridge token', () => {
    const p = new ClaudeProvider(meta('claude'), { uiServer, commandPath: 'C:\\definitely\\missing\\claude.exe' });
    const logs = [];
    p.on('event', (e) => { if (e.kind === 'log') logs.push(e.text); });
    try { p.spawnProcess(['--mcp-config', JSON.stringify({ t: 'secret-token' })], {}).on('error', () => {}); } catch { /* spawn may throw */ }
    assert.ok(logs.length && logs.every((l) => !l.includes('secret-token')), logs.join('\n'));
  });
}

console.log('agents MCP server injection (delegation)');
{
  const env = { ELECTRON_RUN_AS_NODE: '1', MW_BRIDGE_URL: 'http://127.0.0.1:5000', MW_BRIDGE_TOKEN: 'agents-token', MW_SESSION_ID: 's1', MW_AGENTS_TOOLS: 'delegate,message,status,stop' };
  const agentsServer = { command: 'C:\\app\\electron.exe', args: ['C:\\app\\src\\main\\mcp\\agents-mcp.js'], env, tools: ['delegate', 'message', 'status', 'stop'], hint: 'AGENTS-HINT' };
  const claudeArgs = new ClaudeProvider(meta('claude'), { agentsServer }).buildArgs();
  test('claude gets the agents server in --mcp-config and its tools in --allowedTools', () => {
    const cfg = JSON.parse(claudeArgs[claudeArgs.indexOf('--mcp-config') + 1]);
    assert.strictEqual(cfg.mcpServers.agents.command, agentsServer.command);
    assert.strictEqual(cfg.mcpServers.agents.env.MW_AGENTS_TOOLS, 'delegate,message,status,stop');
    assert.strictEqual(cfg.mcpServers.agents.tools, undefined);
    assert.strictEqual(claudeArgs[claudeArgs.indexOf('--allowedTools') + 1], 'mcp__agents__delegate,mcp__agents__message,mcp__agents__status,mcp__agents__stop');
  });
  test('claude gets the agents hint after the OpenUI instructions', () => {
    assert.strictEqual(claudeArgs[claudeArgs.indexOf('--append-system-prompt') + 1], openUiInstructions + '\n\nAGENTS-HINT');
  });
  test('codex gets the agents server with a 120 s tool timeout', () => {
    const joined = new CodexProvider(meta('codex'), { agentsServer }).uiServerArgs().join(' ');
    assert.ok(joined.includes("mcp_servers.agents.command='C:\\app\\electron.exe'"), joined);
    assert.ok(joined.includes("MW_AGENTS_TOOLS='delegate,message,status,stop'"), joined);
    assert.ok(joined.includes('mcp_servers.agents.tool_timeout_sec=120'), joined);
  });
  test('spawn log masks the agents server token', () => {
    const p = new ClaudeProvider(meta('claude'), { agentsServer, commandPath: 'C:\\definitely\\missing\\claude.exe' });
    const logs = [];
    p.on('event', (e) => { if (e.kind === 'log') logs.push(e.text); });
    try { p.spawnProcess(['--mcp-config', JSON.stringify({ t: 'agents-token' })], {}).on('error', () => {}); } catch { /* spawn may throw */ }
    assert.ok(logs.length && logs.every((l) => !l.includes('agents-token')), logs.join('\n'));
  });
  (async () => {
    const p = new CodexProvider(meta('codex'), { agentsServer });
    p.rpc = async () => ({ config: { developer_instructions: 'Existing.' } });
    const cfg = await p.openUiConfig();
    test('codex gets the agents hint in its developer instructions', () => {
      assert.strictEqual(cfg.config.developer_instructions, `Existing.\n\n${openUiInstructions}\n\nAGENTS-HINT`);
    });
  })().catch((e) => { console.error('  FAIL Codex agents hint', e); process.exitCode = 1; });
}

console.log('OpenUI instructions at startup');
{
  test('Claude appends the shared instructions to its native prompt, including on resume', () => {
    for (const nativeId of [undefined, 'existing-session']) {
      const args = new ClaudeProvider({ ...meta('claude'), nativeId }).buildArgs();
      assert.equal(args[args.indexOf('--append-system-prompt') + 1], openUiInstructions);
      assert.ok(!args.includes('--system-prompt'));
      if (nativeId) assert.equal(args[args.indexOf('--system-prompt-snapshot') + 1], 'off');
    }
  });

  (async () => {
    for (const [method, nativeId, forkOnResume] of [
      ['thread/start', null, false], ['thread/resume', 'existing-thread', false], ['thread/fork', 'existing-thread', true],
    ]) {
      const p = new CodexProvider({ ...meta('codex'), nativeId, forkOnResume });
      const existing = 'Follow the existing developer guidance.';
      const calls = [];
      p.spawnProcess = () => ({ exitCode: null, killed: false });
      p.notify = () => {};
      p.toolModeArgs = () => [];
      p.rpc = async (name, params) => {
        calls.push({ name, params });
        if (name === 'config/read') return { config: { developer_instructions: existing } };
        if (name === method) return { thread: { id: 'opened-thread' } };
        return {};
      };
      await p.start();
      test(`Codex adds OpenUI to configured developer instructions on ${method}`, () => {
        assert.equal(calls.find((call) => call.name === 'config/read').params.cwd, p.meta.cwd);
        const { params } = calls.find((call) => call.name === method);
        assert.deepEqual(params.config, { developer_instructions: existing + '\n\n' + openUiInstructions });
        assert.equal(params.baseInstructions, undefined);
      });
    }
  })().catch((e) => { console.error('  FAIL Codex instructions', e); process.exitCode = 1; });
}

console.log('Codex MCP tool approvals');
{
  const p = new CodexProvider(meta('codex'), {});
  const sent = [];
  const ev = [];
  p.writeLine = (_proc, obj) => sent.push(obj);
  p.on('event', (e) => ev.push(e));
  const approval = (id, serverName, toolName = 'do_it') => p.onMessage({ id, method: 'mcpServer/elicitation/request', params: { threadId: 't', turnId: 'u', serverName, mode: 'form', message: `Allow ${serverName}?`, requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: toolName, tool_params: { a: 1 } } } });
  approval(7, 'workspace_ui', 'ask_user');
  test('workspace_ui ask_user is accepted automatically', () => {
    assert.strictEqual(sent[0].id, 7);
    assert.strictEqual(sent[0].result.action, 'accept');
    assert.strictEqual(kinds(ev, 'permission').length, 0);
  });
  approval(8, 'other_server');
  test('other MCP servers get an approval card with the tool params', () => {
    const perm = kinds(ev, 'permission')[0];
    assert.ok(perm && perm.toolName === 'MCP other_server.do_it' && perm.input.a === 1);
    assert.ok(perm.options.some((o) => o.id === 'always'));
  });
  test('"allow in session" answers accept with persist', () => {
    p.respondPermission('8', { decision: 'always' }); // replies synchronously before any await
    const r = sent.find((x) => x.id === 8);
    assert.deepStrictEqual(r.result, { action: 'accept', content: {}, _meta: { persist: 'session' } });
  });
  approval(9, 'workspace_ui');
  test('workspace_ui auto-approval is limited to ask_user', () => {
    assert.ok(kinds(ev, 'permission').some((event) => event.requestId === '9'));
  });
  approval(10, 'agents', 'delegate');
  test('agents (delegation) tools are accepted automatically', () => {
    const r = sent.find((x) => x.id === 10);
    assert.ok(r && r.result.action === 'accept', JSON.stringify(sent));
    assert.ok(!kinds(ev, 'permission').some((event) => event.requestId === '10'));
  });
}

console.log('Turn preparation visibility');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const ev = [];
  p.on('event', (e) => ev.push(e));
  p.prepStartedAt = Date.now() - 2000;
  p.prepWatch = setTimeout(() => {}, 100000);
  p.onMessage({ type: 'system', subtype: 'init', session_id: 'x', tools: [], mcp_servers: [{ name: 'colab', status: 'pending' }, { name: 'workspace_ui', status: 'connected' }], startup_timing: { phases: { input_ready_ms: 600, mcp_prewait_ms: 1500, skills_load_ms: 200 } } });
  test('init stops the prep watch and records how long preparation took', () => {
    assert.strictEqual(p.prepWatch, null);
    assert.ok(p.lastPrepMs >= 2000);
    assert.ok(kinds(ev, 'timeline').some((e) => /preparado/.test(e.label)));
  });
  test('startup timing is surfaced with the MCP wait and still-pending servers', () => {
    const s = kinds(ev, 'startup')[0];
    assert.strictEqual(s.mcpWaitMs, 1500);
    assert.deepStrictEqual(s.pendingAtStart, ['colab']);
  });
  const c = new CodexProvider(meta('codex'), {});
  const cev = [];
  c.on('event', (e) => cev.push(e));
  c.busy = true; c.gotOutput = false;
  c.onMessage({ method: 'mcpServer/startupStatus/updated', params: { name: 'slow', status: 'starting' } });
  test('codex shows which MCP servers are still starting', () => assert.ok(kinds(cev, 'status').some((e) => /slow/.test(e.detail))));
  c.onMessage({ method: 'mcpServer/startupStatus/updated', params: { name: 'slow', status: 'ready' } });
  test('codex MCP ready time goes to the timeline', () => assert.ok(kinds(cev, 'timeline').some((e) => /slow: ready/.test(e.label) && e.durationMs >= 0)));
}

console.log('MCP status in the session');
{
  const c = new CodexProvider(meta('codex'), {});
  const ev = [];
  c.on('event', (e) => ev.push(e));
  c.alive = () => true;
  c.threadId = 'th1';
  let params = null;
  c.rpc = async (method, p) => { params = { method, p }; return { data: [
    { name: 'node_repl', runtimeStatus: 'connected', authStatus: 'unsupported', serverInfo: { title: 'Node REPL', description: 'Executa JavaScript', version: '1.0.0' }, tools: { a: { name: 'a', description: 'Primeira ferramenta', inputSchema: { type: 'object' } }, b: {} }, toolsError: null },
    { name: 'vidiq', runtimeStatus: null, authStatus: 'notLoggedIn', tools: {}, toolsError: 'Auth required' },
    { name: 'blender', runtimeStatus: 'notStarted', authStatus: 'unsupported', tools: {}, toolsError: null },
    { name: 'slow', runtimeStatus: 'starting', authStatus: 'unsupported', tools: {}, toolsError: null },
  ], nextCursor: null }; };
  const run = c.refreshMcp();
  run.then(() => {
    test('codex MCP list asks for this thread', () => assert.ok(params.method === 'mcpServerStatus/list' && params.p.threadId === 'th1'));
    test('codex MCP states normalized (connected / needs-auth / idle / pending)', () => {
      const list = kinds(ev, 'info').pop().mcpServers;
      const by = Object.fromEntries(list.map((m) => [m.name, m]));
      assert.strictEqual(by.node_repl.status, 'connected');
      assert.strictEqual(by.node_repl.tools, 2);
      assert.strictEqual(by.node_repl.description, 'Executa JavaScript');
      assert.strictEqual(by.node_repl.version, '1.0.0');
      assert.deepStrictEqual(by.node_repl.toolDetails.map((tool) => tool.name), ['a', 'b']);
      assert.deepStrictEqual(by.node_repl.toolDetails[0].inputSchema, { type: 'object' });
      assert.strictEqual(by.vidiq.status, 'needs-auth');
      assert.strictEqual(by.vidiq.error, 'Auth required');
      assert.strictEqual(by.vidiq.toolDetails, null);
      assert.strictEqual(by.blender.status, 'idle');
      assert.strictEqual(by.slow.status, 'pending');
    });
    const cl = new ClaudeProvider(meta('claude'), {});
    const cev = [];
    cl.on('event', (e) => cev.push(e));
    cl.alive = () => true;
    cl.control = async () => ({ mcpServers: [{ name: 'colab', status: 'pending', scope: 'user', transport: 'stdio' }, { name: 'ws', status: 'connected', scope: 'dynamic', tools: [{ name: 'x', description: 'Consulta dados', annotations: { readOnly: true } }] }] });
    return cl.pollMcp().then(() => {
      if (cl.mcpRepoll) clearTimeout(cl.mcpRepoll);
      test('claude mcp_status becomes the session MCP list with tool counts', () => {
        const info = kinds(cev, 'info').pop();
        assert.ok(info.mcpUpdatedAt > 0);
        assert.deepStrictEqual(info.mcpServers.map((m) => `${m.name}:${m.status}:${m.tools ?? '-'}`), ['colab:pending:-', 'ws:connected:1']);
        assert.strictEqual(info.mcpServers[0].toolDetails, null);
        assert.strictEqual(info.mcpServers[1].toolDetails[0].description, 'Consulta dados');
        assert.deepStrictEqual(info.mcpServers[1].toolDetails[0].annotations, { readOnly: true });
      });
      console.log(`  (async MCP checks done — ${passed} verificações)`);
    });
  }).catch((e) => { console.error('  FAIL MCP async checks', e); process.exitCode = 1; });
}

console.log('Claude (background tasks)');
{
  const os = require('os');
  const p = new ClaudeProvider(meta('claude'), {});
  const ev = replay(p, 'claude-background-task.jsonl');
  const fake = 'C:\\Fake\\tasks\\b1.output';
  test('background_tasks_changed becomes bg.list (then empties)', () => {
    const lists = kinds(ev, 'bg.list');
    assert.deepStrictEqual(lists.map((e) => e.tasks), [[{ taskId: 'b1', taskType: 'local_bash', description: 'Run delayed echo in background' }], []]);
  });
  test('task_started becomes bg.start linked to the tool call', () => {
    const s = kinds(ev, 'bg.start')[0];
    assert.deepStrictEqual({ ...s, ts: 0 }, { kind: 'bg.start', ts: 0, taskId: 'b1', toolId: 'toolu_bg1', description: 'Run delayed echo in background', taskType: 'local_bash', backgrounded: true });
  });
  test('tool_result with backgroundTaskId yields the output file (path ends in .output)', () => {
    assert.ok(kinds(ev, 'bg.update').some((e) => e.taskId === 'b1' && e.outputFile === fake));
    assert.ok(kinds(ev, 'tool.end').some((e) => e.toolId === 'toolu_bg1'));
  });
  test('task_updated becomes bg.update with status and end time', () => {
    const u = kinds(ev, 'bg.update').find((e) => e.status);
    assert.strictEqual(u.status, 'completed');
    assert.strictEqual(u.endedAt, 1796266661264);
    assert.ok(!('progress' in u) && !('outputFile' in u));
  });
  test('task_notification becomes bg.end with summary and output file', () => {
    const e = kinds(ev, 'bg.end')[0];
    assert.strictEqual(e.taskId, 'b1');
    assert.strictEqual(e.toolId, 'toolu_bg1');
    assert.strictEqual(e.status, 'completed');
    assert.strictEqual(e.outputFile, fake);
    assert.match(e.summary, /exit code 0/);
  });
  test('task events are still logged under subagentes', () => assert.ok(kinds(ev, 'log').some((e) => e.source === 'subagentes' && /task_started/.test(e.text))));
  test('output file remembered for the task', () => assert.strictEqual(p.taskOutputs.get('b1'), fake));

  const ev2 = [];
  p.removeAllListeners('event');
  p.on('event', (e) => ev2.push(e));
  p.onMessage({ type: 'system', subtype: 'task_updated', task_id: 'b2', patch: { status: 'killed', end_time: 5 } });
  p.onMessage({ type: 'system', subtype: 'task_notification', task_id: 'b2', status: 'stopped', summary: 'stopped' });
  p.onMessage({ type: 'system', subtype: 'task_progress', task_id: 'a1', description: 'Explorando o repo', last_tool_name: 'Grep', usage: { tool_uses: 3 } });
  p.onMessage({ type: 'system', subtype: 'task_progress', task_id: 'a1' });
  p.onMessage({ type: 'system', subtype: 'task_progress' });
  p.onMessage({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't9', content: [{ type: 'text', text: 'Command running in background with ID: b9. Output is being written to: C:\\Users\\John Doe\\tasks\\b9.output. You will be notified when it completes.' }] }] }, parent_tool_use_id: null, tool_use_result: { backgroundTaskId: 'b9' } });
  test('stopped task: killed status and stopped notification', () => {
    assert.ok(kinds(ev2, 'bg.update').some((e) => e.taskId === 'b2' && e.status === 'killed' && e.endedAt === 5));
    const end = kinds(ev2, 'bg.end').find((e) => e.taskId === 'b2');
    assert.ok(end && end.status === 'stopped' && !('outputFile' in end));
  });
  test('task_progress is defensive and picks the best text', () => {
    const prog = kinds(ev2, 'bg.update').filter((e) => 'progress' in e);
    assert.strictEqual(prog.length, 1);
    assert.strictEqual(prog[0].taskId, 'a1');
    assert.match(prog[0].progress, /Explorando o repo/);
    assert.match(prog[0].progress, /Grep/);
  });
  test('output path with spaces parsed from array tool_result content', () => assert.strictEqual(p.taskOutputs.get('b9'), 'C:\\Users\\John Doe\\tasks\\b9.output'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-bg-'));
  const small = path.join(dir, 'small.output');
  fs.writeFileSync(small, 'linha 1\nlinha 2\n');
  const big = path.join(dir, 'big.output');
  const bigLines = Array.from({ length: 4000 }, (_, i) => `linha ${i} ${'x'.repeat(20)}`);
  fs.writeFileSync(big, bigLines.join('\n') + '\n');
  p.taskOutputs.set('small', small);
  p.taskOutputs.set('big', big);
  p.taskOutputs.set('gone', path.join(dir, 'missing.output'));
  const stops = [];
  p.alive = () => true;
  p.control = async (req, timeoutMs) => { stops.push({ req, timeoutMs }); return {}; };
  Promise.all([
    p.taskOutput('small'), p.taskOutput('big'), p.taskOutput('gone'),
    p.taskOutput('nope').then(() => null, (e) => e),
    p.taskOutput('../../etc/passwd').then(() => null, (e) => e),
    p.stopTask('b1'),
  ]).then(([s, b, g, unknown, traversal]) => {
    test('taskOutput returns a small file whole', () => assert.deepStrictEqual(s, { taskId: 'small', outputFile: small, size: 16, content: 'linha 1\nlinha 2\n', truncated: false }));
    test('taskOutput tails a big file to 64 KB starting at a full line', () => {
      assert.ok(b.truncated && b.size === fs.statSync(big).size);
      assert.ok(Buffer.byteLength(b.content) <= 64 * 1024);
      assert.ok(b.content.endsWith(`${bigLines[3999]}\n`));
      assert.ok(bigLines.includes(b.content.split('\n')[0]), 'first line is partial');
    });
    test('taskOutput reports a missing file', () => assert.deepStrictEqual(g, { taskId: 'gone', outputFile: path.join(dir, 'missing.output'), size: 0, content: '', missing: true }));
    test('taskOutput rejects unknown task ids (no arbitrary paths)', () => {
      assert.ok(unknown instanceof Error && /não encontrada/.test(unknown.message));
      assert.ok(traversal instanceof Error);
    });
    test('stopTask sends stop_task with a 10 s timeout', () => assert.deepStrictEqual(stops, [{ req: { subtype: 'stop_task', task_id: 'b1' }, timeoutMs: 10000 }]));
    fs.rmSync(dir, { recursive: true, force: true });
    const idle = new ClaudeProvider(meta('claude'), {});
    return idle.stopTask('b1').then(() => null, (e) => e).then((e) => {
      test('stopTask fails clearly when the CLI is not running', () => assert.ok(e instanceof Error && /não está em execução/.test(e.message)));
      console.log(`  (async background-task checks done — ${passed} verificações)`);
    });
  }).catch((e) => { console.error('  FAIL background-task async checks', e); process.exitCode = 1; });
}

console.log('Subagent telemetry');
{
  const p = new ClaudeProvider(meta('claude'), {});
  const events = [];
  p.on('event', (event) => events.push(event));
  const stream = (parent, event) => p.onMessage({ type: 'stream_event', parent_tool_use_id: parent, event });
  const task = (subtype, fields) => p.onMessage({ type: 'system', subtype, ...fields });
  p.onMessage({ type: 'assistant', message: { id: 'dispatch', content: [
    { type: 'tool_use', id: 'call-a', name: 'Agent', input: { description: 'Revisão' } },
    { type: 'tool_use', id: 'call-b', name: 'Task', input: { description: 'Testes' } },
  ] } });
  task('task_started', { task_id: 'agent-a', tool_use_id: 'call-a', task_type: 'local_agent', is_backgrounded: false });
  task('task_started', { task_id: 'agent-b', tool_use_id: 'call-b', task_type: 'local_agent', is_backgrounded: true });
  stream('call-a', { type: 'message_start', message: { id: 'msg-a', model: 'model-a', usage: { input_tokens: 20, cache_read_input_tokens: 60 } } });
  stream('call-b', { type: 'message_start', message: { id: 'msg-b', model: 'model-b', usage: { input_tokens: 45 } } });
  stream('call-a', { type: 'content_block_start', index: 0, content_block: { type: 'text' } });
  stream('call-b', { type: 'content_block_start', index: 0, content_block: { type: 'text' } });
  stream('call-a', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Revisando' } });
  stream('call-b', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Testando' } });
  stream('call-a', { type: 'message_delta', usage: { output_tokens: 12 } });
  p.onMessage({ type: 'assistant', parent_tool_use_id: 'call-a', message: { id: 'msg-a', usage: {
    input_tokens: 20, cache_read_input_tokens: 60, output_tokens: 12,
  }, content: [] } });
  stream('call-a', { type: 'message_start', message: { id: 'msg-a2', usage: { input_tokens: 100 } } });
  task('task_progress', { task_id: 'agent-b', last_tool_name: 'Read', usage: { total_tokens: 150, tool_uses: 2, duration_ms: 500 } });
  task('task_notification', { task_id: 'agent-b', status: 'completed', usage: { total_tokens: 180 }, summary: 'Feito' });
  task('task_started', { task_id: 'shell', tool_use_id: 'call-shell', task_type: 'local_bash', is_backgrounded: true });
  const agents = kinds(events, 'subagent.update').map((event) => event.agent);
  test('Claude: concurrently streamed messages and context belong to the originating agent', () => {
    assert(agents.some((a) => a.id === 'agent-a' && a.toolId === 'call-a' && a.contextUsed === 80 && a.contextWindow == null));
    assert(agents.some((a) => a.id === 'agent-b' && a.contextUsed === 45));
    assert(agents.some((a) => a.id === 'agent-a' && a.activity?.id === 'msg-a:0' && a.activity.delta === 'Revisando'));
    assert(agents.some((a) => a.id === 'agent-b' && a.activity?.id === 'msg-b:0' && a.activity.delta === 'Testando'));
  });
  test('Claude: native task snapshots carry accumulated tokens and tools, without including Bash jobs', () => {
    assert(agents.some((a) => a.id === 'agent-b' && a.totalTokens === 150 && a.toolUses === 2 && a.lastTool === 'Read'));
    assert(agents.some((a) => a.id === 'agent-b' && a.status === 'completed' && a.totalTokens === 180));
    assert(!agents.some((a) => a.id === 'shell' || a.toolId === 'call-shell'));
  });
  test('Claude: observed tokens grow across requests and a repeated final sample is counted once', () => {
    const measured = agents.filter((a) => a.id === 'agent-a' && a.observedTokens != null);
    assert.deepEqual(measured.map((a) => a.observedTokens), [80, 92, 92, 192]);
    assert(measured.every((a) => a.totalTokens == null));
  });
}

void (async () => {
  const p = new CodexProvider({ ...meta('codex'), nativeId: 'root' }, {});
  p.alive = () => true;
  const calls = [];
  p.rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/resume') return { thread: { agentNickname: 'Revisor' } };
    if (method === 'thread/items/list') return { data: [
      { item: { id: 'early', type: 'commandExecution', command: 'rg --files', status: 'completed' }, completedAtMs: 100 },
      { item: { id: 'shell', type: 'commandExecution', command: 'histórico já observado', status: 'completed' } },
    ] };
    throw new Error(`Método inesperado: ${method}`);
  };
  const events = [];
  p.on('event', (event) => events.push(event));
  const notify = (method, threadId, fields) => p.onMessage({ method, params: { threadId, ...fields } });
  notify('turn/started', 'root', { turn: { id: 'root-turn' } });
  notify('item/completed', 'root', { item: {
    type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', senderThreadId: 'root', receiverThreadIds: ['child'],
    agentsStates: { child: { status: 'running' } }, prompt: 'Verificar testes',
  } });
  notify('item/started', 'child', { item: { id: 'shell', type: 'commandExecution', command: 'git status' } });
  notify('thread/tokenUsage/updated', 'unrelated', { tokenUsage: { last: { totalTokens: 999 } } });
  notify('thread/tokenUsage/updated', 'child', { tokenUsage: {
    last: { totalTokens: 80 }, total: { totalTokens: 250, inputTokens: 200, outputTokens: 50, cachedInputTokens: 100 }, modelContextWindow: 400,
  } });
  notify('item/agentMessage/delta', 'child', { itemId: 'reply', delta: 'Tudo certo.' });
  notify('turn/completed', 'child', { turn: { id: 'child-turn', status: 'completed', durationMs: 800 } });
  await new Promise(setImmediate);
  const agents = kinds(events, 'subagent.update').map((event) => event.agent);
  test('Codex: rejoin once without settings and read bounded activity already produced', () => {
    assert.deepEqual(calls, [
      ['thread/resume', { threadId: 'child', excludeTurns: true }],
      ['thread/items/list', { threadId: 'child', limit: 30, sortDirection: 'desc' }],
    ]);
    assert(agents.some((a) => a.name === 'Revisor'));
    assert(agents.some((a) => a.activity?.id === 'early' && a.activity.at === 100));
    assert.equal(agents.filter((a) => a.activity?.id === 'shell').length, 1);
  });
  test('Codex: the child activity, usage and completion do not mutate the parent turn', () => {
    assert.equal(p.turnId, 'root-turn');
    assert.equal(p.busy, true);
    assert.equal(kinds(events, 'turn.end').length, 0);
    assert.equal(kinds(events, 'usage').length, 0);
    assert(agents.some((a) => a.id === 'child' && a.contextUsed === 80 && a.totalTokens === 250 && a.contextWindow === 400));
    assert(agents.some((a) => a.id === 'child' && a.activity?.delta === 'Tudo certo.'));
    assert(agents.some((a) => a.id === 'child' && a.status === 'completed'));
    assert(agents.every((a) => a.id === 'child'));
  });
})();

console.log('Codex (background terminals)');
{
  const { setTimeout: delay } = require('node:timers/promises');
  const p = new CodexProvider({ ...meta('codex'), nativeId: 'th-bg' });
  p.alive = () => true;
  p.refreshMcp = async () => {};
  const events = [];
  const requests = [];
  p.on('event', (ev) => events.push(ev));
  p.writeLine = (_proc, req) => requests.push(req);
  const reply = (method, params, result) => {
    const req = requests.shift();
    assert.equal(req?.method, `thread/backgroundTerminals/${method}`);
    assert.deepStrictEqual(req.params, { threadId: 'th-bg', ...params });
    p.onMessage({ id: req.id, result });
  };
  const terminal = (processId) => ({ processId, itemId: `item-${processId}`, command: `ping ${processId}`, cpuPercent: 0, rssKb: 4096, osPid: 123 });
  const list = (data, nextCursor = null, params = {}) => reply('list', params, { data, nextCursor });
  const yieldRpc = () => new Promise(setImmediate);
  (async () => {
    p.onNotification('item/completed', { item: { id: 'item-long', type: 'commandExecution', status: 'completed' } });
    p.onNotification('turn/completed', { turn: { id: 'turn', status: 'completed' } });
    assert.equal(requests.length, 1);
    list([terminal('long')], 'next');
    await yieldRpc();
    list([terminal('short')], null, { cursor: 'next' });
    await yieldRpc();
    list([terminal('long'), terminal('short')]);
    await p.backgroundRefresh;
    test('paginated Codex terminals start once, linked to their items before bg.list', () => {
      assert.deepStrictEqual(kinds(events, 'bg.start').map((e) => [e.taskId, e.toolId]), [['long', 'item-long'], ['short', 'item-short']]);
      assert.ok(events.indexOf(kinds(events, 'bg.start')[1]) < events.indexOf(kinds(events, 'bg.list')[0]));
      assert.deepStrictEqual(kinds(events, 'bg.update')[0].stats, { cpuPercent: 0, rssKb: 4096, osPid: 123 });
      assert.deepStrictEqual(kinds(events, 'bg.list')[0].tasks.map(t => t.taskId), ['long', 'short']);
    });
    await delay(2100);
    list([terminal('long')]);
    await p.backgroundRefresh;
    const stale = p.refreshBackgroundTerminals();
    const stop = p.stopTask('long');
    list([]);
    reply('terminate', { processId: 'long' }, { terminated: true });
    await yieldRpc();
    list([]);
    await Promise.all([stale, stop]);
    test('Codex stop wins against in-flight poll, refreshes and clears polling when empty', () => {
      const lists = kinds(events, 'bg.list');
      assert.deepStrictEqual(lists.map((e) => e.tasks.length), [2, 2, 1, 0]);
      const [end] = kinds(events, 'bg.end');
      assert.equal(end.status, 'stopped');
      assert.equal(end.taskId, 'long');
      assert.ok(events.indexOf(end) < events.indexOf(lists.at(-1)));
      assert.equal(p.backgroundPoll, null);
    });
    const rejected = assert.rejects(p.stopTask('gone'), /Não foi possível parar/);
    reply('terminate', { processId: 'gone' }, { terminated: false });
    await yieldRpc();
    list([]);
    await rejected;
    const failing = p.refreshBackgroundTerminals();
    p.onMessage({ id: requests.shift().id, error: { message: 'temporary error' } });
    await failing;
    test('Codex poll failures are logged at debug level without a notice', () => {
      assert.ok(kinds(events, 'log').some(e => e.level === 'debug' && /temporary error/.test(e.text)));
      assert.equal(kinds(events, 'notice').length, 0);
    });
    const pending = p.refreshBackgroundTerminals();
    list([terminal('another')]);
    await pending;
    test('Codex exit cancels the next poll', () => {
      assert.ok(p.backgroundPoll);
      p.onExit(0);
      assert.equal(p.backgroundPoll, null);
    });
    const closing = p.refreshBackgroundTerminals();
    await p.dispose();
    const before = kinds(events, 'bg.list').length;
    list([terminal('late')]);
    await closing;
    test('Codex dispose ignores a late list response', () => {
      assert.equal(kinds(events, 'bg.list').length, before);
      assert.equal(p.backgroundPoll, null);
    });
  })().catch((e) => { p.onExit(1); console.error('  FAIL Codex background-terminal checks', e); process.exitCode = 1; });
}

console.log('Importing CLI sessions');
{
  const os = require('os');
  const { SessionManager } = require('../src/main/session-manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-import-'));
  const sm = new SessionManager({ userData: dir, emit: () => {}, getCommandPath: (p) => p });
  const desc = { provider: 'claude', nativeId: 'abc-123', cwd: process.cwd(), title: 'Sessão do terminal', messageCount: 4 };
  const items = [{ type: 'user', id: 'h_1', text: 'oi', ts: 1, v: 0 }];
  const a = sm.createImported(desc, { items, totalMessages: 4 });
  const loaded = sm.load(a.id);
  test('importing the same session again reuses it', () => assert.strictEqual(sm.createImported(desc, { items }).id, a.id));
  const b = sm.createImported({ ...desc, fork: true }, { items });
  test('a session in use elsewhere is imported as a fork', () => assert.ok(b.id !== a.id && b.forkOnResume === true));
  sm.onProviderEvent(b.id, { meta: {} }, { kind: 'info', ts: Date.now(), nativeId: 'forked-999' });
  test('the fork id replaces the original after the CLI reports it', () => {
    const m = sm.metas.get(b.id);
    assert.ok(m.nativeId === 'forked-999' && m.forkedFrom === 'abc-123' && m.forkOnResume === false);
  });
  const args = new ClaudeProvider({ ...meta('claude'), nativeId: 'abc-123', forkOnResume: true }, {}).buildArgs();
  test('claude resumes a fork with --fork-session', () => assert.ok(args.includes('--resume') && args.includes('--fork-session')));
  const codexId = sm.createImported({ provider: 'codex', nativeId: 'cx-1', cwd: process.cwd(), title: 'cx' }, { items: [] }).id;
  Promise.all([
    loaded,
    sm.action(codexId, 'stopTask', 'b1').then(() => null, (e) => e),
    sm.action(codexId, 'taskOutput', 'b1').then(() => null, (e) => e),
    sm.action(a.id, 'taskOutput', 'b1').then(() => null, (e) => e),
    sm.action(a.id, 'stopTask', '').then(() => null, (e) => e),
  ]).then(async ([session, codex, codexOutput, notRunning, empty]) => {
    test('imported session keeps the native id and its history', () => {
      assert.strictEqual(session.meta.nativeId, 'abc-123');
      assert.strictEqual(session.snapshot.items[0].text, 'oi');
      assert.strictEqual(session.meta.imported.messages, 4);
    });
    test('Codex accepts stopTask and reports its unavailable output in pt-BR', () => {
      assert.match(codex.message, /não está em execução/);
      assert.match(codexOutput.message, /não disponibiliza a saída/);
    });
    const codexProvider = new CodexProvider(meta('codex'));
    codexProvider.stopTask = async (taskId) => taskId;
    sm.providers.set(codexId, codexProvider);
    const stopped = await sm.action(codexId, 'stopTask', 'b1');
    test('session manager forwards stopTask to a running Codex provider', () => assert.equal(stopped, 'b1'));
    test('background task actions never start a CLI just to answer', () => {
      assert.match(notRunning.message, /não encontrada/);
      assert.ok(!sm.providers.has(a.id));
    });
    test('background task actions require a task id', () => assert.match(empty.message, /Tarefa não informada/));
  }).catch((e) => { console.error('  FAIL session-manager background actions', e); process.exitCode = 1; })
    .finally(async () => {
      clearTimeout(sm.flushTimer);
      await sm.transcripts.drain();
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

console.log('Attachments');
{
  const os = require('os');
  const attach = require('../src/main/attachments');
  const { geminiPrompt } = require('../src/main/providers/gemini');
  const { SessionManager } = require('../src/main/session-manager');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-attach-'));
  const png = path.join(dir, 'shot.png');
  fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const pdf = path.join(dir, 'doc.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4 fake');
  const txt = path.join(dir, 'notas.txt');
  fs.writeFileSync(txt, 'oi');
  const big = path.join(dir, 'grande.jpg');
  fs.writeFileSync(big, Buffer.alloc(4 * 1024 * 1024));
  const files = attach.normalize([{ path: png, thumb: 'data:x' }, { path: pdf }, txt, { path: png }]);
  test('normalize re-reads type and size, drops unknown fields and duplicates', () => {
    assert.deepStrictEqual(files.map((f) => [f.name, f.mime, f.isImage]), [['shot.png', 'image/png', true], ['doc.pdf', 'application/pdf', false], ['notas.txt', 'text/plain', false]]);
    assert.strictEqual(files[0].size, 16);
    assert.ok(!('thumb' in files[0]));
  });
  test('normalize rejects missing files, folders and relative paths', () => {
    assert.throws(() => attach.normalize([{ path: path.join(dir, 'nada.png') }]));
    assert.throws(() => attach.normalize([dir]), /Não é um arquivo/);
    assert.throws(() => attach.normalize(['relativo.png']), /Caminho inválido/);
    assert.deepStrictEqual(attach.normalize(undefined), []);
  });
  const saved = attach.saveBytes(dir, 'sess-1', 'a/b:c', new Uint8Array([1, 2, 3]));
  test('pasted bytes are saved under attachments/<session> with an extension', () => {
    assert.strictEqual(path.dirname(saved.path), path.join(dir, 'attachments', 'sess-1'));
    assert.match(path.basename(saved.path), /^\d{13}-a_b_c\.png$/);
    assert.strictEqual(saved.name, 'a_b_c.png', 'the timestamp prefix is not shown');
    assert.strictEqual(saved.size, 3);
    assert.throws(() => attach.saveBytes(dir, '../x', 'a.png', new Uint8Array([1])), /Sessão inválida/);
  });

  const cl = new ClaudeProvider(meta('claude'), {});
  const clEvents = [];
  cl.on('event', (e) => clEvents.push(e));
  test('claude: no attachments keeps the plain string content', () => assert.deepStrictEqual(cl.userContent('oi', []), { content: 'oi', shown: null }));
  const bigFile = attach.describe(big);
  const { content, shown } = cl.userContent('veja', [...files, bigFile]);
  test('claude: image and PDF go inline as base64 blocks, other files as paths in the text', () => {
    assert.deepStrictEqual(content.map((b) => b.type), ['image', 'document', 'text']);
    assert.deepStrictEqual(content[0].source, { type: 'base64', media_type: 'image/png', data: fs.readFileSync(png).toString('base64') });
    assert.strictEqual(content[1].source.media_type, 'application/pdf');
    assert.strictEqual(content[2].text, `veja\n\nArquivos anexados:\n- ${txt}\n- ${big}`);
  });
  test('claude: an image over the inline limit becomes a path with a notice', () => assert.ok(kinds(clEvents, 'notice').some((e) => /grande\.jpg/.test(e.text))));
  test('claude: the raw log copy has the base64 elided', () => {
    assert.match(shown[0].source.data, /^<\d+ caracteres base64: shot\.png>$/);
    assert.strictEqual(shown[2].text, content[2].text);
  });
  test('claude: only images and empty text sends no empty text block', () => assert.deepStrictEqual(cl.userContent('', [files[0]]).content.map((b) => b.type), ['image']));
  const written = [];
  cl.alive = () => true;
  cl.startPrepWatch = () => {};
  cl.proc = { stdin: { destroyed: false, write: (l) => written.push(l), on() {} } };
  const clSend = cl.send('', [files[0]]).then(() => {
    test('claude: send writes the content array on stdin and logs the elided line', () => {
      const msg = JSON.parse(written[0]);
      assert.strictEqual(msg.message.content[0].type, 'image');
      const raw = kinds(clEvents, 'raw').find((e) => e.dir === 'out');
      assert.ok(raw && !raw.line.includes(content[0].source.data) && /caracteres base64/.test(raw.line));
    });
  });

  const cx = new CodexProvider({ ...meta('codex'), nativeId: 'th' });
  const rpcs = [];
  cx.alive = () => true;
  cx.threadId = 'th';
  cx.rpc = async (method, params) => { rpcs.push({ method, params }); return { turn: { id: 'tu1' } }; };
  const cxSend = cx.send('analise', files).then(() => cx.send('só texto')).then(() => cx.send('', [files[0]])).then(() => {
    test('codex: images as localImage items, other files as paths in the text item', () => {
      assert.deepStrictEqual(rpcs[0].params.input, [
        { type: 'text', text: `analise\n\nArquivos anexados:\n- ${pdf}\n- ${txt}`, text_elements: [] },
        { type: 'localImage', path: png },
      ]);
    });
    test('codex: plain text input unchanged without attachments', () => assert.deepStrictEqual(rpcs[1].params.input, [{ type: 'text', text: 'só texto', text_elements: [] }]));
    test('codex: image-only message has no empty text item', () => assert.deepStrictEqual(rpcs[2].params.input, [{ type: 'localImage', path: png }]));
  });

  const inCwd = { path: path.join(process.cwd(), 'package.json'), name: 'package.json', mime: 'application/json', size: 1, isImage: false };
  const spaced = { path: path.join(dir, 'com espaço.txt'), name: 'com espaço.txt', mime: 'text/plain', size: 1, isImage: false };
  const g = geminiPrompt('resuma', [inCwd, files[0], spaced], process.cwd());
  test('gemini: @-references with forward slashes, folders outside the cwd included', () => {
    assert.strictEqual(g.prompt, `resuma\n\n@${inCwd.path.replace(/\\/g, '/')} @${png.replace(/\\/g, '/')}\n\nArquivos anexados:\n- ${spaced.path}`);
    assert.deepStrictEqual(g.dirs, [dir]);
    assert.deepStrictEqual(geminiPrompt('oi', [], process.cwd()), { prompt: 'oi', dirs: [] });
  });

  const smDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-attach-sm-'));
  const sm = new SessionManager({ userData: smDir, emit: () => {}, getCommandPath: (p) => p });
  const sid = sm.createImported({ provider: 'claude', nativeId: 'n-1', cwd: process.cwd(), title: 'Nova sessão' }, { items: [] }).id;
  sm.metas.get(sid).title = 'Nova sessão';
  const calls = [];
  sm.providers.set(sid, { send: async (...args) => { calls.push(args); } });
  const smSend = (async () => {
    await sm.send(sid, '', [{ path: png, thumb: 'x' }]);
    await sm.send(sid, 'oi');
    const empty = await sm.send(sid, '  ', []).then(() => null, (e) => e);
    const pasted = sm.saveAttachment(sid, 'imagem-colada.png', new Uint8Array([9]));
    test('session manager: attachments-only message is sent and titles the session', () => {
      assert.strictEqual(calls[0][0], '');
      assert.deepStrictEqual(calls[0][1].map((f) => f.path), [png]);
      assert.strictEqual(sm.metas.get(sid).title, 'Anexo: shot.png');
    });
    test('session manager: text-only send keeps the one-argument call', () => assert.deepStrictEqual(calls[1], ['oi']));
    test('session manager: empty message is rejected', () => assert.match(empty.message, /Mensagem vazia/));
    test('session manager: pasted image saved in the session folder, removed with the session', () => {
      assert.ok(fs.existsSync(pasted.path) && pasted.path.startsWith(path.join(smDir, 'attachments', sid)));
    });
    sm.providers.delete(sid);
    await sm.remove(sid);
    test('session manager: removing the session deletes its pasted files', () => assert.ok(!fs.existsSync(path.join(smDir, 'attachments', sid))));
  })();
  Promise.all([clSend, cxSend, smSend]).then(() => {
    clearTimeout(sm.flushTimer);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(smDir, { recursive: true, force: true });
  }).catch((e) => { console.error('  FAIL attachment checks', e); process.exitCode = 1; });
}

console.log('Utilities');
test('LineSplitter handles CRLF and partial lines', () => {
  const s = new LineSplitter();
  assert.deepStrictEqual(s.push('{"a":1}\r\n{"b"'), ['{"a":1}']);
  assert.deepStrictEqual(s.push(':2}\n'), ['{"b":2}']);
});
test('LineSplitter stays linear on a giant line (30 MB in 64 KB chunks)', () => {
  const s = new LineSplitter();
  const big = '{"a":"' + 'x'.repeat(30 * 1024 * 1024) + '"}';
  const t0 = Date.now();
  let n = 0;
  for (let i = 0; i < big.length; i += 65536) n += s.push(big.slice(i, i + 65536)).length;
  n += s.push('\n{"b":1}\n').length;
  const ms = Date.now() - t0;
  assert.strictEqual(n, 2);
  assert.ok(ms < 3000, `took ${ms} ms`);
});
test('cleanEnv drops parent Claude session variables', () => {
  process.env.CLAUDECODE = '1';
  process.env.CLAUDE_CODE_SESSION_ID = 'x';
  const env = cleanEnv();
  assert.ok(!('CLAUDECODE' in env) && !('CLAUDE_CODE_SESSION_ID' in env));
});
test('resolveSpawn passes native executables through', () => {
  assert.deepStrictEqual(resolveSpawn('C:\\x\\claude.exe'), { command: 'C:\\x\\claude.exe', prefixArgs: [] });
});

console.log('Claude steer (stdin durante o turno)');
{
  const mk = () => {
    const p = new ClaudeProvider({ ...meta('claude'), nativeId: 'sess-1' }, {});
    const lines = [];
    const ev = [];
    p.alive = () => true;
    p.proc = {};
    p.writeLine = (_proc, obj) => { lines.push(obj); };
    p.startPrepWatch = () => {};
    p.on('event', (e) => ev.push(e));
    return { p, lines, ev };
  };
  (async () => {
    {
      const { p, lines, ev } = mk();
      await p.send('primeira');
      const r = await p.steer('mude o plano', []);
      test('claude steer writes a user message into the running turn', () => {
        assert.strictEqual(r.mode, 'steered');
        assert.strictEqual(lines.length, 2);
        assert.deepStrictEqual(lines[1], { type: 'user', message: { role: 'user', content: 'mude o plano' }, parent_tool_use_id: null, session_id: 'sess-1' });
        assert.strictEqual(kinds(ev, 'turn.start').length, 1); // no new turn, no interrupt
        assert.ok(p.busy);
      });
    }
    {
      const { p, lines, ev } = mk();
      const id = 'aeeae1f7-c953-4fb0-b42d-8131456b4881';
      await p.send('primeira');
      const r = await p.steer('mude o plano', [], id);
      test('Claude steer waits for its replay and keeps that echo out of the chat', () => {
        assert.ok(p.buildArgs().includes('--replay-user-messages'));
        assert.strictEqual(lines[1].uuid, id);
        assert.strictEqual(r.awaitingDelivery, true);
        assert.strictEqual(kinds(ev, 'user.delivered').length, 0);
        p.onMessage({ ...lines[1], isReplay: true });
        assert.strictEqual(kinds(ev, 'user.delivered')[0].messageId, id);
        assert.strictEqual(kinds(ev, 'user.external').length, 0);
      });
    }
    {
      const { p, lines, ev } = mk();
      const r = await p.steer('oi');
      test('claude steer with no running turn starts one', () => {
        assert.strictEqual(r.mode, 'started');
        assert.strictEqual(lines.length, 1);
        assert.strictEqual(kinds(ev, 'turn.start').length, 1);
      });
    }
  })().catch((e) => { console.error('  FAIL claude steer', e); process.exitCode = 1; });
}

console.log('Codex steer (turn/steer)');
{
  const mk = () => {
    const p = new CodexProvider({ ...meta('codex'), nativeId: 'th-s' }, {});
    p.alive = () => true;
    const calls = [];
    p.on('event', () => {});
    return { p, calls };
  };
  (async () => {
    // Running turn: the message goes into it with turn/steer, never turn/interrupt or turn/start.
    {
      const { p, calls } = mk();
      p.rpc = async (method, params) => { calls.push({ method, params }); return method === 'turn/steer' ? { turnId: 'turn-1' } : {}; };
      p.onNotification('turn/started', { turn: { id: 'turn-1' } });
      const r = await p.steer('mude o plano', []);
      test('codex steer uses turn/steer on the active turn', () => {
        assert.deepStrictEqual(calls.map((c) => c.method), ['turn/steer']);
        assert.strictEqual(calls[0].params.expectedTurnId, 'turn-1');
        assert.strictEqual(calls[0].params.threadId, 'th-s');
        assert.deepStrictEqual(calls[0].params.input, [{ type: 'text', text: 'mude o plano', text_elements: [] }]);
        assert.strictEqual(r.mode, 'steered');
        assert.ok(p.busy);
      });
    }
    // turn/start still in flight: steer waits for the new turn's id instead of the previous one.
    {
      const { p, calls } = mk();
      p.turnId = 'old-turn';
      let release;
      p.rpc = (method, params) => {
        calls.push({ method, params });
        if (method === 'turn/start') return new Promise((res) => { release = () => res({ turn: { id: 'new-turn' } }); });
        return Promise.resolve({ turnId: params.expectedTurnId });
      };
      const sending = p.send('primeira');
      const steering = p.steer('segunda');
      await new Promise(setImmediate);
      release();
      await sending;
      await steering;
      test('codex steer waits for turn/start and targets the new turn', () => {
        assert.deepStrictEqual(calls.map((c) => c.method), ['turn/start', 'turn/steer']);
        assert.strictEqual(calls[1].params.expectedTurnId, 'new-turn');
      });
    }
    // The turn ended while turn/steer was in flight: the message starts a new turn instead.
    {
      const { p, calls } = mk();
      p.onNotification('turn/started', { turn: { id: 'turn-2' } });
      p.rpc = async (method, params) => {
        calls.push({ method, params });
        if (method === 'turn/steer') { p.onNotification('turn/completed', { turn: { id: 'turn-2', status: 'completed' } }); throw new Error('expected turn mismatch'); }
        return { turn: { id: 'turn-3' } };
      };
      p.refreshMcp = async () => {};
      p.refreshBackgroundTerminals = () => {};
      const r = await p.steer('tarde demais');
      test('codex steer falls back to turn/start when the turn already ended', () => {
        assert.deepStrictEqual(calls.map((c) => c.method), ['turn/steer', 'turn/start']);
        assert.strictEqual(r.mode, 'started');
      });
    }
    // Not steerable (review / compact): the error reaches the app, which queues the message.
    {
      const { p } = mk();
      p.onNotification('turn/started', { turn: { id: 'turn-4' } });
      p.rpc = async () => { throw new Error('activeTurnNotSteerable'); };
      await assert.rejects(p.steer('x'), /activeTurnNotSteerable/);
      test('codex steer reports a non-steerable turn', () => assert.ok(p.busy));
    }
    // Idle: no turn to redirect, a normal turn starts.
    {
      const { p, calls } = mk();
      p.rpc = async (method, params) => { calls.push({ method, params }); return { turn: { id: 't5' } }; };
      const r = await p.steer('oi');
      test('codex steer with no running turn starts one', () => {
        assert.deepStrictEqual(calls.map((c) => c.method), ['turn/start']);
        assert.strictEqual(r.mode, 'started');
      });
    }
    console.log(`  (steer checks done — ${passed} verificações)`);
  })().catch((e) => { console.error('  FAIL codex steer', e); process.exitCode = 1; });
}

console.log(`\n${passed} verificações passaram${process.exitCode ? ', com falhas' : ''}.`);
