'use strict';
// Worktrees for new sessions (src/main/git-worktree.js), against real temporary repositories.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const wt = require('../src/main/git-worktree');

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
};

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mw-wt-')));
// The tests must not depend on (nor change) the user's git configuration.
const emptyConfig = path.join(tmp, 'gitconfig');
fs.writeFileSync(emptyConfig, '[user]\n  name = t\n  email = t@example.com\n[core]\n  autocrlf = false\n');
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = tmp;

const run = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
const put = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const same = (a, b) => assert.strictEqual(path.resolve(a).toLowerCase(), path.resolve(b).toLowerCase());

(async () => {
  console.log('git-worktree');

  await test('parses git worktree list --porcelain', () => {
    const list = wt.parseWorktreeList('worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /r.worktrees/x\nHEAD def\ndetached\n\nworktree /b\nbare\n');
    assert.deepStrictEqual(list.map((w) => [w.branch, w.detached, w.bare]), [['main', false, false], [null, true, false], [null, false, true]]);
  });

  await test('a branch becomes one folder name', () => {
    assert.strictEqual(wt.folderNameFor('claude/20261204-0143'), 'claude-20261204-0143');
    assert.strictEqual(wt.folderNameFor('feat: a b'), 'feat-a-b');
    assert.strictEqual(wt.folderNameFor('///'), 'worktree');
  });

  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  await test('outside git there is no worktree to offer', async () => {
    assert.deepStrictEqual(await wt.info(plain), { repo: false });
    await assert.rejects(wt.create({ cwd: plain, branch: 'x' }), /não está num repositório/);
  });

  const empty = path.join(tmp, 'empty');
  fs.mkdirSync(empty);
  run(empty, 'init', '-q', '-b', 'main');
  await test('a repository without commits is reported and refused', async () => {
    const i = await wt.info(empty);
    assert.strictEqual(i.repo, true);
    assert.strictEqual(i.unborn, true);
    await assert.rejects(wt.create({ cwd: empty, branch: 'x' }), /primeiro commit/);
  });

  const repo = path.join(tmp, 'proj');
  fs.mkdirSync(repo);
  run(repo, 'init', '-q', '-b', 'main');
  put(repo, 'a.txt', 'a\n');
  put(repo, 'src/b.txt', 'b\n');
  run(repo, 'add', '-A');
  run(repo, 'commit', '-qm', 'first');
  run(repo, 'branch', 'other');

  await test('info lists the branches and where worktrees go', async () => {
    const i = await wt.info(repo);
    assert.strictEqual(i.branch, 'main');
    assert.strictEqual(i.linked, false);
    same(i.home, path.join(tmp, 'proj.worktrees'));
    assert.deepStrictEqual(i.branches.map((b) => b.name).sort(), ['main', 'other']);
    assert.ok(i.branches.find((b) => b.name === 'main').inUse);
    assert.ok(!i.branches.find((b) => b.name === 'other').inUse);
  });

  await test('invalid names and bases are refused before touching anything', async () => {
    await assert.rejects(wt.create({ cwd: repo, branch: 'a..b' }), /inválido/);
    await assert.rejects(wt.create({ cwd: repo, branch: '-x' }), /inválido/);
    await assert.rejects(wt.create({ cwd: repo, branch: 'ok', base: 'nope' }), /não encontrada/);
    await assert.rejects(wt.create({ cwd: repo, branch: 'main' }), /já está em uso/);
    assert.ok(!fs.existsSync(path.join(tmp, 'proj.worktrees')));
  });

  let made;
  await test('creates a new branch beside the repository, keeping the subfolder', async () => {
    made = await wt.create({ cwd: path.join(repo, 'src'), branch: 'claude/1' });
    same(made.path, path.join(tmp, 'proj.worktrees', 'claude-1'));
    assert.strictEqual(made.cwd, path.join(made.path, 'src'));
    same(made.repo, repo);
    assert.strictEqual(made.newBranch, true);
    assert.strictEqual(made.base, 'main');
    assert.strictEqual(fs.readFileSync(path.join(made.cwd, 'b.txt'), 'utf8'), 'b\n');
    assert.strictEqual(run(made.path, 'symbolic-ref', '--short', 'HEAD').trim(), 'claude/1');
    // From inside the worktree, the next one still goes beside the main repository.
    const i = await wt.info(made.path);
    assert.strictEqual(i.linked, true);
    same(i.main, repo);
    assert.ok(i.branches.find((b) => b.name === 'claude/1').inUse);
  });

  await test('an existing branch is checked out, and a taken folder name gets a suffix', async () => {
    fs.mkdirSync(path.join(tmp, 'proj.worktrees', 'other'));
    const w = await wt.create({ cwd: repo, branch: 'other', base: 'ignored-for-existing' }).catch((e) => e);
    // the base is only checked for new branches
    assert.ok(!(w instanceof Error), w.message);
    same(w.path, path.join(tmp, 'proj.worktrees', 'other-2'));
    assert.strictEqual(w.newBranch, false);
    assert.strictEqual(w.base, null);
    assert.deepStrictEqual(await wt.remove({ path: w.path, repo }), { removed: true });
  });

  await test('a worktree with changes is kept unless forced', async () => {
    put(made.path, 'new.txt', 'x\n');
    assert.strictEqual(await wt.dirty(made.path), true); // what main.js asks before stopping anything
    assert.deepStrictEqual(await wt.remove({ path: made.path, repo }), { removed: false, dirty: true });
    assert.ok(fs.existsSync(made.path));
    assert.deepStrictEqual(await wt.remove({ path: made.path, repo, force: true }), { removed: true });
    assert.ok(!fs.existsSync(made.path));
    // the branch and its commits stay
    assert.ok(run(repo, 'branch', '--list', 'claude/1').includes('claude/1'));
  });

  await test('new files count even when git is set not to show them', async () => {
    run(repo, 'config', 'status.showUntrackedFiles', 'no');
    const w = await wt.create({ cwd: repo, branch: 'hidden' });
    put(w.path, 'new.txt', 'x\n');
    assert.strictEqual(await wt.dirty(w.path), true);
    assert.deepStrictEqual(await wt.remove({ path: w.path, repo }), { removed: false, dirty: true });
    assert.ok(fs.existsSync(path.join(w.path, 'new.txt')));
    fs.rmSync(path.join(w.path, 'new.txt'));
    assert.deepStrictEqual(await wt.remove({ path: w.path, repo }), { removed: true });
    run(repo, 'config', '--unset', 'status.showUntrackedFiles');
  });

  await test('never removes the main folder; a folder already gone is just pruned', async () => {
    await assert.rejects(wt.remove({ path: repo, repo }), /não é um worktree/);
    const w = await wt.create({ cwd: repo, branch: 'gone' });
    fs.rmSync(w.path, { recursive: true, force: true });
    assert.deepStrictEqual(await wt.remove({ path: w.path, repo }), { removed: true, missing: true });
    assert.ok(!run(repo, 'worktree', 'list').includes('gone'));
  });

  await test('discard undoes a creation, new branch included', async () => {
    const w = await wt.create({ cwd: repo, branch: 'tmp-x', base: 'other' });
    await wt.discard(w);
    assert.ok(!fs.existsSync(w.path));
    assert.strictEqual(run(repo, 'branch', '--list', 'tmp-x').trim(), '');
    // only the folder this test made by hand is left there
    assert.deepStrictEqual(fs.readdirSync(path.join(tmp, 'proj.worktrees')), ['other']);
    fs.rmdirSync(path.join(tmp, 'proj.worktrees', 'other'));
    await wt.remove({ path: path.join(tmp, 'proj.worktrees', 'nothing'), repo });
    assert.ok(!fs.existsSync(path.join(tmp, 'proj.worktrees')), 'the empty worktrees folder goes too');
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${passed} ok`);
})();
