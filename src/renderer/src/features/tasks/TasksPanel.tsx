// "Tarefas" tab of the bottom drawer: tasks the app runs outside a session. Left, the CLI update
// check (installed → latest, channel, validation, "Atualizar" button); right, every task with its
// status, time, live output and a stop button. Nothing here installs without a click.
import { useEffect, useRef, useState } from 'react';
import { ArrowUpCircle, RefreshCw, Square } from 'lucide-react';
import { useApp, useClock } from '@/store/app-store';
import * as T from '@/store/tasks';
import type { AppTask, AppTaskStatus, CliUpdateItem } from '@/store/types';
import { cn } from '@/lib/utils';
import { fmtClock, fmtMs, stripAnsi, truncate } from '@/lib/format';
import { Pill, Spinner } from '@/features/chat/pills';
import { StatusIcon } from '@/features/session/BgTasks';
import { PROVIDERS, ProviderDot } from '@/features/project/shared';
import { Button } from '@/components/ui/button';

const TASK_STATUS: Record<AppTaskStatus, { label: string; tone: 'ok' | 'err' | 'warn' | 'info'; icon: string }> = {
  running: { label: 'rodando', tone: 'info', icon: 'running' },
  completed: { label: 'concluída', tone: 'ok', icon: 'completed' },
  failed: { label: 'falhou', tone: 'err', icon: 'failed' },
  canceled: { label: 'interrompida', tone: 'warn', icon: 'stopped' },
};

const smallBtn = 'rounded border border-border px-1.5 py-px text-[11px] text-text-2 hover:bg-surface-hover hover:text-foreground disabled:opacity-50';

// ------------------------------------------------------------------ CLI updates
function UpdateRow({ id, it, checking }: { id: string; it: CliUpdateItem | undefined; checking: boolean }) {
  const [asking, setAsking] = useState(false);
  const note = it?.updateAvailable ? T.validationNote(it.validation, it.latest) : null;
  let pill: { tone: 'ok' | 'err' | 'warn' | 'info' | 'muted'; text: string };
  if (!it) pill = checking ? { tone: 'muted', text: 'verificando…' } : { tone: 'muted', text: 'não verificado' };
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

function UpdatesCard() {
  const u = useApp((s) => s.updates);
  const checking = !!u?.checking;
  const n = T.updatesCount(u);
  return (
    <div className="flex min-h-0 flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="text-[11px] font-medium tracking-[.6px] whitespace-nowrap text-muted-foreground uppercase">Atualizações dos CLIs</span>
        {n ? <Pill tone="warn">{n}</Pill> : null}
        <span className="ml-auto flex items-center gap-1.5 text-[11px] whitespace-nowrap text-faint">
          {checking ? 'verificando…' : u?.checkedAt ? <span title={`Última verificação: ${new Date(u.checkedAt).toLocaleString('pt-BR')}`}>às {fmtClock(u.checkedAt)}</span> : null}
          <Button variant="ghost" size="xs" disabled={checking} onClick={() => void T.checkUpdates()} title="Consulta a última versão publicada de cada CLI (não instala nada)">
            {checking ? <Spinner className="size-3" /> : <RefreshCw />} Verificar agora
          </Button>
        </span>
      </div>
      {PROVIDERS.map((id) => <UpdateRow key={id} id={id} it={u?.items[id]} checking={checking || !u} />)}
      <div className="text-[11px] leading-snug text-faint">
        Verificado ao abrir o app, pelo registro do npm. Nada é instalado sozinho: o botão Atualizar mostra o comando e pede confirmação.
      </div>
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

function TaskRow({ task, now, initiallyOpen }: { task: AppTask; now: number; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const running = task.status === 'running';
  const st = TASK_STATUS[task.status] || TASK_STATUS.failed;
  const elapsed = (task.endedAt || now) - task.startedAt;
  return (
    <div className="rounded-md bg-surface-2 px-2.5 py-1.5 text-xs" data-task-id={task.id}>
      <div className="flex items-start gap-2">
        <StatusIcon status={st.icon} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 font-medium break-words text-foreground">{task.title}</span>
            <span className="shrink-0 font-mono text-[11px] text-text-2 tabular-nums" title={`início ${fmtClock(task.startedAt)}${task.endedAt ? ` · fim ${fmtClock(task.endedAt)}` : ''}`}>{fmtMs(elapsed)}</span>
          </div>
          {task.detail ? <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={task.detail}>{task.detail}</div> : null}
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Pill tone={st.tone}>{task.canceling && running ? 'interrompendo…' : st.label}</Pill>
            <span className="text-[11px] text-faint">{fmtClock(task.startedAt)}</span>
            <span className="ml-auto flex items-center gap-1">
              <button type="button" className={smallBtn} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? 'ocultar saída' : 'ver saída'}</button>
              {running && task.cancelable ? (
                <button
                  type="button"
                  disabled={task.canceling}
                  className="inline-flex items-center gap-1 rounded border border-err/40 px-1.5 py-px text-[11px] text-err hover:bg-err/10 disabled:opacity-50"
                  onClick={() => void T.cancelTask(task)}
                >
                  <Square className="size-2.5 fill-current" /> {task.canceling ? 'parando…' : 'parar'}
                </button>
              ) : null}
            </span>
          </div>
          {running && task.progress ? <div className="mt-1 text-[11px] break-words text-text-2">{truncate(task.progress, 300)}</div> : null}
          {!running && task.summary ? <div className={cn('mt-1 text-[11px] break-words', task.status === 'failed' ? 'text-err' : 'text-text-2')}>{truncate(task.summary, 600)}</div> : null}
        </div>
      </div>
      {open ? <div className="mt-2"><TaskOutput task={task} /></div> : null}
    </div>
  );
}

function TaskList() {
  useClock();
  const tasks = useApp((s) => s.tasks);
  const now = Date.now();
  if (!tasks.length) return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">Nenhuma tarefa do app ainda.</div>;
  const running = tasks.filter((t) => t.status === 'running');
  const done = tasks.filter((t) => t.status !== 'running').reverse();
  const latest = tasks[tasks.length - 1]?.id;
  return (
    <div className="flex flex-col gap-1.5">
      {[...running, ...done].map((t) => <TaskRow key={t.id} task={t} now={now} initiallyOpen={t.status === 'running' || t.id === latest} />)}
    </div>
  );
}

export function TasksPanel() {
  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(300px,400px)_minmax(0,1fr)] gap-3 p-2.5">
      <div className="min-h-0 overflow-auto pr-1"><UpdatesCard /></div>
      <div className="flex min-h-0 flex-col">
        <div className="mb-1.5 text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase">Tarefas do app</div>
        <div className="min-h-0 flex-1 overflow-auto pr-1"><TaskList /></div>
      </div>
    </div>
  );
}

/** For the drawer tab: is a task running, and how many CLIs have an update. */
export function useTasksBadge() {
  const running = useApp((s) => s.tasks.some((t) => t.status === 'running'));
  const updates = useApp((s) => T.updatesCount(s.updates));
  return { running, updates };
}
