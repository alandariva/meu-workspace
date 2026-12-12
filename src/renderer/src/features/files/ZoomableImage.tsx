import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Maximize, Minus, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';

const ZOOM_LEVELS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];

export function ZoomableImage({ src, alt, onError, viewportStyle, details }: {
  src: string;
  alt: string;
  onError?: () => void;
  viewportStyle?: CSSProperties;
  details?: ReactNode;
}) {
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [zoom, setZoom] = useState<number | null>(null);
  const image = useRef<HTMLImageElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const step = useCallback((direction: 1 | -1) => {
    if (!size) return;
    const fittedZoom = (image.current?.clientWidth || size.width) / size.width;
    setZoom((current) => {
      const scale = current ?? fittedZoom;
      return (direction > 0
        ? ZOOM_LEVELS.find((level) => level > scale + 0.001)
        : ZOOM_LEVELS.findLast((level) => level < scale - 0.001)) ?? current;
    });
  }, [size]);

  useEffect(() => {
    const element = viewport.current;
    if (!element || !size) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      step(event.deltaY < 0 ? 1 : -1);
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [size, step]);

  const fitted = zoom == null;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div ref={viewport} className="relative min-h-0 flex-1 overflow-auto" style={viewportStyle}>
        <div className={fitted ? 'absolute inset-0 flex items-center justify-center p-4' : 'flex min-h-full w-max min-w-full items-center justify-center p-4'}>
          <img
            ref={image}
            src={src}
            alt={alt}
            draggable={false}
            onError={onError}
            onLoad={(event) => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              if (width && height) setSize({ width, height });
            }}
            onClick={() => { if (size) setZoom(fitted ? 1 : null); }}
            className={fitted ? 'max-h-full max-w-full cursor-zoom-in object-contain shadow-sm' : 'max-w-none cursor-zoom-out shadow-sm'}
            style={!fitted && size ? { width: size.width * zoom, height: size.height * zoom, imageRendering: zoom >= 2 ? 'pixelated' : 'auto' } : undefined}
          />
        </div>
      </div>
      <div role="group" aria-label="Zoom da imagem" className="flex min-h-8 shrink-0 items-center gap-2 border-t border-border bg-surface-1 px-2 text-xs text-muted-foreground tabular-nums">
        {size && <span className="hidden whitespace-nowrap sm:inline">{size.width} × {size.height} px</span>}
        {details}
        <span className="flex-1" />
        <Button type="button" variant="ghost" size="xs" title="Diminuir (Ctrl+roda)" aria-label="Diminuir zoom" disabled={!size || zoom === ZOOM_LEVELS[0]} onClick={() => step(-1)}><Minus /></Button>
        <span aria-live="polite" className="w-14 text-center">{fitted ? 'ajustada' : `${Math.round(zoom * 100)}%`}</span>
        <Button type="button" variant="ghost" size="xs" title="Ampliar (Ctrl+roda)" aria-label="Ampliar imagem" disabled={!size || zoom === ZOOM_LEVELS.at(-1)} onClick={() => step(1)}><Plus /></Button>
        <Button type="button" variant="ghost" size="xs" title="Ajustar à janela" aria-label="Ajustar imagem à janela" disabled={fitted} onClick={() => setZoom(null)}><Maximize /></Button>
        <Button type="button" variant="ghost" size="xs" title="Tamanho real" aria-label="Ver imagem em tamanho real" disabled={!size || zoom === 1} onClick={() => setZoom(1)}>100%</Button>
      </div>
    </div>
  );
}
