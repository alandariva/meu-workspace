'use strict';
// Tests for src/main/history/claude-history.js.
//
//   node test/claude-history.test.js
//       synthetic transcripts in a temp CLAUDE_CONFIG_DIR (fast, no real data involved)
//   node test/claude-history.test.js --real <folder> [<folder> ...]
//       also a READ-ONLY smoke check against the real ~/.claude for those folders; prints
//       only counts, titles cut to 40 chars and timings (never message contents)
//
// All fixtures are synthetic: hand-written lines that mirror the structure of real Claude
// Code transcripts (field names/order, one content block per assistant line, tool_result
// lines with toolUseResult, meta/sidechain/compaction/queued-prompt lines, …).

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const H = require('../src/main/history/claude-history');

const WIN = process.platform === 'win32';
let failures = 0;
let passes = 0;
function check(name, cond, detail) {
  if (cond) { passes++; console.log(`ok   ${name}`); return; }
  failures++;
  console.log(`FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail).slice(0, 400)}` : ''}`);
}

// ------------------------------------------------------------------ read-only guard
// Every fs mutation is recorded while the module runs; opening a file in any mode other
// than read is a violation too.
const violations = [];
function installWriteGuard() {
  const restore = [];
  const wrap = (obj, name, test) => {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function guarded(...args) {
      if (!test || test(args)) violations.push(`${name}(${String(args[0]).slice(-80)})`);
      return orig.apply(this, args);
    };
    restore.push(() => { obj[name] = orig; });
  };
  const notRead = (args) => args[1] != null && args[1] !== 'r' && args[1] !== fs.constants.O_RDONLY;
  for (const n of ['writeFile', 'appendFile', 'rename', 'unlink', 'rm', 'rmdir', 'mkdir', 'utimes', 'copyFile', 'truncate', 'chmod', 'symlink', 'link', 'cp']) {
    wrap(fs.promises, n);
    wrap(fs, n);
    wrap(fs, `${n}Sync`);
  }
  wrap(fs.promises, 'open', notRead);
  wrap(fs, 'open', notRead);
  wrap(fs, 'openSync', notRead);
  wrap(fs, 'createWriteStream');
  return () => restore.forEach((f) => f());
}

// ------------------------------------------------------------------ synthetic transcripts

const HOUR = 3600 * 1000;
const BASE_T = Date.UTC(2026, 10, 20, 12, 0, 0);

class Transcript {
  constructor(cwd, { t0 = BASE_T, entrypoint = 'cli', model = 'claude-test-model', gitBranch = 'main', id } = {}) {
    this.id = id || crypto.randomUUID();
    this.cwd = cwd;
    this.t = t0;
    this.entrypoint = entrypoint;
    this.model = model;
    this.gitBranch = gitBranch;
    this.parent = null;
    this.lines = [];
    this.msgSeq = 0;
  }

  stamp() { this.t += 1000; return new Date(this.t).toISOString(); }

  // Message-like line: same key order as the CLI writes (parentUuid, isSidechain, …).
  entry(fields, { sidechain = false } = {}) {
    const uuid = crypto.randomUUID();
    const o = {
      parentUuid: this.parent, isSidechain: sidechain, ...fields, uuid, timestamp: this.stamp(),
      userType: 'external', entrypoint: this.entrypoint, cwd: this.cwd, sessionId: this.id, version: '2.1.330', gitBranch: this.gitBranch,
    };
    if (!sidechain) this.parent = uuid;
    this.lines.push(o);
    return o;
  }

  // Bookkeeping line: { type, ...fields, sessionId }.
  raw(type, fields = {}) { this.lines.push({ type, ...fields, sessionId: this.id }); return this; }

  user(content, extra = {}) {
    const { sidechain, ...fields } = extra;
    return this.entry({ promptId: crypto.randomUUID(), type: 'user', message: { role: 'user', content }, ...fields }, { sidechain: !!sidechain });
  }

  // One line per content block, sharing the API message id (like the CLI does).
  assistant(blocks, extra = {}) {
    const id = `msg_synthetic_${++this.msgSeq}`;
    const model = extra.model || this.model;
    const out = [];
    blocks.forEach((b, i) => {
      const lineExtra = { ...(b.lineExtra || {}) };
      const block = { ...b };
      delete block.lineExtra;
      out.push(this.entry({
        message: { model, id, type: 'message', role: 'assistant', content: [block], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } },
        apiBlockIndex: i, requestId: `req_synthetic_${this.msgSeq}`, type: 'assistant', ...lineExtra, ...(extra.line || {}),
      }, { sidechain: !!extra.sidechain }));
    });
    return out;
  }

  toolResult(toolUseId, content, { isError = false, tur } = {}) {
    const block = { tool_use_id: toolUseId, type: 'tool_result', content };
    if (isError) block.is_error = true;
    return this.entry({ promptId: crypto.randomUUID(), type: 'user', message: { role: 'user', content: [block] }, toolUseResult: tur === undefined ? content : tur });
  }

  attachment(attachment) { return this.entry({ attachment, type: 'attachment' }); }

  text() { return this.lines.map((o) => JSON.stringify(o)).join('\n') + '\n'; }
}

const thinking = (text, durationMs) => ({ type: 'thinking', thinking: text, signature: crypto.randomBytes(24).toString('base64'), ...(durationMs != null ? { lineExtra: { thinkingDurationMs: durationMs, thinkingDisplay: 'updates' } } : {}) });
const text = (t) => ({ type: 'text', text: t });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input, caller: { type: 'direct' } });

function writeTranscript(cfg, dirName, tr, fileName) {
  const dir = path.join(cfg, 'projects', dirName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, fileName || `${tr.id}.jsonl`);
  fs.writeFileSync(file, tr.text());
  return file;
}

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) { out[path.relative(dir, p) + path.sep] = 'dir'; walk(p); continue; }
      const st = fs.statSync(p);
      out[path.relative(dir, p)] = `${st.size}:${st.mtimeMs}:${crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')}`;
    }
  };
  walk(dir);
  return out;
}

// ------------------------------------------------------------------ fixtures

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-claude-history-'));
const cfg = path.join(tmp, 'claude-config');
const work = path.join(tmp, 'work');
const app = path.join(work, 'app');
for (const d of [app, path.join(app, 'sub'), path.join(app, 'sub2'), path.join(app, 'old'), path.join(work, 'app-old'), path.join(work, 'app.old'), path.join(work, 'appx')]) fs.mkdirSync(d, { recursive: true });
const enc = (p) => H.encodeProjectPath(p);

const S = {}; // name -> Transcript
const files = {}; // name -> file path

// 1) The rich session: everything loadTranscript must handle.
{
  const t = new Transcript(app, { t0: BASE_T + 10 * HOUR, entrypoint: 'claude-desktop' });
  t.raw('queue-operation', { operation: 'enqueue', timestamp: new Date(t.t).toISOString(), content: 'Corrija o bug no parser' });
  t.raw('file-history-snapshot', { messageId: 'x', snapshot: { trackedFileBackups: {} }, isSnapshotUpdate: false });
  t.user('<local-command-caveat>Caveat: synthetic</local-command-caveat>', { isMeta: true });
  t.user('Corrija o bug no parser', { origin: { kind: 'human' }, turnOrigin: 'human', turnPosition: { promptIndex: 1, turnIndex: 1 } });
  t.attachment({ type: 'environment', content: 'synthetic env' });
  const a1 = t.assistant([thinking('', 1500), text('Vou olhar o arquivo.'), toolUse('toolu_A1', 'Read', { file_path: '/repo/parser.js' }), toolUse('toolu_A2', 'Bash', { command: 'npm test', description: 'roda os testes' })]);
  t.toolResult('toolu_A1', [{ type: 'text', text: '1\tconst x = 1;' }], { tur: { type: 'text', file: { filePath: '/repo/parser.js', content: 'const x = 1;' } } });
  t.toolResult('toolu_A2', 'Exit code 1\nFAIL parser.test.js', { isError: true, tur: 'Error: Exit code 1' });
  t.lines.push({ ...a1[1], uuid: crypto.randomUUID() }); // the same block written twice
  t.assistant([toolUse('toolu_B1', 'Edit', { file_path: '/repo/parser.js', old_string: 'const x = 1;', new_string: 'const x = 2;' })]);
  t.toolResult('toolu_B1', 'The file /repo/parser.js has been updated successfully.', { tur: { filePath: '/repo/parser.js', oldString: 'const x = 1;', newString: 'const x = 2;', originalFile: 'Z'.repeat(5000), structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-const x = 1;', '+const x = 2;'] }], userModified: false } });
  t.assistant([text('Pronto, corrigido.')]);
  t.entry({ type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookInfos: [], hookErrors: [], level: 'suggestion' });
  t.user([{ type: 'text', text: 'Veja esta imagem' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }], { origin: { kind: 'human' }, turnPosition: { promptIndex: 2, turnIndex: 2 } });
  t.user([{ type: 'text', text: '[Image: source: /tmp/synthetic.png]' }], { isMeta: true });
  t.assistant([thinking('', 300)]); // thinking-only message, nothing else in the turn
  t.user('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>src</command-args>', { origin: { kind: 'human' }, turnPosition: { promptIndex: 3, turnIndex: 3 } });
  t.user('<system-reminder>synthetic reminder only</system-reminder>');
  t.user('<task-notification>\n<task-id>task1</task-id>\n<status>completed</status>\n<summary>Agente sintético terminou</summary>\n</task-notification>', { origin: { kind: 'task-notification' }, turnOrigin: 'task_notification', turnPosition: { promptIndex: 3, turnIndex: 4 } });
  t.assistant([text('Notificação recebida.')]);
  t.attachment({ type: 'queued_command', prompt: 'E agora o teste?', source_uuid: crypto.randomUUID(), commandMode: 'prompt', origin: { kind: 'human' }, timestamp: new Date(t.t + 500).toISOString(), humanTurn: true });
  t.attachment({ type: 'queued_command', prompt: 'mensagem de outro agente', commandMode: 'prompt', origin: { kind: 'peer', from: 'agent-x' }, isMeta: true });
  t.assistant([toolUse('toolu_F1', 'Bash', { command: 'echo ' + 'c'.repeat(30000) })]);
  t.toolResult('toolu_F1', 'o'.repeat(50000), { tur: { stdout: 'o'.repeat(50000), stderr: 'aviso sintético', interrupted: false, isImage: false } });
  t.entry({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', compactMetadata: { trigger: 'manual', preTokens: 123456 }, logicalParentUuid: t.parent });
  t.user('This session is being continued from a previous conversation. Summary: synthetic.', { isCompactSummary: true, isVisibleInTranscriptOnly: true });
  t.assistant([text('No response requested.')], { model: '<synthetic>' });
  t.assistant([text('API Error: 529 overloaded (synthetic)')], { model: '<synthetic>', line: { isApiErrorMessage: true, error: 'unknown' } });
  t.user('pergunta do subagente', { sidechain: true });
  t.assistant([text('resposta do subagente')], { sidechain: true });
  t.lines.push({ parentUuid: t.parent, isSidechain: true, promptId: 'p', type: 'user', message: { role: 'user', content: 'linha de subagente' }, uuid: crypto.randomUUID(), timestamp: t.stamp(), cwd: app, sessionId: t.id });
  t.user([{ type: 'text', text: '[Request interrupted by user]' }]);
  t.assistant([toolUse('toolu_G1', 'Write', { file_path: '/repo/novo.js', content: 'module.exports = 1;\n' })]);
  t.raw('custom-title', { customTitle: 'Título antigo' });
  t.raw('ai-title', { aiTitle: 'Título gerado' });
  t.raw('custom-title', { customTitle: 'Título final' });
  t.raw('last-prompt', { lastPrompt: 'E agora o teste?', leafUuid: t.parent });
  S.rich = t;
  files.rich = writeTranscript(cfg, enc(app), t);
}

// 2) Subfolder session; title = first real prompt (after meta/reminder/notification), cut to 100 chars.
{
  const t = new Transcript(path.join(app, 'sub'), { t0: BASE_T + 9 * HOUR, entrypoint: 'sdk-ts' });
  t.user('<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true });
  t.user('<system-reminder>lembrete</system-reminder>');
  t.user('<task-notification><summary>x</summary></task-notification>', { origin: { kind: 'task-notification' } });
  t.user('Primeira pergunta real ' + 'muito longa '.repeat(15), { origin: { kind: 'human' } });
  t.assistant([text('Resposta.')]);
  S.sub = t;
  files.sub = writeTranscript(cfg, enc(path.join(app, 'sub')), t);
}

// 3) ai-title only (and a live CLI process for it)
{
  const t = new Transcript(app, { t0: BASE_T + 8 * HOUR });
  t.user('prompt do ai-title', { origin: { kind: 'human' } });
  t.assistant([text('ok')]);
  t.raw('ai-title', { aiTitle: 'Título da IA' });
  S.ai = t;
  files.ai = writeTranscript(cfg, enc(app), t);
}

// 4) legacy summary line
{
  const t = new Transcript(app, { t0: BASE_T + 7 * HOUR });
  t.user('prompt do summary', { origin: { kind: 'human' } });
  t.assistant([text('ok')]);
  t.raw('summary', { summary: 'Resumo legado', leafUuid: t.parent });
  S.summary = t;
  files.summary = writeTranscript(cfg, enc(app), t);
}

// 5) title from <id>/custom-title.json (desktop rename), only a slash command inside
{
  const t = new Transcript(app, { t0: BASE_T + 6 * HOUR });
  t.user('<command-name>/init</command-name>\n<command-args></command-args>', { origin: { kind: 'human' } });
  t.assistant([text('feito')]);
  S.titleFile = t;
  files.titleFile = writeTranscript(cfg, enc(app), t);
  fs.mkdirSync(path.join(cfg, 'projects', enc(app), t.id), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'projects', enc(app), t.id, 'custom-title.json'), JSON.stringify({ customTitle: 'Título do arquivo', by: 'host', at: new Date(BASE_T).toISOString() }));
}

// 6) only a slash command: title falls back to it
{
  const t = new Transcript(app, { t0: BASE_T + 5 * HOUR });
  t.user('<command-name>/review</command-name>\n<command-args>src</command-args>', { origin: { kind: 'human' } });
  t.assistant([text('revisado')]);
  S.cmd = t;
  files.cmd = writeTranscript(cfg, enc(app), t);
}

// 7) lossy encoding: app-old, app.old and app\old all map to the same folder name
{
  const folder = enc(path.join(work, 'app-old'));
  S.sibling = new Transcript(path.join(work, 'app-old'), { t0: BASE_T + 4 * HOUR });
  S.sibling.user('irmão app-old', { origin: { kind: 'human' } }); S.sibling.assistant([text('x')]);
  files.sibling = writeTranscript(cfg, folder, S.sibling);
  S.siblingDot = new Transcript(path.join(work, 'app.old'), { t0: BASE_T + 4 * HOUR });
  S.siblingDot.user('irmão app.old', { origin: { kind: 'human' } }); S.siblingDot.assistant([text('x')]);
  files.siblingDot = writeTranscript(cfg, folder, S.siblingDot);
  S.oldSub = new Transcript(path.join(app, 'old'), { t0: BASE_T + 4 * HOUR + 1000 });
  S.oldSub.user('subpasta app/old', { origin: { kind: 'human' } }); S.oldSub.assistant([text('x')]);
  files.oldSub = writeTranscript(cfg, folder, S.oldSub);
}

// 8) appx: not even a candidate folder
{
  const t = new Transcript(path.join(work, 'appx'), { t0: BASE_T + 4 * HOUR });
  t.user('appx', { origin: { kind: 'human' } }); t.assistant([text('x')]);
  S.appx = t;
  files.appx = writeTranscript(cfg, enc(path.join(work, 'appx')), t);
}

// 9) project folder renamed after the sessions were recorded
{
  const t = new Transcript(path.join(work, 'nome-antigo'), { t0: BASE_T + 3 * HOUR });
  t.user('sessão de antes da renomeação', { origin: { kind: 'human' } }); t.assistant([text('x')]);
  S.renamed = t;
  files.renamed = writeTranscript(cfg, enc(app), t);
  const t2 = new Transcript(path.join(work, 'nome-antigo', 'sub2'), { t0: BASE_T + 3 * HOUR - 1000 });
  t2.user('subpasta renomeada', { origin: { kind: 'human' } }); t2.assistant([text('x')]);
  S.renamedSub = t2;
  files.renamedSub = writeTranscript(cfg, enc(path.join(app, 'sub2')), t2);
  const t3 = new Transcript(path.join(work, 'outro'), { t0: BASE_T + 3 * HOUR });
  t3.user('pasta que não existe mais', { origin: { kind: 'human' } }); t3.assistant([text('x')]);
  S.ghost = t3;
  files.ghost = writeTranscript(cfg, enc(app) + '-fantasma', t3);
}

// 10) metadata only (no messages) -> not listed; agent-*.jsonl and subagents/ are ignored
{
  const t = new Transcript(app, { t0: BASE_T + 2 * HOUR });
  t.raw('custom-title', { customTitle: 'Vazia' });
  t.raw('file-history-snapshot', { messageId: 'x', snapshot: {} });
  S.empty = t;
  files.empty = writeTranscript(cfg, enc(app), t);
  const a = new Transcript(app, { t0: BASE_T + 20 * HOUR });
  a.user('agente', { origin: { kind: 'human' }, sidechain: true }); a.assistant([text('x')], { sidechain: true });
  writeTranscript(cfg, enc(app), a, 'agent-a1234567.jsonl');
  const subDir = path.join(cfg, 'projects', enc(app), S.rich.id, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-b7654321.jsonl'), a.text());
}

// 11) a big transcript (> 512 KB): head/tail sampling and the message estimate
{
  const t = new Transcript(app, { t0: BASE_T + 1 * HOUR, model: 'claude-big-model', gitBranch: 'feature/big', entrypoint: 'cli' });
  t.raw('queue-operation', { operation: 'enqueue', timestamp: new Date(t.t).toISOString() });
  let n = 0;
  for (let r = 1; r <= 10; r++) {
    t.user(r === 1 ? 'Sessão grande: primeiro pedido' : `pedido ${r}`, { origin: { kind: 'human' }, turnOrigin: 'human', turnPosition: { promptIndex: r, turnIndex: r } });
    for (let k = 0; k < 15; k++) {
      const id = `toolu_big_${++n}`;
      t.assistant([toolUse(id, 'Bash', { command: `echo ${n}` })]);
      t.toolResult(id, `${'x'.repeat(5000)}`, { tur: { stdout: 'x'.repeat(5000), stderr: '', interrupted: false, isImage: false } });
    }
    t.assistant([text(`Rodada ${r} concluída.`)]);
  }
  t.raw('custom-title', { customTitle: 'Sessão grande renomeada' });
  t.raw('last-prompt', { lastPrompt: 'pedido 10' });
  S.big = t;
  files.big = writeTranscript(cfg, enc(app), t);
}

// 11b) many short turns: progressive trimming while converting
{
  const t = new Transcript(app, { t0: BASE_T - 2 * HOUR });
  for (let i = 1; i <= 260; i++) { t.user(`pergunta ${i}`, { origin: { kind: 'human' } }); t.assistant([text(`resposta ${i}`)]); }
  S.many = t;
  files.many = writeTranscript(cfg, enc(app), t);
}

// 12) recently written -> inUse
{
  const t = new Transcript(app, { t0: BASE_T });
  t.user('sessão ativa agora', { origin: { kind: 'human' } }); t.assistant([text('trabalhando')]);
  S.active = t;
  files.active = writeTranscript(cfg, enc(app), t);
}

// 13) case-insensitive match on Windows: the CLI recorded the path in another case
if (WIN) {
  const upper = path.join(app, 'casey').toUpperCase();
  const t = new Transcript(upper, { t0: BASE_T + 30 * 60 * 1000 });
  t.user('caixa diferente', { origin: { kind: 'human' } }); t.assistant([text('x')]);
  S.cased = t;
  files.cased = writeTranscript(cfg, enc(upper), t);
}

// 14) a cwd whose encoding exceeds 200 chars (folder = first 200 chars + '-' + hash)
const longCwd = path.join(work, 'L'.repeat(Math.max(10, 230 - enc(work).length)));
try {
  const t = new Transcript(longCwd, { t0: BASE_T + 40 * 60 * 1000 });
  t.user('caminho longo', { origin: { kind: 'human' } }); t.assistant([text('x')]);
  S.long = t;
  files.long = writeTranscript(cfg, enc(longCwd).slice(0, 200) + '-1a2b3c', t);
{
  const it = new Transcript(app, { t0: BASE_T + 90 * HOUR });
  it.user('Olhe a captura', { origin: { kind: 'human' }, turnPosition: { promptIndex: 1, turnIndex: 1 } });
  it.assistant([toolUse('toolu_IMG2', 'Read', { file_path: '/repo/tela.png' })]);
  it.toolResult('toolu_IMG2', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SYNTHETICIMG' } }]);
  files.img = writeTranscript(cfg, enc(app), it, 'img-session.jsonl');
  S.img = it;
}
} catch (e) {
  console.log(`skip long-path fixture (${e.code || e.message})`);
}

// Live CLI process files: one alive (this process), one stale.
fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(cfg, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: S.ai.id, cwd: app, status: 'idle', entrypoint: 'cli' }));
fs.writeFileSync(path.join(cfg, 'sessions', '2147480.json'), JSON.stringify({ pid: 2147480, sessionId: S.summary.id, cwd: app, status: 'busy' }));

// Every transcript is old except the "active" one.
const old = new Date(Date.now() - HOUR);
for (const [name, f] of Object.entries(files)) if (name !== 'active') fs.utimesSync(f, old, old);

// ------------------------------------------------------------------ run

async function synthetic() {
  const prevEnv = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  const before = snapshot(cfg);
  const unguard = installWriteGuard();
  try {
    check('encodeProjectPath matches the CLI rule', H.encodeProjectPath('E:\\projetos\\meu-workspace') === 'E--projetos-meu-workspace' && H.encodeProjectPath('/home/a/.claude/x_y') === '-home-a--claude-x-y');
    check('isInsideFolder: subfolder yes, sibling no', H.isInsideFolder(path.join(app, 'sub'), app) && H.isInsideFolder(app, app + path.sep) && !H.isInsideFolder(path.join(work, 'app-old'), app) && !H.isInsideFolder(work, app));
    if (WIN) check('isInsideFolder: case and slashes ignored on Windows', H.isInsideFolder(path.join(app, 'Sub').toUpperCase().replace(/\\/g, '/'), app));

    // ---- listing
    const t0 = performance.now();
    const list = await H.listSessions({ folder: app });
    const listMs = performance.now() - t0;
    const byId = new Map(list.map((s) => [s.nativeId, s]));
    const has = (k) => byId.has(S[k].id);
    console.log(`     (synthetic listing: ${list.length} sessions in ${listMs.toFixed(1)} ms)`);

    check('lists the project sessions', ['rich', 'ai', 'summary', 'titleFile', 'cmd', 'big', 'active'].every(has), list.map((s) => s.title));
    check('includes subfolder sessions', has('sub') && has('oldSub'));
    check('excludes siblings sharing the encoded prefix (app-old, app.old)', !has('sibling') && !has('siblingDot'));
    check('excludes a sibling with a longer name (appx)', !has('appx'));
    check('excludes metadata-only transcripts and agent-*.jsonl files', !has('empty') && !list.some((s) => s.nativeId.startsWith('agent-')));
    if (WIN) check('matches case-insensitively on Windows', has('cased') && byId.get(S.cased.id).cwd === S.cased.cwd);
    if (S.long) check('matches cwd encodings longer than 200 chars', !!(await H.listSessions({ folder: longCwd })).find((s) => s.nativeId === S.long.id));

    const renamed = byId.get(S.renamed.id);
    check('renamed project folder: session kept, cwd = the folder the CLI resumes from', !!renamed && renamed.cwd === app && renamed.extra.cwdRelocated === true && renamed.extra.recordedCwd === S.renamed.cwd, renamed);
    const renamedSub = byId.get(S.renamedSub.id);
    check('renamed project folder: subfolder resolved on disk', !!renamedSub && path.resolve(renamedSub.cwd) === path.resolve(app, 'sub2'), renamedSub && renamedSub.cwd);
    check('renamed folder that no longer resolves is excluded', !has('ghost'));

    check('sorted newest first', list.every((s, i) => i === 0 || list[i - 1].updatedAt >= s.updatedAt));
    const limited = await H.listSessions({ folder: app, limit: 2 });
    check('limit is honoured', limited.length === 2 && limited[0].nativeId === list[0].nativeId);
    check('unknown folder lists nothing', (await H.listSessions({ folder: path.join(work, 'nada') })).length === 0);
    const fromRoot = await H.listSessions({ folder: path.parse(app).root, limit: 1000 });
    check('a drive/filesystem root includes everything below it', S.rich && fromRoot.some((s) => s.nativeId === S.rich.id) && fromRoot.some((s) => s.nativeId === S.sibling.id));

    const rich = byId.get(S.rich.id);
    check('ExternalSession shape', rich && rich.provider === 'claude' && rich.cwd === app && rich.model === 'claude-test-model' && rich.gitBranch === 'main'
      && rich.source === 'desktop' && rich.sizeBytes === fs.statSync(files.rich).size && rich.createdAt < rich.updatedAt && typeof rich.extra === 'object', rich);
    check('title: last custom-title wins over ai-title', rich.title === 'Título final' && rich.extra.titleSource === 'custom', rich.title);
    const sub = byId.get(S.sub.id);
    check('title: first real prompt, trimmed to 100 chars', sub.title.startsWith('Primeira pergunta real') && sub.title.length <= 100 && sub.title.endsWith('…') && sub.extra.titleSource === 'prompt', sub.title);
    check('subfolder session keeps its own cwd', sub.cwd === path.join(app, 'sub') && sub.source === 'sdk');
    check('title: ai-title', byId.get(S.ai.id).title === 'Título da IA');
    check('title: legacy summary', byId.get(S.summary.id).title === 'Resumo legado');
    check('title: <id>/custom-title.json', byId.get(S.titleFile.id).title === 'Título do arquivo');
    check('title: slash command fallback', byId.get(S.cmd.id).title === '/review src');

    check('inUse: transcript written < 120 s ago', byId.get(S.active.id).inUse === true && byId.get(S.active.id).extra.inUseReason === 'recent-write');
    check('inUse: live CLI process holding the session', byId.get(S.ai.id).inUse === true && byId.get(S.ai.id).extra.inUseReason === 'live-process');
    check('inUse: old transcript, stale pid file', byId.get(S.summary.id).inUse === false && byId.get(S.rich.id).inUse === false);

    const big = byId.get(S.big.id);
    check('big transcript is sampled, not read whole', big.sizeBytes > 600 * 1024 && big.extra.messageCountEstimated === true, big.sizeBytes);
    check('big transcript: title/model/branch from the tail, first prompt from the head', big.title === 'Sessão grande renomeada' && big.model === 'claude-big-model' && big.gitBranch === 'feature/big', big);
    check('big transcript: createdAt/updatedAt span the whole file', big.createdAt <= BASE_T + HOUR + 2000 && big.updatedAt >= S.big.t - 5000, [big.createdAt, big.updatedAt]);

    // ---- transcript conversion
    const t1 = performance.now();
    const r = await H.loadTranscript({ nativeId: S.rich.id, cwd: app });
    const loadMs = performance.now() - t1;
    console.log(`     (synthetic transcript: ${r.items.length} items in ${loadMs.toFixed(1)} ms)`);
    const items = r.items;
    const kinds = items.map((i) => i.type).join(',');
    check('item sequence', kinds === 'user,assistant,user,user,notice,assistant,user,assistant,notice,notice,notice,assistant,notice', kinds);
    check('totalMessages counts user + assistant items', r.totalMessages === 8 && r.truncated === false, r.totalMessages);
    check('listing count equals transcript count for fully read files', rich.messageCount === r.totalMessages, [rich.messageCount, r.totalMessages]);
    check('ids unique and prefixed', new Set(items.map((i) => i.id)).size === items.length && items.every((i) => i.id.startsWith('h_'))
      && items.filter((i) => i.type === 'assistant').every((a) => a.parts.every((p) => (p.blockId || p.toolId).startsWith('h_'))));
    check('every item has ts and v:0', items.every((i) => Number.isFinite(i.ts) && i.v === 0));

    check('user text', items[0].text === 'Corrija o bug no parser');
    const a = items[1];
    const ptypes = a.parts.map((p) => p.type).join(',');
    check('one assistant item per turn; duplicate block written twice is deduped', ptypes === 'thinking,text,tool,tool,tool,text', ptypes);
    const th = a.parts[0];
    check('thinking with only a signature: empty text, duration from thinkingDurationMs', th.text === '' && th.done === true && th.durationMs === 1500 && th.endedAt - th.startedAt === 1500, th);
    check('text part', a.parts[1].text === 'Vou olhar o arquivo.' && a.parts[1].done === true && Number.isFinite(a.parts[1].startedAt));
    const read = a.parts[2];
    check('tool_use paired with tool_result', read.name === 'Read' && read.output === '1\tconst x = 1;' && read.isError === false && read.category === 'read'
      && read.title === 'Read: /repo/parser.js' && read.done === true && read.durationMs >= 0 && read.endedAt >= read.startedAt, read);
    const bash = a.parts[3];
    check('tool error: isError and exit code', bash.isError === true && bash.exitCode === 1 && bash.category === 'bash' && bash.title === 'Bash: npm test' && bash.output.startsWith('Exit code 1'), bash);
    const edit = a.parts[4];
    check('structured result kept for diffs, heavy fields dropped', edit.structured && Array.isArray(edit.structured.structuredPatch) && !('originalFile' in edit.structured) && edit.category === 'edit', edit.structured);
    check('assistant text after tools stays in the same turn', a.parts[5].text === 'Pronto, corrigido.');
    check('user with image', items[2].text === 'Veja esta imagem\n[imagem]', items[2].text);
    check('thinking-only turn dropped; slash command rendered', items[3].text === '/review src', items[3].text);
    check('meta, system-reminder-only and peer messages skipped', !items.some((i) => i.type === 'user' && /Image: source|lembrete|reminder|outro agente/.test(i.text)));
    check('task notification becomes a notice', items[4].type === 'notice' && /Agente sintético terminou/.test(items[4].text) && items[4].level === 'info', items[4]);
    check('queued prompt (typed while busy) becomes a user message', items[6].type === 'user' && items[6].text === 'E agora o teste?');
    const big1 = items[7].parts[0];
    check('long tool output truncated with a note', big1.output.length < 21000 && /saída truncada na importação: 30\.000 caracteres/.test(big1.output), big1.output.slice(-120));
    check('long tool input truncated', big1.input.command.length < 20200 && /truncado na importação/.test(big1.input.command));
    check('stderr kept in structured', big1.structured && big1.structured.stderr === 'aviso sintético' && !('stdout' in big1.structured));
    check('compaction boundary becomes a notice; summary skipped', /Contexto compactado \(manual\)/.test(items[8].text) && /123.456/.test(items[8].text) && !items.some((i) => /being continued/.test(i.text || '')), items[8]);
    check('synthetic API error becomes a warn notice; other synthetic text skipped', items[9].level === 'warn' && /529/.test(items[9].text) && !JSON.stringify(items).includes('No response requested'));
    check('sidechain (subagent) lines skipped', !JSON.stringify(items).includes('subagente'));
    check('interruption becomes a notice', items[10].level === 'warn' && /Interrompido/.test(items[10].text));
    const write = items[11].parts[0];
    check('tool call without result: done, marked interrupted', write.name === 'Write' && write.done === true && write.interrupted === true && write.output === '' && !('pending' in write) && !('rawId' in write), write);
    const fin = items[items.length - 1];
    check('final notice', fin.type === 'notice' && fin.text === 'Histórico importado do Claude Code — 8 mensagens. Novas mensagens continuam esta sessão.', fin.text);

    const tr = await H.loadTranscript({ nativeId: S.rich.id, cwd: app, maxItems: 5 });
    check('truncation keeps the most recent items', tr.truncated === true && tr.items.length === 7 && tr.totalMessages === 8 && tr.items[1].type === 'assistant' && tr.items[1].parts[0].name === 'Bash', tr.items.map((i) => i.type));
    check('truncation notice at the top', tr.items[0].type === 'notice' && tr.items[0].text.startsWith('6 mensagens anteriores foram omitidas'), tr.items[0].text);
    check('final notice after truncation', tr.items[6].text === fin.text);

    const rb = await H.loadTranscript({ nativeId: S.big.id, cwd: app, maxItems: 6 });
    check('big transcript converted (exact total, truncated to maxItems)', rb.totalMessages === 20 && rb.truncated && rb.items.length === 8, [rb.totalMessages, rb.items.length]);
    check('big transcript: tools paired across the whole file', rb.items.filter((i) => i.type === 'assistant').every((i) => i.parts.every((p) => p.type !== 'tool' || (p.output.length === 5000 && !p.interrupted))));
    check('big transcript estimate (turnPosition from the tail) close to the real count', Math.abs(big.messageCount - rb.totalMessages) <= 2, [big.messageCount, rb.totalMessages]);

    const many = byId.get(S.many.id);
    const rm = await H.loadTranscript({ nativeId: S.many.id, cwd: app, maxItems: 10 });
    const lastUser = rm.items.filter((i) => i.type === 'user').pop();
    check('progressive trimming on long transcripts', rm.totalMessages === 520 && many.messageCount === 520 && rm.items.length === 12 && rm.truncated
      && rm.items[0].text.startsWith('510 mensagens anteriores foram omitidas') && lastUser.text === 'pergunta 260', [rm.totalMessages, rm.items.length, rm.items[0].text]);

    const viaScan = await H.loadTranscript({ nativeId: S.renamedSub.id, cwd: path.join(work, 'qualquer') });
    check('loadTranscript finds the file even with a stale cwd', viaScan.totalMessages === 2);
    const viaListedCwd = await H.loadTranscript({ nativeId: S.renamed.id, cwd: renamed.cwd });
    check('loadTranscript works with the cwd returned by listSessions (renamed folder)', viaListedCwd.totalMessages === 2);
    let rejected = null;
    try { await H.loadTranscript({ nativeId: '../../etc/passwd', cwd: app }); } catch (e) { rejected = e; }
    check('invalid session id rejected', !!rejected && /inválido/.test(rejected.message));
    let missing = null;
    try { await H.loadTranscript({ nativeId: '00000000-0000-0000-0000-000000000000', cwd: app }); } catch (e) { missing = e; }
    check('unknown session id rejected', !!missing && /não encontrada/.test(missing.message));
    {
      const rr = await H.loadTranscript({ nativeId: S.img.id, cwd: app, file: files.img });
      const part = rr.items.flatMap((i) => i.parts || []).find((pp) => pp.type === 'tool');
      check('Read de imagem (histórico): original disponível para importar, sem base64 na saída',
        part?.images?.[0]?.original === 'data:image/png;base64,SYNTHETICIMG' && part.output === '[imagem]', part?.images);
    }
  } finally {
    unguard();
    if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevEnv;
  }
  check('no fs mutation attempted by the module', violations.length === 0, violations);
  const after = snapshot(cfg);
  check('nothing under the config dir was modified', JSON.stringify(before) === JSON.stringify(after));
}

async function realSmoke(folders) {
  console.log(`\n--- read-only smoke check against ${H.claudeConfigDir()} (counts, titles ≤ 40 chars, timings) ---`);
  const unguard = installWriteGuard();
  const v0 = violations.length;
  try {
    for (const folder of folders) {
      const t0 = performance.now();
      const list = await H.listSessions({ folder });
      const ms = performance.now() - t0;
      const est = list.filter((s) => s.extra.messageCountEstimated).length;
      console.log(`\n${folder}\n  ${list.length} sessions listed in ${ms.toFixed(0)} ms (${est} with estimated message counts, ${list.filter((s) => s.inUse).length} in use)`);
      for (const s of list.slice(0, 25)) {
        console.log(`  ${s.nativeId.slice(0, 8)}  ${String(s.messageCount).padStart(4)}${s.extra.messageCountEstimated ? '~' : ' '} msgs  ${(s.sizeBytes / 1024).toFixed(0).padStart(6)} KB  ${s.inUse ? `inUse(${s.extra.inUseReason})` : '          '}  ${s.title.slice(0, 40)}`);
      }
      if (list.length > 25) console.log(`  … ${list.length - 25} more`);
      if (list.length) {
        const s = list[0];
        const t1 = performance.now();
        const r = await H.loadTranscript({ nativeId: s.nativeId, cwd: s.cwd });
        console.log(`  loadTranscript(${s.nativeId.slice(0, 8)}, ${(s.sizeBytes / 1024 / 1024).toFixed(1)} MB): ${r.items.length} items, ${r.totalMessages} messages, truncated=${r.truncated}, ${(performance.now() - t1).toFixed(0)} ms`);
      }
    }
  } finally {
    unguard();
  }
  check('real data: no fs mutation attempted', violations.length === v0, violations.slice(v0));
}

(async () => {
  const started = performance.now();
  try {
    await synthetic();
    const i = process.argv.indexOf('--real');
    if (i >= 0) await realSmoke(process.argv.slice(i + 1));
  } catch (e) {
    failures++;
    console.log(`FAIL unexpected error — ${e && e.stack}`);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
  }
  console.log(`\n${passes} ok, ${failures} failed (${(performance.now() - started).toFixed(0)} ms)`);
  if (failures) process.exitCode = 1;
})();
