'use strict';
// ============================================================================================
//  VERSÕES DOS CLIs VALIDADAS COM ESTE APP — fonte única.
// ============================================================================================
// Os CLIs mudam rápido. Este arquivo diz com qual versão de cada um o app foi validado e O QUE
// foi validado. O app compara com a versão instalada e avisa quando difere (diálogo do CLI,
// inspetor, modo de execução de ferramentas). Nenhum outro lugar do código deve fixar número de
// versão: use `VALIDATED` / `checkVersion()` daqui.
//
// Ao validar uma versão nova, use a skill .claude/skills/validar-clis (sondagens com os CLIs reais):
//   1. rode `npm run check` e teste no app real (veja "Testes e depuração" no README);
//   2. reconfira os itens de `covers` (principalmente os marcados como comportamento observado);
//   3. atualize `version`, `validatedAt` e, se algo mudou, `covers` e o código correspondente.
// ============================================================================================

const VALIDATED = {
  claude: {
    name: 'Claude Code',
    version: '2.1.348',
    validatedAt: '2026-12-15',
    covers: [
      'Protocolo: claude -p --input-format/--output-format stream-json, --include-partial-messages, control requests do SDK (initialize, interrupt, set_model, set_permission_mode, get_context_usage, get_usage, stop_task, mcp_status, remote_control), --permission-prompt-tool stdio (permitir e negar), --thinking-display summarized, --effort aplicado ao retomar, --fork-session',
      'Turno interrompido: result error_during_execution (is_error) com terminal_reason "aborted_*"; o app o trata como interrompido, não como erro',
      'Mensagem de usuário escrita no stdin com um turno em andamento: o CLI a entrega ao modelo junto com o próximo resultado de ferramenta, no mesmo turno (um só result, sem interromper); base do "Enviar agora"',
      'Remote Control: remote_control liga e desliga a sessão (session_url, bridge_session_id); system/bridge_state ready → connected',
      'Janela de contexto: get_context_usage pode dar maxTokens 400 mil (autocompactSource "experiment", limite de autocompactar em liberação gradual) enquanto result.modelUsage.contextWindow diz 1 milhão (o app mostra o do get_context_usage, relido após set_model); modelUsage, total_cost_usd e get_usage session.model_usage são cumulativos, incluem os subagentes e, após --resume, podem recomeçar do zero ou ser restaurados do último salvamento, às vezes antigo (base de token-ledger.js; visto nos logs de 2.1.346 a 2.1.354)',
      'Mensagens do CLI: system/notification (key "code-mode-opt-in": por que a sessão não usa Code Mode) e system/informational (nível warning) aparecem como avisos na conversa',
      'Code Mode (experimental): pedido só por --settings {"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"|"0"}} em modo -p; ferramenta REPL; sem modo híbrido',
      'Code Mode: modelos aceitos = 5.5+, Fable/Mythos 5.2+ (Haiku 5.5 reconferido; Opus 5.5 aceito e Haiku 4.5 recusado em validações anteriores; Fable não reconferido); chamadas internas chegam como tool_use sintéticos toolu_cc_*; transcript traz repl-mode, REPL (código) e ranByToolUseId',
      'Code Mode: o REPL pode responder "(dispatched #N)" e rodar o script em segundo plano (visto no modo de permissão auto; no modo perguntar a chamada esperou o script); o resultado chega depois num <event kind="repl-eval" eval="N" ms status> (resultado do Poll, attachment poll_events ou prompt novo; nonces podem ter - e _); a falha também vira um REPL virtual repl-error-* (isVirtual, model <synthetic>) que não é chamada do modelo; o REPL real também consta em hostHiddenToolUseIds',
      'Code Mode: sessão direta retomada com ele continua direta; sessão de Code Mode retomada sem ele NÃO falha mais: o CLI avisa (system/informational), passa para as ferramentas comuns e fica nelas. O app sempre retoma pedindo o modo em que a sessão começou',
      'Retomar por id (--resume) funciona a partir de outro cwd, mesmo com a pasta original renomeada ou apagada: o transcript continua em projects/<pasta antiga> e as linhas novas gravam o cwd novo (base de "Renomear ou mover pasta" do projeto)',
      'Transcript movido para projects/<pasta nova> (com a pasta <id>/) + linha {"type":"relocated","sessionId","relocatedCwd"}, como o próprio CLI faz ao trocar de pasta: --resume continua no arquivo movido e nada é recriado na pasta antiga (cli-relocate.js)',
    ],
  },
  codex: {
    name: 'Codex CLI',
    version: '0.178.0',
    validatedAt: '2026-12-15',
    covers: [
      'Protocolo: codex app-server (JSON-RPC v2): initialize, thread/start|resume|fork, turn/start, turn/steer (expectedTurnId), turn/interrupt, model/list, account/*, mcpServerStatus/list, thread/backgroundTerminals/*',
      'turn/steer redireciona o turno em andamento sem cancelar',
      'Modo de execução: tool_mode do catálogo (models_cache.json); todos os modelos atuais são code_mode_only e as flags features.code_mode/code_mode_only não mudam isso',
      'Ferramentas diretas além de exec/wait: list_agent_models (coordenação) e servidores MCP expostos direto, como o computer use (cua_repl), que fazem o modo observado ser "híbrido"',
      'Resumo de raciocínio (summary: detailed): o catálogo tem default_reasoning_summary "none" e só parte dos itens de raciocínio vem com resumo',
      'experimentalRawEvents só é aceito em thread/start (additional_tools, células exec e saídas); thread/resume não emite itens brutos',
      'Retomada de turno ativo: o app-server pode reenviar item/started com texto ou saída já acumulados; o app recupera esse conteúdo antes dos deltas ao vivo, sem acrescentá-lo novamente a itens conhecidos',
      'account/usage/read com threadId retorna threadUsage nulo numa conta ChatGPT Plus',
      'Histórico: thread/list + thread/turns/list (itemsView full)',
      'thread/resume só com { threadId, cwd } (sem turno) troca a pasta da thread no banco de estado (thread/list com useStateDbOnly, thread/read) sem mudar aprovação, sandbox ou modelo; o session_meta do rollout mantém a pasta original, então thread/list sem useStateDbOnly ainda mostra a antiga. Não há API para trocar a pasta de outro jeito (thread/metadata/update só altera git) (cli-relocate.js)',
    ],
  },
  gemini: {
    name: 'Gemini CLI',
    version: null, // nunca validado: o CLI não estava instalado
    validatedAt: null,
    covers: [],
  },
};

// Ferramentas que o app empacota (dependência fixa no package.json) e cujo comportamento ele usa.
const TOOLS = {
  skills: {
    name: 'skills (skills.sh)',
    version: '1.10.1',
    validatedAt: '2026-12-04',
    covers: [
      'Roda com o Node do próprio Electron (ELECTRON_RUN_AS_NODE=1); exige Node 22.20+',
      'ls [-g] --json: lista com name, path, scope, agents (nomes de exibição), source, sourceType (github | local | null), status (tracked | modified | untracked | missing); inclui pastas de outros agentes (Cursor, Zed, Hermes)',
      'add <origem> -s <skill> -a <agente> [-g] -y --json: imprime texto e depois o JSON (status installed | failed); --json é recusado junto com --list',
      'Origem local: a skill é COPIADA para .agents/skills/<nome> e ligada por symlink em .claude/skills (funciona no Windows sem modo de desenvolvedor); check/update ignoram origens locais; rodar add de novo atualiza a cópia',
      'Codex e Gemini CLI usam a pasta universal .agents/skills (global: ~/.agents/skills); o lock global fica em ~/.agents/.skill-lock.json (version 3), o do projeto em skills-lock.json',
      'remove <skill> -a claude-code -a codex -a gemini-cli só tira o link do Claude (a cópia em .agents/skills fica para os outros agentes); -a "*" remove tudo, inclusive do lock',
      'find <termo> sem TTY imprime "dono/repo@skill  N installs" + "└ https://skills.sh/…"; a API https://skills.sh/api/v1 exige token OIDC da Vercel (401)',
      'check sai com código 1 quando há atualização ("↑ <nome> has an update")',
      'DISABLE_TELEMETRY=1 / DO_NOT_TRACK=1 desligam telemetria e a auditoria de segurança',
    ],
  },
};

/** "2.1.330 (Claude Code)", "codex-cli 0.167.0", "meu_workspace/0.167.0 (...)" -> "2.1.330". */
function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

/** Like parseVersion, keeping a pre-release suffix: "0.9.0-preview.2" (null when there is no version). */
function parseFullVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?/.exec(String(text || ''));
  return m ? `${m[1]}.${m[2]}.${m[3]}${m[4] ? `-${m[4]}` : ''}` : null;
}

/** Semver order of two versions ("x.y.z" or "x.y.z-pre"): -1, 0 or 1. A pre-release comes before its release. */
function compareVersions(a, b) {
  const split = (v) => { const [core, ...pre] = String(v).split('-'); return { nums: core.split('.').map(Number), pre: pre.join('-') }; };
  const A = split(a);
  const B = split(b);
  for (let i = 0; i < 3; i++) if ((A.nums[i] || 0) !== (B.nums[i] || 0)) return (A.nums[i] || 0) < (B.nums[i] || 0) ? -1 : 1;
  if (A.pre === B.pre) return 0;
  if (!A.pre) return 1;
  if (!B.pre) return -1;
  const pa = A.pre.split('.');
  const pb = B.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) return Number(pa[i]) < Number(pb[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Installed version vs validated one:
 *   { cli, name, validated, validatedAt, installed, covers, status, message }
 *   status: 'validated' | 'newer' | 'older' | 'unvalidated' (never validated) | 'unknown' (no version)
 */
function checkVersion(cli, installedText) {
  const v = VALIDATED[cli] || { name: cli, version: null, validatedAt: null };
  const installed = parseVersion(installedText);
  const base = { cli, name: v.name, validated: v.version, validatedAt: v.validatedAt, installed, covers: v.covers || [] };
  if (!v.version) return { ...base, status: 'unvalidated', message: `${v.name} ainda não foi validado com este app.` };
  if (!installed) return { ...base, status: 'unknown', message: `Versão instalada do ${v.name} desconhecida; validado com ${v.version}.` };
  const c = compareVersions(installed, v.version);
  if (c === 0) return { ...base, status: 'validated', message: `${v.name} ${installed}: versão validada (${v.validatedAt}).` };
  return {
    ...base,
    status: c > 0 ? 'newer' : 'older',
    message: `${v.name} ${installed} instalado, mas o app foi validado com ${v.version} (${v.validatedAt}). O protocolo e os comportamentos observados podem ter mudado.`,
  };
}

module.exports = { VALIDATED, TOOLS, parseVersion, parseFullVersion, compareVersions, checkVersion };
