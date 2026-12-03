// Message part components handed to assistant-ui's MessagePrimitive.Parts. assistant-ui gives
// each one the converted part (text / reasoning / tool-call); the component looks up our own
// part (timing, labels, tool telemetry) by id in the row's ItemCtx and renders it.
import { memo, useLayoutEffect, useReducer, useRef } from 'react';
import type { ReasoningMessagePartProps, TextMessagePartProps, ToolCallMessagePartProps } from '@assistant-ui/react';
import { Brain, ChevronRight } from 'lucide-react';
import type { TextPart, ThinkingPart, ToolPart } from '@/store/types';
import { fmtMs, fmtTokens } from '@/lib/format';
import { cn } from '@/lib/utils';
import { openState, useItemCtx } from './context';
import { PartMarkdown } from './markdown';
import { Spinner, ToolCard } from './ToolCard';

export function TextPartView(props: TextMessagePartProps) {
  const ctx = useItemCtx();
  const part = (props.id ? ctx?.parts.get(props.id) : undefined) as TextPart | undefined;
  const done = part ? part.done : props.status?.type !== 'running';
  return <TextBlock text={props.text} done={done} label={part?.label} id={part?.blockId} />;
}

/** The agent's text (markdown, with the typing cursor while it streams). */
export function TextBlock({ text, done, label, id }: { text: string; done: boolean; label?: string | null; id?: string }) {
  return (
    <div className={cn('my-1.5', label === 'comentário' && 'text-text-2')} data-mw-part={id}>
      {label ? <div className="text-[10.5px] tracking-[.6px] text-muted-foreground uppercase">{label}</div> : null}
      <PartMarkdown text={text} done={done} />
    </div>
  );
}

/** User prompts are plain text (no markdown), like the CLI shows them. */
export function UserTextView(props: TextMessagePartProps) {
  return <>{props.text}</>;
}

export function ReasoningPartView(props: ReasoningMessagePartProps) {
  const ctx = useItemCtx();
  const part = (props.id ? ctx?.parts.get(props.id) : undefined) as ThinkingPart | undefined;
  if (!part || part.type !== 'thinking') return null;
  return <ThinkingCard part={part} v={part.v} text={props.text || ''} />;
}

export const ThinkingCard = memo(function ThinkingCard({ part, text }: { part: ThinkingPart; v: number; text: string }) {
  const [, rerender] = useReducer((x: number) => x + 1, 0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const userOpen = openState.get(part.blockId);
  const open = userOpen ?? (!part.done && !!text);
  const dur = part.done ? (part.durationMs ?? ((part.endedAt || part.startedAt) - part.startedAt)) : Date.now() - part.startedAt;
  const tokens = part.estTokens || (text ? Math.round(text.length / 4) : null);
  useLayoutEffect(() => {
    if (open && !part.done && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  });
  return (
    <div className="my-1.5 rounded-r-lg border-l-2 border-think bg-think/5" data-mw-part={part.blockId}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => { openState.set(part.blockId, !open); rerender(); }}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-think select-none"
      >
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        {part.done ? <Brain className="size-3.5" /> : <Spinner className="text-think" />}
        <span>{part.done ? (part.redacted ? 'Pensamento (criptografado)' : 'Pensou') : 'Pensando…'}</span>
        <span className="text-muted-foreground">
          {fmtMs(dur)}
          {tokens ? ` · ~${fmtTokens(tokens)} tokens` : ''}
          {!text && part.done ? ' · o CLI não enviou o texto' : ''}
        </span>
      </button>
      {open && (
        <div ref={bodyRef} className={cn('mw-thinking-body max-h-[420px] overflow-y-auto px-3 pb-2.5 text-[12.5px] leading-[1.55] whitespace-pre-wrap', text ? 'text-text-2' : 'text-muted-foreground italic')}>
          {text || (part.done
            ? 'O modelo raciocinou, mas o texto do raciocínio não foi exposto pelo CLI (apenas a contagem de tokens).'
            : 'Aguardando resumo do raciocínio…')}
        </div>
      )}
    </div>
  );
});

export function ToolCallPartView(props: ToolCallMessagePartProps) {
  const ctx = useItemCtx();
  const part = ctx?.parts.get(props.toolCallId) as ToolPart | undefined;
  if (!part || part.type !== 'tool') return null;
  return <ToolCard part={part} v={part.v} />;
}

const Nothing = () => null;

/** Components for an assistant message's parts (stable object: assistant-ui memoizes on it). */
export const ASSISTANT_PARTS = {
  Text: TextPartView,
  Reasoning: ReasoningPartView,
  tools: { Fallback: ToolCallPartView },
  Empty: Nothing,
};

export const USER_PARTS = { Text: UserTextView, Empty: Nothing };
