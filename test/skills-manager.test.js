'use strict';
// Skills manager (src/main/skills-manager.js) with a fake CLI: parsing the skills CLI's output,
// the commands built for each change, and what the library sync decides. Run: node test/skills-manager.test.js
// (test/skills-e2e.test.js runs the real CLI in a scratch folder.)
const assert = require('assert');
const path = require('path');
const { TaskRegistry } = require('../src/main/app-tasks');
const { SkillsManager, jsonFrom, parseFind, parseList, parseCheck, frontmatterName, samePath } = require('../src/main/skills-manager');

let passed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

const HOME = process.platform === 'win32' ? 'C:\\Users\\eu' : '/home/eu';
const LIB = path.join(HOME, 'skills-lib');

/** Fake spawnLogged: answers by the first CLI argument; records every call. */
function fakeSpawn(answers) {
  const calls = [];
  const spawn = (o) => {
    calls.push(o);
    const sub = o.args[1];
    const a = typeof answers[sub] === 'function' ? answers[sub](o.args.slice(1)) : answers[sub] || { code: 0, out: '' };
    for (const l of String(a.out || '').split('\n')) if (l.trim()) o.onLine(l, 'out');
    return { kill() {}, done: Promise.resolve({ code: a.code ?? 0, signal: null, error: a.error || null, timedOut: false }) };
  };
  return { spawn, calls };
}

function fakeFs(files) {
  return {
    existsSync: (p) => p === HOME || p === LIB || Object.keys(files).some((f) => f === p || f.startsWith(p + path.sep)),
    readdirSync: (dir) => [...new Set(Object.keys(files).filter((f) => path.dirname(path.dirname(f)) === dir).map((f) => path.basename(path.dirname(f))))]
      .map((name) => ({ name, isDirectory: () => true })),
    readFileSync: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; },
  };
}

function manager(answers, { files = {}, settings = { skillsLibrary: { dir: LIB, agents: ['claude', 'codex'] } } } = {}) {
  const { spawn, calls } = fakeSpawn(answers);
  const sent = [];
  let s = settings;
  const m = new SkillsManager({
    tasks: new TaskRegistry({ flushMs: 0 }), spawnLogged: spawn, home: HOME, cliPath: '/cli.mjs', nodePath: '/node', version: '0.0.0',
    fs: fakeFs(files), getSettings: () => s, saveSettings: (p) => { s = { ...s, ...p }; }, send: (ch, p) => sent.push([ch, p]),
  });
  return { m, calls, sent, settings: () => s };
}

const skillMd = (name) => `---\nname: ${name}\ndescription: x\n---\n\nbody\n`;
const ls = (items) => ({ out: JSON.stringify(items, null, 2) });

test('jsonFrom finds the JSON after the CLI text', () => {
  assert.deepStrictEqual(jsonFrom('│\n◇  Summary\n[\n  {\n    "name": "a"\n  }\n]'), [{ name: 'a' }]);
  assert.deepStrictEqual(jsonFrom('[]'), []);
  assert.strictEqual(jsonFrom('sem json'), null);
});

test('find output becomes results', () => {
  const out = '\x1b[38;5;102mInstall with\x1b[0m npx skills add <owner/repo@skill>\n\n\x1b[38;5;145mwshobson/agents@typescript-advanced-types\x1b[0m \x1b[36m104.2K installs\x1b[0m\n\x1b[38;5;102m└ https://skills.sh/wshobson/agents/typescript-advanced-types\x1b[0m\n\nsentimony/skills@typescript 5.6K installs\n└ https://skills.sh/sentimony/skills/typescript';
  assert.deepStrictEqual(parseFind(out), [
    { source: 'wshobson/agents', skill: 'typescript-advanced-types', installs: '104.2K', url: 'https://skills.sh/wshobson/agents/typescript-advanced-types' },
    { source: 'sentimony/skills', skill: 'typescript', installs: '5.6K', url: 'https://skills.sh/sentimony/skills/typescript' },
  ]);
});

test('add --list output becomes skill names', () => {
  const out = '│\n◇  Found 2 skills\n\n│\n◇  Available Skills\n│\n│    find-skills\n│\n│      Helps users discover\n│      and install skills.\n│    other\n\n│\n└  Use --skill <name> to install specific skills';
  assert.deepStrictEqual(parseList(out), [{ name: 'find-skills', description: 'Helps users discover and install skills.' }, { name: 'other', description: '' }]);
});

test('check output becomes names with updates', () => {
  assert.deepStrictEqual(parseCheck('Checking…\n↑ find-skills has an update\n↑ herdr-core has an update\n\n2 skill(s) can be updated'), ['find-skills', 'herdr-core']);
});

test('front matter name and path comparison', () => {
  assert.strictEqual(frontmatterName(skillMd('alfa')), 'alfa');
  assert.strictEqual(frontmatterName('# sem front matter'), null);
  assert.ok(samePath('C:\\A\\b', 'c:\\a\\B\\', 'win32'));
});

test('every command runs the bundled CLI with telemetry off', async () => {
  const { m, calls } = manager({ ls: ls([]) });
  await m.list('global');
  const c = calls[0];
  assert.strictEqual(c.command, '/node');
  assert.deepStrictEqual(c.args, ['/cli.mjs', 'ls', '-g', '--json']);
  assert.strictEqual(c.env.ELECTRON_RUN_AS_NODE, '1');
  assert.strictEqual(c.env.DISABLE_TELEMETRY, '1');
  assert.strictEqual(c.env.DO_NOT_TRACK, '1');
  assert.strictEqual(c.cwd, HOME);
});

test('list marks the skills that came from the library', async () => {
  const { m } = manager({ ls: ls([
    { name: 'alfa', path: path.join(HOME, '.agents', 'skills', 'alfa'), agents: ['Claude Code'], source: LIB, sourceType: 'local', status: 'tracked' },
    { name: 'find-skills', path: path.join(HOME, '.agents', 'skills', 'find-skills'), agents: ['Codex'], source: 'vercel-labs/skills', sourceType: 'github', status: 'tracked' },
  ]) });
  const list = await m.list('global');
  assert.deepStrictEqual(list.map((s) => [s.name, s.library]), [['alfa', true], ['find-skills', false]]);
});

test('commands of each change', () => {
  const { m } = manager({});
  assert.deepStrictEqual(m.commandFor({ kind: 'install', scope: 'global', source: 'owner/repo', skills: ['a', 'b'], agents: ['claude', 'gemini'] }).args,
    ['add', 'owner/repo', '-g', '-s', 'a', '-s', 'b', '-a', 'claude-code', '-a', 'gemini-cli', '-y', '--json']);
  assert.deepStrictEqual(m.commandFor({ kind: 'update', scope: 'global' }).args, ['update', '-g', '-y']);
  assert.deepStrictEqual(m.commandFor({ kind: 'remove', scope: 'global', skills: ['a'] }).args, ['remove', 'a', '-g', '-a', '*', '-y']);
  const p = m.commandFor({ kind: 'update', scope: 'project', cwd: LIB, skills: ['a'] });
  assert.deepStrictEqual([p.args, p.cwd], [['update', 'a', '-p', '-y'], LIB]);
  assert.match(m.preflight({ kind: 'remove', scope: 'global', skills: ['a'] }).command, /^skills remove a -g -a "\*" -y$/);
});

test('bad input never reaches the CLI', () => {
  const { m } = manager({});
  assert.throws(() => m.commandFor({ kind: 'install', scope: 'global', source: '--all', agents: ['claude'] }), /Origem inválida/);
  assert.throws(() => m.commandFor({ kind: 'install', scope: 'global', source: 'o/r', agents: [] }), /agente/);
  assert.throws(() => m.commandFor({ kind: 'remove', scope: 'global', skills: ['-g'] }), /Nome de skill inválido/);
  assert.throws(() => m.commandFor({ kind: 'remove', scope: 'global', skills: [] }), /Nenhuma skill/);
  assert.throws(() => m.commandFor({ kind: 'remove', scope: 'project', cwd: '/nao/existe', skills: ['a'] }), /pasta do projeto/);
  assert.throws(() => m.commandFor({ kind: 'rm -rf', scope: 'global' }), /desconhecida/);
});

test('a change runs as a task and bumps the revision', async () => {
  const { m, sent } = manager({ add: { out: '[\n{"name":"a","status":"installed"}\n]' } });
  const { taskId, done } = m.run({ kind: 'install', scope: 'global', source: 'o/r', skills: ['a'], agents: ['claude'] });
  const r = await done;
  assert.ok(r.ok);
  const t = m.tasks.get(taskId);
  assert.strictEqual(t.status, 'completed');
  assert.ok(m.tasks.list()[0].output.includes('$ skills add o/r -g -s a -a claude-code -y --json'));
  assert.strictEqual(sent.filter(([ch]) => ch === 'skills:state').pop()[1].rev, 1);
});

test('a JSON "failed" entry fails the task even with exit code 0', async () => {
  const { m } = manager({ add: { out: '[\n{"status":"failed","error":"Local path does not exist"}\n]' } });
  const { taskId, done } = m.run({ kind: 'install', scope: 'global', source: 'o/r', agents: ['claude'] });
  assert.strictEqual((await done).ok, false);
  assert.strictEqual(m.tasks.get(taskId).status, 'failed');
  assert.match(m.tasks.get(taskId).summary, /Local path does not exist/);
});

test('library sync: installs new and changed, removes gone, skips name conflicts', async () => {
  const files = {
    [path.join(LIB, 'alfa', 'SKILL.md')]: skillMd('alfa'),
    [path.join(LIB, 'pasta-beta', 'SKILL.md')]: skillMd('beta'),
    [path.join(LIB, 'find-skills', 'SKILL.md')]: skillMd('find-skills'),
    [path.join(LIB, 'sem-skill', 'README.md')]: 'x',
  };
  const installed = [
    { name: 'alfa', path: path.join(HOME, '.agents', 'skills', 'alfa'), source: LIB, sourceType: 'local', status: 'tracked' },
    { name: 'velha', path: path.join(HOME, '.agents', 'skills', 'velha'), source: LIB, sourceType: 'local', status: 'tracked' },
    { name: 'find-skills', path: path.join(HOME, '.agents', 'skills', 'find-skills'), source: 'vercel-labs/skills', sourceType: 'github', status: 'tracked' },
    { name: 'outra', path: path.join(HOME, '.agents', 'skills', 'outra'), source: path.join(HOME, 'x'), sourceType: 'local', status: 'tracked' },
  ];
  const { m, calls } = manager({ ls: ls(installed), add: { out: '[]' }, remove: { out: 'Done' } }, { files });
  await m.syncLibrary('startup').done;
  const cmds = calls.map((c) => c.args.slice(1));
  assert.deepStrictEqual(cmds[0], ['ls', '-g', '--json']);
  assert.deepStrictEqual(cmds[1], ['add', LIB, '-g', '-s', 'alfa', '-s', 'beta', '-a', 'claude-code', '-a', 'codex', '-y', '--json']);
  assert.deepStrictEqual(cmds[2], ['remove', 'velha', '-g', '-a', '*', '-y']);
  assert.strictEqual(cmds.length, 3);
  assert.deepStrictEqual([m.lastSync.added, m.lastSync.removed, m.lastSync.conflicts], [['alfa', 'beta'], ['velha'], ['find-skills']]);
  assert.strictEqual(m.lastSync.status, 'warning');
});

test('library sync: a missing folder changes nothing; no library, no task', async () => {
  const { m, calls } = manager({ ls: ls([]) }, { settings: { skillsLibrary: { dir: path.join(HOME, 'sumiu') } } });
  await m.syncLibrary().done;
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(m.lastSync.status, 'failed');
  assert.match(m.lastSync.summary, /Nada foi alterado/);
  const none = manager({}, { settings: {} });
  assert.strictEqual(none.m.syncLibrary(), null);
});

test('library agents default to the detected CLIs', async () => {
  const { m } = manager({}, { settings: { skillsLibrary: { dir: LIB } } });
  m.getProviders = async () => ({ claude: { installed: true }, codex: { installed: false }, gemini: { installed: true } });
  assert.deepStrictEqual(await m.libraryAgents(m.libraryConfig()), ['claude', 'gemini']);
});

test('configureLibrary validates and saves', () => {
  const { m, settings } = manager({}, { settings: {} });
  assert.throws(() => m.configureLibrary({ dir: 'relativa' }), /Pasta inválida/);
  assert.throws(() => m.configureLibrary({ agents: ['cursor'] }), /agente/);
  m.configureLibrary({ dir: LIB, agents: ['codex', 'codex'], syncOnStartup: false });
  assert.deepStrictEqual(settings().skillsLibrary, { dir: LIB, agents: ['codex'], syncOnStartup: false });
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
  }
  console.log(`${passed}/${queue.length} skills-manager tests passed`);
})();
