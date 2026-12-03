'use strict';
// Anthropic Messages API adapter (POST /v1/messages, stream: true).
//
// The conversation is kept in the API's own format (content blocks), so thinking blocks go back
// unchanged with their signatures, as the API requires. Streamed events:
//   message_start → content_block_start/delta/stop (text | thinking | redacted_thinking | tool_use)
//   → message_delta (stop_reason, usage) → message_stop     (+ ping, error)

const fs = require('fs');
const attach = require('../../attachments');
const { postSse, HttpError } = require('./http');
const { baseUrlOf, authHeaders, KINDS } = require('./catalog');

const DEFAULT_MAX_TOKENS = 32000;
const MAX_INLINE_BYTES = 5 * 1024 * 1024;

function createAnthropicAdapter(agent) {
  // Settings the server rejected once are not sent again in this session.
  const off = { thinking: false, effort: false, eager: false };
  let maxTokens = DEFAULT_MAX_TOKENS;
  const customUrl = !!agent.baseUrl && agent.baseUrl.replace(/\/+$/, '') !== KINDS.anthropic.defaultBaseUrl;

  function userMessage(text, files = []) {
    const content = [];
    const shown = [];
    const listed = [];
    for (const f of files) {
      if (attach.INLINE_IMAGE.has(f.mime) && f.size <= MAX_INLINE_BYTES) {
        content.push({ type: 'image', source: { type: 'base64', media_type: f.mime, data: fs.readFileSync(f.path).toString('base64') } });
        shown.push({ type: 'image', source: { type: 'base64', media_type: f.mime, data: `[${f.size} bytes: ${f.name}]` } });
      } else if (f.mime === 'application/pdf' && f.size <= 30 * 1024 * 1024) {
        content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: fs.readFileSync(f.path).toString('base64') } });
        shown.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: `[${f.size} bytes: ${f.name}]` } });
      } else listed.push(f);
    }
    const body = attach.joinText(text, attach.pathsBlock(listed));
    if (body) { content.push({ type: 'text', text: body }); shown.push({ type: 'text', text: body }); }
    return { message: { role: 'user', content }, shown: { role: 'user', content: shown } };
  }

  function toolResultsMessages(results) {
    return [{
      role: 'user',
      content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.output || '(vazio)', ...(r.isError ? { is_error: true } : {}) })),
    }];
  }

  function buildBody({ model, effort, system, messages, tools }) {
    const body = {
      model,
      max_tokens: maxTokens,
      stream: true,
      system: [{ type: 'text', text: system }],
      messages,
      tools: tools.map((t, i) => ({
        name: t.name, description: t.description, input_schema: t.parameters,
        ...(!customUrl && !off.eager ? { eager_input_streaming: true } : {}),
        // cache breakpoint after the (stable) tool list + system prompt
        ...(i === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      })),
      cache_control: { type: 'ephemeral' }, // automatic caching of the conversation so far
    };
    if (!off.thinking) body.thinking = { type: 'adaptive', display: 'summarized' };
    if (!off.effort && effort && effort !== 'default') body.output_config = { effort };
    return body;
  }

  // Elides base64 payloads from the logged request.
  function shownBody(body, shownMessages) {
    return { ...body, messages: shownMessages };
  }

  // A 400 that names a setting this model/proxy does not take: drop it and try again.
  function adapt(err) {
    if (!(err instanceof HttpError) || err.status !== 400) return null;
    const m = err.message;
    if (!off.thinking && /thinking|adaptive|display/i.test(m)) { off.thinking = true; return 'thinking'; }
    if (!off.effort && /effort|output_config/i.test(m)) { off.effort = true; return 'effort'; }
    if (!off.eager && /eager_input_streaming/i.test(m)) { off.eager = true; return 'eager_input_streaming'; }
    if (/cache_control/i.test(m) && !off.cache) { off.cache = true; return 'cache_control'; }
    if (/max_tokens/i.test(m) && maxTokens > 8192) { maxTokens = 8192; return 'max_tokens'; }
    return null;
  }

  async function request({ model, effort, system, messages, shownMessages, tools, signal, onRaw, cb }) {
    let body = buildBody({ model, effort, system, messages, tools });
    if (off.cache) { delete body.cache_control; for (const t of body.tools) delete t.cache_control; }
    const blocks = [];
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    let stopReason = null;
    let stopDetails = null;
    let servedModel = model;
    let streamError = null;
    const onData = (ev) => {
      switch (ev.type) {
        case 'message_start': {
          const u = ev.message?.usage || {};
          usage.input = u.input_tokens || 0;
          usage.cacheRead = u.cache_read_input_tokens || 0;
          usage.cacheWrite = u.cache_creation_input_tokens || 0;
          usage.output = u.output_tokens || 0;
          if (ev.message?.model) servedModel = ev.message.model;
          cb.requestStarted && cb.requestStarted({ ...usage });
          return;
        }
        case 'content_block_start': {
          const b = { ...ev.content_block };
          blocks[ev.index] = b;
          if (b.type === 'text') { b.text = b.text || ''; cb.blockStart('text'); if (b.text) cb.blockDelta(b.text); }
          else if (b.type === 'thinking') { b.thinking = b.thinking || ''; cb.blockStart('thinking'); if (b.thinking) cb.blockDelta(b.thinking); }
          else if (b.type === 'redacted_thinking') { cb.blockStart('thinking', { redacted: true }); }
          else if (b.type === 'tool_use') { b._json = ''; cb.toolStart(b.id, b.name); }
          return;
        }
        case 'content_block_delta': {
          const b = blocks[ev.index];
          const d = ev.delta || {};
          if (!b) return;
          if (d.type === 'text_delta') { b.text += d.text; cb.blockDelta(d.text); }
          else if (d.type === 'thinking_delta') { b.thinking += d.thinking; cb.blockDelta(d.thinking); }
          else if (d.type === 'signature_delta') { b.signature = (b.signature || '') + d.signature; }
          else if (d.type === 'input_json_delta') { b._json += d.partial_json; cb.toolInput(b.id, b._json); }
          return;
        }
        case 'content_block_stop': {
          const b = blocks[ev.index];
          if (!b) return;
          if (b.type === 'tool_use') {
            try { b.input = b._json ? JSON.parse(b._json) : (b.input || {}); } catch (e) { b._invalid = `JSON inválido na entrada da ferramenta: ${e.message}`; b.input = {}; }
          } else cb.blockEnd();
          return;
        }
        case 'message_delta':
          if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
          if (ev.delta?.stop_details) stopDetails = ev.delta.stop_details;
          if (ev.usage) {
            if (ev.usage.output_tokens != null) usage.output = ev.usage.output_tokens;
            if (ev.usage.input_tokens) usage.input = ev.usage.input_tokens;
            if (ev.usage.cache_read_input_tokens) usage.cacheRead = ev.usage.cache_read_input_tokens;
            if (ev.usage.cache_creation_input_tokens) usage.cacheWrite = ev.usage.cache_creation_input_tokens;
          }
          return;
        case 'error':
          streamError = new Error(`${ev.error?.type || 'erro'}: ${ev.error?.message || JSON.stringify(ev)}`);
          return;
        default:
      }
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await postSse(`${baseUrlOf(agent)}/v1/messages`, {
          headers: authHeaders(agent), body, shownBody: shownBody(body, shownMessages || messages), signal, onRaw, onData,
        });
        break;
      } catch (e) {
        const dropped = !blocks.length && attempt < 4 ? adapt(e) : null;
        if (!dropped) throw e;
        cb.notice && cb.notice('warn', `A API recusou "${dropped}" para este modelo; repetindo sem essa opção.`);
        body = buildBody({ model, effort, system, messages, tools });
        if (off.cache) { delete body.cache_control; for (const t of body.tools) delete t.cache_control; }
      }
    }
    if (streamError) throw streamError;
    // Content to keep in the conversation: blocks as the API sent them (no empty text blocks).
    const content = blocks.filter(Boolean)
      .filter((b) => !(b.type === 'text' && !b.text))
      .map((b) => {
        const { _json, _invalid, ...clean } = b;
        return clean;
      });
    const toolCalls = blocks.filter((b) => b && b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input || {}, invalid: b._invalid || null }));
    return {
      message: { role: 'assistant', content },
      toolCalls, usage, stopReason, stopDetails, model: servedModel,
      text: blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join(''),
    };
  }

  /** Text of a stored message, for size estimates. */
  function sizeOf(message) {
    if (typeof message.content === 'string') return message.content.length;
    let n = 0;
    for (const b of message.content || []) {
      if (b.type === 'image' || b.type === 'document') n += 6000; // ~1.5k tokens per image/page, roughly
      else n += JSON.stringify(b.text ?? b.thinking ?? b.input ?? b.content ?? '').length;
    }
    return n;
  }

  return { kind: 'anthropic', userMessage, toolResultsMessages, request, sizeOf, stopReasonIsTools: (r) => r === 'tool_use' };
}

module.exports = { createAnthropicAdapter };
