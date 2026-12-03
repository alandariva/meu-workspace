// Vault history (git): what the AI and you changed, with the diff and a one-click undo.
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Bot, ChevronRight, FileText, Loader2, Undo2, User, HardDrive } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { fmtRelative } from '@/lib/format';
import { api } from '@/store/api';
import * as A from '@/store/actions';
import type { KbCommit } from '@/store/types';
import { openNote, useKb } from './kb-store';

function Diff({ text }: { text: string }) {
  return (
    <pre className="mt-2 max-h-[420px] overflow-auto rounded-md border border-border bg-surface-1 p-2 font-mono text-[11.5px] leading-[1.45]">
      {text.split('\n').map((l, i) => (
        <div key={i} className={cn(l.startsWith('+') && !l.startsWith('+++') && 'text-ok', l.startsWith('-') && !l.startsWith('---') && 'text-err', l.startsWith('@@') && 'text-info')}>{l || ' '}</div>
      ))}
    </pre>
  );
}

export function useHistory(limit = 60) {
  const tick = useKb((s) => s.tick);
  const [list, setList] = useState<KbCommit[] | null>(null);
  useEffect(() => {
    let alive = true;
    // Commits are grouped and written ~30 s after the change; poll a little after a change.
    const load = () => api.kbHistory(limit).then((h) => { if (alive) setList(h); }).catch(() => { if (alive) setList([]); });
    void load();
    const t = setTimeout(load, 32000);
    return () => { alive = false; clearTimeout(t); };
  }, [tick, limit]);
  return list;
}

export function CommitRow({ c, compact = false }: { c: KbCommit; compact?: boolean }) {
  const notes = useKb((s) => s.notes);
  const [open, setOpen] = useState(false);
  const [diff, setDiff] = useState<string | null>(null);
  const ext = /^kb\(externo\)/.test(c.assunto);
  const Icon = c.ia ? Bot : ext ? HardDrive : User;
  const subject = c.assunto.replace(/^kb\((ia|humano|externo)\):\s*/, '');
  const toggle = async () => {
    setOpen(!open);
    if (!diff) { try { setDiff(await api.kbShow(c.sha)); } catch (e: any) { setDiff(String(e.message)); } }
  };
  const undo = async () => {
    if (!(await A.confirm('Desfazer esta mudança?', `Cria uma nova versão desfazendo "${subject}". O histórico continua guardado.`, 'Desfazer', false))) return;
    try { await api.kbRevert(c.sha); toast.success('Mudança desfeita'); } catch (e: any) { toast.error(e.message, { duration: 8000 }); }
  };
  return (
    <div className="rounded-md px-2 py-1.5 hover:bg-surface-2">
      <div className="flex items-start gap-2">
        <Icon className={cn('mt-0.5 size-3.5 shrink-0', c.ia ? 'text-info' : 'text-muted-foreground')} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px]" title={c.assunto}>
            <span className="text-faint">{c.ia ? 'IA' : ext ? 'fora do app' : 'você'} · </span>{subject}
          </div>
          <div className="flex flex-wrap gap-x-2 text-[11px] text-faint">
            <span>{fmtRelative(c.ts)}</span>
            {c.arquivos.slice(0, compact ? 2 : 8).map((f) => {
              const n = notes.find((x) => x.path === f);
              return n
                ? <button key={f} type="button" className="inline-flex items-center gap-0.5 hover:text-info hover:underline" onClick={() => openNote(f)}><FileText className="size-3" />{n.titulo}</button>
                : <span key={f} className={cn(f.endsWith('.md') && 'line-through opacity-70')} title={f.endsWith('.md') ? 'removida' : f}>{f.split('/').pop()}</span>;
            })}
            {c.arquivos.length > (compact ? 2 : 8) && <span>+{c.arquivos.length - (compact ? 2 : 8)}</span>}
          </div>
        </div>
        {!compact && (
          <>
            <Button size="xs" variant="ghost" onClick={() => void toggle()}><ChevronRight className={cn('transition-transform', open && 'rotate-90')} /> diff</Button>
            <Button size="xs" variant="ghost" onClick={() => void undo()} title="Desfazer esta mudança"><Undo2 /> Desfazer</Button>
          </>
        )}
      </div>
      {open && (diff ? <Diff text={diff} /> : <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" /> carregando…</div>)}
    </div>
  );
}

export function ActivityView() {
  const list = useHistory(80);
  const git = useKb((s) => s.status?.git);
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[860px] px-8 py-6">
        <h2 className="mb-1 text-lg font-semibold">Atividade</h2>
        <p className="mb-4 text-xs text-muted-foreground">Cada mudança vira um commit no git do vault (agrupado por sessão, ~30 s depois). Mudanças da IA podem ser desfeitas aqui.</p>
        {git === false && <div className="mb-3 text-sm text-warn">git não encontrado: instale o git para ter histórico e desfazer.</div>}
        {!list ? <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Carregando…</div>
          : !list.length ? <div className="text-sm text-muted-foreground">Nada ainda.</div>
            : list.map((c) => <CommitRow key={c.sha} c={c} />)}
      </div>
    </div>
  );
}
