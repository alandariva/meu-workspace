// "Precisa de você": other sessions waiting for an approval or an answer, or that finished /
// failed while the user was elsewhere.
import { useMemo } from 'react';
import { CircleCheck, CircleX, Hand, MessageCircleQuestion } from 'lucide-react';
import { cn } from '@/lib/utils';
import { homeOf, projectFor } from '@/lib/projects.js';
import { truncate } from '@/lib/format';
import { sessions, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { Permission, SessionState, UiItem, Unseen } from '@/store/types';
import { ProviderDot } from '@/features/project/shared';
import { Note, Section } from '@/features/inspector/Section';

type Kind = 'approval' | 'question' | 'error' | 'done';
interface Entry { id: string; kind: Kind; text: string; ts: number }

const ORDER: Record<Kind, number> = { approval: 0, question: 0, error: 1, done: 2 };
const LOOK = {
  approval: { Icon: Hand, tone: 'text-warn' },
  question: { Icon: MessageCircleQuestion, tone: 'text-warn' },
  error: { Icon: CircleX, tone: 'text-err' },
  done: { Icon: CircleCheck, tone: 'text-ok' },
};

function permissionText(p: Permission) {
  if (p.permKind === 'question' || p.permKind === 'elicitation' || p.permKind === 'url') return { kind: 'question' as const, text: 'responder pergunta' };
  const what = p.permKind === 'plan' ? 'plano' : p.permKind === 'command' ? 'comando' : p.permKind === 'patch' ? 'alteração' : p.permKind === 'permissions' ? 'permissões' : p.toolName;
  return { kind: 'approval' as const, text: `aprovar ${what}` };
}

/** An interface the agent is blocked on (workspace_ui), only possible while its turn runs. */
function pendingUi(s: SessionState): UiItem | null {
  if (!s.turn) return null;
  for (let i = s.items.length - 1; i >= 0 && i >= s.items.length - 60; i--) {
    const it = s.items[i];
    if (it.type === 'ui' && it.status === 'pending' && it.wait) return it;
  }
  return null;
}

function collect(activeId: string | null, unseen: Record<string, Unseen>): Entry[] {
  const out: Entry[] = [];
  for (const s of sessions.values()) {
    const id = s.meta.id;
    if (id === activeId) continue;
    const p = s.permissions[0];
    const ui = p ? null : pendingUi(s);
    const u = unseen[id];
    if (p) out.push({ id, ...permissionText(p), ts: p.ts });
    else if (ui) out.push({ id, kind: 'question', text: 'responder pergunta', ts: ui.ts });
    else if (u) out.push({ id, kind: u.kind, text: u.kind === 'done' ? 'terminou, não visto' : `erro${u.detail ? `: ${truncate(u.detail, 80)}` : ''}`, ts: u.ts });
  }
  return out.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || b.ts - a.ts);
}

/** The list, re-rendering only when it actually changes. */
function useNeeds(): Entry[] {
  const key = useApp((st) => JSON.stringify(collect(st.activeId, st.unseen)));
  return useMemo(() => JSON.parse(key) as Entry[], [key]);
}

export function useNeedsCount() {
  return useApp((st) => collect(st.activeId, st.unseen).length);
}

export function NeedsYou({ showEmpty = false }: { showEmpty?: boolean }) {
  const list = useNeeds();
  const projects = useApp((st) => st.projects);
  useApp((st) => st.listTick); // titles
  if (!list.length && !showEmpty) return null;
  return (
    <Section id="needs" title="Precisa de você" actions={list.length ? <span className="text-[11px] text-muted-foreground tabular-nums">{list.length}</span> : null}>
      {!list.length && <Note>Nada esperando por você nas outras sessões.</Note>}
      <div className="-mx-1.5 flex flex-col">
        {list.map((e) => {
          const s = sessions.get(e.id);
          if (!s) return null;
          const { Icon, tone } = LOOK[e.kind];
          const project = projectFor(homeOf(s.meta), projects);
          return (
            <button key={e.id} type="button" onClick={() => void A.selectSession(e.id)} className="flex items-start gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-surface-hover" title={`${s.meta.title}\n${s.meta.cwd}`}>
              <Icon className={cn('mt-0.5 size-3.5 shrink-0', tone)} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <ProviderDot provider={s.meta.provider} className="size-1.5" />
                  <span className="truncate font-medium text-foreground">{s.meta.title}</span>
                </span>
                <span className="block truncate text-muted-foreground">{project ? `${project.name} · ` : ''}<span className={cn(e.kind !== 'done' && tone)}>{e.text}</span></span>
              </span>
            </button>
          );
        })}
      </div>
    </Section>
  );
}
