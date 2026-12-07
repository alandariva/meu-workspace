// Tasks the app runs outside a session, with progress and expandable results.
import { useEffect, useId, useRef, useState } from 'react';
import { ArrowUpCircle, ChevronRight, RefreshCw, Square } from 'lucide-react';
import { useApp, useClock } from '@/store/app-store';
import * as T from '@/store/tasks';
import type { AppTask, AppTaskStatus, CliUpdateItem } from '@/store/types';
import { cn } from '@/lib/utils';
import { fmtClock, fmtMs, stripAnsi, truncate } from '@/lib/format';
import { Pill, Spinner } from '@/features/chat/pills';
import { StatusIcon } from '@/features/session/BgTasks';
import { PROVIDERS, ProviderDot } from '@/features/project/shared';
import { Button } from '@/components/ui/button';

const TASK_STATUS: Record<AppTaskStatus, { label: string; icon: string }> = {
  running: { label: 'em andamento', icon: 'running' },
  completed: { label: 'concluída', icon: 'completed' },
  failed: { label: 'falhou', icon: 'failed' },
  canceled: { label: 'interrompida', icon: 'stopped' },
};

// ------------------------------------------------------------------ CLI updates
function UpdateRow({ id, it }: { id: string; it: CliUpdateItem | undefined }) {
  const [asking, setAsking] = useState(false);
  const note = it?.updateAvailable ? T.validationNote(it.validation, it.latest) : null;
  let pill: { tone: 'ok' | 'err' | 'warn' | 'info' | 'muted'; text: string };
  if (!it) pill = { tone: 'muted', text: 'não verificado' };
  else if (!it.installed) pill = { tone: 'muted', text: 'não instalado' };
  else if (it.error) pill = { tone: 'err', text: 'erro' };
  else if (it.updatingTaskId) pill = { tone: 'info', text: 'atualizando…' };
  else if (it.updateAvailable) pill = { tone: 'warn', text: 'atualização disponível' };
  else pill = { tone: 'ok', text: 'atualizado' };
  const name = it?.name || id;
  return (
    <div className="rounded-md bg-surface-2 px-2.5 py-1.5 text-xs">
      <div className="flex items-center gap-2">
        <ProviderDot provider={id} />
        <span className="font-medium text-foreground">{name}</span>
        <Pill tone={pill.tone}>{pill.text}</Pill>
        <span className="ml-auto shrink-0">
          {it?.updatingTaskId ? <Spinner /> : it?.updateAvailable && it.command ? (
            <Button
              size="xs"
              disabled={asking}
              title={`Mostra o comando e pede confirmação antes de rodar: ${it.command}`}
              onClick={() => { setAsking(true); void T.runUpdate(it.id).finally(() => setAsking(false)); }}
            >
              <ArrowUpCircle /> Atualizar
            </Button>
          ) : null}
        </span>
      </div>
      {it?.installed ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-2">
          <span className="font-mono">{it.version || '?'}{it.latest && it.latest !== it.version ? <> → <span className={cn(it.updateAvailable && 'text-warn')}>{it.latest}</span></> : null}</span>
          {it.channel ? <span className="text-muted-foreground">canal {it.channel}</span> : null}
          {it.command && it.updateAvailable ? <code className="truncate rounded bg-surface-3 px-1 font-mono text-[10.5px]" title={it.path || undefined}>{it.command}</code> : null}
        </div>
      ) : null}
      {it?.error ? <div className="mt-1 text-[11px] break-words text-err">{it.error}</div> : null}
      {note ? <div className={cn('mt-1 text-[11px]', note.tone === 'warn' ? 'text-warn' : 'text-muted-foreground')}>{note.tone === 'warn' ? '⚠ ' : ''}{note.text}</div> : null}
      {it?.updateAvailable && !it.command && it.manual ? <div className="mt-1 text-[11px] text-muted-foreground">{it.manual}</div> : null}
    </div>
  );
}

function UpdateResults({ taskId }: { taskId: string }) {
  const u = useApp((s) => s.updates?.taskId === taskId ? s.updates : null);
  if (!u) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <Button className="self-end" variant="ghost" size="xs" disabled={u.checking} onClick={() => void T.checkUpdates()}>
        {u.checking ? <Spinner className="size-3" /> : <RefreshCw />} Verificar agora
      </Button>
      {!u.checking && PROVIDERS.map((id) => <UpdateRow key={id} id={id} it={u.items[id]} />)}
    </div>
  );
}

// ------------------------------------------------------------------ tasks
function TaskOutput({ task }: { task: AppTask }) {
  const pre = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = pre.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [task.output]);
  if (!task.output) return <div className="text-[11px] text-muted-foreground">{task.status === 'running' ? 'Ainda sem saída…' : 'Sem saída.'}</div>;
  return (
    <pre
      ref={pre}
      className="mw-codebox max-h-[220px] overflow-auto"
      onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}
    >
      {task.outputDropped ? `… [${task.outputDropped.toLocaleString('pt-BR')} caracteres do início omitidos]\n` : ''}
      {stripAnsi(task.output)}
    </pre>
  );
}

function TaskRow({ task, now }: { task: AppTask; now: number }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const running = task.status === 'running';
  const st = TASK_STATUS[task.status] || TASK_STATUS.failed;
  const elapsed = (task.endedAt || now) - task.startedAt;
  const summary = running ? task.progress : task.summary;
  return (
    <div className="rounded-md text-xs" data-task-id={task.id}>
      <button
        type="button"
        className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-2 focus-visible:outline focus-visible:outline-ring"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen((o) => !o)}
      >
        <StatusIcon status={st.icon} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-foreground" title={task.title}>{task.title}</span>
          <span className="block truncate text-[11px] text-muted-foreground">
            {task.canceling && running ? 'interrompendo…' : st.label}{!open && summary ? ` · ${truncate(summary, 300)}` : ''}
          </span>
        </span>
        <span className="shrink-0 font-mono text-[11px] text-faint tabular-nums">{running ? fmtMs(elapsed) : fmtClock(task.endedAt ?? task.startedAt)}</span>
        <ChevronRight aria-hidden="true" className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
      </button>
      <div id={detailsId} hidden={!open}>
        {open && (
          <div className="space-y-2 px-2 pt-1 pb-2">
            {task.detail && <div className="text-[11px] break-words text-muted-foreground">{task.detail}</div>}
            {summary && <div className={cn('text-[11px] break-words', task.status === 'failed' ? 'text-err' : 'text-text-2')}>{summary}</div>}
            {running && task.cancelable && (
              <Button size="xs" variant="outline" disabled={task.canceling} onClick={() => void T.cancelTask(task)}>
                <Square /> {task.canceling ? 'Interrompendo…' : 'Interromper'}
              </Button>
            )}
            {task.kind === 'updates-check' && <UpdateResults taskId={task.id} />}
            <TaskOutput task={task} />
          </div>
        )}
      </div>
    </div>
  );
}

export function TasksPanel() {
  useClock();
  const tasks = useApp((s) => s.tasks);
  const now = Date.now();
  if (!tasks.length) return <div className="px-2.5 py-2 text-xs text-muted-foreground">Nenhuma tarefa do app ainda.</div>;
  const running = tasks.filter((t) => t.status === 'running');
  const done = tasks.filter((t) => t.status !== 'running').reverse();
  return (
    <div className="min-h-0 flex-1 divide-y divide-border overflow-y-auto px-2.5 pt-1 pb-2.5">
      {[...running, ...done].map((t) => <TaskRow key={t.id} task={t} now={now} />)}
    </div>
  );
}

/** For the sidebar tab: is a task running, and how many CLIs have an update. */
export function useTasksBadge() {
  const running = useApp((s) => s.tasks.some((t) => t.status === 'running'));
  const updates = useApp((s) => T.updatesCount(s.updates));
  return { running, updates };
}
