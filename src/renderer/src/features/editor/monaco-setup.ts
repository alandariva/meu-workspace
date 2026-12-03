// Monaco, bundled locally (no CDN): @monaco-editor/react is pointed at the `monaco-editor` package
// and the language workers are Vite `?worker` chunks (same origin, allowed by worker-src 'self').
// This module is heavy (the whole editor + every language); it is only imported lazily by
// EditorView when the first file is opened.
import * as monaco from 'monaco-editor';
import { loader } from '@monaco-editor/react';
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

// App palette (globals.css) — Monaco needs literal colors, not CSS variables.
const C = {
  bg: '#0f1115', surface1: '#14171d', surface2: '#1a1e26', surface3: '#222733', hover: '#262c39',
  border: '#2a303c', borderStrong: '#394152', fg: '#e6e8ee', text2: '#b4bac6', muted: '#7d8595', faint: '#596070',
  info: '#7aa2ff', ok: '#4cc38a', warn: '#f0b429', err: '#f0616d', think: '#b48cff', tool: '#5ec4d6', primary: '#3557c9',
};
const h = (c: string) => c.slice(1);

export const THEME = 'mw-dark';
monaco.editor.defineTheme(THEME, {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: '', foreground: h(C.fg) },
    { token: 'comment', foreground: '6b7385', fontStyle: 'italic' },
    { token: 'keyword', foreground: h(C.think) },
    { token: 'keyword.json', foreground: h(C.info) },
    { token: 'storage', foreground: h(C.think) },
    { token: 'string', foreground: '9ece6a' },
    { token: 'string.key.json', foreground: h(C.info) },
    { token: 'string.value.json', foreground: '9ece6a' },
    { token: 'string.escape', foreground: h(C.tool) },
    { token: 'regexp', foreground: 'e5c07b' },
    { token: 'number', foreground: 'ff9e64' },
    { token: 'constant', foreground: 'ff9e64' },
    { token: 'type', foreground: h(C.tool) },
    { token: 'type.identifier', foreground: h(C.tool) },
    { token: 'identifier', foreground: h(C.fg) },
    { token: 'delimiter', foreground: h(C.text2) },
    { token: 'operator', foreground: h(C.tool) },
    { token: 'tag', foreground: h(C.err) },
    { token: 'metatag', foreground: h(C.err) },
    { token: 'attribute.name', foreground: h(C.warn) },
    { token: 'attribute.value', foreground: '9ece6a' },
    { token: 'variable', foreground: h(C.fg) },
    { token: 'variable.predefined', foreground: h(C.info) },
    { token: 'predefined', foreground: h(C.info) },
    { token: 'annotation', foreground: h(C.warn) },
    { token: 'invalid', foreground: h(C.err) },
    { token: 'emphasis', fontStyle: 'italic' },
    { token: 'strong', fontStyle: 'bold' },
    { token: 'markup.heading', foreground: h(C.info), fontStyle: 'bold' },
  ],
  colors: {
    'editor.background': C.bg,
    'editor.foreground': C.fg,
    'editorLineNumber.foreground': C.faint,
    'editorLineNumber.activeForeground': C.text2,
    'editor.lineHighlightBackground': '#161a21',
    'editor.lineHighlightBorder': '#00000000',
    'editor.selectionBackground': '#3b5bdb66',
    'editor.inactiveSelectionBackground': '#3b5bdb33',
    'editor.selectionHighlightBackground': '#3b5bdb26',
    'editor.wordHighlightBackground': '#7aa2ff1f',
    'editor.findMatchBackground': '#f0b42955',
    'editor.findMatchHighlightBackground': '#f0b42926',
    'editorCursor.foreground': C.info,
    'editorWhitespace.foreground': '#2c3240',
    'editorIndentGuide.background1': '#1f242e',
    'editorIndentGuide.activeBackground1': C.borderStrong,
    'editorBracketMatch.background': '#7aa2ff22',
    'editorBracketMatch.border': '#7aa2ff66',
    'editorGutter.background': C.bg,
    'editorWidget.background': C.surface2,
    'editorWidget.border': C.border,
    'editorHoverWidget.background': C.surface2,
    'editorHoverWidget.border': C.border,
    'editorSuggestWidget.background': C.surface2,
    'editorSuggestWidget.border': C.border,
    'editorSuggestWidget.selectedBackground': C.hover,
    'input.background': C.surface1,
    'input.border': C.border,
    'focusBorder': '#4669dd',
    'dropdown.background': C.surface2,
    'list.hoverBackground': C.hover,
    'list.activeSelectionBackground': C.surface3,
    'list.focusBackground': C.surface3,
    'minimap.background': C.bg,
    'minimapSlider.background': '#2c324066',
    'scrollbar.shadow': '#00000000',
    'scrollbarSlider.background': '#2c3240aa',
    'scrollbarSlider.hoverBackground': '#3a4254cc',
    'scrollbarSlider.activeBackground': '#3a4254',
    'editorOverviewRuler.border': '#00000000',
    'editorError.foreground': C.err,
    'editorWarning.foreground': C.warn,
    'editorInfo.foreground': C.info,
  },
});

export { monaco };
