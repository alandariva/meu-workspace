'use strict';
// "Descartar alterações" (painel Trabalho → Alterações): the session's folder, or the whole
// repository, goes back to the last commit. Nothing is lost: `git stash push` keeps the changes
// in git's stash, and "Desfazer" (or `git stash pop`) brings them back. Unlike git-service.js,
// this writes (the working tree, the index and refs/stash), and only when the user asks for it.

const { execFile } = require('child_process');
const { locate, env } = require('./git-service');

const TIMEOUT_MS = 120000;
const LABEL = 'Meu Workspace: alterações descartadas';
const OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Runs git in `cwd`; resolves stdout. */
function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd, env: env(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: TIMEOUT_MS, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      // git stash tells some failures (unmerged paths) on stdout.
      const text = [stderr, stdout].map((s) => String(s || '').trim()).filter(Boolean).join('\n');
      const first = text.split('\n').find((l) => l.trim() && !/^hint:/.test(l)) || '';
      const e = new Error(err.killed ? 'O git demorou demais para responder.' : first.replace(/^(fatal|error): /, '') || 'o git falhou');
      e.stderr = text;
      reject(e);
    });
  });
}

/** The stashes of the repository, newest first (commit ids). */
async function stashes(root) {
  return (await git(root, ['stash', 'list', '--format=%H'])).split('\n').map((s) => s.trim()).filter(Boolean);
}

function explain(e) {
  const text = `${e.stderr || ''}\n${e.message}`;
  if (/needs merge|unmerged|Cannot save the current index state/i.test(text)) return 'Há arquivos em conflito. Resolva o conflito ou cancele o merge (git merge --abort) antes de descartar.';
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
  if (folder) args.push('--', `:(literal)${folder}`); // a folder name, never a pattern
  try { await git(at.root, args); } catch (e) { throw new Error(explain(e)); }
  const after = (await stashes(at.root))[0] || null;
  return { root: at.root, stash: after && after !== before ? after : null };
}

/** "Desfazer": the stash made by discard() goes back to the folder (and leaves git's stash). */
async function undoDiscard(cwd, stash) {
  if (!OID_RE.test(String(stash || ''))) throw new Error('Stash inválido.');
  const at = await locate(cwd);
  if (!at) throw new Error('A pasta não está num repositório git.');
  // Found by its id: stashes made since then (by the user) only move it down the list.
  const n = (await stashes(at.root)).indexOf(stash);
  if (n < 0) throw new Error('Essas alterações não estão mais no stash do git.');
  const ref = `stash@{${n}}`;
  const kept = ' As alterações continuam guardadas no stash do git (git stash list).';
  try {
    await git(at.root, ['stash', 'pop', '--index', ref]);
  } catch (e) {
    // The staged part no longer applies on its own: the changes come back, unstaged.
    if (!/try without --index/i.test(e.stderr || '')) throw new Error(e.message + kept);
    try { await git(at.root, ['stash', 'pop', ref]); } catch (e2) { throw new Error(e2.message + kept); }
  }
  return { root: at.root };
}

module.exports = { discard, undoDiscard, LABEL };
