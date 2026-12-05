'use strict';
// Theme, main process side. The saved preference drives Electron's nativeTheme, which is the
// single source of truth for light/dark: it styles the window frame and native dialogs, and
// answers "prefers-color-scheme" in the renderer (src/renderer/src/theme), "system" included.

const THEME_PREFERENCES = Object.freeze(['system', 'light', 'dark']);
const DEFAULT_THEME = 'dark';

/** What the window paints before the page does: --background of each theme (theme/tokens.css). */
const WINDOW_COLORS = Object.freeze({
  dark: Object.freeze({ background: '#0f1115', foreground: '#e6e8ee' }),
  light: Object.freeze({ background: '#ffffff', foreground: '#1b1f27' }),
});

const normalizeTheme = (value) => (THEME_PREFERENCES.includes(value) ? value : DEFAULT_THEME);

function applyTheme(nativeTheme, preference) {
  nativeTheme.themeSource = normalizeTheme(preference);
}

const windowColors = (nativeTheme) => WINDOW_COLORS[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];

/** Keeps a window's background in step with the theme until the window is closed. */
function followTheme(nativeTheme, win) {
  const paint = () => win.setBackgroundColor(windowColors(nativeTheme).background);
  nativeTheme.on('updated', paint);
  win.once('closed', () => nativeTheme.removeListener('updated', paint));
}

module.exports = { THEME_PREFERENCES, DEFAULT_THEME, WINDOW_COLORS, normalizeTheme, applyTheme, windowColors, followTheme };
