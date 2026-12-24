'use strict';
// Renaming/moving a project's folder (src/main/project-move.js): the plan's checks, the move
// itself (same volume, another volume, failures) and what follows the folder: projects (nested
// ones too), the app's sessions, previous paths for the CLIs' history.
// Run: node test/project-move.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ProjectStore, remapPath, folderKey } = require('../src/main/projects');
const { ProjectMover, moveFolder, cleanTarget } = require('../src/main/project-move');
const { SessionManager } = require('../src/main/session-manager');
const { movedSession } = require('../src/main/history');

const WIN = process.platform === 'win32';
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-move-'));
const mk = (...p) => { const d = path.join(tmp, ...p); fs.mkdirSync(d, { recursive: true }); return d; };

// A world: a project folder with a nested project, files, a project store and a session manager.
function world(name) {
  const base = mk(name);
  const app = mk(name, 'app');
  const api = mk(name, 'app', 'api');
  fs.writeFileSync(path.join(api, 'index.js'), 'ok');
  const userData = mk(name, '.data');
  const projects = new ProjectStore(path.join(userData, 'projects.json'));
  const pApp = projects.add(app);
  const pApi = projects.add(api, 'API');
  const sessions = new SessionManager({ userData, emit: () => {}, getCommandPath: (p) => p });
  const s1 = sessions.create({ provider: 'claude', cwd: app });
  const s2 = sessions.create({ provider: 'codex', cwd: api });
  const outside = sessions.create({ provider: 'claude', cwd: base });
  const killed = [];
  const terminals = { list: () => [{ id: 'term-1', cwd: api, pid: 1, shell: 'sh' }, { id: 'term-2', cwd: base, pid: 2, shell: 'sh' }], kill: (id) => killed.push(id) };
  const after = [];
  const mover = new ProjectMover({ projects, sessions, terminals, afterMove: (from, to, info) => after.push({ from, to, info }) });
  return { base, app, api, userData, projects, pApp, pApi, sessions, s1, s2, outside, killed, after, mover };
}

(async () => {
  console.log('paths');
  await test('remapPath follows the folder and leaves siblings alone', () => {
    const a = path.join(tmp, 'x', 'app');
    assert.strictEqual(remapPath(path.join(a, 'src', 'f.js'), a, path.join(tmp, 'y', 'novo')), path.join(tmp, 'y', 'novo', 'src', 'f.js'));
    assert.strictEqual(remapPath(a, a, path.join(tmp, 'y')), path.join(tmp, 'y'));
    assert.strictEqual(remapPath(a + '-old', a, path.join(tmp, 'y')), null);
    if (WIN) assert.strictEqual(remapPath(a.toUpperCase() + '\\Src', a, 'E:\\z'), 'E:\\z\\Src');
  });
  await test('cleanTarget wants a full path (and, on Windows, a valid name)', () => {
    assert.ok(cleanTarget('').error);
    assert.ok(cleanTarget('relativo/pasta').error);
    assert.strictEqual(cleanTarget(`"${path.join(tmp, 'q')}"`).path, path.join(tmp, 'q'));
    if (WIN) {
      assert.ok(/inválido/.test(cleanTarget('E:\\pro?jeto').error));
      assert.ok(/ponto ou espaço/.test(cleanTarget('E:\\projeto.').error));
      assert.ok(/reservado/.test(cleanTarget('E:\\con').error));
    }
  });

  console.log('plan');
  const w = world('plan');
  const plan = (target, mode) => w.mover.plan(w.pApp.id, target, mode);
  await test('lists sessions, nested projects and terminals that follow the folder', () => {
    const p = plan(path.join(w.base, 'novo'));
    assert.deepStrictEqual(p.errors, []);
    assert.strictEqual(p.hint, null);
    assert.strictEqual(p.sameParent, true);
    assert.deepStrictEqual(p.sessions.map((s) => s.id).sort(), [w.s1.id, w.s2.id].sort());
    assert.strictEqual(p.sessions.find((s) => s.id === w.s2.id).to, path.join(w.base, 'novo', 'api'));
    assert.deepStrictEqual(p.projects.map((x) => x.name).sort(), ['API', 'app']);
    assert.deepStrictEqual(p.terminals.map((t) => t.id), ['term-1']);
  });
  await test('an empty or unchanged path is a hint, not an error', () => {
    assert.ok(plan('').hint && !plan('').errors.length);
    const same = plan(w.app + path.sep);
    assert.ok(same.hint && !same.errors.length);
  });
  if (WIN) await test('a case-only rename is allowed', () => {
    const p = plan(path.join(w.base, 'APP'));
    assert.strictEqual(p.caseOnly, true);
    assert.deepStrictEqual(p.errors, []);
  });
  await test('blocks: inside itself, an existing target, a missing parent, a folder that contains it', () => {
    assert.ok(plan(path.join(w.app, 'sub')).errors.some((e) => /dentro dela mesma/.test(e)));
    assert.ok(plan(path.join(w.base, '.data')).errors.some((e) => /Já existe uma pasta/.test(e)));
    assert.ok(plan(path.join(w.base, 'nao', 'existe')).errors.some((e) => /destino não existe/.test(e)));
    assert.ok(plan(w.base).errors.some((e) => /contém a atual/.test(e)));
  });
  await test('blocks a folder already used by another project', () => {
    const other = w.projects.add(mk('plan', 'outro'));
    fs.rmSync(other.path, { recursive: true });
    assert.ok(plan(other.path).errors.some((e) => /já usa essa pasta/.test(e)));
    w.projects.remove(other.id);
  });
  await test('blocks a folder holding something the app keeps open', () => {
    const m = new ProjectMover({ projects: w.projects, sessions: w.sessions, protectedPaths: () => [{ path: path.join(w.api, 'kb'), label: 'A base de conhecimento' }] });
    assert.ok(m.plan(w.pApp.id, path.join(w.base, 'novo')).errors.some((e) => /base de conhecimento/.test(e)));
  });
  await test('blocks while a session is working in the folder', () => {
    w.sessions.providers.set(w.s2.id, { busy: true, dispose: async () => {} });
    try {
      const p = plan(path.join(w.base, 'novo'));
      assert.ok(p.errors.some((e) => /trabalhando/.test(e)));
      assert.ok(p.sessions.find((s) => s.id === w.s2.id).process);
    } finally { w.sessions.providers.delete(w.s2.id); }
  });
  await test('"already moved" needs the folder where it is now', () => {
    assert.ok(plan(path.join(w.base, 'sumiu'), 'relink').errors.some((e) => /não existe/.test(e)));
    const p = plan(mk('plan', 'copia'), 'relink');
    assert.deepStrictEqual(p.errors, []);
    assert.ok(p.warnings.some((x) => /antiga ainda existe/.test(x)));
  });
  await test('moving a folder that is gone points to "already moved"', () => {
    const g = world('gone');
    fs.rmSync(g.app, { recursive: true });
    const p = g.mover.plan(g.pApp.id, path.join(g.base, 'novo'));
    assert.strictEqual(p.sourceExists, false);
    assert.ok(p.errors.some((e) => /já foi movida/.test(e)));
  });
  await test('git worktrees get a reminder', () => {
    fs.mkdirSync(path.join(w.app, '.git', 'worktrees', 'wt'), { recursive: true });
    assert.ok(plan(path.join(w.base, 'novo')).warnings.some((x) => /worktree repair/.test(x)));
    fs.rmSync(path.join(w.app, '.git'), { recursive: true });
  });

  console.log('execute');
  await test('rename: the folder, the projects (nested too), the sessions and the terminals follow', async () => {
    const m = world('exec');
    let stoppedWith = null;
    m.sessions.providers.set(m.s1.id, { busy: false, meta: {}, dispose: async () => { stoppedWith = 'disposed'; } });
    const to = path.join(m.base, 'renomeado');
    const r = await m.mover.execute(m.pApp.id, to, 'move', { renameProject: true });
    assert.strictEqual(r.method, 'rename');
    assert.ok(fs.existsSync(path.join(to, 'api', 'index.js')) && !fs.existsSync(m.app));
    assert.strictEqual(stoppedWith, 'disposed');
    assert.strictEqual(r.stopped, 1);
    assert.deepStrictEqual(m.killed, ['term-1']);
    assert.strictEqual(r.project.path, to);
    assert.strictEqual(r.project.name, 'renomeado');
    assert.deepStrictEqual(r.project.previousPaths, [m.app]);
    assert.strictEqual(m.projects.get(m.pApi.id).path, path.join(to, 'api'));
    assert.strictEqual(m.projects.get(m.pApi.id).name, 'API');
    // persisted: a new store and a new session manager read the new paths
    const again = new ProjectStore(path.join(m.userData, 'projects.json'));
    assert.strictEqual(again.get(m.pApi.id).path, path.join(to, 'api'));
    const sm = new SessionManager({ userData: m.userData, emit: () => {}, getCommandPath: (p) => p });
    assert.strictEqual(sm.metas.get(m.s1.id).cwd, to);
    assert.strictEqual(sm.metas.get(m.s2.id).cwd, path.join(to, 'api'));
    assert.strictEqual(sm.metas.get(m.outside.id).cwd, m.base);
    assert.strictEqual(m.after.length, 1);
    assert.deepStrictEqual(m.after[0].info.sessions.sort(), [m.s1.id, m.s2.id].sort());
    // moving it back does not list the current path among the previous ones
    await m.mover.execute(m.pApp.id, m.app, 'move');
    assert.deepStrictEqual(m.projects.get(m.pApp.id).previousPaths, [to]);
    assert.deepStrictEqual(Object.keys(m.projects.get(m.pApp.id).movedAt), [folderKey(to)]);
  });
  await test('relink: nothing is moved, the paths change', async () => {
    const m = world('relink');
    const elsewhere = path.join(m.base, 'movida-fora');
    fs.renameSync(m.app, elsewhere);
    const r = await m.mover.execute(m.pApp.id, elsewhere, 'relink');
    assert.strictEqual(r.method, 'relink');
    assert.strictEqual(m.sessions.metas.get(m.s2.id).cwd, path.join(elsewhere, 'api'));
    assert.strictEqual(m.projects.resolveMoved(path.join(m.app, 'api', 'x')), path.join(elsewhere, 'api', 'x'));
    assert.strictEqual(m.projects.resolveMoved(m.base), m.base); // still exists: untouched
  });
  await test('refuses a plan with errors and keeps everything as it was', async () => {
    const m = world('refuse');
    await assert.rejects(m.mover.execute(m.pApp.id, path.join(m.app, 'dentro'), 'move'), /dentro dela mesma/);
    assert.ok(fs.existsSync(m.app));
    assert.strictEqual(m.sessions.metas.get(m.s1.id).cwd, m.app);
  });
  if (WIN) await test('case-only rename works on Windows', async () => {
    const m = world('caso');
    const to = path.join(m.base, 'APP');
    await m.mover.execute(m.pApp.id, to, 'move');
    assert.ok(fs.readdirSync(m.base).includes('APP'));
    assert.strictEqual(m.projects.get(m.pApp.id).path, to);
    assert.deepStrictEqual(m.projects.get(m.pApp.id).previousPaths, []);
    assert.strictEqual(m.sessions.metas.get(m.s1.id).cwd, to);
  });

  console.log('moveFolder');
  const fsp = fs.promises;
  const exdev = { ...fsp, rename: async () => { const e = new Error('cross-device'); e.code = 'EXDEV'; throw e; }, cp: fsp.cp, rm: fsp.rm };
  await test('another volume: copies everything, then removes the original', async () => {
    const src = mk('vol', 'src', 'deep');
    fs.writeFileSync(path.join(src, 'a.txt'), 'conteúdo');
    const to = path.join(tmp, 'vol', 'dst');
    const r = await moveFolder(path.join(tmp, 'vol', 'src'), to, exdev);
    assert.strictEqual(r.method, 'copy');
    assert.strictEqual(fs.readFileSync(path.join(to, 'deep', 'a.txt'), 'utf8'), 'conteúdo');
    assert.ok(!fs.existsSync(path.join(tmp, 'vol', 'src')));
  });
  await test('a failed copy is undone and the original stays', async () => {
    const src = mk('vol2', 'src');
    fs.writeFileSync(path.join(src, 'a.txt'), 'x');
    const to = path.join(tmp, 'vol2', 'dst');
    const broken = { ...exdev, cp: async (a, b) => { fs.mkdirSync(b); fs.writeFileSync(path.join(b, 'meio.txt'), ''); const e = new Error('disco cheio'); e.code = 'ENOSPC'; throw e; } };
    await assert.rejects(moveFolder(src, to, broken), /original ficou intacta/);
    assert.ok(fs.existsSync(path.join(src, 'a.txt')) && !fs.existsSync(to));
  });
  await test('an original that cannot be removed is reported, not hidden', async () => {
    const src = mk('vol3', 'src');
    const r = await moveFolder(src, path.join(tmp, 'vol3', 'dst'), { ...exdev, rm: async () => { throw new Error('em uso'); } });
    assert.strictEqual(r.leftover, src);
  });
  await test('a busy folder is retried, then explained', async () => {
    let n = 0;
    const busy = { ...fsp, rename: async () => { n++; const e = new Error('busy'); e.code = 'EBUSY'; throw e; } };
    await assert.rejects(moveFolder(mk('busy'), path.join(tmp, 'busy2'), busy), /em uso por outro programa/);
    assert.ok(n > 1);
    let k = 0;
    const once = { ...fsp, rename: async (a, b) => { if (k++ === 0) { const e = new Error('busy'); e.code = 'EPERM'; throw e; } return fsp.rename(a, b); } };
    assert.strictEqual((await moveFolder(mk('busy3'), path.join(tmp, 'busy4'), once)).method, 'rename');
  });

  console.log('history');
  await test('a CLI session recorded at a previous path shows up at the new one', () => {
    const now = path.join(tmp, 'novo');
    const old = path.join(tmp, 'velho');
    const s = movedSession({ provider: 'claude', nativeId: 'x', cwd: path.join(old, 'sub'), extra: { cwdMissing: true } }, now, [old]);
    assert.strictEqual(s.cwd, path.join(now, 'sub'));
    assert.strictEqual(s.extra.recordedCwd, path.join(old, 'sub'));
    assert.strictEqual(s.extra.cwdMissing, false);
    // A new folder made later at the old path: its sessions are not this project's.
    const movedAt = { [folderKey(old)]: 1000 };
    assert.strictEqual(movedSession({ cwd: old, createdAt: 2000 }, now, [old], movedAt), null);
    assert.strictEqual(movedSession({ cwd: old, createdAt: 500 }, now, [old], movedAt).cwd, now);
    assert.strictEqual(movedSession({ cwd: old, createdAt: 2000 }, now, [old], {}).cwd, now); // moved before the app kept the time
    const here = { provider: 'codex', nativeId: 'y', cwd: now };
    assert.strictEqual(movedSession(here, now, [old]), here);
    assert.strictEqual(folderKey(movedSession({ cwd: path.join(tmp, 'outra') }, now, [old]).cwd), folderKey(path.join(tmp, 'outra')));
  });


  console.log('CLI conversations (cli-relocate.js)');
  const { relocateClaude, relocateCodex, relocateConversations, ownedConversation } = require('../src/main/cli-relocate');
  const claudeHistory = require('../src/main/history/claude-history');
  await test('only conversations the app created are moved', () => {
    assert.strictEqual(ownedConversation({ nativeId: 'a' }), true);
    assert.strictEqual(ownedConversation({ nativeId: null }), false);
    assert.strictEqual(ownedConversation({ nativeId: 'a', imported: { nativeId: 'a' } }), false);           // imported as is
    assert.strictEqual(ownedConversation({ nativeId: 'b', imported: { nativeId: 'a' }, forkedFrom: 'a' }), true); // the app's fork
    assert.strictEqual(ownedConversation({ nativeId: 'a', imported: { nativeId: 'a' }, forkOnResume: true }), false);
  });
  const cfg = mk('claude-config');
  const prevCfg = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  try {
    const oldCwd = mk('cc', 'velho');
    const newCwd = path.join(tmp, 'cc', 'novo');
    const encOld = path.join(cfg, 'projects', claudeHistory.encodeProjectPath(oldCwd));
    const id = '11111111-2222-3333-4444-555555555555';
    fs.mkdirSync(path.join(encOld, id, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(encOld, id, 'subagents', 'agent-x.jsonl'), '{}\n');
    const lines = [
      { type: 'user', uuid: 'u1', sessionId: id, cwd: oldCwd, timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'oi' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: id, timestamp: '2026-12-01T10:00:01Z', message: { id: 'm1', role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'olá' }] } },
    ];
    fs.writeFileSync(path.join(encOld, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n')); // no final newline
    fs.renameSync(oldCwd, newCwd);
    await test('Claude: the transcript and its folder move to the new directory, with a relocated line', async () => {
      const r = await relocateClaude(id, newCwd, { oldCwd, live: new Map() });
      assert.strictEqual(r.status, 'moved');
      const encNew = path.join(cfg, 'projects', claudeHistory.encodeProjectPath(newCwd));
      const text = fs.readFileSync(path.join(encNew, `${id}.jsonl`), 'utf8');
      const got = text.trim().split('\n').map((l) => JSON.parse(l));
      assert.strictEqual(got.length, 3);
      assert.deepStrictEqual(got[2], { type: 'relocated', sessionId: id, relocatedCwd: newCwd });
      assert.ok(fs.existsSync(path.join(encNew, id, 'subagents', 'agent-x.jsonl')));
      assert.ok(!fs.existsSync(path.join(encOld, `${id}.jsonl`)) && !fs.existsSync(path.join(encOld, id)));
    });
    await test('Claude: the history lists it at the new folder, without the old path', async () => {
      const list = await claudeHistory.listSessions({ folder: newCwd });
      const s = list.find((x) => x.nativeId === id);
      assert.ok(s, 'listed');
      assert.strictEqual(s.cwd, newCwd);
      assert.ok(!s.extra.cwdRelocated && !s.extra.cwdMissing);
    });
    await test('Claude: a second run finds it already there', async () => {
      assert.strictEqual((await relocateClaude(id, newCwd, { oldCwd, live: new Map() })).status, 'already');
    });
    await test('Claude: a conversation open in another Claude Code process is left alone', async () => {
      const elsewhere = path.join(tmp, 'cc', 'outro');
      const r = await relocateClaude(id, elsewhere, { live: new Map([[id, { pid: 1 }]]) });
      assert.strictEqual(r.status, 'skipped');
      assert.ok(/aberta/.test(r.reason));
    });
    await test('Claude: an unknown conversation is reported, not thrown', async () => {
      const r = await relocateConversations([{ id: 's', provider: 'claude', owned: true, nativeId: '99999999-0000-0000-0000-000000000000', cwd: oldCwd, to: newCwd, title: 'x' }]);
      assert.deepStrictEqual(r.moved, { claude: 0, codex: 0 });
      assert.ok(/não encontrado/.test(r.skipped[0].reason));
    });
  } finally {
    if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevCfg;
  }

  // A fake `codex app-server`: answers initialize and thread/resume, and logs what it got.
  const fakeDir = mk('fake-codex');
  const callLog = path.join(fakeDir, 'calls.jsonl');
  fs.writeFileSync(path.join(fakeDir, 'fake-codex.js'), `
    const fs = require('fs');
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      buf += c; let i;
      while ((i = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(m) + '\\n');
        if (m.id == null) continue;
        if (m.method === 'thread/resume' && m.params.threadId === 'ruim') process.stdout.write(JSON.stringify({ id: m.id, error: { message: 'thread não encontrada' } }) + '\\n');
        else process.stdout.write(JSON.stringify({ id: m.id, result: m.method === 'thread/resume' ? { cwd: m.params.cwd, thread: { id: m.params.threadId } } : {} }) + '\\n');
      }
    });`);
  let fakeCmd;
  if (WIN) { fakeCmd = path.join(fakeDir, 'codex.cmd'); fs.writeFileSync(fakeCmd, '@ECHO off\r\nnode "%dp0%\\fake-codex.js" %*\r\n'); }
  else { fakeCmd = path.join(fakeDir, 'codex'); fs.writeFileSync(fakeCmd, `#!/bin/sh\nexec node "${path.join(fakeDir, 'fake-codex.js')}" "$@"\n`); fs.chmodSync(fakeCmd, 0o755); }
  await test('Codex: thread/resume with only the new cwd, per thread; failures are reported', async () => {
    const to = mk('cx', 'novo');
    const r = await relocateConversations([
      { id: 'a', provider: 'codex', owned: true, nativeId: 'boa', cwd: 'x', to, title: 'Boa' },
      { id: 'b', provider: 'codex', owned: true, nativeId: 'ruim', cwd: 'x', to, title: 'Ruim' },
      { id: 'c', provider: 'codex', owned: false, nativeId: 'importada', cwd: 'x', to, title: 'Importada' },
    ], { codexPath: fakeCmd });
    assert.deepStrictEqual(r.moved, { claude: 0, codex: 1 });
    assert.deepStrictEqual(r.skipped.map((s) => [s.id, s.reason]), [['b', 'thread não encontrada']]);
    const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepStrictEqual(calls.map((c) => c.method), ['initialize', 'initialized', 'thread/resume', 'thread/resume']);
    assert.deepStrictEqual(calls[2].params, { threadId: 'boa', cwd: to, excludeTurns: true });
  });
  await test('Codex: a missing CLI is reported for each thread', async () => {
    const r = await relocateCodex([{ nativeId: 't', cwd: tmp }], path.join(fakeDir, 'nao-existe.exe'), { timeoutMs: 5000 });
    assert.strictEqual(r.get('t').status, 'skipped');
  });
  await test('the move reports conversations moved and the ones left behind', async () => {
    const m = world('cli');
    m.sessions.metas.get(m.s1.id).nativeId = 'n1';
    const imported = m.sessions.createImported({ provider: 'claude', nativeId: 'n2', cwd: m.app, title: 'Importada' }, { items: [] });
    let got = null;
    m.mover.relocateConversations = async (list) => { got = list; return { moved: { claude: 1, codex: 0 }, skipped: [{ provider: 'codex', title: 'T', reason: 'em uso' }] }; };
    const r = await m.mover.execute(m.pApp.id, path.join(m.base, 'novo'), 'move');
    assert.deepStrictEqual(r.cli, { claude: 1, codex: 0 });
    assert.ok(r.warnings.some((w) => /"T" não foi movida no histórico do Codex: em uso/.test(w)));
    const byId = Object.fromEntries(got.map((s) => [s.id, s]));
    assert.strictEqual(byId[m.s1.id].owned, true);
    assert.strictEqual(byId[m.s1.id].to, path.join(m.base, 'novo'));
    assert.strictEqual(byId[imported.id].owned, false);
    assert.strictEqual(byId[m.s2.id].owned, false); // never sent a message: no CLI conversation yet
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nproject-move: ${passed} ok, ${failed} falha(s)`);
  if (failed) process.exitCode = 1;
})();
