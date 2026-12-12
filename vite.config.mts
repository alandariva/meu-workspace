// Vite builds only the renderer (React). The Electron main process stays plain CommonJS
// in src/main (no bundling), so its adapters and tests run exactly as before.
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const DEV_PORT = 5173;

// The theme boot script goes inline in <head> so it runs before the first paint; the packaged
// build allows exactly that script by its hash. LF endings: the browser hashes the parsed text.
const THEME_BOOT = fs.readFileSync(path.resolve(import.meta.dirname, 'src/renderer/src/theme/theme-boot.js'), 'utf8').replace(/\r\n/g, '\n');
const THEME_BOOT_HASH = `'sha256-${createHash('sha256').update(THEME_BOOT).digest('base64')}'`;

// One Content-Security-Policy for both modes: the dev server needs inline scripts and a
// websocket for hot reload; the packaged build does not.
function csp(): Plugin {
  let dev = false;
  return {
    name: 'mw-csp',
    configResolved(c) { dev = c.command === 'serve'; },
    transformIndexHtml(html) {
      if (!html.includes('%CSP%')) return html;
      const policy = [
        "default-src 'self'",
        dev ? "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'" : `script-src 'self' 'wasm-unsafe-eval' ${THEME_BOOT_HASH}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "media-src 'self' data: blob: https:",
        "font-src 'self' data:",
        "worker-src 'self' blob:",
        dev ? `connect-src 'self' ws://localhost:${DEV_PORT} http://localhost:${DEV_PORT}` : "connect-src 'self'",
      ].join('; ');
      return html.replace('%CSP%', policy).replace('</title>', () => `</title>\n  <script>${THEME_BOOT}</script>`);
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
    target: ['chrome140', 'safari17.4', 'firefox128'],
    rolldownOptions: {
      input: {
        desktop: path.resolve(import.meta.dirname, 'src/renderer/index.html'),
        mobile: path.resolve(import.meta.dirname, 'src/renderer/mobile.html'),
      },
    },
  },
  worker: { format: 'es' },
});
