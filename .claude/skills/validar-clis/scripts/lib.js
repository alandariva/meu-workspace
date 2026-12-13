'use strict';
// Shared by the probes: the app's own SessionManager driving the real CLIs, in a scratch folder.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../../..');
const R = path.join(ROOT, 'src/main') + path.sep;
// The only Claude model these probes call.
const HAIKU = 'claude-haiku-5-5';
// The Codex model the probes call, with low effort (change it here only).
const CODEX_MODEL = process.env.MW_CODEX_MODEL || 'gpt-6.1-terra';
// In every command a probe asks an agent to leave running, so cleanup.js can find it.
const MARK = 'mw-probe';

// Run from inside Claude Code, the host's settings would leak into the CLIs under test.
delete process.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
delete process.env.CLAUDE_EFFORT;

const { SessionManager } = require(R + 'session-manager');
const { detectAll } = require(R + 'cli-detect');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The scratch folder: MW_VALIDATE_DIR, or a new one in the temp folder. */
function workDir() {
  const dir = process.env.MW_VALIDATE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mw-validate-'));
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

async function harness(name) {
  const W = workDir();
  console.log(`pasta de trabalho: ${W}`);
  const det = await detectAll({});
  const events = [];
  const waiters = [];
  let policy = () => 'allow';
  let failures = 0;
  const h = { W, det, events, R, ROOT, HAIKU, CODEX_MODEL, MARK, sleep };
  h.sm = new SessionManager({
    userData: path.join(W, `ud-${name}-${Date.now()}`), getCommandPath: (id) => det[id]?.path || null, getSettings: () => ({}),
    emit: (batch) => {
      for (const ev of batch) {
        events.push(ev);
        if (ev.kind === 'permission') {
          const d = policy(ev);
          if (d) h.sm.permission(ev.sessionId, ev.requestId, { decision: d });
        }
        for (const w of [...waiters]) if (w.pred(ev)) { waiters.splice(waiters.indexOf(w), 1); w.res(ev); }
      }
    },
  });
  h.dir = (n) => { const d = path.join(W, n); fs.mkdirSync(d, { recursive: true }); return d; };
  h.setPolicy = (p) => { policy = p; };
  h.wait = (pred, ms = 120000, label = 'evento') => {
    const p = new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`timeout esperando ${label}`)), ms);
      waiters.push({ pred, res: (e) => { clearTimeout(t); res(e); } });
    });
    p.catch(() => {}); // a check that failed earlier leaves it unawaited
    return p;
  };
  h.on = (id, kind, ms, pred = () => true) => h.wait((e) => e.sessionId === id && e.kind === kind && pred(e), ms, kind);
  h.since = (i, id) => events.slice(i).filter((e) => e.sessionId === id);
  h.last = (id, kind, pred = () => true) => [...events].reverse().find((e) => e.sessionId === id && e.kind === kind && pred(e));
  h.textOf = (evs) => {
    const text = new Map();
    const type = new Map();
    for (const e of evs) {
      if (e.kind === 'block.start') { type.set(e.blockId, e.blockType); text.set(e.blockId, ''); }
      if (e.kind === 'block.delta') text.set(e.blockId, (text.get(e.blockId) || '') + (e.text || ''));
      if (e.kind === 'block.end' && e.text) text.set(e.blockId, e.text);
    }
    const of = (t) => [...text].filter(([k]) => type.get(k) === t).map(([, v]) => v).join('\n');
    return { text: of('text'), thinking: of('thinking') };
  };
  h.turn = async (id, prompt, ms = 240000) => {
    const i = events.length;
    const end = h.on(id, 'turn.end', ms);
    await h.sm.send(id, prompt);
    const e = await end;
    await sleep(500);
    const evs = h.since(i, id);
    return { end: e, evs, ...h.textOf(evs), tools: evs.filter((x) => x.kind === 'tool.start' && x.name).map((x) => x.name) };
  };
  h.check = async (label, fn) => {
    const t0 = Date.now();
    const i = events.length;
    const secs = () => `(${((Date.now() - t0) / 1000).toFixed(1)}s)`;
    try {
      const d = await fn();
      console.log(`OK    ${label}${d ? ` :: ${typeof d === 'string' ? d : JSON.stringify(d)}` : ''}  ${secs()}`);
    } catch (e) {
      failures++;
      console.log(`FALHA ${label} :: ${e.message}  ${secs()}`);
      for (const ev of events.slice(i).filter((x) => ['notice', 'turn.end', 'status'].includes(x.kind)).slice(-6)) {
        console.log(`        ${ev.kind} ${JSON.stringify({ level: ev.level, text: ev.text, state: ev.state, detail: ev.detail, error: ev.error, stop: ev.stopReason }).slice(0, 300)}`);
      }
    }
  };
  h.done = async () => {
    await h.sm.disposeAll();
    console.log(`FIM: ${failures} falha(s). Logs brutos em ${W}`);
    setTimeout(() => process.exit(failures ? 1 : 0), 1500);
  };
  return h;
}

/** For a probe's top level. */
function run(main) {
  main().catch((e) => { console.log('ERRO', e.stack); process.exit(2); });
}

module.exports = { harness, run, workDir, sleep, ROOT, R, HAIKU, CODEX_MODEL, MARK };
