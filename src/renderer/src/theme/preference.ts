// The theme preference the user picks (saved in settings.theme; same values and default as
// src/main/theme.js, which applies it).
export const THEME_OPTIONS = [
  { id: 'light', label: 'Claro', hint: 'sempre claro' },
  { id: 'dark', label: 'Escuro', hint: 'sempre escuro' },
  { id: 'system', label: 'Sistema', hint: 'acompanha o sistema operacional' },
] as const;

export type ThemePreference = (typeof THEME_OPTIONS)[number]['id'];

export const DEFAULT_THEME: ThemePreference = 'dark';

export const isThemePreference = (value: unknown): value is ThemePreference => THEME_OPTIONS.some((o) => o.id === value);

export const themePreference = (value: unknown): ThemePreference => (isThemePreference(value) ? value : DEFAULT_THEME);
