'use strict';
// Git history of the vault: every change becomes a commit (grouped per author and session,
// debounced), so anything the AI wrote can be read back and undone.

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const AI_AUTHOR = 'IA (Meu Workspace) <ia@meu-workspace.local>';
const FALLBACK = ['-c', 'user.name=Meu Workspace', '-c', 'user.email=kb@meu-workspace.local'];

class KbGit {
  constructor(dir, { debounceMs = 30000, log = () => {} } = {}) {
    this.dir = dir;
    this.debounceMs = debounceMs;
    this.log = log;
    this.available = null; // null = not checked yet
    this.identity = [];
    this.pending = new Map(); // group key -> { author, sessionId, label, files: Set, timer }
    this.chain = Promise.resolve();
  }

  run(args, { allowFail = false } = {}) {
    return new Promise((resolve, reject) => {
      execFile('git', args, { cwd: this.dir, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
        if (err && !allowFail) return reject(new Error((stderr || err.message).trim()));
        resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  // Serializes git commands (they share .git/index.lock).
  serial(fn) {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => {});
    return p;
  }

  async init() {
    const v = await this.run(['--version'], { allowFail: true }).catch(() => ({ ok: false }));
    this.available = !!v.ok;
    if (!this.available) { this.log('warn', 'git não encontrado: o histórico da base de conhecimento fica desativado'); return false; }
    if (!fs.existsSync(path.join(this.dir, '.git'))) {
      await this.run(['init']);
      this.log('info', `repositório git criado em ${this.dir}`);
    }
    const name = await this.run(['config', 'user.name'], { allowFail: true });
    const email = await this.run(['config', 'user.email'], { allowFail: true });
    this.identity = name.stdout.trim() && email.stdout.trim() ? [] : FALLBACK;
    return true;
  }

  // Schedules a commit of `rel` for a group (author 'ia' | 'humano' | 'externo').
  queue(rel, { author = 'ia', sessionId = null, label = '' } = {}) {
    if (this.available === false) return;
    const key = `${author}:${sessionId || ''}`;
    let g = this.pending.get(key);
    if (!g) { g = { author, sessionId, label, files: new Set(), timer: null }; this.pending.set(key, g); }
    if (label) g.label = label;
    g.files.add(rel);
    clearTimeout(g.timer);
    g.timer = setTimeout(() => { this.commitGroup(key).catch((e) => this.log('warn', `commit falhou: ${e.message}`)); }, this.debounceMs);
    if (g.timer.unref) g.timer.unref();
  }

  async flush() {
    await Promise.all([...this.pending.keys()].map((k) => this.commitGroup(k).catch((e) => this.log('warn', `commit falhou: ${e.message}`))));
    await this.chain;
  }

  commitGroup(key) {
    const g = this.pending.get(key);
    if (!g) return Promise.resolve(null);
    this.pending.delete(key);
    clearTimeout(g.timer);
    return this.serial(async () => {
      if (!this.available) return null;
      // Names are taken literally ("[" is no pattern) and read back NUL-separated: by default git
      // quotes the ones with accents, which then match no file.
      const listed = await this.run(['--literal-pathspecs', 'ls-files', '-z', '--', ...g.files]);
      const tracked = new Set(listed.stdout.split('\0').filter(Boolean));
      // A note created and deleted before the commit is unknown to git: `add` would refuse the group.
      const files = [...g.files].filter((f) => tracked.has(f) || fs.existsSync(path.join(this.dir, f)));
      if (!files.length) return null;
      await this.run(['--literal-pathspecs', ...this.identity, 'add', '-A', '--', ...files]);
      const staged = await this.run(['--literal-pathspecs', 'diff', '--cached', '--no-renames', '--name-only', '-z', '--', ...files]);
      const changed = staged.stdout.split('\0').filter(Boolean);
      if (!changed.length) return null;
      const n = changed.length;
      const what = `${n} ${n === 1 ? 'nota' : 'notas'}`;
      const subject = `kb(${g.author}): ${what}${g.label ? ` — ${g.label.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`;
      const body = changed.map((f) => `- ${f}`).join('\n') + (g.sessionId ? `\n\nSessao: ${g.sessionId}` : '');
      const args = ['--literal-pathspecs', ...this.identity, 'commit', '-q', '-m', subject, '-m', body];
      if (g.author === 'ia') args.push(`--author=${AI_AUTHOR}`);
      args.push('--', ...changed);
      await this.run(args);
      const sha = (await this.run(['rev-parse', 'HEAD'])).stdout.trim();
      return { sha, subject, files: changed };
    }).catch((e) => {
      // Not committed (another git holds the index, say): these files go with the group's next commit.
      const now = this.pending.get(key);
      if (now) for (const f of g.files) now.files.add(f);
      else this.pending.set(key, { ...g, timer: null });
      throw e;
    });
  }

  // Recent commits: [{ sha, autor, ia, ts, assunto, arquivos }].
  async history(limit = 50) {
    if (!this.available) return [];
    const r = await this.run(['-c', 'core.quotepath=false', 'log', `-n${limit}`, '--name-only', '--format=%x1e%H%x1f%an%x1f%at%x1f%s'], { allowFail: true });
    if (!r.ok) return []; // no commits yet
    return r.stdout.split('\x1e').filter((s) => s.trim()).map((chunk) => {
      const [head, ...rest] = chunk.split('\n');
      const [sha, autor, at, assunto] = head.split('\x1f');
      return { sha, autor, ia: /^kb\(ia\)/.test(assunto) || autor.startsWith('IA'), ts: Number(at) * 1000, assunto, arquivos: rest.map((s) => s.trim()).filter(Boolean) };
    });
  }

  async show(sha) {
    const r = await this.run(['-c', 'core.quotepath=false', 'show', '--format=%H%n%an%n%at%n%B', '--stat', '-p', sha]);
    return r.stdout;
  }

  // Undoes a commit with a new commit; aborts and throws on conflicts.
  async revert(sha) {
    await this.flush();
    return this.serial(async () => {
      const r = await this.run([...this.identity, 'revert', '--no-edit', sha], { allowFail: true });
      if (!r.ok) {
        await this.run(['revert', '--abort'], { allowFail: true });
        throw new Error(`não foi possível desfazer: as notas mudaram depois desse commit (${(r.stderr || r.stdout).trim().split('\n')[0]})`);
      }
      return (await this.run(['rev-parse', 'HEAD'])).stdout.trim();
    });
  }

  dispose() {
    for (const g of this.pending.values()) clearTimeout(g.timer);
  }
}

module.exports = { KbGit, AI_AUTHOR };
