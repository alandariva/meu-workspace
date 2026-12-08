'use strict';
// The models each CLI offers to the logged-in account, for delegation between agents
// (orchestrator.js): a coordinator that names a model its account cannot use would only find out
// when the worker's first turn fails.
//
// Two sources, both the CLI's own answer (nothing is hard-coded):
//   note()  - the list every session reports when its CLI starts (the 'info' event)
//   probe   - with no session of that CLI seen yet, the CLI is started just to ask: no thread, no
//             turn, no tokens (codex app-server: model/list; claude: the initialize control request)
// The last known list is kept in a file, so the first delegation after a restart needs no probe.

const fs = require('fs');
const { spawn } = require('child_process');
const { LineSplitter, cleanEnv, resolveSpawn, killTree } = require('./providers/base');
const { writeFileAtomic } = require('./atomic-write');

const PROBE_MS = 25000;
const STALE_MS = 24 * 3600 * 1000; // a probed list this old is asked for again

const clean = (list) => (Array.isArray(list) ? list : [])
  .filter((m) => m && typeof m.id === 'string' && m.id)
  .map((m) => ({
    id: m.id,
    ...(m.label && m.label !== m.id ? { label: String(m.label) } : {}),
    ...(m.resolved ? { resolved: String(m.resolved) } : {}),
    efforts: Array.isArray(m.efforts) ? m.efforts.filter((e) => typeof e === 'string') : [],
    ...(m.defaultEffort ? { defaultEffort: String(m.defaultEffort) } : {}),
    ...(m.isDefault || m.id === 'default' ? { isDefault: true } : {}),
  }));

/** Runs the CLI, lets talk() drive it, and resolves what done() is called with (null on failure). */
function ask(commandPath, args, talk) {
  return new Promise((resolve) => {
    const spec = resolveSpawn(commandPath);
    if (!spec) return resolve(null);
    let proc;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { proc.stdin.end(); } catch { /* ignore */ }
      try { killTree(proc); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => done(null), PROBE_MS);
    try {
      proc = spawn(spec.command, [...spec.prefixArgs, ...args], { env: cleanEnv(), shell: !!spec.shell, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { clearTimeout(timer); return resolve(null); }
    const out = new LineSplitter();
    const write = (obj) => { try { proc.stdin.write(JSON.stringify(obj) + '\n'); } catch { /* the exit handler settles */ } };
    proc.stdin.on('error', () => {});
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      for (const line of out.push(chunk)) {
        let msg = null;
        try { msg = JSON.parse(line); } catch { continue; }
        try { talk(msg, write, done); } catch { done(null); }
      }
    });
    proc.on('error', () => done(null));
    proc.on('exit', () => done(null));
    talk(null, write, done); // the opening request
  });
}

function probeCodex(commandPath) {
  return ask(commandPath, ['app-server'], (msg, write, done) => {
    if (!msg) return write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'meu_workspace', title: 'Meu Workspace', version: '0.1.0' }, capabilities: { experimentalApi: true } } });
    if (msg.id === 1) {
      if (msg.error) return done(null);
      write({ jsonrpc: '2.0', method: 'initialized' });
      return write({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} });
    }
    if (msg.id === 2) {
      if (msg.error) return done(null);
      done((msg.result?.data || []).filter((m) => !m.hidden).map((m) => ({
        id: m.model, label: m.displayName, isDefault: m.isDefault,
        efforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort,
      })));
    }
  });
}

function probeClaude(commandPath) {
  const id = 'req_models';
  return ask(commandPath, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], (msg, write, done) => {
    if (!msg) return write({ type: 'control_request', request_id: id, request: { subtype: 'initialize' } });
    if (msg.type !== 'control_response' || msg.response?.request_id !== id) return;
    if (msg.response.subtype === 'error') return done(null);
    done((msg.response.response?.models || []).map((m) => ({
      id: m.value, label: m.displayName, resolved: m.resolvedModel, efforts: m.supportedEffortLevels || [],
    })));
  });
}

const PROBES = { codex: probeCodex, claude: probeClaude };

class ModelCatalog {
  /**
   * @param {object} o
   * @param {string} [o.file]                       where the last known lists are kept
   * @param {(provider: string) => string} o.getCommandPath
   * @param {Record<string, (commandPath: string) => Promise<object[]|null>>} [o.probes]  tests swap them
   * @param {() => number} [o.now]
   */
  constructor({ file, getCommandPath, probes, now } = {}) {
    this.file = file || null;
    this.getCommandPath = getCommandPath || ((p) => p);
    this.probes = probes || PROBES;
    this.now = now || (() => Date.now());
    this.lists = {};       // provider -> { at, models, live }
    this.probing = new Map();
    if (this.file) {
      try {
        const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        for (const [p, v] of Object.entries(saved || {})) if (v && Array.isArray(v.models)) this.lists[p] = { at: Number(v.at) || 0, models: clean(v.models) };
      } catch { /* none yet */ }
    }
  }

  /** The list a running session just reported: the freshest there is. */
  note(provider, models) {
    const list = clean(models);
    if (!list.length) return;
    const prev = this.lists[provider];
    this.lists[provider] = { at: this.now(), models: list };
    if (!prev || JSON.stringify(prev.models) !== JSON.stringify(list)) this.save();
  }

  save() {
    if (!this.file) return;
    try { writeFileAtomic(this.file, JSON.stringify(this.lists)); } catch (e) { console.error('catálogo de modelos: ' + e.message); }
  }

  /** The models of this CLI, or null when it cannot say (not installed, not logged in, no probe). */
  async get(provider) {
    const known = this.lists[provider];
    if (known && known.models.length && this.now() - known.at < STALE_MS) return known.models;
    const probe = this.probes[provider];
    if (!probe) return known?.models || null;
    if (!this.probing.has(provider)) {
      this.probing.set(provider, Promise.resolve().then(() => probe(this.getCommandPath(provider))).catch(() => null).then((models) => {
        this.probing.delete(provider);
        const list = clean(models);
        if (list.length) { this.lists[provider] = { at: this.now(), models: list }; this.save(); }
        return list.length ? list : null;
      }));
    }
    return (await this.probing.get(provider)) || known?.models || null;
  }
}

module.exports = { ModelCatalog, probeCodex, probeClaude };
