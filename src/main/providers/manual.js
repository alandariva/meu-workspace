'use strict';
// Manual agent: no CLI or model behind it. Each message that reaches the session (the user's own,
// a task delegated by another agent, a question from a connected session) opens a turn that waits
// for the user, who relays it elsewhere (another chat, a person) and brings the answer back with
// respond(). The answer becomes the turn's text, so the orchestrator and connected sessions read it
// like any agent's final message. Whoever asks knows the other side has no access to the project.
//
// Events beyond the common ones (see base.js):
//   manual.awaiting { requestId, text, attachments, at }  a turn started waiting for the user
//   manual.resolved { requestId, text?, canceled? }        the user answered or the turn was stopped
// The session manager keeps the pending request in meta.manualPending: after a restart of the app
// start() opens it again, so it can still be answered.

const crypto = require('crypto');
const { BaseProvider } = require('./base');
const attach = require('../attachments');

const fileRef = ({ path, name, mime, size, isImage }) => ({ path, name, mime, size, isImage });

class ManualProvider extends BaseProvider {
  constructor(meta, options) {
    super(meta, options);
    this.pending = null;
    this.turnSeq = 0;
    this.blockSeq = 0;
  }

  async start() {
    this.status('ready', 'Aguardando mensagens');
    this.event('info', { models: [] });
    const saved = this.meta.manualPending;
    if (saved && typeof saved.requestId === 'string') this.open(saved);
  }

  open(request) {
    this.busy = true;
    this.pending = {
      requestId: request.requestId, text: String(request.text || ''),
      attachments: Array.isArray(request.attachments) ? request.attachments.map(fileRef) : [], at: request.at || Date.now(),
    };
    this.turnId = `m${++this.turnSeq}`;
    this.turnStartedAt = Date.now();
    this.event('turn.start', { turnId: this.turnId });
    this.status('waiting', 'Aguardando sua resposta');
    this.event('manual.awaiting', { ...this.pending });
  }

  async send(text, attachments = []) {
    if (this.busy) throw new Error('Já existe uma mensagem aguardando resposta.');
    this.open({ requestId: crypto.randomUUID(), text, attachments, at: Date.now() });
  }

  /** The user's answer to the pending message: the turn's final text. */
  async respond(requestId, text, attachments = []) {
    const pending = this.pending;
    if (!pending || pending.requestId !== requestId) throw new Error('Esta mensagem já foi respondida ou cancelada.');
    const body = attach.joinText(String(text || '').trim(), attach.pathsBlock(attachments || []));
    if (!body) throw new Error('Resposta vazia.');
    const blockId = `${this.turnId}-t${++this.blockSeq}`;
    this.event('block.start', { blockId, blockType: 'text' });
    this.event('block.delta', { blockId, text: body });
    this.event('block.end', { blockId, text: body });
    this.end({ requestId, text: body });
  }

  end(resolved, turn = {}) {
    this.pending = null;
    this.busy = false;
    this.event('manual.resolved', resolved);
    this.event('turn.end', { turnId: this.turnId, durationMs: Date.now() - this.turnStartedAt, ...turn });
    this.status('ready', 'Aguardando mensagens');
  }

  async interrupt() {
    if (!this.pending) return;
    this.end({ requestId: this.pending.requestId, canceled: true }, { stopReason: 'interrupted' });
  }

  async respondPermission() {}
  async update(patch) { Object.assign(this.meta, patch || {}); }
  async dispose() { this.disposed = true; }
}

module.exports = { ManualProvider };
