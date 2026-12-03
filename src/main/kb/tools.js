'use strict';
// Agent-facing layer of the knowledge base: runs a kb_* tool call against the KbService and
// returns compact text (one line per note, no JSON noise) to keep the agent's tokens low.

const { KbError } = require('./service');
const { TYPES, TOOL_NAMES } = require('./schema');

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

function line(n) {
  const bits = [n.slug, n.tipo || 'nota'];
  if (n.projeto) bits.push(`proj:${n.projeto}`);
  if (n.status && !['ativo', 'vigente'].includes(n.status)) bits.push(n.status);
  if (n.dono === 'humano') bits.push('do usuário');
  const desc = n.resumo || clip((n.body || '').replace(/^#.*$/m, ''), 100);
  return `- ${bits.join(' · ')} — ${n.titulo}${desc ? `: ${clip(desc, 160)}` : ''}`;
}

const dangling = (list) => (list && list.length ? `\nlinks sem nota: ${list.map((l) => `[[${l}]]`).join(', ')} (crie com kb_note se valer a pena, ex. tipo=pessoa/time)` : '');

function taskLine(t) {
  return `- [${t.feito ? 'x' : ' '}] ${t.texto}${t.prazo ? ` (prazo ${t.prazo})` : ''} — ${t.slug}${t.id ? ` ^${t.id}` : ''}`;
}

const str = (v) => (typeof v === 'string' ? v : v == null ? undefined : String(v));
const obj = (v) => {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return undefined; } }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
};
const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
const bool = (v) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : undefined);

/**
 * @param {import('./service').KbService} kb
 * @param {string} name
 * @param {object} args
 * @param {{ sessionId?: string }} ctx
 * @returns {Promise<{ text: string, isError: boolean }>}
 */
async function runTool(kb, name, args = {}, ctx = {}) {
  const c = { author: 'ia', sessionId: ctx.sessionId || null };
  try {
    return { text: await dispatch(kb, name, args || {}, c), isError: false };
  } catch (e) {
    if (e instanceof KbError) return { text: `erro: ${e.message}`, isError: true };
    return { text: `erro interno: ${e && e.message ? e.message : e}`, isError: true };
  }
}

async function dispatch(kb, name, a, c) {
  switch (name) {
    case 'kb_search': {
      if (!str(a.consulta)) throw new KbError('informe consulta');
      const rows = kb.search(a.consulta, { tipo: str(a.tipo), projeto: str(a.projeto), limite: num(a.limite) });
      return rows.length ? rows.map(line).join('\n') : 'nenhuma nota encontrada';
    }
    case 'kb_read': {
      const r = kb.read(str(a.nota), { secao: str(a.secao), completo: bool(a.completo) });
      const head = `${r.doc.path}${r.doc.dono === 'humano' ? ' (nota do usuário: só acrescente)' : ''}`;
      let out;
      if (r.mode === 'outline') {
        const f = r.doc.fields;
        const meta = ['tipo', 'resumo', 'status', 'projeto'].filter((k) => f[k]).map((k) => `${k}: ${f[k]}`).join('\n');
        out = `${head}\n${meta}\n# ${r.doc.titulo}\nNota grande; leia uma seção com secao="…":\n${r.outline.map((h) => `${'  '.repeat(Math.max(0, h.level - 2))}- ${h.title} (${h.chars} car.)`).join('\n')}`;
      } else out = `${head}\n${r.text}`;
      if (r.extra.membros) out += `\n\nMembros (gerado das notas de pessoa): ${r.extra.membros.length ? r.extra.membros.map((m) => `[[${m.slug}]]${m.papel ? ` (${m.papel})` : ''}`).join(', ') : 'nenhum'}`;
      return out;
    }
    case 'kb_query': {
      const rows = kb.query({ tipo: str(a.tipo), projeto: str(a.projeto), tag: str(a.tag), status: str(a.status), desde: str(a.desde), campo: obj(a.campo), limite: num(a.limite) });
      return rows.length ? rows.map(line).join('\n') : 'nenhuma nota com esses filtros';
    }
    case 'kb_tasks': {
      const rows = kb.tasks({ abertas: bool(a.concluidas) ? false : true, ate: str(a.ate), projeto: str(a.projeto), limite: num(a.limite) || 50 });
      return rows.length ? rows.map(taskLine).join('\n') : 'nenhuma tarefa';
    }
    case 'kb_note': {
      const r = await kb.note({
        tipo: str(a.tipo), titulo: str(a.titulo), resumo: str(a.resumo), texto: str(a.texto), secoes: obj(a.secoes),
        projeto: str(a.projeto), tags: a.tags, status: str(a.status), campos: obj(a.campos), nova: bool(a.nova),
      }, c);
      if (r.status === 'parecidas') {
        return `NÃO gravado: já existe nota parecida. Acrescente nela (kb_append nota=… secao=…) ou repita com nova=true se for outro assunto.\n${r.parecidas.map((p) => `- ${p.nota} — ${p.titulo}${p.resumo ? `: ${clip(p.resumo, 140)}` : ''}${p.motivo ? ` | ${p.motivo}` : ''}${p.secoes.length ? ` | seções: ${p.secoes.join(', ')}` : ''}${p.dono === 'humano' ? ' | do usuário' : ''}`).join('\n')}`;
      }
      return `criada: ${r.nota} (${r.caminho})${r.relacionadas.length ? `\nrelacionadas: ${r.relacionadas.map((n) => `${n.slug} (${clip(n.titulo, 60)})`).join(', ')}` : ''}${dangling(r.semNota)}`;
    }
    case 'kb_append': {
      const r = await kb.append({ nota: str(a.nota), secao: str(a.secao), texto: str(a.texto) }, c);
      return `ok: ${r.nota} › ${r.secao}${r.aviso ? ` (${r.aviso})` : ''}`;
    }
    case 'kb_replace': {
      const r = await kb.replace({ nota: str(a.nota), antigo: str(a.antigo), novo: str(a.novo) ?? '' }, c);
      return `ok: ${r.nota}`;
    }
    case 'kb_set': {
      const r = await kb.set({ nota: str(a.nota), campos: obj(a.campos) }, c);
      return `ok: ${r.nota} (${r.campos.join(', ')})${dangling(r.semNota)}`;
    }
    case 'kb_task': {
      const r = await kb.task({ id: str(a.id), feito: bool(a.feito), texto: str(a.texto), prazo: str(a.prazo), nota: str(a.nota), secao: str(a.secao), projeto: str(a.projeto) }, c);
      return r.status === 'criada' ? `tarefa criada: ^${r.id} em ${r.nota}` : `ok: ^${r.id} ${r.feito ? 'concluída' : 'reaberta'}`;
    }
    default:
      throw new KbError(`ferramenta desconhecida: ${name}`);
  }
}

module.exports = { runTool, TOOL_NAMES, TYPES };
