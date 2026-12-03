'use strict';
// Bringing the window to the user (a second launch, a clicked notification) and calling
// for the user (taskbar flashing while an agent waits for an answer).

const alive = (win) => !!win && !win.isDestroyed();

function focusWindow(win) {
  if (!alive(win)) return false;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  return true;
}

/** Flashes the taskbar entry until the window gets the focus. No-op when it already has it. */
function requestAttention(win) {
  if (!alive(win) || win.isFocused()) return false;
  win.flashFrame(true);
  return true;
}

function stopAttentionOnFocus(win) {
  win.on('focus', () => { if (alive(win)) win.flashFrame(false); });
}

module.exports = { focusWindow, requestAttention, stopAttentionOnFocus };
