import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink, Image as ImageIcon, X } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ZoomableImage } from '@/features/files/ZoomableImage';
import { cn } from '@/lib/utils';
import { api } from '@/store/api';
import type { Attachment, Item, Part, StoredImage, ToolPart } from '@/store/types';

interface GalleryImage extends StoredImage {
  key: string;
  toolId: string;
  label: string;
  detailId?: string;
  index: number;
  attachment?: boolean;
}

interface ImageGroup {
  firstId: string;
  images: GalleryImage[];
  generated?: boolean;
}

type RemoteImageLoader = (kind: 'tool' | 'attachment', id: string, index: number, signal: AbortSignal) => Promise<Blob>;

const ImageContext = createContext({
  sessionId: '',
  cwd: '',
  loadImage: undefined as RemoteImageLoader | undefined,
  groups: new Map<string, ImageGroup>(),
  open: (_image: GalleryImage, _trigger: HTMLButtonElement) => {},
  openAttachment: (_files: readonly Attachment[], _file: Attachment, _trigger: HTMLButtonElement) => {},
});

export function toolImageSources(part: ToolPart): StoredImage[] {
  const path = part.input?.file_path || part.input?.path || part.input?.filePath;
  const isOldRead = part.done && !part.interrupted && !part.isError
    && /^(read|read_file|view_image|viewimage)$/i.test(part.name)
    && typeof path === 'string' && /\.(png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i.test(path);
  return part.images || (isOldRead ? [{ kind: 'path', path }] : []);
}

const hasGeneratedImages = (part: ToolPart) =>
  (part.name === 'ImageGeneration' || part.name === 'exec') && !!part.images?.length;

export function generatedImageToolIds(parts: readonly Part[]): string[] {
  const ids: string[] = [];
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    if (hasGeneratedImages(part)) ids.push(part.toolId);
    if (part.children?.length) ids.push(...generatedImageToolIds(part.children));
  }
  return ids;
}

function toolImages(part: ToolPart): GalleryImage[] {
  return toolImageSources(part).map((image, index) => ({
    ...image,
    key: `${part.toolId}:${index}`,
    toolId: part.toolId,
    detailId: part.detailId,
    index,
    label: image.path?.split(/[\\/]/).pop() || part.title || part.name || 'Imagem',
  }));
}

const attachmentImages = (files: readonly Attachment[], ownerId: string) => files.flatMap((file, index): GalleryImage[] => file.isImage ? [{
  kind: 'path', label: file.name, path: file.path, thumb: file.thumb, attachment: true,
  toolId: ownerId, key: `${ownerId}:${index}`, index,
}] : []);

function imageGroups(items: readonly Item[], includeAttachments: boolean) {
  const groups = new Map<string, ImageGroup>();
  function visit(parts: readonly Part[]) {
    let group: ImageGroup | undefined;
    for (const part of parts) {
      if (part.type !== 'tool') {
        group = undefined;
        continue;
      }
      const images = toolImages(part);
      if (images.length) {
        const generated = hasGeneratedImages(part);
        if (!group || group.generated !== generated) group = { firstId: part.toolId, images: [], generated };
        group.images.push(...images);
        groups.set(part.toolId, group);
      } else {
        group = undefined;
      }
      if (part.children?.length) {
        visit(part.children);
        group = undefined;
      }
    }
  }
  for (const item of items) {
    if (item.type === 'assistant') visit(item.parts);
    if (includeAttachments && item.type === 'user' && item.attachments) {
      const images = attachmentImages(item.attachments, item.id);
      if (images.length) groups.set(item.id, { firstId: item.id, images });
    }
  }
  return groups;
}

export function ChatImages({ sessionId, cwd = '', items, children, loadImage }: {
  sessionId: string; cwd?: string; items: readonly Item[]; children: ReactNode; loadImage?: RemoteImageLoader;
}) {
  const groups = useMemo(() => imageGroups(items, !!loadImage), [items, loadImage]);
  const [viewer, setViewer] = useState<{ key: string; toolId: string; trigger: HTMLButtonElement; images?: GalleryImage[] } | null>(null);
  const context = useMemo(() => ({
    sessionId,
    cwd,
    loadImage,
    groups,
    open: ({ key, toolId }: GalleryImage, trigger: HTMLButtonElement) => setViewer({ key, toolId, trigger }),
    openAttachment: (files: readonly Attachment[], file: Attachment, trigger: HTMLButtonElement) => {
      const images = attachmentImages(files, 'attachments');
      const image = images.find(({ path }) => path === file.path);
      if (image) setViewer({ key: image.key, toolId: image.toolId, trigger, images });
    },
  }), [sessionId, cwd, groups, loadImage]);
  const images = viewer?.images || (viewer && groups.get(viewer.toolId)?.images);
  const index = images ? images.findIndex((image) => image.key === viewer?.key) : -1;
  const select = ({ key, toolId }: GalleryImage) => setViewer((current) => current && { ...current, key, toolId });

  return (
    <ImageContext.Provider value={context}>
      {children}
      {viewer && images && index >= 0 && (
        <ImageViewer images={images} index={index} select={select} close={() => setViewer(null)} trigger={viewer.trigger} />
      )}
    </ImageContext.Provider>
  );
}

/** Opens an attached image in the viewer, beside the other images of the same message. */
export const useOpenAttachment = () => useContext(ImageContext).openAttachment;

export function ToolImages({ toolId }: { toolId: string }) {
  const { groups } = useContext(ImageContext);
  const label = groups.get(toolId)?.generated ? 'Imagens geradas' : 'Imagens lidas em sequência';
  return <ChatImageThumbnails id={toolId} label={label} />;
}

export function AttachmentImages({ itemId }: { itemId: string }) {
  return <ChatImageThumbnails id={itemId} label="Imagens anexadas" />;
}

function ChatImageThumbnails({ id, label }: { id: string; label: string }) {
  const { groups } = useContext(ImageContext);
  const group = groups.get(id);
  if (!group || group.firstId !== id) return null;
  return (
    <div className="mb-1.5 flex flex-wrap gap-1.5" aria-label={label} role="group">
      {group.images.map((image, i) => <ImageButton key={image.key} image={image} position={i + 1} large />)}
    </div>
  );
}

function ImageButton({ image, position, large, selected, onSelect }: {
  image: GalleryImage; position: number; large?: boolean; selected?: boolean; onSelect?: () => void;
}) {
  const { open, loadImage } = useContext(ImageContext);
  const [button, setButton] = useState<HTMLButtonElement | null>(null);
  const [visible, setVisible] = useState(false);
  const source = image.thumb || image.url;
  useEffect(() => {
    if (!button || visible || source || loadImage) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
    });
    observer.observe(button);
    return () => observer.disconnect();
  }, [button, visible, source, loadImage]);

  const needsDetail = !loadImage && visible && !source && !!image.detailId;
  const detail = useImageDetail(image, needsDetail);
  const thumb = source || detail?.image?.thumb;
  const file = useLocalImage(!loadImage && visible && !thumb && (!needsDetail || detail) ? image.path : undefined);
  const src = thumb || file?.url;
  const [failedSrc, setFailedSrc] = useState<string>();
  return (
    <button
      ref={setButton}
      type="button"
      aria-label={`Imagem ${position}: ${image.label}`}
      aria-current={selected || undefined}
      title={image.label}
      onClick={(event) => onSelect ? onSelect() : open(image, event.currentTarget)}
      className={cn(
        'relative flex shrink-0 items-center justify-center overflow-hidden rounded-md border bg-surface-2 text-muted-foreground hover:border-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden',
        large ? 'size-24' : 'size-12',
        selected ? 'border-primary ring-1 ring-primary' : 'border-border',
      )}
    >
      {src && failedSrc !== src
        ? <img src={src} alt="" className="size-full object-cover" loading="lazy" onError={() => setFailedSrc(src)} />
        : <ImageIcon className="size-5" aria-hidden />}
    </button>
  );
}

// Multiple visible thumbnails from one result share the same pending request.
const previews = new Map<string, ReturnType<typeof api.toolResult>>();
function requestPreview(sessionId: string, detailId: string) {
  const key = `${sessionId}/${detailId}`;
  const pending = previews.get(key);
  if (pending) return pending;
  const request = api.toolResult(sessionId, detailId).finally(() => previews.delete(key));
  previews.set(key, request);
  return request;
}

function useImageDetail(image: GalleryImage, enabled: boolean, original = false) {
  const { sessionId } = useContext(ImageContext);
  const { detailId, index } = image;
  const key = enabled && detailId ? `${sessionId}/${detailId}/${index}/${original}` : null;
  const [loaded, setLoaded] = useState<{ key: string; image?: StoredImage }>();
  useEffect(() => {
    if (!key || !detailId) return;
    let live = true;
    const request = original ? api.toolResult(sessionId, detailId, index) : requestPreview(sessionId, detailId);
    request.then(
      (result) => { if (live) setLoaded({ key, image: result?.images?.[index] }); },
      () => { if (live) setLoaded({ key }); },
    );
    return () => { live = false; };
  }, [key, sessionId, detailId, index, original]);
  return key && loaded?.key === key ? loaded : undefined;
}

function useLocalImage(path?: string) {
  const { cwd } = useContext(ImageContext);
  const [file, setFile] = useState<{ path: string; url?: string; error?: string }>();
  useEffect(() => {
    if (!path) return;
    let live = true;
    let url: string | undefined;
    api.locate(cwd, path).then((location) => {
      if (!location || location.dir) throw new Error('Arquivo de imagem não encontrado.');
      return live ? api.readImage(location.path) : null;
    }).then((result) => {
      if (!live || !result) return;
      if (!result.data || result.tooLarge) {
        setFile({ path, error: 'Arquivo grande demais para abrir aqui.' });
        return;
      }
      url = URL.createObjectURL(new Blob([result.data as BlobPart], { type: result.mime }));
      setFile({ path, url });
    }, (error: Error) => { if (live) setFile({ path, error: error.message }); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [cwd, path]);
  return path && file?.path === path ? file : undefined;
}

function FullImage({ image }: { image: GalleryImage }) {
  const { loadImage } = useContext(ImageContext);
  const [remote, setRemote] = useState<{ url?: string; error?: string }>();
  const { toolId, index, attachment } = image;
  const { kind, path } = image;
  useEffect(() => {
    if (!loadImage || kind === 'url') return;
    const abort = new AbortController();
    let url: string | undefined;
    loadImage(attachment ? 'attachment' : 'tool', toolId, index, abort.signal).then((blob) => {
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setRemote({ url });
    }, (error: Error) => { if (!abort.signal.aborted) setRemote({ error: error.message }); });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [loadImage, kind, toolId, index, attachment]);
  const needsOriginal = !loadImage && kind === 'data' && !image.original && !!image.detailId;
  const detail = useImageDetail(image, needsOriginal, true);
  const file = useLocalImage(!loadImage && kind === 'path' ? path : undefined);
  const [failedSrc, setFailedSrc] = useState<string>();
  const original = image.original || detail?.image?.original;
  const thumb = image.thumb || detail?.image?.thumb;
  const src = loadImage && kind !== 'url' ? remote?.url || thumb
    : kind === 'path' ? file?.url : kind === 'url' ? image.url : original || thumb;
  if (src && src !== failedSrc) return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="min-h-0 flex-1">
        <ZoomableImage key={src} src={src} alt={image.label} onError={() => setFailedSrc(src)} editable={!loadImage} />
      </div>
      {(loadImage ? remote?.error && !remote.url : kind === 'data' && !original && (!needsOriginal || detail)) ? (
        <span className="shrink-0 p-1 text-center text-xs text-muted-foreground">Somente a miniatura está disponível.</span>
      ) : null}
    </div>
  );
  const loading = loadImage ? kind !== 'url' && !remote : (kind === 'path' && path && !file) || (needsOriginal && !detail);
  return (
    <p role="status" className="self-center px-10 py-4 text-center text-sm text-muted-foreground">
      {loading ? 'Carregando imagem…' : remote?.error || file?.error || 'Não foi possível abrir a imagem.'}
    </p>
  );
}

function ImageViewer({ images, index, select, close, trigger }: {
  images: GalleryImage[]; index: number; select: (image: GalleryImage) => void; close: () => void; trigger: HTMLButtonElement;
}) {
  const { cwd, loadImage } = useContext(ImageContext);
  const image = images[index];
  const openFile = async (path: string) => {
    const location = await api.locate(cwd, path);
    if (!location || location.dir) throw new Error('Arquivo de imagem não encontrado.');
    await api.openPath(location.path);
  };
  const multiple = images.length > 1;
  const go = (offset: number) => select(images[(index + offset + images.length) % images.length]);
  const [selected, setSelected] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    selected?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, image.key]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => { if (trigger.isConnected) { event.preventDefault(); trigger.focus(); } }}
        onKeyDown={(event) => {
          if (!multiple || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
          event.preventDefault();
          event.stopPropagation();
          go(event.key === 'ArrowLeft' ? -1 : 1);
        }}
        className="flex max-h-[92vh] w-[94vw] max-w-[1100px] flex-col gap-3 p-3 sm:max-w-[1100px]"
      >
        <div className="flex items-center gap-3">
          <DialogTitle title={image.label} className="min-w-0 flex-1 truncate text-sm">{image.label}</DialogTitle>
          <span aria-live="polite" className="shrink-0 text-xs text-muted-foreground tabular-nums">{index + 1} de {images.length}</span>
          {!loadImage && image.path && (
            <button type="button" aria-label="Abrir no sistema" title="Abrir no sistema" className="rounded p-1 hover:bg-surface-hover"
              onClick={() => { if (image.path) void openFile(image.path).catch((error) => toast.error(error.message)); }}>
              <ExternalLink className="size-4" />
            </button>
          )}
          <button type="button" aria-label="Fechar" title="Fechar (Esc)" className="rounded p-1 hover:bg-surface-hover" onClick={close}>
            <X className="size-4" />
          </button>
        </div>
        <div className="group/viewer relative flex h-[min(68vh,calc(92dvh-9rem))] min-h-0 justify-center overflow-hidden rounded-lg bg-black/40">
          <FullImage key={JSON.stringify([image.key, image.kind, image.path, image.url])} image={image} />
          {multiple && (
            <>
              <NavButton previous onClick={() => go(-1)} />
              <NavButton onClick={() => go(1)} />
            </>
          )}
        </div>
        {multiple && (
          <div ref={setSelected} role="group" aria-label="Imagens" className="flex shrink-0 gap-2 overflow-x-auto p-0.5 pb-1">
            {images.map((entry, i) => (
              <ImageButton key={entry.key} image={entry} position={i + 1} selected={i === index} onSelect={() => select(entry)} />
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function NavButton({ previous, onClick }: { previous?: boolean; onClick: () => void }) {
  const Icon = previous ? ChevronLeft : ChevronRight;
  const label = previous ? 'Imagem anterior' : 'Próxima imagem';
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick}
      className={cn('absolute top-1/2 -translate-y-1/2 group-has-data-drawing/viewer:hidden rounded-full border border-border-strong bg-surface-2/90 p-2 text-foreground shadow hover:bg-surface-hover', previous ? 'left-2' : 'right-2')}>
      <Icon className="size-4" />
    </button>
  );
}
