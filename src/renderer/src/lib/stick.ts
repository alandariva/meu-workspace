// Whether the transcript should keep following the bottom while content streams in. Pure rules,
// so the node tests can run them.
//
// The user releases it by scrolling up in any way, and gets it back by scrolling *down* to the
// end. Being near the end is not enough: the first frames of a scroll up are still near it, and
// following there would pull the view back before it could get anywhere.

export const STICK_PX = 60;

/**
 * A scroll event: `dist` is what is left below the view; `held`: a pointer is down on the list;
 * `down`: the user's last wheel or key movement was downward.
 */
export function onScrolled(stick: boolean, e: { top: number; lastTop: number; dist: number; held: boolean; down: boolean }): boolean {
  // Upward moves without a pointer are also made by the list itself (measuring rows, content
  // shrinking): only the user's own count, and wheel / keys are caught by their own events.
  if (e.top < e.lastTop) return e.held ? false : stick;
  // A downward move nobody asked for is not enough: a scroll event is net of everything in the
  // frame, so new content followed just before a small step up still reads as "moved down".
  if (e.top > e.lastTop && e.dist < STICK_PX && (e.down || e.held)) return true;
  return stick;
}

/** A wheel event. `inner`: a scroll box inside the list will take this movement, not the list. */
export function onWheeled(stick: boolean, e: { deltaY: number; top: number; dist: number; inner: boolean }): boolean {
  if (e.inner) return stick;
  if (e.deltaY < 0) return e.top > 0 ? false : stick;
  // Already at the end, scrolling down moves nothing, so no scroll event would tell.
  if (e.deltaY > 0 && e.dist <= 2) return true;
  return stick;
}
