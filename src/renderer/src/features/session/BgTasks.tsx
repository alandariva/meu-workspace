// Background task status, elapsed time, resource usage and available output.
import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleCheck, CircleSlash, CircleX, FileText, Square, SquareTerminal, Bot } from 'lucide-react';
import * as A from '@/store/actions';
import { useClock } from '@/store/app-store';
import type { BgStatus, BgTask } from '@/store/types';
import { fmtClock, fmtMs, truncate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Pill, Spinner } from '@/features/chat/pills';

const POLL_MS = 1500;
const statFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });

export const BG_STATUS: Record<string, { label: string; tone: 'ok' | 'err' | 'warn' | 'info' | 'muted' }> = {
  running: { label: 'rodando', tone: 'info' },
  completed: { label: 'concluída', tone: 'ok' },
  failed: { label: 'falhou', tone: 'err' },
  killed: { label: 'parada', tone: 'warn' },
  stopped: { label: 'parada', tone: 'warn' },
  lost: { label: 'encerrada com o CLI', tone: 'muted' },
};
export const bgStatus = (st: BgStatus | undefined) => BG_STATUS[st || ''] || { label: st || '?', tone: 'muted' as const };

const TYPE_LABEL: Record<string, string> = { local_bash: 'comando', local_agent: 'agente', remote_agent: 'agente remoto' };

export function StatusIcon({ status }: { status: BgStatus }) {
  if (status === 'running') return <Spinner className="mt-0.5" />;
  const cls = 'mt-0.5 size-3.5 shrink-0';
  if (status === 'completed') return <CircleCheck className={cn(cls, 'text-ok')} />;
  if (status === 'failed') return <CircleX className={cn(cls, 'text-err')} />;
  return <CircleSlash className={cn(cls, status === 'lost' ? 'text-muted-foreground' : 'text-warn')} />;
}

/** Tail of the task's output file, re-read every POLL_MS while the task runs. */
export function BgOutputView({ sessionId, task }: { sessionId: string; task: BgTask }) {
  const [out, setOut] = useState<A.BgOutput | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const pre = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const running = task.status === 'running';
  const load = useCallback(async () => {
    try { setOut(await A.readBgOutput(task.id, sessionId)); setErr(null); } catch (e: any) { setErr(e.message); }
  }, [task.id, sessionId]);
  useEffect(() => {
    void load();
    if (!running) return;
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, [load, running]);
  // One last read once the task ends, so the final lines show up.
  useEffect(() => { if (!running) void load(); }, [running, load]);
  useEffect(() => {
    const el = pre.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [out?.content]);
  if (err) return <div className="text-xs text-err">{err}</div>;
  if (!out) return <div className="text-xs text-muted-foreground">Lendo saída…</div>;
  return (
    <div>
      <div className="mb-0.5 flex items-center justify-between gap-2 text-[10.5px] tracking-[.6px] text-muted-foreground uppercase">
        <span>{running ? 'Saída (ao vivo)' : 'Saída'}{out.truncated ? ' · final do arquivo' : ''}</span>
        <span className="flex items-center gap-2 normal-case tracking-normal">
          {out.size ? `${out.size.toLocaleString('pt-BR')} bytes` : null}
          {out.outputFile && !out.missing ? (
            <button type="button" className="inline-flex items-center gap-1 text-info hover:underline" title={out.outputFile} onClick={() => A.openFile(out.outputFile!)}>
              <FileText className="size-3" /> abrir arquivo
            </button>
          ) : null}
        </span>
      </div>
      {out.content
        ? <pre ref={pre} className="mw-codebox max-h-[260px] overflow-auto" onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>{out.content}</pre>
        : <div className="text-xs text-muted-foreground">{out.missing ? 'O arquivo de saída não existe (mais).' : running ? 'Ainda sem saída…' : 'Sem saída.'}</div>}
    </div>
  );
}

function BgTaskRow({ sessionId, task, now }: { sessionId: string; task: BgTask; now: number }) {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const running = task.status === 'running';
  const st = bgStatus(task.status);
  const elapsed = (task.endedAt || now) - task.startedAt;
  const TypeIcon = task.type === 'local_bash' ? SquareTerminal : Bot;
  useEffect(() => { if (!running) setStopping(false); }, [running]);
  return (
    <div className="rounded-md bg-surface-2 px-2.5 py-1.5 text-xs">
      <div className="flex items-start gap-2">
        <StatusIcon status={task.status} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 font-medium break-words text-foreground">{task.description}</span>
            <span className="shrink-0 font-mono text-[11px] text-text-2 tabular-nums" title={`início ${fmtClock(task.startedAt)}${task.endedAt ? ` · fim ${fmtClock(task.endedAt)}` : ''}`}>{fmtMs(elapsed)}</span>
          </div>
          {task.command && task.command !== task.description
            ? <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={task.command}>{truncate(task.command, 300)}</div>
            : null}
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Pill tone={st.tone}>{st.label}</Pill>
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"><TypeIcon className="size-3" />{TYPE_LABEL[task.type || ''] || task.type || 'tarefa'}</span>
            <span className="font-mono text-[10.5px] text-faint">{task.id}</span>
            {task.stats?.cpuPercent != null && <span className="text-[11px] text-muted-foreground">CPU {statFormat.format(task.stats.cpuPercent)}%</span>}
            {task.stats?.rssKb != null && <span className="text-[11px] text-muted-foreground">Memória {statFormat.format(task.stats.rssKb / 1024)} MiB</span>}
            <span className="ml-auto flex items-center gap-1">
              {task.outputFile && <button type="button" className="rounded border border-border px-1.5 py-px text-[11px] text-text-2 hover:bg-surface-hover hover:text-foreground" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
                {open ? 'ocultar saída' : 'ver saída'}
              </button>}
              {running && (
                <button
                  type="button"
                  disabled={stopping}
                  className="inline-flex items-center gap-1 rounded border border-err/40 px-1.5 py-px text-[11px] text-err hover:bg-err/10 disabled:opacity-50"
                  onClick={() => { setStopping(true); void A.stopBgTask(task.id, sessionId).finally(() => setTimeout(() => setStopping(false), 5000)); }}
                >
                  <Square className="size-2.5 fill-current" /> {stopping ? 'parando…' : 'parar'}
                </button>
              )}
            </span>
          </div>
          {task.progress && running ? <div className="mt-1 text-[11px] break-words text-text-2">{truncate(task.progress, 300)}</div> : null}
          {task.summary && !running ? <div className="mt-1 text-[11px] break-words text-text-2">{truncate(task.summary, 400)}</div> : null}
        </div>
      </div>
      {open && task.outputFile && <div className="mt-2"><BgOutputView sessionId={sessionId} task={task} /></div>}
    </div>
  );
}

/** Running tasks first (oldest first), then finished ones (most recent first). */
export function BgTaskList({ sessionId, tasks }: { sessionId: string; tasks: BgTask[] }) {
  useClock();
  const now = Date.now();
  const running = tasks.filter((t) => t.status === 'running');
  const done = tasks.filter((t) => t.status !== 'running').reverse();
  return (
    <div className="flex flex-col gap-1.5">
      {[...running, ...done].map((t) => <BgTaskRow key={t.id} sessionId={sessionId} task={t} now={now} />)}
    </div>
  );
}
