import { useState } from 'react';
import type { TaskAgentRequest } from '../taskAgentRequest';
import type { TaskRecord } from '../tasks';
import { Icon } from './work-icons';

export default function TaskAgentEntry({ workspace, workspaceId, task, onOpenAgent, preview = false }: {
  workspace: TaskAgentRequest['workspace'];
  workspaceId: string | null;
  task: Pick<TaskRecord, 'title' | 'assignee' | 'area'>;
  onOpenAgent: (request: TaskAgentRequest) => void;
  preview?: boolean;
}) {
  const [draft, setDraft] = useState('');
  const placeholder = preview ? `Ask ${task.assignee.name}…` : `Note for ${task.assignee.name}…`;
  return <form className="astra-task-agent" onSubmit={event => {
    event.preventDefault();
    onOpenAgent({
      workspace,
      workspaceId,
      name: task.assignee.name,
      area: task.area,
      draft: `Task: ${task.title} — ${draft.trim()}`,
    });
  }}>
    <input
      aria-label={placeholder}
      placeholder={placeholder}
      value={draft}
      required
      maxLength={7500}
      onChange={event => setDraft(event.target.value)}
    />
    <button type="submit" disabled={!draft.trim()} aria-label={preview ? 'Open demo draft in AI Team' : 'Open draft in agent session history'}>
      <Icon name="send" size={19} />
    </button>
    <p className="astra-task-agent-note">Draft only — the note is placed in the agent's session history. No run is started.</p>
  </form>;
}
