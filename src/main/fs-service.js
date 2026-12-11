'use strict';
// File access for the explorer and editor panes.

const path = require('path');

// Under Electron, plain `fs` treats every .asar file as a folder: listing a folder that holds one
// (a build's release/win-unpacked/resources, say) opens the archive and keeps it open for good,
// which then breaks electron-builder's next build with EBUSY. `original-fs` sees it as a file.
const fs = (() => {
  if (!process.versions.electron) return require('fs');
  try { return require('original-fs'); } catch { return require('fs'); }
})();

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

/**
 * A new empty file inside `dir`. `name` may hold subfolders ("src/util.ts"), created as needed,
 * but must stay inside `dir`; an existing file or folder is never overwritten.
 */
async function createFile(dir, name) {
  if (typeof dir !== 'string' || !dir) throw new Error('Pasta inválida');
  const n = typeof name === 'string' ? name.trim() : '';
  if (!n) throw new Error('Informe o nome do arquivo');
  if (/[\\/]$/.test(n)) throw new Error('O nome termina com uma barra: informe também o nome do arquivo');
  if (path.isAbsolute(n)) throw new Error('Use um nome relativo à pasta, não um caminho completo');
  const parts = n.split(/[\\/]+/);
  if (parts.some((p) => p === '.' || p === '..')) throw new Error('O nome não pode ter "." ou ".." como parte do caminho');
  if (process.platform === 'win32') {
    const bad = parts.find((p) => /[<>:"|?*\x00-\x1f]/.test(p) || /[. ]$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(p));
    if (bad !== undefined) throw new Error(`Nome não permitido no Windows: "${bad}"`);
  } else if (n.includes('\0')) throw new Error('Nome inválido');
  const base = path.resolve(dir);
  const full = path.resolve(base, ...parts);
  const rel = path.relative(base, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('O arquivo precisa ficar dentro da pasta');
  const st = await fs.promises.stat(base).catch(() => null);
  if (!st || !st.isDirectory()) throw new Error(`Pasta não encontrada: ${base}`);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  try {
    await fs.promises.writeFile(full, '', { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    if (e && e.code === 'EEXIST') throw new Error(`Já existe um arquivo ou pasta com esse nome: ${rel}`);
    if (e && (e.code === 'ENOTDIR' || e.code === 'EISDIR')) throw new Error(`Uma parte do caminho já existe e não é uma pasta: ${rel}`);
    throw e;
  }
  return { path: full };
}

/**
 * Moves a file or folder to the system trash with `trashItem` (Electron's shell.trashItem), so the
 * deletion can be undone there. Never a filesystem root.
 */
async function trash(p, trashItem) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('Caminho inválido');
  const full = path.resolve(p);
  if (path.dirname(full) === full) throw new Error('Não é possível excluir a raiz de uma unidade');
  const st = await fs.promises.lstat(full).catch(() => null);
  if (!st) throw new Error(`Não encontrado: ${full}`);
  try {
    await trashItem(full);
  } catch (e) {
    throw new Error(`Não foi possível mover para a Lixeira: ${(e && e.message) || e}`);
  }
  return { path: full, dir: st.isDirectory() };
}

/** What a folder holds, for the delete confirmation; stops counting at `limit` entries. */
async function countEntries(dir, limit = 20000) {
  let files = 0;
  let dirs = 0;
  let truncated = false;
  const queue = [dir];
  while (queue.length) {
    const d = queue.shift();
    let entries;
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (files + dirs >= limit) { truncated = true; return { files, dirs, truncated }; }
      if (e.isDirectory()) { dirs++; queue.push(path.join(d, e.name)); } else files++;
    }
  }
  return { files, dirs, truncated };
}

module.exports = { list, read, readImage, locate, write, stat, createFile, trash, countEntries };
