'use strict';

const fs = require('fs');
const path = require('path');
const { imagesFor, isImagePath, parseDataUrl } = require('./tool-images');

function inlineImage(result) {
  if (typeof result !== 'string') return null;
  const parsed = parseDataUrl(result);
  if (parsed) return { type: 'image', mimeType: parsed.mime, data: parsed.data };
  const mime = result.startsWith('iVBORw0KGgo') ? 'image/png'
    : result.startsWith('/9j/') ? 'image/jpeg'
      : null;
  return mime ? { type: 'image', mimeType: mime, data: result } : null;
}

function imageGenerationResult(item, makeThumb, cwd) {
  const isError = !!item.failure || item.status === 'failed';
  if (isError) {
    return { isError, output: `Falha ao gerar imagem: ${item.failure?.message || JSON.stringify(item.failure || item.status)}` };
  }
  const savedPath = isImagePath(item.savedPath) ? item.savedPath.trim() : null;
  const localPath = savedPath && cwd && !path.isAbsolute(savedPath) && !path.win32.isAbsolute(savedPath)
    ? path.resolve(cwd, savedPath) : savedPath;
  // Prefer the saved file so that the transcript usually needs only a path and thumbnail.
  const inline = localPath && fs.existsSync(localPath) ? null : inlineImage(item.result);
  return {
    isError,
    output: savedPath ? `Imagem gerada: ${savedPath}` : `Imagem gerada (${item.status || 'ok'})`,
    images: imagesFor(inline, savedPath ? { path: savedPath } : null, makeThumb, cwd),
  };
}

// Before imageGeneration was mapped, the Codex exec output still named its saved PNG.
function legacyExecImagePath(output) {
  const match = /^Generated images are saved to (.+) as (.+\.png) by default\.\r?$/m.exec(output);
  if (!match) return null;
  const [, folder, file] = match;
  const paths = path.win32.isAbsolute(file) && !path.posix.isAbsolute(file) ? path.win32 : path.posix;
  return paths.dirname(file) === folder && paths.basename(paths.dirname(folder)) === 'generated_images' ? file : null;
}

function recoverGeneratedImages(items) {
  let changed = false;
  function recover(part) {
    if (part?.type !== 'tool') return;
    if (part.done && !part.isError && !part.interrupted && !part.images?.length && typeof part.output === 'string') {
      const savedPath = part.name === 'exec'
        ? legacyExecImagePath(part.output)
        : part.name === 'ImageGeneration' ? /^Imagem gerada: (.+)$/.exec(part.output)?.[1] : null;
      if (savedPath && (path.isAbsolute(savedPath) || path.win32.isAbsolute(savedPath)) && fs.existsSync(savedPath)) {
        const images = imagesFor(null, { path: savedPath });
        if (images) {
          part.images = images;
          changed = true;
        }
      }
    }
    for (const child of part.children || []) recover(child);
  }
  for (const item of items || []) for (const part of item.parts || []) recover(part);
  return changed;
}

module.exports = { imageGenerationResult, recoverGeneratedImages };
