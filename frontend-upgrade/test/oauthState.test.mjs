import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loginTransition } from '../src/oauthState.ts';

test('device sign-in completes, fails closed, and ignores late results after cancellation', () => {
  const pending = loginTransition('idle','start');
  assert.equal(pending, 'pending');
  assert.equal(loginTransition(pending,'completed'), 'completed');
  assert.equal(loginTransition(pending,'failed'), 'failed');
  assert.equal(loginTransition(pending,'unknown'), 'failed');
  assert.equal(loginTransition(loginTransition(pending,'cancel'),'completed'), 'idle');
});
