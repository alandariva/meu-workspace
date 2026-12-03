'use strict';
// HTTP for the model APIs: JSON GETs and streaming POSTs (Server-Sent Events), with every
// SSE line handed to `onRaw` verbatim — the raw-events drawer shows API traffic the same way it
// shows CLI protocol lines. API keys travel only in headers and never reach onRaw.

const { LineSplitter } = require('../base');

class HttpError extends Error {
  constructor(status, body, url) {
    let detail = body;
    try {
      const j = JSON.parse(body);
      detail = j.error?.message || j.error?.type || j.message || (typeof j.error === 'string' ? j.error : body);
    } catch { /* plain text */ }
    super(`HTTP ${status}${detail ? `: ${String(detail).slice(0, 600)}` : ''}`);
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

const trimSlash = (u) => String(u || '').trim().replace(/\/+$/, '');

async function getJson(url, { headers = {}, signal, timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('tempo esgotado')), timeoutMs);
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, text, url);
    return JSON.parse(text);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new Error(`Falha ao acessar ${url}: ${e.cause?.message || e.message}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * POSTs `body` and calls onData(json) for every SSE `data:` payload ([DONE] ends the stream).
 * onRaw(dir, line) gets the request body ('out') and each received line ('in').
 * `shownBody` (optional) replaces the logged body, e.g. with base64 images elided.
 */
async function postSse(url, { headers = {}, body, shownBody, signal, onRaw, onData }) {
  if (onRaw) onRaw('out', `POST ${url} ${JSON.stringify(shownBody || body)}`);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...headers },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    const err = new Error(`Falha de conexão com ${url}: ${e.cause?.message || e.message}`);
    err.network = true;
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (onRaw) onRaw('err', `HTTP ${res.status} ${text}`);
    throw new HttpError(res.status, text, url);
  }
  const split = new LineSplitter();
  const decoder = new TextDecoder();
  const handle = (line) => {
    if (onRaw) onRaw('in', line);
    if (!line.startsWith('data:')) return false;
    const data = line.slice(5).trim();
    if (data === '[DONE]') return true;
    let json;
    try { json = JSON.parse(data); } catch { return false; }
    onData(json);
    return false;
  };
  // Some servers answer a streaming request with plain JSON (no SSE): pass it through whole.
  const plainJson = /application\/json/i.test(res.headers.get('content-type') || '');
  if (plainJson) {
    const text = await res.text();
    if (onRaw) onRaw('in', text);
    onData(JSON.parse(text), { whole: true });
    return;
  }
  for await (const chunk of res.body) {
    for (const line of split.push(decoder.decode(chunk, { stream: true }))) if (handle(line)) return;
  }
  for (const line of split.flush()) if (handle(line)) return;
}

module.exports = { HttpError, getJson, postSse, trimSlash };
