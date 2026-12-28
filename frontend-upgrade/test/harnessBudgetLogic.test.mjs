import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBudgetPayload, parseHarnessBudget, parseLoopCheckResult } from '../src/harnessBudgetLogic.ts';

test('parseHarnessBudget and buildBudgetPayload normalize fields safely', () => {
  const b = parseHarnessBudget({ max_tokens: 50000, max_cost_usd: 1.5, max_turns: 20 });
  assert.equal(b.maxTokens, 50000);
  assert.equal(b.maxCostUsd, 1.5);
  assert.equal(b.maxTurns, 20);
  assert.deepEqual(buildBudgetPayload({ maxTokens: -5, maxCostUsd: 2.25, maxTurns: 10.6 }), {
    maxTokens: 0,
    maxCostUsd: 2.25,
    maxTurns: 11,
  });
});

test('parseLoopCheckResult detects loop flag and reason', () => {
  assert.deepEqual(parseLoopCheckResult({ loop_detected: true, reason: 'repeated read' }), {
    loopDetected: true,
    reason: 'repeated read',
  });
  assert.equal(parseLoopCheckResult(null).loopDetected, false);
});
