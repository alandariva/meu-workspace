// Virtualized transcript (react-virtuoso). Each row hands one transcript item to assistant-ui
// (ThreadPrimitive.Unstable_MessageById) inside an ItemCtx; the live status strip is the list
// footer. The view sticks to the bottom while content grows unless the user scrolled up.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import { ThreadPrimitive } from '@assistant-ui/react';
import { ArrowDown } from 'lucide-react';
import { useActiveSession, useApp, useClock } from '@/store/app-store';
import type { Item, Part, SessionState } from '@/store/types';
import { fmtMs, PROVIDER_META, STATE_LABEL, truncate } from '@/lib/format';
import { Kbd } from '@/components/ui/kbd';
import { ItemCtx, partKey } from './context';
import { MESSAGE_COMPONENTS } from './messages';
import type { ItemRef } from './runtime';
import { Spinner } from './ToolCard';
import { pendingJump, revealJump } from './reveal';

const NO_PARTS = new Map<string, Part>();
const STICK_PX = 60;

const Row = memo(function Row({ item, id, sig }: { item: Item; id: string; sig: number }) {
  const value = useMemo(
    () => ({ item, sig, parts: item.type === 'assistant' ? new Map(item.parts.map((p) => [partKey(p), p] as const)) : NO_PARTS }),
    [item, sig],
  );
  // A search result pointing here remounts the row, so cards read their "open" state again.
  const jumped = useApp((st) => (st.jump?.itemId === item.id ? st.jump.nonce : 0));
  return (
    <div className="mx-auto min-h-px max-w-[920px] px-6" data-mw-item={item.id}>
      <ItemCtx.Provider value={value}>
        <ThreadPrimitive.Unstable_MessageById key={jumped} messageId={id} components={MESSAGE_COMPONENTS} />
      </ItemCtx.Provider>
    </div>
  );
});

interface ListCtx { follow: () => void }

/** Spinner, state, elapsed time, detail and output rate while a turn runs. */
function LiveStrip({ context }: { context?: ListCtx }) {
  const s = useActiveSession();
  useClock();
  useLayoutEffect(() => { context?.follow(); });
  const turn = s?.turn;
  if (!s || !turn) return <div className="h-5" />;
  const now = Date.now();
  const state = s.status.state;
  const rate = turn.firstTokenAt && turn.outChars ? (turn.outChars / 4) / Math.max(0.5, (now - turn.firstTokenAt) / 1000) : null;
  return (
    <div className="mx-auto flex max-w-[920px] items-center gap-2.5 px-6 pt-2.5 pb-5 text-xs text-muted-foreground">
      <Spinner />
      <b className="font-semibold text-text-2">{STATE_LABEL[state] || state}</b>
      <span className="tabular-nums">{fmtMs(now - turn.startedAt)}</span>
      {s.status.detail ? <span className="min-w-0 truncate">{truncate(s.status.detail, 120)}</span> : null}
      {rate ? <span className="whitespace-nowrap">~{rate.toFixed(0)} tok/s</span> : null}
      <span className="ml-auto whitespace-nowrap"><Kbd>Esc</Kbd> para interromper</span>
    </div>
  );
}

const COMPONENTS = { Footer: LiveStrip };

export function Transcript({ s, refs }: { s: SessionState; refs: ItemRef[] }) {
  const virtuoso = useRef<VirtuosoHandle>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const jump = useApp((st) => (st.jump?.sessionId === s.meta.id ? st.jump : null));
  // Mounting straight onto a search result: open there instead of at the bottom.
  const [openAt] = useState(() => (pendingJump(jump) ? refs.findIndex((r) => r.item.id === jump!.itemId) : -1));
  const stick = useRef(openAt < 0);
  const dragging = useRef(false);
  const [atBottom, setAtBottom] = useState(true);

  const follow = useCallback(() => {
    const el = scroller.current;
    if (el && stick.current && el.scrollHeight - el.scrollTop - el.clientHeight > 1) el.scrollTop = el.scrollHeight;
  }, []);

  // Only the user's own scrolling (wheel, keys, scrollbar drag) releases the stickiness —
  // Virtuoso also moves scrollTop while it measures rows. Reaching the bottom restores it.
  const listeners = useMemo(() => {
    const onScroll = () => {
      const el = scroller.current;
      if (!el) return;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (dist < STICK_PX) stick.current = true;
      else if (dragging.current) stick.current = false;
    };
    const onWheel = (e: WheelEvent) => { if (e.deltaY < 0) stick.current = false; };
    const onKey = (e: KeyboardEvent) => { if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) stick.current = false; };
    const onUp = () => { dragging.current = false; window.removeEventListener('pointerup', onUp); };
    const onDown = (e: PointerEvent) => {
      if (e.target !== scroller.current) return; // the scrollbar belongs to the scroller itself
      dragging.current = true;
      window.addEventListener('pointerup', onUp);
    };
    return { scroll: onScroll, wheel: onWheel, keydown: onKey, pointerdown: onDown } as unknown as Record<string, EventListener>;
  }, []);

  // The viewport itself shrinking (MCP panel, drawer, composer growing) must not lose the bottom.
  const resizeObs = useRef<ResizeObserver | null>(null);
  const setScroller = useCallback((el: HTMLElement | Window | null) => {
    const prev = scroller.current;
    if (prev) for (const [name, fn] of Object.entries(listeners)) prev.removeEventListener(name, fn);
    resizeObs.current?.disconnect();
    scroller.current = el instanceof HTMLElement ? el : null;
    if (scroller.current) {
      for (const [name, fn] of Object.entries(listeners)) scroller.current.addEventListener(name, fn, { passive: true });
      resizeObs.current ??= new ResizeObserver(() => follow());
      resizeObs.current.observe(scroller.current);
    }
  }, [listeners, follow]);

  // Content changed (streaming, new items): keep the bottom in view.
  useLayoutEffect(() => { follow(); }, [refs, follow]);
  useEffect(() => () => setScroller(null), [setScroller]);

  // Show a search result: bring its row in, then reveal the matched part inside it.
  const revealing = useRef<{ nonce: number; stop: () => void } | null>(null);
  useEffect(() => {
    if (!pendingJump(jump) || revealing.current?.nonce === jump!.nonce) return;
    const index = refs.findIndex((r) => r.item.id === jump!.itemId);
    if (index < 0) return; // the runtime does not have it yet
    revealing.current?.stop();
    const toRow = () => { stick.current = false; virtuoso.current?.scrollToIndex({ index, align: 'start' }); };
    toRow();
    revealing.current = { nonce: jump!.nonce, stop: revealJump(() => scroller.current, jump!, toRow) };
  }, [jump, refs]);
  useEffect(() => () => { revealing.current?.stop(); revealing.current = null; }, []);

  const context = useMemo<ListCtx>(() => ({ follow }), [follow]);
  const itemContent = useCallback((_: number, ref: ItemRef) => <Row item={ref.item} id={ref.id} sig={ref.sig} />, []);

  return (
    <div className="relative min-h-0 flex-1" data-mw-transcript="">
      <Virtuoso<ItemRef, ListCtx>
        ref={virtuoso}
        className="h-full"
        data={refs}
        context={context}
        components={COMPONENTS}
        computeItemKey={(_, ref) => ref.id}
        itemContent={itemContent}
        initialTopMostItemIndex={openAt >= 0 ? { index: openAt, align: 'start' } : { index: 'LAST', align: 'end' }}
        followOutput={() => (stick.current ? 'auto' : false)}
        atBottomThreshold={STICK_PX}
        atBottomStateChange={setAtBottom}
        totalListHeightChanged={follow}
        increaseViewportBy={{ top: 800, bottom: 400 }}
        scrollerRef={setScroller}
      />
      {!atBottom && (
        <button
          type="button"
          title="Ir para o fim"
          className="absolute right-6 bottom-3 inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface-2 px-2.5 py-1 text-xs text-text-2 shadow-lg hover:bg-surface-hover hover:text-foreground"
          onClick={() => {
            stick.current = true;
            virtuoso.current?.scrollToIndex({ index: 'LAST', align: 'end' });
            requestAnimationFrame(follow);
          }}
        >
          <ArrowDown className="size-3.5" /> Ir para o fim
        </button>
      )}
    </div>
  );
}

/** Shown while the session has no items yet. */
export function EmptySession({ s }: { s: SessionState }) {
  const pm = PROVIDER_META[s.meta.provider];
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto mt-[8vh] max-w-[720px] px-6 text-text-2">
        <h1 className="mb-1.5 text-[22px] font-semibold text-foreground">{s.meta.title || 'Nova sessão'}</h1>
        <p className="my-2 flex flex-wrap items-center gap-1.5">
          <span className="size-2 rounded-full" style={{ background: pm?.color }} />
          {s.meta.provider === 'api' ? `${s.meta.agentName || 'Agente de API'} (API)` : pm?.name || s.meta.provider} em <span className="font-mono text-[12.5px]">{s.meta.cwd}</span>
        </p>
        <p className="my-2 text-muted-foreground">
          Tudo o que o agente fizer aparece aqui ao vivo: o raciocínio, cada ferramenta com entrada e saída, e as estatísticas do turno.
          O painel à direita mostra o contexto, os tokens e os limites da assinatura; <Kbd>Ctrl</Kbd>+<Kbd>J</Kbd> abre os eventos brutos do protocolo.
        </p>
      </div>
    </div>
  );
}
