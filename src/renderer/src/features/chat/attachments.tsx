// Chat attachments: the per-session list of files waiting in the composer, the intake of picked /
// dropped / pasted files (the main process resolves paths, saves pasted images and makes the
// thumbnails) and the chips shown in the composer and in sent messages.
import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { File as FileIcon, FileImage, FileText, X } from 'lucide-react';
import { api } from '@/store/api';
import type { Attachment } from '@/store/types';
import { cn } from '@/lib/utils';
import { useOpenAttachment } from './ImageViewer';

// ---- pending attachments per session (kept like the text drafts) --------------------------
const EMPTY: Attachment[] = [];
const pending = new Map<string, Attachment[]>();
const listeners = new Set<() => void>();

export const pendingAttachments = {
  get: (id: string) => pending.get(id) || EMPTY,
  set(id: string, list: Attachment[]) {
    if (list.length) pending.set(id, list); else pending.delete(id);
    for (const l of listeners) l();
  },
  /** Removes and returns the session's list (on send). */
  take(id: string) {
    const list = pending.get(id) || EMPTY;
    if (list.length) this.set(id, EMPTY);
    return list;
  },
  subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
};

export function usePendingAttachments(id: string) {
  return useSyncExternalStore(pendingAttachments.subscribe, () => pendingAttachments.get(id));
}

function addTo(id: string, found: Attachment[]) {
  if (!found.length) return;
  const cur = pendingAttachments.get(id);
  const seen = new Set(cur.map((a) => a.path.toLowerCase()));
  pendingAttachments.set(id, [...cur, ...found.filter((a) => !seen.has(a.path.toLowerCase()))]);
}

export function removeAttachment(id: string, path: string) {
  pendingAttachments.set(id, pendingAttachments.get(id).filter((a) => a.path !== path));
}

// ---- intake -------------------------------------------------------------------------------
export async function pickAttachments(id: string, defaultPath?: string) {
  try { addTo(id, await api.pickAttachments(defaultPath)); } catch (e: any) { toast.error(`Falha ao anexar: ${e.message}`); }
}

/** Dropped or pasted files: real files keep their path; clipboard data (screenshots) is saved first. */
export async function addFiles(id: string, files: File[]) {
  const results = await Promise.allSettled(files.map(async (f) => {
    const p = api.pathForFile(f);
    if (p) return (await api.describeAttachments([p]))[0];
    const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/\W.*$/, '');
    const name = f.name && f.name !== 'image.png' ? f.name : `imagem-colada.${ext}`;
    return api.saveAttachment(id, name, new Uint8Array(await f.arrayBuffer()));
  }));
  addTo(id, results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : [])));
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed.length) toast.error(`Não foi possível anexar ${failed.length === 1 ? 'um arquivo' : `${failed.length} arquivos`}: ${failed[0].reason?.message || failed[0].reason}`);
}

export const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types || []).includes('Files');

// A file dropped outside the composer would make the window navigate to it: ignore such drops.
if (typeof window !== 'undefined' && !(window as any).__mwDropGuard) {
  (window as any).__mwDropGuard = true;
  window.addEventListener('dragover', (e) => { if (hasFiles(e.dataTransfer)) e.preventDefault(); });
  window.addEventListener('drop', (e) => { if (hasFiles(e.dataTransfer)) e.preventDefault(); });
}

// ---- chips --------------------------------------------------------------------------------
export function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function AttachmentChip({ a, onOpenImage, onRemove, large }: { a: Attachment; onOpenImage: (trigger: HTMLButtonElement) => void; onRemove?: () => void; large?: boolean }) {
  const Icon = a.isImage ? FileImage : /^text\/|json|xml|pdf/.test(a.mime) ? FileText : FileIcon;
  const title = `${a.path}\n${fmtBytes(a.size)} — clique para abrir`;
  return (
    <div className="group/att relative flex max-w-[240px] items-center gap-2 rounded-lg border border-border bg-surface-2 p-1 pr-2 text-xs">
      <button
        type="button"
        title={title}
        onClick={(event) => {
          if (a.isImage) { onOpenImage(event.currentTarget); return; }
          void api.openPath(a.path).catch((e) => toast.error(e.message));
        }}
        className="flex min-w-0 items-center gap-2 text-left"
      >
        {a.thumb ? (
          <img src={a.thumb} alt={a.name} className={cn('shrink-0 rounded object-cover', large ? 'size-14' : 'size-8')} />
        ) : (
          <span className={cn('flex shrink-0 items-center justify-center rounded bg-surface-3 text-muted-foreground', large ? 'size-14' : 'size-8')}>
            <Icon className="size-4" />
          </span>
        )}
        <span className="min-w-0">
          <span className="block truncate text-foreground">{a.name}</span>
          <span className="block text-[10.5px] text-muted-foreground">{fmtBytes(a.size)}</span>
        </span>
      </button>
      {onRemove && (
        <button
          type="button"
          title="Remover anexo"
          onClick={onRemove}
          className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full border border-border-strong bg-surface-3 text-muted-foreground opacity-0 group-hover/att:opacity-100 hover:text-foreground focus-visible:opacity-100"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

export function AttachmentList({ items, onRemove, large, className }: { items: Attachment[]; onRemove?: (a: Attachment) => void; large?: boolean; className?: string }) {
  const openImage = useOpenAttachment();
  if (!items.length) return null;
  return (
    <div className={cn('flex flex-wrap gap-1.5', className)}>
      {items.map((a) => <AttachmentChip key={a.path} a={a} onOpenImage={(trigger) => openImage(items, a, trigger)} large={large} onRemove={onRemove ? () => onRemove(a) : undefined} />)}
    </div>
  );
}
