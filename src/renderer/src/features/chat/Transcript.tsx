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
import { ShortcutKeys } from '@/features/shortcuts/ShortcutKeys';
import { useShortcutKeys } from '@/features/shortcuts/keymap';
import { ItemCtx, partKey } from './context';
import { MESSAGE_COMPONENTS } from './messages';
import type { ItemRef } from './runtime';
import { Spinner } from './ToolCard';
import { pendingJump, revealJump } from './reveal';
import { onScrolled, onWheeled, STICK_PX } from '@/lib/stick';
import { outputRate } from '@/store/session';

const NO_PARTS = new Map<string, Part>();

const below = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;

/** Whether a scroll box between the target and the list can still move in the wheel's direction. */
function innerTakes(target: EventTarget | null, list: HTMLElement, deltaY: number) {
  for (let el = target instanceof Element ? target : null; el && el !== list; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 1 || !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) continue;
    if (deltaY < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
  }
  return false;
}

const Row = memo(function Row({ item, id, sig }: { item: Item; id: string; sig: number }) {
  const value = useMemo(
    () => ({ item, sig, parts: item.type === 'assistant' ? new Map(item.parts.map((p) => [partKey(p), p] as const)) : NO_PARTS }),
    [item, sig],
  );
  // A search result pointing here remounts the row, so cards read their "open" state again.
  const jumped = useApp((st) => (st.jump?.itemId === item.id ? st.jump.nonce : 0));
  return (
    // flow-root: the margins of the message stay inside the row. Outside it, Virtuoso does not
    // measure them, the total height keeps changing and the text jumps up and down.
    <div className="mx-auto flow-root min-h-px max-w-[920px] px-6" data-mw-item={item.id}>
      <ItemCtx.Provider value={value}>
        <ThreadPrimitive.Unstable_MessageById key={jumped} messageId={id} components={MESSAGE_COMPONENTS} />
      </ItemCtx.Provider>
    </div>
  );
});

interface ListCtx { follow: () => void }

/** Spinner, state, elapsed time, detail and output rate while a turn runs. */
/** "Esc para interromper", with the user's chord (nothing when the command has none). */
function InterruptHint() {
  const keys = useShortcutKeys('turn.interrupt');
  if (!keys.length) return null;
  return <span className="ml-auto inline-flex shrink-0 items-center gap-1"><ShortcutKeys id="turn.interrupt" /> para interromper</span>;
}

function RawEventsHint() {
  const keys = useShortcutKeys('drawer.toggle');
  if (!keys.length) return null;
  return <> <ShortcutKeys id="drawer.toggle" className="align-middle" /> abre os eventos brutos do protocolo.</>;
}

function LiveStrip({ context }: { context?: ListCtx }) {
  const s = useActiveSession();
  useClock();
  useLayoutEffect(() => { context?.follow(); });
  const turn = s?.turn;
  if (!s || !turn) return <div className="h-5" />;
  const now = Date.now();
  const state = s.status.state;
  const rate = outputRate(turn.burst, now);
  return (
    // One line, always: a strip that wraps with a long detail would push the text up and down.
    <div className="mx-auto flex max-w-[920px] items-center gap-2.5 overflow-hidden px-6 pt-2.5 pb-5 text-xs whitespace-nowrap text-muted-foreground">
      <Spinner />
      <b className="shrink-0 font-semibold text-text-2">{STATE_LABEL[state] || state}</b>
      <span className="shrink-0 tabular-nums">{fmtMs(now - turn.startedAt)}</span>
      {s.status.detail ? <span className="min-w-0 truncate" title={s.status.detail}>{truncate(s.status.detail, 120)}</span> : null}
      {rate ? <span className="shrink-0">~{rate.toFixed(0)} tok/s</span> : null}
      <InterruptHint />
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
  const held = useRef(false);
  const [away, setAway] = useState(false); // released and far enough to offer the way back

  const lastTop = useRef(0);
  const follow = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    if (stick.current && below(el) > 1) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop; // so a step up before the next scroll event reads as up
    }
    setAway(!stick.current && below(el) >= STICK_PX);
  }, []);

  // Only the user's own scrolling (wheel, keys, pointer drag) releases the stickiness — Virtuoso
  // also moves scrollTop while it measures rows. Scrolling down to the end restores it (lib/stick).
  const towardsEnd = useRef(false);
  const listeners = useMemo(() => {
    const onScroll = () => {
      const el = scroller.current;
      if (!el) return;
      stick.current = onScrolled(stick.current, { top: el.scrollTop, lastTop: lastTop.current, dist: below(el), held: held.current, down: towardsEnd.current });
      lastTop.current = el.scrollTop;
      setAway(!stick.current && below(el) >= STICK_PX);
    };
    const onWheel = (e: WheelEvent) => {
      const el = scroller.current;
      if (e.deltaY) towardsEnd.current = e.deltaY > 0;
      if (el) stick.current = onWheeled(stick.current, { deltaY: e.deltaY, top: el.scrollTop, dist: below(el), inner: innerTakes(e.target, el, e.deltaY) });
    };
    const onKey = (e: KeyboardEvent) => {
      if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) { stick.current = false; towardsEnd.current = false; }
      else if (['PageDown', 'ArrowDown', 'End'].includes(e.key)) towardsEnd.current = true;
    };
    const onUp = () => { held.current = false; window.removeEventListener('pointerup', onUp); window.removeEventListener('pointercancel', onUp); };
    // The scrollbar, a text selection dragged past the edge, or the middle button's autoscroll.
    const onDown = (e: PointerEvent) => {
      if (e.button === 1) stick.current = false;
      towardsEnd.current = false;
      held.current = true;
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    };
    return { scroll: onScroll, wheel: onWheel, keydown: onKey, pointerdown: onDown } as unknown as Record<string, EventListener>;
  }, []);

  // Virtuoso reports a new height before the DOM has it, so look again once it is painted.
  const frame = useRef(0);
  const followSoon = useCallback(() => {
    follow();
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(follow);
  }, [follow]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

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
    const toRow = () => {
      stick.current = false;
      towardsEnd.current = false;
      virtuoso.current?.scrollToIndex({ index, align: 'start' });
    };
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
        // Following the bottom is done here (follow), never by Virtuoso: its followOutput pulls
        // the view back while it is merely near the end, against a user starting to scroll up.
        atBottomThreshold={1}
        totalListHeightChanged={followSoon}
        increaseViewportBy={{ top: 800, bottom: 400 }}
        scrollerRef={setScroller}
      />
      {away && (
        <button
          type="button"
          title="Ir para o fim"
          className="absolute right-6 bottom-3 inline-flex items-center gap-1 rounded-full border border-border-strong bg-surface-2 px-2.5 py-1 text-xs text-text-2 shadow-lg hover:bg-surface-hover hover:text-foreground"
          onClick={() => {
            revealing.current?.stop();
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
          O painel à direita mostra o andamento, as alterações do git e os limites (tokens e o resto na aba Detalhes).<RawEventsHint />
        </p>
      </div>
    </div>
  );
}
