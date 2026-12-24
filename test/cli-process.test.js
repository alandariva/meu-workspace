'use strict';
// The life of a CLI process behind a session: one that cannot start, one that answers and leaves, a
// turn cut by stopping it, a restart whose old process is slow to end. The CLIs are small Node
// scripts; none of the real ones runs. Run: node test/cli-process.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudeProvider } = require('../src/main/providers/claude');
const { GeminiProvider } = require('../src/main/providers/gemini');
const { CodexProvider } = require('../src/main/providers/codex');
const { SessionManager } = require('../src/main/session-manager');
const { relocateCodex } = require('../src/main/cli-relocate');
const { findInPath } = require('../src/main/cli-detect');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-cli-'));
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still held */ } });
const missing = path.join(tmp, 'nao-existe.exe');

/** A command that runs a Node script (an npm-style shim on Windows, an executable elsewhere). */
function fakeCli(name, body) {
  const js = path.join(tmp, `${name}.js`);
  fs.writeFileSync(js, `#!/usr/bin/env node\n${body}`);
  if (process.platform !== 'win32') { fs.chmodSync(js, 0o755); return js; }
  const cmd = path.join(tmp, `${name}.cmd`);
  fs.writeFileSync(cmd, `@node "%dp0%\\${name}.js" %*`); // read by resolveSpawn, never run by cmd.exe
  return cmd;
}
const metaOf = (provider) => ({ id: 's1', provider, cwd: tmp, model: 'default', effort: 'default', permissionMode: 'ask', nativeId: null });
function make(Cls, provider, commandPath) {
  const p = new Cls(metaOf(provider), { commandPath });
  const ev = [];
  p.on('event', (e) => ev.push(e));
  return { p, ev, of: (kind) => ev.filter((e) => e.kind === kind) };
}
async function until(what, ms = 8000) {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`não aconteceu a tempo: ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const GEMINI = fakeCli('gemini', String.raw`
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const prompt = process.argv[process.argv.indexOf('-p') + 1];
say({ type: 'init', session_id: 'g', model: 'x' });
if (prompt === 'espera') setTimeout(() => {}, 60000);
else {
  say({ type: 'message', role: 'assistant', content: 'resposta a ' + prompt });
  say({ type: 'result', status: 'success', stats: { input_tokens: 1, output_tokens: 1 } });
  setTimeout(() => {}, 200); // still saving the session
}`);

const CLAUDE = fakeCli('claude', String.raw`
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.type === 'control_request') say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
  }
});
setInterval(() => {}, 1000); // keeps running after its input closes`);

test('Gemini: a command that does not exist ends the turn and the next message can go', async () => {
  const { p, of } = make(GeminiProvider, 'gemini', missing);
  await p.send('oi');
  await until(() => of('turn.end').length === 1);
  assert.equal(p.busy, false);
  assert.equal(of('turn.end')[0].isError, true);
  await p.send('de novo');
  await until(() => of('turn.end').length === 2);
});

test('Gemini: the turn ends when the process is gone, and an interruption is not an error', async () => {
  const { p, of } = make(GeminiProvider, 'gemini', GEMINI);
  let alive = null;
  p.on('event', (e) => { if (e.kind === 'turn.end') alive = p.alive(); });
  await p.send('um');
  await until(() => of('turn.end').length === 1);
  assert.equal(alive, false);
  assert.equal(p.busy, false);
  await p.send('espera');
  await until(() => of('info').length === 2);
  await p.interrupt();
  await until(() => of('turn.end').length === 2);
  assert.equal(of('turn.end')[1].stopReason, 'interrupted');
  assert.equal(of('turn.end')[1].isError, false);
});

test('Gemini: a message held during a turn goes out when it ends', async () => {
  const seen = [];
  const m = new SessionManager({ userData: path.join(tmp, 'held'), emit: (b) => seen.push(...b), getCommandPath: () => GEMINI });
  const { id } = m.create({ provider: 'gemini', cwd: tmp });
  try {
    await m.send(id, 'primeira');
    assert.equal((await m.deliver(id, 'segunda')).mode, 'held');
    await until(() => { m.flush(); return seen.filter((e) => e.kind === 'turn.end').length === 2; });
    assert.ok(seen.some((e) => e.kind === 'block.delta' && e.text === 'resposta a segunda'));
    // The turn ends before its process is said to be gone (an exit in mid-turn is a turn cut short),
    // and the next one starts only after that.
    await until(() => { m.flush(); return seen.filter((e) => e.kind === 'exit').length === 2; });
    const turn = ['turn.start', 'turn.end', 'exit'];
    assert.deepEqual(seen.map((e) => e.kind).filter((k) => turn.includes(k)), [...turn, ...turn]);
  } finally { await m.disposeAll(); }
});

for (const [name, Cls] of [['claude', ClaudeProvider], ['codex', CodexProvider]]) {
  test(`${name}: a command that does not exist fails at once, with no turn left open`, async () => {
    const { p, of } = make(Cls, name, missing);
    const t0 = Date.now();
    await assert.rejects(p.send('oi'));
    assert.ok(Date.now() - t0 < 10000);
    assert.equal(p.busy, false);
    assert.equal(of('turn.start').length, of('turn.end').length);
    await p.dispose();
  });
}

test('Claude: stopping closes the turn right away and the old process cannot touch the new one', async () => {
  const seen = [];
  const m = new SessionManager({ userData: path.join(tmp, 'stop'), emit: (b) => seen.push(...b), getCommandPath: () => CLAUDE });
  const { id } = m.create({ provider: 'claude', cwd: tmp });
  const of = (kind) => { m.flush(); return seen.filter((e) => e.kind === kind); };
  try {
    await m.send(id, 'primeira');
    const old = m.providers.get(id);
    await m.stop(id);
    assert.equal(of('turn.end').length, 1);
    assert.equal(of('turn.end')[0].stopReason, 'interrupted');
    await m.send(id, 'segunda');
    await until(() => old.proc.exitCode !== null || old.proc.signalCode);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(of('turn.start').length, 2);
    assert.equal(of('turn.end').length, 1);
    assert.equal(of('exit').length, 1);
    assert.equal(m.providers.get(id).busy, true);
  } finally { await m.disposeAll(); }
});

test('Claude: after a restart, the exit of the slow old process does not fail the new one', async () => {
  const { p, of } = make(ClaudeProvider, 'claude', CLAUDE);
  await p.start();
  const old = p.proc;
  old.kill = () => false; // ends only when the test says
  await p.restart();
  assert.notEqual(p.proc, old);
  await p.send('oi');
  const exits = of('exit').length;
  process.kill(old.pid);
  await until(() => old.exitCode !== null || old.signalCode);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(of('exit').length, exits);
  assert.equal(of('turn.end').length, 0);
  assert.equal(p.busy, true);
  await p.dispose();
  await until(() => !p.alive());
});

test('Claude: a restart says so when the old process ends', async () => {
  const quick = fakeCli('claude-quick', fs.readFileSync(path.join(tmp, 'claude.js'), 'utf8').replace(/^#!.*\n/, '').replace(/setInterval.*/, ''));
  const { p, of } = make(ClaudeProvider, 'claude', quick);
  await p.start();
  p.needsRestart = true;
  await p.send('oi');
  assert.deepEqual(of('exit').map((e) => e.restarting), [true]);
  await p.dispose();
  await until(() => of('exit').length === 2);
  assert.equal(of('exit')[1].restarting, undefined);
});

test('Claude: a late MCP answer does not mark a finished turn as running', async () => {
  const { p, of } = make(ClaudeProvider, 'claude', missing);
  let answer;
  p.pollMcp = () => new Promise((r) => { answer = r; });
  p.busy = true;
  p.turnId = 't1';
  p.startPrepWatch();
  await until(() => answer);
  p.onMessage({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }, '');
  answer([]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(of('status').at(-1).state, 'ready');
});

test('Claude: writing about limits is not reaching one', () => {
  const turn = (messages, result) => {
    const { p, of } = make(ClaudeProvider, 'claude', missing);
    p.busy = true;
    for (const m of messages) p.onMessage(m, '');
    p.onMessage({ type: 'result', subtype: 'success', is_error: false, ...result }, '');
    return of('turn.end')[0].limitReached;
  };
  const say = (text, extra = {}, model = 'claude-x') => ({ type: 'assistant', ...extra, message: { id: `m${Math.random()}`, model, content: [{ type: 'text', text }] } });
  const limit = "You've hit your limit · resets 3pm (America/Sao_Paulo)";
  assert.equal(turn([say(`O texto "${limit}" aparece no código.`)], { result: limit }), null);
  assert.equal(turn([say(limit, { error: 'rate_limit' }, '<synthetic>'), say('segui em frente')], {}), null);
  assert.ok(turn([say(limit, { error: 'rate_limit' }, '<synthetic>')], { is_error: true, result: limit }).resetsAt);
  assert.ok(turn([say(limit, {}, '<synthetic>')], {}), 'older CLIs: no error field');
  assert.equal(turn([], { is_error: true, result: 'Claude AI usage limit reached|1749924000' }).resetsAt, 1749924000000);
  assert.equal(turn([], { is_error: true, result: 'outro erro' }), null);
});

test('deleting a "Sem projeto" session removes its folder once the CLI has left it', async () => {
  const userData = path.join(tmp, 'noproject');
  const m = new SessionManager({ userData, emit: () => {}, getCommandPath: () => CLAUDE });
  try {
    const a = m.create({ provider: 'claude' });
    await m.ensureProvider(a.id);
    await m.remove(a.id);
    await until(() => !fs.existsSync(a.cwd));
    // Left behind by an earlier run: the folder without a session goes, the others stay.
    const b = m.create({ provider: 'claude' });
    const orphan = path.join(userData, 'no-project', 'orfa');
    fs.mkdirSync(orphan);
    const again = new SessionManager({ userData, emit: () => {}, getCommandPath: () => CLAUDE });
    assert.ok(!fs.existsSync(orphan));
    assert.ok(fs.existsSync(b.cwd));
    await again.disposeAll();
  } finally { await m.disposeAll(); }
});

test('moving Codex threads: a server that leaves early is reported, not waited for', async () => {
  const cli = fakeCli('codex-quits', String.raw`
process.stdin.on('data', (c) => {
  for (const line of String(c).split('\n').filter(Boolean)) {
    const m = JSON.parse(line);
    if (m.method === 'initialize') process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\n');
    if (m.method === 'thread/resume') process.exit(1);
  }
});`);
  const threads = ['a', 'b', 'c'].map((nativeId) => ({ nativeId, cwd: tmp }));
  const t0 = Date.now();
  const r = await relocateCodex(threads, cli, { timeoutMs: 20000 });
  assert.ok(Date.now() - t0 < 10000);
  assert.deepEqual([...r.values()].map((x) => x.status), ['skipped', 'skipped', 'skipped']);
});

test('CLIs are found in folders with accents, an .exe before a .cmd', { skip: process.platform !== 'win32' }, () => {
  const a = path.join(tmp, 'João');
  const b = path.join(tmp, 'b');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(a, 'ferramenta.cmd'), '');
  const search = `${path.join(tmp, 'nada')};"${a}";${b}`;
  assert.equal(findInPath('ferramenta', search), path.join(a, 'ferramenta.cmd'));
  fs.writeFileSync(path.join(b, 'ferramenta.exe'), '');
  assert.equal(findInPath('ferramenta', search), path.join(b, 'ferramenta.exe'));
  assert.equal(findInPath('outra', search), null);
});
