import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('status polling only runs while an inspector is open', () => {
  const panel = source('../src/KovaStatusPanel.tsx');
  assert.match(panel, /useVisibilityPoll\(loadLiveStatus, \{[\s\S]*?enabled: available && popover !== 'none'/);
  assert.match(panel, /if \(!available \|\| popover === 'none'\) return;\s*const onReposChanged/);
});
