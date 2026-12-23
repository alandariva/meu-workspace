'use strict';
// Messages from the app to a session (SessionManager.deliver, used by the agent orchestrator) and
// the per-session queue shared with the user's send and steer. Fake providers stand in for the CLIs.
// Run: node test/session-deliver.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionManager } = require('../src/main/session-manager');
const { FakeProvider, FakeNoSteer, tick } = require('./fake-provider');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { process.exitCode = 1; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-deliver-'));
const from = { sessionId: 'coord-1', title: 'Coordenador', provider: 'claude' };

function setup() {
  FakeProvider.reset();
  const events = [];
  const userData = fs.mkdtempSync(path.join(tmp, 'u-'));
  const sm = new SessionManager({ userData, emit: (batch) => events.push(...batch), getCommandPath: () => null, providerClasses: { fake: FakeProvider, fakenosteer: FakeNoSteer, codex: FakeProvider } });
  return { sm, events };
}
const kinds = (sm, events, id, kind) => { sm.flush(); return events.filter((e) => e.sessionId === id && e.kind === kind); };

(async () => {
  console.log('entrega de mensagens do app às sessões');

  await test('Codex restarts only the confirmed turn and waits for interruption before using the new mode', async () => {
    const { sm, events } = setup();
    const { id } = sm.create({ provider: 'codex', cwd: tmp, permissionMode: 'ask' });
    await sm.send(id, 'trabalho do usuário');
    const provider = FakeProvider.of(id);
    await sm.update(id, { permissionMode: 'bypass' });
    sm.metas.get(id).delegation = { status: 'running' };
    const observedEnds = [];
    sm.eventListener = (_id, event) => { if (event.kind === 'turn.end') observedEnds.push(event.turnId); };
    const requests = [];
    provider.interrupt = async (turnId) => { requests.push(turnId); };

    assert.strictEqual(await sm.restartCodexTurn(id, 'outro-turno', 'bypass'), false);
    assert.deepStrictEqual(requests, []);
    const restart = sm.restartCodexTurn(id, 't1', 'bypass');
    await tick();
    assert.deepStrictEqual(requests, ['t1']);
    assert.strictEqual(provider.turnId, 't1');
    assert.strictEqual(kinds(sm, events, id, 'user.external').length, 0);

    provider.endTurn(null, { stopReason: 'interrupted' });
    assert.strictEqual(await restart, true);
    assert.strictEqual(provider.turnId, 't2');
    assert.strictEqual(provider.meta.permissionMode, 'bypass');
    assert.strictEqual(kinds(sm, events, id, 'user.external')[0].origin, 'permission-change');
    assert.strictEqual(kinds(sm, events, id, 'turn.end')[0].turnId, 't1');
    assert.deepStrictEqual(observedEnds, []);

    provider.turnPermissionMode = 'bypass';
    assert.strictEqual(await sm.restartCodexTurn(id, 't2', 'bypass'), false);
    assert.deepStrictEqual(requests, ['t1']);
    await sm.update(id, { permissionMode: 'plan' });
    const completed = sm.restartCodexTurn(id, 't2', 'plan');
    await tick();
    provider.endTurn(null, { stopReason: 'completed' });
    assert.strictEqual(await completed, false);
    assert.strictEqual(provider.turnId, 't2');
    assert.strictEqual(kinds(sm, events, id, 'user.external').length, 1);
    assert.deepStrictEqual(observedEnds, ['t2']);
    await sm.disposeAll();
  });

  await test('idle session: the message starts a turn (send) and shows as an agent message', async () => {
    const { sm, events } = setup();
    const { id } = sm.create({ provider: 'fake', cwd: tmp, title: 'w' });
    const r = await sm.deliver(id, 'relatório', { from });
    const p = FakeProvider.of(id);
    assert.strictEqual(r.mode, 'sent');
    assert.deepStrictEqual(p.calls.filter((c) => c[0] !== 'start'), [['send', 'relatório', false]]);
    const shown = kinds(sm, events, id, 'user.external');
    assert.strictEqual(shown.length, 1);
    assert.strictEqual(shown[0].origin, 'agent');
    assert.deepStrictEqual(shown[0].from, from);
    await sm.disposeAll();
  });

  await test('busy session: the message joins the running turn (steer), no second turn', async () => {
    const { sm, events } = setup();
    const { id } = sm.create({ provider: 'fake', cwd: tmp, title: 'w' });
    await sm.send(id, 'trabalho do usuário');
    const r = await sm.deliver(id, 'relatório', { from });
    const p = FakeProvider.of(id);
    assert.strictEqual(r.mode, 'steered');
    assert.deepStrictEqual(p.calls.filter((c) => c[0] !== 'start'), [['send', 'trabalho do usuário', false], ['steer', 'relatório']]);
    assert.strictEqual(kinds(sm, events, id, 'user.external').length, 1);
    await sm.disposeAll();
  });

  await test('steer refused: the message waits for the end of the turn, then starts the next one', async () => {
    const { sm, events } = setup();
    const { id } = sm.create({ provider: 'fake', cwd: tmp, title: 'w' });
    FakeProvider.plan[id] = { refuseSteer: true };
    await sm.send(id, 'trabalho');
    const r = await sm.deliver(id, 'relatório', { from });
    const p = FakeProvider.of(id);
    assert.strictEqual(r.mode, 'held');
    assert.strictEqual(p.calls.filter((c) => c[0] === 'send').length, 1);
    assert.strictEqual(kinds(sm, events, id, 'user.external').length, 0, 'not shown before it is delivered');
    p.endTurn('fim');
    await tick(20);
    assert.deepStrictEqual(p.calls.filter((c) => c[0] === 'send').pop(), ['send', 'relatório', false]);
    assert.strictEqual(kinds(sm, events, id, 'user.external').length, 1);
    await sm.disposeAll();
  });

  await test('provider without steer: held messages go together as one turn when the turn ends', async () => {
    const { sm, events } = setup();
    const { id } = sm.create({ provider: 'fakenosteer', cwd: tmp, title: 'w' });
    await sm.send(id, 'trabalho');
    assert.strictEqual((await sm.deliver(id, 'um', { from })).mode, 'held');
    assert.strictEqual((await sm.deliver(id, 'dois', { from })).mode, 'held');
    const p = FakeProvider.of(id);
    p.endTurn('fim');
    await tick(20);
    const sends = p.calls.filter((c) => c[0] === 'send');
    assert.strictEqual(sends.length, 2);
    assert.deepStrictEqual(sends[1], ['send', 'um\n\ndois', false]);
    assert.deepStrictEqual(kinds(sm, events, id, 'user.external').map((e) => e.text), ['um', 'dois']);
    await sm.disposeAll();
  });

  await test('a send and a delivery at the same time never start two turns', async () => {
    const { sm } = setup();
    const { id } = sm.create({ provider: 'fake', cwd: tmp, title: 'w' });
    FakeProvider.plan[id] = { startDelay: 40 }; // both arrive while the CLI is still starting
    const [, r] = await Promise.all([sm.send(id, 'do usuário'), sm.deliver(id, 'do agente', { from })]);
    const p = FakeProvider.of(id);
    assert.strictEqual(FakeProvider.instances.length, 1, 'one process');
    assert.deepStrictEqual(p.calls.filter((c) => c[0] !== 'start'), [['send', 'do usuário', false], ['steer', 'do agente']]);
    assert.strictEqual(r.mode, 'steered');
    await sm.disposeAll();
  });

  await test('a delivery and then the user\'s send: the send joins the turn the delivery started', async () => {
    const { sm } = setup();
    const { id } = sm.create({ provider: 'fake', cwd: tmp, title: 'w' });
    FakeProvider.plan[id] = { startDelay: 40 };
    await Promise.all([sm.deliver(id, 'do agente', { from }), sm.send(id, 'do usuário')]);
    const p = FakeProvider.of(id);
    const sends = p.calls.filter((c) => c[0] === 'send');
    assert.strictEqual(sends.length, 1);
    assert.ok(sends.every((c) => c[2] === false), 'provider.send never called while busy');
    assert.deepStrictEqual(p.calls.filter((c) => c[0] === 'steer'), [['steer', 'do usuário']]);
    await sm.disposeAll();
  });

  await test('stopping a session drops its held messages and tells the observer', async () => {
    const { sm } = setup();
    const { id } = sm.create({ provider: 'fakenosteer', cwd: tmp, title: 'w' });
    const seen = [];
    sm.eventListener = (sid, ev) => { if (ev.kind === 'held.dropped' || ev.kind === 'interrupt.requested') seen.push([sid, ev.kind, ev.items?.length]); };
    await sm.send(id, 'trabalho');
    await sm.deliver(id, 'relatório', { from });
    await sm.interrupt(id);
    await tick(20); // the held report started the next turn
    await sm.deliver(id, 'outro', { from });
    await sm.stop(id);
    await tick(20);
    // Stopping a busy process is also a stop of its turn by the user.
    assert.deepStrictEqual(seen, [[id, 'interrupt.requested', undefined], [id, 'held.dropped', 1], [id, 'interrupt.requested', undefined]]);
    assert.strictEqual(FakeProvider.instances.length, 1, 'the stopped process is not started again');
    await sm.disposeAll();
  });

  await test('a forked import stops forking once the copy exists, even if another event comes before its id', async () => {
    const { sm } = setup();
    const { id } = sm.createImported({ provider: 'fake', cwd: tmp, nativeId: 'original', fork: true }, { items: [] });
    await sm.send(id, 'oi');
    const p = FakeProvider.of(id);
    // Claude Code's order on system/init: the provider takes the copy's id, then reports the
    // tool mode, and only then the info event with the id.
    p.meta.forkOnResume = false;
    p.meta.nativeId = 'copia';
    p.event('toolmode', {});
    p.event('info', { nativeId: 'copia' });
    const meta = sm.metas.get(id);
    assert.deepStrictEqual([meta.nativeId, meta.forkOnResume, meta.forkedFrom], ['copia', false, 'original']);
    await sm.disposeAll();
  });

  await test('a steer the turn never received is sent again, taken back by stop, or left alone on quit', async () => {
    const { sm, events } = setup();
    const dropped = [];
    sm.eventListener = (_id, ev) => { if (ev.kind === 'held.dropped') dropped.push(...ev.items.map((i) => i.text)); };
    const { id } = sm.create({ provider: 'codex', cwd: tmp });
    let settle;
    const start = async () => {
      await sm.send(id, 'trabalho');
      const p = FakeProvider.of(id);
      p.steer = async () => ({ mode: 'steered', consumed: new Promise((resolve) => { settle = resolve; }) });
      return p;
    };
    const sends = (p) => p.calls.filter((c) => c[0] === 'send').map((c) => c[1]);

    let p = await start();
    assert.strictEqual((await sm.deliver(id, 'relatório', { from })).mode, 'steered');
    assert.strictEqual(kinds(sm, events, id, 'user.external').length, 0);
    p.endTurn(null, { stopReason: 'interrupted' });
    settle(false);
    await tick(20);
    assert.deepStrictEqual(sends(p), ['trabalho', 'relatório']);
    assert.strictEqual(kinds(sm, events, id, 'user.external').length, 1);

    const redirected = await sm.steer(id, 'mude', undefined, 'm1');
    assert.strictEqual(redirected.awaitingDelivery, true);
    p.endTurn(null, { stopReason: 'interrupted' });
    settle(false);
    await tick(20);
    assert.deepStrictEqual(kinds(sm, events, id, 'user.dropped').map((e) => [e.messageId, e.text]), [['m1', 'mude']]);

    await sm.stop(id);
    p = await start();
    await sm.deliver(id, 'outro', { from });
    await sm.stop(id);
    settle(false);
    await tick(20);
    assert.deepStrictEqual(dropped, ['outro']);
    assert.deepStrictEqual(sends(p), ['trabalho']);

    p = await start();
    await sm.deliver(id, 'ao fechar', { from });
    await sm.disposeAll();
    settle(false);
    await tick(20);
    assert.deepStrictEqual(sends(p), ['trabalho']);
  });

  await test('unknown session or empty text is refused', async () => {
    const { sm } = setup();
    await assert.rejects(sm.deliver('nope', 'x'), /não encontrada/);
    const { id } = sm.create({ provider: 'fake', cwd: tmp, title: 'w' });
    await assert.rejects(sm.deliver(id, '  '), /vazia/);
    await sm.disposeAll();
  });

  console.log(`\nsession-deliver: ${passed} ok`);
  fs.rmSync(tmp, { recursive: true, force: true });
})();
