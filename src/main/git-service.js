'use strict';
// Uncommitted changes of a folder, as git sees them, for the right panel and the diff tab.
// Strictly read only: nothing here writes to the index, the working tree or the history, and
// --no-optional-locks keeps `git status` from competing with the agent for the index lock.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MAX_FILES = 3000;          // listed (the totals say when there are more)
const MAX_COUNTED = 400;         // untracked files whose lines are counted
const MAX_COUNT_BYTES = 1024 * 1024;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20000;

// A repository's own config must not make a read run programs (fsmonitor hook, external diff), and
// `git diff` must not rewrite the index to refresh it (--no-optional-locks does not cover that).
const SAFE = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'diff.autoRefreshIndex=false'];

function env() {
  const e = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  // Inherited from a git hook or a parent tool, these would point git at another repository.
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete e[k];
  return e;
}

/** Runs git in `cwd`; resolves stdout (a Buffer). */
function git(cwd, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...SAFE, ...args], { cwd, env: env(), encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const text = String(stderr || '').trim();
      const e = new Error(err.killed ? 'O git demorou demais para responder.' : text.split('\n')[0] || err.message);
      e.code = err.code;
      e.stderr = text;
      reject(e);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

/**
 * Repository of a folder, or null. { root, prefix (the folder inside it, '' or ending in '/'),
 * worktree: { name, main } when it is a linked worktree (main: the repository's own folder) }.
 */
async function locate(cwd) {
  let st;
  try { st = await fs.promises.stat(cwd); } catch { return null; }
  if (!st.isDirectory()) return null;
  try {
    const out = (await git(cwd, ['rev-parse', '--show-toplevel', '--show-prefix', '--git-dir', '--git-common-dir'])).toString('utf8').split('\n');
    if (!out[0]) return null;
    const root = path.resolve(out[0]);
    // A linked worktree has a git dir of its own, apart from the one shared by the repository.
    const [own, common] = [out[2], out[3]].map((d) => path.resolve(cwd, d || '.'));
    const linked = path.relative(own, common) !== '';
    const main = path.basename(common) === '.git' ? path.dirname(common) : common; // else a bare repository
    return { root, prefix: out[1] || '', worktree: linked ? { name: path.basename(root), main } : null };
  } catch (e) {
    // No git installed, not a repository, or inside .git / a bare repository: nothing to show.
    if (e.code === 'ENOENT' || /not a git repository|must be run in a work tree/i.test(e.stderr || '')) return null;
    throw e;
  }
}

/** `git status --porcelain=v2 --branch -z` → { branch, detached, unborn, files }. */
function parseStatus(text) {
  const parts = text.split('\0');
  const files = new Map();
  let branch = null;
  let detached = false;
  let unborn = false;
  let oid = '';
  const add = (file) => files.set(file.path, file);
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (!line) continue;
    if (line.startsWith('# ')) {
      if (line.startsWith('# branch.head ')) { branch = line.slice(14); detached = branch === '(detached)'; }
      else if (line.startsWith('# branch.oid ')) { oid = line.slice(13); unborn = oid === '(initial)'; }
      continue;
    }
    const f = line.split(' ');
    const type = f[0];
    if (type === '?') {
      const p = line.slice(2).replace(/\/$/, '');
      // Removed from the index but still on disk (git rm --cached): one entry, a modification.
      if (files.get(p)?.status === 'deleted') add({ path: p, status: 'modified' });
      else add({ path: p, status: 'new', untracked: true });
    } else if (type === 'u') {
      add({ path: f.slice(10).join(' '), status: 'conflict' });
    } else if (type === '1') {
      const [x, y] = f[1];
      if (x === 'A' && y === 'D') continue; // added and removed again: nothing against HEAD
      const status = y === 'D' || x === 'D' ? 'deleted' : x === 'A' || y === 'A' ? 'new' : 'modified';
      add({ path: f.slice(8).join(' '), status });
    } else if (type === '2') {
      const [x, y] = f[1];
      const p = f.slice(9).join(' ');
      const from = parts[++i];
      if (y === 'D') add({ path: from, status: 'deleted' });
      else if (x === 'C' || y === 'C') add({ path: p, status: 'new' });
      else add({ path: p, status: 'renamed', from });
    }
  }
  if (detached) branch = oid.slice(0, 7);
  return { branch, detached, unborn, files: [...files.values()] };
}

/** `git diff --numstat -z` → Map path → { added, deleted, binary }. */
function parseNumstat(text) {
  const out = new Map();
  const parts = text.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i]);
    if (!m) continue;
    let p = m[3];
    if (!p) { i += 2; p = parts[i]; } // rename: "n n \0 old \0 new"
    out.set(p, { added: m[1] === '-' ? 0 : Number(m[1]), deleted: m[2] === '-' ? 0 : Number(m[2]), binary: m[1] === '-' });
  }
  return out;
}

/** The tree to compare with: HEAD, or the empty tree before the first commit. */
async function baseTree(root, unborn) {
  if (!unborn) return 'HEAD';
  return (await git(root, ['hash-object', '-t', 'tree', '--stdin'])).toString('utf8').trim();
}

async function countNew(root, file) {
  try {
    const full = path.join(root, file.path);
    const st = await fs.promises.lstat(full);
    if (!st.isFile() || st.size > MAX_COUNT_BYTES) return;
    const buf = await fs.promises.readFile(full);
    if (buf.subarray(0, 8000).includes(0)) { file.binary = true; return; }
    let n = 0;
    for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) n++;
    if (buf.length && buf[buf.length - 1] !== 10) n++;
    file.added = n;
  } catch { /* gone or unreadable: listed without a count */ }
}

/**
 * Everything not committed in the repository that holds `cwd`. Paths are relative to the
 * repository root, with '/'. { repo: false } when the folder is not in a git work tree.
 */
async function status(cwd) {
  const at = cwd ? await locate(cwd) : null;
  if (!at) return { repo: false };
  const { root, prefix, worktree } = at;
  const parsed = parseStatus((await git(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])).toString('utf8'));
  const inFolder = (f) => !prefix || f.path.startsWith(prefix) || !!f.from?.startsWith(prefix);
  // The folder's files first, so a cap never drops them in favor of the rest of the repository.
  const all = parsed.files.sort((a, b) => Number(inFolder(b)) - Number(inFolder(a)));
  const files = all.slice(0, MAX_FILES);
  let stats = new Map();
  if (files.some((f) => !f.untracked)) {
    const tree = await baseTree(root, parsed.unborn);
    stats = parseNumstat((await git(root, ['diff', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', tree, '--'])).toString('utf8'));
  }
  const toCount = [];
  for (const f of files) {
    const n = stats.get(f.path);
    f.added = n ? n.added : 0;
    f.deleted = n ? n.deleted : 0;
    f.binary = !!n?.binary;
    if (f.untracked && toCount.length < MAX_COUNTED) toCount.push(f); // untracked stays: not in the index
  }
  for (let i = 0; i < toCount.length; i += 16) await Promise.all(toCount.slice(i, i + 16).map((f) => countNew(root, f)));
  return { repo: true, root, prefix, worktree, branch: parsed.branch, detached: parsed.detached, unborn: parsed.unborn, files, omitted: all.length - files.length };
}

/** Absolute path of a repository file; refuses anything that leaves the repository. */
function insideRoot(root, rel) {
  const full = path.resolve(root, String(rel || ''));
  const back = path.relative(root, full);
  if (!back || back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) throw new Error('Caminho fora do repositório');
  return full;
}

async function committed(root, rel) {
  const spec = `HEAD:${rel}`;
  let size;
  try { size = Number((await git(root, ['cat-file', '-s', spec])).toString('utf8')); } catch { return { buf: null }; } // not in HEAD
  if (size > MAX_DIFF_BYTES) return { tooLarge: true };
  return { buf: await git(root, ['cat-file', 'blob', spec]) };
}

async function working(full) {
  let st;
  try { st = await fs.promises.lstat(full); } catch { return { buf: null }; } // deleted
  if (st.isSymbolicLink()) return { buf: Buffer.from(await fs.promises.readlink(full)) };
  if (st.isDirectory()) return { directory: true };
  if (st.size > MAX_DIFF_BYTES) return { tooLarge: true };
  return { buf: await fs.promises.readFile(full) };
}

/** Both sides of one file: last commit (`from`: its name there, if renamed) and the working tree. */
async function diff(cwd, rel, from) {
  const at = await locate(cwd);
  if (!at) throw new Error('A pasta não está num repositório git.');
  const full = insideRoot(at.root, rel);
  if (from) insideRoot(at.root, from);
  const [a, b] = await Promise.all([committed(at.root, from || rel), working(full)]);
  const base = { path: rel, absPath: full, exists: !!b.buf, original: '', modified: '' };
  if (b.directory) return { ...base, unavailable: 'directory' };
  if (a.tooLarge || b.tooLarge) return { ...base, exists: true, unavailable: 'tooLarge' };
  if ([a.buf, b.buf].some((x) => x && x.subarray(0, 8000).includes(0))) return { ...base, unavailable: 'binary' };
  // Line endings are compared as LF: with core.autocrlf the commit has LF and the file CRLF.
  const lf = (x) => (x ? x.toString('utf8').replace(/\r\n/g, '\n') : '');
  const original = lf(a.buf);
  const modified = lf(b.buf);
  return { ...base, original, modified, eolOnly: !!a.buf && !!b.buf && original === modified && !a.buf.equals(b.buf) };
}

module.exports = { status, diff, locate, env, parseStatus, parseNumstat };
