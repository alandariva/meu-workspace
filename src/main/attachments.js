'use strict';
// Files attached to a chat message. The renderer sends only paths (picked, dropped or pasted —
// pasted images are saved here first); the main process re-reads size and type from disk and
// each provider decides how the CLI receives them (inline image blocks, local image items or
// a list of paths the agent opens with its own tools).
const fs = require('fs');
const path = require('path');

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.csv': 'text/csv', '.html': 'text/html', '.htm': 'text/html', '.xml': 'application/xml', '.zip': 'application/zip',
};
/** Image types the model APIs accept inline. */
const INLINE_IMAGE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_FILES = 20;
const SAVED = /[\\/]attachments[\\/][\w.-]+[\\/]\d{13}-[^\\/]+$/;

const mimeFor = (file) => MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';

/** {path,name,mime,size,isImage} for one file on disk (throws if it is missing or a folder). */
function describe(file) {
  if (typeof file !== 'string' || !file || !path.isAbsolute(file)) throw new Error(`Caminho inválido: ${file}`);
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(`Não é um arquivo: ${file}`);
  const mime = mimeFor(file);
  const p = path.normalize(file);
  // Pasted files are saved as <timestamp>-<name>: show just the name.
  const name = path.basename(p).replace(SAVED.test(p) ? /^\d{13}-/ : /^$/, '');
  return { path: p, name, mime, size: st.size, isImage: mime.startsWith('image/') };
}

/** Validated copy of the list the renderer sent (unknown fields dropped, data re-read from disk). */
function normalize(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new Error('Anexos inválidos.');
  if (list.length > MAX_FILES) throw new Error(`No máximo ${MAX_FILES} anexos por mensagem.`);
  const out = [];
  const seen = new Set();
  for (const a of list) {
    const d = describe(a && typeof a === 'object' ? a.path : a);
    const key = d.path.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(d); }
  }
  return out;
}

const safeName = (name) => String(name || 'imagem').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 80) || 'imagem';

/** Saves pasted bytes (e.g. a screenshot) under <userData>/attachments/<sessionId>/ and describes the file. */
function saveBytes(userData, sessionId, name, bytes) {
  if (!/^[\w.-]+$/.test(String(sessionId || ''))) throw new Error('Sessão inválida.');
  const buf = Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes || []);
  if (!buf.length) throw new Error('Arquivo vazio.');
  if (buf.length > 50 * 1024 * 1024) throw new Error('Arquivo grande demais para colar (máx. 50 MB).');
  const dir = path.join(userData, 'attachments', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  let base = safeName(name);
  if (!path.extname(base)) base += '.png';
  const file = path.join(dir, `${Date.now()}-${base}`);
  fs.writeFileSync(file, buf);
  return describe(file);
}

const THUMB = 160;
/** Adds a small PNG data-URL preview to an image (Electron's nativeImage: PNG/JPEG/BMP/GIF; others stay without). */
function withThumb(d, nativeImage) {
  if (!d.isImage || !nativeImage || d.size > 40 * 1024 * 1024) return d;
  try {
    const img = nativeImage.createFromPath(d.path);
    if (img.isEmpty()) return d;
    const { width, height } = img.getSize();
    const r = Math.min(1, THUMB / Math.max(width, height));
    const t = r < 1 ? img.resize({ width: Math.max(1, Math.round(width * r)), height: Math.max(1, Math.round(height * r)), quality: 'good' }) : img;
    return { ...d, thumb: t.toDataURL() };
  } catch { return d; }
}

/** Text block listing files the agent should open itself. */
function pathsBlock(files) {
  if (!files.length) return '';
  return `Arquivos anexados:\n${files.map((f) => `- ${f.path}`).join('\n')}`;
}

const joinText = (...parts) => parts.filter((p) => p && p.trim()).join('\n\n');

/** Title for a session whose first message has only attachments. */
const titleFor = (files) => (files.length ? `Anexo: ${files.map((f) => f.name).join(', ')}` : '');

module.exports = { describe, normalize, saveBytes, withThumb, pathsBlock, joinText, titleFor, mimeFor, INLINE_IMAGE, MAX_FILES };
