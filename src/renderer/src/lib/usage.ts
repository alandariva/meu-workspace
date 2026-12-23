// One token vocabulary for every CLI. They count differently:
//   Claude  input excludes the cache (cacheRead/cacheWrite come on top); output includes thinking.
//   Codex   input includes the cached tokens; output includes reasoning.
//   Gemini  input includes the cached tokens; output (candidates) excludes the thoughts.
import type { ProviderId, SessionState, Usage } from '@/store/types';

export interface TokenSplit {
  /** input that was not served from the cache */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** visible output (answer + tool calls), reasoning excluded */
  output: number;
  reasoning: number;
  /** everything the model read: new input + cache */
  inputTotal: number;
  /** everything the model wrote: visible output + reasoning */
  outputTotal: number;
}

export function splitUsage(provider: ProviderId | string | undefined, u: Partial<Usage> | null | undefined): TokenSplit {
  const n = (k: keyof Usage) => Math.max(0, Number(u?.[k]) || 0);
  const input = n('input'), cacheRead = n('cacheRead'), cacheWrite = n('cacheWrite'), output = n('output'), reasoning = n('reasoning');
  const cacheInInput = provider === 'codex' || provider === 'gemini';
  const reasoningInOutput = provider !== 'gemini';
  const newInput = cacheInInput ? Math.max(0, input - cacheRead - cacheWrite) : input;
  const visible = reasoningInOutput ? Math.max(0, output - reasoning) : output;
  return {
    input: newInput, cacheRead, cacheWrite, output: visible, reasoning,
    inputTotal: newInput + cacheRead + cacheWrite,
    outputTotal: visible + reasoning,
  };
}

/** Everything a split counts: what the model read plus what it wrote. */
export const totalTokens = (t: TokenSplit) => t.inputTotal + t.outputTotal;

/**
 * What the session spent. Claude and Codex: the CLI's own counters, subagents included
 * (src/main/token-ledger.js). The others, and sessions not resumed since that exists: the sum of
 * the turns seen by the app (Codex: the thread's total).
 */
export function sessionTokens(s: Pick<SessionState, 'meta' | 'usage'>): { split: TokenSplit; source: 'counters' | 'turns'; partial: boolean } {
  const own = splitUsage(s.meta.provider, s.usage.providerSession || s.usage.session);
  const t = s.meta.tokenTotal;
  if (!t) return { split: own, source: 'turns', partial: s.meta.provider === 'claude' && totalTokens(own) > 0 };
  // A ledger started on an older session may know less than the turns already in its transcript.
  if (t.partial && totalTokens(own) > t.input + t.cacheRead + t.cacheWrite + t.output) return { split: own, source: 'turns', partial: true };
  // Claude's counters do not tell the reasoning apart: the turns' own count is the best there is.
  const reasoning = Math.min(t.output, t.reasoning || own.reasoning);
  return {
    split: {
      input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output - reasoning, reasoning,
      inputTotal: t.input + t.cacheRead + t.cacheWrite, outputTotal: t.output,
    },
    source: 'counters', partial: !!t.partial,
  };
}
