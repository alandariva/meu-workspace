'use strict';
// End to end with the real skills CLI (node_modules/skills), in a scratch home folder: the library
// sync installs, updates, removes and skips name conflicts. Needs no network.
// Run: node test/skills-e2e.test.js   (not part of npm run check: it spawns the CLI several times)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TaskRegistry } = require('../src/main/app-tasks');
const { spawnLogged } = require('../src/main/providers/base');
const { SkillsManager } = require('../src/main/skills-manager');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-skills-'));
const home = path.join(root, 'home');
const lib = path.join(root, 'lib');
fs.mkdirSync(home, { recursive: true });
const skill = (dir, name, body) => { fs.mkdirSync(path.join(dir, name), { recursive: true }); fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: teste ${name}\n---\n\n${body}\n`); };
skill(lib, 'alfa', 'v1');
skill(lib, 'beta', 'v1');

let settings = { skillsLibrary: { dir: lib, agents: ['claude', 'codex'] } };
const tasks = new TaskRegistry({ flushMs: 0 });
const m = new SkillsManager({
  tasks, spawnLogged, home, env: { USERPROFILE: home, HOME: home },
  getSettings: () => settings, saveSettings: (p) => { settings = { ...settings, ...p }; },
});
const read = (...p) => fs.readFileSync(path.join(home, ...p), 'utf8');
const exists = (...p) => fs.existsSync(path.join(home, ...p));
const lastTask = () => tasks.list().pop();

(async () => {
  try {
    await m.syncLibrary('startup').done;
    assert.strictEqual(lastTask().status, 'completed', lastTask().output);
    assert.ok(read('.claude', 'skills', 'alfa', 'SKILL.md').includes('v1'));
    assert.ok(exists('.agents', 'skills', 'beta', 'SKILL.md'));
    let list = await m.list('global');
    assert.deepStrictEqual(list.filter((s) => s.library).map((s) => s.name).sort(), ['alfa', 'beta']);
    console.log('  ok  first sync installs the library');

    skill(lib, 'alfa', 'v2');
    fs.rmSync(path.join(lib, 'beta'), { recursive: true });
    await m.syncLibrary().done;
    assert.ok(read('.claude', 'skills', 'alfa', 'SKILL.md').includes('v2'));
    assert.ok(!exists('.agents', 'skills', 'beta'), 'beta should be gone');
    assert.ok(!exists('.claude', 'skills', 'beta'), 'beta link should be gone');
    assert.deepStrictEqual(m.lastSync.removed, ['beta']);
    console.log('  ok  edits reach the agents and deleted skills are removed');

    // A skill installed from somewhere else with a library name is left alone.
    const other = path.join(root, 'other');
    skill(other, 'gama', 'de fora');
    const r = await m.run({ kind: 'install', scope: 'global', source: other, skills: ['gama'], agents: ['claude'] }).done;
    assert.ok(r.ok, lastTask().output);
    skill(lib, 'gama', 'da biblioteca');
    await m.syncLibrary().done;
    assert.ok(read('.claude', 'skills', 'gama', 'SKILL.md').includes('de fora'));
    assert.deepStrictEqual(m.lastSync.conflicts, ['gama']);
    console.log('  ok  name conflicts are skipped');

    // A missing library folder changes nothing.
    settings.skillsLibrary.dir = path.join(root, 'nao-existe');
    await m.syncLibrary().done;
    assert.strictEqual(lastTask().status, 'failed');
    assert.ok(exists('.claude', 'skills', 'alfa'));
    console.log('  ok  a missing library folder removes nothing');

    const rm = await m.run({ kind: 'remove', scope: 'global', skills: ['gama'] }).done;
    assert.ok(rm.ok);
    assert.ok(!exists('.agents', 'skills', 'gama') && !exists('.claude', 'skills', 'gama'));
    console.log('  ok  remove takes the skill out of every agent');
  } catch (e) {
    console.error('  FAIL', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})();
