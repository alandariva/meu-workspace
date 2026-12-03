'use strict';
// Writes the app's data files so a crash, a power cut or a full disk leaves either the old
// content or the new one, never half of a file: temporary file, flush to disk, rename.

const fs = require('fs');
const path = require('path');

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const ATTEMPTS = 6;

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

let seq = 0;

function writeFileAtomic(file, data) {
  let target = file;
  try { target = fs.realpathSync(file); } catch { /* new file */ }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let mode;
  try { mode = fs.statSync(target).mode & 0o777; } catch { /* new file: default permissions */ }
  const tmp = `${target}.${process.pid}.${++seq}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', mode);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let i = 1; ; i++) {
      // On Windows another program (antivirus, indexer) may hold the old file for a moment.
      try { fs.renameSync(tmp, target); return; } catch (e) {
        if (i >= ATTEMPTS || !BUSY.has(e.code)) throw e;
        pause(30 * i);
      }
    }
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* left behind; removed at the next start */ }
    throw e;
  }
}

/** Removes temporary files of writes that never finished (the process died in the middle). */
function removeLeftovers(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (/\.json\.\d+\.\d+\.tmp$/.test(n)) {
      try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* in use: next time */ }
    }
  }
}

module.exports = { writeFileAtomic, removeLeftovers };
