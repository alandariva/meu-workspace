import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { Brush, Copy, Maximize, Minus, Plus, Trash2, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { cn } from '@/lib/utils';
import { BRUSH_COLORS, brushCursor } from '@/theme/brush';
import { copyDrawing, loadPixels, paintImage, paintStroke, type Stroke } from './image-drawing';

const ZOOM_LEVELS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];

/** `editable` shows the brush and the copy button. */
export function ZoomableImage({ src, alt, onError, viewportStyle, details, editable }: {
  src: string;
  alt: string;
  onError?: () => void;
  viewportStyle?: CSSProperties;
  details?: ReactNode;
  editable?: boolean;
}) {
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [zoom, setZoom] = useState<number | null>(null);
  const image = useRef<HTMLElement | null>(null);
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

  // ---- brush -----------------------------------------------------------------------------
  const [pixels, setPixels] = useState<HTMLImageElement>(); // set: the canvas takes the place of the <img>
  const [drawing, setDrawing] = useState(false);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [color, setColor] = useState(BRUSH_COLORS[0].value);
  const [brush, setBrush] = useState(6); // on screen, whatever the zoom
  const [copying, setCopying] = useState(false);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const active = useRef<Stroke | null>(null);

  const undo = () => { if (!active.current) setStrokes((all) => all.slice(0, -1)); };
  const toggleBrush = async () => {
    if (drawing) { setDrawing(false); return; }
    try {
      if (!pixels) setPixels(await loadPixels(src));
      setDrawing(true);
    } catch (error: any) { toast.error(error.message); }
  };
  const copy = async () => {
    setCopying(true);
    try {
      await copyDrawing(pixels || await loadPixels(src), strokes);
      toast.success('Imagem copiada. Cole no chat com Ctrl+V.');
    } catch (error: any) {
      toast.error(`Não foi possível copiar: ${error.message}`);
    } finally { setCopying(false); }
  };

  useLayoutEffect(() => {
    if (canvas.current && pixels) paintImage(canvas.current, pixels, strokes);
  }, [pixels, strokes]);

  const pointIn = (element: HTMLCanvasElement, event: { clientX: number; clientY: number }) => {
    const box = element.getBoundingClientRect();
    return { x: (event.clientX - box.left) * element.width / box.width, y: (event.clientY - box.top) * element.height / box.height };
  };
  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing || event.button !== 0 || active.current) return;
    const element = event.currentTarget;
    element.focus({ preventScroll: true }); // Ctrl+Z works right after drawing
    element.setPointerCapture(event.pointerId);
    active.current = { color, width: brush * element.width / element.getBoundingClientRect().width, points: [pointIn(element, event)] };
    paintStroke(element.getContext('2d')!, active.current);
  };
  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const stroke = active.current;
    if (!stroke || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const element = event.currentTarget;
    const from = stroke.points.length;
    const moves = event.nativeEvent.getCoalescedEvents();
    stroke.points.push(...(moves.length ? moves : [event.nativeEvent]).map((move) => pointIn(element, move)));
    paintStroke(element.getContext('2d')!, stroke, from);
  };
  const endStroke = () => {
    const stroke = active.current;
    active.current = null;
    if (stroke) setStrokes((all) => [...all, stroke]);
  };

  const fitted = zoom == null;
  const toggleZoom = () => { if (size) setZoom(fitted ? 1 : null); };
  const surfaceClass = fitted ? 'max-h-full max-w-full cursor-zoom-in object-contain shadow-sm' : 'max-w-none cursor-zoom-out shadow-sm';
  const surfaceStyle: CSSProperties | undefined = !fitted && size
    ? { width: size.width * zoom, height: size.height * zoom, imageRendering: zoom >= 2 ? 'pixelated' : 'auto' } : undefined;
  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col"
      data-drawing={drawing || undefined}
      onKeyDown={(event) => {
        // The arrows move the slider, not to the next image of the gallery (which would drop the drawing).
        if (drawing && event.key.startsWith('Arrow')) event.stopPropagation();
        if (!drawing || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'z') return;
        event.preventDefault();
        event.stopPropagation();
        undo();
      }}
    >
      <div ref={viewport} className="relative min-h-0 flex-1 overflow-auto" style={viewportStyle}>
        <div className={fitted ? 'absolute inset-0 flex items-center justify-center p-4' : 'flex min-h-full w-max min-w-full items-center justify-center p-4'}>
          {pixels && size ? (
            <canvas
              ref={(element) => { canvas.current = image.current = element; }}
              width={size.width}
              height={size.height}
              role="img"
              aria-label={alt}
              tabIndex={-1}
              onClick={() => { if (!drawing) toggleZoom(); }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endStroke}
              onPointerCancel={endStroke}
              className={cn(surfaceClass, 'outline-none', drawing && 'touch-none')}
              style={drawing ? { ...surfaceStyle, cursor: brushCursor(color, brush) } : surfaceStyle}
            />
          ) : <img
            ref={(element) => { image.current = element; }}
            src={src}
            alt={alt}
            draggable={false}
            onError={onError}
            onLoad={(event) => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              if (width && height) setSize({ width, height });            }}
            onClick={toggleZoom}
            className={surfaceClass}
            style={surfaceStyle}
          />}
        </div>
      </div>
      {drawing && (
        <div role="group" aria-label="Pincel" className="flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-t border-border bg-surface-1 px-2 text-xs text-muted-foreground">
          {BRUSH_COLORS.map(({ name, value }) => (
            <button key={value} type="button" title={name} aria-label={`Cor: ${name}`} aria-pressed={color === value} onClick={() => setColor(value)}
              className={cn('size-5 rounded-full border border-border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden', color === value && 'ring-2 ring-primary ring-offset-2 ring-offset-surface-1')}
              style={{ background: value }} />
          ))}
          <span className="ml-2">Espessura</span>
          <Slider aria-label="Espessura do pincel" className="w-28" min={2} max={60} step={1} value={[brush]} onValueChange={([value]) => setBrush(value)} />
          <span className="w-9 tabular-nums">{brush} px</span>
          <span className="flex-1" />
          <Button type="button" variant="ghost" size="xs" title="Desfazer o último traço (Ctrl+Z)" disabled={!strokes.length} onClick={undo}><Undo2 /> Desfazer</Button>
          <Button type="button" variant="ghost" size="xs" title="Apagar todos os traços" disabled={!strokes.length} onClick={() => setStrokes([])}><Trash2 /> Limpar</Button>
        </div>
      )}
      <div role="group" aria-label="Zoom da imagem" className="flex min-h-8 shrink-0 items-center gap-2 border-t border-border bg-surface-1 px-2 text-xs text-muted-foreground tabular-nums">
        {size && <span className="hidden whitespace-nowrap sm:inline">{size.width} × {size.height} px</span>}
        {details}
        <span className="flex-1" />
        {editable && (
          <>
            <Button type="button" variant={drawing ? 'secondary' : 'ghost'} size="xs" aria-pressed={drawing} disabled={!size} onClick={() => void toggleBrush()}
              title={drawing ? 'Guardar o pincel (os traços ficam)' : 'Desenhar sobre a imagem (o arquivo não muda)'}><Brush /> Pincel</Button>
            <Button type="button" variant="ghost" size="xs" disabled={!size || copying} onClick={() => void copy()}
              title="Copiar a imagem com os traços, para colar no chat"><Copy /> Copiar</Button>
            <span className="h-4 w-px bg-border" />
          </>
        )}
        <Button type="button" variant="ghost" size="xs" title="Diminuir (Ctrl+roda)" aria-label="Diminuir zoom" disabled={!size || zoom === ZOOM_LEVELS[0]} onClick={() => step(-1)}><Minus /></Button>
        <span aria-live="polite" className="w-14 text-center">{fitted ? 'ajustada' : `${Math.round(zoom * 100)}%`}</span>
        <Button type="button" variant="ghost" size="xs" title="Ampliar (Ctrl+roda)" aria-label="Ampliar imagem" disabled={!size || zoom === ZOOM_LEVELS.at(-1)} onClick={() => step(1)}><Plus /></Button>
        <Button type="button" variant="ghost" size="xs" title="Ajustar à janela" aria-label="Ajustar imagem à janela" disabled={fitted} onClick={() => setZoom(null)}><Maximize /></Button>
        <Button type="button" variant="ghost" size="xs" title="Tamanho real" aria-label="Ver imagem em tamanho real" disabled={!size || zoom === 1} onClick={() => setZoom(1)}>100%</Button>
      </div>
    </div>
  );
}
