// New-session profiles (lib/profiles.ts) and the tool mode a new session asks for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  claudeCodeModeModel, cleanProfile, defaultProfile, exampleProfiles, moveProfile, profileWarnings, profilesFor, readProfiles,
  removeProfile, sameChoices, saveProfile, toolModesFor,
} from '../src/renderer/src/lib/profiles.ts';

const require = createRequire(import.meta.url);
const claudeModes = require('../src/main/tool-modes/claude.js');
const { SessionManager } = require('../src/main/session-manager.js');

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const p = (id, extra = {}) => ({ id, name: id, provider: 'claude', model: 'sonnet', effort: 'medium', permissionMode: 'auto', toolMode: 'code_only', remoteControl: false, ...extra });

console.log('profiles');

test('a stored profile takes a valid shape; what cannot be one is dropped', () => {
  assert.deepEqual(cleanProfile({ id: 'a', name: ' Low ', provider: 'claude', permissionMode: 'x', toolMode: 'hybrid' }),
    { id: 'a', name: 'Low', provider: 'claude', model: 'default', effort: 'default', permissionMode: 'ask', toolMode: 'auto', remoteControl: false });
  assert.deepEqual(cleanProfile({ id: 'g', name: 'G', provider: 'gemini', toolMode: 'direct', remoteControl: true, agentId: 'z' }),
    { id: 'g', name: 'G', provider: 'gemini', model: 'default', effort: 'default', permissionMode: 'ask' });
  for (const bad of [null, 'x', {}, { id: 'a', name: '', provider: 'claude' }, { id: 'a', name: 'n', provider: 'other' }, { id: 'a', name: 'n', provider: 'api' }]) assert.equal(cleanProfile(bad), null);
  assert.deepEqual(readProfiles(undefined), []);
  const read = readProfiles([p('a', { isDefault: true }), p('a'), p('b', { isDefault: true }), {}]);
  assert.deepEqual(read.map((x) => [x.id, !!x.isDefault]), [['a', true], ['b', false]]);
});

test('one default per CLI or API agent; saving keeps the place', () => {
  let list = [];
  list = saveProfile(list, p('low', { isDefault: true }));
  list = saveProfile(list, p('mid'));
  list = saveProfile(list, p('cx', { provider: 'codex', isDefault: true }));
  list = saveProfile(list, p('api1', { provider: 'api', agentId: '1', isDefault: true }));
  list = saveProfile(list, p('api2', { provider: 'api', agentId: '2', isDefault: true }));
  list = saveProfile(list, { ...list[1], isDefault: true, name: 'Médio' });
  assert.deepEqual(list.map((x) => x.id), ['low', 'mid', 'cx', 'api1', 'api2']);
  assert.deepEqual(list.filter((x) => x.isDefault).map((x) => x.id), ['mid', 'cx', 'api1', 'api2']);
  assert.equal(defaultProfile(list, 'claude').name, 'Médio');
  assert.equal(defaultProfile(list, 'api', '2').id, 'api2');
  assert.equal(defaultProfile(list, 'gemini'), null);
  assert.deepEqual(profilesFor(list, 'api', '1').map((x) => x.id), ['api1']);
  assert.deepEqual(removeProfile(list, 'mid').map((x) => x.id), ['low', 'cx', 'api1', 'api2']);
});

test('the choices of a profile are compared as the dialog shows them', () => {
  const low = p('low');
  const same = { model: 'sonnet', effort: 'medium', permissionMode: 'auto', toolMode: 'code_only', remoteControl: false };
  assert.equal(sameChoices(low, same), true);
  assert.equal(sameChoices(low, { ...same, toolMode: 'direct' }), false);
  assert.equal(sameChoices(low, { ...same, remoteControl: true }), false);
  const gemini = cleanProfile(p('g', { provider: 'gemini' }));
  assert.equal(sameChoices(gemini, { ...same, toolMode: 'auto', remoteControl: true }), true);
});

test('moving a profile changes only its own agent order and keeps the default', () => {
  const list = [
    p('a', { isDefault: true }), p('api1', { provider: 'api', agentId: '1' }),
    p('b'), p('api2', { provider: 'api', agentId: '2' }), p('api3', { provider: 'api', agentId: '1' }),
  ];
  const moved = moveProfile(list, 'b', -1);
  assert.deepEqual(moved.map((x) => x.id), ['b', 'api1', 'a', 'api2', 'api3']);
  assert.equal(defaultProfile(readProfiles(moved), 'claude').id, 'a');
  assert.equal(moveProfile(moved, 'b', -1), moved);
  assert.deepEqual(moveProfile(moved, 'api1', 1).map((x) => x.id), ['b', 'api3', 'a', 'api2', 'api1']);
});

test('Claude Code Mode warnings agree with the main process on which models take it', () => {
  for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-mythos-6', 'claude-opus-5-5[1m]', 'claude-haiku-4-5-20251001', 'sonnet', 'default']) {
    assert.equal(claudeCodeModeModel(id), claudeModes.acceptedModel(id), id);
  }
  assert.equal(profileWarnings(p('x', { model: 'claude-opus-4-8' }))[0].level, 'warn');
  assert.equal(profileWarnings(p('x'))[0].level, 'info');
  assert.deepEqual(profileWarnings(p('x', { model: 'claude-opus-5-5' })), []);
  assert.equal(profileWarnings(p('x', { model: 'claude-opus-5-5', remoteControl: true })).length, 1);
  assert.deepEqual(profileWarnings(p('x', { toolMode: 'auto' })), []);
});

test('the examples are valid: Low is Sonnet/medium/automatic/Code Mode only, Médio is Opus 5.5', () => {
  let n = 0;
  const [low, mid] = readProfiles(exampleProfiles(() => String(++n)));
  assert.deepEqual([low.name, low.provider, low.model, low.effort, low.permissionMode, low.toolMode], ['Low', 'claude', 'sonnet', 'medium', 'auto', 'code_only']);
  assert.deepEqual([mid.name, mid.model, mid.effort], ['Médio', 'claude-opus-5-5', 'medium']);
  assert.ok(!low.isDefault && !mid.isDefault);
});

test('a new session takes the asked tool mode without changing the saved preference', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-profiles-'));
  try {
    const settings = { toolModes: { claude: 'direct' } };
    const sm = new SessionManager({ userData: dir, emit: () => {}, getCommandPath: (x) => x, getSettings: () => settings });
    const make = (extra) => sm.create({ provider: 'claude', cwd: dir, ...extra });
    assert.equal(make({ toolMode: 'code_only' }).toolMode, 'code_only');
    assert.equal(make({}).toolMode, 'direct');
    assert.equal(make({ toolMode: 'nope' }).toolMode, 'direct');
    assert.equal(make({ toolMode: 'auto' }).toolMode, 'auto');
    assert.equal(sm.create({ provider: 'gemini', cwd: dir, toolMode: 'code_only' }).toolMode, undefined);
    assert.deepEqual(settings, { toolModes: { claude: 'direct' } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const provider of ['claude', 'codex']) assert.ok(toolModesFor(provider).includes('code_only'));
});

console.log(`${passed} passed`);
