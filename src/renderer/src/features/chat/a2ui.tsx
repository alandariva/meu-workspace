// React wrappers around the plain-DOM A2UI renderer (src/a2ui): surfaces the agent shows in the
// transcript (workspace_ui render_ui / ask_user) and the approval / question cards above the
// composer.
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Hand } from 'lucide-react';
import * as A from '@/store/actions';
import { api } from '@/store/api';
import type { Permission, UiItem } from '@/store/types';
import { createSurfaceHost, type A2uiError, type SurfaceHost } from '@/a2ui/index.js';
import { permissionToA2UI, questionsToA2UI, responseFromAction } from '@/a2ui/convert.js';
import { pretty, truncate } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Markdown } from './markdown';

const NON_FATAL = new Set(['UNSUPPORTED', 'EXPRESSION_ERROR']);

// ---- surfaces in the transcript --------------------------------------------------------
// The surface DOM is created once per item and re-attached when the virtualized row remounts,
// so whatever the user typed survives scrolling away and back.
interface HostEntry { el: HTMLDivElement; host: SurfaceHost | null; errors: A2uiError[]; failure: string | null }
const uiHosts = new WeakMap<UiItem, HostEntry>();

function uiHostFor(item: UiItem): HostEntry {
  let entry = uiHosts.get(item);
  if (entry) return entry;
  const el = document.createElement('div');
  el.className = 'a2ui-scope mw-a2ui-host';
  entry = { el, host: null, errors: [], failure: null };
  uiHosts.set(item, entry);
  try {
    const errors = entry.errors;
    entry.host = createSurfaceHost(el, {
      onAction: (action) => { void A.onUiAction(item, action); },
      onError: (err) => errors.push(err),
    });
    entry.host.process(item.messages || questionsToA2UI({
      surfaceId: `ask_${item.requestId}`.replace(/[^A-Za-z0-9_]/g, '_'),
      title: item.title,
      questions: item.questions || [],
    }));
    // Structural problems go back to the agent (A2UI's validate-and-retry loop).
    const fatal = errors.filter((e) => !NON_FATAL.has(e.code));
    if (fatal.length && item.status === 'pending') setTimeout(() => { void A.onUiError(item, fatal); }, 0);
  } catch (e: any) {
    entry.failure = `Falha ao renderizar A2UI: ${e?.message || e}\n\n${pretty(item.messages || item.questions)}`;
  }
  return entry;
}

export function UiSurface({ item, status }: { item: UiItem; status: UiItem['status'] }) {
  const entry = useMemo(() => uiHostFor(item), [item]);
  const boxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || entry.failure) return;
    box.appendChild(entry.el);
    return () => { if (entry.el.parentNode === box) box.removeChild(entry.el); };
  }, [entry]);
  useLayoutEffect(() => {
    entry.host?.setReadOnly(status !== 'pending' && status !== 'shown');
  }, [entry, status]);
  return (
    <>
      {entry.failure ? <pre className="mw-codebox err">{entry.failure}</pre> : <div ref={boxRef} />}
      {entry.errors.length > 0 && (
        <div className="mt-2 font-mono text-xs text-err">
          {entry.errors.map((e, i) => <div key={i}>⚠ {e.code}: {e.message}{e.path ? ` (${e.path})` : ''}</div>)}
        </div>
      )}
    </>
  );
}

// ---- approval / question cards ----------------------------------------------------------
function permTitle(p: Permission): string {
  switch (p.permKind) {
    case 'question': return 'O agente fez uma pergunta';
    case 'plan': return 'Aprovar o plano?';
    case 'elicitation': return `${p.toolName} pede informações`;
    case 'url': return `${p.toolName} pede para abrir um link`;
    default: return `Permitir ${p.toolName}?`;
  }
}

function CardHead({ p }: { p: Permission }) {
  return (
    <div className="mb-1.5 flex items-center gap-2 font-semibold text-attention-foreground">
      <Hand className="size-4" />
      {permTitle(p)}
    </div>
  );
}

const CARD = 'mx-auto my-2 max-w-[872px] rounded-[10px] border border-attention-line bg-attention px-3.5 py-3';

/** One request, rendered as an A2UI surface; mounted once per requestId (typing survives). */
const PermissionCard = memo(function PermissionCard({ p }: { p: Permission }) {
  const [failed, setFailed] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (failed || !box) return;
    const el = document.createElement('div');
    el.className = 'a2ui-scope mw-a2ui-host';
    box.appendChild(el);
    const errors: A2uiError[] = [];
    let host: SurfaceHost | null = null;
    let answered = false;
    try {
      host = createSurfaceHost(el, {
        onError: (err) => errors.push(err),
        onAction: (action) => {
          if (answered) return;
          const response = responseFromAction(p, action);
          if (!response) return;
          answered = true;
          if (p.permKind === 'url' && response.decision === 'allow' && p.input?.url) void api.openExternal(p.input.url);
          host?.setReadOnly(true);
          void A.respondPermission(p, response);
        },
      });
      host.process(permissionToA2UI(p));
      // Our own surfaces should always be valid; if not, never block an approval on it.
      const fatal = errors.filter((e) => !NON_FATAL.has(e.code));
      if (fatal.length) throw new Error(fatal.map((e) => `${e.code}: ${e.message}`).join('; '));
    } catch (e) {
      console.error('A2UI falhou para a permissão, usando cartão simples:', e);
      host?.dispose();
      host = null;
      el.remove();
      setFailed(true);
      return;
    }
    return () => { host?.dispose(); el.remove(); };
  }, [p, failed]);
  if (failed) return <PermissionFallback p={p} />;
  return (
    <div className={CARD}>
      <CardHead p={p} />
      <div ref={boxRef} />
    </div>
  );
});

/** Plain card used when the A2UI conversion fails. */
function PermissionFallback({ p }: { p: Permission }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const respond = (decision: string) => {
    setBusy(true);
    if (p.permKind === 'url' && decision === 'allow' && p.input?.url) void api.openExternal(p.input.url);
    void A.respondPermission(p, { decision, answers: p.permKind === 'question' ? answers : undefined });
  };
  let body: ReactNode = null;
  if (p.permKind === 'question' && p.questions) {
    body = p.questions.map((q: any) => {
      const name = `q_${p.requestId}_${q.id}`;
      const current = new Set((answers[q.id] || '').split(', ').filter(Boolean));
      return (
        <div key={q.id} className="my-2.5">
          <div className="mb-1.5 font-semibold">{q.header ? `${q.header}: ` : ''}{q.question}</div>
          <div className="flex flex-col gap-1.5">
            {(q.options || []).map((o: any) => (
              <label key={o.label} className="flex cursor-pointer items-start gap-2 rounded-md bg-surface-2 px-2 py-1.5 hover:bg-surface-3">
                <input
                  type={q.multiSelect ? 'checkbox' : 'radio'}
                  name={name}
                  value={o.label}
                  className="mt-1"
                  onChange={(e) => {
                    if (q.multiSelect) {
                      const set = new Set(current);
                      if (e.target.checked) set.add(o.label); else set.delete(o.label);
                      setAnswers((a) => ({ ...a, [q.id]: [...set].join(', ') }));
                    } else setAnswers((a) => ({ ...a, [q.id]: o.label }));
                  }}
                />
                <span>
                  <div>{o.label}</div>
                  {o.description && <div className="text-xs text-muted-foreground">{o.description}</div>}
                </span>
              </label>
            ))}
            <input
              type={q.secret ? 'password' : 'text'}
              placeholder="Outra resposta…"
              className="rounded-md border border-border bg-surface-1 px-2 py-1 outline-none focus:border-ring"
              onChange={(e) => { const v = e.target.value; if (v) setAnswers((a) => ({ ...a, [q.id]: v })); }}
            />
          </div>
        </div>
      );
    });
  } else if (p.permKind === 'plan') {
    body = <Markdown text={p.input?.plan || pretty(p.input)} className="my-2 max-h-[300px] overflow-auto rounded-md bg-surface-1 px-3 py-1" />;
  } else {
    const detail = p.input?.command || (p.input?.changes ? p.input.changes.map((c: any) => `${c.kind?.type || c.kind || ''} ${c.path}\n${c.diff || ''}`).join('\n') : null) || pretty(p.input);
    body = (
      <div className="my-2 max-h-[200px] overflow-auto rounded-md border border-border bg-code px-2.5 py-2 font-mono text-xs break-words whitespace-pre-wrap">
        {p.title && p.title !== detail ? `${p.title}\n\n${truncate(detail, 6000)}` : truncate(detail, 6000)}
      </div>
    );
  }
  return (
    <div className={CARD}>
      <CardHead p={p} />
      {body}
      {p.reason ? <div className="mb-2 text-xs text-text-2">Motivo: {typeof p.reason === 'string' ? p.reason : pretty(p.reason)}</div> : null}
      <div className="flex flex-wrap items-center gap-2">
        {(p.options || []).map((o) => (
          <Button
            key={o.id}
            size="xs"
            disabled={busy}
            variant={o.style === 'primary' ? 'default' : o.style === 'danger' ? 'destructive' : 'secondary'}
            onClick={() => respond(o.id)}
          >
            {o.label}
          </Button>
        ))}
        {p.suggestions && (Array.isArray(p.suggestions) ? p.suggestions.length > 0 : true) ? (
          <span className="text-xs text-muted-foreground">regra sugerida: {truncate(pretty(p.suggestions), 160)}</span>
        ) : null}
      </div>
    </div>
  );
}

/** Pending approvals / questions of the session, above the composer. */
export const PermissionArea = memo(function PermissionArea({ permissions }: { permissions: Permission[] }) {
  if (!permissions.length) return null;
  return (
    <div className="max-h-[50%] flex-none overflow-y-auto px-6" data-mw-permissions="">
      {permissions.map((p) => <PermissionCard key={p.requestId} p={p} />)}
    </div>
  );
});
