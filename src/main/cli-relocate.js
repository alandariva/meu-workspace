'use strict';
// When a project folder moves (project-move.js), the conversations this app created follow it in
// the CLIs' own storage too, so the CLIs list them under the new folder:
//
//   Claude Code  <config>/projects/<encoded cwd>/<id>.jsonl (+ <id>/ with subagent transcripts and
//                tool results) moves to the directory of the new cwd and gets a line
//                {"type":"relocated","sessionId","relocatedCwd"}, which is what Claude Code itself
//                does when a session changes folder. `claude --resume <id>` then continues it there.
//   Codex        thread/resume with the new cwd and no turn (official API) updates the thread's folder
//                in Codex's state database (thread/list, the Codex app). Only the first line of the
//                rollout file keeps the folder the thread started in.
//
// Behaviour validated with the versions in validated-versions.js. Only conversations created by
// the app move: an imported session still pointing at the original CLI conversation (not a fork of
// it) stays where the CLI put it; the project's previous paths keep it listed (history/index.js).

const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const claudeHistory = require('./history/claude-history');
const { cleanEnv, resolveSpawn } = require('./providers/base');

const MAX_ENCODED = 200; // longer names get a hash suffix only Claude Code knows how to compute
const CODEX_TIMEOUT_MS = 30000;

/** The CLI conversation behind an app session was created by the app (not imported as is). */
function ownedConversation(meta) {
  return !!(meta && meta.nativeId && !meta.forkOnResume && meta.nativeId !== (meta.imported && meta.imported.nativeId));
}

const exists = (p) => fsp.stat(p).then(() => true, () => false);

/**
 * Moves one Claude Code transcript to the directory of `cwd` (its new folder).
 * Resolves { status: 'moved' | 'already' | 'skipped', reason? }.
 */
async function relocateClaude(nativeId, cwd, { oldCwd = null, live = null } = {}) {
  const encoded = claudeHistory.encodeProjectPath(path.resolve(cwd));
  if (encoded.length > MAX_ENCODED) return { status: 'skipped', reason: 'caminho longo demais para o Claude Code' };
  let file;
  try { file = await claudeHistory.findTranscriptFile(nativeId, oldCwd); } catch { return { status: 'skipped', reason: 'transcript não encontrado' }; }
  const destDir = path.join(claudeHistory.projectsDir(), encoded);
  const dest = path.join(destDir, `${nativeId}.jsonl`);
  const key = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (key(path.dirname(file)) === key(destDir)) return { status: 'already' };
  const procs = live || await claudeHistory.liveProcesses(claudeHistory.claudeConfigDir());
  if (procs.has(nativeId)) return { status: 'skipped', reason: 'aberta agora em outro processo do Claude Code' };
  if (await exists(dest)) return { status: 'skipped', reason: `já existe uma conversa com esse id em ${destDir}` };
  await fsp.mkdir(destDir, { recursive: true });
  await fsp.rename(file, dest);
  const side = path.join(path.dirname(file), nativeId);
  const sideDest = path.join(destDir, nativeId);
  let note = null;
  if (await exists(side)) {
    if (await exists(sideDest)) note = `a pasta ${side} (subagentes, saídas de ferramentas) ficou no lugar antigo`;
    else await fsp.rename(side, sideDest);
  }
  // The stamp goes on a line of its own, even if the file did not end with a newline.
  const fd = await fsp.open(dest, 'r+');
  try {
    const { size } = await fd.stat();
    const last = Buffer.alloc(1);
    if (size) await fd.read(last, 0, 1, size - 1);
    const line = JSON.stringify({ type: 'relocated', sessionId: nativeId, relocatedCwd: path.resolve(cwd) }) + '\n';
    await fd.write((size && last[0] !== 0x0a ? '\n' : '') + line, size);
  } finally {
    await fd.close();
  }
  return note ? { status: 'moved', reason: note } : { status: 'moved' };
}

/** A short-lived `codex app-server` that sends thread/resume with the new cwd for each thread. */
async function relocateCodex(threads, commandPath, { timeoutMs = CODEX_TIMEOUT_MS } = {}) {
  const results = new Map();
  if (!threads.length) return results;
  const spec = resolveSpawn(commandPath || 'codex');
  const proc = spawn(spec.command, [...spec.prefixArgs, 'app-server'], {
    cwd: os.homedir(), env: cleanEnv(), shell: !!spec.shell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let seq = 0;
  let buf = '';
  const pending = new Map();
  let failed = null; // set once: nothing sent after that would be answered
  const failAll = (e) => { failed ||= e; for (const p of pending.values()) p.reject(e); pending.clear(); };
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id != null && !m.method && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error))); else p.resolve(m.result);
      } else if (m.id != null && m.method) {
        // A request from the server (approval…): nothing runs here, so decline it.
        proc.stdin.write(JSON.stringify({ id: m.id, error: { code: -32601, message: 'não suportado' } }) + '\n');
      }
    }
  });
  proc.stderr.on('data', () => {});
  proc.stdin.on('error', () => {});
  proc.on('error', (e) => failAll(new Error(`não foi possível iniciar o Codex (${e.message})`)));
  proc.on('exit', () => failAll(new Error('o codex app-server encerrou')));
  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (failed) { reject(failed); return; }
    const id = ++seq;
    pending.set(id, { resolve, reject });
    proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  const timer = setTimeout(() => failAll(new Error('o Codex não respondeu a tempo')), timeoutMs);
  try {
    await rpc('initialize', { clientInfo: { name: 'meu_workspace', title: 'Meu Workspace', version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    proc.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    for (const t of threads) {
      try {
        // Only the cwd: approvals, sandbox and model stay as the thread has them.
        await rpc('thread/resume', { threadId: t.nativeId, cwd: path.resolve(t.cwd), excludeTurns: true });
        results.set(t.nativeId, { status: 'moved' });
      } catch (e) {
        results.set(t.nativeId, { status: 'skipped', reason: e.message });
      }
    }
  } catch (e) {
    for (const t of threads) if (!results.has(t.nativeId)) results.set(t.nativeId, { status: 'skipped', reason: e.message });
  } finally {
    clearTimeout(timer);
    try { proc.stdin.end(); } catch { /* gone */ }
    try { proc.kill(); } catch { /* gone */ }
  }
  return results;
}

/**
 * Moves the CLI conversations of these sessions ({ id, provider, nativeId, owned, cwd: old, to: new }).
 * Resolves { moved: { claude, codex }, skipped: [{ id, provider, reason }] }. Never throws.
 */
async function relocateConversations(list, { codexPath } = {}) {
  const moved = { claude: 0, codex: 0 };
  const skipped = [];
  const owned = list.filter((s) => s.owned && s.nativeId && s.to);
  const claude = owned.filter((s) => s.provider === 'claude');
  if (claude.length) {
    let live = null;
    try { live = await claudeHistory.liveProcesses(claudeHistory.claudeConfigDir()); } catch { live = new Map(); }
    for (const s of claude) {
      try {
        const r = await relocateClaude(s.nativeId, s.to, { oldCwd: s.cwd, live });
        if (r.status === 'moved') moved.claude++;
        if (r.status === 'skipped' || r.reason) skipped.push({ id: s.id, provider: 'claude', title: s.title, reason: r.reason });
      } catch (e) {
        skipped.push({ id: s.id, provider: 'claude', title: s.title, reason: e.message });
      }
    }
  }
  const codex = owned.filter((s) => s.provider === 'codex');
  if (codex.length) {
    const r = await relocateCodex(codex.map((s) => ({ nativeId: s.nativeId, cwd: s.to })), codexPath);
    for (const s of codex) {
      const x = r.get(s.nativeId);
      if (x && x.status === 'moved') moved.codex++;
      else skipped.push({ id: s.id, provider: 'codex', title: s.title, reason: (x && x.reason) || 'sem resposta' });
    }
  }
  return { moved, skipped };
}

module.exports = { relocateConversations, relocateClaude, relocateCodex, ownedConversation };
