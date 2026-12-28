import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLiveEventBuffer,
  eventKindLabel,
  filterLiveEvents,
  filterEventsBySeverityAndSource,
  isHarnessEvent,
  isEventStreamStatus,
  LIVE_BUFFER_LIMIT,
  LIVE_EVENT_KINDS,
  mergeLiveEvents,
  parseEventStreamStatus,
} from '../src/liveEvents.ts';

const event = (id, kind = 'task_started', ts = id * 1000) => ({
  id,
  kind,
  actor: 'atlas',
  ts,
  payload: { taskId: `task-${id}` },
});

const fullEvent = (id, severity = 'info', source = 'runner') => ({
  id,
  seq: id,
  kind: 'task_started',
  actor: 'atlas',
  ts: id * 1000,
  payload: { taskId: `task-${id}` },
  severity,
  source,
});

test('isHarnessEvent validates live payloads and optional kind strictly', () => {
  assert.equal(isHarnessEvent(event(1)), true);
  assert.equal(isHarnessEvent(event(1), 'task_started'), true);
  assert.equal(isHarnessEvent(event(1), 'task_finished'), false);
  assert.equal(isHarnessEvent(null), false);
  assert.equal(isHarnessEvent({ ...event(1), id: 1.5 }), false);
  assert.equal(isHarnessEvent({ ...event(1), ts: Number.NaN }), false);
  assert.equal(isHarnessEvent({ ...event(1), actor: 42 }), false);
  assert.equal(isHarnessEvent({ ...event(1), payload: [] }), false);
});

test('mergeLiveEvents deduplicates by id, orders newest first and enforces the limit', () => {
  const merged = mergeLiveEvents(
    [event(2), event(1)],
    [event(3), event(2, 'task_started', 9999)],
  );
  assert.deepEqual(merged.map((item) => item.id), [2, 3, 1]);
  assert.equal(merged[0].ts, 9999);
  assert.deepEqual(mergeLiveEvents([event(1)], [event(2)], 1).map((item) => item.id), [2]);
  assert.deepEqual(mergeLiveEvents([event(1)], [], 0), []);
  assert.equal(eventKindLabel('breaker_tripped'), 'breaker tripped');
  assert.ok(LIVE_EVENT_KINDS.includes('handoff_write'));
});

test('filterLiveEvents filters by event type without mutating the view', () => {
  const items = [event(3, 'task_finished'), event(2, 'lease_claimed'), event(1, 'task_started')];
  assert.equal(filterLiveEvents(items, 'all'), items);
  assert.deepEqual(filterLiveEvents(items, 'task_finished').map((item) => item.id), [3]);
  assert.deepEqual(filterLiveEvents(items, 'breaker_tripped'), []);
  assert.equal(items.length, 3);
});

test('filterEventsBySeverityAndSource filters severity and source chips (#378)', () => {
  const items = [
    fullEvent(1, 'critical', 'budget'),
    fullEvent(2, 'warn', 'governor'),
    fullEvent(3, 'info', 'relay'),
    fullEvent(4, 'warn', 'budget'),
    fullEvent(5, 'critical', 'relay'),
  ];

  // "error" maps to backend "critical"
  assert.deepEqual(
    filterEventsBySeverityAndSource(items, 'error', 'all').map((i) => i.id),
    [1, 5],
  );
  assert.deepEqual(
    filterEventsBySeverityAndSource(items, 'warn', 'all').map((i) => i.id),
    [2, 4],
  );
  assert.deepEqual(
    filterEventsBySeverityAndSource(items, 'info', 'all').map((i) => i.id),
    [3],
  );

  // source filters
  assert.deepEqual(
    filterEventsBySeverityAndSource(items, 'all', 'budget').map((i) => i.id),
    [1, 4],
  );
  assert.deepEqual(
    filterEventsBySeverityAndSource(items, 'all', 'governor').map((i) => i.id),
    [2],
  );
  assert.deepEqual(
    filterEventsBySeverityAndSource(items, 'all', 'relay').map((i) => i.id),
    [3, 5],
  );

  // combined filter
  assert.deepEqual(
    filterEventsBySeverityAndSource(items, 'warn', 'budget').map((i) => i.id),
    [4],
  );

  // no-op when all/all
  assert.deepEqual(
    filterEventsBySeverityAndSource(items, 'all', 'all').map((i) => i.id),
    [1, 2, 3, 4, 5],
  );

  // does not mutate input
  assert.equal(items.length, 5);
});

test('paused event buffer preserves events, caps growth and flushes on resume', () => {
  const buffer = createLiveEventBuffer(3);
  assert.deepEqual(buffer.flush(), []);
  buffer.push(event(1));
  buffer.push(event(2));
  buffer.push(event(1, 'task_started', 9999));
  buffer.push(event(3));
  buffer.push(event(4));
  assert.equal(buffer.size(), 3);
  const flushed = buffer.flush();
  assert.deepEqual(flushed.map((item) => item.id), [1, 4, 3]);
  assert.equal(buffer.size(), 0);
  assert.deepEqual(buffer.flush(), []);

  const large = createLiveEventBuffer();
  for (let id = 1; id <= LIVE_BUFFER_LIMIT + 10; id += 1) large.push(event(id));
  assert.equal(large.size(), LIVE_BUFFER_LIMIT);
  large.clear();
  assert.equal(large.size(), 0);
});

const validStatus = {
  running: true,
  port: 48125,
  url: 'http://127.0.0.1:48125/events',
  subscribers: 1,
  buffered: 2,
  droppedEvents: 0,
};

test('isEventStreamStatus validates droppedEvents and sibling telemetry fields', () => {
  assert.equal(isEventStreamStatus(validStatus), true);
  assert.equal(isEventStreamStatus({ ...validStatus, droppedEvents: 3 }), true);
  assert.equal(isEventStreamStatus({ ...validStatus, droppedEvents: 0 }), true);
  assert.equal(isEventStreamStatus(null), false);
  assert.equal(isEventStreamStatus([]), false);
  assert.equal(isEventStreamStatus({ ...validStatus, running: 'yes' }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, port: 70000 }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, port: 1.5 }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, url: 42 }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, subscribers: -1 }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, buffered: '2' }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, droppedEvents: undefined }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, droppedEvents: -1 }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, droppedEvents: 2.5 }), false);
  assert.equal(isEventStreamStatus({ ...validStatus, missing: true }), true);
});

test('parseEventStreamStatus accepts valid payloads and throws on malformed ones', () => {
  assert.deepEqual(parseEventStreamStatus(validStatus), validStatus);
  assert.throws(() => parseEventStreamStatus(null), /Malformed event stream status response/);
  assert.throws(() => parseEventStreamStatus({ ...validStatus, droppedEvents: 'x' }), /Malformed event stream status response/);
  assert.throws(() => parseEventStreamStatus({ running: true }), /Malformed event stream status response/);
});
