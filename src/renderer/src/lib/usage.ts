// One token vocabulary for every CLI. They count differently:
//   Claude  input excludes the cache (cacheRead/cacheWrite come on top); output includes thinking.
//   Codex   input includes the cached tokens; output includes reasoning.
//   Gemini  input includes the cached tokens; output (candidates) excludes the thoughts.
import type { ProviderId, Usage } from '@/store/types';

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
