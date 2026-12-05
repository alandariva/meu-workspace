'use strict';
// Claude Code adapter for the Tool Execution Modes. Validated version: src/main/validated-versions.js.
//
// Native mechanism: "Code Mode (experimental)". With it on, the model gets the `REPL` tool
// (JavaScript with programmatic access to the other tools) and the non-MCP tools leave the top
// level (MCP tools become callable inside the REPL). There is no hybrid mode: the CLI's
// "code mode only tools" switch follows Code Mode itself.
//
// What was verified on this machine:
//  - In print mode (-p, how the app drives the CLI) Code Mode is asked for through the settings
//    passed with --settings: {"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"}}. "0" turns it
//    off. Asked any other way, print mode refuses it ("not_passed").
//  - The CLI accepts it only for some models: Fable/Mythos 5.2 or later, other families 5.5 or
//    later (isAcceptedModel in the binary). It can also refuse it for other reasons (provider,
//    credentials, telemetry, Remote Control, a remote gate...). A refusal arrives as
//    system/notification, key "code-mode-opt-in" (code_mode_refusal seen: "model"); the app
//    shows its text in the conversation.
//  - The stream never shows the REPL call itself: each tool it runs arrives as a synthetic
//    tool_use with an id `toolu_cc_*`, inside the assistant message of the request that made the
//    REPL call. The CLI's transcript (<config>/projects/<cwd>/<id>.jsonl) has the real REPL call
//    (its JavaScript), each virtual call's `ranByToolUseId`, and a `repl-mode` record.
//  - The mode belongs to the session: resuming a Code Mode session without it fails ("This
//    session was started in Code Mode (experimental), which is off in this run, so it can't be
//    resumed"), and resuming a direct session with it keeps it direct.

const fs = require('fs');
const readline = require('readline');
const { label } = require('./modes');
const { JsonlTail } = require('./jsonl-tail');

const MECHANISM = 'Code Mode (experimental) do Claude Code: env CLAUDE_CODE_EXPERIMENTAL_CODE_MODE passada por --settings (ferramenta REPL)';
const ENV = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE';
const VIRTUAL_PREFIX = 'toolu_cc_';

/**
 * Whether the CLI accepts Code Mode for a model id (mirror of the rule in the validated version): true / false,
 * or null when the id does not say (an alias or "default", resolved by the CLI at start).
 */
function acceptedModel(model) {
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?![\d])/i.exec(String(model || ''));
  if (!m) return null;
  const family = m[1].toLowerCase();
  const major = Number(m[2]);
  const minor = m[3] === undefined ? 0 : Number(m[3]);
  const min = family === 'fable' || family === 'mythos' ? 2 : 5;
  return major > 5 || (major === 5 && minor >= min);
}

function capabilities(model, requested) {
  const ok = acceptedModel(model);
  const modelLabel = model || 'o modelo padrão';
  const notes = [];
  if (ok === false) {
    if (requested === 'code_only' || requested === 'hybrid') notes.push(`${label(requested)} não está disponível com ${modelLabel}: o Claude Code só aceita Code Mode a partir do Claude 5.5 (Fable/Mythos 5.2).`);
    return {
      modelLabel, supported: [{ id: 'auto' }, { id: 'direct' }],
      predicted: 'direct', predictedReason: `${modelLabel} não é aceito pelo Code Mode do Claude Code (exige 5.5+, ou Fable/Mythos 5.2+).`,
      notes, overriddenBy: requested === 'code_only' || requested === 'hybrid' ? 'model' : null,
    };
  }
  if (requested === 'hybrid') notes.push('O Claude Code não tem modo híbrido: com Code Mode ligado, as ferramentas não-MCP saem do nível superior.');
  return {
    modelLabel,
    supported: [
      { id: 'auto', note: 'sem --settings: em modo -p o Claude Code fica com chamadas diretas' },
      { id: 'direct' },
      { id: 'code_only', note: ok === null ? 'o CLI confere o modelo ao iniciar' : 'Code Mode (experimental) do Claude Code' },
    ],
    predicted: requested === 'code_only' ? 'code_only' : 'direct',
    predictedReason: requested === 'code_only'
      ? 'Pedido por --settings. O CLI ainda pode recusar (provedor, credenciais, telemetria, Remote Control, gate remoto); o modo efetivo é o observado.'
      : 'Em modo -p o Code Mode só liga quando pedido por --settings.',
    notes, overriddenBy: requested === 'hybrid' ? 'cli' : null,
  };
}

/** --settings JSON for the requested mode (null: pass nothing, the CLI decides). */
function settingsFor(mode) {
  if (mode === 'code_only') return { env: { [ENV]: '1' } };
  if (mode === 'direct') return { env: { [ENV]: '0' } };
  return null;
}

const isVirtualToolId = (id) => typeof id === 'string' && id.startsWith(VIRTUAL_PREFIX);

/**
 * From transcript records: the session's Code Mode state (last `repl-mode` record), the REPL
 * calls ({ id, code, startedAt, endedAt, isError }) and the virtual calls' REPL (`ranBy`).
 */
function scanTranscript(records, acc = { replMode: null, repl: new Map(), ranBy: new Map() }) {
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    if (r.type === 'repl-mode' && typeof r.replMode === 'boolean') { acc.replMode = r.replMode; continue; }
    const content = Array.isArray(r.message?.content) ? r.message.content : null;
    if (!content) continue;
    const ts = Date.parse(r.timestamp) || null;
    if (r.type === 'assistant') {
      for (const c of content) {
        if (c?.type !== 'tool_use') continue;
        if (c.name === 'REPL' || c.name === 'Eval') {
          acc.repl.set(c.id, { id: c.id, code: typeof c.input?.code === 'string' ? c.input.code : JSON.stringify(c.input ?? ''), startedAt: ts, endedAt: null, messageId: r.message.id || null });
        } else if (isVirtualToolId(c.id) && typeof r.ranByToolUseId === 'string') {
          acc.ranBy.set(c.id, r.ranByToolUseId);
        }
      }
    } else if (r.type === 'user') {
      for (const c of content) {
        if (c?.type !== 'tool_result') continue;
        const call = acc.repl.get(c.tool_use_id);
        if (call) { call.endedAt = ts; call.isError = !!c.is_error; call.output = typeof c.content === 'string' ? c.content : JSON.stringify(c.content ?? ''); }
      }
    }
  }
  return acc;
}

/**
 * First look at an existing transcript (a resumed session): only the `repl-mode` lines are
 * parsed. Returns the last state (null: no record, i.e. a session without Code Mode) and the
 * size read, so later reads continue from there.
 */
async function initialScan(file) {
  const { size } = await fs.promises.stat(file);
  let replMode = null;
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8', end: Math.max(0, size - 1) }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"repl-mode"')) continue;
    try { const r = JSON.parse(line); if (r.type === 'repl-mode' && typeof r.replMode === 'boolean') replMode = r.replMode; } catch { /* partial */ }
  }
  return { replMode, size };
}

/** Turn-level usage (result.usage) -> common vocabulary (Claude's input excludes the cache). */
function normalizeTurnUsage(u) {
  return { inputNew: u.input || 0, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0, output: u.output || 0, reasoning: u.reasoning || 0 };
}

module.exports = { MECHANISM, ENV, acceptedModel, capabilities, settingsFor, isVirtualToolId, JsonlTail, scanTranscript, initialScan, normalizeTurnUsage };
