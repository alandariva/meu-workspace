// The .md preview of the file editor (src/renderer/src/lib/md-preview.js).
import assert from 'node:assert';
const { isMarkdownFile, folderOf, splitFrontmatter, slugify, rehypeHeadingIds, isRemotePath, localTarget } =
  await import('../src/renderer/src/lib/md-preview.js');

let passed = 0;
const test = (name, fn) => { try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; } };

test('which files have a preview', () => {
  assert.ok(isMarkdownFile('a/README.md') && isMarkdownFile('X.MARKDOWN'));
  assert.ok(!isMarkdownFile('a.mdx') && !isMarkdownFile('md') && !isMarkdownFile('a.md.bak'));
});
test('folder of a file keeps the separator', () => {
  assert.equal(folderOf('E:\\a.md'), 'E:\\');
  assert.equal(folderOf('/home/x/docs/a.md'), '/home/x/docs/');
});
test('frontmatter: fields, nested lines and quotes', () => {
  const r = splitFrontmatter('\u{FEFF}---\r\nname: x\r\ndescription: "a: b"\r\nmetadata:\r\n  type: user\r\ntags:\r\n- um\r\n---\r\n# Título\r\n');
  assert.deepStrictEqual(r.fields, [['name', 'x'], ['description', 'a: b'], ['metadata', 'type: user'], ['tags', '- um']]);
  assert.equal(r.body, '# Título\r\n');
});
test('a rule opening the document is not frontmatter', () => {
  for (const t of ['---\n\nUm texto.\n\n---\nfim', '---\n# só um título\n---\n', 'texto\n---\na: 1\n---\n', '---\na: 1\n']) {
    assert.deepStrictEqual(splitFrontmatter(t), { fields: [], body: t });
  }
});
test('anchors follow GitHub', () => {
  assert.equal(slugify('Como usar (v2)?'), 'como-usar-v2');
  assert.equal(slugify('Configurações → Atalhos'), 'configurações--atalhos');
  const h = (t) => ({ type: 'element', tagName: 'h2', properties: {}, children: [{ type: 'element', tagName: 'code', children: [{ type: 'text', value: t }] }] });
  const tree = { type: 'root', children: [h('A b'), h('A b'), h('A b-1')] };
  rehypeHeadingIds()(tree);
  assert.deepStrictEqual(tree.children.map((c) => c.properties.id), ['mdh-a-b', 'mdh-a-b-1', 'mdh-a-b-1-1']);
});
test('local targets', () => {
  assert.deepStrictEqual(localTarget('guia%20um.md#secao'), { path: 'guia um.md', line: null });
  assert.deepStrictEqual(localTarget('../src/a.ts#L12'), { path: '../src/a.ts', line: 12 });
  assert.deepStrictEqual(localTarget('src/a.ts:7'), { path: 'src/a.ts', line: 7 });
  assert.deepStrictEqual(localTarget('img/x.png?raw=true'), { path: 'img/x.png', line: null });
  assert.deepStrictEqual(localTarget('C:%5Cx%5Ca.md'), { path: 'C:\\x\\a.md', line: null });
  assert.deepStrictEqual(localTarget('file:///C:/x/a.md'), { path: 'file:///C:/x/a.md', line: null });
});
test('web, anchors and other schemes are not files', () => {
  for (const h of ['https://x.com/a.md', 'mailto:a@b.c', '#secao', '', 'javascript:alert(1)']) assert.equal(localTarget(h), null, h);
});
test('network paths are never looked up', () => {
  for (const h of ['//host/a.png', '\\\\host\\share\\a.png', '%5C%5Chost%5Ca.png', '%2F%2Fhost/a.png', 'file://host/a.png', 'file:////host/a.png', 'file:///%5C%5Chost/a']) {
    assert.equal(localTarget(h), null, h);
  }
  assert.ok(isRemotePath('\\\\host\\share') && !isRemotePath('/etc/hosts') && !isRemotePath('C:\\x') && !isRemotePath('file:///C:/x'));
});

console.log(`\n${passed} testes ok`);
