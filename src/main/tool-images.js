'use strict';
// Images a model read through a tool (Claude `Read` of a picture, Codex `ViewImage`,
// a pi `read`, an MCP screenshot...): the providers pull them out of the tool result
// (inline base64 or a file path) as { kind: 'data', mime, data } / { kind: 'path', path },
// and this module turns each into what the transcript stores: a small data-URL thumbnail
// (for the tool card) plus either the file path or the mime, so the viewer modal can load
// the full image on demand (`fs:readImage` for paths; the data URL rebuilt for inline ones).
// The full bytes never ride the event stream or the snapshot: only the thumbnail does
// (and, for long outputs, it travels in the tool-details store like the rest of the result).
const { createHash } = require('crypto');
const path = require('path');

const THUMB_MAX = 320;
const MAX_IMAGES = 20;          // per tool result
const MAX_INLINE_B64 = 32 * 1024 * 1024;  // an inline image bigger than this is dropped, not carried
const DATA_URL = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;
const IMAGE_PATH = /\.(png|jpe?g|gif|webp|bmp|avif|tiff?|ico|svg)$/i;
const IMAGE_MIME = /^image\/[\w.+-]+$/i;

const isImagePath = (p) => typeof p === 'string' && IMAGE_PATH.test(p.trim());

/** A data URL kept only when it decodes to an image; returns { mime, data } (base64, no whitespace). */
function parseDataUrl(url) {
  if (typeof url !== 'string') return null;
  const m = DATA_URL.exec(url.trim());
  if (!m) return null;
  const data = m[2].replace(/\s+/g, '');
  if (!data || data.length > MAX_INLINE_B64) return null;
  return { mime: m[1].toLowerCase(), data };
}

/** First path-like field of a tool input (`file_path`, `path`, Codex `ViewImage` input...). */
function inputPath(input) {
  if (!input || typeof input !== 'object') return null;
  for (const k of ['file_path', 'path', 'filePath', 'filename', 'file']) {
    if (typeof input[k] === 'string' && input[k].trim()) return input[k].trim();
  }
  return null;
}

/**
 * Pull the images out of one tool result's content blocks. Accepted shapes:
 * - Anthropic/Claude: { type: 'image', source: { type: 'base64', media_type, data } } (also `url` sources)
 * - OpenAI/pi: { type: 'image', data, mimeType } / { type: 'input_image', imageUrl } (data URL or http URL)
 * - MCP-ish: { type: 'image', data, mimeType } and { type: 'resource', resource: { blob, mimeType } }
 * `fallbackPath` (the tool input's file) is appended when the result has no image of its own:
 * a `Read`/`ViewImage` whose content came back as bare text still shows the picture it opened.
 */
function extractImages(content, { fallbackPath = null } = {}) {
  const out = [];
  const seen = new Set();
  const push = (img) => {
    if (out.length >= MAX_IMAGES) return;
    if (img.kind === 'data' && (!img.data || img.data.length > MAX_INLINE_B64)) return;
    const key = img.kind === 'data'
      ? `d:${img.mime}:${createHash('sha256').update(img.data).digest('hex')}`
      : `${img.kind}:${img.url || img.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(img);
  };
  const visit = (c) => {
    if (!c || typeof c !== 'object') return;
    if (Array.isArray(c)) { c.forEach(visit); return; }
    const type = c.type;
    if (type === 'image' || type === 'input_image' || type === 'inputImage') {
      const src = c.source && typeof c.source === 'object' ? c.source : null;
      const raw = c.data ?? src?.data ?? c.imageUrl ?? c.image_url?.url ?? c.image_url ?? c.url ?? src?.url;
      const mime = String(c.mimeType || c.media_type || src?.media_type || src?.mimeType || '').toLowerCase() || null;
      if (typeof raw === 'string' && raw) {
        const parsed = parseDataUrl(raw);
        if (parsed) push({ kind: 'data', mime: parsed.mime, data: parsed.data });
        else if (/^data:/i.test(raw)) { /* undecodable data URL: skip */ }
        else if (/^https?:\/\//i.test(raw)) push({ kind: 'url', url: raw, mime });
        else if (isImagePath(raw)) push({ kind: 'path', path: raw.trim() });
        else if (IMAGE_MIME.test(mime || '') && /^[A-Za-z0-9+/=\s]+$/.test(raw)) push({ kind: 'data', mime, data: raw.replace(/\s+/g, '') });
      } else if (src?.type === 'file' && src.file_id) { /* remote file reference: nothing local to show */ }
      return;
    }
    if (type === 'resource' || type === 'resource_link') {
      const r = type === 'resource' ? c.resource : c;
      const mime = IMAGE_MIME.test(r?.mimeType || '') ? r.mimeType.toLowerCase() : null;
      if (typeof r?.blob === 'string' && mime) push({ kind: 'data', mime, data: r.blob.replace(/\s+/g, '') });
      else if (typeof r?.uri === 'string') {
        const uri = r.uri.trim();
        if (/^https?:\/\//i.test(uri)) {
          if (mime || isImagePath(uri.split(/[?#]/, 1)[0])) push({ kind: 'url', url: uri, mime });
        } else if (isImagePath(uri)) push({ kind: 'path', path: uri });
      }
      return;
    }
    for (const v of Object.values(c)) if (Array.isArray(v)) v.forEach(visit);
  };
  visit(content);
  if (!out.length && fallbackPath && isImagePath(fallbackPath)) push({ kind: 'path', path: fallbackPath });
  return out;
}

const mimeForPath = (file) => {
  switch (path.extname(String(file || '')).toLowerCase()) {
    case '.jpg': case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.bmp': return 'image/bmp';
    case '.avif': return 'image/avif';
    case '.svg': return 'image/svg+xml';
    case '.ico': return 'image/x-icon';
    case '.tif': case '.tiff': return 'image/tiff';
    default: return 'image/png';
  }
};

/**
 * Resolves each extracted image to its stored form, making the thumbnail with the injected
 * `makeThumb(src)` (Electron's nativeImage in the app; tests pass a fake). `src` is a file path
 * or a `data:<mime>;base64,<data>` URL. A thumbnail is best-effort: without one the image still
 * lists (the modal loads the original), just without a preview in the card.
 */
function withThumbs(images, makeThumb) {
  const out = [];
  for (const img of images || []) {
    let stored = null;
    if (img.kind === 'data') stored = { kind: 'data', mime: img.mime, original: `data:${img.mime};base64,${img.data}` };
    else if (img.kind === 'path') stored = { kind: 'path', path: img.path, mime: mimeForPath(img.path) };
    else if (img.kind === 'url') stored = { kind: 'url', url: img.url, mime: img.mime || mimeForPath(img.url) };
    if (!stored) continue;
    if (makeThumb && img.kind !== 'url') {
      try {
        const thumb = makeThumb(stored.original || stored.path);
        if (typeof thumb === 'string' && thumb.startsWith('data:image/')) stored.thumb = thumb;
      } catch { /* thumbnail is best-effort */ }
    }
    out.push(stored);
  }
  return out;
}

/** Convenience: content blocks + fallback (tool input) -> stored images, or undefined when none. */
function imagesFor(content, input, makeThumb, cwd) {
  const found = extractImages(content, { fallbackPath: inputPath(input) });
  if (!found.length) return undefined;
  for (const img of found) {
    if (img.kind === 'path' && cwd && !/^(file:\/\/|~[\\/])/i.test(img.path) && !path.isAbsolute(img.path) && !path.win32.isAbsolute(img.path)) {
      img.path = path.resolve(cwd, img.path);
    }
  }
  const stored = withThumbs(found, makeThumb);
  return stored.length ? stored : undefined;
}

module.exports = { extractImages, withThumbs, imagesFor, inputPath, isImagePath, parseDataUrl, mimeForPath, THUMB_MAX, MAX_IMAGES };
