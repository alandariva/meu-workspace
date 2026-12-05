// The diff tab: one file of the uncommitted changes, last commit against the working tree, with
// arrows to review the others in the panel's order. Monaco is loaded on demand (DiffEditor).
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Columns2, Loader2, RotateCw, Rows2, SquareArrowOutUpRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { buildChanges } from '@/lib/changes';
import { api } from '@/store/api';
import { useApp } from '@/store/app-store';
import { refreshGit, useGit, useGitFolder } from '@/store/git';
import * as A from '@/store/actions';
import type { GitDiff } from '@/store/types';
import { EditorBoundary } from '@/features/editor/EditorView';
import { STATUS_TAG } from '@/features/work/ChangesSection';

const DiffEditor = lazy(() => import('./DiffEditor'));

const UNAVAILABLE = { binary: 'Arquivo binário: não há diff de texto.', tooLarge: 'Arquivo grande demais para o diff.', directory: 'É uma pasta (submódulo ou outro repositório): não há diff de texto.' };

const Message = ({ children }: { children: ReactNode }) => <div className="flex h-full items-center justify-center gap-2 p-10 text-center text-sm text-muted-foreground">{children}</div>;
const loading = <Message><Loader2 className="size-4 animate-spin" /> Carregando diff…</Message>;

function Diff({ cwd, path }: { cwd: string; path: string }) {
  const entry = useGitFolder(cwd);
  const wholeRepo = useGit((st) => !!st.wholeRepo[cwd]);
  const layout = useApp((st) => (st.settings.diffLayout === 'unified' ? 'unified' : 'split'));
  const order = useMemo(() => (entry.data?.repo ? buildChanges(entry.data, wholeRepo).order : []), [entry.data, wholeRepo]);
  const index = order.findIndex((f) => f.path === path);
  const file = index >= 0 ? order[index] : null;
  const from = file?.from;
  const [result, setResult] = useState<{ path: string; diff?: GitDiff; error?: string } | null>(null);

  // Read again whenever git was read again (a turn ended, focus, refresh).
  useEffect(() => {
    if (!entry.at) return; // wait for the status: it tells a renamed file's old name
    let live = true;
    api.gitDiff(cwd, path, from).then(
      (diff) => { if (live) setResult({ path, diff }); },
      (e) => { if (live) setResult({ path, error: e.message }); },
    );
    return () => { live = false; };
  }, [cwd, path, from, entry.at]);

  const go = (step: number) => {
    if (!order.length) return;
    const next = index < 0 ? 0 : (index + step + order.length) % order.length;
    A.openDiff(cwd, order[next].path);
  };
  const shown = result?.path === path ? result : null;
  const d = shown?.diff;
  const tag = file ? STATUS_TAG[file.status] : null;
  const cut = path.lastIndexOf('/') + 1;
  const same = !!d && !d.unavailable && d.original === d.modified;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-surface-1 px-3 text-xs text-muted-foreground">
        <Button variant="ghost" size="icon-xs" aria-label="Arquivo anterior" title="Arquivo anterior" disabled={order.length < 2 && index >= 0} onClick={() => go(-1)}><ChevronLeft /></Button>
        <span className="shrink-0 tabular-nums">{index >= 0 ? `${index + 1} de ${order.length}` : `— de ${order.length}`}</span>
        <Button variant="ghost" size="icon-xs" aria-label="Próximo arquivo" title="Próximo arquivo" disabled={order.length < 2 && index >= 0} onClick={() => go(1)}><ChevronRight /></Button>
        <span className="flex min-w-0 font-mono" title={from ? `${from} → ${path}` : path}>
          <span className="truncate text-faint">{path.slice(0, cut)}</span>
          <span className="shrink-0 text-text-2">{path.slice(cut)}</span>
        </span>
        {tag && <span className={cn('shrink-0 rounded px-1 text-[10px] leading-4', tag.cls)}>{tag.label}</span>}
        <span className="flex-1" />
        <span className="hidden shrink-0 text-faint xl:inline">último commit → pasta de trabalho</span>
        <Button variant="ghost" size="xs" onClick={() => A.setDiffLayout(layout === 'split' ? 'unified' : 'split')} title="Alternar a visão do diff">
          {layout === 'split' ? <><Rows2 /> Unificada</> : <><Columns2 /> Lado a lado</>}
        </Button>
        <Button variant="ghost" size="icon-xs" aria-label="Ler de novo" title="Ler de novo" onClick={() => void refreshGit(cwd)}><RotateCw /></Button>
        <Button variant="ghost" size="xs" disabled={!d?.exists || d.unavailable === 'directory'} onClick={() => A.openFile(d!.absPath)}><SquareArrowOutUpRight /> Abrir arquivo</Button>
      </div>
      <div className="min-h-0 flex-1">
        {shown?.error ? <Message>Não foi possível ler o diff: {shown.error}</Message>
          : !d ? (entry.error ? <Message>Não foi possível ler o git: {entry.error}</Message> : loading)
            : d.unavailable ? <Message>{UNAVAILABLE[d.unavailable]}</Message>
              : same ? <Message>{d.eolOnly ? 'Só mudaram os finais de linha.' : file ? 'O conteúdo não mudou em relação ao último commit.' : 'Sem alterações em relação ao último commit.'}</Message>
                : (
                  <EditorBoundary path={d.absPath}>
                    <Suspense fallback={loading}>
                      <DiffEditor path={path} original={d.original} modified={d.modified} sideBySide={layout === 'split'} />
                    </Suspense>
                  </EditorBoundary>
                )}
      </div>
    </div>
  );
}

export function DiffTab() {
  const view = useApp((st) => st.diffView);
  const active = useApp((st) => st.activeTab === 'diff');
  // Unmounted while another tab is in front: nothing is read for a hidden diff.
  return view && active ? <Diff cwd={view.cwd} path={view.path} /> : null;
}
