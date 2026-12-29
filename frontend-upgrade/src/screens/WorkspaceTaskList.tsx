import type { TaskRecord, TaskStatus } from '../tasks';
import { taskStatusLabel } from '../tasks';
import { Icon } from './work-icons';

type ListedTask = Pick<TaskRecord, 'id' | 'title' | 'status' | 'assignee' | 'due' | 'completed'>;

export function revealTaskDetails() {
  if (!window.matchMedia('(max-width: 850px)').matches) return;
  requestAnimationFrame(() => {
    const sheet = document.getElementById('workspace-task-details');
    sheet?.focus({ preventScroll: true });
    sheet?.scrollIntoView({ block: 'start' });
  });
}

export function TaskStatusMark({ status }: { status: TaskStatus }) {
  return <span className={`astra-task-mark astra-task-mark--${status}`} aria-hidden="true">
    {status === 'done' && <Icon name="check" size={13} />}
  </span>;
}

export default function WorkspaceTaskList({ tasks, title, selectedId, onSelect }: {
  tasks: ListedTask[];
  title: string;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  return <div className="astra-task-list">
    <table>
      <caption className="ox-sr">{title} in list view</caption>
      <thead><tr><th scope="col">Task</th><th scope="col">Owner</th><th scope="col">Due</th><th scope="col">State</th></tr></thead>
      <tbody>
        {tasks.map(task => <tr key={task.id} className={task.id === selectedId ? 'is-selected' : undefined}>
          <td>
            <button type="button" aria-controls="workspace-task-details" aria-pressed={task.id === selectedId} onClick={() => onSelect(task.id)}>
              <TaskStatusMark status={task.status} />
              <span>{task.title}</span>
            </button>
          </td>
          <td>{task.assignee.name}</td>
          <td><span className="astra-task-date"><Icon name="calendar" size={19} />
            {(task.status === 'done' ? task.completed ?? 'Completed' : task.due).replace(/^(Due|Completed) /, '')}
          </span></td>
          <td>{taskStatusLabel(task.status)}</td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}
