'use strict';
// Which CLIs have a newer version than the one installed, and installing it when the user asks.
// Nothing here updates on its own: checkAll() only reads (the registry and `--version`), and
// update(cli) runs only from the "Atualizar" button. Both run as tasks (app-tasks.js), so every
// step shows in the "Tarefas" tab of the sidebar.
//
// Latest version: the npm registry's dist-tags of each CLI's package (PROVIDERS[id].npmPackage).
// For Claude Code they are the same versions as its native installer's channels; the channel
// compared is Claude's own `autoUpdatesChannel` setting ('latest' by default, or 'stable').
//
// Update command, by how the CLI was installed:
//   Claude Code              `claude update` (the CLI updates native and package-manager installs itself)
//   Codex standalone/native  `codex update`
//   Codex / Gemini via npm   `npm install -g <package>@latest`
//   Homebrew                 not run by the app (the user runs brew)

const fs = require('fs');
const { PROVIDERS } = require('./cli-detect');
const { resolveSpawn } = require('./providers/base');
const { checkVersion, compareVersions, parseFullVersion } = require('./validated-versions');

const REGISTRY = 'https://registry.npmjs.org';
const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
const CLAUDE_CHANNELS = new Set(['latest', 'stable']);
const SHOWN_TAGS = new Set(['latest', 'stable', 'next', 'preview', 'nightly']);

const distTagsUrl = (pkg) => `${REGISTRY}/-/package/${pkg}/dist-tags`;

/** How the CLI at cliPath was installed: 'npm' | 'brew' | 'native'. */
function installKind(cliPath, realpath = fs.realpathSync.native) {
  let real = cliPath;
  try { real = realpath(cliPath); } catch { /* keep the path as is */ }
  const s = `${cliPath}|${real}`.replace(/\\/g, '/').toLowerCase();
  if (/\/(cellar|homebrew|linuxbrew)\//.test(s)) return 'brew';
  if (/\/node_modules\//.test(s) || /\.(cmd|bat|ps1)$/.test(String(cliPath).toLowerCase())) return 'npm';
  return 'native';
}

/** Tag compared with the installed version: Claude's channel; a pre-release install follows its own tag. */
function pickChannel(id, installed, tags, claudeChannel) {
  if (id === 'claude') return claudeChannel || 'latest';
  const pre = installed && installed.includes('-') ? installed.slice(installed.indexOf('-') + 1).split('.')[0] : null;
  return pre && tags[pre] ? pre : 'latest';
}

function validationLine(v, latest) {
  if (!v || !v.validated) return `${latest}: o app ainda não foi validado com nenhuma versão deste CLI.`;
  if (v.status === 'validated') return `${latest} é a versão validada com o app.`;
  return `${latest} ainda não foi validada com o app (validada: ${v.validated}, em ${v.validatedAt}).`;
}

function summarize(found, errors, checked) {
  if (!checked) return 'Nenhum CLI instalado para verificar.';
  const parts = [];
  if (found.length) parts.push(`${found.length === 1 ? '1 atualização disponível' : `${found.length} atualizações disponíveis`}: ${found.map((i) => `${i.name} ${i.version} → ${i.latest}`).join(' · ')}.`);
  else if (errors < checked) parts.push(errors ? 'Os outros CLIs estão na última versão.' : 'Todos os CLIs instalados estão na última versão.');
  if (errors) parts.push(`${errors === 1 ? '1 erro' : `${errors} erros`} (veja a saída).`);
  return parts.join(' ');
}

class CliUpdates {
  /**
   * @param {object} o
   * @param {import('./app-tasks').TaskRegistry} o.tasks
   * @param {() => Promise<object>} o.getProviders        detected CLIs (cli-detect.detectAll)
   * @param {(url: string) => Promise<{ status: number, ok?: boolean, json: any }>} o.fetchJson
   * @param {(path: string) => Promise<string|null>} o.readVersion
   * @param {(cliPath: string) => Promise<object|null>} o.npmFor
   * @param {(opts: object) => { kill: Function, done: Promise<object> }} o.spawnLogged
   */
  constructor(o) {
    this.tasks = o.tasks;
    this.getProviders = o.getProviders;
    this.fetchJson = o.fetchJson;
    this.readVersion = o.readVersion;
    this.npmFor = o.npmFor;
    this.spawn = o.spawnLogged;
    this.claudeSettingsFile = o.claudeSettingsFile || (() => null);
    this.readFile = o.readFile || ((f) => fs.readFileSync(f, 'utf8'));
    this.realpath = o.realpath || fs.realpathSync.native;
    this.liveSessions = o.liveSessions || (() => []);
    this.refreshProvider = o.refreshProvider || (async () => {});
    this.send = o.send || (() => {});
    this.now = o.now || Date.now;
    this.platform = o.platform || process.platform;
    this.timeoutMs = o.timeoutMs || UPDATE_TIMEOUT_MS;
    this.items = {};
    this.checking = null;        // { taskId, done } while a check runs
    this.checkTaskId = null;
    this.checkedAt = null;
    this.reason = null;
    this.updating = new Map();   // cli -> taskId of its running update
  }

  state() {
    const items = {};
    for (const [id, it] of Object.entries(this.items)) items[id] = { ...it, updatingTaskId: this.updating.get(id) || null };
    return { checking: !!this.checking, taskId: this.checkTaskId, checkedAt: this.checkedAt, reason: this.reason, items };
  }

  emit() { this.send('updates:state', this.state()); }

  item(id, fields) {
    return {
      id, name: PROVIDERS[id].name, installed: false, path: null, version: null, latest: null, channel: null, source: null,
      updateAvailable: false, command: null, manual: null, installKind: null, validation: null, error: null, checkedAt: null,
      ...fields,
    };
  }

  // ------------------------------------------------------------------ check (read only)

  /** Starts a check (or returns the one running): { taskId, done }. Installs nothing. */
  checkAll(reason = 'manual') {
    if (this.checking) return this.checking;
    const taskId = this.tasks.start({
      kind: 'updates-check',
      title: 'Verificação de versões dos CLIs',
      detail: reason === 'startup' ? 'automática, ao abrir o app · só consulta, não instala nada' : 'só consulta, não instala nada',
      keepLatest: true,
    });
    this.checkTaskId = taskId;
    this.reason = reason;
    const done = this.runCheck(taskId)
      .catch((e) => {
        this.tasks.log(taskId, `Erro: ${e.message}`);
        this.tasks.finish(taskId, { status: 'failed', summary: e.message });
      })
      .finally(() => { this.checking = null; this.emit(); });
    this.checking = { taskId, done };
    this.emit();
    return this.checking;
  }

  async runCheck(taskId) {
    const log = (line) => this.tasks.log(taskId, line);
    log('Fonte: registro do npm (dist-tags do pacote de cada CLI). Nada é instalado: a atualização só roda quando você clicar em Atualizar.');
    this.tasks.progress(taskId, 'Detectando os CLIs instalados…');
    const providers = (await this.getProviders()) || {};
    const found = [];
    let errors = 0;
    let checked = 0;
    for (const id of Object.keys(PROVIDERS)) {
      const def = PROVIDERS[id];
      const p = providers[id];
      this.tasks.progress(taskId, `${def.name}…`);
      log('');
      if (!p || !p.installed || !p.path) {
        log(`${def.name}: não instalado — pulado.`);
        this.items[id] = this.item(id, { checkedAt: this.now() });
        this.emit();
        continue;
      }
      checked++;
      try {
        const it = await this.checkOne(id, p, log);
        this.items[id] = it;
        if (it.updateAvailable) found.push(it);
      } catch (e) {
        errors++;
        log(`  erro: ${e.message}`);
        this.items[id] = this.item(id, { installed: true, path: p.path, version: parseFullVersion(p.version), error: e.message, checkedAt: this.now() });
      }
      this.emit();
    }
    this.checkedAt = this.now();
    const summary = summarize(found, errors, checked);
    log('');
    log(summary);
    this.tasks.finish(taskId, { status: checked && errors === checked ? 'failed' : 'completed', summary });
  }

  async checkOne(id, p, log) {
    const def = PROVIDERS[id];
    const detected = parseFullVersion(p.version);
    const version = parseFullVersion(await this.readVersion(p.path)) || detected;
    log(`${def.name}: instalado ${version || '(versão desconhecida)'} · ${p.path}`);
    if (detected && version && detected !== version) {
      log(`  a versão mudou desde a detecção (era ${detected}): o CLI se atualizou sozinho ou foi atualizado fora do app.`);
      this.refreshProvider(id).catch(() => {});
    }
    const claudeChannel = id === 'claude' ? this.claudeChannel(log) : null;
    const url = distTagsUrl(def.npmPackage);
    const t0 = this.now();
    const res = await this.fetchJson(url);
    log(`  GET ${url} → ${res.status} em ${this.now() - t0} ms`);
    if (!(res.status >= 200 && res.status < 300)) throw new Error(`o registro do npm respondeu ${res.status}`);
    const tags = res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? res.json : null;
    if (!tags) throw new Error('a resposta do registro não trouxe dist-tags');
    const channel = pickChannel(id, version, tags, claudeChannel);
    const shown = Object.entries(tags).filter(([k]) => SHOWN_TAGS.has(k) || k === channel).map(([k, v]) => `${k} ${v}`);
    log(`  dist-tags: ${shown.join(' · ') || '(nenhuma conhecida)'}`);
    const latest = parseFullVersion(tags[channel]);
    if (!latest) throw new Error(`o registro não tem a tag "${channel}"`);
    if (!version) throw new Error('não foi possível ler a versão instalada');
    const c = compareVersions(latest, version);
    log(`  ${c > 0 ? `atualização disponível: ${version} → ${latest} (canal ${channel})` : c === 0 ? `já está na última versão do canal ${channel}` : `a versão instalada é mais nova que a do canal ${channel} (${latest})`}`);
    const validation = checkVersion(id, latest);
    const cmd = await this.commandFor(id, p);
    if (c > 0) {
      log(`  ${validationLine(validation, latest)}`);
      log(cmd.display ? `  para atualizar (só quando você pedir): ${cmd.display}` : `  ${cmd.manual}`);
    }
    return this.item(id, {
      installed: true, path: p.path, version, latest, channel, source: url, updateAvailable: c > 0,
      command: cmd.display || null, manual: cmd.manual || null, installKind: cmd.kind, validation, checkedAt: this.now(),
    });
  }

  /** Claude's release channel, from its settings.json (autoUpdatesChannel). */
  claudeChannel(log) {
    const file = this.claudeSettingsFile();
    if (!file) return 'latest';
    let raw;
    try { raw = this.readFile(file); } catch {
      log(`  canal: latest (padrão; ${file} não existe)`);
      return 'latest';
    }
    let ch;
    try { ch = JSON.parse(raw).autoUpdatesChannel; } catch {
      log(`  canal: latest (padrão; ${file} não é um JSON válido)`);
      return 'latest';
    }
    if (CLAUDE_CHANNELS.has(ch)) { log(`  canal: ${ch} (autoUpdatesChannel em ${file})`); return ch; }
    log(`  canal: latest (padrão${ch ? `; autoUpdatesChannel "${ch}" não reconhecido` : ''}; ${file})`);
    return 'latest';
  }

  /** The update command for this install: { kind, display, command, args, shell, exe } or { kind, manual }. */
  async commandFor(id, p) {
    const def = PROVIDERS[id];
    const kind = installKind(p.path, this.realpath);
    if (id === 'claude' || (id === 'codex' && kind === 'native')) {
      const spec = resolveSpawn(p.path);
      return { kind, display: `${def.bin} update`, command: spec.command, args: [...spec.prefixArgs, 'update'], shell: !!spec.shell, exe: p.path };
    }
    if (kind === 'brew') return { kind, manual: 'Instalado pelo Homebrew: atualize com o brew (brew upgrade) num terminal.' };
    if (kind !== 'npm') return { kind, manual: `Instalação não reconhecida (${p.path}): atualize pelo mesmo meio usado para instalar.` };
    const args = ['install', '-g', `${def.npmPackage}@latest`];
    const npm = await this.npmFor(p.path);
    if (!npm) return { kind, manual: `npm não encontrado: rode "npm ${args.join(' ')}" num terminal.` };
    return { kind, display: `npm ${args.join(' ')}`, command: npm.command, args: [...npm.prefixArgs, ...args], shell: !!npm.shell, exe: npm.path };
  }

  // ------------------------------------------------------------------ update (user action only)

  /** What updating this CLI would do, for the confirmation: command, versions, open sessions. */
  async preflight(cli) {
    const def = this.def(cli);
    const p = ((await this.getProviders()) || {})[cli];
    if (!p || !p.installed || !p.path) throw new Error(`${def.name} não está instalado.`);
    const cmd = await this.commandFor(cli, p);
    const it = this.items[cli] || {};
    return {
      cli, name: def.name, command: cmd.display || null, manual: cmd.manual || null, exe: cmd.exe || null,
      version: it.version || parseFullVersion(p.version), latest: it.latest || null, channel: it.channel || null,
      validation: it.validation || null, liveSessions: this.liveSessions(cli), running: this.updating.get(cli) || null,
    };
  }

  /** Runs the CLI's update command as a task: { taskId, done }. Only called from the user's click. */
  async update(cli) {
    const def = this.def(cli);
    if (this.updating.has(cli)) return { taskId: this.updating.get(cli) };
    const p = ((await this.getProviders()) || {})[cli];
    if (!p || !p.installed || !p.path) throw new Error(`${def.name} não está instalado.`);
    const cmd = await this.commandFor(cli, p);
    if (!cmd.command) throw new Error(cmd.manual);
    if (this.updating.has(cli)) return { taskId: this.updating.get(cli) };
    let handle = null;
    let canceled = false;
    const taskId = this.tasks.start({
      kind: 'cli-update', title: `Atualizar ${def.name}`, detail: cmd.display,
      cancel: () => { canceled = true; if (handle) handle.kill(); },
    });
    this.updating.set(cli, taskId);
    this.emit();
    const done = this.runUpdate(cli, p, cmd, taskId, (h) => { handle = h; if (canceled) h.kill(); }, () => canceled)
      .catch((e) => this.tasks.finish(taskId, { status: 'failed', summary: e.message }))
      .finally(() => { this.updating.delete(cli); this.emit(); });
    return { taskId, done };
  }

  async runUpdate(cli, p, cmd, taskId, onHandle, wasCanceled) {
    const def = PROVIDERS[cli];
    const log = (line) => this.tasks.log(taskId, line);
    const before = parseFullVersion(await this.readVersion(p.path)) || parseFullVersion(p.version);
    log(`Versão instalada antes: ${before || 'desconhecida'}`);
    log(`$ ${cmd.display}`);
    log(`  (executável: ${cmd.exe})`);
    this.tasks.progress(taskId, `Rodando ${cmd.display}…`);
    let denied = false;
    const h = this.spawn({
      command: cmd.command, args: cmd.args, shell: cmd.shell, timeoutMs: this.timeoutMs,
      onLine: (line) => { if (/EACCES|permission denied/i.test(line)) denied = true; log(line); },
    });
    onHandle(h);
    const r = await h.done;
    log(r.error ? `Erro ao rodar: ${r.error}` : `Saiu com código ${r.code}${r.signal ? ` (sinal ${r.signal})` : ''}`);
    this.tasks.progress(taskId, 'Conferindo a versão instalada…');
    const after = parseFullVersion(await this.readVersion(p.path));
    log(`Versão instalada depois: ${after || 'desconhecida'}`);
    await Promise.resolve(this.refreshProvider(cli)).catch(() => {});
    const prev = this.items[cli] || this.item(cli, { installed: true, path: p.path });
    this.items[cli] = {
      ...prev, installed: true, version: after || prev.version, error: null,
      updateAvailable: !!(prev.latest && after && compareVersions(prev.latest, after) > 0),
    };
    if (wasCanceled()) {
      return this.tasks.finish(taskId, { status: 'canceled', summary: 'Interrompida por você. A instalação pode ter ficado incompleta: confira com "Verificar agora".' });
    }
    if (r.timedOut) return this.tasks.finish(taskId, { status: 'failed', summary: `Passou de ${Math.round(this.timeoutMs / 60000)} min e foi interrompida.` });
    if (r.error) return this.tasks.finish(taskId, { status: 'failed', summary: `Não foi possível rodar o comando: ${r.error}` });
    if (r.code !== 0) {
      const hint = denied && cmd.kind === 'npm' && this.platform !== 'win32'
        ? ` Sem permissão na pasta global do npm: rode "sudo ${cmd.display}" num terminal (o app nunca usa sudo).`
        : '';
      return this.tasks.finish(taskId, { status: 'failed', summary: `O comando saiu com código ${r.code}.${hint}` });
    }
    const summary = before && after && before !== after
      ? `${def.name} ${before} → ${after}.`
      : `O comando terminou, mas a versão continua ${after || before || 'desconhecida'}.`;
    this.tasks.finish(taskId, { status: 'completed', summary });
  }

  def(cli) {
    if (typeof cli !== 'string' || !Object.prototype.hasOwnProperty.call(PROVIDERS, cli)) throw new Error('CLI desconhecido.');
    return PROVIDERS[cli];
  }
}

module.exports = { CliUpdates, installKind, pickChannel, distTagsUrl };
