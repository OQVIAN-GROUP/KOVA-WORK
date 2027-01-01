import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import BranchedMenu from './components/BranchedMenu';
import ProjectDirectory from './ProjectDirectory';
import { findMatchingFolder } from './folderPaths';
import { loadWorkspaceProject, loadWorkspaceProjects, selectWorkspaceProject, WORKSPACE_PROJECTS_CHANGED_EVENT } from './workspaceProjects';
import { Icon, type WorkIconName } from './screens/work-icons';
import type { createWorkspaceController } from './workspaceController';
import type { ChatSessionItem } from './chatSessions';
import { emitTrustedReposChanged, pickAndTrustFolder, TRUSTED_REPOS_CHANGED_EVENT } from './pickFolder';
import { invoke } from '@tauri-apps/api/core';
import { safeGetItem, safeSetItem } from './storage';
import './sidebar.css';

type Props = {
  collapsed: boolean;
  onCollapse: () => void;
  mark: React.ReactNode;
  workspaceMode: boolean;
  controller: ReturnType<typeof createWorkspaceController>;
  section: string;
  sessions: ChatSessionItem[];
  activeSessionId: string | null;
  onMode: (workspace: boolean) => void;
  onNew: () => void;
  onSearch: () => void;
  files: boolean;
  onSession: (session: ChatSessionItem) => void;
  onNavigate: (page: string) => void;
  onSettings: (section: 'general' | 'extensions' | 'schedules' | 'capabilities') => void;
  onTools: (view: 'launcher' | 'kits') => void;
  onHistory: () => void;
  onShortcuts: () => void;
  onContact: () => void;
  onError: (message: string) => void;
  onProjectFile: (root: string, path: string) => void;
  available: boolean;
  kits: boolean;
};

const workspaceGroups: { label: string; pages: [string, WorkIconName][] }[] = [
  { label: 'Workspace', pages: [['Tasks','check-square'], ['AI Team','users'], ['Report','file-text'], ['Meetings','calendar']] },
  { label: 'Tools', pages: [['Extensions','cube'], ['MCP','branch'], ['Plugins','cube'], ['Skills','sparkle'], ['Connectors','plug'], ['Context explorer','folder'], ['Terminal','code'], ['Checkpoints','check-circle'], ['Vault','database']] },
  { label: 'Monitoring', pages: [['Live dashboard','activity'], ['Harness tools','shield'], ['Governor','shield'], ['Evals','flask'], ['Jobs','board'], ['Audit log','list'], ['Diagnostics','activity'], ['Webhook server','branch']] },
];

function folderName(path: string) {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

function Whiteboard({ scope, onClose }: { scope: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const key = 'kova-whiteboard-' + scope;
  const [text, setText] = useState(() => safeGetItem(key) ?? '');
  const [saved, setSaved] = useState(true);
  const close = () => {
    if (saved || window.confirm('Your changes could not be saved. Discard them?')) onClose();
  };
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="kova-whiteboard" onCancel={event => { event.preventDefault(); close(); }}>
    <header><h2>Whiteboard</h2><button type="button" aria-label="Close whiteboard" onClick={close}><Icon name="close" size={18} /></button></header>
    {!saved && <p role="alert">Could not save these notes locally. Copy them before closing.</p>}
    <textarea aria-label="Whiteboard notes" placeholder="Write notes, ideas, or a plan…" value={text}
      onChange={event => { const next = event.target.value; setText(next); setSaved(safeSetItem(key, next)); }} />
  </dialog>;
}

export default function Sidebar(props: Props) {
  const { collapsed, controller } = props;
  const { snapshot, busy } = useSyncExternalStore(controller.subscribe, controller.getState);
  const [repos, setRepos] = useState<string[]>([]);

  const [projectsRevision, setProjectsRevision] = useState(0);
  const [modeOpen, setModeOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [whiteboard, setWhiteboard] = useState(false);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!props.available) return;
    let alive = true;
    const refresh = (event?: Event) => {
      const list = (event as CustomEvent<{ repos?: string[] }> | undefined)?.detail?.repos;
      if (list) { setRepos(list); return; }
      void invoke<string[]>('harness_trusted_repos_list').then(result => {
        if (alive && Array.isArray(result)) setRepos(result.filter(p => typeof p === 'string'));
      }).catch(() => {});
    };
    refresh();
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, refresh);
    window.addEventListener('focus', refresh);
    return () => { alive = false; window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, refresh); window.removeEventListener('focus', refresh); };
  }, [props.available]);
  useEffect(() => {
    const refresh = () => setProjectsRevision(revision => revision + 1);
    window.addEventListener(WORKSPACE_PROJECTS_CHANGED_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(WORKSPACE_PROJECTS_CHANGED_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);
  useEffect(() => {
    if (!modeOpen && !profileOpen) return;
    const down = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) { setModeOpen(false); setProfileOpen(false); }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setModeOpen(false); setProfileOpen(false); }
    };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  }, [modeOpen, profileOpen]);

  const workspaceId = snapshot?.activeId;
  const workspace = snapshot?.workspaces.find(item => item.id === workspaceId);
  // Only show projects that are still trusted by the desktop backend.
  const { projects, selected } = useMemo(() => {
    const projects = workspaceId ? loadWorkspaceProjects(workspaceId).flatMap(path => {
      const trusted = findMatchingFolder(repos, path);
      return trusted ? [trusted] : [];
    }) : [];
    const selected = workspaceId ? findMatchingFolder(projects, loadWorkspaceProject(workspaceId)) ?? '' : '';
    return { projects, selected };
  }, [workspaceId, repos, projectsRevision]);
  const projectItems = useMemo(() => projects.map(path => ({ value: path, label: folderName(path), children: [] })), [projects]);
  const onProjectFile = useRef(props.onProjectFile);
  onProjectFile.current = props.onProjectFile;
  const openProjectFile = useCallback((project: string, path: string) => {
    if (project !== selected && workspaceId && selectWorkspaceProject(workspaceId, project)) {
      emitTrustedReposChanged({ selected: project });
    }
    onProjectFile.current(project, path);
  }, [selected, workspaceId]);

  async function addProject() {
    if (!workspaceId) return;
    try {
      const path = await pickAndTrustFolder(undefined, workspaceId);
      if (path) props.onNew();
    } catch (error) { props.onError(error instanceof Error ? error.message : String(error)); }
  }
  function row(label: string, icon: WorkIconName, action: () => void, active = false) {
    return <button key={label} type="button" className="ks-row" title={collapsed ? label : undefined}
      aria-label={collapsed ? label : undefined} aria-current={active ? 'page' : undefined} onClick={action}>
      <Icon name={icon} size={17} strokeWidth={1.7} /><span>{label}</span>
    </button>;
  }
  return <aside id="kova-sidebar" ref={root} className="kova-sidebar" aria-label="Sidebar" data-collapsed={collapsed || undefined}>
    <div className="ks-brand">
      <button type="button" className="ks-mark" onClick={props.onCollapse} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>{props.mark}</button>
      {!collapsed && <div className="ks-mode">
        <button type="button" className="ks-mode-trigger" aria-expanded={modeOpen} onClick={() => { setModeOpen(v => !v); setProfileOpen(false); }}>
          {props.workspaceMode ? 'Workspace' : 'Chat'} <Icon name="chevron-down" size={13} />
        </button>
        {modeOpen && <div className="ks-popover">
          {([false, true] as const).map(mode => <button key={String(mode)} type="button" onClick={() => { props.onMode(mode); setModeOpen(false); }}>
            <Icon name={mode ? 'layers' : 'message'} size={16} />{mode ? 'Workspace' : 'Chat'}
            {props.workspaceMode === mode && <Icon name="check" size={15} />}
          </button>)}
        </div>}
      </div>}
    </div>
    <div className="ks-scroll">
      {props.workspaceMode ? workspaceGroups.map(group => <section key={group.label} className="ks-section">
        {!collapsed && <h2>{group.label}</h2>}
        {group.pages.map(([name, icon]) => row(name, icon, () => props.onNavigate(name), props.section === name))}
      </section>) : <>
        <section className="ks-primary">
          {row('New chat', 'pencil', props.onNew)}
          {row('Search chats', 'search', props.onSearch)}
          {row('Whiteboard', 'board', () => setWhiteboard(true))}
        </section>
        <section className="ks-section">
          {!collapsed && <div className="ks-section-head"><h2>Projects</h2>
            <button type="button" title="Add project folder" aria-label="Add project folder" disabled={!props.available} onClick={() => void addProject()}><Icon name="plus" size={16} /></button>
          </div>}
          {collapsed ? row('Projects', 'folder', props.onCollapse) : workspace && (
            projects.length ? <BranchedMenu
              key={workspace.id}
              className="ks-project-tree"
              label="Project folders"
              items={projectItems}
              active={selected}
              defaultOpen={-1}
              color="var(--shell-ink, var(--text))"
              accentColor="var(--shell-mark, var(--text))"
              lineColor="var(--shell-line, #444)"
              width={240}
              rowHeight={36}
              indent={40}
              trunk={14}
              radius={10}
              drawDuration={400}
              foldDuration={300}
              renderGroup={index => <ProjectDirectory key={projects[index]} root={projects[index]} dir={projects[index]} files={props.files}
                onFile={openProjectFile} />}
            /> : <div className="ks-empty-project">
              <button type="button" disabled={!props.available} onClick={() => void addProject()}>Add folder</button>
            </div>
          )}
        </section>
        <section className="ks-section ks-recent">
          {!collapsed && <div className="ks-section-head"><h2>Recent chats</h2>
            <button type="button" title="Browse all chats" aria-label="Browse all chats" onClick={props.onSearch}><Icon name="ellipsis" size={16} /></button>
          </div>}
          {collapsed ? row('Recent chats', 'message', props.onSearch) : props.sessions.slice(0, 12).map(session =>
            row(session.title, 'message', () => props.onSession(session), props.activeSessionId === session.id))}
        </section>
      </>}
      {props.workspaceMode && <section className="ks-section ks-tools">
        {!collapsed && <h2>Agent tools</h2>}
        {row('Workbench', 'layers', () => props.onTools('launcher'))}
        {props.kits && row('Kits', 'cube', () => props.onTools('kits'))}
        {row('Code history', 'code', props.onHistory)}
        {row('Routines', 'calendar', () => props.onSettings('schedules'))}
        {row('Capabilities', 'gear', () => props.onSettings('capabilities'))}
      </section>}
    </div>
    <footer className="ks-footer">
      <div className="ks-profile">
        <button type="button" className="ks-profile-trigger" aria-label="Account and settings" aria-expanded={profileOpen}
          onClick={() => { setProfileOpen(v => !v); setModeOpen(false); }}>
          <span className="ks-avatar"><Icon name="user" size={17} /></span>{!collapsed && <span>Account</span>}
        </button>
        {profileOpen && <div className="ks-popover">
          <button type="button" onClick={() => { props.onNavigate('Workspace settings'); setProfileOpen(false); }}><Icon name="gear" size={16} />Settings</button>
          <button type="button" onClick={() => { props.onSettings('general'); setProfileOpen(false); }}><Icon name="user" size={16} />Profile</button>
          <button type="button" onClick={() => { props.onSettings('extensions'); setProfileOpen(false); }}><Icon name="cube" size={16} />Extensions settings</button>
          <button type="button" onClick={() => { props.onShortcuts(); setProfileOpen(false); }}><Icon name="list" size={16} />Keyboard shortcuts</button>
          <button type="button" onClick={() => { props.onContact(); setProfileOpen(false); }}><Icon name="external" size={16} />Contact us</button>
        </div>}
      </div>
      <div id="sidebar-context" />
    </footer>
    {whiteboard && <Whiteboard key={snapshot?.activeId} scope={snapshot?.activeId ?? 'default'} onClose={() => setWhiteboard(false)} />}
  </aside>;
}
