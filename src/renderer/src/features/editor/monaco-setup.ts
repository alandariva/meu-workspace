// Monaco, bundled locally (no CDN): @monaco-editor/react is pointed at the `monaco-editor` package
// and the language workers are Vite `?worker` chunks (same origin, allowed by worker-src 'self').
// This module is heavy (the whole editor + every language); it is only imported lazily by
// EditorView when the first file is opened.
import * as monaco from 'monaco-editor';
import { loader } from '@monaco-editor/react';
import { cssColor } from '@/theme/color';
import { getTheme, subscribeTheme, useTheme, type Theme } from '@/theme/theme';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/languages/features/json/json.worker?worker';
import CssWorker from 'monaco-editor/languages/features/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/languages/features/html/html.worker?worker';
import TsWorker from 'monaco-editor/languages/features/typescript/ts.worker?worker';

(self as any).MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    switch (label) {
      case 'json': return new JsonWorker();
      case 'css': case 'scss': case 'less': return new CssWorker();
      case 'html': case 'handlebars': case 'razor': return new HtmlWorker();
      case 'typescript': case 'javascript': return new TsWorker();
      default: return new EditorWorker();
    }
  },
};

loader.config({ monaco });

// Files are opened without their project (no node_modules / tsconfig in the TS worker), so semantic
// errors would be mostly "cannot find module" noise: keep syntax errors only.
{
  const ts = monaco.typescript;
  const compilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.NodeJs,
    jsx: ts.JsxEmit.Preserve, allowJs: true, allowNonTsExtensions: true, esModuleInterop: true, skipLibCheck: true,
  };
  for (const d of [ts.typescriptDefaults, ts.javascriptDefaults]) {
    d.setCompilerOptions(compilerOptions);
    d.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false, noSuggestionDiagnostics: true });
  }
}

// Monaco needs literal colors, not CSS variables: they are read from the current theme's tokens.
const TOKENS = {
  bg: '--background', surface1: '--surface-1', surface2: '--surface-2', surface3: '--surface-3',
  hover: '--surface-hover', border: '--border', borderStrong: '--border-strong', fg: '--foreground',
  text2: '--text-2', faint: '--faint', info: '--info', warn: '--warn',
  err: '--err', think: '--think', tool: '--tool', ring: '--ring',
  comment: '--syntax-comment', string: '--syntax-string', regexp: '--syntax-regexp', number: '--syntax-number',
  line: '--editor-line', guide: '--editor-guide', whitespace: '--editor-whitespace', selection: '--selection-base',
  scrollbar: '--scrollbar', scrollbarHover: '--scrollbar-hover',
} as const;
const TRANSPARENT = '#00000000';
const h = (c: string) => c.slice(1);

function themeData(mode: Theme): monaco.editor.IStandaloneThemeData {
  const c = Object.fromEntries(Object.entries(TOKENS).map(([k, token]) => [k, cssColor(token)])) as Record<keyof typeof TOKENS, string>;
  return {
    base: mode === 'dark' ? 'vs-dark' : 'vs',
    inherit: true,
    rules: [
      { token: '', foreground: h(c.fg) },
      { token: 'comment', foreground: h(c.comment), fontStyle: 'italic' },
      { token: 'keyword', foreground: h(c.think) },
      { token: 'keyword.json', foreground: h(c.info) },
      { token: 'storage', foreground: h(c.think) },
      { token: 'string', foreground: h(c.string) },
      { token: 'string.key.json', foreground: h(c.info) },
      { token: 'string.value.json', foreground: h(c.string) },
      { token: 'string.escape', foreground: h(c.tool) },
      { token: 'regexp', foreground: h(c.regexp) },
      { token: 'number', foreground: h(c.number) },
      { token: 'constant', foreground: h(c.number) },
      { token: 'type', foreground: h(c.tool) },
      { token: 'type.identifier', foreground: h(c.tool) },
      { token: 'identifier', foreground: h(c.fg) },
      { token: 'delimiter', foreground: h(c.text2) },
      { token: 'operator', foreground: h(c.tool) },
      { token: 'tag', foreground: h(c.err) },
      { token: 'metatag', foreground: h(c.err) },
      { token: 'attribute.name', foreground: h(c.warn) },
      { token: 'attribute.value', foreground: h(c.string) },
      { token: 'variable', foreground: h(c.fg) },
      { token: 'variable.predefined', foreground: h(c.info) },
      { token: 'predefined', foreground: h(c.info) },
      { token: 'annotation', foreground: h(c.warn) },
      { token: 'invalid', foreground: h(c.err) },
      { token: 'emphasis', fontStyle: 'italic' },
      { token: 'strong', fontStyle: 'bold' },
      { token: 'markup.heading', foreground: h(c.info), fontStyle: 'bold' },
    ],
    colors: {
      'editor.background': c.bg,
      'editor.foreground': c.fg,
      'editorLineNumber.foreground': c.faint,
      'editorLineNumber.activeForeground': c.text2,
      'editor.lineHighlightBackground': c.line,
      'editor.lineHighlightBorder': TRANSPARENT,
      'editor.selectionBackground': `${c.selection}66`,
      'editor.inactiveSelectionBackground': `${c.selection}33`,
      'editor.selectionHighlightBackground': `${c.selection}26`,
      'editor.wordHighlightBackground': `${c.info}1f`,
      'editor.findMatchBackground': `${c.warn}55`,
      'editor.findMatchHighlightBackground': `${c.warn}26`,
      'editorCursor.foreground': c.info,
      'editorWhitespace.foreground': c.whitespace,
      'editorIndentGuide.background1': c.guide,
      'editorIndentGuide.activeBackground1': c.borderStrong,
      'editorBracketMatch.background': `${c.info}22`,
      'editorBracketMatch.border': `${c.info}66`,
      'editorGutter.background': c.bg,
      'editorWidget.background': c.surface2,
      'editorWidget.border': c.border,
      'editorHoverWidget.background': c.surface2,
      'editorHoverWidget.border': c.border,
      'editorSuggestWidget.background': c.surface2,
      'editorSuggestWidget.border': c.border,
      'editorSuggestWidget.selectedBackground': c.hover,
      'input.background': c.surface1,
      'input.border': c.border,
      'focusBorder': c.ring,
      'dropdown.background': c.surface2,
      'list.hoverBackground': c.hover,
      'list.activeSelectionBackground': c.surface3,
      'list.focusBackground': c.surface3,
      'minimap.background': c.bg,
      'minimapSlider.background': `${c.scrollbar}66`,
      'scrollbar.shadow': TRANSPARENT,
      'scrollbarSlider.background': `${c.scrollbar}aa`,
      'scrollbarSlider.hoverBackground': `${c.scrollbarHover}cc`,
      'scrollbarSlider.activeBackground': c.scrollbarHover,
      'editorOverviewRuler.border': TRANSPARENT,
      'editorError.foreground': c.err,
      'editorWarning.foreground': c.warn,
      'editorInfo.foreground': c.info,
    },
  };
}

const themeName = (mode: Theme) => `mw-${mode}`;
const defineAppTheme = (mode: Theme) => monaco.editor.defineTheme(themeName(mode), themeData(mode));
defineAppTheme(getTheme());
// Registered at load, before any editor subscribes: the theme exists by the time they re-render.
const unsubscribe = subscribeTheme((mode) => { defineAppTheme(mode); monaco.editor.setTheme(themeName(mode)); });
if (import.meta.hot) import.meta.hot.dispose(unsubscribe);

/** The `theme` prop of every <Editor>. */
export const useMonacoTheme = () => themeName(useTheme());

export { monaco };
