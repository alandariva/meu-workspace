'use strict';
// CLI updates (src/main/cli-updates.js): the read-only check (registry dist-tags, Claude's
// channel, per-CLI errors), the update command per install kind, and the update task (only on
// request, one per CLI, cancel, EACCES hint). Network and processes are fakes; spawnLogged runs
// a real node process. Run: node test/cli-updates.test.js
const assert = require('assert');
const { CliUpdates, installKind, pickChannel, distTagsUrl } = require('../src/main/cli-updates');
const { TaskRegistry } = require('../src/main/app-tasks');
const { spawnLogged } = require('../src/main/providers/base');
const { VALIDATED, compareVersions, parseFullVersion } = require('../src/main/validated-versions');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

// Versions derived from the validated ones (no version number is written in this file).
const bump = (v, n) => { const [a, b, c] = v.split('.').map(Number); return `${a}.${b}.${c + n}`; };
const CLAUDE = VALIDATED.claude.version;
const CODEX = VALIDATED.codex.version;

const CLAUDE_PATH = '/home/u/.local/bin/claude';
const CODEX_NPM = 'C:/Users/u/AppData/Roaming/npm/codex.cmd';

/** A CliUpdates with fake providers, registry, versions and processes. */
function world(o = {}) {
  const versions = { [CLAUDE_PATH]: `${CLAUDE} (Claude Code)`, [CODEX_NPM]: `codex-cli ${CODEX}`, ...(o.versions || {}) };
  const providers = o.providers || {
    claude: { id: 'claude', installed: true, path: CLAUDE_PATH, version: versions[CLAUDE_PATH] },
    codex: { id: 'codex', installed: true, path: CODEX_NPM, version: versions[CODEX_NPM] },
    gemini: { id: 'gemini', installed: false, path: null, version: null },
  };
  const tags = {
    '@anthropic-ai/claude-code': { stable: bump(CLAUDE, 1), latest: bump(CLAUDE, 3), next: bump(CLAUDE, 3) },
    '@openai/codex': { latest: CODEX, alpha: `${bump(CODEX, 1)}-alpha.3` },
    '@google/gemini-cli': { latest: '1.0.0' },
    ...(o.tags || {}),
  };
  const calls = { fetch: [], spawn: [], refresh: [] };
  const tasks = new TaskRegistry({ send: () => {}, flushMs: 0 });
  const states = [];
  const u = new CliUpdates({
    tasks,
    getProviders: async () => providers,
    fetchJson: async (url) => {
      calls.fetch.push(url);
      if (o.fetchError && o.fetchError(url)) throw new Error('getaddrinfo ENOTFOUND registry.npmjs.org');
      const pkg = Object.keys(tags).find((p) => url === distTagsUrl(p));
      return pkg ? { status: 200, json: tags[pkg] } : { status: 404, json: null };
    },
    readVersion: async (p) => versions[p] || null,
    npmFor: async () => ({ command: '/usr/bin/npm', prefixArgs: [], path: '/usr/bin/npm' }),
    spawnLogged: (opts) => {
      calls.spawn.push(opts);
      return o.spawn ? o.spawn(opts, versions) : { kill() {}, done: Promise.resolve({ code: 0, signal: null, error: null, timedOut: false }) };
    },
    claudeSettingsFile: () => '/home/u/.claude/settings.json',
    readFile: (f) => { if (o.claudeSettings === undefined) throw new Error('ENOENT'); return o.claudeSettings; },
    realpath: (p) => p,
    liveSessions: (cli) => (cli === 'claude' ? [{ id: 's1', title: 'Sessão', busy: true }] : []),
    refreshProvider: async (id) => { calls.refresh.push(id); },
    send: (ch, s) => { if (ch === 'updates:state') states.push(s); },
    platform: o.platform || 'linux',
  });
  return { u, tasks, calls, versions, providers, states };
}

const outputOf = (tasks, id) => tasks.list().find((t) => t.id === id).output;

(async () => {
  await test('versions: pre-releases come before their release', () => {
    assert.strictEqual(compareVersions(bump(CODEX, 1), CODEX), 1);
    assert.strictEqual(compareVersions(CODEX, CODEX), 0);
    assert.strictEqual(compareVersions(`${CODEX}-preview.2`, CODEX), -1);
    assert.strictEqual(compareVersions(`${CODEX}-preview.10`, `${CODEX}-preview.2`), 1);
    assert.strictEqual(compareVersions(`${CODEX}-alpha.1`, `${CODEX}-beta.1`), -1);
    assert.strictEqual(parseFullVersion(`gemini ${CODEX}-nightly.20261203.gabc`), `${CODEX}-nightly.20261203.gabc`);
    assert.strictEqual(parseFullVersion('sem versão'), null);
  });

  await test('install kind and channel', () => {
    assert.strictEqual(installKind('C:/Users/u/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe', (p) => p), 'native');
    assert.strictEqual(installKind(CODEX_NPM, (p) => p), 'npm');
    assert.strictEqual(installKind('/usr/local/bin/gemini', () => '/usr/local/lib/node_modules/@google/gemini-cli/dist/index.js'), 'npm');
    assert.strictEqual(installKind('/opt/homebrew/bin/codex', () => '/opt/homebrew/Cellar/codex/1/bin/codex'), 'brew');
    assert.strictEqual(pickChannel('claude', CLAUDE, {}, 'stable'), 'stable');
    assert.strictEqual(pickChannel('gemini', '1.1.0-preview.1', { latest: '1.0.0', preview: '1.1.0-preview.2' }), 'preview');
    assert.strictEqual(pickChannel('gemini', '1.1.0-preview.1', { latest: '1.0.0' }), 'latest');
    assert.strictEqual(pickChannel('codex', CODEX, { latest: CODEX }), 'latest');
  });

  await test('the check finds updates, follows Claude\'s channel and installs nothing', async () => {
    const w = world({ claudeSettings: JSON.stringify({ autoUpdatesChannel: 'stable' }) });
    const { taskId, done } = w.u.checkAll('startup');
    await done;
    const st = w.u.state();
    const t = w.tasks.get(taskId);
    assert.strictEqual(t.status, 'completed');
    assert.strictEqual(t.kind, 'updates-check');
    assert.strictEqual(w.calls.spawn.length, 0, 'a check never runs an update');
    const c = st.items.claude;
    assert.strictEqual(c.version, CLAUDE);
    assert.strictEqual(c.channel, 'stable');
    assert.strictEqual(c.latest, bump(CLAUDE, 1));
    assert.strictEqual(c.updateAvailable, true);
    assert.strictEqual(c.command, 'claude update');
    assert.strictEqual(c.validation.status, 'newer');
    const x = st.items.codex;
    assert.strictEqual(x.updateAvailable, false, 'the alpha tag is not the channel');
    assert.strictEqual(x.command, 'npm install -g @openai/codex@latest');
    assert.strictEqual(st.items.gemini.installed, false);
    assert.ok(!w.calls.fetch.some((u) => u.includes('gemini')), 'a CLI that is not installed is not looked up');
    assert.match(t.summary, /1 atualização disponível/);
    assert.strictEqual(st.checking, false);
    assert.strictEqual(st.reason, 'startup');
    const out = outputOf(w.tasks, taskId);
    assert.match(out, /canal: stable \(autoUpdatesChannel em/);
    assert.match(out, /GET https:\/\/registry\.npmjs\.org\/-\/package\/@anthropic-ai\/claude-code\/dist-tags → 200/);
    assert.match(out, /Gemini: não instalado/);
    assert.match(out, new RegExp(`validada: ${CLAUDE.replace(/\./g, '\\.')}`));
  });

  await test('Claude\'s channel falls back to latest', async () => {
    for (const [settings, why] of [[undefined, /não existe/], ['{', /não é um JSON válido/], [JSON.stringify({ autoUpdatesChannel: 'beta' }), /não reconhecido/], ['{}', /padrão/]]) {
      const w = world({ claudeSettings: settings });
      const { taskId, done } = w.u.checkAll();
      await done;
      assert.strictEqual(w.u.state().items.claude.channel, 'latest');
      assert.strictEqual(w.u.state().items.claude.latest, bump(CLAUDE, 3));
      assert.match(outputOf(w.tasks, taskId), why);
    }
  });

  await test('a check already running is reused', async () => {
    const w = world();
    const a = w.u.checkAll();
    const b = w.u.checkAll();
    assert.strictEqual(a.taskId, b.taskId);
    await a.done;
    assert.strictEqual(w.tasks.list().length, 1);
  });

  await test('a network error in one CLI does not stop the others', async () => {
    const w = world({ fetchError: (url) => url.includes('codex') });
    const { taskId, done } = w.u.checkAll();
    await done;
    const st = w.u.state();
    assert.match(st.items.codex.error, /ENOTFOUND/);
    assert.strictEqual(st.items.claude.updateAvailable, true);
    assert.strictEqual(w.tasks.get(taskId).status, 'completed');
    assert.match(w.tasks.get(taskId).summary, /1 erro/);
  });

  await test('the task fails when every installed CLI failed', async () => {
    const w = world({ fetchError: () => true });
    const { taskId, done } = w.u.checkAll();
    await done;
    assert.strictEqual(w.tasks.get(taskId).status, 'failed');
  });

  await test('a version changed since detection is reported and re-detected', async () => {
    const w = world();
    w.versions[CLAUDE_PATH] = `${bump(CLAUDE, 1)} (Claude Code)`; // updated itself after detection
    const { taskId, done } = w.u.checkAll();
    await done;
    assert.strictEqual(w.u.state().items.claude.version, bump(CLAUDE, 1));
    assert.deepStrictEqual(w.calls.refresh, ['claude']);
    assert.match(outputOf(w.tasks, taskId), /a versão mudou desde a detecção/);
  });

  await test('Homebrew installs get instructions, not a command', async () => {
    const w = world({ providers: { codex: { installed: true, path: '/opt/homebrew/Cellar/codex/1/bin/codex', version: 'codex-cli 1.0.0' } }, versions: { '/opt/homebrew/Cellar/codex/1/bin/codex': 'codex-cli 1.0.0' }, tags: { '@openai/codex': { latest: '1.0.1' } } });
    await w.u.checkAll().done;
    const it = w.u.state().items.codex;
    assert.strictEqual(it.updateAvailable, true);
    assert.strictEqual(it.command, null);
    assert.match(it.manual, /brew/);
    await assert.rejects(() => w.u.update('codex'), /brew/);
    assert.strictEqual(w.calls.spawn.length, 0);
  });

  await test('only known CLIs can be updated', async () => {
    const w = world();
    await assert.rejects(() => w.u.update('rm -rf'), /CLI desconhecido/);
    await assert.rejects(() => w.u.update('__proto__'), /CLI desconhecido/);
    await assert.rejects(() => w.u.update('gemini'), /não está instalado/);
    await assert.rejects(() => w.u.preflight('constructor'), /CLI desconhecido/);
  });

  await test('preflight shows the command, versions and the open sessions', async () => {
    const w = world();
    await w.u.checkAll().done;
    const pf = await w.u.preflight('claude');
    assert.strictEqual(pf.command, 'claude update');
    assert.strictEqual(pf.exe, CLAUDE_PATH);
    assert.strictEqual(pf.version, CLAUDE);
    assert.strictEqual(pf.latest, bump(CLAUDE, 3));
    assert.deepStrictEqual(pf.liveSessions, [{ id: 's1', title: 'Sessão', busy: true }]);
    assert.strictEqual(w.calls.spawn.length, 0, 'preflight runs nothing');
  });

  await test('update runs the CLI\'s own command, once per CLI, and re-detects it', async () => {
    let release;
    const w = world({
      spawn: (opts, versions) => {
        opts.onLine('Checking for updates...', 'out');
        return { kill() {}, done: new Promise((r) => { release = () => { versions[CLAUDE_PATH] = `${bump(CLAUDE, 3)} (Claude Code)`; r({ code: 0, signal: null, error: null, timedOut: false }); }; }) };
      },
    });
    await w.u.checkAll().done;
    const first = await w.u.update('claude');
    const second = await w.u.update('claude');
    assert.strictEqual(second.taskId, first.taskId, 'a second click joins the running update');
    assert.strictEqual(w.u.state().items.claude.updatingTaskId, first.taskId);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(w.calls.spawn.length, 1);
    assert.strictEqual(w.calls.spawn[0].command, CLAUDE_PATH);
    assert.deepStrictEqual(w.calls.spawn[0].args, ['update']);
    release();
    await first.done;
    const t = w.tasks.get(first.taskId);
    assert.strictEqual(t.status, 'completed');
    assert.strictEqual(t.title, 'Atualizar Claude');
    assert.match(t.summary, new RegExp(`${CLAUDE.replace(/\./g, '\\.')} → ${bump(CLAUDE, 3).replace(/\./g, '\\.')}`));
    assert.match(outputOf(w.tasks, first.taskId), /Checking for updates/);
    assert.deepStrictEqual(w.calls.refresh, ['claude']);
    const it = w.u.state().items.claude;
    assert.strictEqual(it.version, bump(CLAUDE, 3));
    assert.strictEqual(it.updateAvailable, false);
    assert.strictEqual(it.updatingTaskId, null);
  });

  await test('npm installs update through npm; EACCES on Linux suggests sudo (never runs it)', async () => {
    const w = world({
      tags: { '@openai/codex': { latest: bump(CODEX, 1) } },
      spawn: (opts) => { opts.onLine('npm error code EACCES', 'err'); return { kill() {}, done: Promise.resolve({ code: 243, signal: null, error: null, timedOut: false }) }; },
    });
    await w.u.checkAll().done;
    const { taskId, done } = await w.u.update('codex');
    await done;
    assert.strictEqual(w.calls.spawn[0].command, '/usr/bin/npm');
    assert.deepStrictEqual(w.calls.spawn[0].args, ['install', '-g', '@openai/codex@latest']);
    const t = w.tasks.get(taskId);
    assert.strictEqual(t.status, 'failed');
    assert.match(t.summary, /sudo npm install -g @openai\/codex@latest/);
    assert.ok(!w.calls.spawn.some((s) => /sudo/.test(s.command)));
  });

  await test('canceling an update kills the process and says it may be incomplete', async () => {
    let killed = 0;
    let finish;
    const w = world({ spawn: () => ({ kill() { killed++; finish({ code: null, signal: 'SIGKILL', error: null, timedOut: false }); }, done: new Promise((r) => { finish = r; }) }) });
    const { taskId, done } = await w.u.update('claude');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(w.tasks.cancel(taskId), true);
    await done;
    assert.strictEqual(killed, 1);
    const t = w.tasks.get(taskId);
    assert.strictEqual(t.status, 'canceled');
    assert.match(t.summary, /incompleta/);
  });

  await test('spawnLogged: real process, lines from stdout and stderr, last state of \\r redraws', async () => {
    const lines = [];
    const h = spawnLogged({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("um\\n10%\\r50%\\r100%\\n"); process.stderr.write("aviso\\n"); process.stdout.write("sem quebra"); process.exitCode = 3'],
      onLine: (l, stream) => lines.push(`${stream}:${l}`),
    });
    const r = await h.done;
    assert.strictEqual(r.code, 3);
    assert.deepStrictEqual(lines.filter((l) => l.startsWith('out:')), ['out:um', 'out:100%', 'out:sem quebra']);
    assert.deepStrictEqual(lines.filter((l) => l.startsWith('err:')), ['err:aviso']);
  });

  await test('spawnLogged: kill and timeout end the process', async () => {
    const h = spawnLogged({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
    setTimeout(() => h.kill(), 200);
    const r = await h.done;
    assert.ok(r.code !== 0 || r.signal, 'killed');
    const t = spawnLogged({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutMs: 200 });
    const rt = await t.done;
    assert.strictEqual(rt.timedOut, true);
    const missing = await spawnLogged({ command: 'mw-comando-que-nao-existe-123', args: [] }).done;
    assert.ok(missing.error, 'a missing command reports an error instead of throwing');
  });

  console.log(`\n${passed} verificações das atualizações dos CLIs ${failed ? `com ${failed} FALHAS` : 'ok'}`);
  if (failed) process.exitCode = 1;
})();
