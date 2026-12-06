// "Terminal" tab of the bottom drawer (Ctrl+` by default: actions.toggleTerminal), in pieces for the
// drawer: the open terminals as tabs and a button for a new one in the folder of the session /
// project (drawer header), and the xterm area (drawer body). The xterm code loads on first use;
// after that the area stays mounted (hidden on other tabs) and the shells keep running.
import { lazy, Suspense } from 'react';
import { Loader2, Plus, RotateCw, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { projectFor } from '@/lib/projects.js';
import { useApp } from '@/store/app-store';
import { IconButton } from '@/features/sidebar/IconButton';
import { selectCurrentFolder } from '@/features/files/file-actions';
import { loadTerminalRuntime, shellName, terminalProject, useTerms, type TermMeta } from './term-store';

const TerminalPanel = lazy(() => import('./TerminalPanel'));

function TermDot({ t }: { t: TermMeta }) {
  const cls = t.status === 'running' ? 'bg-ok'
    : t.status === 'starting' ? 'animate-mw-pulse bg-warn'
      : t.status === 'error' || (t.exitCode != null && t.exitCode !== 0) ? 'bg-err' : 'bg-faint';
  return <span className={cn('size-1.5 shrink-0 rounded-full', cls)} />;
}

/**
 * The terminals as tabs: first the ones of the project being shown, then (after a thin line, dimmed)
 * the ones of other projects, which keep running too; their project is in the tooltip.
 */
export function TerminalTabs() {
  const list = useTerms((s) => s.list);
  const active = useTerms((s) => s.active);
  const projects = useApp((s) => s.projects);
  const folder = useApp(selectCurrentFolder);
  const here = folder ? projectFor(folder, projects) : null;
  const projectOf = new Map(list.map((t) => [t.key, terminalProject(t, projects)]));
  const isHere = (t: TermMeta) => (projectOf.get(t.key)?.id ?? null) === (here?.id ?? null);
  const mine = list.filter(isHere);
  const others = list.filter((t) => !isHere(t));
  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
      {[...mine, ...others].map((t, i) => {
        const ended = t.status === 'exited' || t.status === 'error';
        const other = i >= mine.length;
        const proj = projectOf.get(t.key);
        const title = [
          other ? `Outro projeto: ${proj ? proj.name : 'sem projeto'}` : '',
          `${t.shell || 'terminal'}`,
          t.cwd && `pasta: ${t.cwd}`,
          t.pid && `PID ${t.pid}`,
          t.status === 'exited' && `encerrado${t.exitCode != null ? ` (código ${t.exitCode})` : ''}`,
          t.error,
        ].filter(Boolean).join('\n');
        return (
          <div key={t.key} className="flex shrink-0 items-center">
          {other && i === mine.length && mine.length > 0 && <span className="mx-1 h-4 w-px bg-border" aria-hidden />}
          <div
            title={title}
            onClick={() => useTerms.setState({ active: t.key })}
            className={cn(
              'group flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded px-2 text-xs',
              t.key === active ? 'bg-surface-3 text-foreground' : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
              other && t.key !== active && 'opacity-60',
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
          </div>
        );
      })}
    </div>
  );
}

export function NewTerminalButton() {
  return (
    <IconButton tip="Novo terminal na pasta da sessão / projeto ativo" onClick={() => loadTerminalRuntime().then((r) => r.newTerminal())}>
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
