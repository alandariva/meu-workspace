// assistant-ui runtime over our own session state.
//
// The session (store/session.ts) stays the source of truth: useExternalStoreRuntime reads a
// message list converted from its items, sends through A.send and stops through A.interrupt.
// Items are mutable, so each one is wrapped in a small {item, sig} object that is replaced only
// when the item's signature changes — the runtime caches conversions by object identity, so
// streaming re-converts only the items that actually changed.
import { useMemo, useRef } from 'react';
import { useExternalStoreRuntime, type AppendMessage, type ThreadMessageLike } from '@assistant-ui/react';
import * as A from '@/store/actions';
import type { Item, Part, SessionState } from '@/store/types';
import { drafts, itemSig } from './context';
import { pendingAttachments } from './attachments';

/** `id` is the message id: the item id, made unique if a (corrupted) snapshot repeats one. */
export interface ItemRef { readonly item: Item; readonly id: string; readonly sig: number; readonly running: boolean }

type LikePart = Exclude<ThreadMessageLike['content'], string>[number];

// Per-part conversion cache: a part whose version did not move keeps its converted object.
const partCache = new WeakMap<Part, { v: number; out: LikePart }>();

function convertPart(p: Part): LikePart {
  const hit = partCache.get(p);
  if (hit && hit.v === p.v) return hit.out;
  let out: LikePart;
  if (p.type === 'text') {
    out = { type: 'text', id: p.blockId, text: p.text || '' };
  } else if (p.type === 'thinking') {
    // An empty reasoning part would be dropped by assistant-ui; the CLI often sends only the
    // token count, so mark it redacted to keep the part (and its timing) on screen.
    out = { type: 'reasoning', id: p.blockId, text: p.text || '', unstable_redacted: !!p.redacted || !(p.text || '').trim() };
  } else {
    const input = p.input && typeof p.input === 'object' && !Array.isArray(p.input) ? p.input : {};
    out = {
      type: 'tool-call',
      toolCallId: p.toolId,
      toolName: p.name || 'ferramenta',
      args: input,
      // Given explicitly so the runtime never JSON.stringify()s large inputs on every tick.
      argsText: typeof p.partial === 'string' ? p.partial : '',
      ...(p.done ? { result: p.output ?? '', isError: !!p.isError } : {}),
    };
  }
  partCache.set(p, { v: p.v, out });
  return out;
}

/** Our transcript item → assistant-ui message (module-level so its identity never changes). */
export function convertMessage(ref: ItemRef): ThreadMessageLike {
  const it = ref.item;
  const id = ref.id;
  const createdAt = new Date(it.ts || 0);
  switch (it.type) {
    case 'user':
      return { role: 'user', id, createdAt, content: [{ type: 'text', text: it.text || '' }], metadata: { custom: { origin: it.origin || null } } };
    case 'assistant':
      return {
        role: 'assistant', id, createdAt,
        content: it.parts.map(convertPart),
        status: ref.running ? { type: 'running' } : { type: 'complete', reason: 'unknown' },
        metadata: { custom: { turnId: it.turnId || null } },
      };
    case 'notice':
      return { role: 'system', id, createdAt, content: [{ type: 'text', text: it.text || '' }], metadata: { custom: { kind: 'notice', level: it.level } } };
    case 'ui':
      return { role: 'system', id, createdAt, content: [{ type: 'text', text: it.title || 'Interface do agente' }], metadata: { custom: { kind: 'ui', status: it.status } } };
    default:
      return { role: 'system', id, createdAt, content: [{ type: 'text', text: '' }] };
  }
}

/** Stable {item, sig} wrappers for the session's items; the array identity changes only on change. */
export function useItemRefs(s: SessionState): ItemRef[] {
  const cache = useRef(new Map<string, ItemRef>());
  const prev = useRef<ItemRef[]>([]);
  const items = s.items;
  const current = s.turn ? s.current : null;
  let changed = items.length !== prev.current.length;
  const next: ItemRef[] = new Array(items.length);
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const sig = itemSig(item);
    const running = item === current;
    let id = String(item.id);
    if (seen.has(id)) id = `${id}~${i}`;
    seen.add(id);
    let ref = cache.current.get(id);
    if (!ref || ref.item !== item || ref.sig !== sig || ref.running !== running) {
      ref = { item, id, sig, running };
      cache.current.set(id, ref);
    }
    if (!changed && prev.current[i] !== ref) changed = true;
    next[i] = ref;
  }
  if (!changed) return prev.current;
  if (cache.current.size > items.length * 2 + 64) {
    const ids = new Set(next.map((x) => x.id));
    for (const id of cache.current.keys()) if (!ids.has(id)) cache.current.delete(id);
  }
  prev.current = next;
  return next;
}

function textOf(m: AppendMessage): string {
  return m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n').trim();
}

/** The assistant-ui runtime for one session (ChatView is remounted per session). */
export function useChatRuntime(s: SessionState, refs: ItemRef[]) {
  const isRunning = !!s.turn;
  const sessionId = s.meta.id;
  const store = useMemo(() => ({
    messages: refs,
    isRunning,
    convertMessage,
    onNew: async (m: AppendMessage) => {
      drafts.delete(sessionId);
      const text = textOf(m);
      const files = pendingAttachments.take(sessionId);
      if (text || files.length) void A.submit(text, files, 'queue');
    },
    onCancel: async () => { await A.interrupt(); },
    unstable_capabilities: { copy: true },
  }), [refs, isRunning, sessionId]);
  return useExternalStoreRuntime<ItemRef>(store);
}
