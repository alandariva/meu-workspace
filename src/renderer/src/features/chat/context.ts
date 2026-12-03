// Shared React contexts and per-app UI memory for the chat area.
//
// Session/item objects are mutable (see store/types.ts), so contexts that carry them also carry a
// version number (`sig`) to make consumers re-render when the object changes in place.
import { createContext, useContext } from 'react';
import type { Item, Part, SessionState } from '@/store/types';

/** The session the transcript shows (mutable object; read-only use). */
export const SessionCtx = createContext<SessionState | null>(null);
export const useChatSession = () => useContext(SessionCtx);

export interface ItemCtxValue { item: Item; sig: number; parts: Map<string, Part> }
/** The transcript item a virtualized row renders (and a lookup of its parts by id). */
export const ItemCtx = createContext<ItemCtxValue | null>(null);
export const useItemCtx = () => useContext(ItemCtx);

export const partKey = (p: Part) => (p.type === 'tool' ? p.toolId : p.blockId);

/**
 * Version of an item that changes whenever anything it renders changes. Assistant items also
 * sum their parts' versions: tool input/output deltas bump only the part, not the item. Every
 * counter only grows, so the sum changes on any bump.
 */
export function itemSig(it: Item): number {
  if (it.type !== 'assistant') return it.v || 0;
  let n = it.v || 0;
  for (const p of it.parts) n += p.v || 0;
  return n;
}

// ---- UI memory that must survive virtualization (rows unmount when scrolled away) ----------
/** Collapsible parts the user toggled (thinking / tool cards), by block or tool id. */
export const openState = new Map<string, boolean>();
/** Tool outputs the user expanded past the truncation limit. */
export const expandedOutputs = new Set<string>();
/** Unsent composer text per session (persisted, see lib/drafts.ts). */
export { drafts } from '@/lib/drafts';
