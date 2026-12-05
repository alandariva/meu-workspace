'use strict';
// "Descartar alterações" (src/main/git-discard.js) against real temporary repositories: the
// changes go to git's stash and "Desfazer" brings them back exactly.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const gitDiscard = require('../src/main/git-discard');
const gitService = require('../src/main/git-service');

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-discard-'));
// The tests must not depend on (nor change) the user's git configuration.
const emptyConfig = path.join(tmp, 'gitconfig');
fs.writeFileSync(emptyConfig, '');
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = tmp;
process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = 't';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = 't@example.com';

const run = (cwd, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' }).toString();
const put = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const read = (root, rel) => (fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), 'utf8') : null);
const repo = (name) => { const dir = path.join(tmp, name); fs.mkdirSync(dir); run(dir, 'init', '-q', '-b', 'main'); return dir; };
const stashList = (dir) => run(dir, 'stash', 'list', '--format=%H %s').trim().split('\n').filter(Boolean);
const pending = async (cwd) => (await gitService.status(cwd)).files.map((f) => f.path).sort();

(async () => {
  console.log('git-discard');
  const dir = repo('repo');
  put(dir, 'a.txt', 'a\n');
  put(dir, 'gone.txt', 'gone\n');
  put(dir, 'old.txt', 'old\n');
  put(dir, 'sub/b.txt', 'b\n');
  put(dir, '.gitignore', '.env\n');
  run(dir, 'add', '-A');
  run(dir, 'commit', '-qm', 'first');

  // Every kind of change: modified, removed, renamed and added (staged), new, and an ignored file.
  const dirty = () => {
    put(dir, 'a.txt', 'a changed\n');
    fs.rmSync(path.join(dir, 'gone.txt'));
    run(dir, 'mv', 'old.txt', 'renamed.txt');
    put(dir, 'staged.txt', 'staged\n');
    run(dir, 'add', 'staged.txt');
    put(dir, 'sub/new.txt', 'new\n');
    put(dir, '.env', 'SECRET=1\n');
  };
  dirty();
  let made = null;

  await test('whole repository: back to the last commit, the changes kept in the stash', async () => {
    const r = await gitDiscard.discard(dir, { wholeRepo: true });
    made = r.stash;
    assert.match(r.stash, /^[0-9a-f]{40}/);
    assert.deepStrictEqual(await pending(dir), []);
    assert.deepStrictEqual([read(dir, 'a.txt'), read(dir, 'gone.txt'), read(dir, 'old.txt'), read(dir, 'renamed.txt'), read(dir, 'staged.txt'), read(dir, 'sub/new.txt')], ['a\n', 'gone\n', 'old\n', null, null, null]);
    assert.strictEqual(read(dir, '.env'), 'SECRET=1\n', 'ignored files are not touched');
    const list = stashList(dir);
    assert.strictEqual(list.length, 1);
    assert.ok(list[0].startsWith(r.stash) && list[0].includes(gitDiscard.LABEL));
  });

  await test('undo brings everything back, what was staged still staged', async () => {
    await gitDiscard.undoDiscard(dir, made);
    assert.deepStrictEqual([read(dir, 'a.txt'), read(dir, 'gone.txt'), read(dir, 'renamed.txt'), read(dir, 'staged.txt'), read(dir, 'sub/new.txt')], ['a changed\n', null, 'old\n', 'staged\n', 'new\n']);
    const staged = run(dir, 'diff', '--cached', '--name-status', '-M').trim().split('\n').sort();
    assert.deepStrictEqual(staged, ['A\tstaged.txt', 'R100\told.txt\trenamed.txt']);
    assert.deepStrictEqual(stashList(dir), []);
  });

  await test('the new files can stay', async () => {
    const r = await gitDiscard.discard(dir, { wholeRepo: true, untracked: false });
    assert.strictEqual(read(dir, 'a.txt'), 'a\n');
    assert.strictEqual(read(dir, 'staged.txt'), null, 'a staged new file is in the index: it goes');
    assert.strictEqual(read(dir, 'sub/new.txt'), 'new\n');
    assert.deepStrictEqual(await pending(dir), ['sub/new.txt']);
    await gitDiscard.undoDiscard(dir, r.stash);
    assert.strictEqual(read(dir, 'a.txt'), 'a changed\n');
  });

  await test('from a subfolder: only that folder, unless the whole repository is asked for', async () => {
    put(dir, 'sub/b.txt', 'b changed\n');
    const r = await gitDiscard.discard(path.join(dir, 'sub'));
    assert.deepStrictEqual([read(dir, 'sub/b.txt'), read(dir, 'sub/new.txt')], ['b\n', null]);
    assert.strictEqual(read(dir, 'a.txt'), 'a changed\n', 'outside the folder: untouched');
    assert.ok(stashList(dir)[0].includes('(pasta sub/)'));
    await gitDiscard.undoDiscard(dir, r.stash);
    assert.deepStrictEqual([read(dir, 'sub/b.txt'), read(dir, 'sub/new.txt')], ['b changed\n', 'new\n']);
  });

  await test('undo finds its stash below a newer one of the user, and leaves that one alone', async () => {
    const r = await gitDiscard.discard(dir, { wholeRepo: true });
    put(dir, 'a.txt', 'mine\n');
    run(dir, 'stash', 'push', '-q', '-m', 'mine');
    await gitDiscard.undoDiscard(dir, r.stash);
    assert.strictEqual(read(dir, 'a.txt'), 'a changed\n');
    const list = stashList(dir);
    assert.strictEqual(list.length, 1);
    assert.match(list[0], /mine$/);
    run(dir, 'stash', 'drop', '-q');
  });

  await test('nothing to discard: no stash', async () => {
    const clean = repo('clean');
    put(clean, 'x.txt', 'x\n');
    run(clean, 'add', '-A');
    run(clean, 'commit', '-qm', 'x');
    const r = await gitDiscard.discard(clean, { wholeRepo: true });
    assert.strictEqual(r.stash, null);
    assert.deepStrictEqual(stashList(clean), []);
  });

  await test('conflicts, a repository without commits and a folder outside git are explained', async () => {
    const conf = repo('conflict');
    put(conf, 'c.txt', 'base\n'); run(conf, 'add', '-A'); run(conf, 'commit', '-qm', 'base');
    run(conf, 'checkout', '-qb', 'other'); put(conf, 'c.txt', 'other\n'); run(conf, 'commit', '-qam', 'other');
    run(conf, 'checkout', '-q', 'main'); put(conf, 'c.txt', 'main\n'); run(conf, 'commit', '-qam', 'main');
    try { run(conf, 'merge', 'other'); } catch { /* the conflict */ }
    await assert.rejects(gitDiscard.discard(conf, { wholeRepo: true }), /conflito/);
    const unborn = repo('unborn');
    put(unborn, 'u.txt', 'u\n');
    await assert.rejects(gitDiscard.discard(unborn, { wholeRepo: true }), /nenhum commit/);
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    await assert.rejects(gitDiscard.discard(plain), /não está num repositório/);
  });

  await test('undo refuses a stash that is gone or is not a stash id', async () => {
    await assert.rejects(gitDiscard.undoDiscard(dir, 'a'.repeat(40)), /não estão mais no stash/);
    await assert.rejects(gitDiscard.undoDiscard(dir, 'stash@{0}; rm -rf'), /Stash inválido/);
  });

  console.log(`  ${passed} ok\n`);
  fs.rmSync(tmp, { recursive: true, force: true });
})();
