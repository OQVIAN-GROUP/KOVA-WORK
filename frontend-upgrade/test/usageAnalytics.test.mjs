import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUsage } from '../src/usageAnalytics.ts';
test('usage rows sort by spend and reject stale or malformed totals', () => {
  const totals = {runs:1,turns:1,inputTokens:0,outputTokens:4,cacheReadTokens:2,cacheHitRatePct:10,avgTokensPerSec:3,estimatedCostUsd:4,estimatedCacheSavingsUsd:0.01};
  const row = {...totals,provider:'sample',model:'test'};
  const data = {workspaceId:null,windowDays:7,totals,byModel:[row,{...row,estimatedCostUsd:6}]};
  assert.equal(parseUsage(data,null,7).models[0].estimatedCostUsd,6);
  assert.throws(()=>parseUsage(data,'personal',7));
  assert.throws(()=>parseUsage({...data,totals:{}},null,7));
});
