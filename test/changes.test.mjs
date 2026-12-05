// How uncommitted changes are shown (src/renderer/src/lib/changes.ts).
import assert from 'node:assert/strict';
import { absPath, buildChanges, citePath, isGenerated, sizeBar } from '../src/renderer/src/lib/changes.ts';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
};
const file = (path, added = 1, deleted = 0, status = 'modified', extra = {}) => ({ path, added, deleted, status, binary: false, ...extra });
const status = (files, prefix = '') => ({ repo: true, root: 'C:\\p\\app', prefix, worktree: null, branch: 'main', detached: false, unborn: false, files, omitted: 0 });

console.log('changes');
const all = status([
  file('src/b/small.js', 1), file('src/b/big.js', 40, 8), file('README.md', 2), file('src/a/x.js', 3),
  file('package-lock.json', 900, 400), file('dist/app.js', 50), file('src/a/clash.js', 5, 5, 'conflict'),
]);

test('conflicts apart, folders in order, biggest file first', () => {
  const v = buildChanges(all, false);
  assert.deepEqual(v.conflicts.map((f) => f.path), ['src/a/clash.js']);
  assert.deepEqual(v.groups.map((g) => g.dir), ['', 'src/a', 'src/b']);
  assert.deepEqual(v.groups[2].files.map((f) => f.name), ['big.js', 'small.js']);
});
test('generated files stay out of the totals and come last', () => {
  const v = buildChanges(all, false);
  assert.deepEqual(v.generated.map((f) => f.path), ['package-lock.json', 'dist/app.js']);
  assert.deepEqual(v.totals, { files: 5, added: 51, deleted: 13 });
  assert.deepEqual(v.counts, { conflict: 1, modified: 4, new: 0, deleted: 0, renamed: 0 });
  assert.equal(v.order.length, 7);
  assert.equal(v.order[0].path, 'src/a/clash.js');
  assert.equal(v.order.at(-1).path, 'dist/app.js');
});
test('isGenerated looks at folders and lock files, not at look-alikes', () => {
  assert.ok(isGenerated('a/node_modules/x/index.js') && isGenerated('yarn.lock') && isGenerated('web/app.min.js'));
  assert.ok(!isGenerated('src/distance.js') && !isGenerated('docs/build.md') && !isGenerated('build'));
});
test('a session in a subfolder sees only its folder, unless the whole repository is asked', () => {
  const st = status([file('api/src/x.js'), file('web/y.js'), file('web/moved.js', 0, 0, 'renamed', { from: 'api/moved.js' })], 'api/');
  const v = buildChanges(st, false);
  assert.deepEqual(v.order.map((f) => f.path).sort(), ['api/src/x.js', 'web/moved.js']);
  assert.equal(v.groups.find((g) => g.dir === 'src').files[0].name, 'x.js');
  assert.equal(v.outside, 1);
  assert.equal(buildChanges(st, true).outside, 0);
  assert.equal(citePath(st, 'api/src/x.js'), 'src/x.js');
  assert.equal(citePath(st, 'web/y.js'), 'C:/p/app/web/y.js');
});
test('size bar: always five squares, both colors when both happened', () => {
  for (const [a, d, l] of [[0, 0, 10], [1, 0, 1000], [500, 500, 1000], [1, 999, 1000], [999, 1, 1000], [3, 3, 3]]) {
    const b = sizeBar(a, d, l);
    assert.equal(b.add + b.del + b.empty, 5);
    assert.ok(b.add >= 0 && b.del >= 0 && b.empty >= 0, JSON.stringify(b));
    if (a) assert.ok(b.add > 0);
  }
  assert.deepEqual(sizeBar(1000, 0, 1000), { add: 5, del: 0, empty: 0 });
  assert.ok(sizeBar(999, 1, 1000).del > 0);
});
test('absolute paths follow the separator of the repository root', () => {
  assert.equal(absPath('C:\\p\\app', 'src/x.js'), 'C:\\p\\app\\src\\x.js');
  assert.equal(absPath('/home/u/app', 'src/x.js'), '/home/u/app/src/x.js');
});

console.log(`${passed} passed`);
