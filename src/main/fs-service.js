'use strict';
// File access for the explorer and editor panes.

const fs = require('fs');
const path = require('path');

const HEAVY = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.venv', 'venv', '__pycache__', 'target', '.cache']);
const MAX_READ = 5 * 1024 * 1024;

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

async function write(file, content) {
  await fs.promises.writeFile(file, content, 'utf8');
  const st = await fs.promises.stat(file);
  return { path: file, size: st.size, mtime: st.mtimeMs };
}

async function stat(file) {
  const st = await fs.promises.stat(file);
  return { path: file, size: st.size, mtime: st.mtimeMs, dir: st.isDirectory() };
}

module.exports = { list, read, write, stat };
