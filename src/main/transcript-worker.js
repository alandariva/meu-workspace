'use strict';

const fs = require('fs');
const { parentPort, workerData: { userData } } = require('worker_threads');
const { writeFileAtomic } = require('./atomic-write');
const { recoverGeneratedImages } = require('./codex-generated-images');
const { validId, transcriptFile, metadataFile, detailsFile, parseFile, separateItems, saveDetails, withDetails } = require('./transcript-data');

function fingerprint(file) {
  try {
    const s = fs.lstatSync(file);
    if (s.isFile()) return { bytes: s.size, stamp: `${s.size}:${s.mtimeMs}:${s.ino}` };
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { bytes: 0, stamp: null };
}

function prunePlan(file, detail) {
  const before = fingerprint(file);
  const sidecar = fingerprint(detail);
  const data = before.stamp && parseFile(file);
  const changed = separateItems(data?.snapshot?.items, null);
  const replacement = changed ? JSON.stringify(data) : null;
  return { stamp: `${before.stamp}/${sidecar.stamp}`, bytes: sidecar.bytes + (changed ? Math.max(0, before.bytes - Buffer.byteLength(replacement)) : 0), replacement };
}

const handlers = {
  barrier: () => {},
  metadata: ({ metadata, meta }) => writeFileAtomic(metadata, JSON.stringify(meta)),
  load: ({ file, detail }) => {
    const data = parseFile(file);
    const entries = [];
    const recovered = data?.meta?.provider === 'codex' && recoverGeneratedImages(data.snapshot?.items);
    const separated = separateItems(data?.snapshot?.items, (ref, body) => entries.push([ref, body]));
    if (recovered || separated) {
      saveDetails(detail, entries);
      writeFileAtomic(file, JSON.stringify(data));
    }
    return data;
  },
  save: ({ file, detail, meta, patch }) => {
    const data = parseFile(file);
    if (data?.meta?.id !== meta.id) throw new Error('Transcrição indisponível.');
    if (!Number.isSafeInteger(patch.length) || patch.length < 0 || !Array.isArray(patch.changed)) throw new Error('Atualização da transcrição inválida.');
    const items = data.snapshot?.items || [];
    const entries = [];
    const compacted = [];
    items.length = patch.length;
    for (const [index, item] of patch.changed) {
      if (!Number.isInteger(index) || index < 0 || index >= items.length || !item?.id) throw new Error('Item da transcrição inválido.');
      separateItems([item], (ref, body) => entries.push([ref, body]), (part, result) => {
        compacted.push({ itemId: item.id, toolId: part.toolId, version: part.v, ...result });
      });
      items[index] = item;
    }
    if (items.includes(undefined)) throw new Error('Transcrição incompleta.');
    saveDetails(detail, entries);
    writeFileAtomic(file, JSON.stringify({ meta, snapshot: { ...patch.fields, items } }));
    return compacted;
  },
  store: ({ detail, entries }) => saveDetails(detail, entries),
  result: ({ detail, ref, imageIndex }) => withDetails(detail, (read) => {
    const result = read(ref);
    if (!result?.images) return result;
    return {
      ...result,
      images: result.images.map(({ original, ...image }, index) =>
        index === imageIndex && original ? { ...image, original } : image),
    };
  }),
  preview: ({ file, detail }) => {
    const { stamp, bytes } = prunePlan(file, detail);
    return { stamp, bytes };
  },
  prune: ({ file, detail, stamp }) => {
    const plan = prunePlan(file, detail);
    if (plan.stamp !== stamp) return null;
    const refs = withDetails(detail, (_read, db) => db?.prepare('SELECT id FROM result').all().map((row) => row.id) || []);
    if (plan.replacement) writeFileAtomic(file, plan.replacement);
    for (const suffix of ['', '-journal']) fs.rmSync(detail + suffix, { force: true });
    return { bytes: plan.bytes, refs };
  },
  remove: ({ file, metadata, detail }) => {
    for (const target of [file, metadata, detail, detail + '-journal']) fs.rmSync(target, { force: true });
  },
};

// Operations run synchronously in this worker, in message order. This also serializes
// migration, saves and pruning for each session.
parentPort.on('message', ({ seq, type, id, args }) => {
  try {
    if (!validId(id)) throw new Error('Sessão inválida.');
    const result = handlers[type]({
      ...args, file: transcriptFile(userData, id), metadata: metadataFile(userData, id), detail: detailsFile(userData, id),
    });
    parentPort.postMessage({ seq, result });
  } catch (e) {
    parentPort.postMessage({ seq, error: e.message });
  }
});
