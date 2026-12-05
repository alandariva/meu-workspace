// "Atividade" (bottom of the sidebar): the sessions with the latest news across every project,
// newest first. What needs the user (an approval, an answer) or was not seen yet (a turn that ended,
// an error) stands out on its row and in the header. The section never appears or disappears, and
// while the mouse is over it the rows keep their places (useHoverHold), so clicks land where aimed.
import { memo, useMemo, useRef, type KeyboardEvent } from 'react';
import { cn } from '@/lib/utils';
import { BUSY_STATES, STATE_LABEL, fmtRelative, sessionAgentLabel } from '@/lib/format';
import { activityIds, stableOrder } from '@/lib/attention.js';
import { homeOf, projectFor } from '@/lib/projects.js';
import { sessions, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { SessionMeta } from '@/store/types';
import { PROV_BG, StateDot, useNow } from '@/features/project/shared';
import { ATTN_LOOK, AttentionIcon, AttentionPills, countsOf, useAttention, useHoverHold, type Attention } from '@/features/session/attention';

export const ACTIVITY_LIMIT = 10;

/** 'waiting' | a busy state | null. */
function liveDot(id: string): string | null {
  const st = sessions.get(id);
  if (!st) return null;
  if (st.permissions?.length) return 'waiting';
  if (!st.turn) return null;
  const s = st.status?.state;
  return s && BUSY_STATES.has(s) ? s : 'running';
}

const onKeys = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
};

interface RowProps {
  id: string; provider: string; agentName?: string; title: string; cwd: string; project: string;
  time: string; dot: string | null; active: boolean; attn: Attention | null;
}

const Row = memo(function Row({ id, provider, agentName, title, cwd, project, time, dot, active, attn }: RowProps) {
  const open = () => A.selectSession(id);
  const look = attn ? ATTN_LOOK[attn.kind] : null;
  const prov = sessionAgentLabel({ provider, agentName }) || '?';
  return (
    <div
      role="button"
      tabIndex={0}
      data-activity-row=""
      aria-current={active ? 'true' : undefined}
      title={`${title}\n${prov} · ${cwd}${attn ? `\n${look!.label}: ${attn.text}` : dot ? `\n${STATE_LABEL[dot] || dot}` : ''}`}
      onClick={open}
      onKeyDown={onKeys(open)}
      className={cn(
        'relative flex cursor-pointer items-center gap-2 rounded-md py-[3px] pr-1.5 pl-2.5 outline-none focus-visible:ring-1 focus-visible:ring-ring',
        look ? look.row : 'hover:bg-surface-2',
        active && 'bg-surface-3 hover:bg-surface-3',
      )}
    >
      {(look || active) && <span aria-hidden className={cn('absolute top-1 bottom-1 left-0.5 w-[3px] rounded-full', look ? look.bar : 'bg-info')} />}
      <div className="min-w-0 flex-1">
        <div className={cn('truncate text-[12.5px] leading-[1.4]', attn ? 'font-semibold text-foreground' : active ? 'text-foreground' : 'text-text-2')}>{title}</div>
        <div className="flex min-w-0 items-center gap-1 text-[10.5px] leading-[1.35] text-faint">
          <span className={cn('size-1.5 shrink-0 rounded-full', PROV_BG[provider] || 'bg-faint')} />
          <span className="shrink-0">{prov}</span>
          {project && <span className="min-w-0 truncate">· {project}</span>}
          {attn
            ? <span className={cn('min-w-0 shrink-0 truncate font-medium', look!.text)}>· {attn.text}</span>
            : time && <span className="shrink-0">· {time}</span>}
        </div>
      </div>
      {attn ? <AttentionIcon kind={attn.kind} /> : dot ? <StateDot state={dot} title={STATE_LABEL[dot] || dot} /> : null}
    </div>
  );
});

export function ActivityHeader() {
  const attn = useAttention();
  const metas = useApp((s) => s.metas);
  const { needs, unread } = countsOf(metas.map((m) => m.id), attn);
  // Fixed height and the title never shrinks: the counters only fill the space to its right.
  return (
    <div className="flex h-7 shrink-0 items-center gap-2 pr-2.5 pl-3.5 text-[11px] font-medium tracking-[.8px] text-muted-foreground uppercase">
      <span className="shrink-0">Atividade</span>
      <span className="flex min-w-0 flex-1 items-center justify-end gap-1 overflow-hidden">
        <AttentionPills needs={needs} unread={unread} spell={needs ? 'needs' : 'unread'} />
      </span>
    </div>
  );
}

export function ActivityList() {
  const metas = useApp((s) => s.metas);
  const activeId = useApp((s) => s.activeId);
  const projects = useApp((s) => s.projects);
  const listTick = useApp((s) => s.listTick); // news (re-sort), live dots and titles
  const attn = useAttention();
  useNow(30000); // relative times
  const { hold, bind } = useHoverHold();

  // Saved last activity, or the latest news of this run (session.ts isNews: opening a session is not news).
  const at = (m: SessionMeta) => Math.max(m.updatedAt || 0, sessions.get(m.id)?.lastEventAt || 0);
  const live = useMemo(() => activityIds(metas, { recency: at, limit: ACTIVITY_LIMIT }), [metas, listTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const eligible = useMemo(() => new Set(metas.filter((m) => !m.archivedAt).map((m) => m.id)), [metas]);
  // On hold, the rows keep the order they had when the mouse came in; news goes to the end.
  const held = useRef<string[] | null>(null);
  const ids = hold ? stableOrder(held.current, live, eligible) : live;
  held.current = hold ? ids : null;

  const byId = useMemo(() => new Map(metas.map((m) => [m.id, m])), [metas]);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2" aria-label="Atividade recente" {...bind}>
      {!ids.length && <div className="px-2 py-1 text-xs text-muted-foreground">Nenhuma sessão ainda.</div>}
      {ids.map((id) => {
        const m = byId.get(id);
        if (!m) return null;
        const project = projectFor(homeOf(m), projects);
        return (
          <Row
            key={id}
            id={id}
            provider={m.provider}
            agentName={m.agentName}
            title={sessions.get(id)?.meta.title || m.title}
            cwd={m.cwd}
            project={project ? project.name : ''}
            time={fmtRelative(at(m))}
            dot={liveDot(id)}
            active={id === activeId}
            attn={attn[id] || null}
          />
        );
      })}
    </div>
  );
}
