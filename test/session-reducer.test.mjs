// Session reducer (src/renderer/src/store/session.ts) and token normalizer (lib/usage.ts).
// Node 24 runs the TypeScript file directly (type stripping). Run: node --no-warnings test/session-reducer.test.mjs
import assert from 'node:assert/strict';
import { createSessionState, applyEvent, snapshotOf, addUserMessage, outputRate } from '../src/renderer/src/store/session.ts';
import { sessionTokens, splitUsage, totalTokens } from '../src/renderer/src/lib/usage.ts';
import { parseAgentMessage } from '../src/renderer/src/lib/agent-message.ts';
import { enqueue, editQueued, isBusy, moveQueued, moveQueuedTo, nextToDrain, removeQueued, requeueFront } from '../src/renderer/src/store/queue.ts';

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

check('connected-session status updates keep a single card and preserve the running assistant item', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't0' });
  ev('block.start', { blockId: 'b1', blockType: 'text' });
  const assistant = s.current;
  const message = { id: 'q1', type: 'question', direction: 'outgoing', epoch: 'test' };
  const from = { sessionId: 's2', title: 'Revisão', provider: 'claude' };
  ev('connection.message', { text: 'Quais contratos?', from, connection: { ...message, status: 'queued' } });
  ev('connection.message', { text: 'Quais contratos?', from, connection: { ...message, status: 'delivered' } });
  assert.equal(s.current, assistant);
  assert.equal(s.items.filter((item) => item.origin === 'connection').length, 1);
  assert.equal(snapshotOf(s).items.at(-1).connection.status, 'delivered');
  ev('turn.end', { turnId: 't0' });
  ev('connection.message', { text: 'Preserve o endpoint.', from, connection: { ...message, id: 'r1', replyTo: 'q1', type: 'reply', direction: 'incoming', status: 'delivered' } });
  assert.equal(snapshotOf(s).items.at(-1).connection.replyTo, 'q1');
});

check('a turn that fails before answering leaves the previous answer alone', () => {
  const { s, ev } = session('claude');
  addUserMessage(s, 'um');
  ev('turn.start', { turnId: 't1' });
  ev('block.start', { blockId: 'b1', blockType: 'text' });
  ev('block.delta', { blockId: 'b1', text: 'resposta' });
  ev('turn.end', { turnId: 't1', durationMs: 5 });
  const first = s.items.find((i) => i.type === 'assistant');
  ev('turn.start', { turnId: 't2' });
  ev('turn.end', { turnId: 't2', isError: true, error: 'falhou', durationMs: 9 });
  assert.equal(first.stats.isError, undefined);
  assert.equal(first.stats.durationMs, 5);
  // The process died: the turn is gone from the state before its end arrives.
  ev('turn.start', { turnId: 't3' });
  ev('block.start', { blockId: 'b3', blockType: 'text' });
  ev('exit', { code: 1 });
  ev('turn.end', { turnId: 't3', isError: true, error: 'encerrou' });
  assert.equal(s.items.filter((i) => i.type === 'assistant').at(-1).stats.error, 'encerrou');
  assert.equal(first.stats.error, undefined);
});

check('output rate: the text streaming now, gone while tools run', () => {
  const s = createSessionState(meta('claude'));
  const ev = (kind, ts, p = {}) => applyEvent(s, { sessionId: 's1', kind, ts, ...p });
  ev('turn.start', 0, { turnId: 't0' });
  ev('block.start', 1000, { blockId: 'b1', blockType: 'text' });
  ev('block.delta', 1000, { blockId: 'b1', text: 'x'.repeat(400) });
  ev('block.delta', 2000, { blockId: 'b1', text: 'x'.repeat(400) });
  assert.equal(Math.round(outputRate(s.turn.burst, 2000)), 200); // 200 tokens in 1 s
  assert.equal(outputRate(s.turn.burst, 10 * 60_000), null); // 10 min of tools later: nothing streaming
  ev('block.delta', 10 * 60_000, { blockId: 'b1', text: 'x'.repeat(200) });
  assert.equal(Math.round(outputRate(s.turn.burst, 10 * 60_000 + 500)), 100); // a new burst, not the turn's average
  assert.equal(s.turn.outChars, 1000);
});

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

check('subagents retain individual usage and activity without overwriting the parent', () => {
  const { s, ev } = session('claude');
  ev('usage', { scope: 'request', input: 500, contextUsed: 500 });
  ev('usage', { scope: 'request', input: 30, contextUsed: 30, parentToolId: 'call-a' });
  ev('usage', { scope: 'request-final', output: 20, parentToolId: 'call-a' });
  ev('subagent.update', { agent: { id: 'call-a', toolId: 'call-a', status: 'running', activity: { id: 'msg', label: 'Mensagem', delta: 'Um' } } });
  ev('subagent.update', { agent: { id: 'a', totalTokens: 60 } });
  ev('subagent.update', { agent: { id: 'a', toolId: 'call-a', status: 'running', contextUsed: 30, activity: { id: 'msg', delta: ' agente' } } });
  ev('subagent.update', { agent: { id: 'a', activity: { id: 'msg', detail: 'evento antigo', at: 20 } } });
  ev('subagent.update', { agent: { id: 'a', activity: { id: 'early', label: 'Shell', at: 10 } } });
  ev('subagent.update', { agent: { id: 'b', status: 'completed', totalTokens: 0 } });
  assert.equal(s.usage.request.input, 500);
  assert.equal(s.usage.request.output, undefined);
  assert.equal(s.contextLive.used, 500);
  assert.equal(s.subagents.length, 2);
  assert.equal(s.subagents[0].id, 'a');
  assert.equal(s.subagents[0].activity[1].detail, 'Um agente');
  assert.equal(s.subagents[0].activity[0].id, 'early');
  assert.equal(s.subagents[0].totalTokens, 60);
  assert.equal(s.subagents[1].totalTokens, 0);
  const restored = createSessionState(s.meta, snapshotOf(s));
  assert.deepEqual(restored.subagents.map((a) => a.status), ['lost', 'completed']);
  assert.equal(restored.subagents[0].contextUsed, 30);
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

check('session total: the CLI counters when there are any, else the turns', () => {
  const { s, ev } = session('claude');
  ev('usage', { scope: 'turn', ...tokens(10, 5, { cacheRead: 100, reasoning: 2 }) });
  assert.equal(totalTokens(sessionTokens(s).split), 115);
  assert.equal(sessionTokens(s).partial, true);
  ev('token.total', { total: { input: 20, cacheRead: 300, cacheWrite: 0, output: 9, reasoning: 0 } });
  const { split, partial, source } = sessionTokens(s);
  assert.deepEqual([totalTokens(split), split.reasoning, partial, source], [329, 2, false, 'counters']);
  ev('token.total', { total: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, partial: true } });
  assert.deepEqual([totalTokens(sessionTokens(s).split), sessionTokens(s).partial], [115, true]);
});

check('tool.end com imagens: a parte guarda as imagens lidas', () => {
  const { s, ev } = session('claude');
  ev('turn.start', { turnId: 't1' });
  ev('tool.start', { toolId: 'r1', name: 'Read', input: { file_path: '/shots/tela.png' } });
  ev('tool.end', { toolId: 'r1', output: '[imagem]', isError: false, images: [{ kind: 'path', path: '/shots/tela.png', mime: 'image/png', thumb: 'data:image/png;base64,T' }] });
  ev('turn.end', { turnId: 't1' });
  const tool = s.items.find((i) => i.type === 'assistant')?.parts.find((p) => p.type === 'tool');
  assert.equal(tool.images?.length, 1);
  assert.equal(tool.images[0].path, '/shots/tela.png');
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

// Order and payloads as the Claude provider emits them for a real `run_in_background` Bash
// (background_tasks_changed arrives before task_started).
function bgTurn(ev) {
  ev('turn.start', { turnId: 't0' });
  ev('tool.start', { toolId: 'tu1', name: 'Bash', input: { command: 'sleep 12 && echo BG_DONE', run_in_background: true }, category: 'bash' });
  ev('bg.list', { tasks: [{ taskId: 'b1', taskType: 'local_bash', description: 'Run delayed echo' }] });
  ev('bg.start', { taskId: 'b1', toolId: 'tu1', description: 'Run delayed echo', taskType: 'local_bash', backgrounded: true });
  ev('tool.end', { toolId: 'tu1', output: 'Command running in background with ID: b1.' });
  ev('bg.update', { taskId: 'b1', outputFile: 'C:\\Fake\\tasks\\b1.output' });
  ev('turn.end', { turnId: 't0' });
}

check('background task: running after the turn, linked to its tool call', () => {
  const { s, ev } = session('claude');
  bgTurn(ev);
  assert.equal(s.bgTasks.length, 1);
  const t = s.bgTasks[0];
  assert.deepEqual([t.status, t.toolId, t.type, t.command, t.outputFile], ['running', 'tu1', 'local_bash', 'sleep 12 && echo BG_DONE', 'C:\\Fake\\tasks\\b1.output']);
  const tool = s.tools.get('tu1');
  assert.deepEqual([tool.done, tool.bgTaskId, tool.bgStatus], [true, 'b1', 'running']);
});

check('background task: completion updates the task, the tool card and the timeline', () => {
  const { s, ev } = session('claude');
  bgTurn(ev);
  const v = s.tools.get('tu1').v;
  ev('bg.update', { taskId: 'b1', status: 'completed', endedAt: 5000 });
  ev('bg.end', { taskId: 'b1', toolId: 'tu1', status: 'completed', summary: 'Background command completed (exit code 0)', outputFile: 'C:\\Fake\\tasks\\b1.output' });
  ev('bg.list', { tasks: [] });
  const t = s.bgTasks[0];
  assert.deepEqual([t.status, t.endedAt, t.summary], ['completed', 5000, 'Background command completed (exit code 0)']);
  assert.equal(s.tools.get('tu1').bgStatus, 'completed');
  assert.ok(s.tools.get('tu1').v > v, 'tool card re-renders');
  assert.equal(s.timeline.filter((x) => /Background concluída/.test(x.label)).length, 1, 'one timeline entry for the end');
});

check('background task: stopped (killed + stopped) keeps the first status', () => {
  const { s, ev } = session('claude');
  bgTurn(ev);
  ev('bg.update', { taskId: 'b1', status: 'killed', endedAt: 4000 });
  ev('bg.end', { taskId: 'b1', toolId: 'tu1', status: 'stopped', summary: 'x' });
  assert.equal(s.bgTasks[0].status, 'killed');
});

check('background task: list without the task ends it; CLI exit loses running ones', () => {
  const { s, ev } = session('claude');
  bgTurn(ev);
  ev('bg.list', { tasks: [{ taskId: 'b2', taskType: 'local_agent', description: 'Agent' }] });
  assert.deepEqual(s.bgTasks.map((t) => [t.id, t.status]), [['b1', 'completed'], ['b2', 'running']]);
  ev('exit', { code: 0 });
  assert.equal(s.bgTasks[1].status, 'lost');
});

check('background task: foreground subagents are ignored; snapshot restores running as lost', () => {
  const { s, ev } = session('claude');
  ev('bg.start', { taskId: 'a1', toolId: 'tu9', description: 'subagent', taskType: 'local_agent', backgrounded: false });
  assert.equal(s.bgTasks.length, 0);
  bgTurn(ev);
  const r = createSessionState(meta('claude'), JSON.parse(JSON.stringify(snapshotOf(s))));
  assert.equal(r.bgTasks[0].status, 'lost');
  const tool = r.items.find((i) => i.type === 'assistant').parts.find((p) => p.toolId === 'tu1');
  assert.equal(tool.bgStatus, 'lost');
});

check('Codex background tasks retain stats and use the same card and timeline', () => {
  const { s, ev } = session('codex');
  ev('bg.start', { taskId: '100', toolId: 'cmd', taskType: 'local_bash', description: 'ping', backgrounded: true });
  ev('tool.start', { toolId: 'cmd', name: 'Shell' });
  const stats = { cpuPercent: 0, rssKb: 4096, osPid: 123 };
  ev('bg.update', { taskId: '100', stats });
  ev('bg.list', { tasks: [{ taskId: '100' }] });
  assert.deepEqual(s.bgTasks[0].stats, stats);
  assert.equal(s.bgTasks[0].outputFile, undefined);
  assert.equal(s.tools.get('cmd').bgTaskId, '100');
  ev('bg.end', { taskId: '100', toolId: 'cmd', status: 'stopped' });
  ev('bg.list', { tasks: [] });
  assert.equal(s.bgTasks[0].status, 'stopped');
  assert.equal(s.tools.get('cmd').bgStatus, 'stopped');
  assert.deepEqual(snapshotOf(s).bgTasks[0].stats, stats);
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

check('user message keeps its attachments (and survives a snapshot)', () => {
  const { s } = session('claude');
  const att = { path: '/tmp/x/shot.png', name: 'shot.png', mime: 'image/png', size: 10, isImage: true, thumb: 'data:image/png;base64,AA' };
  addUserMessage(s, '', [att]);
  addUserMessage(s, 'só texto');
  const [withFiles, plain] = s.items;
  assert.deepEqual(withFiles.attachments, [att]);
  assert.equal(withFiles.text, '');
  assert.ok(!('attachments' in plain), 'no empty attachments field on plain messages');
  const restored = createSessionState(meta('claude'), JSON.parse(JSON.stringify(snapshotOf(s))));
  assert.deepEqual(restored.items[0].attachments, [att]);
});

check('queue: edit, remove, reorder', () => {
  const { s } = session('codex');
  const a = enqueue(s, 'a'); const b = enqueue(s, 'b'); const c = enqueue(s, 'c');
  moveQueued(s, c.id, -1);
  assert.deepEqual(s.queue.map((m) => m.text), ['a', 'c', 'b']);
  moveQueued(s, a.id, -5); // clamped
  moveQueuedTo(s, a.id, 2);
  assert.deepEqual(s.queue.map((m) => m.text), ['c', 'b', 'a']);
  editQueued(s, b.id, 'B!');
  assert.equal(s.queue[1].text, 'B!');
  editQueued(s, c.id, '   '); // empty text and no files: removed
  assert.deepEqual(s.queue.map((m) => m.text), ['B!', 'a']);
  removeQueued(s, a.id);
  requeueFront(s, c);
  assert.deepEqual(s.queue.map((m) => m.text), ['c', 'B!']);
});

check('queue: drains one message per idle moment, in order', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't1' });
  enqueue(s, 'um'); enqueue(s, 'dois');
  assert.ok(isBusy(s));
  assert.equal(nextToDrain(s), null); // the turn is still running
  ev('turn.end', { turnId: 't1', stopReason: 'completed' });
  assert.equal(nextToDrain(s)?.text, 'um');
  s.awaitingTurn = true; // sendTo marks the session busy until the next turn starts
  assert.equal(nextToDrain(s), null);
  ev('turn.start', { turnId: 't2' });
  assert.equal(s.awaitingTurn, false);
  ev('turn.end', { turnId: 't2' });
  assert.equal(nextToDrain(s)?.text, 'dois');
  assert.equal(s.queue.length, 0);
});

check('queue: a turn that ended well and then its process (Gemini) does not pause it; a process gone in mid-turn does', () => {
  const { s, ev } = session('gemini');
  enqueue(s, 'depois');
  ev('turn.start', { turnId: 't1' });
  ev('turn.end', { turnId: 't1' });
  ev('exit', { code: 0, signal: null });
  assert.equal(s.queuePaused, false);
  assert.equal(nextToDrain(s)?.text, 'depois');
  enqueue(s, 'outra');
  ev('turn.start', { turnId: 't2' });
  ev('exit', { code: 1, signal: null });
  assert.equal(s.queuePaused, true);
});

check('queue: an interrupted or failed turn pauses it; snapshot keeps it paused', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't1' });
  enqueue(s, 'depois');
  ev('turn.end', { turnId: 't1', stopReason: 'interrupted' });
  assert.equal(s.queuePaused, true);
  assert.equal(nextToDrain(s), null);
  s.queuePaused = false;
  ev('turn.start', { turnId: 't2' });
  ev('turn.end', { turnId: 't2', isError: true, error: 'x' });
  assert.equal(s.queuePaused, true);
  const restored = createSessionState(meta('codex'), JSON.parse(JSON.stringify(snapshotOf(s))));
  assert.deepEqual(restored.queue.map((m) => m.text), ['depois']);
  assert.equal(restored.queuePaused, true);
});

check('steer: the redirect message is marked in the transcript', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't1' });
  ev('block.start', { blockId: 'b1', blockType: 'text' });
  const u = addUserMessage(s, 'mude', [], 'steer');
  ev('block.start', { blockId: 'b2', blockType: 'text' });
  assert.equal(u.via, 'steer');
  // Output after the redirect goes below it, in a new assistant item of the same turn.
  assert.deepEqual(s.items.map((i) => i.type), ['assistant', 'user', 'assistant']);
  ev('turn.end', { turnId: 't1' });
  // The text cut by the redirect is closed too (no endless typing cursor).
  assert.ok(s.items[0].parts.every((p) => p.done));
  assert.ok(s.items[2].stats);
});

check('steer: confirms only the matching message and keeps the first confirmation time', () => {
  const { s, ev } = session('claude');
  const first = addUserMessage(s, 'mesmo texto', [], 'steer');
  const second = addUserMessage(s, 'mesmo texto', [], 'steer');
  assert.equal(first.delivery, 'sending');
  ev('user.delivered', { messageId: second.id, ts: 1800 });
  ev('user.delivered', { messageId: second.id, ts: 1900 });
  assert.equal(first.delivery, 'sending');
  assert.equal(second.delivery, 'delivered');
  assert.equal(second.deliveredAt, 1800);
  const restored = createSessionState(s.meta, JSON.parse(JSON.stringify(snapshotOf(s))));
  assert.equal(restored.items[0].delivery, 'unconfirmed');
  assert.equal(restored.items[1].deliveredAt, 1800);
  ev('status', { state: 'stopped' });
  assert.equal(first.delivery, 'unconfirmed');
});

check('steer: a message the agent never received goes back to the head of a paused queue', () => {
  const { s, ev } = session('codex');
  ev('turn.start', { turnId: 't1' });
  enqueue(s, 'depois');
  const u = addUserMessage(s, 'mude', [], 'steer');
  ev('turn.end', { turnId: 't1', stopReason: 'interrupted' });
  ev('user.dropped', { messageId: u.id, text: 'mude' });
  assert.ok(!s.items.some((i) => i.type === 'user'));
  assert.deepEqual(s.queue.map((m) => m.text), ['mude', 'depois']);
  assert.equal(s.queuePaused, true);
});

check('program.link: one live REPL group split into the exact executions', () => {
  const { s, ev } = session('claude');
  ev('turn.start', { turnId: 't1' });
  ev('tool.start', { toolId: 'repl-msg:m1', name: 'REPL', category: 'program', programPending: true, input: { code: null } });
  ev('tool.start', { toolId: 'toolu_cc_1', name: 'Read', category: 'read', parentToolId: 'repl-msg:m1' });
  ev('tool.start', { toolId: 'toolu_cc_2', name: 'Bash', category: 'bash', parentToolId: 'repl-msg:m1' });
  ev('tool.end', { toolId: 'repl-msg:m1', output: '', programPending: true });
  ev('turn.end', { turnId: 't1' });
  ev('program.link', { provisionalId: 'repl-msg:m1', programs: [
    { toolId: 'repl:A', code: 'read()', startedAt: 1, endedAt: 5, durationMs: 4, toolIds: ['toolu_cc_1'] },
    { toolId: 'repl:B', code: 'bash()', startedAt: 6, endedAt: 9, durationMs: 3, toolIds: ['toolu_cc_2'] },
  ] });
  const parts = s.items[0].parts;
  assert.deepEqual(parts.map((p) => p.toolId), ['repl:A', 'repl:B']);
  assert.deepEqual(parts.map((p) => p.children.map((c) => c.toolId)), [['toolu_cc_1'], ['toolu_cc_2']]);
  assert.equal(parts[0].input.code, 'read()');
  assert.equal(parts[0].programPending, false);
  assert.ok(!s.tools.has('repl-msg:m1'));
});

check('program.link: a single execution updates the live part in place', () => {
  const { s, ev } = session('claude');
  ev('turn.start', { turnId: 't1' });
  ev('tool.start', { toolId: 'repl-msg:m1', name: 'REPL', category: 'program', programPending: true });
  ev('tool.start', { toolId: 'toolu_cc_1', name: 'Read', category: 'read', parentToolId: 'repl-msg:m1' });
  ev('program.link', { provisionalId: 'repl-msg:m1', programs: [{ toolId: 'repl:A', code: 'x', durationMs: 7, output: 'ok', toolIds: ['toolu_cc_1'] }] });
  const p = s.items[0].parts[0];
  assert.equal(p.toolId, 'repl-msg:m1');
  assert.equal(p.durationMs, 7);
  assert.equal(p.children.length, 1);
  assert.equal(s.tools.get('repl:A'), p);
});

check('program.link: a script with no tool calls goes to its anchor, not to the end of the turn', () => {
  const { s, ev } = session('claude');
  ev('turn.start', { turnId: 't1' });
  ev('block.start', { blockId: 'm1:0', blockType: 'thinking' });
  ev('tool.start', { toolId: 'toolu_P1', name: 'Poll', category: 'other' });
  ev('block.start', { blockId: 'm2:0', blockType: 'text' });
  ev('turn.end', { turnId: 't1' });
  ev('program.link', { provisionalId: null, programs: [
    { toolId: 'repl:A', code: 'a', anchor: { before: 'toolu_P1' }, toolIds: [] },
    { toolId: 'repl:B', code: 'b', anchor: { after: 'm1:0' }, toolIds: [] },
    { toolId: 'repl:C', code: 'c', anchor: { after: 'm1:0' }, toolIds: [] },
    { toolId: 'repl:D', code: 'd', anchor: { after: 'gone' }, toolIds: [] },
  ] });
  const ids = s.items[0].parts.map((p) => p.toolId || p.blockId);
  assert.deepEqual(ids, ['m1:0', 'repl:B', 'repl:C', 'repl:A', 'toolu_P1', 'm2:0', 'repl:D']);
});

check('toolmode event is kept on the session', () => {
  const { s, ev } = session('codex');
  ev('toolmode', { requested: 'auto', effective: 'code_only', supported: [{ id: 'auto' }, { id: 'code_only' }], notes: [] });
  assert.equal(s.toolMode.effective, 'code_only');
});

check('opening a session is not news: CLI start-up events leave lastEventAt alone', () => {
  const { s, ev } = session('claude');
  ev('info', { version: '2.1.337', nativeId: 'n1' });
  ev('notice', { level: 'warn', text: 'Claude Code: aviso de inicialização' });
  ev('status', { state: 'ready' });
  ev('mcp', { servers: [] });
  ev('usage', { scope: 'session', ...tokens(100, 10) });
  assert.equal(s.lastEventAt, undefined);
});

check('legacy CLI version notices stay out of chat while actionable warnings remain', () => {
  const { s, ev } = session('codex');
  const versionNotice = 'Codex CLI 2.0.0 instalado, mas o app foi validado com 1.0.0 (2026-01-01). O protocolo e os comportamentos observados podem ter mudado.';
  const actionable = 'Falha ao retomar a sessão.';
  ev('notice', { level: 'warn', text: versionNotice });
  ev('notice', { level: 'warn', text: actionable });
  assert.deepEqual(s.items.map((item) => item.text), [actionable]);
  const snapshot = snapshotOf(s);
  snapshot.items = [
    { type: 'notice', id: 'legacy', level: 'warn', text: versionNotice, ts: 0, v: 0 },
    ...snapshot.items,
  ];
  const restored = createSessionState(s.meta, snapshot);
  assert.deepEqual(restored.items.map((item) => item.text), [actionable]);
});

check('news: a turn, an approval, a question or an error moves the session up; streaming does not', () => {
  const { s, ev } = session('claude');
  ev('turn.start', { turnId: 't1' });
  const started = s.lastEventAt;
  assert.ok(started > 0);
  ev('block.start', { blockId: 'b1', blockType: 'text' });
  ev('tool.start', { toolId: 'x1', name: 'Read' });
  ev('tool.end', { toolId: 'x1' });
  assert.equal(s.lastEventAt, started, 'a reply streaming in is not news');
  ev('permission', { requestId: 'p1', toolName: 'Bash' });
  assert.ok(s.lastEventAt > started);
  const asked = s.lastEventAt;
  ev('ui.request', { requestId: 'u1', tool: 'render_ui', wait: false });
  assert.equal(s.lastEventAt, asked, 'a legacy display-only interface is not a question');
  ev('ui.request', { requestId: 'u2', tool: 'ask_user', questions: [{ id: 'q', question: 'Which option?' }] });
  assert.ok(s.lastEventAt > asked);
  assert.equal(s.items.find((item) => item.type === 'ui')?.requestId, 'u2');
  const workspaceAsked = s.lastEventAt;
  ev('status', { state: 'error', detail: 'x' });
  assert.ok(s.lastEventAt > workspaceAsked);
});

check('agent messages keep who sent them; other external messages do not', () => {
  const { s, ev } = session('claude');
  ev('user.external', { text: '[agent 3f9a1c2e · codex · completed] Revisão\n42', origin: 'agent', from: { sessionId: 'w1', title: 'Revisão', provider: 'codex', extra: 'x' } });
  ev('user.external', { text: 'oi do celular', origin: 'remote', from: { sessionId: 'nope', title: 'x' } });
  const [agent, remote] = s.items;
  assert.equal(agent.type, 'user');
  assert.equal(agent.origin, 'agent');
  assert.deepEqual(agent.from, { sessionId: 'w1', title: 'Revisão', provider: 'codex' });
  assert.equal(remote.from, undefined);
  assert.ok(s.lastEventAt > 0, 'a message from an agent is news');
  const restored = createSessionState(s.meta, snapshotOf(s));
  assert.deepEqual(restored.items[0].from, agent.from, 'kept in the snapshot');
});

check('delegation.update: the worker keeps its link; the coordinator only takes note', () => {
  const worker = session('codex');
  const d = { parentId: 'p1', taskId: 's1', status: 'running', workspace: 'shared', createdAt: 1, updatedAt: 2, runs: 1 };
  worker.ev('delegation.update', { workerId: 's1', delegation: d });
  assert.deepEqual(worker.s.meta.delegation, d);
  worker.ev('delegation.update', { workerId: 's1', delegation: { ...d, status: 'completed', result: { text: 'ok', isError: false, at: 3 }, deliveredAt: null } });
  assert.equal(worker.s.meta.delegation.status, 'completed');
  assert.equal(worker.s.meta.delegation.deliveredAt, null);
  const coord = session('claude');
  coord.ev('delegation.update', { workerId: 'other', delegation: d });
  assert.equal(coord.s.meta.delegation, undefined);
  assert.equal(coord.s.items.length, 0);
});

check('the CLI restarting for a message keeps the session busy; one that ended does not', () => {
  const { s, ev } = session('claude');
  addUserMessage(s, 'oi');
  s.awaitingTurn = true;
  ev('exit', { code: 0, signal: null, restarting: true });
  assert.equal(isBusy(s), true); // Enter goes to the queue
  ev('turn.start', { turnId: 't1' });
  ev('turn.end', { turnId: 't1' });
  assert.equal(isBusy(s), false);
  s.awaitingTurn = true;
  ev('exit', { code: 1, signal: null });
  assert.equal(isBusy(s), false);
});

check('agent messages: reports, the coordinator and the first task are told apart for the chat', () => {
  const two = parseAgentMessage('[agent 3f9a1c2e · codex · completed] Revisão do README\nSem problemas.\n\nSegundo parágrafo.\n\n[agent 0a1b2c3d · claude · failed] Testes\nturn/start falhou');
  assert.equal(two.length, 2);
  assert.deepEqual({ ...two[0] }, { kind: 'report', taskId: '3f9a1c2e', provider: 'codex', state: 'completed', title: 'Revisão do README', label: 'Concluído', tone: 'ok', body: 'Sem problemas.\n\nSegundo parágrafo.' });
  assert.equal(two[1].tone, 'err');
  assert.equal(two[1].body, 'turn/start falhou');
  const limit = parseAgentMessage('[agent 3f9a1c2e · codex · usage limit reached, resets 2026-12-08 18:00] T\n')[0];
  assert.equal(limit.label, 'Limite de uso atingido, resets 2026-12-08 18:00');
  assert.equal(limit.tone, 'warn');
  const cut = parseAgentMessage('[agent 3f9a1c2e · codex · completed] T\nabc\n(truncated: call status with task="3f9a1c2e" and full=true for the whole text)')[0];
  assert.match(cut.body, /^abc\n\n\*\(relatório cortado/);
  assert.deepEqual(parseAgentMessage('[from coordinator] E o teste?').map((x) => [x.kind, x.body]), [['coordinator', 'E o teste?']]);
  const task = parseAgentMessage('You are a worker agent started by another agent (the coordinator), which cannot see this conversation.\nYour final message…\n\nTask:\nConte os arquivos');
  assert.deepEqual([task[0].kind, task[0].label, task[0].body], ['task', 'Tarefa', 'Conte os arquivos']);
  // A header in the middle of a text is part of that text, not a new section.
  assert.equal(parseAgentMessage('oi\n[agent 3f9a1c2e · codex · completed] T').length, 1);
  assert.equal(parseAgentMessage('oi')[0].kind, 'raw');
});

console.log(`\n${passed} verificações do redutor de sessão ${process.exitCode ? 'com FALHAS' : 'ok'}`);
