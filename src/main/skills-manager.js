'use strict';
// Skills of the agents (Claude Code, Codex, Gemini CLI), managed through the skills.sh CLI
// (package "skills", a dependency of the app, run with Electron's own Node). The app never copies
// or deletes skill folders itself: every change is a "skills" command, shown in the "Tarefas" tab.
//
//   list      skills ls [-g] --json                         read only
//   search    skills find <q>                               read only (the skills.sh API needs a Vercel token)
//   preview   skills add <source> --list                    read only (--json is refused with --list)
//   check     skills check -g|-p                            read only
//   install   skills add <source> -s <skill> -a <agent> [-g] -y --json
//   update    skills update [skills] -g|-p -y
//   remove    skills remove <skill> -a '*' [-g] -y          '*': the shared .agents/skills copy goes too
//
// Library: a folder of skills (one subfolder with a SKILL.md per skill) kept in sync with the
// global skills of the chosen agents, at startup and on request. A local source is copied on
// install and "check"/"update" ignore it, so syncing installs the library again (add) and removes
// the skills that came from it but are no longer there. Skills from anywhere else are left alone:
// a library skill with the name of one of them is skipped (reported as a conflict).
//
// Telemetry and the skills.sh security audit are off (DISABLE_TELEMETRY / DO_NOT_TRACK).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanEnv } = require('./providers/base');

const AGENTS = { claude: 'claude-code', codex: 'codex', gemini: 'gemini-cli' };
const OP_TIMEOUT_MS = 5 * 60 * 1000;
const READ_TIMEOUT_MS = 2 * 60 * 1000;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** Path of the CLI script; inside a packaged app it runs from app.asar.unpacked. */
function skillsCliPath() {
  return require.resolve('skills/bin/cli.mjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}
function skillsCliVersion() {
  try { return require('skills/package.json').version; } catch { return null; }
}

const stripAnsi = (s) => String(s || '').replace(ANSI, '');

/** The JSON value printed after the CLI's own text ("[" or "{" alone on a line starts it). */
function jsonFrom(text) {
  const lines = stripAnsi(text).split(/\r?\n/);
  const i = lines.findIndex((l) => l === '[' || l === '{' || /^\[\s*\]$/.test(l));
  if (i < 0) return null;
  try { return JSON.parse(lines.slice(i).join('\n')); } catch { return null; }
}

/** "owner/repo@skill  12.3K installs" + "└ https://skills.sh/..." lines of "skills find". */
function parseFind(text) {
  const out = [];
  const lines = stripAnsi(text).split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i < lines.length; i++) {
    const m = /^([\w.-]+\/[\w.-]+)@(\S+)\s+([\d.,]+\s*[KMB]?)\s+installs?$/i.exec(lines[i]);
    if (!m) continue;
    const url = /^└\s*(https?:\/\/\S+)/.exec(lines[i + 1] || '');
    out.push({ source: m[1], skill: m[2], installs: m[3].replace(/\s+/g, ''), url: url ? url[1] : null });
  }
  return out;
}

/** Skill names (and descriptions) of "skills add <source> --list". */
function parseList(text) {
  const out = [];
  let on = false;
  for (const raw of stripAnsi(text).split(/\r?\n/)) {
    const l = raw.replace(/^[│|]/, '');
    if (/Available Skills/i.test(l)) { on = true; continue; }
    if (!on) continue;
    if (/^└/.test(raw.trim()) || /Use --skill/i.test(l)) break;
    const desc = /^ {6,}(\S.*)$/.exec(l);
    const name = /^ {4}(\S.*)$/.exec(l);
    if (desc && out.length) { const last = out[out.length - 1]; last.description = (last.description ? last.description + ' ' : '') + desc[1].trim(); }
    else if (name) out.push({ name: name[1].trim(), description: '' });
  }
  return out;
}

/** "↑ name has an update" lines of "skills check". */
function parseCheck(text) {
  const names = [];
  for (const l of stripAnsi(text).split(/\r?\n/)) {
    const m = /^\s*↑\s+(\S+)\s+has an update/.exec(l);
    if (m) names.push(m[1]);
  }
  return names;
}

/** name: of a SKILL.md front matter (null when there is none). */
function frontmatterName(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  if (!fm) return null;
  const m = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(fm[1]);
  return m ? m[1].trim() : null;
}

function samePath(a, b, platform = process.platform) {
  if (!a || !b) return false;
  const n = (p) => { const r = path.resolve(p).replace(/[\\/]+$/, ''); return platform === 'win32' ? r.toLowerCase() : r; };
  return n(a) === n(b);
}

const validName = (s) => typeof s === 'string' && /^[\w.@][\w.@-]*$/.test(s) && s.length <= 200;
const validSource = (s) => typeof s === 'string' && s.trim().length > 0 && s.length <= 1000 && !/^-/.test(s.trim()) && !/[\r\n]/.test(s);

class SkillsManager {
  /**
   * @param {object} o
   * @param {import('./app-tasks').TaskRegistry} o.tasks
   * @param {(opts: object) => { kill: Function, done: Promise<object> }} o.spawnLogged
   * @param {() => object} o.getSettings
   * @param {(patch: object) => void} o.saveSettings
   * @param {() => Promise<object>} [o.getProviders]   detected CLIs: the library's default agents
   */
  constructor(o) {
    this.tasks = o.tasks;
    this.spawn = o.spawnLogged;
    this.getSettings = o.getSettings || (() => ({}));
    this.saveSettings = o.saveSettings || (() => {});
    this.getProviders = o.getProviders || (async () => ({}));
    this.send = o.send || (() => {});
    this.node = o.nodePath || process.execPath;
    this.cli = o.cliPath || null;
    this.version = o.version === undefined ? skillsCliVersion() : o.version;
    this.home = o.home || os.homedir();
    this.platform = o.platform || process.platform;
    this.fs = o.fs || fs;
    this.now = o.now || Date.now;
    this.opTimeoutMs = o.opTimeoutMs || OP_TIMEOUT_MS;
    this.extraEnv = o.env || {};      // tests: USERPROFILE/HOME of a scratch folder
    this.queue = Promise.resolve();   // one command that writes at a time (they share the lock file)
    this.running = new Map();         // taskId -> { title, scope, cwd }
    this.rev = 0;                     // bumps after every change: the window lists again
    this.lastSync = null;
    this.syncing = null;
  }

  // ------------------------------------------------------------------ running the CLI
  env() {
    return cleanEnv({ ELECTRON_RUN_AS_NODE: '1', DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', NO_COLOR: '1', FORCE_COLOR: '0', ...this.extraEnv });
  }

  cliPath() {
    if (!this.cli) this.cli = skillsCliPath();
    return this.cli;
  }

  /** Display form of a command (skills add … -y). */
  display(args) {
    return ['skills', ...args.map((a) => (/[\s'"*]/.test(a) ? JSON.stringify(a) : a))].join(' ');
  }

  /** Runs the CLI and collects its output: { code, error, timedOut, text }. */
  exec(args, { cwd, onLine, onHandle, timeoutMs = READ_TIMEOUT_MS } = {}) {
    const lines = [];
    const h = this.spawn({
      command: this.node, args: [this.cliPath(), ...args], cwd: cwd || this.home, env: this.env(), timeoutMs,
      onLine: (line, stream) => { lines.push(line); if (onLine) onLine(stripAnsi(line), stream); },
    });
    if (onHandle) onHandle(h);
    return h.done.then((r) => ({ ...r, text: lines.join('\n') }));
  }

  scopeArgs(scope) { return scope === 'global' ? ['-g'] : []; }

  scopeCwd(scope, cwd) {
    if (scope === 'global') return this.home;
    if (scope !== 'project') throw new Error('Escopo inválido.');
    if (!cwd || !path.isAbsolute(cwd) || !this.fs.existsSync(cwd)) throw new Error('A pasta do projeto não existe.');
    return cwd;
  }

  agentIds(list) {
    const ids = (Array.isArray(list) ? list : []).filter((a) => Object.prototype.hasOwnProperty.call(AGENTS, a));
    if (!ids.length) throw new Error('Escolha pelo menos um agente.');
    return [...new Set(ids)];
  }

  agentArgs(list) { return this.agentIds(list).flatMap((a) => ['-a', AGENTS[a]]); }

  // ------------------------------------------------------------------ state pushed to the window
  state() {
    return {
      version: this.version,
      rev: this.rev,
      running: [...this.running.entries()].map(([taskId, r]) => ({ taskId, ...r })),
      library: { ...this.libraryConfig(), syncing: this.syncing ? this.syncing.taskId : null, lastSync: this.lastSync },
    };
  }

  emit() { this.send('skills:state', this.state()); }

  changed() { this.rev++; this.emit(); }

  // ------------------------------------------------------------------ read only
  /** Installed skills of one scope: [{ name, path, scope, agents, source, sourceType, status, library }]. */
  async list(scope, cwd) {
    const dir = this.scopeCwd(scope, cwd);
    const r = await this.exec(['ls', ...this.scopeArgs(scope), '--json'], { cwd: dir });
    if (r.error) throw new Error(r.error);
    const json = jsonFrom(r.text);
    if (!Array.isArray(json)) {
      const lines = stripAnsi(r.text).split('\n').map((l) => l.trim()).filter(Boolean);
      if (r.code === 0 && lines.every((l) => /no .*skills/i.test(l))) return [];
      throw new Error(r.code === 0 ? 'a saída de "skills ls" não trouxe a lista' : (lines.pop() || 'skills ls falhou'));
    }
    const lib = this.libraryConfig().dir;
    return json.map((s) => ({
      name: s.name, path: s.path || null, scope: s.scope || scope, agents: Array.isArray(s.agents) ? s.agents : [],
      source: s.source || null, sourceUrl: s.sourceUrl || null, sourceType: s.sourceType || null, status: s.status || null,
      library: !!(lib && s.sourceType === 'local' && samePath(s.source, lib, this.platform)),
    }));
  }

  /** Skills of the skills.sh catalog for a query. */
  async search(q) {
    const query = String(q || '').trim();
    if (!query || query.length > 200 || /^-/.test(query)) throw new Error('Busca inválida.');
    const r = await this.exec(['find', query]);
    if (r.error) throw new Error(r.error);
    return parseFind(r.text);
  }

  /** Skills a source (owner/repo, URL, local folder) offers, before installing. */
  async preview(source) {
    if (!validSource(source)) throw new Error('Origem inválida.');
    const r = await this.exec(['add', source.trim(), '--list']);
    if (r.error) throw new Error(r.error);
    const skills = parseList(r.text);
    if (!skills.length && r.code !== 0) throw new Error(stripAnsi(r.text).trim().split('\n').filter(Boolean).pop() || 'Não foi possível ler a origem.');
    return skills;
  }

  /** Names with an update waiting, in one scope (local sources are never checked by the CLI). */
  async check(scope, cwd) {
    const dir = this.scopeCwd(scope, cwd);
    const r = await this.exec(['check', scope === 'global' ? '-g' : '-p'], { cwd: dir });
    if (r.error) throw new Error(r.error);
    return parseCheck(r.text);
  }

  // ------------------------------------------------------------------ changes (always tasks)
  /** What a change would run, for the confirmation: { command, cwd, scope, folders }. */
  preflight(op) {
    const { args, cwd, scope } = this.commandFor(op);
    return { command: this.display(args), cwd, scope, folders: this.folders({ ...op, scope, cwd }) };
  }

  /** Folders a change writes to (shown in the confirmation). */
  folders(op) {
    const base = op.scope === 'global' ? this.home : op.cwd;
    const j = (...p) => path.join(base, ...p);
    const set = new Set([j('.agents', 'skills')]);
    const agents = op.kind === 'install' ? (op.agents || []) : Object.keys(AGENTS);
    if (agents.includes('claude')) set.add(j('.claude', 'skills'));
    set.add(op.scope === 'global' ? j('.agents', '.skill-lock.json') : j('skills-lock.json'));
    return [...set];
  }

  commandFor(op) {
    if (!op || typeof op !== 'object') throw new Error('Operação inválida.');
    const scope = op.scope === 'global' ? 'global' : 'project';
    const cwd = this.scopeCwd(scope, op.cwd);
    const list = Array.isArray(op.skills) ? op.skills : [];
    if (!list.every(validName)) throw new Error('Nome de skill inválido.');
    let args;
    if (op.kind === 'install') {
      if (!validSource(op.source)) throw new Error('Origem inválida.');
      args = ['add', op.source.trim(), ...this.scopeArgs(scope), ...(list.length ? list.flatMap((n) => ['-s', n]) : ['-s', '*']), ...this.agentArgs(op.agents), '-y', '--json'];
    } else if (op.kind === 'update') {
      args = ['update', ...list, scope === 'global' ? '-g' : '-p', '-y'];
    } else if (op.kind === 'remove') {
      if (!list.length) throw new Error('Nenhuma skill escolhida.');
      args = ['remove', ...list, ...this.scopeArgs(scope), '-a', '*', '-y'];
    } else throw new Error('Operação desconhecida.');
    return { args, cwd, scope };
  }

  /** Runs install / update / remove as a task: { taskId, done }. Only from the user's confirmation. */
  run(op) {
    const { args, cwd, scope } = this.commandFor(op);
    const verb = { install: 'Instalar', update: 'Atualizar', remove: 'Remover' }[op.kind];
    const list = Array.isArray(op.skills) ? op.skills : [];
    const what = list.length ? list.join(', ') : op.kind === 'install' ? op.source : 'todas';
    return this.task({ kind: 'skills', title: `${verb} skill${list.length === 1 ? '' : 's'}: ${what}`, scope, cwd, args });
  }

  task({ kind, title, scope, cwd, args }) {
    let handle = null;
    let canceled = false;
    const taskId = this.tasks.start({
      kind, title, detail: `${scope === 'global' ? 'global' : cwd} · ${this.display(args)}`,
      cancel: () => { canceled = true; if (handle) handle.kill(); },
    });
    this.running.set(taskId, { title, scope, cwd });
    this.emit();
    const done = (this.queue = this.queue.catch(() => {}).then(async () => {
      const log = (l) => this.tasks.log(taskId, l);
      if (canceled) { this.tasks.finish(taskId, { status: 'canceled', summary: 'Cancelada antes de começar.' }); return { ok: false }; }
      log(`$ ${this.display(args)}`);
      log(`  (pasta: ${cwd})`);
      this.tasks.progress(taskId, 'Rodando…');
      const r = await this.exec(args, {
        cwd, timeoutMs: this.opTimeoutMs, onLine: (l) => log(l),
        onHandle: (h) => { handle = h; if (canceled) h.kill(); },
      });
      const json = jsonFrom(r.text);
      const failed = Array.isArray(json) ? json.filter((x) => x && x.status === 'failed') : [];
      const ok = !canceled && !r.timedOut && !r.error && r.code === 0 && !failed.length;
      if (canceled) this.tasks.finish(taskId, { status: 'canceled', summary: 'Interrompida por você: confira a lista de skills.' });
      else if (r.timedOut) this.tasks.finish(taskId, { status: 'failed', summary: 'Passou do tempo limite e foi interrompida.' });
      else if (r.error) this.tasks.finish(taskId, { status: 'failed', summary: `Não foi possível rodar o skills: ${r.error}` });
      else if (!ok) this.tasks.finish(taskId, { status: 'failed', summary: failed.length ? failed.map((f) => f.error || f.name).join(' · ') : `O comando saiu com código ${r.code}.` });
      else this.tasks.finish(taskId, { status: 'completed', summary: 'Concluída. Sessões já abertas só veem a mudança quando o CLI reinicia.' });
      return { ok, code: r.code, json };
    }).catch((e) => {
      this.tasks.finish(taskId, { status: 'failed', summary: e.message });
      return { ok: false };
    }).finally(() => { this.running.delete(taskId); this.changed(); }));
    return { taskId, done };
  }

  // ------------------------------------------------------------------ library
  libraryConfig() {
    const c = this.getSettings().skillsLibrary || {};
    return {
      dir: typeof c.dir === 'string' && c.dir ? c.dir : null,
      agents: Array.isArray(c.agents) ? c.agents.filter((a) => Object.prototype.hasOwnProperty.call(AGENTS, a)) : null,
      syncOnStartup: c.syncOnStartup !== false,
    };
  }

  /** Saves the library settings (dir, agents, syncOnStartup). */
  configureLibrary(patch = {}) {
    const next = { ...(this.getSettings().skillsLibrary || {}) };
    if ('dir' in patch) {
      if (patch.dir !== null && (typeof patch.dir !== 'string' || !path.isAbsolute(patch.dir))) throw new Error('Pasta inválida.');
      next.dir = patch.dir;
    }
    if ('agents' in patch) next.agents = this.agentIds(patch.agents);
    if ('syncOnStartup' in patch) next.syncOnStartup = !!patch.syncOnStartup;
    this.saveSettings({ skillsLibrary: next });
    this.changed();
    return this.state().library;
  }

  /** Skills in the library folder: [{ name, folder }] (a subfolder with a SKILL.md each). */
  scanLibrary(dir) {
    const out = [];
    for (const e of this.fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      let text;
      try { text = this.fs.readFileSync(path.join(dir, e.name, 'SKILL.md'), 'utf8'); } catch { continue; }
      out.push({ name: frontmatterName(text) || e.name, folder: path.join(dir, e.name) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Library skills and what syncing would do to each (read only). */
  async libraryStatus() {
    const cfg = this.libraryConfig();
    const base = { ...cfg, agents: await this.libraryAgents(cfg), syncing: this.syncing ? this.syncing.taskId : null, lastSync: this.lastSync };
    if (!cfg.dir || !this.fs.existsSync(cfg.dir)) return { ...base, exists: false, skills: [], stale: [] };
    const plan = this.plan(cfg.dir, this.scanLibrary(cfg.dir), await this.list('global'));
    return { ...base, exists: true, ...plan };
  }

  /** Which library skills to (re)install, which installed ones came from it and are gone, and name conflicts. */
  plan(dir, lib, installed) {
    const key = (p) => (this.platform === 'win32' ? p.toLowerCase() : p);
    const ours = new Set(['.agents', '.claude', '.gemini'].map((d) => key(path.join(this.home, d, 'skills'))));
    const inOurs = (p) => !!p && ours.has(key(path.dirname(p)));
    const fromLib = (s) => s.sourceType === 'local' && samePath(s.source, dir, this.platform);
    const byName = new Map(installed.map((s) => [s.name, s]));
    const names = new Set(lib.map((s) => s.name));
    const skills = lib.map((s) => {
      const cur = byName.get(s.name);
      const conflict = cur && !fromLib(cur) && (cur.sourceType || inOurs(cur.path))
        ? `já existe uma skill "${s.name}" ${cur.source ? `instalada de ${cur.source}` : `em ${cur.path}`}`
        : null;
      return { ...s, installed: !!(cur && fromLib(cur)), conflict };
    });
    const stale = installed.filter((s) => fromLib(s) && !names.has(s.name)).map((s) => s.name);
    return { skills, stale };
  }

  async libraryAgents(cfg) {
    if (cfg.agents && cfg.agents.length) return cfg.agents;
    const p = (await Promise.resolve(this.getProviders()).catch(() => ({}))) || {};
    const found = Object.keys(AGENTS).filter((id) => p[id] && p[id].installed);
    return found.length ? found : ['claude'];
  }

  /** Brings the global skills in line with the library folder, as a task: { taskId, done } (null: no library). */
  syncLibrary(reason = 'manual') {
    const cfg = this.libraryConfig();
    if (!cfg.dir) return null;
    if (this.syncing) return this.syncing;
    const taskId = this.tasks.start({
      kind: 'skills-sync',
      title: 'Sincronizar a biblioteca de skills',
      detail: `${cfg.dir}${reason === 'startup' ? ' · automática, ao abrir o app' : ''}`,
    });
    const done = (this.queue = this.queue.catch(() => {}).then(() => this.runSync(taskId, cfg, reason)).catch((e) => {
      this.tasks.log(taskId, `Erro: ${e.message}`);
      this.tasks.finish(taskId, { status: 'failed', summary: e.message });
      this.lastSync = { at: this.now(), status: 'failed', summary: e.message, reason, added: [], removed: [], conflicts: [] };
    }).finally(() => { this.syncing = null; this.changed(); }));
    this.syncing = { taskId, done };
    this.emit();
    return this.syncing;
  }

  async runSync(taskId, cfg, reason) {
    const log = (l) => this.tasks.log(taskId, l);
    const dir = cfg.dir;
    if (!this.fs.existsSync(dir)) throw new Error(`A pasta da biblioteca não existe: ${dir}. Nada foi alterado.`);
    const agents = await this.libraryAgents(cfg);
    log(`Biblioteca: ${dir}`);
    log(`Agentes: ${agents.map((a) => AGENTS[a]).join(', ')}`);
    this.tasks.progress(taskId, 'Lendo a biblioteca e as skills instaladas…');
    const lib = this.scanLibrary(dir);
    const { skills, stale } = this.plan(dir, lib, await this.list('global'));
    log(`${lib.length} skill(s) na biblioteca: ${lib.map((s) => s.name).join(', ') || '(nenhuma)'}`);
    const conflicts = skills.filter((s) => s.conflict);
    for (const c of conflicts) log(`  pulada: ${c.conflict}. Renomeie a pasta (e o name:) na biblioteca ou remova a outra.`);
    const toAdd = skills.filter((s) => !s.conflict).map((s) => s.name);
    const result = { added: [], removed: [], conflicts: conflicts.map((c) => c.name) };
    const step = async (args) => {
      log('');
      log(`$ ${this.display(args)}`);
      const r = await this.exec(args, { cwd: this.home, timeoutMs: this.opTimeoutMs, onLine: (l) => log(l) });
      if (r.error) throw new Error(`Não foi possível rodar o skills: ${r.error}`);
      if (r.timedOut) throw new Error('O skills passou do tempo limite.');
      return r;
    };
    if (toAdd.length) {
      this.tasks.progress(taskId, `Instalando ${toAdd.length} skill(s)…`);
      const r = await step(['add', dir, '-g', ...toAdd.flatMap((n) => ['-s', n]), ...this.agentArgs(agents), '-y', '--json']);
      const json = jsonFrom(r.text);
      const failed = Array.isArray(json) ? json.filter((x) => x && x.status === 'failed') : [];
      if (r.code !== 0 || failed.length) throw new Error(failed.length ? failed.map((f) => f.error || f.name).join(' · ') : `skills add saiu com código ${r.code}.`);
      result.added = toAdd;
    }
    if (stale.length) {
      this.tasks.progress(taskId, `Removendo ${stale.length} skill(s) que saíram da biblioteca…`);
      const r = await step(['remove', ...stale, '-g', '-a', '*', '-y']);
      if (r.code !== 0) throw new Error(`skills remove saiu com código ${r.code}.`);
      result.removed = stale;
    }
    const parts = [`${result.added.length} sincronizada(s)`];
    if (result.removed.length) parts.push(`${result.removed.length} removida(s): ${result.removed.join(', ')}`);
    if (result.conflicts.length) parts.push(`${result.conflicts.length} pulada(s) por conflito de nome: ${result.conflicts.join(', ')}`);
    const summary = `${parts.join(' · ')}.`;
    log('');
    log(summary);
    this.lastSync = { at: this.now(), status: result.conflicts.length ? 'warning' : 'completed', summary, reason, ...result };
    this.tasks.finish(taskId, { status: 'completed', summary });
  }
}

module.exports = { SkillsManager, AGENTS, jsonFrom, parseFind, parseList, parseCheck, frontmatterName, samePath, skillsCliPath, skillsCliVersion };
