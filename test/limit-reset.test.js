'use strict';
// Subscription limit detection and reset time (src/main/limit-reset.js).
// Run: node test/limit-reset.test.js

const assert = require('assert');
const { looksLikeLimit, resetFromText, codexResetAt, codexIsUsageLimit } = require('../src/main/limit-reset');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n       ') : e}`); }
}

const now = new Date(2026, 11, 5, 14, 0).getTime(); // Dec 5, 14:00 local time
const at = (y, mo, d, h, mi = 0) => new Date(y, mo, d, h, mi).getTime();

test('recognizes the limit messages, not other errors', () => {
  assert.ok(looksLikeLimit('Claude AI usage limit reached|1749924000'));
  assert.ok(looksLikeLimit("You've hit your limit · resets 3pm (America/Sao_Paulo)"));
  assert.ok(looksLikeLimit('5-hour limit reached ∙ resets 3pm'));
  assert.ok(!looksLikeLimit('API Error: 500 Internal Server Error'));
  assert.ok(!looksLikeLimit('Context limit reached, run /compact'));
  assert.ok(!looksLikeLimit(null));
});

test('reset time from the text', () => {
  assert.strictEqual(resetFromText('Claude AI usage limit reached|1749924000', now), 1749924000 * 1000);
  assert.strictEqual(resetFromText('5-hour limit reached ∙ resets 3pm', now), at(2026, 11, 5, 15));
  assert.strictEqual(resetFromText("You've hit your limit · resets 1:30pm (America/Sao_Paulo)", now), at(2026, 11, 6, 13, 30)); // already past today
  assert.strictEqual(resetFromText('resets 12am', now), at(2026, 11, 6, 0));
  assert.strictEqual(resetFromText('Weekly limit reached · resets Dec 9, 5pm', now), at(2026, 11, 9, 17));
  assert.strictEqual(resetFromText('Weekly limit reached · resets Jan 2, 9am', now), at(2027, 0, 2, 9));
  assert.strictEqual(resetFromText('limit reached', now), null);
});

test('Codex: the full window decides, else the latest', () => {
  assert.strictEqual(codexResetAt({ primary: { usedPercent: 100, resetsAt: 100 }, secondary: { usedPercent: 40, resetsAt: 900 } }), 100000);
  assert.strictEqual(codexResetAt({ primary: { usedPercent: 60, resetsAt: 100 }, secondary: { usedPercent: 100, resetsAt: 900 } }), 900000);
  assert.strictEqual(codexResetAt({ primary: { usedPercent: 10, resetsAt: 100 }, secondary: { usedPercent: 20, resetsAt: 900 } }), 900000);
  assert.strictEqual(codexResetAt(null), null);
  assert.ok(codexIsUsageLimit('usageLimitExceeded'));
  assert.ok(codexIsUsageLimit({ usageLimitExceeded: {} }));
  assert.ok(!codexIsUsageLimit('rateLimitExceeded'));
  assert.ok(!codexIsUsageLimit(null));
});

console.log(`\nlimit-reset: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
