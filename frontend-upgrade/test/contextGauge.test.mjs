import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveContextUsage, formatCompactTokens, contextToneFromPct } from '../src/contextGauge.ts';

test('contextToneFromPct: ok below 60, warn 60-84, danger >= 85', () => {
  assert.equal(contextToneFromPct(0), 'ok');
  assert.equal(contextToneFromPct(59), 'ok');
  assert.equal(contextToneFromPct(60), 'warn');
  assert.equal(contextToneFromPct(84), 'warn');
  assert.equal(contextToneFromPct(85), 'danger');
  assert.equal(contextToneFromPct(100), 'danger');
});

test('formatCompactTokens formatting', () => {
  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(7), '7');
  assert.equal(formatCompactTokens(700), '700');
  assert.equal(formatCompactTokens(1_200), '1.2k');
  assert.equal(formatCompactTokens(9_999), '10.0k');
  assert.equal(formatCompactTokens(18_400), '18.4k');
  assert.equal(formatCompactTokens(200_000), '200k');
  assert.equal(formatCompactTokens(1_000_000), '1.0M');
  assert.equal(formatCompactTokens(2_500_000), '2.5M');
});

test('resolveContextUsage computes pct, tone, ringPct from session tokens', () => {
  const usage = resolveContextUsage({ usedTokens: 18_400, maxTokens: 200_000, draftBytes: 0 });
  assert.equal(usage.used, 18_400);
  assert.equal(usage.max, 200_000);
  assert.equal(usage.pct, 9);
  assert.equal(usage.tone, 'ok');
  assert.equal(usage.ringPct, 9);

  const warnUsage = resolveContextUsage({ usedTokens: 120_000, maxTokens: 200_000, draftBytes: 0 });
  assert.equal(warnUsage.pct, 60);
  assert.equal(warnUsage.tone, 'warn');

  const dangerUsage = resolveContextUsage({ usedTokens: 170_000, maxTokens: 200_000, draftBytes: 0 });
  assert.equal(dangerUsage.pct, 85);
  assert.equal(dangerUsage.tone, 'danger');

  const capUsage = resolveContextUsage({ usedTokens: 250_000, maxTokens: 200_000, draftBytes: 0 });
  assert.equal(capUsage.pct, 100);
  assert.equal(capUsage.ringPct, 100);
});

test('resolveContextUsage shows minimum 3% arc when used > 0', () => {
  const tiny = resolveContextUsage({ usedTokens: 1, maxTokens: 1_000_000, draftBytes: 0 });
  assert.equal(tiny.pct, 0);
  assert.equal(tiny.ringPct, 3);

  const empty = resolveContextUsage({ usedTokens: 0, maxTokens: 200_000, draftBytes: 0 });
  assert.equal(empty.pct, 0);
  assert.equal(empty.ringPct, 0);
});

test('resolveContextUsage falls back to draft token estimate when usage is absent', () => {
  const fallback = resolveContextUsage({ usedTokens: undefined, maxTokens: undefined, draftBytes: 8_000 });
  assert.equal(fallback.used, 2_000);
  assert.equal(fallback.max, 250_000);
  assert.equal(fallback.pct, 1);
});

test('resolveContextUsage clamps pct to 100', () => {
  const clamped = resolveContextUsage({ usedTokens: 300_000, maxTokens: 200_000, draftBytes: 0 });
  assert.equal(clamped.pct, 100);
  assert.equal(clamped.ringPct, 100);
});
