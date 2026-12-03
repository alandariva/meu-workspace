'use strict';
// OpenAI Chat Completions adapter (POST {base}/chat/completions, stream: true). Also used for
// Ollama (its OpenAI-compatible /v1 endpoint) and any other compatible server.
//
// Streamed chunks: choices[0].delta.{content, reasoning_content | reasoning, tool_calls[]},
// choices[0].finish_reason, and a last chunk with `usage` (stream_options.include_usage).

const fs = require('fs');
const attach = require('../../attachments');
const { postSse, HttpError } = require('./http');
const { baseUrlOf, authHeaders } = require('./catalog');

const MAX_INLINE_BYTES = 10 * 1024 * 1024;
// OpenAI reasoning models take low/medium/high; the app's higher levels map to high.
const EFFORT = { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };

function createOpenAiAdapter(agent) {
  const off = { effort: false, usage: false, tools: false };
  let seq = 0;

  function userMessage(text, files = []) {
    const parts = [];
    const shown = [];
    const listed = [];
    for (const f of files) {
      if (attach.INLINE_IMAGE.has(f.mime) && f.size <= MAX_INLINE_BYTES) {
        parts.push({ type: 'image_url', image_url: { url: `data:${f.mime};base64,${fs.readFileSync(f.path).toString('base64')}` } });
        shown.push({ type: 'image_url', image_url: { url: `[${f.size} bytes: ${f.name}]` } });
      } else listed.push(f);
    }
    const body = attach.joinText(text, attach.pathsBlock(listed));
    if (!parts.length) return { message: { role: 'user', content: body }, shown: null };
    if (body) { parts.unshift({ type: 'text', text: body }); shown.unshift({ type: 'text', text: body }); }
    return { message: { role: 'user', content: parts }, shown: { role: 'user', content: shown } };
  }

  function toolResultsMessages(results) {
    return results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.output || '(vazio)' }));
  }

  function buildBody({ model, effort, system, messages, tools }) {
    const body = {
      model,
      stream: true,
      messages: [{ role: 'system', content: system }, ...messages],
    };
    if (!off.tools) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    if (!off.usage) body.stream_options = { include_usage: true };
    if (!off.effort && effort && effort !== 'default' && EFFORT[effort]) body.reasoning_effort = EFFORT[effort];
    return body;
  }

  function adapt(err) {
    if (!(err instanceof HttpError) || err.status !== 400) return null;
    const m = err.message;
    if (!off.effort && /reasoning|effort/i.test(m)) { off.effort = true; return 'reasoning_effort'; }
    if (!off.usage && /stream_options|include_usage/i.test(m)) { off.usage = true; return 'stream_options'; }
    if (!off.tools && /does not support tools|tool(s)? (is|are) not supported|tools.*not supported/i.test(m)) { off.tools = true; return 'tools'; }
    return null;
  }

  async function request({ model, effort, system, messages, shownMessages, tools, signal, onRaw, cb }) {
    let body = buildBody({ model, effort, system, messages, tools });
    let text = '';
    let reasoning = '';
    let open = null; // 'text' | 'thinking'
    const calls = []; // by index
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    let gotUsage = false;
    let stopReason = null;
    let servedModel = model;
    let started = false;
    const switchTo = (kind) => {
      if (open === kind) return;
      if (open) cb.blockEnd();
      open = kind;
      if (kind) cb.blockStart(kind);
    };
    const onChunk = (c, opts) => {
      if (c.error) throw new Error(c.error.message || JSON.stringify(c.error));
      if (c.model) servedModel = c.model;
      if (!started) { started = true; cb.requestStarted && cb.requestStarted(null); }
      if (c.usage) {
        gotUsage = true;
        const cached = c.usage.prompt_tokens_details?.cached_tokens || 0;
        usage.input = Math.max(0, (c.usage.prompt_tokens || 0) - cached); // normalized: input excludes cache reads
        usage.cacheRead = cached;
        usage.output = c.usage.completion_tokens || 0;
        usage.reasoning = c.usage.completion_tokens_details?.reasoning_tokens || 0;
      }
      for (const ch of c.choices || []) {
        const d = opts?.whole ? ch.message || {} : ch.delta || {};
        const think = d.reasoning_content ?? d.reasoning ?? null;
        if (typeof think === 'string' && think) { switchTo('thinking'); reasoning += think; cb.blockDelta(think); }
        if (typeof d.content === 'string' && d.content) { switchTo('text'); text += d.content; cb.blockDelta(d.content); }
        for (const tc of d.tool_calls || []) {
          const i = tc.index ?? calls.length;
          let call = calls[i];
          if (!call) {
            switchTo(null);
            call = calls[i] = { id: tc.id || `call_${Date.now().toString(36)}_${++seq}`, name: tc.function?.name || '', args: '' };
            cb.toolStart(call.id, call.name);
          } else if (tc.function?.name && !call.name) call.name = tc.function.name;
          const a = tc.function?.arguments;
          if (a != null) {
            call.args += typeof a === 'string' ? a : JSON.stringify(a);
            cb.toolInput(call.id, call.args);
          }
        }
        if (ch.finish_reason) stopReason = ch.finish_reason;
      }
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await postSse(`${baseUrlOf(agent)}/chat/completions`, {
          headers: authHeaders(agent), body,
          shownBody: shownMessages ? { ...body, messages: [body.messages[0], ...shownMessages] } : body,
          signal, onRaw, onData: onChunk,
        });
        break;
      } catch (e) {
        const dropped = !started && attempt < 4 ? adapt(e) : null;
        if (!dropped) throw e;
        cb.notice && cb.notice('warn', dropped === 'tools'
          ? 'Este modelo não aceita ferramentas: o agente vai só conversar (sem ler/editar arquivos nem rodar comandos).'
          : `A API recusou "${dropped}" para este modelo; repetindo sem essa opção.`);
        body = buildBody({ model, effort, system, messages, tools });
      }
    }
    switchTo(null);
    const toolCalls = calls.filter(Boolean).map((c) => {
      let input = {};
      let invalid = null;
      try { input = c.args.trim() ? JSON.parse(c.args) : {}; } catch (e) { invalid = `JSON inválido na entrada da ferramenta: ${e.message}`; }
      return { id: c.id, name: c.name, input, invalid, args: c.args };
    });
    const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
    if (toolCalls.length) message.tool_calls = toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } }));
    return {
      message, toolCalls, usage: gotUsage ? usage : null, stopReason, model: servedModel, text,
      estimated: { output: Math.ceil((text.length + reasoning.length + toolCalls.reduce((n, c) => n + c.args.length, 0)) / 4) },
    };
  }

  function sizeOf(message) {
    if (typeof message.content === 'string') return message.content.length + JSON.stringify(message.tool_calls || '').length;
    let n = JSON.stringify(message.tool_calls || '').length;
    for (const p of message.content || []) n += p.type === 'image_url' ? 4000 : (p.text || '').length;
    return n;
  }

  return { kind: agent.kind, userMessage, toolResultsMessages, request, sizeOf, stopReasonIsTools: (r) => r === 'tool_calls' || r === 'function_call' };
}

module.exports = { createOpenAiAdapter };
