'use strict';
// Codex adapter for the Tool Execution Modes. Validated version: src/main/validated-versions.js.
//
// Native mechanisms:
//  - Each model in the catalog (<CODEX_HOME>/models_cache.json) declares `tool_mode`:
//    "code_mode_only" | "code_mode" | "direct" | null. It is the model's default.
//  - Feature flags `features.code_mode` and `features.code_mode_only` (passed to the
//    app-server as `-c` overrides) turn the JavaScript runtime on. The binary warns when they
//    are on for a model that "does not advertise Code Mode support".
//  - Code Mode exposes the custom tool `exec` (JavaScript in a V8 isolate that calls the other
//    tools as `await tools.exec_command(...)`) plus `wait`; direct mode exposes the tools
//    themselves (exec_command, apply_patch, MCP tools...).
//
// What was observed on this machine (validated version; every catalog model is code_mode_only):
//  - with no flags, `code_mode=false`, `code_mode=true` and `code_mode_only=true` the thread
//    exposed the same tools: exec, wait and interaction tools only → the model's
//    `code_mode_only` wins over the flags. Direct and hybrid are therefore not offered for
//    those models. For catalog values never seen here ("code_mode", "direct", null) the flags
//    are applied as documented by the binary, and the effective mode is still OBSERVED.
//  - `thread/start` accepts `experimentalRawEvents`: the server then sends
//    `rawResponseItem/completed` with the exposed tools (`additional_tools`), every `exec`
//    cell (`custom_tool_call` name "exec", with its JavaScript) and its output; the tool items
//    the cell runs arrive between the two. `thread/resume` does not accept it: resumed threads
//    get their exposed tools from the rollout file and cannot group calls by cell.
//  - `account/usage/read` with a threadId returned threadUsage: null for a ChatGPT Plus login.

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { label } = require('./modes');
const { JsonlTail } = require('./jsonl-tail');

const MECHANISM = 'tool_mode do catálogo do modelo (models_cache.json) + features.code_mode / features.code_mode_only (-c no app-server)';

// Tools that stay direct even in "code mode only" (interaction / coordination): they do not
// make a session hybrid.
const INTERACTION = new Set([
  'exec', 'wait', 'request_user_input', 'request_user_input_async', 'send_message_to_user_async',
  'send_user_message_async', 'sleep', 'followup_task', 'interrupt_agent', 'list_agents', 'send_message',
  'spawn_agent', 'wait_agent', 'list_agent_models',
]);

function codexHome() {
  const env = process.env.CODEX_HOME;
  return env && env.trim() ? path.resolve(env.trim()) : path.join(os.homedir(), '.codex');
}

let catalogCache = { mtime: -1, file: null, models: new Map(), clientVersion: null };
/** slug -> { toolMode, displayName } from the CLI's own model catalog cache. */
function catalog() {
  const file = path.join(codexHome(), 'models_cache.json');
  let st;
  try { st = fs.statSync(file); } catch { return { models: new Map(), clientVersion: null, file, missing: true }; }
  if (catalogCache.file === file && catalogCache.mtime === st.mtimeMs) return catalogCache;
  const models = new Map();
  let clientVersion = null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    clientVersion = data.client_version || null;
    for (const m of data.models || []) {
      if (m && typeof m.slug === 'string') models.set(m.slug, { toolMode: m.tool_mode ?? null, displayName: m.display_name || m.slug });
    }
  } catch { /* unreadable: treated as unknown */ }
  catalogCache = { mtime: st.mtimeMs, file, models, clientVersion };
  return catalogCache;
}

/** Modes offered for a model, the prediction for the requested one and why. */
function capabilities(model, requested) {
  const cat = catalog();
  const entry = model ? cat.models.get(model) : null;
  const modelLabel = entry ? entry.displayName : model || 'o modelo padrão';
  if (!model) {
    return { modelLabel, supported: [{ id: 'auto' }], predicted: null, predictedReason: 'O modelo da sessão ainda não é conhecido (ele é resolvido quando o app-server inicia a thread).', notes: [] };
  }
  if (!entry) {
    return {
      modelLabel, supported: [{ id: 'auto' }], predicted: null,
      predictedReason: cat.missing ? 'Catálogo de modelos do Codex não encontrado.' : `"${model}" não está no catálogo local do Codex: não há como saber quais modos ele suporta.`,
      notes: [],
    };
  }
  const tm = entry.toolMode;
  if (tm === 'code_mode_only') {
    return {
      modelLabel,
      supported: [{ id: 'auto', note: 'o modelo usa Somente Code Mode' }, { id: 'code_only' }],
      predicted: 'code_only',
      predictedReason: `O catálogo do Codex declara tool_mode = code_mode_only para ${modelLabel}. Neste Codex as flags não desligam isso (verificado), então Direto e Híbrido não estão disponíveis.`,
      notes: requested === 'direct' || requested === 'hybrid' ? [`${label(requested)} foi sobrescrito pelo modelo (tool_mode = code_mode_only).`] : [],
      overriddenBy: requested === 'direct' || requested === 'hybrid' ? 'model' : null,
    };
  }
  if (tm === 'code_mode') {
    const pred = requested === 'code_only' ? 'code_only' : 'hybrid';
    return {
      modelLabel,
      supported: [{ id: 'auto', note: 'o modelo usa Code Mode (híbrido)' }, { id: 'hybrid' }, { id: 'code_only', note: 'via features.code_mode_only; não verificado nesta máquina' }],
      predicted: pred,
      predictedReason: `O catálogo do Codex declara tool_mode = code_mode para ${modelLabel}. Esta combinação não pôde ser testada aqui; o modo efetivo é o observado.`,
      notes: [],
    };
  }
  // "direct" or not declared: the model's default is direct; the flags turn the runtime on.
  const pred = requested === 'hybrid' ? 'hybrid' : requested === 'code_only' ? 'code_only' : 'direct';
  return {
    modelLabel,
    supported: [
      { id: 'auto', note: 'o modelo usa chamadas diretas' }, { id: 'direct' },
      { id: 'hybrid', note: 'o modelo não anuncia suporte a Code Mode (o Codex avisa que pode piorar o desempenho)' },
      { id: 'code_only', note: 'o modelo não anuncia suporte a Code Mode (o Codex avisa que pode piorar o desempenho)' },
    ],
    predicted: pred,
    predictedReason: `O catálogo do Codex declara tool_mode = ${tm ?? 'nulo'} para ${modelLabel}; as flags são aplicadas e o modo efetivo é o observado (combinação não testada nesta máquina).`,
    notes: [],
  };
}

/** `-c` overrides for the app-server process. 'auto' (or an unsupported mode) passes none. */
function launchArgs(requested, model) {
  const caps = capabilities(model, requested);
  if (requested === 'auto' || !caps.supported.some((s) => s.id === requested)) return [];
  // Verified: a code_mode_only model ignores the flags; passing them would only add Codex's
  // "under-development features enabled" warning.
  if (caps.predicted === 'code_only' && catalog().models.get(model)?.toolMode === 'code_mode_only') return [];
  const flags = {
    direct: { code_mode: false, code_mode_only: false },
    hybrid: { code_mode: true, code_mode_only: false },
    code_only: { code_mode: true, code_mode_only: true },
  }[requested];
  if (!flags) return [];
  return Object.entries(flags).flatMap(([k, v]) => ['-c', `features.${k}=${v}`]);
}

/** Tool names (namespace.name) from an `additional_tools` item. */
function flattenTools(tools, prefix = '') {
  const out = [];
  for (const t of tools || []) {
    if (!t || typeof t !== 'object') continue;
    if (Array.isArray(t.tools)) out.push(...flattenTools(t.tools, `${prefix}${t.name || ''}.`));
    else out.push(`${prefix}${t.name || t.type || '?'}`);
  }
  return out;
}

/** Effective mode from the tools the model was given. */
function classifyExposure(names) {
  const base = (n) => String(n).split('.').pop();
  const hasExec = names.some((n) => base(n) === 'exec');
  const work = names.filter((n) => !INTERACTION.has(base(n)));
  if (!hasExec) return { mode: 'direct', work };
  return { mode: work.length ? 'hybrid' : 'code_only', work };
}

/** The last `additional_tools` item of a rollout file (threads resumed without raw events). */
async function readRolloutExposure(file) {
  if (!file) return null;
  try { await fs.promises.access(file); } catch { return null; }
  let last = null;
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"additional_tools"')) continue;
    try {
      const o = JSON.parse(line);
      if (o?.payload?.type === 'additional_tools') last = flattenTools(o.payload.tools);
    } catch { /* partial line */ }
  }
  return last;
}

/** Text of a custom_tool_call_output (string or content items). */
function outputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return output.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n');
  if (output && typeof output === 'object' && typeof output.content === 'string') return output.content;
  return '';
}

/** "Script completed\nWall time 1.3 seconds\n..." -> { status, wallMs }. */
function parseExecOutput(output) {
  const text = outputText(output);
  const first = text.split('\n', 1)[0].trim();
  const m = /Wall time\s+([\d.]+)\s*seconds?/i.exec(text);
  let status = null;
  if (/^Script completed/i.test(first)) status = 'completed';
  else if (/^Script (failed|error|terminated|aborted|exited)/i.test(first)) status = 'failed';
  else if (/^Script (running|yielded|still running)/i.test(first)) status = 'running';
  return { status, first, wallMs: m ? Math.round(parseFloat(m[1]) * 1000) : null, text };
}

/** Codex request usage -> common vocabulary (Codex's input already includes the cached part). */
function normalizeRequestUsage(u) {
  const cacheRead = u.cacheRead || 0;
  return { inputNew: Math.max(0, (u.input || 0) - cacheRead), cacheRead, cacheWrite: u.cacheWrite || 0, output: u.output || 0, reasoning: u.reasoning || 0 };
}

module.exports = {
  MECHANISM, JsonlTail, capabilities, launchArgs, flattenTools, classifyExposure, readRolloutExposure,
  parseExecOutput, outputText, normalizeRequestUsage, catalog, codexHome,
};
