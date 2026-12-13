'use strict';
// Delegation between agents with the real CLIs (Claude Code and Codex, installed and logged in):
// the app's SessionManager, UiBridge and Orchestrator, nothing faked. Not part of `npm run check`:
// it spends a little of the user's quota (Claude Haiku, Codex with low effort, minimal prompts)
// and needs the network. Sessions run in a temporary folder, never in the repository.
//
// Run: node test/orchestration-e2e.test.js [A|B|C ...]   (default: all three)
//   A  Claude coordinates, Codex works; the coordinator is idle: the report starts a new turn.
//   B  Codex coordinates, Claude works; the coordinator is busy (waiting on ask_user): the report
//      joins its running turn (steer).
//   C  Same as B with Claude coordinating and Codex working.
// The busy coordinators wait on workspace_ui ask_user, answered here once the report has reached
// them, so no test-only tool is needed.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionManager } = require('../src/main/session-manager');
const { UiBridge } = require('../src/main/ui-bridge');
const { Orchestrator } = require('../src/main/orchestrator');
const { detectAll } = require('../src/main/cli-detect');

const SCENARIO_TIMEOUT_MS = 4 * 60 * 1000;
// The Codex model for coordinator and worker; unset: the account's default.
const CODEX_MODEL = process.env.MW_CODEX_MODEL || null;
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);

async function scenario(name, det) {
  const busy = name !== 'A';
  const coordAgent = name === 'B' ? 'codex' : 'claude';
  const workerAgent = coordAgent === 'claude' ? 'codex' : 'claude';
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mw-orch-e2e-${name}-`)));
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(cwd);
  const settings = { orchestration: { enabled: true, maxWorkers: 2 }, claudeMcpStartupWaitMs: 5000 };
  const bridge = new UiBridge();
  await bridge.start();

  const track = new Map();
  const of = (id) => {
    if (!track.has(id)) track.set(id, { blocks: new Map(), turns: 0, busy: false, lastText: '', finals: [], agentMsgs: [], ends: [] });
    return track.get(id);
  };
  let sm = null;
  let coordId = null;
  let pendingAsk = null;
  let answered = false;
  let done = null;
  const finished = new Promise((r) => { done = r; });
  const tag = (id) => (id === coordId ? `${coordAgent}/coord` : `${sm?.metas.get(id)?.provider || '?'}/worker`);

  const answerAsk = (why) => {
    if (!pendingAsk || answered) return;
    answered = true;
    log('host', `answering ask_user (${why})`);
    sm.uiResolve(pendingAsk, { status: 'submitted', answers: { go: ['yes'] } });
  };

  const onEvent = (ev) => {
    const t = of(ev.sessionId);
    switch (ev.kind) {
      case 'turn.start': t.turns++; t.busy = true; log(tag(ev.sessionId), 'turn.start'); break;
      case 'block.start': if (ev.blockType === 'text' && !ev.parentToolId) t.blocks.set(ev.blockId, ''); break;
      case 'block.delta': if (t.blocks.has(ev.blockId)) t.blocks.set(ev.blockId, t.blocks.get(ev.blockId) + (ev.text || '')); break;
      case 'block.end': {
        if (!t.blocks.has(ev.blockId)) break;
        const text = String(ev.text || t.blocks.get(ev.blockId) || '').trim();
        t.blocks.delete(ev.blockId);
        if (!text) break;
        t.lastText = text;
        if (/FINAL/.test(text)) t.finals.push({ text, turn: t.turns });
        break;
      }
      case 'tool.start': if (ev.name) log(tag(ev.sessionId), 'tool', ev.name, JSON.stringify(ev.input || {}).slice(0, 160)); break;
      case 'user.external':
        if (ev.origin === 'agent') {
          t.agentMsgs.push({ text: ev.text, busy: t.busy, turn: t.turns });
          log(tag(ev.sessionId), `agent message (${t.busy ? 'busy' : 'idle'}):`, JSON.stringify(String(ev.text).slice(0, 160)));
          if (ev.sessionId === coordId) setTimeout(() => answerAsk('the report has arrived'), 1500);
        }
        break;
      case 'permission':
        log(tag(ev.sessionId), 'permission asked:', ev.toolName, '-> denied (test)');
        sm.permission(ev.sessionId, ev.requestId, { decision: 'deny' }).catch(() => {});
        break;
      case 'notice': if (ev.level !== 'info') log(tag(ev.sessionId), 'notice', ev.level, String(ev.text).slice(0, 200)); break;
      case 'turn.end':
        t.busy = false;
        t.ends.push({ isError: !!ev.isError, error: ev.error });
        log(tag(ev.sessionId), `turn.end #${t.turns}`, ev.isError ? `ERROR ${ev.error}` : '', '->', JSON.stringify(t.lastText.slice(0, 160)));
        if (ev.sessionId === coordId && t.finals.length) setTimeout(() => done(true), 500);
        break;
      default:
    }
  };

  sm = new SessionManager({
    userData: path.join(root, 'userData'),
    emit: (batch) => { for (const ev of batch) onEvent(ev); },
    getCommandPath: (id) => det[id]?.path || null,
    uiBridge: bridge,
    getSettings: () => settings,
    agentsServerSpec: (id) => orch.agentsServerSpec(id),
  });
  bridge.on('request', (req) => {
    sm.uiRequest(req);
    if (req.sessionId !== coordId || !busy) { log('host', 'unexpected ask_user: dismissed'); bridge.resolve(req.requestId, { status: 'dismissed' }); return; }
    pendingAsk = req.requestId;
    log('host', 'coordinator waits on ask_user');
    if (of(coordId).agentMsgs.length) setTimeout(() => answerAsk('the report had already arrived'), 1500);
    else setTimeout(() => answerAsk('no report after 150 s'), 150 * 1000);
  });
  bridge.on('cancel', (c) => sm.uiCancel(c));
  const orch = new Orchestrator({
    sessions: sm, uiBridge: bridge, getSettings: () => settings,
    availableAgents: () => Object.keys(det).filter((k) => det[k]?.installed),
  });
  // The cheapest settings for whatever the coordinator asks (test only).
  const onTool = orch.onTool.bind(orch);
  orch.onTool = (body) => {
    log('bridge', body.tool, 'from', tag(body.sessionId), JSON.stringify(body.args || {}).slice(0, 200));
    if (body.tool === 'delegate' && body.args) {
      if (body.args.agent === 'claude') body.args.model = 'haiku';
      if (body.args.agent === 'codex') { delete body.args.model; if (CODEX_MODEL) body.args.model = CODEX_MODEL; body.args.effort = 'low'; }
    }
    return onTool(body);
  };

  const nonce = `ZX${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const task = `What is ${busy ? '19+23' : '17+25'}? Answer with just the number, then the token ${nonce}. Do not use any tool.`;
  const prompt = busy
    ? `Do exactly this. 1) Call the agents MCP tool delegate with agent="${workerAgent}" and prompt="${task}". 2) Right after, call the workspace_ui MCP tool ask_user with questions=[{"id":"go","question":"Continue?","options":[{"label":"yes"}]}]. 3) After it returns, if a message starting with "[agent" has reached you, reply exactly "FINAL: " followed by the full text of that message; otherwise reply "FINAL: nothing received".`
    : `Use the agents MCP tool delegate with agent="${workerAgent}" and prompt="${task}". Then end your turn with the single word WAITING. Later a message starting with "[agent" will arrive: reply to it with exactly "FINAL: " followed by the full text of that message.`;
  const coord = sm.create(coordAgent === 'claude'
    ? { provider: 'claude', cwd, title: `Coordenador ${name}`, model: 'haiku' }
    : { provider: 'codex', cwd, title: `Coordenador ${name}`, effort: 'low', ...(CODEX_MODEL ? { model: CODEX_MODEL } : {}) });
  coordId = coord.id;
  log('host', `scenario ${name} | coordinator: ${coordAgent} | worker: ${workerAgent} | nonce: ${nonce}`);
  let result;
  try {
    await sm.send(coordId, prompt);
    const ok = await Promise.race([finished, new Promise((r) => setTimeout(() => r(false), SCENARIO_TIMEOUT_MS))]);
    const c = of(coordId);
    const workers = [...sm.metas.values()].filter((m) => m.delegation);
    const w = workers[0];
    const final = c.finals[c.finals.length - 1];
    result = { ok, final, c, w, workers };
    assert.ok(ok, 'the coordinator did not finish in time');
    assert.strictEqual(workers.length, 1, `workers: ${workers.length}`);
    assert.strictEqual(w.provider, workerAgent);
    assert.strictEqual(w.delegation.parentId, coordId);
    assert.strictEqual(w.delegation.status, 'completed');
    assert.ok(w.delegation.deliveredAt > 0, 'the report was not marked delivered');
    if (workerAgent === 'claude') assert.strictEqual(w.model, 'haiku');
    else assert.strictEqual(w.effort, 'low');
    assert.ok(w.delegation.result.text.includes(nonce), `worker report: ${w.delegation.result.text}`);
    assert.strictEqual(c.agentMsgs.length, 1, `agent messages: ${c.agentMsgs.length}`);
    assert.match(c.agentMsgs[0].text, new RegExp(`^\\[agent ${w.delegation.taskId} · ${workerAgent} · completed\\] `));
    assert.ok(final && final.text.includes(nonce), `final text: ${final ? final.text : '(none)'}`);
    if (busy) {
      assert.strictEqual(c.agentMsgs[0].busy, true, 'the report should reach the coordinator while it works');
      assert.strictEqual(final.turn, c.agentMsgs[0].turn, 'FINAL should come in the turn the report joined');
    } else {
      assert.strictEqual(c.agentMsgs[0].busy, false, 'the report should start a new turn');
      assert.ok(c.turns >= 2);
    }
    log('host', `scenario ${name}: PASS`);
    return true;
  } catch (e) {
    log('host', `scenario ${name}: FAIL - ${e.message}`);
    if (result?.w) log('host', 'worker delegation:', JSON.stringify(result.w.delegation).slice(0, 600));
    return false;
  } finally {
    orch.dispose();
    await sm.disposeAll().catch(() => {});
    await bridge.stop().catch(() => {});
    log('host', `logs in ${path.join(root, 'userData', 'logs')}`);
  }
}

(async () => {
  const asked = process.argv.slice(2).map((s) => s.toUpperCase()).filter((s) => ['A', 'B', 'C'].includes(s));
  const list = asked.length ? asked : ['A', 'B', 'C'];
  const det = await detectAll({});
  for (const cli of ['claude', 'codex']) {
    if (!det[cli]?.installed) { console.error(`${cli} não está instalado: o teste e2e precisa do Claude Code e do Codex.`); process.exit(2); }
  }
  const results = {};
  for (const name of list) results[name] = await scenario(name, det);
  console.log(`\nresultado: ${JSON.stringify(results)}`);
  setTimeout(() => process.exit(Object.values(results).every(Boolean) ? 0 : 1), 1500);
})().catch((e) => { console.error('e2e falhou:', e); process.exit(2); });
