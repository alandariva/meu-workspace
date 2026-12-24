# Meu Workspace

IDE desktop (Electron) para trabalhar com as suas **assinaturas** do Claude, do ChatGPT e do Google — no estilo do Claude Code desktop — com foco em **mostrar tudo o que está acontecendo**: raciocínio ao vivo, cada ferramenta com entrada e saída, janela de contexto por categoria, tokens, limites do plano e o tráfego bruto do protocolo.

Não raspa sites. O app conversa com os **CLIs oficiais**, que já estão logados com a sua conta:

| Assinatura | CLI | Protocolo usado | Status |
|---|---|---|---|
| Claude (Pro/Max) | `claude` (Claude Code) | `claude -p --input-format stream-json --output-format stream-json` + control requests do SDK | validado (ver [Versões validadas](#versões-validadas-dos-clis)) |
| ChatGPT (Plus/Pro) | `codex` (Codex CLI) | `codex app-server` (JSON-RPC, o mesmo das extensões de IDE) | validado (ver [Versões validadas](#versões-validadas-dos-clis)) |
| Google | `gemini` (Gemini CLI) | `gemini -p … --output-format stream-json` | experimental — não testado aqui (CLI não instalado) |

Também dá para usar **agentes de API**: OpenAI, Anthropic ou um Ollama local, chamados diretamente com uma chave de API (cobrança por token na sua conta da API), sem CLI oficial: essas sessões rodam no harness **pi** (`@earendil-works/pi-coding-agent`). Veja [Agentes de API](#agentes-de-api).

## Instalar e rodar

```powershell
npm install
```

```powershell
npm start
```

`npm start` compila a interface (Vite) e abre o app. Para desenvolver com recarga automática da interface, use `npm run dev`.

Só abre **uma instância por pasta de dados**: abrir de novo traz a janela existente para a frente. Isso vale também entre o app instalado e o `npm start` / `npm run dev`, que usam os mesmos dados. Para rodar os dois ao mesmo tempo, dê outra pasta ao de desenvolvimento: `npm run build` e depois `npx electron . --profile=<pasta>`.

### Acompanhar sessões pelo celular

1. Conecte o computador e o celular à mesma rede local de confiança.
2. No desktop, abra **Acesso pelo celular**, escolha **Mesma rede local** e clique em **Ativar acesso**.
3. No celular, escaneie o QR code e toque em **Conectar**. Você também pode digitar o endereço HTTP exibido e inserir o código de pareamento.

O navegador lista as sessões, destaca as que estão em andamento ou aguardam aprovação e mostra o histórico da conversa e os detalhes das ferramentas. Mensagens enviadas durante um turno entram na mesma fila do desktop. Use **Desativar acesso** para desconectar os navegadores pareados e revogar o código.

Toque em um anexo de imagem, em uma imagem lida pelo agente ou em **Abrir imagem** na conversa para visualizá-la no celular.

Para conectar via Tailscale, selecione **Tailscale** no diálogo e siga o comando exibido.

### Gerar o executável (Windows)

```powershell
npm run dist       # instalador (Meu Workspace-Setup-x.y.z.exe) + versão portátil, em release/
npm run dist:dir   # só a pasta release/win-unpacked, sem instalador (mais rápido para testar)
```

Empacotado com electron-builder. Só o `node-pty` vai como dependência de runtime; tudo que a interface usa entra no bundle do Vite (por isso fica em `devDependencies`). O `node-pty` e o servidor MCP `src/main/mcp/` ficam fora do `app.asar` (`asarUnpack`), porque são executados como arquivos reais por outros processos. Os executáveis não são assinados, então o Windows SmartScreen avisa na primeira execução.

Pré-requisitos: Node.js 22.18+ (os testes rodam o TypeScript da interface direto) e pelo menos um CLI instalado e logado:

```powershell
irm https://claude.ai/install.ps1 | iex      # Claude Code; depois rode `claude` e faça /login
npm install -g @openai/codex                  # Codex; depois `codex login` (entre com o ChatGPT)
npm install -g @google/gemini-cli             # Gemini; depois rode `gemini` e escolha "Login with Google"
```

### Linux

Funciona no Linux (x64; testado no Ubuntu 24.04). Pré-requisitos: Node.js 22.18+ e as ferramentas de compilação, porque no Linux o `npm install` compila o `node-pty` (o pacote só traz binários prontos para Windows e macOS). As bibliotecas do Electron já vêm em qualquer desktop:

```bash
sudo apt install build-essential python3          # Debian/Ubuntu (Fedora: sudo dnf install gcc-c++ make python3)
npm install
npm start
```

CLIs no Linux:

```bash
curl -fsSL https://claude.ai/install.sh | bash   # Claude Code; depois rode `claude` e faça /login
npm install -g @openai/codex                     # Codex; depois `codex login`
npm install -g @google/gemini-cli                # Gemini; depois rode `gemini`
```

Gerar os pacotes (rode **no Linux**: o `node-pty` compilado na instalação é o que vai no pacote; não dá para gerar o pacote Linux a partir do Windows):

```bash
npm run dist:linux       # release/meu-workspace-x.y.z-x86_64.AppImage + release/meu-workspace_x.y.z_amd64.deb
npm run dist:linux:dir   # só a pasta release/linux-unpacked (mais rápido para testar)
```

- **.deb**: `sudo apt install ./release/meu-workspace_*.deb`. Instala em `/opt/Meu Workspace`, cria o atalho no menu (categoria Desenvolvimento) e o perfil do AppArmor que o sandbox do Chromium precisa no Ubuntu 24.04+.
- **AppImage**: `chmod +x` e execute. Precisa da FUSE 2 (`sudo apt install libfuse2t64`, ou `libfuse2` no Ubuntu 22.04). Sem ela, rode com `--appimage-extract-and-run`. Se o Ubuntu 24.04+ recusar o sandbox do Chromium (erro de `chrome-sandbox`/user namespaces), use o .deb ou rode com `--no-sandbox`.
- Aberto pelo menu do desktop, o app não herda o `PATH` do terminal. Por isso ele lê o `PATH` do seu shell de login (`$SHELL -ilc`), e os CLIs instalados em `~/.local/bin`, nvm, volta etc. são encontrados. Se mesmo assim algum CLI não aparecer, informe o caminho em Configurações.
- O terminal integrado usa o `$SHELL` (ou bash). "Abrir pasta" usa o gerenciador de arquivos padrão (`xdg-open`).
- Os pacotes não têm ícone próprio ainda (usam o do Electron); para ter um, ponha um `build/icon.png` de 512×512.

### Tecnologias da interface

| Para quê | Biblioteca |
|---|---|
| base | React 19.3.1 + TypeScript, empacotado com Vite |
| estilo e componentes | Tailwind CSS v4 + shadcn/ui (Radix), ícones lucide-react, toasts sonner |
| layout | react-resizable-panels (tamanhos salvos), react-virtuoso (listas longas) |
| chat | assistant-ui, react-markdown + remark-gfm, realce com Shiki |
| editor e terminal | Monaco (@monaco-editor/react), xterm.js + node-pty |
| paleta de comandos | cmdk |
| estado | Zustand |
| gráficos | Recharts |
| formulários do agente | OpenUI Lang, renderizador oficial |

O processo principal do Electron (`src/main`) continua em JavaScript (CommonJS), sem etapa de build.

No topo da barra lateral, o menu **Agentes** lista o que foi detectado: cada CLI com versão e plano, "não instalado" ou "não logado", e os agentes de API. O botão fica quieto enquanto está tudo certo e só ganha uma marca quando algo pede atenção (seta amarela = atualização disponível, ponto amarelo = CLI não logado, ponto vermelho = nenhum agente disponível). Escolha um CLI no menu para ver versão, caminho, conta e para definir um caminho manual do executável.

## O que aparece na tela

**Chat (centro)**
- Raciocínio do modelo ao vivo, com duração e tokens estimados. No Claude o app pede `--thinking-display summarized`, senão o CLI manda só a contagem de tokens; no Codex usa os resumos de raciocínio (`summary: detailed`).
- Cada ferramenta como um card: comando, arquivo, diff da edição, saída (ao vivo no Codex), código de saída, duração e atividade de subagentes.
- Avisos inline: compactação de contexto, novas tentativas da API, troca de modelo, erros.
- Rodapé de cada turno: duração total, tempo de API, tempo até o 1º token, tempo pensando, tokens de entrada/cache/saída/raciocínio, nº de chamadas, custo equivalente de API e motivo de parada.
- Linha de status ao vivo enquanto o agente trabalha (estado, tempo, ~tokens/s). `Esc` interrompe.
- O chat acompanha o fim enquanto o texto chega. Rolar para cima (roda, touchpad, teclado ou barra) solta o acompanhamento; voltar até o fim, ou "Ir para o fim", retoma.
- **Última mensagem**, no cabeçalho do chat, leva à mensagem mais recente que você enviou e pausa o acompanhamento da saída.
- Três modos de visualização das atividades, escolhidos no cabeçalho da conversa (o botão com o ícone do modo atual abre a lista; ou na paleta, `Ctrl+K` → "Visualização"). A escolha fica salva. O modo só muda o desenho: os eventos continuam todos guardados, e trocar de modo não chama IA.
  - **Completo**: cada raciocínio, comando, leitura, edição e ferramenta como um card.
  - **Compacto**: as atividades seguidas entre duas mensagens do agente viram um bloco recolhido. O bloco mostra quantas atividades houve de cada tipo, a duração e o estado (em andamento, aguardando você, erro, interrompido, concluído) e é atualizado ao vivo. Clique para expandir.
  - **Minimalista**: só as mensagens do agente e a linha de status. Atividades internas e avisos informativos ficam ocultos.
  - Em todos os modos continuam visíveis os erros relevantes (ferramenta que falhou, erro do turno, avisos e erros), os pedidos de aprovação e as interfaces em que o agente espera uma resposta sua.
- Mensagens durante um turno:
  - **Fila** (`Enter`): a mensagem espera o turno atual terminar e sai sozinha, uma por turno, na ordem. A fila fica acima da caixa de texto: dá para editar (clique no texto), remover, reordenar (arrastar ou setas) e enviar uma agora. Se o turno for interrompido (`Esc`) ou falhar, a fila pausa até você clicar em "Retomar". Ela é salva com a sessão.
  - **Enviar agora** (`Ctrl+Enter`): a mensagem entra no turno em andamento, sem cancelá-lo; o agente a vê no próximo passo. No Codex usa o `turn/steer` nativo do app-server. No Claude a mensagem é escrita no stdin do CLI durante o turno, e ele a entrega ao modelo junto com o próximo resultado de ferramenta (se o turno não chamar mais nenhuma ferramenta, ela vira um turno logo em seguida). Nos agentes de API a mensagem entra na fila de steering do pi e chega ao modelo depois das chamadas de ferramenta em andamento. O Gemini não tem um mecanismo nativo exposto para isso: lá a mensagem vai para o início da fila.
  - O chat mostra o estado na própria mensagem e registra o horário em que o CLI confirma o envio. A confirmação do Claude Code pode chegar depois que a mensagem sai da fila do CLI.
  - Com o agente parado, `Enter` e `Ctrl+Enter` simplesmente enviam.
- Pedidos de aprovação aparecem acima da caixa de texto (Permitir / Sempre permitir / Negar), incluindo perguntas do agente e aprovação de plano.
- O texto digitado e ainda não enviado fica guardado por sessão, inclusive depois de fechar o app (os anexos pendentes, não).
- Em **⋯ → Continuar quando o limite reiniciar**, você pode salvar a mensagem que será enviada na retomada do Claude Code ou do Codex. Vale também para sessões que você não abriu depois de reiniciar o app; as arquivadas esperam você abri-las. O texto fica salvo por sessão e pode ser alterado em **Editar mensagem de retomada**. Com o campo vazio, o app usa a mensagem padrão.
- **Notificações:** com a janela sem foco, um pedido de aprovação ou uma pergunta do agente gera uma notificação e faz o ícone piscar na barra de tarefas; o fim de um turno só notifica. Clicar na notificação traz o app para a frente na sessão certa.

**Busca em todas as conversas (`Ctrl+Shift+F`)**
- Também pelo botão de lupa ao lado de **Nova sessão** e pela paleta (`Ctrl+K`).
- **`Ctrl+F`** na aba do chat procura **só na conversa aberta** (na página de um projeto, só nas conversas dele). Num arquivo aberto, `Ctrl+F` continua sendo o do editor. O seletor "onde" na própria busca alterna entre todas as conversas, o projeto (sem os projetos aninhados nele) e a conversa aberta.
- Procura nas sessões do app e nas criadas direto no Claude Code e no Codex, de qualquer pasta: mensagens, raciocínio, comandos e entradas das ferramentas, saídas e erros, arquivos tocados, avisos e títulos.
- Todas as palavras precisam estar no mesmo trecho (uma mensagem, ou uma chamada de ferramenta com comando e saída). Elas valem pelo começo e ignoram acentos e maiúsculas (`migra` acha "migração", mas `gração` não). Use `"aspas"` para a frase exata.
- Filtros por tipo de trecho, agente e origem (app ou só no CLI), ordenados por relevância ou data.
- Abrir um resultado leva ao ponto exato do chat: o card é expandido, a tela rola até a palavra e ela fica marcada. No modo Minimalista, a mensagem aberta aparece como no Compacto.
- Conversas marcadas "só no CLI" são importadas ao abrir (o mesmo que **continuar →** na página do projeto; se estiver em uso, abre uma cópia).
- **Local e sem IA:** o índice é um SQLite FTS5 em `search-index.sqlite`, montado numa thread separada. Nada é enviado a modelo algum, e os dados dos CLIs só são lidos. Ele é atualizado quando a busca é aberta: a primeira vez lê todo o histórico (os resultados vão aparecendo), as seguintes só o que mudou. Pode ser apagado com o app fechado; é reconstruído.
- Limites: textos muito longos são indexados só pelo começo e pelo fim (saídas acima de 16 mil caracteres, por exemplo). Numa sessão já importada vale o que está no chat do app, então o trecho antigo que ficou fora da importação não aparece. Sessões do Gemini criadas fora do app não são lidas.

**Painel da direita** (`Ctrl+I` esconde; a aba escolhida fica salva): tudo que é da sessão ou do projeto aberto. A barra lateral, à esquerda, é o workspace inteiro (projetos, **Atividade** e **Tarefas**).

Aba **Trabalho** (padrão): o que importa no dia a dia. Bloco sem conteúdo não aparece.
- **Estado**: o que o agente está fazendo, há quanto tempo, e o botão de interromper. Embaixo, uma linha para cada problema: servidor MCP que falhou ou CLI em versão não validada.
- **Plano**: os passos do agente (TodoWrite do Claude, plano do Codex) e o progresso.
- **Alterações**: o que o **git** reporta como não commitado, agrupado por pasta, com o tamanho de cada mudança. Recolhido, o bloco mostra um resumo: a branch (e o worktree, quando a pasta é um worktree ligado), o total de arquivos e linhas, e quantos foram modificados, criados, removidos, renomeados ou estão em conflito. Conflitos vêm no topo; lock files, builds e dependências ficam num grupo fechado, fora do total. Numa subpasta aparece só ela, com opção de ver o repositório todo. Passando o mouse: ver diff, abrir arquivo, copiar caminho e **citar no chat**. **Descartar alterações** (↶ no cabeçalho do bloco) volta os arquivos ao último commit: o diálogo lista o que volta e, à parte, os arquivos novos (dá para mantê-los), e avisa se um agente está trabalhando no repositório ou se algum desses arquivos tem alterações não salvas no editor. Nada se perde: as alterações vão para o stash do git, e o toast traz **"Desfazer"**, que devolve também o que estava preparado para commit (depois, `git stash pop`). Numa subpasta vale só para ela (e para o outro lado de um arquivo movido para dentro ou para fora dela), a menos que o repositório todo esteja à mostra. Fora de um repositório git o bloco não aparece.
  - Lido ao abrir a sessão, ao fim de cada turno, quando a janela volta ao foco e no botão ⟳. Não há observador de arquivos.
  - **Somente leitura**: o app não altera o índice, os arquivos nem o histórico, e tudo é local (não gasta tokens). O git mostra tudo que está pendente na pasta, não só o que a sessão atual fez.
  - Clicar num arquivo abre a aba **Diff** no centro (último commit → pasta de trabalho), lado a lado ou unificada, com setas para o arquivo anterior e o próximo. Os finais de linha são comparados como LF.
- **Rodando**: tarefas em background, com ver saída e parar; as encerradas ficam a um clique. Recolhido, o bloco mostra quantas estão em cada situação e as que estão rodando, com o tempo (sem nenhuma rodando, a última que encerrou).
- **Rodapé**: contexto e limites da assinatura em barras (amarelas a partir de 70%, vermelhas a partir de 90%), com o tempo até reiniciar. Um clique abre a seção em Detalhes.

Aba **Arquivos**: o explorador da pasta da sessão aberta (ou do projeto selecionado), com o caminho `projeto/subpasta` no topo, atualizar e abrir no Explorer. As pastas abertas continuam abertas ao trocar de aba.

Aba **Detalhes** (o inspetor): toda a telemetria da sessão.
- **Agora**: estado atual (pensando, escrevendo, usando ferramenta, aguardando você…) com cronômetro.
- **Gráficos**: ocupação da janela de contexto ao longo da sessão e tokens por turno (entrada, cache lido/gravado, saída, raciocínio) na mesma escala para os três CLIs. No Codex, o uso de cada turno é o quanto os totais da thread cresceram durante ele.
- **Janela de contexto**: usado / máximo e percentual, ao vivo a cada requisição. No Claude, detalha por categoria (system prompt, ferramentas, MCP, skills, memória, mensagens, reserva de autocompactação, espaço livre), via a mesma fonte do `/context`.
- **Tokens**: total da sessão em número completo e, em tabela, última requisição, último turno e sessão (entrada, cache lido, cache gravado, saída, raciocínio) e custo equivalente de API. No Claude e no Codex o total da sessão vem dos contadores do próprio CLI, com os subagentes nativos, e continua certo ao retomar (`src/main/token-ledger.js`); "≥" indica que turnos antigos podem não ter sido contados por inteiro. Sessões delegadas têm o próprio total. Na assinatura você não paga por token; o valor serve como medida de consumo.
- **Limites da assinatura**: janela de 5 h e semanal (e por modelo, quando o plano tem), com % usado e quando reinicia. Claude via `get_usage` e `rate_limit_event`; Codex via `account/rateLimits`.
- **Diff do turno** (Codex), **execução de ferramentas**, **dados da sessão** (modelo, IDs, versão do CLI, conta, servidores MCP e estado, ferramentas disponíveis) e **linha do tempo** de tudo que aconteceu.

**Gaveta inferior (`Ctrl+J`)**
- **Eventos brutos**: cada linha JSON trocada com o CLI (← entrada, → saída, ! stderr), com filtro, pausa e expansão formatada. A lista acompanha o final, a menos que você role para cima.
- **Logs**: stderr, hooks, servidores MCP e o comando exato usado para iniciar o CLI.
- **Terminal** (``Ctrl+` `` abre a gaveta no terminal e foca; de novo, volta ao que a gaveta mostrava, ou a fecha se estava fechada): shells reais (PowerShell 7 quando instalado) via node-pty, em abas com o tipo de shell (a pasta aparece ao passar o mouse), abertos na pasta da sessão ou do projeto pelo **+**. Continuam rodando com a gaveta fechada ou em outra aba.
  - **Terminais por projeto:** a gaveta mostra as abas do projeto selecionado e lembra qual estava ativa. Cada terminal pertence ao projeto em que foi criado, mesmo que o shell trabalhe em outra pasta. O menu **Terminais**, na barra lateral, reúne todos os terminais e leva você ao projeto ao escolher um. Os terminais criados sem projeto aparecem juntos em **Sem projeto**.
  - Copiar: `Ctrl+Shift+C` (ou `Ctrl+C` com texto selecionado). Colar: `Ctrl+V`. O botão direito copia a seleção ou, sem seleção, cola.
  - Com o foco no terminal, só `Ctrl+J`, ``Ctrl+` ``, `Ctrl+K` e `Ctrl+Shift+F` vão para o app; as outras teclas (inclusive `Esc`) vão para o shell.
  - O atalho pode ser trocado em Configurações → Atalhos ("Abrir ou fechar o terminal").
- Tudo também vai para um arquivo `.jsonl` por sessão (botão "arquivo de log").

**IDE**
- Explorador de arquivos da pasta da sessão (aba **Arquivos** do painel da direita), editor Monaco com abas e `Ctrl+S`. O Monaco só carrega quando o primeiro arquivo abre.
- Arquivos `.md` têm os modos **Código** e **Visualizar** (botão na barra do editor ou `Ctrl+Shift+V`), com o documento formatado, inclusive o que ainda não foi salvo. Links e imagens valem a partir da pasta do arquivo, o frontmatter vira um bloco de propriedades e o HTML embutido não é exibido. O app lembra o último modo; um link para uma linha abre em Código.
- Imagens abertas no editor ou na conversa (as lidas ou geradas pelo agente e as anexadas) têm **Pincel** (cores, espessura, desfazer com `Ctrl+Z`) e **Copiar**, que põe a imagem com os traços na área de transferência para colar no chat com `Ctrl+V`. É só para anotações do momento: o arquivo não muda e os traços somem ao fechar a imagem.
- Arquivos que o agente edita, ou que mudam no disco, são recarregados automaticamente, mantendo o desfazer e o cursor. Se você tiver alterações não salvas, o arquivo não é recarregado, e salvar por cima do que mudou no disco pede confirmação.
- O arquivo é salvo na codificação em que foi aberto: UTF-8, UTF-8 com BOM ou Windows-1252 (o que não é UTF-8 válido). A barra do editor mostra a codificação quando não é UTF-8.
- Fechar a janela com arquivos ou notas da base não salvos pede confirmação e lista os nomes.
- **Paleta de comandos (`Ctrl+K`)**: sessões, projetos, nova sessão por CLI, painéis, MCP, Remote Control, atualizar contexto e limites. A busca ignora acentos e maiúsculas.

## Temas

O app tem tema **escuro** (o padrão) e **claro**, além da opção **Sistema**, que acompanha o sistema operacional. Escolha o tema em **Configurações → Aparência**. A troca é imediata e fica salva.

Para mexer nas cores:
- **Todas as cores ficam em `src/renderer/src/theme/tokens.css`**, com os mesmos tokens em `:root` (claro) e `.dark` (escuro). Componentes usam os tokens (`bg-surface-1`, `text-warn`, `var(--code)`), nunca valores literais.
- Para um token novo virar classe do Tailwind, mapeie-o em `globals.css` (`@theme inline`). Monaco e xterm leem os mesmos tokens em tempo de execução, por isso os valores são hexadecimais.
- O processo principal (`src/main/theme.js`) aplica a preferência ao `nativeTheme` do Electron; a interface só segue `prefers-color-scheme`.
- `test/theme.test.mjs` falha se um tema ficar sem algum token, se um componente tiver cor literal ou se o texto do tema claro perder contraste (WCAG AA).

## Atalhos

| Atalho | Ação |
|---|---|
| `Ctrl+K` | paleta de comandos |
| `Ctrl+N` | nova sessão |
| `Ctrl+Shift+F` | buscar em todas as conversas |
| `Ctrl+F` | buscar na conversa aberta (ou no projeto) |
| `Enter` | enviar (enfileirar, se o agente estiver trabalhando) |
| `Ctrl+Enter` | enviar agora, redirecionando o turno em andamento sem cancelá-lo (Codex) |
| `Shift+Enter` | nova linha |
| `/` | comandos do Claude (skills, `/compact`, …) |
| `Esc` | interromper o turno |
| `Ctrl+J` | eventos brutos e logs |
| ``Ctrl+` `` | terminal |
| `Ctrl+B` / `Ctrl+I` | esconder barra lateral / painel da direita |
| `Ctrl+S` / `Ctrl+W` | salvar / fechar arquivo |
| `Ctrl+Shift+V` | num `.md`, alternar entre código e visualização |

## Modos de permissão

| Modo no app | Claude | Codex | Gemini |
|---|---|---|---|
| Perguntar sempre | padrão do CLI | `untrusted` + `workspace-write` | `default` |
| Aceitar edições | `acceptEdits` | `on-request` + `workspace-write` | `auto_edit` |
| Modo plano | `plan` | `on-request` + `read-only` | `plan` |
| Automático | `auto` | `on-request` + `workspace-write` | `auto_edit` |
| Sem restrições ⚠ | `--dangerously-skip-permissions` | `never` + `danger-full-access` | `yolo` |

Agentes de API seguem o mesmo seletor: leitura (`read`, `ls`, `find`, `grep`) e o `codemode` sempre liberados — cada chamada que um script do `codemode` faz passa pela mesma regra; edições (`write`, `edit`) pedem permissão em "Perguntar sempre" e são liberadas em "Aceitar edições", exceto fora da pasta da sessão, onde sempre perguntam; comandos (`bash`) pedem permissão nos dois; "Modo plano" bloqueia edições, comandos e ferramentas MCP que não se declaram somente leitura; "Automático" e "Sem restrições" liberam tudo, com uma exceção fixa: em qualquer modo, um comando que apaga algo fora da pasta da sessão (raiz de unidade como `/e` ou `E:\`, pasta do usuário, `..` que sai do projeto, `cd` para fora antes de apagar, ou um caminho numa variável como `rm -rf "$DIR/"`) é recusado sem perguntar nada, e o motivo volta ao modelo, que corrige o comando (`src/main/providers/api/delete-guard.mjs`). Vale para `rm`, `rmdir`, `rd`, `del`, `Remove-Item`, `find -delete`, `git clean` e `fs.rmSync`/`shutil.rmtree` em código inline; apagar dentro do projeto e na pasta temporária continua livre. Não é um sandbox: um script salvo em arquivo e executado depois passa por fora da regra. As ferramentas dos servidores MCP do app (`ask_user`, `kb`, `agents`) já vêm autorizadas. O botão "Sempre permitir … nesta sessão" libera aquela ferramenta até o processo do pi reiniciar (fechar o app, trocar o modelo); para edições, só dentro da pasta da sessão.

## Modo de execução de ferramentas (Claude Code, Codex e API)

Tudo nesta seção foi observado nas versões de [Versões validadas](#versões-validadas-dos-clis); com outra versão instalada o app avisa.

Seletor com o ícone de chave inglesa (🔧) na barra da caixa de texto. A preferência fica salva por provedor, e cada sessão nova começa com ela, a menos que "Nova sessão" ou um [perfil](#perfis-de-sessão) peça outro modo. O modo **efetivo**, observado no próprio CLI, aparece ao lado só quando diz algo a mais que o pedido ("auto → híbrido", ou em amarelo quando difere do que foi pedido); ele está sempre no tooltip. Os detalhes ficam no inspetor, seção "Execução de ferramentas": o que foi pedido, o que foi previsto, por que mudou, o mecanismo nativo e as métricas. O seletor só mostra os modos que o agente e o modelo aceitam, e usa só mecanismos nativos dos CLIs.

| Modo | Claude Code | Codex | API |
|---|---|---|---|
| Automático | nada é passado. Em modo `-p` o CLI fica com chamadas diretas | nada é passado: vale o `tool_mode` do modelo no catálogo (`models_cache.json`) | sem `codemode`: chamadas diretas |
| Direto | `--settings {"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"0"}}` | `-c features.code_mode=false -c features.code_mode_only=false`, só para modelos que não são `code_mode_only` | idem Automático (sem `codemode`) |
| Code Mode (híbrido) | **não existe**: com Code Mode ligado, as ferramentas não-MCP saem do nível superior | `features.code_mode=true` (modelos `code_mode`/`direct`) | ferramenta `codemode` do pi (JavaScript num sandbox QuickJS) ao lado das diretas |
| Somente Code Mode | `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` via `--settings` (ferramenta `REPL`). Só para modelos 5.5+ ou Fable/Mythos 5.2+ | `features.code_mode` + `features.code_mode_only` (ferramenta `exec`, JavaScript num isolate V8) | só a ferramenta `codemode`: leitura, escrita, `bash` e MCP são chamados de dentro do script |

O que foi constatado nesta máquina:

- **Codex.** Todos os modelos do catálogo atual declaram `tool_mode = code_mode_only`. Nos testes, nenhuma combinação das feature flags mudou as ferramentas expostas. Por isso, para esses modelos, Direto e Híbrido não aparecem, e o modo efetivo é sempre "Somente Code Mode". Para modelos que declarem outro `tool_mode`, as flags são aplicadas e o modo efetivo vem da observação.
- **Codex: como o modo efetivo e o agrupamento são obtidos.** O modo efetivo vem das ferramentas que o modelo recebeu (`additional_tools`). As threads novas são abertas com `experimentalRawEvents`: cada célula `exec` (com o JavaScript) aparece como uma "Execução programática" que agrupa as chamadas feitas por ela. O app-server só aceita isso em `thread/start`. Numa thread retomada, o modo efetivo vem do arquivo de rollout e o agrupamento fica indisponível. Mudar o modo numa sessão existente reinicia o app-server e retoma a thread.
- **Claude Code: o modo pertence à sessão.** O app retoma uma sessão de Code Mode sempre com ele (sem isso o CLI a passa para as ferramentas comuns, sem volta). Retomar uma sessão direta pedindo Code Mode mantém a sessão direta. Por isso, numa sessão que já começou, o seletor muda só a preferência para as próximas sessões, e o inspetor avisa.
- **Claude Code: como o modo efetivo e o agrupamento são obtidos.** O modo efetivo vem do registro `repl-mode` do transcript do CLI e das chamadas virtuais `toolu_cc_*`. O stream não mostra a chamada `REPL`. Ao vivo, as chamadas são agrupadas pela requisição do modelo que chamou o REPL. No fim do turno, o transcript dá o vínculo exato (`ranByToolUseId`), o código e a duração de cada execução.
- **Claude Code: tentativas recusadas.** No Code Mode, o modelo às vezes tenta uma ferramenta direta e o CLI recusa ("Read is only available inside REPL"). Essas tentativas contam como chamadas diretas.
- **API.** O modo é aplicado ao processo do pi pela extensão `codemode` (`@earendil-works/pi-codemode`), ligada pelo app ao iniciar o processo (`src/main/tool-modes/api.js`, `src/main/providers/api/pi-host.mjs`). O script JavaScript do modelo roda num sandbox QuickJS, sem `require`, sistema de arquivos ou rede, e só age por `await tools.<ferramenta>(...)`: as ferramentas da sessão, inclusive as dos servidores MCP (`tools.mcp__agents__status({})`). Cada chamada passa pelo mesmo controle de permissão das chamadas diretas e chega do pi com o id do script (`parentToolCallId`), então aparece como cartão filho da execução. O retorno do script é o que volta à conversa — o meio exploratório (loops, filtros) fica fora do contexto. Padrão: direto. Mudar o modo numa sessão reinicia o processo do pi, que retoma a conversa com as ferramentas do modo novo.

Métricas por sessão e por modo efetivo, guardadas nos metadados da sessão:

- turnos e duração;
- requisições ao modelo;
- tokens de entrada nova, cache lido e gravado, e saída;
- chamadas diretas e programáticas;
- execuções programáticas e o tempo gasto nelas;
- variação da cota da assinatura.

O inspetor também soma todas as sessões por provedor × modo, para comparar.

Limites dessas métricas:

- A cota é um número da conta: entra a subida observada durante os turnos (e até 20 s depois), inclusive o uso simultâneo de outras sessões ou clientes.
- O uso estimado por thread do Codex (`account/usage/read`) volta vazio nesta conta. Por isso ele não aparece.

## Perfis de sessão

Um perfil guarda as escolhas de uma sessão nova — modelo, esforço de raciocínio, permissões, modo das ferramentas (Claude Code e Codex) e Remote Control (Claude) — para um CLI ou um agente de API. Nenhum perfil vem criado.

- **Criar:** em "Nova sessão", ajuste as opções e use "Salvar como perfil"; ou abra "Perfis de sessão" (`Ctrl+K`, "Gerenciar perfis" no diálogo ou "Criar perfis de sessão…" na página do projeto). A lista vazia oferece dois exemplos editáveis: **Low** (Claude Sonnet, esforço medium, Automático, Somente Code Mode) e **Médio** (Claude Opus 5.5, esforço medium, Automático).
- **Usar:** os perfis do agente escolhido aparecem em "Nova sessão" como botões; a paleta tem "Nova sessão: <perfil>" e a página do projeto, um atalho por perfil. Todos abrem o diálogo já preenchido, e qualquer campo ainda pode ser mudado antes de criar.
- **Padrão:** a estrela marca um perfil padrão por CLI ou agente de API, que vem aplicado sempre que "Nova sessão" abre nele.
- **Ordenar:** use as setas de cada perfil em **Perfis de sessão**. A ordem é salva dentro do agente e aparece também nos atalhos de nova sessão.
- **Modelo:** além dos apelidos do CLI, dá para escolher ou digitar o nome completo ("Outro modelo…").
- O modo das ferramentas de um perfil vale só para a sessão criada com ele: a preferência do seletor na caixa de texto não muda. O Claude Code só aceita Code Mode a partir do Claude 5.5 (Fable/Mythos 5.2), e o diálogo avisa quando a combinação pode não valer.

Os perfis ficam em `settings.json` (`sessionProfiles`). Mudar ou excluir um perfil não altera sessões já criadas.

## Sessões em worktree do git

Quando a pasta escolhida em "Nova sessão" está num repositório git, o diálogo oferece **"Trabalhar num worktree do git"**. A sessão passa a trabalhar numa cópia própria do repositório, numa branch própria. Assim ela não mexe nos arquivos da pasta principal nem nos de outras sessões.

- **Branch:** sugerida como `<agente>/AAAAMMDD-HHMM` e editável. Um nome novo cria a branch a partir da branch atual ou de outra escolhida em "A partir de". O nome de uma branch existente faz o worktree usá-la. Uma branch já aberta em outro worktree é recusada.
- **Pasta:** fica ao lado do repositório, em `<repositório>.worktrees/<branch>` (a `/` da branch vira `-`). Fora do repositório, para que testes, watchers e builds da pasta principal não vejam uma segunda cópia do código. No mesmo disco, para o checkout ser rápido. Se a sessão foi aberta numa subpasta, ela trabalha na mesma subpasta dentro do worktree.
- **Projeto:** a sessão continua agrupada no projeto da pasta de onde foi criada. Na lateral e na página do projeto ela mostra `⎇ <branch>`. O painel "Trabalho" mostra as alterações do worktree.
- **Apagar:** "Excluir sessão" mantém o worktree no disco. **"Excluir sessão e worktree…"** (menu da sessão) para o CLI e os terminais abertos na pasta, roda `git worktree remove` e apaga a pasta. A branch e os commits feitos nela continuam no repositório. Se houver arquivos não commitados, o app pede uma segunda confirmação antes de parar qualquer coisa e descartá-los.
- O repositório precisa ter pelo menos um commit. Submódulos e arquivos fora do git (`.env`, `node_modules`) não são copiados para o worktree.

## Sessões sem projeto

Em **Nova sessão**, escolha **Sem projeto** (ou deixe a pasta em branco). A sessão aparece no grupo "Sem projeto" e trabalha numa pasta própria, criada vazia em `no-project/<id>` dentro da pasta de dados do app. Ao excluir a sessão, a pasta só é apagada se estiver vazia; arquivos que o agente criou ficam lá.

## Delegação entre agentes

Uma sessão nova começa sem nenhum alvo de delegação: marque personas, agentes ou perfis em **Delegação**, ao criar a sessão ou depois. Uma sessão do Claude, do Codex ou de um agente de API pode pôr outros agentes para trabalhar: ela delega uma tarefa ao Claude, ao Codex, ao Gemini **ou a um agente de API configurado** (`agent: "api"` ou `"api:<agente>"`), segue com o que estava fazendo e recebe o relatório quando ele termina. O app injeta nessas sessões o servidor MCP `agents` (`src/main/mcp/agents-mcp.js`), com as ferramentas já autorizadas; quem decide e acompanha tudo é o processo principal (`src/main/orchestrator.js`). As sessões **via API** delegam do mesmo jeito — inclusive para outras sessões de API — pelo mesmo servidor MCP `agents`, que o pi conecta com a extensão `@earendil-works/pi-mcp`.

- **Ferramentas:** `delegate` (agente, tarefa, título, modelo e esforço opcionais, pasta compartilhada ou worktree), `message` (fala com um agente delegado), `status` (lista ou detalhe de um deles, com o último relatório), `stop` e `models`. A ferramenta responde na hora; o relatório chega depois, sozinho, como uma mensagem que começa com `[agent <tarefa> · <agente> · <estado>]`. O agente não precisa ficar consultando.
- **Modelos:** `models` devolve os modelos e os níveis de esforço que cada CLI oferece à sua conta. A lista vem do próprio CLI: a que cada sessão informa ao iniciar ou, se nenhuma sessão daquele CLI rodou ainda, uma consulta rápida que não cria conversa nem gasta tokens (`src/main/model-catalog.js`; a última lista fica em `agent-models.json`). `delegate` confere o modelo e o esforço pedidos contra essa lista e recusa na hora um nome que não existe, sugerindo os mais parecidos (`6.2-terra` → `gpt-6.1-terra`) e apontando `models` para a lista completa. Sem `model`, vale o padrão do CLI. Para agentes de API, `models` mostra o modelo padrão configurado (e os ids que sessões daquele agente informaram); `delegate` aceita o id como dado — um endpoint serve os ids que serve, e um erro real aparece no primeiro turno do trabalhador.
- **Cada agente delegado é uma sessão normal:** aparece na barra lateral com um ícone de robô, logo abaixo da sessão que o criou, e pode ser aberto, acompanhado e parado como qualquer outra. Ele começa na mesma pasta e com o mesmo modo de permissão da sessão que delegou, e pede aprovações a você do mesmo jeito.
- **Relatório:** é a última mensagem do agente no turno, sem ferramenta especial. Se a sessão que delegou estiver livre, o relatório abre um turno novo; se estiver trabalhando, entra no turno em andamento (Claude e Codex); senão espera o turno acabar. Relatórios que terminam juntos chegam numa mensagem só, e cada um é cortado em 6.000 caracteres (`status` traz o texto inteiro). No chat, essas mensagens não se parecem com as suas: ficam à esquerda, num cartão com o ícone de robô, o agente, o título da tarefa, o estado (Concluído, Falhou, Aguardando você…) e o relatório em Markdown (os longos começam recolhidos); **abrir a sessão** leva ao agente de origem. Na sessão do agente delegado, a tarefa e as mensagens de quem o criou aparecem do mesmo jeito, como "Do agente coordenador".
- **Conversa continuada:** `message` para um agente que já terminou o retoma com todo o contexto da conversa dele, e gera outro relatório. O agente delegado só tem `message` para falar com quem o criou (por exemplo, uma pergunta sem a qual não consegue seguir); ele não pode delegar a outros.
- **Painel Trabalho:** a seção **"Agentes delegados"** lista os agentes da sessão aberta, com agente, modelo, estado, tempo e a branch do worktree, além dos botões **Abrir** e **Parar**. Na sessão de um agente delegado, a seção mostra quem a criou. Parar pelo app avisa a sessão que delegou ("stopped by the user"); um `stop` pedido por ela não gera aviso.
- **Bloqueios:** um agente que espera sua aprovação ou resposta há mais de 60 s gera um aviso para a sessão que delegou (uma vez por espera). Um turno recusado pelo limite da assinatura vira o estado "Limite de uso atingido", com o horário em que o limite volta.
- **Limite e cota:** cada sessão pode ter até 3 agentes delegados trabalhando ao mesmo tempo; além disso, `delegate` é recusado com a lista dos que estão ativos. O número (1 a 8) e a própria delegação ficam em **Configurações → Agentes**. Cada agente delegado consome a cota da assinatura do provedor dele, como uma sessão aberta por você.
- **Worktree:** com `workspace: "worktree"`, o agente trabalha numa cópia própria do repositório, na branch `agents/<título>-<tarefa>` (ver [Sessões em worktree do git](#sessões-em-worktree-do-git)). Serve para dois agentes editarem os mesmos arquivos em paralelo; o padrão é a pasta compartilhada.
- **Fechar e abrir o app:** agentes que estavam trabalhando ficam "Interrompidos" e nenhum CLI é iniciado sozinho. Quando você abre a sessão que delegou, ela recebe numa mensagem só o aviso das interrupções e os relatórios que ainda não tinha recebido. O processo de um agente que terminou é encerrado 10 min depois do relatório entregue e volta com a próxima mensagem.
- O Gemini pode ser delegado, mas não delega nem fala com quem o criou (ele não recebe servidores MCP no modo headless). Uma sessão de API **trabalhadora** (delegada por um CLI ou por outra sessão de API) só recebe `message` ao coordenador, como os demais trabalhadores; em modo plano, `delegate` é negado. Os subagentes nativos dos CLIs (seção "Subagentes" do painel) continuam como antes.

### Conectar sessões existentes

Em **⋯ → Conectar sessão…**, escolha uma conversa do Claude Code, Codex ou de um agente de API aberta por você. O vínculo aparece em **Trabalho → Sessões conectadas** nas duas conversas. Ele fica salvo até você desconectar e funciona com sessões de projetos diferentes.

Na barra lateral, você também pode arrastar uma sessão sobre outra. Quando aparecer **Conectar** no destino, solte e confirme no diálogo.

Peça ao agente para consultar a conversa pelo título. O agente pode listar suas conexões com `connected_sessions` e enviar perguntas, respostas ou informações com `send_to_session`. Se o destino estiver livre, a mensagem inicia um turno. Se estiver trabalhando, ela entra no turno em andamento (*steer*), sem interrompê-lo; quando o CLI não aceita isso (sessão manual, ou um turno de revisão ou compactação do Codex), fica **Na fila** até o turno terminar. Os cartões mostram a origem ou o destino e relacionam cada resposta à consulta. **Desconectar** cancela os envios que ainda estão na fila. Cada sessão usa seu próprio histórico, permissões e cota.

## Agentes de API

Além dos CLIs, o app roda agentes que chamam a API do modelo direto, com chave. Essas sessões rodam no **pi** (`@earendil-works/pi-coding-agent`), um harness de agente de programação: o loop do agente, as ferramentas, a compactação de contexto, o Code Mode e o cliente MCP são os dele. Claude Code e Codex continuam com os CLIs oficiais.

| Tipo | Como o pi fala com a API | Chave |
|---|---|---|
| OpenAI | URL oficial: o provedor `openai` embutido do pi, com o catálogo dele (janela de contexto, preço, raciocínio). Outra URL — qualquer servidor compatível (OpenRouter, LM Studio, Groq…): `POST /chat/completions` (stream) | obrigatória |
| Anthropic | URL oficial: o provedor `anthropic` embutido do pi. Outra URL (um proxy): `POST /v1/messages` (stream) | obrigatória |
| Ollama | endpoint compatível com OpenAI do Ollama (`http://localhost:11434/v1`); a lista de modelos vem de `/api/tags` e a janela de contexto de `/api/show` | opcional |

- **Criar:** menu **Agentes** no topo da barra lateral ("Adicionar agente de API…"), cartão "Agentes de API" na tela inicial, "Novo agente de API" no diálogo de nova sessão, ou `Ctrl+K` → "Agentes de API". Cada agente tem nome, tipo, URL (opcional), chave, modelo padrão, contexto declarado (opcional) e instruções próprias. O botão "Testar e listar modelos" confere a conexão e lista os modelos disponíveis.
- As **chaves de API** ficam criptografadas pelo `safeStorage` do Electron (DPAPI no Windows, Keychain no macOS e libsecret no Linux). O processo principal as lê e passa cada chave ao pi por um canal IPC separado. O pi mantém a chave em memória, fora dos arquivos de configuração, do ambiente dos subprocessos e do protocolo exibido nos eventos brutos. Sem cofre disponível, o app avisa que a chave fica em texto puro.
- **Como funciona:** cada sessão inicia um processo do pi — o próprio executável do app rodando como Node (`src/main/providers/api/pi-host.mjs`) — e o conduz pelo protocolo RPC do pi (JSONL no stdin/stdout). Os eventos do pi viram os eventos do app (`src/main/providers/api/index.js`), então chat, inspetor, eventos brutos e logs funcionam como nas sessões dos CLIs. Ferramentas na pasta da sessão: `read`, `write`, `edit`, `ls`, `find`, `grep` e `bash` (no Windows, o `bash` usa o Git Bash; sem ele instalado, os comandos falham), mais o `codemode` conforme o [modo de execução de ferramentas](#modo-de-execução-de-ferramentas-claude-code-codex-e-api). As permissões são decididas por uma extensão do app dentro do processo do pi, que pergunta a você pela interface. Um `AGENTS.md` ou `CLAUDE.md` da pasta entra no prompt (comportamento do pi). Recursos de projeto do pi (pasta `.pi/` com extensões, skills e configurações) não são carregados, e a configuração do pi do usuário (`~/.pi`) não é usada: tudo fica em `pi\` nos dados do app.
- **Servidores MCP:** o pi recebe os servidores do próprio app pela extensão `@earendil-works/pi-mcp`: `workspace_ui` (perguntas a você na interface), `kb` (base de conhecimento, quando ligada) e, com a delegação ligada, `agents` — veja [Delegação entre agentes](#delegação-entre-agentes). As ferramentas desses servidores já vêm autorizadas. Servidores MCP do usuário não entram.
- **Busca na web:** agentes de API, inclusive os delegados, recebem o servidor `free_search` com as ferramentas `search` e `fetch`. Peça ao agente para buscar um assunto ou ler uma página pública. O app precisa encontrar `uvx` no PATH e baixa o pacote `free-search-mcp==0.18.2` na primeira inicialização, sem exigir chave de busca. As chamadas seguem o modo de permissão da sessão. Se instalar o `uv` com o app aberto, reinicie o app. Para desligar a busca, defina `"apiWebSearch": false` no `settings.json` do perfil e reinicie o app.
- **Transparência:** cada comando e evento do protocolo do pi aparece em Eventos brutos (imagens trocadas pelo tamanho). Tokens de entrada, cache e saída vêm da API, pelo pi. O custo é o que o pi calcula pelo preço do modelo: o do catálogo do pi, ou, para um modelo que o app declara (URL própria, modelo fora do catálogo), o da tabela embutida do app (`src/main/providers/api/catalog.js`); sem preço conhecido, o custo aparece como desconhecido, e o Ollama custa zero. O uso do contexto é a estimativa do pi (a mesma que decide a compactação automática).
- **Contexto declarado:** a janela que o app declara ao pi para os modelos do agente. Em branco, ela é detectada automaticamente — o que a listagem de modelos da API anunciar (`context_length`, `max_input_tokens`), o catálogo embutido do pi nos provedores oficiais, a tabela de famílias embutida no app (`src/main/providers/api/catalog.js`) e, no Ollama, o `/api/show`; sem nenhuma dessas fontes, vale o padrão de 128k do pi. Informar um valor no campo **Contexto** do agente (número de tokens, `1M`, `128k` ou com separador de milhares) tem prioridade sobre todas elas — inclusive sobre o catálogo do pi, via `modelOverrides` — e vale para qualquer modelo do agente, inclusive trocado na sessão. Use-o quando a API não anuncia a janela (ex.: `muse-ember-1.1` = 1048576) ou para limitar a sessão abaixo do máximo do modelo. Na lista do "Testar e listar modelos", o botão **usar** preenche o campo com o valor anunciado para aquele modelo. Editar o agente reinicia as sessões dele (na próxima mensagem, se ocupado) para o novo valor valer.
- **Robustez:** o pi repete sozinho erros temporários da API (cada nova tentativa aparece como aviso no chat) e compacta a conversa quando o contexto enche. Se o processo do pi cair, a próxima mensagem o inicia de novo e retoma a conversa.
- **Mensagens no meio do turno:** `Ctrl+Enter` manda a mensagem para a fila de steering do pi; o modelo a vê depois das chamadas de ferramenta em andamento.
- O app **retoma a conversa** salva no formato do pi em `pi\sessions\<id>\` nos dados do app. Trocar o modelo ou o modo de ferramentas reinicia o pi ao fim do turno atual, se houver. Trocar o esforço muda o nível de raciocínio na hora, sem reiniciar o pi: um nível definido (baixo, médio, alto…) vai à API como `reasoning_effort` (ou o equivalente do provedor); o padrão não envia nada e vale o que o endpoint usar. Na primeira abertura de uma sessão sem histórico no pi, o app importa a conversa original de `api-conversations\<id>.json`, preservando texto, imagens, chamadas de ferramentas e seus resultados. PDFs ficam representados por um aviso de anexo no contexto migrado. O raciocínio assinado fica no histórico original.
- Não há Remote Control nem limites de assinatura nesses agentes.

## Skills dos agentes

O diálogo **Skills** (menu **Skills** no topo da barra lateral ou `Ctrl+K` → "Skills dos agentes") gerencia as skills do Claude Code, do Codex e do Gemini CLI pelo CLI do [skills.sh](https://skills.sh). O pacote `skills` vem como dependência fixa do app e roda com o Node do próprio Electron, então não precisa de Node instalado. O app não copia nem apaga pastas de skills por conta própria: toda mudança é um comando `skills`, mostrado antes de rodar e acompanhado na aba **Tarefas**. O menu mostra a pasta da biblioteca, o resultado da última sincronização e um indicador enquanto um comando roda, e tem atalhos para as skills instaladas, a busca, a biblioteca e "Sincronizar a biblioteca".

- **Instaladas:** as skills globais ou as do projeto aberto (`skills ls --json`), com a origem, os agentes e o estado (manual, alterada, faltando). Skills só de outros agentes (Cursor, Zed, Hermes…) ficam escondidas. "Verificar atualizações" roda `skills check`; dá para atualizar uma ou todas e remover. Remover tira a skill de **todos** os agentes (`-a '*'`), porque Codex e Gemini dividem a pasta `~/.agents/skills` com outros agentes.
- **Buscar e instalar:** busca no catálogo do skills.sh (`skills find`) ou lê uma origem (`dono/repo`, URL do git ou pasta local, com `skills add --list`) e instala as skills escolhidas, no escopo global ou no projeto, para os agentes marcados.
- **Biblioteca:** uma pasta sua, com uma subpasta com `SKILL.md` por skill, que vira skill global dos agentes escolhidos. Ela é sincronizada **sempre que o app abre** (dá para desligar) e pelo botão "Sincronizar agora":
  - o app roda `skills add <pasta> -g` com as skills da pasta, porque o skills **copia** skills de pasta local e o `check`/`update` as ignoram; uma edição na biblioteca chega aos agentes na sincronização seguinte;
  - as skills que vieram da biblioteca e saíram da pasta são removidas;
  - skills de outras origens não são tocadas; uma skill da biblioteca com o mesmo nome de outra já instalada é pulada e aparece como conflito;
  - se a pasta não existir (um disco desconectado, por exemplo), nada é instalado nem removido.
- **Telemetria e auditoria:** o app roda o skills com `DISABLE_TELEMETRY=1` e `DO_NOT_TRACK=1`, o que também desliga a auditoria de segurança do skills.sh. Skills são instruções e scripts de terceiros: confira o conteúdo antes de usar.
- **Sessões abertas** só veem skills novas ou removidas quando o CLI reinicia.
- **Onde ficam:** global em `~/.claude/skills` (links), `~/.agents/skills` (Codex, Gemini e a cópia canônica) e no controle `~/.agents/.skill-lock.json`; no projeto, em `.claude/skills`, `.agents/skills` e `skills-lock.json`. A versão validada do skills e o comportamento observado estão em `src/main/validated-versions.js` (`TOOLS`).

## Projetos

Um projeto é uma pasta. Toda sessão cujo diretório de trabalho é essa pasta, ou uma subpasta dela, aparece agrupada no projeto. Se houver projetos aninhados, vale a pasta mais interna. No Windows, a comparação ignora maiúsculas e minúsculas.

- **Abrir um projeto:** clique no ＋ ao lado de "Projetos" na barra lateral, ou em "Abrir pasta como projeto" na tela inicial, e escolha a pasta.
- **Ordenação:** o botão 🕒 / A↓ ao lado de "Projetos" alterna entre:
  - **atividade recente** (padrão): o projeto com a novidade mais recente de qualquer sessão vem primeiro. Contam mensagem enviada, início ou fim de turno, pedido de aprovação, pergunta do agente e erro. Abrir uma sessão não conta (os avisos que o CLI manda ao iniciar ficam de fora), e a resposta chegando também não: uma sessão trabalhando só sobe quando começa, termina ou pede algo. Cada projeto mostra há quanto tempo foi;
  - **nome**.

  Projetos fixados ficam sempre no topo, e a escolha fica salva. Dentro de cada projeto, as sessões também aparecem da mais recente para a mais antiga, pela mesma regra (a mesma da **Atividade**).
- **Barra lateral:** os projetos aparecem com as sessões aninhadas. Cada projeto mostra as sessões com atividade nas últimas 24 h; se forem menos de 3, as 3 mais recentes. A sessão aberta e as que estão trabalhando ou esperando você aparecem sempre. As outras ficam atrás da linha **＋ N sessões mais antigas**, que as mostra (e "mostrar só as recentes" recolhe de novo); o grupo "Sem projeto" segue a mesma regra. Sessões em subpastas mostram o caminho relativo (por exemplo, `↳ src/api`). O ponto indica sessão trabalhando (azul). Uma sessão que **precisa de você** (aprovação ou resposta) fica com fundo amarelo, título em negrito, ✋ e o que falta ("aprovar comando"); uma que terminou ou deu erro sem você ver fica **não lida** (fundo azul ou vermelho e a marca à direita). O cabeçalho de cada projeto soma as duas coisas (✋ amarelo e ● azul), mesmo recolhido. Uma sessão com subagentes delegados começa recolhida na árvore: seta, selo de subagentes rodando, setas do teclado ou botão direito expandem/recolhem os agentes delegados dela (a escolha é lembrada; fechar na mão vence qualquer reabertura automática). Os subagentes mais antigos dela ficam atrás de um + próprio, logo abaixo dela — não atrás do + do projeto, que mostra só as sessões mais antigas do projeto. Um projeto com subagentes (delegados ou nativos dos CLIs) começa recolhido **mesmo com uma sessão dele aberta**, e o cabeçalho mostra um selo com quantos estão rodando; clicar no nome abre a página do projeto, e expandir pela seta, pelo selo, pelas setas ←/→ ou pelo botão direito lembra a escolha. Enquanto o mouse está sobre a árvore, ou o menu de uma linha está aberto, nada muda de lugar: a reordenação por atividade espera o mouse sair, para o clique não cair numa linha que acabou de se mover. O ＋ de cada projeto cria uma sessão nele. Pelo botão direito dá para abrir a página, criar sessão, abrir no Explorer, fixar no topo ou remover.
- **Tarefas** (aba ao lado de **Atividade**; a aba escolhida fica salva): o que o próprio app executa fora das sessões, como a verificação e a instalação de atualizações dos CLIs e os comandos de skills. Cada tarefa mostra estado, cronômetro, saída ao vivo e, quando dá, um botão parar. Embaixo, as atualizações dos CLIs. Com a aba Atividade à mostra, o título "Tarefas" mostra um indicador girando enquanto algo roda e quantas atualizações estão disponíveis. Veja [Atualizações dos CLIs](#atualizações-dos-clis).
- **Atividade** (embaixo da barra lateral, no espaço redimensionável abaixo dos projetos): as 10 sessões com novidade mais recente, de todos os projetos. Novidade é início ou fim de turno, pedido de aprovação, pergunta do agente ou erro (o texto chegando durante a resposta não conta). As que precisam de você ou não foram lidas ficam destacadas como na árvore, e o cabeçalho mostra "N precisam de você" e quantas não foram lidas. A marca some ao abrir a sessão, e a sessão continua na lista. A seção está sempre lá (nada aparece de repente empurrando o resto) e, com o mouse sobre ela, as linhas não mudam de lugar: novidades entram no fim até o mouse sair. As marcas valem enquanto o app está aberto.
- **Página do projeto:** abre ao clicar no nome do projeto. Mostra nome (duplo clique renomeia) e caminho, botões de nova sessão por CLI (desativados se o CLI não estiver instalado ou logado), números (sessões, por CLI, turnos, custo equivalente de API, última atividade), a lista de sessões com busca e a seção **Arquivadas**.
- **Notas de planejamento:** no cabeçalho do projeto ou da sessão, abra **Notas** para anotar funcionalidades, correções ou outros planos. O triângulo amarelo e a contagem identificam o projeto ou a sessão que tem notas, inclusive na barra lateral. Você também pode abrir as notas pelo menu de contexto.
- **Arquivar uma sessão:** pelo botão direito na sessão, na barra lateral, ou em **Arquivar** ao passar o mouse na lista da página do projeto. Na lista da página do projeto, o botão direito numa sessão traz também **Arquivar todas as sessões mais antigas que esta** (com a contagem), que arquiva de uma vez todas as mais antigas dela — um só aviso, com desfazer para o lote todo. A sessão sai da barra lateral e vai para a seção **Arquivadas** da página do projeto (o botão **Mostrar** abre a lista), de onde dá para abrir ou **desarquivar**. Enviar uma mensagem numa sessão arquivada a desarquiva. Nada é apagado: a conversa e o histórico continuam. Sessões sem projeto não são arquivadas, porque não teriam onde aparecer.
- **Nova sessão:** já vem com a pasta do projeto atual. O diálogo tem um seletor de projeto. Se a pasta escolhida não pertencer a nenhum projeto, uma opção (marcada por padrão) cria o projeto para ela.
- **Sessões que você já tem nos CLIs:** a página do projeto lista, na seção "Sessões nos CLIs", as sessões criadas direto no Claude Code e no Codex, fora do app, para a pasta e as subpastas. Cada uma mostra título, modelo, branch, origem, número de mensagens e última atividade, com busca. Clicar em **continuar →** importa o histórico (texto, raciocínio, ferramentas com entrada e saída, compactações) para o chat. Depois o app retoma a conversa no próprio CLI (`claude --resume <id>` / `thread/resume`): novas mensagens continuam a mesma sessão.
- **Continuar em outro agente:** no menu **⋯** da conversa, o app abre a sessão de destino na mesma pasta por padrão. De Claude Code para Codex, usa o importador oficial do Codex. De Codex para Claude Code, copia as mensagens de texto para uma nova sessão que o Claude Code abre com `--resume`. Para os outros agentes, ou se você desmarcar a importação, o texto recente fica como rascunho para revisão.
  - **De onde vêm:** do Claude Code, os arquivos `~/.claude/projects/<pasta>/<id>.jsonl`, lidos só pelo começo e pelo fim de cada arquivo (~20–70 ms por projeto). Inclui pastas que foram renomeadas, sessões em subpastas e títulos dados pelo próprio CLI. Do Codex, `thread/list` e `thread/turns/list` de um `codex app-server` só de leitura, que nunca retoma nem altera conversas (~0,4 s na primeira vez, ~50 ms depois).
  - **Sessão em uso:** se o arquivo foi gravado nos últimos 2 min, ou se uma janela do Claude Desktop está com ela aberta, ela aparece como "em uso". Abrir cria uma **cópia (fork)**, com `--fork-session` no Claude e `thread/fork` no Codex, e a original fica intacta.
  - **Já importada:** uma sessão já trazida para o app aparece como "abrir" e não é duplicada.
  - **Nada é alterado** em `~/.claude` nem em `~/.codex`; há testes que verificam isso. (A única parte do app que grava nessas pastas é o [gestor de skills](#skills-dos-agentes), e só nas pastas de skills.)
- **Renomear ou mover a pasta:** pelo botão direito no projeto ("Renomear ou mover pasta…") ou pelo botão **Renomear/mover pasta** na página dele. O diálogo tem dois modos:
  - **Renomear ou mover:** o app renomeia ou move a pasta no disco. Na mesma unidade é instantâneo; para outra unidade, copia tudo e só apaga a original depois que a cópia termina (se a cópia falhar, o que foi copiado é removido e a original fica intacta).
  - **A pasta já foi movida:** você moveu ou renomeou fora do app; nada é movido, só o caminho é atualizado.

  Antes de confirmar, o diálogo mostra o que vai acontecer: quantas sessões do app passam a usar o caminho novo, projetos aninhados que acompanham a pasta, processos de CLI que serão parados (a conversa continua na próxima mensagem, com `--resume`) e terminais que serão fechados. Bloqueia quando o destino já existe, quando alguma sessão está trabalhando na pasta, quando há arquivos com alterações não salvas nela ou quando a pasta contém algo que o app mantém aberto (a pasta de dados, a base de conhecimento). Avisa sobre worktrees do git (`git worktree repair`). Depois de mover, os arquivos abertos no editor e as pastas recentes acompanham o caminho novo.
  **As conversas criadas pelo app vão junto também no histórico dos CLIs**, então o próprio Claude Code e o Codex passam a mostrá-las na pasta nova:
  - Claude Code: o arquivo `~/.claude/projects/<pasta>/<id>.jsonl` (e a pasta `<id>/` dele, com subagentes e saídas de ferramentas) vai para o diretório da pasta nova e ganha uma linha `{"type":"relocated"}`. É o mesmo que o CLI faz quando uma sessão troca de pasta. Uma conversa aberta agora em outro processo do Claude Code fica onde está (o app avisa).
  - Codex: o app chama `thread/resume` com a pasta nova, sem enviar mensagem, e o Codex passa a registrar a thread na pasta nova. Aprovação, sandbox e modelo não mudam. Só a primeira linha do arquivo de rollout continua com a pasta original.

  Conversas criadas fora do app (inclusive as importadas sem cópia) ficam onde estão no histórico dos CLIs. Os dois CLIs retomam pelo id em qualquer pasta, e o projeto guarda os caminhos antigos (`previousPaths` em `projects.json`) para continuar listando essas conversas em "Sessões nos CLIs", já no caminho novo (menos as iniciadas depois da mudança, numa pasta nova criada no caminho antigo), e para a busca dentro do projeto incluir as conversas antigas. A memória automática do Claude Code e as configurações por pasta dos CLIs (confiança, permissões) continuam associadas ao caminho antigo. Sessões do Gemini mantêm o histórico no app, mas o CLI guarda as conversas por pasta e pode não retomar o contexto delas.
- **Remover um projeto** só desfaz o agrupamento: as sessões e os arquivos continuam, e as sessões passam para "Sem projeto". Pelo botão direito numa sessão sem projeto, "Criar projeto com esta pasta" agrupa de novo.
- **Migração:** na primeira execução com essa função, as pastas das sessões existentes viram projetos automaticamente.
- **Onde ficam os dados:** os projetos ficam em `projects.json`, na pasta de dados do app. O app reabre o último projeto ou sessão aberto.

## Servidores MCP da sessão

O cabeçalho de cada sessão tem uma pílula **MCP** com um número: os servidores conectados, ou conectados/ativos ("6/9") quando algum não está pronto; o tooltip traz a contagem por estado (conectados, conectando, login, falha). Ela é verde quando tudo conectou, amarela quando falta login, azul pulsando enquanto algum servidor conecta e vermelha quando algum falha. Clicar abre o painel com cada servidor:
- estado: conectado, conectando, precisa login, falhou, desativado ou não iniciado;
- origem (usuário, projeto, conector do claude.ai, plugin, dinâmico), transporte e número de ferramentas;
- erro, com o texto completo no tooltip;
- como resolver: `codex mcp login <nome>`, autorizar o conector no claude.ai, ou `/mcp` no Claude Code.

As fontes dos dados:
- **Claude:** `mcp_status` (responde em ~1 ms). Consultado ao iniciar a sessão, durante o preparo de cada turno, depois de cada turno e a cada 2,5 s enquanto algum servidor ainda conecta.
- **Codex:** `mcpServerStatus/list` (estado de execução, autenticação, ferramentas e erro) ao iniciar a thread e depois de cada turno, somado aos avisos `mcpServer/startupStatus/updated` em tempo real.
- **Gemini:** o CLI não informa os servidores MCP no modo headless.
## Interfaces do agente (OpenUI Lang)

O renderizador oficial do [OpenUI Lang](https://www.openui.com/docs/openui-lang/renderer) exibe as perguntas, aprovações e formulários.

- **Aprovações e perguntas dos CLIs** aparecem acima da caixa de texto.
  - Permissões de ferramenta do Claude (`can_use_tool`), `AskUserQuestion` e aprovação de plano (`ExitPlanMode`).
  - Do Codex: aprovações de comando, de patch e de permissões, `requestUserInput`, formulários de elicitação MCP (um JSON Schema vira formulário com campos tipados) e aprovação de ferramentas MCP.
  - As respostas seguem o formato esperado de cada CLI.
- **Perguntas do agente** usam `ask_user`, a única ferramenta do MCP `workspace_ui`. Ela aceita opções, múltipla escolha e texto livre e aguarda a resposta por até seis horas. O resultado volta como `submitted`, `dismissed` ou `timeout`. A ferramenta já é autorizada no Claude Code e no Codex.
- **Visualizações no chat** usam blocos Markdown `openui` diretamente na resposta para exibir métricas, tabelas, gráficos de barras e etapas. Os provedores leem as mesmas instruções em `src/main/providers/openui-instructions.json`. O Claude Code as anexa com `--append-system-prompt` e o Codex as acrescenta a `developer_instructions` ao abrir a thread.
- **Diagramas** usam blocos Markdown `mermaid` na resposta, por exemplo para explicar fluxos e sequências. O chat exibe o diagrama quando o bloco está completo e permite consultar ou copiar o código-fonte.
- **Segurança da ponte**: o servidor MCP fala com o app por HTTP em `127.0.0.1`, com um token aleatório por execução. O token é mascarado nos logs.

## Base de conhecimento

Um vault único de notas Markdown, mantido pelas IAs e por você, compartilhado por todas as sessões e projetos. Fica em `Documentos\Base de Conhecimento` por padrão (dá para trocar a pasta na própria página; um vault do Obsidian serve). Abra pelo botão de livro ao lado de **Nova sessão** ou pela paleta (Ctrl+K → "Base de conhecimento", "Diário de hoje", "Tarefas da base"). O texto não salvo de uma nota fica com a base em que foi escrito: trocar de pasta não o leva para outra, e ele reaparece quando você volta.

- **Tipos de nota** (pasta e campos decididos pelo app, ver `src/main/kb/schema.js`):
  - `nota`, `decisao` (em `projetos/<projeto>/…` quando ligadas a um projeto).
  - `projeto`, `procedimento` ("como pedir X"), `pessoa` (times, papel, do que cuida), `time` (os membros vêm das notas de pessoa), `referencia`, `diario`.
- **As IAs gravam sozinhas**: o app injeta no Claude e no Codex o servidor MCP `kb` (`src/main/mcp/kb-mcp.js`), com as ferramentas liberadas de antemão.
  - Leitura: `kb_search`, `kb_read` (só uma seção em notas grandes), `kb_query` (filtros por campo), `kb_tasks`.
  - Escrita: `kb_note`, `kb_append`, `kb_replace`, `kb_set`, `kb_task`.
  - O Gemini ainda não recebe o servidor `kb`.
- **Economia de tokens**:
  - A busca roda no app (SQLite FTS5, sem acento, em `.kb/index.sqlite`) e devolve uma linha por nota.
  - A escrita é sempre um patch (acrescentar numa seção, trocar um trecho exato, mudar um campo).
  - O app decide pasta, nome, frontmatter e duplicatas: o `kb_note` recusa e mostra as notas parecidas, inclusive quando elas citam o mesmo identificador (ex.: `hml02`).
- **Notas suas são protegidas**: notas com `dono: humano` (e as sem frontmatter) não são reescritas pela IA; ela só acrescenta em `## Notas da IA`.
- **Um só escritor**: tudo passa pelo `KbService` (`src/main/kb/service.js`), com fila, gravação atômica, reindexação e aviso para a interface. Edições feitas fora do app são detectadas, e um arquivo que você criou à mão nunca é substituído. Se a nota mudar no disco enquanto você a edita, salvar pede confirmação; o texto não salvo continua lá ao trocar de nota.
- **Histórico no git**: cada mudança vira um commit no vault (agrupado por sessão, ~30 s depois): `kb(ia)`, `kb(humano)` ou `kb(externo)`. Na aba **Atividade** dá para ver o diff e desfazer.
- **Manutenção pela IA**:
  - **Registrar na base de conhecimento** (menu ⋯ do cabeçalho da sessão) pede à própria sessão que grave o que valeu; o contexto já está em cache, então custa pouco.
  - **Organizar com IA** (na nota do diário) abre uma sessão curta do Claude Haiku na pasta do vault, que distribui o diário em tarefas, pessoas, decisões e procedimentos.

## Remote Control (Claude)

Sessões do Claude abertas por este app **não** aparecem no Remote Control (claude.ai/code e app do Claude no celular) por padrão: no modo SDK quem liga é o app. O CLI informa `remote_control_available` e `remote_control_auto_enable` no `initialize`.

- Ligue por sessão no menu **⋯** do cabeçalho ("Ligar Remote Control"), na seção "Sessão" do inspetor ou marcando a opção ao criar a sessão. O app manda o control request `remote_control` e mostra o link `claude.ai/code/session_…`. Enquanto está ligado, o ícone 📡 verde fica no cabeçalho (o tooltip traz o link; clicar desliga).
- Se você tiver `remoteControlAtStartup: true` nas configurações de usuário do Claude Code, o app liga automaticamente em toda sessão do Claude.
- A escolha fica salva na sessão e é reaplicada quando o CLI reinicia (`--resume`).
- Mensagens digitadas no celular/claude.ai aparecem no chat como "via Remote Control 📡", e o turno que elas disparam é acompanhado normalmente. Aprovações respondidas remotamente somem da tela do app.

## Inicialização e preparo do turno (Claude)

Ao receber `--mcp-config` (que o app usa para injetar o `workspace_ui`), o Claude CLI entra na política `explicit_mcp_config`. Nessa política, o 1º turno espera **todos** os servidores MCP pendentes conectarem, por até o timeout de conexão. Nos testes, um servidor de usuário lento (`colab`, via `uvx`) segurou o 1º turno por 17 s com o cache frio e ~5 s com ele quente.

O que o app faz:
- **Limita a espera:** define `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` (padrão 1500 ms; ajuste com `claudeMcpStartupWaitMs` no `settings.json`). Os servidores lentos continuam conectando em segundo plano, e as ferramentas deles aparecem via ToolSearch quando ficam prontas. O `workspace_ui` conecta em ~0,2 s, dentro do limite. Resultado: preparo do 1º turno de ~1,4 s, em vez de 5–17 s.
- **Mostra a espera:** enquanto o turno é preparado, consulta `mcp_status` (responde em ~1 ms) e exibe "Preparando o turno — servidores MCP ainda conectando: …". Depois do turno, continua consultando até os pendentes se resolverem.
- **Expõe as fases:** define `CLAUDE_CODE_EMIT_STARTUP_TIMING=1`. O inspetor ganha a seção "Inicialização do CLI", com o tempo até ficar pronto, a espera por MCP e as fases mais lentas. A linha do tempo registra quanto cada servidor levou para conectar. O rodapé do turno mostra o "preparo do turno" e o "total c/ preparo" quando diferem do tempo informado pelo CLI.
- **Consulta os limites sem bloquear:** usa `get_usage` com `skip_behaviors` + `detached`. Sem isso, a consulta varria as transcrições de 7 dias e travava a fila por até 70 s.

No Codex, o app acompanha os avisos `mcpServer/startupStatus/updated` e mostra quais servidores ainda estão iniciando enquanto o turno não produz saída.

## Observações

- **Codex no Windows**: no modo `workspace-write` o Codex usa um sandbox próprio do Windows que, na primeira vez, pode pedir elevação (UAC). Se os comandos falharem com `orchestrator_helper_launch_canceled`, use o botão 🛡 na seção "Sessão" do inspetor para configurar o sandbox, ou rode o Codex no modo "Sem restrições" numa pasta descartável.
- **Esforço (Claude)** é um parâmetro de inicialização do CLI: ao trocar, o processo é reiniciado com `--resume` na próxima mensagem, sem perder a conversa. Modelo e modo de permissão trocam na hora.
- **Gemini**: o modo headless roda um processo por mensagem e continua a conversa com `--resume <id>`. O CLI não informa limites da cota nem detalhamento de contexto nesse modo; o inspetor diz isso em vez de inventar números.
- O app remove do ambiente dos CLIs as variáveis que uma sessão-pai do Claude Code injeta (`CLAUDECODE`, `CLAUDE_CODE_SESSION_*`…), para que funcione mesmo se você o abrir de dentro de um terminal do Claude Code.

## Onde ficam os dados

Na pasta de dados do app (`%APPDATA%\Meu Workspace`):
- `sessions\<id>.json`: transcrição de cada sessão, com prévias de resultados de ferramentas.
- `session-meta\<id>.json`: metadados atualizados separadamente da transcrição.
- `tool-details\<id>.sqlite`: saídas longas e dados estruturados, lidos ao expandir a ferramenta.
- `logs\<id>.jsonl`: todo o tráfego bruto do protocolo.
- `attachments\<id>\`: arquivos colados no chat.
- `settings.json`: pastas recentes e caminhos personalizados dos CLIs.
- `api-agents.json`: agentes de API (chaves criptografadas pelo cofre do sistema).
- `api-conversations\<id>.json`: conversa das sessões de agentes de API, no formato da API.
- `search-index.sqlite`: índice da busca (cópia do texto das conversas; é um cache).

Sessões, projetos, configurações e agentes de API são gravados num arquivo temporário, descarregado no disco e só então renomeado: se o app ou o computador cair no meio, fica o conteúdo antigo ou o novo, nunca metade. Um arquivo de sessão que não puder ser lido é mantido como está (o app avisa no console e não grava por cima).

A conversa em si também fica no histórico do próprio CLI (`~/.claude`, `~/.codex`, `~/.gemini`).

Em **Configurações → Armazenamento**, veja quanto as sessões ocupam e calcule quanto pode liberar. A limpeza manual pode apagar logs antigos de sessões inativas, remover detalhes de ferramentas preservando as prévias ou limpar o índice de busca. A busca recria o índice quando usada novamente. Por padrão, a retenção automática apaga logs de sessões inativas após 7 dias. É possível mudar o prazo para 30 ou 90 dias ou desativar a limpeza automática.

## Estrutura

```
src/main/
  main.js              janela, IPC
  session-manager.js   sessões, persistência, logs, envio em lote dos eventos
  cli-detect.js        detecta CLIs, versão e login
  cli-updates.js       verifica a última versão de cada CLI e atualiza quando o usuário pede
  app-tasks.js         tarefas do app fora das sessões (aba Tarefas da barra lateral)
  fs-service.js        explorador/editor
  git-service.js       alterações não commitadas e diff por arquivo (somente leitura)
  git-worktree.js      worktrees das sessões: criar ao lado do repositório, remover
  git-discard.js       "Descartar alterações": volta ao último commit guardando as alterações no stash do git; desfazer
  ui-bridge.js         ponte HTTP local entre o servidor MCP workspace_ui e a janela
  projects.js          projetos (pasta → sessões)
  project-move.js      renomear/mover a pasta de um projeto (plano + execução)
  cli-relocate.js      leva junto, no histórico do Claude Code e do Codex, as conversas criadas pelo app
  atomic-write.js      gravação atômica dos arquivos de dados
  window-attention.js  trazer a janela para a frente e piscar na barra de tarefas
  theme.js             tema (claro/escuro/sistema): nativeTheme e cor de fundo da janela
  history/             sessões existentes no Claude Code (jsonl) e no Codex (app-server), só leitura
  mcp/workspace-ui-mcp.js  servidor MCP (stdio) com ask_user
  mcp/kb-mcp.js        servidor MCP (stdio) da base de conhecimento (repassa para POST /v1/kb na ponte)
  mcp/agents-mcp.js    servidor MCP (stdio) da delegação entre agentes (repassa para POST /v1/agents na ponte)
  orchestrator.js      delegação entre agentes: cria as sessões delegadas, entrega relatórios e mensagens, limites
  search/              busca em todas as conversas: text.js (o que é indexado, consulta, trechos),
                       index-db.js (SQLite FTS5), indexer.js (sessões do app, Claude Code e Codex),
                       worker.js (thread própria), host.js (processo principal, IPC)
  kb/                  base de conhecimento: service.js (único escritor), index-db.js (SQLite FTS5),
                       git.js (histórico), frontmatter.js, markdown.js, schema.js (tipos), tools.js
                       (ferramentas kb_* em texto compacto), host.js (configuração, IPC, MCP)
  providers/
    base.js            processo, parser de linhas, ambiente limpo, formato de eventos normalizado
    claude.js          adaptador do Claude Code (stream-json + control requests)
    codex.js           adaptador do Codex (app-server JSON-RPC)
    gemini.js          adaptador do Gemini CLI (stream-json)
    api/               agentes de API no pi: adaptador RPC (index.js), processo do pi com as
                       extensões do app (pi-host.mjs), configuração da sessão (pi-config.js),
                       modelos e preços (catalog.js, http.js)
  api-agents.js        agentes de API salvos, chaves criptografadas com safeStorage
  terminal.js          terminais integrados (node-pty)
  shell-env.js         Linux/macOS: importa o PATH do shell de login (app aberto pelo menu)
src/renderer/          interface em React (Vite; alias @ = src/renderer/src)
  index.html
  src/
    App.tsx            painéis redimensionáveis, atalhos, diálogos, paleta de comandos, toasts
    store/             types.ts, session.ts (eventos → estado), app-store.ts (Zustand), actions.ts, api.ts
    features/          chat, sidebar (projetos e Atividade), project, session, inspector (aba Detalhes), work (aba Trabalho), files (aba Arquivos), diff, editor, drawer, terminal, tasks, dialogs, command, search, layout, theme (seletor)
    theme/             temas: tokens.css (cores), preference.ts, theme.ts (tema ativo), color.ts (cores para Monaco e xterm)
    components/ui/     componentes shadcn/ui
    lib/               formatação, projetos e ordenação, marcas de atenção e lista de Atividade, perfis de sessão, acompanhar o fim do chat (stick)
test/
  selftest.js          reproduz saídas reais gravadas dos CLIs nos adaptadores
  api-provider.test.js agentes de API no pi contra servidores falsos da Anthropic e da OpenAI: eventos,
                       permissões, steering, retomada, reinícios, custo e chaves
  api-delegation.test.js delegação em sessões de API pelo servidor MCP agents (pi-mcp), com ida e volta
                       pelo orquestrador real
  api-worker.test.js sessões de API como trabalhadoras delegadas (alvo `api`/`api:<agente>`, modelos, relatório)
  pi-fakes.js        servidores falsos e auxiliares compartilhados pelos testes de API (não é teste)
  api-repl.test.js Code Mode (codemode do pi) em sessões de API: híbrido, somente código, permissões
                       das chamadas do script e troca de modo
  bridge.test.js       ponte + servidor MCP workspace_ui
  openui-surfaces.test.mjs  formulários e aprovações renderizados em OpenUI Lang
  projects.test.mjs    projetos e ordenação
  project-move.test.js renomear/mover a pasta: verificações, cópia entre unidades, falhas, sessões e projetos que
                       acompanham, conversas levadas no histórico do Claude Code e do Codex
  reliability.test.js  gravação atômica (inclusive com o processo morto no meio), sessões ilegíveis, janela
  close-guard.test.js  fechar a janela: pergunta sobre o que não foi salvo, interface travada não segura
  cli-process.test.js  processo do CLI com CLIs falsos: comando inexistente, parada, reinício, limite de uso
  drafts.test.mjs      rascunhos que sobrevivem ao reinício
  theme.test.mjs       temas: preferência, tokens dos dois temas, contraste, nenhuma cor literal nos componentes
  app-tasks.test.js    tarefas do app: estados, saída (deltas e limite), retenção, cancelar
  cli-updates.test.js  atualizações dos CLIs: verificação só leitura, canal do Claude, erros por CLI, comando por
                       tipo de instalação, atualização só quando pedida, cancelar, processo real
  *-history.test.js    leitura das sessões já existentes do Claude Code e do Codex
  session-reducer.test.mjs  eventos → estado da sessão (uso por turno, transcrição, snapshot)
  git-service.test.js  leitura do git em repositórios temporários: estados, contagens, diff, índice intocado
  git-worktree.test.js worktrees em repositórios temporários: validação, criação, branch existente, remoção
  git-discard.test.js  descartar e desfazer em repositórios temporários: tudo volta (o que estava staged continua staged, também fora da pasta),
                       só a subpasta, arquivos novos mantidos, stash do próprio usuário intocado, conflitos
  changes.test.mjs     agrupamento e ordem das alterações no painel
  stick.test.mjs       quando o chat acompanha o fim e quando fica onde o usuário rolou
  profiles.test.mjs    perfis de sessão e o modo das ferramentas de uma sessão nova
  terminal.test.js     terminais node-pty
  search*.test.*       busca: indexação (históricos sintéticos), consulta, thread, localizar o resultado
  kb.test.js           base de conhecimento: gravação, duplicatas, notas do usuário, tarefas, git e o MCP kb
  session-deliver.test.js  mensagens do app às sessões (turno novo, steer, espera do fim do turno) e a fila por sessão
  orchestrator.test.js delegação entre agentes com CLIs falsos e relógio falso: relatórios, limite, retomada, parada,
                       espera pelo usuário, worktree, reinício do app, ociosidade
  agents-mcp.test.js   servidor MCP agents: ferramentas por papel e ida e volta pela ponte
  orchestration-e2e.test.js  delegação com os CLIs de verdade (fora do check; ver "Testes e depuração")
  fake-provider.js     adaptador falso usado pelos testes acima
  fixtures/*.jsonl     tráfego real (anonimizado) do Claude e do Codex
```

Cada adaptador traduz o protocolo do seu CLI para o mesmo conjunto de eventos (`status`, `turn.start/end`, `block.start/delta/end`, `tool.start/input/output/end`, `usage`, `context`, `limits`, `permission`, `plan`, `diff`, `notice`, `log`, `raw`), documentado no topo de `src/main/providers/base.js`. Para adicionar outro agente, basta escrever um adaptador novo.

## Versões validadas dos CLIs

Os CLIs mudam rápido. A fonte única de "com qual versão cada CLI foi validado, e o que foi validado" é **[`src/main/validated-versions.js`](src/main/validated-versions.js)**. Nenhum outro arquivo deve fixar número de versão, e um teste (`test/validated-versions.test.js`) falha se a versão validada aparecer em outro arquivo de `src/` ou neste README.

O app compara a versão instalada com a validada e mostra o resultado:

- no diálogo de cada CLI: versão instalada, versão validada e a lista do que foi validado;
- no painel de CLIs do inspetor (⚠ quando difere);
- na sessão, como aviso, quando o CLI inicia com outra versão;
- no modo de execução de ferramentas.

Para validar uma versão nova, peça a um agente para usar a skill [`validar-clis`](.claude/skills/validar-clis/SKILL.md), que traz sondagens com os CLIs de verdade. Em resumo:

1. Rode `npm run check`.
2. Teste no app real, com os flags `--profile` e `--script` descritos abaixo.
3. Reconfira os itens de `covers` do arquivo. Os comportamentos observados, como o Code Mode, mudam sem aviso.
4. Atualize `version` e `validatedAt`.

## Atualizações dos CLIs

Ao abrir, depois de detectar os CLIs, o app roda a tarefa **"Verificar atualizações dos CLIs"**. Ela aparece na aba **Tarefas** da barra lateral (ao lado de **Atividade**), com cada passo na saída. A tarefa **só consulta, não instala nada**.

- **Fonte:** os dist-tags do pacote de cada CLI no registro do npm (`@anthropic-ai/claude-code`, `@openai/codex`, `@google/gemini-cli`). Para o Claude Code, são as mesmas versões dos canais do instalador nativo.
- **Canal:** o do Claude é o `autoUpdatesChannel` do `settings.json` dele (`latest` por padrão, ou `stable`). Os outros CLIs seguem `latest`, ou o canal de pré-lançamento instalado (`preview`, `nightly`).
- **Antes de comparar**, a versão instalada é lida de novo com `--version`, porque os CLIs também se atualizam sozinhos.
- **Resultado:** o card "Atualizações dos CLIs" mostra, para cada CLI, instalada → última e o canal, e avisa quando a versão nova ainda não foi validada com o app (veja a seção seguinte). Também aparecem um toast, uma seta no menu **Agentes** da barra lateral e a linha "Última versão" no diálogo do CLI. Para verificar de novo, use "Verificar agora" ou a paleta (`Ctrl+K` → "Verificar atualizações dos CLIs").
- **Atualizar** só roda quando você clica e confirma. A confirmação mostra o comando exato, a versão de destino e as sessões abertas daquele CLI, que continuam na versão antiga até o CLI reiniciar. O comando vira a tarefa "Atualizar <CLI>", com saída ao vivo, e depois o app relê a versão. O comando depende de como o CLI foi instalado:

  | Instalação | Comando |
  | --- | --- |
  | Claude Code (instalador nativo ou npm) | `claude update` |
  | Codex standalone | `codex update` |
  | Codex ou Gemini via npm | `npm install -g <pacote>@latest` |
  | Homebrew | o app só indica o `brew upgrade` |

- **Linux com o npm global do sistema:** o npm pode recusar por falta de permissão. Nesse caso, a tarefa mostra o comando com `sudo` para você rodar num terminal; o app nunca usa `sudo`.
- Interromper uma atualização no meio pode deixar a instalação incompleta: o app pergunta antes.

O app não muda a atualização automática dos próprios CLIs (o Claude Code, por exemplo, se atualiza sozinho em segundo plano).

## Testes e depuração

```powershell
npm run check
```

```powershell
npm run typecheck
```

```powershell
npm run dev
```

- `npm run check`: verificações (adaptadores com tráfego real gravado, ponte MCP, OpenUI Lang, projetos, histórico dos CLIs, terminal).
- `npm run typecheck`: TypeScript da interface.
- `npm run dev`: Vite com recarga automática + Electron.
- `node test/orchestration-e2e.test.js [A|B|C]`: delegação entre agentes com o Claude Code e o Codex instalados e logados (gasta um pouco da cota: Claude Haiku e Codex com esforço baixo, prompts mínimos, numa pasta temporária). A: Claude delega ao Codex e recebe o relatório num turno novo; B: Codex delega ao Claude e recebe o relatório no turno em andamento; C: o mesmo com o Claude coordenando. Fica fora do `npm run check`.

Para testes automatizados da interface: `electron . --profile=<pasta> --script=<arquivo.js> --quit-after-script` roda o script dentro da janela (com `window.__ws` e `window.__capture(png)` disponíveis) e imprime o resultado.
