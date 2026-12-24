'use strict';
// Closing the window: unsaved edits are asked about, and a renderer that hangs never holds it.
// Run: node test/close-guard.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { guardClose, unsavedMessage } = require('../src/main/close-guard');

function setup(options) {
  const w = new EventEmitter();
  const calls = [];
  w.closed = false;
  w.webContents = { isCrashed: () => !!options.crashed };
  w.isDestroyed = () => w.closed;
  w.close = () => {
    let prevented = false;
    w.emit('close', { preventDefault: () => { prevented = true; } });
    if (!prevented) w.closed = true;
  };
  guardClose(w, {
    unsaved: async () => options.names || [],
    confirm: async (names) => { calls.push(['confirm', names]); return options.answers.shift(); },
    drain: async () => { calls.push(['drain']); },
    onKeep: () => calls.push(['keep']),
    askMs: 20,
    drainMs: 20,
    ...options.over,
  });
  return { w, calls };
}
const settle = () => new Promise((r) => setTimeout(r, 100));

test('nothing unsaved: drains and closes without asking', async () => {
  const { w, calls } = setup({});
  w.close();
  assert.equal(w.closed, false);
  w.close(); // a second click while it drains
  await settle();
  assert.equal(w.closed, true);
  assert.deepEqual(calls, [['drain']]);
});

test('unsaved edits: "voltar" keeps the window, and the next try asks again', async () => {
  const { w, calls } = setup({ names: ['a.ts'], answers: [false, true] });
  w.close();
  await settle();
  assert.equal(w.closed, false);
  assert.deepEqual(calls, [['confirm', ['a.ts']], ['keep']]);
  w.close();
  await settle();
  assert.equal(w.closed, true);
  assert.deepEqual(calls.slice(2), [['confirm', ['a.ts']], ['drain']]);
});

test('a renderer that hangs, fails or crashed does not hold the window', async () => {
  const never = () => new Promise(() => {});
  for (const over of [{ unsaved: never, drain: never }, { unsaved: async () => { throw new Error('x'); }, drain: async () => { throw new Error('y'); } }]) {
    const { w } = setup({ over });
    w.close();
    await settle();
    assert.equal(w.closed, true);
  }
  const { w } = setup({ crashed: true });
  w.close();
  assert.equal(w.closed, true);
});

test('the question lists at most 10 names', () => {
  const m = unsavedMessage(Array.from({ length: 12 }, (_, i) => `f${i}`));
  assert.match(m.detail, /f9\ne mais 2/);
  assert.equal(m.buttons[m.cancelId], 'Voltar ao app');
});
