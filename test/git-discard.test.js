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

  await test('a file moved into or out of the folder goes back whole, and undo brings the move back', async () => {
    const r = repo('moves');
    put(r, 'out.txt', 'fora\nlinha\n'); put(r, 'sub/in.txt', 'dentro\noutra\n'); put(r, 'sub/k.txt', 'k\n'); put(r, 'other.txt', 'o\n');
    run(r, 'add', '-A'); run(r, 'commit', '-qm', 'x');
    for (const untracked of [true, false]) {
      run(r, 'mv', 'out.txt', 'sub/out.txt');
      run(r, 'mv', 'sub/in.txt', 'in.txt');
      put(r, 'other.txt', 'changed\n');
      const d = await gitDiscard.discard(path.join(r, 'sub'), { untracked });
      assert.deepStrictEqual(await pending(r), ['other.txt']); // outside the folder: stays
      assert.strictEqual(read(r, 'out.txt'), 'fora\nlinha\n');
      assert.strictEqual(read(r, 'sub/in.txt'), 'dentro\noutra\n');
      await gitDiscard.undoDiscard(path.join(r, 'sub'), d.stash);
      assert.strictEqual(read(r, 'sub/out.txt'), 'fora\nlinha\n');
      assert.strictEqual(read(r, 'in.txt'), 'dentro\noutra\n');
      assert.strictEqual(read(r, 'out.txt'), null);
      assert.strictEqual(read(r, 'sub/in.txt'), null);
      run(r, 'reset', '-q', '--hard'); run(r, 'clean', '-fdq');
    }
  });

  await test('undo from a subfolder: the index is as it was, inside and outside the folder', async () => {
    const r = repo('index');
    const sub = path.join(r, 'sub');
    const status = () => run(r, 'status', '--porcelain', '-uall');
    const content = () => run(r, 'diff', '--cached', '--no-renames') + run(r, 'diff', '--no-renames');
    put(r, 'out.txt', 'fora\nlinha\n'); put(r, 'sub/in.txt', 'dentro\noutra\n'); put(r, 'sub/k.txt', 'k\n'); put(r, 'sub/del.txt', 'd\n'); put(r, 'other.txt', 'o\n');
    run(r, 'add', '-A'); run(r, 'commit', '-qm', 'x');
    const cases = {
      moved: () => { run(r, 'mv', 'out.txt', 'sub/out.txt'); run(r, 'mv', 'sub/in.txt', 'in.txt'); },
      'staged, then changed again': () => { put(r, 'sub/k.txt', 'k2\n'); run(r, 'add', 'sub/k.txt'); put(r, 'sub/k.txt', 'k3\n'); },
      'removed, added and new': () => { run(r, 'rm', '-q', 'sub/del.txt'); put(r, 'sub/ação.txt', 'a\n'); run(r, 'add', 'sub/ação.txt'); put(r, 'sub/novo.txt', 'n\n'); },
    };
    cases.all = () => Object.entries(cases).forEach(([name, change]) => { if (name !== 'all') change(); });
    for (const [name, change] of Object.entries(cases)) {
      for (const outside of [false, true]) {
        change();
        if (outside) { put(r, 'other.txt', 'o2\n'); run(r, 'add', 'other.txt'); put(r, 'other.txt', 'o3\n'); }
        const before = [status(), content()];
        const d = await gitDiscard.discard(sub);
        assert.strictEqual(status(), outside ? 'MM other.txt\n' : '', name);
        await gitDiscard.undoDiscard(sub, d.stash);
        assert.deepStrictEqual([status(), content()], before, `${name}${outside ? ', something staged outside' : ''}`);
        assert.deepStrictEqual(stashList(r), []);
        run(r, 'reset', '-q', '--hard'); run(r, 'clean', '-fdq');
      }
    }
  });

  await test('undo keeps what was staged or committed after the discard', async () => {
    const r = repo('later');
    put(r, 'sub/k.txt', 'k\n'); put(r, 'a.txt', 'a\n'); put(r, 'b.txt', 'b\n');
    run(r, 'add', '-A'); run(r, 'commit', '-qm', 'x');
    put(r, 'sub/k.txt', 'k2\n'); put(r, 'a.txt', 'a2\n'); run(r, 'add', '-A');
    const d = await gitDiscard.discard(path.join(r, 'sub'));
    run(r, 'commit', '-qm', 'a2'); // what was staged outside the folder
    put(r, 'b.txt', 'b2\n'); run(r, 'add', 'b.txt');
    await gitDiscard.undoDiscard(path.join(r, 'sub'), d.stash);
    assert.strictEqual(run(r, 'status', '--porcelain'), 'M  b.txt\nM  sub/k.txt\n');
    // The same lines changed since: told as a conflict, and the stash stays.
    const again = await gitDiscard.discard(path.join(r, 'sub'));
    put(r, 'sub/k.txt', 'k9\n'); run(r, 'add', 'sub/k.txt'); run(r, 'commit', '-qm', 'k9');
    await assert.rejects(gitDiscard.undoDiscard(path.join(r, 'sub'), again.stash), /conflitos.*continuam guardadas/);
    assert.strictEqual(stashList(r).length, 1);
  });

  await test('every file of the folder removed with git rm: they come back', async () => {
    const r = repo('removed');
    put(r, 'sub/a.txt', 'a\n'); put(r, 'r.txt', 'r\n');
    run(r, 'add', '-A'); run(r, 'commit', '-qm', 'x');
    run(r, 'rm', '-rq', 'sub');
    fs.mkdirSync(path.join(r, 'sub'), { recursive: true });
    const d = await gitDiscard.discard(path.join(r, 'sub'));
    assert.strictEqual(read(r, 'sub/a.txt'), 'a\n');
    await gitDiscard.undoDiscard(path.join(r, 'sub'), d.stash);
    assert.strictEqual(read(r, 'sub/a.txt'), null);
  });

  await test('a folder with only new files: it stays (empty), and undo works even if it is gone', async () => {
    const r = repo('newfolder');
    put(r, 'k.txt', 'k\n'); run(r, 'add', '-A'); run(r, 'commit', '-qm', 'x');
    for (const gone of [false, true]) {
      put(r, 'novo/sub/x.txt', 'x\n');
      const cwd = path.join(r, 'novo', 'sub');
      const d = await gitDiscard.discard(cwd);
      assert.deepStrictEqual(fs.readdirSync(cwd), []);
      if (gone) fs.rmSync(path.join(r, 'novo'), { recursive: true });
      await gitDiscard.undoDiscard(cwd, d.stash);
      assert.strictEqual(read(r, 'novo/sub/x.txt'), 'x\n');
    }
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
