import test from 'node:test';
import assert from 'node:assert/strict';
import { reportTasksForStatus, taskCounts } from '../src/reportTasks.ts';

test('counts tasks in status order, including empty statuses', () => {
  assert.deepEqual(taskCounts([]), [0, 0, 0, 0]);
  assert.deepEqual(taskCounts([{ status: 'done' }, { status: 'todo' }, { status: 'done' }, { status: 'review' }]), [1, 0, 1, 2]);
});

test('shows review work by default and preserves single-status and all-task filters', () => {
  const tasks = [{ id: 'a', status: 'progress' }, { id: 'b', status: 'review' }, { id: 'c', status: 'done' }];
  assert.deepEqual(reportTasksForStatus(tasks), [tasks[1]]);
  assert.deepEqual(reportTasksForStatus(tasks, 'progress'), [tasks[0]]);
  assert.deepEqual(reportTasksForStatus(tasks, 'all'), tasks);
});
