'use strict';
// Git worktrees for new sessions: the session works in its own checkout (a branch of its own, in a
// folder beside the repository), so it never touches the files of the main folder nor of other
// sessions. Unlike git-service.js this module writes: `git worktree add` / `remove`, only when
// asked (creating a session in a worktree, deleting the session with its worktree).
//
// Layout: <repo parent>/<repo name>.worktrees/<branch as a folder name>. Beside the repository (not
// inside it) so test runners, watchers and builds of the main folder never see a second copy of the
// sources, and on the same drive, which keeps the checkout fast.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { locate, env } = require('./git-service');

const TIMEOUT_MS = 5 * 60 * 1000; // a checkout of a large repository (and its post-checkout hook) takes time
const QUICK_MS = 20000;

/** Runs git in `cwd`; resolves stdout as text. A failure carries git's own message. */
function git(cwd, args, timeout = QUICK_MS) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, env: env(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const text = String(stderr || '').trim();
      const e = new Error(err.killed ? 'O git demorou demais para responder.' : text.replace(/^(fatal|error): /gm, '').split('\n')[0] || err.message);
      e.code = err.code;
      e.stderr = text;
      reject(e);
    });
  });
}
const succeeds = (cwd, args) => git(cwd, args).then(() => true, () => false);

/** `git worktree list --porcelain` → [{ path, branch (short name) | null, detached, bare }]. */
function parseWorktreeList(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) { cur = { path: path.resolve(line.slice(9)), branch: null, detached: false, bare: false }; out.push(cur); }
    else if (!cur) continue;
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'detached') cur.detached = true;
    else if (line === 'bare') cur.bare = true;
  }
  return out;
}

/** A branch name as one folder name: separators and characters Windows refuses become '-'. */
function folderNameFor(branch) {
  const s = String(branch).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').replace(/-{2,}/g, '-');
  return s.slice(0, 80) || 'worktree';
}

/** Where the worktrees of the repository whose main folder is `main` live. */
const worktreesHome = (main) => path.join(path.dirname(main), `${path.basename(main)}.worktrees`);

/**
 * What the "Nova sessão" dialog needs to offer a worktree for `cwd`: { repo: false } outside git,
 * else { repo: true, root, prefix, main, home, branch, detached, unborn, linked, branches }.
 * branches: local branches, most recent first, with inUse when a worktree has it checked out.
 */
async function info(cwd) {
  const at = cwd ? await locate(cwd) : null;
  if (!at) return { repo: false };
  const main = at.worktree ? at.worktree.main : at.root;
  const [head, refs, list] = await Promise.all([
    git(at.root, ['symbolic-ref', '-q', '--short', 'HEAD']).then((s) => s.trim(), () => null),
    git(at.root, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads']).catch(() => ''),
    git(at.root, ['worktree', 'list', '--porcelain']).catch(() => ''),
  ]);
  const unborn = !(await succeeds(at.root, ['rev-parse', '--verify', '-q', 'HEAD']));
  const used = new Set(parseWorktreeList(list).map((w) => w.branch).filter(Boolean));
  const branches = refs.split(/\r?\n/).filter(Boolean).map((name) => ({ name, inUse: used.has(name) }));
  return { repo: true, root: at.root, prefix: at.prefix, main, home: worktreesHome(main), branch: head, detached: !head && !unborn, unborn, linked: !!at.worktree, branches };
}

/** A free folder for `branch` under `home` (name, name-2, name-3…). */
function freeFolder(home, branch) {
  const base = folderNameFor(branch);
  for (let i = 1; ; i++) {
    const dir = path.join(home, i === 1 ? base : `${base}-${i}`);
    if (!fs.existsSync(dir)) return dir;
  }
}

/**
 * Creates a worktree for a session started in `cwd` (a repository folder or a folder inside one).
 * branch: an existing local branch (checked out there) or a new one, made from `base` (default:
 * what `cwd` has checked out). Resolves { path (the worktree), cwd (the same subfolder in it),
 * branch, base, newBranch, repo (main folder), from (the original cwd) }.
 */
async function create({ cwd, branch, base }) {
  const at = cwd ? await locate(cwd) : null;
  if (!at) throw new Error('A pasta não está num repositório git: não dá para criar um worktree.');
  branch = String(branch || '').trim();
  base = String(base || '').trim();
  if (!branch) throw new Error('Informe o nome da branch do worktree.');
  // A leading '-' would read as an option; check-ref-format rejects the rest (spaces, '..', '~'…).
  if (branch.startsWith('-') || !(await succeeds(at.root, ['check-ref-format', '--branch', branch]))) throw new Error(`Nome de branch inválido: "${branch}".`);
  if (base.startsWith('-')) throw new Error(`Base inválida: "${base}".`);
  if (!(await succeeds(at.root, ['rev-parse', '--verify', '-q', 'HEAD']))) throw new Error('O repositório ainda não tem commits: faça o primeiro commit antes de trabalhar num worktree.');

  const main = at.worktree ? at.worktree.main : at.root;
  const exists = await succeeds(at.root, ['show-ref', '--verify', '-q', `refs/heads/${branch}`]);
  if (exists) {
    const holder = parseWorktreeList(await git(at.root, ['worktree', 'list', '--porcelain'])).find((w) => w.branch === branch);
    if (holder) throw new Error(`A branch "${branch}" já está em uso em ${holder.path}. Escolha outro nome.`);
  } else if (base && !(await succeeds(at.root, ['rev-parse', '--verify', '-q', `${base}^{commit}`]))) {
    throw new Error(`Base não encontrada: "${base}".`);
  }

  const startedFrom = exists || base ? null : await currentName(at.root);
  const home = worktreesHome(main);
  const dir = freeFolder(home, branch);
  fs.mkdirSync(home, { recursive: true });
  const args = exists ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, base || 'HEAD'];
  try {
    await git(at.root, args, TIMEOUT_MS);
  } catch (e) {
    removeIfEmpty(home);
    throw new Error(`git worktree add falhou: ${e.message}`);
  }
  // The session works in the same subfolder it was started in, when the branch has it.
  const sub = at.prefix ? path.join(dir, at.prefix.replace(/\/+$/, '')) : dir;
  const sessionCwd = fs.existsSync(sub) ? sub : dir;
  return { path: dir, cwd: sessionCwd, branch, base: exists ? null : base || startedFrom, newBranch: !exists, repo: main, from: cwd };
}

/** What `root` has checked out, for the record (a branch name or a short commit). */
async function currentName(root) {
  const b = await git(root, ['symbolic-ref', '-q', '--short', 'HEAD']).then((s) => s.trim(), () => '');
  return b || (await git(root, ['rev-parse', '--short', 'HEAD']).then((s) => s.trim(), () => 'HEAD'));
}

function removeIfEmpty(dir) {
  try { fs.rmdirSync(dir); } catch { /* not empty, or gone */ }
}

// `git worktree remove` asks `git status` what would be lost, and status.showUntrackedFiles=no (a
// setting for slow repositories) hides the new files from it. As an option it reaches both.
const SEE_NEW_FILES = ['-c', 'status.showUntrackedFiles=normal'];

/** Whether remove() would keep the worktree for its uncommitted files (the same check git makes). */
async function dirty(wtPath) {
  if (!fs.existsSync(wtPath)) return false;
  return !!(await git(wtPath, [...SEE_NEW_FILES, 'status', '--porcelain', '--ignore-submodules=none'])).trim();
}

/**
 * Removes the worktree at `wtPath` (its folder; the branch and its commits stay in the
 * repository). Without `force`, a worktree with uncommitted or untracked files is kept and
 * { removed: false, dirty: true } comes back. A folder already gone is just forgotten by git.
 */
async function remove({ path: wtPath, repo, force = false }) {
  if (!wtPath) throw new Error('Worktree não informado.');
  const dir = path.resolve(wtPath);
  const cwd = repo && fs.existsSync(repo) ? repo : null;
  if (!fs.existsSync(dir)) {
    if (cwd) await git(cwd, ['worktree', 'prune']).catch(() => {});
    removeIfEmpty(path.dirname(dir));
    return { removed: true, missing: true };
  }
  // Only ever a linked worktree: never the repository's main folder.
  const at = await locate(dir);
  if (!at || !at.worktree || path.relative(at.root, dir) !== '') throw new Error(`${dir} não é um worktree do git.`);
  const main = at.worktree.main;
  try {
    await git(main, [...SEE_NEW_FILES, 'worktree', 'remove', ...(force ? ['--force'] : []), dir], TIMEOUT_MS);
  } catch (e) {
    const why = e.stderr || e.message;
    if (!force && /modified or untracked files|--force to delete/i.test(why)) return { removed: false, dirty: true };
    // Windows: a process that just exited (the session's CLI) may still hold the folder for a
    // moment. git has checked the worktree and forgotten it by then, so what is left is deleted here.
    if (!/permission denied|failed to delete|resource busy|not empty/i.test(why) || !(await forgotten(main, dir))) throw new Error(`git worktree remove falhou: ${e.message}`);
    try {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch (e2) {
      throw new Error(`O git removeu o worktree, mas a pasta ${dir} está em uso e não pôde ser apagada (${e2.code || e2.message}). Feche o que estiver aberto nela e apague-a manualmente.`);
    }
  }
  removeIfEmpty(path.dirname(dir));
  return { removed: true };
}

/** git no longer lists `dir` among the repository's worktrees. */
async function forgotten(main, dir) {
  const list = parseWorktreeList(await git(main, ['worktree', 'list', '--porcelain']).catch(() => ''));
  const key = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return list.length > 0 && !list.some((w) => key(w.path) === key(dir));
}

/** Undoes create() when the session could not be made: the folder, and the branch if it was new. */
async function discard(wt) {
  await remove({ path: wt.path, repo: wt.repo, force: true }).catch(() => {});
  if (wt.newBranch && wt.repo) await git(wt.repo, ['branch', '-D', wt.branch]).catch(() => {});
}

module.exports = { info, create, dirty, remove, discard, parseWorktreeList, folderNameFor, worktreesHome };
