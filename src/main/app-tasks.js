'use strict';
// Tasks the app itself runs outside a session (e.g. checking for and installing CLI updates),
// shown in the "Tarefas" tab of the sidebar. Kept in memory: the main process holds the
// real state, so a reloaded window gets everything back through list().
//
// Events sent to the window:
//   tasks:update  { task: <metadata, no output>, removed?: [ids] }   on every state change
//   tasks:output  { id, seq, text }                                    output deltas, batched
// list() returns the metadata plus the output kept so far (its tail) and the last delta's seq.

const MAX_OUTPUT = 64 * 1024;  // characters of output kept per task (the tail)
const KEEP_FINISHED = 30;      // finished tasks kept for display
const FLUSH_MS = 250;          // output deltas are sent at most this often

class TaskRegistry {
  /**
   * @param {object} o
   * @param {(channel: string, payload: any) => void} o.send
   */
  constructor({ send, maxOutput = MAX_OUTPUT, keep = KEEP_FINISHED, flushMs = FLUSH_MS, now = Date.now } = {}) {
    this.send = send || (() => {});
    this.maxOutput = maxOutput;
    this.keep = keep;
    this.flushMs = flushMs;
    this.now = now;
    this.tasks = new Map(); // id -> task (insertion order = start order)
    this.seq = 0;
    this.flushTimer = null;
  }

  /** Starts a task; keepLatest preserves the newest finished result of its kind. */
  start({ kind, title, detail = null, cancel = null, keepLatest = false }) {
    const id = `t${this.now().toString(36)}-${(++this.seq).toString(36)}`;
    const t = {
      id, kind, title, detail, status: 'running', startedAt: this.now(), endedAt: null, progress: null, summary: null,
      rev: 0, cancelable: typeof cancel === 'function', canceling: false,
      output: '', outputSeq: 0, outputDropped: 0, pending: '', canceller: cancel, keepLatest,
    };
    this.tasks.set(id, t);
    this.changed(t);
    return id;
  }

  get(id) { return this.tasks.get(id) || null; }

  /** Appends one line of output. */
  log(id, line) {
    const t = this.tasks.get(id);
    if (!t) return;
    const text = `${String(line).replace(/\r?\n$/, '')}\n`;
    t.output += text;
    if (t.output.length > this.maxOutput) {
      const cut = t.output.length - this.maxOutput;
      t.output = t.output.slice(cut);
      t.outputDropped += cut;
    }
    t.pending += text;
    if (t.pending.length > this.maxOutput) t.pending = t.pending.slice(-this.maxOutput);
    if (!this.flushMs) this.flush();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), this.flushMs);
  }

  /** Short line saying what the task is doing right now. */
  progress(id, text) {
    const t = this.tasks.get(id);
    if (!t || t.status !== 'running' || t.progress === text) return;
    t.progress = text;
    this.changed(t);
  }

  /** Ends the task: status 'completed' | 'failed' | 'canceled'. */
  finish(id, { status = 'completed', summary = null } = {}) {
    const t = this.tasks.get(id);
    if (!t || t.status !== 'running') return;
    this.flush();
    t.status = status;
    t.summary = summary;
    t.progress = null;
    t.endedAt = this.now();
    t.canceller = null;
    t.cancelable = false;
    this.changed(t, this.prune());
  }

  /** Asks the task's owner to stop it (false: nothing to cancel). */
  cancel(id) {
    const t = this.tasks.get(id);
    if (!t || t.status !== 'running' || !t.canceller || t.canceling) return false;
    t.canceling = true;
    this.changed(t);
    try { t.canceller(); } catch { /* the owner still finishes the task */ }
    return true;
  }

  /** Every task, oldest first, with its output. */
  list() {
    this.flush();
    return [...this.tasks.values()].map((t) => ({ ...this.meta(t), output: t.output }));
  }

  // ---- internals
  meta(t) {
    const { output, pending, canceller, keepLatest, ...m } = t;
    return m;
  }

  changed(t, removed) {
    t.rev++;
    this.send('tasks:update', removed && removed.length ? { task: this.meta(t), removed } : { task: this.meta(t) });
  }

  flush() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    for (const t of this.tasks.values()) {
      if (!t.pending) continue;
      t.outputSeq++;
      this.send('tasks:output', { id: t.id, seq: t.outputSeq, text: t.pending });
      t.pending = '';
    }
  }

  prune() {
    const finished = [...this.tasks.values()].filter((t) => t.status !== 'running');
    const overflow = finished.length - this.keep;
    if (overflow <= 0) return [];
    const latestByKind = new Map(finished.filter((t) => t.keepLatest).map((t) => [t.kind, t.id]));
    const removable = finished.filter((t) => latestByKind.get(t.kind) !== t.id);
    const removed = [];
    for (const t of removable.slice(0, overflow)) {
      this.tasks.delete(t.id);
      removed.push(t.id);
    }
    return removed;
  }

  dispose() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }
}

module.exports = { TaskRegistry };
