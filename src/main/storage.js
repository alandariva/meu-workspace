'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { randomUUID } = require('crypto');
const { detailsFile, metadataFile, validId } = require('./transcript-data');

const DAY = 86400000;
const LOG_AGES = [7, 30, 90];
const DEFAULT_LOG_RETENTION_DAYS = 7;
const SEARCH_SUFFIXES = ['', '-wal', '-shm'];

function info(stat) {
  return stat?.isFile() ? { bytes: stat.size, time: stat.mtimeMs, stamp: `${stat.size}:${stat.mtimeMs}:${stat.ino}` }
    : { bytes: 0, time: 0, stamp: null };
}

async function fileInfo(file) {
  try { return info(await fsp.lstat(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; return info(); }
}

async function directoryBytes(dir) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
  const sizes = await Promise.all(entries.map((e) => {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) return directoryBytes(file);
    return e.isFile() ? fileInfo(file).then((s) => s.bytes) : 0;
  }));
  return sizes.reduce((a, b) => a + b, 0);
}

class StorageService {
  constructor({ sessions, search, getSettings }) {
    this.sessions = sessions;
    this.search = search;
    this.getSettings = getSettings;
    this.root = sessions.userData;
    this.plans = new Map();
  }

  busy(id) {
    const s = this.sessions;
    return s.closing.has(id) || s.sending.has(id) || s.starting?.has(id) || s.providers.get(id)?.busy
      || s.background.has(id) || s.detailsInFlight.has(id)
      || s.queue.some((event) => event.sessionId === id && (event.kind === 'tool.end' || event.kind === 'program.link'));
  }

  async scanLogs() {
    const names = await fsp.readdir(this.sessions.logDir, { withFileTypes: true });
    return Promise.all(names.filter((n) => n.isFile() && n.name.endsWith('.jsonl') && validId(n.name.slice(0, -6))).map(async (n) => {
      const id = n.name.slice(0, -6);
      const file = this.sessions.logFile(id);
      return { id, file, ...await fileInfo(file) };
    }));
  }

  async searchFiles() {
    return Promise.all(SEARCH_SUFFIXES.map((suffix) => fileInfo(this.search.dbFile + suffix)));
  }

  async usage() {
    const [logs, search, attachments, sessions] = await Promise.all([
      this.scanLogs(), this.searchFiles(), directoryBytes(path.join(this.root, 'attachments')),
      Promise.all(this.sessions.list().map(async ({ id, title }) => {
        const [transcript, meta, detail] = await Promise.all([
          fileInfo(this.sessions.file(id)), fileInfo(metadataFile(this.root, id)), fileInfo(detailsFile(this.root, id)),
        ]);
        return { id, title, transcript: transcript.bytes + meta.bytes, details: detail.bytes, busy: !!this.busy(id) };
      })),
    ]);
    const logBytes = new Map(logs.map(({ id, bytes }) => [id, bytes]));
    const rows = sessions.map((s) => ({ ...s, logs: logBytes.get(s.id) || 0 }));
    rows.sort((a, b) => (b.transcript + b.details + b.logs) - (a.transcript + a.details + a.logs));
    return {
      path: this.root,
      totals: {
        transcripts: rows.reduce((total, row) => total + row.transcript, 0),
        details: rows.reduce((total, row) => total + row.details, 0),
        logs: logs.reduce((total, row) => total + row.bytes, 0),
        search: search.reduce((total, file) => total + file.bytes, 0), attachments,
      },
      sessions: rows,
    };
  }

  async plan({ kind, days, sessionId }) {
    if (!['logs', 'details', 'search'].includes(kind)) throw new Error('Tipo de limpeza inválido.');
    if (kind === 'logs' && !LOG_AGES.includes(days)) throw new Error('Prazo inválido.');
    if (sessionId && !this.sessions.metas.has(sessionId)) throw new Error('Sessão não encontrada.');
    let candidates;
    let skipped = 0;
    if (kind === 'logs') {
      const cutoff = Date.now() - days * DAY;
      candidates = (await this.scanLogs()).filter((log) => log.bytes && log.time < cutoff && (!sessionId || log.id === sessionId));
    } else if (kind === 'details') {
      const ids = sessionId ? [sessionId] : [...this.sessions.metas.keys()];
      candidates = [];
      for (const id of ids) {
        if (this.busy(id)) { skipped++; continue; }
        try {
          const result = await this.sessions.transcripts.call('preview', id);
          if (result.bytes) candidates.push({ id, ...result });
        } catch (e) {
          skipped++;
          console.warn(`A sessão ${id} foi ignorada na prévia de limpeza: ${e.message}`);
        }
      }
    } else {
      const files = await this.searchFiles();
      const bytes = files.reduce((total, f) => total + f.bytes, 0);
      candidates = bytes ? [{ bytes, stamp: files.map((f) => f.stamp).join('/') }] : [];
    }
    const entries = candidates.filter((c) => {
      if (!c.id || !this.busy(c.id)) return true;
      skipped++;
      return false;
    });
    const token = randomUUID();
    this.plans.set(kind, { token, entries });
    const items = entries.map(({ id, bytes }) => ({
      id: id || 'search', bytes, title: id ? this.sessions.metas.get(id)?.title || `${id}.jsonl` : 'Índice de busca',
    }));
    return { token, count: entries.length, bytes: items.reduce((n, entry) => n + entry.bytes, 0), skipped, items };
  }

  async deleteLog(entry) {
    const { id, file, stamp } = entry;
    if (this.busy(id)) return null;
    const stream = this.sessions.logStreams.get(id);
    if (stream) {
      this.sessions.logStreams.delete(id);
      await new Promise((resolve) => {
        if (stream.closed) return resolve();
        stream.once('close', resolve);
        stream.end();
      });
    }
    // The final check and unlink run together: a new append cannot reopen this path between them.
    if (this.busy(id) || this.sessions.logStreams.has(id)) return null;
    const current = info(fs.lstatSync(file, { throwIfNoEntry: false }));
    if (current.stamp !== stamp) return null;
    fs.unlinkSync(file);
    return current.bytes;
  }

  async execute(kind, entries) {
    const result = { bytes: 0, count: 0, skipped: 0, details: {}, errors: [] };
    for (const entry of entries) {
      try {
        let bytes = null;
        if (kind === 'logs') bytes = await this.deleteLog(entry);
        if (kind === 'details' && !this.busy(entry.id)) {
          const removed = await this.sessions.transcripts.call('prune', entry.id, { stamp: entry.stamp });
          if (removed) {
            bytes = removed.bytes;
            result.details[entry.id] = removed.refs;
            if (this.search.worker) {
              try { await this.search.refresh(entry.id); }
              catch (e) { result.errors.push(`Índice de busca: ${e.message}`); }
            }
          }
        }
        if (kind === 'search' && (await this.searchFiles()).map((f) => f.stamp).join('/') === entry.stamp) {
          await this.search.clear();
          bytes = entry.bytes;
        }
        if (bytes === null) result.skipped++;
        else { result.bytes += bytes; result.count++; }
      } catch (e) { result.errors.push(e.message); }
    }
    return result;
  }

  async clean(token) {
    for (const [kind, plan] of this.plans) {
      if (plan.token !== token) continue;
      this.plans.delete(kind);
      return this.execute(kind, plan.entries);
    }
    throw new Error('Prévia indisponível. Calcule novamente o espaço a liberar.');
  }

  async retainLogs() {
    const days = this.getSettings().logRetentionDays ?? DEFAULT_LOG_RETENTION_DAYS;
    if (!LOG_AGES.includes(days)) return;
    const cutoff = Date.now() - days * DAY;
    const entries = (await this.scanLogs()).filter((log) => log.bytes && log.time < cutoff);
    const result = await this.execute('logs', entries);
    if (result.errors.length) console.error('Retenção de logs:', result.errors.join('\n'));
  }
}

module.exports = { StorageService, LOG_AGES, DEFAULT_LOG_RETENTION_DAYS };
