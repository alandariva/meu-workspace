// Search over every conversation (Ctrl+Shift+F), the current project or the open conversation
// (Ctrl+F): the app's sessions and the ones created straight in the CLIs. Results come from a local index (src/main/search); nothing is sent to a
// model. Opening a result goes to that point of the chat.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Brain, FileText, Heading, MessageSquare, Puzzle, Search, SquareTerminal, TriangleAlert, User, Wrench, type LucideIcon } from 'lucide-react';
import { api } from '@/store/api';
import { sessions, useActiveProject, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { SearchGroup, SearchHit, SearchQuery, SearchResults, SearchScope, SearchStatus } from '@/store/types';
import { PROVIDER_META, basename, sessionAgentLabel, truncate } from '@/lib/format';
import { projectFor } from '@/lib/projects.js';
import { splitSnippet } from '@/lib/search';
import { cn } from '@/lib/utils';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ProviderDot } from '@/features/project/shared';
import { Spinner } from '@/features/chat/pills';
import { syncIndex, useSearch, type SearchState, type SearchWithin } from './search-store';
import { openHit } from './open-hit';

const SCOPES: { id: SearchScope; label: string; hint: string }[] = [
  { id: 'all', label: 'Tudo', hint: 'Mensagens, raciocínio, comandos, saídas e arquivos' },
  { id: 'msg', label: 'Mensagens', hint: 'O que você e o agente escreveram, avisos e perguntas' },
  { id: 'cmd', label: 'Comandos', hint: 'Comandos e entradas das ferramentas' },
  { id: 'out', label: 'Saídas', hint: 'Resultados e erros das ferramentas' },
  { id: 'file', label: 'Arquivos', hint: 'Arquivos lidos, editados ou anexados' },
  { id: 'think', label: 'Raciocínio', hint: 'O texto do raciocínio que o CLI expôs' },
];

const when = (ts: number) => (ts ? new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const IN_CONVERSATION = 300; // most hits listed when searching a single conversation
const PLACEHOLDER: Record<SearchWithin, string> = {
  all: 'Buscar em todas as conversas: mensagens, comandos, saídas, arquivos…',
  project: 'Buscar nas conversas deste projeto…',
  conversation: 'Buscar nesta conversa…',
};

const num = (n: number) => n.toLocaleString('pt-BR');
const count = (n: number, one: string, many: string) => `${num(n)} ${n === 1 ? one : many}`;

function hitKind(h: SearchHit): { icon: LucideIcon; label: string; cls?: string } {
  if (h.kind === 'user') return { icon: User, label: h.column === 'file' ? 'Anexo' : 'Você' };
  if (h.kind === 'assistant') return { icon: MessageSquare, label: 'Agente' };
  if (h.kind === 'thinking') return { icon: Brain, label: 'Raciocínio', cls: 'text-think' };
  if (h.kind === 'notice') return { icon: TriangleAlert, label: 'Aviso', cls: h.error ? 'text-err' : 'text-warn' };
  if (h.kind === 'ui') return { icon: Puzzle, label: 'Interface' };
  if (h.kind === 'title') return { icon: Heading, label: 'Título' };
  const what = h.column === 'out' ? (h.error ? 'erro' : 'saída') : h.column === 'file' ? 'arquivo' : 'comando';
  const icon = h.column === 'file' ? FileText : h.column === 'out' ? SquareTerminal : Wrench;
  return { icon, label: `${h.label || 'ferramenta'} · ${what}`, cls: h.error ? 'text-err' : 'text-tool' };
}

function Snippet({ text }: { text: string }) {
  return <>{splitSnippet(text).map((s, i) => (s.mark ? <mark key={i} className="rounded-sm bg-warn/30 text-foreground">{s.text}</mark> : <span key={i}>{s.text}</span>))}</>;
}

function GroupHeader({ g, onOpen }: { g: SearchGroup; onOpen: () => void }) {
  const projects = useApp((s) => s.projects);
  const project = g.cwd ? projectFor(g.cwd, projects) : null;
  const agent = sessionAgentLabel({ provider: g.provider, agentName: g.agentName || undefined });
  return (
    <button type="button" tabIndex={-1} onClick={onOpen} title={g.cwd || undefined} className="flex w-full items-center gap-2 px-3 pt-2.5 pb-1 text-left hover:bg-surface-2">
      <ProviderDot provider={g.provider} />
      <span className="min-w-0 truncate text-[12.5px] font-semibold">{g.title || 'Sem título'}</span>
      {g.origin === 'cli' && (
        <span className="shrink-0 rounded border border-border-strong px-1 text-[10.5px] text-muted-foreground" title="Criada direto no CLI, fora do app. Abrir importa o histórico e permite continuar a conversa.">
          só no CLI
        </span>
      )}
      <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
        {PROVIDER_META[g.provider]?.short ? agent : g.provider}
        {g.cwd ? ` · ${truncate(project?.name || basename(g.cwd), 28)}` : ''} · {when(g.updatedAt)}
      </span>
    </button>
  );
}

function Filter<K extends 'provider' | 'origin' | 'sort'>({ name, label, options }: { name: K; label: string; options: [SearchState[K], string][] }) {
  const value = useSearch((s) => s[name]) as string;
  return (
    <Select value={value} onValueChange={(v) => useSearch.setState({ [name]: v } as Partial<SearchState>)}>
      <SelectTrigger size="sm" aria-label={label} className="h-6 gap-1 px-2 text-[11.5px]"><SelectValue /></SelectTrigger>
      <SelectContent>
        {options.map(([v, text]) => <SelectItem key={v as string} value={v as string} className="text-[12px]">{text}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

function IndexStatus({ status }: { status: SearchStatus | null }) {
  if (!status) return <span className="inline-flex items-center gap-1.5"><Spinner className="size-3" />Preparando o índice…</span>;
  if (status.running) {
    return (
      <span className="inline-flex items-center gap-1.5 text-info">
        <Spinner className="size-3" />
        {status.total ? `Indexando conversas: ${num(status.done)} de ${num(status.total)} (os resultados vão aparecendo)` : 'Procurando conversas novas…'}
      </span>
    );
  }
  return <span>{count(status.conversations || 0, 'conversa', 'conversas')} no índice local</span>;
}

function problems(status: SearchStatus | null) {
  const e = status?.errors || {};
  return [
    e.app && `Índice: ${e.app}`,
    e.claude && `Histórico do Claude Code indisponível: ${e.claude}`,
    e.codex && `Histórico do Codex indisponível: ${e.codex}`,
    e.failed && `${e.failed} conversa(s) não puderam ser lidas (${e.lastFailure})`,
  ].filter(Boolean) as string[];
}

/** The project and conversation on screen, which narrow the search. */
function useSearchTarget() {
  const wanted = useSearch((s) => s.within);
  const activeId = useApp((s) => s.activeId);
  const projects = useApp((s) => s.projects);
  const activeProject = useActiveProject();
  const cwd = activeId ? sessions.get(activeId)?.meta.cwd : null;
  const project = activeProject || (cwd ? projectFor(cwd, projects) : null);
  // Sessions of a project nested inside this one belong to that one.
  const nested = useMemo(() => (project ? projects.filter((p) => p.id !== project.id && projectFor(p.path, [project])).map((p) => p.path) : []), [project, projects]);
  const within: SearchWithin = wanted === 'conversation' && activeId ? 'conversation' : wanted === 'project' && project ? 'project' : 'all';
  return { within, activeId, project, nested };
}

function Within({ value, project, hasConversation }: { value: SearchWithin; project: string | null; hasConversation: boolean }) {
  if (!project && !hasConversation) return null;
  return (
    <Select value={value} onValueChange={(v) => useSearch.setState({ within: v as SearchWithin })}>
      <SelectTrigger size="sm" aria-label="Onde buscar" className="h-6 max-w-[220px] gap-1 px-2 text-[11.5px]"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all" className="text-[12px]">Todas as conversas</SelectItem>
        {project ? <SelectItem value="project" className="text-[12px]">Projeto {truncate(project, 24)}</SelectItem> : null}
        {hasConversation ? <SelectItem value="conversation" className="text-[12px]">Esta conversa</SelectItem> : null}
      </SelectContent>
    </Select>
  );
}

function SearchBody() {
  const { q, scope, provider, origin, sort, status } = useSearch();
  const { within, activeId, project, nested } = useSearchTarget();
  const here = within === 'conversation';
  const [refreshed, setRefreshed] = useState(0);
  const [results, setResults] = useState<SearchResults | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [full, setFull] = useState<Record<string, SearchHit[]>>({});
  const [sel, setSel] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  // The open conversation only needs its own transcript read; the rest, a pass over everything.
  const indexTarget = here ? activeId : null;
  useEffect(() => {
    const run = indexTarget
      ? A.flushSnapshots().then(() => api.searchRefresh(indexTarget)).then(() => setRefreshed((n) => n + 1))
      : syncIndex();
    run.catch((e) => setError(e.message));
  }, [indexTarget]);

  const query = useMemo<SearchQuery>(() => (here
    ? { q, scope, sort: 'recent', key: `app:${activeId}`, perConversation: IN_CONVERSATION, titles: false }
    : {
      q, scope, sort, provider: provider === 'all' ? undefined : provider, origin: origin === 'all' ? undefined : origin,
      ...(within === 'project' && project ? { folder: [project.path, ...(project.previousPaths || [])], exclude: nested } : {}),
    }), [q, scope, provider, origin, sort, within, here, activeId, project, nested]);
  useEffect(() => { setSel(0); setFull({}); list.current?.scrollTo({ top: 0 }); }, [query]);

  // While indexing, the results are refreshed from time to time.
  const refresh = `${refreshed}:${status?.finishedAt || 0}:${Math.floor((status?.done || 0) / 25)}`;
  useEffect(() => {
    const mine = ++seq.current;
    if (!query.q.trim()) { setResults(null); setError(null); return; }
    const t = setTimeout(() => {
      api.searchQuery(query)
        .then((r) => { if (mine === seq.current) { setResults(r); setError(null); } })
        .catch((e) => { if (mine === seq.current) setError(e.message); });
    }, 150);
    return () => clearTimeout(t);
  }, [query, refresh]);

  const groups = results?.groups || [];
  const flat = groups.flatMap((g) => (full[g.key] || g.hits).map((h) => ({ g, h })));
  const current = Math.min(sel, Math.max(0, flat.length - 1));
  const open = (g: SearchGroup, h: SearchHit) => void openHit(g, h, results?.terms || []);

  const more = async (g: SearchGroup) => {
    try {
      const r = await api.searchQuery({ ...query, key: g.key, perConversation: 300 });
      if (r.groups[0]) setFull((f) => ({ ...f, [g.key]: r.groups[0].hits }));
    } catch (e: any) { setError(e.message); }
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!flat.length) return;
      const next = (current + (e.key === 'ArrowDown' ? 1 : flat.length - 1)) % flat.length;
      setSel(next);
      requestAnimationFrame(() => list.current?.querySelector(`[data-n="${next}"]`)?.scrollIntoView({ block: 'nearest' }));
    } else if (e.key === 'Enter' && flat[current]) {
      e.preventDefault();
      open(flat[current].g, flat[current].h);
    }
  };

  let n = 0;
  const empty = !q.trim() || results?.tooShort;
  return (
    <>
      <div className="flex items-center gap-2 border-b border-border px-3">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <input
          autoFocus
          value={q}
          onFocus={(e) => e.target.select()}
          onChange={(e) => useSearch.setState({ q: e.target.value })}
          onKeyDown={onKey}
          placeholder={PLACEHOLDER[within]}
          aria-label="Buscar nas conversas"
          className="h-11 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground"
        />
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5">
        {SCOPES.map((s) => (
          <button
            key={s.id}
            type="button"
            title={s.hint}
            aria-pressed={scope === s.id}
            onClick={() => useSearch.setState({ scope: s.id })}
            className={cn('rounded-full border px-2 py-px text-[11.5px]', scope === s.id ? 'border-info bg-info/15 text-foreground' : 'border-border text-muted-foreground hover:text-foreground')}
          >
            {s.label}
          </button>
        ))}
        <span className="ml-auto flex items-center gap-1.5">
          <Within value={within} project={project?.name || null} hasConversation={!!activeId} />
          {!here && (
            <>
              <Filter name="provider" label="Agente" options={[['all', 'Todos os agentes'], ['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini'], ['api', 'API'], ['manual', 'Manual']]} />
              <Filter name="origin" label="Origem" options={[['all', 'App e CLIs'], ['app', 'Só do app'], ['cli', 'Só nos CLIs']]} />
              <Filter name="sort" label="Ordem" options={[['relevance', 'Relevância'], ['recent', 'Mais recentes']]} />
            </>
          )}
        </span>
      </div>
      <div ref={list} className="min-h-[220px] flex-1 overflow-y-auto pb-1">
        {error ? <div className="px-3 py-2 text-[12px] text-err">{error}</div> : null}
        {empty ? (
          <div className="px-6 py-8 text-center text-[12.5px] text-muted-foreground">
            <p>Digite pelo menos 2 caracteres. Todas as palavras precisam estar no mesmo trecho.</p>
            <p className="mt-1">As palavras valem pelo começo (<span className="font-mono">migra</span> acha “migração”); use <span className="font-mono">"aspas"</span> para a frase exata.</p>
          </div>
        ) : results && !groups.length ? (
          <div className="px-6 py-8 text-center text-[12.5px] text-muted-foreground">Nada encontrado{status?.running ? ' até agora (a indexação continua)' : ''}.</div>
        ) : null}
        {!empty && groups.map((g) => {
          const hits = full[g.key] || g.hits;
          return (
            <div key={g.key} className="border-b border-border/60 pb-1 last:border-0">
              <GroupHeader g={g} onOpen={() => open(g, hits[0])} />
              {hits.map((h, i) => {
                const index = n++;
                const kind = hitKind(h);
                const Icon = kind.icon;
                return (
                  <button
                    key={`${h.item}:${h.part}:${i}`}
                    type="button"
                    tabIndex={-1}
                    data-n={index}
                    aria-selected={index === current}
                    onMouseMove={() => { if (index !== current) setSel(index); }}
                    onClick={() => open(g, h)}
                    className={cn('flex w-full items-start gap-2 py-1 pr-3 pl-7 text-left', index === current && 'bg-surface-hover')}
                  >
                    <Icon className={cn('mt-0.5 size-3.5 shrink-0 text-muted-foreground', kind.cls)} />
                    <span className="w-[132px] shrink-0 truncate text-[11.5px] text-muted-foreground" title={kind.label}>{kind.label}</span>
                    <span className="line-clamp-2 min-w-0 flex-1 text-[12px] break-words text-text-2"><Snippet text={h.snippet} /></span>
                    <span className="shrink-0 text-[10.5px] text-faint tabular-nums">{h.kind === 'title' ? '' : when(h.ts)}</span>
                  </button>
                );
              })}
              {here && g.count > hits.length ? (
                <div className="ml-7 py-0.5 text-[11.5px] text-muted-foreground">Mostrando os {num(hits.length)} trechos mais recentes de {num(g.count)}.</div>
              ) : g.count > hits.length && !full[g.key] ? (
                <button type="button" tabIndex={-1} onClick={() => void more(g)} className="ml-7 py-0.5 text-[11.5px] text-info hover:underline">
                  ver mais {num(g.count - hits.length)} nesta conversa
                </button>
              ) : null}
            </div>
          );
        })}
        {!empty && results && results.conversations > groups.length ? (
          <div className="px-3 py-2 text-center text-[11.5px] text-muted-foreground">Mostrando {num(groups.length)} de {num(results.conversations)} conversas. Refine a busca para ver as outras.</div>
        ) : null}
      </div>
      {problems(status).map((p) => <div key={p} className="truncate border-t border-border px-3 py-1 text-[11px] text-warn" title={p}>{p}</div>)}
      <div className="flex items-center gap-3 border-t border-border px-3 py-1.5 text-[11px] text-faint">
        <span>↑↓ navegar</span><span>Enter abrir no ponto</span><span>Esc fechar</span>
        {!empty && results ? <span className="text-muted-foreground">{count(results.hits, 'trecho', 'trechos')} em {count(results.conversations, 'conversa', 'conversas')}</span> : null}
        <span className="ml-auto text-muted-foreground">{here ? 'Só a conversa aberta' : <IndexStatus status={status} />}</span>
      </div>
    </>
  );
}

export function SearchDialog() {
  const open = useApp((s) => s.searchOpen);
  return (
    <Dialog open={open} onOpenChange={(o) => A.setSearchOpen(o)}>
      <DialogContent showCloseButton={false} className="top-[8%] flex max-h-[84vh] translate-y-0 flex-col gap-0 overflow-hidden bg-popover p-0 sm:max-w-[900px]">
        <DialogTitle className="sr-only">Buscar nas conversas</DialogTitle>
        <DialogDescription className="sr-only">Busca local em mensagens, comandos, saídas e arquivos das conversas.</DialogDescription>
        <SearchBody />
      </DialogContent>
    </Dialog>
  );
}
