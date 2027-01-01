import { loadWorkspaceProjects, loadWorkspaceProject, migrateLegacyWorkspaceProject, selectWorkspaceProject } from './workspaceProjects';
import { findMatchingFolder, emitTrustedReposChanged } from './pickFolder';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatFileBytes } from './fsStatBatch';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ArrowLeft01Icon, ArrowRight01Icon, ReloadIcon } from '@hugeicons/core-free-icons';
import { HugeiconsIcon } from '@hugeicons/react';
import { Icon, IconTile } from './screens/work-icons';
import { TRUSTED_REPOS_CHANGED_EVENT, pickAndTrustFolder } from './pickFolder';
import KitsPane from './KitsPane';
import type { KitItem, KitKind } from './kits';
import type { CapabilitiesState } from './capabilities';
import { parseDiffFiles, resolveDiffFile, splitDiffLines, unifiedDiffLines } from './diffLogic';
import { listActiveRuns, type ActiveRunSummary } from './engineRuntimeIpc';
import {
  LOCAL_DEV_BOOKMARKS,
  WORKBENCH_LAUNCHER_ITEMS,
  WORKBENCH_TABS,
  defaultShellForOs,
  isSelfFrameUrl,
  normalizeBrowserUrl,
  parentDirWithinRoot,
  relativePathLabel,
  resizeWorkbenchPreference,
  stripAnsi,
  workbenchAllowed,
  type WorkbenchTab,
  type WorkbenchView,
  type WorkbenchWidthMode,
} from './workbenchLogic';
import './kova-workbench.css';

type AppInfo = { name: string; version: string; runtime: string; os: string; arch: string };
type DesktopToolStatus = {
  id: string;
  installed: boolean;
  path: string | null;
  doctorOk: boolean;
  doctorStatus: string | null;
  doctorIssues: string[];
  doctorSummary: string | null;
  mcpDiscovered: boolean;
  usable: boolean;
  installHint: string;
};
type DirEntryInfo = { name: string; path: string; isDir: boolean; size: number };
type GitDiffSummary = { ok: boolean; cwd: string; status: string; diff: string; truncated: boolean };

const MAX_TERM_CHARS = 1_000_000;
const MAX_FILE_PREVIEW_CHARS = 512_000;
const PTY_ID = 'kova-workbench-term';

function TabGlyph({ id }: { id: WorkbenchTab }) {
  const p = { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  if (id === 'kits') {
    return <Icon name="layers" size={12} strokeWidth={1.8} />;
  }
  if (id === 'browser') {
    return <svg {...p}><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></svg>;
  }
  if (id === 'terminal') {
    return <svg {...p}><path d="m5 8 5 4-5 4M12 16h7" /></svg>;
  }
  if (id === 'computer') {
    return <Icon name="laptop" size={12} strokeWidth={1.8} />;
  }
  if (id === 'files') {
    return <Icon name="folder" size={12} strokeWidth={1.8} />;
  }
  return <Icon name="branch" size={12} strokeWidth={1.8} />;
}

export function PanelRightIcon({ size = 15, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.2" y="4.2" width="17.6" height="15.6" rx="2.6" />
      {filled && <rect x="14.6" y="4.2" width="6.2" height="15.6" rx="1.4" fill="currentColor" stroke="none" opacity={0.85} />}
      <path d="M14.6 4.2v15.6" />
    </svg>
  );
}

export function MiniPipIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 4.8H5.8A2.6 2.6 0 0 0 3.2 7.4v9.2a2.6 2.6 0 0 0 2.6 2.6h12.4a2.6 2.6 0 0 0 2.6-2.6V13" />
      <rect x="13.2" y="4.6" width="7.6" height="5.6" rx="1.4" />
    </svg>
  );
}

export default function KovaWorkbench({
  workspaceId,
  open,
  widthMode,
  widthPx = widthMode === 'wide' ? 680 : 500,
  activeView,
  onSelectView,
  onToggleWidth,
  onClose,
  onOpenTrustedRepos,
  kits = [],
  activeKitId = null,
  onSelectKit,
  onCreateKit,
  onUpdateKit,
  onDeleteKit,
  capabilities,
  onResizeWidth,
  suppressBrowser = false,
  focusFile = null,
}: {
  workspaceId: string;
  open: boolean;
  widthMode: WorkbenchWidthMode;
  widthPx?: number;
  activeView: WorkbenchView;
  onSelectView: (view: WorkbenchView) => void;
  onToggleWidth: () => void;
  onClose: () => void;
  onOpenTrustedRepos: () => void;
  kits?: KitItem[];
  activeKitId?: string | null;
  onSelectKit?: (id: string | null) => void;
  onCreateKit?: (kind: KitKind) => void;
  onUpdateKit?: (id: string, patch: { title?: string; content?: string }) => void;
  onDeleteKit?: (id: string) => void;
  capabilities: CapabilitiesState;
  onResizeWidth?: (px: number) => void;
  suppressBrowser?: boolean;
  focusFile?: { root?: string; path: string; token: number; line?: number } | null;
}) {
  const activeTab: WorkbenchTab | null = activeView === 'launcher' ? null : activeView === 'diff' ? 'changes' : activeView;
  const diffOpen = activeView === 'changes' || activeView === 'diff';
  const browserOpen = activeTab === 'browser';
  const available = isTauri();
  const [repos, setRepos] = useState<string[]>([]);
  const [repoCwd, setRepoCwd] = useState('');
  const [repoWorkspace, setRepoWorkspace] = useState('');
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);

  // Browser state
  const [urlInput, setUrlInput] = useState('http://localhost:3000');
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const [frameKey, setFrameKey] = useState(0);
  const [urlError, setUrlError] = useState('');
  const [embedErr, setEmbedErr] = useState('');
  const [panelTools, setPanelTools] = useState(false);
  const [resizing, setResizing] = useState(false);
  const dragStartRef = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const frameWrapRef = useRef<HTMLDivElement>(null);
  const lastEmbedUrlRef = useRef('');

  // Terminal state (real PTY on desktop, clean interactive shell preview in browser)
  const [termOut, setTermOut] = useState('');
  const [termState, setTermState] = useState<'idle' | 'live' | 'exited' | 'error'>('idle');
  const [termErr, setTermErr] = useState('');
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [termFocused, setTermFocused] = useState(false);
  const [previewLine, setPreviewLine] = useState('');
  const [previewHist, setPreviewHist] = useState<string[]>([]);
  const [previewHistIdx, setPreviewHistIdx] = useState(-1);
  const termRef = useRef<HTMLDivElement>(null);
  const autoSpawnedRef = useRef(false);

  // Computer state
  const [tools, setTools] = useState<DesktopToolStatus[]>([]);
  const [deskRuns, setDeskRuns] = useState<ActiveRunSummary[] | null>(null);
  const [compLoading, setCompLoading] = useState(false);
  const [compErr, setCompErr] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Files state
  const [browseDir, setBrowseDir] = useState('');
  const [entries, setEntries] = useState<DirEntryInfo[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const directoryRequest = useRef(0);
  const previewRequest = useRef(0);
  const [previewPath, setPreviewPath] = useState('');
  const [previewText, setPreviewText] = useState('');
  const [filesErr, setFilesErr] = useState('');

  // Changes state
  const [diffData, setDiffData] = useState<GitDiffSummary | null>(null);
  const [diffErr, setDiffErr] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);
  const diffRequestRef = useRef(0);
  const repoCwdRef = useRef('');
  repoCwdRef.current = repoCwd;
  const [diffViewMode, setDiffViewMode] = useState<'unified' | 'split'>(() => {
    try {
      return localStorage.getItem('kova-diff-view-mode') === 'split' ? 'split' : 'unified';
    } catch {
      return 'unified';
    }
  });
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [deepLinkPending, setDeepLinkPending] = useState<{ path: string; token: number } | null>(null);
  const [deepLinkMissing, setDeepLinkMissing] = useState<string | null>(null);
  const handledFocusTokenRef = useRef<number | null>(null);
  const diffId = useId();
  const diffTabsRef = useRef<HTMLDivElement>(null);
  const diffPaneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    invoke<{ appName: string; appVersion: string; runtime: string; os: string; arch: string }>('settings_meta').then(
      meta => {
        if (alive) setAppInfo({ name: meta.appName, version: meta.appVersion, runtime: meta.runtime, os: meta.os, arch: meta.arch });
      },
      () => {},
    );
    return () => { alive = false; };
  }, [available]);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    let request = 0;
    setRepoWorkspace('');
    setRepos([]);
    setRepoCwd('');
    const loadRepos = () => {
      const current = ++request;
      invoke<string[]>('harness_trusted_repos_list').then(list => {
        if (!alive || current !== request) return;
        if (Array.isArray(list)) {
          migrateLegacyWorkspaceProject(workspaceId, list);
          const paths = loadWorkspaceProjects(workspaceId);
          list = list.filter(path => findMatchingFolder(paths, path));
          setRepos(list);
          setRepoCwd(findMatchingFolder(list, loadWorkspaceProject(workspaceId)) ?? list[0] ?? '');
          setRepoWorkspace(workspaceId);
        }
      }, () => {});
    };
    loadRepos();
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, loadRepos);
    return () => {
      alive = false;
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, loadRepos);
    };
  }, [available, workspaceId]);

  async function chooseRepoFolder() {
    if (!available) return;
    try {
      await pickAndTrustFolder(repoCwd, workspaceId);
    } catch (err) {
      setFilesErr(String(err));
      setDiffErr(String(err));
    }
  }

  // Listen to PTY output & exit events when running on Tauri desktop
  useEffect(() => {
    if (!available) return;
    let alive = true;
    const unsubs: Array<() => void> = [];
    void Promise.all([
      listen<string>(`pty:data:${PTY_ID}`, ev => {
        if (!alive) return;
        const cleaned = stripAnsi(String(ev.payload ?? ''));
        setTermOut(prev => {
          const next = prev + cleaned;
          return next.length > MAX_TERM_CHARS ? next.slice(next.length - MAX_TERM_CHARS) : next;
        });
        queueMicrotask(() => {
          if (termRef.current) termRef.current.scrollTop = termRef.current.scrollHeight;
        });
      }),
      listen<{ exitCode: number | null }>(`pty:exit:${PTY_ID}`, ev => {
        if (!alive) return;
        setTermState('exited');
        setExitCode(ev.payload?.exitCode ?? null);
      }),
    ]).then(list => {
      if (!alive) list.forEach(fn => fn());
      else unsubs.push(...list);
    });
    return () => {
      alive = false;
      unsubs.forEach(fn => fn());
    };
  }, [available]);

  const activeUrl = histIdx >= 0 ? history[histIdx] ?? '' : '';

  const showNativeBrowser = available && open && browserOpen && Boolean(activeUrl) && !suppressBrowser && !resizing;
  const showBrowserRef = useRef(showNativeBrowser);
  showBrowserRef.current = showNativeBrowser;

  useLayoutEffect(() => {
    if (!available) return;
    const hide = () => { void invoke('browser_embed_sync', { visible: false, x: 0, y: 0, width: 0, height: 0 }).catch(() => {}); };
    const frame = frameWrapRef.current;
    if (!showNativeBrowser || !frame) {
      hide();
      return;
    }

    let raf = 0;
    const sync = () => {
      raf = 0;
      const bounds = frame.getBoundingClientRect();
      if (bounds.width < 80 || bounds.height < 80) {
        hide();
        return;
      }
      const placement = { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height };
      const target = `${activeUrl}#${frameKey}`;
      if (lastEmbedUrlRef.current !== target) {
        lastEmbedUrlRef.current = target;
        setEmbedErr('');
        void invoke('browser_embed_open', { url: activeUrl, ...placement }).then(
          () => { if (!showBrowserRef.current) hide(); },
          err => { if (lastEmbedUrlRef.current === target) setEmbedErr(String(err)); },
        );
      } else {
        void invoke('browser_embed_sync', { visible: true, ...placement }).catch(() => {});
      }
    };
    const schedule = () => { if (!raf) raf = window.requestAnimationFrame(sync); };
    schedule();
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    observer?.observe(frame);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      observer?.disconnect();
    };
  }, [available, activeUrl, frameKey, showNativeBrowser, widthPx, panelTools]);

  useEffect(() => {
    if (!available) return;
    return () => {
      void invoke('browser_embed_close').catch(() => {});
    };
  }, [available]);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    let unsub: (() => void) | null = null;
    void listen<{ url?: string }>('kova:browser-open', event => {
      const target = typeof event.payload?.url === 'string' ? event.payload.url : '';
      if (!target) return;
      const res = normalizeBrowserUrl(target);
      if (!res.ok || isSelfFrameUrl(res.url, window.location.origin)) return;
      setUrlError('');
      setUrlInput(res.url);
      setHistory(prev => [...prev, res.url]);
      setHistIdx(prev => prev + 1);
      setFrameKey(k => k + 1);
      onSelectView('browser');
    }).then(fn => {
      if (!alive) fn();
      else unsub = fn;
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, [available, onSelectView]);

  useEffect(() => {
    if (!open) {
      dragStartRef.current = null;
      setResizing(false);
      setPanelTools(false);
    }
  }, [open]);

  function startResizeDrag(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary || !onResizeWidth) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = { pointerId: event.pointerId, x: event.clientX, width: event.currentTarget.parentElement?.getBoundingClientRect().width ?? widthPx };
    setResizing(true);
  }

  function resizeDrag(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragStartRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    onResizeWidth?.(resizeWorkbenchPreference(drag.width, event.clientX - drag.x, diffOpen));
  }

  function endResizeDrag(event: React.PointerEvent<HTMLDivElement>) {
    if (dragStartRef.current?.pointerId !== event.pointerId) return;
    dragStartRef.current = null;
    setResizing(false);
  }

  function navigateBrowser(raw: string) {
    const res = normalizeBrowserUrl(raw);
    if (!res.ok) {
      setUrlError(res.error);
      return;
    }
    if (isSelfFrameUrl(res.url, window.location.origin)) {
      setUrlError('Blocked embedding KOVA inside itself. Use Open externally.');
      return;
    }
    setUrlError('');
    setUrlInput(res.url);
    const nextHist = [...history.slice(0, histIdx + 1), res.url];
    setHistory(nextHist);
    setHistIdx(nextHist.length - 1);
    setFrameKey(k => k + 1);
  }

  function openExternalUrl() {
    const target = activeUrl || (() => {
      const r = normalizeBrowserUrl(urlInput);
      return r.ok ? r.url : '';
    })();
    if (!target) {
      setUrlError('Enter a valid http:// or https:// URL first.');
      return;
    }
    if (available) {
      void invoke('shell_open_url', { url: target }).catch(err => setUrlError(String(err)));
      return;
    }
    window.open(target, '_blank', 'noopener,noreferrer');
  }

  async function startShell() {
    if (!available) return;
    setTermErr('');
    setExitCode(null);
    const shell = defaultShellForOs(appInfo?.os ?? 'linux');
    try {
      await invoke('pty_spawn', {
        opts: {
          id: PTY_ID,
          command: shell.command,
          args: shell.args,
          cwd: repoCwd || null,
          env: {},
          cols: widthMode === 'wide' ? 92 : 56,
          rows: 26,
        },
      });
      setTermState('live');
      queueMicrotask(() => termRef.current?.focus());
    } catch (err) {
      setTermState('error');
      setTermErr(String(err));
    }
  }

  // Auto-start the real PTY the moment the Terminal tab opens on desktop.
  useEffect(() => {
    if (!open || activeTab !== 'terminal') return;
    queueMicrotask(() => termRef.current?.focus());
    if (!available) return;
    if (termState === 'idle' && !autoSpawnedRef.current) {
      autoSpawnedRef.current = true;
      void startShell();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeTab, available, termState]);

  // Keep PTY column count aligned when docking/widening the right workbench.
  useEffect(() => {
    if (!available || termState !== 'live') return;
    void invoke('pty_resize', { id: PTY_ID, cols: widthMode === 'wide' ? 92 : 56, rows: 26 }).catch(() => {});
  }, [available, termState, widthMode]);

  useEffect(() => {
    if (termState !== 'live') autoSpawnedRef.current = false;
  }, [repoCwd, termState]);

  function writePty(data: string) {
    if (!available || termState !== 'live') return;
    void invoke('pty_write', { id: PTY_ID, data }).catch(err => setTermErr(String(err)));
  }

  function runPreviewCommand(raw: string) {
    const cmd = raw.trim();
    const prompt = '❯ ';
    const append = (text: string) => {
      setTermOut(prev => {
        const next = `${prev}${prompt}${raw}\n${text ? `${text}\n` : ''}`;
        return next.length > MAX_TERM_CHARS ? next.slice(next.length - MAX_TERM_CHARS) : next;
      });
      queueMicrotask(() => {
        if (termRef.current) termRef.current.scrollTop = termRef.current.scrollHeight;
      });
    };
    if (!cmd) {
      append('');
      return;
    }
    setPreviewHist(prev => [cmd, ...prev.slice(0, 49)]);
    setPreviewHistIdx(-1);
    if (cmd === 'clear') {
      setTermOut('');
      return;
    }
    if (cmd === 'pwd') { append('~/OFFICE-X'); return; }
    if (cmd === 'whoami') { append('developer'); return; }
    if (cmd === 'date') { append(new Date().toString()); return; }
    if (cmd === 'ls' || cmd.startsWith('ls ')) { append('src-tauri/  frontend-upgrade/  package.json  README.md'); return; }
    if (cmd.startsWith('echo ')) { append(cmd.slice(5).replace(/^["']|["']$/g, '')); return; }
    if (cmd === 'help') { append('Preview shell · available: ls, pwd, whoami, date, echo, clear, help\nOpen the desktop app for your full live shell.'); return; }
    append(`${cmd.split(/\s+/)[0]}: preview mode — open the desktop app to run real commands.`);
  }

  function handleTermKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (available) {
      if (termState !== 'live') {
        if (e.key === 'Enter') { e.preventDefault(); void startShell(); }
        return;
      }
      if (e.metaKey) return;
      if (e.ctrlKey && e.key.length === 1) {
        const lower = e.key.toLowerCase();
        if (lower === 'l') { e.preventDefault(); setTermOut(''); writePty('\x0c'); return; }
        if (lower === 'v') return; // handled by onPaste
        const code = lower.charCodeAt(0) - 96;
        if (code >= 1 && code <= 26) {
          e.preventDefault();
          writePty(String.fromCharCode(code));
          return;
        }
      }
      const map: Record<string, string> = {
        Enter: '\r',
        Backspace: '\x7f',
        Tab: '\t',
        Escape: '\x1b',
        ArrowUp: '\x1b[A',
        ArrowDown: '\x1b[B',
        ArrowRight: '\x1b[C',
        ArrowLeft: '\x1b[D',
        Home: '\x1b[H',
        End: '\x1b[F',
        Delete: '\x1b[3~',
      };
      if (map[e.key]) {
        e.preventDefault();
        writePty(map[e.key]);
      } else if (e.key.length === 1 && !e.altKey && !e.ctrlKey) {
        e.preventDefault();
        writePty(e.key);
      }
      return;
    }

    // Browser preview shell
    if (e.ctrlKey && e.key.toLowerCase() === 'l') { e.preventDefault(); setTermOut(''); return; }
    if (e.ctrlKey && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      setTermOut(prev => `${prev}❯ ${previewLine}^C\n`);
      setPreviewLine('');
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const line = previewLine;
      setPreviewLine('');
      runPreviewCommand(line);
      return;
    }
    if (e.key === 'Backspace') {
      e.preventDefault();
      setPreviewLine(prev => prev.slice(0, -1));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.min(previewHist.length - 1, previewHistIdx + 1);
      if (next >= 0 && previewHist[next] !== undefined) {
        setPreviewHistIdx(next);
        setPreviewLine(previewHist[next]);
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (previewHistIdx <= 0) {
        setPreviewHistIdx(-1);
        setPreviewLine('');
      } else {
        const next = previewHistIdx - 1;
        setPreviewHistIdx(next);
        setPreviewLine(previewHist[next] ?? '');
      }
      return;
    }
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      setPreviewLine(prev => prev + e.key);
    }
  }

  function handleTermPaste(e: React.ClipboardEvent<HTMLDivElement>) {
    const text = e.clipboardData.getData('text');
    if (!text) return;
    e.preventDefault();
    if (available) writePty(text);
    else setPreviewLine(prev => prev + text.replace(/\r?\n/g, ' '));
  }

  const refreshComputer = useCallback(async () => {
    if (!available) return;
    setCompLoading(true);
    setCompErr('');
    try {
      const res = await Promise.all([
        invoke<DesktopToolStatus>('desktop_control_status', { id: 'deskdive' }),
        invoke<DesktopToolStatus>('desktop_control_status', { id: 'freefall' }),
      ]);
      setTools(res);
    } catch (err) {
      setCompErr(String(err));
    } finally {
      setCompLoading(false);
    }
  }, [available]);

  useEffect(() => {
    if (open && activeTab === 'computer' && available) {
      void refreshComputer();
    }
  }, [open, activeTab, available, refreshComputer]);

  useEffect(() => {
    if (!open || activeTab !== 'computer' || !available) return;
    let active = true;
    const refreshRuns = () => {
      void listActiveRuns().then(runs => {
        if (active) setDeskRuns(runs.filter(run => !run.done));
      }).catch(() => { if (active) setDeskRuns(null); });
    };
    refreshRuns();
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshRuns();
    }, 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, [open, activeTab, available]);

  const loadDir = useCallback(async (dir: string) => {
    if (!available || !dir) return;
    const request = ++directoryRequest.current;
    ++previewRequest.current;
    setPreviewPath('');
    setPreviewText('');
    setFilesLoading(true);
    setFilesErr('');
    try {
      const list = await invoke<DirEntryInfo[]>('fs_list_dir', { dir });
      if (request !== directoryRequest.current) return;
      const items = Array.isArray(list) ? list : [];
      setBrowseDir(dir);
      setEntries(items);
    } catch (err) {
      if (request === directoryRequest.current) setFilesErr(String(err));
    } finally {
      if (request === directoryRequest.current) setFilesLoading(false);
    }
  }, [available]);

  useLayoutEffect(() => {
    ++directoryRequest.current;
    ++previewRequest.current;
    setBrowseDir('');
    setEntries([]);
    setPreviewPath('');
    setPreviewText('');
    setFilesErr('');
    setFilesLoading(false);
    return () => { ++directoryRequest.current; ++previewRequest.current; };
  }, [workspaceId, repoCwd, open, activeTab]);

  useEffect(() => {
    if (open && activeTab === 'files' && available && repoCwd && repoWorkspace === workspaceId) {
      void loadDir(repoCwd);
    }
  }, [open, activeTab, available, repoCwd, repoWorkspace, workspaceId, loadDir]);

  async function openFile(entry: DirEntryInfo) {
    if (entry.isDir) {
      void loadDir(entry.path);
      return;
    }
    const request = ++previewRequest.current;
    setPreviewPath('');
    setPreviewText('');
    setFilesErr('');
    try {
      const text = await invoke<string>('fs_read_text', { path: entry.path });
      if (request !== previewRequest.current) return;
      setPreviewPath(entry.path);
      setPreviewText(
        text.length > MAX_FILE_PREVIEW_CHARS
          ? `${text.slice(0, MAX_FILE_PREVIEW_CHARS)}\n\n… truncated at 512 KB`
          : text,
      );
    } catch (err) {
      if (request === previewRequest.current) setFilesErr(String(err));
    }
  }

  const refreshDiff = useCallback(async () => {
    if (!available || !repoCwd) return;
    const requestId = ++diffRequestRef.current;
    const requestedCwd = repoCwd;
    setDiffLoading(true);
    setDiffErr('');
    try {
      const res = await invoke<GitDiffSummary>('git_diff_summary', { cwd: requestedCwd });
      if (requestId !== diffRequestRef.current || repoCwdRef.current !== requestedCwd) return;
      if (res.cwd !== requestedCwd || !res.ok) {
        throw new Error(res.cwd === requestedCwd ? res.status || 'Git diff unavailable.' : 'The selected project folder is unavailable.');
      }
      setDiffData(res);
    } catch (err) {
      if (requestId !== diffRequestRef.current || repoCwdRef.current !== requestedCwd) return;
      setDiffErr(String(err));
    } finally {
      if (requestId !== diffRequestRef.current || repoCwdRef.current !== requestedCwd) return;
      setDiffLoading(false);
    }
  }, [available, repoCwd]);

  useEffect(() => {
    if (open && diffOpen) void refreshDiff();
  }, [open, diffOpen, refreshDiff, focusFile?.token]);

  const currentDiff = diffData?.cwd === repoCwd ? diffData : null;
  const parsedDiffFiles = useMemo(() => parseDiffFiles(currentDiff?.diff ?? ''), [currentDiff?.diff]);
  const selectedDiffIndex = Math.max(0, parsedDiffFiles.findIndex(item => item.file === selectedDiffFile));
  const selectedDiff = parsedDiffFiles[selectedDiffIndex];
  const diffRows = useMemo(() => {
    if (!selectedDiff) return [];
    return diffViewMode === 'split' ? splitDiffLines(selectedDiff.lines) : unifiedDiffLines(selectedDiff.lines);
  }, [diffViewMode, selectedDiff]);
  const diffTotals = useMemo(() => parsedDiffFiles.reduce(
    (total, file) => ({ adds: total.adds + file.adds, dels: total.dels + file.dels }),
    { adds: 0, dels: 0 },
  ), [parsedDiffFiles]);

  useEffect(() => {
    if (!focusFile || !open || activeTab !== 'files' || !repoCwd || repoWorkspace !== workspaceId) return;
    if (focusFile.root && focusFile.root !== repoCwd) return;
    const root = repoCwd.replace(/\\/g, '/').replace(/\/$/, '');
    const path = focusFile.path.replace(/\\/g, '/');
    if (!path.startsWith(root + '/') || path.split('/').includes('..')) return;
    void openFile({ name: path.split('/').pop() || '', path, isDir: false, size: 0 });
  // File focus changes only when the requested destination changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusFile?.token, open, activeTab, repoCwd, repoWorkspace, workspaceId]);

  useEffect(() => {
    if (!focusFile || focusFile.root || handledFocusTokenRef.current === focusFile.token) return;
    handledFocusTokenRef.current = focusFile.token;
    setDeepLinkMissing(null);
    setDeepLinkPending(focusFile);
  }, [focusFile]);

  useEffect(() => {
    if (!deepLinkPending || !open || !diffOpen) return;
    if (available && (!repoCwd || diffLoading || (currentDiff === null && !diffErr))) return;
    const match = resolveDiffFile(deepLinkPending.path, parsedDiffFiles.map(item => item.file));
    if (match) {
      setSelectedDiffFile(match);
      setDeepLinkMissing(null);
    } else {
      setDeepLinkMissing(deepLinkPending.path);
    }
    setDeepLinkPending(null);
  }, [deepLinkPending, open, diffOpen, available, repoCwd, diffLoading, currentDiff, diffErr, parsedDiffFiles]);

  useLayoutEffect(() => {
    if (!open || !diffOpen || !selectedDiff) return;
    const tabs = diffTabsRef.current;
    const tab = tabs?.querySelector('[aria-selected="true"]');
    if (tabs && tab) {
      const bounds = tabs.getBoundingClientRect();
      const item = tab.getBoundingClientRect();
      if (item.left < bounds.left) tabs.scrollLeft += item.left - bounds.left;
      else if (item.right > bounds.right) tabs.scrollLeft += item.right - bounds.right;
    }
    diffPaneRef.current?.scrollTo(0, 0);
  }, [open, diffOpen, selectedDiff?.file, focusFile?.token]);

  const chooseDiffViewMode = (mode: 'unified' | 'split') => {
    setDiffViewMode(mode);
    try {
      localStorage.setItem('kova-diff-view-mode', mode);
    } catch {
      // Persistence is best-effort.
    }
  };

  const visibleTabs = WORKBENCH_TABS.filter(t => workbenchAllowed(t.id, capabilities));
  const visibleLauncherItems = WORKBENCH_LAUNCHER_ITEMS.filter(item => workbenchAllowed(item.id, capabilities));

  useEffect(() => {
    if (!open || !panelTools) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPanelTools(false);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const toolsId = `${diffId}-tools`;
      if (
        target.closest('[data-kova-workbench-tools]')?.getAttribute('data-kova-workbench-tools') === toolsId
        || target.closest('[aria-controls]')?.getAttribute('aria-controls') === toolsId
      ) return;
      setPanelTools(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, panelTools, diffId]);

  if (!open) return null;

  const repoPicker = available && (
    repoWorkspace === workspaceId && repos.length > 0 ? (
      <div style={{ display: 'flex', gap: 6, flex: 1, minWidth: 0 }}>
        <select className="kwb-select" aria-label="Trusted repo" value={repoCwd} onChange={e => {
          if (selectWorkspaceProject(workspaceId, e.target.value)) {
            setRepoCwd(e.target.value);
            emitTrustedReposChanged({ selected: e.target.value });
          }
        }}>
          {repos.map(r => <option key={r} value={r}>{r}</option>)}
        </select>
        <button type="button" className="kwb-btn" title="Choose another folder" onClick={() => void chooseRepoFolder()}>
          Folder…
        </button>
      </div>
    ) : (
      <button type="button" className="kwb-btn" onClick={() => void chooseRepoFolder()}>Choose folder…</button>
    )
  );

  const shellLabel = defaultShellForOs(appInfo?.os ?? 'linux').label;
  const parentDir = repoCwd && browseDir ? parentDirWithinRoot(browseDir, repoCwd) : null;

  const launcherButton = (
    <button
      type="button"
      className="kwb-icon-btn kwb-plus-btn"
      aria-label="Open tool launcher"
      title="New panel"
      aria-pressed={activeView === 'launcher'}
      onClick={() => onSelectView('launcher')}
    >
      <IconTile name="plus" variant="soft" size="xs" />
    </button>
  );
  const sizeActions = (
    <div className="kwb-head-actions">
      <button
        type="button"
        className="kwb-icon-btn"
        aria-label={widthMode === 'wide' ? 'Dock narrower workbench' : 'Widen workbench'}
        title={widthMode === 'wide' ? 'Dock narrower' : 'Widen workbench'}
        aria-pressed={widthMode === 'wide'}
        onClick={onToggleWidth}
      >
        <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {widthMode === 'wide' ? (
            <path d="M9 6l6 6-6 6M15 6l6 6-6 6" />
          ) : (
            <path d="M15 6l-6 6 6 6M9 6l-6 6 6 6" />
          )}
        </svg>
      </button>
      <button type="button" className="kwb-icon-btn kwb-return-chat" aria-label="Close workbench" title="Return to chat" onClick={onClose}>
        <PanelRightIcon size={14} filled />
        <span>Chat</span>
      </button>
    </div>
  );
  const renderToolTabs = () => visibleTabs.map(tab => (
    <button key={tab.id} id={`${diffId}-tab-${tab.id}`} type="button" role="tab" className="kwb-tab"
      aria-controls={`${diffId}-workbench-panel`}
      aria-selected={activeTab === tab.id}
      tabIndex={activeTab === tab.id || (!activeTab && tab.id === visibleTabs[0]?.id) ? 0 : -1}
      onClick={() => { setPanelTools(false); onSelectView(tab.id); }}>
      <TabGlyph id={tab.id} />
      <span>{tab.label}</span>
    </button>
  ));
  const panelToolsButton = (
    <button type="button" className="kwb-icon-btn" aria-label="Browser options" title="Browser options"
      aria-expanded={panelTools} aria-controls={panelTools ? `${diffId}-tools` : undefined}
      onClick={() => setPanelTools(value => !value)}>
      <Icon name="ellipsis" size={17} />
    </button>
  );
  const moreTools = panelTools && (
    <div id={`${diffId}-tools`} data-kova-workbench-tools={`${diffId}-tools`} className="kwb-compact-tools">
      {browserOpen && (
        <div className="kwb-chips kwb-local-sites" aria-label="Local development URLs">
          {LOCAL_DEV_BOOKMARKS.map(bookmark => (
            <button key={bookmark.url} type="button" className="kwb-chip"
              title={bookmark.url} onClick={() => { navigateBrowser(bookmark.url); setPanelTools(false); }}>
              localhost:{bookmark.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <aside className="kwb" data-view={activeView} data-width={widthMode} aria-label="Workspace workbench">
      {onResizeWidth && (
        <div className="kwb-resize-handle" role="separator" tabIndex={0}
          aria-orientation="vertical" aria-label="Resize workbench"
          aria-valuemin={360} aria-valuemax={720} aria-valuenow={widthPx}
          data-dragging={resizing ? 'true' : undefined}
          onPointerDown={startResizeDrag} onPointerMove={resizeDrag} onPointerUp={endResizeDrag}
          onPointerCancel={endResizeDrag} onLostPointerCapture={endResizeDrag}
          onDoubleClick={onToggleWidth}
          onKeyDown={event => {
            if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
            event.preventDefault();
            const width = event.currentTarget.parentElement?.getBoundingClientRect().width ?? widthPx;
            onResizeWidth(resizeWorkbenchPreference(width, event.key === 'ArrowRight' ? 24 : -24, diffOpen));
          }}
        />
      )}
      <div className="kwb-head">
        {launcherButton}
        <div className="kwb-tabs" role="tablist" aria-label="Workbench tools"
          onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || !visibleTabs.length) return;
            event.preventDefault();
            const current = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
              .indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? visibleTabs.length - 1
              : (current + visibleTabs.length + (event.key === 'ArrowLeft' ? -1 : 1)) % visibleTabs.length;
            onSelectView(visibleTabs[next].id);
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}>
          {renderToolTabs()}
        </div>
        {sizeActions}
      </div>

      <div className="kwb-body" id={`${diffId}-workbench-panel`} role={activeTab ? 'tabpanel' : undefined}
        aria-labelledby={activeTab ? `${diffId}-tab-${activeTab}` : undefined}>
        {activeView === 'launcher' && (
          <div className="kwb-launcher" aria-label="Quick tools">
            {visibleLauncherItems.map(item => (
              <button
                key={item.id}
                type="button"
                className="kwb-launch-card"
                onClick={() => onSelectView(item.id)}
              >
                <span className="kwb-launch-left">
                  {item.id === 'diff' ? (
                    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 5v10M7 10h10M7 19h10" />
                    </svg>
                  ) : (
                    <TabGlyph id={item.id} />
                  )}
                  <span>{item.label}</span>
                </span>
                <span className="kwb-kbd-row" aria-hidden="true">
                  {item.keys.map(k => (
                    <kbd key={k} className="kwb-kbd">{k}</kbd>
                  ))}
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="kwb-kits-panel" hidden={activeTab !== 'kits'}>
          <KitsPane
            kits={kits}
            activeKitId={activeKitId}
            onSelectKit={id => onSelectKit?.(id)}
            onCreateKit={kind => onCreateKit?.(kind)}
            onUpdateKit={(id, patch) => onUpdateKit?.(id, patch)}
            onDeleteKit={id => onDeleteKit?.(id)}
          />
        </div>
        {browserOpen && (
          <>
            <form className="kwb-toolbar kwb-browser-toolbar" aria-label="Browser navigation"
              onSubmit={event => { event.preventDefault(); navigateBrowser(urlInput); }}>
              <button type="button" className="kwb-icon-btn" aria-label="Back" title="Back" disabled={histIdx <= 0}
                onClick={() => { setHistIdx(histIdx - 1); setUrlInput(history[histIdx - 1] ?? ''); setUrlError(''); }}>
                <HugeiconsIcon icon={ArrowLeft01Icon} size={16} strokeWidth={1.7} aria-hidden="true" />
              </button>
              <button type="button" className="kwb-icon-btn" aria-label="Forward" title="Forward"
                disabled={histIdx < 0 || histIdx >= history.length - 1}
                onClick={() => { setHistIdx(histIdx + 1); setUrlInput(history[histIdx + 1] ?? ''); setUrlError(''); }}>
                <HugeiconsIcon icon={ArrowRight01Icon} size={16} strokeWidth={1.7} aria-hidden="true" />
              </button>
              <button type="button" className="kwb-icon-btn" aria-label="Reload" title="Reload"
                disabled={!activeUrl} onClick={() => setFrameKey(k => k + 1)}>
                <HugeiconsIcon icon={ReloadIcon} size={16} strokeWidth={1.7} aria-hidden="true" />
              </button>
              <input className="kwb-input" type="text" inputMode="url" aria-label="Browser URL"
                placeholder="localhost:3000 or https://…" value={urlInput} spellCheck={false} autoComplete="off"
                onChange={event => setUrlInput(event.target.value)} />
              <button type="submit" className="kwb-btn">Go</button>
              <button type="button" className="kwb-icon-btn" aria-label="Open externally" title="Open externally" onClick={openExternalUrl}>
                <Icon name="external" size={15} strokeWidth={1.8} />
              </button>
              {panelToolsButton}
            </form>
            {moreTools}
            {urlError && <p className="kwb-err" role="alert">{urlError}</p>}
            <div ref={frameWrapRef} className="kwb-frame-wrap">
              {available && activeUrl ? (
                embedErr ? (
                  <div className="kwb-empty">
                    <strong>Embedded browser unavailable</strong>
                    <span>{embedErr}</span>
                    <button type="button" className="kwb-btn" onClick={openExternalUrl}>
                      Open in system browser
                    </button>
                  </div>
                ) : (
                  <div className="kwb-empty" style={{ opacity: 0.5 }}>
                    <span>Loading {activeUrl}…</span>
                  </div>
                )
              ) : !available && activeUrl ? (
                <iframe
                  key={`${activeUrl}-${frameKey}`}
                  className="kwb-frame"
                  src={activeUrl}
                  title="KOVA built-in browser"
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <div className="kwb-empty">
                  <strong>Built-in Browser</strong>
                  <span>Open any website or local dev server right inside KOVA WORK.</span>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
                    <button type="button" className="kwb-btn" onClick={() => navigateBrowser('https://oqviangroup.com')}>
                      oqviangroup.com
                    </button>
                    <button type="button" className="kwb-btn" onClick={() => navigateBrowser('http://localhost:3000')}>
                      localhost:3000
                    </button>
                  </div>
                </div>
              )}
            </div>

          </>
        )}

        {activeTab === 'terminal' && (
          <div className="kwb-term-shell">
            <div className="kwb-term-top">
              <span className="kwb-term-title">
                <span className="kwb-term-dot" data-live={!available || termState === 'live' ? 'true' : undefined} aria-hidden="true" />
                <span>{available ? shellLabel : 'shell (preview)'}</span>
                {repoCwd && <span className="kwb-term-cwd">{repoCwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop()}</span>}
              </span>
              <span className="kwb-term-actions">
                {available && (
                  <button type="button" className="kwb-icon-btn" title="Restart shell" aria-label="Restart shell" onClick={() => { autoSpawnedRef.current = true; void startShell(); }}>
                    ↻
                  </button>
                )}
                <button type="button" className="kwb-btn kwb-btn-quiet" onClick={() => setTermOut('')}>Clear</button>
              </span>
            </div>
            {termErr && <p className="kwb-err" role="alert">{termErr}</p>}
            <div
              ref={termRef}
              className="kwb-term-screen"
              role="application"
              aria-label="Interactive terminal"
              tabIndex={0}
              data-focused={termFocused ? 'true' : undefined}
              onClick={() => termRef.current?.focus()}
              onFocus={() => setTermFocused(true)}
              onBlur={() => setTermFocused(false)}
              onKeyDown={handleTermKeyDown}
              onPaste={handleTermPaste}
            >
              {available ? (
                <pre className="kwb-term-pre">
                  {termOut}
                  {termState === 'live' && <span className="kwb-term-cursor" aria-hidden="true" />}
                  {termState === 'exited' && `\n[Process exited${exitCode !== null ? ` (${exitCode})` : ''}. Press Enter to restart.]`}
                </pre>
              ) : (
                <pre className="kwb-term-pre">
                  {termOut}
                  <span className="kwb-term-ps">❯ </span>
                  {previewLine}
                  <span className="kwb-term-cursor" aria-hidden="true" />
                </pre>
              )}
            </div>
          </div>
        )}

        {activeTab === 'computer' && (
          <div className="kwb-scroll">
            <div className="kwb-card">
              <div className="kwb-card-head">
                <span className="kwb-card-title">Host runtime</span>
                <span className="kwb-badge" data-state={available ? 'live' : 'warn'}>
                  {available ? 'Desktop' : 'Preview'}
                </span>
              </div>
              <div className="kwb-kv"><span>Platform</span><code>{appInfo ? `${appInfo.os} / ${appInfo.arch}` : 'Browser preview'}</code></div>
              <div className="kwb-kv"><span>Runtime</span><code>{appInfo ? appInfo.runtime : 'Web'}</code></div>
            </div>

            {compErr && <p className="kwb-err" role="alert">{compErr}</p>}

            {available ? (
              <>
                <div className="kwb-card-head">
                  <span className="kwb-card-title">Desktop control drivers</span>
                  <button type="button" className="kwb-icon-btn" aria-label="Refresh desktop drivers" title="Refresh desktop drivers"
                    disabled={compLoading} onClick={() => void refreshComputer()}>
                    <HugeiconsIcon icon={ReloadIcon} size={16} strokeWidth={1.7} aria-hidden="true" />
                  </button>
                </div>
                {tools.map(t => (
                  <div key={t.id} className="kwb-card">
                    <div className="kwb-card-head">
                      <span className="kwb-card-title">{t.id === 'deskdive' ? 'DeskDive' : 'Freefall'}</span>
                      <span className="kwb-badge" data-state={t.installed ? (t.id === 'deskdive' ? (t.usable ? 'live' : 'warn') : 'live') : undefined}>
                        {!t.installed ? 'Not installed' : t.id === 'deskdive' ? (t.usable ? 'Discovered' : t.doctorOk ? 'Not connected' : 'Issues') : 'Installed'}
                      </span>
                    </div>
                    {t.path && <div className="kwb-kv"><span>Path</span><code title={t.path}>{t.path}</code></div>}
                    {t.doctorSummary && <div className="kwb-kv"><span>Doctor</span><code title={t.doctorSummary}>{t.doctorSummary}</code></div>}
                    {t.id === 'deskdive' && t.doctorOk && !t.mcpDiscovered && (
                      <p className="kwb-note">Enable the DeskDive MCP server with its control and session tools in Extensions.</p>
                    )}
                    {t.id === 'deskdive' && (
                      <div className="kwb-note">
                        {deskRuns === null ? 'Active run status unavailable.' : deskRuns.length === 0 ? 'No active KOVA runs.' : deskRuns.map(run => (
                          <div key={run.runId}>Run {run.runId} · {run.deskdiveToolsMounted === null ? 'Checking tools' : run.deskdiveToolsMounted ? 'DeskDive tools mounted' : 'DeskDive tools not mounted'}</div>
                        ))}
                      </div>
                    )}
                    {t.doctorIssues && t.doctorIssues.length > 0 && (
                      <ul className="kwb-issues">
                        {t.doctorIssues.map((iss, i) => <li key={i}>{iss}</li>)}
                      </ul>
                    )}
                    {!t.installed && (
                      <div className="kwb-hint-row">
                        <code className="kwb-hint-code" title={t.installHint}>{t.installHint}</code>
                        <button
                          type="button"
                          className="kwb-btn"
                          onClick={() => {
                            void navigator.clipboard?.writeText(t.installHint);
                            setCopiedId(t.id);
                            window.setTimeout(() => setCopiedId(null), 1500);
                          }}
                        >
                          {copiedId === t.id ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </>
            ) : (
              <div className="kwb-empty">
                <strong>Computer Control</strong>
                <span>Host inspection and DeskDive / Freefall diagnostics run inside the KOVA desktop app.</span>
              </div>
            )}

            <p className="kwb-note" style={{ borderTop: 0, padding: '2px 0' }}>
              <span>Computer actions never run automatically in the background.</span>
            </p>
          </div>
        )}

        {activeTab === 'files' && (
          <>
            <div className="kwb-toolbar">
              {repoPicker}
              {available && repoCwd && (
                <button type="button" className="kwb-btn" disabled={!parentDir} onClick={() => { if (parentDir) void loadDir(parentDir); }}>Up</button>
              )}
              {available && previewPath && (
                <button type="button" className="kwb-btn" onClick={() => { setPreviewPath(''); setPreviewText(''); }}>List</button>
              )}
            </div>
            {filesErr && <p className="kwb-err" role="alert">{filesErr}</p>}
            {!available ? (
              <div className="kwb-empty">
                <strong>Workspace Files</strong>
                <span>Read-only repo browsing runs inside the KOVA desktop app.</span>
              </div>
            ) : !repoCwd || repoWorkspace !== workspaceId ? (
              <div className="kwb-empty">
                <strong>No folder selected</strong>
                <span>Pick a local project folder to browse files safely.</span>
                <button type="button" className="kwb-btn" onClick={() => void chooseRepoFolder()}>Choose folder…</button>
              </div>
            ) : filesLoading ? (
              <div className="kwb-empty"><span>Loading files…</span></div>
            ) : previewPath ? (
              <pre className="kwb-term-out">{focusFile?.line && focusFile.path === previewPath
                ? previewText.split('\n').map((line, i) => <span key={i} ref={node => {
                    if (node && i + 1 === focusFile.line) node.scrollIntoView({ block: 'nearest' });
                  }} style={i + 1 === focusFile.line ? { background: 'var(--accent-soft, #33436b)' } : undefined}>{line}{'\n'}</span>)
                : previewText}</pre>
            ) : (
              <ul className="kwb-file-list">
                {entries.map(en => (
                  <li key={en.path}>
                    <button type="button" className="kwb-file-row" onClick={() => void openFile(en)}>
                      <Icon name={en.isDir ? 'folder' : 'file-text'} size={11.5} strokeWidth={1.7} />
                      <span className="kwb-file-name">{en.name}</span>
                      {!en.isDir && <span className="kwb-file-size">{formatFileBytes(en.size)}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {available && repoCwd && (
              <div className="kwb-note">
                <span>{previewPath ? relativePathLabel(previewPath, repoCwd) : relativePathLabel(browseDir || repoCwd, repoCwd)}</span>
                <span>Read-only</span>
              </div>
            )}
          </>
        )}

        {diffOpen && (
          <>
            <div className="kwb-review-top">
              {selectedDiff ? (
                <div className="kwb-review-files" ref={diffTabsRef} role="tablist" aria-label="Changed files"
                  onKeyDown={event => {
                    const { key } = event;
                    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
                    event.preventDefault();
                    const total = parsedDiffFiles.length;
                    const next = key === 'Home' ? 0 : key === 'End' ? total - 1
                      : (selectedDiffIndex + total + (key === 'ArrowLeft' ? -1 : 1)) % total;
                    setSelectedDiffFile(parsedDiffFiles[next].file);
                    event.currentTarget.querySelectorAll<HTMLButtonElement>('button')[next]?.focus({ preventScroll: true });
                  }}>
                  {parsedDiffFiles.map((item, i) => (
                    <button key={item.file} type="button" role="tab" id={`${diffId}-file-${i}`} title={item.file}
                      aria-label={item.file} aria-selected={i === selectedDiffIndex} aria-controls={`${diffId}-pane`}
                      tabIndex={i === selectedDiffIndex ? 0 : -1} onClick={() => setSelectedDiffFile(item.file)}>
                      {item.file.split('/').pop()}
                    </button>
                  ))}
                </div>
              ) : <span className="kwb-review-empty-space" />}
              {selectedDiff && (
                <span className="kwb-diff-stats" aria-label={`${diffTotals.adds} additions and ${diffTotals.dels} deletions in the displayed diff`}>
                  <span className="kwb-diff-add">+{diffTotals.adds}</span>
                  <span className="kwb-diff-del">−{diffTotals.dels}</span>
                </span>
              )}
            </div>
            {diffErr && <p className="kwb-err" role="alert">{diffErr}</p>}
            {deepLinkMissing && (
              <div className="kwb-deeplink-missing" role="status">
                <span>Not in the current diff: <code>{deepLinkMissing}</code></span>
                <button type="button" className="kwb-btn" onClick={() => setDeepLinkMissing(null)}>Dismiss</button>
              </div>
            )}
            {!available ? (
              <div className="kwb-empty">
                <strong>{activeView === 'changes' ? 'Git Review' : 'Git Diff'}</strong>
                <span>Live repository changes are available in the KOVA desktop app.</span>
              </div>
            ) : !repoCwd ? (
              <div className="kwb-empty">
                <strong>No folder selected</strong>
                <span>Pick a local project folder to review changes.</span>
              </div>
            ) : diffLoading && !currentDiff ? (
              <div className="kwb-empty" role="status"><span>Loading changes…</span></div>
            ) : selectedDiff ? (
              <div className="kwb-review-code" ref={diffPaneRef} role="tabpanel" id={`${diffId}-pane`}
                aria-labelledby={`${diffId}-file-${selectedDiffIndex}`} tabIndex={0}
                data-mode={diffViewMode}>
                <div className="kwb-review-lines">
                  {diffRows.map((row, i) => {
                    if (row.type === 'hunk') return <div key={i} className="kwb-diff-split-hunk">{row.text}</div>;
                    if (row.type === 'meta') return <div key={i} className="kwb-diff-split-meta">{row.text}</div>;
                    if (diffViewMode === 'split') {
                      return (
                        <div key={i} className="kwb-diff-split-row">
                          {[row.left, row.right].map((cell, side) => (
                            <div key={side} className="kwb-diff-split-cell" data-line={cell?.kind ?? 'empty'}>
                              <span className="kwb-diff-ln">{cell?.lineNo}</span>
                              <code className="kwb-diff-text">{cell?.text}</code>
                            </div>
                          ))}
                        </div>
                      );
                    }
                    const cell = row.right ?? row.left;
                    return (
                      <div key={i} className="kwb-review-line" data-line={cell?.kind}>
                        <span className="kwb-diff-ln">{row.left?.lineNo}</span>
                        <span className="kwb-diff-ln">{row.right?.lineNo}</span>
                        <span className="kwb-diff-mark">{cell?.kind === 'add' ? '+' : cell?.kind === 'del' ? '−' : ''}</span>
                        <code className="kwb-diff-text">{cell?.text}</code>
                      </div>
                    );
                  })}
                </div>
                {currentDiff?.truncated && <p className="kwb-note">Diff truncated at 512 KB.</p>}
              </div>
            ) : (
              <div className="kwb-empty">
                {!diffErr && (
                  <>
                    <strong>{currentDiff?.status ? 'No diff available' : 'Clean working tree'}</strong>
                    <span>{currentDiff?.status ? 'See Git status for the current project.' : 'No uncommitted changes in this repo.'}</span>
                  </>
                )}
              </div>
            )}
            {available && (
              <footer className="kwb-review-actions">
                {currentDiff?.status && (
                  <details className="kwb-review-status">
                    <summary>Git status</summary>
                    <pre className="kwb-diff">{currentDiff.status}</pre>
                  </details>
                )}
                <div className="kwb-toolbar">
                  {repoPicker}
                  {repoCwd && (
                    <>
                      <div className="kwb-view-toggle" role="group" aria-label="Diff view mode">
                        {(['unified', 'split'] as const).map(mode => (
                          <button key={mode} type="button" className="kwb-view-toggle-btn"
                            aria-pressed={diffViewMode === mode} onClick={() => chooseDiffViewMode(mode)}>
                            {mode === 'unified' ? 'Unified' : 'Split'}
                          </button>
                        ))}
                      </div>
                      {activeView === 'changes' && <button type="button" className="kwb-btn" onClick={() => onSelectView('diff')}>Open diff</button>}
                      <button type="button" className="kwb-icon-btn" aria-label="Refresh changes" title="Refresh changes"
                        disabled={diffLoading} onClick={() => void refreshDiff()}>
                        <HugeiconsIcon icon={ReloadIcon} size={16} strokeWidth={1.7} aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
              </footer>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
