import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeAttachCommand } from '../src/runtimeStatus.ts';

test('attach commands accept only a single safe session identifier', () => {
  assert.equal(runtimeAttachCommand('session-123_ab'), 'kova attach session-123_ab');
  for (const id of ['', '--token abc', '-flag', 'abc\n', 'a;whoami', 'a\nb', '$(id)']) {
    assert.equal(runtimeAttachCommand(id), '');
  }
});
