// The transcript following the bottom while content streams (src/renderer/src/lib/stick.ts).
import assert from 'node:assert/strict';
import { onScrolled, onWheeled } from '../src/renderer/src/lib/stick.ts';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
};
const scrolled = (stick, top, lastTop, dist, { held = false, down = false } = {}) => onScrolled(stick, { top, lastTop, dist, held, down });
const wheeled = (stick, deltaY, { top = 500, dist = 0, inner = false } = {}) => onWheeled(stick, { deltaY, top, dist, inner });

console.log('stick');
test('a wheel up releases, and the first small scroll steps near the end do not take it back', () => {
  let s = wheeled(true, -100);
  assert.equal(s, false);
  for (let top = 988, last = 1000; top > 940; last = top, top -= 12) s = scrolled(s, top, last, 1000 - top);
  assert.equal(s, false);
});
test('scrolling down to the end follows again; down but far from it does not', () => {
  assert.equal(scrolled(false, 700, 600, 300, { down: true }), false);
  assert.equal(scrolled(false, 970, 900, 30, { down: true }), true);
  assert.equal(scrolled(false, 970, 900, 30, { held: true }), true);
  // net downward move in a frame where the user was going up (new content followed first)
  assert.equal(scrolled(false, 1008, 1000, 12), false);
  assert.equal(wheeled(false, 100, { dist: 0 }), true);
  assert.equal(wheeled(false, 100, { dist: 200 }), false);
});
test('moves made by the list itself change nothing; a held pointer moving up releases', () => {
  assert.equal(scrolled(true, 900, 1000, 100), true);
  assert.equal(scrolled(true, 990, 1000, 10, { held: true }), false);
  assert.equal(scrolled(false, 1000, 1000, 0), false);
});
test('a wheel taken by an inner scroll box, or with nothing above, keeps following', () => {
  assert.equal(wheeled(true, -100, { inner: true }), true);
  assert.equal(wheeled(true, -100, { top: 0 }), true);
});

console.log(`${passed} passed`);
