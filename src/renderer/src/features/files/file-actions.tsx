// What can be done with a file or folder shown in the app (the "Arquivos" tree, paths in the chat,
// tool cards): the shared context menu, and FileRef, a path written in the chat that becomes a
// link once the disk confirms it exists.
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Copy, ExternalLink, FileCode2, FileImage, FilePlus2, FolderOpen, FolderTree, LocateFixed, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { FILE_MANAGER, basename } from '@/lib/format';
import { splitLocation } from '@/lib/file-refs.js';
import { isRemotePath } from '@/lib/md-preview.js';
import { folderKey, inFolder } from '@/lib/projects.js';
import { api } from '@/store/api';
import { sessions, useApp, type AppState } from '@/store/app-store';
import * as A from '@/store/actions';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuLabel, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';

/** Same rule as actions.currentFolder(), as a selector so views follow the selection. */
export const selectCurrentFolder = (st: AppState): string | null => {
  const s = st.activeId ? sessions.get(st.activeId) : null;
  if (s) return s.meta.cwd;
  return st.projects.find((p) => p.id === st.activeProjectId)?.path || null;
};

export function copyText(text: string, what = 'Caminho') {
  navigator.clipboard.writeText(text).then(() => toast.success(`${what} copiado.`), (e) => toast.error(`Não foi possível copiar: ${e?.message || e}`));
}

/** Path from the folder being shown (forward slashes); the absolute path when it is outside. */
export function relativePath(abs: string, root: string | null): string {
  if (!root || !inFolder(root, abs)) return abs;
  const rest = abs.slice(root.replace(/[\\/]+$/, '').length).replace(/^[\\/]+/, '').replace(/\\/g, '/');
  return rest || '.';
}

export function openWithDefaultApp(p: string) {
  api.openPath(p).then((err) => { if (err) toast.error(err); }, (e) => toast.error(e.message));
}

/** The file manager on the folder: a file's folder opens with the file selected. */
export function showInFileManager(p: string, dir: boolean) {
  (dir ? api.openPath(p).then((err) => { if (err) toast.error(err); }) : api.reveal(p)).catch((e: any) => toast.error(e.message));
}

const itemCls = 'text-[12.5px] py-1';
const parentDir = (p: string) => p.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '') || p;
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i;

/** Menu entries for one file or folder (inTree: already in the "Arquivos" tree). */
export function FileMenuItems({ path, dir, line, inTree }: { path: string; dir: boolean; line?: number | null; inTree?: boolean }) {
  const root = useApp(selectCurrentFolder);
  const isRoot = !!root && folderKey(root) === folderKey(path); // the folder shown in "Arquivos" itself
  return (
    <>
      <ContextMenuLabel className="truncate text-xs text-muted-foreground" title={path}>{basename(path)}</ContextMenuLabel>
      {!dir && (
        <ContextMenuItem className={itemCls} onSelect={() => A.openFile(path, line)}>
          {IMAGE.test(path) ? <><FileImage />Visualizar imagem</> : <><FileCode2 />Abrir no editor</>}
        </ContextMenuItem>
      )}
      {!inTree && <ContextMenuItem className={itemCls} onSelect={() => A.revealInFiles(path)}><LocateFixed />Mostrar em Arquivos</ContextMenuItem>}
      {inTree && <ContextMenuItem className={itemCls} onSelect={() => A.newFile(dir ? path : parentDir(path))}><FilePlus2 />Novo arquivo…</ContextMenuItem>}
      <ContextMenuSeparator />
      <ContextMenuItem className={itemCls} onSelect={() => copyText(relativePath(path, root), 'Caminho relativo')}><Copy />Copiar caminho relativo</ContextMenuItem>
      <ContextMenuItem className={itemCls} onSelect={() => copyText(path, 'Caminho absoluto')}><Copy />Copiar caminho absoluto</ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem className={itemCls} onSelect={() => showInFileManager(path, dir)}>
        {dir ? <><FolderOpen />Abrir pasta no {FILE_MANAGER}</> : <><FolderTree />Mostrar na pasta ({FILE_MANAGER})</>}
      </ContextMenuItem>
      {!dir && <ContextMenuItem className={itemCls} onSelect={() => openWithDefaultApp(path)}><ExternalLink />Abrir com o programa padrão</ContextMenuItem>}
      {inTree && !isRoot && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem className={itemCls} variant="destructive" onSelect={() => { void A.deleteEntry(path, dir); }}>
            <Trash2 />{dir ? 'Excluir pasta…' : 'Excluir arquivo…'}
          </ContextMenuItem>
        </>
      )}
    </>
  );
}

export function FileContextMenu({ path, dir, line, children }: { path: string; dir: boolean; line?: number | null; children: ReactNode }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-64 text-[12.5px]">
        <FileMenuItems path={path} dir={dir} line={line} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ------------------------------------------------------------------ paths written in the chat
type Located = { path: string; dir: boolean } | null;
const located = new Map<string, { value: Located; at: number }>();
const pending = new Map<string, Promise<Located>>();
const MISSING_TTL = 5000; // a file the agent is about to create may show up a moment later

function locate(base: string | null, p: string): Promise<Located> {
  const key = `${base || ''}\n${p}`;
  const hit = located.get(key);
  if (hit && (hit.value || Date.now() - hit.at < MISSING_TTL)) return Promise.resolve(hit.value);
  let pr = pending.get(key);
  if (!pr) {
    pr = api.locate(base, p).catch(() => null).then((value) => {
      pending.delete(key);
      located.set(key, { value, at: Date.now() });
      return value;
    });
    pending.set(key, pr);
  }
  return pr;
}

function cachedLocation(base: string | null, p: string): Located | undefined {
  const hit = located.get(`${base || ''}\n${p}`);
  return hit && (hit.value || Date.now() - hit.at < MISSING_TTL) ? hit.value : undefined;
}

/** The file or folder a path written in the chat names (undefined: still asking the disk). */
export function useLocated(p: string | null, base: string | null): Located | undefined {
  // The browser renders the same chat and tool cards without Electron's file bridge.
  const path = api ? p : null;
  const [value, setValue] = useState<Located | undefined>(() => (path ? cachedLocation(base, path) : null));
  useEffect(() => {
    if (!path) { setValue(null); return; }
    let live = true;
    const now = cachedLocation(base, path);
    if (now !== undefined) setValue(now);
    else locate(base, path).then((v) => { if (live) setValue(v); });
    return () => { live = false; };
  }, [path, base]);
  return value;
}

/** Set inside a markdown link: a path in inline code there must not become a second link. */
export const InLinkContext = createContext(false);

/** Set inside a document (the .md preview): its folder, where its relative paths start. */
export const FileBaseContext = createContext<string | null>(null);

/**
 * A path written in the chat ("src/a.ts:12", "C:\\x\\y.png", "./docs"): once it is found on disk
 * it is a link (click: file in the editor at the line / folder in "Arquivos"; right click: the
 * file menu). Until then, or when nothing is there, it shows as it was written.
 */
export function FileRef({ raw, variant, className, children }: { raw: string; variant: 'code' | 'text'; className?: string; children: ReactNode }) {
  const folder = useApp(selectCurrentFolder);
  const docFolder = useContext(FileBaseContext);
  const { path: written, line } = splitLocation(raw);
  const p = docFolder && isRemotePath(written) ? null : written;
  const near = useLocated(p, docFolder ?? folder);
  // Documents also name files from the project root ("src/main/main.js" in docs/x.md).
  const far = useLocated(docFolder && near === null ? p : null, folder);
  const loc = near || far;
  const inLink = useContext(InLinkContext);
  const plain = variant === 'code'
    ? <code className={cn('mw-inline-code', className)}>{children}</code>
    : className ? <span className={className}>{children}</span> : <>{children}</>;
  if (!loc || inLink) return plain;
  const open = () => (loc.dir ? A.revealInFiles(loc.path) : A.openFile(loc.path, line));
  return (
    <FileContextMenu path={loc.path} dir={loc.dir} line={line}>
      <a
        href="#"
        title={`${loc.path}${line ? `:${line}` : ''}\nClique: ${loc.dir ? 'mostrar em Arquivos' : 'abrir no editor'} · botão direito: mais opções`}
        className={cn('mw-file-ref', className)}
        onClick={(e) => { e.preventDefault(); open(); }}
      >
        {variant === 'code' ? <code className="mw-inline-code">{children}</code> : children}
      </a>
    </FileContextMenu>
  );
}
