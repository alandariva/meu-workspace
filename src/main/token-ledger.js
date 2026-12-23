'use strict';
// Tokens spent by a session, from the CLIs' own cumulative counters (meta.tokenTotal). They cover
// more than the sum of the turns' usage: subagents and the CLI's side requests are in them.
//
//   claude  result.modelUsage / get_usage session.model_usage: everything the process spent. After
//           --resume they may restart at zero, or be restored from the last save, which can be older
//           or newer than what was last read here. So the first reading of each process is only a
//           baseline: what is above the highest value already seen was spent unseen (a turn cut by
//           closing the app); anything else was counted before.
//   codex   thread totals, one counter per thread (subagents are threads); they survive a restart.
//
// Vocabulary: input is what did not come from the cache; output includes reasoning.

const KEYS = ['input', 'cacheRead', 'cacheWrite', 'output'];
const ALL = [...KEYS, 'reasoning'];
const zero = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });
const sum = (u) => KEYS.reduce((n, k) => n + (u[k] || 0), 0);
const minus = (a, b) => Object.fromEntries(ALL.map((k) => [k, Math.max(0, (a[k] || 0) - (b[k] || 0))]));

/** Claude's per-model counters -> one reading; null when there are none. */
function claudeReading(modelUsage) {
  const models = Object.values(modelUsage || {});
  if (!models.length) return null;
  const c = zero();
  for (const u of models) {
    c.input += u.inputTokens || 0;
    c.cacheRead += u.cacheReadInputTokens || 0;
    c.cacheWrite += u.cacheCreationInputTokens || 0;
    c.output += u.outputTokens || 0;
  }
  return c;
}

/** A Codex token count (its input includes the cached part) -> one reading. */
function codexReading(u) {
  if (!u) return null;
  const cacheRead = u.cachedInputTokens || 0;
  const cacheWrite = u.cacheWriteInputTokens || 0;
  return {
    input: Math.max(0, (u.inputTokens || 0) - cacheRead - cacheWrite), cacheRead, cacheWrite,
    output: u.outputTokens || 0, reasoning: u.reasoningOutputTokens || 0,
  };
}

/** What the turns reported before this session had a ledger (main conversation only). */
function reportedBefore(meta) {
  const t = zero();
  for (const b of Object.values(meta.toolModeStats || {})) {
    t.input += b.inputNew || 0;
    for (const k of ['cacheRead', 'cacheWrite', 'output', 'reasoning']) t[k] += b[k] || 0;
  }
  return t;
}

/**
 * Applies a 'counters' event { key, total, last?, baseline?, poll? } to meta.tokenTotal.
 *   last      the latest request alone, used when the counter restarted
 *   baseline  first reading of a CLI process
 *   poll      an answer that may be older than the latest reading: never taken as a restart
 * Returns true when the ledger changed.
 */
function apply(meta, ev) {
  const now = ev.total;
  if (!now) return false;
  const isNew = !meta.tokenTotal;
  const ledger = meta.tokenTotal || (meta.tokenTotal = { ...zero(), counters: {} });
  const add = (d) => { for (const k of ALL) ledger[k] += d[k] || 0; };
  const prev = ledger.counters[ev.key];

  if (ev.baseline) {
    if (isNew) {
      const before = reportedBefore(meta);
      add(sum(now) >= sum(before) ? now : before);
      // Older turns may be missing their subagents: the total is a minimum.
      if (meta.turns || meta.imported) ledger.partial = true;
    } else if (!prev || sum(now) > sum(prev.peak)) add(minus(now, prev ? prev.peak : zero()));
  } else if (!prev) add(now);
  else if (sum(now) >= sum(prev.last)) {
    if (sum(now) === sum(prev.last)) return false;
    add(minus(now, prev.last));
  } else if (ev.poll) return false;
  else add(ev.last || now);

  ledger.counters[ev.key] = { last: now, peak: prev && sum(prev.peak) > sum(now) ? prev.peak : now };
  return true;
}

/** The ledger without its bookkeeping, for the renderer. */
function publicTotal(meta) {
  const { counters, ...total } = meta.tokenTotal;
  return total;
}

module.exports = { apply, publicTotal, claudeReading, codexReading, minus, sum };
