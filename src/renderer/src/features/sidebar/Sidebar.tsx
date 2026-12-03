// Left sidebar: brand + CLI status pills, "Nova sessão", the project tree and the file explorer
// (projects and files split vertically; the split is resizable and remembered).
import { useRef } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { ArrowDownAZ, Clock, ExternalLink, Plus, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { PROVIDER_META } from '@/lib/format';
import { api } from '@/store/api';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { PROVIDERS } from '@/features/project/shared';
import { IconButton, SectionTitle } from './IconButton';
import { ProjectTree } from './ProjectTree';
import { FileExplorer, selectCurrentFolder, type FileExplorerHandle } from './FileExplorer';

function ProviderPills() {
  const providers = useApp((s) => s.providers);
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {PROVIDERS.map((id) => {
        const p = providers?.[id];
        const dot = !p ? 'bg-faint' : !p.installed ? 'bg-err' : p.auth?.loggedIn === false ? 'bg-warn' : 'bg-ok';
        const tip = !p ? 'verificando…' : !p.installed ? 'CLI não instalado' : `${p.version || ''}${p.auth?.plan ? ' · plano ' + p.auth.plan : ''}${p.auth?.loggedIn === false ? ' · não logado' : ''}`;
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
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{tip}<br /><span className="opacity-70">Clique para ver detalhes</span></TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

function ProjectsHeader() {
  const sort = useApp((s) => s.projectSort);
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
      <IconButton tip="Abrir uma pasta como projeto" onClick={() => A.addProjectFromFolder()}>
        <Plus />
      </IconButton>
    </SectionTitle>
  );
}

function FilesHeader({ explorer }: { explorer: React.MutableRefObject<FileExplorerHandle | null> }) {
  const folder = useApp(selectCurrentFolder);
  return (
    <SectionTitle title="Arquivos">
      <IconButton tip="Atualizar" disabled={!folder} onClick={() => explorer.current?.refresh()}>
        <RefreshCw />
      </IconButton>
      <IconButton tip={folder ? `Abrir no Explorer\n${folder}` : 'Abrir no Explorer'} disabled={!folder} onClick={() => { const p = A.currentFolder(); if (p) api.openPath(p); }}>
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
          <span className="text-info">◆</span> Minha Workspace
        </div>
        <ProviderPills />
      </div>
      <div className="shrink-0 px-3 pb-2.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" className="h-8 w-full" onClick={() => A.openNewSession()}>
              <Plus /> Nova sessão
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">Nova sessão (Ctrl+N)</TooltipContent>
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
