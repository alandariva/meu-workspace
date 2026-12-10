'use strict';
// What the app knows about each kind of API connection: default URLs, how to list models,
// context windows and per-token prices (for the "custo equivalente" estimate).
//
//   openai     OpenAI Chat Completions (also any OpenAI-compatible server: OpenRouter, LM Studio…)
//   anthropic  Anthropic Messages API
//   ollama     local Ollama, through its OpenAI-compatible endpoint (/v1)

const { getJson, trimSlash } = require('./http');

const KINDS = {
  openai: { label: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', needsKey: true },
  anthropic: { label: 'Anthropic (Claude)', defaultBaseUrl: 'https://api.anthropic.com', needsKey: true },
  ollama: { label: 'Ollama', defaultBaseUrl: 'http://localhost:11434/v1', needsKey: false },
};

const ANTHROPIC_VERSION = '2023-06-01';

const baseUrlOf = (agent) => trimSlash(agent.baseUrl) || KINDS[agent.kind]?.defaultBaseUrl || '';
/** Ollama's native API lives at the server root, the OpenAI-compatible one under /v1. */
const ollamaRoot = (agent) => baseUrlOf(agent).replace(/\/v1$/, '');

function authHeaders(agent) {
  if (agent.kind === 'anthropic') {
    return { 'x-api-key': agent.apiKey || '', 'anthropic-version': ANTHROPIC_VERSION };
  }
  return agent.apiKey ? { authorization: `Bearer ${agent.apiKey}` } : {};
}

// Model ids on api.openai.com that are not chat models.
const OPENAI_NON_CHAT = /embedding|whisper|tts|dall-e|davinci|babbage|moderation|^gpt-image|transcribe|audio|realtime|^sora|computer-use|search-api/i;

/** [{ id, label, contextWindow?, maxOutput? }] available to this connection. */
async function listModels(agent, { signal } = {}) {
  const base = baseUrlOf(agent);
  if (!base) throw new Error('URL da API não definida.');
  if (agent.kind === 'anthropic') {
    const out = [];
    let after = null;
    for (let page = 0; page < 10; page++) {
      const j = await getJson(`${base}/v1/models?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, { headers: authHeaders(agent), signal });
      for (const m of j.data || []) out.push({ id: m.id, label: m.display_name || m.id, contextWindow: m.max_input_tokens || null, maxOutput: m.max_tokens || null });
      if (!j.has_more || !j.last_id) break;
      after = j.last_id;
    }
    return out;
  }
  if (agent.kind === 'ollama') {
    try {
      const j = await getJson(`${ollamaRoot(agent)}/api/tags`, { headers: authHeaders(agent), signal });
      return (j.models || []).map((m) => ({
        id: m.name || m.model, label: m.name || m.model,
        description: [m.details?.parameter_size, m.details?.quantization_level].filter(Boolean).join(' · ') || undefined,
      }));
    } catch { /* not a native Ollama endpoint: try the OpenAI-compatible list */ }
  }
  const j = await getJson(`${base}/models`, { headers: authHeaders(agent), signal });
  const official = /api\.openai\.com/.test(base);
  return (j.data || [])
    .filter((m) => m && m.id && !(official && OPENAI_NON_CHAT.test(m.id)))
    .map((m) => ({ id: m.id, label: m.id, contextWindow: m.context_length || m.max_context_length || knownWindow(m.id) || null }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Ollama: the model's own context length, from /api/show (null when unknown). */
async function ollamaContext(agent, model, { signal } = {}) {
  try {
    const res = await fetch(`${ollamaRoot(agent)}/api/show`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(agent) },
      body: JSON.stringify({ model }), signal,
    });
    if (!res.ok) return null;
    const j = await res.json();
    const info = j.model_info || {};
    const key = Object.keys(info).find((k) => k.endsWith('.context_length'));
    const fromParams = /num_ctx\s+(\d+)/.exec(j.parameters || '');
    return { max: key ? Number(info[key]) : null, numCtx: fromParams ? Number(fromParams[1]) : null };
  } catch { return null; }
}

// Context windows for model families whose API does not report one (longest prefix wins).
// OpenRouter/Meta ids carry a vendor prefix ("meta/muse-ember-1.1:free"): knownWindow strips it,
// like priceFor, so the prefix table matches the bare family name.
const KNOWN_WINDOWS = [
  ['gpt-5', 400000], ['gpt-4.1', 1047576], ['gpt-4o', 128000], ['gpt-4-turbo', 128000], ['gpt-4', 8192],
  ['gpt-3.5', 16385], ['o1', 200000], ['o3', 200000], ['o4', 200000], ['chatgpt-4o', 128000],
  ['claude-haiku-4-5', 200000], ['claude-3', 200000], ['claude-', 1000000],
  ['muse-ember', 1048576], ['muse-spark', 1048576], ['muse-wonder', 1048576], ['muse-glimmer', 131072],
];

function knownWindow(model) {
  const m = String(model || '').toLowerCase().replace(/^.*\//, ''); // "meta/muse-ember-1.1:free" → "muse-ember-1.1:free"
  let best = null;
  for (const [prefix, n] of KNOWN_WINDOWS) if (m.startsWith(prefix) && (!best || prefix.length > best[0].length)) best = [prefix, n];
  return best ? best[1] : null;
}

// USD per million tokens: [input, output, cacheRead, cacheWrite]. An estimate: check the
// provider's price page for the real values. Local models (Ollama) cost nothing.
const PRICES = [
  ['claude-fable-5-2', 8, 40, 0.2, 10], ['claude-mythos-5-2', 8, 40, 0.2, 10],
  ['claude-fable-5', 10, 50, 1, 12.5], ['claude-mythos-5', 10, 50, 1, 12.5],
  ['claude-opus-5-5', 4, 20, 0.2, 5], ['claude-opus-5', 5, 25, 0.5, 6.25], ['claude-opus-4-8', 5, 25, 0.5, 6.25],
  ['claude-opus-4-7', 5, 25, 0.5, 6.25], ['claude-opus-4-6', 5, 25, 0.5, 6.25], ['claude-opus-4', 15, 75, 1.5, 18.75],
  ['claude-sonnet-5-5', 2, 10, 0.1, 2.5], ['claude-sonnet-5', 2, 10, 0.2, 2.5], ['claude-sonnet-4', 3, 15, 0.3, 3.75],
  ['claude-haiku-5-5', 0.1, 0.5, 0.01, 0.125], ['claude-haiku-4-5', 1, 5, 0.1, 1.25], ['claude-3-5-haiku', 0.8, 4, 0.08, 1],
  ['gpt-5-nano', 0.05, 0.4, 0.005, 0], ['gpt-5-mini', 0.25, 2, 0.025, 0], ['gpt-5', 1.25, 10, 0.125, 0],
  ['gpt-4.1-nano', 0.1, 0.4, 0.025, 0], ['gpt-4.1-mini', 0.4, 1.6, 0.1, 0], ['gpt-4.1', 2, 8, 0.5, 0],
  ['gpt-4o-mini', 0.15, 0.6, 0.075, 0], ['gpt-4o', 2.5, 10, 1.25, 0],
  ['o4-mini', 1.1, 4.4, 0.275, 0], ['o3-mini', 1.1, 4.4, 0.55, 0], ['o3', 2, 8, 0.5, 0], ['o1', 15, 60, 7.5, 0],
];

/**
 * USD per million tokens { input, output, cacheRead, cacheWrite } of a model (the shape of pi's
 * model cost), or null when the price is unknown. Local models (Ollama) cost nothing.
 */
function priceFor(kind, model) {
  if (kind === 'ollama') return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const m = String(model || '').toLowerCase().replace(/^.*\//, ''); // "openai/gpt-4o" (OpenRouter) → "gpt-4o"
  let best = null;
  for (const row of PRICES) if (m.startsWith(row[0]) && (!best || row[0].length > best[0].length)) best = row;
  if (!best) return null;
  const [, input, output, cacheRead, cacheWrite] = best;
  return { input, output, cacheRead, cacheWrite };
}

/** Estimated USD for one usage record, or null when the model's price is unknown. */
function costFor(kind, model, u) {
  const p = priceFor(kind, model);
  if (!p) return null;
  return ((u.input || 0) * p.input + (u.output || 0) * p.output + (u.cacheRead || 0) * p.cacheRead + (u.cacheWrite || 0) * p.cacheWrite) / 1e6;
}

module.exports = { KINDS, ANTHROPIC_VERSION, baseUrlOf, ollamaRoot, authHeaders, listModels, ollamaContext, knownWindow, priceFor, costFor };
