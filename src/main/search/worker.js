'use strict';
// The conversation search runs in its own thread: parsing gigabytes of history and writing
// SQLite are synchronous work that must not stall the sessions streaming in the main process.

const { parentPort, workerData } = require('worker_threads');
const { SearchIndex } = require('./index-db');
const { SearchIndexer } = require('./indexer');

const index = new SearchIndex(workerData.dbFile);
const indexer = new SearchIndexer({
  index,
  userData: workerData.userData,
  onStatus: (status) => parentPort.postMessage({ event: 'status', status }),
});

const handlers = {
  // Starts a pass and answers at once: progress arrives as 'status' events.
  sync: (args) => { indexer.sync(args); return indexer.status(); },
  status: () => indexer.status(),
  refresh: ({ sessionId }) => indexer.indexSession(sessionId),
  search: (args) => index.search(args),
  describe: ({ key, codexPath }) => indexer.describe(key, { codexPath }),
  close: () => { indexer.close(); index.close(); return true; },
};

parentPort.on('message', async ({ id, type, args }) => {
  try {
    parentPort.postMessage({ id, ok: true, result: await handlers[type](args || {}) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
});
