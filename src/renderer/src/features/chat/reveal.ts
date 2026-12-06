// Shows a search result inside the transcript: finds the matched part's element once its row
// is on screen, scrolls to the first matched word (inside nested scroll boxes too), marks the
// words with the CSS Custom Highlight API and flashes the part.
import { findMatches } from '@/lib/search';
import type { JumpTarget, SearchTerm } from '@/store/types';

const HIGHLIGHT = 'mw-search';
// Virtualized rows are measured after they appear, which moves things: look a few times.
const ATTEMPTS_MS = [40, 100, 200, 350, 550, 900, 1400];
const FLASH_MS = 2400;
const BLOCKS = 'div,p,pre,li,td,th,h1,h2,h3,h4,h5,h6,button,ul,ol,blockquote,table';

let revealed = 0;
/** A jump not shown yet (coming back to a session must not scroll to an old result). */
export const pendingJump = (j: JumpTarget | null | undefined) => !!j && j.nonce !== revealed;

/** Ranges of the searched words under an element, including words split across highlight spans. */
function textRanges(root: Element, terms: SearchTerm[]): Range[] {
  const nodes: { node: Text; start: number }[] = [];
  let joined = '';
  let block: Element | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const b = n.parentElement?.closest(BLOCKS) || null;
    if (b !== block && joined) joined += '\n';
    block = b;
    nodes.push({ node: n, start: joined.length });
    joined += n.data;
  }
  const at = (offset: number) => {
    let i = nodes.length - 1;
    while (i > 0 && nodes[i].start > offset) i--;
    return { node: nodes[i].node, offset: Math.min(offset - nodes[i].start, nodes[i].node.length) };
  };
  const found = new Map<string, [number, number]>();
  for (const [a, b] of findMatches(joined, terms)) found.set(`${a}`, [a, b]);
  // Words glued to a neighbouring element ("Bash" + "npm test") only show up node by node.
  for (const { node, start } of nodes) for (const [a, b] of findMatches(node.data, terms, 50)) if (!found.has(`${start + a}`)) found.set(`${start + a}`, [start + a, start + b]);
  return [...found.values()].sort((x, y) => x[0] - y[0]).slice(0, 200).map(([a, b]) => {
    const range = document.createRange();
    const from = at(a);
    const to = at(b - 1);
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, Math.min(to.offset + 1, to.node.length));
    return range;
  });
}

/** Scrolls every scroll box from the target up to the transcript so the target is visible. */
function bringIntoView(target: Range | Element, scroller: HTMLElement) {
  let box: Element | null = target instanceof Range ? target.startContainer.parentElement : target.parentElement;
  for (; box; box = box.parentElement) {
    if (box.scrollHeight > box.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(box).overflowY)) {
      const r = target.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      if (r.top < b.top + 8 || r.top > b.bottom - 40) box.scrollTop += r.top - b.top - Math.min(140, box.clientHeight / 3);
    }
    if (box === scroller) break;
  }
}

const quoted = (v: string) => `"${CSS.escape(v)}"`;

/** Returns a function that cancels the pending attempts. */
export function revealJump(getScroller: () => HTMLElement | null, jump: JumpTarget, toRow: () => void): () => void {
  let timers: ReturnType<typeof setTimeout>[] = [];
  let flashed: Element | null = null;
  let listening: HTMLElement | null = null;
  const cancel = () => {
    timers.forEach(clearTimeout);
    timers = [];
    listening?.removeEventListener('wheel', cancel);
    listening?.removeEventListener('pointerdown', cancel);
    listening = null;
  };
  const stop = () => { cancel(); flashed?.removeAttribute('data-mw-jump'); };
  CSS.highlights?.delete(HIGHLIGHT);

  const attempt = () => {
    const scroller = getScroller();
    if (!scroller) return;
    if (!listening) {
      listening = scroller; // the user taking over ends the repositioning
      scroller.addEventListener('wheel', cancel, { passive: true });
      scroller.addEventListener('pointerdown', cancel, { passive: true });
    }
    const row = scroller.querySelector(`[data-mw-item=${quoted(jump.itemId)}]`);
    if (!row) { toRow(); return; }
    let target: Element = row;
    for (const key of [jump.partKey, ...[...jump.parents].reverse()]) {
      const el = key ? row.querySelector(`[data-mw-part=${quoted(key)}]`) : null;
      if (el) { target = el; break; }
    }
    const ranges = jump.terms.length ? textRanges(target, jump.terms) : [];
    const section = target.querySelector(`[data-mw-col=${quoted(jump.column)}]`);
    const first = (section && ranges.find((r) => section.contains(r.startContainer))) || ranges[0];
    if (CSS.highlights) CSS.highlights.set(HIGHLIGHT, new Highlight(...ranges));
    bringIntoView(target, scroller);
    if (first) bringIntoView(first, scroller);
    if (flashed !== target) {
      flashed?.removeAttribute('data-mw-jump');
      target.setAttribute('data-mw-jump', '');
      flashed = target;
    }
    revealed = jump.nonce;
  };
  timers = ATTEMPTS_MS.map((ms) => setTimeout(attempt, ms));
  timers.push(setTimeout(() => { cancel(); flashed?.removeAttribute('data-mw-jump'); }, ATTEMPTS_MS[ATTEMPTS_MS.length - 1] + FLASH_MS));
  return stop;
}
