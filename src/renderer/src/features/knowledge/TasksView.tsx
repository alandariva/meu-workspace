// Every open task in the vault ("- [ ] … 📅 date"), grouped by due date; checking one edits
// the line in its note.
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { api } from '@/store/api';
import type { KbTask } from '@/store/types';
import { openNote, useKb } from './kb-store';

const addDays = (iso: string, n: number) => { const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const fmtDate = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });

export function TaskRow({ t, onToggle }: { t: KbTask; onToggle: (t: KbTask) => void }) {
  const today = useKb((s) => s.status?.today) || '';
  const late = !t.feito && t.prazo && t.prazo < today;
  return (
    <div className="group flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-surface-2">
      <input type="checkbox" className="mt-[3px] accent-[var(--info)]" checked={t.feito} onChange={() => onToggle(t)} />
      <div className="min-w-0 flex-1">
        <div className={cn('text-[13px] leading-snug', t.feito && 'text-muted-foreground line-through')}>{t.texto}</div>
        <div className="flex gap-2 text-[11px] text-faint">
          {t.prazo && <span className={cn(late && 'text-err')}>{late ? 'atrasada · ' : ''}{fmtDate(t.prazo)}</span>}
          <button type="button" className="truncate hover:text-info hover:underline" onClick={() => openNote(t.path)}>{t.titulo}</button>
        </div>
      </div>
    </div>
  );
}

export function useTasks(filters: { abertas?: boolean | null } = { abertas: true }) {
  const tick = useKb((s) => s.tick);
  const dir = useKb((s) => s.status?.dir);
  const from = useRef(dir); // the vault the tasks on screen came from
  const [tasks, setTasks] = useState<KbTask[] | null>(null);
  const key = JSON.stringify(filters);
  useEffect(() => {
    let alive = true;
    api.kbTasks(filters).then((t) => { if (alive) { from.current = dir; setTasks(t); } }).catch((e) => toast.error(e.message));
    return () => { alive = false; };
  }, [dir, tick, key]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = async (t: KbTask) => {
    try {
      setTasks((cur) => cur && cur.map((x) => (x === t ? { ...x, feito: !x.feito } : x)));
      await api.kbToggleTask(t.path, t.line, !t.feito, from.current);
    } catch (e: any) { toast.error(e.message); }
  };
  return { tasks, toggle };
}

export function TasksView() {
  const today = useKb((s) => s.status?.today) || new Date().toISOString().slice(0, 10);
  const [showDone, setShowDone] = useState(false);
  const { tasks, toggle } = useTasks({ abertas: showDone ? false : true });
  if (!tasks) return <div className="flex items-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Carregando tarefas…</div>;
  const week = addDays(today, 7);
  const groups: [string, KbTask[]][] = showDone
    ? [['Concluídas', tasks]]
    : [
      ['Atrasadas', tasks.filter((t) => t.prazo && t.prazo < today)],
      ['Hoje', tasks.filter((t) => t.prazo === today)],
      ['Próximos 7 dias', tasks.filter((t) => t.prazo && t.prazo > today && t.prazo <= week)],
      ['Depois', tasks.filter((t) => t.prazo && t.prazo > week)],
      ['Sem prazo', tasks.filter((t) => !t.prazo)],
    ];
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[760px] px-8 py-6">
        <div className="mb-4 flex items-center gap-3">
          <h2 className="text-lg font-semibold">Tarefas</h2>
          <span className="flex-1" />
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> mostrar concluídas
          </label>
        </div>
        {!tasks.length && <div className="text-sm text-muted-foreground">{showDone ? 'Nenhuma tarefa concluída.' : 'Nenhuma tarefa aberta. Escreva "- [ ] algo 📅 2026-12-10" numa nota ou peça a uma sessão para criar.'}</div>}
        {groups.filter(([, list]) => list.length).map(([title, list]) => (
          <div key={title} className="mb-5">
            <div className={cn('mb-1 text-[11px] tracking-[.6px] uppercase', title === 'Atrasadas' ? 'text-err' : 'text-faint')}>{title} ({list.length})</div>
            {list.map((t) => <TaskRow key={`${t.path}:${t.line}`} t={t} onToggle={toggle} />)}
          </div>
        ))}
      </div>
    </div>
  );
}
