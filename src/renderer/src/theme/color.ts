// Literal colors for libraries that cannot use CSS variables (Monaco, xterm), read from the
// tokens in tokens.css so there is one palette only.

/** '#rgb' / '#rgba' / '#rrggbb' / '#rrggbbaa' (the CSS minifier shortens) -> long form; else null. */
export function normalizeHex(value: string): string | null {
  const m = /^#([0-9a-f]{3,8})$/i.exec(value.trim());
  if (!m || m[1].length === 5 || m[1].length === 7) return null;
  const hex = m[1].length < 5 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return `#${hex.toLowerCase()}`;
}

/** The current theme's value of a color token, e.g. cssColor('--background'). */
export function cssColor(token: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(token);
  const hex = normalizeHex(value);
  if (!hex) console.warn(`Token de cor sem valor hexadecimal: ${token} = "${value}"`);
  return hex || '#808080';
}
