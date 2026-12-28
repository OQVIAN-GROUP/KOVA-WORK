import { TASK_STATUSES, type TaskRecord, type TaskStatus } from './tasks.ts';

export type ReportTask = Pick<TaskRecord, 'id' | 'title' | 'status' | 'assignee'>;

export const reportLabels: Record<TaskStatus, string> = {
  todo: 'To do', progress: 'In progress', review: 'In review', done: 'Done',
};

export function taskCounts(tasks: readonly ReportTask[]): number[] {
  return TASK_STATUSES.map(status => tasks.filter(task => task.status === status).length);
}

export function reportTasksForStatus<T extends ReportTask>(tasks: T[], status: TaskStatus | 'all' = 'review'): T[] {
  return status === 'all' ? tasks : tasks.filter(task => task.status === status);
}
