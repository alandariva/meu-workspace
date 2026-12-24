'use strict';
// A session created without a folder gets one of its own, and delegation starts with nothing enabled.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionManager } = require('../src/main/session-manager');
const { ProjectStore } = require('../src/main/projects');

(async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-noproject-'));
  const sessions = new SessionManager({ userData, emit: () => {}, getCommandPath: () => null });
  try {
    const empty = sessions.create({ provider: 'manual', cwd: '' });
    const used = sessions.create({ provider: 'manual' });
    const normal = sessions.create({ provider: 'manual', cwd: userData });
    assert.equal(empty.noProject, true);
    assert.ok(fs.statSync(empty.cwd).isDirectory());
    assert.notEqual(empty.cwd, used.cwd);
    assert.equal(normal.noProject, undefined);

    const projects = new ProjectStore(path.join(userData, 'projects.json'));
    projects.migrateFromSessions([empty, used]);
    assert.equal(projects.list().length, 0);

    fs.writeFileSync(path.join(used.cwd, 'kept.txt'), 'x');
    await sessions.remove(empty.id);
    await sessions.remove(used.id);
    assert.ok(!fs.existsSync(empty.cwd));
    assert.ok(fs.existsSync(path.join(used.cwd, 'kept.txt')));

    const imported = sessions.createImported({ provider: 'claude', nativeId: 'n1', cwd: userData }, null);
    assert.deepEqual(imported.delegationTargets, { personas: [], agents: [] });
    console.log('no-project: ok');
  } finally {
    await sessions.disposeAll?.();
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* a worker still holds it */ }
  }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
