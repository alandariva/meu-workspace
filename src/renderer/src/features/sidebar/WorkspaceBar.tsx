// Top of the sidebar: what the whole workspace has at hand, in three menus. "Agentes": the CLIs
// (installed, logged in, version, update) and the API agents; "Skills": the skills.sh library and
// its operations; "Terminais": every open terminal, by project. The bar stays quiet while all is
// well and only shows a mark when something needs a look (a CLI not logged in or with an update,
// skills running or failing) or how many terminals are open.
import type { ReactNode } from 'react';
import { ArrowUp, Bot, Loader2, Plus, Puzzle, RefreshCw, Settings2, SquareTerminal } from 'lucide-react';
import { cn } from '@/lib/utils';
import { PROVIDER_META } from '@/lib/format';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import * as T from '@/store/tasks';
import { openSkills, syncSkillsLibrary } from '@/store/skills';
import type { CliId, Project, ProviderInfo } from '@/store/types';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PROVIDERS } from '@/features/project/shared';
import { selectCurrentFolder } from '@/features/files/file-actions';
import { currentTerminalContext, loadTerminalRuntime, shellName, showTerminal, terminalProject, useTerms, type TermMeta } from '@/features/terminal/term-store';

const ITEM = 'gap-2 text-[12.5px]';
const LABEL = 'text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase';
const dotCls = 'size-1.5 shrink-0 rounded-full';

/** One button of the bar: icon, name and a mark; opens its menu. */
function BarMenu({ icon, label, mark, tip, children, width = 280 }: { icon: ReactNode; label: string; mark?: ReactNode; tip: string; children: ReactNode; width?: number }) {
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="flex h-7 min-w-0 flex-auto items-center justify-center gap-1.5 px-1.5 text-[12px] text-text-2 transition-colors outline-none hover:bg-surface-3 hover:text-foreground focus-visible:bg-surface-3 data-[state=open]:bg-surface-3 data-[state=open]:text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0"
            >
              {icon}
              <span className="truncate">{label}</span>
              {mark}
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-[300px] whitespace-pre-line">{tip}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" style={{ width }} className="max-h-[70vh] overflow-y-auto">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ------------------------------------------------------------------ Agentes
type CliState = { tone: 'ok' | 'warn' | 'muted' | 'checking'; text: string; update: boolean };

function cliState(p: ProviderInfo | undefined, update: boolean): CliState {
  if (!p) return { tone: 'checking', text: 'verificando…', update: false };
  if (!p.installed) return { tone: 'muted', text: 'não instalado', update: false };
  if (p.auth?.loggedIn === false) return { tone: 'warn', text: 'não logado', update };
  const plan = p.auth?.plan ? ` · ${p.auth.plan}` : '';
  return { tone: update ? 'warn' : 'ok', text: `${p.version || 'instalado'}${plan}`, update };
}

function AgentsMenu() {
  const providers = useApp((s) => s.providers);
  const updates = useApp((s) => s.updates);
  const apiAgents = useApp((s) => s.apiAgents);
  const checking = !!updates?.checking;
  const rows = PROVIDERS.map((id) => ({ id, p: providers?.[id], st: cliState(providers?.[id], !!updates?.items[id]?.updateAvailable) }));
  const needs = rows.filter((r) => r.st.tone === 'warn');
  const nUpdates = rows.filter((r) => r.st.update).length;
  const ready = rows.filter((r) => r.p?.installed && r.p.auth?.loggedIn !== false).length + apiAgents.length;
  const mark = !providers ? <Loader2 className="animate-spin text-faint" />
    : nUpdates ? <ArrowUp className="text-warn" aria-label="atualização disponível" />
      : needs.length ? <span className={cn(dotCls, 'bg-warn')} aria-label="precisa de atenção" />
        : !ready ? <span className={cn(dotCls, 'bg-err')} aria-label="nenhum agente disponível" /> : null;
  const tip = !providers ? 'Verificando os CLIs…'
    : [
      ...rows.map((r) => `${PROVIDER_META[r.id].short}: ${r.st.text}${r.st.update ? ' (atualização disponível)' : ''}`),
      `API: ${apiAgents.length ? apiAgents.map((a) => a.name).join(', ') : 'nenhum agente'}`,
    ].join('\n');
  return (
    <BarMenu icon={<Bot />} label="Agentes" mark={mark} tip={tip} width={300}>
      <DropdownMenuLabel className={LABEL}>CLIs</DropdownMenuLabel>
      {rows.map(({ id, p, st }) => (
        <DropdownMenuItem key={id} className={ITEM} disabled={!p} title={p?.path || p?.installHint || undefined} onSelect={() => setApp({ providerDialog: id as CliId })}>
          <span className={cn(dotCls, 'size-2', st.tone === 'muted' || st.tone === 'checking' ? 'bg-faint' : '')} style={st.tone === 'muted' || st.tone === 'checking' ? undefined : { background: PROVIDER_META[id].color }} />
          <span className={cn('shrink-0', st.tone === 'muted' && 'text-muted-foreground')}>{PROVIDER_META[id].short}</span>
          <span className={cn('min-w-0 flex-1 truncate text-right text-[11.5px]', st.tone === 'warn' && !st.update ? 'text-warn' : 'text-muted-foreground')}>{st.text}</span>
          {st.update && <ArrowUp className="size-3.5 text-warn" aria-label="atualização disponível" />}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuLabel className={LABEL}>Via API</DropdownMenuLabel>
      {apiAgents.length ? apiAgents.map((a) => (
        <DropdownMenuItem key={a.id} className={ITEM} title={`${a.model || ''}${a.baseUrl ? ` · ${a.baseUrl}` : ''}`} onSelect={() => setApp({ apiAgentDialog: { mode: 'edit', id: a.id, back: 'list' } })}>
          <span className={cn(dotCls, 'size-2 bg-api')} />
          <span className="min-w-0 flex-1 truncate">{a.name}</span>
          <span className="max-w-[45%] truncate text-[11.5px] text-muted-foreground">{a.model}</span>
        </DropdownMenuItem>
      )) : <div className="px-2 pb-1 text-[12px] text-muted-foreground">Nenhum agente de API.</div>}
      <DropdownMenuItem className={ITEM} onSelect={() => setApp({ apiAgentDialog: apiAgents.length ? { mode: 'list' } : { mode: 'edit' } })}>
        {apiAgents.length ? <Settings2 className="size-3.5" /> : <Plus className="size-3.5" />}
        {apiAgents.length ? 'Gerenciar agentes de API…' : 'Adicionar agente de API…'}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem className={ITEM} disabled={checking} onSelect={(e) => { e.preventDefault(); void T.checkUpdates(); }}>
        <RefreshCw className={cn('size-3.5', checking && 'animate-spin')} />
        {checking ? 'Verificando atualizações…' : 'Verificar atualizações dos CLIs'}
        {nUpdates > 0 && !checking && <span className="ml-auto text-[11px] text-warn">{nUpdates === 1 ? '1 disponível' : `${nUpdates} disponíveis`}</span>}
      </DropdownMenuItem>
      {nUpdates > 0 && <DropdownMenuItem className={ITEM} onSelect={() => A.showAppTasks()}><ArrowUp className="size-3.5" />Ver atualizações em Tarefas</DropdownMenuItem>}
    </BarMenu>
  );
}

// ------------------------------------------------------------------ Skills
function SkillsMenu() {
  const sk = useApp((s) => s.skills);
  const lib = sk?.library;
  const running = sk?.running || [];
  const busy = !!lib?.syncing || running.length > 0;
  const failed = lib?.lastSync?.status === 'failed';
  const warn = lib?.lastSync?.status === 'warning';
  const mark = busy ? <Loader2 className="animate-spin text-api" aria-label="rodando" />
    : failed ? <span className={cn(dotCls, 'bg-err')} aria-label="a última sincronização falhou" />
      : warn ? <span className={cn(dotCls, 'bg-warn')} aria-label="a última sincronização teve avisos" /> : null;
  const tip = [
    busy ? (lib?.syncing ? 'Sincronizando a biblioteca…' : `Rodando: ${running.map((r) => r.title).join(', ')}`) : '',
    lib?.dir ? `Biblioteca: ${lib.dir}` : 'Nenhuma biblioteca de skills',
    lib?.lastSync?.summary || '',
  ].filter(Boolean).join('\n');
  return (
    <BarMenu icon={<Puzzle />} label="Skills" mark={mark} tip={tip} width={290}>
      <DropdownMenuLabel className={cn(LABEL, 'flex items-center gap-2')}>
        Skills dos agentes
        {sk?.version && <span className="ml-auto font-normal tracking-normal normal-case text-faint">skills {sk.version}</span>}
      </DropdownMenuLabel>
      <div className="px-2 pb-1.5 text-[11.5px] leading-snug text-muted-foreground">
        {lib?.dir ? <div className="truncate" title={lib.dir}>Biblioteca: <span className="text-text-2">{lib.dir}</span></div> : <div>Nenhuma biblioteca de skills configurada.</div>}
        {lib?.lastSync?.summary && <div className={cn('mt-0.5 line-clamp-2', failed ? 'text-err' : warn ? 'text-warn' : '')}>{lib.lastSync.summary}</div>}
        {busy && <div className="mt-0.5 flex items-center gap-1.5 text-api"><Loader2 className="size-3 animate-spin" />{lib?.syncing ? 'Sincronizando…' : running.map((r) => r.title).join(', ')}</div>}
      </div>
      <DropdownMenuSeparator />
      <DropdownMenuItem className={ITEM} onSelect={() => openSkills('installed')}>Skills instaladas…</DropdownMenuItem>
      <DropdownMenuItem className={ITEM} onSelect={() => openSkills('search')}>Buscar skills (skills.sh)…</DropdownMenuItem>
      <DropdownMenuItem className={ITEM} onSelect={() => openSkills('library')}>Biblioteca de skills…</DropdownMenuItem>
      {lib?.dir && (
        <DropdownMenuItem className={ITEM} disabled={!!lib.syncing} onSelect={() => void syncSkillsLibrary()}>
          <RefreshCw className={cn('size-3.5', lib.syncing && 'animate-spin')} /> Sincronizar a biblioteca
        </DropdownMenuItem>
      )}
      {busy && <DropdownMenuItem className={ITEM} onSelect={() => A.showAppTasks()}>Ver em Tarefas</DropdownMenuItem>}
    </BarMenu>
  );
}

// ------------------------------------------------------------------ Terminais
const termLabel = (t: TermMeta) => `${t.n}: ${shellName(t.shell) || 'terminal'}`;
const live = (t: TermMeta) => t.status === 'running' || t.status === 'starting';
type TermGroup = { project: Project | null; terms: TermMeta[] };

/** Terminals by project: the project being shown first, then by name, the ones outside every project last. */
function groupByProject(list: TermMeta[], projects: Project[], hereId: string | null): TermGroup[] {
  const map = new Map<string, TermGroup>();
  for (const t of list) {
    const p = terminalProject(t, projects);
    const k = p?.id ?? '';
    if (!map.has(k)) map.set(k, { project: p, terms: [] });
    map.get(k)!.terms.push(t);
  }
  const rank = (g: TermGroup) => ((g.project?.id ?? null) === hereId ? 0 : g.project ? 1 : 2);
  return [...map.values()].sort((a, b) => rank(a) - rank(b) || (a.project?.name || '').localeCompare(b.project?.name || '', 'pt-BR'));
}

function TerminalsMenu() {
  const list = useTerms((s) => s.list);
  const projects = useApp((s) => s.projects);
  const projectId = useApp((s) => s.activeProjectId);
  const folder = useApp(selectCurrentFolder);
  const here = projects.find((p) => p.id === projectId);
  const groups = groupByProject(list, projects, projectId);
  const running = list.filter(live).length;
  const mark = list.length ? <span className={cn('text-[11px] tabular-nums', running ? 'text-ok' : 'text-faint')}>{list.length}</span> : null;
  const tip = list.length
    ? `${list.length} ${list.length === 1 ? 'terminal aberto' : 'terminais abertos'}\n${groups.map((g) => `${g.project ? g.project.name : 'Sem projeto'}: ${g.terms.length}`).join('\n')}`
    : 'Nenhum terminal aberto';
  return (
    <BarMenu icon={<SquareTerminal />} label="Terminais" mark={mark} tip={tip} width={260}>
      {groups.map((g, i) => (
        <DropdownMenuGroup key={g.project?.id ?? ''}>
          {i > 0 && <DropdownMenuSeparator />}
          <DropdownMenuLabel className={cn(LABEL, 'flex items-center gap-1.5')} title={g.project?.path}>
            <span className="min-w-0 truncate">{g.project ? g.project.name : 'Sem projeto'}</span>
            {g.project && g.project.id === here?.id && <span className="shrink-0 font-normal tracking-normal normal-case text-info">atual</span>}
          </DropdownMenuLabel>
          {g.terms.map((t) => (
            <DropdownMenuItem key={t.key} className={ITEM} title={t.cwd} onSelect={() => showTerminal(t.key)}>
              <span className={cn(dotCls, live(t) ? 'bg-ok' : t.status === 'error' || (t.exitCode != null && t.exitCode !== 0) ? 'bg-err' : 'bg-faint')} />
              <span className="min-w-0 flex-1 truncate">{termLabel(t)}</span>
              {!live(t) && <span className="shrink-0 text-[11px] text-faint">encerrado</span>}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      ))}
      {!groups.length && <div className="px-2 py-1.5 text-[12px] text-muted-foreground">Nenhum terminal aberto.</div>}
      <DropdownMenuSeparator />
      <DropdownMenuItem className={ITEM} title={folder || 'Na pasta pessoal'} onSelect={() => {
        const context = currentTerminalContext();
        void loadTerminalRuntime().then((r) => showTerminal(r.newTerminal(context)));
      }}>
        <Plus className="size-3.5" /> Novo terminal{here ? ` em ${here.name}` : ''}
      </DropdownMenuItem>
    </BarMenu>
  );
}

export function WorkspaceBar() {
  return (
    <div className="mt-2.5 flex divide-x divide-border overflow-hidden rounded-md border border-border bg-surface-2/60">
      <AgentsMenu />
      <SkillsMenu />
      <TerminalsMenu />
    </div>
  );
}
