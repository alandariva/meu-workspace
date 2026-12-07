'use strict';
// Keeps the search index up to date with the three places conversations live: the app's own
// sessions (userData/sessions), Claude Code's transcripts and the Codex threads. Only what
// changed is read again. Read-only with respect to the sessions and to the CLIs' data.
// Nothing here calls a model.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const claudeHistory = require('../history/claude-history');
const codexHistory = require('../history/codex-history');
const { docsOfTranscript } = require('./text');
const { detailsFile, metadataFile, withDetails } = require('../transcript-data');

const ALL_ITEMS = 1e9; // index whole histories, not just what an import would show
const PROGRESS_MS = 250;

const breathe = () => new Promise((r) => setImmediate(r)); // lets queued queries run
const message = (e) => String(e?.message || e).slice(0, 300);

const signature = (st) => `${Math.round(st.mtimeMs)}:${st.size}`;

// A pseudo document so a conversation is also found by its title.
const titleDoc = (title, ts) => (title ? [{ item: '', ord: 0, kind: 'title', ts, msg: title }] : []);

class SearchIndexer {
  /**
   * @param {object} o
   * @param {import('./index-db').SearchIndex} o.index
   * @param {string} o.userData
   * @param {(codexPath: string) => object} [o.createCodexCatalog]
   * @param {(status: object) => void} [o.onStatus]
   */
  constructor({ index, userData, createCodexCatalog, onStatus }) {
    this.index = index;
    this.userData = userData;
    this.sessionsDir = path.join(userData, 'sessions');
    this.createCodexCatalog = createCodexCatalog || ((codexPath) => codexHistory.createCatalog({ codexPath }));
    this.onStatus = onStatus || (() => {});
    this.codex = null;
    this.codexPath = null;
    this.running = null;
    this.again = null;
    this.lastEmit = 0;
    this.closed = false;
    this.state = { running: false, done: 0, total: 0, errors: {}, finishedAt: null };
  }

  status() { return { ...this.state, ...(this.closed ? {} : this.index.stats()) }; }

  emit(force = false) {
    if (this.closed || (!force && Date.now() - this.lastEmit < PROGRESS_MS)) return;
    this.lastEmit = Date.now();
    this.onStatus(this.status());
  }

  /** One pass at a time; a request made during a pass runs another one right after. */
  sync(opts = {}) {
    if (this.running) { this.again = opts; return this.running; }
    this.state = { ...this.state, running: true, done: 0, total: 0 };
    this.emit(true);
    this.running = (async () => {
      try {
        let next = opts;
        while (next && !this.closed) {
          this.again = null;
          await this.pass(next);
          next = this.again;
        }
      } catch (e) {
        this.state.errors = { ...this.state.errors, app: message(e) };
      } finally {
        this.running = null;
        this.state = { ...this.state, running: false, finishedAt: Date.now() };
        this.emit(true);
      }
    })();
    return this.running;
  }

  async pass({ codexPath } = {}) {
    const errors = {};
    this.state.errors = errors;
    await this.syncApp(errors);

    // Sessions the app already has are searched through the app's copy, not the CLI's.
    const indexed = this.index.conversations();
    const known = knownNative(indexed.values());
    for (const c of indexed.values()) if (c.origin === 'cli' && known.has(c.key)) { this.index.remove(c.key); indexed.delete(c.key); }

    const pending = [
      ...(await this.pendingClaude(indexed, known, errors)),
      ...(await this.pendingCodex(indexed, known, errors, codexPath)),
    ].sort((a, b) => b.updatedAt - a.updatedAt); // newest first: usually what is being looked for
    await this.process(pending, errors);
  }

  async process(jobs, errors) {
    this.state.total += jobs.length;
    this.emit(true);
    for (const job of jobs) {
      if (this.closed) return;
      try {
        await job.run();
      } catch (e) {
        // Not recorded as indexed: tried again on the next pass.
        errors.failed = (errors.failed || 0) + 1;
        errors.lastFailure = message(e);
      }
      this.state.done++;
      this.emit();
      await breathe();
    }
  }

  // ---------------------------------------------------------------- app sessions
  async syncApp(errors) {
    let names = [];
    try { names = (await fsp.readdir(this.sessionsDir)).filter((n) => n.endsWith('.json')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const indexed = this.index.conversations();
    const present = new Set();
    const jobs = [];
    for (const n of names) {
      const id = n.slice(0, -5);
      const key = `app:${id}`;
      const file = path.join(this.sessionsDir, n);
      let st;
      try { st = await fsp.stat(file); } catch { continue; }
      present.add(key);
      const sig = await this.appSignature(id, st);
      if (indexed.get(key)?.sig === sig) continue;
      jobs.push({ updatedAt: st.mtimeMs, run: () => this.readApp(id, st, sig) });
    }
    for (const c of indexed.values()) if (c.origin === 'app' && !present.has(c.key)) this.index.remove(c.key);
    await this.process(jobs, errors);
  }

  async appSignature(id, st) {
    const stamp = async (file) => {
      try { return signature(await fsp.stat(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; return ''; }
    };
    const [meta, details] = await Promise.all([stamp(metadataFile(this.userData, id)), stamp(detailsFile(this.userData, id))]);
    return `${signature(st)}/${meta}/${details}`;
  }

  async readApp(id, st, sig) {
    const data = JSON.parse(await fsp.readFile(path.join(this.sessionsDir, `${id}.json`), 'utf8'));
    let meta = data.meta;
    try { meta = JSON.parse(await fsp.readFile(metadataFile(this.userData, id), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!meta?.id) return;
    const key = `app:${id}`;
    const items = data.snapshot?.items || [];
    const updatedAt = meta.updatedAt || st.mtimeMs;
    const docs = withDetails(detailsFile(this.userData, id), (read) => docsOfTranscript(items, read));
    this.index.replace({
      key, origin: 'app', provider: meta.provider, sessionId: meta.id, nativeId: meta.nativeId, cwd: meta.cwd,
      title: meta.title, updatedAt, items: Math.max(1, items.length), sig,
      extra: { forkOnResume: !!meta.forkOnResume, imported: meta.imported || null, agentName: meta.agentName || null },
    }, [...titleDoc(meta.title, updatedAt), ...docs]);
  }

  /** One app session, read right away if it changed (searching inside the open conversation). */
  async indexSession(id) {
    if (!/^[\w.-]+$/.test(String(id))) throw new Error('Sessão inválida.');
    let st;
    try { st = await fsp.stat(path.join(this.sessionsDir, `${id}.json`)); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      this.index.remove(`app:${id}`);
      return false;
    }
    const sig = await this.appSignature(id, st);
    if (this.index.conversation(`app:${id}`)?.sig === sig) return false;
    await this.readApp(id, st, sig);
    return true;
  }

  // ---------------------------------------------------------------- Claude Code
  async pendingClaude(indexed, known, errors) {
    let files;
    try { files = await claudeHistory.listAllFiles(); } catch (e) { errors.claude = message(e); return []; }
    const present = new Set();
    const jobs = [];
    for (const f of files) {
      const key = `claude:${f.nativeId}`;
      if (known.has(key) || present.has(key)) continue; // files are newest first: the newest copy wins
      present.add(key);
      const sig = `${Math.round(f.mtimeMs)}:${f.size}`;
      if (indexed.get(key)?.sig === sig) continue;
      jobs.push({
        updatedAt: f.mtimeMs,
        run: async () => {
          const conv = { key, origin: 'cli', provider: 'claude', nativeId: f.nativeId, sig, updatedAt: f.mtimeMs, items: 0, extra: { file: f.file, dirName: f.dirName } };
          const d = await claudeHistory.describeFile(f);
          if (!d) return this.index.replace(conv, []); // bookkeeping only: remember it was seen
          const { items } = await claudeHistory.loadTranscript({ nativeId: f.nativeId, file: f.file, maxItems: ALL_ITEMS });
          this.index.replace({
            ...conv, cwd: d.cwd, title: d.title, updatedAt: d.updatedAt, items: items.length,
            extra: { ...conv.extra, createdAt: d.createdAt, model: d.model, messageCount: d.messageCount },
          }, [...titleDoc(d.title, d.updatedAt), ...docsOfTranscript(items)]);
        },
      });
    }
    for (const c of indexed.values()) if (c.provider === 'claude' && c.origin === 'cli' && !present.has(c.key)) this.index.remove(c.key);
    return jobs;
  }

  // ---------------------------------------------------------------- Codex
  catalog(codexPath) {
    if (this.codex && codexPath === this.codexPath) return this.codex;
    this.codex?.close?.();
    this.codexPath = codexPath;
    this.codex = this.createCodexCatalog(codexPath);
    return this.codex;
  }

  async pendingCodex(indexed, known, errors, codexPath) {
    if (!codexPath) return [];
    let threads;
    let complete;
    try {
      const catalog = this.catalog(codexPath);
      threads = await catalog.listSessions({ allFolders: true, limit: 5000, maxScan: 20000, counts: false });
      complete = !catalog.lastListStats?.capped && !catalog.lastListStats?.stoppedEarly;
    } catch (e) {
      errors.codex = message(e); // keep what was indexed before
      return [];
    }
    const present = new Set();
    const jobs = [];
    for (const t of threads) {
      const key = `codex:${t.nativeId}`;
      if (known.has(key)) continue;
      present.add(key);
      const sig = `${t.updatedAt}:${t.sizeBytes ?? ''}`;
      const prev = indexed.get(key);
      if (prev?.sig === sig) {
        if (prev.title !== t.title) this.index.db.prepare('UPDATE conv SET title = ? WHERE key = ?').run(t.title, key);
        continue;
      }
      jobs.push({
        updatedAt: t.updatedAt,
        run: async () => {
          const { items } = await this.catalog(codexPath).loadTranscript({ nativeId: t.nativeId, maxItems: ALL_ITEMS });
          // The last notice the converter adds is about the import itself.
          const body = items.filter((it) => !(it.type === 'notice' && /^Histórico importado do Codex/.test(it.text)));
          this.index.replace({
            key, origin: 'cli', provider: 'codex', nativeId: t.nativeId, cwd: t.cwd, title: t.title, updatedAt: t.updatedAt, items: body.length, sig,
            extra: { createdAt: t.createdAt, model: t.model, gitBranch: t.gitBranch },
          }, [...titleDoc(t.title, t.updatedAt), ...docsOfTranscript(body)]);
        },
      });
    }
    if (complete) for (const c of indexed.values()) if (c.provider === 'codex' && c.origin === 'cli' && !present.has(c.key)) this.index.remove(c.key);
    return jobs;
  }

  // ---------------------------------------------------------------- opening a result
  /** What the app needs to import a conversation that only exists in a CLI (fresh "in use"). */
  async describe(key, { codexPath } = {}) {
    const c = this.index.conversation(key);
    if (!c || c.origin !== 'cli') return null;
    const base = {
      provider: c.provider, nativeId: c.nativeId, cwd: c.cwd, title: c.title, createdAt: c.extra.createdAt || c.updatedAt,
      updatedAt: c.updatedAt, messageCount: c.extra.messageCount ?? null, model: c.extra.model || null, gitBranch: c.extra.gitBranch || null,
      source: null, sizeBytes: null, inUse: false,
    };
    if (c.provider === 'claude') {
      let st;
      try { st = await fsp.stat(c.extra.file); } catch { return null; } // deleted since indexed
      const d = await claudeHistory.describeFile({ nativeId: c.nativeId, dirName: c.extra.dirName, file: c.extra.file, size: st.size, mtimeMs: st.mtimeMs });
      return d ? { ...base, ...d } : null;
    }
    try {
      const r = await this.catalog(codexPath || this.codexPath).request('thread/read', { threadId: c.nativeId, includeTurns: false });
      base.inUse = r?.thread?.status?.type === 'active';
    } catch { /* unknown: treated as free, as the project page does when it cannot tell */ }
    return base;
  }

  close() {
    this.closed = true;
    this.codex?.close?.();
    this.codex = null;
  }
}

/** Native conversations the app's sessions already cover ('claude:<id>' / 'codex:<id>'). */
function knownNative(conversations) {
  const known = new Set();
  for (const c of conversations) {
    if (c.origin !== 'app') continue;
    // A pending fork still points at the original, which goes on living in the CLI.
    if (c.nativeId && !c.extra.forkOnResume) known.add(`${c.provider}:${c.nativeId}`);
    const imp = c.extra.imported;
    if (imp?.nativeId && !imp.fork) known.add(`${c.provider}:${imp.nativeId}`);
  }
  return known;
}

module.exports = { SearchIndexer, knownNative };
