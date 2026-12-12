// Attention marks shared by the sidebar (project tree and "Atividade"): what each session
// wants from the user, how it looks, and a hold on reordering while the mouse is over a list.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleX, Hand, MessageCircleQuestion } from 'lucide-react';
import { cn } from '@/lib/utils';
import { attentionCounts, attentionOf, type Attention, type AttentionKind } from '@/lib/attention.js';
import { sessions, useApp, type AppState } from '@/store/app-store';
import type { SessionState, UiItem } from '@/store/types';

export type { Attention, AttentionKind };

/** An interface the agent is blocked on (workspace_ui), only possible while its turn runs. */
function pendingUi(s: SessionState): UiItem | null {
  if (!s.turn) return null;
  for (let i = s.items.length - 1; i >= 0 && i >= s.items.length - 60; i--) {
    const it = s.items[i];
    if (it.type === 'ui' && it.status === 'pending' && Array.isArray(it.questions)) return it;
  }
  return null;
}

/** Every loaded session that needs the user or has unread news, except the one on screen. */
function collect(st: AppState): Record<string, Attention> {
  const out: Record<string, Attention> = {};
  for (const s of sessions.values()) {
    const id = s.meta.id;
    if (id === st.activeId) continue;
    // A manual session's pending message waits on the user like a question does.
    const ui = s.permissions.length ? null : pendingUi(s) || (s.manual ? { ts: s.manual.at } : null);
    const a = attentionOf({ permission: s.permissions[0], ui, unseen: st.unseen[id] });
    if (a) out[id] = a;
  }
  return out;
}

/** Session id → attention; re-renders only when the marks actually change. */
export function useAttention(): Record<string, Attention> {
  const key = useApp((st) => JSON.stringify(collect(st)));
  return useMemo(() => JSON.parse(key) as Record<string, Attention>, [key]);
}

export function countsOf(ids: Iterable<string>, attn: Record<string, Attention>) {
  const list: (Attention | undefined)[] = [];
  for (const id of ids) list.push(attn[id]);
  return attentionCounts(list);
}

export const ATTN_LOOK: Record<AttentionKind, { text: string; row: string; bar: string; label: string }> = {
  approval: { text: 'text-warn', row: 'bg-warn/12 hover:bg-warn/18', bar: 'bg-warn', label: 'Precisa de você' },
  question: { text: 'text-warn', row: 'bg-warn/12 hover:bg-warn/18', bar: 'bg-warn', label: 'Precisa de você' },
  error: { text: 'text-err', row: 'bg-err/10 hover:bg-err/15', bar: 'bg-err', label: 'Erro não visto' },
  done: { text: 'text-info', row: 'bg-info/8 hover:bg-info/12', bar: 'bg-info', label: 'Terminou, não visto' },
};

/** The mark at the end of a row: a hand, a question, an error or the "unread" dot. */
export function AttentionIcon({ kind, className }: { kind: AttentionKind; className?: string }) {
  const cls = cn('size-3.5 shrink-0', ATTN_LOOK[kind].text, className);
  if (kind === 'approval') return <Hand aria-label="precisa de você" className={cls} />;
  if (kind === 'question') return <MessageCircleQuestion aria-label="precisa de você" className={cls} />;
  if (kind === 'error') return <CircleX aria-label="erro não visto" className={cls} />;
  return <span aria-label="não lida" className={cn('mx-[3px] inline-block size-2 shrink-0 rounded-full bg-info', className)} />;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Counters for a group header: "precisa de você" (yellow) and "não lidas" (blue). `spell`: which one
 * also shows its words (the other stays a number, explained by its tooltip).
 */
export function AttentionPills({ needs, unread, spell }: { needs: number; unread: number; spell?: 'needs' | 'unread' }) {
  if (!needs && !unread) return null;
  const pill = 'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 text-[10.5px] leading-[16px] font-semibold tracking-normal normal-case tabular-nums';
  return (
    <>
      {needs > 0 && (
        <span className={cn(pill, 'bg-warn/20 text-warn')} title={plural(needs, 'sessão precisa de você', 'sessões precisam de você')}>
          <Hand className="size-3" />{spell === 'needs' ? plural(needs, 'precisa de você', 'precisam de você') : needs}
        </span>
      )}
      {unread > 0 && (
        <span className={cn(pill, 'bg-info/20 text-info')} title={plural(unread, 'sessão com novidade não vista', 'sessões com novidades não vistas')}>
          <span className="size-1.5 rounded-full bg-info" />{spell === 'unread' ? plural(unread, 'não lida', 'não lidas') : unread}
        </span>
      )}
    </>
  );
}

/**
 * While the mouse is over a list (and a moment after it leaves) the list should not reorder, so a
 * click never lands on a row that just moved. `extra`: hold also while this is true (a menu open).
 */
export function useHoverHold(extra = false, leaveMs = 700) {
  const [over, setOver] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onPointerEnter = useCallback(() => { if (timer.current) clearTimeout(timer.current); setOver(true); }, []);
  const onPointerLeave = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setOver(false), leaveMs);
  }, [leaveMs]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return { hold: over || extra, bind: { onPointerEnter, onPointerLeave } };
}
