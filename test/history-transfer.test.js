'use strict';

// Run with --real to exercise the installed CLIs in an isolated directory.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { HistoryService } = require('../src/main/history');
const { loadTranscript } = require('../src/main/history/claude-history');
const { writeClaudeSession } = require('../src/main/history/claude-session-copy');
const { CodexProvider } = require('../src/main/providers/codex');

const question = 'Qual é o próximo passo do projeto fictício?';
const answer = 'Atualize o arquivo de teste.';
const items = [
  { type: 'user', text: question },
  { type: 'assistant', parts: [
    { type: 'thinking', text: 'raciocínio interno' },
    { type: 'text', text: answer },
    { type: 'tool', output: 'saída interna' },
  ] },
];
const textOf = (transcript) => transcript.items.flatMap((item) => {
  if (item.type === 'user') return [item.text];
  if (item.type === 'assistant') return item.parts.filter((part) => part.type === 'text').map((part) => part.text);
  return [];
}).join('\n');

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mw-history-transfer-'));
  delete process.env.HOME;
  process.env.USERPROFILE = root;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, '.claude');
  process.env.CODEX_HOME = path.join(root, 'codex');
  const cwd = path.join(root, 'projeto');
  const history = new HistoryService({ getCommandPath: () => 'codex' });
  try {
    await fs.mkdir(cwd);
    await fs.mkdir(process.env.CODEX_HOME);
    const seed = writeClaudeSession({ cwd, title: 'Projeto fictício', items });
    const original = await fs.readFile(seed.file, 'utf8');
    const restored = await loadTranscript({ nativeId: seed.nativeId, cwd });
    assert.equal(textOf(restored), `${question}\n${answer}`);
    assert.doesNotMatch(original, /raciocínio interno|saída interna/);
    assert.throws(() => writeClaudeSession({ cwd, title: 'Sem texto', items: [] }), /não tem mensagens/);
    console.log('ok  Claude Code: cópia mantém as mensagens e seus papéis');

    if (process.argv.includes('--real')) {
      const source = { nativeId: seed.nativeId, provider: 'claude', cwd };
      const codex = await history.transfer(source, 'codex', 'Projeto fictício');
      assert.ok(textOf(codex.transcript).includes(question));
      assert.ok(textOf(codex.transcript).includes(answer));
      const repeated = await history.transfer(source, 'codex', 'Projeto fictício');
      assert.equal(repeated.nativeId, codex.nativeId);
      const destination = new CodexProvider({
        provider: 'codex', cwd, nativeId: codex.nativeId, imported: { transferredFrom: 'claude' },
      }, { commandPath: 'codex' });
      try {
        await destination.start();
        assert.equal(destination.threadId, codex.nativeId);
      } finally {
        await destination.dispose();
      }
      console.log('ok  Claude Code → Codex: importador oficial e reabertura com thread/resume');
      const claude = await history.transfer({ nativeId: codex.nativeId, provider: 'codex', cwd }, 'claude', 'Projeto fictício');
      assert.notEqual(claude.nativeId, seed.nativeId);
      assert.ok(textOf(claude.transcript).includes(question));
      assert.ok(textOf(claude.transcript).includes(answer));
      assert.equal(await fs.readFile(seed.file, 'utf8'), original);
      const requests = [
        { type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } },
        { type: 'control_request', request_id: 'context', request: { subtype: 'get_context_usage' } },
      ];
      const resumed = spawnSync('claude', [
        '--bare', '--resume', claude.nativeId, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      ], { cwd, input: requests.map((request) => JSON.stringify(request)).join('\n') + '\n', encoding: 'utf8', timeout: 15000, windowsHide: true });
      assert.ifError(resumed.error);
      assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
      const events = resumed.stdout.trim().split('\n').map((line) => JSON.parse(line));
      assert.ok(events.some((event) => event.type === 'control_response' && event.response?.request_id === 'init' && event.response.subtype === 'success'));
      assert.ok(events.some((event) => event.type === 'control_response' && event.response?.request_id === 'context' && event.response.subtype === 'success'));
      console.log('ok  Codex → Claude Code: cópia reaberta pelo CLI com --resume');
    }
  } finally {
    history.dispose();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 350 });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
