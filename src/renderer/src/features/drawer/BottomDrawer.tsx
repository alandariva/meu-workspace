// Bottom drawer: the raw protocol stream of the active session (every JSON line in and out of
// the CLI), the process / hook / MCP logs, and the integrated terminal. DrawerBar is the
// collapsed strip shown while the drawer is closed.
import { lazy, memo, Suspense, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { create } from 'zustand';
import { Activity, ArrowDown, ChevronDown, ChevronUp, Copy, FileText, ListChecks, Loader2, Pause, Play, Plus, RotateCw, ScrollText, Search, TerminalSquare, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { basename, fmtClock, stripAnsi } from '@/lib/format';
import { useActiveSession, useApp, type DrawerTab } from '@/store/app-store';
import * as A from '@/store/actions';
import type { SessionState } from '@/store/types';
import { loadTerminalRuntime, shellName, useTerms, type TermMeta } from '@/features/terminal/term-store';
import { TasksPanel, useTasksBadge } from '@/features/tasks/TasksPanel';
import { withShortcut } from '@/features/shortcuts/keymap';

const TerminalPanel = lazy(() => import('@/features/terminal/TerminalPanel'));

type RawEntry = SessionState['raw'][number];
type LogEntry = SessionState['logs'][number];

// Drawer UI state that survives closing/reopening the drawer.
const useDrawerUi = create<{ filter: string; frozen: null | { sid: string; raw: RawEntry[]; logs: LogEntry[] } }>(() => ({ filter: '', frozen: null }));

// ------------------------------------------------------------------ helpers
function typeTag(line: string): string {
  if (!line || line[0] !== '{') return '';
  const head = line.length > 4000 ? line.slice(0, 4000) : line;
  const m = head.match(/"(?:type|method)":"([^"]+)"/);
  if (!m) return '';
  const sub = head.match(/"subtype":"([^"]+)"/);
  const ev = head.match(/"event":\{"type":"([^"]+)"/);
  return `[${m[1]}${sub ? '/' + sub[1] : ''}${ev ? ':' + ev[1] : ''}]`;
}


function prettyLine(line: string): string {
  try { return JSON.stringify(JSON.parse(line), null, 2); } catch { return stripAnsi(line); }
}

const keys = new WeakMap<object, number>();
let keySeq = 0;
const keyOf = (o: object) => { let k = keys.get(o); if (k == null) { k = ++keySeq; keys.set(o, k); } return k; };

const clockMs = (ts: number) => `${fmtClock(ts)}.${String(ts % 1000).padStart(3, '0')}`;
const selecting = () => !!window.getSelection()?.toString();

const DIR = {
  in: { arrow: '←', cls: 'text-ok', title: 'recebido do CLI' },
  out: { arrow: '→', cls: 'text-info', title: 'enviado ao CLI' },
  err: { arrow: '!', cls: 'text-warn', title: 'stderr' },
} as const;

const LEVEL: Record<string, string> = { error: 'text-err', warn: 'text-warn', warning: 'text-warn', info: 'text-text-2', debug: 'text-faint', trace: 'text-faint' };

// ------------------------------------------------------------------ rows
const RawRow = memo(function RawRow({ e, open, onToggle }: { e: RawEntry; open: boolean; onToggle: (e: RawEntry) => void }) {
  const tag = typeTag(e.line);
  const dir = DIR[e.dir] || DIR.err;
  return (
    <div
      className={cn(
        'grid cursor-pointer grid-cols-[92px_14px_minmax(0,1fr)] gap-1.5 border-b border-hairline px-2.5 py-px hover:bg-surface-2',
        open ? 'bg-surface-2/50' : 'whitespace-nowrap',
      )}
      onClick={() => { if (!selecting()) onToggle(e); }}
    >
      <span className="tabular-nums text-faint">{clockMs(e.ts)}</span>
      <span className={dir.cls} title={dir.title}>{dir.arrow}</span>
      {open ? (
        <div className="relative min-w-0">
          {tag && <div className="text-tag">{tag}</div>}
          <pre className="m-0 whitespace-pre-wrap break-all font-mono text-text-2">{prettyLine(e.line)}</pre>
          <button
            className="absolute top-0 right-0 flex items-center gap-1 rounded bg-surface-3 px-1.5 py-0.5 font-sans text-[11px] text-muted-foreground hover:text-foreground"
            onClick={(ev) => { ev.stopPropagation(); navigator.clipboard.writeText(e.line).then(() => toast.success('Linha copiada')).catch(() => {}); }}
          >
            <Copy className="size-3" /> copiar
          </button>
        </div>
      ) : (
        <span className="overflow-hidden text-ellipsis text-text-2">
          {tag && <span className="text-tag">{tag} </span>}
          {stripAnsi(e.line.length > 3000 ? e.line.slice(0, 3000) : e.line)}
        </span>
      )}
    </div>
  );
});

const LogRow = memo(function LogRow({ e }: { e: LogEntry }) {
  const raw = stripAnsi(e.text);
  const text = raw.length > 20000 ? `${raw.slice(0, 20000)}… [+${(raw.length - 20000).toLocaleString('pt-BR')} caracteres]` : raw;
  return (
    <div className="grid grid-cols-[64px_84px_minmax(0,1fr)] gap-1.5 border-b border-hairline px-2.5 py-0.5">
      <span className="tabular-nums text-faint">{fmtClock(e.ts)}</span>
      <span className="truncate text-info" title={e.source}>{e.source || ''}</span>
      <span className={cn('whitespace-pre-wrap break-words', LEVEL[e.level] || 'text-text-2')}>{text}</span>
    </div>
  );
});

// ------------------------------------------------------------------ lists
function useFollow() {
  const ref = useRef<VirtuosoHandle>(null);
  const [atBottom, setAtBottom] = useState(true);
  const jump = () => ref.current?.scrollToIndex({ index: 'LAST', align: 'end' });
  return { ref, atBottom, setAtBottom, jump };
}

function FollowButton({ show, onClick }: { show: boolean; onClick: () => void }) {
  if (!show) return null;
  return (
    <button
      className="absolute right-4 bottom-3 flex items-center gap-1 rounded-full border border-border-strong bg-surface-3 px-2.5 py-1 font-sans text-[11px] text-text-2 shadow-lg hover:text-foreground"
      onClick={onClick}
    >
      <ArrowDown className="size-3" /> seguir o final
    </button>
  );
}

function RawList({ rows }: { rows: RawEntry[] }) {
  const [open, setOpen] = useState<Set<RawEntry>>(() => new Set());
  const f = useFollow();
  const toggle = useCallback((e: RawEntry) => setOpen((cur) => { const n = new Set(cur); if (n.has(e)) n.delete(e); else n.add(e); return n; }), []);
  if (!rows.length) return <Empty text="Nenhum evento bruto." />;
  return (
    <div className="relative h-full">
      <Virtuoso
        ref={f.ref}
        className="font-mono text-[11.5px] leading-[1.55]"
        style={{ height: '100%' }}
        data={rows}
        computeItemKey={(_, e) => keyOf(e)}
        itemContent={(_, e) => <RawRow e={e} open={open.has(e)} onToggle={toggle} />}
        initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
        followOutput={(bottom) => (bottom ? 'auto' : false)}
        atBottomThreshold={40}
        atBottomStateChange={f.setAtBottom}
        increaseViewportBy={300}
      />
      <FollowButton show={!f.atBottom} onClick={f.jump} />
    </div>
  );
}

function LogList({ rows }: { rows: LogEntry[] }) {
  const f = useFollow();
  if (!rows.length) return <Empty text="Nenhum log." />;
  return (
    <div className="relative h-full">
      <Virtuoso
        ref={f.ref}
        className="font-mono text-[11.5px] leading-[1.55]"
        style={{ height: '100%' }}
        data={rows}
        computeItemKey={(_, e) => keyOf(e)}
        itemContent={(_, e) => <LogRow e={e} />}
        initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
        followOutput={(bottom) => (bottom ? 'auto' : false)}
        atBottomThreshold={40}
        atBottomStateChange={f.setAtBottom}
        increaseViewportBy={300}
      />
      <FollowButton show={!f.atBottom} onClick={f.jump} />
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">{text}</div>;
}

// ------------------------------------------------------------------ terminal tabs (header)
function TermDot({ t }: { t: TermMeta }) {
  const cls = t.status === 'running' ? 'bg-ok'
    : t.status === 'starting' ? 'animate-mw-pulse bg-warn'
      : t.status === 'error' || (t.exitCode != null && t.exitCode !== 0) ? 'bg-err' : 'bg-faint';
  return <span className={cn('size-1.5 shrink-0 rounded-full', cls)} />;
}

function TerminalTabs() {
  const list = useTerms((s) => s.list);
  const active = useTerms((s) => s.active);
  return (
    <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
      {list.map((t) => {
        const ended = t.status === 'exited' || t.status === 'error';
        const title = [
          `${t.shell || 'terminal'}`,
          t.cwd && `pasta: ${t.cwd}`,
          t.pid && `PID ${t.pid}`,
          t.status === 'exited' && `encerrado${t.exitCode != null ? ` (código ${t.exitCode})` : ''}`,
          t.error,
        ].filter(Boolean).join('\n');
        return (
          <div
            key={t.key}
            title={title}
            onClick={() => useTerms.setState({ active: t.key })}
            className={cn(
              'group flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded px-2 text-xs',
              t.key === active ? 'bg-surface-3 text-foreground' : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
            )}
          >
            <TermDot t={t} />
            <span className="max-w-44 truncate">{t.n}: {shellName(t.shell) || 'terminal'} · {basename(t.cwd) || '~'}</span>
            {t.status === 'exited' && (
              <span className={cn('text-[11px]', t.exitCode ? 'text-err' : 'text-faint')}>
                {t.exitCode != null ? `saiu (${t.exitCode})` : 'encerrado'}
              </span>
            )}
            {ended && (
              <button
                className="rounded p-0.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                title="Reiniciar o shell"
                onClick={(e) => { e.stopPropagation(); loadTerminalRuntime().then((r) => r.restartTerminal(t.key)); }}
              >
                <RotateCw className="size-3" />
              </button>
            )}
            <button
              className="rounded p-0.5 opacity-50 group-hover:opacity-100 hover:bg-surface-hover"
              title="Fechar terminal (encerra o processo)"
              onClick={(e) => { e.stopPropagation(); loadTerminalRuntime().then((r) => r.closeTerminal(t.key)); }}
            >
              <X className="size-3" />
            </button>
          </div>
        );
      })}
      <Button
        variant="ghost"
        size="xs"
        className="shrink-0 text-muted-foreground"
        title="Novo terminal na pasta da sessão / projeto ativo"
        onClick={() => loadTerminalRuntime().then((r) => r.newTerminal())}
      >
        <Plus /> novo terminal
      </Button>
    </div>
  );
}

// ------------------------------------------------------------------ drawer
const TABS: { id: DrawerTab; label: string; icon: typeof Activity }[] = [
  { id: 'raw', label: 'Eventos brutos', icon: Activity },
  { id: 'logs', label: 'Logs', icon: ScrollText },
  { id: 'terminal', label: 'Terminal', icon: TerminalSquare },
  { id: 'tasks', label: 'Tarefas', icon: ListChecks },
];

function useCounts(): Record<DrawerTab, number | null> {
  const s = useActiveSession();
  const terms = useTerms((st) => st.list.length);
  return { raw: s ? s.raw.length : null, logs: s ? s.logs.length : null, terminal: terms || null, tasks: null };
}

/** "Tarefas": a spinner while an app task runs, and how many CLI updates are waiting. */
function TasksTabExtra({ busy, updates }: { busy: boolean; updates: number }) {
  return (
    <>
      {busy ? <Loader2 className="size-3 animate-spin text-info" aria-label="tarefa em andamento" /> : null}
      {updates ? <span className="rounded bg-warn/15 px-1 text-[10.5px] leading-4 font-medium text-warn">{updates === 1 ? '1 atualização' : `${updates} atualizações`}</span> : null}
    </>
  );
}

function TabButton({ id, label, icon: Icon, count, active, onClick, extra }: { id: DrawerTab; label: string; icon: typeof Activity; count: number | null; active: boolean; onClick: () => void; extra?: ReactNode }) {
  return (
    <button
      data-drawer-tab={id}
      onClick={onClick}
      className={cn(
        'flex h-6 shrink-0 items-center gap-1.5 rounded px-2 text-xs',
        active ? 'bg-surface-3 text-foreground' : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
      )}
    >
      <Icon className="size-3.5" />
      {label}
      {count != null && <span className="text-[11px] tabular-nums text-faint">{count.toLocaleString('pt-BR')}</span>}
      {extra}
    </button>
  );
}

export function BottomDrawer() {
  const tab = useApp((st) => st.drawer.tab);
  const s = useActiveSession();
  const counts = useCounts();
  const badge = useTasksBadge();
  const filter = useDrawerUi((st) => st.filter);
  const frozenAll = useDrawerUi((st) => st.frozen);
  const termCount = useTerms((st) => st.list.length);
  const sid = s?.meta.id ?? null;
  const frozen = frozenAll && frozenAll.sid === sid ? frozenAll : null;
  const paused = !!frozen;

  const rawLive = useMemo(() => (s ? s.raw.slice() : []), [sid, s?.rawVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const logLive = useMemo(() => (s ? s.logs.slice() : []), [sid, s?.logVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const q = filter.trim().toLowerCase();
  const rawRows = useMemo(() => {
    const base = frozen ? frozen.raw : rawLive;
    return q ? base.filter((e) => e.line.toLowerCase().includes(q)) : base;
  }, [frozen, rawLive, q]);
  const logRows = useMemo(() => {
    const base = frozen ? frozen.logs : logLive;
    return q ? base.filter((e) => e.text.toLowerCase().includes(q) || (e.source || '').toLowerCase().includes(q)) : base;
  }, [frozen, logLive, q]);

  const togglePause = () => {
    if (paused || !s) useDrawerUi.setState({ frozen: null });
    else useDrawerUi.setState({ frozen: { sid: s.meta.id, raw: s.raw.slice(), logs: s.logs.slice() } });
  };
  const selectTab = (t: DrawerTab) => { if (t !== tab) A.toggleDrawer(t); };
  // The terminal panel mounts the first time it is needed and then stays mounted (hidden).
  const termMounted = tab === 'terminal' || termCount > 0;

  return (
    <div className="flex h-full min-h-0 flex-col border-t border-border bg-surface-1">
      <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-border px-1.5">
        {TABS.map((t) => <TabButton key={t.id} {...t} count={counts[t.id]} active={tab === t.id} onClick={() => selectTab(t.id)} extra={t.id === 'tasks' ? <TasksTabExtra busy={badge.running} updates={badge.updates} /> : null} />)}
        <div className="min-w-2 flex-1" />
        {tab === 'terminal' ? <TerminalTabs /> : tab === 'tasks' ? null : (
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-faint" />
              <input
                type="search"
                value={filter}
                onChange={(e) => useDrawerUi.setState({ filter: e.target.value })}
                placeholder="filtrar (texto ou tipo)…"
                className="h-6 w-56 rounded border border-border bg-surface-2 pr-2 pl-6 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring"
              />
            </div>
            <Button variant="ghost" size="xs" onClick={togglePause} disabled={!s} className={cn(paused && 'text-warn')} title={paused ? 'Retomar a atualização da lista' : 'Congelar a lista (os contadores continuam)'}>
              {paused ? <><Play /> retomar</> : <><Pause /> pausar</>}
            </Button>
            <Button variant="ghost" size="xs" disabled={!s} onClick={() => s && A.openLog(s.meta.id)} title="Mostrar o arquivo .jsonl com todo o tráfego">
              <FileText /> arquivo de log
            </Button>
          </>
        )}
        <Button variant="ghost" size="icon-xs" className="ml-0.5 shrink-0" title={withShortcut('Fechar', 'drawer.toggle')} onClick={() => A.toggleDrawer()}>
          <ChevronDown />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        {tab === 'tasks' ? <TasksPanel /> : tab !== 'terminal' && (
          !s ? <Empty text="Nenhuma sessão ativa." />
            : tab === 'raw' ? <RawList key={`raw:${sid}`} rows={rawRows} />
              : <LogList key={`logs:${sid}`} rows={logRows} />
        )}
        {termMounted && (
          <div className={tab === 'terminal' ? 'absolute inset-0' : 'hidden'}>
            <Suspense fallback={<div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Carregando terminal…</div>}>
              <TerminalPanel visible={tab === 'terminal'} />
            </Suspense>
          </div>
        )}
      </div>
    </div>
  );
}

export function DrawerBar() {
  const counts = useCounts();
  const badge = useTasksBadge();
  return (
    <div className="flex h-7 shrink-0 items-center gap-0.5 border-t border-border bg-surface-1 px-1.5">
      {TABS.map((t) => (
        <TabButton key={t.id} {...t} count={counts[t.id]} active={false} onClick={() => A.toggleDrawer(t.id)} extra={t.id === 'tasks' ? <TasksTabExtra busy={badge.running} updates={badge.updates} /> : null} />
      ))}
      <div className="flex-1" />
      <Button variant="ghost" size="icon-xs" title={withShortcut('Abrir', 'drawer.toggle')} onClick={() => A.toggleDrawer()}>
        <ChevronUp />
      </Button>
    </div>
  );
}
