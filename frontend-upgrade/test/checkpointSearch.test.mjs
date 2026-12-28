import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHECKPOINT_PROTECTED_PREFIXES,
  checkpointProtection,
  checkpointSearchArgs,
  formatCheckpointSearchSummary,
  hasCheckpointSearchFilters,
  isProtectedCheckpoint,
} from '../src/checkpointSearch.ts';

test('protected checkpoint prefixes identify release and pin labels', () => {
  assert.deepEqual(CHECKPOINT_PROTECTED_PREFIXES, ['release-', 'pin-']);
  assert.equal(checkpointProtection('release-v1'), 'release-');
  assert.equal(checkpointProtection('pin-prod'), 'pin-');
  assert.equal(checkpointProtection('normal'), null);
  assert.equal(isProtectedCheckpoint('pin-before-upgrade'), true);
});

test('checkpoint search args trim filters and normalize blanks', () => {
  assert.deepEqual(checkpointSearchArgs('  login  ', '  abc123  ', '  /repo  '), {
    query: 'login',
    commitPrefix: 'abc123',
    repoCwd: '/repo',
  });
  assert.deepEqual(checkpointSearchArgs(' ', '', ''), {
    query: null,
    commitPrefix: null,
    repoCwd: null,
  });
  assert.equal(hasCheckpointSearchFilters('  ', ''), false);
  assert.equal(hasCheckpointSearchFilters('', 'a'), true);
});

test('checkpoint search summaries use singular and filtering language safely', () => {
  assert.equal(formatCheckpointSearchSummary(1, false), '1 checkpoint');
  assert.equal(formatCheckpointSearchSummary(2, false), '2 checkpoints');
  assert.equal(formatCheckpointSearchSummary(1, true), '1 matching checkpoint');
  assert.equal(formatCheckpointSearchSummary(0, true), '0 matching checkpoints');
  assert.equal(formatCheckpointSearchSummary(NaN, false), '0 checkpoints');
});
