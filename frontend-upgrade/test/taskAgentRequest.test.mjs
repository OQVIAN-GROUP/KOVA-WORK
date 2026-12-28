import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findTaskAgent } from '../src/taskAgentRequest.ts';

test('matches a task to a uniquely named agent without guessing between duplicates', () => {
  const engineer = { name: 'Forge', department: 'Engineering' };
  const designer = { name: 'Forge', department: 'Design' };
  assert.equal(findTaskAgent([engineer], { name: ' forge ', area: 'Operations' }), engineer);
  assert.equal(findTaskAgent([engineer, designer], { name: 'Forge', area: 'Design' }), designer);
  assert.equal(findTaskAgent([engineer, designer], { name: 'Forge', area: 'Operations' }), undefined);
  assert.equal(findTaskAgent([engineer, { ...engineer }], { name: 'Forge', area: 'Engineering' }), undefined);
  assert.equal(findTaskAgent([engineer], { name: 'Atlas', area: 'Engineering' }), undefined);
});
