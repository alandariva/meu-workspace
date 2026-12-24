'use strict';
// API agents: named connections to a model API (OpenAI, Anthropic or Ollama) with a default
// model and optional instructions. Sessions of provider 'api' point to one by `agentId`.
//
// Stored in <userData>/api-agents.json. API keys are encrypted with the OS keychain through
// Electron's safeStorage (DPAPI on Windows, Keychain on macOS, libsecret on Linux) and never
// leave the main process: the renderer only sees `hasKey` and the last 4 characters.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { KINDS } = require('./providers/api/catalog');
const { writeFileAtomic } = require('./atomic-write');

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// A manually declared token count (context window or output limit): the user's word for a model
// whose endpoint does not report one (or reports it wrong). 0/blank clears it; the useful range
// clamps sane values.
const tokensOf = (v, min = 1024) => {
  let n;
  if (typeof v === 'number') n = v;
  else {
    const m = /^([0-9][0-9.,]*)([kmg])?$/i.exec(String(v ?? '').trim().replace(/\s+/g, ''));
    if (!m) return null;
    const mult = { k: 1e3, m: 1e6, g: 1e9 }[(m[2] || '').toLowerCase()] || 1;
    n = Number(m[1].replace(/\./g, '').replace(',', '.')) * mult;
  }
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(Math.max(Math.round(n), min), 10000000);
};
const contextWindowOf = (v) => tokensOf(v, 1024);
const maxOutputOf = (v) => tokensOf(v, 256);

class ApiAgentStore {
  /** cipher: { available(): boolean, encrypt(text): string(base64), decrypt(base64): string } */
  constructor(file, cipher) {
    this.file = file;
    this.cipher = cipher || null;
    this.agents = [];
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(data.agents)) this.agents = data.agents.filter((a) => a && a.id && KINDS[a.kind]);
    } catch { /* first run */ }
  }

  persist() {
    writeFileAtomic(this.file, JSON.stringify({ version: 1, agents: this.agents }, null, 2));
  }

  /** Public view (no key). */
  view(a) {
    const { key, ...rest } = a;
    return { ...rest, hasKey: !!key };
  }

  list() { return this.agents.map((a) => this.view(a)); }

  get(id) { return this.agents.find((a) => a.id === id) || null; }

  /** The agent with its key decrypted, for the provider (main process only). */
  resolve(id) {
    const a = this.get(id);
    if (!a) return null;
    const { key, ...rest } = a;
    return { ...rest, apiKey: key ? this.decryptKey(key) : '' };
  }

  encryptKey(plain) {
    if (this.cipher && this.cipher.available()) return { enc: 'os', data: this.cipher.encrypt(plain) };
    // No keychain (e.g. Linux without a secret service): stored as-is, and the UI says so.
    return { enc: 'none', data: plain };
  }

  decryptKey(key) {
    try {
      if (key.enc === 'os') return this.cipher ? this.cipher.decrypt(key.data) : '';
      return key.data || '';
    } catch { return ''; }
  }

  /**
   * Creates (no id) or updates an agent. apiKey: undefined keeps the stored key, '' or null
   * removes it, any other string replaces it. A stored key never follows the agent to another kind
   * of API: it would be sent to a service it does not belong to.
   */
  save(input) {
    if (!input || typeof input !== 'object') throw new Error('Dados do agente inválidos.');
    const kind = str(input.kind, 20);
    if (!KINDS[kind]) throw new Error('Escolha o tipo de API: OpenAI, Anthropic ou Ollama.');
    const name = str(input.name, 60);
    if (!name) throw new Error('Dê um nome ao agente.');
    const baseUrl = str(input.baseUrl, 500).replace(/\/+$/, '');
    if (baseUrl && !/^https?:\/\/[^\s]+$/i.test(baseUrl)) throw new Error('URL da API inválida (use http:// ou https://).');
    const existing = input.id ? this.get(input.id) : null;
    if (input.id && !existing) throw new Error('Agente não encontrado.');
    const now = Date.now();
    const agent = existing || { id: crypto.randomUUID(), createdAt: now };
    const otherService = !!existing && existing.kind !== kind;
    Object.assign(agent, {
      name, kind,
      baseUrl: baseUrl && baseUrl !== KINDS[kind].defaultBaseUrl ? baseUrl : '',
      model: str(input.model, 200),
      contextWindow: input.contextWindow !== undefined ? contextWindowOf(input.contextWindow) : agent.contextWindow || null,
      maxOutput: input.maxOutput !== undefined ? maxOutputOf(input.maxOutput) : agent.maxOutput || null,
      systemPrompt: typeof input.systemPrompt === 'string' ? input.systemPrompt.slice(0, 20000) : '',
      updatedAt: now,
    });
    if (input.apiKey === '' || input.apiKey === null) { delete agent.key; delete agent.keyHint; }
    else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      const plain = input.apiKey.trim();
      agent.key = this.encryptKey(plain);
      agent.keyHint = plain.length > 8 ? plain.slice(-4) : '';
    } else if (otherService) { delete agent.key; delete agent.keyHint; }
    agent.keyEncrypted = agent.key ? agent.key.enc === 'os' : undefined;
    if (!existing) this.agents.push(agent);
    this.persist();
    return this.view(agent);
  }

  remove(id) {
    const before = this.agents.length;
    this.agents = this.agents.filter((a) => a.id !== id);
    if (this.agents.length !== before) this.persist();
    return before !== this.agents.length;
  }

  /**
   * Connection settings for a model listing / test: a saved agent (id), a draft from the form,
   * or both (draft fields override; a draft without apiKey uses the saved key).
   */
  connection(draft = {}) {
    const saved = draft.id ? this.resolve(draft.id) : null;
    const kind = str(draft.kind, 20) || saved?.kind;
    if (!KINDS[kind]) throw new Error('Tipo de API inválido.');
    const apiKey = typeof draft.apiKey === 'string' && draft.apiKey.trim() ? draft.apiKey.trim() : saved && saved.kind === kind ? saved.apiKey : '';
    const baseUrl = draft.baseUrl !== undefined ? str(draft.baseUrl, 500).replace(/\/+$/, '') : saved?.baseUrl || '';
    return { kind, apiKey, baseUrl, name: str(draft.name, 60) || saved?.name || '' };
  }
}

module.exports = { ApiAgentStore };
