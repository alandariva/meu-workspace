'use strict';
// Finds the official CLIs on this machine and reads their version and login state.

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { cleanEnv, resolveSpawn } = require('./providers/base');
const { checkVersion } = require('./validated-versions');

const isWin = process.platform === 'win32';

const PROVIDERS = {
  claude: {
    name: 'Claude', vendor: 'Anthropic', bin: 'claude',
    install: isWin ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash',
    login: 'claude  (e depois /login)',
    npmPackage: '@anthropic-ai/claude-code', // also where the latest version is looked up (cli-updates.js)
  },
  codex: { name: 'ChatGPT · Codex', vendor: 'OpenAI', bin: 'codex', install: 'npm install -g @openai/codex', login: 'codex login', npmPackage: '@openai/codex' },
  gemini: { name: 'Gemini', vendor: 'Google', bin: 'gemini', install: 'npm install -g @google/gemini-cli', login: 'gemini  (escolha "Login with Google")', npmPackage: '@google/gemini-cli' },
};

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    const spec = resolveSpawn(cmd);
    execFile(spec.command, [...spec.prefixArgs, ...args], { timeout, env: cleanEnv(), windowsHide: true, shell: !!spec.shell, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err ? err.message : null });
    });
  });
}

function candidates(bin) {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  if (process.platform === 'win32') {
    return [
      path.join(home, '.local', 'bin', `${bin}.exe`),
      path.join(appData, 'npm', `${bin}.cmd`),
      path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', `${bin}.exe`),
    ];
  }
  // Linux/macOS. Launched from a desktop menu, PATH often lacks the user's bin folders (see shell-env.js),
  // so look where the official installers and common Node managers put the CLIs.
  const list = [
    path.join(home, '.local', 'bin', bin),
    path.join(home, '.claude', 'local', bin), // older Claude "local" install
    `/usr/local/bin/${bin}`,
    `/usr/bin/${bin}`,
    `/opt/homebrew/bin/${bin}`,
    path.join(home, '.npm-global', 'bin', bin),
    path.join(home, '.volta', 'bin', bin),
    path.join(home, '.bun', 'bin', bin),
  ];
  // nvm: every installed Node version has its own global bin folder (newest first).
  try {
    const nvm = path.join(process.env.NVM_DIR || path.join(home, '.nvm'), 'versions', 'node');
    const versions = fs.readdirSync(nvm).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    for (const v of versions) list.push(path.join(nvm, v, 'bin', bin));
  } catch { /* no nvm */ }
  return list;
}

/**
 * `bin` in the folders of PATH (Windows): an .exe in any of them, else a .cmd. Not `where.exe`: its
 * output comes in the console's code page, so a folder like C:\Users\João came back unreadable.
 */
function findInPath(bin, searchPath = process.env.PATH || '') {
  const dirs = searchPath.split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const ext of ['.exe', '.cmd']) {
    for (const dir of dirs) {
      const p = path.join(dir, bin + ext);
      // lstat: the Microsoft Store's app aliases exist but cannot be followed.
      try { if (!fs.lstatSync(p).isDirectory()) return p; } catch { /* not in this folder */ }
    }
  }
  return null;
}

async function which(bin) {
  if (process.platform === 'win32') {
    const found = findInPath(bin);
    if (found) return found;
  } else {
    const r = await run('which', [bin], 5000);
    if (r.ok && r.stdout.trim()) return r.stdout.trim().split('\n')[0];
  }
  return candidates(bin).find((p) => fs.existsSync(p)) || null;
}

/** First line of `<cli> --version` (null when it does not run). */
async function readVersion(p) {
  if (!p) return null;
  const v = await run(p, ['--version']);
  if (!v.ok && !v.stdout) return null;
  return (v.stdout || v.stderr).trim().split(/\r?\n/)[0] || null;
}

/**
 * How to run npm for a CLI installed with it: the npm next to the CLI (nvm, volta), else the one
 * in PATH. On Windows npm is a .cmd, which Node only starts through a shell: run its npm-cli.js
 * with node instead. Returns { command, prefixArgs, shell?, path } or null.
 */
async function npmFor(cliPath) {
  const near = cliPath ? path.dirname(cliPath) : null;
  if (isWin) {
    const found = await which('npm');
    for (const dir of [near, found && path.dirname(found)].filter(Boolean)) {
      const js = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (!fs.existsSync(js)) continue;
      const node = path.join(dir, 'node.exe');
      return { command: fs.existsSync(node) ? node : 'node', prefixArgs: [js], path: path.join(dir, 'npm.cmd') };
    }
    return found ? { command: `"${found}"`, prefixArgs: [], shell: true, path: found } : null;
  }
  if (near && fs.existsSync(path.join(near, 'npm'))) return { command: path.join(near, 'npm'), prefixArgs: [], path: path.join(near, 'npm') };
  const found = await which('npm');
  return found ? { command: found, prefixArgs: [], path: found } : null;
}

/** Where the CLI is, without running it (null: not found). */
const findCli = async (id) => (PROVIDERS[id] ? which(PROVIDERS[id].bin) : null);

async function detectOne(id, override) {
  const def = PROVIDERS[id];
  const info = { id, name: def.name, vendor: def.vendor, installed: false, path: null, version: null, auth: null, installHint: def.install, loginHint: def.login };
  const p = override && fs.existsSync(override) ? override : await which(def.bin);
  if (!p) return info;
  info.path = p;
  const v = await run(p, ['--version']);
  info.installed = v.ok || !!v.stdout;
  info.version = (v.stdout || v.stderr).trim().split(/\r?\n/)[0] || null;
  info.validation = checkVersion(id, info.version); // vs src/main/validated-versions.js
  try {
    if (id === 'claude') {
      const a = await run(p, ['auth', 'status']);
      const j = JSON.parse(a.stdout);
      info.auth = { loggedIn: !!j.loggedIn, method: j.authMethod, plan: j.subscriptionType, tier: j.planTier, email: j.email, expiresAt: j.loginExpiresAt };
    } else if (id === 'codex') {
      const a = await run(p, ['login', 'status']);
      const text = (a.stdout + a.stderr).trim();
      info.auth = { loggedIn: /logged in/i.test(text) && !/not logged/i.test(text), method: /chatgpt/i.test(text) ? 'ChatGPT' : /api key/i.test(text) ? 'API key' : null, detail: text };
    } else if (id === 'gemini') {
      const settings = path.join(os.homedir(), '.gemini', 'settings.json');
      const creds = path.join(os.homedir(), '.gemini', 'oauth_creds.json');
      info.auth = { loggedIn: fs.existsSync(creds) || !!process.env.GEMINI_API_KEY, method: fs.existsSync(creds) ? 'Google' : process.env.GEMINI_API_KEY ? 'API key' : null, settings: fs.existsSync(settings) };
    }
  } catch (e) {
    info.auth = { loggedIn: null, error: e.message };
  }
  return info;
}

async function detectAll(overrides = {}) {
  const ids = Object.keys(PROVIDERS);
  const results = await Promise.all(ids.map((id) => detectOne(id, overrides[id])));
  return Object.fromEntries(results.map((r) => [r.id, r]));
}

module.exports = { detectAll, detectOne, findCli, readVersion, npmFor, findInPath, PROVIDERS };
