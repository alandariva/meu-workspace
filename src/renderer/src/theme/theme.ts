// Theme, renderer side. The main process owns the user's preference and applies it to
// Electron's nativeTheme (src/main/theme.js), so "prefers-color-scheme" here already is the
// theme to show, "Sistema" included. This module mirrors it into the .dark class (CSS tokens,
// Tailwind's dark: variant) and tells whoever needs literal colors (Monaco, xterm).
import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';

const media = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<(theme: Theme) => void>();

export const getTheme = (): Theme => (media.matches ? 'dark' : 'light');

const applyClass = () => document.documentElement.classList.toggle('dark', media.matches);
applyClass();
media.addEventListener('change', () => {
  applyClass(); // first: listeners read the new token values
  for (const listener of listeners) listener(getTheme());
});

/** Calls `listener` after each theme change, in subscription order; returns the unsubscribe. */
export function subscribeTheme(listener: (theme: Theme) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useTheme = (): Theme => useSyncExternalStore(subscribeTheme, getTheme);
