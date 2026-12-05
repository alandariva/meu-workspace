// Left sidebar: brand + CLI status pills, "Nova sessão", the project tree and the file explorer
// (projects and files split vertically; the split is resizable and remembered).
import { useRef } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { ArrowUp, BookOpen, ArrowDownAZ, ChevronsDownUp, ChevronsUpDown, Clock, ExternalLink, FolderOpen, Plus, RefreshCw, Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import { FILE_MANAGER, PROVIDER_META } from '@/lib/format';
import { projectFor, relativeTo } from '@/lib/projects.js';
import { api } from '@/store/api';
import { getApp, setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { PROVIDERS } from '@/features/project/shared';
import { openKb } from '@/features/knowledge/kb-store';
import { openSearch } from '@/features/search/search-store';
import { ThemeMenu } from '@/features/theme/ThemeMenu';
import { openSkills } from '@/store/skills';
import { IconButton, SectionTitle } from './IconButton';
import { ProjectTree, setOrphansOpen, useOrphansOpen } from './ProjectTree';
import { FileExplorer, selectCurrentFolder, type FileExplorerHandle } from './FileExplorer';

function ProviderPills() {
  const providers = useApp((s) => s.providers);
  const updates = useApp((s) => s.updates);
  const apiAgents = useApp((s) => s.apiAgents);
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {PROVIDERS.map((id) => {
        const p = providers?.[id];
        const dot = !p ? 'bg-faint' : !p.installed ? 'bg-err' : p.auth?.loggedIn === false ? 'bg-warn' : 'bg-ok';
        const tip = !p ? 'verificando…' : !p.installed ? 'CLI não instalado' : `${p.version || ''}${p.auth?.plan ? ' · plano ' + p.auth.plan : ''}${p.auth?.loggedIn === false ? ' · não logado' : ''}`;
        const upd = updates?.items[id];
        const hasUpdate = !!upd?.updateAvailable;
        return (
          <Tooltip key={id}>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => { if (p) setApp({ providerDialog: id }); }}
                className="inline-flex items-center gap-[5px] rounded-full border border-border bg-surface-2 px-2 py-px text-[11px] text-text-2 transition-colors hover:border-border-strong hover:text-foreground"
              >
                <span className={cn('size-[7px] rounded-full', dot)} />
                {PROVIDER_META[id].short}
                {hasUpdate && <ArrowUp className="size-3 text-warn" aria-label="atualização disponível" />}
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {tip}
              {hasUpdate && <><br /><span className="text-warn">Atualização disponível: {upd!.version} → {upd!.latest}</span></>}
              <br /><span className="opacity-70">Clique para ver detalhes</span>
            </TooltipContent>
          </Tooltip>
        );
      })}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => setApp({ apiAgentDialog: apiAgents.length ? { mode: 'list' } : { mode: 'edit' } })}
            className="inline-flex items-center gap-[5px] rounded-full border border-border bg-surface-2 px-2 py-px text-[11px] text-text-2 transition-colors hover:border-border-strong hover:text-foreground"
          >
            <span className={cn('size-[7px] rounded-full', apiAgents.length ? 'bg-api' : 'bg-faint')} />
            API{apiAgents.length ? ` · ${apiAgents.length}` : ''}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {apiAgents.length ? apiAgents.map((a) => a.name).join(', ') : 'Nenhum agente de API'}
          <br /><span className="opacity-70">Agentes via API (OpenAI, Anthropic, Ollama): clique para gerenciar</span>
        </TooltipContent>
      </Tooltip>
      <SkillsPill />
    </div>
  );
}

function SkillsPill() {
  const lib = useApp((s) => s.skills?.library);
  const busy = useApp((s) => !!s.skills?.library.syncing || !!s.skills?.running.length);
  const failed = lib?.lastSync?.status === 'failed';
  const warn = lib?.lastSync?.status === 'warning';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={() => openSkills('installed')}
          className="inline-flex items-center gap-[5px] rounded-full border border-border bg-surface-2 px-2 py-px text-[11px] text-text-2 transition-colors hover:border-border-strong hover:text-foreground"
        >
          <span className={cn('size-[7px] rounded-full', busy ? 'animate-pulse bg-api' : failed ? 'bg-err' : warn ? 'bg-warn' : lib?.dir ? 'bg-ok' : 'bg-faint')} />
          Skills
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {busy ? 'Rodando o skills…' : lib?.dir ? `Biblioteca: ${lib.dir}` : 'Nenhuma biblioteca de skills'}
        {lib?.lastSync && <><br /><span className={failed ? 'text-err' : warn ? 'text-warn' : undefined}>{lib.lastSync.summary}</span></>}
        <br /><span className="opacity-70">Skills do Claude, Codex e Gemini (skills.sh): clique para gerenciar</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** Expands every project (and the "Sem projeto" group), or collapses them all if all are open. */
function setAllExpanded(open: boolean) {
  const ids = open ? getApp().projects.map((p) => p.id) : [];
  setApp({ expanded: ids });
  setOrphansOpen(open);
  api.setSettings({ expandedProjects: ids }).catch(() => {});
}

function ProjectsHeader() {
  const sort = useApp((s) => s.projectSort);
  const anyOpen = useApp((s) => s.projects.some((p) => s.expanded.includes(p.id)));
  const hasProjects = useApp((s) => s.projects.length > 0);
  const orphansOpen = useOrphansOpen();
  const collapse = anyOpen || (!hasProjects && orphansOpen);
  const byActivity = sort === 'activity';
  return (
    <SectionTitle title="Projetos">
      <IconButton
        tip={byActivity
          ? 'Ordenado por atividade recente (último evento de uma sessão) — clique para ordenar por nome'
          : 'Ordenado por nome — clique para ordenar por atividade recente'}
        onClick={() => A.setProjectSort(byActivity ? 'name' : 'activity')}
      >
        {byActivity ? <Clock /> : <ArrowDownAZ />}
      </IconButton>
      <IconButton tip={collapse ? 'Recolher todos' : 'Expandir todos'} onClick={() => setAllExpanded(!collapse)}>
        {collapse ? <ChevronsDownUp /> : <ChevronsUpDown />}
      </IconButton>
      <IconButton tip="Abrir uma pasta como projeto" onClick={() => A.addProjectFromFolder()}>
        <Plus />
      </IconButton>
    </SectionTitle>
  );
}

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

/** "Arquivos · <project>/<subfolder>" so it is clear which folder the explorer shows. */
function FilesHeader({ explorer }: { explorer: React.MutableRefObject<FileExplorerHandle | null> }) {
  const folder = useApp(selectCurrentFolder);
  const projects = useApp((s) => s.projects);
  const proj = folder ? projectFor(folder, projects) : null;
  const sub = proj && folder ? relativeTo(proj.path, folder) : '';
  const label = folder ? (proj ? `${proj.name}${sub ? `/${sub}` : ''}` : baseName(folder)) : '';
  const title = (
    <span className="flex min-w-0 items-center gap-2">
      <span className="shrink-0">Arquivos</span>
      {folder && (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="flex min-w-0 items-center gap-1 font-normal tracking-normal text-text-2 normal-case">
              <FolderOpen className="size-3.5 shrink-0 text-warn/70" />
              <span className="truncate text-[12px]">{label}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-[340px] break-all">{folder}</TooltipContent>
        </Tooltip>
      )}
    </span>
  );
  return (
    <SectionTitle title={title}>
      <IconButton tip="Atualizar" disabled={!folder} onClick={() => explorer.current?.refresh()}>
        <RefreshCw />
      </IconButton>
      <IconButton tip={folder ? `Abrir no ${FILE_MANAGER}\n${folder}` :`Abrir no ${FILE_MANAGER}`} disabled={!folder} onClick={() => { const p = A.currentFolder(); if (p) api.openPath(p); }}>
        <ExternalLink />
      </IconButton>
    </SectionTitle>
  );
}

export function Sidebar() {
  const explorer = useRef<FileExplorerHandle | null>(null);
  const layout = useDefaultLayout({ id: 'mw-sidebar-split' });
  return (
    <aside className="flex h-full min-h-0 flex-col overflow-hidden bg-sidebar text-foreground">
      <div className="shrink-0 px-3 pt-3 pb-2.5">
        <div className="flex items-center gap-2 text-sm font-semibold tracking-[.2px]">
          <span className="text-info">◆</span> Meu Workspace
          <ThemeMenu className="ml-auto" />
        </div>
        <ProviderPills />
      </div>
      <div className="flex shrink-0 gap-1.5 px-3 pb-2.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" className="h-8 min-w-0 flex-1" onClick={() => A.openNewSession()}>
              <Plus /> Nova sessão
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">Nova sessão (Ctrl+N)</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" variant="secondary" className="h-8 px-2.5" onClick={() => openSearch()} aria-label="Buscar em todas as conversas">
              <Search />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">Buscar em todas as conversas (Ctrl+Shift+F)</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" variant="secondary" className="h-8 px-2.5" onClick={() => openKb()} aria-label="Base de conhecimento">
              <BookOpen />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">Base de conhecimento</TooltipContent>
        </Tooltip>
      </div>
      <Group
        orientation="vertical"
        id="mw-sidebar-split"
        className="min-h-0 flex-1"
        defaultLayout={layout.defaultLayout}
        onLayoutChanged={layout.onLayoutChanged}
      >
        <Panel id="sb-projects" defaultSize="50%" minSize="60px">
          <div className="flex h-full min-h-0 flex-col">
            <ProjectsHeader />
            <ProjectTree />
          </div>
        </Panel>
        <Separator className="relative h-px bg-border transition-colors after:absolute after:inset-x-0 after:-top-1 after:-bottom-1 hover:bg-primary/60 data-[separator=active]:bg-primary" />
        <Panel id="sb-files" minSize="60px">
          <div className="flex h-full min-h-0 flex-col pt-1">
            <FilesHeader explorer={explorer} />
            <div className="flex min-h-0 flex-1 flex-col pb-2">
              <FileExplorer handleRef={explorer} />
            </div>
          </div>
        </Panel>
      </Group>
    </aside>
  );
}
