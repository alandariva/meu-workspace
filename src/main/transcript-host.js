'use strict';

const path = require('path');
const { Worker } = require('worker_threads');

class TranscriptHost {
  constructor(userData) {
    this.userData = userData;
    this.pending = new Map();
    this.seq = 0;
  }

  getWorker() {
    if (this.worker) return this.worker;
    const worker = new Worker(path.join(__dirname, 'transcript-worker.js'), { workerData: { userData: this.userData } });
    this.worker = worker;
    const lost = (error) => {
      if (this.worker !== worker) return;
      this.worker = null;
      for (const task of this.pending.values()) task.reject(error);
      this.pending.clear();
    };
    worker.on('error', lost);
    worker.on('exit', (code) => lost(new Error(`A gravação de sessões encerrou (código ${code}).`)));
    worker.on('message', ({ seq, result, error }) => {
      const task = this.pending.get(seq);
      if (!task) return;
      this.pending.delete(seq);
      if (!this.pending.size) worker.unref();
      if (error) task.reject(new Error(error)); else task.resolve(result);
    });
    worker.unref();
    return worker;
  }

  call(type, id, args) {
    const worker = this.getWorker();
    const seq = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(seq, { resolve, reject });
      worker.ref();
      try {
        worker.postMessage({ seq, type, id, args });
      } catch (e) {
        this.pending.delete(seq);
        if (!this.pending.size) worker.unref();
        reject(e);
      }
    });
  }

  async drain() {
    if (this.pending.size) await this.call('barrier', 'barrier');
  }
}

module.exports = { TranscriptHost };
