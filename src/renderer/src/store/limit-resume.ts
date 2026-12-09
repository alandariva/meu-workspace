// "Continuar quando o limite reiniciar": a turn refused by the subscription usage limit
// (turn.end limitReached, from src/main/limit-reset.js) leaves the session waiting for the reset;
// when the session has the option on (off by default, per session), actions sends the saved text once
// the limit resets. Pure functions over the session state, so the node tests can run them.
import type { LimitWait, SessionState } from './types';
// The turn's end that starts the wait is applied by the session reducer (session.ts, turn.end).

export const RESUME_TEXT = 'O limite de uso da assinatura reiniciou. Continue de onde parou.';
export const resumeMessage = (s: Pick<SessionState, 'autoResumeText'>) => s.autoResumeText.trim() || RESUME_TEXT;
/** After the announced reset, a little margin: the server may still refuse in the first seconds. */
export const RESET_GRACE_MS = 60_000;
/** Reset time unknown: try again after this long. */
export const UNKNOWN_RESET_RETRY_MS = 30 * 60_000;
/** Automatic attempts in a row that hit the limit again before the app stops trying. */
export const MAX_AUTO_RESUMES = 5;

/** When the app will continue the session (ms since epoch). */
export function resumeDueAt(w: LimitWait, resumes = 0): number {
  // Each automatic attempt that hit the limit again waits longer: 1, 2, 4, 8… minutes at least.
  const minGap = 60_000 * 2 ** Math.max(0, resumes);
  return w.resetsAt ? Math.max(w.resetsAt + RESET_GRACE_MS, w.since + minGap) : w.since + Math.max(UNKNOWN_RESET_RETRY_MS, minGap);
}

/** The session should be continued now. */
export function shouldResume(s: SessionState, now = Date.now()): boolean {
  const w = s.limitWait;
  // A delegated agent with a coordinator is resumed by the orchestrator (delegation.resumeAt).
  if (s.meta.delegation?.parentId) return false;
  if (!s.autoResume || !w || !!s.turn || s.awaitingTurn || s.limitResumes >= MAX_AUTO_RESUMES) return false;
  return now >= resumeDueAt(w, s.limitResumes);
}
