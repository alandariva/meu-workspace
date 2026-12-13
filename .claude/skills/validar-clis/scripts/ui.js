'use strict';
// The real app, in an isolated data folder: version status shown and one turn per CLI, with
// screenshots. Run `npm run build` first. Calls Haiku 5.5 and the Codex probe model.
// Run: node .claude/skills/validar-clis/scripts/ui.js
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { workDir, ROOT, HAIKU, CODEX_MODEL } = require('./lib');

const W = workDir();
const cwd = path.join(W, 'cwd-ui');
fs.mkdirSync(cwd, { recursive: true });
// Runs inside the window (electron --script): window.__ws and window.__capture.
const script = `
const ws = window.__ws; const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const out = {};
await sleep(4000); await ws.detectProviders(true);
const st = ws.getApp();
out.validation = Object.values(st.providers || st.clis || {}).map((p) => p.validation && p.validation.message).filter(Boolean);
for (const opts of [{ provider: 'claude', model: ${JSON.stringify(HAIKU)} }, { provider: 'codex', model: ${JSON.stringify(CODEX_MODEL)}, effort: 'low' }]) {
  await ws.createSession({ cwd: ${JSON.stringify(cwd)}, ...opts });
  await sleep(1500);
  await ws.send('Run the shell command "echo ui-ok" and then reply with exactly: ui-ok');
  await sleep(45000);
  // Whether it answered is read from the screenshot: the prompt itself contains the reply.
  out[opts.provider] = { turnError: /Turno (terminou )?com erro/i.test(document.body.innerText) };
  await window.__capture(${JSON.stringify(W)} + '/ui-' + opts.provider + '.png');
}
return out;
`;
const file = path.join(W, 'ui-script.js');
fs.writeFileSync(file, script);
const env = require(path.join(ROOT, 'src/main/providers/base')).cleanEnv();
const electron = require(path.join(ROOT, 'node_modules/electron'));
const r = cp.spawnSync(electron, ['.', `--profile=${path.join(W, 'ui-profile')}`, `--script=${file}`, '--quit-after-script'], { cwd: ROOT, env, encoding: 'utf8', timeout: 400000 });
console.log(`${r.stdout}${r.stderr}`.split('\n').filter((l) => /\[script:|\[renderer:error/.test(l)).join('\n'));
console.log(`capturas em ${W}: ui-claude.png e ui-codex.png (olhe as duas; o Codex parado num pedido de aprovação é esperado)`);
process.exit(r.status || 0);
