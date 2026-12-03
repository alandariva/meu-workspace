'use strict';
// External CLI history for a project folder: sessions created directly in Claude Code or
// Codex (outside this app), listed per folder and importable into the app to continue them.
// Read-only with respect to the CLIs' own data.

const claudeHistory = require('./claude-history');
const codexHistory = require('./codex-history');

const CACHE_MS = 20000;

class HistoryService {
  constructor({ getCommandPath }) {
    this.getCommandPath = getCommandPath;
    this.cache = new Map(); // folder -> { at, result }
    this.codex = null;
  }

  codexCatalog() {
    if (!this.codex) {
      const command = this.getCommandPath('codex');
      this.codex = codexHistory.createCatalog({ codexPath: command });
    }
    return this.codex;
  }

  // knownNative: Map(`${provider}:${nativeId}` -> app session id) for sessions already in the app.
  async list(folder, { knownNative = new Map(), force = false } = {}) {
    const hit = this.cache.get(folder);
    if (!force && hit && Date.now() - hit.at < CACHE_MS) return this.mark(hit.result, knownNative);
    const errors = {};
    const [claude, codex] = await Promise.allSettled([
      claudeHistory.listSessions({ folder, limit: 300 }),
      this.codexCatalog().listSessions({ folder, limit: 300 }),
    ]);
    const sessions = [];
    if (claude.status === 'fulfilled') sessions.push(...claude.value); else errors.claude = String(claude.reason?.message || claude.reason);
    if (codex.status === 'fulfilled') sessions.push(...codex.value); else errors.codex = String(codex.reason?.message || codex.reason);
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const result = { sessions, errors, scannedAt: Date.now() };
    this.cache.set(folder, { at: Date.now(), result });
    return this.mark(result, knownNative);
  }

  mark(result, knownNative) {
    return {
      ...result,
      sessions: result.sessions.map((s) => ({ ...s, importedId: knownNative.get(`${s.provider}:${s.nativeId}`) || null })),
    };
  }

  async transcript(desc) {
    // A search result older than the usual window asks for enough items to include it.
    const maxItems = Math.min(100000, Math.max(600, Math.floor(Number(desc.maxItems) || 0)));
    const opts = { nativeId: desc.nativeId, cwd: desc.cwd, maxItems };
    if (desc.provider === 'claude') return claudeHistory.loadTranscript(opts);
    if (desc.provider === 'codex') return this.codexCatalog().loadTranscript(opts);
    throw new Error(`Histórico não suportado para ${desc.provider}`);
  }

  invalidate() { this.cache.clear(); }

  dispose() {
    try { this.codex && this.codex.close && this.codex.close(); } catch { /* ignore */ }
    this.codex = null;
  }
}

module.exports = { HistoryService };
