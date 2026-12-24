'use strict';
// fs-service.createFile ("Novo arquivo" in the "Arquivos" panel).
// Run: node test/fs-service.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { list, createFile, trash, countEntries, read, write, locate } = require('../src/main/fs-service');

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
  const enc = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-enc-'));
  await test('encodings: a file saved without edits keeps every byte', async () => {
    const all = Buffer.from(Array.from({ length: 255 }, (_, i) => i + 1)); // no NUL: that is a binary file
    const cases = {
      'utf8.txt': [Buffer.from('ação → ok\n'), 'utf8'],
      'bom.txt': [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('ação\n')]), 'utf8bom'],
      'ansi.txt': [all, 'windows-1252'],
      'vazio.txt': [Buffer.alloc(0), 'utf8'],
    };
    for (const [name, [bytes, encoding]] of Object.entries(cases)) {
      const f = path.join(enc, name);
      fs.writeFileSync(f, bytes);
      const r = await read(f);
      assert.strictEqual(r.encoding, encoding, name);
      assert.ok(![...r.content].some((c) => [0xfffd, 0xfeff].includes(c.codePointAt(0))), name);
      await write(f, r.content, { encoding: r.encoding, mtime: r.mtime });
      assert.ok(fs.readFileSync(f).equals(bytes), name);
    }
  });
  await test('encodings: Windows-1252 text is readable, and a character it lacks is refused', async () => {
    const f = path.join(enc, 'ansi2.txt');
    fs.writeFileSync(f, Buffer.from([0x61, 0xe7, 0xe3, 0x6f, 0x20, 0x80]));
    const r = await read(f);
    assert.strictEqual(r.content, 'ação €');
    assert.strictEqual((await write(f, 'ação →', { encoding: r.encoding })).unencodable, '→');
    assert.strictEqual(fs.readFileSync(f).length, 6);
    await write(f, 'ação →', { encoding: 'utf8' });
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'ação →');
  });
  await test('write: a file changed since it was read is left alone', async () => {
    const f = path.join(enc, 'conflito.txt');
    fs.writeFileSync(f, 'um');
    const r = await read(f);
    fs.writeFileSync(f, 'do agente');
    fs.utimesSync(f, new Date(), new Date(r.mtime + 5000));
    assert.strictEqual((await write(f, 'meu', { mtime: r.mtime })).conflict, true);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'do agente');
    const w = await write(f, 'meu');
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'meu');
    assert.ok(!(await write(f, 'meu 2', { mtime: w.mtime })).conflict);
    fs.rmSync(f); // deleted meanwhile: saving brings it back
    assert.ok(!(await write(f, 'meu 3', { mtime: w.mtime })).conflict);
  });
  await test('two saves at once from the same version: the second is told, whatever the clock says', async () => {
    const f = path.join(enc, 'juntas.txt');
    for (let i = 0; i < 25; i++) {
      fs.writeFileSync(f, 'x');
      const { mtime } = await read(f);
      const [a, b] = await Promise.all([write(f, 'um', { mtime }), write(process.platform === 'win32' ? f.toUpperCase() : f, 'dois', { mtime })]);
      assert.ok(!a.conflict);
      assert.strictEqual(b.conflict, true);
      assert.strictEqual(fs.readFileSync(f, 'utf8'), 'um');
      assert.ok(!(await write(f, 'três', { mtime: a.mtime })).conflict);
    }
    await assert.rejects(write(enc, 'x')); // a failed save does not hold the next ones
    await assert.rejects(write(enc, 'x'));
  });
  if (process.platform === 'win32') {
    await test('locate: other computers are never asked for a path', async () => {
      const real = fs.promises.stat;
      const asked = [];
      fs.promises.stat = async (p) => { asked.push(p); return { isDirectory: () => false }; };
      try {
        const remote = [String.raw`\\srv\share\a.txt`, '//srv/share/a.txt', 'file://srv/share/a.txt', String.raw`\\?\UNC\srv\share\a.txt`];
        for (const p of remote) {
          assert.strictEqual(await locate(String.raw`C:\projeto`, p), null, p);
          assert.strictEqual(await locate(String.raw`\\outro\share\x`, p), null, p);
        }
        assert.deepStrictEqual(asked, []);
        assert.ok(await locate(String.raw`\\SRV\Share\projeto`, 'src/a.txt'));
        assert.ok(await locate(String.raw`\\SRV\Share\projeto`, String.raw`\\srv\share\a.txt`));
        assert.ok(await locate(String.raw`C:\projeto`, 'a.txt'));
      } finally { fs.promises.stat = real; }
    });
  }
  fs.rmSync(enc, { recursive: true, force: true });
  await test('list: a link to a folder is a folder; a broken one is not', async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-link-'));
    fs.mkdirSync(path.join(d, 'alvo'));
    fs.writeFileSync(path.join(d, 'alvo', 'a.txt'), 'a');
    fs.mkdirSync(path.join(d, 'some'));
    fs.symlinkSync(path.join(d, 'alvo'), path.join(d, 'node_modules'), 'junction');
    fs.symlinkSync(path.join(d, 'some'), path.join(d, 'quebrado'), 'junction');
    fs.rmdirSync(path.join(d, 'some'));
    const seen = Object.fromEntries((await list(d)).map((e) => [e.name, [e.dir, e.heavy]]));
    assert.deepStrictEqual(seen, { alvo: [true, false], node_modules: [true, true], quebrado: [false, false] });
    assert.deepStrictEqual(await countEntries(path.join(d, 'node_modules')), { files: 0, dirs: 0, truncated: false, link: true });
    fs.rmSync(d, { recursive: true, force: true });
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
