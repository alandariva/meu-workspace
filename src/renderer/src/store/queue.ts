// Message queue of a session: what the user sends with Enter while the agent works waits here and
// goes out, one message per turn and in order, when the running turn ends (see actions.drainQueue).
// Pure functions over the (mutable) session state, so the node tests can run them.
import type { Attachment, QueuedMessage, SessionState } from './types';

let seq = 0;
const qid = () => `q${++seq}_${Date.now().toString(36)}`;

/** Agent busy from the app's point of view: a turn is running or one is about to start. */
export const isBusy = (s: SessionState) => !!s.turn || s.awaitingTurn;

export function enqueue(s: SessionState, text: string, attachments?: Attachment[]): QueuedMessage {
  const m: QueuedMessage = { id: qid(), text, ts: Date.now() };
  if (attachments?.length) m.attachments = attachments;
  s.queue.push(m);
  s.version++;
  return m;
}

/** Puts a message back at the head of the queue (a send that failed keeps its place). */
export function requeueFront(s: SessionState, m: QueuedMessage) {
  s.queue = [m, ...s.queue.filter((x) => x.id !== m.id)];
  s.version++;
}

export function removeQueued(s: SessionState, id: string): QueuedMessage | null {
  const m = s.queue.find((x) => x.id === id) || null;
  if (!m) return null;
  s.queue = s.queue.filter((x) => x !== m);
  if (!s.queue.length) s.queuePaused = false;
  s.version++;
  return m;
}

/** Moves a message `delta` places (negative = earlier); clamped to the queue's ends. */
export function moveQueued(s: SessionState, id: string, delta: number) {
  const i = s.queue.findIndex((x) => x.id === id);
  if (i < 0) return;
  const j = Math.max(0, Math.min(s.queue.length - 1, i + delta));
  if (i === j) return;
  const next = [...s.queue];
  const [m] = next.splice(i, 1);
  next.splice(j, 0, m);
  s.queue = next;
  s.version++;
}

/** Moves a message to index `to` (drag and drop). */
export function moveQueuedTo(s: SessionState, id: string, to: number) {
  const i = s.queue.findIndex((x) => x.id === id);
  if (i >= 0) moveQueued(s, id, to - i);
}

/** New text for a queued message; an empty one (with no files) is removed instead. */
export function editQueued(s: SessionState, id: string, text: string) {
  const m = s.queue.find((x) => x.id === id);
  if (!m) return;
  if (!text.trim() && !m.attachments?.length) { removeQueued(s, id); return; }
  if (m.text === text) return;
  s.queue = s.queue.map((x) => (x === m ? { ...m, text } : x));
  s.version++;
}

/**
 * The next message to send now, taken off the queue: only when the agent is idle and the queue
 * is not paused. Null otherwise.
 */
export function nextToDrain(s: SessionState): QueuedMessage | null {
  if (isBusy(s) || s.queuePaused || !s.queue.length) return null;
  const [m, ...rest] = s.queue;
  s.queue = rest;
  s.version++;
  return m;
}
