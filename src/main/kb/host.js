'use strict';
// Glue between the app and the knowledge base: opens the KbService for the configured vault,
// serves the kb MCP server (POST /v1/kb on the UI bridge), gives sessions the MCP spec and
// exposes the IPC API used by the renderer.

const path = require('path');
const { KbService, today } = require('./service');
const { runTool } = require('./tools');
const { KB_MCP_SCRIPT } = require('../ui-bridge');

class KbHost {
  /**
   * @param {object} o
   * @param {() => object} o.getSettings
   * @param {(patch: object) => void} o.saveSettings
   * @param {string} o.documentsDir
   * @param {import('../ui-bridge').UiBridge} o.uiBridge
   * @param {(id: string) => object|null} o.sessionInfo  sessionId -> { title, provider, cwd, project }
   * @param {(channel: string, payload: any) => void} o.send
   */
  constructor({ getSettings, saveSettings, documentsDir, uiBridge, sessionInfo, send }) {
    this.getSettings = getSettings;
    this.saveSettings = saveSettings;
    this.documentsDir = documentsDir;
    this.uiBridge = uiBridge;
    this.rawSessionInfo = sessionInfo;
    this.send = send;
    this.service = null;
    this.opening = null;
    this.error = null;
    uiBridge.route('/v1/kb', (body) => this.onTool(body));
  }

  defaultDir() { return path.join(this.documentsDir, 'Base de Conhecimento'); }

  config() {
    const kb = this.getSettings().kb || {};
    return { enabled: kb.enabled !== false, dir: path.resolve(kb.dir || this.defaultDir()) };
  }

  // Sessions running inside the vault (e.g. organizing it) are not "about" a project.
  sessionInfo(id) {
    const info = this.rawSessionInfo(id);
    if (!info || !this.service) return info;
    const inVault = info.cwd && (path.resolve(info.cwd) + path.sep).toLowerCase().startsWith((this.service.dir + path.sep).toLowerCase());
    return inVault ? { ...info, project: null } : info;
  }

  /** The open service for the configured vault (opened on first use), or null when disabled. */
  async ensure() {
    const { enabled, dir } = this.config();
    if (!enabled) { await this.close(); return null; }
    if (this.service && this.service.dir === dir) return this.service;
    if (this.opening && this.opening.dir === dir) return this.opening.promise;
    await this.close();
    const service = new KbService({ dir, sessionInfo: (id) => this.sessionInfo(id) });
    const promise = service.open().then(() => {
      this.service = service;
      this.error = null;
      service.on('changed', (c) => this.send('kb:changed', c));
      this.send('kb:changed', { paths: [], all: true });
      return service;
    }).catch((e) => {
      this.error = e.message;
      service.dispose().catch(() => {});
      throw e;
    }).finally(() => { if (this.opening && this.opening.promise === promise) this.opening = null; });
    this.opening = { dir, promise };
    return promise;
  }

  async close() {
    const s = this.service;
    this.service = null;
    if (s) await s.dispose().catch(() => {});
  }

  async kbServerSpec(sessionId) {
    if (!this.config().enabled) return null;
    await this.uiBridge.start();
    return this.uiBridge.mcpServerSpec(sessionId, KB_MCP_SCRIPT);
  }

  async onTool(body) {
    let kb;
    try { kb = await this.ensure(); } catch (e) { return { text: `erro: base de conhecimento indisponível (${e.message})`, isError: true }; }
    if (!kb) return { text: 'erro: a base de conhecimento está desativada nas configurações do app', isError: true };
    return runTool(kb, String(body.tool || ''), body.args || {}, { sessionId: typeof body.sessionId === 'string' ? body.sessionId : null });
  }

  async status() {
    const cfg = this.config();
    let s = null;
    try { s = cfg.enabled ? (await this.ensure()).status() : null; } catch { /* reported below */ }
    return { ...cfg, defaultDir: this.defaultDir(), error: this.error, today: today(), ...(s || {}) };
  }

  registerIpc(handle, { openPath }) {
    const kb = async () => {
      const s = await this.ensure();
      if (!s) throw new Error('A base de conhecimento está desativada');
      return s;
    };
    // `dir`: the vault the window is showing. A note is known by its path inside it, and the same path
    // in another vault (just switched) is another note.
    const showing = async (dir) => {
      const s = await kb();
      if (typeof dir === 'string' && dir !== s.dir) throw new Error('A pasta da base de conhecimento mudou: abra a nota de novo.');
      return s;
    };
    const human = { author: 'humano' };
    handle('kb:status', () => this.status());
    handle('kb:configure', async (patch) => {
      const cur = this.getSettings().kb || {};
      const next = { ...cur };
      if (patch && 'enabled' in patch) next.enabled = !!patch.enabled;
      if (patch && 'dir' in patch) next.dir = patch.dir ? path.resolve(patch.dir) : null;
      this.saveSettings({ kb: next });
      this.error = null;
      return this.status();
    });
    handle('kb:list', async () => (await kb()).list());
    handle('kb:read', async (rel, dir) => (await showing(dir)).readRaw(rel));
    handle('kb:save', async (rel, text, base, dir) => (await showing(dir)).saveRaw(rel, text, human, typeof base === 'string' ? base : null));
    handle('kb:create', async (o) => {
      const r = await (await kb()).note({ tipo: o?.tipo || 'nota', titulo: o?.titulo, resumo: o?.resumo, projeto: o?.projeto, nova: true }, human);
      return r.caminho;
    });
    handle('kb:diary', async (date) => (await kb()).diary(date || undefined));
    handle('kb:delete', async (rel, dir) => (await showing(dir)).deleteNote(rel, human));
    handle('kb:search', async (q, opts) => (await kb()).search(String(q || ''), opts || {}).map(({ body, ...n }) => n));
    handle('kb:tasks', async (filters) => (await kb()).tasks(filters || {}));
    handle('kb:toggleTask', async (rel, line, done, dir) => (await showing(dir)).toggleTaskAt(rel, line, done, human));
    handle('kb:history', async (limit) => (await kb()).history(limit || 60));
    handle('kb:show', async (sha) => (await kb()).git.show(sha));
    handle('kb:revert', async (sha) => (await kb()).revert(sha));
    handle('kb:openFolder', async (rel) => { const s = await kb(); return openPath(rel ? s.abs(rel) : s.dir); });
  }

  async dispose() { await this.close(); }
}

module.exports = { KbHost };
