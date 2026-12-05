// Paths of files written in the chat (src/renderer/src/lib/file-refs.js).
import assert from 'node:assert';
const { splitLocation, looksLikePath, findPathsInText, remarkFileRefs } = await import('../src/renderer/src/lib/file-refs.js');

let passed = 0;
const test = (name, fn) => { try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; } };
const raws = (t) => findPathsInText(t).map((h) => h.raw);

console.log('splitLocation');
test('line and column', () => assert.deepStrictEqual(splitLocation('src/a.ts:12:3'), { path: 'src/a.ts', line: 12 }));
test('github range', () => assert.deepStrictEqual(splitLocation('a.ts#L5-L9'), { path: 'a.ts', line: 5 }));
test('drive letter is not a line', () => assert.deepStrictEqual(splitLocation('C:\\x\\a.ts'), { path: 'C:\\x\\a.ts', line: null }));

console.log('looksLikePath');
for (const p of ['package.json', 'src/main/fs-service.js', 'src/main/fs-service.js:12', 'E:\\projetos\\meu workspace\\a.png', './x', '../a/b', '/etc/hosts', '.gitignore', 'relatório.md', 'file:///C:/x/a.txt', '~/notas/a.md', 'src/main']) {
  test(`yes: ${p}`, () => assert.ok(looksLikePath(p)));
}
for (const p of ['https://x.com/a.js', 'npm run build', 'a = b.c', '1.5', '/loop', 'foo()', '..', 'x', 'src/a b.ts', '$HOME/a.txt']) {
  test(`no: ${p}`, () => assert.ok(!looksLikePath(p)));
}

console.log('findPathsInText');
test('relative path with line, sentence period dropped', () => assert.deepStrictEqual(raws('Veja src/main/fs-service.js:42. E também.'), ['src/main/fs-service.js:42']));
test('windows absolute path', () => assert.deepStrictEqual(raws('Salvo em E:\\projetos\\app\\shot.png agora'), ['E:\\projetos\\app\\shot.png']));
test('windows folder', () => assert.deepStrictEqual(raws('pasta E:\\projetos\\app.'), ['E:\\projetos\\app']));
test('posix absolute', () => assert.deepStrictEqual(raws('o arquivo /etc/nginx/nginx.conf foi'), ['/etc/nginx/nginx.conf']));
test('accents', () => assert.deepStrictEqual(raws('docs/relatório.md'), ['docs/relatório.md']));
test('words with a slash are not paths', () => assert.deepStrictEqual(raws('e/ou, input/output, 1/2'), []));
test('bare file names stay text', () => assert.deepStrictEqual(raws('rode o package.json'), []));
test('inside a url nothing matches', () => assert.deepStrictEqual(raws('https://github.com/a/b/blob/main/x.ts'), []));
test('two paths', () => assert.deepStrictEqual(raws('de a/b.ts para ./c/d.tsx'), ['a/b.ts', './c/d.tsx']));
test('long text is fast', () => { const t0 = Date.now(); findPathsInText('C:\\' + 'abc\\'.repeat(2000) + ' ' + 'a/'.repeat(5000)); assert.ok(Date.now() - t0 < 500); });

console.log('remarkFileRefs');
test('text paths become marked links; code and links are left alone', () => {
  const tree = { type: 'root', children: [{ type: 'paragraph', children: [
    { type: 'text', value: 'abra src/a.ts:3 e ' },
    { type: 'inlineCode', value: 'src/b.ts' },
    { type: 'link', url: 'https://x', children: [{ type: 'text', value: 'src/c.ts' }] },
  ] }] };
  remarkFileRefs()(tree);
  const kids = tree.children[0].children;
  assert.deepStrictEqual(kids.map((k) => k.type), ['text', 'link', 'text', 'inlineCode', 'link']);
  assert.strictEqual(kids[1].data.hProperties.dataMwFile, 'src/a.ts:3');
  assert.strictEqual(kids[4].children[0].value, 'src/c.ts');
  assert.strictEqual(kids[4].data, undefined);
});

console.log(`\n${passed} passed`);
