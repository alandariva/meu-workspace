// Brush strokes over an open image: painted on a canvas and copied as a PNG. Notes of the moment:
// the file never changes and the strokes go away when the image closes.

/** Widths and points are in image pixels, so the drawing does not depend on the zoom. */
export interface Stroke { color: string; width: number; points: { x: number; y: number }[] }

/** The image ready for a canvas whose pixels can be read back (a remote one needs its server's permission: CORS). */
export async function loadPixels(src: string): Promise<HTMLImageElement> {
  const image = new Image();
  const remote = /^https?:/i.test(src);
  if (remote) image.crossOrigin = 'anonymous';
  image.src = src;
  try { await image.decode(); } catch {
    throw new Error(remote ? 'O site desta imagem não permite editá-la ou copiá-la pelo app.' : 'Não foi possível ler a imagem.');
  }
  return image;
}

/** Paints a stroke, or only what was added to it since point `from`. */
export function paintStroke(context: CanvasRenderingContext2D, { color, width, points }: Stroke, from = 0) {
  context.fillStyle = context.strokeStyle = color;
  context.lineWidth = width;
  context.lineCap = context.lineJoin = 'round';
  context.beginPath();
  if (!from) {
    // A single click leaves a dot.
    context.arc(points[0].x, points[0].y, width / 2, 0, Math.PI * 2);
    context.fill();
    context.beginPath();
  }
  const start = points[Math.max(0, from - 1)];
  context.moveTo(start.x, start.y);
  for (const { x, y } of points.slice(Math.max(1, from))) context.lineTo(x, y);
  context.stroke();
}

export function paintImage(canvas: HTMLCanvasElement, image: HTMLImageElement, strokes: readonly Stroke[]) {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Não foi possível desenhar a imagem.');
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  for (const stroke of strokes) paintStroke(context, stroke);
}

/** Puts the image, with its strokes, on the clipboard at full size. */
export async function copyDrawing(image: HTMLImageElement, strokes: readonly Stroke[]) {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  paintImage(canvas, image, strokes);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Não foi possível gerar a imagem.');
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}
