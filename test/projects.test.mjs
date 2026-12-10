// Projects: folder membership rules (main process store + renderer helpers).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { activeTerminalKey, terminalProject, terminalsInProject } from '../src/renderer/src/features/terminal/term-scope.ts';

const require = createRequire(import.meta.url);
const { ProjectStore } = require('../src/main/projects.js');
const { SessionManager } = require('../src/main/session-manager.js');
// Node has its own read-only navigator; the renderer helper only looks at userAgent.
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: process.platform === 'win32' ? 'Windows' : 'Linux' }, configurable: true });
const { projectFor, groupSessions, relativeTo, remapPath, recentSplit } = await import('../src/renderer/src/lib/projects.js');

let passed = 0;
const test = (name, fn) => {
  const ok = () => { passed++; console.log(`  ok  ${name}`); };
  const fail = (e) => { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; };
  try {
    const result = fn();
    if (result?.then) return result.then(ok, fail);
    ok();
  } catch (e) { fail(e); }
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-projects-'));
const app = path.join(root, 'app');
const api = path.join(app, 'api');
const other = path.join(root, 'other');
for (const d of [app, api, other]) fs.mkdirSync(d, { recursive: true });
const file = path.join(root, 'projects.json');

console.log('ProjectStore');
const store = new ProjectStore(file);
const pApp = store.add(app);
test('add names the project after the folder', () => assert.strictEqual(pApp.name, 'app'));
test('adding the same folder again returns the existing project', () => assert.strictEqual(store.add(app + path.sep).id, pApp.id));
if (process.platform === 'win32') test('folder match ignores case on Windows', () => assert.strictEqual(store.add(app.toUpperCase()).id, pApp.id));
test('a session in a subfolder belongs to the project', () => assert.strictEqual(store.projectFor(path.join(api, 'v2'))?.id, pApp.id));
test('a sibling folder with the same prefix does not', () => {
  const sib = path.join(root, 'app-old');
  fs.mkdirSync(sib, { recursive: true });
  assert.strictEqual(store.projectFor(sib), null);
});
const pApi = store.add(api, 'API');
test('the deepest project folder wins', () => assert.strictEqual(store.projectFor(path.join(api, 'x'))?.id, pApi.id));
test('rename and pin persist to disk', () => {
  store.update(pApp.id, { name: 'Aplicativo', pinned: true });
  const again = new ProjectStore(file);
  const p = again.get(pApp.id);
  assert.ok(p.name === 'Aplicativo' && p.pinned === true);
  assert.strictEqual(again.list()[0].id, pApp.id, 'pinned first');
});
test('missing folders are refused', () => assert.throws(() => store.add(path.join(root, 'nope'))));
await test('project and session notes are edited independently and survive reopening', async () => {
  const opts = { userData: path.join(root, 'workspace'), emit: () => {}, getCommandPath: (name) => name };
  const sessionStore = new SessionManager(opts);
  const session = sessionStore.create({ provider: 'codex', cwd: app });
  const [projectNote] = store.updatePlanningNote(pApp.id, { text: ' Implementar exportação ' });
  const [sessionNote] = await sessionStore.updatePlanningNote(session.id, { text: 'Corrigir a validação' });
  const [anotherProjectNote] = store.updatePlanningNote(pApp.id, { text: 'Revisar filtros' });
  store.updatePlanningNote(pApp.id, { id: projectNote.id, text: 'Exportar em CSV' });
  assert.throws(() => store.updatePlanningNote(pApp.id, { id: sessionNote.id, text: 'Projeto errado' }), /Nota não encontrada/);
  await sessionStore.saveSnapshot(session.id, { fields: {}, length: 1, changed: [[0, { id: 'u1', type: 'user', text: 'Olá' }]] });
  const reopened = new SessionManager(opts);
  const loaded = await reopened.load(session.id);
  assert.deepEqual(loaded.meta.planningNotes, [sessionNote]);
  assert.equal(loaded.snapshot.items[0].text, 'Olá');
  assert.deepEqual(new ProjectStore(file).get(pApp.id).planningNotes, [anotherProjectNote, { id: projectNote.id, text: 'Exportar em CSV' }]);
  assert.equal(new ProjectStore(file).get(pApi.id).planningNotes, undefined);
  await reopened.updatePlanningNote(session.id, { id: sessionNote.id, text: null });
  assert.deepEqual((await new SessionManager(opts).load(session.id)).meta.planningNotes, []);
});
test('remove keeps sessions unassigned', () => { store.remove(pApi.id); assert.strictEqual(store.projectFor(path.join(api, 'x'))?.id, pApp.id); });

console.log('Migration');
const fresh = new ProjectStore(path.join(root, 'fresh.json'));
const created = fresh.migrateFromSessions([{ cwd: app }, { cwd: api }, { cwd: other }, { cwd: path.join(root, 'gone') }]);
test('first run turns session folders into projects (nested and missing ones skipped)', () => {
  assert.strictEqual(created, 2);
  assert.deepStrictEqual(fresh.list().map((p) => p.name).sort(), ['app', 'other']);
});
test('migration runs only once', () => assert.strictEqual(new ProjectStore(path.join(root, 'fresh.json')).migrateFromSessions([{ cwd: api }]), 0));

console.log('Renderer helpers');
const projects = [{ id: 'a', path: app }, { id: 'b', path: api }];
test('projectFor matches the deepest folder', () => assert.strictEqual(projectFor(path.join(api, 'z'), projects).id, 'b'));
test('groupSessions groups by project and keeps orphans', () => {
  const g = groupSessions(projects, [{ id: 1, cwd: app, updatedAt: 1 }, { id: 2, cwd: path.join(app, 'web'), updatedAt: 5 }, { id: 3, cwd: other }]);
  assert.deepStrictEqual(g.byProject.get('a').map((m) => m.id), [2, 1]);
  assert.deepStrictEqual(g.orphans.map((m) => m.id), [3]);
});
test('relativeTo gives the subfolder inside the project', () => assert.strictEqual(relativeTo(app, path.join(app, 'web', 'src')), 'web/src'));

console.log('Sessions shown in the sidebar (last 24 h, at least 3)');
{
  const H = 60 * 60 * 1000;
  const now = 1000 * H;
  const at = (...hours) => hours.map((h, i) => ({ id: `s${i}`, t: now - h * H }));
  const split = (list, keep) => {
    const r = recentSplit(list, { now, recency: (m) => m.t, keep });
    return [r.shown.map((m) => m.id), r.hidden.map((m) => m.id)];
  };
  test('every session of the last 24 h, the older ones behind the +', () => assert.deepStrictEqual(split(at(1, 2, 5, 20, 23, 30, 100)), [['s0', 's1', 's2', 's3', 's4'], ['s5', 's6']]));
  test('fewer than 3 in the last 24 h: the 3 most recent', () => assert.deepStrictEqual(split(at(2, 48, 72, 96, 200)), [['s0', 's1', 's2'], ['s3', 's4']]));
  test('nothing recent: still the 3 most recent', () => assert.deepStrictEqual(split(at(50, 60, 70, 80)), [['s0', 's1', 's2'], ['s3']]));
  test('3 or fewer sessions: all of them, nothing behind the +', () => assert.deepStrictEqual(split(at(100, 200)), [['s0', 's1'], []]));
  test('the open session (or one at work) is shown even when old', () => assert.deepStrictEqual(split(at(1, 2, 3, 40, 50), (m) => m.id === 's4'), [['s0', 's1', 's2', 's4'], ['s3']]));
}

console.log('Sorting by latest session activity');
const { projectActivity, sortProjects } = await import('../src/renderer/src/lib/project-sort.js');
{
  const ps = [
    { id: 'a', name: 'Alfa', path: app, createdAt: 10 },
    { id: 'o', name: 'Outro', path: other, createdAt: 20 },
    { id: 'z', name: 'Zeta', path: path.join(root, 'zeta'), createdAt: 5 },
  ];
  const metas = [{ id: 's1', cwd: app, updatedAt: 100 }, { id: 's2', cwd: path.join(app, 'web'), updatedAt: 300 }, { id: 's3', cwd: other, updatedAt: 200 }];
  const act = projectActivity(ps, metas, new Map());
  test('activity is the newest session event of the project (subfolders included)', () => assert.strictEqual(act.get('a'), 300));
  test('a project without sessions falls back to its creation time', () => assert.strictEqual(act.get('z'), 5));
  test('activity order puts the most recent first', () => assert.deepStrictEqual(sortProjects(ps, 'activity', act).map((p) => p.id), ['a', 'o', 'z']));
  test('a live event in a loaded session moves its project up', () => {
    const live = projectActivity(ps, metas, new Map([['s3', { lastEventAt: 999 }]]));
    assert.deepStrictEqual(sortProjects(ps, 'activity', live).map((p) => p.id), ['o', 'a', 'z']);
  });
  test('name order is alphabetical', () => assert.deepStrictEqual(sortProjects(ps, 'name', act).map((p) => p.id), ['a', 'o', 'z']));
  test('pinned projects stay on top in both orders', () => {
    const pinned = ps.map((p) => (p.id === 'z' ? { ...p, pinned: true } : p));
    assert.strictEqual(sortProjects(pinned, 'activity', act)[0].id, 'z');
    assert.strictEqual(sortProjects(pinned, 'name', act)[0].id, 'z');
  });
}

console.log('renderer remapPath (open files and sessions follow a moved folder)');
{
  const from = path.join(root, 'app');
  const to = path.join(root, 'novo');
  test('a file inside the folder follows it', () => assert.strictEqual(remapPath(path.join(from, 'src', 'a.ts'), from, to), path.join(to, 'src', 'a.ts')));
  test('the folder itself maps to the new one', () => assert.strictEqual(remapPath(from + path.sep, from, to), to));
  test('a sibling with the same prefix does not move', () => assert.strictEqual(remapPath(path.join(root, 'app-old', 'a.ts'), from, to), null));
  if (process.platform === 'win32') test('Windows: case is ignored and / becomes \\', () => assert.strictEqual(remapPath(from.toUpperCase() + '/src/a.ts', from, to), path.join(to, 'src', 'a.ts')));
}

console.log('Terminal project ownership');
{
  const projects = [{ id: 'a', path: app }, { id: 'b', path: other }];
  const terms = [
    { key: 'a1', projectId: 'a', cwd: other },
    { key: 'b1', projectId: 'b', cwd: other },
    { key: 'a2', projectId: 'a', cwd: api },
    { key: 'local', projectId: null, cwd: app },
  ];
  test('project views show only shells created there, regardless of startup folder', () => {
    assert.deepEqual(terminalsInProject(terms, 'a', projects).map((t) => t.key), ['a1', 'a2']);
    assert.deepEqual(terminalsInProject(terms, 'b', projects).map((t) => t.key), ['b1']);
    assert.deepEqual(terminalsInProject(terms, null, projects).map((t) => t.key), ['local']);
  });
  test('a selection from another project or a closed terminal cannot appear in the local pane', () => {
    const mine = terminalsInProject(terms, 'a', projects);
    assert.equal(activeTerminalKey(mine, 'a1'), 'a1');
    assert.equal(activeTerminalKey(mine, 'b1'), 'a2');
    assert.equal(activeTerminalKey(mine.filter((t) => t.key !== 'a1'), 'a1'), 'a2');
    assert.equal(activeTerminalKey([], 'a1'), null);
  });
  test('moving a project preserves ownership and removing it leaves its shells accessible', () => {
    const moved = [{ ...projects[0], path: path.join(root, 'moved') }, projects[1]];
    assert.equal(terminalProject(terms[0], moved).id, 'a');
    assert.deepEqual(terminalsInProject(terms, null, [projects[1]]).map((t) => t.key), ['a1', 'a2', 'local']);
  });
}


console.log('Subagentes na árvore (padrão recolhido e contador)');
{
  const { subagentCountsByProject, resolveProjectOpen, initialTreeLists, sessionSubagentCounts, delegatedChildCounts, resolveSessionOpen, initialSessionTreeLists, sessionsTreeRows } = await import('../src/renderer/src/lib/projects.js');
  const ps = [{ id: 'a', path: app }, { id: 'b', path: api }];
  const metas = [
    { id: 's1', cwd: app, delegation: { parentId: 'sx', status: 'running' } },
    { id: 's2', cwd: app, delegation: { parentId: 'sx', status: 'completed' } },
    { id: 's3', cwd: app, delegation: { parentId: 'sx', status: 'running' }, archivedAt: 1 },
    { id: 's4', cwd: app },
    { id: 's5', cwd: api },
    { id: 's6', cwd: other, delegation: { parentId: 'sx', status: 'running' } },
  ];
  const states = new Map([['s4', { subagents: [{ status: 'running' }, { status: 'completed' }] }], ['s5', { subagents: [{ status: 'lost' }] }]]);
  const counts = subagentCountsByProject(ps, metas, states);
  test('counts delegated and native subagents per project, excluding archived and orphans', () => assert.deepStrictEqual(counts.get('a'), { running: 2, total: 4, delegatedRunning: 1, delegatedTotal: 2, nativeRunning: 1, nativeTotal: 2 }));
  test('a project with only a finished native subagent still has subagents recorded', () => assert.deepStrictEqual(counts.get('b'), { running: 0, total: 1, delegatedRunning: 0, delegatedTotal: 0, nativeRunning: 0, nativeTotal: 1 }));
  test('states may be a plain record', () => assert.strictEqual(subagentCountsByProject(ps, metas, { s4: { subagents: [{ status: 'waiting' }] } }).get('a').nativeRunning, 1));
  const none = subagentCountsByProject(ps, [], states);
  test('projects without subagents count zero', () => assert.deepStrictEqual([none.get('a').total, none.get('b').total], [0, 0]));
  test('default: a project with subagents starts collapsed, the rest open', () => assert.deepStrictEqual([resolveProjectOpen('a', counts.get('a'), [], []), resolveProjectOpen('b', counts.get('b'), [], []), resolveProjectOpen('a', none.get('a'), [], [])], [false, false, true]));
  test('the by-hand choice wins over the default in both directions', () => assert.deepStrictEqual([resolveProjectOpen('a', counts.get('a'), ['a'], []), resolveProjectOpen('a', none.get('a'), [], ['a']), resolveProjectOpen('a', counts.get('a'), ['a'], ['a'])], [true, false, false]));
  test('migrating the old expandedProjects list keeps only the missing projects closed by hand', () => assert.deepStrictEqual(initialTreeLists({ expandedProjects: ['a'] }, ps), { expanded: [], collapsed: ['b'] }));
  test('new settings keep both by-hand lists as they are', () => assert.deepStrictEqual(initialTreeLists({ expandedProjects: ['a'], collapsedProjects: [] }, ps), { expanded: ['a'], collapsed: [] }));
  test('without saved lists nothing is closed by hand (defaults rule)', () => assert.deepStrictEqual(initialTreeLists({}, ps), { expanded: [], collapsed: [] }));
  test('sessionSubagentCounts: native inside the session, the worker itself as delegated', () => assert.deepStrictEqual([sessionSubagentCounts(metas, states).get('s4'), sessionSubagentCounts(metas, states).get('s1')], [{ running: 1, total: 2, delegatedRunning: 0, delegatedTotal: 0, nativeRunning: 1, nativeTotal: 2 }, { running: 1, total: 1, delegatedRunning: 1, delegatedTotal: 1, nativeRunning: 0, nativeTotal: 0 }]));
  test('delegatedChildCounts groups workers by coordinator, archived out', () => assert.deepStrictEqual([...delegatedChildCounts(metas).entries()].map(([id, c]) => [id, c.total, c.running]), [['sx', 3, 2]]));
  test('default: a session with subagents starts collapsed, the rest open', () => assert.deepStrictEqual([resolveSessionOpen('s1', 2, [], []), resolveSessionOpen('s1', 0, [], []), resolveSessionOpen('s1', 2, ['s1'], []), resolveSessionOpen('s1', 0, [], ['s1'])], [false, true, true, false]));
  test('initialSessionTreeLists keeps only string ids', () => assert.deepStrictEqual(initialSessionTreeLists({ expandedSessions: ['a', 7], collapsedSessions: 'x' }), { expandedSessions: ['a'], collapsedSessions: [] }));
  const treeMetas = [
    { id: 'p', cwd: app },
    { id: 'w1', cwd: app, delegation: { parentId: 'p', status: 'running' } },
    { id: 'w2', cwd: app, delegation: { parentId: 'p', status: 'completed' } },
    { id: 'q', cwd: app },
    { id: 'wo', cwd: app, delegation: { parentId: 'ghost', status: 'running' } },
  ];
  const kidCounts = delegatedChildCounts(treeMetas);
  const ids = (rows) => rows.map((r) => [r.m.id, r.nested, r.collapsible, r.open]);
  test('rows: a coordinator with subagents starts collapsed (workers hidden)', () => assert.deepStrictEqual(ids(sessionsTreeRows(treeMetas, { counts: kidCounts })), [['p', false, true, false], ['q', false, false, undefined], ['wo', false, false, undefined]]));
  test('rows: opened by hand, the workers nest under it', () => assert.deepStrictEqual(ids(sessionsTreeRows(treeMetas, { counts: kidCounts, expanded: ['p'] })), [['p', false, true, true], ['w1', true, false, undefined], ['w2', true, false, undefined], ['q', false, false, undefined], ['wo', false, false, undefined]]));
  test('rows: a worker that must stay visible reopens its coordinator', () => assert.deepStrictEqual(ids(sessionsTreeRows(treeMetas, { counts: kidCounts, keepIds: new Set(['w2']) })).map((r) => r[0]), ['p', 'w1', 'w2', 'q', 'wo']));
  test('rows: closed by hand wins over keep (the user can really collapse)', () => assert.deepStrictEqual(ids(sessionsTreeRows(treeMetas, { counts: kidCounts, collapsed: ['p'], keepIds: new Set(['w2']) })).map((r) => r[0]), ['p', 'q', 'wo']));
  test('rows: hiddenKids counts the workers outside the shown set', () => assert.deepStrictEqual(sessionsTreeRows(treeMetas, { counts: kidCounts, expanded: ['p'], shownIds: new Set(['p', 'w1']) }).find((r) => r.m.id === 'p'), { m: treeMetas[0], nested: false, open: true, collapsible: true, kidCount: 2, hiddenKids: 0 }));
  test('rows: without shownIds nothing is hidden', () => assert.strictEqual(sessionsTreeRows(treeMetas, { counts: kidCounts, expanded: ['p'] }).find((r) => r.m.id === 'p').hiddenKids, 0));
  test('rows: a grandchild stays a top-level row instead of vanishing', () => assert.deepStrictEqual(ids(sessionsTreeRows([...treeMetas, { id: 'g', cwd: app, delegation: { parentId: 'w1', status: 'running' } }], { counts: kidCounts, expanded: ['p'] })).map((r) => r[0]), ['p', 'w1', 'w2', 'q', 'wo', 'g']));
  // Opening a session/project no longer expands its group (see actions.ts): the active
  // session may sit in a collapsed project, highlighted only in its header.
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} verificações de projetos passaram${process.exitCode ? ', com falhas' : ''}.`);
