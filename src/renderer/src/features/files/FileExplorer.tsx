// File explorer of the current folder (active session cwd, else the active project): a lazy
// tree loaded with window.api.listDir, virtualized so huge folders stay cheap. Lives in the
// right panel's "Arquivos" tab (FilesPanel).
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso } from 'react-virtuoso';
import {
  AlertTriangle, ChevronRight, File, FileCode2, FileCog, FileImage, FileText, Folder, FolderOpen, Loader2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { api } from '@/store/api';
import { sessions, useApp, type AppState } from '@/store/app-store';
import * as A from '@/store/actions';

type Entry = { name: string; path: string; dir: boolean; heavy: boolean; hidden: boolean };
type DirState = Entry[] | { error: string };

type Row =
  | { kind: 'entry'; e: Entry; depth: number; open: boolean }
  | { kind: 'loading'; key: string; depth: number }
  | { kind: 'error'; key: string; depth: number; message: string }
  | { kind: 'empty'; key: string; depth: number };

/** Same rule as actions.currentFolder(), as a selector so the tree follows the selection. */
export const selectCurrentFolder = (st: AppState): string | null => {
  const s = st.activeId ? sessions.get(st.activeId) : null;
  if (s) return s.meta.cwd;
  return st.projects.find((p) => p.id === st.activeProjectId)?.path || null;
};

const CODE = new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'cs', 'cpp', 'c', 'h', 'php', 'html', 'css', 'scss', 'sh', 'ps1', 'lua', 'kt', 'swift']);
const CONF = new Set(['json', 'jsonl', 'yml', 'yaml', 'toml', 'ini', 'env', 'lock', 'xml']);
const TEXT = new Set(['md', 'txt', 'log', 'csv', 'rst']);
const IMG = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'bmp']);

function FileIcon({ name }: { name: string }) {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  const cls = 'size-3.5 shrink-0';
  if (CODE.has(ext)) return <FileCode2 className={cn(cls, 'text-info/80')} />;
  if (CONF.has(ext)) return <FileCog className={cn(cls, 'text-tool/80')} />;
  if (TEXT.has(ext)) return <FileText className={cn(cls, 'text-text-2')} />;
  if (IMG.has(ext)) return <FileImage className={cn(cls, 'text-think/80')} />;
  return <File className={cn(cls, 'text-muted-foreground')} />;
}

const TreeRow = memo(function TreeRow({ row, active, onToggle }: { row: Row; active: boolean; onToggle: (e: Entry) => void }) {
  const pad = { paddingLeft: 6 + row.depth * 12 };
  if (row.kind === 'loading') {
    return <div style={pad} className="flex h-[22px] items-center gap-1 pl-1.5 text-xs text-muted-foreground"><Loader2 className="ml-4 size-3 animate-spin" />carregando…</div>;
  }
  if (row.kind === 'empty') {
    return <div style={pad} className="flex h-[22px] items-center pl-[22px] text-xs text-faint italic">vazia</div>;
  }
  if (row.kind === 'error') {
    return <div style={pad} title={row.message} className="flex h-[22px] items-center gap-1 truncate text-xs text-warn"><AlertTriangle className="ml-4 size-3 shrink-0" />{row.message}</div>;
  }
  const { e, open } = row;
  return (
    <div
      role="treeitem"
      aria-expanded={e.dir ? open : undefined}
      aria-selected={active}
      title={e.path}
      style={pad}
      onClick={() => (e.dir ? onToggle(e) : A.openFile(e.path))}
      className={cn(
        'flex h-[22px] cursor-pointer items-center gap-1 rounded pr-1.5 whitespace-nowrap text-text-2 hover:bg-surface-2 hover:text-foreground',
        (e.hidden || e.heavy) && 'opacity-55',
        active && 'bg-surface-3 text-foreground hover:bg-surface-3',
      )}
    >
      <span className="flex w-3 shrink-0 justify-center text-muted-foreground">
        {e.dir && <ChevronRight className={cn('size-3 transition-transform', open && 'rotate-90')} />}
      </span>
      {e.dir
        ? (open ? <FolderOpen className="size-3.5 shrink-0 text-warn/80" /> : <Folder className="size-3.5 shrink-0 text-warn/80" />)
        : <FileIcon name={e.name} />}
      <span className="truncate">{e.name}</span>
    </div>
  );
});

export interface FileExplorerHandle { refresh: () => void }

export function FileExplorer({ handleRef }: { handleRef?: React.MutableRefObject<FileExplorerHandle | null> }) {
  const root = useApp(selectCurrentFolder);
  const fileTreeTick = useApp((s) => s.fileTreeTick);
  const activeTab = useApp((s) => s.activeTab);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [dirs, setDirs] = useState<Map<string, DirState>>(() => new Map());
  const rootRef = useRef(root);
  const loading = useRef(new Set<string>());

  const fetchDirs = useCallback(async (paths: string[]): Promise<[string, DirState][]> => {
    return Promise.all(paths.map(async (d): Promise<[string, DirState]> => {
      try { return [d, await api.listDir(d)]; } catch (e: any) { return [d, { error: e?.message || String(e) }]; }
    }));
  }, []);

  // New folder: start over with only the root open.
  useEffect(() => {
    rootRef.current = root;
    loading.current.clear();
    setExpanded(new Set(root ? [root] : []));
    setDirs(new Map());
  }, [root]);

  // Flatten the visible part of the tree; collect open folders that still need loading.
  const { rows, missing, reachable } = useMemo(() => {
    const out: Row[] = [];
    const miss: string[] = [];
    const reach: string[] = [];
    const walk = (dir: string, depth: number) => {
      reach.push(dir);
      const d = dirs.get(dir);
      if (!d) { miss.push(dir); out.push({ kind: 'loading', key: `${dir}#loading`, depth }); return; }
      if (!Array.isArray(d)) { out.push({ kind: 'error', key: `${dir}#err`, depth, message: d.error }); return; }
      if (!d.length && depth > 0) { out.push({ kind: 'empty', key: `${dir}#empty`, depth }); return; }
      for (const e of d) {
        const open = e.dir && expanded.has(e.path);
        out.push({ kind: 'entry', e, depth, open });
        if (open) walk(e.path, depth + 1);
      }
    };
    if (root && expanded.has(root)) walk(root, 0);
    return { rows: out, missing: miss, reachable: reach };
  }, [root, dirs, expanded]);

  const missingKey = missing.join('\n');
  useEffect(() => {
    const todo = missing.filter((d) => !loading.current.has(d));
    if (!todo.length) return;
    const r = rootRef.current;
    for (const d of todo) loading.current.add(d);
    fetchDirs(todo).then((res) => {
      for (const d of todo) loading.current.delete(d);
      if (rootRef.current !== r) return;
      setDirs((prev) => { const next = new Map(prev); for (const [d, v] of res) next.set(d, v); return next; });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missingKey, fetchDirs]);

  // Reload every visible folder at once and swap atomically (no flicker); collapsed folders
  // are dropped from the cache and reload when opened again.
  const reachableRef = useRef(reachable);
  reachableRef.current = reachable;
  const refresh = useCallback(async () => {
    const r = rootRef.current;
    if (!r) return;
    const res = await fetchDirs(reachableRef.current.length ? reachableRef.current : [r]);
    if (rootRef.current !== r) return;
    setDirs(new Map(res));
  }, [fetchDirs]);
  if (handleRef) handleRef.current = { refresh };

  // The agent edited or ran something in this folder: refresh shortly after.
  const firstTick = useRef(fileTreeTick);
  useEffect(() => {
    if (fileTreeTick === firstTick.current) return;
    const t = setTimeout(refresh, 400);
    return () => clearTimeout(t);
  }, [fileTreeTick, refresh]);

  const onToggle = useCallback((e: Entry) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(e.path)) next.delete(e.path); else next.add(e.path);
      return next;
    });
  }, []);

  if (!root) return <div className="px-3 py-2 text-xs text-muted-foreground">Abra uma sessão para ver os arquivos da pasta.</div>;
  if (!rows.length && dirs.has(root)) return <div className="px-3 py-2 text-xs text-muted-foreground">Pasta vazia.</div>;

  return (
    <Virtuoso
      role="tree"
      aria-label="Arquivos"
      className="min-h-0 flex-1"
      style={{ height: '100%' }}
      data={rows}
      fixedItemHeight={22}
      increaseViewportBy={200}
      computeItemKey={(_, row) => (row.kind === 'entry' ? row.e.path : row.key)}
      itemContent={(_, row) => (
        <div className="px-1 text-[12.5px]">
          <TreeRow row={row} active={row.kind === 'entry' && row.e.path === activeTab} onToggle={onToggle} />
        </div>
      )}
    />
  );
}
