// "Continuar quando o limite reiniciar": the wait the reducer keeps after a turn refused by the
// subscription limit (session.ts) and when the app continues (store/limit-resume.ts).
// Run: node --no-warnings test/limit-resume.test.mjs
import assert from 'node:assert/strict';
import { createSessionState, applyEvent, snapshotOf } from '../src/renderer/src/store/session.ts';
import { resumeMessage, resumeDueAt, shouldResume, RESUME_TEXT, MAX_AUTO_RESUMES, RESET_GRACE_MS, UNKNOWN_RESET_RETRY_MS } from '../src/renderer/src/store/limit-resume.ts';

let passed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
};
const meta = { id: 's1', provider: 'claude', cwd: '.', title: 't', model: '', effort: '', permissionMode: 'ask', nativeId: null, createdAt: 0, updatedAt: 0 };
const ev = (s, kind, p = {}) => applyEvent(s, { sessionId: 's1', kind, ts: p.ts ?? 1000, ...p });
const limitEnd = (s, resetsAt, ts = 1000) => {
  ev(s, 'turn.start', { turnId: 't', ts: ts - 10 });
  ev(s, 'turn.end', { turnId: 't', ts, isError: true, error: 'limit', limitReached: { resetsAt, kind: 'five_hour', text: "You've hit your limit" } });
};

check('off by default; a limit end starts the wait, a normal end clears it', () => {
  const s = createSessionState(meta);
  assert.equal(s.autoResume, false);
  limitEnd(s, 50_000);
  assert.deepEqual(s.limitWait, { resetsAt: 50_000, since: 1000, text: "You've hit your limit", kind: 'five_hour' });
  ev(s, 'turn.start', { turnId: 'u', ts: 2000 });
  ev(s, 'turn.end', { turnId: 'u', ts: 3000 });
  assert.equal(s.limitWait, null);
});

check('unknown reset: taken from the full window', () => {
  const s = createSessionState(meta);
  ev(s, 'limits', { windows: [{ id: 'five_hour', label: '', usedPercent: 100, resetsAt: 70_000 }, { id: 'seven_day', label: '', usedPercent: 40, resetsAt: 900_000 }] });
  limitEnd(s, null);
  assert.equal(s.limitWait.resetsAt, 70_000);
});

check('continues only with the option on, idle, after the reset', () => {
  const s = createSessionState(meta);
  limitEnd(s, 100_000);
  const due = 100_000 + RESET_GRACE_MS;
  assert.equal(resumeDueAt(s.limitWait), due);
  assert.equal(shouldResume(s, due + 1), false); // option off
  s.autoResume = true;
  assert.equal(shouldResume(s, due - 1), false);
  assert.equal(shouldResume(s, due), true);
  s.awaitingTurn = true;
  assert.equal(shouldResume(s, due), false);
  s.awaitingTurn = false;
  s.limitResumes = MAX_AUTO_RESUMES;
  assert.equal(shouldResume(s, due * 10), false);
});

check('attempts that hit the limit again wait longer; unknown reset retries later', () => {
  const w = { resetsAt: 1000, since: 1000, text: '', kind: null };
  assert.equal(resumeDueAt(w, 0), 1000 + 60_000);
  assert.equal(resumeDueAt(w, 3), 1000 + 8 * 60_000);
  assert.equal(resumeDueAt({ ...w, resetsAt: null }, 0), 1000 + UNKNOWN_RESET_RETRY_MS);
});

check('option and wait survive the snapshot', () => {
  const s = createSessionState(meta);
  s.autoResume = true;
  s.autoResumeText = '  Rode os testes.\nDepois confira o diff.  ';
  limitEnd(s, 100_000);
  s.limitResumes = 2;
  const r = createSessionState(meta, JSON.parse(JSON.stringify(snapshotOf(s))));
  assert.equal(r.autoResume, true);
  assert.equal(r.limitWait.resetsAt, 100_000);
  assert.equal(r.limitResumes, 2);
  assert.equal(resumeMessage(r), 'Rode os testes.\nDepois confira o diff.');
  const older = createSessionState(meta, {});
  assert.equal(older.autoResume, false);
  assert.equal(resumeMessage(older), RESUME_TEXT);
});

console.log(`\n${passed} verificações de continuação após o limite ok`);
