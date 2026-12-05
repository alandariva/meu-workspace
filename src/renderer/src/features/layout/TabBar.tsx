// Center tab bar: the chat / project tab plus one tab per open file.
import { BookOpen, FileCode2, FileDiff, FolderOpen, MessageSquare, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { basename } from '@/lib/format';
import { useApp, useActiveProject, useActiveSession } from '@/store/app-store';
import * as A from '@/store/actions';

export function TabBar() {
  const tabs = useApp((s) => s.tabs);
  const activeTab = useApp((s) => s.activeTab);
  const dirty = useApp((s) => s.dirtyFiles);
  const kbOpen = useApp((s) => s.kbOpen);
  const diffView = useApp((s) => s.diffView);
  const session = useActiveSession();
  const project = useActiveProject();
  const label = session ? session.meta.title : project ? `Projeto: ${project.name}` : 'Início';
  const tab = (active: boolean) => cn(
    'group flex h-9 shrink-0 cursor-pointer items-center gap-2 border-r border-border px-3 text-[12.5px] text-muted-foreground hover:bg-surface-2 hover:text-foreground',
    active && 'bg-background text-foreground shadow-[inset_0_2px_0_var(--info)]',
  );
  return (
    <div className="flex h-9 shrink-0 overflow-x-auto border-b border-border bg-surface-1">
      <div className={tab(activeTab === 'chat')} onClick={() => A.switchTab('chat')}>
        {session || !project ? <MessageSquare className="size-3.5" /> : <FolderOpen className="size-3.5" />}
        <span className="max-w-[260px] truncate">{label}</span>
      </div>
      {kbOpen && (
        <div className={tab(activeTab === 'kb')} onClick={() => A.switchTab('kb')}>
          <BookOpen className="size-3.5 text-info" />
          <span>Conhecimento</span>
          <button
            className="rounded p-0.5 opacity-50 hover:bg-surface-3 hover:opacity-100"
            onClick={(e) => { e.stopPropagation(); A.closeTab('kb'); }}
            aria-label="Fechar Conhecimento"
          >
            <X className="size-3" />
          </button>
        </div>
      )}
      {diffView && (
        <div className={tab(activeTab === 'diff')} title={diffView.path} onClick={() => A.switchTab('diff')}>
          <FileDiff className="size-3.5 text-warn" />
          <span className="max-w-[220px] truncate">Diff: {basename(diffView.path)}</span>
          <button
            className="rounded p-0.5 opacity-50 hover:bg-surface-3 hover:opacity-100"
            onClick={(e) => { e.stopPropagation(); A.closeTab('diff'); }}
            aria-label="Fechar diff"
          >
            <X className="size-3" />
          </button>
        </div>
      )}
      {tabs.map((p) => (
        <div key={p} className={tab(activeTab === p)} title={p} onClick={() => A.switchTab(p)}>
          <FileCode2 className="size-3.5" />
          {dirty.includes(p) && <span className="text-warn">●</span>}
          <span className="max-w-[220px] truncate">{basename(p)}</span>
          <button
            className="rounded p-0.5 opacity-50 hover:bg-surface-3 hover:opacity-100"
            onClick={(e) => { e.stopPropagation(); A.closeTab(p); }}
            aria-label={`Fechar ${basename(p)}`}
          >
            <X className="size-3" />
          </button>
        </div>
      ))}
    </div>
  );
}
