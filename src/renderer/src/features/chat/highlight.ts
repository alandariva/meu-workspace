// Lazy syntax highlighting with shiki: one highlighter for the whole app (JS regex engine, no
// WASM), created on the first code block; grammars load on demand. Results are cached so rows
// that remount while scrolling the virtualized transcript render highlighted right away.
// Tokens carry both themes' colors as CSS variables (.mw-token in chat.css), so switching the
// theme needs no new highlighting.
import { useEffect, useState } from 'react';
import type { ThemedToken } from 'shiki';

const THEMES = { light: 'github-light-default', dark: 'github-dark-default' } as const;
const MAX_CODE = 120_000; // larger blocks stay plain text

export interface Highlighted { tokens: ThemedToken[][] }

type Hl = Awaited<ReturnType<typeof import('shiki/core')['createHighlighterCore']>>;
let hlPromise: Promise<{ hl: Hl; langs: Record<string, unknown> }> | null = null;
const langLoads = new Map<string, Promise<boolean>>();
const cache = new Map<string, Highlighted | null>();

const ALIASES: Record<string, string> = {
  shell: 'sh', console: 'sh', terminal: 'sh', zsh: 'sh', ps: 'powershell', pwsh: 'powershell',
  js: 'javascript', ts: 'typescript', py: 'python', rb: 'ruby', yml: 'yaml', md: 'markdown',
  'c#': 'csharp', cs: 'csharp', 'c++': 'cpp', golang: 'go', rs: 'rust', kt: 'kotlin', htm: 'html',
  jsonc: 'jsonc', json5: 'json5', dockerfile: 'docker', patch: 'diff',
};

function loadHighlighter() {
  if (!hlPromise) {
    hlPromise = (async () => {
      // shiki/core, not 'shiki': the full bundle references the Oniguruma WASM (inlined in base64),
      // which Windows Defender flags as Trojan:Script/ObfusScript and blocks the installer build.
      const [core, engine, langs, light, dark] = await Promise.all([
        import('shiki/core'), import('shiki/engine/javascript'), import('shiki/langs'),
        import('shiki/themes/github-light-default.mjs'), import('shiki/themes/github-dark-default.mjs'),
      ]);
      const hl = await core.createHighlighterCore({ themes: [light.default, dark.default], langs: [], engine: engine.createJavaScriptRegexEngine() });
      return { hl, langs: langs.bundledLanguages as Record<string, unknown> };
    })();
    hlPromise.catch(() => { hlPromise = null; });
  }
  return hlPromise;
}

export function normalizeLang(lang?: string | null): string {
  const l = String(lang || '').trim().toLowerCase();
  return ALIASES[l] || l;
}

const keyOf = (code: string, lang: string) => `${lang}\u0000${code}`;

export function peekHighlight(code: string, lang: string): Highlighted | null | undefined {
  return cache.get(keyOf(code, normalizeLang(lang)));
}

export async function highlight(code: string, rawLang: string): Promise<Highlighted | null> {
  const lang = normalizeLang(rawLang);
  const key = keyOf(code, lang);
  if (cache.has(key)) return cache.get(key)!;
  let out: Highlighted | null = null;
  if (lang && lang !== 'text' && lang !== 'plaintext' && code.length <= MAX_CODE) {
    try {
      const { hl, langs } = await loadHighlighter();
      if (lang in langs) {
        if (!hl.getLoadedLanguages().includes(lang)) {
          let p = langLoads.get(lang);
          if (!p) { p = hl.loadLanguage(langs[lang] as any).then(() => true, () => false); langLoads.set(lang, p); }
          await p;
        }
        if (hl.getLoadedLanguages().includes(lang)) {
          const r = hl.codeToTokens(code, { lang: lang as any, themes: THEMES, defaultColor: false });
          out = { tokens: r.tokens };
        }
      }
    } catch (e) {
      console.warn('shiki falhou:', e);
    }
  }
  cache.set(key, out);
  if (cache.size > 300) cache.delete(cache.keys().next().value!);
  return out;
}

/** Highlighted tokens for a code block once `enabled` (block complete); null while plain. */
export function useHighlight(code: string, lang: string, enabled: boolean): Highlighted | null {
  const [state, setState] = useState<{ key: string; value: Highlighted | null } | null>(null);
  const key = keyOf(code, normalizeLang(lang));
  const cached = enabled ? peekHighlight(code, lang) : undefined;
  useEffect(() => {
    if (!enabled || cached !== undefined) return;
    let alive = true;
    highlight(code, lang).then((value) => { if (alive) setState({ key, value }); });
    return () => { alive = false; };
  }, [enabled, key, cached, code, lang]);
  if (!enabled) return null;
  if (cached !== undefined) return cached;
  return state && state.key === key ? state.value : null;
}
