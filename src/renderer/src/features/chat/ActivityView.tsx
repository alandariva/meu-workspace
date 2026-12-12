// Assistant message parts in the Compact and Minimal view modes (Full uses assistant-ui's
// MessagePrimitive.Parts, see messages.tsx). Everything is derived from the session's parts at
// render time: switching modes never changes or drops an event, and the groups follow the stream
// live because the row re-renders whenever one of its parts changes.
import { useReducer } from 'react';
import { MessagePrimitive, useAuiState } from '@assistant-ui/react';
import { Check, ChevronRight, CircleAlert, Hand, Layers, TriangleAlert } from 'lucide-react';
import type { AssistantItem, ToolPart } from '@/store/types';
import { useClock } from '@/store/app-store';
import { relevantErrors, segmentParts, summarizeGroup, type Activity, type TranscriptMode } from '@/lib/activity';
import { fmtMs, truncate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { openState } from './context';
import { ASSISTANT_PARTS, ThinkingCard } from './parts';
import { Pill, Spinner } from './pills';
import { CATEGORY_ICON, ToolCard } from './ToolCard';
import { generatedImageToolIds, ToolImages } from './ImageViewer';

/** Re-renders with the app clock (only mounted while something in the group runs). */
function LiveMs({ from }: { from: number }) {
  useClock();
  return <>{fmtMs(Date.now() - from)}</>;
}

function ActivityPart({ p }: { p: Activity }) {
  return p.type === 'thinking' ? <ThinkingCard part={p} v={p.v} text={p.text || ''} /> : <ToolCard part={p} v={p.v} />;
}

/**
 * A failed tool call shown on its own line, so errors stay visible while the activity around them
 * is collapsed or hidden. Click for the full card (command, output, exit code).
 */
export function ErrorLine({ part }: { part: ToolPart }) {
  const key = `err:${part.toolId}`;
  const [, rerender] = useReducer((x: number) => x + 1, 0);
  const open = openState.get(key) ?? false;
  const Icon = CATEGORY_ICON[part.category || 'other'] || TriangleAlert;
  const firstLine = (part.output || '').split('\n').find((l) => l.trim()) || '';
  return (
    <div className="my-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => { openState.set(key, !open); rerender(); }}
        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-[12px] text-err hover:bg-err/5"
        title="Erro de uma atividade do agente (clique para ver os detalhes)"
      >
        <ChevronRight className={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')} />
        <Icon className="size-3.5 shrink-0" />
        <b className="shrink-0 font-semibold">{part.name}</b>
        <span className="min-w-0 truncate font-mono text-[11.5px] text-err/80">
          {truncate((part.title || '').replace(`${part.name}: `, ''), 90)}
          {part.exitCode != null ? ` · exit ${part.exitCode}` : ''}
          {firstLine ? ` — ${truncate(firstLine, 140)}` : ''}
        </span>
      </button>
      {open && <div className="pl-4"><ToolCard part={part} v={part.v} /></div>}
    </div>
  );
}

const STATUS_PILL = {
  running: null,
  waiting: <Pill tone="warn" className="gap-1"><Hand className="size-3" />aguardando você</Pill>,
  error: null,
  interrupted: <Pill tone="warn">interrompido</Pill>,
  ok: <Pill tone="ok" className="gap-1"><Check className="size-3" />concluído</Pill>,
};

/** Compact mode: a run of activities as one collapsible block (collapsed until the user opens it). */
function ActivityGroup({ gkey, parts, waiting, ongoing }: { gkey: string; parts: Activity[]; waiting: ReadonlySet<string>; ongoing: boolean }) {
  const [, rerender] = useReducer((x: number) => x + 1, 0);
  const open = openState.get(gkey) ?? false;
  const sum = summarizeGroup(parts, Date.now(), waiting, ongoing);
  const live = sum.status === 'running' || sum.status === 'waiting';
  const start = Math.min(...parts.map((p) => p.startedAt));
  return (
    <div className="my-1.5">
      <div className={cn('overflow-hidden rounded-lg border bg-surface-1', sum.errors.length ? 'border-err-line' : 'border-border')}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => { openState.set(gkey, !open); rerender(); }}
          className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] select-none hover:bg-surface-2"
          title={open ? 'Recolher as atividades' : 'Ver cada atividade (raciocínio, comandos, arquivos, ferramentas)'}
        >
          <ChevronRight className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          {live ? <Spinner /> : <Layers className="size-3.5 shrink-0 text-tool" />}
          <span className="min-w-0 truncate text-text-2">
            <b className="mr-1.5 font-semibold text-tool">{sum.total} {sum.total === 1 ? 'atividade' : 'atividades'}</b>
            <span className="text-muted-foreground">{sum.counts.map((c) => c.label).join(' · ')}</span>
            {live && sum.current ? <span className="ml-2 font-mono text-[11.5px] text-muted-foreground">— {truncate(sum.current, 80)}</span> : null}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2 text-[11.5px] text-muted-foreground">
            <span className="tabular-nums" title="Do início da primeira atividade ao fim da última (inclui o tempo do modelo entre elas)">{live ? <LiveMs from={start} /> : fmtMs(sum.durationMs)}</span>
            {sum.errors.length ? <Pill tone="err" className="gap-1"><CircleAlert className="size-3" />{sum.errors.length} {sum.errors.length === 1 ? 'erro' : 'erros'}</Pill> : null}
            {STATUS_PILL[sum.status]}
          </span>
        </button>
        {open && (
          <div className="border-t border-border px-2 pb-0.5">
            {parts.map((p) => <ActivityPart key={p.type === 'tool' ? p.toolId : p.blockId} p={p} />)}
          </div>
        )}
      </div>
      {!open && generatedImageToolIds(parts).map((id) => <ToolImages key={id} toolId={id} />)}
      {!open && sum.errors.map((e) => <ErrorLine key={e.toolId} part={e} />)}
    </div>
  );
}

/**
 * The parts of an assistant message in Compact or Minimal mode. Returns null in Minimal mode when
 * nothing of the message is visible (only internal activity, no text and no error).
 */
export function GroupedParts({ item, mode, waiting, running }: { item: AssistantItem; mode: Exclude<TranscriptMode, 'full'>; waiting: ReadonlySet<string>; running: boolean }) {
  const segs = segmentParts(item.parts);
  // Texts go through assistant-ui (markdown needs its part scope); the runtime gets new parts one
  // render later, so a text it does not have yet waits a frame.
  const known = useAuiState((st) => st.message.parts.length);
  return (
    <>
      {segs.map((sg, i) => {
        if (sg.kind === 'text') return sg.index < known ? <MessagePrimitive.PartByIndex key={sg.key} index={sg.index} components={ASSISTANT_PARTS} /> : null;
        if (mode === 'compact') return <ActivityGroup key={sg.key} gkey={sg.key} parts={sg.parts} waiting={waiting} ongoing={running && i === segs.length - 1} />;
        return [
          ...generatedImageToolIds(sg.parts).map((id) => <ToolImages key={id} toolId={id} />),
          ...relevantErrors(sg.parts).map((e) => <ErrorLine key={e.toolId} part={e} />),
        ];
      })}
    </>
  );
}

/** Minimal mode keeps text, generated images and relevant errors. */
export function hasMinimalContent(item: AssistantItem): boolean {
  return item.parts.some((p) => p.type === 'text' && !!(p.text || '').trim())
    || generatedImageToolIds(item.parts).length > 0 || relevantErrors(item.parts).length > 0;
}
