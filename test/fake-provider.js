'use strict';
// A scripted stand-in for a CLI adapter (src/main/providers/*), for tests that drive the
// SessionManager and the orchestrator without starting any CLI. Not a test by itself.
const { EventEmitter } = require('events');

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeProvider extends EventEmitter {
  constructor(meta, options = {}) {
    super();
    this.meta = meta;
    this.options = options;
    this.busy = false;
    this.calls = [];        // ['start'] | ['send', text, busyBefore] | ['steer', text] | ['interrupt']
    this.turnSeq = 0;
    this.turnId = null;
    FakeProvider.instances.push(this);
    // By id, or by title for sessions the code under test creates (their ids are not known first).
    const plan = FakeProvider.plan[meta.id] || FakeProvider.plan[meta.title] || {};
    this.startDelay = plan.startDelay ?? 0;
    this.startError = plan.startError || null;
    this.refuseSteer = !!plan.refuseSteer;
  }

  static reset() { FakeProvider.instances = []; FakeProvider.plan = {}; }
  static of(id) { return FakeProvider.instances.filter((p) => p.meta.id === id).pop() || null; }

  event(kind, payload = {}) { this.emit('event', { ...payload, kind, ts: Date.now() }); }

  async start() {
    this.calls.push(['start']);
    if (this.startDelay) await tick(this.startDelay);
    if (this.startError) throw new Error(this.startError);
    this.event('status', { state: 'ready', detail: 'Pronto' });
  }

  async send(text) {
    this.calls.push(['send', text, this.busy]);
    this.busy = true;
    this.turnId = `t${++this.turnSeq}`;
    this.event('turn.start', { turnId: this.turnId });
  }

  async steer(text) {
    this.calls.push(['steer', text]);
    if (this.refuseSteer) throw new Error('turn not steerable');
    if (!this.busy) { await this.send(text); return { mode: 'started' }; }
    return { mode: 'steered' };
  }

  async interrupt() {
    this.calls.push(['interrupt']);
    if (this.busy) this.endTurn(null, { stopReason: 'interrupted' });
  }

  /** Ends the running turn; `text` becomes the turn's final top-level message. */
  endTurn(text, extra = {}) {
    if (text) {
      const blockId = `b${this.turnSeq}`;
      this.event('block.start', { blockId, blockType: 'text' });
      this.event('block.delta', { blockId, text });
      this.event('block.end', { blockId, text });
    }
    this.busy = false;
    this.event('turn.end', { turnId: this.turnId, isError: false, ...extra });
    this.event('status', { state: 'ready', detail: 'Pronto' });
  }

  async respondPermission() {}
  async update(patch) { Object.assign(this.meta, patch); }
  async refresh() {}
  async dispose() {
    this.disposed = true;
    if (this.busy) { this.busy = false; this.event('turn.end', { turnId: this.turnId, isError: true, error: 'processo encerrado' }); }
  }
}
FakeProvider.reset();

/** The same, for a CLI that cannot take a message in the middle of a turn. */
class FakeNoSteer extends FakeProvider {}
FakeNoSteer.prototype.steer = undefined;

module.exports = { FakeProvider, FakeNoSteer, tick };
