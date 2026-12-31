import { useMemo } from 'react';
import { supervisorOptions, type AiAgentRecord } from '../aiTeam';
import type { PromptBarModel } from './PromptBar';
import ProviderModel from './ProviderModel';
import { AgentAvatar } from './AgentAvatar';
import AgentRelay from './AgentRelay';
import './TeamHierarchy.css';

type Member = Pick<AiAgentRecord, 'id' | 'name' | 'role' | 'department' | 'status' | 'kind' | 'supervisorId' | 'model' | 'provider' | 'avatar' | 'bio' | 'description' | 'goal'>;
type Change = Pick<Member, 'model' | 'supervisorId'> & Partial<Pick<Member, 'kind' | 'provider'>>;

export default function TeamHierarchy({ team, agent, models, busy, task, onSelect, onChange }: {
  team: Member[];
  agent: Member;
  models: PromptBarModel[];
  busy?: boolean;
  task?: string;
  onSelect: (id: string) => void;
  onChange: (change: Change) => void;
}) {
  // The desktop store orders records by last edit. Keep branches stationary when saving.
  const roster = useMemo(() => [...team].sort((a,b) => a.id.localeCompare(b.id)), [team]);
  const lead = roster.find(a => a.kind === 'orchestrator');
  const root = agent.kind === 'orchestrator';
  const options = useMemo(() => supervisorOptions(roster, agent.id), [roster, agent.id]);
  const parent = root ? undefined : agent.supervisorId ?? lead?.id;
  const position = root ? 'Orchestrator' : agent.kind === 'manager' ? 'Manager' :
    agent.kind === 'assistant' ? 'Assistant' : parent && roster.find(a => a.id === parent)?.kind !== 'orchestrator' ? 'Worker' : 'Employee';
  return <section className="team-hierarchy" aria-label="Department hierarchy">
    <AgentRelay agents={roster} selectedId={agent.id} onSelect={onSelect} />
    <aside className="team-profile" aria-label="Selected agent">
      <header>
        {agent.avatar && <AgentAvatar value={agent.avatar} />}
        <strong>{agent.name}</strong>
        <span className="team-state" data-working={!!task || agent.status === 'Working'}>
          {task ? 'Working' : agent.status === 'Ready' ? 'Idle' : agent.status}
        </span>
      </header>
      <div>{position} · {agent.department}</div>
      <small>{agent.role}</small>
      {(agent.bio || agent.description || agent.goal) && <dl>
        {agent.bio && <><dt>Bio</dt><dd>{agent.bio}</dd></>}
        {agent.description && <><dt>Description</dt><dd>{agent.description}</dd></>}
        {agent.goal && <><dt>Goal</dt><dd>{agent.goal}</dd></>}
      </dl>}
      {task && <small>In progress · {task}</small>}
      <label>Reports to
        <select disabled={busy} value={root ? ':orchestrator' : parent ?? ''} onChange={event => {
          const value = event.target.value;
          if (value === ':orchestrator') onChange({kind:'orchestrator', supervisorId:null});
          else if (root) onChange({kind:'employee', supervisorId:null});
          else onChange({supervisorId:value || null});
        }}>
          {root && <option value=":orchestrator">Orchestrator · No supervisor</option>}
          {!lead && <option value="">Unassigned</option>}
          {options.map(a => <option key={a.id} value={a.id}>{a.name} · {a.kind === 'orchestrator' ? 'Orchestrator' : a.role}</option>)}
          {!root && agent.kind !== 'assistant' && <option value=":orchestrator">Make orchestrator</option>}
          {root && <option value="">Change to employee</option>}
        </select>
      </label>
      <ProviderModel models={models} provider={agent.provider} model={agent.model} disabled={busy}
        onChange={(provider, model) => onChange({provider, model})} />
    </aside>
  </section>;
}
