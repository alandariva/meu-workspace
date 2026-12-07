'use strict';
// Main-process side of the conversation search: starts the worker on first use, forwards the
// renderer's requests to it and its progress to the window.

const path = require('path');
const fs = require('fs').promises;
const { Worker } = require('worker_threads');

const CLOSE_MS = 1500;

class SearchHost {
  /**
   * @param {object} o
   * @param {string} o.userData
   * @param {() => string} o.getCodexPath
   * @param {(channel: string, payload: any) => void} o.send
   */
  constructor({ userData, getCodexPath, send }) {
    this.userData = userData;
    this.dbFile = path.join(userData, 'search-index.sqlite');
    this.getCodexPath = getCodexPath;
    this.send = send || (() => {});
    this.worker = null;
    this.pending = new Map();
    this.seq = 0;
  }

  ensure() {
    if (this.worker) return this.worker;
    const worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: { userData: this.userData, dbFile: this.dbFile } });
    const lost = (error) => {
      if (this.worker !== worker) return;
      this.worker = null; // the next request starts a new one
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
      this.send('search:status', { running: false, done: 0, total: 0, errors: { app: error.message } });
    };
    worker.on('message', (m) => {
      if (m.event === 'status') return this.send('search:status', m.status);
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
    });
    worker.on('error', (e) => lost(new Error(`Busca: ${e.message}`)));
    worker.on('exit', (code) => lost(new Error(`Busca: o processo de indexação encerrou (código ${code}).`)));
    this.worker = worker;
    return worker;
  }

  call(type, args) {
    if (this.resetting && type !== 'close') return this.resetting.then(() => this.call(type, args));
    const worker = this.ensure();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, type, args });
    });
  }

  sync() { return this.call('sync', { codexPath: this.getCodexPath() }); }
  status() { return this.call('status'); }
  refresh(sessionId) { return this.call('refresh', { sessionId }); }
  search(opts) { return this.call('search', opts || {}); }
  describe(key) { return this.call('describe', { key, codexPath: this.getCodexPath() }); }

  clear() {
    if (this.resetting) return this.resetting;
    // Close the writer before removing the files, then reopen only when search is used.
    this.resetting = this.dispose().then(async () => {
      for (const suffix of ['', '-wal', '-shm']) await fs.rm(this.dbFile + suffix, { force: true });
      this.send('search:status', { running: false, done: 0, total: 0, errors: {}, finishedAt: null });
    }).finally(() => { this.resetting = null; });
    return this.resetting;
  }

  registerIpc(handle) {
    handle('search:sync', () => this.sync());
    handle('search:refresh', (sessionId) => this.refresh(sessionId));
    handle('search:query', (opts) => this.search(opts));
    handle('search:describe', (key) => this.describe(key));
  }

  async dispose() {
    const worker = this.worker;
    if (!worker) return;
    await Promise.race([this.call('close').catch(() => {}), new Promise((r) => setTimeout(r, CLOSE_MS))]);
    this.worker = null;
    for (const p of this.pending.values()) p.reject(new Error('O índice de busca foi fechado.'));
    this.pending.clear();
    await worker.terminate();
  }
}

module.exports = { SearchHost };
