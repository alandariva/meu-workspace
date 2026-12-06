import { useRef, useState, type FormEvent } from 'react';
import { Pencil, Plus, StickyNote, Trash2, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import * as A from '@/store/actions';
import { setApp, useApp } from '@/store/app-store';
import type { PlanningNote, PlanningNoteChange, PlanningTarget } from '@/store/types';

const noteCount = (count: number) => `${count} ${count === 1 ? 'nota de planejamento' : 'notas de planejamento'}`;

export function PlanningNotesBadge({ count }: { count: number }) {
  if (!count) return null;
  return (
    <span role="img" className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] text-warn" title={noteCount(count)} aria-label={noteCount(count)}>
      <TriangleAlert className="size-3" aria-hidden /> {count}
    </span>
  );
}

export function PlanningNotesButton({ target, count, compact }: { target: PlanningTarget; count: number; compact?: boolean }) {
  const label = count ? noteCount(count) : 'Notas de planejamento';
  return (
    <Button type="button" variant={count ? 'outline' : 'ghost'} size={compact && !count ? 'icon-xs' : 'xs'}
      title={label} aria-label={label} className={cn('h-7 text-xs', count ? 'border-warn/40 bg-warn/10 text-warn hover:bg-warn/15 hover:text-warn' : 'text-muted-foreground')}
      onClick={() => setApp({ planningTarget: target })}>
      {count ? <TriangleAlert aria-hidden /> : <StickyNote aria-hidden />}
      {compact ? (count > 0 ? count : null) : (count ? `${count} ${count === 1 ? 'nota' : 'notas'}` : 'Notas')}
    </Button>
  );
}

function NotesForm({ target, title, notes }: { target: PlanningTarget; title: string; notes: PlanningNote[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editor = useRef<HTMLTextAreaElement>(null);

  const apply = async (change: PlanningNoteChange) => {
    setBusy(true);
    setError('');
    try {
      await A.changePlanningNote(target, change);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const reset = () => { setEditing(null); setText(''); setError(''); };
  const save = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (busy || !text.trim()) return;
    if (await apply(editing ? { id: editing, text } : { text })) reset();
  };
  const remove = async (note: PlanningNote) => {
    if (!(await A.confirm('Excluir nota de planejamento?', 'A nota será removida deste planejamento.', 'Excluir'))) return;
    if (await apply({ id: note.id, text: null }) && editing === note.id) reset();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Notas de planejamento</DialogTitle>
        <DialogDescription>{target.kind === 'project' ? 'Projeto' : 'Sessão'} · {title}</DialogDescription>
      </DialogHeader>
      {!!notes.length && <div className="min-h-0 space-y-2 overflow-y-auto pr-1">
        {notes.map((note) => (
          <div key={note.id} className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2">
            <TriangleAlert className="mt-1 size-3.5 shrink-0 text-warn" aria-hidden />
            <p className="min-w-0 flex-1 pt-0.5 text-sm break-words whitespace-pre-wrap">{note.text}</p>
            <Button type="button" variant="ghost" size="icon-xs" title="Editar nota" aria-label="Editar nota" disabled={busy} onClick={() => {
              setEditing(note.id);
              setText(note.text);
              setError('');
              editor.current?.focus();
            }}><Pencil /></Button>
            <Button type="button" variant="ghost" size="icon-xs" className="hover:text-err" title="Excluir nota" aria-label="Excluir nota"
              disabled={busy} onClick={() => void remove(note)}><Trash2 /></Button>
          </div>
        ))}
      </div>}
      <form className="flex shrink-0 flex-col gap-2" onSubmit={(ev) => void save(ev)}>
        <Label htmlFor="planning-note-text">{editing ? 'Editar nota' : 'Nova nota'}</Label>
        <Textarea id="planning-note-text" ref={editor} rows={4} value={text} disabled={busy}
          placeholder="Funcionalidade, correção ou plano para depois…" onChange={(ev) => setText(ev.target.value)} />
        {error && <p role="alert" className="text-xs text-err">{error}</p>}
        <div className="flex justify-end gap-2">
          {editing && <Button type="button" variant="ghost" disabled={busy} onClick={reset}>Cancelar edição</Button>}
          <Button type="submit" disabled={busy || !text.trim()}>
            {editing ? 'Salvar edição' : <><Plus /> Adicionar nota</>}
          </Button>
        </div>
      </form>
    </>
  );
}

export function PlanningNotesDialog() {
  const target = useApp((state) => state.planningTarget);
  const owner = useApp((state) => target?.kind === 'project'
    ? state.projects.find((p) => p.id === target.id)
    : state.metas.find((m) => m.id === target?.id));
  return (
    <Dialog open={!!target && !!owner} onOpenChange={(open) => { if (!open) setApp({ planningTarget: null }); }}>
      {target && owner && (
        <DialogContent className="flex max-h-[calc(100vh-48px)] flex-col sm:max-w-lg">
          <NotesForm key={`${target.kind}:${target.id}`} target={target} title={'name' in owner ? owner.name : owner.title} notes={owner.planningNotes || []} />
        </DialogContent>
      )}
    </Dialog>
  );
}
