// Keyboard shortcuts (src/renderer/src/lib/keybindings.ts): reading chords from key events,
// normalizing, validating, resolving the user's overrides and finding clashes; plus the message
// style preference. Run: node --no-warnings test/keybindings.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  COMMANDS, COMMAND_BY_ID, CATEGORIES, chordFromEvent, normalizeChord, chordKeys, chordLabel, resolveBindings, toOverrides,
  isDefault, conflictsWith, findConflicts, validateChord, scopesOverlap,
} from '../src/renderer/src/lib/keybindings.ts';
import { DEFAULT_MESSAGE_STYLE, MESSAGE_STYLES, messageStyle } from '../src/renderer/src/lib/message-style.ts';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
};
const key = (key, opts = {}) => ({ key, code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...opts });

test('every command is well formed and its defaults are valid, canonical and free of clashes', () => {
  const ids = COMMANDS.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, 'ids repetidos');
  const categories = new Set(CATEGORIES.map((c) => c.id));
  for (const c of COMMANDS) {
    assert.ok(categories.has(c.category), `${c.id}: categoria ${c.category}`);
    assert.ok(c.label.trim(), `${c.id}: sem nome`);
    for (const chord of c.defaults) {
      assert.equal(normalizeChord(chord), chord, `${c.id}: ${chord} não está na forma canônica`);
      assert.equal(validateChord(c.id, chord), null, `${c.id}: ${chord} não passa na validação`);
    }
  }
  assert.deepEqual(findConflicts(resolveBindings(undefined)), []);
});

test('chords come from key events: modifiers in a fixed order, ⌘ as Ctrl, letters in upper case', () => {
  assert.equal(chordFromEvent(key('k', { ctrlKey: true })), 'Ctrl+K');
  assert.equal(chordFromEvent(key('k', { metaKey: true })), 'Ctrl+K');
  assert.equal(chordFromEvent(key('F', { ctrlKey: true, shiftKey: true })), 'Ctrl+Shift+F');
  assert.equal(chordFromEvent(key('x', { altKey: true, shiftKey: true, ctrlKey: true })), 'Ctrl+Alt+Shift+X');
  assert.equal(chordFromEvent(key('Enter', { ctrlKey: true })), 'Ctrl+Enter');
  assert.equal(chordFromEvent(key('Escape')), 'Escape');
  assert.equal(chordFromEvent(key(',', { ctrlKey: true })), 'Ctrl+,');
  assert.equal(chordFromEvent(key(' ', { ctrlKey: true, code: 'Space' })), 'Ctrl+Space');
  assert.equal(chordFromEvent(key('+', { ctrlKey: true })), 'Ctrl+Plus');
  assert.equal(chordFromEvent(key('F5')), 'F5');
});

test('a lone modifier is not a chord yet', () => {
  for (const k of ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock']) assert.equal(chordFromEvent(key(k, { ctrlKey: true })), null);
});

test('keys whose character changes with the layout or Shift are read by position', () => {
  // Shift+1 types "!", but the chord is still Ctrl+Shift+1.
  assert.equal(chordFromEvent(key('!', { code: 'Digit1', ctrlKey: true, shiftKey: true })), 'Ctrl+Shift+1');
  // A Cyrillic layout: the K key types "л".
  assert.equal(chordFromEvent(key('л', { code: 'KeyK', ctrlKey: true })), 'Ctrl+K');
  // A dead key (` on the Brazilian ABNT2 layout) is read from its code.
  assert.equal(chordFromEvent(key('Dead', { code: 'Backquote', ctrlKey: true })), 'Ctrl+`');
  assert.equal(chordFromEvent(key('Dead', { code: 'Quote', ctrlKey: true })), "Ctrl+'");
  assert.equal(chordFromEvent(key('Unidentified', { code: 'NoSuchKey', ctrlKey: true })), null);
});

test('chords written by hand are normalized, invalid ones rejected', () => {
  assert.equal(normalizeChord('shift+ctrl+f'), 'Ctrl+Shift+F');
  assert.equal(normalizeChord(' Cmd + k '), 'Ctrl+K');
  assert.equal(normalizeChord('ctrl+esc'), 'Ctrl+Escape');
  assert.equal(normalizeChord('Ctrl++'), 'Ctrl+Plus');
  assert.equal(normalizeChord('alt+up'), 'Alt+ArrowUp');
  assert.equal(normalizeChord('f12'), 'F12');
  for (const bad of ['', 'Ctrl', 'Ctrl+A+B', 'Ctrl+Ctrl+A', 'Ctrl+Banana', null, 42, 'Ctrl+']) assert.equal(normalizeChord(bad), null, String(bad));
});

test('chords are shown as key caps, with symbols on macOS', () => {
  assert.deepEqual(chordKeys('Ctrl+Shift+F'), ['Ctrl', 'Shift', 'F']);
  assert.deepEqual(chordKeys('Escape'), ['Esc']);
  assert.deepEqual(chordKeys('Ctrl+Plus'), ['Ctrl', '+']);
  assert.equal(chordLabel('Ctrl+Alt+ArrowUp'), 'Ctrl+Alt+↑');
  assert.equal(chordLabel('Ctrl+Shift+F', true), '⌘⇧F');
});

test('overrides replace the defaults; invalid entries and unknown commands are ignored', () => {
  const b = resolveBindings({ 'palette.toggle': ['ctrl+p', 'nonsense', 'Ctrl+P'], 'tab.close': [], 'no.such': ['Ctrl+Q'], 'session.new': 'Ctrl+M' });
  assert.deepEqual(b['palette.toggle'], ['Ctrl+P']);
  assert.deepEqual(b['tab.close'], []); // turned off
  assert.deepEqual(b['session.new'], ['Ctrl+N']); // not a list: default
  assert.equal(b['no.such'], undefined);
  for (const garbage of [undefined, null, 'x', 3, []]) assert.deepEqual(resolveBindings(garbage), resolveBindings({}));
});

test('only what differs from the defaults is saved', () => {
  const b = { ...resolveBindings(undefined), 'layout.sidebar': ['Ctrl+Alt+B'], 'tab.close': [] };
  assert.deepEqual(toOverrides(b), { 'layout.sidebar': ['Ctrl+Alt+B'], 'tab.close': [] });
  assert.deepEqual(resolveBindings(toOverrides(b)), b);
  assert.deepEqual(toOverrides(resolveBindings(undefined)), {});
  assert.ok(isDefault('drawer.terminal', ['Ctrl+`', "Ctrl+'"]));
  assert.ok(!isDefault('drawer.terminal', ["Ctrl+'"]));
});

test('clashes: global shortcuts clash with every scope; the others only within their own', () => {
  const b = resolveBindings(undefined);
  assert.ok(scopesOverlap('global', 'composer') && scopesOverlap('editor', 'global') && !scopesOverlap('editor', 'composer'));
  assert.deepEqual(conflictsWith(b, 'session.new', 'Ctrl+K').map((c) => c.id), ['palette.toggle']);
  assert.deepEqual(conflictsWith(b, 'editor.save', 'Ctrl+Enter'), []); // composer vs editor
  assert.deepEqual(conflictsWith(b, 'session.new', 'Ctrl+Enter').map((c) => c.id), ['composer.steer']);
  const clash = findConflicts({ ...b, 'layout.sidebar': ['Ctrl+K'] });
  assert.deepEqual(clash, [{ chord: 'Ctrl+K', ids: ['palette.toggle', 'layout.sidebar'] }]);
});

test('validation keeps typing, copy/paste and the window keys working', () => {
  assert.match(validateChord('session.new', 'K'), /Ctrl ou Alt/);
  assert.match(validateChord('session.new', 'Shift+K'), /Ctrl ou Alt/);
  assert.match(validateChord('session.new', 'Enter'), /atrapalharia/);
  assert.match(validateChord('session.new', 'Ctrl+C'), /copiar/);
  assert.match(validateChord('editor.save', 'Ctrl+Z'), /desfazer/);
  assert.match(validateChord('session.new', 'Alt+F4'), /fechar a janela/);
  assert.match(validateChord('terminal.copy', 'Ctrl+V'), /terminal/);
  assert.match(validateChord('composer.send', 'K'), /caixa de mensagem/);
  assert.equal(validateChord('composer.send', 'Shift+Enter'), null);
  assert.equal(validateChord('composer.steer', 'Alt+Enter'), null);
  assert.equal(validateChord('turn.interrupt', 'Escape'), null);
  assert.equal(validateChord('session.new', 'F2'), null);
  assert.equal(validateChord('session.new', 'Ctrl+Alt+N'), null);
  assert.equal(validateChord('terminal.copy', 'Ctrl+Insert'), null);
  assert.ok(validateChord('no.such', 'Ctrl+K'));
  assert.ok(validateChord('session.new', 'Ctrl+'));
});

test('every global command has a handler, and nothing else does', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'features', 'shortcuts', 'global-shortcuts.ts'), 'utf8');
  const block = src.slice(src.indexOf('GLOBAL_HANDLERS'), src.indexOf('};', src.indexOf('GLOBAL_HANDLERS')));
  const handled = [...block.matchAll(/^ {2}'([\w.]+)':/gm)].map((m) => m[1]).sort();
  assert.deepEqual(handled, COMMANDS.filter((c) => c.scope === 'global').map((c) => c.id).sort());
  assert.ok(COMMAND_BY_ID.get('palette.toggle').inTerminal);
});

test('message style: bubble by default, unknown values fall back to it', () => {
  assert.equal(DEFAULT_MESSAGE_STYLE, 'bubble');
  assert.deepEqual(MESSAGE_STYLES.map((s) => s.id), ['bubble', 'bar']);
  for (const v of [undefined, null, '', 'card', 1]) assert.equal(messageStyle(v), 'bubble');
  assert.equal(messageStyle('bar'), 'bar');
});

console.log(`${passed} testes passaram`);
