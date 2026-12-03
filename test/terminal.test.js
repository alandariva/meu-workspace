'use strict';
// Integrated terminal (src/main/terminal.js): spawns the default shell through node-pty, runs a
// command, checks its output, resizes and kills it. Skips (exit 0) when node-pty cannot load.
// Run with: node test/terminal.test.js
const assert = require('assert');
const os = require('os');
const path = require('path');

try { require('node-pty'); } catch (e) {
  console.log(`  skip terminal tests: node-pty indisponível (${String(e && e.message).split('\n')[0]})`);
  process.exit(0);
}
const { TerminalManager, defaultShell, MAX_TERMINALS } = require('../src/main/terminal');

const watchdog = setTimeout(() => {
  console.error('  FAIL watchdog: test run exceeded 40 s');
  process.exit(1);
}, 40000);
watchdog.unref();

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) {
    console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`);
    process.exitCode = 1;
  }
}

// Terminal output -> plain text lines (drop CSI / OSC escape sequences).
const plain = (s) => s
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  .replace(/\x1b\[[0-9;?<=>]*[ -/]*[@-~]/g, '')
  .replace(/\x1b[()][0-9A-Za-z]/g, '')
  .replace(/\x1b[=>78DEHM]/g, '');

function waitFor(check, ms, what) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const iv = setInterval(() => {
      let v;
      try { v = check(); } catch (e) { clearInterval(iv); reject(e); return; }
      if (v) { clearInterval(iv); resolve(v); } else if (Date.now() - started > ms) { clearInterval(iv); reject(new Error(`timed out waiting for ${what}`)); }
    }, 25);
  });
}

(async () => {
  const output = new Map();   // id -> accumulated raw output
  const chunks = new Map();   // id -> number of onData calls
  const exits = [];
  const mgr = new TerminalManager({
    onData: (id, data) => { output.set(id, (output.get(id) || '') + data); chunks.set(id, (chunks.get(id) || 0) + 1); },
    onExit: (id, exitCode, signal) => exits.push({ id, exitCode, signal }),
  });

  await test('default shell is resolved for this platform', () => {
    const sh = defaultShell();
    assert.ok(sh && typeof sh === 'string');
    if (process.platform === 'win32') assert.match(path.basename(sh).toLowerCase(), /^(pwsh|powershell)\.exe$/);
  });

  let term;
  await test('create() spawns a shell in the requested folder', () => {
    term = mgr.create({ cwd: __dirname, cols: 100, rows: 30 });
    assert.match(term.id, /^term-\d+$/);
    assert.ok(term.pid > 0, 'pid');
    assert.equal(term.cwd, __dirname);
    assert.equal(mgr.list().length, 1);
  });

  await test('runs a command and streams its output (batched)', async () => {
    await waitFor(() => output.get(term.id), 15000, 'the shell prompt');
    mgr.write(term.id, 'echo terminal-ok\r');
    await waitFor(() => {
      const lines = plain(output.get(term.id) || '').split(/\r?\n|\r/).map((l) => l.trim());
      // the command's own output line (the echoed command line also contains the word)
      return lines.includes('terminal-ok') || (plain(output.get(term.id) || '').match(/terminal-ok/g) || []).length >= 2;
    }, 15000, '"terminal-ok" in the output');
    assert.ok(chunks.get(term.id) >= 1);
  });

  await test('resize() changes the pty size without errors', async () => {
    mgr.resize(term.id, 132, 40);
    mgr.resize(term.id, 'x', null); // invalid values are clamped to defaults, not thrown
    const t = mgr.terms.get(term.id);
    assert.equal(t.pty.cols, 80);
    mgr.resize(term.id, 120, 33);
    assert.equal(t.pty.cols, 120);
    assert.equal(t.pty.rows, 33);
  });

  if (process.platform === 'win32') console.log('  (on kill, the ConPTY helper of node-pty may print "AttachConsole failed" from a child process: harmless)');
  await test('kill() ends the shell and reports the exit once', async () => {
    assert.equal(mgr.kill(term.id), true);
    await waitFor(() => exits.some((e) => e.id === term.id), 8000, 'the exit event');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(exits.filter((e) => e.id === term.id).length, 1, 'exit reported once');
    assert.equal(mgr.list().length, 0);
    assert.throws(() => mgr.write(term.id, 'x'), /não encontrado/);
    assert.equal(mgr.kill(term.id), false);
  });

  await test('missing cwd falls back to the home folder; shell exit is reported', async () => {
    const t = mgr.create({ cwd: path.join(os.tmpdir(), 'mw-no-such-dir-' + Date.now()), cols: 80, rows: 24 });
    assert.equal(t.cwd, os.homedir());
    await waitFor(() => output.get(t.id), 15000, 'the shell prompt');
    mgr.write(t.id, 'exit 3\r');
    const ev = await waitFor(() => exits.find((e) => e.id === t.id), 15000, 'the shell to exit');
    assert.equal(ev.exitCode, 3);
    assert.equal(mgr.list().length, 0);
  });

  await test(`at most ${MAX_TERMINALS} terminals`, () => {
    for (let i = 0; i < MAX_TERMINALS; i++) mgr.terms.set(`fake-${i}`, {});
    assert.throws(() => mgr.create({ cwd: __dirname }), /Limite de 16/);
    mgr.terms.clear();
  });

  if (process.platform === 'win32') {
    await test('bundled conpty.dll mode (useConptyDll) also works', async () => {
      const out = [];
      const ex = [];
      const m2 = new TerminalManager({ onData: (id, d) => out.push(d), onExit: (id) => ex.push(id), useConptyDll: true });
      const t = m2.create({ cwd: __dirname });
      await waitFor(() => out.length, 15000, 'the shell prompt');
      m2.write(t.id, 'echo dll-ok\r');
      await waitFor(() => (plain(out.join('')).match(/dll-ok/g) || []).length >= 2, 15000, '"dll-ok" in the output');
      m2.kill(t.id);
      assert.deepEqual(ex, [t.id]);
    });
  }

  await test('killAll() kills every terminal', async () => {
    const a = mgr.create({ cwd: __dirname });
    const b = mgr.create({ cwd: __dirname });
    mgr.killAll();
    assert.equal(mgr.list().length, 0);
    await waitFor(() => exits.some((e) => e.id === a.id) && exits.some((e) => e.id === b.id), 8000, 'both exits');
  });

  console.log(`\n  ${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
  // ConPTY helpers can keep handles open for a moment after kill.
  setTimeout(() => process.exit(process.exitCode || 0), 300);
})();
