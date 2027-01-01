import { loadWorkspaceProject, WORKSPACE_PROJECTS_CHANGED_EVENT } from './workspaceProjects';
import { useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { ChevronDown, File, Folder, Globe, ListTree, Terminal } from 'lucide-react';
import { Icon } from './screens/work-icons';
import { extractWorkspaceAgents, type AiAgentRecord } from './aiTeam';
import type { CapabilitiesState } from './capabilities';
import { parseDiffFiles } from './diffLogic';
import { findMatchingFolder, TRUSTED_REPOS_CHANGED_EVENT } from './pickFolder';
import type { WorkbenchView } from './workbenchLogic';
import './team-tools.css';

type Changes = { files: number; adds: number; dels: number; truncated: boolean };
type GitSummary = { ok: boolean; cwd: string; status: string; diff: string; truncated: boolean };

export default function TeamTools({ workspaceId, capabilities, onOpen }: {
  workspaceId: string | null;
  capabilities: CapabilitiesState;
  onOpen: (view: WorkbenchView) => void;
}) {
  const [open, setOpen] = useState(false);
  const [agents, setAgents] = useState<AiAgentRecord[] | null>(null);
  const [changes, setChanges] = useState<Changes | null>(null);
  const [teamError, setTeamError] = useState(false);
  const [changesError, setChangesError] = useState(false);
  const [loading, setLoading] = useState(false);
  const summaryRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setAgents(null);
    setChanges(null);
    setTeamError(false);
    setChangesError(false);
    setLoading(false);
    if (!open || !isTauri()) return;
    let alive = true;
    let request = 0;
    let pending = false;
    let queued = false;
    const refresh = async () => {
      if (document.hidden) return;
      if (pending) return;
      pending = true;
      setLoading(true);
      const current = ++request;
      const valid = () => alive && current === request;
      const team = workspaceId
        ? invoke<unknown>('ai_team_list', { workspaceId }).then(raw => {
          const rows = extractWorkspaceAgents(raw, workspaceId);
          if (valid()) { setAgents(rows); setTeamError(false); }
        }).catch(() => {
          if (valid()) { setAgents(null); setTeamError(true); }
        }) : Promise.resolve();
      const git = capabilities.gitReview && workspaceId && loadWorkspaceProject(workspaceId)
        ? invoke<string[]>('harness_trusted_repos_list').then(async repos => {
          if (!valid()) return null;
          const cwd = findMatchingFolder(repos, loadWorkspaceProject(workspaceId));
          if (!cwd) return null;
          const result = await invoke<GitSummary>('git_diff_summary', { cwd });
          if (!result.ok || result.cwd !== cwd) throw new Error('Git changes unavailable');
          const files = parseDiffFiles(result.diff);
          return {
            files: result.status.split('\n').filter(line => line.trim()).length,
            adds: files.reduce((sum, file) => sum + file.adds, 0),
            dels: files.reduce((sum, file) => sum + file.dels, 0),
            truncated: result.truncated,
          };
        }).then(result => {
          if (valid()) { setChanges(result); setChangesError(false); }
        }).catch(() => {
          if (valid()) { setChanges(null); setChangesError(true); }
        }) : Promise.resolve();
      await Promise.all([team, git]);
      pending = false;
      if (!alive) return;
      if (queued) { queued = false; void refresh(); }
      else setLoading(false);
    };
    const changed = () => {
      ++request;
      setChanges(null);
      setChangesError(false);
      if (pending) queued = true;
      else void refresh();
    };
    const visible = () => { if (!document.hidden) void refresh(); };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30000);
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, changed);
    window.addEventListener(WORKSPACE_PROJECTS_CHANGED_EVENT, changed);
    document.addEventListener('visibilitychange', visible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, changed);
      window.removeEventListener(WORKSPACE_PROJECTS_CHANGED_EVENT, changed);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [open, workspaceId, capabilities.gitReview]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!summaryRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        summaryRef.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const row = (agent: AiAgentRecord) => <div className="team-tools-agent" key={agent.id}>
    <span className="team-tools-agent-icon" data-kind={agent.kind}><Icon name={agent.icon === 'brand' ? 'sparkle' : agent.icon} size={17} /></span>
    <span className="team-tools-agent-name" title={agent.name}>{agent.name}</span>
    {agent.kind !== 'orchestrator' && <span className="team-tools-role" title={agent.department}>{agent.department}</span>}
    <span className="team-tools-status"><i data-online={agent.online} />
      {agent.online ? agent.status === 'Working' ? 'Running' : agent.status === 'In queue' ? 'Queued' : 'Active' : 'Offline'}
    </span>
  </div>;

  return <div className="team-tools">
    {capabilities.files && <button type="button" className="team-tools-button" title="Files" aria-label="Files" onClick={() => onOpen('files')}><Folder /></button>}
    {capabilities.terminal && <button type="button" className="team-tools-button" title="Terminal" aria-label="Terminal" onClick={() => onOpen('terminal')}><Terminal /></button>}
    {capabilities.browser && <button type="button" className="team-tools-button" title="Browser" aria-label="Browser" onClick={() => onOpen('browser')}><Globe /></button>}
    <div className="team-tools-anchor" ref={summaryRef}>
      <button type="button" className="team-tools-button" title="Team summary" aria-label="Team summary" aria-expanded={open}
        onClick={() => setOpen(value => !value)}><ListTree /></button>
      {open && <section className="team-tools-popover" aria-label="Team summary">
        <button type="button" className="team-tools-heading" onClick={() => setOpen(false)}>Team summary <ChevronDown size={16} /></button>
        <div className="team-tools-section">
          <div className="team-tools-label">Orchestrator</div>
          {agents?.filter(a => a.kind === 'orchestrator').map(row)}
          {!agents?.some(a => a.kind === 'orchestrator') && <div className="team-tools-empty">{teamError ? 'Team unavailable' : loading && !agents ? 'Loading…' : 'No orchestrator'}</div>}
        </div>
        <div className="team-tools-section">
          <div className="team-tools-label">Agents</div>
          {agents?.filter(a => a.kind !== 'orchestrator').map(row)}
          {!agents?.some(a => a.kind !== 'orchestrator') && <div className="team-tools-empty">{teamError ? 'Team unavailable' : loading && !agents ? 'Loading…' : 'No agents'}</div>}
        </div>
        {capabilities.gitReview && <div className="team-tools-section">
          <div className="team-tools-label">Changes</div>
          <button type="button" className="team-tools-changes" onClick={() => { setOpen(false); onOpen('changes'); }}>
            <File size={17} /><span>{changes ? `${changes.files} file${changes.files === 1 ? '' : 's'}` : changesError ? 'Unavailable' : loading && workspaceId && loadWorkspaceProject(workspaceId) ? 'Loading…' : 'No project'}</span>
            {changes && <span className="team-tools-totals"><b>+{changes.adds}{changes.truncated ? '+' : ''}</b><em>−{changes.dels}{changes.truncated ? '+' : ''}</em></span>}
          </button>
        </div>}
      </section>}
    </div>
  </div>;
}
