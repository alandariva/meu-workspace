// Center tab bar: the chat / project tab plus one tab per open file.
// Middle click closes a tab; right click offers close / others / left / right / all.
import type { ReactNode } from 'react';
import { BookOpen, FileCode2, FileDiff, FolderOpen, MessageSquare, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { basename } from '@/lib/format';
import { useApp, useActiveProject, useActiveSession } from '@/store/app-store';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import * as A from '@/store/actions';

export function TabBar({ className }: { className?: string }) {
  const tabs = useApp((s) => s.tabs);
  const activeTab = useApp((s) => s.activeTab);
  const dirty = useApp((s) => s.dirtyFiles);
  const kbOpen = useApp((s) => s.kbOpen);
  const diffView = useApp((s) => s.diffView);
  const session = useActiveSession();
  const project = useActiveProject();
  const label = session ? session.meta.title : project ? `Projeto: ${project.name}` : 'Início';
  // Every tab in display order; the chat tab is the only one that can't be closed.
  const order = ['chat', ...(kbOpen ? ['kb'] : []), ...(diffView ? ['diff'] : []), ...tabs];
  const closable = order.filter((t) => t !== 'chat');

  const item = (id: string, title: string | undefined, content: ReactNode, closeLabel?: string) => {
    const i = order.indexOf(id);
    const others = closable.filter((t) => t !== id);
    const left = order.slice(0, i).filter((t) => t !== 'chat');
    const right = order.slice(i + 1);
    const canClose = id !== 'chat';
    return (
      <ContextMenu key={id}>
        <ContextMenuTrigger asChild>
          <div
            className={cn(
              'group flex shrink-0 cursor-pointer items-center gap-2 border-r border-border px-3 text-[12.5px] text-muted-foreground hover:bg-surface-2 hover:text-foreground',
              activeTab === id && 'bg-background text-foreground shadow-[inset_0_2px_0_var(--info)]',
            )}
            title={title}
            onClick={() => A.switchTab(id)}
            // Middle button: no autoscroll, and the tab closes on release.
            onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
            onAuxClick={(e) => { if (e.button === 1 && canClose) { e.preventDefault(); A.closeTab(id); } }}
          >
            {content}
            {canClose && (
              <button
                className="rounded p-0.5 opacity-50 hover:bg-surface-3 hover:opacity-100"
                onClick={(e) => { e.stopPropagation(); A.closeTab(id); }}
                aria-label={closeLabel}
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-56 text-[12.5px]">
          <ContextMenuItem disabled={!canClose} onSelect={() => A.closeTab(id)}>Fechar</ContextMenuItem>
          <ContextMenuItem disabled={!others.length} onSelect={() => A.closeTabs(others, id)}>Fechar as outras</ContextMenuItem>
          <ContextMenuItem disabled={!left.length} onSelect={() => A.closeTabs(left, id)}>Fechar as abas à esquerda</ContextMenuItem>
          <ContextMenuItem disabled={!right.length} onSelect={() => A.closeTabs(right, id)}>Fechar as abas à direita</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem disabled={!closable.length} onSelect={() => A.closeTabs(closable)}>Fechar todas</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  return (
    <div className={cn('flex h-9 shrink-0 overflow-x-auto border-b border-border bg-surface-1', className)}>
      {item('chat', undefined, <>
        {session || !project ? <MessageSquare className="size-3.5" /> : <FolderOpen className="size-3.5" />}
        <span className="max-w-[260px] truncate">{label}</span>
      </>)}
      {kbOpen && item('kb', undefined, <>
        <BookOpen className="size-3.5 text-info" />
        <span>Conhecimento</span>
      </>, 'Fechar Conhecimento')}
      {diffView && item('diff', diffView.path, <>
        <FileDiff className="size-3.5 text-warn" />
        <span className="max-w-[220px] truncate">Diff: {basename(diffView.path)}</span>
      </>, 'Fechar diff')}
      {tabs.map((p) => item(p, p, <>
        <FileCode2 className="size-3.5" />
        {dirty.includes(p) && <span className="text-warn">●</span>}
        <span className="max-w-[220px] truncate">{basename(p)}</span>
      </>, `Fechar ${basename(p)}`))}
    </div>
  );
}
