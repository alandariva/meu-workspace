'use strict';
// Uncommitted changes read from git (src/main/git-service.js), against real temporary repositories.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const gitService = require('../src/main/git-service');

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-git-'));
// The tests must not depend on (nor change) the user's git configuration.
const emptyConfig = path.join(tmp, 'gitconfig');
fs.writeFileSync(emptyConfig, '');
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = tmp;

const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' }).toString();
const put = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const lines = (n, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join('\n') + '\n';
const repo = (name) => { const dir = path.join(tmp, name); fs.mkdirSync(dir); run(dir, 'init', '-q', '-b', 'main'); return dir; };
const byPath = (st) => Object.fromEntries(st.files.map((f) => [f.path, f]));

(async () => {
  console.log('git-service');
  await test('a folder outside git, or missing, is not a repository', async () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    assert.deepStrictEqual(await gitService.status(plain), { repo: false });
    assert.deepStrictEqual(await gitService.status(path.join(tmp, 'nope')), { repo: false });
  });

  const dir = repo('repo');
  put(dir, 'src/main.js', lines(20));
  put(dir, 'src/old name.js', lines(30, 'keep'));
  put(dir, 'gone.txt', lines(4));
  put(dir, 'sub/inner.txt', 'a\nb\n');
  put(dir, 'eol.txt', 'x\ny\n');
  run(dir, 'add', '-A');
  run(dir, 'commit', '-qm', 'first');

  await test('a clean repository has no files', async () => {
    const st = await gitService.status(dir);
    assert.strictEqual(st.repo, true);
    assert.strictEqual(st.branch, 'main');
    assert.deepStrictEqual(st.files, []);
  });

  put(dir, 'src/main.js', lines(18) + 'new a\nnew b\nnew c\n');
  run(dir, 'mv', 'src/old name.js', 'src/ação nova.js');
  fs.rmSync(path.join(dir, 'gone.txt'));
  put(dir, 'sub/untracked file.txt', 'one\ntwo\nthree');
  put(dir, 'sub/blob.bin', Buffer.from([1, 0, 2, 0]));
  put(dir, 'eol.txt', 'x\r\ny\r\n');

  await test('modified, renamed, removed and new files with their line counts', async () => {
    const f = byPath(await gitService.status(dir));
    assert.deepStrictEqual([f['src/main.js'].status, f['src/main.js'].added, f['src/main.js'].deleted], ['modified', 3, 2]);
    assert.deepStrictEqual([f['src/ação nova.js'].status, f['src/ação nova.js'].from], ['renamed', 'src/old name.js']);
    assert.deepStrictEqual([f['gone.txt'].status, f['gone.txt'].deleted], ['deleted', 4]);
    assert.deepStrictEqual([f['sub/untracked file.txt'].status, f['sub/untracked file.txt'].added, f['sub/untracked file.txt'].untracked], ['new', 3, true]);
    assert.strictEqual(f['src/main.js'].untracked, undefined);
    assert.strictEqual(f['sub/blob.bin'].binary, true);
  });

  await test('from a subfolder: paths from the repository root, and the folder as prefix', async () => {
    const st = await gitService.status(path.join(dir, 'sub'));
    assert.strictEqual(st.prefix, 'sub/');
    assert.ok(st.files[0].path.startsWith('sub/'), 'the folder\'s files come first');
    assert.ok(byPath(st)['src/main.js']);
  });

  await test('reading never writes to the index', async () => {
    const index = path.join(dir, '.git', 'index');
    const before = fs.readFileSync(index);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, 'sub/inner.txt'), later, later); // a stale stat cache invites a refresh
    await gitService.status(dir);
    await gitService.diff(dir, 'src/main.js');
    assert.ok(before.equals(fs.readFileSync(index)));
  });

  await test('diff: both sides, renamed from its old name, new and removed files', async () => {
    const mod = await gitService.diff(dir, 'src/main.js');
    assert.ok(mod.original.includes('line 19') && mod.modified.includes('new c') && mod.exists);
    const ren = await gitService.diff(path.join(dir, 'sub'), 'src/ação nova.js', 'src/old name.js');
    assert.strictEqual(ren.original, ren.modified);
    const created = await gitService.diff(dir, 'sub/untracked file.txt');
    assert.deepStrictEqual([created.original, created.modified], ['', 'one\ntwo\nthree']);
    const removed = await gitService.diff(dir, 'gone.txt');
    assert.deepStrictEqual([removed.modified, removed.exists], ['', false]);
    assert.strictEqual((await gitService.diff(dir, 'sub/blob.bin')).unavailable, 'binary');
    assert.strictEqual((await gitService.diff(dir, 'eol.txt')).eolOnly, true);
  });

  await test('diff refuses paths outside the repository', async () => {
    await assert.rejects(gitService.diff(dir, '../gitconfig'), /fora do reposit/);
    await assert.rejects(gitService.diff(dir, 'src/main.js', '../gitconfig'), /fora do reposit/);
  });

  await test('a repository before its first commit', async () => {
    const fresh = repo('fresh');
    put(fresh, 'staged.txt', 'a\nb\n');
    put(fresh, 'loose.txt', 'c\n');
    run(fresh, 'add', 'staged.txt');
    const st = await gitService.status(fresh);
    assert.strictEqual(st.unborn, true);
    const f = byPath(st);
    assert.deepStrictEqual([f['staged.txt'].status, f['staged.txt'].added, f['loose.txt'].added], ['new', 2, 1]);
    assert.strictEqual((await gitService.diff(fresh, 'staged.txt')).original, '');
  });

  await test('a linked worktree is told apart from the main folder', async () => {
    assert.strictEqual((await gitService.status(path.join(dir, 'sub'))).worktree, null);
    const wt = path.join(tmp, 'feature-wt');
    run(dir, 'worktree', 'add', '-q', '-b', 'feature/x', wt);
    for (const folder of [wt, path.join(wt, 'sub')]) {
      const st = await gitService.status(folder);
      assert.deepStrictEqual([st.worktree?.name, st.branch], ['feature-wt', 'feature/x']);
      assert.strictEqual(fs.realpathSync.native(st.worktree.main).toLowerCase(), fs.realpathSync.native(dir).toLowerCase());
    }
  });

  await test('merge conflicts are reported as such', async () => {
    const c = repo('conflict');
    put(c, 'f.txt', 'base\n');
    run(c, 'add', '-A'); run(c, 'commit', '-qm', 'base');
    run(c, 'checkout', '-qb', 'other'); put(c, 'f.txt', 'theirs\n'); run(c, 'commit', '-qam', 'theirs');
    run(c, 'checkout', '-q', 'main'); put(c, 'f.txt', 'ours\n'); run(c, 'commit', '-qam', 'ours');
    assert.throws(() => run(c, 'merge', 'other'));
    assert.strictEqual(byPath(await gitService.status(c))['f.txt'].status, 'conflict');
    assert.ok((await gitService.diff(c, 'f.txt')).modified.includes('<<<<<<<'));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${passed} passed`);
})();
