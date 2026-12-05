'use strict';
// fs-service.createFile ("Novo arquivo" in the "Arquivos" panel).
// Run: node test/fs-service.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFile, trash, countEntries } = require('../src/main/fs-service');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-fs-'));
  await test('creates an empty file', async () => {
    const r = await createFile(tmp, 'a.txt');
    assert.strictEqual(r.path, path.join(tmp, 'a.txt'));
    assert.strictEqual(fs.readFileSync(r.path, 'utf8'), '');
  });
  await test('creates missing subfolders', async () => {
    const r = await createFile(tmp, 'src/deep/b.ts');
    assert.strictEqual(r.path, path.join(tmp, 'src', 'deep', 'b.ts'));
    assert.ok(fs.existsSync(r.path));
  });
  await test('never overwrites', async () => {
    fs.writeFileSync(path.join(tmp, 'keep.txt'), 'x');
    await assert.rejects(createFile(tmp, 'keep.txt'), /Já existe/);
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'keep.txt'), 'utf8'), 'x');
    await assert.rejects(createFile(tmp, 'src'), /Já existe/);
  });
  await test('stays inside the folder', async () => {
    await assert.rejects(createFile(tmp, '../fora.txt'), /\.\./);
    await assert.rejects(createFile(tmp, path.join(os.tmpdir(), 'x.txt')), /relativo/);
    await assert.rejects(createFile(tmp, '   '), /Informe/);
    await assert.rejects(createFile(tmp, 'pasta/'), /barra/);
  });
  await test('missing folder', async () => {
    await assert.rejects(createFile(path.join(tmp, 'nada'), 'a.txt'), /não encontrada/);
  });
  await test('countEntries: files and folders at any depth, with a limit', async () => {
    assert.deepStrictEqual(await countEntries(tmp), { files: 3, dirs: 2, truncated: false });
    assert.deepStrictEqual(await countEntries(tmp, 2), { files: 2, dirs: 0, truncated: true });
  });
  await test('trash: hands the existing path to trashItem', async () => {
    const seen = [];
    const r = await trash(path.join(tmp, 'src'), async (f) => { seen.push(f); });
    assert.deepStrictEqual(seen, [path.join(tmp, 'src')]);
    assert.strictEqual(r.dir, true);
    await assert.rejects(trash(path.join(tmp, 'nada'), async () => {}), /Não encontrado/);
    await assert.rejects(trash('rel/x.txt', async () => {}), /inválido/);
    await assert.rejects(trash(path.parse(tmp).root, async () => {}), /raiz/);
    await assert.rejects(trash(path.join(tmp, 'a.txt'), async () => { throw new Error('boom'); }), /Lixeira: boom/);
  });
  if (process.platform === 'win32') {
    await test('Windows names', async () => {
      await assert.rejects(createFile(tmp, 'a?.txt'), /Windows/);
      await assert.rejects(createFile(tmp, 'con.txt'), /Windows/);
    });
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nfs-service: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
