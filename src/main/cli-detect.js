'use strict';
// Finds the official CLIs on this machine and reads their version and login state.

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { cleanEnv, resolveSpawn } = require('./providers/base');

const PROVIDERS = {
  claude: { name: 'Claude', vendor: 'Anthropic', bin: 'claude', install: 'irm https://claude.ai/install.ps1 | iex', login: 'claude  (e depois /login)' },
  codex: { name: 'ChatGPT · Codex', vendor: 'OpenAI', bin: 'codex', install: 'npm install -g @openai/codex', login: 'codex login' },
  gemini: { name: 'Gemini', vendor: 'Google', bin: 'gemini', install: 'npm install -g @google/gemini-cli', login: 'gemini  (escolha "Login with Google")' },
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
  return [path.join(home, '.local', 'bin', bin), `/usr/local/bin/${bin}`, `/opt/homebrew/bin/${bin}`, path.join(home, '.npm-global', 'bin', bin)];
}

async function which(bin) {
  if (process.platform === 'win32') {
    const r = await run('where.exe', [bin], 5000);
    if (r.ok) {
      const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const pick = lines.find((l) => /\.exe$/i.test(l)) || lines.find((l) => /\.cmd$/i.test(l)) || lines[0];
      if (pick) return pick;
    }
  } else {
    const r = await run('which', [bin], 5000);
    if (r.ok && r.stdout.trim()) return r.stdout.trim().split('\n')[0];
  }
  return candidates(bin).find((p) => fs.existsSync(p)) || null;
}

async function detectOne(id, override) {
  const def = PROVIDERS[id];
  const info = { id, name: def.name, vendor: def.vendor, installed: false, path: null, version: null, auth: null, installHint: def.install, loginHint: def.login };
  const p = override && fs.existsSync(override) ? override : await which(def.bin);
  if (!p) return info;
  info.path = p;
  const v = await run(p, ['--version']);
  info.installed = v.ok || !!v.stdout;
  info.version = (v.stdout || v.stderr).trim().split(/\r?\n/)[0] || null;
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

module.exports = { detectAll, detectOne, PROVIDERS };
