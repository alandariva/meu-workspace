'use strict';
// Linux/macOS: an app started from the desktop menu (or an AppImage) does not inherit the PATH
// the user's shell builds in ~/.profile / ~/.bashrc / ~/.zshrc (~/.local/bin, nvm, volta, …).
// The CLIs live there, and npm-installed ones are `#!/usr/bin/env node` scripts that also need
// `node` in PATH. Ask the login shell for its PATH once and merge it into process.env, so CLI
// detection, the CLI processes and the integrated terminal all see the same PATH as a terminal.
// No-op on Windows (PATH comes from the registry there).

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const MARK = '__MW_PATH__';

/** PATH entries of `extra` that `base` lacks, appended after base's (base order wins). */
function mergePath(base, extra) {
  const seen = new Set();
  const out = [];
  for (const dir of [...String(base || '').split(path.delimiter), ...String(extra || '').split(path.delimiter)]) {
    if (dir && !seen.has(dir)) { seen.add(dir); out.push(dir); }
  }
  return out.join(path.delimiter);
}

function loginShellPath(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    // -i -l: read the same startup files as a terminal (nvm hooks into ~/.bashrc, which is interactive-only).
    // Plain sh/dash have no useful interactive startup files.
    const flags = ['sh', 'dash'].includes(path.basename(shell)) ? '-lc' : '-ilc';
    const env = { ...process.env, MW_RESOLVING_SHELL_ENV: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    // detached = own session without a controlling terminal. Otherwise an interactive shell started
    // from a terminal (`npm start`) takes over that terminal and job control stops the whole app.
    let child;
    try {
      child = spawn(shell, [flags, `echo ${MARK}"$PATH"${MARK}`], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { resolve(null); return; }
    let out = '';
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const m = new RegExp(`${MARK}(.*?)${MARK}`).exec(out);
      if (m) finish(m[1] || null);
      else if (out.length > 1024 * 1024) finish(null);
    });
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
  });
}

let pending = null;
/** Resolves once process.env.PATH includes the login shell's PATH (never rejects). */
function ensureShellPath() {
  if (process.platform === 'win32') return Promise.resolve(false);
  if (!pending) {
    pending = loginShellPath().then((p) => {
      if (!p) return false;
      process.env.PATH = mergePath(p, process.env.PATH);
      return true;
    }).catch(() => false);
  }
  return pending;
}

module.exports = { ensureShellPath, mergePath };
