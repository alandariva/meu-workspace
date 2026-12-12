'use strict';
// Claude Code history: find the sessions the official `claude` CLI stored for a project
// folder (and its subfolders) and convert one into the app's transcript items, so it can be
// read here and continued with `claude --resume <id>`.
//
// READ-ONLY: nothing under the Claude config dir is ever written, moved or deleted by this module.
// (When a project folder moves, cli-relocate.js moves the conversations the app itself created.)
//
// Storage (Claude Code 2.x):
//   <config>/projects/<encoded-cwd>/<sessionId>.jsonl     config = $CLAUDE_CONFIG_DIR || ~/.claude
//   <config>/projects/<encoded-cwd>/<sessionId>/custom-title.json   { customTitle, by, at } (desktop rename)
//   <config>/projects/<encoded-cwd>/<sessionId>/subagents/agent-*.jsonl  (subagent transcripts, ignored)
//   <config>/sessions/<pid>.json   { pid, sessionId, cwd, status, entrypoint, ... } one per live CLI process
//
// The folder name encodes the session's start cwd lossily: every char outside [A-Za-z0-9]
// becomes '-' (E:\projetos\app -> E--projetos-app); names longer than 200 chars are cut to
// 200 + '-<hash>'. So folders are only pre-filtered by that encoding and membership is
// decided by the `cwd` recorded inside the transcript.
//
// JSONL facts relied on (one JSON object per line, appended in order):
//   user       { uuid, parentUuid, isSidechain, timestamp, cwd, gitBranch, sessionId, version,
//                entrypoint, message: { role, content: string | [text|image|tool_result] },
//                isMeta?, isCompactSummary?, isVisibleInTranscriptOnly?, toolUseResult?, origin?: { kind } }
//              - content with tool_result blocks = tool output ({ tool_use_id, content, is_error });
//                `toolUseResult` holds the structured result (stdout/stderr, structuredPatch, ...)
//              - isMeta = injected (skill bodies, image captions, caveats); origin.kind 'peer' is meta too
//              - origin.kind 'task-notification' / text '<task-notification>…' = background task event
//              - isCompactSummary + isVisibleInTranscriptOnly = the summary written after a compaction
//              - '<command-name>/x</command-name><command-args>…' = slash command typed by the user
//   assistant  { uuid, timestamp, message: { id, model, content: [ONE block per line] }, apiBlockIndex,
//                thinkingDurationMs?, isApiErrorMessage? }  (model '<synthetic>' = CLI-made message)
//              - blocks: text | thinking { thinking ('' when only a signature was kept) } |
//                redacted_thinking | tool_use { id, name, input } | server_tool_use / *_tool_result
//   attachment { attachment: { type, ... } } — context injected by the CLI. Only
//              type 'queued_command' with origin.kind 'human' matters: a prompt typed while the
//              agent was busy, delivered mid-turn (it never appears as a `user` line).
//   system     subtype compact_boundary { compactMetadata: { trigger, preTokens } } (+ api_error,
//              stop_hook_summary, turn_duration, local_command, informational … all ignored)
//   custom-title { customTitle } (re-appended often; last wins), ai-title { aiTitle },
//   summary { summary } (older CLIs), last-prompt { lastPrompt }, relocated { relocatedCwd },
//   plus bookkeeping lines (queue-operation, file-history-*, api-request*, cost-state, mode, …).
//   isSidechain: true lines are subagent messages (older CLIs kept them in the main file).

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { toolKind, toolTitle } = require('../providers/base');
const toolImages = require('../tool-images');

const WIN = process.platform === 'win32';
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 64 * 1024;
const FULL_READ_MAX = 512 * 1024; // files up to this size are read whole (exact counts, ~2 ms)
const HEAD_MAX = 512 * 1024;   // the head grows (64K → 256K → 512K) until cwd + first prompt show up
const TAIL_MAX = 1024 * 1024;  // the tail grows when its last lines are huge
const TAIL_TURNS_MAX = 256 * 1024; // …or until it reaches a prompt line carrying turnPosition
const IN_USE_MS = 120 * 1000;
const MAX_ENCODED = 200;
const CONCURRENCY = 8;
const MAX_OUTPUT = 20000;
const MAX_INPUT_STRING = 20000;
const MAX_TEXT = 200000;
const TITLE_MAX = 100;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// ------------------------------------------------------------------ paths

function claudeConfigDir() {
  const env = process.env.CLAUDE_CONFIG_DIR;
  return env && env.trim() ? path.resolve(env.trim()) : path.join(os.homedir(), '.claude');
}

function projectsDir() { return path.join(claudeConfigDir(), 'projects'); }

// Same rule as Claude Code: every char outside [A-Za-z0-9] becomes '-'.
function encodeProjectPath(p) { return String(p || '').replace(/[^a-zA-Z0-9]/g, '-'); }

const fold = (s) => (WIN ? s.toLowerCase() : s);

// Comparable form of a path: '/' vs '\' and case unified on Windows, no trailing separator.
function cmpKey(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  if (WIN) s = s.replace(/\//g, '\\').toLowerCase();
  const sep = WIN ? '\\' : '/';
  while (s.length > 1 && s.endsWith(sep) && !(WIN && /^[a-z]:\\$/.test(s))) s = s.slice(0, -1);
  return s;
}

// True if `child` is `folder` or inside it (a sibling like `app-old` is not inside `app`).
function isInsideFolder(child, folder) {
  const c = cmpKey(child);
  const f = cmpKey(folder);
  if (!c || !f) return false;
  if (c === f) return true;
  const sep = WIN ? '\\' : '/';
  return c.startsWith(f.endsWith(sep) ? f : f + sep);
}

// Could transcripts of `folder` or of a subfolder live in the project dir `dirName`?
function isCandidateDir(dirName, encodedFolder) {
  const d = fold(dirName);
  const e = fold(encodedFolder);
  if (e.length >= MAX_ENCODED) return d.slice(0, MAX_ENCODED) === e.slice(0, MAX_ENCODED);
  // A root ('E:\' -> 'E--', '/' -> '-') already ends with its separator's '-'.
  return d === e || d.startsWith(e.endsWith('-') ? e : e + '-');
}

// Is `dirName` the project dir the CLI would use for exactly this cwd?
function encodedMatches(dirName, cwd) {
  const e = encodeProjectPath(cwd);
  if (e.length <= MAX_ENCODED) return fold(dirName) === fold(e);
  return dirName.length > MAX_ENCODED && fold(dirName.slice(0, MAX_ENCODED)) === fold(e.slice(0, MAX_ENCODED));
}

// The folder a transcript belongs to: where it was last relocated to (Claude Code moves the file
// to the new folder's directory and appends {"type":"relocated"} when a session changes folder; so
// does this app when a project folder moves), else the cwd it started in.
function recordedCwd(acc, dirName) {
  if (acc.relocatedCwd && encodedMatches(dirName, acc.relocatedCwd)) return acc.relocatedCwd;
  return acc.cwd || acc.relocatedCwd;
}

// The folder was renamed/moved after the session was recorded: find the real directory under
// `root` whose encoding is `dirName` (bounded walk; only used for such sessions).
async function resolveEncodedDir(root, dirName, budget) {
  const target = fold(dirName);
  if (target.length > MAX_ENCODED) return null;
  const walk = async (dir, depth) => {
    if (depth > 8 || budget.n-- <= 0) return null;
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return null; }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      const k = fold(encodeProjectPath(full));
      if (k === target) return full;
      if (target.startsWith(k.endsWith('-') ? k : k + '-')) {
        const r = await walk(full, depth + 1);
        if (r) return r;
      }
    }
    return null;
  };
  return encodedMatches(dirName, root) ? root : walk(root, 0);
}

// ------------------------------------------------------------------ small helpers

function clip(s, max, note) {
  s = String(s == null ? '' : s);
  if (s.length <= max) return s;
  return s.slice(0, max) + (note ? note(s.length - max) : '…');
}

const outputNote = (n) => `\n\n… [saída truncada na importação: ${n.toLocaleString('pt-BR')} caracteres omitidos]`;
const inputNote = (n) => `… [truncado na importação: ${n.toLocaleString('pt-BR')} caracteres omitidos]`;

function oneLine(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

function makeTitle(s) {
  const t = oneLine(s);
  if (!t) return '';
  return t.length > TITLE_MAX ? t.slice(0, TITLE_MAX - 1).trimEnd() + '…' : t;
}

function parseTs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return NaN;
  return Date.parse(v);
}

function plural(n, one, many) { return `${n.toLocaleString('pt-BR')} ${n === 1 ? one : many}`; }

function sourceFromEntrypoint(ep) {
  if (!ep) return null;
  const e = String(ep).toLowerCase();
  if (e.includes('vscode')) return 'vscode';
  if (e.includes('jetbrains')) return 'jetbrains';
  if (e.includes('desktop')) return 'desktop';
  if (e.startsWith('sdk')) return 'sdk';
  if (e === 'cli') return 'cli';
  return String(ep);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

// Live CLI processes (<config>/sessions/<pid>.json) whose pid still exists.
async function liveProcesses(configDir) {
  const map = new Map();
  const dir = path.join(configDir, 'sessions');
  let names;
  try { names = await fsp.readdir(dir); } catch { return map; }
  await Promise.all(names.filter((n) => /^\d+\.json$/.test(n)).map(async (n) => {
    try {
      const j = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8'));
      if (!j || typeof j.sessionId !== 'string' || !pidAlive(j.pid)) return;
      map.set(j.sessionId, { pid: j.pid, status: j.status || null, entrypoint: j.entrypoint || null });
    } catch { /* unreadable or being rewritten */ }
  }));
  return map;
}

// ------------------------------------------------------------------ JSONL reading

function parseLine(s) {
  if (!s) return null;
  let i = 0;
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\ufeff')) i++;
  if (s[i] !== '{') return null;
  try {
    const o = JSON.parse(s);
    return o && typeof o === 'object' ? o : null;
  } catch { return null; } // a line still being written, or damaged
}

// Parse the complete lines of a chunk. dropFirst/dropLast discard a line cut by the window.
function parseChunk(buf, dropFirst, dropLast) {
  const out = [];
  let start = 0;
  let end = buf.length;
  if (dropFirst) {
    const i = buf.indexOf(10);
    if (i < 0) return out;
    start = i + 1;
  }
  if (dropLast) {
    const j = buf.lastIndexOf(10);
    if (j < start) return out;
    end = j;
  }
  for (let i = start; i < end;) {
    let nl = buf.indexOf(10, i);
    if (nl < 0 || nl > end) nl = end;
    if (nl > i) {
      const o = parseLine(buf.toString('utf8', i, nl));
      if (o) out.push(o);
    }
    i = nl + 1;
  }
  return out;
}

async function readRange(fh, start, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, start + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

// Lines worth parsing when converting a transcript. Cheap prefix checks skip the bulky
// bookkeeping lines (api-request blobs, file-history snapshots, context attachments).
const KEEP_PREFIX_TYPES = new Set(['user', 'assistant', 'system', 'attachment']);
const PREFIX_TYPE_RE = /^\{"type":"([\w-]+)"/;
const ATTACHMENT_RE = /^\{"parentUuid":(?:null|"[^"]*"),"isSidechain":(?:true|false),"attachment":\{"type":"([\w-]+)"/;

function wantedLine(s) {
  const head = s.length > 300 ? s.slice(0, 300) : s;
  const m = PREFIX_TYPE_RE.exec(head);
  if (m) return KEEP_PREFIX_TYPES.has(m[1]);
  const a = ATTACHMENT_RE.exec(head);
  if (a) return a[1] === 'queued_command';
  return true;
}

async function forEachLine(file, onEntry) {
  const fh = await fsp.open(file, 'r');
  try {
    const CHUNK = 4 * 1024 * 1024;
    const buf = Buffer.allocUnsafe(CHUNK);
    let carry = null;
    let pos = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      let data = buf.subarray(0, bytesRead);
      if (carry) { data = Buffer.concat([carry, data]); carry = null; }
      let i = 0;
      for (;;) {
        const nl = data.indexOf(10, i);
        if (nl < 0) break;
        if (nl > i) {
          const s = data.toString('utf8', i, nl);
          if (wantedLine(s)) { const o = parseLine(s); if (o) onEntry(o); }
        }
        i = nl + 1;
      }
      if (i < data.length) carry = Buffer.from(data.subarray(i));
    }
    if (carry && carry.length) {
      const s = carry.toString('utf8');
      if (wantedLine(s)) { const o = parseLine(s); if (o) onEntry(o); }
    }
  } finally {
    await fh.close();
  }
}

// ------------------------------------------------------------------ classification

const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function contentParts(c) {
  if (typeof c === 'string') return { text: c, images: 0 };
  if (!Array.isArray(c)) return { text: '', images: 0 };
  const texts = [];
  let images = 0;
  for (const b of c) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
    else if (b.type === 'image' || b.type === 'document') images++;
  }
  return { text: texts.join('\n'), images };
}

function taskNotificationText(t) {
  const sum = /<summary>([\s\S]*?)<\/summary>/.exec(t);
  const st = /<status>([\s\S]*?)<\/status>/.exec(t);
  return `Notificação de tarefa em segundo plano${st ? ` (${oneLine(st[1])})` : ''}${sum ? `: ${clip(oneLine(sum[1]), 300)}` : ''}`;
}

// What a prompt-like text is: { kind: 'prompt'|'notice'|'skip', text, level?, command? }
function classifyPromptText(raw, images, originKind) {
  let text = String(raw || '');
  if (originKind === 'task-notification' || /^\s*<task-notification>/.test(text)) {
    return { kind: 'notice', level: 'info', text: taskNotificationText(text) };
  }
  if (originKind && originKind !== 'human') return { kind: 'skip' }; // peer agents, hosts
  text = text.replace(SYSTEM_REMINDER_RE, '').trim();
  if (/^\[Request interrupted by user/.test(text)) return { kind: 'notice', level: 'warn', text: 'Interrompido pelo usuário.' };
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
    let name = oneLine(cmd[1]);
    if (!name) return { kind: 'skip' };
    if (!name.startsWith('/')) name = '/' + name;
    return { kind: 'prompt', command: true, text: `${name} ${args ? args[1].trim() : ''}`.trim() };
  }
  const out = /^<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>$/.exec(text);
  if (out) {
    const body = out[2].trim();
    return body ? { kind: 'notice', level: out[1] === 'stderr' ? 'warn' : 'info', text: `Saída do comando: ${clip(body, 2000)}` } : { kind: 'skip' };
  }
  if (/^<local-command-caveat>/.test(text)) return { kind: 'skip' };
  const bashIn = /^<bash-input>([\s\S]*?)<\/bash-input>$/.exec(text);
  if (bashIn) return { kind: 'prompt', command: true, text: `! ${bashIn[1].trim()}` };
  const bashOut = /^<bash-stdout>([\s\S]*?)<\/bash-stdout>\s*(?:<bash-stderr>([\s\S]*?)<\/bash-stderr>)?$/.exec(text);
  if (bashOut) {
    const body = `${bashOut[1] || ''}${bashOut[2] ? '\n' + bashOut[2] : ''}`.trim();
    return body ? { kind: 'notice', level: 'info', text: `Saída do shell: ${clip(body, 2000)}` } : { kind: 'skip' };
  }
  if (images) text = (text ? text + '\n' : '') + Array(images).fill('[imagem]').join(' ');
  if (!text) return { kind: 'skip' };
  return { kind: 'prompt', text };
}

// A `user` line: { kind: 'prompt'|'notice'|'tool_result'|'skip', ... }
function classifyUser(o) {
  if (o.isSidechain) return { kind: 'skip' };
  const c = o.message && o.message.content;
  if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) return { kind: 'tool_result' };
  if (o.isMeta || o.isCompactSummary || o.isVisibleInTranscriptOnly) return { kind: 'skip' };
  const { text, images } = contentParts(c);
  return classifyPromptText(text, images, o.origin && o.origin.kind);
}

// An `attachment` line: only prompts queued while the agent was busy matter.
function classifyAttachment(o) {
  const a = o.attachment;
  if (o.isSidechain || !a || a.type !== 'queued_command' || a.isMeta) return { kind: 'skip' };
  const ok = a.origin && a.origin.kind;
  const { text, images } = contentParts(a.prompt);
  if (a.commandMode === 'task-notification') return { kind: 'notice', level: 'info', text: taskNotificationText(text) };
  if (a.commandMode === 'bash') return text.trim() ? { kind: 'prompt', command: true, text: `! ${text.trim()}` } : { kind: 'skip' };
  if (a.commandMode && a.commandMode !== 'prompt') return { kind: 'skip' };
  return classifyPromptText(text, images, ok);
}

function isSynthetic(o) { return o.message && o.message.model === '<synthetic>'; }

function apiErrorText(o) {
  const { text } = contentParts(o.message && o.message.content);
  return text.trim() ? `Erro da API: ${clip(oneLine(text), 500)}` : 'Erro da API.';
}

function visibleBlock(b) {
  if (!b || typeof b !== 'object') return false;
  if (b.type === 'text') return typeof b.text === 'string' && !!b.text.trim();
  if (b.type === 'thinking') return !!b.thinking;
  return /tool_use$/.test(b.type || '');
}

// ------------------------------------------------------------------ listing

function newAcc() {
  return {
    cwd: null, relocatedCwd: null, version: null, entrypoint: null, gitBranch: null, model: null, requestModel: null, costModel: null,
    createdAt: null, updatedAt: null, customTitle: null, aiTitle: null, summary: null, lastPrompt: null,
    firstPrompt: null, firstCommand: null, messages: 0, lines: 0, mainLines: 0, promptIndex: null, turnIndex: null,
  };
}

// Fold one sample (head or tail) into the accumulator. `messages` counts what loadTranscript
// turns into user/assistant items: prompts + assistant turns. `inAssistant` carries the open
// assistant turn over when the tail continues exactly where the head stopped.
function scanEntries(entries, acc, inAssistant = false) {
  for (const o of entries) {
    const ts = parseTs(o.timestamp);
    if (Number.isFinite(ts)) {
      if (acc.createdAt == null || ts < acc.createdAt) acc.createdAt = ts;
      if (acc.updatedAt == null || ts > acc.updatedAt) acc.updatedAt = ts;
    }
    switch (o.type) {
      case 'custom-title': if (o.customTitle) acc.customTitle = String(o.customTitle); continue;
      case 'ai-title': if (o.aiTitle) acc.aiTitle = String(o.aiTitle); continue;
      case 'summary': if (o.summary) acc.summary = String(o.summary); continue;
      case 'last-prompt': if (o.lastPrompt) acc.lastPrompt = String(o.lastPrompt); continue;
      case 'relocated': if (o.relocatedCwd) acc.relocatedCwd = String(o.relocatedCwd); continue; // the last move wins
      // Model fallbacks for when no assistant line falls inside the sample.
      case 'api-request': if (!o.agentId && o.params && typeof o.params.model === 'string') acc.requestModel = o.params.model; continue;
      case 'cost-state': {
        let best = null;
        for (const [m, u] of Object.entries(o.modelUsage || {})) if (!best || ((u && u.outputTokens) || 0) > best[1]) best = [m, (u && u.outputTokens) || 0];
        if (best) acc.costModel = best[0];
        continue;
      }
      default: break;
    }
    if (o.isSidechain) continue;
    if (o.cwd && !acc.cwd) acc.cwd = String(o.cwd);
    if (o.gitBranch) acc.gitBranch = String(o.gitBranch);
    if (o.version && !acc.version) acc.version = String(o.version);
    if (o.entrypoint && !acc.entrypoint) acc.entrypoint = String(o.entrypoint);
    let k = null;
    if (o.type === 'user') {
      acc.lines++;
      k = classifyUser(o);
      if (!o.isMeta) acc.mainLines++;
      // Newer CLIs number prompts and turns on each prompt line: a cheap size signal.
      const tp = o.turnPosition;
      if (tp && typeof tp === 'object') {
        if (Number.isFinite(tp.promptIndex)) acc.promptIndex = Math.max(acc.promptIndex || 0, tp.promptIndex);
        if (Number.isFinite(tp.turnIndex)) acc.turnIndex = Math.max(acc.turnIndex || 0, tp.turnIndex);
      }
    } else if (o.type === 'attachment') {
      k = classifyAttachment(o);
    } else if (o.type === 'assistant') {
      acc.lines++;
      if (isSynthetic(o)) {
        if (o.isApiErrorMessage) inAssistant = false;
        continue;
      }
      acc.mainLines++;
      if (o.message && o.message.model) acc.model = String(o.message.model);
      const c = (o.message && o.message.content) || [];
      if (Array.isArray(c) && c.some(visibleBlock) && !inAssistant) { acc.messages++; inAssistant = true; }
      continue;
    } else if (o.type === 'system' && o.subtype === 'compact_boundary') {
      inAssistant = false;
      continue;
    } else {
      continue;
    }
    if (k.kind === 'prompt') {
      acc.messages++;
      inAssistant = false;
      if (k.command) { if (!acc.firstCommand) acc.firstCommand = k.text; } else if (!acc.firstPrompt) acc.firstPrompt = k.text;
    } else if (k.kind === 'notice') {
      inAssistant = false;
    }
  }
  return inAssistant;
}

function mergeAcc(head, tail) {
  const a = { ...head };
  for (const k of ['gitBranch', 'model', 'requestModel', 'costModel', 'customTitle', 'aiTitle', 'summary', 'lastPrompt', 'relocatedCwd']) if (tail[k]) a[k] = tail[k];
  for (const k of ['cwd', 'version', 'entrypoint', 'firstPrompt', 'firstCommand']) if (!a[k] && tail[k]) a[k] = tail[k];
  if (tail.createdAt != null && (a.createdAt == null || tail.createdAt < a.createdAt)) a.createdAt = tail.createdAt;
  if (tail.updatedAt != null && (a.updatedAt == null || tail.updatedAt > a.updatedAt)) a.updatedAt = tail.updatedAt;
  a.messages = head.messages + tail.messages;
  a.lines = head.lines + tail.lines;
  a.mainLines = head.mainLines + tail.mainLines;
  a.tailTurns = tail.turnIndex != null;
  for (const k of ['promptIndex', 'turnIndex']) if (tail[k] != null) a[k] = Math.max(a[k] || 0, tail[k]);
  return a;
}

// Message count of a transcript that was only sampled. Preferred: the prompt/turn numbers the
// CLI writes on prompt lines (prompts + one reply per turn). Otherwise scale the sampled count
// sub-linearly: big files are mostly tool payloads, so linear scaling overshoots ~7x; this fit
// (sqrt of the size ratio × 0.55) has a median error factor of ~1.6x on real transcripts.
function estimateMessages(acc, size, sampledBytes) {
  const seen = acc.messages;
  const fallback = sampledBytes > 0 ? Math.round(seen * Math.sqrt(size / sampledBytes) * 0.55) : seen;
  if (acc.tailTurns && acc.promptIndex != null) return Math.max(seen, acc.promptIndex + (acc.turnIndex || acc.promptIndex));
  const fromHead = acc.promptIndex != null ? acc.promptIndex + (acc.turnIndex || acc.promptIndex) : 0;
  return Math.max(seen, fromHead, fallback);
}

// Read only the head and the tail of a transcript.
async function sampleTranscript(file, size) {
  const fh = await fsp.open(file, 'r');
  try {
    if (size <= FULL_READ_MAX) {
      const buf = await readRange(fh, 0, size);
      const acc = newAcc();
      scanEntries(parseChunk(buf, false, false), acc);
      return { acc, full: true, sampledBytes: buf.length };
    }
    let head;
    let headOpen = false; // head ended inside an assistant turn
    let headEnd = 0; // end of the last complete line read by the head
    for (let len = HEAD_BYTES; ; len = Math.min(len * 4, HEAD_MAX)) {
      const buf = await readRange(fh, 0, Math.min(len, size));
      const partial = buf.length < size;
      head = newAcc();
      headOpen = scanEntries(parseChunk(buf, false, partial), head);
      headEnd = partial ? buf.lastIndexOf(10) + 1 : buf.length;
      if ((head.cwd && (head.firstPrompt || head.firstCommand)) || len >= HEAD_MAX || !partial) break;
    }
    if (headEnd >= size) return { acc: head, full: true, sampledBytes: size };
    let tail;
    let tailBytes = 0;
    let start = size;
    for (let len = TAIL_BYTES; ; len = Math.min(len * 4, TAIL_MAX)) {
      start = Math.max(headEnd, size - len);
      const buf = await readRange(fh, start, size - start);
      tail = newAcc();
      scanEntries(parseChunk(buf, start > headEnd, false), tail, start <= headEnd && headOpen);
      tailBytes = buf.length;
      if (start <= headEnd || len >= TAIL_MAX) break;
      // Grow while the tail has no timestamp at all, or (up to 256K) no prompt numbering yet.
      if (tail.updatedAt != null && (tail.turnIndex != null || head.turnIndex == null || len >= TAIL_TURNS_MAX)) break;
    }
    return { acc: mergeAcc(head, tail), full: start <= headEnd, sampledBytes: headEnd + tailBytes };
  } finally {
    await fh.close();
  }
}

async function readCustomTitleFile(dir, id) {
  try {
    const j = JSON.parse(await fsp.readFile(path.join(dir, id, 'custom-title.json'), 'utf8'));
    return j && typeof j.customTitle === 'string' && j.customTitle.trim() ? j.customTitle : null;
  } catch { return null; }
}

function pickTitle(acc, titleFile) {
  const options = [
    ['custom', acc.customTitle], ['custom', titleFile], ['ai', acc.aiTitle], ['summary', acc.summary],
    ['prompt', acc.firstPrompt], ['command', acc.firstCommand], ['last-prompt', acc.lastPrompt],
  ];
  for (const [source, v] of options) {
    const t = makeTitle(String(v || '').replace(SYSTEM_REMINDER_RE, ''));
    if (t) return { title: t, source };
  }
  return { title: 'Sessão sem título', source: 'none' };
}

async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      try { out[i] = await fn(list[i], i); } catch { out[i] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * List the Claude Code sessions whose cwd is `folder` or inside it. Newest first.
 * @returns {Promise<object[]>} ExternalSession[]
 */
async function listSessions({ folder, limit = 200 } = {}) {
  if (!folder || typeof folder !== 'string') return [];
  const root = path.resolve(folder);
  const enc = encodeProjectPath(root);
  const configDir = claudeConfigDir();
  const projects = path.join(configDir, 'projects');
  let dirs;
  try { dirs = await fsp.readdir(projects, { withFileTypes: true }); } catch { return []; }
  const candidates = dirs.filter((d) => d.isDirectory() && isCandidateDir(d.name, enc)).map((d) => d.name);
  if (!candidates.length) return [];

  const files = [];
  await Promise.all(candidates.map(async (dirName) => {
    const dir = path.join(projects, dirName);
    let names;
    try { names = await fsp.readdir(dir); } catch { return; }
    for (const n of names) {
      if (!n.endsWith('.jsonl') || n.startsWith('agent-')) continue;
      files.push({ dirName, dir, name: n, file: path.join(dir, n), id: n.slice(0, -6) });
    }
  }));
  if (!files.length) return [];

  const live = await liveProcesses(configDir);
  const now = Date.now();
  const resolveCache = new Map();
  const budget = { n: 400 };
  const cwdExists = new Map();
  const exists = async (p) => {
    const k = cmpKey(p);
    if (!cwdExists.has(k)) cwdExists.set(k, fsp.stat(p).then((s) => s.isDirectory(), () => false));
    return cwdExists.get(k);
  };

  const rows = await mapLimit(files, CONCURRENCY, async (f) => {
    const st = await fsp.stat(f.file);
    if (!st.isFile() || st.size === 0) return null;
    const { acc, full, sampledBytes } = await sampleTranscript(f.file, st.size);
    if (!acc.mainLines) return null; // metadata only, or only subagent lines

    // Membership: the recorded cwd decides when it matches the folder's encoding. When it does
    // not (project folder renamed/moved after the session), the folder name is what
    // `claude --resume` looks up, so resolve it to the real directory instead.
    const recorded = recordedCwd(acc, f.dirName);
    let cwd = null;
    let relocated = false;
    if (recorded && encodedMatches(f.dirName, recorded)) {
      if (!isInsideFolder(recorded, root)) return null;
      cwd = recorded;
    } else {
      if (!resolveCache.has(f.dirName)) resolveCache.set(f.dirName, resolveEncodedDir(root, f.dirName, budget));
      cwd = await resolveCache.get(f.dirName);
      if (!cwd) return null;
      relocated = true;
    }

    const titleFile = acc.customTitle ? null : await readCustomTitleFile(f.dir, f.id);
    const { title, source: titleSource } = pickTitle(acc, titleFile);
    const recent = now - st.mtimeMs < IN_USE_MS;
    const proc = live.get(f.id) || null;
    const estimated = !full;
    const messageCount = estimated ? estimateMessages(acc, st.size, sampledBytes) : acc.messages;

    const extra = {
      file: f.file,
      entrypoint: acc.entrypoint,
      version: acc.version,
      titleSource,
    };
    if (estimated) extra.messageCountEstimated = true;
    if (acc.lastPrompt) extra.lastPrompt = clip(oneLine(acc.lastPrompt), 160);
    if (relocated) { extra.cwdRelocated = true; extra.recordedCwd = recorded || null; }
    if (!relocated && !(await exists(cwd))) extra.cwdMissing = true;
    if (recent || proc) extra.inUseReason = recent ? 'recent-write' : 'live-process';
    if (proc) extra.liveProcess = proc;

    return {
      provider: 'claude',
      nativeId: f.id,
      cwd,
      title,
      createdAt: acc.createdAt ?? Math.round(st.birthtimeMs || st.mtimeMs),
      updatedAt: acc.updatedAt ?? Math.round(st.mtimeMs),
      messageCount,
      model: acc.model || acc.requestModel || acc.costModel || null,
      gitBranch: acc.gitBranch || null,
      source: sourceFromEntrypoint(acc.entrypoint),
      inUse: recent || !!proc,
      sizeBytes: st.size,
      extra,
    };
  });

  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
  return rows.filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, max);
}

// ------------------------------------------------------------------ every folder (search)

/** Every session transcript of every folder, newest first (stat only, nothing is parsed). */
async function listAllFiles() {
  const projects = projectsDir();
  let dirs;
  try { dirs = await fsp.readdir(projects, { withFileTypes: true }); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const files = [];
  await mapLimit(dirs.filter((d) => d.isDirectory()), CONCURRENCY, async (d) => {
    const dir = path.join(projects, d.name);
    for (const n of await fsp.readdir(dir)) {
      if (!n.endsWith('.jsonl') || n.startsWith('agent-')) continue;
      const file = path.join(dir, n);
      const st = await fsp.stat(file).catch(() => null);
      if (st && st.isFile() && st.size) files.push({ nativeId: n.slice(0, -6), dirName: d.name, file, size: st.size, mtimeMs: st.mtimeMs });
    }
  });
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Title, folder and state of one transcript of listAllFiles; null when it holds no conversation. */
async function describeFile(f) {
  const { acc, full, sampledBytes } = await sampleTranscript(f.file, f.size);
  const recorded = recordedCwd(acc, f.dirName);
  if (!acc.mainLines || !recorded) return null;
  // Folder renamed after the session: the project dir name is what `claude --resume` looks up.
  const cwd = encodedMatches(f.dirName, recorded) ? recorded : (await resolveEncodedDir(path.dirname(recorded), f.dirName, { n: 100 })) || recorded;
  const titleFile = acc.customTitle ? null : await readCustomTitleFile(path.dirname(f.file), f.nativeId);
  const live = await liveProcesses(claudeConfigDir());
  return {
    cwd,
    title: pickTitle(acc, titleFile).title,
    createdAt: acc.createdAt ?? Math.round(f.mtimeMs),
    updatedAt: acc.updatedAt ?? Math.round(f.mtimeMs),
    model: acc.model || acc.requestModel || acc.costModel || null,
    gitBranch: acc.gitBranch || null,
    source: sourceFromEntrypoint(acc.entrypoint),
    messageCount: full ? acc.messages : estimateMessages(acc, f.size, sampledBytes),
    sizeBytes: f.size,
    inUse: Date.now() - f.mtimeMs < IN_USE_MS || live.has(f.nativeId),
  };
}

// ------------------------------------------------------------------ transcript

async function findTranscriptFile(nativeId, cwd) {
  if (typeof nativeId !== 'string' || !SESSION_ID_RE.test(nativeId) || nativeId.includes('..')) {
    throw new Error(`Identificador de sessão do Claude Code inválido: ${String(nativeId).slice(0, 80)}`);
  }
  const projects = projectsDir();
  const name = `${nativeId}.jsonl`;
  const isFile = (p) => fsp.stat(p).then((s) => s.isFile(), () => false);
  let dirs = null;
  if (cwd) {
    const enc = encodeProjectPath(path.resolve(cwd));
    if (enc.length <= MAX_ENCODED && await isFile(path.join(projects, enc, name))) return path.join(projects, enc, name);
    try { dirs = await fsp.readdir(projects); } catch { dirs = []; }
    for (const d of dirs) {
      if (encodedMatches(d, path.resolve(cwd)) && await isFile(path.join(projects, d, name))) return path.join(projects, d, name);
    }
  }
  if (!dirs) { try { dirs = await fsp.readdir(projects); } catch { dirs = []; } }
  for (const d of dirs) {
    if (await isFile(path.join(projects, d, name))) return path.join(projects, d, name);
  }
  throw new Error(`Sessão do Claude Code não encontrada: ${nativeId}`);
}

function clipDeep(v, depth = 0) {
  if (typeof v === 'string') return clip(v, MAX_INPUT_STRING, inputNote);
  if (!v || typeof v !== 'object') return v;
  if (depth > 6) return Array.isArray(v) ? '[…]' : '{…}';
  if (Array.isArray(v)) {
    const arr = v.slice(0, 500).map((x) => clipDeep(x, depth + 1));
    if (v.length > 500) arr.push(`… [${v.length - 500} itens omitidos]`);
    return arr;
  }
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = clipDeep(x, depth + 1);
  return out;
}

function toolOutputText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => {
      if (!c || typeof c !== 'object') return String(c ?? '');
      if (c.type === 'text') return c.text || '';
      if (c.type === 'image') return '[imagem]';
      if (c.type === 'tool_reference') return `[ferramenta carregada: ${c.tool_name || c.name || '?'}]`;
      return JSON.stringify(c);
    }).join('\n');
  }
  return JSON.stringify(content, null, 2);
}

// The structured tool result, minus what is already shown (stdout, file bodies).
const STRUCTURED_DROP = new Set(['originalFile', 'content', 'file', 'stdout', 'oldString', 'newString', 'output', 'results', 'filenames', 'matches', 'prompt', 'attachments', 'display']);

function slimStructured(tur) {
  if (!tur || typeof tur !== 'object' || Array.isArray(tur)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(tur)) {
    if (STRUCTURED_DROP.has(k)) continue;
    if (k === 'structuredPatch') {
      if (Array.isArray(v) && v.length && JSON.stringify(v).length <= 60000) out[k] = v;
      continue;
    }
    if (k === 'stderr') { if (v) out.stderr = clip(String(v), MAX_OUTPUT, outputNote); continue; }
    if (v == null || typeof v === 'boolean' || typeof v === 'number') out[k] = v;
    else if (typeof v === 'string') out[k] = clip(v, 500);
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Convert one Claude Code session into transcript items.
 * @returns {Promise<{ items: object[], totalMessages: number, truncated: boolean }>}
 */
async function loadTranscript({ nativeId, cwd, maxItems = 600, file: known, makeThumb = null } = {}) {
  const file = known || await findTranscriptFile(nativeId, cwd);
  const keep = Math.max(1, Number.isFinite(maxItems) ? Math.floor(maxItems) : 600);

  const items = [];
  const usedIds = new Set();
  let seq = 0;
  const uid = (base) => {
    let id = base;
    while (usedIds.has(id)) id = `${base}_${++seq}`;
    usedIds.add(id);
    return id;
  };
  const tools = new Map();     // tool_use id -> part (pending or done)
  const seenBlocks = new Set(); // dedupe re-written assistant blocks
  let current = null;          // open assistant item
  let lastTs = 0;
  let prevLineTs = 0;
  let omittedMessages = 0;
  let omittedItems = 0;

  const isEmptyGroup = (it) => it.type === 'assistant' && it.parts.every((p) => p.type === 'thinking' && !p.text && !p.redacted);
  const closeGroup = () => {
    if (current && isEmptyGroup(current)) {
      const i = items.lastIndexOf(current);
      if (i >= 0) items.splice(i, 1);
    }
    current = null;
  };
  const trim = () => {
    // Keep memory bounded on huge transcripts: drop the oldest items as we go. The open
    // assistant item is always the last one, and keep >= 1, so it is never dropped here.
    if (items.length <= keep + 200) return;
    const removed = items.splice(0, items.length - keep);
    for (const it of removed) {
      omittedItems++;
      if (it.type === 'user' || it.type === 'assistant') omittedMessages++;
      if (it.type === 'assistant') for (const p of it.parts) if (p.type === 'tool') tools.delete(p.rawId);
    }
  };
  const pushItem = (it) => { closeGroup(); items.push(it); trim(); };
  const notice = (level, text, ts, key) => pushItem({ type: 'notice', id: uid(`h_n_${key || ++seq}`), level, text, ts, v: 0 });
  const ensureAssistant = (o, ts) => {
    if (!current) {
      current = { type: 'assistant', id: uid(`h_a_${o.uuid || ++seq}`), ts, v: 0, parts: [] };
      items.push(current);
      trim();
    }
    return current;
  };

  const handlePrompt = (k, o, ts, key) => {
    if (k.kind === 'prompt') pushItem({ type: 'user', id: uid(`h_u_${key || ++seq}`), text: clip(k.text, MAX_TEXT, inputNote), ts, v: 0 });
    else if (k.kind === 'notice') notice(k.level, k.text, ts, key);
  };

  const finishTool = (toolUseId, content, isError, ts, tur) => {
    const part = tools.get(toolUseId);
    if (!part) return;
    tools.delete(toolUseId);
    const raw = toolOutputText(content);
    part.output = clip(raw, MAX_OUTPUT, outputNote);
    const imageInput = !isError && part.category === 'read' ? part.input : null;
    const images = toolImages.imagesFor(content, imageInput, makeThumb, cwd);
    if (images) part.images = images;
    part.isError = !!isError;
    part.endedAt = Math.max(ts, part.startedAt);
    part.durationMs = part.endedAt - part.startedAt;
    const m = part.category === 'bash' && part.isError ? /^Exit code (-?\d+)/.exec(raw) : null;
    part.exitCode = m ? Number(m[1]) : null;
    const structured = slimStructured(tur);
    if (structured) part.structured = structured;
    if (tur && typeof tur === 'object' && tur.interrupted === true) part.interrupted = true;
    part.pending = false;
  };

  await forEachLine(file, (o) => {
    if (o.isSidechain) return;
    let ts = parseTs(o.timestamp);
    if (!Number.isFinite(ts)) ts = lastTs;
    else lastTs = Math.max(lastTs, ts);

    if (o.type === 'user') {
      const k = classifyUser(o);
      if (k.kind === 'tool_result') {
        const c = o.message.content;
        const results = c.filter((b) => b && b.type === 'tool_result');
        for (const b of results) finishTool(b.tool_use_id, b.content, b.is_error, ts, results.length === 1 ? o.toolUseResult : undefined);
        const extraText = c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n').trim();
        if (/^\[Request interrupted by user/.test(extraText)) notice('warn', 'Interrompido pelo usuário.', ts, o.uuid);
      } else if (k.kind !== 'skip') {
        handlePrompt(k, o, ts, o.uuid);
      }
      prevLineTs = ts;
      return;
    }

    if (o.type === 'attachment') {
      const k = classifyAttachment(o);
      if (k.kind !== 'skip') {
        const ats = parseTs(o.attachment.timestamp);
        handlePrompt(k, o, Number.isFinite(ats) ? ats : ts, o.uuid);
      }
      return;
    }

    if (o.type === 'system') {
      if (o.subtype === 'compact_boundary') {
        const meta = o.compactMetadata || o.compact_metadata || {};
        const pre = meta.preTokens ?? meta.pre_tokens;
        notice('warn', `Contexto compactado (${meta.trigger || 'auto'}) — antes: ${Number.isFinite(pre) ? pre.toLocaleString('pt-BR') + ' tokens' : '?'}`, ts, o.uuid);
      }
      return;
    }

    if (o.type !== 'assistant' || !o.message) return;
    if (isSynthetic(o)) {
      if (o.isApiErrorMessage) notice('warn', apiErrorText(o), ts, o.uuid);
      prevLineTs = ts;
      return;
    }
    const msgId = o.message.id || null;
    const blocks = Array.isArray(o.message.content) ? o.message.content : [];
    blocks.forEach((b, i) => {
      if (!b || typeof b !== 'object') return;
      const blockId = `h_b_${o.uuid || ++seq}_${i}`;
      if (b.type === 'text') {
        const text = typeof b.text === 'string' ? b.text : '';
        if (!text.trim()) return;
        const key = msgId && `${msgId}|t|${text.length}|${text.slice(0, 200)}`;
        if (key) { if (seenBlocks.has(key)) return; seenBlocks.add(key); }
        ensureAssistant(o, ts).parts.push({ type: 'text', blockId: uid(blockId), text: clip(text, MAX_TEXT, inputNote), done: true, v: 0, startedAt: ts });
      } else if (b.type === 'thinking' || b.type === 'redacted_thinking') {
        const text = b.type === 'thinking' && typeof b.thinking === 'string' ? b.thinking : '';
        const key = msgId && `${msgId}|k|${b.type}|${text.length}|${text.slice(0, 200)}|${(b.signature || b.data || '').slice(0, 40)}`;
        if (key) { if (seenBlocks.has(key)) return; seenBlocks.add(key); }
        const dur = Number.isFinite(o.thinkingDurationMs) ? Math.max(0, o.thinkingDurationMs) : Math.max(0, ts - (prevLineTs || ts));
        const part = { type: 'thinking', blockId: uid(blockId), text: clip(text, MAX_TEXT, inputNote), done: true, v: 0, startedAt: ts - dur, endedAt: ts, durationMs: dur };
        if (b.type === 'redacted_thinking') part.redacted = true;
        ensureAssistant(o, ts).parts.push(part);
      } else if (/tool_use$/.test(b.type || '') && b.id) {
        if (tools.has(b.id) || seenBlocks.has(`tool|${b.id}`)) return;
        seenBlocks.add(`tool|${b.id}`);
        const name = String(b.name || 'ferramenta');
        const input = b.input && typeof b.input === 'object' ? clipDeep(b.input) : (b.input ?? null);
        const part = {
          type: 'tool', toolId: uid(`h_t_${b.id}`), rawId: b.id, name, input,
          title: toolTitle(name, input || {}), category: toolKind(name),
          output: '', isError: false, exitCode: null, done: true, v: 0,
          startedAt: ts, endedAt: ts, durationMs: 0, structured: null, pending: true,
        };
        if (b.type === 'server_tool_use') part.server = true;
        tools.set(b.id, part);
        ensureAssistant(o, ts).parts.push(part);
      } else if (/_tool_result$/.test(b.type || '') && b.tool_use_id) {
        finishTool(b.tool_use_id, b.content, !!b.is_error, ts);
      }
    });
    prevLineTs = ts;
  });
  closeGroup();

  // Tool calls that never got a result (the CLI was stopped, or the session is still running).
  for (const it of items) {
    if (it.type !== 'assistant') continue;
    for (const p of it.parts) {
      if (p.type !== 'tool') continue;
      if (p.pending) { p.interrupted = true; p.output = p.output || ''; }
      delete p.pending;
      delete p.rawId;
    }
  }

  let out = items;
  let truncated = omittedItems > 0;
  if (items.length > keep) {
    const removed = items.slice(0, items.length - keep);
    out = items.slice(items.length - keep);
    for (const it of removed) { omittedItems++; if (it.type === 'user' || it.type === 'assistant') omittedMessages++; }
    truncated = true;
  }
  const shownMessages = out.filter((it) => it.type === 'user' || it.type === 'assistant').length;
  const totalMessages = omittedMessages + shownMessages;
  const firstTs = out.length ? out[0].ts : lastTs;
  const endTs = out.length ? Math.max(lastTs, out[out.length - 1].ts || 0) : lastTs;
  if (truncated) {
    const text = omittedMessages
      ? `${plural(omittedMessages, 'mensagem anterior foi omitida', 'mensagens anteriores foram omitidas')} — exibindo ${plural(shownMessages, 'mensagem', 'mensagens')} mais recentes.`
      : `${plural(omittedItems, 'aviso anterior foi omitido', 'avisos anteriores foram omitidos')}.`;
    out.unshift({ type: 'notice', id: uid('h_n_truncated'), level: 'info', text, ts: firstTs, v: 0 });
  }
  out.push({
    type: 'notice', id: uid('h_n_imported'), level: 'info', ts: endTs, v: 0,
    text: `Histórico importado do Claude Code — ${plural(totalMessages, 'mensagem', 'mensagens')}. Novas mensagens continuam esta sessão.`,
  });
  return { items: out, totalMessages, truncated };
}

module.exports = {
  listSessions,
  listAllFiles,
  describeFile,
  loadTranscript,
  // helpers (exported for wiring/tests)
  claudeConfigDir,
  encodeProjectPath,
  isInsideFolder,
  findTranscriptFile,
  liveProcesses,
  projectsDir,
  IN_USE_MS,
};
