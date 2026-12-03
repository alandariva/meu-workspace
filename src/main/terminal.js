'use strict';
// Integrated terminal: real pseudo-terminals (node-pty) driven by the renderer's xterm.js.
//
//   const terms = new TerminalManager({ onData(id, data), onExit(id, exitCode, signal) });
//   const { id, shell, pid } = terms.create({ cwd, cols, rows, shell? });
//   terms.write(id, data); terms.resize(id, cols, rows); terms.kill(id); terms.killAll();
//
// Output is coalesced per terminal (~8 ms) so a chatty command (`dir /s`, a build log) becomes a
// few IPC messages per frame instead of thousands. node-pty is loaded lazily: if the native module
// cannot be loaded, create() throws a readable error and the rest of the app keeps working.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanEnv } = require('./providers/base');

const MAX_TERMINALS = 16;
const FLUSH_MS = 8;
const FLUSH_BYTES = 256 * 1024; // flush right away past this, whatever the timer says
const isWin = process.platform === 'win32';

let ptyModule = null;
let ptyLoadError = null;
function loadPty() {
  if (ptyModule) return ptyModule;
  if (ptyLoadError) throw ptyLoadError;
  try {
    ptyModule = require('node-pty');
    return ptyModule;
  } catch (err) {
    ptyLoadError = new Error(`Terminal indisponível: não foi possível carregar o node-pty (${err && err.message ? err.message.split('\n')[0] : err})`);
    throw ptyLoadError;
  }
}

/** Full path of an executable found in PATH, or null. */
function findInPath(exe) {
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir.replace(/^"|"$/g, ''), exe);
    try { if (fs.statSync(full).isFile()) return full; } catch { /* not here */ }
  }
  return null;
}

function defaultShell() {
  if (isWin) return findInPath('pwsh.exe') || findInPath('powershell.exe') || 'powershell.exe';
  if (process.env.SHELL && fs.existsSync(process.env.SHELL)) return process.env.SHELL;
  for (const sh of ['/bin/bash', '/usr/bin/bash', '/bin/zsh', '/usr/bin/zsh']) if (fs.existsSync(sh)) return sh;
  return '/bin/sh';
}

function shellArgs(shell) {
  const name = path.basename(shell).toLowerCase();
  if (name === 'pwsh.exe' || name === 'powershell.exe' || name === 'pwsh' || name === 'powershell') return ['-NoLogo'];
  return [];
}

function existingDir(dir) {
  if (dir && typeof dir === 'string') {
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* fall back */ }
  }
  return os.homedir();
}

const clampInt = (v, min, max, def) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

class TerminalManager {
  // useConptyDll: use node-pty's bundled conpty.dll/OpenConsole.exe instead of the system ConPTY
  // (newer, and kill() does not fork a helper process); off by default like VS Code.
  constructor({ onData, onExit, useConptyDll = false } = {}) {
    this.useConptyDll = !!useConptyDll;
    this.onData = onData || (() => {});
    this.onExit = onExit || (() => {});
    this.terms = new Map(); // id -> { pty, shell, pid, buf: string[], bytes, timer }
    this.seq = 0;
  }

  create({ cwd, cols, rows, shell } = {}) {
    if (this.terms.size >= MAX_TERMINALS) throw new Error(`Limite de ${MAX_TERMINALS} terminais abertos atingido. Feche algum antes de abrir outro.`);
    const pty = loadPty();
    const file = shell && typeof shell === 'string' ? shell : defaultShell();
    const dir = existingDir(cwd);
    const c = clampInt(cols, 2, 1000, 80);
    const r = clampInt(rows, 1, 500, 24);
    const env = cleanEnv({ TERM_PROGRAM: 'MeuWorkspace', COLORTERM: 'truecolor' });
    if (!isWin) env.TERM = 'xterm-256color';
    let proc;
    try {
      proc = pty.spawn(file, shellArgs(file), {
        name: 'xterm-256color',
        cols: c,
        rows: r,
        cwd: dir,
        env,
        ...(isWin ? { useConpty: true, useConptyDll: this.useConptyDll } : {}),
      });
    } catch (err) {
      throw new Error(`Não foi possível iniciar o terminal (${file}): ${err && err.message ? err.message : err}`);
    }
    const id = `term-${++this.seq}`;
    const t = { pty: proc, shell: file, pid: proc.pid, cwd: dir, buf: [], bytes: 0, timer: null, exited: false };
    this.terms.set(id, t);
    proc.onData((data) => { if (!t.exited) this._push(id, t, data); });
    proc.onExit(({ exitCode, signal }) => this._exited(id, t, exitCode, signal));
    return { id, shell: file, pid: proc.pid, cwd: dir };
  }

  /** Open shells and the folder each one started in (a shell may have `cd`'d elsewhere since). */
  list() {
    return [...this.terms.entries()].map(([id, t]) => ({ id, cwd: t.cwd, pid: t.pid, shell: t.shell }));
  }

  // Reported once, whether the shell exited by itself or was killed.
  _exited(id, t, exitCode, signal) {
    if (t.exited) return;
    this._flush(id, t);
    t.exited = true;
    this.terms.delete(id);
    try { this.onExit(id, exitCode, signal); } catch { /* window gone */ }
  }

  _push(id, t, data) {
    t.buf.push(data);
    t.bytes += data.length;
    if (t.bytes >= FLUSH_BYTES) { this._flush(id, t); return; }
    if (!t.timer) t.timer = setTimeout(() => this._flush(id, t), FLUSH_MS);
  }

  _flush(id, t) {
    if (t.timer) { clearTimeout(t.timer); t.timer = null; }
    if (!t.buf.length) return;
    const data = t.buf.length === 1 ? t.buf[0] : t.buf.join('');
    t.buf = [];
    t.bytes = 0;
    try { this.onData(id, data); } catch { /* window gone */ }
  }

  _get(id) {
    const t = this.terms.get(id);
    if (!t) throw new Error('Terminal não encontrado (já foi encerrado?)');
    return t;
  }

  write(id, data) {
    const t = this._get(id);
    if (typeof data === 'string' && data) t.pty.write(data);
  }

  resize(id, cols, rows) {
    const t = this.terms.get(id);
    if (!t || t.exited) return;
    const c = clampInt(cols, 2, 1000, 80);
    const r = clampInt(rows, 1, 500, 24);
    try { t.pty.resize(c, r); } catch { /* the process may be exiting */ }
  }

  kill(id) {
    const t = this.terms.get(id);
    if (!t) return false;
    try { t.pty.kill(); } catch { /* already gone */ }
    // node-pty does not always report the exit of a killed ConPTY; report it here (once).
    this._exited(id, t, null, undefined);
    return true;
  }

  killAll() {
    for (const id of [...this.terms.keys()]) this.kill(id);
  }

  list() {
    return [...this.terms.entries()].map(([id, t]) => ({ id, shell: t.shell, pid: t.pid, cwd: t.cwd }));
  }
}

module.exports = { TerminalManager, defaultShell, MAX_TERMINALS };
