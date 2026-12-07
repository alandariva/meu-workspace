'use strict';
// kb: a dependency-free MCP server (stdio) that gives the agent the user's knowledge base.
// It holds no logic: each tools/call is forwarded to POST ${MW_BRIDGE_URL}/v1/kb and the app
// (KbService, the vault's single writer) answers with compact text.
//
// Spawned by the claude / codex CLIs like workspace_ui:
//   <electron.exe|node> kb-mcp.js   (ELECTRON_RUN_AS_NODE=1)
//   env MW_BRIDGE_URL, MW_BRIDGE_TOKEN, MW_SESSION_ID

const http = require('http');

const SERVER_INFO = {
  name: 'kb',
  title: 'Base de conhecimento (Meu Workspace)',
  description: 'Consulta e registra notas, decisões, procedimentos e tarefas na sua base de conhecimento.',
  version: '1.0.0',
};
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-06-18';
const TYPES = 'nota | decisao | procedimento | pessoa | time | projeto | referencia | diario';

const INSTRUCTIONS = [
  'kb é a base de conhecimento pessoal do usuário (notas Markdown), compartilhada por todas as sessões e projetos. Buscar custa pouco; gravar é autônomo (não peça permissão).',
  'CONSULTE antes de responder sobre pessoas, times, procedimentos ("como peço X"), decisões passadas ou contexto de um projeto: kb_search/kb_query devolvem uma linha por nota; leia só o necessário com kb_read (use secao="…" em notas grandes).',
  'REGISTRE, de forma breve e no momento, o que valerá em outra sessão: decisão e o porquê, armadilha e a solução, procedimento, pessoa/time e do que cuida, tarefa combinada. Não registre o que já está no código/git nem detalhes passageiros da tarefa atual.',
  'Antes de criar, faça um kb_search com as palavras-chave do assunto (nomes, sistemas, servidores): se já houver nota sobre ele, acrescente nela (kb_append) em vez de criar outra. kb_note também recusa quando acha parecida. Notas pequenas e de um assunto só, com resumo de uma linha; ligue notas com [[slug]].',
  'Corrigir: kb_replace com o trecho exato. Decisão mudou: crie outra e kb_set status=substituida (+ substituida_por) na antiga. Notas "do usuário" só aceitam kb_append. Escreva em português do Brasil.',
].join('\n');

const NOTE_REF = { type: 'string', description: 'Slug da nota (ex.: "ana-souza"), [[link]] ou caminho.' };

const TOOLS = [
  {
    name: 'kb_search',
    title: 'Buscar na base',
    description: 'Busca por texto (título, resumo, tags, corpo). Devolve uma linha por nota: slug · tipo — título: resumo.',
    inputSchema: {
      type: 'object',
      properties: {
        consulta: { type: 'string', description: 'Palavras-chave.' },
        tipo: { type: 'string', description: `Filtra por tipo: ${TYPES}.` },
        projeto: { type: 'string', description: 'Filtra por projeto (slug).' },
        limite: { type: 'number', description: 'Máximo de resultados (padrão 8).' },
      },
      required: ['consulta'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'kb_read',
    title: 'Ler nota',
    description: 'Lê uma nota. Notas grandes devolvem só o sumário de seções: peça a seção com secao. Notas de time incluem os membros.',
    inputSchema: {
      type: 'object',
      properties: {
        nota: NOTE_REF,
        secao: { type: 'string', description: 'Título da seção a ler (só ela).' },
        completo: { type: 'boolean', description: 'Força a nota inteira mesmo se grande.' },
      },
      required: ['nota'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'kb_query',
    title: 'Filtrar notas',
    description: 'Lista notas por campos, sem texto: ex. pessoas de um time {tipo:"pessoa", campo:{times:"infra"}}; decisões vigentes de um projeto {tipo:"decisao", projeto:"x", status:"vigente"}; quem cuida de algo {campo:{cuida_de:"servidores"}}.',
    inputSchema: {
      type: 'object',
      properties: {
        tipo: { type: 'string', description: TYPES },
        projeto: { type: 'string' },
        status: { type: 'string' },
        tag: { type: 'string' },
        campo: { type: 'object', description: 'Campo do frontmatter = valor (links aceitam o slug).', additionalProperties: { type: 'string' } },
        desde: { type: 'string', description: 'Atualizadas desde AAAA-MM-DD.' },
        limite: { type: 'number' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'kb_tasks',
    title: 'Listar tarefas',
    description: 'Tarefas da base (abertas por padrão), ordenadas por prazo, com o id (^t-…) para concluir.',
    inputSchema: {
      type: 'object',
      properties: {
        ate: { type: 'string', description: 'Só com prazo até AAAA-MM-DD.' },
        projeto: { type: 'string' },
        concluidas: { type: 'boolean', description: 'true = lista as concluídas.' },
        limite: { type: 'number' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'kb_note',
    title: 'Criar nota',
    description: 'Cria uma nota. O app escolhe pasta e nome do arquivo pelo tipo/projeto e preenche datas/dono. Se já houver nota parecida, NÃO grava e devolve as candidatas.',
    inputSchema: {
      type: 'object',
      properties: {
        tipo: { type: 'string', description: `${TYPES} (padrão nota).` },
        titulo: { type: 'string' },
        resumo: { type: 'string', description: 'Uma linha dizendo do que a nota trata (aparece na busca). Obrigatório.' },
        texto: { type: 'string', description: 'Corpo em Markdown (curto; use [[slug]] para ligar notas).' },
        secoes: { type: 'object', description: 'Opcional: { "Nome da seção": "conteúdo" }.', additionalProperties: { type: 'string' } },
        projeto: { type: 'string', description: 'Projeto (slug); por padrão o da sessão, para nota/decisao.' },
        tags: { type: 'array', items: { type: 'string' } },
        status: { type: 'string', description: 'nota/procedimento: ativo|rascunho|obsoleto; decisao: vigente|substituida; projeto: ativo|pausado|concluido|cancelado; referencia: ativo|obsoleto; pessoa/time/diario: não têm. Padrão: o primeiro.' },
        campos: { type: 'object', description: 'Campos do tipo: pessoa {times, papel, cuida_de, contato}; time {responsavel, cuida_de}; procedimento {atendido_por, onde, prazo_tipico}; decisao {decidido_por}; referencia {url}.' },
        nova: { type: 'boolean', description: 'true = criar mesmo havendo parecidas (assunto diferente).' },
      },
      required: ['titulo', 'resumo'],
    },
  },
  {
    name: 'kb_append',
    title: 'Acrescentar a uma nota',
    description: 'Acrescenta texto ao fim de uma seção (criada se não existir) ou ao fim da nota. Em notas do usuário vai para "Notas da IA".',
    inputSchema: {
      type: 'object',
      properties: { nota: NOTE_REF, secao: { type: 'string' }, texto: { type: 'string' } },
      required: ['nota', 'texto'],
    },
  },
  {
    name: 'kb_replace',
    title: 'Trocar trecho',
    description: 'Troca um trecho exato (que aparece uma única vez) por outro. Falha se a nota mudou: releia a seção.',
    inputSchema: {
      type: 'object',
      properties: { nota: NOTE_REF, antigo: { type: 'string' }, novo: { type: 'string' } },
      required: ['nota', 'antigo', 'novo'],
    },
  },
  {
    name: 'kb_set',
    title: 'Alterar campos',
    description: 'Altera campos do frontmatter, ex. {status:"substituida", substituida_por:"[[nova-decisao]]"}; null remove o campo.',
    inputSchema: {
      type: 'object',
      properties: { nota: NOTE_REF, campos: { type: 'object' } },
      required: ['nota', 'campos'],
    },
  },
  {
    name: 'kb_task',
    title: 'Criar ou concluir tarefa',
    description: 'Cria uma tarefa ({texto, prazo?, nota?}) ou conclui/reabre uma existente ({id, feito}). Sem nota, vai para o projeto da sessão (ou para "tarefas"); informe nota=<projeto> quando souber o projeto. Não ponha tarefas em notas de procedimento, pessoa ou time.',
    inputSchema: {
      type: 'object',
      properties: {
        texto: { type: 'string' },
        prazo: { type: 'string', description: 'AAAA-MM-DD' },
        nota: NOTE_REF,
        secao: { type: 'string', description: 'Padrão "Tarefas".' },
        id: { type: 'string', description: 'Id da tarefa (t-…) para concluir/reabrir.' },
        feito: { type: 'boolean', description: 'Com id: true conclui (padrão), false reabre.' },
      },
    },
  },
];

// --- bridge client ---------------------------------------------------------

function postToBridge(payload, signal) {
  const base = process.env.MW_BRIDGE_URL;
  const token = process.env.MW_BRIDGE_TOKEN;
  if (!base || !token) return Promise.reject(new Error('MW_BRIDGE_URL / MW_BRIDGE_TOKEN não definidos; este servidor precisa ser iniciado pelo Meu Workspace.'));
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(base.replace(/\/+$/, '') + '/v1/kb'); } catch { return reject(new Error('MW_BRIDGE_URL inválida.')); }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', agent: false, signal,
      headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, authorization: `Bearer ${token}` },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(60 * 1000, () => req.destroy(new Error('tempo esgotado falando com o app')));
    req.on('error', reject);
    req.end(body);
  });
}

async function callTool(name, args, signal) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  let reply;
  try {
    reply = await postToBridge({ sessionId: process.env.MW_SESSION_ID || '', tool: name, args: a }, signal);
  } catch (e) {
    if (signal && signal.aborted) throw e;
    const why = e && e.code === 'ECONNREFUSED' ? 'o app parece ter sido fechado' : (e && e.message) || String(e);
    return { content: [{ type: 'text', text: `erro: não foi possível falar com o Meu Workspace (${why})` }], isError: true };
  }
  if (reply.status !== 200 || !reply.json || typeof reply.json.text !== 'string') {
    const detail = reply.json && reply.json.error ? reply.json.error : reply.text.slice(0, 300);
    return { content: [{ type: 'text', text: `erro: o app respondeu HTTP ${reply.status} (${detail})` }], isError: true };
  }
  return { content: [{ type: 'text', text: reply.json.text }], isError: !!reply.json.isError };
}

// --- JSON-RPC over stdio (same shape as workspace-ui-mcp.js) ---------------

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const inflight = new Map();

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }; }

async function handleRequest(msg) {
  const { id, method } = msg;
  const params = isObj(msg.params) ? msg.params : {};
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call': {
      const name = params.name;
      if (!TOOLS.some((t) => t.name === name)) throw Object.assign(new Error(`Unknown tool: ${String(name)}`), { rpcCode: -32602 });
      const key = JSON.stringify(id);
      const controller = new AbortController();
      inflight.set(key, controller);
      try { return await callTool(name, params.arguments, controller.signal); } finally { if (inflight.get(key) === controller) inflight.delete(key); }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${String(method)}`), { rpcCode: -32601 });
  }
}

async function processMessage(msg) {
  if (!isObj(msg) || msg.jsonrpc !== '2.0') return rpcError(isObj(msg) ? msg.id : null, -32600, 'Invalid Request');
  if (typeof msg.method !== 'string') return null;
  if (!('id' in msg)) {
    if (msg.method === 'notifications/cancelled') {
      const c = inflight.get(JSON.stringify(isObj(msg.params) ? msg.params.requestId : undefined));
      if (c) c.abort();
    }
    return null;
  }
  try {
    return { jsonrpc: '2.0', id: msg.id, result: await handleRequest(msg) };
  } catch (e) {
    const c = inflight.get(JSON.stringify(msg.id));
    if (e && (e.name === 'AbortError' || (c && c.signal.aborted))) return null;
    if (e && e.rpcCode) return rpcError(msg.id, e.rpcCode, e.message);
    process.stderr.write(`[kb] ${msg.method} failed: ${e && e.stack ? e.stack : e}\n`);
    return rpcError(msg.id, -32603, `Internal error: ${e && e.message ? e.message : e}`);
  }
}

async function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { send(rpcError(null, -32700, 'Parse error')); return; }
  if (Array.isArray(msg)) {
    if (!msg.length) { send(rpcError(null, -32600, 'Invalid Request')); return; }
    const replies = (await Promise.all(msg.map(processMessage))).filter(Boolean);
    if (replies.length) send(replies);
    return;
  }
  const reply = await processMessage(msg);
  if (reply) send(reply);
}

function main() {
  console.log = console.info = console.debug = (...a) => console.error(...a);
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) handleLine(line).catch((e) => process.stderr.write(`[kb] ${e && e.stack ? e.stack : e}\n`));
    }
  });
  process.stdin.on('end', () => {
    for (const c of inflight.values()) c.abort();
    process.stdout.write('', () => process.exit(0));
  });
  process.stdout.on('error', () => process.exit(0));
}

if (require.main === module) main();

module.exports = { TOOLS, INSTRUCTIONS, SERVER_INFO };
