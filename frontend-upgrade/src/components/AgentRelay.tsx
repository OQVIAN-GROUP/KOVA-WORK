import { useMemo, type CSSProperties } from 'react';
import './AgentRelay.css';
import { AgentAvatar } from './AgentAvatar';

type Agent = { id: string; name: string; role: string; kind: string; avatar?: string | null; supervisorId?: string | null };
type Node = { agent: Agent; parent?: Node; x: number; y: number; color: string; index: number };
const colors = ['#46bfa6', '#a689ff', '#fc995c'];
const step = 68;
const shortRoles = new Map([
  ['Engineering execution agent', 'Engineering'],
  ['Requirements & planning agent', 'Planning'],
  ['Testing & quality agent', 'Testing'],
  ['Release & operations manager', 'Operations'],
]);

function layout(agents: readonly Agent[]) {
  const lead = agents.find(a => a.kind === 'orchestrator');
  const ids = new Set(agents.map(a => a.id));
  const children = new Map<string | undefined, Agent[]>();
  for (const a of agents) {
    const supervisor = a.kind === 'orchestrator' ? undefined : a.supervisorId || lead?.id;
    const parent = supervisor && ids.has(supervisor) ? supervisor : undefined;
    const group = children.get(parent) ?? [];
    group.push(a);
    children.set(parent, group);
  }

  const nodes: Node[] = [];
  const seen = new Set<string>();
  let top = 0, width = 0, index = 0;
  function visit(agent: Agent, parent?: Node) {
    if (seen.has(agent.id)) return;
    seen.add(agent.id);
    const start = top;
    const x = parent ? parent.x + (parent.agent.kind === 'orchestrator' ? 186 : 273) : 0;
    const node: Node = { agent, parent, x, y: 0, index, color: colors[index % colors.length] };
    if (agent.kind !== 'orchestrator') index++;
    nodes.push(node);
    width = Math.max(width, x + (agent.kind === 'orchestrator' ? 104 : 193));
    for (const child of children.get(agent.id) ?? []) visit(child, node);
    if (top === start) top += step;
    node.y = (start + top) / 2;
  }
  for (const root of children.get(undefined) ?? []) {
    visit(root);
    if ((children.get(root.id)?.length ?? 0) < 2) top += 48;
  }
  // Keep disconnected cycles in imported rosters visible without looping.
  for (const agent of agents) if (!seen.has(agent.id)) visit(agent);
  return { nodes, width, height: top };
}

function Mark({ index }: { index: number }) {
  return <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
    {index % 3 === 0 ? Array.from({length: 10}, (_, i) =>
      <rect key={i} x="10.65" y="1" width="2.7" height="7.9" rx="1.35" transform={`rotate(${i * 36} 12 12)`} />
    ) : index % 3 === 1 ?
      <path d="M12 12A10 10 0 0 1 2 2h10zm0 0a10 10 0 0 1 10-10v10zm0 0a10 10 0 0 1 10 10H12zm0 0A10 10 0 0 1 2 22V12z" /> :
      <path d="m1 18 7-13h4l-7 13zm6 0 7-13h4l-7 13zm6 0 5.2-9.6L23 18z" />}
  </svg>;
}

export default function AgentRelay({ agents, selectedId, onSelect }: {
  agents: readonly Agent[]; selectedId: string; onSelect: (id: string) => void;
}) {
  const { nodes, width, height } = useMemo(() => layout(agents), [agents]);
  if (!nodes.length) return null;
  const selected = nodes.find(node => node.agent.id === selectedId);
  const branch = new Set<Node>();
  for (let node = selected; node; node = node.parent) branch.add(node);
  return <div className="agent-relay" role="group" aria-label="Team reporting structure">
    <div className="agent-relay__chart" style={{width, height}}>
      <svg width={width} height={height} aria-hidden="true" fill="none">
        {nodes.map(node => {
          const { parent, x, y, agent } = node;
          if (!parent) return null;
          const start = parent.x + (parent.agent.kind === 'orchestrator' ? 81 : 193);
          const bend = (x - start) * .56;
          const d = `M${start} ${parent.y} C${start + bend} ${parent.y} ${x - bend} ${y} ${x} ${y}`;
          return <g key={agent.id} stroke={branch.has(node) ? selected?.color : 'currentColor'} strokeLinecap="round">
            <path d={d} strokeWidth="1.5" opacity={branch.has(node) ? .82 : .14} />
            {node === selected && [.36,.22,.11,.04].map((length, i) =>
              <path key={length} d={d} className="agent-relay__pulse" pathLength="1"
                stroke={i === 3 ? 'white' : undefined} strokeWidth={4 - i * .62}
                strokeDasharray={`${length} 2`} strokeOpacity={.34 + i * .2} opacity="0" />)}
          </g>;
        })}
      </svg>
      {nodes.map((node, i) => {
        const {agent, parent, x, y} = node;
        const hub = agent.kind === 'orchestrator';
        const label = [agent.name, hub ? 'Orchestrator' : '', agent.role,
          parent ? 'Reports to ' + parent.agent.name : ''].filter(Boolean).join(' · ');
        return <button key={agent.id} type="button" title={label} aria-label={label}
          className={hub ? 'agent-relay__source' : 'agent-relay__option'} aria-pressed={node === selected}
          style={{left: x, top: y, '--ar-tint': hub && branch.has(node) ? selected?.color : node.color} as CSSProperties}
          onClick={() => onSelect(agent.id)}
          onKeyDown={event => {
            const keys = ['ArrowDown','ArrowRight','ArrowUp','ArrowLeft','Home','End'];
            if (!keys.includes(event.key)) return;
            event.preventDefault();
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 :
              (i + (keys.indexOf(event.key) < 2 ? 1 : -1) + nodes.length) % nodes.length;
            event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
            onSelect(nodes[next].agent.id);
          }}>
          {hub ? <>
            {agent.avatar ? <AgentAvatar value={agent.avatar} /> : <svg key={branch.has(node) ? selectedId : ''} viewBox="0 0 28 28" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              {[0,90,180,270].map(angle => <path key={angle} d="M14 14C14 3 19 1 22 4C26 8 20 14 14 14Z" transform={`rotate(${angle} 14 14)`} />)}
            </svg>}
            <span>Orchestrator<strong>{agent.name}</strong></span>
          </> : <>
            <span className="agent-relay__mark">{agent.avatar ? <AgentAvatar value={agent.avatar} /> : <Mark index={node.index} />}</span>
            <span className="agent-relay__text">{agent.name}<small>{shortRoles.get(agent.role) ?? agent.role}</small></span>
          </>}
        </button>;
      })}
    </div>
  </div>;
}
