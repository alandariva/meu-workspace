// Processo hospedeiro das sessões de agente de API, sobre o pi (@earendil-works/pi-coding-agent).
//
// O app (src/main/providers/api/index.js) inicia este script como processo filho — o próprio
// executável do Electron com ELECTRON_RUN_AS_NODE=1, ou o node nos testes — e conversa com ele
// pelo protocolo RPC oficial do pi (JSONL em stdin/stdout, docs/rpc.md). O processo isola o loop
// do agente do processo principal: ferramentas, MCP e o sandbox do codemode rodam aqui.
//
// A sessão é montada com o SDK em vez da CLI `pi` para que o app controle tudo por processo, sem
// tocar em ~/.pi do usuário:
//   - modelos em models.json por sessão e chave em memória, recebida pelo canal IPC;
//   - configurações em memória (SettingsManager.inMemory): ferramentas, codemode, sem telemetria;
//   - extensões embutidas criadas aqui: codemode (@earendil-works/pi-codemode) e MCP
//     (@earendil-works/pi-mcp), mais a extensão do app (permissões, modo plano, servidores MCP do
//     app e um canal de metadados para o app);
//   - a conversa persiste em JSONL na pasta da sessão no userData do app (retomada após reiniciar).
//
// Entrada: MW_PI_CONFIG (JSON, ver buildHostConfig em pi-config.js) e uma mensagem IPC com a chave.
// stdout é exclusivo do protocolo RPC; diagnósticos vão para stderr.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  createMcpExtension,
  ModelRuntime,
  runRpcMode,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { importLegacyConversation } from './pi-legacy.mjs';
import { checkCommand } from './delete-guard.mjs';

const fail = (msg) => { process.stderr.write(`mw-pi-host: ${msg}\n`); process.exit(2); };

let cfg;
try { cfg = JSON.parse(process.env.MW_PI_CONFIG || ''); } catch { fail('MW_PI_CONFIG ausente ou inválido'); }
for (const k of ['cwd', 'agentDir', 'sessionDir', 'provider', 'modelId']) if (!cfg[k]) fail(`MW_PI_CONFIG sem ${k}`);
// The values here are the process's own copies: nothing else in the app reads them.
delete process.env.MW_PI_CONFIG;
if (!process.connected) fail('canal IPC de inicialização ausente');
const [{ apiKey }] = await once(process, 'message');
process.disconnect();

const connectTimeout = 20_000;
setGlobalDispatcher(new EnvHttpProxyAgent({
  connectTimeout,
  proxyTls: { timeout: connectTimeout },
  requestTls: { timeout: connectTimeout },
}));

const piEntry = import.meta.resolve('@earendil-works/pi-coding-agent');
// The SDK does not export this resolver. Use the same implementation as its write and edit tools.
const { resolveToCwd } = await import(new URL('./core/tools/path-utils.js', piEntry));

// The pi version this process runs, for the app's inspector.
const PI_VERSION = (() => {
  try {
    const entry = fileURLToPath(piEntry);
    return JSON.parse(fs.readFileSync(path.join(path.dirname(entry), '..', 'package.json'), 'utf8')).version;
  } catch { return undefined; }
})();

const CONTROL_PREFIX = 'mw:';
const PERMISSION_TITLE = `${CONTROL_PREFIX}permission `;
// Tools that only read, or only orchestrate other calls that are gated one by one (codemode,
// tool_search): never asked. Everything else follows the session's permission mode.
const READ_ONLY = new Set(['read', 'grep', 'find', 'ls', 'codemode', 'tool_search', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']);
const EDITS = new Set(['edit', 'write']);
const COMMANDS = new Set(['bash', 'powershell']);
const MODES = new Set(['ask', 'acceptEdits', 'auto', 'bypass', 'plan']);

const state = {
  permissionMode: MODES.has(cfg.permissionMode) ? cfg.permissionMode : 'ask',
  allowed: new Set(),                       // "always allow" answers, for this process
  preapproved: new Set(cfg.preapproved || []), // the app's own MCP tools (ask_user, kb, agents)
};

const PLAN_TEXT = [
  'Plan mode is on: only read-only tools are allowed.',
  'Investigate, then present a step-by-step plan for the user to approve; do not modify files or run commands.',
].join(' ');

const TEMPS = [...new Set([os.tmpdir(), (() => { try { return fs.realpathSync.native(os.tmpdir()); } catch { return os.tmpdir(); } })()])];
const realRoots = (cwd) => { try { return [fs.realpathSync.native(cwd)]; } catch { return []; } };

function inside(dir, file) {
  const relative = path.relative(dir, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Writes can create nested directories. Check the nearest existing ancestor, following links.
function editWithinWorkspace(cwd, inputPath) {
  if (typeof inputPath !== 'string' || !inputPath) return false;
  try {
    const target = resolveToCwd(inputPath, cwd);
    const root = fs.realpathSync.native(cwd);
    if (!inside(cwd, target)) return false;
    for (let probe = target; ; probe = path.dirname(probe)) {
      try { fs.lstatSync(probe); } catch (error) {
        if (error.code === 'ENOENT' && path.dirname(probe) !== probe) continue;
        return false;
      }
      // A dangling or unreadable link cannot be verified and requires approval.
      return inside(root, fs.realpathSync.native(probe));
    }
  } catch {
    return false;
  }
}

/** The app's own extension: permissions, plan mode, the app's MCP servers and a metadata channel. */
function appExtension(pi) {
  for (const [name, server] of Object.entries(cfg.mcpServers || {})) {
    try { pi.registerMcpServer(name, server); } catch (e) { process.stderr.write(`mw-pi-host: servidor MCP ${name}: ${e.message}\n`); }
  }

  // Settings changed by the app while the process runs ("/mw-config {json}"): extension commands
  // run at once, also in the middle of a turn, and never reach the model.
  pi.registerCommand('mw-config', {
    description: 'Configuração da sessão pelo Meu Workspace (uso interno).',
    handler: async (args) => {
      let patch = {};
      try { patch = JSON.parse(String(args || '{}')); } catch { return; }
      if (MODES.has(patch.permissionMode)) state.permissionMode = patch.permissionMode;
    },
  });

  // Metadata for the app, on a status key it reads and never shows.
  const report = (ctx, extra = {}) => {
    try {
      const all = pi.getAllTools();
      const active = new Set(pi.getActiveTools());
      ctx.ui.setStatus('mw', JSON.stringify({
        version: PI_VERSION,
        tools: all.filter((t) => active.has(t.name)).map((t) => t.name),
        mcpServers: (pi.getMcpServers?.() || []).map((s) => ({ name: s.name, status: s.status || s.state || undefined })),
        ...extra,
      }));
    } catch { /* metadata only */ }
  };
  pi.on('session_start', async (event, ctx) => report(ctx, { reason: event.reason }));

  pi.on('before_agent_start', async (event, ctx) => {
    const sections = event.systemPromptOptions && event.systemPromptOptions.sections;
    if (sections && typeof sections === 'object') {
      if (state.permissionMode === 'plan') sections.plan_mode = PLAN_TEXT;
      else delete sections.plan_mode;
    }
    report(ctx);
  });

  pi.on('tool_call', async (event, ctx) => {
    const name = event.toolName;
    const mode = state.permissionMode;
    const hints = (() => { try { return pi.getAllTools().find((t) => t.name === name)?.annotations; } catch { return undefined; } })();
    if (READ_ONLY.has(name)) return undefined;
    // Deleting outside the session folder is refused in every mode, with nothing asked
    // (delete-guard.mjs). The reason goes back to the model, which corrects the command.
    if (COMMANDS.has(name)) {
      const blocked = checkCommand(event.input?.command, { cwd: ctx.cwd, roots: realRoots(ctx.cwd), temps: TEMPS, shell: name });
      if (blocked) return { block: true, reason: blocked };
    }
    if (mode === 'plan') {
      if (hints?.readOnlyHint === true || name === 'mcp__workspace_ui__ask_user') return undefined;
      return { block: true, reason: 'Modo plano: só leitura. Apresente o plano ao usuário em vez de alterar arquivos ou rodar comandos.' };
    }
    if (state.preapproved.has(name)) return undefined;
    if (mode === 'bypass' || mode === 'auto') return undefined;
    let reason = '';
    let outside = false;
    if (EDITS.has(name)) {
      outside = !editWithinWorkspace(ctx.cwd, event.input?.path);
      if (outside) reason = 'Arquivo fora da pasta da sessão';
      else if (mode === 'acceptEdits') return undefined;
    }
    // "Always allow" covers the session folder only: an edit outside it is asked every time.
    if (state.allowed.has(name) && !outside) return undefined;
    const ask = {
      toolName: name, toolCallId: event.toolCallId, parentToolCallId: event.parentToolCallId,
      input: event.input, reason, kind: name === 'bash' || name === 'powershell' ? 'command' : 'tool',
    };
    const answer = await ctx.ui.select(PERMISSION_TITLE + JSON.stringify(ask), ['allow', 'always', 'deny']);
    if (answer === 'allow') return undefined;
    if (answer === 'always') { state.allowed.add(name); return undefined; }
    return {
      block: true,
      reason: answer === undefined
        ? 'Não executado: o pedido de permissão foi cancelado (o turno foi interrompido).'
        : 'O usuário negou esta ação. Não tente de novo da mesma forma; pergunte ou siga outro caminho.',
    };
  });
}

/** models.json of this session: the agent's provider and model definitions. */
function writeModels(extraModels = []) {
  const p = cfg.provider;
  const entry = { ...(p.config || {}) };
  if (extraModels.length) entry.models = [...(entry.models || []), ...extraModels];
  const file = path.join(cfg.sessionDir, 'models.json');
  fs.writeFileSync(file, JSON.stringify({ providers: { [p.id]: entry } }, null, 2));
  return file;
}

async function modelRuntime() {
  const options = (modelsPath) => ({
    modelsPath, authPath: path.join(cfg.sessionDir, 'auth.json'),
    allowModelNetwork: false, refreshOnCreate: false,
  });
  let runtime = await ModelRuntime.create(options(writeModels()));
  let model = runtime.getModel(cfg.provider.id, cfg.modelId);
  if (!model) {
    // A model the built-in catalog does not know (newer than this pi, or a custom endpoint id):
    // declared with what the app knows of it.
    runtime = await ModelRuntime.create(options(writeModels([cfg.fallbackModel || { id: cfg.modelId, name: cfg.modelId }])));
    model = runtime.getModel(cfg.provider.id, cfg.modelId);
  }
  if (!model) fail(`modelo ${cfg.provider.id}/${cfg.modelId} não pôde ser configurado`);
  if (apiKey) await runtime.setRuntimeApiKey(cfg.provider.id, apiKey);
  return { runtime, model };
}

/** The newest conversation of this app session, or a new one (the folder is the session's own). */
function sessionManager(model) {
  const files = fs.readdirSync(cfg.sessionDir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ f, t: fs.statSync(path.join(cfg.sessionDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  if (files.length) return SessionManager.open(path.join(cfg.sessionDir, files[0].f), cfg.sessionDir, cfg.cwd);
  return importLegacyConversation(cfg, model) || SessionManager.create(cfg.cwd, cfg.sessionDir);
}

fs.mkdirSync(cfg.sessionDir, { recursive: true });
fs.mkdirSync(cfg.agentDir, { recursive: true });

const { runtime: models, model } = await modelRuntime();
const toolMode = cfg.toolMode === 'hybrid' || cfg.toolMode === 'code_only' ? cfg.toolMode : 'direct';
const settingsManager = SettingsManager.inMemory({
  defaultTools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', ...(toolMode === 'direct' ? [] : ['codemode'])],
  codemode: { mode: toolMode === 'code_only' ? 'only' : 'on' },
  defaultProjectTrust: 'never',
  enableAnalytics: false,
  ...(cfg.settings || {}),
});

const factory = async ({ cwd, agentDir, sessionManager: sm, sessionStartEvent }) => {
  const services = await createAgentSessionServices({
    cwd, agentDir, settingsManager, modelRuntime: models,
    resourceLoaderOptions: {
      extensionFactories: [
        { name: 'codemode', factory: createCodemodeExtension({ mode: toolMode === 'code_only' ? 'only' : 'on', models: false }), replaceable: true },
        { name: 'mcp', factory: createMcpExtension({ startupWaitMs: cfg.mcpStartupWaitMs ?? 10000 }), replaceable: true },
        { name: 'meu-workspace', factory: appExtension },
      ],
      noPromptTemplates: true,
      noThemes: true,
      appendSystemPrompt: cfg.appendSystemPrompt ? [cfg.appendSystemPrompt] : [],
    },
  });
  return {
    ...(await createAgentSessionFromServices({
      services, sessionManager: sm, sessionStartEvent, model,
      // A resumed session restores the tools it recorded; the modifier applies the mode chosen
      // now (codemode in or out) on top of them, and on top of defaultTools for a new one.
      tools: [toolMode === 'direct' ? '-codemode' : '+codemode'],
      ...(cfg.thinkingLevel ? { thinkingLevel: cfg.thinkingLevel } : {}),
    })),
    services,
    diagnostics: services.diagnostics,
  };
};

const runtime = await createAgentSessionRuntime(factory, { cwd: cfg.cwd, agentDir: cfg.agentDir, sessionManager: sessionManager(model) });
await runRpcMode(runtime);
