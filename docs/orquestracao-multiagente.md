# Orquestração multiagente — plano de implementação

Status: aprovado para implementação (2026-12-08). Referência estudada: Orca (stablyai/orca). POC em `%TEMP%\mw-orch-poc` (poc.js, agents-mcp.js), validada com claude 2.1.337 e codex-cli 0.174.0.

## 1. Objetivo

Um agente de qualquer provedor (coordenador) delega tarefas a outros agentes (workers) de qualquer provedor, conversa com eles e recebe os resultados sem polling. O usuário vê e controla tudo na interface.

## 2. Decisões

| # | Decisão | Motivo |
|---|---|---|
| D1 | Transporte: um servidor MCP stdio `agents` por sessão, sobre o `UiBridge` (rota `POST /v1/agents`). Sem CLI. | Mesma infraestrutura de `workspace_ui` e `kb`. CLI passaria pelo shell: aprovação no modo ask e sandbox do Codex. |
| D2 | Worker é uma sessão normal do `SessionManager`. | Transcript, persistência, retomada por `nativeId`, busca, limites e aprovações já existem. |
| D3 | Estado durável: só o campo `delegation` no meta da sessão worker. Sem banco novo, sem DAG. | O vínculo pai-filho e o resultado pendente são tudo o que precisa sobreviver a um reinício. |
| D4 | O relatório do worker é implícito: `turn.end` + último bloco de texto de nível superior. Sem `worker_done`. | O protocolo estruturado já diz quando o turno acabou. |
| D5 | Entrega ao destinatário por um único ponto no `SessionManager`: ocioso → `send`; ocupado → `steer`; sem steer ou steer recusado → segura até o `turn.end`. | Validado na POC para Claude e Codex. |
| D6 | **Worktree é opcional.** `workspace: "shared"` (padrão) usa a pasta do coordenador; `"worktree"` cria um checkout próprio. Sem merge automático. | Decisão do usuário. Revisão, pesquisa e tarefas sequenciais não precisam de isolamento. |
| D7 | **Worker é retomável para sempre.** O pai pode mandar `message` a um worker em qualquer estado (concluído, falho, parado, interrompido, processo encerrado); a sessão é retomada com todo o contexto. | Decisão do usuário. Sai de graça com D2. |
| D8 | **Limite de workers ativos por coordenador**, imposto pelo app (configurável, padrão 3, máximo 8). A descrição da tool diz que cada worker consome a cota de assinatura do usuário. | Decisão do usuário. |
| D9 | Worker não delega (profundidade máxima 1) nesta versão. | Evita laços e explosão de cota. |
| D10 | Worker herda o modo de permissão do pai. Aprovações vão para o usuário pelo fluxo de atenção existente; agentes nunca aprovam. | Mesmo princípio do Orca. |
| D11 | Subagentes nativos (Agent do Claude, collab do Codex) ficam como estão. | Complementares: não cruzam provedores. |

## 3. Modelo de dados

Em `SessionMeta` do worker (persistido por `writeMeta`):

```ts
delegation?: {
  parentId: string;          // sessão coordenadora
  taskId: string;            // 8 primeiros hex do id da sessão worker; é o que o agente usa
  status: 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'interrupted' | 'limit';
  workspace: 'shared' | 'worktree';
  createdAt: number;
  updatedAt: number;
  runs: number;              // turnos pedidos pelo pai (delegate + mensagens)
  result?: { text: string; isError: boolean; at: number };  // último relatório (texto completo)
  deliveredAt?: number | null;  // null = há relatório ainda não entregue ao pai
  note?: string;             // motivo curto de falha / bloqueio
}
```

`waiting` = pedido de permissão ou pergunta ao usuário pendente. `interrupted` = o app fechou com o worker rodando. `limit` = turno recusado pelo limite do plano. "Ativo" para o limite D8 = `starting | running | waiting`.

Configuração (`settings.orchestration`, com padrões em `DEFAULT_SETTINGS`): `{ enabled: true, maxWorkers: 3 }`.

## 4. Tools do servidor `agents`

Descrições em inglês, curtas (cada token entra no prompt do Codex). Coordenador recebe as quatro; worker recebe só `message` (para o pai). A lista é decidida pelo app no spawn (variável de ambiente `MW_AGENTS_TOOLS`); o script não tem lógica: encaminha `tools/call` para `/v1/agents` como `kb-mcp.js` faz.

- `delegate({ agent, prompt, title?, model?, effort?, workspace? })` → responde na hora `{ task, agent, status: "started" }`. `agent`: `claude | codex | gemini` (só os CLIs detectados como instalados; a descrição lista os disponíveis e o limite atual). A descrição precisa dizer, em poucas linhas:
  - o worker é uma sessão separada, sem o contexto desta conversa: o prompt deve ser autocontido;
  - **cada worker consome a cota de assinatura do usuário naquele provedor; delegue só quando compensa (trabalho paralelo, outro provedor pedido pelo usuário, segunda opinião)**;
  - no máximo N workers ativos ao mesmo tempo;
  - não faça polling: o resultado chega como mensagem começando com `[agent …]`; pode encerrar o turno ou seguir trabalhando;
  - `workspace: "worktree"` só quando dois agentes vão editar os mesmos arquivos em paralelo.
- `message({ to, text })` → `to`: id da tarefa (pai → worker) ou `"parent"` (worker → pai). Assíncrona. Para um worker parado ou concluído, **retoma a sessão** e inicia um novo turno; o novo relatório volta como outra mensagem. Conta no limite D8.
- `status({ task?, full? })` → sem `task`: uma linha por worker deste coordenador (id, agente, estado, título, idade), inclusive os antigos, para o pai reencontrá-los depois de uma compactação. Com `task`: estado + último relatório (cortado em 6.000 caracteres; `full: true` devolve inteiro).
- `stop({ task })` → interrompe o turno do worker (`sessions.interrupt`); o worker continua retomável. Não gera notificação ao pai (foi ele que pediu).

Erros voltam como texto claro e acionável (limite atingido com a lista dos ativos, agente indisponível, tarefa desconhecida, worker não pode delegar).

## 5. Formato das mensagens entre agentes

Texto simples, cabeçalho de uma linha, em inglês:

```
[agent 3f9a1c2e · codex · completed] <título>
<relatório, no máximo 6.000 caracteres>
(truncated: call status with task="3f9a1c2e" and full=true for the whole text)
```

Estados no cabeçalho: `completed`, `failed`, `stopped by the user`, `waiting for the user` (permissão/pergunta pendente há mais de 60 s; avisa uma vez por espera), `usage limit reached` (com o horário de reinício quando conhecido), `interrupted (app restarted)`, `message` (worker → pai via tool). Do pai para o worker: `[from coordinator] <texto>`.

Vários relatórios para o mesmo destinatário dentro de ~1,5 s viram uma mensagem só.

Primeiro prompt do worker = preâmbulo curto + tarefa:

```
You are a worker agent started by another agent (the coordinator), which cannot see this conversation.
Your final message of each turn is your report to it: say what you did, what you found and what is left, briefly.
If you cannot proceed without the coordinator, ask with the agents "message" tool (to="parent") and end your turn.

Task:
<prompt>
```

## 6. Componentes e pontos de integração

### 6.1 Processo principal

- **`src/main/mcp/agents-mcp.js`** (novo): servidor MCP stdio sem dependências, no molde de `kb-mcp.js`. Já está coberto por `asarUnpack: src/main/mcp/**`. Exportar `TOOLS` para teste.
- **`src/main/ui-bridge.js`**: exportar `AGENTS_MCP_SCRIPT` (mesmo tratamento de `app.asar.unpacked`); `mcpServerSpec` precisa aceitar variáveis de ambiente extras.
- **`src/main/orchestrator.js`** (novo, uma classe): registra a rota `/v1/agents`; trata as quatro tools; observa os eventos de todas as sessões; mantém `delegation`; decide notificações; aplica limites; reconcilia no início. Recebe por injeção: `sessions`, `uiBridge`, `getSettings`, `createWorktree`, `availableAgents`. Sem dependência de Electron, para rodar nos testes de node.
- **`src/main/session-manager.js`**:
  - gancho de eventos para o orquestrador (`onProviderEvent` chama um listener opcional antes de enfileirar para o renderer);
  - `deliver(id, text, { origin: "agent", from })`: emite `user.external` (origem `agent`, com `from: { sessionId, title, provider }`) e aplica D5;
  - **serialização por sessão** de `send`/`steer`/`deliver` (cadeia de promises por id) cobrindo do `prepareMessage` até o provedor marcar `busy`. Quando um `send` do usuário chega e o provedor já está ocupado por causa de uma entrega concorrente, usar `steer` se o provedor tiver; isso evita dois `turn/start` simultâneos no Codex;
  - `ensureProvider` passa `agentsServer` em `extra` (spec do orquestrador; `null` quando desligado);
  - `create` aceita `delegation`; `remove` de um pai interrompe os workers ativos dele e solta o vínculo.
- **`src/main/providers/claude.js`** (`buildArgs`): servidor `agents` em `--mcp-config`; `mcp__agents__*` em `--allowedTools`; duas linhas a mais no `--append-system-prompt` avisando que as tools existem (no Claude Code elas ficam atrás do ToolSearch).
- **`src/main/providers/codex.js`**: `uiServerArgs` registra `agents` (`tool_timeout_sec` 120); aprovação automática de `mcp_tool_call` para `serverName === "agents"` em `onServerRequest`; mesma dica curta em `developer_instructions`.
- **`src/main/main.js`**: cria o orquestrador depois de `sessions`; `DEFAULT_SETTINGS.orchestration`; chama `reconcile()` no início.

### 6.2 Renderer

- **Adoção de sessão** (`store/actions.ts`): hoje `onEvents` descarta eventos de sessões fora do mapa `sessions`, então a conversa de um worker criado pelo processo principal não seria gravada. Extrair de `selectSession` a parte que carrega o estado (`ensureLoaded(id)`); em `onEvents`, eventos de um id desconhecido vão para um buffer, disparam `ensureLoaded` e são aplicados em ordem quando ele termina; se a sessão não existir, o buffer é descartado.
- **`store/types.ts` / `store/session.ts`**: `SessionMeta.delegation`; `UserItem.origin` ganha `"agent"` e `from`; o redutor de `user.external` guarda o `from`; novo evento `delegation.update` (emitido na sessão pai e na worker) faz o renderer atualizar os metas.
- **`features/chat/messages.tsx`**: rótulo "Agente: <título>" (clicável, abre a sessão de origem) para `origin === "agent"`.
- **`features/work/`**: seção "Agentes delegados" no painel Trabalho, junto de `SubagentsSection`: uma linha por worker do coordenador ativo (agente, modelo, estado, tempo, branch do worktree se houver), com Abrir e Parar. Na sessão worker, uma linha "Delegada por <pai>" que abre o pai.
- **`features/sidebar/ProjectTree.tsx`**: workers marcados (ícone + recuo sob o pai quando o pai está na mesma lista).
- **Configurações**: interruptor "Permitir que agentes deleguem a outros agentes" e o número máximo de workers, com a nota sobre consumo de cota.
- Notificações: o fim de turno de um worker não deve gerar a notificação de sistema "turno concluído" (o pai é quem recebe); pedidos de aprovação de workers continuam notificando.

### 6.3 Documentação

Seção nova no `README.md` (em português, no estilo das outras), cobrindo o que o usuário vê, o limite, o consumo de cota e a opção de worktree.

## 7. Fluxos

Delegação: coordenador chama `delegate` → orquestrador valida limite e agente → cria a sessão (herda `cwd` e modo de permissão; worktree se pedido, com branch `agents/<slug>-<taskId>`) → emite `delegation.update` → responde a tool → em segundo plano envia o prompt com o preâmbulo. Falha ao iniciar vira relatório `failed`.

Conclusão: `turn.end` do worker → grava `result` e `deliveredAt: null` → `deliver` ao pai (D5) → marca `deliveredAt`.

Retomada (D7): `message({ to: task })` → se o worker está ocupado, `deliver` (steer); senão confere o limite, marca `running`, `deliver` inicia o turno (o `SessionManager` sobe o processo e retoma pelo `nativeId`).

Pergunta do worker: `message({ to: "parent" })` → `deliver` ao pai com cabeçalho `message` → o pai responde com `message({ to: task })`.

Reinício do app: `reconcile()` marca `starting | running | waiting` como `interrupted` e prepara o aviso. Relatórios pendentes (`deliveredAt === null`) e avisos de interrupção são entregues quando a sessão pai ficar pronta (`status: ready`) e ociosa. Nenhum processo de CLI é iniciado no boot, e nenhum worker é retomado sozinho.

Ociosidade: 10 min depois de um relatório entregue, o processo do worker é encerrado (`sessions.stop`) sem mudar o estado da delegação. Ele volta com `message`.

## 8. Marcos e critérios de validação

Ao fim de cada marco: `npm run check` e `npm run typecheck` limpos. Testes novos entram no script `check`.

| Marco | Entrega | Critério |
|---|---|---|
| M0 | Serialização e `deliver` no `SessionManager`; `user.external` de origem `agent`; adoção de sessão no renderer | Teste com provedores falsos: entrega com provedor ocioso chama `send`, ocupado chama `steer`, steer recusado segura até o `turn.end`; dois envios simultâneos nunca chamam `provider.send` duas vezes com o provedor livre. Teste do redutor para `user.external` com `from`. |
| M1 | `agents-mcp.js`, orquestrador com `delegate`/`message`/`status`/`stop`, integração Claude e Codex, limite D8, profundidade D9 | `test/orchestrator.test.js` com `SessionManager` falso cobrindo: delegação e relatório; limite recusado com mensagem clara; worker não delega; `message` retoma worker concluído e gera segundo relatório; `stop` não notifica; falha de início vira `failed`; agrupamento de relatórios. Teste do script MCP (initialize, tools/list por papel). `selftest`: `buildArgs` do Claude e `uiServerArgs` do Codex contêm o servidor; Codex aprova `agents` sozinho. |
| M2 | Interface: seção no painel Trabalho, rótulo no chat, marca na barra lateral, configurações | `typecheck` limpo; teste do redutor para `delegation.update`. |
| M3 | Bloqueios (`waiting` > 60 s, `limit`), parada pelo usuário, worktree opcional | Testes do orquestrador com relógio falso para o aviso de espera; teste de worktree com repositório temporário (como `test/git-worktree.test.js`). |
| M4 | `reconcile()`, reentrega de pendentes, encerramento por ociosidade | Teste: metas com worker `running` e relatório pendente → após `reconcile` e `ready` do pai, uma única mensagem agrupada é entregue e `deliveredAt` é gravado. |
| M5 | README; teste e2e opcional `test/orchestration-e2e.test.js` (fora do `check`, CLIs reais, modelos baratos), a partir da POC | Os cenários A, B e C da POC passam contra o código real. |

## 9. Fora de escopo nesta versão

DAG de tarefas, merge automático de worktree, workers delegando (profundidade > 1), agentes de API e Gemini como coordenadores, perfis de sessão como alvo do `delegate`, skill de guia de orquestração, retomada automática de workers interrompidos.

## 10. Riscos conhecidos

- Dois `turn/start` simultâneos no Codex não foram testados; a serialização do M0 existe para que isso nunca aconteça.
- O steer só é lido no próximo passo do modelo; com uma ferramenta longa em execução no coordenador, o relatório espera.
- Workers paralelos consomem os limites do plano mais rápido; por isso o limite D8 e o aviso na tool.
