// The heavy half of the editor (lazy-loaded): one Monaco editor instance, one text model per open
// file tab. Models live in a module-level registry so they survive the editor being hidden or
// remounted; they are disposed when their tab closes. Images open in a viewer instead (ImageView).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import Editor from '@monaco-editor/react';
import { toast } from 'sonner';
import { Code2, ExternalLink, Eye, FileWarning, FolderOpen, Loader2, RotateCw, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ZoomableImage } from '@/features/files/ZoomableImage';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { isMarkdownFile } from '@/lib/md-preview.js';
import { MarkdownPreview } from './MarkdownPreview';
import { cn } from '@/lib/utils';
import { FILE_MANAGER, basename } from '@/lib/format';
import { getApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { FileEncoding } from '@/store/api';
import { monaco, useMonacoTheme } from './monaco-setup';
import { LANGUAGE_LABEL, languageFor } from './languages';
import { matches, useWithShortcut } from '@/features/shortcuts/keymap';

type TextEntry = {
  kind: 'text'; path: string; uri: string; model: monaco.editor.ITextModel; saved: number; dirty: boolean;
  mtime?: number; size: number; encoding: FileEncoding; applying: boolean; sub: monaco.IDisposable;
};
type ImageEntry = { kind: 'image'; path: string; size: number; mtime: number; mime: string; url: string };
type OtherEntry = { kind: 'binary' | 'tooLarge'; path: string; size: number } | { kind: 'error'; path: string; message: string };
type Entry = TextEntry | ImageEntry | OtherEntry;

/** Shown as a picture, not as text (SVG stays text: it is code people edit). */
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i;

// ------------------------------------------------------------------ model registry
const entries = new Map<string, Entry>();
const loading = new Map<string, Promise<void>>();
let version = 0;
const listeners = new Set<() => void>();
const bump = () => { version++; for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const useRegistry = () => useSyncExternalStore(subscribe, () => version);

let currentEditor: monaco.editor.IStandaloneCodeEditor | null = null;

// ------------------------------------------------------------------ Markdown: code or preview
type MdMode = 'code' | 'preview';
const MD_MODE_KEY = 'mw.editor.mdMode';
// The last choice holds for every .md; a link to a line shows that file as code without changing it.
let mdMode: MdMode = (() => { try { return localStorage.getItem(MD_MODE_KEY) === 'preview' ? 'preview' : 'code'; } catch { return 'code'; } })();
const forcedCode = new Set<string>();
const modeOf = (path: string): MdMode => (forcedCode.has(path) ? 'code' : mdMode);

function setMdMode(path: string, mode: MdMode) {
  forcedCode.delete(path);
  mdMode = mode;
  try { localStorage.setItem(MD_MODE_KEY, mode); } catch { /* private mode */ }
  bump();
}

const isWin = /windows/i.test(navigator.userAgent);
const norm = (p: string) => (isWin ? p.replace(/\//g, '\\').toLowerCase() : p);
const isAbsolute = (p: string) => /^([a-zA-Z]:[\\/]|[\\/])/.test(p);
const stillOpen = (path: string) => getApp().tabs.includes(path);

function setEntryDirty(e: TextEntry, dirty: boolean) {
  if (e.dirty === dirty) return;
  e.dirty = dirty;
  A.setDirty(e.path, dirty);
  bump();
}

function disposeEntry(path: string) {
  const e = entries.get(path);
  if (!e) return;
  entries.delete(path);
  forcedCode.delete(path);
  if (e.kind === 'text') { e.sub.dispose(); e.model.dispose(); }
  if (e.kind === 'image') URL.revokeObjectURL(e.url);
}

async function loadText(path: string): Promise<Entry> {
  const file = await window.api.readFile(path);
  if (file.binary) return { kind: 'binary', path, size: file.size };
  if (file.tooLarge || file.content == null) return { kind: 'tooLarge', path, size: file.size };
  const uri = monaco.Uri.file(path);
  monaco.editor.getModel(uri)?.dispose(); // stale model from a previous tab of the same file
  const model = monaco.editor.createModel(file.content, languageFor(path), uri);
  const e: TextEntry = { kind: 'text', path, uri: uri.toString(), model, saved: model.getAlternativeVersionId(), dirty: false, mtime: file.mtime, size: file.size, encoding: file.encoding || 'utf8', applying: false, sub: null as any };
  e.sub = model.onDidChangeContent(() => { if (!e.applying) setEntryDirty(e, model.getAlternativeVersionId() !== e.saved); });
  return e;
}

async function loadImage(path: string): Promise<Entry> {
  const img = await window.api.readImage(path);
  if (!img.data) return { kind: 'tooLarge', path, size: img.size };
  const url = URL.createObjectURL(new Blob([img.data as BlobPart], { type: img.mime }));
  return { kind: 'image', path, size: img.size, mtime: img.mtime, mime: img.mime, url };
}

async function load(path: string) {
  if (entries.has(path)) return;
  if (loading.has(path)) return loading.get(path);
  const p = (async () => {
    let entry: Entry;
    try {
      entry = IMAGE_FILE.test(path) ? await loadImage(path) : await loadText(path);
    } catch (err: any) {
      entry = { kind: 'error', path, message: err?.message || String(err) };
    }
    loading.delete(path);
    if (!stillOpen(path)) {
      if (entry.kind === 'text') { entry.sub.dispose(); entry.model.dispose(); }
      if (entry.kind === 'image') URL.revokeObjectURL(entry.url);
      return;
    }
    entries.set(path, entry);
    bump();
  })();
  loading.set(path, p);
  return p;
}

/** Replace the model text with what is on disk, keeping undo history and the view position. */
function applyDisk(e: TextEntry, content: string, file: { mtime?: number; size: number; encoding?: FileEncoding }) {
  e.mtime = file.mtime;
  e.size = file.size;
  e.encoding = file.encoding || 'utf8';
  if (e.model.getValue() !== content) {
    const shown = currentEditor && currentEditor.getModel() === e.model ? currentEditor : null;
    const view = shown ? shown.saveViewState() : null;
    e.applying = true;
    try {
      e.model.pushStackElement();
      e.model.pushEditOperations([], [{ range: e.model.getFullModelRange(), text: content }], () => null);
      e.model.pushStackElement();
    } finally { e.applying = false; }
    if (shown && view) shown.restoreViewState(view);
  }
  e.saved = e.model.getAlternativeVersionId();
  setEntryDirty(e, false);
  bump();
}

async function reloadFromDisk(path: string, opts: { quiet?: boolean } = {}) {
  const e = entries.get(path);
  if (!e) return;
  if (e.kind !== 'text') { disposeEntry(path); bump(); await load(path); return; }
  try {
    const file = await window.api.readFile(path);
    if (file.content == null) { disposeEntry(path); bump(); await load(path); return; }
    if (entries.get(path) !== e) return;
    applyDisk(e, file.content, file);
    if (!opts.quiet) toast.success(`Recarregado: ${basename(path)}`);
  } catch (err: any) {
    if (!opts.quiet) toast.error(`Não foi possível recarregar: ${err.message}`);
  }
}

const saving = new Map<string, Promise<boolean>>();

/** One save per file at a time: asked again meanwhile (Ctrl+S twice), it then saves what was typed since. */
async function save(path: string) {
  const running = saving.get(path);
  if (running) {
    const e = entries.get(path);
    if (!(await running) || !e || entries.get(path) !== e || e.kind !== 'text' || !e.dirty) return;
    return save(path);
  }
  const task = saveNow(path).finally(() => saving.delete(path));
  saving.set(path, task);
  await task;
}

async function saveNow(path: string): Promise<boolean> {
  const e = entries.get(path);
  if (!e || e.kind !== 'text') return false;
  let { mtime, encoding } = e;
  try {
    let value: string;
    let ver: number;
    let r: Awaited<ReturnType<typeof window.api.writeFile>>;
    for (;;) {
      value = e.model.getValue();
      ver = e.model.getAlternativeVersionId();
      r = await window.api.writeFile(path, value, { encoding, mtime });
      if (r.conflict) {
        if (!(await A.confirm('Sobrescrever o arquivo?', `${basename(path)} mudou no disco depois que você o abriu (um agente ou outro programa gravou nele). Salvar agora substitui essas mudanças pelo texto do editor.\n\nPara ficar com a versão do disco, cancele e use "Recarregar do disco".`, 'Sobrescrever'))) return false;
        mtime = undefined;
      } else if (r.unencodable) {
        if (!(await A.confirm('Converter para UTF-8?', `${basename(path)} está em Windows-1252, que não tem o caractere "${r.unencodable}". Para salvar com ele, o arquivo inteiro passa para UTF-8.`, 'Converter e salvar', false))) return false;
        encoding = 'utf8';
      } else break;
      if (entries.get(path) !== e) return false; // closed while the question was open
    }
    e.saved = ver;
    e.mtime = r.mtime;
    e.size = r.size ?? e.size;
    e.encoding = encoding;
    setEntryDirty(e, e.model.getAlternativeVersionId() !== e.saved);
    bump();
    toast.success(`Salvo: ${basename(path)}`);
    return true;
  } catch (err: any) {
    toast.error(`Não foi possível salvar ${basename(path)}: ${err.message}`);
    return false;
  }
}

// The agent changed files (or the window regained focus): reload open files without unsaved
// edits. Paths named by the tool are reloaded; the others are reloaded when their mtime changed
// (covers shell commands and relative paths in patches).
let lastExternalAt = 0;
let checking = false;
async function checkExternal(named: string[]) {
  if (checking) return;
  checking = true;
  try {
    const wanted = new Set(named.map((p) => norm(isAbsolute(p) ? p : `${A.currentFolder() || ''}${isWin ? '\\' : '/'}${p}`)));
    for (const e of [...entries.values()]) {
      if (e.kind === 'image') {
        try {
          const st = await window.api.stat(e.path);
          if (st.mtime !== e.mtime || st.size !== e.size) await reloadFromDisk(e.path, { quiet: true });
        } catch { /* deleted: keep showing it */ }
        continue;
      }
      if (e.kind !== 'text' || e.dirty) continue;
      if (wanted.has(norm(e.path))) { await reloadFromDisk(e.path, { quiet: true }); continue; }
      try {
        const st = await window.api.stat(e.path);
        if (st.mtime !== e.mtime || st.size !== e.size) await reloadFromDisk(e.path, { quiet: true });
      } catch { /* deleted or unreadable: keep the buffer */ }
    }
  } finally { checking = false; }
}

const unsubscribeApp = useApp.subscribe((st, prev) => {
  if (st.tabs !== prev.tabs) {
    // after React has switched the editor to another model
    setTimeout(() => { const open = new Set(getApp().tabs); for (const p of [...entries.keys()]) if (!open.has(p)) disposeEntry(p); bump(); }, 0);
  }
  if (st.externalChanges !== prev.externalChanges) {
    const fresh = st.externalChanges.filter((c) => c.at > lastExternalAt);
    if (fresh.length) lastExternalAt = Math.max(...fresh.map((c) => c.at));
    if (entries.size) checkExternal(fresh.map((c) => c.path));
  }
});
const onWindowFocus = () => { if (entries.size) checkExternal([]); };
window.addEventListener('focus', onWindowFocus);
if (import.meta.hot) {
  import.meta.hot.dispose(() => { unsubscribeApp(); window.removeEventListener('focus', onWindowFocus); });
}

// ------------------------------------------------------------------ component
const fmtSize = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e4 ? `${Math.round(n / 1e3)} KB` : `${n.toLocaleString('pt-BR')} bytes`);

const CHECKER: React.CSSProperties = { background: 'repeating-conic-gradient(var(--surface-2) 0 25%, var(--surface-1) 0 50%) 50% / 16px 16px' };

function ImageView({ entry }: { entry: ImageEntry }) {
  return (
    <ZoomableImage
      src={entry.url}
      alt={basename(entry.path)}
      viewportStyle={CHECKER}
      editable
      details={<><span>{fmtSize(entry.size)}</span><span className="text-faint">{entry.mime}</span></>}
    />
  );
}

export default function MonacoPane({ path }: { path: string }) {
  const theme = useMonacoTheme();
  const saveTitle = useWithShortcut('Salvar', 'editor.save');
  const codeTitle = useWithShortcut('Editar o texto', 'editor.preview');
  const previewTitle = useWithShortcut('Visualizar formatado', 'editor.preview');
  useRegistry();
  const tabs = useApp((s) => s.tabs);
  const entry = entries.get(path);
  const lastUri = useRef<string | null>(null);
  // Model shown by the (single) editor. While a binary / loading tab is in front, the editor stays
  // mounted (hidden) on the last text model that is still open, so view states survive.
  let shownUri: string | null = null;
  if (entry?.kind === 'text') shownUri = lastUri.current = entry.uri;
  else {
    const open = [...entries.values()].filter((e): e is TextEntry => e.kind === 'text' && tabs.includes(e.path));
    shownUri = (open.find((e) => e.uri === lastUri.current) || open[0])?.uri ?? null;
  }
  const [cursor, setCursor] = useState<{ line: number; col: number; sel: number } | null>(null);
  const saveRef = useRef(() => {});
  saveRef.current = () => { save(path); };
  const markdown = entry?.kind === 'text' && isMarkdownFile(path);
  const preview = markdown && modeOf(path) === 'preview';
  const previewScroll = useRef<HTMLDivElement>(null);
  /** False (the key goes on to its default) when the file has no preview. */
  const toggleRef = useRef<() => boolean>(() => false);
  toggleRef.current = () => {
    if (!markdown) return false;
    setMdMode(path, preview ? 'code' : 'preview');
    return true;
  };
  // Coming back to the code: the editor was hidden, so it takes the focus again.
  const wasPreview = useRef(preview);
  useEffect(() => {
    if (wasPreview.current && !preview) currentEditor?.focus();
    wasPreview.current = preview;
  }, [preview]);

  useEffect(() => { if (!entries.has(path)) load(path); }, [path]);
  // A link to "file:line" (chat): the line comes into view with the cursor on it.
  const editorLine = useApp((s) => s.editorLine);
  useEffect(() => {
    if (!editorLine || editorLine.path !== path || entry?.kind !== 'text') return;
    if (isMarkdownFile(path) && modeOf(path) === 'preview') { forcedCode.add(path); bump(); }
    let tries = 0;
    let raf = 0;
    const go = () => {
      const ed = currentEditor;
      if (ed && ed.getModel() === entry.model) {
        const line = Math.min(editorLine.line, entry.model.getLineCount());
        ed.setPosition({ lineNumber: line, column: 1 });
        ed.revealLineInCenter(line);
        ed.focus();
        useApp.setState({ editorLine: null });
      } else if (tries++ < 30) raf = requestAnimationFrame(go);
    };
    go();
    return () => cancelAnimationFrame(raf);
  }, [editorLine?.nonce, path, entry?.kind]);
  useEffect(() => { if (entry?.kind === 'text') currentEditor?.focus(); }, [path, entry?.kind]);
  useEffect(() => () => { currentEditor = null; }, []);

  const onMount = useCallback((ed: monaco.editor.IStandaloneCodeEditor) => {
    currentEditor = ed;
    // editor.save (Ctrl+S by default) runs before Monaco's own keybindings, so the user's chord wins.
    ed.onKeyDown((ev) => {
      if (matches('editor.save', ev.browserEvent)) { ev.preventDefault(); ev.stopPropagation(); saveRef.current(); }
      else if (matches('editor.preview', ev.browserEvent) && toggleRef.current()) { ev.preventDefault(); ev.stopPropagation(); }
    });
    const upd = () => {
      const pos = ed.getPosition();
      const sel = ed.getSelection();
      const m = ed.getModel();
      setCursor(pos ? { line: pos.lineNumber, col: pos.column, sel: sel && m ? m.getValueInRange(sel).length : 0 } : null);
    };
    ed.onDidChangeCursorSelection(upd);
    ed.onDidChangeModel(upd);
    upd();
    ed.focus();
  }, []);

  const reload = async () => {
    if (entry?.kind === 'text' && entry.dirty && !(await A.confirm('Descartar alterações?', `${basename(path)} tem alterações não salvas. Recarregar do disco descarta essas alterações.`, 'Recarregar'))) return;
    reloadFromDisk(path);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (matches('editor.save', e)) { e.preventDefault(); saveRef.current(); }
    else if (matches('editor.preview', e) && toggleRef.current()) e.preventDefault();
  };

  const lang = entry?.kind === 'text' ? entry.model.getLanguageId() : null;
  const dirty = entry?.kind === 'text' && entry.dirty;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" onKeyDown={onKeyDown}>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-surface-1 px-3 text-xs text-muted-foreground">
        <span className="flex min-w-0 font-mono" title={path}>
          <span className="truncate text-faint">{path.slice(0, path.length - basename(path).length)}</span>
          <span className="shrink-0 text-text-2">{basename(path)}</span>
        </span>
        {dirty && <span className="shrink-0 text-warn" title="Alterações não salvas">● não salvo</span>}
        <span className="flex-1" />
        {entry?.kind === 'text' && cursor && !preview && (
          <span className="shrink-0 tabular-nums text-faint">Ln {cursor.line}, Col {cursor.col}{cursor.sel ? ` (${cursor.sel} selecionados)` : ''}</span>
        )}
        {lang && <span className="shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-text-2" title={`Linguagem: ${lang}`}>{LANGUAGE_LABEL[lang] || lang}</span>}
        {entry?.kind === 'text' && entry.encoding !== 'utf8' && (
          <span className="shrink-0 rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-text-2" title="Codificação do arquivo, mantida ao salvar">{entry.encoding === 'utf8bom' ? 'UTF-8 com BOM' : 'Windows-1252'}</span>
        )}
        {markdown && (
          <ToggleGroup type="single" variant="outline" value={preview ? 'preview' : 'code'} aria-label="Modo do arquivo" className="shrink-0"
            onValueChange={(v) => { if (v) setMdMode(path, v as MdMode); }}>
            <ToggleGroupItem value="code" title={codeTitle} className="h-6 gap-1 px-2 text-xs"><Code2 className="size-3.5" /> Código</ToggleGroupItem>
            <ToggleGroupItem value="preview" title={previewTitle} className="h-6 gap-1 px-2 text-xs"><Eye className="size-3.5" /> Visualizar</ToggleGroupItem>
          </ToggleGroup>
        )}
        {entry?.kind === 'text' && (
          <Button variant="ghost" size="xs" onClick={reload} title="Descarta o buffer e lê o arquivo de novo">
            <RotateCw /> Recarregar do disco
          </Button>
        )}
        <Button variant="ghost" size="xs" onClick={() => window.api.reveal(path).catch((e) => toast.error(e.message))} title={`Mostrar no ${FILE_MANAGER}`}>
          <FolderOpen /> Mostrar na pasta
        </Button>
        <Button variant="ghost" size="xs" onClick={() => window.api.openPath(path).then((err) => { if (err) toast.error(err); }).catch((e) => toast.error(e.message))} title="Abrir com o programa padrão do sistema">
          <ExternalLink /> Abrir fora
        </Button>
        {entry?.kind === 'text' && (
          <Button size="xs" className={cn(!dirty && 'opacity-80')} onClick={() => saveRef.current()} title={saveTitle}>
            <Save /> Salvar
          </Button>
        )}
      </div>
      <div className="relative min-h-0 flex-1">
        {!entry && (
          <div className="flex h-full items-center justify-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Abrindo {basename(path)}…</div>
        )}
        {entry?.kind === 'image' && <ImageView key={entry.url} entry={entry} />}
        {entry && entry.kind !== 'text' && entry.kind !== 'image' && (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-10 text-center text-muted-foreground">
            <FileWarning className="size-8 text-faint" />
            <div className="max-w-xl text-sm">
              {entry.kind === 'binary' && <>{basename(path)} é um arquivo binário ({fmtSize(entry.size)}).</>}
              {entry.kind === 'tooLarge' && <>{basename(path)} é grande demais para o editor ({fmtSize(entry.size)}).</>}
              {entry.kind === 'error' && <>Não foi possível abrir {basename(path)}: {entry.message}</>}
            </div>
            <div className="flex gap-2">
              {entry.kind !== 'error' && (
                <Button variant="secondary" size="sm" onClick={() => window.api.openPath(path).then((err) => { if (err) toast.error(err); }).catch((e) => toast.error(e.message))}>
                  <ExternalLink /> Abrir com app padrão
                </Button>
              )}
              {entry.kind === 'error' && (
                <Button variant="secondary" size="sm" onClick={() => { entries.delete(path); bump(); load(path); }}><RotateCw /> Tentar de novo</Button>
              )}
            </div>
          </div>
        )}
        {preview && entry?.kind === 'text' && (
          <div className="absolute inset-0 z-10">
            <MarkdownPreview key={path} path={path} model={entry.model} scrollRef={previewScroll} />
          </div>
        )}
        {/* The editor stays mounted while a binary/too-large tab is shown, so models keep their view state. */}
        <div className={cn('absolute inset-0', (entry?.kind !== 'text' || preview) && 'invisible')}>
          {shownUri && (
            <Editor
              path={shownUri}
              theme={theme}
              keepCurrentModel
              saveViewState
              loading={<div className="flex h-full items-center justify-center text-muted-foreground"><Loader2 className="size-4 animate-spin" /></div>}
              onMount={onMount}
              options={{
                fontSize: 13,
                fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, 'SF Mono', Menlo, 'DejaVu Sans Mono', 'Liberation Mono', 'Ubuntu Mono', 'Courier New', monospace",
                fontLigatures: false,
                minimap: { enabled: true, renderCharacters: false },
                scrollBeyondLastLine: false,
                renderWhitespace: 'selection',
                smoothScrolling: true,
                bracketPairColorization: { enabled: true },
                guides: { bracketPairs: 'active', indentation: true },
                fixedOverflowWidgets: true,
                padding: { top: 6 },
                stickyScroll: { enabled: true },
                tabSize: 2,
                detectIndentation: true,
                automaticLayout: true,
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
