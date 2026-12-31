import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bgProcStatusTone,
  countRunningBgProcs,
  formatBgUptime,
  isBgProcRunning,
  normalizeBgProcs,
} from '../src/bgProcessLogic.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

test('formatBgUptime renders compact durations', () => {
  assert.equal(formatBgUptime(-5), '0s');
  assert.equal(formatBgUptime(Number.NaN), '0s');
  assert.equal(formatBgUptime(0), '0s');
  assert.equal(formatBgUptime(42), '42s');
  assert.equal(formatBgUptime(65), '1m 05s');
  assert.equal(formatBgUptime(600), '10m 00s');
  assert.equal(formatBgUptime(3661), '1h 01m');
});

test('countRunningBgProcs and status tones distinguish running vs exited/error', () => {
  const procs = [
    { id: 'bg-1', status: 'running', uptimeSecs: 10, lastLine: 'listening' },
    { id: 'bg-2', status: 'exited(0)', uptimeSecs: 20, lastLine: '' },
    { id: 'bg-3', status: 'error(boom)', uptimeSecs: 3, lastLine: 'err' },
  ];
  assert.equal(isBgProcRunning(procs[0]), true);
  assert.equal(isBgProcRunning(procs[1]), false);
  assert.equal(countRunningBgProcs(procs), 1);
  assert.equal(bgProcStatusTone('running'), 'running');
  assert.equal(bgProcStatusTone('exited(0)'), 'exited');
  assert.equal(bgProcStatusTone('error(x)'), 'error');
});

test('normalizeBgProcs aligns with engine_bg_list shape and tolerates bad data', () => {
  assert.deepEqual(normalizeBgProcs(null), []);
  assert.deepEqual(normalizeBgProcs({ not: 'array' }), []);
  assert.deepEqual(
    normalizeBgProcs([
      { id: 'bg-1', status: 'running', uptimeSecs: 12, lastLine: 'VITE ready' },
      { id: 'bg-2', status: 'running' },
      { id: 5, status: 'running' },
      null,
    ]),
    [
      { id: 'bg-1', status: 'running', uptimeSecs: 12, lastLine: 'VITE ready' },
      { id: 'bg-2', status: 'running', uptimeSecs: 0, lastLine: '' },
    ],
  );
});

test('BgProcessIndicator is wired to typed IPC and mounted in shell header utilities', () => {
  const ipc = readFileSync(join(root, 'src/engineRuntimeIpc.ts'), 'utf8');
  assert.match(ipc, /export interface BgProcSummary \{\s*id: string;\s*status: string;\s*uptimeSecs: number;\s*lastLine: string;\s*\}/);
  assert.match(ipc, /engine_bg_list/);
  assert.match(ipc, /engine_bg_stop_all/);

  const indicator = readFileSync(join(root, 'src/components/BgProcessIndicator.tsx'), 'utf8');
  assert.match(indicator, /listBgProcs/);
  assert.match(indicator, /stopAllBgProcs/);
  assert.match(indicator, /background_subagent_cancel/);
  assert.match(indicator, /Promise\.allSettled/);
  assert.match(indicator, /jobs\.some\(job => job\.status === 'running'\)/);
  assert.match(indicator, /Stop all/);
  assert.match(indicator, /catch\s*\(/, 'invoke failures must be caught');
  assert.doesNotMatch(indicator, /gradient|glow/i);

  const main = readFileSync(join(root, 'src/main.tsx'), 'utf8');
  assert.match(main, /import BgProcessIndicator/);
  assert.match(main, /className="astra-header-actions"[\s\S]*?<BgProcessIndicator variant="sidebar" [^>]*workspaceId=\{workspaceId\} \/>[\s\S]*?<\/header>/);
});
