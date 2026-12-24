'use strict';
// "Descartar alterações" (painel Trabalho → Alterações): the session's folder, or the whole
// repository, goes back to the last commit. Nothing is lost: `git stash push` keeps the changes
// in git's stash, and "Desfazer" (or `git stash pop`) brings them back. Unlike git-service.js,
// this writes (the working tree, the index and refs/stash), and only when the user asks for it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { locate, env } = require('./git-service');

const TIMEOUT_MS = 120000;
const LABEL = 'Meu Workspace: alterações descartadas';
const OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Runs git in `cwd` (paths: its pathspecs, handed over stdin; input: its stdin); resolves stdout. */
function git(cwd, args, paths, { input = '', vars = {} } = {}) {
  if (paths) { args = [...args, '--pathspec-from-file=-', '--pathspec-file-nul']; input = paths.join('\0'); }
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd, env: { ...env(), ...vars }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: TIMEOUT_MS, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      // git stash tells some failures (unmerged paths) on stdout.
      const text = [stderr, stdout].map((s) => String(s || '').trim()).filter(Boolean).join('\n');
      const first = text.split('\n').find((l) => l.trim() && !/^hint:/.test(l)) || '';
      const e = new Error(err.killed ? 'O git demorou demais para responder.' : first.replace(/^(fatal|error): /, '') || 'o git falhou');
      e.stderr = text;
      reject(e);
    });
    child.stdin.on('error', () => {}); // git ended without reading it: its exit tells why
    child.stdin.end(input);
  });
}

/**
 * What `git stash push` needs besides the folder's own path. A file moved into or out of the folder
 * (staged) has a side outside it, which goes back too, or the file would be in neither place. And
 * git refuses a path its index no longer has, as the old side of a move is: `missing` lists the
 * ones to put back in the index first.
 */
async function beyond(root, folder) {
  const inside = (p) => p.startsWith(`${folder}/`);
  const parts = (await git(root, ['diff', '--cached', '--name-status', '-z', '-M', '--no-ext-diff', 'HEAD', '--'])).split('\0');
  const outside = [];
  const missing = [];
  const gone = [];
  for (let i = 0; i + 1 < parts.length;) {
    const type = parts[i++][0];
    const from = parts[i++];
    const to = type === 'R' || type === 'C' ? parts[i++] : null;
    if (type === 'R' && inside(from) !== inside(to)) {
      outside.push(inside(from) ? to : from);
      missing.push(from);
    } else if (inside(from) && (type === 'D' || type === 'R')) gone.push(from);
  }
  // Every file of the folder removed: the folder itself is what the index no longer has.
  if (gone.length && !(await git(root, ['ls-files', '-z', '--', literal(folder)]))) missing.push(...gone);
  return { outside, missing };
}

/** What changes from tree `a` to tree `b`: [{ path, gone, line }] (line: the entry of `b`, for stage()). */
async function changes(root, a, b) {
  const raw = (await git(root, ['diff-tree', '-r', '-z', '--no-renames', '--no-ext-diff', a, b])).split('\0');
  const out = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , oid, type] = raw[i].split(' ');
    const gone = type === 'D';
    out.push({ path: raw[i + 1], gone, line: `${gone ? '0' : mode} ${oid}\t${raw[i + 1]}\0` });
  }
  return out;
}

/** Puts those entries in the index, without touching the files. */
async function stage(root, list, vars) {
  if (!list.length) return;
  // Removals first: a file can give way to a folder of the same name.
  const input = [...list.filter((c) => c.gone), ...list.filter((c) => !c.gone)].map((c) => c.line).join('');
  await git(root, ['update-index', '-z', '--index-info'], null, { vars, input });
}

/**
 * The stash of a folder, holding only the folder's changes, staged as they were. git's own keeps the
 * index of the whole repository: the undo would bring back what was staged outside the folder even if
 * it was committed or undone since, and leave unstaged the paths beyond() put back in the index.
 * `index` is the tree of the index before any of that.
 * Resolves the new stash, which takes the place of `stash` in the list.
 */
async function exactStash(root, stash, index, inScope) {
  const line = async (...args) => (await git(root, args)).trim();
  const [base, , untracked] = (await line('rev-parse', `${stash}^@`)).split('\n');
  const file = path.join(os.tmpdir(), `mw-index-${process.pid}-${Date.now()}`);
  const vars = { GIT_INDEX_FILE: file };
  // The last commit plus the changes `tree` has in scope.
  const only = async (tree) => {
    await git(root, ['read-tree', base], null, { vars });
    await stage(root, (await changes(root, base, tree)).filter((c) => inScope(c.path)), vars);
    return (await git(root, ['write-tree'], null, { vars })).trim();
  };
  try {
    const [staged, files] = [await only(index), await only(stash)];
    const [name, email] = (await line('log', '-1', '--format=%an%n%ae', stash)).split('\n');
    const commit = async (tree, message, ...parents) => (await git(root,
      ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-F', '-'],
      null, { input: message })).trim();
    const message = await line('log', '-1', '--format=%B', stash);
    const made = await commit(files, message, base, await commit(staged, `index: ${message}`, base), ...(untracked ? [untracked] : []));
    await git(root, ['stash', 'store', '-m', message, made]);
    const old = (await stashes(root)).indexOf(stash);
    if (old > 0) await git(root, ['stash', 'drop', '-q', `stash@{${old}}`]);
    return made;
  } finally { fs.rmSync(file, { force: true }); fs.rmSync(`${file}.lock`, { force: true }); }
}

const literal = (p) => `:(literal)${p}`; // a name, never a pattern

/** The stashes of the repository, newest first (commit ids). */
async function stashes(root) {
  return (await git(root, ['stash', 'list', '--format=%H'])).split('\n').map((s) => s.trim()).filter(Boolean);
}

function explain(e) {
  const text = `${e.stderr || ''}\n${e.message}`;
  if (/needs merge|unmerged|Cannot save the current index state/i.test(text)) return 'Há arquivos em conflito. Resolva o conflito ou cancele o merge (git merge --abort) antes de continuar.';
  if (/do not have the initial commit/i.test(text)) return 'O repositório ainda não tem nenhum commit: não há para onde voltar.';
  return e.message;
}

/**
 * Puts the changes in git's stash. wholeRepo: the whole repository, else only the session's
 * folder (when it is a subfolder); untracked: the new files too. Resolves { root, stash } (the
 * stash commit; null when git found nothing to put away).
 */
async function discard(cwd, { wholeRepo = false, untracked = true } = {}) {
  const at = await locate(cwd);
  if (!at) throw new Error('A pasta não está num repositório git.');
  const folder = !wholeRepo && at.prefix ? at.prefix.replace(/\/+$/, '') : '';
  const before = (await stashes(at.root))[0] || null;
  const when = new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  const args = ['stash', 'push', ...(untracked ? ['--include-untracked'] : []), '--message', `${LABEL} em ${when}${folder ? ` (pasta ${folder}/)` : ''}`];
  let scope = [];
  let index = null;
  try {
    if (folder) index = (await git(at.root, ['write-tree'])).trim();
    const { outside, missing } = folder ? await beyond(at.root, folder) : { outside: [], missing: [] };
    scope = [...outside, ...missing];
    if (missing.length) await git(at.root, ['reset', '-q'], missing.map(literal));
    try {
      if (outside.length) await git(at.root, args, [folder, ...outside].map(literal));
      else await git(at.root, folder ? [...args, '--', literal(folder)] : args);
    } catch (e) {
      // Staged as they were.
      if (missing.length) await git(at.root, ['rm', '-q', '--cached', '--ignore-unmatch'], missing.map(literal)).catch(() => {});
      throw e;
    }
  } catch (e) { throw new Error(explain(e)); }
  // A folder that only had new files goes with them, and the session still works in it.
  try { fs.mkdirSync(cwd, { recursive: true }); } catch { /* the discard itself is done */ }
  const after = (await stashes(at.root))[0] || null;
  let stash = after && after !== before ? after : null;
  if (stash && index && index !== (await git(at.root, ['rev-parse', 'HEAD^{tree}'])).trim()) {
    const beyondFolder = new Set(scope);
    // Without it nothing is lost: the undo brings the files back, with less of them staged.
    try { stash = await exactStash(at.root, stash, index, (p) => p.startsWith(`${folder}/`) || beyondFolder.has(p)); } catch (e) { console.warn(`stash do descarte: ${e.message}`); }
  }
  return { root: at.root, stash };
}

/** "Desfazer": the stash made by discard() goes back to the folder (and leaves git's stash). */
async function undoDiscard(cwd, stash) {
  if (!OID_RE.test(String(stash || ''))) throw new Error('Stash inválido.');
  // The folder itself may be one of the changes put away.
  let dir = path.resolve(cwd);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const at = await locate(dir);
  if (!at) throw new Error('A pasta não está num repositório git.');
  // Found by its id: stashes made since then (by the user) only move it down the list.
  const n = (await stashes(at.root)).indexOf(stash);
  if (n < 0) throw new Error('Essas alterações não estão mais no stash do git.');
  const ref = `stash@{${n}}`;
  const kept = ' As alterações continuam guardadas no stash do git (git stash list).';
  // Not `pop --index`: it only works with nothing else staged, and unstages it all when it fails.
  // The files come back first, then what was staged goes to the index, beside what is there now.
  let now;
  let before;
  try {
    now = (await git(at.root, ['write-tree'])).trim();
    before = (await git(at.root, ['rev-parse', `${stash}^1`, `${stash}^2`])).trim().split('\n');
  } catch (e) { throw new Error(explain(e) + kept); }
  try {
    await git(at.root, ['stash', 'pop', ref]);
  } catch (e) {
    throw new Error((/^CONFLICT/m.test(e.stderr || '') ? 'Os arquivos voltaram com conflitos: os mesmos trechos mudaram depois do descarte.' : e.message) + kept);
  }
  try {
    // A path staged or committed in another version since then keeps the version it has now.
    const newer = new Set((await changes(at.root, before[0], now)).map((c) => c.path));
    const staged = (await changes(at.root, before[0], before[1])).filter((c) => !newer.has(c.path));
    const done = new Set(staged.map((c) => c.path));
    // pop stages the new files by itself.
    const popped = (await git(at.root, ['write-tree'])).trim();
    await stage(at.root, [...staged, ...(await changes(at.root, popped, now)).filter((c) => !done.has(c.path))]);
  } catch (e) { console.warn(`preparação para commit não restaurada: ${e.message}`); } // the files are back
  return { root: at.root };
}

module.exports = { discard, undoDiscard, LABEL };
