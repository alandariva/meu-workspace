'use strict';
// Search index of the vault (SQLite + FTS5, via node:sqlite). It is a cache: the Markdown
// files are the truth and the index can be deleted and rebuilt at any time.

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { fold } = require('./markdown');

// Also raised when notes are read differently: unchanged files are only read again in a new index.
const SCHEMA_VERSION = 3;

const STOP = new Set(('a o e de da do das dos em no na nos nas um uma uns umas para por com sem que se ao aos as os ou the of to and in on for is are como mais muito ja nao sim sobre entre isso esse essa este esta ser ter foi era').split(' '));

function terms(q) {
  return [...new Set(fold(q).split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !STOP.has(t)))].slice(0, 12);
}

class KbIndex {
  constructor(file) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = this.open();
  }

  open() {
    let db;
    try {
      db = new DatabaseSync(this.file);
      const v = db.prepare('PRAGMA user_version').get().user_version;
      if (v !== SCHEMA_VERSION) {
        db.close();
        if (this.file !== ':memory:') for (const s of ['', '-wal', '-shm']) fs.rmSync(this.file + s, { force: true });
        db = new DatabaseSync(this.file);
      }
    } catch {
      // Corrupt cache: start over.
      if (this.file !== ':memory:') for (const s of ['', '-wal', '-shm']) fs.rmSync(this.file + s, { force: true });
      db = new DatabaseSync(this.file);
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS notes(path TEXT PRIMARY KEY, slug TEXT, tipo TEXT, titulo TEXT, resumo TEXT,
        projeto TEXT, dono TEXT, status TEXT, tags TEXT, fields TEXT, mtime INTEGER, size INTEGER, atualizado TEXT);
      CREATE INDEX IF NOT EXISTS notes_slug ON notes(slug);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(path UNINDEXED, titulo, resumo, tags, corpo, tokenize = 'unicode61 remove_diacritics 2');
      CREATE TABLE IF NOT EXISTS links(src TEXT, dst TEXT);
      CREATE INDEX IF NOT EXISTS links_dst ON links(dst);
      CREATE INDEX IF NOT EXISTS links_src ON links(src);
      CREATE TABLE IF NOT EXISTS vals(path TEXT, key TEXT, value TEXT);
      CREATE INDEX IF NOT EXISTS vals_kv ON vals(key, value);
      CREATE INDEX IF NOT EXISTS vals_path ON vals(path);
      CREATE TABLE IF NOT EXISTS tasks(path TEXT, line INTEGER, id TEXT, texto TEXT, feito INTEGER, prazo TEXT);
      CREATE INDEX IF NOT EXISTS tasks_path ON tasks(path);
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
    return db;
  }

  close() { try { this.db.close(); } catch { /* already closed */ } }

  // Known files: path -> { mtime, size } (to skip unchanged files on a rescan).
  known() {
    const m = new Map();
    for (const r of this.db.prepare('SELECT path, mtime, size FROM notes').all()) m.set(r.path, { mtime: r.mtime, size: r.size });
    return m;
  }

  upsert(doc) {
    const db = this.db;
    db.exec('BEGIN');
    try {
      this._delete(doc.path);
      db.prepare(`INSERT INTO notes(path, slug, tipo, titulo, resumo, projeto, dono, status, tags, fields, mtime, size, atualizado)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(doc.path, doc.slug, doc.tipo || null, doc.titulo, doc.resumo || null,
        doc.projeto || null, doc.dono || null, doc.status || null, (doc.tags || []).join(' '), JSON.stringify(doc.fields || {}),
        Math.round(doc.mtime || 0), doc.size || 0, doc.atualizado || null);
      db.prepare('INSERT INTO fts(path, titulo, resumo, tags, corpo) VALUES(?,?,?,?,?)')
        .run(doc.path, doc.titulo || '', doc.resumo || '', (doc.tags || []).join(' '), doc.body || '');
      const link = db.prepare('INSERT INTO links(src, dst) VALUES(?,?)');
      for (const dst of doc.links || []) link.run(doc.path, dst);
      const val = db.prepare('INSERT INTO vals(path, key, value) VALUES(?,?,?)');
      for (const [k, vs] of Object.entries(doc.vals || {})) for (const v of vs) val.run(doc.path, k, v);
      const task = db.prepare('INSERT INTO tasks(path, line, id, texto, feito, prazo) VALUES(?,?,?,?,?,?)');
      for (const t of doc.tasks || []) task.run(doc.path, t.line, t.id, t.text, t.done ? 1 : 0, t.due);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  _delete(p) {
    for (const t of ['notes', 'fts', 'vals', 'tasks']) this.db.prepare(`DELETE FROM ${t} WHERE path = ?`).run(p);
    this.db.prepare('DELETE FROM links WHERE src = ?').run(p);
  }

  remove(p) { this._delete(p); }

  bySlug(slug) {
    return this.db.prepare('SELECT * FROM notes WHERE slug = ? ORDER BY length(path)').all(slug).map(row);
  }

  byPath(p) {
    const r = this.db.prepare('SELECT * FROM notes WHERE path = ?').get(p);
    return r ? row(r) : null;
  }

  slugTaken(slug) { return !!this.db.prepare('SELECT 1 FROM notes WHERE slug = ?').get(slug); }

  taskIdTaken(id) { return !!this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(id); }

  task(id) { return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) || null; }

  // Full-text search: all terms first (prefix match); if nothing, any term.
  search(q, { tipo, projeto, limit = 8 } = {}) {
    const ts = terms(q);
    if (!ts.length) return [];
    const where = [];
    const args = [];
    if (tipo) { where.push('n.tipo = ?'); args.push(tipo); }
    if (projeto) { where.push('n.projeto = ?'); args.push(projeto); }
    const extra = where.length ? ` AND ${where.join(' AND ')}` : '';
    const run = (match) => this.db.prepare(`SELECT n.*, bm25(fts, 0, 10.0, 5.0, 3.0, 1.0) AS score FROM fts JOIN notes n ON n.path = fts.path
      WHERE fts MATCH ?${extra} ORDER BY score LIMIT ?`).all(match, ...args, limit).map(row);
    const quoted = ts.map((t) => `"${t}"*`);
    let rows = run(quoted.join(' AND '));
    if (!rows.length && ts.length > 1) rows = run(quoted.join(' OR '));
    return rows;
  }

  // Structured filters: { tipo, projeto, tag, campo: { key: value }, desde, status, limite }.
  query({ tipo, projeto, tag, campo, desde, status, limite = 30 } = {}) {
    const where = [];
    const args = [];
    if (tipo) { where.push('tipo = ?'); args.push(tipo); }
    if (projeto) { where.push('projeto = ?'); args.push(projeto); }
    if (status) { where.push('status = ?'); args.push(status); }
    if (desde) { where.push('atualizado >= ?'); args.push(desde); }
    if (tag) { where.push("path IN (SELECT path FROM vals WHERE key = 'tags' AND value = ?)"); args.push(fold(tag).replace(/^#/, '')); }
    for (const [k, v] of Object.entries(campo || {})) {
      where.push('path IN (SELECT path FROM vals WHERE key = ? AND value = ?)');
      args.push(k, fold(v));
    }
    const sql = `SELECT * FROM notes${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY coalesce(atualizado, '') DESC, titulo LIMIT ?`;
    return this.db.prepare(sql).all(...args, Math.min(200, limite)).map(row);
  }

  // Values of a field across notes that point to `value` (e.g. people whose "times" has a team).
  withValue(key, value) {
    return this.db.prepare('SELECT n.* FROM vals v JOIN notes n ON n.path = v.path WHERE v.key = ? AND v.value = ? ORDER BY n.titulo')
      .all(key, fold(value)).map(row);
  }

  // How many notes mention a term in their title or summary.
  docFreq(term) {
    try { return this.db.prepare('SELECT count(*) AS n FROM fts WHERE fts MATCH ?').get(`{titulo resumo} : "${String(term).replace(/"/g, '')}"`).n; } catch { return 0; }
  }

  // Links of a note whose target note does not exist.
  dangling(p) {
    return this.db.prepare('SELECT DISTINCT dst FROM links WHERE src = ? AND dst NOT IN (SELECT slug FROM notes)').all(p).map((r) => r.dst);
  }

  backlinks(slug) {
    return this.db.prepare('SELECT DISTINCT n.* FROM links l JOIN notes n ON n.path = l.src WHERE l.dst = ? ORDER BY n.titulo').all(slug).map(row);
  }

  tasks({ abertas = true, ate, projeto, path: p, limite = 100 } = {}) {
    const where = [];
    const args = [];
    if (abertas != null) { where.push('t.feito = ?'); args.push(abertas ? 0 : 1); }
    if (ate) { where.push('t.prazo IS NOT NULL AND t.prazo <= ?'); args.push(ate); }
    if (projeto) { where.push('n.projeto = ?'); args.push(projeto); }
    if (p) { where.push('t.path = ?'); args.push(p); }
    const sql = `SELECT t.*, n.slug, n.titulo, n.projeto FROM tasks t JOIN notes n ON n.path = t.path
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.prazo IS NULL, t.prazo, n.titulo, t.line LIMIT ?`;
    return this.db.prepare(sql).all(...args, limite).map((r) => ({ ...r, feito: !!r.feito }));
  }

  all() { return this.db.prepare('SELECT * FROM notes ORDER BY path').all().map(row); }

  counts() {
    const byTipo = {};
    for (const r of this.db.prepare('SELECT coalesce(tipo, \'\') AS tipo, count(*) AS n FROM notes GROUP BY tipo').all()) byTipo[r.tipo || 'sem tipo'] = r.n;
    const open = this.db.prepare('SELECT count(*) AS n FROM tasks WHERE feito = 0').get().n;
    return { notas: Object.values(byTipo).reduce((a, b) => a + b, 0), porTipo: byTipo, tarefasAbertas: open };
  }
}

function row(r) {
  return { ...r, tags: r.tags ? r.tags.split(' ').filter(Boolean) : [], fields: r.fields ? JSON.parse(r.fields) : {} };
}

module.exports = { KbIndex, terms };
