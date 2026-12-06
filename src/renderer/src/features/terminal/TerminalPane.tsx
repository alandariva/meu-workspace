// "Terminal" tab of the bottom drawer (Ctrl+` by default: actions.toggleTerminal), in pieces for the
// drawer: the open terminals as tabs and a button for a new one in the folder of the session /
// project (drawer header), and the xterm area (drawer body). The xterm code loads on first use;
// after that the area stays mounted (hidden on other tabs) and the shells keep running.
import { lazy, Suspense } from 'react';
import { Loader2, Plus, RotateCw, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { IconButton } from '@/features/sidebar/IconButton';
import { currentTerminalContext, loadTerminalRuntime, selectTerminal, shellName, useProjectTerminals, type TermMeta } from './term-store';

const TerminalPanel = lazy(() => import('./TerminalPanel'));

function TermDot({ t }: { t: TermMeta }) {
  const cls = t.status === 'running' ? 'bg-ok'
    : t.status === 'starting' ? 'animate-mw-pulse bg-warn'
      : t.status === 'error' || (t.exitCode != null && t.exitCode !== 0) ? 'bg-err' : 'bg-faint';
  return <span className={cn('size-1.5 shrink-0 rounded-full', cls)} />;
}

/** Tabs of the current project. The sidebar menu can navigate to shells in other projects. */
export function TerminalTabs() {
  const { list, active } = useProjectTerminals();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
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
            onClick={() => selectTerminal(t.key)}
            className={cn(
              'group flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded px-2 text-xs',
              t.key === active ? 'bg-surface-3 text-foreground' : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
            )}
          >
            <TermDot t={t} />
            <span className="max-w-36 truncate">{t.n}: {shellName(t.shell) || 'terminal'}</span>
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
    </div>
  );
}

export function NewTerminalButton() {
  return (
    <IconButton tip="Novo terminal no projeto ativo" onClick={() => {
      const context = currentTerminalContext();
      void loadTerminalRuntime().then((r) => r.newTerminal(context));
    }}>
      <Plus />
    </IconButton>
  );
}

export function TerminalArea({ visible }: { visible: boolean }) {
  return (
    <Suspense fallback={<div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /> Carregando terminal…</div>}>
      <TerminalPanel visible={visible} />
    </Suspense>
  );
}
