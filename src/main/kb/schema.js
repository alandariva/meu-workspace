'use strict';
// Note types of the knowledge base: where each kind of note lives, which fields it needs and
// which values are valid. The KB service decides folders and file names from this, so the
// agent only says *what* to record.

const COMMON_ORDER = ['tipo', 'resumo', 'status', 'projeto', 'tags', 'dono', 'criado', 'atualizado', 'fonte'];

const TYPES = {
  nota: {
    label: 'Nota', folder: 'notas', byProject: true,
    status: ['ativo', 'rascunho', 'obsoleto'], defaultStatus: 'ativo',
    sections: [],
    hint: 'conhecimento geral: aprendizados, explicações, armadilhas, ideias',
  },
  diario: {
    label: 'Diário', folder: 'diario', byProject: false, dated: true, owner: 'humano',
    status: null, sections: ['Registro'],
    hint: 'o registro do dia (escrito pelo usuário)',
  },
  projeto: {
    label: 'Projeto', folder: 'projetos', byProject: false,
    status: ['ativo', 'pausado', 'concluido', 'cancelado'], defaultStatus: 'ativo',
    fields: { responsavel: 'link', times: 'links' },
    sections: ['Estado atual', 'Próximos passos', 'Tarefas'],
    hint: 'um projeto: objetivo, estado atual, próximos passos',
  },
  decisao: {
    label: 'Decisão', folder: 'decisoes', byProject: true, dated: true,
    status: ['vigente', 'substituida'], defaultStatus: 'vigente',
    fields: { decidido_por: 'links', substituida_por: 'link' },
    sections: ['Contexto', 'Decisão', 'Alternativas', 'Consequências'],
    hint: 'uma decisão tomada e o porquê; quando mudar, crie outra e marque esta como substituida',
  },
  procedimento: {
    label: 'Procedimento', folder: 'procedimentos', byProject: false,
    status: ['ativo', 'rascunho', 'obsoleto'], defaultStatus: 'ativo',
    fields: { atendido_por: 'links', onde: 'text', prazo_tipico: 'text' },
    sections: ['Quando usar', 'Passo a passo', 'Requisitos', 'Armadilhas', 'Histórico'],
    hint: 'como fazer/solicitar algo (ex.: novo servidor, usuário de serviço): onde, quem atende, passos, armadilhas',
  },
  pessoa: {
    label: 'Pessoa', folder: 'pessoas', byProject: false,
    status: null,
    fields: { times: 'links', papel: 'text', cuida_de: 'list', contato: 'text' },
    sections: ['Contexto', 'Linha do tempo'],
    hint: 'uma pessoa: time(s), papel, do que cuida, contato',
  },
  time: {
    label: 'Time', folder: 'times', byProject: false,
    status: null,
    fields: { responsavel: 'link', cuida_de: 'list' },
    sections: ['Sobre', 'Como acionar'],
    hint: 'um time; os membros vêm das notas de pessoa (campo times), não liste aqui',
  },
  referencia: {
    label: 'Referência', folder: 'referencias', byProject: false,
    status: ['ativo', 'obsoleto'], defaultStatus: 'ativo',
    fields: { url: 'text' },
    sections: ['Resumo'],
    hint: 'resumo de um link, documento ou material externo',
  },
};

const OWNERS = ['ia', 'humano'];
// Tools of the kb MCP server (src/main/mcp/kb-mcp.js); the CLIs pre-approve them.
const TOOL_NAMES = ['kb_search', 'kb_read', 'kb_query', 'kb_tasks', 'kb_note', 'kb_append', 'kb_replace', 'kb_set', 'kb_task'];
const isType = (t) => Object.prototype.hasOwnProperty.call(TYPES, t);

// Checks fields for a type; returns a list of problems (empty = ok).
function validate(tipo, fields) {
  const def = TYPES[tipo];
  if (!def) return [`tipo inválido "${tipo}". Use: ${Object.keys(TYPES).join(', ')}`];
  const errs = [];
  if (fields.status != null && def.status && !def.status.includes(fields.status)) {
    errs.push(`status inválido "${fields.status}" para ${tipo}. Use: ${def.status.join(', ')}`);
  }
  if (fields.status != null && !def.status) errs.push(`${tipo} não tem status`);
  if (fields.dono != null && !OWNERS.includes(fields.dono)) errs.push(`dono deve ser ${OWNERS.join(' ou ')}`);
  for (const [k, kind] of Object.entries(def.fields || {})) {
    const v = fields[k];
    if (v == null) continue;
    if ((kind === 'links' || kind === 'list') && !Array.isArray(v) && typeof v !== 'string') errs.push(`${k} deve ser uma lista`);
  }
  return errs;
}

// Normalizes link fields: "Ana Souza" -> "[[ana-souza]]"; lists accept a single string.
function normalizeFields(tipo, fields, slugify) {
  const def = TYPES[tipo] || {};
  const out = { ...fields };
  const asLink = (v) => {
    const s = String(v).trim();
    if (!s) return null;
    return /^\[\[.+\]\]$/.test(s) ? s : `[[${slugify(s)}]]`;
  };
  for (const [k, kind] of Object.entries({ projeto: 'link', ...(def.fields || {}) })) {
    const v = out[k];
    if (v == null) continue;
    if (kind === 'link') out[k] = asLink(Array.isArray(v) ? v[0] : v);
    else if (kind === 'links') out[k] = (Array.isArray(v) ? v : [v]).map(asLink).filter(Boolean);
    else if (kind === 'list') out[k] = (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean);
  }
  if (out.tags != null) out.tags = (Array.isArray(out.tags) ? out.tags : String(out.tags).split(',')).map((t) => String(t).trim().replace(/^#/, '')).filter(Boolean);
  return out;
}

module.exports = { TYPES, OWNERS, TOOL_NAMES, COMMON_ORDER, isType, validate, normalizeFields };
