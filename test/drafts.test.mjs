// Unsent composer text survives a restart (src/renderer/src/lib/drafts.ts).
// Run: node --no-warnings test/drafts.test.mjs
import assert from 'node:assert/strict';

const saved = new Map();
let full = false;
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k) => (saved.has(k) ? saved.get(k) : null),
    setItem: (k, v) => { if (full) throw new Error('QuotaExceededError'); saved.set(k, String(v)); },
    removeItem: (k) => { saved.delete(k); },
  },
});

// Each load is a new run of the app: empty memory, same storage.
let run = 0;
const start = async () => (await import(`../src/renderer/src/lib/drafts.ts?run=${++run}`)).drafts;

let passed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
};

await check('typed text is there after a restart; sent or cleared text is not', async () => {
  const a = await start();
  a.set('s1', 'rascunho\ncom duas linhas');
  a.set('s2', 'outro');
  a.set('s3', 'apagado');
  a.set('s3', '');
  a.delete('s2');
  const b = await start();
  assert.equal(b.get('s1'), 'rascunho\ncom duas linhas');
  assert.equal(b.get('s2'), undefined);
  assert.equal(b.get('s3'), undefined);
});

await check('full storage: the draft lasts for the run and no stale one comes back', async () => {
  const a = await start();
  a.set('s4', 'versão antiga');
  full = true;
  a.set('s4', 'versão nova');
  full = false;
  assert.equal(a.get('s4'), 'versão nova');
  assert.equal((await start()).get('s4'), undefined);
});

console.log(`\n${passed} verificações`);
