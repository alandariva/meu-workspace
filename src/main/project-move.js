'use strict';
// Moving or renaming a project's folder, or pointing a project at a folder that was already
// moved outside the app ('relink'). Two steps, so the window can show what will happen first:
//   plan(id, target, mode)        what changes, what blocks it (errors), what needs attention (warnings)
//   execute(id, target, mode, o)  stops the CLI processes and terminals in the folder, moves it,
//                                 then points projects, sessions and settings at the new path.
//
// The conversations the app created follow the folder in the CLIs' own storage too
// (cli-relocate.js). The rest of the CLIs' history stays where it is: the project remembers its
// previous paths (projects.js), so the sessions recorded there keep showing up in it
// (history/index.js), and both CLIs resume a session by id from any folder (validated-versions.js).

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { folderKey, contains, remapPath } = require('./projects');

const WIN = process.platform === 'win32';
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_ATTEMPTS = 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** fs.Stats of a folder; false: something else is there; null: nothing is. */
function statDir(p) {
  try { const st = fs.statSync(p); return st.isDirectory() ? st : false; } catch { return null; }
}

function cleanTarget(raw) {
  const s = String(raw || '').trim().replace(/^"(.*)"$/, '$1').trim();
  if (!s) return { error: 'Informe o novo caminho da pasta.' };
  if (!path.isAbsolute(s) || (WIN && !/^([a-z]:[\\/]|\\\\)/i.test(s))) return { error: 'Use o caminho completo da pasta (com a unidade ou a raiz).' };
  const full = path.resolve(s);
  if (WIN) {
    const parsed = path.parse(full);
    for (const part of full.slice(parsed.root.length).split(/[\\/]/).filter(Boolean)) {
      if (/[<>:"|?*\x00-\x1f]/.test(part)) return { error: `Nome inválido: "${part}". O Windows não aceita < > : " | ? * em nomes de pasta.` };
      if (/[. ]$/.test(part)) return { error: `Nome inválido: "${part}". O Windows não aceita nomes terminados em ponto ou espaço.` };
      if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(part)) return { error: `Nome reservado pelo Windows: "${part}".` };
    }
  }
  return { path: full };
}

function sameVolume(from, toParent) {
  if (WIN) return folderKey(path.parse(path.resolve(from)).root) === folderKey(path.parse(toParent).root);
  try { return fs.statSync(from).dev === fs.statSync(toParent).dev; } catch { return null; }
}

// Git worktrees keep absolute paths to each other: moving either side needs `git worktree repair`.
function gitNotes(folder) {
  const dotgit = path.join(folder, '.git');
  let st;
  try { st = fs.statSync(dotgit); } catch { return []; }
  if (st.isFile()) return ['Esta pasta é um worktree do git: depois de mover, rode `git worktree repair` na pasta nova para religá-la ao repositório principal.'];
  try {
    if (fs.readdirSync(path.join(dotgit, 'worktrees')).length) return ['O repositório tem worktrees do git em outras pastas: depois de mover, rode `git worktree repair <pasta-do-worktree>` na pasta nova para religá-los.'];
  } catch { /* no worktrees */ }
  return [];
}

function friendlyError(e, from) {
  if (BUSY.has(e.code)) {
    return new Error(`A pasta está em uso por outro programa (editor, terminal, Explorer, antivírus…) e o sistema não deixou movê-la. Feche o que estiver usando "${path.basename(from)}" e tente de novo. (${e.code})`);
  }
  if (e.code === 'ENOENT') return new Error(`A pasta não existe mais: ${from}`);
  if (e.code === 'EEXIST' || e.code === 'ENOTEMPTY') return new Error('Já existe uma pasta com o caminho novo.');
  return e;
}

/**
 * Moves a folder: a rename on the same volume (retried while Windows reports it busy); on another
 * volume, a full copy and only then the removal of the original. A failed copy is undone and leaves
 * the original intact; an original that could not be fully removed is reported (leftover).
 */
async function moveFolder(from, to, impl = fsp) {
  for (let i = 1; ; i++) {
    try { await impl.rename(from, to); return { method: 'rename' }; } catch (e) {
      if (e.code === 'EXDEV') break;
      if (BUSY.has(e.code) && i < RENAME_ATTEMPTS) { await sleep(150 * i); continue; }
      throw friendlyError(e, from);
    }
  }
  try {
    await impl.cp(from, to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
  } catch (e) {
    await impl.rm(to, { recursive: true, force: true }).catch(() => {}); // it did not exist before the copy
    throw new Error(`A cópia para ${to} falhou (${e.code || e.message}). A pasta original ficou intacta.`);
  }
  try {
    await impl.rm(from, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
    return { method: 'copy' };
  } catch (e) {
    return { method: 'copy', leftover: from, leftoverError: e.message };
  }
}

class ProjectMover {
  /**
   * @param {object} o
   * @param {import('./projects').ProjectStore} o.projects
   * @param {{ inFolder(folder: string): any[], stop(id: string, detail?: string): Promise<void>, relocate(from: string, to: string): Promise<string[]> }} o.sessions
   * @param {{ list(): { id: string, cwd: string }[], kill(id: string): void } | null} [o.terminals]
   * @param {() => { path: string, label: string }[]} [o.protectedPaths] folders the app itself holds open
   * @param {(from: string, to: string, info: { sessions: string[] }) => void} [o.afterMove] settings, caches…
   * @param {(sessions: any[]) => Promise<{ moved: { claude: number, codex: number }, skipped: any[] }>} [o.relocateConversations]
   *   moves the CLI conversations the app created (cli-relocate.js)
   * @param {object} [o.fs] fs.promises-like { rename, cp, rm } (tests)
   */
  constructor({ projects, sessions, terminals = null, protectedPaths = () => [], afterMove = () => {}, relocateConversations = null, fs: impl = fsp }) {
    Object.assign(this, { projects, sessions, terminals, protectedPaths, afterMove, relocateConversations, impl });
    this.running = false;
  }

  plan(id, rawTarget, rawMode) {
    const project = this.projects.get(id);
    if (!project) throw new Error('Projeto não encontrado');
    const mode = rawMode === 'relink' ? 'relink' : 'move';
    const from = project.path;
    const t = cleanTarget(rawTarget);
    const to = t.path || null;
    // hint: the form is not done yet (no path, or the same one); not an error, but nothing to do.
    let hint = null;
    const errors = [];
    const warnings = [];
    const out = {
      mode, from, to, hint: null, sourceExists: !!statDir(from), targetExists: false, caseOnly: false, sameParent: false, sameVolume: null,
      projects: this.projects.items.filter((p) => contains(from, p.path)).map((p) => ({ id: p.id, name: p.name, from: p.path, to: to ? remapPath(p.path, from, to) : null })),
      sessions: this.sessions.inFolder(from).map((s) => ({ ...s, to: to ? remapPath(s.cwd, from, to) : null })),
      terminals: this.terminals ? this.terminals.list().filter((x) => contains(from, x.cwd)) : [],
      errors, warnings,
    };
    const busy = out.sessions.filter((s) => s.busy);
    if (busy.length) {
      errors.push(`${busy.length === 1 ? 'Uma sessão está' : `${busy.length} sessões estão`} trabalhando nesta pasta (${busy.map((s) => `"${s.title}"`).join(', ')}). Espere terminar ou interrompa antes de mudar a pasta.`);
    }
    if (!String(rawTarget || '').trim()) { out.hint = 'Informe o caminho novo da pasta.'; return out; }
    if (t.error) { errors.unshift(t.error); return out; }

    const fromKey = folderKey(from);
    const toKey = folderKey(to);
    out.caseOnly = fromKey === toKey && path.resolve(from) !== to;
    out.sameParent = folderKey(path.dirname(path.resolve(from))) === folderKey(path.dirname(to));
    if (fromKey === toKey && !out.caseOnly) { out.hint = 'Digite o novo nome ou escolha outro local: o caminho ainda é o atual.'; hint = out.hint; } else if (!out.caseOnly && contains(from, to)) errors.push('A pasta não pode ir para dentro dela mesma.');
    else if (!out.caseOnly && contains(to, from)) errors.push('O destino não pode ser uma pasta que contém a atual.');
    if (folderKey(path.parse(path.resolve(from)).root) === fromKey) errors.push('A raiz de uma unidade não pode ser movida.');
    const clash = this.projects.items.find((p) => folderKey(p.path) === toKey && !contains(from, p.path));
    if (clash) errors.push(`O projeto "${clash.name}" já usa essa pasta.`);

    if (hint) return out;
    const dest = out.caseOnly ? null : statDir(to);
    out.targetExists = dest !== null;
    if (mode === 'move') {
      if (!out.sourceExists) errors.push(`A pasta atual não existe mais (${from}). Se ela já foi movida, escolha "A pasta já foi movida" e indique onde ela está agora.`);
      if (out.targetExists) errors.push(`Já existe ${dest === false ? 'um arquivo' : 'uma pasta'} com esse caminho: ${to}`);
      const parent = path.dirname(to);
      const ps = statDir(parent);
      if (!ps) errors.push(`A pasta de destino não existe: ${parent}`);
      if (ps && out.sourceExists) {
        out.sameVolume = sameVolume(from, parent);
        if (out.sameVolume === false) warnings.push('Outra unidade: a pasta é copiada inteira e a original só é apagada depois que a cópia termina. Pode demorar em pastas grandes.');
      }
      for (const pp of this.protectedPaths()) {
        if (pp && pp.path && contains(from, pp.path)) errors.push(`${pp.label} fica dentro desta pasta (${pp.path}) e fica aberta enquanto o app roda, então a pasta não pode ser movida por aqui.`);
      }
      if (out.sourceExists) warnings.push(...gitNotes(from));
    } else {
      if (dest === null) errors.push(`A pasta não existe: ${to}`);
      else if (dest === false) errors.push(`O caminho não é uma pasta: ${to}`);
      if (out.sourceExists) warnings.push(`A pasta antiga ainda existe (${from}). Ela fica como está; o projeto e as sessões passam a usar a nova.`);
    }
    const gemini = out.sessions.filter((s) => s.provider === 'gemini').length;
    if (gemini) warnings.push(`O Gemini CLI guarda as conversas por pasta: ${count(gemini, 'a sessão do Gemini continua', 'as sessões do Gemini continuam')} com o histórico no app, mas o CLI pode não retomar o contexto na pasta nova.`);
    return out;
  }

  async execute(id, rawTarget, rawMode, { renameProject = false } = {}) {
    if (this.running) throw new Error('Já há uma mudança de pasta em andamento.');
    this.running = true;
    try {
      const plan = this.plan(id, rawTarget, rawMode);
      if (plan.errors.length || plan.hint) throw new Error([...plan.errors, plan.hint].filter(Boolean).join('\n'));
      const { from, to } = plan;
      let stopped = 0;
      for (const s of plan.sessions) {
        if (!s.process) continue;
        await this.sessions.stop(s.id, 'Processo parado para mudar a pasta do projeto (retoma na próxima mensagem)');
        stopped++;
      }
      for (const t of plan.terminals) { try { this.terminals.kill(t.id); } catch { /* already gone */ } }
      let moved = { method: 'relink' };
      if (plan.mode === 'move') {
        if (stopped || plan.terminals.length) await sleep(300); // exiting processes release the folder
        moved = await moveFolder(from, to, this.impl);
      }
      const projects = this.projects.relocate(from, to);
      if (renameProject && path.basename(to)) this.projects.update(id, { name: path.basename(to) });
      const sessions = await this.sessions.relocate(from, to);
      const warnings = [...plan.warnings];
      let cli = { moved: { claude: 0, codex: 0 }, skipped: [] };
      if (this.relocateConversations) {
        try { cli = await this.relocateConversations(plan.sessions); } catch (e) { cli.skipped.push({ reason: e.message }); }
      }
      for (const s of cli.skipped) {
        const who = s.provider === 'codex' ? 'Codex' : 'Claude Code';
        warnings.push(`A conversa${s.title ? ` "${s.title}"` : ''} não foi movida no histórico do ${who}${s.reason ? `: ${s.reason}` : ''}. Ela continua funcionando no app.`);
      }
      try { this.afterMove(from, to, { sessions }); } catch (e) { warnings.push(`Não foi possível atualizar as configurações: ${e.message}`); }
      if (moved.leftover) warnings.push(`A cópia terminou, mas a pasta original não pôde ser apagada por completo (${moved.leftoverError}). Confira e apague ${moved.leftover} manualmente.`);
      return {
        project: this.projects.get(id), from, to, method: moved.method, leftover: moved.leftover || null,
        projects: projects.length, sessions: sessions.length, stopped, terminals: plan.terminals.length, cli: cli.moved, warnings,
      };
    } finally {
      this.running = false;
    }
  }
}

module.exports = { ProjectMover, moveFolder, cleanTarget };
