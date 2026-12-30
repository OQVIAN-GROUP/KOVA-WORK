import test from 'node:test';
import assert from 'node:assert/strict';
import { frameProfile } from '../src/frameProfile.ts';

test('decorative effects scale with observed frame time', () => {
  assert.equal(frameProfile(33), 'Efficiency');
  assert.equal(frameProfile(21), 'Balanced');
  assert.equal(frameProfile(16.7), 'Quality');
});
