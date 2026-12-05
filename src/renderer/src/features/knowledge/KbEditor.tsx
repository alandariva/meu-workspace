// Markdown editor for one note (Monaco, loaded lazily like the file editor). Edits the whole
// file, frontmatter included; Ctrl+S saves.
import { useEffect, useRef } from 'react';
import Editor from '@monaco-editor/react';
import { useMonacoTheme } from '@/features/editor/monaco-setup';

export default function KbEditor({ path, value, onChange, onSave }: { path: string; value: string; onChange: (v: string) => void; onSave: () => void }) {
  const theme = useMonacoTheme();
  const saveRef = useRef(onSave);
  useEffect(() => { saveRef.current = onSave; }, [onSave]);
  return (
    <Editor
      path={`kb:///${path}`}
      value={value}
      language="markdown"
      theme={theme}
      onChange={(v) => onChange(v ?? '')}
      onMount={(ed, m) => {
        ed.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => saveRef.current());
        ed.focus();
      }}
      options={{
        wordWrap: 'on', minimap: { enabled: false }, fontSize: 13.5, lineNumbers: 'off', folding: false,
        renderLineHighlight: 'none', scrollBeyondLastLine: false, padding: { top: 14, bottom: 14 },
        quickSuggestions: false, unicodeHighlight: { ambiguousCharacters: false }, automaticLayout: true,
      }}
    />
  );
}
