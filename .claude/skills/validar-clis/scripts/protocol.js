'use strict';
// What the app assumes about `codex app-server`, asked directly: the current schema against the
// methods the app uses, feature flags, raw events on resume, turn/steer refusal, read-only sandbox.
// Run: node .claude/skills/validar-clis/scripts/protocol.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');
const { run, workDir, ROOT, R, CODEX_MODEL } = require('./lib');
const { detectAll } = require(R + 'cli-detect');
const { cleanEnv, resolveSpawn } = require(R + 'providers/base');
const TMC = require(R + 'tool-modes/codex');

run(async () => {
  const W = workDir();
  const det = await detectAll({});
  const spec = resolveSpawn(det.codex.path);
  const codex = (args, opts = {}) => cp.spawn(spec.command, [...spec.prefixArgs, ...args], { env: cleanEnv(), ...opts });
  const cwd = path.join(W, `cwd-protocol-${Date.now()}`);
  fs.mkdirSync(cwd, { recursive: true });
  let failures = 0;
  const check = async (label, fn) => {
    try { const d = await fn(); console.log(`OK    ${label}${d === undefined ? '' : ` :: ${JSON.stringify(d)}`}`); }
    catch (e) { failures++; console.log(`FALHA ${label} :: ${e.message}`); }
  };

  await check('todo método que o app usa existe no esquema atual', async () => {
    const out = path.join(W, `schema-${Date.now()}`);
    const p = codex(['app-server', 'generate-ts', '--experimental', '--out', out], { stdio: 'inherit' });
    await new Promise((res) => p.on('exit', res));
    const read = (d) => fs.readdirSync(d, { withFileTypes: true }).map((e) => (e.isDirectory() ? read(path.join(d, e.name)) : fs.readFileSync(path.join(d, e.name), 'utf8'))).join('');
    const schema = read(out);
    const sources = ['providers/codex.js', 'history/codex-history.js', 'cli-relocate.js', 'model-catalog.js', 'tool-modes/codex.js'].map((f) => fs.readFileSync(path.join(ROOT, 'src/main', f), 'utf8')).join('');
    const used = [...new Set([...sources.matchAll(/'((?:thread|turn|item|account|model|mcpServer|mcpServerStatus|config|hook|serverRequest|rawResponseItem|remoteControl|windows|windowsSandbox)\/[A-Za-z/]+)'/g)].map((m) => m[1]))];
    const missing = used.filter((m) => !schema.includes(`"${m}"`));
    assert.deepStrictEqual(missing, []);
    return { methods: used.length };
  });

  async function server(args = []) {
    const p = codex(['app-server', ...args], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    let buffer = '';
    let seq = 0;
    const pending = new Map();
    const notes = [];
    const waiters = [];
    const send = (m) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
    p.stdout.on('data', (d) => {
      buffer += d;
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id != null && !m.method) {
          const w = pending.get(m.id);
          if (w) { pending.delete(m.id); if (m.error) w[1](new Error(m.error.message)); else w[0](m.result); }
        } else if (m.method) {
          notes.push(m);
          if (m.id != null) send({ id: m.id, result: { decision: 'decline' } });
          if (m.method === 'turn/completed') waiters.splice(0).forEach((done) => done());
        }
      }
    });
    const rpc = (method, params) => new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, [res, rej]);
      send({ id, method, params });
      setTimeout(() => rej(new Error(`timeout em ${method}`)), 90000).unref();
    });
    await rpc('initialize', { clientInfo: { name: 'meu_workspace', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    const turn = async (threadId, text, extra = {}) => {
      const done = new Promise((res) => waiters.push(res));
      await rpc('turn/start', { threadId, input: [{ type: 'text', text }], model: CODEX_MODEL, effort: 'low', ...extra });
      await done;
    };
    const raw = () => notes.filter((n) => n.method === 'rawResponseItem/completed').map((n) => n.params.item);
    const start = (extra = {}) => rpc('thread/start', { cwd, model: CODEX_MODEL, approvalPolicy: 'never', sandbox: 'read-only', ...extra });
    return { rpc, turn, raw, start, close: () => p.kill() };
  }

  let base;
  await check('features.code_mode / code_mode_only não mudam as ferramentas expostas', async () => {
    const seen = [];
    for (const flags of [[], [false, false], [true, false], [true, true]]) {
      const s = await server(flags.length ? ['-c', `features.code_mode=${flags[0]}`, '-c', `features.code_mode_only=${flags[1]}`] : []);
      const t = await s.start({ experimentalRawEvents: true });
      await s.turn(t.thread.id, 'Reply with the single word ok.');
      const item = s.raw().filter((i) => i.type === 'additional_tools').pop();
      assert.ok(item, 'sem additional_tools');
      seen.push(JSON.stringify(TMC.flattenTools(item.tools)));
      base = base || t.thread.id;
      s.close();
    }
    assert.strictEqual(new Set(seen).size, 1, seen.join(' | '));
    return { exposed: JSON.parse(seen[0]) };
  });
  const s = await server();
  await check('thread/resume não emite itens brutos, mesmo pedindo (comparar com covers)', async () => {
    await s.rpc('thread/resume', { threadId: base, cwd, experimentalRawEvents: true, excludeTurns: true });
    await s.turn(base, 'Run the command "echo hi" and reply done.');
    assert.strictEqual(s.raw().length, 0, `${s.raw().length} itens brutos: o agrupamento pode funcionar na retomada`);
  });
  await check('turn/steer sem turno ativo é recusado', async () => {
    await assert.rejects(s.rpc('turn/steer', { threadId: base, input: [{ type: 'text', text: 'x' }], expectedTurnId: 'nao-existe' }));
  });
  await check('sandbox read-only (modo plano) não cria arquivo', async () => {
    const t = await s.start();
    await s.turn(t.thread.id, 'Create the file plan.txt containing ok. If you cannot, reply CANNOT.', { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' });
    assert.ok(!fs.existsSync(path.join(cwd, 'plan.txt')));
  });
  s.close();
  console.log(`FIM: ${failures} falha(s)`);
  process.exit(failures ? 1 : 0);
});
