'use strict';
// File access for the explorer and editor panes.

const fs = require('fs');
const path = require('path');

const HEAVY = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.venv', 'venv', '__pycache__', 'target', '.cache']);
const MAX_READ = 5 * 1024 * 1024;
const MAX_IMAGE = 100 * 1024 * 1024;
const IMAGE_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml',
};

async function list(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  return entries
    .map((e) => ({
      name: e.name,
      path: path.join(dir, e.name),
      dir: e.isDirectory(),
      heavy: e.isDirectory() && HEAVY.has(e.name),
      hidden: e.name.startsWith('.'),
    }))
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }) : a.dir ? -1 : 1));
}

async function read(file) {
  const st = await fs.promises.stat(file);
  if (st.isDirectory()) throw new Error('É um diretório');
  if (st.size > MAX_READ) return { path: file, size: st.size, tooLarge: true, content: null };
  const buf = await fs.promises.readFile(file);
  const sample = buf.subarray(0, Math.min(buf.length, 8000));
  if (sample.includes(0)) return { path: file, size: st.size, binary: true, content: null };
  return { path: file, size: st.size, mtime: st.mtimeMs, content: buf.toString('utf8') };
}

/** An image's bytes for the editor's viewer (Electron hands the Buffer over as a Uint8Array). */
async function readImage(file) {
  const st = await fs.promises.stat(file);
  if (st.isDirectory()) throw new Error('É um diretório');
  const ext = path.extname(file).slice(1).toLowerCase();
  const mime = IMAGE_MIME[ext] || 'application/octet-stream';
  if (st.size > MAX_IMAGE) return { path: file, size: st.size, mtime: st.mtimeMs, mime, tooLarge: true, data: null };
  return { path: file, size: st.size, mtime: st.mtimeMs, mime, data: await fs.promises.readFile(file) };
}

/** A path seen in the chat (absolute, or relative to `base`) that exists on disk; null otherwise. */
async function locate(base, p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  let s = p.trim();
  if (/^file:\/\//i.test(s)) {
    try { s = require('url').fileURLToPath(s); } catch { return null; }
  }
  if (s === '~' || /^~[\\/]/.test(s)) s = path.join(require('os').homedir(), s.slice(1));
  const full = path.isAbsolute(s) ? path.resolve(s) : base ? path.resolve(base, s) : null;
  if (!full) return null;
  try {
    const st = await fs.promises.stat(full);
    return { path: full, dir: st.isDirectory() };
  } catch { return null; }
}

async function write(file, content) {
  await fs.promises.writeFile(file, content, 'utf8');
  const st = await fs.promises.stat(file);
  return { path: file, size: st.size, mtime: st.mtimeMs };
}

async function stat(file) {
  const st = await fs.promises.stat(file);
  return { path: file, size: st.size, mtime: st.mtimeMs, dir: st.isDirectory() };
}

module.exports = { list, read, readImage, locate, write, stat };
