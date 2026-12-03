// Pure helpers of the conversation search on the renderer side: finding a result inside a
// transcript, cutting the marked snippets and locating the searched words in a text.
import type { Item, Part, SearchHit, SearchTerm } from '@/store/types';

export const partKeyOf = (p: Part) => (p.type === 'tool' ? p.toolId : p.blockId);

/** Path of parts (outermost first) down to the one with this key. */
export function findPartPath(parts: Part[], key: string): Part[] | null {
  for (const p of parts) {
    if (partKeyOf(p) === key) return [p];
    if (p.type === 'tool' && p.children?.length) {
      const sub = findPartPath(p.children, key);
      if (sub) return [p, ...sub];
    }
  }
  return null;
}

const itemTypeOf = (kind: SearchHit['kind']): Item['type'] => (kind === 'user' || kind === 'notice' || kind === 'ui' ? kind : 'assistant');

/**
 * The transcript item (and the parts down to the matched one) a search result points to. The
 * ids normally match; histories converted again may renumber some, so the part key and then
 * the timestamp are tried too. null: that stretch is not in this transcript.
 */
export function locateHit(items: Item[], hit: Pick<SearchHit, 'item' | 'part' | 'ts' | 'kind'>): { item: Item; chain: Part[] } | null {
  const type = itemTypeOf(hit.kind);
  const byId = items.find((i) => i.id === hit.item && i.type === type);
  if (byId) {
    const chain = hit.part && byId.type === 'assistant' ? findPartPath(byId.parts, hit.part) : null;
    if (!hit.part || chain) return { item: byId, chain: chain || [] };
  }
  if (hit.part) {
    for (const it of items) {
      if (it.type !== 'assistant') continue;
      const chain = findPartPath(it.parts, hit.part);
      if (chain) return { item: it, chain };
    }
  }
  if (byId) return { item: byId, chain: [] };
  if (!hit.ts) return null;
  for (const it of items) {
    if (it.type !== type) continue;
    if (it.type === 'assistant') {
      const p = it.parts.find((x) => x.startedAt === hit.ts);
      if (p) return { item: it, chain: [p] };
    }
    if (it.ts === hit.ts) return { item: it, chain: [] };
  }
  return null;
}

/** A snippet from the index: marked runs are delimited by U+0002 / U+0003. */
export function splitSnippet(s: string): { text: string; mark: boolean }[] {
  const out: { text: string; mark: boolean }[] = [];
  let mark = false;
  for (const piece of String(s || '').split(/([\u0002\u0003])/)) {
    if (piece === '\u0002') mark = true;
    else if (piece === '\u0003') mark = false;
    else if (piece) out.push({ text: piece, mark });
  }
  return out;
}

/** Lower case without accents, one UTF-16 unit per unit, so offsets stay valid. */
export function foldSameLength(s: string): string {
  return s.replace(/[A-Z\u0080-￿]/g, (c) => {
    const base = c.normalize('NFD')[0].toLowerCase();
    return base.length === 1 ? base : c;
  });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORD = '[\\p{L}\\p{N}]';

/** Where the searched words appear in a text, with the same rules as the index. */
export function findMatches(text: string, terms: SearchTerm[], max = 200): [number, number][] {
  const hay = foldSameLength(text);
  const out: [number, number][] = [];
  for (const t of terms) {
    const body = t.tokens.map((x) => escapeRe(foldSameLength(x))).join('[^\\p{L}\\p{N}]+');
    if (!body) continue;
    const re = new RegExp(`(?<!${WORD})${body}${t.exact ? `(?!${WORD})` : ''}`, 'gu');
    for (let m = re.exec(hay); m && out.length < max; m = re.exec(hay)) out.push([m.index, m.index + m[0].length]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}
