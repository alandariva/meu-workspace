// Quota forecast (src/renderer/src/lib/quota.ts). Run: node --no-warnings test/quota.test.mjs
import assert from 'node:assert/strict';
import { forecastWindow, forecastLine, windowDuration, shortLeft } from '../src/renderer/src/lib/quota.ts';
import { createSessionState, applyEvent } from '../src/renderer/src/store/session.ts';

let passed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { console.error(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
};
const H = 3600e3;
const now = Date.UTC(2026, 11, 8, 12);

check('window length from provider or id/label', () => {
  assert.equal(windowDuration({ id: 'x', label: 'x', usedPercent: 0, resetsAt: 1, windowMs: 123 }), 123);
  assert.equal(windowDuration({ id: 'session', label: 'Sessão (5 h)', usedPercent: 0, resetsAt: 1 }), 5 * H);
  assert.equal(windowDuration({ id: 'weekly_scopedOpus', label: 'Semanal (Opus)', usedPercent: 0, resetsAt: 1 }), 7 * 24 * H);
  assert.equal(windowDuration({ id: 'primary', label: 'Janela', usedPercent: 0, resetsAt: 1 }), null);
});

check('average pace: runs out before the reset', () => {
  // 5 h window, 2 h gone, 60% used → 30%/h → 100% in 1h20, reset in 3 h
  const f = forecastWindow({ id: 'session', label: 'Sessão (5 h)', usedPercent: 60, resetsAt: now + 3 * H }, [], now);
  assert.equal(f.basis, 'window');
  assert.equal(Math.round(f.elapsedPct), 40);
  assert.equal(Math.round((f.runsOutAt - now) / 60e3), 80);
  assert.match(forecastLine(f, now).text, /^acaba em ~1h20/);
});

check('average pace: lasts until the reset', () => {
  const f = forecastWindow({ id: 'weekly_all', label: 'Semanal', usedPercent: 20, resetsAt: now + 4 * 24 * H }, [], now);
  assert.equal(f.runsOutAt, null);
  assert.equal(Math.round(f.atReset), 47); // 20% in 3 days → +26.7% in 4 days
  assert.equal(forecastLine(f, now).tone, 'muted');
});

check('recent samples win over the window average', () => {
  const w = { id: 'session', label: 'Sessão (5 h)', usedPercent: 30, resetsAt: now + 3 * H };
  const samples = [{ ts: now - 20 * 60e3, pct: 20 }, { ts: now - 10 * 60e3, pct: 25 }, { ts: now, pct: 30 }];
  const f = forecastWindow(w, samples, now);
  assert.equal(f.basis, 'recent');
  assert.equal(Math.round(f.rate), 30);
  assert.equal(Math.round((f.runsOutAt - now) / 60e3), 140);
});

check('a drop (new window) restarts the recent stretch', () => {
  const w = { id: 'session', label: 'Sessão (5 h)', usedPercent: 4, resetsAt: now + 4.5 * H };
  const f = forecastWindow(w, [{ ts: now - 25 * 60e3, pct: 90 }, { ts: now - 10 * 60e3, pct: 1 }, { ts: now, pct: 4 }], now);
  assert.equal(Math.round(f.rate), 18); // 1% → 4% in 10 min
});

check('exhausted and too early to tell', () => {
  assert.equal(forecastLine(forecastWindow({ id: 'session', label: 's', usedPercent: 100, resetsAt: now + H }, [], now), now).tone, 'err');
  const early = forecastWindow({ id: 'session', label: 's', usedPercent: 1, resetsAt: now + 5 * H - 60e3 }, [], now);
  assert.equal(early.rate, null);
  assert.equal(forecastWindow({ id: 'session', label: 's', usedPercent: 1, resetsAt: now - 1 }, [], now), null);
});

check('short time left', () => {
  assert.equal(shortLeft(12 * 60e3), '12 min');
  assert.equal(shortLeft(129 * 60e3), '2h09');
  assert.equal(shortLeft(3 * 24 * H + 5 * H), '3d 5h');
});

check('reducer keeps readings per window, reset on a new window', () => {
  const s = createSessionState({ id: 's1', provider: 'claude', cwd: '.', title: 't', model: '', effort: '', permissionMode: 'ask', nativeId: null, createdAt: 0, updatedAt: 0 });
  const ev = (ts, pct, resetsAt) => applyEvent(s, { sessionId: 's1', kind: 'limits', ts, windows: [{ id: 'session', label: 'Sessão (5 h)', usedPercent: pct, resetsAt }] });
  ev(1000, 10, 5 * H);
  ev(2000, 10, 5 * H);            // same value within a minute: moves the reading forward
  ev(200000, 12, 5 * H);
  assert.deepEqual(s.limitHistory.session.map((x) => [x.ts, x.pct]), [[2000, 10], [200000, 12]]);
  ev(300000, 1, 10 * H);          // the reset moved: a new window
  assert.deepEqual(s.limitHistory.session.map((x) => x.pct), [1]);
  // partial rate_limit_event ids land on the get_usage window
  applyEvent(s, { sessionId: 's1', kind: 'limits', ts: 400000, partial: true, windows: [{ id: 'five_hour', label: 'Sessão (5 h)', usedPercent: 3, resetsAt: 10 * H }] });
  assert.deepEqual(s.limitHistory.session.map((x) => x.pct), [1, 3]);
});

console.log(`\n${passed} passed`);
