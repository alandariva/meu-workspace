// Unsent composer text survives a restart (src/renderer/src/lib/drafts.ts).
// Run: node --no-warnings test/drafts.test.mjs
import assert from 'node:assert/strict';
import { continuationDraft } from '../src/renderer/src/lib/continuation.ts';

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

await check('continuation drafts contain only chat text and keep the conversation order', () => {
  const items = [
    { type: 'user', text: 'Primeiro pedido', attachments: [{ path: 'anexo.png' }] },
    { type: 'assistant', parts: [
      { type: 'thinking', text: 'raciocínio interno' },
      { type: 'tool', output: 'resultado da ferramenta' },
      { type: 'text', text: 'Primeira resposta' },
    ] },
    { type: 'notice', text: 'aviso interno' },
    { type: 'user', text: 'Pedido mais recente' },
  ];
  const draft = continuationDraft(items);
  assert.match(draft, /Usuário:\nPrimeiro pedido\n\nAgente anterior:\nPrimeira resposta\n\nUsuário:\nPedido mais recente$/);
  assert.doesNotMatch(draft, /anexo\.png|raciocínio interno|resultado da ferramenta|aviso interno/);
  assert.equal(continuationDraft([{ type: 'user', text: '' }]), null);
});

await check('continuation marks omitted history and keeps the latest text within budget', () => {
  const old = { type: 'user', text: 'antigo'.repeat(3_000) };
  const recent = { type: 'user', text: 'Pedido mais recente' };
  const draft = continuationDraft([old, recent]);
  assert.match(draft, /Parte do histórico foi omitida/);
  assert.match(draft, /Pedido mais recente$/);
  assert.doesNotMatch(draft, /antigo/);

  const large = continuationDraft([{ type: 'user', text: old.text + 'Trecho final' }]);
  assert.match(large, /Usuário:\n\[…\]\n/);
  assert.match(large, /Trecho final$/);
  assert.ok(large.length < 16_300);
});

console.log(`\n${passed} verificações`);
