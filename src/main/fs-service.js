'use strict';
// File access for the explorer and editor panes.

const path = require('path');
const { isUtf8 } = require('buffer');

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
  const listed = await Promise.all(entries.map(async (e) => {
    const full = path.join(dir, e.name);
    const isDir = e.isDirectory() || (e.isSymbolicLink() && await linksToFolder(full));
    return { name: e.name, path: full, dir: isDir, heavy: isDir && HEAVY.has(e.name), hidden: e.name.startsWith('.') };
  }));
  return listed
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }) : a.dir ? -1 : 1));
}

/** A link (a Windows junction too) to a folder. One to another computer is not followed (see locate). */
async function linksToFolder(link) {
  try {
    const target = path.resolve(path.dirname(link), await fs.promises.readlink(link));
    const share = shareOf(target);
    if (share && share !== shareOf(path.resolve(link))) return false;
    return (await fs.promises.stat(link)).isDirectory();
  } catch { return false; } // broken, or a loop
}

// Text encodings of the editor. A file that is not valid UTF-8 opens as Windows-1252, where every
// byte is a character, and is written back the same way: saving never changes bytes nobody edited.
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const CP1252 = [0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178]; // bytes 0x80-0x9f
const CP1252_BYTE = new Map(CP1252.map((code, i) => [code, 0x80 + i]));

function decodeText(buf) {
  if (buf.subarray(0, 3).equals(BOM) && isUtf8(buf)) return { content: buf.toString('utf8', 3), encoding: 'utf8bom' };
  if (isUtf8(buf)) return { content: buf.toString('utf8'), encoding: 'utf8' };
  return { content: buf.toString('latin1').replace(/[\x80-\x9f]/g, (c) => String.fromCharCode(CP1252[c.charCodeAt(0) - 0x80])), encoding: 'windows-1252' };
}

/** { data } to write, or { unencodable } with the first character the encoding does not have. */
function encodeText(content, encoding) {
  const text = String(content ?? '');
  if (encoding === 'utf8bom') return { data: Buffer.concat([BOM, Buffer.from(text, 'utf8')]) };
  if (encoding !== 'windows-1252') return { data: Buffer.from(text, 'utf8') };
  const data = Buffer.alloc(text.length);
  let at = 0;
  for (const c of text) {
    const code = c.codePointAt(0);
    const byte = code < 0x80 || (code >= 0xa0 && code <= 0xff) ? code : CP1252_BYTE.get(code);
    if (byte === undefined) return { unencodable: c };
    data[at++] = byte;
  }
  return { data: data.subarray(0, at) };
}

async function read(file) {
  const st = await fs.promises.stat(file);
  if (st.isDirectory()) throw new Error('É um diretório');
  if (st.size > MAX_READ) return { path: file, size: st.size, tooLarge: true, content: null };
  const buf = await fs.promises.readFile(file);
  const sample = buf.subarray(0, Math.min(buf.length, 8000));
  if (sample.includes(0)) return { path: file, size: st.size, binary: true, content: null };
  return { path: file, size: st.size, mtime: st.mtimeMs, ...decodeText(buf) };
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

/** Network share of a Windows path ("\\\\host\\share", lower case); null for a local one. */
function shareOf(p) {
  const m = /^\\\\([^\\]+)\\([^\\]+)/.exec(p);
  return m ? `${m[1]}\\${m[2]}`.toLowerCase() : null;
}

/**
 * A path seen in the chat (absolute, or relative to `base`) that exists on disk; null otherwise.
 * The text comes from a model: a path on another computer is not looked up, because just asking for
 * it makes Windows sign in there with the user's credentials. The share `base` is on is fine.
 */
async function locate(base, p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  let s = p.trim();
  if (/^file:\/\//i.test(s)) {
    try { s = require('url').fileURLToPath(s); } catch { return null; }
  }
  if (s === '~' || /^~[\\/]/.test(s)) s = path.join(require('os').homedir(), s.slice(1));
  const full = path.isAbsolute(s) ? path.resolve(s) : base ? path.resolve(base, s) : null;
  if (!full) return null;
  const share = shareOf(full);
  if (share && share !== shareOf(path.resolve(base || ''))) return null;
  try {
    const st = await fs.promises.stat(full);
    return { path: full, dir: st.isDirectory() };
  } catch { return null; }
}

const writes = new Map(); // file -> its last write, still running

/** Runs `fn` after the writes of this file already asked for: each one checks what the previous left. */
function afterWrites(file, fn) {
  const full = path.resolve(file);
  const key = process.platform === 'win32' ? full.toLowerCase() : full;
  const run = (writes.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {}).then(() => { if (writes.get(key) === tail) writes.delete(key); });
  writes.set(key, tail);
  return run;
}

/**
 * Saves the editor's text in `encoding` (from read). Nothing is written, and the answer says why,
 * when the file is no longer the one that was read, going by `mtime` ({ conflict }), or the text has
 * a character the encoding lacks ({ unencodable }). Without `mtime` it always writes.
 */
const write = (file, content, opts) => afterWrites(file, () => writeNow(file, content, opts));

async function writeNow(file, content, { encoding = 'utf8', mtime = null } = {}) {
  const { data, unencodable } = encodeText(content, encoding);
  const before = await fs.promises.stat(file).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  if (mtime != null && before && before.mtimeMs !== mtime) return { path: file, conflict: true };
  if (unencodable) return { path: file, unencodable };
  await fs.promises.writeFile(file, data);
  let st = await fs.promises.stat(file);
  // Two saves in the same tick of the clock would leave the same time, and the second would not look
  // like a change to whoever read the first. The larger steps are for disks with coarser times (FAT).
  for (const step of [2, 20, 4000]) {
    if (!before || st.mtimeMs !== before.mtimeMs) break;
    await fs.promises.utimes(file, st.atime, new Date(Math.floor(before.mtimeMs) + step)).catch(() => {});
    st = await fs.promises.stat(file);
  }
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

/**
 * What a folder holds, for the delete confirmation; stops counting at `limit` entries. A link to a
 * folder ({ link: true }) holds nothing of its own.
 */
async function countEntries(dir, limit = 20000) {
  const own = await fs.promises.lstat(dir).catch(() => null);
  if (own?.isSymbolicLink()) return { files: 0, dirs: 0, truncated: false, link: true };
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
