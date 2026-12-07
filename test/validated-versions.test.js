'use strict';
// Validated CLI versions (src/main/validated-versions.js): the comparison, and the rule that the
// validated version numbers live ONLY in that file. Run: node test/validated-versions.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { VALIDATED, TOOLS, checkVersion, parseVersion } = require('../src/main/validated-versions');
const { BaseProvider } = require('../src/main/providers/base');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}

test('version strings of each CLI are parsed', () => {
  assert.strictEqual(parseVersion('2.1.330 (Claude Code)'), '2.1.330');
  assert.strictEqual(parseVersion('codex-cli 0.167.0'), '0.167.0');
  assert.strictEqual(parseVersion('meu_workspace/0.167.0 (Windows 10.0.26300; x86_64)'), '0.167.0');
  assert.strictEqual(parseVersion('sem versão'), null);
});

test('installed vs validated', () => {
  const v = VALIDATED.claude.version;
  assert.strictEqual(checkVersion('claude', `${v} (Claude Code)`).status, 'validated');
  const [a, b, c] = v.split('.').map(Number);
  assert.strictEqual(checkVersion('claude', `${a}.${b}.${c + 1}`).status, 'newer');
  assert.strictEqual(checkVersion('claude', `${a}.${b}.${Math.max(0, c - 1)}`).status, c > 0 ? 'older' : 'validated');
  assert.strictEqual(checkVersion('claude', null).status, 'unknown');
  assert.strictEqual(checkVersion('gemini', '1.0.0').status, 'unvalidated');
  assert.match(checkVersion('codex', '9.9.9').message, new RegExp(VALIDATED.codex.version.replace(/\./g, '\.')));
});

test('every validated entry says when and what', () => {
  for (const [id, v] of Object.entries({ ...VALIDATED, ...TOOLS })) {
    if (!v.version) continue;
    assert.match(v.version, /^\d+\.\d+\.\d+$/, id);
    assert.match(v.validatedAt, /^\d{4}-\d{2}-\d{2}$/, id);
    assert.ok(v.covers.length > 0, `${id}: covers vazio`);
  }
});

test('CLI version checks publish metadata and diagnostics without a chat notice', () => {
  const provider = new BaseProvider({ provider: 'codex' });
  const events = [];
  provider.on('event', (event) => events.push(event));
  const result = provider.checkCliVersion('9.9.9');
  provider.checkCliVersion('9.9.9');
  assert.strictEqual(result.status, 'newer');
  assert.deepStrictEqual(events.map((event) => event.kind), ['info', 'log']);
  assert.deepStrictEqual(events[0].versionCheck, result);
  assert.strictEqual(events[1].level, 'warn');
  assert.strictEqual(events[1].text, result.message);
});

test('validated versions are written only in validated-versions.js', () => {
  const root = path.join(__dirname, '..');
  const versions = Object.values({ ...VALIDATED, ...TOOLS }).map((v) => v.version).filter(Boolean);
  const files = [path.join(root, 'README.md')];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|mjs|cjs|ts|tsx|json|md)$/.test(e.name)) files.push(p);
    }
  };
  walk(path.join(root, 'src'));
  const self = path.join(root, 'src', 'main', 'validated-versions.js');
  const hits = [];
  for (const f of files) {
    if (f === self) continue;
    const text = fs.readFileSync(f, 'utf8');
    for (const v of versions) if (text.includes(v)) hits.push(`${path.relative(root, f)}: ${v}`);
  }
  assert.deepStrictEqual(hits, [], `versão fixada fora de src/main/validated-versions.js:\n${hits.join('\n')}`);
});

console.log(`\n${passed} verificações das versões validadas ${process.exitCode ? 'com FALHAS' : 'ok'}`);
