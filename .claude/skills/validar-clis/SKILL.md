---
name: validar-clis
description: Valida o Meu Workspace com as versões do Claude Code e do Codex CLI instaladas na máquina e atualiza src/main/validated-versions.js. Use sempre que pedirem para validar, revalidar, testar a compatibilidade ou conferir o app com os CLIs (ou depois de uma atualização deles), quando o app avisar que a versão instalada difere da validada, ou quando algo no protocolo do claude ou do codex parecer ter mudado, mesmo que ninguém fale em "validação".
---

# Validar o app com os CLIs instalados

O objetivo é saber se o que o app assume sobre o `claude` e o `codex` continua valendo na versão instalada. A lista do que se assume está em `covers`, em `src/main/validated-versions.js`. Os testes de `npm run check` usam tráfego gravado: passar neles não diz nada sobre a versão nova, por isso as sondagens abaixo usam os CLIs de verdade.

## Antes de rodar

Diga ao usuário como vai fazer e o que isso gasta, e espere o "pode": as sondagens usam a cota das duas assinaturas, ligam e desligam o Remote Control numa sessão descartável (ela aparece no claude.ai) e deixam sessões de teste no histórico dos CLIs.

**Modelos.** Do Claude, chame somente o Haiku 5.5 (`claude-haiku-5-5`): ele também aceita Code Mode, então cobre tudo. Não chame Opus, Sonnet nem Fable, nem um modelo antigo só para ver a recusa. No Codex, somente o GPT-6.1 Terra (`gpt-6.1-terra`) com esforço `low`; o id fica em `CODEX_MODEL`, em `scripts/lib.js`. O e2e de delegação não lê esse arquivo: passe `MW_CODEX_MODEL=gpt-6.1-terra` (passo 6), senão ele usa o modelo padrão da conta.

## Passos

Os scripts ficam em `.claude/skills/validar-clis/scripts/`. Rode da raiz do repositório. Cada um imprime `OK`/`FALHA` por item e sai com código diferente de zero se algo falhar. Todos usam uma pasta temporária; defina `MW_VALIDATE_DIR` para juntar os logs de todos num lugar.

| # | Comando | O que confere |
|---|---|---|
| 1 | `claude --version`, `codex --version`, `npm run check`, `npm run typecheck` | base; confira também se são os executáveis que o app detecta (`src/main/cli-detect.js`) |
| 2 | `node .claude/skills/validar-clis/scripts/claude.js` | protocolo do Claude: permissões, Enviar agora, interrupção, background, Remote Control, fork, retomada, pasta movida (~2 min) |
| 3 | `node .claude/skills/validar-clis/scripts/codemode.js` | Code Mode: aceitação, REPL em segundo plano, retomada (~4 min) |
| 4 | `node .claude/skills/validar-clis/scripts/codex.js` | protocolo do Codex pelo adaptador (~3 min) |
| 5 | `node .claude/skills/validar-clis/scripts/protocol.js` | esquema do app-server, feature flags, retomada, sandbox (~2 min) |
| 6 | `MW_CODEX_MODEL=gpt-6.1-terra node test/orchestration-e2e.test.js` (no PowerShell: `$env:MW_CODEX_MODEL='gpt-6.1-terra'` antes) | delegação Claude ↔ Codex (A, B e C) |
| 7 | `npm run build` e `node .claude/skills/validar-clis/scripts/ui.js` | o app real num perfil isolado; abra as duas capturas com Read |
| 8 | `node .claude/skills/validar-clis/scripts/cleanup.js` | encerra processos de teste que sobraram |

Rode os scripts um de cada vez: eles compartilham a cota e o registro de sessões dos CLIs.

## Quando algo falha

Uma `FALHA` é uma pergunta, não um veredito. Antes de concluir, abra o log bruto (`<pasta>/ud-*/logs/*.jsonl`: cada linha trocada com o CLI) e o transcript (`~/.claude/projects/`, `~/.codex/sessions/`), e decida qual dos três é:

- **A sondagem:** o modelo não fez o que o prompt pediu (rodou outro comando, terminou antes da interrupção, usou `Start-Process`). Ajuste o script e repita.
- **O CLI mudou:** o comportamento observado é outro. Veja se o app depende dele e registre em `covers`.
- **Bug do app:** se for pequeno e localizado, corrija com um teste; se for maior, explique antes de mexer.

Repita um item que falhou uma vez só antes de chamar de regressão; o que não se repetir entra no relatório como ressalva.

## Armadilhas já pagas

- Rodando de dentro do Claude Code, `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` e `CLAUDE_EFFORT` vazam para os CLIs filhos (`cleanEnv` não os remove). `lib.js` apaga os dois; um script novo precisa passar por ele.
- O REPL só responde `(dispatched #N)` em modo de permissão que não pergunta (`auto`). No modo perguntar ele espera o script.
- O shell do Claude Code pode bloquear `sleep N; comando`. Para esperas, use `node -e "setTimeout(…)"`.
- Depois de parar uma sessão, espere alguns segundos antes de mover o transcript: o processo ainda consta como aberto.
- No Codex, itens brutos (`experimentalRawEvents`) só existem em thread nova, e servidores MCP expostos direto (computer use) fazem o modo aparecer como "híbrido".
- O resumo de raciocínio do Codex vem só em parte dos itens. Poucos turnos sem resumo não indicam regressão.

## Itens sem script

Não são cobertos aqui; mantenha a anotação anterior e diga no relatório que não foram reconferidos: a recusa do Code Mode por modelos antigos (exigiria chamar outro modelo) e a aceitação por modelos além do Haiku.

## Fechar

1. Classifique cada item de `covers` como **OK**, **mudou** ou **não testado**.
2. Só atualize `version` e `validatedAt` de um CLI se o essencial dele passou. Ajuste o texto de `covers` ao que foi observado, e o README ou os comentários dos adaptadores se ficaram desatualizados. O número da versão validada só aparece em `validated-versions.js` (há um teste para isso).
3. Rode de novo `npm run check` depois das mudanças.
4. Relate em poucas linhas: versões, o que passou, o que corrigiu, o que mudou nos CLIs, o que ficou sem testar e a pasta dos logs. Não faça commit sem pedido.

Se você criou uma verificação nova que vale para as próximas vezes, acrescente-a ao script correspondente.
