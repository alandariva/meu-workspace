'use strict';
// Search index of the conversations (SQLite + FTS5, via node:sqlite). It is a cache: the app
// sessions and the CLIs' own history are the truth and the file can be deleted at any time.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { parseQuery, snippetOf, SCOPES } = require('./text');

const SCHEMA_VERSION = 1;
const COLS = ['msg', 'think', 'cmd', 'out', 'file'];
const RANK = 'bm25(fts, 3.0, 1.0, 2.0, 1.0, 2.0)';

const WIN = process.platform === 'win32';
// A conversation's folder in comparable form: '/' separators, case ignored on Windows.
const CWD = WIN ? "rtrim(lower(replace(coalesce(c.cwd, ''), '\\', '/')), '/')" : "rtrim(coalesce(c.cwd, ''), '/')";
const UNDER = `instr(${CWD} || '/', ?) = 1`;
const folderPrefix = (p) => {
  const s = String(p).replace(WIN ? /\\/g : /(?!)/g, '/').replace(/\/+$/, '');
  return `${WIN ? s.replace(/[A-Z]/g, (c) => c.toLowerCase()) : s}/`;
};

class SearchIndex {
  constructor(file) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = this.open();
  }

  wipe() {
    if (this.file !== ':memory:') for (const s of ['', '-wal', '-shm']) fs.rmSync(this.file + s, { force: true });
  }

  open() {
    let db;
    try {
      db = new DatabaseSync(this.file);
      const v = db.prepare('PRAGMA user_version').get().user_version;
      if (v !== SCHEMA_VERSION) { db.close(); this.wipe(); db = new DatabaseSync(this.file); }
    } catch {
      // Corrupt cache: start over.
      try { db?.close(); } catch { /* never opened */ }
      this.wipe();
      db = new DatabaseSync(this.file);
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS conv(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, provider TEXT NOT NULL,
        sessionId TEXT, nativeId TEXT, cwd TEXT, title TEXT, updatedAt INTEGER, items INTEGER, sig TEXT, extra TEXT);
      CREATE TABLE IF NOT EXISTS doc(id INTEGER PRIMARY KEY, conv INTEGER NOT NULL, item TEXT, part TEXT, parents TEXT, ord INTEGER,
        kind TEXT, label TEXT, ts INTEGER, error INTEGER);
      CREATE INDEX IF NOT EXISTS doc_conv ON doc(conv);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(${COLS.join(', ')}, tokenize = 'unicode61 remove_diacritics 2');
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
    return db;
  }

  close() { try { this.db.close(); } catch { /* already closed */ } }

  /** Indexed conversations: key -> row (to skip the unchanged ones). */
  conversations() {
    const m = new Map();
    for (const r of this.db.prepare('SELECT * FROM conv').all()) m.set(r.key, toConv(r));
    return m;
  }

  conversation(key) {
    const r = this.db.prepare('SELECT * FROM conv WHERE key = ?').get(key);
    return r ? toConv(r) : null;
  }

  transaction(fn) {
    this.db.exec('BEGIN');
    try { fn(); this.db.exec('COMMIT'); } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  deleteDocs(convId) {
    this.db.prepare('DELETE FROM fts WHERE rowid IN (SELECT id FROM doc WHERE conv = ?)').run(convId);
    this.db.prepare('DELETE FROM doc WHERE conv = ?').run(convId);
  }

  /** Replaces a conversation and all its documents. */
  replace(conv, docs) {
    this.transaction(() => {
      const prev = this.db.prepare('SELECT id FROM conv WHERE key = ?').get(conv.key);
      if (prev) { this.deleteDocs(prev.id); this.db.prepare('DELETE FROM conv WHERE id = ?').run(prev.id); }
      const { lastInsertRowid: id } = this.db.prepare(`INSERT INTO conv(key, origin, provider, sessionId, nativeId, cwd, title, updatedAt, items, sig, extra)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(conv.key, conv.origin, conv.provider, conv.sessionId || null, conv.nativeId || null, conv.cwd || null,
        conv.title || '', Math.round(conv.updatedAt || 0), conv.items || 0, conv.sig || '', JSON.stringify(conv.extra || {}));
      const addDoc = this.db.prepare('INSERT INTO doc(conv, item, part, parents, ord, kind, label, ts, error) VALUES(?,?,?,?,?,?,?,?,?)');
      const addText = this.db.prepare(`INSERT INTO fts(rowid, ${COLS.join(', ')}) VALUES(?,?,?,?,?,?)`);
      for (const d of docs) {
        const r = addDoc.run(id, d.item || '', d.part || null, d.parents?.length ? JSON.stringify(d.parents) : null, d.ord ?? 0,
          d.kind, d.label || null, Math.round(d.ts || 0), d.error ? 1 : 0);
        addText.run(r.lastInsertRowid, ...COLS.map((c) => d[c] || ''));
      }
    });
  }

  remove(key) {
    const r = this.db.prepare('SELECT id FROM conv WHERE key = ?').get(key);
    if (!r) return;
    this.transaction(() => { this.deleteDocs(r.id); this.db.prepare('DELETE FROM conv WHERE id = ?').run(r.id); });
  }

  stats() {
    return {
      conversations: this.db.prepare('SELECT count(*) AS n FROM conv WHERE items > 0').get().n,
      docs: this.db.prepare('SELECT count(*) AS n FROM doc').get().n,
    };
  }

  /**
   * Conversations with matches, each with its best (or newest) hits.
   * @param {{ q: string, scope?: string, provider?: string, origin?: string, sort?: 'relevance'|'recent',
   *           limit?: number, perConversation?: number, key?: string,
   *           folder?: string|string[], exclude?: string[], titles?: boolean }} o
   *   key: only that conversation; folder: only the ones in it (minus the `exclude` folders); a
   *   list of folders (a project's current and previous paths) matches any of them
   */
  search({ q, scope = 'all', provider, origin, sort = 'relevance', limit = 40, perConversation = 3, key, folder, exclude, titles = true } = {}) {
    const query = parseQuery(q, scope);
    if (!query) return { groups: [], hits: 0, conversations: 0, terms: [], tooShort: true };
    const where = [];
    const args = [];
    if (provider) { where.push('c.provider = ?'); args.push(provider); }
    if (origin) { where.push('c.origin = ?'); args.push(origin); }
    if (key) { where.push('c.key = ?'); args.push(key); }
    if (!titles) where.push("d.kind <> 'title'");
    const folders = (Array.isArray(folder) ? folder : [folder]).filter(Boolean);
    if (folders.length) { where.push(`(${folders.map(() => UNDER).join(' OR ')})`); args.push(...folders.map(folderPrefix)); }
    for (const x of exclude || []) { where.push(`NOT ${UNDER}`); args.push(folderPrefix(x)); }
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const matched = `WITH m AS MATERIALIZED (SELECT rowid AS id, ${RANK} AS score FROM fts WHERE fts MATCH ?),
      h AS MATERIALIZED (SELECT d.*, m.score FROM m JOIN doc d ON d.id = m.id JOIN conv c ON c.id = d.conv ${filter})`;
    const groupOrder = sort === 'recent' ? 'last DESC, best' : 'best, last DESC';
    const hitOrder = sort === 'recent' ? 'ts DESC, score' : 'score, ts DESC';
    const rows = this.db.prepare(`${matched},
      g AS (SELECT conv, count(*) AS n, min(score) AS best, max(ts) AS last FROM h GROUP BY conv),
      t AS (SELECT conv, n, best, last, sum(n) OVER () AS hits, count(*) OVER () AS convs FROM g ORDER BY ${groupOrder} LIMIT ?),
      r AS (SELECT h.*, row_number() OVER (PARTITION BY h.conv ORDER BY ${hitOrder}) AS rn FROM h WHERE h.conv IN (SELECT conv FROM t))
      SELECT r.id, r.conv, r.item, r.part, r.parents, r.ord, r.kind, r.label, r.ts, r.error, t.n, t.best, t.last, t.hits, t.convs
      FROM r JOIN t ON t.conv = r.conv WHERE r.rn <= ?
      ORDER BY ${sort === 'recent' ? 't.last DESC, t.best' : 't.best, t.last DESC'}, t.conv, r.rn`)
      .all(query.match, ...args, Math.max(1, Math.min(limit, 200)), Math.max(1, Math.min(perConversation, 300)));

    const snippets = this.snippets(query.terms, rows.map((r) => r.id), SCOPES[scope]);
    const byConv = new Map();
    for (const r of rows) {
      let g = byConv.get(r.conv);
      if (!g) {
        const { id: _id, sig: _sig, extra, ...conv } = toConv(this.db.prepare('SELECT * FROM conv WHERE id = ?').get(r.conv));
        g = { ...conv, agentName: extra.agentName || null, count: r.n, hits: [] };
        byConv.set(r.conv, g);
      }
      g.hits.push({
        item: r.item || '', part: r.part || null, parents: r.parents ? JSON.parse(r.parents) : [], ord: r.ord,
        kind: r.kind, label: r.label || null, ts: r.ts || 0, error: !!r.error,
        ...(snippets.get(r.id) || { column: 'msg', snippet: '' }),
      });
    }
    return { groups: [...byConv.values()], hits: rows[0]?.hits || 0, conversations: rows[0]?.convs || 0, terms: query.terms };
  }

  /** For each document shown: the column that matched and a short excerpt with marks. */
  snippets(terms, ids, scopeColumns) {
    const out = new Map();
    if (!ids.length) return out;
    const columns = scopeColumns || COLS;
    const rows = this.db.prepare(`SELECT rowid AS id, ${columns.join(', ')} FROM fts WHERE rowid IN (${ids.map(() => '?').join(',')})`).all(...ids);
    for (const r of rows) out.set(r.id, snippetOf(r, terms));
    return out;
  }
}

function toConv(r) {
  let extra = {};
  try { extra = JSON.parse(r.extra || '{}'); } catch { /* keep empty */ }
  return { ...r, extra };
}

module.exports = { SearchIndex };
