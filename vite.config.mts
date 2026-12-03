// Vite builds only the renderer (React). The Electron main process stays plain CommonJS
// in src/main (no bundling), so its adapters and tests run exactly as before.
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

const DEV_PORT = 5173;

// One Content-Security-Policy for both modes: the dev server needs inline scripts and a
// websocket for hot reload; the packaged build does not.
function csp(): Plugin {
  let dev = false;
  return {
    name: 'mw-csp',
    configResolved(c) { dev = c.command === 'serve'; },
    transformIndexHtml(html) {
      const policy = [
        "default-src 'self'",
        dev ? "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'" : "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' data: blob: https:",
        "font-src 'self' data:",
        "worker-src 'self' blob:",
        dev ? `connect-src 'self' ws://localhost:${DEV_PORT} http://localhost:${DEV_PORT}` : "connect-src 'self'",
      ].join('; ');
      return html.replace('%CSP%', policy);
    },
  };
}

export default defineConfig({
  root: path.resolve(import.meta.dirname, 'src/renderer'),
  base: './',
  plugins: [react(), tailwindcss(), csp()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src/renderer/src') } },
  server: { port: DEV_PORT, strictPort: true },
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist/renderer'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 8000,
    target: 'chrome140',
  },
  worker: { format: 'es' },
});
