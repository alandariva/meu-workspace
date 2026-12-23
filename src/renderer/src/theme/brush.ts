// Colors of the brush used over images. They go into the copied picture, so they are the same in every theme.
export const BRUSH_COLORS = [
  { name: 'Vermelho', value: '#ef4444' },
  { name: 'Amarelo', value: '#facc15' },
  { name: 'Verde', value: '#22c55e' },
  { name: 'Azul', value: '#3b82f6' },
  { name: 'Preto', value: '#000000' },
  { name: 'Branco', value: '#ffffff' },
];

/** A circle with the size and color of the brush. */
export function brushCursor(color: string, size: number) {
  const box = size + 4;
  const circle = (stroke: string, width: number) => `<circle cx="${box / 2}" cy="${box / 2}" r="${size / 2}" fill="none" stroke="${stroke}" stroke-width="${width}"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${box}" height="${box}">${circle('#000', 3)}${circle(color === '#000000' ? '#fff' : color, 1.5)}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${box / 2} ${box / 2}, crosshair`;
}
