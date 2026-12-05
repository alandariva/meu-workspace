// Messages queued while the agent works (Enter during a turn), shown above the prompt box. Each
// one can be edited, removed, reordered (drag or arrows) or sent right away: into the running
// turn when the provider can redirect it (Codex turn/steer), as a new turn when the agent is idle.
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronUp, GripVertical, ListOrdered, Paperclip, Pencil, Play, SendHorizontal, Trash2, X } from 'lucide-react';
import * as A from '@/store/actions';
import { isBusy } from '@/store/queue';
import type { QueuedMessage, SessionState } from '@/store/types';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Pill } from './pills';
import { withShortcut } from '@/features/shortcuts/keymap';

function EditBox({ m, onDone }: { m: QueuedMessage; onDone: () => void }) {
  const [value, setValue] = useState(m.text);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  }, []);
  const save = () => { A.editQueued(m.id, value); onDone(); };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onDone(); } // not an interrupt
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <textarea
        ref={ref}
        value={value}
        rows={Math.min(8, Math.max(2, value.split('\n').length))}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={onKeyDown}
        className="w-full resize-none rounded-md border border-border-strong bg-surface-1 px-2 py-1 text-[12.5px] leading-[1.45] text-foreground outline-none focus:border-ring"
      />
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Button size="xs" onClick={save}>Salvar</Button>
        <Button size="xs" variant="ghost" onClick={onDone}>Cancelar</Button>
        <span>Enter salva · Shift+Enter quebra linha · Esc cancela</span>
      </div>
    </div>
  );
}

export function QueuePanel({ s }: { s: SessionState }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; over: number } | null>(null);
  const queue = s.queue;
  if (!queue.length) return null;
  const busy = isBusy(s);
  const steer = A.canSteer(s);
  const sendNowTitle = !busy
    ? 'Enviar agora (inicia um turno com esta mensagem)'
    : steer
      ? withShortcut('Enviar agora para o turno em andamento — redireciona sem cancelar', 'composer.steer')
      : 'Este provedor não aceita mensagens no meio de um turno: a mensagem vai quando o turno terminar';

  const onDragStart = (e: DragEvent, m: QueuedMessage, i: number) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/x-queue-item', m.id);
    setDrag({ id: m.id, over: i });
  };
  const onDragOver = (e: DragEvent, i: number) => {
    if (!drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (drag.over !== i) setDrag({ ...drag, over: i });
  };
  const onDrop = (e: DragEvent) => {
    if (!drag) return;
    e.preventDefault();
    A.moveQueuedTo(drag.id, drag.over);
    setDrag(null);
  };

  return (
    <div className="mx-auto mb-1.5 max-w-[872px] overflow-hidden rounded-lg border border-border bg-surface-1/70">
      <div className="flex items-center gap-2 border-b border-border px-2.5 py-1 text-[11.5px] text-muted-foreground">
        <ListOrdered className="size-3.5 text-info" />
        <span className="font-medium text-foreground">Fila</span>
        <span>{queue.length} mensage{queue.length === 1 ? 'm' : 'ns'}</span>
        {s.queuePaused ? (
          <Pill tone="warn" className="ml-0.5">pausada</Pill>
        ) : (
          <span className="truncate">· {busy ? 'enviadas uma por turno, quando o turno atual terminar' : 'enviando…'}</span>
        )}
        <span className="flex-1" />
        {s.queuePaused && (
          <Button size="xs" variant="ghost" className="text-info" title={busy ? 'Volta a enviar a fila quando o turno terminar' : 'Envia a próxima mensagem da fila agora'} onClick={() => A.resumeQueue()}>
            <Play className="fill-current" /> Retomar
          </Button>
        )}
        <Button size="xs" variant="ghost" title="Remover todas as mensagens da fila" onClick={() => A.clearQueue()}>
          <Trash2 /> Limpar
        </Button>
      </div>
      <ol className="max-h-[220px] overflow-y-auto py-0.5">
        {queue.map((m, i) => {
          const isEditing = editing === m.id;
          const dropHere = drag && drag.id !== m.id && drag.over === i;
          return (
            <li
              key={m.id}
              draggable={!isEditing}
              onDragStart={(e) => onDragStart(e, m, i)}
              onDragOver={(e) => onDragOver(e, i)}
              onDrop={onDrop}
              onDragEnd={() => setDrag(null)}
              className={cn(
                'group/q flex items-start gap-1.5 px-1.5 py-1 text-[12.5px]',
                drag?.id === m.id && 'opacity-40',
                dropHere && 'shadow-[inset_0_2px_0_var(--info)]',
              )}
            >
              <GripVertical className={cn('mt-0.5 size-3.5 shrink-0 text-faint', !isEditing && 'cursor-grab')} aria-hidden />
              <span className="mt-px w-4 shrink-0 text-right font-mono text-[11px] text-faint">{i + 1}</span>
              {isEditing ? (
                <EditBox m={m} onDone={() => setEditing(null)} />
              ) : (
                <button
                  type="button"
                  className="min-w-0 flex-1 cursor-text text-left text-foreground"
                  title="Clique para editar"
                  onClick={() => setEditing(m.id)}
                >
                  <span className="line-clamp-2 break-words whitespace-pre-wrap">{m.text || <i className="text-muted-foreground">(só anexos)</i>}</span>
                  {m.attachments?.length ? (
                    <span className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Paperclip className="size-3" /> {m.attachments.map((a) => a.name).join(', ')}
                    </span>
                  ) : null}
                </button>
              )}
              {!isEditing && (
                <span className="flex shrink-0 items-center opacity-60 transition-opacity group-hover/q:opacity-100 focus-within:opacity-100">
                  <Button size="icon-xs" variant="ghost" title="Mover para cima" disabled={i === 0} onClick={() => A.moveQueued(m.id, -1)}><ChevronUp /></Button>
                  <Button size="icon-xs" variant="ghost" title="Mover para baixo" disabled={i === queue.length - 1} onClick={() => A.moveQueued(m.id, 1)}><ChevronDown /></Button>
                  <Button size="icon-xs" variant="ghost" title="Editar" onClick={() => setEditing(m.id)}><Pencil /></Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="text-info"
                    title={sendNowTitle}
                    disabled={busy && !steer}
                    onClick={() => { void A.sendQueuedNow(m.id); }}
                  >
                    <SendHorizontal />
                  </Button>
                  <Button size="icon-xs" variant="ghost" className="hover:text-err" title="Remover da fila" onClick={() => A.removeQueued(m.id)}><X /></Button>
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
