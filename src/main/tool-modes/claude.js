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
//  - The mode belongs to the session: a Code Mode session resumed without it moves to the
//    ordinary tools for good (system/informational warning; older versions refused to resume),
//    so the app always resumes it with Code Mode on. A direct session resumed with it stays direct.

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
 * calls ({ id, code, startedAt, endedAt, isError, output, durationMs, messageId }), the virtual
 * calls' REPL (`ranBy`) and the order of the model's messages (`msgSeq`).
 *
 * A REPL call answered "(dispatched #N)" ran in the background: its tool_result says nothing
 * about the script, which ends later in a `repl-eval` event (eval="N") delivered by Poll or as
 * a new prompt. Until that event arrives the call stays open (endedAt null).
 * The CLI's own virtual REPL records (`isVirtual`, model <synthetic>, ids `repl-error-*`) repeat
 * a background script's failure for the model; they are not calls and are skipped. (Real REPL
 * calls are in `hostHiddenToolUseIds` too, so that field does not tell them apart.)
 */
function scanTranscript(records, acc = {}) {
  if (acc.replMode === undefined) acc.replMode = null;
  acc.repl ||= new Map();
  acc.ranBy ||= new Map();
  acc.dispatched ||= new Map(); // eval number -> REPL call id waiting for its repl-eval event
  acc.msgSeq ||= [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    if (r.type === 'repl-mode' && typeof r.replMode === 'boolean') { acc.replMode = r.replMode; continue; }
    const raw = r.message?.content;
    const content = Array.isArray(raw) ? raw : null;
    const ts = Date.parse(r.timestamp) || null;
    if (r.type === 'assistant' && content) {
      const id = r.message.id || null;
      if (id && !r.isVirtual && acc.msgSeq[acc.msgSeq.length - 1] !== id) {
        acc.msgSeq.push(id);
        if (acc.msgSeq.length > MSG_SEQ_MAX) acc.msgSeq.splice(0, acc.msgSeq.length - MSG_SEQ_MAX);
      }
      for (const c of content) {
        if (c?.type !== 'tool_use') continue;
        if (c.name === 'REPL' || c.name === 'Eval') {
          if (r.isVirtual || String(c.id).startsWith('repl-error-')) continue;
          acc.repl.set(c.id, { id: c.id, code: typeof c.input?.code === 'string' ? c.input.code : JSON.stringify(c.input ?? ''), startedAt: ts, endedAt: null, messageId: id });
        } else if (isVirtualToolId(c.id) && typeof r.ranByToolUseId === 'string') {
          acc.ranBy.set(c.id, r.ranByToolUseId);
        }
      }
    } else if (r.type === 'attachment' && r.attachment && typeof r.attachment === 'object') {
      // Events delivered mid-turn (e.g. poll_events.envelopes) may only be recorded here.
      for (const text of deepStrings(r.attachment)) {
        for (const e of replEvents(text)) settle(acc, e);
      }
    } else if (r.type === 'user') {
      for (const text of userTexts(raw)) {
        for (const e of replEvents(text)) settle(acc, e);
      }
      if (!content) continue;
      for (const c of content) {
        if (c?.type !== 'tool_result') continue;
        const call = acc.repl.get(c.tool_use_id);
        if (!call) continue;
        const output = typeof c.content === 'string' ? c.content : JSON.stringify(c.content ?? '');
        const m = !c.is_error && /^\(dispatched #(\d+)\)$/.exec(output.trim());
        if (m) { call.dispatched = Number(m[1]); acc.dispatched.set(call.dispatched, call.id); continue; }
        call.endedAt = ts; call.isError = !!c.is_error; call.output = output;
      }
    }
  }
  return acc;
}

const MSG_SEQ_MAX = 1000;

/** Every text a user record carries: prompt text, text blocks and tool_result contents. */
function userTexts(raw) {
  if (typeof raw === 'string') return [raw];
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const c of raw) {
    if (c?.type === 'text' && typeof c.text === 'string') out.push(c.text);
    else if (c?.type === 'tool_result') {
      if (typeof c.content === 'string') out.push(c.content);
      else if (Array.isArray(c.content)) for (const x of c.content) if (x?.type === 'text' && typeof x.text === 'string') out.push(x.text);
    }
  }
  return out;
}

/** The strings of an attachment record (bounded walk). */
function deepStrings(v, out = [], depth = 0) {
  if (typeof v === 'string') { if (v.includes('repl-eval')) out.push(v); }
  else if (v && typeof v === 'object' && depth < 4) for (const x of Object.values(v)) deepStrings(x, out, depth + 1);
  return out;
}

const unescapeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/**
 * The `repl-eval` events in a delivery from the CLI. Event bodies are XML-escaped, so a real
 * </event> only closes a real event; when the delivery names its nonces, an event without one
 * of them is text quoted by a script, not an event.
 */
function replEvents(text) {
  if (typeof text !== 'string' || !text.includes('repl-eval')) return [];
  // "authentic event nonces for this delivery: A1b-_, C2d — …" (nonces may hold - and _)
  const nm = /authentic event nonces for this delivery:([^\n]*?)(?:\s—|<|\n|$)/.exec(text);
  const nonces = nm ? new Set(nm[1].match(/[\w-]+/g) || []) : null;
  const out = [];
  for (const m of text.matchAll(/<event\b([^>]*)>([\s\S]*?)<\/event>/g)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    if (attrs.kind !== 'repl-eval' || !/^\d+$/.test(attrs.eval || '')) continue;
    if (nonces && !nonces.has(attrs.nonce)) continue;
    const body = m[2];
    if (!body.trim()) continue; // a notice of the event (queue records); the full delivery follows
    const isError = (attrs.status && attrs.status !== 'settled') || /<error>/.test(body);
    out.push({
      eval: Number(attrs.eval), at: Date.parse(attrs.at) || null,
      ms: /^\d+$/.test(attrs.ms || '') ? Number(attrs.ms) : null, status: attrs.status || null, isError,
      output: unescapeXml(body.replace(/<\/?(?:result|error|log)>/g, '')).trim(),
    });
  }
  return out;
}

/** A background script's outcome: the REPL call that dispatched it is closed with it. */
function settle(acc, e) {
  const id = acc.dispatched.get(e.eval);
  const call = id && acc.repl.get(id);
  if (!call || call.endedAt != null) return; // late output of a script already settled
  acc.dispatched.delete(e.eval);
  call.isError = e.isError;
  call.output = e.output;
  call.durationMs = e.ms;
  call.endedAt = e.at || (call.startedAt != null && e.ms != null ? call.startedAt + e.ms : Date.now());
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

module.exports = { MECHANISM, ENV, acceptedModel, capabilities, settingsFor, isVirtualToolId, JsonlTail, scanTranscript, replEvents, initialScan, normalizeTurnUsage };
