import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STREAM_BATCH_INTERVAL_MS, createStreamBatcher } from '../src/streamBatch.ts';

function manualScheduler() {
  let nextHandle = 1;
  let clock = 0;
  const callbacks = new Map();
  const scheduler = {
    request(callback) {
      const handle = nextHandle++;
      callbacks.set(handle, callback);
      return handle;
    },
    cancel(handle) {
      callbacks.delete(handle);
    },
  };
  return {
    scheduler,
    now: () => clock,
    advance(ms) { clock += ms; },
    flushFrame() {
      const queued = [...callbacks.values()];
      callbacks.clear();
      for (const callback of queued) callback();
    },
    pending: () => callbacks.size,
  };
}

test('stream batcher coalesces bursts into the latest snapshot once per frame', () => {
  const manual = manualScheduler();
  const applied = [];
  const batcher = createStreamBatcher((value) => applied.push(value), {
    scheduler: manual.scheduler,
    now: manual.now,
  });

  batcher.push({ text: 'H' });
  batcher.push({ text: 'He' });
  batcher.push({ text: 'Hel' });
  assert.deepEqual(applied, []);
  assert.equal(manual.pending(), 1);

  manual.flushFrame();
  assert.deepEqual(applied, [{ text: 'Hel' }]);
  assert.equal(manual.pending(), 0);
});

test('stream batcher rate-limits flushes to the batch interval', () => {
  assert.equal(STREAM_BATCH_INTERVAL_MS, 50);
  const manual = manualScheduler();
  const applied = [];
  const batcher = createStreamBatcher((value) => applied.push(value), {
    scheduler: manual.scheduler,
    now: manual.now,
  });

  batcher.push('first');
  manual.flushFrame();
  assert.deepEqual(applied, ['first']);

  manual.advance(10);
  batcher.push('early');
  manual.flushFrame();
  assert.deepEqual(applied, ['first']);
  assert.equal(manual.pending(), 1);

  manual.advance(20);
  batcher.push('latest');
  manual.flushFrame();
  assert.deepEqual(applied, ['first']);
  assert.equal(manual.pending(), 1);

  manual.advance(25);
  manual.flushFrame();
  assert.deepEqual(applied, ['first', 'latest']);
  assert.equal(manual.pending(), 0);
});

test('immediate updates supersede queued values and cancel pending frames', () => {
  const manual = manualScheduler();
  const applied = [];
  const batcher = createStreamBatcher((value) => applied.push(value), {
    scheduler: manual.scheduler,
    now: manual.now,
  });

  batcher.push('streaming');
  batcher.pushImmediate('done');
  assert.deepEqual(applied, ['done']);
  assert.equal(manual.pending(), 0);

  manual.flushFrame();
  assert.deepEqual(applied, ['done']);

  batcher.push('queued');
  batcher.flush();
  assert.deepEqual(applied, ['done', 'queued']);
});

test('cancel drops queued work and prevents a deferred render', () => {
  const manual = manualScheduler();
  const applied = [];
  const batcher = createStreamBatcher((value) => applied.push(value), {
    scheduler: manual.scheduler,
    now: manual.now,
  });

  batcher.push('stale');
  batcher.cancel();
  assert.equal(manual.pending(), 0);
  manual.flushFrame();
  assert.deepEqual(applied, []);

  batcher.push('fresh');
  manual.advance(100);
  manual.flushFrame();
  assert.deepEqual(applied, ['fresh']);
});

test('KovaWorkRun routes engine updates through the batcher and flushes terminal states immediately', () => {
  const source = readFileSync(new URL('../src/KovaWorkRun.tsx', import.meta.url), 'utf8');
  assert.match(source, /import \{ createStreamBatcher \} from '\.\/streamBatch'/);
  assert.match(source, /const snapshotBatcher = createStreamBatcher<EnginePoll>/);
  assert.match(source, /if \(res\.done \|\| res\.pendingApproval \|\| res\.pendingQuestion \|\| res\.compacting \|\| res\.contextCompacting\) snapshotBatcher\.pushImmediate\(res\);/);
  assert.match(source, /else snapshotBatcher\.push\(res\);/);
  assert.match(source, /listen<EnginePoll>\('engine-run-update', ev => \{\s*queueEngineSnapshot\(ev\.payload\);/);
  assert.match(source, /invoke<EnginePoll>\('engine_run_poll', \{ runId \}\)\.then\(res => \{\s*if \(requested === revision \|\| res.done\) queueEngineSnapshot\(res\);/);
  assert.match(source, /snapshotBatcher\.cancel\(\);/);
});
