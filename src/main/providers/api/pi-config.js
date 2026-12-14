'use strict';
// Configuração do processo do pi (pi-host.mjs) para uma sessão de agente de API.
//
// Traduz o agente salvo pelo app (api-agents.js: tipo, URL, chave, modelo, instruções) e a sessão
// (modelo, esforço, modo de permissão, modo de execução de ferramentas, servidores MCP do app) na
// configuração que o hospedeiro monta com o SDK do pi. Puro: não lê nem escreve nada.
//
//   Anthropic ou OpenAI na URL oficial -> o provedor embutido do pi ("anthropic" / "openai"), que
//     já sabe a janela de contexto, o preço e o raciocínio de cada modelo do catálogo;
//   qualquer outra URL (OpenRouter, um proxy, Ollama...) -> um provedor próprio "mw-api" com a API
//     que o tipo indica (anthropic-messages ou openai-completions) e o modelo declarado.
//
// A chave vai pelo canal IPC de inicialização e fica no runtime do pi em memória.

const { KINDS } = require('./catalog');
const { TOOL_NAMES: KB_TOOLS } = require('../../kb/schema');
const { instructions: openUiInstructions } = require('../openui-instructions.json');

const THINKING = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const trimSlash = (s) => String(s || '').trim().replace(/\/+$/, '');

/**
 * The pi thinking level for the session's effort, or undefined when the session did not pick one
 * ('default'). Pi has no "unset" level: whoever hands a level to pi maps undefined to 'off',
 * which sends no reasoning_effort — the endpoint's own default applies, as before the pi migration.
 */
function thinkingFor(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (e === 'none') return 'off';
  return THINKING.has(e) ? e : undefined;
}

/**
 * Which pi provider serves this agent, and how to declare a model the catalog may not know.
 * modelInfo: { contextWindow?, cost? } — what the app knows of the model (cost: USD per
 * million tokens, from catalog.js; unknown = zero for pi, and the app shows the cost as unknown).
 *
 * A manually declared window (modelInfo.contextWindow, from the agent's own field) also goes
 * into `modelOverrides` of the official providers: pi's built-in catalog would otherwise win
 * over the user's value, and the override is the topmost layer pi applies. Auto-detected
 * windows never override the catalog — the catalog's own value is the better source there.
 * modelInfo.maxTokens (the agent's manual output limit) is always the user's word: it is
 * declared and also overrides pi's catalog. pi sends it as each request's max_tokens /
 * max_completion_tokens / max_output_tokens (clamped to the room left in the context window).
 */
function providerFor(agent, modelId, modelInfo = {}) {
  const kind = KINDS[agent.kind] ? agent.kind : 'openai';
  const base = trimSlash(agent.baseUrl);
  const official = !base || base === trimSlash(KINDS[kind].defaultBaseUrl);
  const declared = {
    id: modelId, name: modelId,
    // Reasoning is a model capability, not a session setting: leaving it false makes pi clamp
    // every thinking level to 'off' (no reasoning_effort is ever sent). The session's level
    // decides whether one is sent; a model that cannot reason never gets asked for one.
    reasoning: true,
    // Opting into xhigh/max: without entries here pi treats them as unsupported and silently
    // clamps them to 'high'. Sending what the session picked is the contract — if the endpoint
    // rejects the value, that error surfaces instead of a hidden downgrade.
    thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    input: ['text', 'image'],
    contextWindow: modelInfo.contextWindow || 128000,
    maxTokens: modelInfo.maxTokens || 32000,
    cost: modelInfo.cost || ZERO_COST,
  };
  const manual = {
    ...(modelInfo.manual && modelInfo.contextWindow ? { contextWindow: modelInfo.contextWindow } : {}),
    ...(modelInfo.maxTokens ? { maxTokens: modelInfo.maxTokens } : {}),
  };
  const override = Object.keys(manual).length ? { modelOverrides: { [modelId]: manual } } : {};
  if (official && kind === 'anthropic') {
    return { id: 'anthropic', config: { ...override }, fallbackModel: { ...declared, api: 'anthropic-messages', baseUrl: KINDS.anthropic.defaultBaseUrl } };
  }
  if (official && kind === 'openai') {
    return { id: 'openai', config: { ...override }, fallbackModel: { ...declared, api: 'openai-responses', baseUrl: KINDS.openai.defaultBaseUrl } };
  }
  const api = kind === 'anthropic' ? 'anthropic-messages' : 'openai-completions';
  return {
    id: 'mw-api',
    config: {
      name: agent.name || 'Agente de API',
      baseUrl: base || KINDS[kind].defaultBaseUrl,
      api,
      // Ollama runs without a key; the OpenAI-compatible client still sends one.
      ...(!agent.apiKey ? { apiKey: kind === 'ollama' ? 'ollama' : 'sem-chave' } : {}),
      models: [declared],
    },
    fallbackModel: null,
  };
}

/** Instructions the app adds to pi's own system prompt. */
function appendPrompt(agent, hint) {
  const parts = [
    `# Meu Workspace\nYou are "${agent.name}", an AI coding agent running inside Meu Workspace, a desktop IDE, through the pi harness. The user sees every tool call and its output and may deny a call: if that happens, adjust instead of retrying the same call. Be concise and reply in the language the user writes in (usually Brazilian Portuguese).`,
    openUiInstructions,
  ];
  if (hint) parts.push(`# Delegation\n${hint}`);
  if (agent.systemPrompt && agent.systemPrompt.trim()) parts.push(`# Agent instructions\n${agent.systemPrompt.trim()}`);
  return parts.filter(Boolean).join('\n\n');
}

/** The API session's MCP servers and the app tools that are pre-approved. */
function mcpServers({ uiServer, kbServer, agentsServer, apiWebSearch }) {
  const servers = {};
  const preapproved = [];
  const entry = (spec, timeout, description) => ({
    command: spec.command, args: spec.args || [], env: spec.env || {}, timeout, exposure: 'direct', description,
  });
  if (uiServer) {
    servers.workspace_ui = entry(uiServer, 6 * 3600, 'Ask the user questions in the Meu Workspace interface.');
    preapproved.push('mcp__workspace_ui__ask_user');
  }
  if (kbServer) {
    servers.kb = entry(kbServer, 120, "The user's personal knowledge base (notes).");
    preapproved.push(...KB_TOOLS.map((t) => `mcp__kb__${t}`));
  }
  if (agentsServer) {
    servers.agents = entry(agentsServer, 120, 'Delegate tasks to other agents and get their reports.');
    preapproved.push(...(agentsServer.tools || []).map((t) => `mcp__agents__${t}`));
  }
  if (apiWebSearch) {
    servers.free_search = entry({
      command: 'uvx',
      args: ['free-search-mcp==0.18.2'],
      env: {
        SEARCH_MCP_TOOLS: 'search,fetch',
        SEARCH_MCP_TRANSPORT: 'stdio',
        SEARCH_MCP_PREWARM: 'false',
        SEARCH_MCP_AGENT_BACKEND: 'off',
      },
    }, 120, 'Search the public web and read pages using Free Search MCP.');
  }
  return { servers, preapproved };
}

/** Configuration passed to the host at launch. The credential is sent separately over IPC. */
function buildHostConfig(o) {
  const { agent, meta } = o;
  const provider = providerFor(agent, o.modelId, o.modelInfo || {});
  const { servers, preapproved } = mcpServers(o);
  const config = {
    cwd: meta.cwd,
    agentDir: o.agentDir,
    sessionDir: o.sessionDir,
    legacyConversationFile: o.legacyConversationFile,
    provider: { id: provider.id, config: provider.config },
    fallbackModel: provider.fallbackModel,
    modelId: o.modelId,
    // Always explicit ('off' for 'default'): on resume pi would otherwise fall back to its own
    // default level (medium) instead of the session's, and a model declared without reasoning
    // would clamp every level to off anyway.
    thinkingLevel: thinkingFor(meta.effort) || 'off',
    toolMode: o.toolMode,
    permissionMode: meta.permissionMode || 'ask',
    appendSystemPrompt: appendPrompt(agent, o.agentsServer && o.agentsServer.hint),
    mcpServers: servers,
    preapproved,
    ...(o.mcpStartupWaitMs != null ? { mcpStartupWaitMs: o.mcpStartupWaitMs } : {}),
  };
  const env = {
    MW_PI_CONFIG: JSON.stringify(config),
    // No startup requests to pi.dev (version check, model catalog refresh).
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
  };
  return { config, env };
}

module.exports = { buildHostConfig, providerFor, thinkingFor, appendPrompt, mcpServers };
