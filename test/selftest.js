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
  test('claude pre-allows the workspace_ui tools', () => assert.ok(claudeArgs[claudeArgs.indexOf('--allowedTools') + 1].includes('mcp__workspace_ui__ask_user')));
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

console.log('Codex MCP tool approvals');
{
  const p = new CodexProvider(meta('codex'), {});
  const sent = [];
  const ev = [];
  p.writeLine = (_proc, obj) => sent.push(obj);
  p.on('event', (e) => ev.push(e));
  const approval = (id, serverName) => p.onMessage({ id, method: 'mcpServer/elicitation/request', params: { threadId: 't', turnId: 'u', serverName, mode: 'form', message: `Allow ${serverName}?`, requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'do_it', tool_params: { a: 1 } } } });
  approval(7, 'workspace_ui');
  test('workspace_ui tool approval is accepted automatically', () => {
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
    { name: 'node_repl', runtimeStatus: 'connected', authStatus: 'unsupported', tools: { a: {}, b: {} }, toolsError: null },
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
      assert.strictEqual(by.vidiq.status, 'needs-auth');
      assert.strictEqual(by.vidiq.error, 'Auth required');
      assert.strictEqual(by.blender.status, 'idle');
      assert.strictEqual(by.slow.status, 'pending');
    });
    const cl = new ClaudeProvider(meta('claude'), {});
    const cev = [];
    cl.on('event', (e) => cev.push(e));
    cl.alive = () => true;
    cl.control = async () => ({ mcpServers: [{ name: 'colab', status: 'pending', scope: 'user', transport: 'stdio' }, { name: 'ws', status: 'connected', scope: 'dynamic', tools: [{ name: 'x' }] }] });
    return cl.pollMcp().then(() => {
      if (cl.mcpRepoll) clearTimeout(cl.mcpRepoll);
      test('claude mcp_status becomes the session MCP list with tool counts', () => {
        const info = kinds(cev, 'info').pop();
        assert.ok(info.mcpUpdatedAt > 0);
        assert.deepStrictEqual(info.mcpServers.map((m) => `${m.name}:${m.status}:${m.tools ?? '-'}`), ['colab:pending:-', 'ws:connected:1']);
      });
      console.log(`  (async MCP checks done — ${passed} verificações)`);
    });
  }).catch((e) => { console.error('  FAIL MCP async checks', e); process.exitCode = 1; });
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
  test('imported session keeps the native id and its history', () => {
    assert.strictEqual(a.nativeId, 'abc-123');
    assert.strictEqual(sm.load(a.id).snapshot.items[0].text, 'oi');
    assert.strictEqual(a.imported.messages, 4);
  });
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
  sm.flush && clearTimeout(sm.flushTimer);
  fs.rmSync(dir, { recursive: true, force: true });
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

console.log(`\n${passed} verificações passaram${process.exitCode ? ', com falhas' : ''}.`);
