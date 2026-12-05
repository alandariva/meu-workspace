// Monaco's diff editor, read only (lazy-loaded with the rest of Monaco).
import { useEffect, useRef } from 'react';
import { monaco, useMonacoTheme } from '@/features/editor/monaco-setup';
import { languageFor } from '@/features/editor/languages';

export default function DiffEditor({ path, original, modified, sideBySide }: { path: string; original: string; modified: string; sideBySide: boolean }) {
  const theme = useMonacoTheme();
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const shownPath = useRef<string | null>(null);

  useEffect(() => {
    const ed = monaco.editor.createDiffEditor(host.current!, {
      theme,
      readOnly: true,
      originalEditable: false,
      automaticLayout: true,
      renderSideBySide: sideBySide,
      useInlineViewWhenSpaceIsLimited: false,
      ignoreTrimWhitespace: false,
      hideUnchangedRegions: { enabled: true },
      scrollBeyondLastLine: false,
      minimap: { enabled: false },
      fontSize: 13,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, 'SF Mono', Menlo, 'DejaVu Sans Mono', 'Liberation Mono', 'Ubuntu Mono', 'Courier New', monospace",
      fontLigatures: false,
      fixedOverflowWidgets: true,
    });
    editor.current = ed;
    return () => {
      const models = ed.getModel();
      ed.dispose(); // before its models: Monaco refuses the other order
      models?.original.dispose();
      models?.modified.dispose();
      editor.current = null;
      shownPath.current = null;
    };
  }, []);

  useEffect(() => { editor.current?.updateOptions({ renderSideBySide: sideBySide }); }, [sideBySide]);

  useEffect(() => {
    const ed = editor.current;
    if (!ed) return;
    const old = ed.getModel();
    const samePath = shownPath.current === path;
    if (samePath && old && old.original.getValue() === original && old.modified.getValue() === modified) return;
    const view = samePath ? ed.saveViewState() : null;
    const language = languageFor(path);
    const next = { original: monaco.editor.createModel(original, language), modified: monaco.editor.createModel(modified, language) };
    ed.setModel(next);
    old?.original.dispose();
    old?.modified.dispose();
    shownPath.current = path;
    if (view) { ed.restoreViewState(view); return; }
    // A newly shown file starts at its first change.
    const once = ed.onDidUpdateDiff(() => {
      once.dispose();
      const first = ed.getLineChanges()?.[0];
      if (first) ed.getModifiedEditor().revealLineInCenter(Math.max(1, first.modifiedStartLineNumber));
    });
    return () => once.dispose();
  }, [path, original, modified]);

  return <div ref={host} className="h-full w-full" />;
}
