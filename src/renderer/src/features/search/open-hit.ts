// Opens a search result: the conversation (importing it first when it only exists in a CLI),
// with the cards down to the match expanded, and asks the transcript to reveal it.
import { toast } from 'sonner';
import { api } from '@/store/api';
import { getApp, sessions, setApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { Part, SearchColumn, SearchGroup, SearchHit, SearchTerm } from '@/store/types';
import { segmentParts } from '@/lib/activity';
import { locateHit, partKeyOf } from '@/lib/search';
import { expandedOutputs, openState } from '@/features/chat/context';

function expand(parts: Part[], chain: Part[], column: SearchColumn) {
  if (!chain.length) return;
  // Compact view: the collapsed block that holds the outermost part.
  for (const sg of segmentParts(parts)) if (sg.kind === 'group' && sg.parts.includes(chain[0] as any)) openState.set(sg.key, true);
  for (const p of chain) {
    if (p.type === 'thinking') openState.set(p.blockId, true);
    if (p.type !== 'tool') continue;
    openState.set(p.toolId, true);
    if (p.category === 'program') openState.set(`prog:${p.toolId}`, true);
    if (column === 'out') expandedOutputs.add(p.toolId); // the match may be past the cut
  }
}

export async function openHit(group: SearchGroup, hit: SearchHit, terms: SearchTerm[]) {
  A.setSearchOpen(false);
  let sessionId = group.sessionId;
  try {
    if (group.origin === 'cli') {
      const desc = await api.searchDescribe(group.key);
      if (!desc) { toast.error('Esta conversa não existe mais no histórico do CLI.'); return; }
      // Older than what an import usually shows: ask for enough to reach it.
      sessionId = await A.openExternal({ ...desc, maxItems: hit.kind === 'title' ? undefined : group.items - hit.ord + 50 });
    } else if (sessionId && getApp().activeId !== sessionId) await A.selectSession(sessionId);
  } catch (e: any) { toast.error(`Não foi possível abrir: ${e.message}`); return; }
  const s = sessionId ? sessions.get(sessionId) : null;
  if (!s || getApp().activeId !== sessionId || hit.kind === 'title') return;
  const found = locateHit(s.items, hit);
  if (!found) { toast('A conversa foi aberta, mas esse trecho não está mais nela.'); return; }
  const { item, chain } = found;
  if (item.type === 'assistant') expand(item.parts, chain, hit.column);
  const keys = chain.map(partKeyOf);
  setApp({
    activeTab: 'chat',
    jump: { sessionId: s.meta.id, itemId: item.id, partKey: keys[keys.length - 1] || null, parents: keys.slice(0, -1), column: hit.column, terms, nonce: Date.now() },
  });
}
