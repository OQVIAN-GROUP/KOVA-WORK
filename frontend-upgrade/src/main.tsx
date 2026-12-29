/// <reference types="vite/client" />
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
import HomeComposer, { type PastedImage } from './HomeComposer';
import KovaStatusPanel from './KovaStatusPanel';
import KovaWorkRun from './KovaWorkRun';
import FileChangePane, { type FileChange, type FileHistoryItem } from './FileChangePane';
import KovaWorkbench from './KovaWorkbench';
import { WORKBENCH_LAUNCHER_ITEMS, workbenchAllowed, type WorkbenchView, type WorkbenchWidthMode } from './workbenchLogic';
import FloatingAgent from './FloatingAgent';
import BgProcessIndicator from './components/BgProcessIndicator';
import { isShortcutsHelpTrigger } from './shortcuts';
import { safeGetItem, safeSetItem } from './storage';
import { isCliProviderId, isOpenCodeFreeModel, UNCONFIGURED_MODEL, loadLastModel, saveLastModel, type CliProviderId, type LastModelSelection } from './lastModel';
import { filterChatSessions, loadChatSessions, MAX_CHAT_SESSIONS, prependChatSession, refineSessionTitle, removeChatSession, saveChatSessions, type ChatSessionItem } from './chatSessions';
import { deleteSessionTurns, pruneOrphanedSessionTurns, resolveEngineSessionId } from './sessionTurns';
import { deleteSession, renameSession, searchSessions, type SessionSummary } from './engineRuntimeIpc';
import { errorText, LOCAL_SESSION_TITLE_MAX_CHARS, mergeSessionSearchResults, parseSessionSearchResults, parseSessionSummary, sanitizeSessionTitle, SESSION_SEARCH_DEBOUNCE_MS, SESSION_SEARCH_LIMIT, sessionSummaryToChatItem, shouldRunSessionSearch } from './sessionIpc';
import { emitToast } from './toastLogic';
import { loadKits, mergeKits, saveKits, type KitItem, type KitKind } from './kits';
import { CAPABILITIES_CHANGED_EVENT, loadCapabilities, saveCapabilities, type CapabilitiesState } from './capabilities';
import { isValidRoomId } from './relayChat';
import { applyReadingPreferences, readReadingPreferences, applyReducedMotion, applyTheme, formatSettingsHash, parseSettingsSectionFromHash, persistBrowserPreferences, readBrowserSettings } from './settingsLogic';
import './screens/settings.css';
import './compact-type.css';
import kovaLogo from './assets/kova-logo.png';
import type { ReportTask } from './reportTasks';
import type { TaskAgentRequest } from './taskAgentRequest';
import { groupThreadsByDate, recentThreadAge, resolveShellLayout } from './shellLayout';
import './astra-shell.css';

declare const __KOVA_APP_VERSION__: string;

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
const quickWorkspacePages = ['Tasks', 'AI Team', 'Report'];
const chatPages = ['KOVA Agent', 'Recent', 'Connected', 'Groups'];
const sections = Object.keys(pageIcons);

function KovaMark() {
  return <svg className="astra-mark" viewBox="108 120 296 272" aria-hidden="true">
    <mask id="astra-kova-mark" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
      <image href={kovaLogo} width="512" height="512" />
      <rect x="149" y="365" width="90" height="29" fill="black" />
    </mask>
    <rect x="108" y="120" width="296" height="272" fill="currentColor" mask="url(#astra-kova-mark)" />
  </svg>;
}

function App() {
  const [workspace,setWorkspace] = useState<Workspace>('company');
  const [workspaceId,setWorkspaceId] = useState<string | null>(null);
  const [previewTasks,setPreviewTasks] = useState<ReportTask[] | null>(null);
  const [agentRequest,setAgentRequest] = useState<TaskAgentRequest | null>(null);
  const available = isTauri();
  const [section,setSection] = useState(() => parseSettingsSectionFromHash(window.location.hash) ? 'Workspace settings' : 'KOVA Agent');
  const [opsTab,setOpsTab] = useState<OperationsTab>('Live dashboard');
  const [lastWorkspaceSection,setLastWorkspaceSection] = useState('Tasks');
  const [lastSection,setLastSection] = useState('KOVA Agent');
  const inSettings = section === 'Workspace settings';
  const inOperations = section === 'Operations' || isOperationsTab(section);
  function navigateSection(rawNext: string) {
    if (rawNext === 'Appearance') {
      openSettingsSection('appearance');
      return;
    }
    const next = rawNext === 'Relay chat' ? 'Recent' : rawNext === 'Swarm graph' ? 'Live dashboard' : rawNext;
    if (section !== 'Workspace settings' && next === 'Workspace settings') {
      setLastSection(section);
    }
    if (isOperationsTab(next)) {
      setOpsTab(next);
      setLastWorkspaceSection('Operations');
      setSection('Operations');
      return;
    }
    if (!chatPages.includes(next) && next !== 'Workspace settings') setLastWorkspaceSection(next);
    setSection(next);
  }
  const openTasksFromTeam = useCallback(() => {
    setLastWorkspaceSection('Tasks');
    setSection('Tasks');
  }, []);
  function openSettingsSection(settingsSection: 'general' | 'models' | 'vault' | 'services' | 'repos' | 'extensions' | 'appearance' | 'capabilities' | 'schedules') {
    if (section !== 'Workspace settings') setLastSection(section);
    window.history.replaceState(null, '', formatSettingsHash(settingsSection));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    setSection('Workspace settings');
  }
  const [menu,setMenu] = useState<'profile' | 'pages' | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [focusMode,setFocusMode] = useState(false);
  const [focusThreadsOpen,setFocusThreadsOpen] = useState(false);
  const [threadPeekOpen,setThreadPeekOpen] = useState(false);
  const threadLibraryTrigger = useRef<HTMLButtonElement>(null);
  const [compactShell,setCompactShell] = useState(() => window.matchMedia('(max-width: 810px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 810px)');
    const onChange = (event: MediaQueryListEvent) => setCompactShell(event.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  const [homeDraft,setHomeDraft] = useState('');
  const [homeRunPrompt,setHomeRunPrompt] = useState('');
  const [homeRunImages,setHomeRunImages] = useState<PastedImage[] | undefined>(undefined);
  const [homeRunBusy,setHomeRunBusy] = useState(false);
  const [homeHasTurns,setHomeHasTurns] = useState(false);
  const [homeStopSignal,setHomeStopSignal] = useState(0);
  const [homeCompactSignal,setHomeCompactSignal] = useState(0);
  const [homeCompactFocus,setHomeCompactFocus] = useState<string | undefined>(undefined);
  const [recentRelayTick,setRecentRelayTick] = useState(0);
  const [savedModel,setSavedModel] = useState<LastModelSelection>(() => loadLastModel() ?? UNCONFIGURED_MODEL);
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
  const [homePermissionMode,setHomePermissionMode] = useState<'plan'|'manual'|'ask'|'accept_edits'|'bypass'>('bypass');
  const [homeSessionUsage,setHomeSessionUsage] = useState({ used: 0, max: 0 });
  const updateHomeSessionUsage = useCallback((used: number, max: number) => {
    setHomeSessionUsage(current => current.used === used && current.max === max ? current : { used, max });
  }, []);
  const clearHomeRunPrompt = useCallback(() => {
    setHomeRunPrompt('');
    setHomeRunImages(undefined);
  }, []);
  const handleRunOpenSettings = useCallback((target?: 'models' | 'vault' | 'repos') => {
    openSettingsSection(target ?? 'repos');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const handleRunOpenConnectors = useCallback(() => {
    navigateSection('Connectors');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const handleRunOpenKit = useCallback((kit: KitItem) => {
    upsertKits([kit]);
    setActiveKitId(kit.id);
    setWorkbenchOpen(true);
    setWorkbenchView('kits');
  }, [upsertKits]);
  const handleRunRevertPrompt = useCallback((prompt: string) => setHomeDraft(prompt), []);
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
        const next = extractReleaseUpdate(data, __KOVA_APP_VERSION__);
        if (next) setAvailableUpdate(next);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const [fileHistory, setFileHistory] = useState<FileHistoryItem[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedChange, setSelectedChange] = useState<string | null>(null);
  const historyTrigger = useRef<HTMLElement | null>(null);
  const [workbenchOpen,setWorkbenchOpen] = useState(false);
  const openHistory = useCallback(() => {
    historyTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSection('KOVA Agent');
    setWorkbenchOpen(false);
    setSelectedChange(null);
    setHistoryOpen(true);
  }, []);
  const openFileChange = useCallback((change: FileChange) => {
    historyTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setWorkbenchOpen(false);
    setSelectedChange(fileHistory.find(item => item.path === change.path && item.diff === change.diff)?.id ?? null);
    setHistoryOpen(true);
  }, [fileHistory]);
  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
    setSelectedChange(null);
    requestAnimationFrame(() => historyTrigger.current?.focus());
  }, []);
  const toggleHistory = useCallback(() => {
    if (historyOpen) closeHistory();
    else openHistory();
  }, [historyOpen, closeHistory, openHistory]);
  const handleRunOpenChanges = useCallback((filePath?: string) => {
    setWorkbenchOpen(true);
    setWorkbenchView('changes');
    if (filePath) {
      workbenchFocusTokenRef.current += 1;
      setWorkbenchFocusFile({ path: filePath, token: workbenchFocusTokenRef.current });
    } else {
      setWorkbenchFocusFile(null);
    }
  }, []);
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
  const [threadSearchOpen,setThreadSearchOpen] = useState(false);
  const [threadFilter,setThreadFilter] = useState<'all' | 'chats' | 'rooms'>('all');
  const [activeSessionId,setActiveSessionId] = useState<string | null>(null);
  useEffect(() => { setHistoryOpen(false); setSelectedChange(null); }, [activeSessionId, workspaceId]);
  useEffect(() => { if (workbenchOpen) setHistoryOpen(false); }, [workbenchOpen]);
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
  function startChatSession(message: string, effort?: string, images?: PastedImage[]) {
    if (!message.trim() && !images?.length) return;
    setHomeEffort(effort);
    setHomeRunImages(images?.length ? images : undefined);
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
          body: errorText(reason, 'Removed from thread history.'),
        }),
      );
    }
    const next = removeChatSession(chatSessions, id);
    setChatSessions(next);
    setRemoteSearchResults(prev => (prev ? prev.filter(row => row.id !== id && row.id !== engineId) : prev));
    deleteSessionTurns(sessionScope, id);
    if (pinnedIds.includes(id)) togglePinSession(id);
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
  const [botEnabled,setBotEnabled] = useState(() => readBrowserSettings().showFloatingAgent);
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
        const repoCwd = safeGetItem('kova-repo-cwd')?.trim() || undefined;
        await invoke('checkpoint_save', repoCwd ? { label: 'palette-snapshot', repoCwd } : { label: 'palette-snapshot' });
        setPaletteStatus('Saved rollback checkpoint.');
      }
    } catch (reason) {
      setPaletteStatus(String(reason));
    }
  }
  useEffect(() => {
    const initial = readBrowserSettings();
    applyReadingPreferences(readReadingPreferences());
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
    if (!menu) return;
    const closeOnOutside = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.astra-dropdown')) setMenu(null);
    };
    document.addEventListener('pointerdown', closeOnOutside);
    return () => document.removeEventListener('pointerdown', closeOnOutside);
  }, [menu]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isShortcutsHelpTrigger(e)) { e.preventDefault(); if (!e.repeat) setShortcutsOpen(true); return; }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === ',') { if (!e.isComposing) { e.preventDefault(); navigateSection('Workspace settings'); } return; }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k' && !e.isComposing) {
        e.preventDefault();
        if (!e.repeat) setPaletteOpen(open => !open);
        return;
      }
      if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && !e.isComposing) {
        const match = WORKBENCH_LAUNCHER_ITEMS.find(item => item.keyCode === e.key.toLowerCase());
        if (match) {
          e.preventDefault();
          if (!e.repeat) {
            setWorkbenchOpen(true);
            setWorkbenchView(match.id);
            setSection('KOVA Agent');
          }
        }
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'o' && e.shiftKey && !e.isComposing) {
        // Ctrl/Cmd+Shift+O new chat
        e.preventDefault();
        if (!e.repeat) newThread();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n' && !e.isComposing) {
        // Ctrl/Cmd+N new chat
        e.preventDefault();
        if (!e.repeat) newThread();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && ((e.key.toLowerCase() === 'b' && !e.shiftKey) || (e.key.toLowerCase() === 's' && e.shiftKey)) && !e.isComposing) {
        // Ctrl/Cmd+B / Ctrl/Cmd+Shift+S toggle sidebar
        e.preventDefault();
        if (!e.repeat) toggleThreadLibrary();
        return;
      }
      if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'Escape') {
        // Shift+Esc focuses the prompt box
        e.preventDefault();
        const prompt = document.querySelector<HTMLElement>('.prompt-bar__input');
        if (prompt) prompt.focus();
        return;
      }
      if (e.key === 'Escape' && menu) {
        setMenu(null);
        menuTriggerRef.current?.focus();
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'c' && e.shiftKey && !e.isComposing) {
        // Ctrl/Cmd+Shift+C copy last agent response
        e.preventDefault();
        const msgs = document.querySelectorAll<HTMLElement>('.kova-msg-ai');
        const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
        if (lastMsg) {
          void navigator.clipboard.writeText(lastMsg.textContent ?? '').then(
            () => emitToast({ category: 'product_updates', title: 'Copied last agent response' }),
            () => emitToast({ category: 'question_permission', title: 'Failed to copy last response' })
          );
        } else {
          emitToast({ category: 'product_updates', title: 'No agent response found' });
        }
        return;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [section, menu, toggleThreadLibrary, newThread]);

  const inChat = section === 'KOVA Agent';
  const inWorkspace = !chatPages.includes(section) && !inSettings;
  const activeWorkbench = workbenchAllowed(workbenchView, capabilities) ? workbenchView : 'launcher';
  const layout = resolveShellLayout({
    inChat, inSettings, hasThread: Boolean(activeSessionId || homeHasTurns),
    busy: homeRunBusy, focused: focusMode, workbench: workbenchOpen ? activeWorkbench : null,
  });
  const dockThreadLibrary = layout === 'thread' && !compactShell;
  const showThreadLibrary = inChat && !workbenchOpen && !historyOpen &&
    (layout === 'focus' ? focusThreadsOpen : dockThreadLibrary ? !sidebarHidden : threadPeekOpen);
  const activeThread = chatSessions.find(s => s.id === activeSessionId);
  const pinnedSet = new Set(pinnedIds);
  const localFiltered = filterChatSessions(chatSessions, sessionQuery);
  const visibleSessions = shouldRunSessionSearch(sessionQuery) && remoteSearchResults
    ? mergeSessionSearchResults(chatSessions, localFiltered, remoteSearchResults, engineSessionIdForItem)
    : localFiltered;
  const pinnedSessions = threadFilter === 'rooms' ? [] : visibleSessions.filter(item => pinnedSet.has(item.id));
  const unpinnedSessions = threadFilter === 'rooms' ? [] : visibleSessions.filter(item => !pinnedSet.has(item.id));
  const roomQuery = sessionQuery.trim().toLowerCase().replace(/^#/, '');
  const visibleRooms = threadFilter === 'chats' ? [] : relayRooms.filter(room => room.toLowerCase().includes(roomQuery));
  const recentSessions = [...chatSessions].sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);

  function newThread() {
    setActiveSessionId(null);
    setHomeDraft('');
    setFocusMode(false);
    setFocusThreadsOpen(false);
    setWorkbenchOpen(false);
    setThreadPeekOpen(false);
    setThreadSearchOpen(false);
    setSessionQuery('');
    setSessionResetTick(t => t + 1);
    navigateSection('KOVA Agent');
  }

  function getBackToChat() {
    if (inChat) setWorkbenchOpen(false);
    navigateSection('KOVA Agent');
  }

  function openWorkbench(tab: WorkbenchView) {
    setWorkbenchOpen(true);
    setWorkbenchView(tab);
    navigateSection('KOVA Agent');
  }

  function setLibraryHidden(hidden: boolean) {
    setSidebarHidden(hidden);
    safeSetItem('kova-sidebar-hidden', String(hidden));
  }

  function toggleThreadLibrary() {
    if (showThreadLibrary) (threadLibraryTrigger.current ?? menuTriggerRef.current)?.focus();
    if (workbenchOpen) {
      setWorkbenchOpen(false);
      setThreadPeekOpen(!focusMode || homeRunBusy);
      setFocusThreadsOpen(focusMode);
      setLibraryHidden(false);
    } else if (layout === 'focus') {
      setFocusThreadsOpen(open => !open);
    } else if (dockThreadLibrary) {
      setLibraryHidden(showThreadLibrary);
    } else {
      setThreadPeekOpen(open => !open);
    }
  }

  function toggleShellMenu(kind: 'profile' | 'pages', trigger: HTMLButtonElement) {
    menuTriggerRef.current = trigger;
    setMenu(current => current === kind ? null : kind);
  }

  function renderSessionRow(item: ChatSessionItem, recent = false) {
    const isPinned = pinnedSet.has(item.id);
    const isEditing = editingSessionId === item.id;
    const age = recent ? recentThreadAge(item.createdAt) : null;
    return (
      <li key={item.id} className="astra-thread-row" data-current={activeSessionId === item.id || undefined}>
        {isEditing ? (
          <form className="astra-thread-rename" onSubmit={e => { e.preventDefault(); commitRenameChatSession(item); }}>
            <input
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
              className="astra-thread-select"
              aria-current={activeSessionId === item.id ? 'true' : undefined}
              title={item.title}
              onClick={() => { setThreadPeekOpen(false); setFocusThreadsOpen(false); openChatSession(item); }}
            >
              {recent && <PageIcon name={isPinned ? 'flag' : 'message'} size={17} strokeWidth={1.55} />}
              <span>{item.title}</span>
              {age && <small>{age}</small>}
            </button>
            <span className="astra-thread-actions">
              <button type="button" className="astra-icon" aria-label={`Rename session ${item.title}`} title="Rename session"
                onClick={() => startRenameChatSession(item)}>
                <PageIcon name="pencil" size={13} />
              </button>
              <button type="button" className="astra-icon" aria-label={isPinned ? `Unpin ${item.title}` : `Pin ${item.title}`}
                title={isPinned ? 'Unpin' : 'Pin'} aria-pressed={isPinned} onClick={() => togglePinSession(item.id)}>
                <PageIcon name="flag" size={13} />
              </button>
              <button type="button" className="astra-icon" aria-label={`Delete session ${item.title}`} title="Delete session"
                onClick={() => deleteChatSession(item.id)}>
                <PageIcon name="trash" size={13} />
              </button>
            </span>
          </>
        )}
      </li>
    );
  }

  const history = (
    <aside id="kova-thread-library" className="astra-thread-library" aria-label="Thread history" hidden={!showThreadLibrary}>
      {showThreadLibrary && <>
      <header className="astra-threads-head">
        <h2>Threads</h2>
        <button type="button" className="astra-icon" title="New thread" aria-label="New thread" onClick={newThread}><PageIcon name="plus" size={18} /></button>
        <button type="button" className="astra-icon" title="Search threads" aria-label="Search threads" aria-expanded={threadSearchOpen}
          onClick={() => { setThreadSearchOpen(open => !open); setSessionQuery(''); }}><PageIcon name="search" size={18} /></button>
        <button type="button" className="astra-icon" title="Close threads" aria-label="Close threads" onClick={toggleThreadLibrary}><PageIcon name="close" size={17} /></button>
      </header>
      {threadSearchOpen && (
        <input type="search" className="astra-thread-search" aria-label="Search sessions" placeholder="Search threads…"
          autoFocus value={sessionQuery} onChange={e => setSessionQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') setSessionQuery(''); }} />
      )}
      {sessionSearchLoading && shouldRunSessionSearch(sessionQuery) && <p className="astra-thread-empty" role="status">Searching saved sessions…</p>}
      <label className="astra-thread-filter">
        <span>Show</span>
        <select aria-label="Filter threads" value={threadFilter} onChange={e => setThreadFilter(e.target.value as typeof threadFilter)}>
          <option value="all">All</option>
          <option value="chats">Chats</option>
          <option value="rooms">Rooms</option>
        </select>
      </label>
      <div className="astra-thread-scroll">
        {pinnedSessions.length > 0 && (
          <section className="astra-thread-group" aria-label="Pinned threads">
            <button type="button" className="astra-thread-group-title" aria-expanded={pinnedOpen} onClick={() => setPinnedOpen(open => !open)}>
              Pinned <PageIcon name="chevron-down" size={12} />
            </button>
            {pinnedOpen && <ul>{pinnedSessions.map(item => renderSessionRow(item))}</ul>}
          </section>
        )}
        {groupThreadsByDate(unpinnedSessions).map(({ label, items }) => (
          <section key={label} className="astra-thread-group" aria-label={label}>
            <h3>{label}</h3>
            <ul>{items.map(item => renderSessionRow(item))}</ul>
          </section>
        ))}
        {visibleRooms.length > 0 && (
          <section className="astra-thread-group" aria-label="Shared rooms">
            <h3>Rooms</h3>
            <ul>
              {visibleRooms.map(room => (
                <li key={room} className="astra-thread-row">
                  <button className="astra-thread-select" type="button" title={`#${room}`}
                    onClick={() => { setRecentRelayTick(t => t + 1); navigateSection('Recent'); }}>
                    <span>#{room}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {!pinnedSessions.length && !unpinnedSessions.length && !visibleRooms.length && !sessionSearchLoading && (
          <p className="astra-thread-empty">{sessionQuery.trim() ? 'No matching threads' : threadFilter === 'rooms' ? 'No rooms yet' : 'No threads yet'}</p>
        )}
      </div>
      </>}
    </aside>
  );

  const statusPanel = inChat && <KovaStatusPanel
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
    historyOpen={historyOpen}
    onToggleWorkbench={toggleHistory}
    onOpenSettings={() => navigateSection('Workspace settings')}
    onOpenExtensions={() => openSettingsSection('extensions')}
    sessionId={activeEngineSessionId}
    sessionUsage={homeSessionUsage}
    onOpenMemory={() => setMemoryOpen(true)}
  />;

  return <div
    className="app astra-app"
    data-kova-layout={layout}
    data-in-settings={inSettings}
    data-thread-library={showThreadLibrary || undefined}
    data-release-update={inChat && availableUpdate && !updateDismissed ? 'true' : undefined}
    data-code-pane={inChat && historyOpen && !workbenchOpen ? 'true' : undefined}
    data-workbench={inChat && workbenchOpen ? workbenchWidth : undefined}
    style={inChat && workbenchOpen ? ({ '--kwb-w': `${workbenchPx}px` } as React.CSSProperties) : undefined}
  >
    <SplashFeather />
    <a className="skip-link" href="#kova-main-content">Skip to content</a>
    <header className="astra-header">
      <div className="astra-header-start">
        <button type="button" className="astra-brand" aria-label="KOVA Work Chat" onClick={getBackToChat}>
          <KovaMark /><span>KOVA WORK</span>
        </button>
        <div className="astra-workspace-context">
          <WorkspaceSwitcher onChange={selected => {
            if (workspaceId !== selected.id) {
              setHomeDraft('');
              setPreviewTasks(null);
              setAgentRequest(null);
              setFocusMode(false);
              setFocusThreadsOpen(false);
              setThreadPeekOpen(false);
              setSessionQuery('');
            }
            setWorkspaceId(selected.id);
            setWorkspace(selected.kind);
          }} />
        </div>
        {activeThread && inChat && layout !== 'focus' && (
          <span className="astra-thread-title" title={activeThread.title}>{activeThread.title}</span>
        )}
      </div>
      <nav className="astra-nav" aria-label="Main navigation">
        <button type="button" aria-current={chatPages.includes(section) && !(inChat && workbenchOpen) ? 'page' : undefined} onClick={getBackToChat}>Chat</button>
        {(!inWorkspace || !quickWorkspacePages.includes(section)) && (
          <button type="button" aria-current={inWorkspace ? 'page' : undefined} onClick={() => navigateSection(lastWorkspaceSection)}>Workspace</button>
        )}
        {inWorkspace && quickWorkspacePages.map(page => (
          <button key={page} type="button" aria-current={section === page ? 'page' : undefined} onClick={() => navigateSection(page)}>{page}</button>
        ))}
        {inChat && workbenchOpen && (
          <button type="button" aria-current="page" onClick={() => setWorkbenchOpen(false)}>
            {layout === 'review' ? 'Review' : layout === 'browser' ? 'Browser' : 'Tools'}
          </button>
        )}
      </nav>
      <div className="astra-header-actions">
        {layout === 'focus' && (
          <button type="button" className="astra-icon" aria-label="Code history" title="Code history"
            aria-controls="kova-code-history" aria-expanded={historyOpen} onClick={toggleHistory}><PageIcon name="code" size={19} /></button>
        )}
        {(layout === 'thread' || layout === 'focus') && (
          <button type="button" className="astra-icon" title={focusMode ? 'Exit focus mode' : 'Enter focus mode'}
            aria-label="Focus mode" aria-pressed={focusMode}
            onClick={() => { setFocusMode(value => !value); setFocusThreadsOpen(false); }}>
            <PageIcon name="eye" size={20} strokeWidth={1.6} />
          </button>
        )}
        {layout !== 'focus' && (
          <>
            {layout !== 'start' && statusPanel}
            {inChat && layout !== 'activity' && layout !== 'start' && (
              <button ref={threadLibraryTrigger} type="button" className="astra-icon" title={showThreadLibrary ? 'Hide threads' : 'Show threads'}
                aria-label={showThreadLibrary ? 'Hide threads' : 'Show threads'} aria-expanded={showThreadLibrary}
                aria-controls="kova-thread-library" onClick={toggleThreadLibrary}>
                <PageIcon name="board" size={19} strokeWidth={1.6} />
              </button>
            )}
            <BgProcessIndicator variant="sidebar" />
            <button type="button" className={inWorkspace ? 'astra-search' : 'astra-icon'} title="Search pages (Ctrl K)" aria-label="Search pages"
              onClick={() => setPaletteOpen(true)}>
              <PageIcon name="search" size={18} strokeWidth={1.65} />{inWorkspace && <span>Search</span>}
            </button>
            <div className="astra-dropdown">
              <button type="button" className="astra-icon" aria-label="More pages and tools" title="More pages and tools"
                aria-expanded={menu === 'pages'} aria-controls="astra-page-menu" onClick={e => toggleShellMenu('pages', e.currentTarget)}>
                <PageIcon name="ellipsis" size={19} />
              </button>
              {menu === 'pages' && <div className="astra-menu astra-pages-menu" id="astra-page-menu" aria-label="More pages and tools">
                {layout === 'start' && <div className="astra-menu-status">{statusPanel}</div>}
                <button type="button" onClick={() => { newThread(); setMenu(null); }}><PageIcon name="plus" size={16} />New thread</button>
                {layout === 'start' && (
                  <button type="button" aria-expanded={showThreadLibrary} aria-controls="kova-thread-library"
                    onClick={() => { toggleThreadLibrary(); setMenu(null); }}><PageIcon name="board" size={16} />{showThreadLibrary ? 'Hide threads' : 'Show threads'}</button>
                )}
                <button type="button" onClick={() => { setMemoryOpen(true); setMenu(null); }}><PageIcon name="database" size={16} />Memory</button>
                <button type="button" onClick={() => { openHistory(); setMenu(null); }}><PageIcon name="board" size={16} />Workbench</button>
                <button type="button" onClick={() => { openWorkbench('launcher'); setMenu(null); }}><PageIcon name="layers" size={16} />Tools</button>
                {capabilities.kits && <button type="button" onClick={() => { openWorkbench('kits'); setMenu(null); }}><PageIcon name="layers" size={16} />Kits</button>}
                <button type="button" onClick={() => { openSettingsSection('schedules'); setMenu(null); }}><PageIcon name="calendar" size={16} />Routines</button>
                <button type="button" onClick={() => { openSettingsSection('capabilities'); setMenu(null); }}><PageIcon name="gear" size={16} />Capabilities</button>
                {sections.filter(page => page !== 'KOVA Agent' && page !== 'Workspace settings').map(page => (
                  <button key={page} type="button" aria-current={section === page || inOperations && opsTab === page ? 'page' : undefined}
                    onClick={() => { navigateSection(page); setMenu(null); }}>
                    <PageIcon name={pageIcons[page]} size={16} />{page}
                  </button>
                ))}
              </div>}
            </div>
            <div className="astra-dropdown">
              <button type="button" className="astra-icon astra-avatar" title="Account and settings" aria-label="Account and settings"
                aria-expanded={menu === 'profile'} aria-controls="astra-profile-menu" onClick={e => toggleShellMenu('profile', e.currentTarget)}>
                <PageIcon name="user" size={17} strokeWidth={1.7} />
              </button>
              {menu === 'profile' && <div className="astra-menu" id="astra-profile-menu" aria-label="Account and settings">
                <button type="button" onClick={() => { navigateSection('Workspace settings'); setMenu(null); }}>
                  <PageIcon name="gear" size={16} />Settings <kbd>Ctrl+,</kbd>
                </button>
                <button type="button" onClick={() => { openSettingsSection('general'); setMenu(null); }}><PageIcon name="user" size={16} />Profile</button>
                <button type="button" onClick={() => { setShortcutsOpen(true); setMenu(null); }}><PageIcon name="list" size={16} />Keyboard shortcuts</button>
                <button type="button" onClick={() => {
                  const url = 'https://oqviangroup.com/';
                  if (available) void invoke('shell_open_url', { url }).catch(() => {});
                  else window.open(url, '_blank', 'noopener,noreferrer');
                  setMenu(null);
                }}><PageIcon name="external" size={16} />Contact us</button>
              </div>}
            </div>
          </>
        )}
      </div>
    </header>
    {inChat && availableUpdate && !updateDismissed && (
      <div role="status" className="kova-update-banner">
        <span>KOVA Work v{availableUpdate.version} is available</span>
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
    <div className="shell-content" id="kova-main-content" tabIndex={-1}>
    <div className="screen-container" hidden={inChat}>
      <div hidden={!inSettings}>
        <Settings
          visible={inSettings}
          activeWorkspaceId={workspaceId}
          botEnabled={botEnabled}
          sidebarHidden={sidebarHidden}
          onBotEnabledChange={changeBot}
          onSidebarHiddenChange={setLibraryHidden}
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
      <div hidden={section !== 'Tasks'}>
        <TasksView key={workspaceId ?? workspace} workspace={workspace} workspaceId={workspaceId}
          onPreviewTasksChange={setPreviewTasks} onOpenAgent={request => { setAgentRequest(request); navigateSection('AI Team'); }} />
      </div>
      <div hidden={section !== 'AI Team'}>
        <AiTeamView key={workspaceId ?? workspace} workspace={workspace} workspaceId={workspaceId} onOpenTasks={openTasksFromTeam}
          taskAgentRequest={agentRequest} onTaskAgentRequestHandled={() => setAgentRequest(null)} />
      </div>
    </div>
    {/* Keep the chat runner mounted when switching views so active runs continue. */}
    <div className="astra-chat" hidden={!inChat}>
      {layout === 'activity' && (
        <nav className="astra-activity-rail" aria-label="Activity shortcuts">
          <button type="button" className="astra-icon" aria-label="New thread" title="New thread" onClick={newThread}><PageIcon name="plus" size={20} /></button>
          <button type="button" className="astra-icon" aria-label="Search pages" title="Search pages" onClick={() => setPaletteOpen(true)}><PageIcon name="search" size={20} /></button>
          <button type="button" className="astra-icon" aria-label="Workbench code history" title="Workbench code history" aria-controls="kova-code-history" aria-expanded={historyOpen} onClick={toggleHistory}><PageIcon name="layers" size={20} /></button>
          <button type="button" className="astra-icon" aria-label="Open connectors" title="Open connectors" onClick={() => navigateSection('Connectors')}><PageIcon name="branch" size={20} /></button>
        </nav>
      )}
      {historyOpen && !workbenchOpen && <FileChangePane changes={fileHistory} selected={selectedChange} onSelect={setSelectedChange} onClose={closeHistory} />}
      <KovaWorkbench
        open={inChat && workbenchOpen}
        widthMode={workbenchWidth}
        widthPx={workbenchPx}
        activeView={activeWorkbench}
        onSelectView={setWorkbenchView}
        onToggleWidth={() => updateWorkbenchPx(workbenchPx >= 620 ? 500 : 680)}
        onResizeWidth={updateWorkbenchPx}
        suppressBrowser={paletteOpen || shortcutsOpen || Boolean(menu) || connectOpen || memoryOpen || wizardOpen}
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
      />
      <main className="agent-home chat-home">
      <div className="chat-home-inner" data-has-turns={homeHasTurns ? 'true' : undefined}>
        {layout === 'review' && <h2 className="astra-review-title">Review thread</h2>}
        <KovaWorkRun
          workspaceId={workspaceId ?? workspace}
          chatSessionId={activeSessionId}
          chatSessionTitle={activeThread?.title}
          providerId={homeProviderId}
          runMode={homeRunMode}
          permissionMode={homePermissionMode}
          onPermissionModeChange={setHomePermissionMode}
          onUsageChange={updateHomeSessionUsage}
          onOpenChanges={handleRunOpenChanges}
          onOpenFileChange={openFileChange}
          onFileChangesChange={setFileHistory}
          engineProviderId={homeEngineProviderId}
          engineModel={homeEngineModel}
          engineEffort={homeEffort}
          onEngineModelChange={setHomeEngineModel}
          pendingPrompt={homeRunPrompt}
          pendingImages={homeRunImages}
          resetKey={sessionResetTick}
          onClearPending={clearHomeRunPrompt}
          onOpenSettings={handleRunOpenSettings}
          onOpenConnectors={handleRunOpenConnectors}
          onBusyChange={setHomeRunBusy}
          onActiveChange={setHomeHasTurns}
          onEngineSessionChange={setActiveEngineSessionId}
          stopSignal={homeStopSignal}
          compactSignal={homeCompactSignal}
          compactFocus={homeCompactFocus}
          onOpenMemory={() => setMemoryOpen(true)}
          exportSignal={homeExportSignal}
          undoSignal={homeUndoSignal}
          onKitsExtracted={capabilities.kits ? upsertKits : undefined}
          kitsEnabled={capabilities.kits}
          onOpenKit={handleRunOpenKit}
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
          onRevertPrompt={handleRunRevertPrompt}
        />
        <div id="kova-prompt-approval" />
        {inChat && <HomeComposer
          folderAbove={layout === 'start'}
          compactContext={layout === 'focus'}
          placeholder={layout === 'focus' ? 'Reply to KOVA…' : layout === 'browser' ? 'Refine the page…' : layout === 'activity' ? 'Send a follow-up…' : layout === 'thread' ? 'Continue the conversation…' : undefined}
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
          onNewSession={newThread}
          onClearSession={() => {
            if (activeSessionId) {
              deleteSessionTurns(sessionScope, activeSessionId);
            }
            setActiveSessionId(null);
            setHomeDraft('');
            setSessionResetTick(t => t + 1);
          }}
          onCompactSession={focus => { setHomeCompactFocus(focus); setHomeCompactSignal(s => s + 1); }}
          onExportSession={() => setHomeExportSignal(s => s + 1)}
          onPinSession={() => { if (activeSessionId) togglePinSession(activeSessionId); }}
          onUndoSession={() => setHomeUndoSignal(s => s + 1)}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
          onOpenConnect={q => { setConnectQuery(q ?? ''); setConnectOpen(true); }}
          onOpenMemory={() => setMemoryOpen(true)}
        />}
        {layout === 'focus' && (
          <div className="astra-focus-tools" aria-label="Focus tools">
            <button ref={threadLibraryTrigger} type="button" aria-expanded={showThreadLibrary}
              aria-controls="kova-thread-library" onClick={toggleThreadLibrary}>Threads</button>
            {capabilities.files && <button type="button" onClick={() => openWorkbench('files')}>Files</button>}
            {capabilities.gitReview && <button type="button" onClick={() => openWorkbench('changes')}>Changes</button>}
          </div>
        )}
      </div>
      {layout === 'start' && !showThreadLibrary && (
        <section className="astra-recent" aria-labelledby="astra-recent-title">
          <h2 id="astra-recent-title">Pick up a thread</h2>
          {recentSessions.length ? <ul>{recentSessions.map(item => renderSessionRow(item, true))}</ul>
            : <p>Your saved threads will appear here.</p>}
        </section>
      )}
      </main>
      {history}
    </div>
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
const root = createRoot(document.getElementById('root')!);
import.meta.hot?.dispose(() => root.unmount());
root.render(
  <React.Suspense fallback={null}>
    <App />
  </React.Suspense>
);
