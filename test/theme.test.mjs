// Theme system: the preference (src/main/theme.js), the tokens of both themes
// (src/renderer/src/theme/tokens.css) and the rule that components use tokens, never literal
// colors. Run: node --no-warnings test/theme.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { normalizeHex } from '../src/renderer/src/theme/color.ts';
import { DEFAULT_THEME, THEME_OPTIONS, themePreference } from '../src/renderer/src/theme/preference.ts';

const main = createRequire(import.meta.url)('../src/main/theme.js');
const SRC = path.join(import.meta.dirname, '..', 'src', 'renderer', 'src');
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
};

const tokensCss = read('theme/tokens.css').replace(/\/\*[\s\S]*?\*\//g, '');
/** Color tokens of every block with this selector. */
function tokens(selector) {
  const out = new Map();
  for (const [, sel, body] of tokensCss.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (sel.trim() !== selector) continue;
    for (const [, name, value] of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) if (value.startsWith('#')) out.set(name, value.trim());
  }
  return out;
}
const THEMES = { light: tokens(':root'), dark: tokens('.dark') };

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('main process and interface agree on the preferences and the default (dark)', () => {
  assert.deepEqual(THEME_OPTIONS.map((o) => o.id).sort(), [...main.THEME_PREFERENCES].sort());
  assert.equal(DEFAULT_THEME, main.DEFAULT_THEME);
  assert.equal(DEFAULT_THEME, 'dark');
  for (const value of [undefined, null, '', 'sepia', 3]) {
    assert.equal(main.normalizeTheme(value), 'dark');
    assert.equal(themePreference(value), 'dark');
  }
  assert.equal(main.normalizeTheme('system'), 'system');
});

test('the preference drives nativeTheme and the window background follows it', () => {
  const nativeTheme = Object.assign(new EventEmitter(), { themeSource: 'system', shouldUseDarkColors: true });
  const painted = [];
  const win = Object.assign(new EventEmitter(), { setBackgroundColor: (c) => painted.push(c) });
  main.applyTheme(nativeTheme, 'light');
  assert.equal(nativeTheme.themeSource, 'light');
  main.followTheme(nativeTheme, win);
  nativeTheme.shouldUseDarkColors = false;
  nativeTheme.emit('updated');
  assert.deepEqual(painted, [main.WINDOW_COLORS.light.background]);
  win.emit('closed');
  assert.equal(nativeTheme.listenerCount('updated'), 0);
});

test('both themes declare the same color tokens, all in hex', () => {
  assert.ok(THEMES.light.size > 50);
  assert.deepEqual([...THEMES.light.keys()].sort(), [...THEMES.dark.keys()].sort());
  for (const [theme, map] of Object.entries(THEMES)) for (const [name, value] of map) assert.ok(normalizeHex(value), `${theme} ${name}: ${value}`);
});

test('every color utility of globals.css points to a token', () => {
  const used = [...read('globals.css').matchAll(/--color-[\w-]+:\s*var\((--[\w-]+)\)/g)].map((m) => m[1]);
  assert.ok(used.length > 40);
  for (const name of used) assert.ok(THEMES.light.has(name), `sem token ${name}`);
});

test('the integrated window controls follow theme changes', () => {
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
  const overlays = [];
  const win = Object.assign(new EventEmitter(), {
    setBackgroundColor() {},
    setTitleBarOverlay: (colors) => overlays.push(colors),
  });
  main.followTheme(nativeTheme, win, true);
  nativeTheme.emit('updated');
  nativeTheme.shouldUseDarkColors = true;
  nativeTheme.emit('updated');
  win.emit('closed');
  nativeTheme.emit('updated');
  assert.deepEqual(overlays, ['light', 'dark'].map((theme) => ({
    color: THEMES[theme].get('--surface-1'),
    symbolColor: THEMES[theme].get('--foreground'),
  })));
});

test('the native window colors match the theme tokens', () => {
  for (const theme of ['light', 'dark']) {
    assert.equal(main.WINDOW_COLORS[theme].background, THEMES[theme].get('--background'));
    assert.equal(main.WINDOW_COLORS[theme].foreground, THEMES[theme].get('--foreground'));
    assert.equal(main.WINDOW_COLORS[theme].surface, THEMES[theme].get('--surface-1'));
  }
});

test('light theme: text is readable (WCAG AA) on every surface', () => {
  const t = (name) => THEMES.light.get(name);
  const surfaces = ['--background', '--surface-1', '--surface-2', '--surface-3', '--popover'];
  const texts = ['--foreground', '--text-2', '--muted-foreground', '--info', '--ok', '--warn', '--err', '--think', '--tool', '--tag'];
  const pairs = texts.flatMap((fg) => surfaces.map((bg) => [fg, bg]));
  pairs.push(['--primary-foreground', '--primary'], ['--destructive-foreground', '--destructive'],
    ['--attention-foreground', '--attention'], ['--diff-add', '--code'], ['--diff-del', '--code'], ['--err-soft', '--code'],
    ...['--claude', '--codex', '--gemini', '--api'].map((bg) => ['--primary-foreground', bg]));
  const low = pairs.map(([fg, bg]) => [fg, bg, contrast(t(fg), t(bg))]).filter(([, , ratio]) => ratio < 4.5);
  assert.deepEqual(low.map(([fg, bg, r]) => `${fg} em ${bg}: ${r.toFixed(2)}`), []);
});

test('both themes: chart colors stand out from the inspector surface (3:1)', () => {
  for (const [theme, map] of Object.entries(THEMES)) {
    for (let n = 1; n <= 8; n++) {
      const ratio = contrast(map.get(`--cat-${n}`), map.get('--surface-1'));
      assert.ok(ratio >= 3, `${theme} --cat-${n}: ${ratio.toFixed(2)}`);
    }
  }
});

test('components take their colors from the tokens, never literals', () => {
  const found = [];
  for (const file of fs.readdirSync(SRC, { recursive: true }).map(String)) {
    const rel = file.replaceAll('\\', '/');
    if (!/\.(tsx?|jsx?|css)$/.test(rel) || rel.startsWith('theme/') || rel.startsWith('components/ui/')) continue;
    read(rel).split('\n').forEach((line, i) => {
      for (const [hit] of line.matchAll(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|oklch)\(\s*\d/gi)) {
        if (hit !== '#00000000') found.push(`${rel}:${i + 1} ${hit}`);
      }
    });
  }
  assert.deepEqual(found, []);
});

test('hex colors shortened by the CSS minifier are read in full', () => {
  assert.equal(normalizeHex(' #FFF'), '#ffffff');
  assert.equal(normalizeHex('#0008'), '#00000088');
  assert.equal(normalizeHex('#3b5bdb66'), '#3b5bdb66');
  for (const bad of ['', 'red', '#12345', 'rgb(0 0 0)']) assert.equal(normalizeHex(bad), null);
});

console.log(`${passed} testes passaram`);
