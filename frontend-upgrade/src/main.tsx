import React, { useCallback, useEffect, useRef, useState } from 'react';
import { extractReleaseUpdate } from './engineRouting';
import { type OperationsTab } from './screens/OperationsHub';
import WorkspaceSwitcher from './WorkspaceSwitcher';
const CommandPalette = React.lazy(() => import('./CommandPalette'));
const FirstRunWizard = React.lazy(() => import('./FirstRunWizard'));
const OperationsHub = React.lazy(() => import('./screens/OperationsHub'));
const Vault = React.lazy(() => import('./screens/Vault'));
const Recent = React.lazy(() => import('./screens/Recent'));
const WebhookServer = React.lazy(() => import('./screens/WebhookServer'));
const Groups = React.lazy(() => import('./screens/Groups'));
const Connected = React.lazy(() => import('./screens/Connected'));
const HarnessTools = React.lazy(() => import('./screens/HarnessTools'));
const Jobs = React.lazy(() => import('./screens/Jobs'));
const Settings = React.lazy(() => import('./screens/Settings'));
const ContextExplorer = React.lazy(() => import('./screens/ContextExplorer'));
const Terminal = React.lazy(() => import('./screens/Terminal'));
const MemoryBrowser = React.lazy(() => import('./MemoryBrowser'));
const ShortcutsHelp = React.lazy(() => import('./ShortcutsHelp'));
const ConnectProviderModal = React.lazy(() => import('./components/ConnectProviderModal'));
const Report = React.lazy(() => import('./screens/Report'));
const MeetingRoom = React.lazy(() => import('./screens/MeetingRoom'));
const Tasks = React.lazy(() => import('./screens/Tasks'));
const AiTeam = React.lazy(() => import('./screens/AiTeam'));
import Extensions from './screens/Extensions';
const Connectors = React.lazy(() => import('./screens/Connectors'));
import { resetWizardCompletion } from './FirstRunWizard';
import { isOperationsTab } from './screens/OperationsHub';
import ToastCenter from './ToastCenter';
import { SplashFeather } from './components/SplashFeather';
import { Icon as PageIcon, type WorkIconName } from './screens/work-icons';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createRoot } from 'react-dom/client';
import './tokens.css';
import './style.css';
import './shell.css';
import './polish.css';
import './branched-sidebar.css';
import './motion.css';
import './screens/ops-studio.css';
import HomeComposer from './HomeComposer';
import KovaStatusPanel from './KovaStatusPanel';
import KovaWorkRun from './KovaWorkRun';
import KovaWorkbench from './KovaWorkbench';
import { WORKBENCH_LAUNCHER_ITEMS, type WorkbenchView, type WorkbenchWidthMode } from './workbenchLogic';
import FloatingAgent from './FloatingAgent';
import BgProcessIndicator from './components/BgProcessIndicator';
import { isShortcutsHelpTrigger } from './shortcuts';
import { safeGetItem, safeSetItem } from './storage';
import { isCliProviderId, isOpenCodeFreeModel, DEFAULT_LAST_MODEL, loadLastModel, saveLastModel, type CliProviderId, type LastModelSelection } from './lastModel';
import { filterChatSessions, loadChatSessions, MAX_CHAT_SESSIONS, prependChatSession, refineSessionTitle, removeChatSession, saveChatSessions, type ChatSessionItem } from './chatSessions';
import { deleteSessionTurns, pruneOrphanedSessionTurns, resolveEngineSessionId } from './sessionTurns';
import { deleteSession, renameSession, searchSessions, type SessionSummary } from './engineRuntimeIpc';
import { errorText, LOCAL_SESSION_TITLE_MAX_CHARS, mergeSessionSearchResults, parseSessionSearchResults, parseSessionSummary, sanitizeSessionTitle, SESSION_SEARCH_DEBOUNCE_MS, SESSION_SEARCH_LIMIT, sessionSummaryToChatItem, shouldRunSessionSearch } from './sessionIpc';
import { emitToast } from './toastLogic';
import { loadKits, mergeKits, saveKits, type KitItem, type KitKind } from './kits';
import { CAPABILITIES_CHANGED_EVENT, loadCapabilities, saveCapabilities, type CapabilitiesState } from './capabilities';
import { isValidRoomId } from './relayChat';
import { applyReducedMotion, applyTheme, formatSettingsHash, parseSettingsSectionFromHash, persistBrowserPreferences, readBrowserSettings } from './settingsLogic';
import kovaLogo from './assets/kova-logo.png';
import './screens/settings.css';
import './compact-type.css';
import type { ReportTask } from './reportTasks';

const MeetingRoomView = React.memo(MeetingRoom);
const TasksView = React.memo(Tasks);
const AiTeamView = React.memo(AiTeam);

type Workspace = 'company' | 'personal';
const pageIcons: Record<string, WorkIconName> = {
  'KOVA Agent': 'home', 'Report': 'file-text', 'Recent': 'message',
  'Connected': 'user', 'Groups': 'users', 'Meetings': 'calendar',
  'Tasks': 'check-square', 'AI Team': 'layers', 'Operations': 'activity',
  'Context explorer': 'folder', 'Terminal': 'code', 'Live dashboard': 'activity',
  'Harness tools': 'shield', 'Governor': 'shield', 'Evals': 'flask', 'Jobs': 'board', 'Audit log': 'list', 'Diagnostics': 'activity',
  'Webhook server': 'branch', 'Workspace settings': 'gear', 'Checkpoints': 'check-circle', 'Vault': 'database',
  'Extensions': 'cube', 'MCP': 'branch', 'Plugins': 'cube', 'Skills': 'sparkle', 'Connectors': 'activity',
};
type SidebarMode = 'chat' | 'workspace';
type SidebarItem = { id: string; label: string; icon: WorkIconName };
const chatSidebarItems: SidebarItem[] = [
  { id: 'KOVA Agent', label: 'New session', icon: 'pencil' },
  { id: 'Recent', label: 'Recent', icon: 'message' },
  { id: 'Connected', label: 'Connected', icon: 'user' },
  { id: 'Groups', label: 'Groups', icon: 'users' },
];
const workspaceSidebarItems: SidebarItem[] = [
  { id: 'Meetings', label: 'Meetings', icon: 'calendar' },
  { id: 'Tasks', label: 'Tasks', icon: 'check-square' },
  { id: 'AI Team', label: 'AI Team', icon: 'layers' },
  { id: 'MCP', label: 'MCP', icon: 'branch' },
  { id: 'Plugins', label: 'Plugins', icon: 'cube' },
  { id: 'Skills', label: 'Skills', icon: 'sparkle' },
  { id: 'Connectors', label: 'Connectors', icon: 'activity' },
  { id: 'Terminal', label: 'Terminal', icon: 'code' },
  { id: 'Report', label: 'Report', icon: 'file-text' },
  { id: 'Operations', label: 'Operations', icon: 'activity' },
];
const sidebarItems: SidebarItem[] = [...chatSidebarItems, ...workspaceSidebarItems];
const chatItemIds = new Set(chatSidebarItems.map(item => item.id));
const workspaceItemIds = new Set(workspaceSidebarItems.map(item => item.id));
function modeForSection(sectionId: string): SidebarMode | null {
  if (chatItemIds.has(sectionId)) return 'chat';
  if (workspaceItemIds.has(sectionId) || isOperationsTab(sectionId)) return 'workspace';
  return null;
}
const sections = Object.keys(pageIcons);
const paths: Record<string, string> = {
  home: 'M3 10 12 3l9 7v10h-6v-6H9v6H3z',
  chat: 'M4 5h16v11H9l-5 4z',
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  settings: 'M12 3l3 2 4 1 1 4 2 2-2 3-1 4-4 1-3 2-3-2-4-1-1-4-2-3 2-2 1-4 4-1z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  search: 'M16 16l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
};
function Icon({ name }: { name: string }) {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name] ?? paths.grid} /></svg>;
}
function App() {
  const [workspace,setWorkspace] = useState<Workspace>('company');
  const [workspaceId,setWorkspaceId] = useState<string | null>(null);
  const [previewTasks,setPreviewTasks] = useState<ReportTask[] | null>(null);
  const available = isTauri();
  const [section,setSection] = useState(() => parseSettingsSectionFromHash(window.location.hash) ? 'Workspace settings' : 'KOVA Agent');
  const [opsTab,setOpsTab] = useState<OperationsTab>('Live dashboard');
  const [sidebarMode,setSidebarMode] = useState<SidebarMode>('chat');
  const [lastChatSection,setLastChatSection] = useState('KOVA Agent');
  const [lastWorkspaceSection,setLastWorkspaceSection] = useState('Tasks');
  const [lastSection,setLastSection] = useState('KOVA Agent');
  const inSettings = section === 'Workspace settings';
  const inOperations = section === 'Operations' || isOperationsTab(section);
  const visibleSidebarItems = sidebarMode === 'chat' ? chatSidebarItems : workspaceSidebarItems;
  function navigateSection(rawNext: string) {
    if (rawNext === 'Appearance') {
      openSettingsSection('appearance');
      return;
    }
    const next = rawNext === 'Relay chat' ? 'Recent' : rawNext === 'Swarm graph' ? 'Live dashboard' : rawNext;
    if (section !== 'Workspace settings' && next === 'Workspace settings') {
      setLastSection(section);
    }
    const nextMode = modeForSection(next);
    if (nextMode === 'chat') {
      setSidebarMode('chat');
      setLastChatSection(next);
    } else if (nextMode === 'workspace') {
      setSidebarMode('workspace');
      setLastWorkspaceSection(isOperationsTab(next) ? 'Operations' : next);
    }
    if (isOperationsTab(next)) {
      setOpsTab(next);
      setSection('Operations');
      return;
    }
    setSection(next);
  }
  const openTasksFromTeam = useCallback(() => {
    setSidebarMode('workspace');
    setLastWorkspaceSection('Tasks');
    setSection('Tasks');
  }, []);
  function switchSidebarMode(nextMode: SidebarMode) {
    setSidebarMode(nextMode);
    if (modeForSection(section) === nextMode) return;
    setSection(nextMode === 'chat' ? lastChatSection : lastWorkspaceSection);
  }
  function openSettingsSection(settingsSection: 'general' | 'models' | 'vault' | 'services' | 'repos' | 'extensions' | 'appearance' | 'capabilities' | 'schedules') {
    if (section !== 'Workspace settings') setLastSection(section);
    window.history.replaceState(null, '', formatSettingsHash(settingsSection));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    setSection('Workspace settings');
  }
  const [menu,setMenu] = useState(false);
  const [homeDraft,setHomeDraft] = useState('');
  const [homeRunPrompt,setHomeRunPrompt] = useState('');
  const [homeRunBusy,setHomeRunBusy] = useState(false);
  const [homeHasTurns,setHomeHasTurns] = useState(false);
  const [homeStopSignal,setHomeStopSignal] = useState(0);
  const [homeCompactSignal,setHomeCompactSignal] = useState(0);
  const [recentRelayTick,setRecentRelayTick] = useState(0);
  const [savedModel,setSavedModel] = useState<LastModelSelection>(() => loadLastModel() ?? DEFAULT_LAST_MODEL);
  const [homeModel,setHomeModel] = useState(() => savedModel.label);
  const [homeProviderId,setHomeProviderId] = useState<string>(() => {
    const id = savedModel.modelKey.split('::')[0];
    return isCliProviderId(id) ? id : isCliProviderId(savedModel.engineProviderId) ? savedModel.engineProviderId : savedModel.cliProviderId ?? 'claude-sub';
  });
  const [homeEngineProviderId,setHomeEngineProviderId] = useState(() => savedModel.engineProviderId);
  const [homeEffort, setHomeEffort] = useState<string | undefined>();
  const [homeEngineModel,setHomeEngineModel] = useState(() => savedModel.engineModel);
  function persistLastModel(next: LastModelSelection) {
    setSavedModel(next);
    saveLastModel(next);
  }
  const [homeRunMode,setHomeRunMode] = useState<'engine'|'cli'>(() => (
    isCliProviderId(savedModel.modelKey) || (isCliProviderId(savedModel.engineProviderId)
      && !isOpenCodeFreeModel(savedModel.engineProviderId, savedModel.engineModel)) ? 'cli' : 'engine'
  ));
  const [homePermissionMode,setHomePermissionMode] = useState<'plan'|'manual'|'ask'|'accept_edits'|'bypass'>('ask');
  const [homeSessionUsage,setHomeSessionUsage] = useState<{ used: number; max: number }>({ used: 0, max: 250_000 });
  const [homeExportSignal,setHomeExportSignal] = useState(0);
  const [homeUndoSignal,setHomeUndoSignal] = useState(0);
  const [availableUpdate,setAvailableUpdate] = useState<{ version: string; url: string } | null>(null);
  const [updateDismissed,setUpdateDismissed] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetch('https://api.github.com/repos/OQVIAN-GROUP/KOVA-WORK/releases/latest', {
      headers: { Accept: 'application/vnd.github+json' },
    })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!alive || !data) return;
        const next = extractReleaseUpdate(data, '0.9.4');
        if (next) setAvailableUpdate(next);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const [workbenchOpen,setWorkbenchOpen] = useState(false);
  const [workbenchView,setWorkbenchView] = useState<WorkbenchView>('launcher');
  const [workbenchFocusFile,setWorkbenchFocusFile] = useState<{ path: string; token: number } | null>(null);
  const workbenchFocusTokenRef = useRef(0);
  const [workbenchWidth,setWorkbenchWidth] = useState<WorkbenchWidthMode>('dock');
  const [workbenchPx,setWorkbenchPx] = useState<number>(() => {
    const saved = Number(safeGetItem('kova-workbench-px'));
    return Number.isFinite(saved) && saved >= 360 && saved <= 720 ? Math.round(saved) : 500;
  });
  function updateWorkbenchPx(px: number) {
    const clamped = Math.max(360, Math.min(720, Math.round(px)));
    setWorkbenchPx(clamped);
    setWorkbenchWidth(clamped >= 620 ? 'wide' : 'dock');
    safeSetItem('kova-workbench-px', String(clamped));
  }
  const sessionScope = workspaceId ?? workspace;
  const [chatSessions,setChatSessions] = useState<ChatSessionItem[]>(() => loadChatSessions('company'));
  const [sessionQuery,setSessionQuery] = useState('');
  const [remoteSearchResults,setRemoteSearchResults] = useState<SessionSummary[] | null>(null);
  const [sessionSearchLoading,setSessionSearchLoading] = useState(false);
  const sessionSearchReqRef = useRef(0);
  const [editingSessionId,setEditingSessionId] = useState<string | null>(null);
  const [renameDraft,setRenameDraft] = useState('');
  const skipRenameSaveRef = useRef(false);
  const [pinnedIds,setPinnedIds] = useState<string[]>(() => {
    try {
      const raw = safeGetItem('kova-pinned-sessions:company');
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; }
  });
  const [pinnedOpen,setPinnedOpen] = useState(true);
  const [threadsOpen,setThreadsOpen] = useState(true);
  const [threadFilter,setThreadFilter] = useState<'all' | 'chats' | 'rooms'>('all');
  const [activeSessionId,setActiveSessionId] = useState<string | null>(null);
  const [activeEngineSessionId,setActiveEngineSessionId] = useState<string | null>(null);
  const [memoryOpen,setMemoryOpen] = useState(false);
  const [sessionResetTick,setSessionResetTick] = useState(0);
  const [kits,setKits] = useState<KitItem[]>(() => loadKits('company'));
  const [activeKitId,setActiveKitId] = useState<string | null>(null);
  const [relayRooms,setRelayRooms] = useState<string[]>([]);
  useEffect(() => {
    const loadedSessions = loadChatSessions(sessionScope);
    setChatSessions(loadedSessions);
    pruneOrphanedSessionTurns(sessionScope, loadedSessions.map(s => s.id));
    try {
      const raw = safeGetItem(`kova-pinned-sessions:${sessionScope}`);
      const parsed = raw ? JSON.parse(raw) : [];
      setPinnedIds(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
    } catch { setPinnedIds([]); }
    setActiveSessionId(null);
    setEditingSessionId(null);
    setRenameDraft('');
    setRemoteSearchResults(null);
    setSessionSearchLoading(false);
    setKits(loadKits(sessionScope));
    setActiveKitId(null);
  }, [sessionScope]);

  useEffect(() => {
    const query = sessionQuery.trim();
    const reqId = ++sessionSearchReqRef.current;
    if (!available || !shouldRunSessionSearch(query)) {
      setRemoteSearchResults(null);
      setSessionSearchLoading(false);
      return;
    }
    setSessionSearchLoading(true);
    const timer = window.setTimeout(() => {
      void searchSessions(sessionScope, query, SESSION_SEARCH_LIMIT).then(
        raw => {
          if (sessionSearchReqRef.current !== reqId) return;
          setRemoteSearchResults(parseSessionSearchResults(raw));
        },
        () => {
          if (sessionSearchReqRef.current !== reqId) return;
          // Offline/non-Tauri or IPC failure falls back to local filtering.
          setRemoteSearchResults(null);
        },
      ).finally(() => {
        if (sessionSearchReqRef.current === reqId) setSessionSearchLoading(false);
      });
    }, SESSION_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      if (sessionSearchReqRef.current === reqId) sessionSearchReqRef.current += 1;
    };
  }, [sessionQuery, sessionScope, available]);
  function togglePinSession(id: string) {
    setPinnedIds(prev => {
      const next = prev.includes(id) ? prev.filter(x => x !== id) : [id, ...prev];
      safeSetItem(`kova-pinned-sessions:${sessionScope}`, JSON.stringify(next));
      return next;
    });
  }
  function upsertKits(incoming: KitItem[]) {
    setKits(prev => {
      const next = mergeKits(prev, incoming);
      saveKits(sessionScope, next);
      return next;
    });
  }
  function createBlankKit(kind: KitKind) {
    const id = `kit-custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const starter: Record<KitKind, { title: string; language: string; content: string }> = {
      markdown: { title: 'Untitled Note', language: 'markdown', content: '# Untitled Note\n\nWrite docs, specs, or plans here.\n' },
      code: { title: 'Snippet', language: 'ts', content: 'export function run() {\n  return true;\n}\n' },
      svg: { title: 'Graphic', language: 'svg', content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">\n  <rect x="12" y="12" width="96" height="96" rx="18" fill="#18181b" stroke="#3f3f46" stroke-width="2"/>\n  <circle cx="60" cy="60" r="24" fill="#d97757"/>\n</svg>\n' },
      html: { title: 'HTML Card', language: 'html', content: '<!doctype html>\n<html>\n<head><title>HTML Card</title></head>\n<body style="font-family:system-ui;padding:24px">\n  <h1>Hello from Kits</h1>\n  <p>Edit this snippet in Code mode.</p>\n</body>\n</html>\n' },
      json: { title: 'Config JSON', language: 'json', content: '{\n  "name": "kova-kit",\n  "version": 1\n}\n' },
      csv: { title: 'Table', language: 'csv', content: 'Name,Role,Status\nMaya,Engineering,Active\nRafi,QA,Ready\n' },
      mermaid: { title: 'Flow', language: 'mermaid', content: 'flowchart LR\n  Prompt --> Engine --> Kit\n' },
    };
    const preset = starter[kind];
    const item: KitItem = { id, title: preset.title, kind, language: preset.language, content: preset.content, createdAtMs: Date.now(), version: 1 };
    upsertKits([item]);
    setActiveKitId(id);
    setWorkbenchOpen(true);
    setWorkbenchView('kits');
  }
  function updateKit(id: string, patch: { title?: string; content?: string }) {
    setKits(prev => {
      const next = prev.map(k => (k.id === id ? { ...k, ...patch, version: patch.content !== undefined && patch.content !== k.content ? k.version + 1 : k.version } : k));
      saveKits(sessionScope, next);
      return next;
    });
  }
  function deleteKit(id: string) {
    setKits(prev => {
      const next = prev.filter(k => k.id !== id);
      saveKits(sessionScope, next);
      return next;
    });
    setActiveKitId(cur => (cur === id ? null : cur));
  }
  useEffect(() => {
    if (!available || !workspaceId) { setRelayRooms([]); return; }
    let active = true;
    invoke<unknown>('relay_list_rooms', { workspaceId }).then(result => {
      if (!active) return;
      const rooms = Array.isArray(result)
        ? [...new Set(result.filter((item): item is string => typeof item === 'string' && isValidRoomId(item)))].sort()
        : [];
      setRelayRooms(rooms);
    }, () => { if (active) setRelayRooms([]); });
    return () => { active = false; };
  }, [available, workspaceId]);
  function startChatSession(message: string, effort?: string) {
    if (!message.trim()) return;
    setHomeEffort(effort);
    const hasActive = Boolean(activeSessionId && chatSessions.some(s => s.id === activeSessionId));
    if (hasActive && activeSessionId) {
      const updated = chatSessions.map(s => {
        if (s.id !== activeSessionId) return s;
        const nextTitle = refineSessionTitle(s.title, message);
        return nextTitle === s.title ? s : { ...s, title: nextTitle };
      });
      if (updated.some((s, idx) => s.title !== chatSessions[idx]?.title)) {
        setChatSessions(updated);
        saveChatSessions(sessionScope, updated);
      }
    }
    if (!hasActive) {
      const added = prependChatSession(chatSessions, message);
      if (!added) return;
      setChatSessions(added.sessions);
      setActiveSessionId(added.created.id);
      saveChatSessions(sessionScope, added.sessions);
      pruneOrphanedSessionTurns(sessionScope, added.sessions.map(s => s.id));
    }
    setHomeRunPrompt(message);
  }
  function openChatSession(item: ChatSessionItem) {
    if (!chatSessions.some(s => s.id === item.id)) {
      const next = [item, ...chatSessions].slice(0, MAX_CHAT_SESSIONS);
      setChatSessions(next);
      saveChatSessions(sessionScope, next);
    }
    setActiveSessionId(item.id);
    setHomeDraft('');
    navigateSection('KOVA Agent');
  }
  function engineSessionIdForItem(item: ChatSessionItem): string | null {
    return resolveEngineSessionId(sessionScope, item.id, item.engineSessionId);
  }
  function startRenameChatSession(item: ChatSessionItem) {
    skipRenameSaveRef.current = false;
    setEditingSessionId(item.id);
    setRenameDraft(item.title);
  }
  function cancelRenameChatSession() {
    skipRenameSaveRef.current = true;
    setEditingSessionId(null);
    setRenameDraft('');
  }
  function commitRenameChatSession(item: ChatSessionItem) {
    if (editingSessionId !== item.id || skipRenameSaveRef.current) return;
    skipRenameSaveRef.current = true;
    setEditingSessionId(null);
    const clean = sanitizeSessionTitle(renameDraft);
    setRenameDraft('');
    if (!clean || clean === item.title) return;
    const exists = chatSessions.some(s => s.id === item.id);
    const next = exists
      ? chatSessions.map(s => (s.id === item.id ? { ...s, title: clean } : s))
      : [{ ...item, title: clean }, ...chatSessions].slice(0, MAX_CHAT_SESSIONS);
    setChatSessions(next);
    saveChatSessions(sessionScope, next);
    const engineId = engineSessionIdForItem(item);
    setRemoteSearchResults(prev => (prev
      ? prev.map(row => (row.id === item.id || row.id === engineId ? { ...row, title: clean } : row))
      : prev));
    if (!available || !engineId) return;
    void renameSession(engineId, clean).then(
      result => {
        const summary = parseSessionSummary(result);
        if (!summary) return;
        const synced = sanitizeSessionTitle(summary.title);
        if (!synced || synced === clean) return;
        setChatSessions(prev => {
          const updated = prev.map(s => (s.id === item.id ? { ...s, title: synced } : s));
          saveChatSessions(sessionScope, updated);
          return updated;
        });
      },
      reason => emitToast({
        category: 'question_permission',
        title: 'Rename not saved to session store',
        body: errorText(reason, 'Title updated locally.'),
      }),
    );
  }
  function deleteChatSession(id: string) {
    const item = chatSessions.find(s => s.id === id)
      ?? remoteSearchResults?.map(sessionSummaryToChatItem).find(s => s.id === id);
    if (!item) return;
    if (!window.confirm(`Delete "${item.title}"? This removes its saved messages from this device.`)) return;
    const engineId = engineSessionIdForItem(item);
    if (available && engineId) {
      void deleteSession(engineId).then(
        () => {},
        reason => emitToast({
          category: 'question_permission',
          title: 'Session removal not synced',
          body: errorText(reason, 'Removed from sidebar.'),
        }),
      );
    }
    const next = removeChatSession(chatSessions, id);
    setChatSessions(next);
    setRemoteSearchResults(prev => (prev ? prev.filter(row => row.id !== id && row.id !== engineId) : prev));
    deleteSessionTurns(sessionScope, id);
    if (editingSessionId === id) {
      skipRenameSaveRef.current = true;
      setEditingSessionId(null);
      setRenameDraft('');
    }
    if (activeSessionId === id) {
      setActiveSessionId(null);
      setSessionResetTick(t => t + 1);
    }
    saveChatSessions(sessionScope, next);
  }
  const [botEnabled,setBotEnabled] = useState(() => safeGetItem('kova-bot-enabled') === 'true');
  const [capabilities,setCapabilities] = useState<CapabilitiesState>(() => loadCapabilities());
  useEffect(() => {
    const sync = (ev: Event) => {
      const next = (ev as CustomEvent<CapabilitiesState>).detail ?? loadCapabilities();
      setCapabilities(next);
      setBotEnabled(Boolean(next.floatingAssistant));
      safeSetItem('kova-bot-enabled', String(Boolean(next.floatingAssistant)));
    };
    window.addEventListener(CAPABILITIES_CHANGED_EVENT, sync);
    return () => window.removeEventListener(CAPABILITIES_CHANGED_EVENT, sync);
  }, []);
  function changeBot(enabled: boolean) {
    setBotEnabled(enabled);
    safeSetItem('kova-bot-enabled', String(enabled));
    const nextCaps = { ...capabilities, floatingAssistant: enabled };
    setCapabilities(nextCaps);
    saveCapabilities(nextCaps);
  }
  const [sidebarHidden,setSidebarHidden] = useState(() => safeGetItem('kova-sidebar-hidden') === 'true');
  const [paletteOpen,setPaletteOpen] = useState(false);
  const [paletteStatus,setPaletteStatus] = useState('');
  const [shortcutsOpen,setShortcutsOpen] = useState(false);
  const [connectOpen,setConnectOpen] = useState(false);
  const [connectQuery,setConnectQuery] = useState('');
  const [wizardOpen,setWizardOpen] = useState(false);
  const [refreshTick,setRefreshTick] = useState(0);

  async function handlePaletteAction(actionId: string) {
    setPaletteStatus('');
    if (actionId === 'shortcuts-open') {
      setShortcutsOpen(true);
      return;
    }
    if (actionId === 'theme-toggle') {
      const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const next = current === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      persistBrowserPreferences({ ...readBrowserSettings(), theme: next });
      if (available) {
        invoke('settings_update', { patch: { theme: next } }).catch(() => {});
      }
      setPaletteStatus(`Switched theme to ${next}.`);
      return;
    }
    if (actionId === 'view-refresh') {
      setRefreshTick(t => t + 1);
      setPaletteStatus('View refreshed.');
      return;
    }
    if (!available) {
      setPaletteStatus('Open the Tauri desktop app to run backend actions.');
      return;
    }
    try {
      if (actionId === 'relay-start') {
        await invoke('relay_start');
        setPaletteStatus('Relay started.');
      } else if (actionId === 'relay-stop') {
        await invoke('relay_stop');
        setPaletteStatus('Relay stopped.');
      } else if (actionId === 'eval-run-context') {
        await invoke('evals_benchmark_context');
        setPaletteStatus('Context benchmark complete. Open Evals for details.');
      } else if (actionId === 'checkpoint-save') {
        await invoke('checkpoint_save', { label: 'palette-snapshot' });
        setPaletteStatus('Saved rollback checkpoint.');
      }
    } catch (reason) {
      setPaletteStatus(String(reason));
    }
  }
  useEffect(() => {
    const initial = readBrowserSettings();
    applyTheme(initial.theme);
    applyReducedMotion(initial.reducedMotion);
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSchemeChange = () => {
      if (readBrowserSettings().theme === 'system') applyTheme('system');
    };
    const onHashChange = () => {
      if (parseSettingsSectionFromHash(window.location.hash)) setSection('Workspace settings');
    };
    window.addEventListener('hashchange', onHashChange);
    mq.addEventListener('change', onSchemeChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      mq.removeEventListener('change', onSchemeChange);
    };
  }, []);
  useEffect(() => {
    if (!available) return;
    let alive = true;
    let unsub: (() => void) | null = null;
    void listen<{ url?: string }>('kova:browser-open', () => {
      setWorkbenchOpen(true);
      setWorkbenchView('browser');
      setSection('KOVA Agent');
    }).then(fn => {
      if (!alive) fn();
      else unsub = fn;
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, [available]);
  useEffect(() => {
    if (section !== 'Workspace settings' && parseSettingsSectionFromHash(window.location.hash)) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, [section]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isShortcutsHelpTrigger(e)) { e.preventDefault(); if (!e.repeat) setShortcutsOpen(true); return; }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === ',' && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat) navigateSection('Workspace settings');
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k' && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat) setPaletteOpen(open => !open);
      } else if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && !e.isComposing) {
        const match = WORKBENCH_LAUNCHER_ITEMS.find(item => item.keyCode === e.key.toLowerCase());
        if (match) {
          e.preventDefault();
          if (!e.repeat) {
            setWorkbenchOpen(true);
            setWorkbenchView(match.id);
          }
        }
      } else if (e.key === 'Escape') {
        setMenu(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  function renderUtilities(inSidebar: boolean) {
    if (!inSidebar) {
      return (
        <>
          <BgProcessIndicator variant="rail" active={sidebarHidden || inSettings} />
          <button type="button" title="Search pages (Ctrl K)" aria-label="Search pages" onClick={() => setPaletteOpen(true)}><Icon name="search" /></button>
          <div className="profile rail-profile">
            <button type="button" title="Account & Settings" aria-label="Account & Settings" aria-expanded={menu} onClick={() => setMenu(!menu)}>
              <span className="rail-avatar"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg></span>
            </button>
            {menu && (
              <div className="menu kova-account-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => { navigateSection('Workspace settings'); setMenu(false); }}>
                  <PageIcon name="gear" size={14} strokeWidth={1.7} /><span>Settings</span><kbd>Ctrl+,</kbd>
                </button>
                <button type="button" role="menuitem" onClick={() => { openSettingsSection('general'); setMenu(false); }}>
                  <PageIcon name="users" size={14} strokeWidth={1.7} /><span>Profile</span>
                </button>
                <button type="button" role="menuitem" onClick={() => { setShortcutsOpen(true); setMenu(false); }}>
                  <PageIcon name="list" size={14} strokeWidth={1.7} /><span>Help</span><span className="kova-menu-arrow">›</span>
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  const url = 'https://oqviangroup.com/';
                  if (available) void invoke('shell_open_url', { url }).catch(() => {});
                  else window.open(url, '_blank', 'noopener,noreferrer');
                  setMenu(false);
                }}>
                  <PageIcon name="message" size={14} strokeWidth={1.7} /><span>Contact us</span><span className="kova-menu-arrow">↗</span>
                </button>
              </div>
            )}
          </div>
          <button type="button" title="Settings (Ctrl+,)" aria-label="Settings" aria-current={inSettings ? 'page' : undefined} aria-pressed={inSettings} onClick={() => { navigateSection('Workspace settings'); setMenu(false); }}><PageIcon name="gear" size={14} strokeWidth={1.65} /></button>
        </>
      );
    }
    return (
      <>
        <BgProcessIndicator variant="sidebar" active={!sidebarHidden && !inSettings} />
        <div className="profile kova-account-footer">
        {menu && (
          <div className="menu sidebar-profile-menu kova-account-menu" role="menu">
            <button type="button" role="menuitem" onClick={() => { navigateSection('Workspace settings'); setMenu(false); }}>
              <PageIcon name="gear" size={14} strokeWidth={1.7} /><span>Settings</span><kbd>Ctrl+,</kbd>
            </button>
            <button type="button" role="menuitem" onClick={() => { openSettingsSection('general'); setMenu(false); }}>
              <PageIcon name="users" size={14} strokeWidth={1.7} /><span>Profile</span>
            </button>
            <button type="button" role="menuitem" onClick={() => { setShortcutsOpen(true); setMenu(false); }}>
              <PageIcon name="list" size={14} strokeWidth={1.7} /><span>Help</span><span className="kova-menu-arrow">›</span>
            </button>
            <button type="button" role="menuitem" onClick={() => {
              const url = 'https://oqviangroup.com/';
              if (available) void invoke('shell_open_url', { url }).catch(() => {});
              else window.open(url, '_blank', 'noopener,noreferrer');
              setMenu(false);
            }}>
              <PageIcon name="message" size={14} strokeWidth={1.7} /><span>Contact us</span><span className="kova-menu-arrow">↗</span>
            </button>
          </div>
        )}
        <button type="button" className="kova-account-trigger" aria-expanded={menu} aria-haspopup="menu" onClick={() => setMenu(v => !v)}>
          <span className="kova-account-avatar" aria-hidden="true">K</span>
          <span className="kova-account-label">
            <strong>KOVA</strong>
            <small>· {available ? 'Local' : 'Preview'}</small>
          </span>
          <PageIcon name="chevron-down" size={12} strokeWidth={1.9} className={menu ? 'kova-account-chev is-open' : 'kova-account-chev'} />
        </button>
        </div>
      </>
    );
  }
  return <div
    className="app"
    data-sidebar-hidden={sidebarHidden || inSettings}
    data-in-settings={inSettings}
    data-workbench={section === 'KOVA Agent' && workbenchOpen ? workbenchWidth : undefined}
    style={section === 'KOVA Agent' && workbenchOpen ? ({ '--kwb-w': `${workbenchPx}px` } as React.CSSProperties) : undefined}
  >
    <SplashFeather />
    <a className="skip-link" href="#kova-main-content">Skip to content</a>
    <nav className="app-rail" aria-label="KOVA navigation" hidden={!sidebarHidden && !inSettings}>
      {sidebarHidden && !inSettings && <button className="sidebar-toggle" aria-label={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'} aria-expanded={!sidebarHidden} aria-controls="kova-sidebar" title={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'} onClick={()=>{setSidebarHidden(!sidebarHidden);safeSetItem('kova-sidebar-hidden',String(!sidebarHidden));}}><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg></button>}
      {sidebarHidden && !inSettings && <div className="rail-pages">
        {sidebarItems.map(item => <button key={item.id} title={item.label} aria-label={item.label}
          aria-current={(item.id === 'Operations' ? inOperations : section === item.id) ? 'page' : undefined}
          onClick={() => navigateSection(item.id)}>
          <PageIcon name={item.icon} size={15} strokeWidth={1.65}/>
        </button>)}
      </div>}
      <div className="rail-bottom">{renderUtilities(false)}</div>
    </nav>
    <aside className="app-sidebar" id="kova-sidebar" hidden={sidebarHidden || inSettings}>
      <div className="sidebar-brand"><div className="sidebar-brand-id"><img src={kovaLogo} alt="" width={24} height={24} className="sidebar-brand-logo"/><strong>KOVA WORK</strong></div><button className="sidebar-toggle" aria-label={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'} aria-expanded={!sidebarHidden} aria-controls="kova-sidebar" title={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'} onClick={()=>{setSidebarHidden(!sidebarHidden);safeSetItem('kova-sidebar-hidden',String(!sidebarHidden));}}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg></button></div>
      <div className="sidebar-mode-wrap">
        <div className="sidebar-mode-switch" role="group" aria-label="Sidebar view" data-mode={sidebarMode}>
          <span className="sidebar-mode-thumb" aria-hidden="true" />
          <button type="button" className="sidebar-mode-btn" aria-pressed={sidebarMode === 'chat'} onClick={() => switchSidebarMode('chat')}>Chat</button>
          <button type="button" className="sidebar-mode-btn" aria-pressed={sidebarMode === 'workspace'} onClick={() => switchSidebarMode('workspace')}>Workspace</button>
        </div>
      </div>
      <div className="sidebar-workspaces" hidden={sidebarMode !== 'workspace'}>
        <WorkspaceSwitcher onChange={selected => {
          if (workspaceId !== selected.id) { setHomeDraft(''); setPreviewTasks(null); }
          setWorkspaceId(selected.id);
          setWorkspace(selected.kind);
        }} />
      </div>
      <div className="sidebar-scroll">
        {sidebarMode === 'chat' ? (
          <nav className="flat-nav" aria-label="Primary navigation">
            <button
              type="button"
              className="flat-nav-item"
              aria-current={section === 'KOVA Agent' && !workbenchOpen ? 'page' : undefined}
              onClick={() => { setActiveSessionId(null); setHomeDraft(''); setSessionResetTick(t => t + 1); navigateSection('KOVA Agent'); }}
            >
              <PageIcon name="plus" size={14} strokeWidth={1.85} />
              <span>New</span>
            </button>
            <button type="button" className="flat-nav-item" onClick={() => setPaletteOpen(true)}>
              <PageIcon name="search" size={14} strokeWidth={1.65} />
              <span>Find</span>
            </button>
            <button type="button" className="flat-nav-item" onClick={() => setMemoryOpen(true)}>
              <PageIcon name="database" size={14} strokeWidth={1.65} />
              <span>Memory</span>
            </button>
            <button type="button" className="flat-nav-item" aria-current={section === 'Tasks' ? 'page' : undefined} onClick={() => navigateSection('Tasks')}>
              <PageIcon name="folder" size={14} strokeWidth={1.65} />
              <span>Spaces</span>
            </button>
            {capabilities.kits && (
              <button
                type="button"
                className="flat-nav-item"
                aria-current={section === 'KOVA Agent' && workbenchOpen && workbenchView === 'kits' ? 'page' : undefined}
                onClick={() => { navigateSection('KOVA Agent'); setWorkbenchOpen(true); setWorkbenchView('kits'); }}
              >
                <PageIcon name="layers" size={14} strokeWidth={1.65} />
                <span>Kits</span>
              </button>
            )}
            <button type="button" className="flat-nav-item" aria-current={section === 'Connectors' ? 'page' : undefined} onClick={() => navigateSection('Connectors')}>
              <PageIcon name="sparkle" size={14} strokeWidth={1.65} />
              <span>Connectors</span>
              <em className="sidebar-nav-badge">New</em>
            </button>
            <button type="button" className="flat-nav-item" aria-current={section === 'Plugins' ? 'page' : undefined} onClick={() => navigateSection('Plugins')}>
              <PageIcon name="cube" size={14} strokeWidth={1.65} />
              <span>Plugins</span>
            </button>
            <button type="button" className="flat-nav-item" onClick={() => openSettingsSection('schedules')}>
              <PageIcon name="calendar" size={14} strokeWidth={1.65} />
              <span>Routines</span>
            </button>
            <button type="button" className="flat-nav-item" onClick={() => openSettingsSection('capabilities')}>
              <PageIcon name="gear" size={14} strokeWidth={1.65} />
              <span>Tune</span>
            </button>
          </nav>
        ) : (
          <nav className="flat-nav" key={sidebarMode} aria-label="Workspace navigation">
            {visibleSidebarItems.map(item => {
              const active = item.id === 'Operations' ? inOperations : section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="flat-nav-item"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => navigateSection(item.id)}
                >
                  <PageIcon name={item.icon} size={14} strokeWidth={1.65} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        )}
        {sidebarMode === 'chat' && (() => {
          const pinnedSet = new Set(pinnedIds);
          const localFiltered = filterChatSessions(chatSessions, sessionQuery);
          const visibleSessions = (shouldRunSessionSearch(sessionQuery) && remoteSearchResults)
            ? mergeSessionSearchResults(
                chatSessions,
                localFiltered,
                remoteSearchResults,
                item => resolveEngineSessionId(sessionScope, item.id, item.engineSessionId),
              )
            : localFiltered;
          const pinnedSessions = visibleSessions.filter(s => pinnedSet.has(s.id));
          const unpinnedSessions = threadFilter === 'rooms' ? [] : visibleSessions.filter(s => !pinnedSet.has(s.id));
          const visibleRooms = threadFilter === 'chats' ? [] : relayRooms;
          const cycleFilter = () => setThreadFilter(f => (f === 'all' ? 'chats' : f === 'chats' ? 'rooms' : 'all'));
          const renderSessionRow = (item: ChatSessionItem, isPinned: boolean) => {
            const isEditing = editingSessionId === item.id;
            return (
              <li key={item.id} className="sidebar-session-row" data-editing={isEditing ? 'true' : undefined}>
                {isEditing ? (
                  <form
                    className="sidebar-session-rename"
                    onSubmit={e => { e.preventDefault(); commitRenameChatSession(item); }}
                  >
                    <input
                      className="sidebar-session-rename-input"
                      aria-label={`Rename session ${item.title}`}
                      value={renameDraft}
                      maxLength={LOCAL_SESSION_TITLE_MAX_CHARS}
                      autoFocus
                      onFocus={e => e.currentTarget.select()}
                      onChange={e => setRenameDraft(e.target.value)}
                      onBlur={() => commitRenameChatSession(item)}
                      onKeyDown={e => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelRenameChatSession();
                        }
                      }}
                    />
                  </form>
                ) : (
                  <>
                    <button
                      type="button"
                      className="sidebar-session-item"
                      aria-current={activeSessionId === item.id ? 'true' : undefined}
                      title={item.title}
                      onClick={() => openChatSession(item)}
                    >
                      <span className="sidebar-thread-dot" aria-hidden="true" />
                      <span>{item.title}</span>
                    </button>
                    <span className="sidebar-session-actions">
                      <button
                        type="button"
                        className="sidebar-session-remove"
                        aria-label={`Rename session ${item.title}`}
                        title="Rename session"
                        onClick={() => startRenameChatSession(item)}
                      >
                        <PageIcon name="pencil" size={10} strokeWidth={1.8} />
                      </button>
                      <button
                        type="button"
                        className="sidebar-session-remove"
                        aria-label={isPinned ? `Unpin ${item.title}` : `Pin ${item.title}`}
                        title={isPinned ? 'Unpin' : 'Pin'}
                        onClick={() => togglePinSession(item.id)}
                      >
                        <PageIcon name={isPinned ? 'check-circle' : 'plus'} size={10} strokeWidth={1.8} />
                      </button>
                      <button
                        type="button"
                        className="sidebar-session-remove"
                        aria-label={`Delete session ${item.title}`}
                        title="Delete session"
                        onClick={() => deleteChatSession(item.id)}
                      >
                        <PageIcon name="close" size={10} strokeWidth={1.9} />
                      </button>
                    </span>
                  </>
                )}
              </li>
            );
          };
          return (
            <>
              <div className="sidebar-premium-divider" role="separator" aria-hidden="true" />
              <div style={{ padding: '4px 8px 6px' }}>
                <input
                  type="search"
                  aria-label="Search sessions"
                  placeholder="Search sessions…"
                  value={sessionQuery}
                  onChange={e => setSessionQuery(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Escape') setSessionQuery(''); }}
                  style={{
                    width: '100%',
                    padding: '4px 8px',
                    fontSize: 12,
                    borderRadius: 6,
                    border: '1px solid var(--border, rgba(255,255,255,0.1))',
                    background: 'var(--surface-2, rgba(255,255,255,0.04))',
                    color: 'inherit',
                  }}
                />
                {sessionSearchLoading && shouldRunSessionSearch(sessionQuery) && (
                  <span role="status" style={{ display: 'block', marginTop: 4, fontSize: 10, color: 'var(--sp-ink-muted, var(--shell-muted))' }}>
                    Searching saved sessions…
                  </span>
                )}
              </div>
              <section className="sidebar-sessions" aria-label="Pinned threads">
                <div className="sidebar-sessions-head">
                  <button type="button" className="sidebar-section-toggle" aria-expanded={pinnedOpen} onClick={() => setPinnedOpen(v => !v)}>
                    <span>Pinned</span>
                    <PageIcon name="chevron-down" size={11} strokeWidth={1.9} className={pinnedOpen ? '' : 'is-collapsed'} />
                  </button>
                </div>
                {pinnedOpen && (
                  pinnedSessions.length === 0
                    ? <p className="sidebar-sessions-empty">Pin threads to keep them handy</p>
                    : <ul className="sidebar-sessions-list">{pinnedSessions.map(item => renderSessionRow(item, true))}</ul>
                )}
              </section>
              <section className="sidebar-sessions" aria-label="Threads and rooms">
                <div className="sidebar-sessions-head">
                  <button type="button" className="sidebar-section-toggle" aria-expanded={threadsOpen} onClick={() => setThreadsOpen(v => !v)}>
                    <span>Threads{threadFilter !== 'all' ? ` · ${threadFilter}` : ''}</span>
                    <PageIcon name="chevron-down" size={11} strokeWidth={1.9} className={threadsOpen ? '' : 'is-collapsed'} />
                  </button>
                  <button type="button" className="sidebar-filter-btn" title={`Filter: ${threadFilter} (click to cycle)`} aria-label="Filter threads" onClick={cycleFilter}>
                    <PageIcon name="list" size={12} strokeWidth={1.8} />
                  </button>
                </div>
                {threadsOpen && (
                  unpinnedSessions.length === 0 && visibleRooms.length === 0 ? (
                    <p className="sidebar-sessions-empty">{sessionQuery.trim() ? 'No matching threads' : 'No threads yet'}</p>
                  ) : (
                    <ul className="sidebar-sessions-list">
                      {unpinnedSessions.map(item => renderSessionRow(item, false))}
                      {visibleRooms.map(room => (
                        <li key={`room-${room}`} className="sidebar-session-row">
                          <button
                            type="button"
                            className="sidebar-session-item"
                            title={`#${room}`}
                            onClick={() => { setRecentRelayTick(t => t + 1); navigateSection('Recent'); }}
                          >
                            <span className="sidebar-thread-dot" aria-hidden="true" />
                            <span>#{room}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
                )}
              </section>
            </>
          );
        })()}
      </div>
      <div className="sidebar-footer" aria-label="Quick actions">{renderUtilities(true)}</div>
    </aside>
    <div className="shell-content">
    <div className="screen-container" id="kova-main-content" tabIndex={-1}>
      <div hidden={!inSettings}>
        <Settings
          visible={inSettings}
          activeWorkspaceId={workspaceId}
          botEnabled={botEnabled}
          sidebarHidden={sidebarHidden}
          onBotEnabledChange={changeBot}
          onSidebarHiddenChange={hidden => {
            setSidebarHidden(hidden);
            safeSetItem('kova-sidebar-hidden', String(hidden));
          }}
          onRunSetupWizard={() => { resetWizardCompletion(); setWizardOpen(true); }}
          onNavigate={navigateSection}
          onBack={() => navigateSection(lastSection === 'Workspace settings' ? 'KOVA Agent' : lastSection)}
        />
      </div>
      {inOperations && (
        <OperationsHub
          activeTab={opsTab}
          workspaceId={workspaceId}
          onSelectTab={setOpsTab}
          onOpenSettingsSection={openSettingsSection}
        />
      )}
      {section === 'Recent' && <Recent key={workspaceId ?? workspace} workspaceId={workspaceId} workspace={workspace} incomingDraft={homeDraft} onDraftImported={()=>setHomeDraft('')} openRelaySignal={recentRelayTick} />}
      {section === 'Connected' && <Connected key={workspaceId ?? workspace} workspaceId={workspaceId} workspace={workspace} />}
      {section === 'Groups' && <Groups key={workspaceId ?? workspace} workspaceId={workspaceId} workspace={workspace} />}
      {section === 'Webhook server' && <WebhookServer workspace={workspace} workspaceId={workspaceId} />}
      {section === 'Harness tools' && <HarnessTools />}
      {section === 'Context explorer' && <ContextExplorer />}
      {section === 'Terminal' && <Terminal />}
      {section === 'Extensions' && <Extensions onOpenVault={() => openSettingsSection('vault')} />}
      {section === 'MCP' && <Extensions key="mcp" mode="mcp" onOpenVault={() => openSettingsSection('vault')} />}
      {section === 'Plugins' && <Extensions key="plugins" mode="plugins" onOpenVault={() => openSettingsSection('vault')} />}
      {section === 'Skills' && <Extensions key="skills" mode="skills" onOpenVault={() => openSettingsSection('vault')} />}
      {section === 'Connectors' && <Connectors onNavigate={navigateSection} onOpenVault={() => openSettingsSection('vault')} />}
      {section === 'Jobs' && <Jobs workspaceId={workspaceId} />}
      {section === 'Vault' && <Vault />}
      <div hidden={section !== 'Report'}>
        {section === 'Report' && <Report workspaceId={workspaceId} previewTasks={previewTasks} onNavigate={navigateSection} />}
      </div>
      <div hidden={section !== 'Meetings'}><MeetingRoomView key={workspaceId ?? workspace} workspace={workspace} workspaceId={workspaceId} /></div>
      <div hidden={section !== 'Tasks'}><TasksView key={workspaceId ?? workspace} workspace={workspace} workspaceId={workspaceId} onPreviewTasksChange={setPreviewTasks} /></div>
      <div hidden={section !== 'AI Team'}><AiTeamView key={workspaceId ?? workspace} workspace={workspace} workspaceId={workspaceId} onOpenTasks={openTasksFromTeam} /></div>
    </div>
    {/* Keep the chat runner mounted when switching views so active runs continue. */}
    <main className="agent-home chat-home" hidden={section !== 'KOVA Agent'}>
      {section === 'KOVA Agent' && <KovaStatusPanel
        workspace={workspace}
        workspaceId={workspaceId ?? workspace}
        engineProvider={homeEngineProviderId}
        engineModel={homeEngineModel}
        draft={homeDraft}
        modelName={homeModel}
        runMode={homeRunMode}
        cliProviderId={homeProviderId}
        onRunModeChange={setHomeRunMode}
        onCliProviderChange={id => {
          setHomeProviderId(id);
          if (['claude-sub', 'codex-sub', 'gemini-sub', 'opencode-sub'].includes(id)) {
            persistLastModel({ ...savedModel, cliProviderId: id as CliProviderId });
          }
        }}
        tasks={previewTasks}
        workbenchOpen={workbenchOpen}
        workbenchWidth={workbenchWidth}
        onToggleWorkbench={() => setWorkbenchOpen(prev => !prev)}
        onOpenSettings={() => navigateSection('Workspace settings')}
        onOpenExtensions={() => openSettingsSection('extensions')}
        sessionId={activeEngineSessionId}
        onOpenMemory={() => setMemoryOpen(true)}
      />}
      {section === 'KOVA Agent' && <KovaWorkbench
        open={workbenchOpen && section === 'KOVA Agent'}
        widthMode={workbenchWidth}
        activeView={workbenchView}
        onSelectView={setWorkbenchView}
        onToggleWidth={() => updateWorkbenchPx(workbenchPx >= 620 ? 500 : 680)}
        onResizeWidth={updateWorkbenchPx}
        suppressBrowser={inSettings || paletteOpen || shortcutsOpen || menu}
        onClose={() => setWorkbenchOpen(false)}
        onOpenTrustedRepos={() => openSettingsSection('repos')}
        focusFile={workbenchFocusFile}
        kits={kits}
        activeKitId={activeKitId}
        onSelectKit={setActiveKitId}
        onCreateKit={createBlankKit}
        onUpdateKit={updateKit}
        onDeleteKit={deleteKit}
        capabilities={capabilities}
      />}
      <div className="chat-home-inner" data-has-turns={homeHasTurns ? 'true' : undefined}>
        {availableUpdate && !updateDismissed && (
          <div role="status" className="kova-update-banner">
            <span>KOVA AGENT v{availableUpdate.version} is available</span>
            <span className="kova-update-banner__actions">
              <a href={availableUpdate.url} target="_blank" rel="noreferrer" className="kova-run-link">
                Download
              </a>
              <button type="button" className="kova-run-link" onClick={() => setUpdateDismissed(true)}>
                Dismiss
              </button>
            </span>
          </div>
        )}
        <KovaWorkRun
          workspaceId={workspaceId ?? workspace}
          chatSessionId={activeSessionId}
          chatSessionTitle={chatSessions.find(s => s.id === activeSessionId)?.title}
          providerId={homeProviderId}
          runMode={homeRunMode}
          permissionMode={homePermissionMode}
          onPermissionModeChange={setHomePermissionMode}
          onUsageChange={(used, max) => setHomeSessionUsage({ used, max })}
          onOpenChanges={filePath => {
            setWorkbenchOpen(true);
            setWorkbenchView('changes');
            if (filePath) {
              workbenchFocusTokenRef.current += 1;
              setWorkbenchFocusFile({ path: filePath, token: workbenchFocusTokenRef.current });
            } else {
              setWorkbenchFocusFile(null);
            }
          }}
          engineProviderId={homeEngineProviderId}
          engineModel={homeEngineModel}
          engineEffort={homeEffort}
          onEngineModelChange={setHomeEngineModel}
          pendingPrompt={homeRunPrompt}
          resetKey={sessionResetTick}
          onClearPending={() => setHomeRunPrompt('')}
          onOpenSettings={target => openSettingsSection(target ?? 'repos')}
          onOpenConnectors={() => navigateSection('Connectors')}
          onBusyChange={setHomeRunBusy}
          onActiveChange={setHomeHasTurns}
          onEngineSessionChange={setActiveEngineSessionId}
          stopSignal={homeStopSignal}
          compactSignal={homeCompactSignal}
          exportSignal={homeExportSignal}
          undoSignal={homeUndoSignal}
          onKitsExtracted={capabilities.kits ? upsertKits : undefined}
          kitsEnabled={capabilities.kits}
          onOpenKit={kit => {
            upsertKits([kit]);
            setActiveKitId(kit.id);
            setWorkbenchOpen(true);
            setWorkbenchView('kits');
          }}
          onForkPrompt={prompt => {
            const added = prependChatSession(chatSessions, prompt);
            if (added) {
              setChatSessions(added.sessions);
              setActiveSessionId(added.created.id);
              saveChatSessions(sessionScope, added.sessions);
              pruneOrphanedSessionTurns(sessionScope, added.sessions.map(s => s.id));
            }
            setHomeDraft(prompt);
          }}
          onRevertPrompt={prompt => setHomeDraft(prompt)}
        />
        {section === 'KOVA Agent' && <div id="kova-prompt-approval" />}
        {section === 'KOVA Agent' && <HomeComposer
          draft={homeDraft}
          setDraft={setHomeDraft}
          onNavigate={navigateSection}
          onHideBot={()=>changeBot(false)}
          onModelChange={setHomeModel}
          onProviderChange={id => {
            setHomeProviderId(id);
            if (['claude-sub', 'codex-sub', 'gemini-sub', 'opencode-sub'].includes(id)) {
              setHomeRunMode('cli');
              setHomeEngineProviderId(id);
              setHomeEngineModel('');
            }
          }}
          defaultModelKey={savedModel.modelKey}
          savedModel={savedModel}
          onPersistModel={persistLastModel}
          permissionMode={homePermissionMode}
          onPermissionModeChange={setHomePermissionMode}
          sessionUsage={homeSessionUsage}
          onOpenRepos={() => openSettingsSection('repos')}
          externalBusy={homeRunBusy}
          onExternalStop={() => setHomeStopSignal(s => s + 1)}
          capabilities={capabilities}
          onEngineSelect={(id, model, label) => {
            if (isCliProviderId(id) && !isOpenCodeFreeModel(id, model)) {
              setHomeProviderId(id);
              setHomeRunMode('cli');
            } else {
              setHomeRunMode('engine');
            }
            setHomeEngineProviderId(id);
            if (model) setHomeEngineModel(model);
            setHomeModel(label);
          }}
          onStartSession={startChatSession}
          workspaceId={workspaceId}
          onOpenWorkbench={tab => { setWorkbenchOpen(true); setWorkbenchView(tab); }}
          onNewSession={() => { setActiveSessionId(null); setHomeDraft(''); setSessionResetTick(t => t + 1); }}
          onClearSession={() => {
            if (activeSessionId) {
              deleteSessionTurns(sessionScope, activeSessionId);
            }
            setActiveSessionId(null);
            setHomeDraft('');
            setSessionResetTick(t => t + 1);
          }}
          onCompactSession={() => setHomeCompactSignal(s => s + 1)}
          onExportSession={() => setHomeExportSignal(s => s + 1)}
          onPinSession={() => { if (activeSessionId) togglePinSession(activeSessionId); }}
          onUndoSession={() => setHomeUndoSignal(s => s + 1)}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
          onOpenConnect={q => { setConnectQuery(q ?? ''); setConnectOpen(true); }}
        />}
      </div>
    </main>
    {botEnabled && <FloatingAgent draft={homeDraft} setDraft={setHomeDraft} onNavigate={navigateSection} onHideBot={()=>changeBot(false)} onStartSession={msg => { navigateSection('KOVA Agent'); startChatSession(msg); }} onOpenRepos={() => openSettingsSection('repos')} />}
    {memoryOpen && <MemoryBrowser workspaceId={workspaceId ?? workspace} available={available} onClose={() => setMemoryOpen(false)} />}

    </div>
    <ShortcutsHelp open={shortcutsOpen} onClose={()=>setShortcutsOpen(false)} />
    <ConnectProviderModal open={connectOpen} initialQuery={connectQuery} onClose={()=>setConnectOpen(false)} />
    <ToastCenter />
    <FirstRunWizard open={wizardOpen} onClose={()=>setWizardOpen(false)} onComplete={()=>setWizardOpen(false)} />
    <CommandPalette
      sections={sections}
      onNavigate={navigateSection}
      open={paletteOpen}
      onClose={()=>{ setPaletteOpen(false); setPaletteStatus(''); }}
      onAction={id => void handlePaletteAction(id)}
      statusMessage={paletteStatus}
    />
  </div>;
}
createRoot(document.getElementById('root')!).render(
  <React.Suspense fallback={null}>
    <App />
  </React.Suspense>
);
