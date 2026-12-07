'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PREVIEW_LIMIT = 4000;
const validId = (id) => typeof id === 'string' && /^[\w-]+$/.test(id);
const transcriptFile = (dir, id) => path.join(dir, 'sessions', `${id}.json`);
const metadataFile = (dir, id) => path.join(dir, 'session-meta', `${id}.json`);
const detailsFile = (dir, id) => path.join(dir, 'tool-details', `${id}.sqlite`);
const parseFile = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
};

/** Keep a bounded preview in the transcript. Queue the full result separately. */
function separateResult(output, structured, keepDetails) {
  const length = typeof output === 'string' ? output.length : 0;
  if (length <= PREVIEW_LIMIT && structured == null) return null;
  const result = { output: (output || '').slice(0, PREVIEW_LIMIT), outputLength: length };
  if (keepDetails) {
    result.detailId = randomUUID();
    keepDetails(result.detailId, { output: length > PREVIEW_LIMIT ? output : undefined, structured });
  } else {
    result.detailsRemoved = true;
  }
  return result;
}

/** Migrate inline results from old snapshots, including nested tool calls. */
function separateItems(items, keepDetails, onChange) {
  let changed = false;
  function walk(part) {
    if (part?.type !== 'tool') return;
    if (part.done) {
      if (!keepDetails && part.detailId) {
        delete part.detailId;
        part.detailsRemoved = true;
        changed = true;
      } else if (!part.detailId && !part.detailsRemoved) {
        const result = separateResult(part.output || part.liveOutput, part.structured, keepDetails);
        if (result) {
          Object.assign(part, result);
          delete part.structured;
          onChange?.(part, result);
          changed = true;
        }
      }
      if (part.liveOutput && (part.output || part.detailId)) {
        delete part.liveOutput;
        changed = true;
      }
    }
    for (const child of part.children || []) walk(child);
  }
  for (const item of items || []) for (const part of item?.parts || []) walk(part);
  return changed;
}

function saveDetails(file, entries) {
  if (!entries.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec('CREATE TABLE IF NOT EXISTS result (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    const insert = db.prepare('INSERT OR REPLACE INTO result VALUES (?, ?)');
    db.exec('BEGIN');
    for (const [id, body] of entries) insert.run(id, JSON.stringify(body));
    db.exec('COMMIT');
  } finally { db.close(); }
}

function withDetails(file, fn) {
  let db;
  try {
    if (!fs.existsSync(file)) return fn(() => null);
    db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    const select = db.prepare('SELECT body FROM result WHERE id = ?');
    return fn((id) => {
      const row = select.get(id);
      return row ? JSON.parse(row.body) : null;
    }, db);
  } finally { db?.close(); }
}

module.exports = { validId, transcriptFile, metadataFile, detailsFile, parseFile, separateResult, separateItems, saveDetails, withDetails };
