// Right panel, "Arquivos" tab: the folder being shown (project/subfolder of the open session,
// or the selected project) with new file / refresh / open in the file manager, then the explorer.
import { useRef } from 'react';
import { ExternalLink, FilePlus2, FolderOpen, RefreshCw } from 'lucide-react';
import { FILE_MANAGER } from '@/lib/format';
import { projectFor, relativeTo } from '@/lib/projects.js';
import { api } from '@/store/api';
import { useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { IconButton } from '@/features/sidebar/IconButton';
import { FileExplorer, selectCurrentFolder, type FileExplorerHandle } from './FileExplorer';

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

/** "<project>/<subfolder>" so it is clear which folder the explorer shows. */
function FilesHeader({ explorer }: { explorer: React.MutableRefObject<FileExplorerHandle | null> }) {
  const folder = useApp(selectCurrentFolder);
  const projects = useApp((s) => s.projects);
  const proj = folder ? projectFor(folder, projects) : null;
  const sub = proj && folder ? relativeTo(proj.path, folder) : '';
  const label = folder ? (proj ? `${proj.name}${sub ? `/${sub}` : ''}` : baseName(folder)) : '';
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border pr-2.5 pl-3.5">
      {folder ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] text-text-2">
              <FolderOpen className="size-3.5 shrink-0 text-warn/70" />
              <span className="truncate">{label}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-[340px] break-all">{folder}</TooltipContent>
        </Tooltip>
      ) : <span className="flex-1 text-[12px] text-muted-foreground">Nenhuma pasta</span>}
      <span className="flex shrink-0 items-center gap-0.5">
        <IconButton tip="Novo arquivo" disabled={!folder} onClick={() => A.newFile(folder)}>
          <FilePlus2 />
        </IconButton>
        <IconButton tip="Atualizar" disabled={!folder} onClick={() => explorer.current?.refresh()}>
          <RefreshCw />
        </IconButton>
        <IconButton tip={folder ? `Abrir no ${FILE_MANAGER}\n${folder}` : `Abrir no ${FILE_MANAGER}`} disabled={!folder} onClick={() => { const p = A.currentFolder(); if (p) api.openPath(p); }}>
          <ExternalLink />
        </IconButton>
      </span>
    </div>
  );
}

export function FilesPanel() {
  const explorer = useRef<FileExplorerHandle | null>(null);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <FilesHeader explorer={explorer} />
      <div className="flex min-h-0 flex-1 flex-col py-1">
        <FileExplorer handleRef={explorer} />
      </div>
    </div>
  );
}
