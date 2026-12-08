// Subscription quota windows (session 5 h, weekly): how far into the window we are, how fast it
// is being used, and when it runs out at that pace. Pure functions (type imports only), so the
// tests run them under plain Node.
import type { LimitSample, LimitWindow } from '../store/types';

const HOUR = 3600e3;
const DAY = 24 * HOUR;

/** The window's length: given by the provider, else told by its id/label (Claude: session, weekly). */
export function windowDuration(w: LimitWindow): number | null {
  if (w.windowMs && w.windowMs > 0) return w.windowMs;
  const id = String(w.id || '').toLowerCase();
  const label = String(w.label || '').toLowerCase();
  if (id === 'session' || id === 'five_hour' || /\b5 ?h\b/.test(label)) return 5 * HOUR;
  if (id.startsWith('weekly') || id.startsWith('seven_day') || label.startsWith('semanal')) return 7 * DAY;
  return null;
}

export interface QuotaForecast {
  pct: number;
  windowMs: number;
  /** share of the window already gone (0-100): where an even pace would have the usage now */
  elapsedPct: number;
  /** % of the quota per hour; recent: from the last samples, window: average since the window began */
  rate: number | null;
  basis: 'recent' | 'window' | null;
  avgRate: number | null;
  /** when it reaches 100% at this pace, if that comes before the reset */
  runsOutAt: number | null;
  /** usage projected at the reset (capped at 100) when it does not run out first */
  atReset: number | null;
  exhausted: boolean;
  resetsAt: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Pace from the samples of this window: the newest stretch since the usage last dropped, within the lookback. */
function recentRate(samples: LimitSample[], from: number, now: number, minSpan: number): number | null {
  let seg = samples.filter((x) => x.ts >= from && x.ts <= now);
  for (let i = seg.length - 1; i > 0; i--) {
    if (seg[i].pct < seg[i - 1].pct - 0.5) { seg = seg.slice(i); break; }
  }
  if (seg.length < 2) return null;
  const a = seg[0];
  const b = seg[seg.length - 1];
  const span = b.ts - a.ts;
  if (span < minSpan) return null;
  return Math.max(0, (b.pct - a.pct) / (span / HOUR));
}

export function forecastWindow(w: LimitWindow, samples: LimitSample[] | undefined, now: number): QuotaForecast | null {
  const windowMs = windowDuration(w);
  if (!windowMs || !w.resetsAt || w.resetsAt <= now) return null;
  const pct = clamp(w.usedPercent || 0, 0, 100);
  const start = w.resetsAt - windowMs;
  const elapsed = clamp(now - start, 0, windowMs);
  const base = { pct, windowMs, elapsedPct: (elapsed / windowMs) * 100, resetsAt: w.resetsAt };
  if (pct >= 100) return { ...base, rate: null, basis: null, avgRate: null, runsOutAt: null, atReset: 100, exhausted: true };
  // An average over the first minutes of a window says little: wait for 2% of it.
  const avgRate = elapsed >= windowMs * 0.02 ? pct / (elapsed / HOUR) : null;
  const recent = recentRate(samples || [], Math.max(start, now - windowMs / 10), now, windowMs / 150);
  const rate = recent ?? avgRate;
  const basis = recent != null ? 'recent' : avgRate != null ? 'window' : null;
  let runsOutAt: number | null = null;
  let atReset: number | null = null;
  if (rate != null) {
    const at = rate > 0 ? now + ((100 - pct) / rate) * HOUR : Infinity;
    if (at < w.resetsAt) runsOutAt = at;
    else atReset = Math.min(100, pct + rate * ((w.resetsAt - now) / HOUR));
  }
  return { ...base, rate, basis, avgRate, runsOutAt, atReset, exhausted: false };
}

/** Time left in a few characters: "12 min", "2h09", "3 d". */
export function shortLeft(ms: number) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
  const d = Math.floor(min / 1440);
  const h = Math.round((min % 1440) / 60);
  return h ? `${d}d ${h}h` : `${d} d`;
}

/** A moment soon: "15:40" today, "amanhã 09:10", "qua 14:00" further away. */
export function fmtWhen(ts: number, now: number) {
  const at = new Date(ts);
  const hm = at.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const day = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const days = Math.round((day(ts) - day(now)) / DAY);
  if (days === 0) return hm;
  if (days === 1) return `amanhã ${hm}`;
  return `${at.toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '')} ${hm}`;
}

const fmtRate = (r: number) => `${r < 1 ? r.toFixed(2).replace('.', ',') : r < 10 ? r.toFixed(1).replace('.', ',') : r.toFixed(0)}%/h`;

export type ForecastTone = 'err' | 'warn' | 'muted';

/** The one line under the meter: when it runs out, or where it will be at the reset. */
export function forecastLine(f: QuotaForecast | null, now: number): { text: string; tone: ForecastTone } | null {
  if (!f) return null;
  if (f.exhausted) return { text: `esgotada · libera ${fmtWhen(f.resetsAt, now)}`, tone: 'err' };
  if (f.runsOutAt != null) {
    const left = f.runsOutAt - now;
    return { text: `acaba em ~${shortLeft(left)} (${fmtWhen(f.runsOutAt, now)}) no ritmo atual`, tone: left < Math.min(f.windowMs / 10, 3 * HOUR) ? 'err' : 'warn' };
  }
  if (f.atReset != null) return { text: `deve durar até o reset (~${Math.round(f.atReset)}% no fim)`, tone: 'muted' };
  return { text: 'ainda sem ritmo para estimar', tone: 'muted' };
}

/** Tooltip lines explaining the estimate. */
export function forecastDetails(f: QuotaForecast | null, now: number): string[] {
  if (!f) return [];
  const out = [`janela decorrida: ${Math.round(f.elapsedPct)}% (ritmo uniforme estaria em ${Math.round(f.elapsedPct)}%)`];
  if (f.rate != null) out.push(`ritmo ${f.basis === 'recent' ? 'recente' : 'médio da janela'}: ${fmtRate(f.rate)}`);
  if (f.basis === 'recent' && f.avgRate != null) out.push(`ritmo médio da janela: ${fmtRate(f.avgRate)}`);
  if (f.runsOutAt != null) out.push(`esgota por volta de ${fmtWhen(f.runsOutAt, now)}, ${shortLeft(f.resetsAt - f.runsOutAt)} antes do reset`);
  out.push(`reinicia ${fmtWhen(f.resetsAt, now)} (em ${shortLeft(f.resetsAt - now)})`);
  return out;
}
