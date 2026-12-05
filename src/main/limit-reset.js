'use strict';
// Subscription usage limit reached: telling it apart from other errors and finding when it resets,
// for the providers' turn.end { limitReached: { resetsAt, kind, text } } (the renderer can then
// continue the session by itself once the limit resets, when the session asks for it).

// Claude Code's wording over the versions: "Claude AI usage limit reached|1749924000",
// "5-hour limit reached ∙ resets 3pm", "You've hit your limit · resets 3pm (America/Sao_Paulo)",
// "Weekly limit reached · resets Dec 9, 5pm".
const LIMIT_TEXT = /usage limit reached|hit your (?:usage |session |weekly )?limit|limit reached\b.*\bresets?\b|out of (?:extra )?usage/i;

function looksLikeLimit(text) {
  return typeof text === 'string' && LIMIT_TEXT.test(text);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** When the limit in this message resets (ms since epoch), or null when the text does not say. */
function resetFromText(text, now = Date.now()) {
  if (typeof text !== 'string') return null;
  const epoch = /limit reached\|(\d{9,13})/i.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    return n < 1e12 ? n * 1000 : n;
  }
  const m = /resets?\s+(?:at\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
  if (!m) return null;
  let hour = Number(m[3]);
  const min = m[4] ? Number(m[4]) : 0;
  const ampm = m[5] && m[5].toLowerCase();
  if (!ampm && !m[4]) return null; // "resets 3" alone is not a time
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  if (hour > 23 || min > 59) return null;
  const d = new Date(now);
  if (m[1]) {
    d.setMonth(MONTHS.indexOf(m[1].toLowerCase()), Number(m[2]));
    d.setHours(hour, min, 0, 0);
    if (d.getTime() < now - 12 * 3600e3) d.setFullYear(d.getFullYear() + 1);
    return d.getTime();
  }
  d.setHours(hour, min, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/**
 * Codex: when the limit that was reached resets, from the account's rate limit snapshot
 * (resetsAt in seconds): the latest window that is full, else the latest one known.
 */
function codexResetAt(rl) {
  if (!rl) return null;
  const ws = [rl.primary, rl.secondary].filter((w) => w && w.resetsAt);
  const full = ws.filter((w) => (w.usedPercent || 0) >= 100);
  const pick = (full.length ? full : ws).reduce((a, w) => (!a || w.resetsAt > a.resetsAt ? w : a), null);
  return pick ? pick.resetsAt * 1000 : null;
}

/** CodexErrorInfo is a string or a one-key object; true for the subscription limit. */
function codexIsUsageLimit(info) {
  const k = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : '';
  return k === 'usageLimitExceeded';
}

module.exports = { looksLikeLimit, resetFromText, codexResetAt, codexIsUsageLimit };
