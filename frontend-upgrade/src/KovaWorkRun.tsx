import { SubagentSummary } from './components/SubagentSummary';
import { buildStandaloneSessionHtml, downloadStandaloneHtml } from './sessionHtmlExport';
import PromptRail from './PromptRail';
import type { FileChange, FileHistoryItem } from './FileChangePane';
import CheckpointRestoreDialog from './CheckpointRestoreDialog';
import { LanguageLogo } from './components/LanguageLogo';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { buildResumePrompt, describeLiveActivity, detectRunTarget, engineSnapshotKey, extractCodeBlocks, formatConversationMarkdown, formatToolDuration, modelContextWindow, resolveRunTarget, resolveSessionLaunch, selectRecoverableEngineSession, type EngineRetryState, type InterruptedRun } from './engineRouting';
import { runPollDelay } from './agentRun';
import { DEFAULT_TURN_GAP, THREAD_VIRTUAL_OVERSCAN, THREAD_VIRTUALIZE_THRESHOLD, computeVirtualWindow, estimateTurnHeight } from './threadVirtualization';
import { cacheTurnData } from './threadVirtualization';
import { createStreamBatcher } from './streamBatch';
import { PREVIEW_PROVIDERS } from './providersCatalog';
import { TRUSTED_REPOS_CHANGED_EVENT, emitTrustedReposChanged, loadLastFolder, pickAndTrustFolder, pickFolderOnly } from './pickFolder';
import { classifyKitKind, extractKitsFromOutput, kitKindLabel, type KitItem } from './kits';
import { emitToast } from './toastLogic';
import { errorText, pickExportSessionId } from './sessionIpc';
import { MarkdownOutput } from './components/MarkdownOutput';
import { KovaThinking } from './components/KovaThinking';
import { extractThinkingAndText, searchActivity, suggestFollowUps } from './components/outputLogic';
import { composeSystemPrompt, loadSystemPromptConfig } from './systemPrompt';
import { estimateContextBreakdown, formatCompactTokens } from './contextGauge';
import { resolveModelEffort, withEffortGuidance } from './lastModel';
import { stripContextHints } from './promptTokens';
import { loadCapabilities } from './capabilities';
import { compactTurns, loadSessionTurns, saveSessionTurns, type SavedTurn } from './sessionTurns';
import { approvePlan } from './planApproval';
import kovaLogo from './assets/kova-logo.png';
import { Icon } from './screens/work-icons';
import { approvalShortcut, compactRunDuration, completedAt, detectToolLanguage, isPlainRunShortcut, runClock, summarizeTurnToolSegments, toolActivityLabel } from './runTranscript';
import { buildRunFooterMetrics, type RunFooterMetrics } from './runMetrics';
import './kits.css';

type RunHandle = { runId: string; providerId: string; bin: string; repoCwd: string };
type RunPoll = {
  runId: string;
  chunk: string;
  nextOffset: number;
  done: boolean;
  exitCode: number | null;
  error: string | null;
  cliSession?: string | null;
  activity?: string | null;
};

type PermissionMode = 'plan' | 'manual' | 'ask' | 'accept_edits' | 'bypass';
type PendingApproval = {
  callId: string;
  toolName: string;
  summary: string;
  argsPreview: string;
  allowAcceptEdits: boolean;
};
type EngineToolOutcome = { call_id: string; name: string; ok: boolean; output: string; summary?: string; running?: boolean; duration_ms?: number; change?: { path: string; added: number; removed: number; diff: string }; todos?: TodoItem[] };
type TodoItem = { id: string; content: string; status: 'pending' | 'in_progress' | 'completed' };
type FollowUp = { prompt: string; permissionMode?: PermissionMode; effort?: string; images?: Array<{ mediaType: string; dataBase64: string }> };
type EngineUsage = { inputTokens: number; outputTokens: number; totalTokens: number; contextTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number };
type EngineHandle = { runId: string; sessionId: string };
type EnginePoll = {
  runId: string;
  sessionId: string;
  status: 'running' | 'awaiting_approval' | 'completed' | 'limited' | 'incomplete' | 'failed' | 'cancelled';
  turns: number;
  text: string;
  thinking?: string;
  plan?: string;
  toolCalls: EngineToolOutcome[];
  usage: EngineUsage;
  contextTokens?: number;
  contextWindowTokens?: number;
  compacting?: boolean;
  autoCompacted?: boolean;
  contextCompacting?: boolean;
  contextCompactions?: number;
  compactionSummary?: string;
  pendingApproval: PendingApproval | null;
  pendingQuestion?: PendingQuestion | null;
  steeredMessages?: string[];
  permissionMode: PermissionMode;
  fallbackFrom?: string | null;
  retryNotice?: string | null;
  retryState?: EngineRetryState | null;
  maxTokensBudget?: number;
  durationMs?: number | null;
  tokensPerSec?: number | null;
  lastEventSeq?: number | null;
  error: string | null;
  done: boolean;
};

type PendingQuestion = {
  callId: string;
  question: string;
  options: string[];
};

type ActiveRun = { runId: string; turnId: string; mode: 'cli' | 'engine' };

// Keep active runs alive when switching chats or navigating away, like Claude Code & Codex.
const BACKGROUND_RUNS = new Map<string, ActiveRun>();
export const isBackgroundChatRunning = (scope: string, id: string) => BACKGROUND_RUNS.has(`${scope}:${id}`);
const notifyBackgroundRuns = () => window.dispatchEvent(new Event('kova-background-runs'));

function removeBackgroundRun(runId: string) {
  for (const [key, entry] of BACKGROUND_RUNS) {
    if (entry.runId === runId) { BACKGROUND_RUNS.delete(key); notifyBackgroundRuns(); }
  }
}

const STREAM_SAVE_THROTTLE_MS = 1000;
const POLL_INTERVAL_MS = runPollDelay(0);
const DEFAULT_MAX_TOKENS_BUDGET = 250_000;

function captureScrollAnchor(scrollEl: HTMLElement, turnsEl: HTMLElement | null): { id: string; offset: number } | null {
  if (!turnsEl) return null;
  const scrollRect = scrollEl.getBoundingClientRect();
  for (const node of Array.from(turnsEl.querySelectorAll<HTMLElement>('[data-turn-id]'))) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > scrollRect.top + 1 && rect.top < scrollRect.bottom) {
      const id = node.dataset.turnId;
      if (id) return { id, offset: rect.top - scrollRect.top };
    }
  }
  return null;
}

type MessageTurn = {
  id: string;
  modelKey?: string;
  mode: 'cli' | 'engine';
  prompt: string;
  output: string;
  thinking?: string;
  error: string;
  bin: string;
  sessionId?: string;
  endSeq?: number;
  fallbackFrom?: string;
  retryNotice?: string;
  retryState?: EngineRetryState;
  maxTokensBudget?: number;
  toolCalls?: EngineToolOutcome[];
  plan?: string;
  usage?: EngineUsage;
  contextTokens?: number;
  contextWindowTokens?: number;
  contextCompacting?: boolean;
  contextCompactions?: number;
  compactionSummary?: string;
  compactStats?: string;
  permissionMode?: PermissionMode;
  steeredMessages?: string[];
  chainStatus?: 'ok' | 'broken' | 'error';
  startedAt?: number;
  durationMs?: number;
  tokensPerSec?: number;
  images?: Array<{ mediaType: string; dataBase64: string }>;
  activity?: string;
  status: 'running' | 'done' | 'limited' | 'error';
};

const parsedTurn = cacheTurnData((turn: MessageTurn) => extractThinkingAndText(turn.output || ''));
const estimatedTurnHeight = cacheTurnData((turn: MessageTurn) => estimateTurnHeight(turn));

function appendCompaction(turns: MessageTurn[], marker: MessageTurn): MessageTurn[] {
  const recent = turns.length > 4 ? compactTurns(turns, 4) : turns;
  // The engine summary replaces the local preview generated by compactTurns.
  return [...(recent[0] && !turns.includes(recent[0]) ? recent.slice(1) : recent), marker];
}

function findLatestTodoList(turns: MessageTurn[]): TodoItem[] | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const toolCalls = turns[i]?.toolCalls;
    if (!toolCalls) continue;
    for (let j = toolCalls.length - 1; j >= 0; j--) {
      const tc = toolCalls[j];
      if (tc && tc.name === 'todo_write' && Array.isArray(tc.todos) && tc.todos.length > 0) {
        return tc.todos;
      }
    }
  }
  return null;
}

function settingsSectionForError(error: string): 'vault' | 'models' | 'repos' | null {
  if (error.includes('Missing Vault API key') || error.includes('Secret vault')) return 'vault';
  if (error.includes('Authentication failed')) return 'models';
  if (error.includes('not trusted') || error.includes('Trusted repos')) return 'repos';
  return null;
}

const ENGINE_PROVIDERS = PREVIEW_PROVIDERS.filter(
  p => p.authMethod === 'api_key' || p.authMethod === 'local',
);

function RunTimestamp({ timestamp }: { timestamp?: number }) {
  const time = runClock(timestamp);
  return <span className="kova-run-clock">{time && <time dateTime={time.dateTime}>{time.label}</time>}</span>;
}

function ActionGlyph({ kind }: { kind: 'copy' | 'check' | 'fork' | 'revert' | 'edit' | 'regen' }) {
  const p = {
    width: 11,
    height: 11,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.85,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  if (kind === 'check') return <svg {...p}><path d="m5 12.5 4.2 4.2L19 7" /></svg>;
  if (kind === 'edit') {
    return (
      <svg {...p}>
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
      </svg>
    );
  }
  if (kind === 'regen') {
    return (
      <svg {...p}>
        <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
        <path d="M21 3v5h-5" />
        <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
        <path d="M3 21v-5h5" />
      </svg>
    );
  }
  if (kind === 'copy') {
    return (
      <svg {...p}>
        <rect x="9" y="9" width="11" height="11" rx="2.2" />
        <path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5" />
      </svg>
    );
  }
  if (kind === 'fork') {
    return (
      <svg {...p}>
        <circle cx="6" cy="5.5" r="2.2" />
        <circle cx="18" cy="5.5" r="2.2" />
        <circle cx="12" cy="18.5" r="2.2" />
        <path d="M6 7.7v2.1a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7.7M12 12.8v3.5" />
      </svg>
    );
  }
  return (
    <svg {...p}>
      <path d="M4 9h10a5 5 0 1 1 0 10H9" />
      <path d="m8 5-4 4 4 4" />
    </svg>
  );
}

function MessageActions({
  targetKey,
  copiedKey,
  onCopy,
  onFork,
  onRevert,
  onEdit,
  onRegen,
  meta,
}: {
  targetKey: string;
  copiedKey: string | null;
  onCopy: () => void;
  onFork: () => void;
  onRevert: () => void;
  onEdit?: () => void;
  onRegen?: () => void;
  meta?: React.ReactNode;
}) {
  const copied = copiedKey === targetKey;
  return (
    <div className="kova-msg-actions" role="group" aria-label="Message actions">
      <button type="button" className="kova-msg-act" aria-label={copied ? 'Copied' : 'Copy'} title={copied ? 'Copied' : 'Copy'} onClick={onCopy}>
        <ActionGlyph kind={copied ? 'check' : 'copy'} />
      </button>
      {onEdit && (
        <button type="button" className="kova-msg-act" aria-label="Edit prompt" title="Edit and resend" onClick={onEdit}>
          <ActionGlyph kind="edit" />
        </button>
      )}
      {onRegen && (
        <button type="button" className="kova-msg-act" aria-label="Regenerate response" title="Regenerate response" onClick={onRegen}>
          <ActionGlyph kind="regen" />
        </button>
      )}
      <button type="button" className="kova-msg-act" aria-label="Fork from here" title="Fork into new session" onClick={onFork}>
        <ActionGlyph kind="fork" />
      </button>
      <button type="button" className="kova-msg-act" aria-label="Revert to here" title="Revert and edit prompt" onClick={onRevert}>
        <ActionGlyph kind="revert" />
      </button>
      {meta}
    </div>
  );
}

function ToolOutput({ output, running }: { output: string; running?: boolean }) {
  const [full, setFull] = useState(false);
  const [summary, setSummary] = useState('');
  const large = output.length > 8000;
  useEffect(() => {
    if (!large || running || full || !isTauri() || output.length > 256000) return;
    let live = true;
    void invoke<{ output: string }>('ox_trim_output', { raw: output, maxLines: 60 })
      .then(result => { if (live) setSummary(result.output.slice(0, 8000)); })
      .catch(() => {}); // Local preview remains available.
    return () => { live = false; };
  }, [output, large, running, full]);
  return <>
    <pre tabIndex={0}>{!large || full ? output : running ? output.slice(-8000) : summary || output.slice(0, 8000)}</pre>
    {large && <button type="button" aria-expanded={full} onClick={() => setFull(!full)}>
      {full ? 'Show preview' : 'Show full output'}
    </button>}
  </>;
}

function RetryStatusBanner({ retry, fallbackNotice }: { retry?: EngineRetryState; fallbackNotice?: string }) {
  const [now, setNow] = useState(() => Date.now());
  const nextAtMs = retry?.nextAtMs ?? 0;
  useEffect(() => {
    if (!nextAtMs) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [nextAtMs]);
  const secs = retry ? Math.max(0, Math.ceil((retry.nextAtMs - now) / 1000)) : 0;
  return (
    <div className="kova-retry-notice" role="status" aria-live="polite">
      <span className="kova-retry-notice-msg">{retry ? retry.message : fallbackNotice}</span>
      {retry && (
        <span className="kova-retry-notice-meta">
          {secs > 0 ? `Retrying in ${secs}s` : 'Retrying now'}
          {' · '}
          attempt #{retry.attempt}{retry.maxAttempts ? `/${retry.maxAttempts}` : ''}
        </span>
      )}
    </div>
  );
}

function RunFooterBadge({ metrics }: { metrics: RunFooterMetrics }) {
  if (!metrics.badgeText && !metrics.fallbackFrom) return null;
  return (
    <span
      className="kova-run-tps kova-run-metrics"
      title={metrics.tooltip || undefined}
      aria-label={metrics.ariaLabel || undefined}
    >
      {metrics.tpsLabel && <span className="kova-run-metric kova-run-metric--speed">{metrics.tpsLabel}</span>}
      {metrics.tpsLabel && metrics.cachedLabel && <span className="kova-run-metric-sep" aria-hidden="true">·</span>}
      {metrics.cachedLabel && <span className="kova-run-metric kova-run-metric--cached">{metrics.cachedLabel}</span>}
      {metrics.fallbackFrom && (metrics.tpsLabel || metrics.cachedLabel) && <span className="kova-run-metric-sep" aria-hidden="true">·</span>}
      {metrics.fallbackFrom && <span className="kova-run-metric">switched from {metrics.fallbackFrom}</span>}
    </span>
  );
}

function KovaWorkRun({
  workspaceId,
  chatSessionId,
  chatSessionTitle,
  providerId,
  runMode = 'engine',
  permissionMode = 'bypass',
  onPermissionModeChange,
  onOpenChanges,
  onOpenFileChange,
  onFileChangesChange,
  onUsageChange,
  exportSignal,
  undoSignal,
  rewindSignal,
  engineProviderId: controlledProviderId,
  engineModel: controlledModel,
  engineEffort,
  agentPersona,
  pendingPrompt,
  pendingImages,
  pendingIntent,
  resetKey,
  onClearPending,
  onOpenSettings,
  onOpenConnectors,
  onForkPrompt,
  onRevertPrompt,
  onBusyChange,
  onCompactingChange,
  stopSignal,
  compactSignal,
  compactFocus,
  autoCompactThresholdPct = 85,
  onOpenMemory,
  onKitsExtracted,
  onOpenKit,
  kitsEnabled = true,
  onActiveChange,
  onEngineSessionChange,
}: {
  workspaceId?: string;
  chatSessionId?: string | null;
  chatSessionTitle?: string;
  providerId: string;
  runMode?: 'engine' | 'cli';
  permissionMode?: PermissionMode;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  onOpenChanges?: (filePath?: string) => void;
  onOpenFileChange: (change: FileChange) => void;
  onFileChangesChange: (changes: FileHistoryItem[]) => void;
  onUsageChange?: (used: number | null, max: number, compacting: boolean, modelKey?: string, breakdown?: number[]) => void;
  exportSignal?: number;
  undoSignal?: number;
  rewindSignal?: number;
  engineProviderId?: string;
  engineModel?: string;
  engineEffort?: string;
  agentPersona?: string;
  onEngineModelChange?: (model: string) => void;
  pendingPrompt: string;
  pendingImages?: Array<{ mediaType: string; dataBase64: string }>;
  pendingIntent?: 'queue' | 'steer';
  resetKey?: string | number;
  onClearPending: () => void;
  onOpenSettings: (section?: 'models' | 'vault' | 'repos') => void;
  onOpenConnectors?: () => void;
  onForkPrompt: (prompt: string, prior: SavedTurn[], sessionId: string | null, atSeq: number | null) => void;
  onRevertPrompt: (prompt: string) => void;
  onBusyChange?: (busy: boolean) => void;
  onCompactingChange?: (busy: boolean) => void;
  stopSignal?: number;
  compactSignal?: number;
  compactFocus?: string;
  autoCompactThresholdPct?: number;
  onOpenMemory?: () => void;
  onKitsExtracted?: (kits: KitItem[]) => void;
  onOpenKit?: (kit: KitItem) => void;
  kitsEnabled?: boolean;
  onActiveChange?: (active: boolean) => void;
  onEngineSessionChange?: (sessionId: string | null) => void;
}) {
  const available = isTauri();
  const [repoCwd, setRepoCwd] = useState('');
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null);
  const [questionDraft, setQuestionDraft] = useState('');
  const decisionInFlight = useRef<string | null>(null);
  const [pendingDecisionKey, setPendingDecisionKey] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<{ key: string; message: string } | null>(null);
  const [interruptedRun, setInterruptedRun] = useState<InterruptedRun | null>(null);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [trustCandidate, setTrustCandidate] = useState('');
  const [trustPrompt, setTrustPrompt] = useState<FollowUp | null>(null);
  const [trustError, setTrustError] = useState('');
  const [trustBusy, setTrustBusy] = useState(false);
  const [internalProviderId] = useState('openrouter-api');
  const [internalModel] = useState('anthropic/claude-sonnet-4');
  const engineProviderId = controlledProviderId ?? internalProviderId;
  const engineModel = controlledModel ?? internalModel;
  const [rewindTurnId, setRewindTurnId] = useState<string | null>(null);
  const [undoTurnId, setUndoTurnId] = useState<string | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoPreview, setUndoPreview] = useState<{ id: string; repoCwd: string } | null>(null);
  const [queuedBySession, setQueuedBySession] = useState<Record<string, FollowUp[]>>({});
  const queueKey = JSON.stringify([workspaceId, chatSessionId]);
  const queuedPrompts = queuedBySession[queueKey];
  const [queueEdit, setQueueEdit] = useState<{ index: number; text: string } | null>(null);
  const [imagePreview, setImagePreview] = useState<{ mediaType: string; dataBase64: string } | null>(null);
  const [imageError, setImageError] = useState('');
  const [activeRun, setActiveRun] = useState<ActiveRun | null>(null);
  const activeRunRef = useRef<ActiveRun | null>(null);
  activeRunRef.current = activeRun;
  const [startingTurnId, setStartingTurnId] = useState<string | null>(null);
  const startingTurnIdRef = useRef<string | null>(null);
  startingTurnIdRef.current = startingTurnId;
  const startSeqRef = useRef(0);
  const [turns, setTurns] = useState<MessageTurn[]>([]);
  const fileHistory = useMemo(() => turns.flatMap(turn =>
    (turn.toolCalls ?? []).filter(tool => tool.change?.diff).map(tool => ({
      id: `${turn.id}:${tool.call_id}`, ...tool.change!, startedAt: turn.startedAt,
    }))
  ), [turns]);
  const lastFileHistory = useRef<{ items: FileHistoryItem[]; notify: typeof onFileChangesChange } | null>(null);
  useEffect(() => {
    const last = lastFileHistory.current;
    if (last?.notify === onFileChangesChange && last.items.length === fileHistory.length &&
      last.items.every((item, i) => {
        const next = fileHistory[i];
        return item.id === next.id && item.path === next.path && item.diff === next.diff &&
          item.added === next.added && item.removed === next.removed && item.startedAt === next.startedAt;
      })) return;
    lastFileHistory.current = { items: fileHistory, notify: onFileChangesChange };
    onFileChangesChange(fileHistory);
  }, [fileHistory, onFileChangesChange]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const offsetRef = useRef(0);
  const saveTimerRef = useRef<number | null>(null);
  const dirtyPersistRef = useRef(false);
  const latestPersistRef = useRef<{ scopeKey: string; chatSessionId: string | null | undefined; engineSessionId: string | null; turns: MessageTurn[] }>({
    scopeKey: workspaceId || 'company',
    chatSessionId,
    engineSessionId: null,
    turns: [],
  });
  const [currentPrompt, setCurrentPrompt] = useState<string | null>(null);
  const runScrollRef = useRef<HTMLElement>(null);
  const nearBottomRef = useRef(true);
  const turnsRef = useRef<HTMLDivElement>(null);
  const turnHeightsRef = useRef(new Map<string, number>());
  const scrollAnchorRef = useRef<{ id: string; offset: number } | null>(null);
  const [virtualHeightVersion, setVirtualHeightVersion] = useState(0);
  const [virtualViewportHeight, setVirtualViewportHeight] = useState(0);
  const [virtualScrollTop, setVirtualScrollTop] = useState(Number.MAX_SAFE_INTEGER);
  const [virtualGap, setVirtualGap] = useState(DEFAULT_TURN_GAP);
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [expandedThinking, setExpandedThinking] = useState<Record<string, boolean>>({});
  const [expandedTodoList, setExpandedTodoList] = useState(false);
  const [showJumpDown, setShowJumpDown] = useState(false);
  const sessionIdRef = useRef<string | null>(null);
  const onEngineSessionChangeRef = useRef(onEngineSessionChange);
  onEngineSessionChangeRef.current = onEngineSessionChange;
  const setEngineSession = useCallback((next: string | null) => {
    if (sessionIdRef.current === next) return;
    sessionIdRef.current = next;
    onEngineSessionChangeRef.current?.(next);
  }, []);
  const measureVirtualLayout = useCallback(() => {
    const scrollEl = runScrollRef.current;
    const turnsEl = turnsRef.current;
    if (!scrollEl || !turnsEl) return;

    const viewport = scrollEl.clientHeight;
    if (viewport > 0) {
      setVirtualViewportHeight(prev => (Math.abs(prev - viewport) > 0.5 ? viewport : prev));
    }
    const rowGap = Number.parseFloat(window.getComputedStyle(turnsEl).rowGap);
    const gap = Number.isFinite(rowGap) ? rowGap : DEFAULT_TURN_GAP;
    setVirtualGap(prev => (Math.abs(prev - gap) > 0.5 ? gap : prev));

    let heightChanged = false;
    for (const node of Array.from(turnsEl.querySelectorAll<HTMLElement>('[data-turn-id]'))) {
      const id = node.dataset.turnId;
      if (!id) continue;
      const height = node.getBoundingClientRect().height;
      if (!Number.isFinite(height) || height <= 0) continue;
      const previous = turnHeightsRef.current.get(id);
      if (previous === undefined || Math.abs(previous - height) > 0.5) {
        turnHeightsRef.current.set(id, height);
        heightChanged = true;
      }
    }
    if (heightChanged) {
      setVirtualHeightVersion(version => version + 1);
      if (nearBottomRef.current && scrollEl.scrollHeight > scrollEl.scrollTop + scrollEl.clientHeight) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
        setVirtualScrollTop(scrollEl.scrollTop);
      }
    }

    const anchor = scrollAnchorRef.current;
    if (!nearBottomRef.current && anchor) {
      let anchorNode: HTMLElement | null = null;
      for (const node of Array.from(turnsEl.querySelectorAll<HTMLElement>('[data-turn-id]'))) {
        if (node.dataset.turnId === anchor.id) {
          anchorNode = node;
          break;
        }
      }
      if (anchorNode) {
        const offset = anchorNode.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
        const diff = offset - anchor.offset;
        if (Math.abs(diff) > 0.5) {
          scrollEl.scrollTop += diff;
          setVirtualScrollTop(scrollEl.scrollTop);
        }
      }
    }
  }, []);
  const prevStopRef = useRef(stopSignal ?? 0);
  const prevCompactRef = useRef(compactSignal ?? 0);
  const [compacting, setCompacting] = useState(false);
  const compactingRef = useRef(false);
  const lastAutoCompactKeyRef = useRef<string | null>(null);
  const [openToolCalls, setOpenToolCalls] = useState<Record<string, boolean>>({});
  const emittedKitTurnsRef = useRef(new Set<string>());
  const notifiedTurnsRef = useRef(new Set<string>());
  useEffect(() => {
    if (!onKitsExtracted) return;
    for (const turn of turns) {
      if (turn.status !== 'done' || !turn.output || emittedKitTurnsRef.current.has(turn.id)) continue;
      emittedKitTurnsRef.current.add(turn.id);
      const found = extractKitsFromOutput(turn.output, turn.id, turn.prompt);
      if (found.length > 0) onKitsExtracted(found);
    }
  }, [turns, onKitsExtracted]);

  const selectedEngineProvider = ENGINE_PROVIDERS.find(p => p.id === engineProviderId);
  const scopeKey = workspaceId || 'company';
  const hydratedSessionRef = useRef<string | null>(null);
  const previousSessionTurnsRef = useRef<MessageTurn[] | null>(null);
  const prevResetRef = useRef<string | number | undefined>(resetKey);
  const prevScopeRef = useRef(scopeKey);

  function flushPersist() {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!dirtyPersistRef.current) return;
    dirtyPersistRef.current = false;
    const snap = latestPersistRef.current;
    if (snap.chatSessionId && snap.turns.length > 0) {
      saveSessionTurns(snap.scopeKey, snap.chatSessionId, snap.engineSessionId, snap.turns);
    }
  }

  function clearPendingPersist() {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    dirtyPersistRef.current = false;
  }

  function detachActiveRunForSwitch(prevKey: string | null) {
    startSeqRef.current += 1;
    const current = activeRunRef.current;
    if (current && prevKey) {
      BACKGROUND_RUNS.set(prevKey, current);
      notifyBackgroundRuns();
    }
    activeRunRef.current = null;
    startingTurnIdRef.current = null;
    setActiveRun(null);
    setStartingTurnId(null);
    setPendingApproval(null);
  }

  function cancelActiveRunIfAny() {
    startSeqRef.current += 1;
    const current = activeRunRef.current;
    const pendingTurn = current?.turnId ?? startingTurnIdRef.current;
    activeRunRef.current = null;
    startingTurnIdRef.current = null;
    setActiveRun(null);
    setStartingTurnId(null);
    setPendingApproval(null);
    if (available && current) {
      const cmd = current.mode === 'engine' ? 'engine_run_cancel' : 'agent_run_cancel';
      void invoke(cmd, { runId: current.runId }).catch(() => {});
    }
    if (pendingTurn) {
      setTurns(prev => prev.map(t => (
        t.id === pendingTurn && t.status === 'running'
          ? { ...t, status: 'error', error: t.error || 'Cancelled', activity: undefined }
          : t
      )));
    }
  }

  useEffect(() => {
    const resetChanged = prevResetRef.current !== resetKey;
    const scopeChanged = prevScopeRef.current !== scopeKey;
    prevResetRef.current = resetKey;
    prevScopeRef.current = scopeKey;
    if (resetChanged && !chatSessionId) {
      previousSessionTurnsRef.current = turns;
      cancelActiveRunIfAny();
      clearPendingPersist();
      setTurns([]);
      setTrustPrompt(null);
      setEngineSession(null);
      hydratedSessionRef.current = null;
      return;
    }
    if (!chatSessionId) {
      if (hydratedSessionRef.current !== null || scopeChanged) {
        previousSessionTurnsRef.current = turns;
        detachActiveRunForSwitch(hydratedSessionRef.current);
        flushPersist();
        setTurns([]);
        setEngineSession(null);
        hydratedSessionRef.current = null;
      }
      return;
    }
    const targetKey = `${scopeKey}:${chatSessionId}`;
    if (hydratedSessionRef.current === targetKey && !resetChanged && !scopeChanged) return;
    // Do not wipe the live turn we just started when a brand-new chatSessionId is assigned.
    if (hydratedSessionRef.current === null && !scopeChanged && !resetChanged && (activeRunRef.current !== null || startingTurnIdRef.current !== null)) {
      hydratedSessionRef.current = targetKey;
      return;
    }
    flushPersist();
    previousSessionTurnsRef.current = turns;
    detachActiveRunForSwitch(hydratedSessionRef.current);
    const saved = loadSessionTurns(scopeKey, chatSessionId);
    nearBottomRef.current = true;
    scrollAnchorRef.current = null;
    setCurrentPrompt(null);
    setVirtualScrollTop(Number.MAX_SAFE_INTEGER);
    setTurns(saved.turns);
    setTrustPrompt(null);
    setEngineSession(saved.engineSessionId ?? null);
    hydratedSessionRef.current = targetKey;
    const resumedBg = BACKGROUND_RUNS.get(targetKey);
    if (resumedBg) {
      BACKGROUND_RUNS.delete(targetKey);
      notifyBackgroundRuns();
      activeRunRef.current = resumedBg;
      setActiveRun(resumedBg);
    }

    if (saved.turns.length === 0 && available && !pendingPrompt.trim()) {
      let alive = true;
      void invoke<Array<{ id: string; title: string }>>('engine_session_list', { workspaceId: scopeKey })
        .then(async list => {
          if (!alive || !Array.isArray(list) || activeRunRef.current !== null || startingTurnIdRef.current !== null) return;
          const match = selectRecoverableEngineSession(list, chatSessionId, Boolean(pendingPrompt.trim()));
          if (!match) return;
          const events = await invoke<Array<{ seq: number; eventType: string; payloadJson: string; createdAtMs: number }>>(
            'engine_session_events',
            { sessionId: match.id },
          );
          if (!alive || !Array.isArray(events)) return;
          const recovered: MessageTurn[] = [];
          for (const ev of events) {
            let text = '';
            let limited = false;
            try {
              const p = JSON.parse(ev.payloadJson) as { text?: unknown; stopReason?: unknown };
              if (typeof p.text === 'string') text = p.text;
              limited = p.stopReason === 'run_limit';
            } catch {
              continue;
            }
            if (!text.trim()) continue;
            if (ev.eventType === 'user_prompt') {
              recovered.push({
                id: `sql-${ev.seq}`,
                mode: 'engine',
                prompt: text,
                output: '',
                error: '',
                bin: '',
                sessionId: match.id,
                endSeq: ev.seq,
                startedAt: ev.createdAtMs,
                status: 'done',
              });
            } else if (ev.eventType === 'assistant_message' && recovered.length > 0) {
              recovered[recovered.length - 1] = {
                ...recovered[recovered.length - 1],
                output: limited ? [recovered[recovered.length - 1].output, text].filter(Boolean).join('\n\n') : text,
                endSeq: ev.seq,
                durationMs: Math.max(0, ev.createdAtMs - (recovered[recovered.length - 1].startedAt ?? ev.createdAtMs)) || undefined,
                status: limited ? 'limited' : 'done',
              };
            }
          }
          if (recovered.length > 0 && hydratedSessionRef.current === targetKey) {
            setEngineSession(match.id);
            setTurns(recovered);
            clearPendingPersist();
            saveSessionTurns(scopeKey, chatSessionId, match.id, recovered);
          }
        })
        .catch(() => {});
      return () => { alive = false; };
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey, chatSessionId, chatSessionTitle, scopeKey, available]);

  useEffect(() => {
    if (!chatSessionId) return;
    const targetKey = `${scopeKey}:${chatSessionId}`;
    if (hydratedSessionRef.current !== targetKey) return;
    if (turns.length === 0) {
      clearPendingPersist();
      return;
    }
    latestPersistRef.current = { scopeKey, chatSessionId, engineSessionId: sessionIdRef.current, turns };
    dirtyPersistRef.current = true;
    const hasRunning = turns.some(t => t.status === 'running');
    if (!hasRunning) {
      flushPersist();
      return;
    }
    if (saveTimerRef.current === null) {
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        flushPersist();
      }, STREAM_SAVE_THROTTLE_MS);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, chatSessionId, turns]);

  useEffect(() => () => {
    startSeqRef.current += 1;
    const current = activeRunRef.current;
    if (current && hydratedSessionRef.current) {
      BACKGROUND_RUNS.set(hydratedSessionRef.current, current);
      notifyBackgroundRuns();
    }
    activeRunRef.current = null;
    startingTurnIdRef.current = null;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (dirtyPersistRef.current) {
      dirtyPersistRef.current = false;
      const snap = latestPersistRef.current;
      if (snap.chatSessionId && snap.turns.length > 0) {
        saveSessionTurns(snap.scopeKey, snap.chatSessionId, snap.engineSessionId, snap.turns);
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const running = activeRun !== null || startingTurnId !== null;

  useEffect(() => {
    onBusyChange?.(running);
  }, [running, onBusyChange]);

  useEffect(() => {
    if (stopSignal !== undefined && stopSignal !== prevStopRef.current) {
      prevStopRef.current = stopSignal;
      if (activeRunRef.current) void cancelRun();
      else if (startingTurnIdRef.current) {
        const id = startingTurnIdRef.current;
        startSeqRef.current += 1;
        startingTurnIdRef.current = null;
        setStartingTurnId(null);
        setTurns(previous => previous.map(turn => turn.id === id
          ? { ...turn, status: 'error', error: 'Cancelled', activity: undefined }
          : turn));
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopSignal]);

  useEffect(() => {
    if (compactSignal !== undefined && compactSignal !== prevCompactRef.current) {
      prevCompactRef.current = compactSignal;
      if (compactingRef.current || activeRunRef.current || startingTurnIdRef.current) return;
      compactingRef.current = true;
      setCompacting(true);
      emitToast({
        category: 'product_updates',
        title: 'Compacting conversation…',
        body: 'Summarizing older turns to free context.',
      });
      const localCompacted = turns.length > 4;
      const finishCompact = () => {
        compactingRef.current = false;
        setCompacting(false);
      };
      if (available && sessionIdRef.current) {
        void invoke<{ compacted: boolean; summarizedEvents?: number; summary?: string; estimatedTokens?: number }>('engine_session_compact', {
          sessionId: sessionIdRef.current,
          keepRecent: 4,
          focus: compactFocus?.trim() || undefined,
        })
          .then(res => {
            if (res?.compacted) {
              const est = typeof res.estimatedTokens === 'number' && Number.isFinite(res.estimatedTokens) && res.estimatedTokens > 0
                ? Math.round(res.estimatedTokens)
                : 500;
              const compactTurn: MessageTurn = {
                id: `compact-${Date.now()}`,
                mode: 'engine',
                prompt: '',
                output: res.summary
                  ? `**Context compacted** (summarized ${res.summarizedEvents ?? 0} event(s))\n\n${res.summary}`
                  : `**Context compacted** (summarized ${res.summarizedEvents ?? 0} event(s)).`,
                error: '',
                bin: 'compact',
                status: 'done',
                usage: {
                  inputTokens: est,
                  outputTokens: 0,
                  totalTokens: est,
                  contextTokens: est,
                },
              };
              setTurns(prev => {
                const prior = [...prev].reverse().find(t => t.bin === 'compact' || typeof t.contextTokens === 'number' || t.usage?.contextTokens != null || (t.contextWindowTokens ?? 0) > 0);
                return appendCompaction(prev, {
                  ...compactTurn, modelKey: prior?.modelKey, contextWindowTokens: prior?.contextWindowTokens,
                });
              });
              emitToast({
                category: 'response_finished',
                title: 'Compaction finished',
                body: `Summarized ${res.summarizedEvents ?? 0} event(s) — context freed.`,
              });
            } else {
              if (localCompacted) setTurns(prev => compactTurns(prev, 4));
              emitToast({
                category: 'response_finished',
                title: localCompacted ? 'Compaction finished' : 'Already compact',
                body: localCompacted
                  ? 'Summarized older turns in this thread.'
                  : 'Conversation is already short enough — nothing to compact.',
              });
            }
          })
          .catch(reason => {
            emitToast({
              category: 'question_permission',
              title: 'Compaction failed',
              body: errorText(reason, 'Could not compact session.'),
            });
          })
          .finally(finishCompact);
      } else {
        if (localCompacted) setTurns(prev => compactTurns(prev, 4));
        finishCompact();
        emitToast({
          category: 'response_finished',
          title: localCompacted ? 'Compaction finished' : 'Already compact',
          body: localCompacted
            ? 'Summarized older turns in this thread.'
            : 'Conversation is already short enough — nothing to compact.',
        });
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compactSignal]);

  // Auto-compact on model switch or when context reaches >=85% of the active model window.
  useEffect(() => {
    if (!available || !sessionIdRef.current || running || compacting || compactingRef.current) return;
    if (turns.length === 0) return;
    const latestWithUsage = [...turns].reverse().find(t => t.usage && ((t.usage.contextTokens ?? t.usage.totalTokens) > 0));
    if (!latestWithUsage?.usage || latestWithUsage.bin === 'compact') return;
    const used = latestWithUsage.usage.contextTokens ?? latestWithUsage.usage.totalTokens;
    const windowSize = modelContextWindow(engineModel, engineProviderId);
    if (!windowSize || used < windowSize * (autoCompactThresholdPct / 100)) return;
    const key = `${sessionIdRef.current}:${engineProviderId ?? ''}:${engineModel ?? ''}:${latestWithUsage.id}`;
    if (lastAutoCompactKeyRef.current === key) return;
    lastAutoCompactKeyRef.current = key;
    compactingRef.current = true;
    setCompacting(true);
    if (runScrollRef.current) {
      window.requestAnimationFrame(() => {
        if (runScrollRef.current) runScrollRef.current.scrollTop = runScrollRef.current.scrollHeight;
      });
    }
    void invoke<{ compacted: boolean; summarizedEvents?: number; summary?: string; beforeTokens?: number; estimatedTokens?: number }>('engine_session_compact', {
      sessionId: sessionIdRef.current,
      keepRecent: 4,
    })
      .then(res => {
        if (!res?.compacted) return;
        const est = typeof res.estimatedTokens === 'number' && Number.isFinite(res.estimatedTokens) && res.estimatedTokens > 0
          ? Math.round(res.estimatedTokens)
          : 500;
        const before = typeof res.beforeTokens === 'number' && Number.isFinite(res.beforeTokens) && res.beforeTokens > 0
          ? Math.round(res.beforeTokens)
          : used;
        const compactStats = before > 0 ? `${formatCompactTokens(before)} → ${formatCompactTokens(est)}` : undefined;
        const compactTurn: MessageTurn = {
          id: `compact-${Date.now()}`,
          mode: 'engine',
          prompt: '',
          output: res.summary
            ? `**Context compacted** (summarized ${res.summarizedEvents ?? 0} event(s))\n\n${res.summary}`
            : `**Context compacted** (summarized ${res.summarizedEvents ?? 0} event(s)).`,
          error: '',
          bin: 'compact',
          compactStats,
          status: 'done',
          modelKey: latestWithUsage.modelKey,
          contextWindowTokens: latestWithUsage.contextWindowTokens ?? windowSize,
          usage: {
            inputTokens: est,
            outputTokens: 0,
            totalTokens: est,
            contextTokens: est,
          },
        };
        setTurns(prev => appendCompaction(prev, compactTurn));
      })
      .catch(() => {})
      .finally(() => {
        compactingRef.current = false;
        setCompacting(false);
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineModel, engineProviderId, turns, running, compacting]);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    const refresh = (ev?: Event) => {
      const selected = (ev as CustomEvent<{ selected?: string }> | undefined)?.detail?.selected;
      if (selected) {
        setRepoCwd(selected);
        return;
      }
      invoke<string[]>('harness_trusted_repos_list').then(list => {
        if (!alive) return;
        if (Array.isArray(list) && list.length > 0) {
          const saved = loadLastFolder();
          setRepoCwd(prev => {
            if (prev && list.includes(prev)) return prev;
            if (saved && list.includes(saved)) return saved;
            return '';
          });
        } else {
          setRepoCwd('');
        }
      }, () => {});
    };
    refresh();
    invoke<string>('harness_current_dir').then(cwd => {
      if (alive && typeof cwd === 'string' && cwd.trim()) {
        setTrustCandidate(prev => prev || cwd.trim());
      }
    }, () => {});
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, refresh);
    return () => {
      alive = false;
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, refresh);
    };
  }, [available]);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    invoke<InterruptedRun[]>('engine_interrupted_runs', { workspaceId: scopeKey }).then(
      list => {
        if (!alive) return;
        setInterruptedRun(Array.isArray(list) && list.length > 0 ? list[0] : null);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [available, scopeKey]);

  function resumeInterruptedRun() {
    if (!interruptedRun || resumeBusy || !available) return;
    const prompt = buildResumePrompt(interruptedRun);
    const savedRepo = interruptedRun.repoCwd.trim();
    const target = savedRepo || repoCwd.trim();
    setEngineSession(interruptedRun.sessionId);
    if (savedRepo) setRepoCwd(savedRepo);
    setInterruptedRun(null);
    if (!target) {
      setTrustError('');
      setTrustPrompt({ prompt });
      return;
    }
    startPromptWithRepo(prompt, target);
  }

  async function dismissInterruptedRun() {
    if (!interruptedRun || resumeBusy || !available) return;
    setResumeBusy(true);
    try {
      await invoke('engine_interrupted_run_dismiss', { sessionId: interruptedRun.sessionId });
      setInterruptedRun(null);
    } catch {
      setInterruptedRun(null);
    } finally {
      setResumeBusy(false);
    }
  }

  function startPromptWithRepo(prompt: string, targetRepo: string, { images, effort = engineEffort, permissionMode: runPermissionMode = permissionMode }: Omit<FollowUp, 'prompt'> = {}) {
    const seq = ++startSeqRef.current;
    const prevRun = activeRunRef.current;
    const prevTurnId = prevRun?.turnId ?? startingTurnIdRef.current;
    activeRunRef.current = null;
    startingTurnIdRef.current = null;
    setActiveRun(null);
    setStartingTurnId(null);
    setPendingApproval(null);
    if (prevRun) {
      const prevCmd = prevRun.mode === 'engine' ? 'engine_run_cancel' : 'agent_run_cancel';
      void invoke(prevCmd, { runId: prevRun.runId }).catch(() => {});
    }
    const { mode, cliProvider, cliModel } = resolveRunTarget(prompt, runMode, providerId, engineProviderId, engineModel);
    const id = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const markPrevSuperseded = (prev: MessageTurn[]) => (
    prevTurnId
      ? prev.map(t => (t.id === prevTurnId && t.status === 'running' ? { ...t, status: 'error' as const, error: t.error || 'Cancelled', activity: undefined } : t))
      : prev
  );

    if (mode === 'engine') {
      const model = engineModel.trim() || selectedEngineProvider?.modelHint || '';
      if (!model) {
        setTurns(prev => [...markPrevSuperseded(prev), { id, mode, prompt, startedAt: Date.now(), output: '', error: 'Enter a model ID first.', bin: '', status: 'error' }]);
        return;
      }
      startingTurnIdRef.current = id;
      setStartingTurnId(id);
      setTurns(prev => [...markPrevSuperseded(prev), { id, mode, modelKey: `${engineProviderId}::${model}`, prompt, output: '', error: '', bin: `${engineProviderId} · ${model}`, status: 'running', toolCalls: [], startedAt: Date.now(), images }]);
      const caps = loadCapabilities();
      const { nativeEffort, guidance } = resolveModelEffort(`${engineProviderId}::${model}`, effort);
      const systemPrompt = composeSystemPrompt(loadSystemPromptConfig());
      invoke<EngineHandle>('engine_run_start', {
        workspaceId: workspaceId || 'company',
        provider: engineProviderId,
        model,
        effort: nativeEffort,
        repoCwd: targetRepo,
        prompt,
        sessionId: sessionIdRef.current,
        secretName: selectedEngineProvider?.secretName ?? null,
        permissionMode: runPermissionMode,
        images: images?.length ? images : null,
        systemPrompt,
        effortGuidance: guidance || null,
        agentName: agentPersona || null,
        toolAccess: caps.toolAccess,
        capabilities: {
          autoMemory: caps.autoMemory,
          mcpBinding: caps.mcpBinding,
          pluginsSkills: caps.pluginsSkills,
        },
      }).then(
        handle => {
          if (seq !== startSeqRef.current) {
            void invoke('engine_run_cancel', { runId: handle.runId }).catch(() => {});
            return;
          }
          setEngineSession(handle.sessionId);
          startingTurnIdRef.current = null;
          setStartingTurnId(null);
          const nextRun: ActiveRun = { runId: handle.runId, turnId: id, mode: 'engine' };
          activeRunRef.current = nextRun;
          setActiveRun(nextRun);
          setTurns(prev => prev.map(t => (t.id === id ? { ...t, sessionId: handle.sessionId } : t)));
        },
        reason => {
          if (seq !== startSeqRef.current) return;
          startingTurnIdRef.current = null;
          setStartingTurnId(null);
          if (!targetRepo && String(reason) === 'repo_cwd is required') {
            setTurns(prev => prev.filter(t => t.id !== id));
            setTrustError('');
            setTrustPrompt({ prompt, images, effort });
            return;
          }
          setTurns(prev => prev.map(t => (t.id === id ? { ...t, status: 'error', error: String(reason) } : t)));
        },
      );
      return;
    }

    startingTurnIdRef.current = id;
    setStartingTurnId(id);
    offsetRef.current = 0;
    setTurns(prev => [...markPrevSuperseded(prev), { id, mode, modelKey: cliModel ? `${cliProvider}::${cliModel}` : cliProvider, prompt, output: '', error: '', bin: '', status: 'running', startedAt: Date.now() }]);
    const previousCliSession = cliProvider === 'opencode-sub' && cliModel
      ? [...turns].reverse().find(t => t.mode === 'cli' && t.bin === 'opencode' && t.sessionId)?.sessionId
      : undefined;
    invoke<RunHandle>('agent_run_start', {
      providerId: cliProvider,
      repoCwd: targetRepo,
      prompt: withEffortGuidance(prompt, effort),
      model: cliModel,
      cliSession: previousCliSession ?? null,
    }).then(
      handle => {
        if (seq !== startSeqRef.current) {
          void invoke('agent_run_cancel', { runId: handle.runId }).catch(() => {});
          return;
        }
        startingTurnIdRef.current = null;
        setStartingTurnId(null);
        const nextRun: ActiveRun = { runId: handle.runId, turnId: id, mode: 'cli' };
        activeRunRef.current = nextRun;
        setActiveRun(nextRun);
        setTurns(prev => prev.map(t => (t.id === id ? { ...t, bin: handle.bin } : t)));
      },
      reason => {
        if (seq !== startSeqRef.current) return;
        startingTurnIdRef.current = null;
        setStartingTurnId(null);
        setTurns(prev => prev.map(t => (t.id === id ? { ...t, status: 'error', error: String(reason) } : t)));
      },
    );
  }

  async function browseTrustFolder() {
    if (!available || trustBusy) return;
    setTrustError('');
    try {
      const picked = await pickFolderOnly(trustCandidate);
      if (picked) setTrustCandidate(picked);
    } catch (reason) {
      setTrustError(String(reason));
    }
  }

  async function resetBreakerAndRetry(errMsg: string, resumePrompt: string) {
    if (!available) return;
    const match = errMsg.match(/Circuit breaker is open for '([^']+)'/);
    const agentId = match?.[1] || engineProviderId;
    try {
      await invoke('harness_breaker_reset', { agentId });
    } catch {
      // Surface through a clean retry if breaker is already closed or reset failed.
    }
    sendInteractivePrompt(resumePrompt);
  }

  async function pickFolderAndRetry(resumePrompt?: string | FollowUp) {
    if (!available || trustBusy) return;
    setTrustBusy(true);
    setTrustError('');
    try {
      const chosen = await pickAndTrustFolder(repoCwd || trustCandidate);
      if (chosen) {
        setRepoCwd(chosen);
        setTrustCandidate(chosen);
        setTrustPrompt(null);
        if (typeof resumePrompt === 'string') startPromptWithRepo(resumePrompt, chosen);
        else if (resumePrompt) startPromptWithRepo(resumePrompt.prompt, chosen, resumePrompt);
      }
    } catch (reason) {
      setTrustError(String(reason));
    } finally {
      setTrustBusy(false);
    }
  }

  async function confirmTrustFolder() {
    const clean = trustCandidate.trim();
    if (!clean || trustBusy) return;
    setTrustBusy(true);
    setTrustError('');
    try {
      const updated = await invoke<string[]>('harness_trusted_repo_add', { path: clean });
      const chosen = Array.isArray(updated) && updated.length > 0 ? updated[updated.length - 1] : clean;
      setRepoCwd(chosen);
      emitTrustedReposChanged({ selected: chosen, repos: Array.isArray(updated) ? updated : [chosen] });
      const resume = trustPrompt;
      setTrustPrompt(null);
      if (resume) startPromptWithRepo(resume.prompt, chosen, resume);
    } catch (reason) {
      setTrustError(String(reason));
    } finally {
      setTrustBusy(false);
    }
  }

  useEffect(() => {
    if (!pendingPrompt.trim()) return;
    const prompt = pendingPrompt.trim();
    const followUp = { prompt, effort: engineEffort, images: pendingImages };
    onClearPending();
    if (activeRunRef.current || startingTurnIdRef.current) {
      const current = activeRunRef.current;
      const enqueue = () => setQueuedBySession(previous => ({
        ...previous, [queueKey]: [...(previous[queueKey] ?? []), followUp],
      }));
      if (pendingIntent !== 'queue' && available && current?.mode === 'engine' && !pendingImages?.length) {
        void invoke('engine_run_steer', { runId: current.runId, message: prompt })
          .then(() => {
            emitToast({ category: 'question_permission', title: 'Steered active run', body: prompt.slice(0, 80) });
          })
          .catch(enqueue);
      } else {
        enqueue();
      }
      return;
    }
    if (!available) {
      const target = detectRunTarget(prompt);
      const mode: 'cli' | 'engine' = runMode === 'cli' ? 'cli' : target.mode;
      const id = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setTurns(prev => [...prev, {
        id,
        mode,
        prompt,
        output: '',
        startedAt: Date.now(),
        error: 'Open the Tauri desktop app to run the Rust engine or a signed-in coding CLI.',
        bin: '',
        status: 'error',
      }]);
      return;
    }
    sendInteractivePrompt(prompt, followUp);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPrompt, pendingIntent, pendingImages, engineEffort, queueKey, onClearPending, available, providerId, runMode, repoCwd, engineProviderId, engineModel, selectedEngineProvider, workspaceId]);

  useEffect(() => {
    if (running || activeRunRef.current || startingTurnIdRef.current || trustPrompt || pendingPrompt.trim() || !queuedPrompts?.length) return;
    const [next, ...rest] = queuedPrompts;
    setQueuedBySession(previous => ({ ...previous, [queueKey]: rest }));
    sendInteractivePrompt(next.prompt, next);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, pendingPrompt, queuedPrompts, queueKey, trustPrompt]);

  useEffect(() => {
    if (!available || !activeRun) return;
    let alive = true;
    let timer: number | undefined;
    let rafScroll: number | null = null;
    let unlisten: (() => void) | null = null;
    let lastSnapshot = '';
    let unchangedPolls = 0;
    let lastEventAt = -Infinity;
    let revision = 0;
    const { runId, turnId, mode } = activeRun;

    const isCurrent = () => (
      alive &&
      activeRunRef.current?.runId === runId &&
      activeRunRef.current?.turnId === turnId
    );

    const scheduleScroll = () => {
      if (rafScroll !== null || !runScrollRef.current || !nearBottomRef.current) return;
      rafScroll = window.requestAnimationFrame(() => {
        rafScroll = null;
        if (runScrollRef.current && nearBottomRef.current) {
          runScrollRef.current.scrollTop = runScrollRef.current.scrollHeight;
        }
      });
    };

    const applyEngineSnapshot = (res: EnginePoll) => {
      if (!isCurrent()) return;
      const snapshot = engineSnapshotKey(res);
      if (snapshot !== lastSnapshot) {
        lastSnapshot = snapshot;
        unchangedPolls = 0;
        setPendingApproval(res.done ? null : (res.pendingApproval ?? null));
        setPendingQuestion(res.done ? null : (res.pendingQuestion ?? null));
        setTurns(prev => prev.map(t => (
          t.id === turnId
            ? {
              ...t,
              output: res.text || t.output,
              thinking: res.thinking || t.thinking,
              plan: res.plan || t.plan,
              toolCalls: res.toolCalls.length > 0 ? res.toolCalls : t.toolCalls,
              usage: res.usage,
              contextTokens: res.contextTokens,
              contextWindowTokens: res.contextWindowTokens,
              contextCompacting: !res.done && (res.compacting || res.contextCompacting),
              contextCompactions: res.contextCompactions ?? (res.autoCompacted ? 1 : 0),
              compactionSummary: res.compactionSummary,
              steeredMessages: res.steeredMessages && res.steeredMessages.length > 0 ? res.steeredMessages : t.steeredMessages,
              sessionId: res.sessionId,
              fallbackFrom: typeof res.fallbackFrom === 'string' && res.fallbackFrom.trim()
                ? res.fallbackFrom.trim()
                : t.fallbackFrom,
              retryNotice: !res.done && typeof res.retryNotice === 'string' && res.retryNotice.trim()
                ? res.retryNotice.trim()
                : undefined,
              retryState: !res.done && res.retryState && typeof res.retryState.message === 'string' && res.retryState.message.trim()
                ? res.retryState
                : undefined,
              permissionMode: res.permissionMode ?? t.permissionMode,
              maxTokensBudget: typeof res.maxTokensBudget === 'number' && Number.isFinite(res.maxTokensBudget) && res.maxTokensBudget > 0
                ? res.maxTokensBudget
                : t.maxTokensBudget,
              endSeq: typeof res.lastEventSeq === 'number' && Number.isFinite(res.lastEventSeq) && res.lastEventSeq >= 0
                ? Math.floor(res.lastEventSeq)
                : t.endSeq,
              durationMs: res.done
                ? (typeof res.durationMs === 'number' && Number.isFinite(res.durationMs) && res.durationMs > 0
                  ? Math.round(res.durationMs)
                  : t.startedAt
                    ? Math.max(1, Date.now() - t.startedAt)
                    : t.durationMs)
                : t.durationMs,
              tokensPerSec: typeof res.tokensPerSec === 'number' && Number.isFinite(res.tokensPerSec) && res.tokensPerSec > 0
                ? res.tokensPerSec
                : t.tokensPerSec,
              status: res.done ? (res.status === 'completed' ? 'done' : res.status === 'limited' ? 'limited' : 'error') : 'running',
              error: res.error ?? (res.status === 'cancelled' ? 'Cancelled' : ''),
            }
            : t
        )));
        scheduleScroll();
      } else {
        unchangedPolls++;
      }
      if (res.done) {
        removeBackgroundRun(runId);
        activeRunRef.current = null;
        setActiveRun(null);
      }
    };

    // Coalesce rapid engine snapshots into one render per frame (~50ms) instead
    // of re-rendering the transcript for every SSE delta.
    const snapshotBatcher = createStreamBatcher<EnginePoll>(res => {
      if (res.runId !== runId) return;
      applyEngineSnapshot(res);
    });
    const queueEngineSnapshot = (res: EnginePoll) => {
      if (!isCurrent() || res.runId !== runId) return;
      if (res.done || res.pendingApproval || res.pendingQuestion || res.compacting || res.contextCompacting) snapshotBatcher.pushImmediate(res);
      else snapshotBatcher.push(res);
    };

    if (mode === 'engine') {
      void listen<EnginePoll>('engine-run-update', ev => {
        queueEngineSnapshot(ev.payload);
        if (ev.payload.runId === runId) {
          lastEventAt = performance.now();
          revision++;
        }
      }).then(fn => {
        if (!alive) fn();
        else unlisten = fn;
      }, () => {});
    }

    const poll = () => {
      if (!isCurrent()) return;
      if (mode === 'engine') {
        const wait = lastEventAt + 2500 - performance.now();
        if (wait > 0) {
          timer = window.setTimeout(poll, wait);
          return;
        }
        const requested = revision;
        invoke<EnginePoll>('engine_run_poll', { runId }).then(res => {
          if (requested === revision || res.done) queueEngineSnapshot(res);
          if (!isCurrent() || res.done) return;
          timer = window.setTimeout(poll, Math.max(1500, runPollDelay(unchangedPolls)));
        }, reason => {
          if (!isCurrent()) return;
          if (requested !== revision) {
            timer = window.setTimeout(poll, 2500);
            return;
          }
          setPendingApproval(null);
          setTurns(prev => prev.map(t => (t.id === turnId ? { ...t, status: 'error', error: String(reason) } : t)));
          activeRunRef.current = null;
          setActiveRun(null);
        });
        return;
      }

      invoke<RunPoll>('agent_run_poll', {
        runId,
        offset: offsetRef.current,
      }).then(res => {
        if (!isCurrent()) return;
        if (res.nextOffset > offsetRef.current) {
          offsetRef.current = res.nextOffset;
          if (res.chunk) {
            setTurns(prev => prev.map(t => (t.id === turnId ? { ...t, output: t.output + res.chunk } : t)));
            scheduleScroll();
          }
        }
        if (res.cliSession) {
          setTurns(prev => prev.map(t => t.id === turnId && t.sessionId !== res.cliSession ? { ...t, sessionId: res.cliSession! } : t));
        }
        const nextActivity = typeof res.activity === 'string' && res.activity.trim().length > 0 ? res.activity : null;
        if (nextActivity) {
          setTurns(prev => prev.map(t => (t.id === turnId ? { ...t, activity: nextActivity } : t)));
        }
        if (res.done) {
          const nextError = res.error
            ? res.error
            : res.exitCode && res.exitCode !== 0
              ? `Exited with code ${res.exitCode}`
              : '';
          setTurns(prev => prev.map(t => (
            t.id === turnId
              ? { ...t, status: nextError ? 'error' : 'done', error: nextError, durationMs: t.startedAt ? Math.max(1, Date.now() - t.startedAt) : undefined, activity: undefined }
              : t
          )));
          activeRunRef.current = null;
          setActiveRun(null);
          return;
        }
        timer = window.setTimeout(poll, POLL_INTERVAL_MS);
      }, reason => {
        if (!isCurrent()) return;
        setTurns(prev => prev.map(t => (t.id === turnId ? { ...t, status: 'error', error: String(reason), activity: undefined } : t)));
        activeRunRef.current = null;
        setActiveRun(null);
      });
    };

    if (mode === 'engine') poll();
    else timer = window.setTimeout(poll, POLL_INTERVAL_MS);
    return () => {
      alive = false;
      snapshotBatcher.cancel();
      if (timer !== undefined) window.clearTimeout(timer);
      if (rafScroll !== null) window.cancelAnimationFrame(rafScroll);
      if (unlisten) unlisten();
    };
  }, [available, activeRun]);

  async function submitDecision(
    callId: string,
    response: { decision: 'approve' | 'accept_edits' | 'deny' } | { answer: string },
  ) {
    const current = activeRunRef.current;
    if (!available || !current) return;
    const key = `${current.runId}:${callId}`;
    if (decisionInFlight.current === key) return;
    decisionInFlight.current = key;
    setPendingDecisionKey(key);
    setDecisionError(null);
    try {
      const command = 'decision' in response ? 'engine_run_approve' : 'engine_run_answer';
      await invoke(command, { runId: current.runId, callId, ...response });
      if (activeRunRef.current?.runId !== current.runId) return;
      if ('decision' in response) setPendingApproval(previous => previous?.callId === callId ? null : previous);
      else {
        setPendingQuestion(previous => previous?.callId === callId ? null : previous);
        setQuestionDraft('');
      }
    } catch (reason) {
      if (activeRunRef.current?.runId === current.runId) {
        setDecisionError({ key, message: errorText(reason, 'Could not send the response. Please retry.') });
      }
    } finally {
      if (decisionInFlight.current === key) {
        decisionInFlight.current = null;
        setPendingDecisionKey(null);
      }
    }
  }

  function respondApproval(decision: 'approve' | 'accept_edits' | 'deny') {
    if (pendingApproval) return submitDecision(pendingApproval.callId, { decision });
  }

  function respondQuestion(answer: string) {
    if (pendingQuestion) return submitDecision(pendingQuestion.callId, { answer });
  }

  async function cancelRun() {
    const current = activeRunRef.current;
    if (!available || !current) return;
    setPendingApproval(null);
    setPendingQuestion(null);
    try {
      removeBackgroundRun(current.runId);
      const cmd = current.mode === 'engine' ? 'engine_run_cancel' : 'agent_run_cancel';
      await invoke(cmd, { runId: current.runId });
    } catch {
      // Poll loop surfaces errors.
    }
  }

  function copyText(key: string, text: string) {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(cur => (cur === key ? null : cur)), 1200);
  }

  function revertBackendSession(index: number, target: MessageTurn) {
    const prevSid = target.sessionId ?? sessionIdRef.current;
    const priorEndSeq = index === 0 ? 0 : turns[index - 1]?.endSeq;
    if (available && prevSid && typeof priorEndSeq === 'number' && Number.isFinite(priorEndSeq) && priorEndSeq >= 0) {
      return invoke('engine_session_revert', { sessionId: prevSid, toSeq: Math.floor(priorEndSeq) });
    }
  }

  function revertTo(index: number) {
    const target = turns[index];
    if (!target) return;
    const current = activeRunRef.current;
    const pendingTurn = current?.turnId ?? startingTurnIdRef.current;
    const revertingActive = pendingTurn !== null && turns.slice(index).some(t => t.id === pendingTurn);
    if (revertingActive) {
      cancelActiveRunIfAny();
    }
    void revertBackendSession(index, target)?.catch(() => {});
    if (index === 0) setEngineSession(null);
    setTurns(prev => prev.slice(0, index));
    onRevertPrompt(stripContextHints(target.prompt));
  }

  const hasContent = running || turns.length > 0 || Boolean(trustPrompt);

  async function undoLatestCheckpoint() {
    if (!available || undoBusy || !repoCwd.trim()) return;
    setUndoBusy(true);
    try {
      const list = await invoke<Array<{ id: string }>>('checkpoint_list', { repoCwd: repoCwd.trim() });
      const latest = Array.isArray(list) ? list[0] : null;
      if (!latest?.id) {
        emitToast({ category: 'question_permission', title: 'No checkpoint found', body: 'No git checkpoint available to restore.' });
        return;
      }
      setUndoPreview({ id: latest.id, repoCwd: repoCwd.trim() });
    } catch (reason) {
      emitToast({ category: 'question_permission', title: 'Undo failed', body: String(reason) });
    } finally {
      setUndoBusy(false);
    }
  }

  async function confirmUndoCheckpoint() {
    if (!undoPreview || undoBusy) return;
    const target = undoPreview;
    setUndoPreview(null);
    setUndoBusy(true);
    try {
      await invoke('checkpoint_restore', target);
      setUndoTurnId(null);
      emitToast({ category: 'question_permission', title: 'Reverted edits', body: `Restored checkpoint ${target.id}` });
    } catch (reason) {
      emitToast({ category: 'question_permission', title: 'Undo failed', body: String(reason) });
    } finally { setUndoBusy(false); }
  }

  function approvePlanAndRun(nextMode: 'accept_edits' | 'bypass') {
    approvePlan(nextMode, mode => onPermissionModeChange?.(mode), sendInteractivePrompt);
  }

  function sendInteractivePrompt(prompt: string, options?: Omit<FollowUp, 'prompt'>) {
    const clean = prompt.trim();
    if (!clean || !available) return;
    const launch = resolveSessionLaunch(repoCwd);
    if (launch.requiresFolder) {
      setTrustError('');
      setTrustPrompt({ prompt: clean, ...options });
      return;
    }
    startPromptWithRepo(clean, launch.targetRepo, options);
  }

  async function rerunFromIndex(index: number, nextPrompt: string) {
    const clean = nextPrompt.trim();
    const target = turns[index];
    if (!available || !clean || !target || activeRunRef.current || startingTurnIdRef.current) return;
    const seq = ++startSeqRef.current;
    startingTurnIdRef.current = target.id;
    setStartingTurnId(target.id);
    try {
      await revertBackendSession(index, target);
    } catch (reason) {
      if (seq === startSeqRef.current) {
        setTurns(prev => prev.map(turn => turn.id === target.id
          ? { ...turn, error: `Could not regenerate the response: ${String(reason)}` }
          : turn));
      }
      return;
    } finally {
      if (seq === startSeqRef.current) {
        startingTurnIdRef.current = null;
        setStartingTurnId(null);
      }
    }
    if (seq !== startSeqRef.current) return;
    if (index === 0) setEngineSession(null);
    setEditingIdx(null);
    setEditDraft('');
    setTurns(prev => prev.slice(0, index));
    sendInteractivePrompt(clean);
  }

  function openCanvasFromSnippet(title: string, language: string, content: string) {
    if (!onOpenKit) return;
    const kit: KitItem = {
      id: `kit-canvas-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: title.slice(0, 64),
      kind: classifyKitKind(language, content),
      language,
      content,
      createdAtMs: Date.now(),
      version: 1,
    };
    onOpenKit(kit);
  }

  const scrollRafRef = useRef<number | null>(null);
  const turnsLenRef = useRef(0);

  useEffect(() => () => {
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  function handleRunScroll() {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = runScrollRef.current;
      if (!el) return;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      const near = dist <= 96;
      nearBottomRef.current = near;
      const shouldShow = !near && el.scrollHeight > el.clientHeight + 48;
      setShowJumpDown(prev => (prev === shouldShow ? prev : shouldShow));
      const anchor = dist <= 2 ? null : captureScrollAnchor(el, turnsRef.current);
      setCurrentPrompt(anchor?.id ?? null);
      if (turnsRef.current && turnsLenRef.current >= THREAD_VIRTUALIZE_THRESHOLD) {
        setVirtualScrollTop(el.scrollTop);
        scrollAnchorRef.current = near ? null : anchor;
      }
    });
  }

  const sendPromptRef = useRef(sendInteractivePrompt);
  sendPromptRef.current = sendInteractivePrompt;
  turnsLenRef.current = turns.length;
  const stableSendPrompt = useCallback((p: string) => sendPromptRef.current(p), []);
  const openCanvasRef = useRef(openCanvasFromSnippet);
  openCanvasRef.current = openCanvasFromSnippet;
  const stableOpenCanvas = useCallback(
    (title: string, language: string, content: string) => openCanvasRef.current(title, language, content),
    [],
  );

  function jumpToBottom() {
    const el = runScrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    nearBottomRef.current = true;
    setShowJumpDown(false);
  }

  useEffect(() => {
    onActiveChange?.(hasContent);
  }, [hasContent, onActiveChange]);

  const latestContextTurn = useMemo(() => [...turns].reverse().find(t => t.bin === 'compact' || typeof t.contextTokens === 'number' || t.usage?.contextTokens != null || (t.contextWindowTokens ?? 0) > 0), [turns]);
  const contextInstructionMode = latestContextTurn?.mode;
  const contextInstructionTurnId = latestContextTurn?.id;
  const contextInstructions = useMemo(() => contextInstructionMode === 'engine'
    ? composeSystemPrompt(loadSystemPromptConfig()) ?? '' : '', [contextInstructionMode, contextInstructionTurnId]);

  useEffect(() => {
    if (previousSessionTurnsRef.current === turns) {
      onUsageChange?.(null, 0, false);
      return;
    }
    previousSessionTurnsRef.current = null;
    const latest = latestContextTurn;
    const autoCompacting = turns.some(t => t.status === 'running' && t.contextCompacting);
    const used = latest?.contextTokens ?? latest?.usage?.contextTokens ?? (turns.length ? null : 0);
    const breakdown = used === null ? undefined : estimateContextBreakdown(used, turns, contextInstructions);
    onUsageChange?.(used, latest?.contextWindowTokens ?? 0, compacting || autoCompacting, latest?.modelKey, breakdown);
  }, [turns, latestContextTurn, contextInstructions, compacting, onUsageChange]);

  useEffect(() => {
    if (!exportSignal) return;
    if (!turns.length) return;
    const html = buildStandaloneSessionHtml(chatSessionTitle || 'KOVA Session', turns.map(turn => {
      const parsed = parsedTurn(turn);
      return {
        prompt: turn.prompt, text: parsed.body, thinking: turn.thinking || parsed.thinking,
        toolCalls: turn.toolCalls?.map(call => ({
          name: call.name, summary: call.summary, ok: call.ok, output: call.output, change: call.change,
        })),
        usage: turn.usage,
      };
    }));
    downloadStandaloneHtml(chatSessionTitle || 'kova-session', html);
    emitToast({ category: 'question_permission', title: 'HTML transcript exported' });
  }, [exportSignal]);

  useEffect(() => {
    if (rewindSignal && turns.length && !running) setRewindTurnId(turns[turns.length - 1].id);
  // A slash command selects the latest turn once.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rewindSignal]);

  async function rewindTurn(index: number) {
    const turn = turns[index];
    const sessionId = turn?.sessionId ?? sessionIdRef.current;
    if (!turn || !sessionId || running || undoBusy) return;
    setUndoBusy(true);
    try {
      const events = await invoke<Array<{seq: number; eventType: string}>>('engine_session_events', { sessionId });
      const previous = index === 0 ? 0 : turns[index - 1].endSeq ?? 0;
      const checkpoint = events.find(e => e.eventType === 'turn_checkpoint' && e.seq > previous && e.seq <= (turn.endSeq ?? Infinity));
      if (!checkpoint) throw new Error('No file checkpoint exists for this turn.');
      await invoke('engine_session_rewind_files', { sessionId, targetSeq: checkpoint.seq, repoCwd, rollbackFiles: true, rewindChat: true });
      setTurns(prev => prev.slice(0, index));
      setRewindTurnId(null);
      if (index === 0) setEngineSession(null);
      onRevertPrompt(stripContextHints(turn.prompt));
      emitToast({ category: 'question_permission', title: 'Conversation and tracked files rewound' });
    } catch (reason) {
      emitToast({ category: 'question_permission', title: 'Rewind failed', body: String(reason) });
    } finally { setUndoBusy(false); }
  }

  useEffect(() => {
    if (!undoSignal) return;
    void undoLatestCheckpoint();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undoSignal]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const activeElement = document.activeElement;
      if (document.getElementById('kova-prompt-approval')?.closest('[hidden]')) return;
      if (!isPlainRunShortcut(e)) return;
      if (activeElement?.closest('dialog[open], [aria-modal="true"]')) return;
      if ((pendingApproval || pendingQuestion) && Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"]'))
        .some(dialog => dialog.getClientRects().length > 0)) return;
      if (!pendingApproval && e.key === 'Escape' && activeRunRef.current) {
        e.preventDefault();
        void cancelRun();
        return;
      }
      const editable = Boolean(activeElement?.closest('input, textarea, select, [contenteditable="true"]'));
      if (editable) return;
      if (pendingApproval) {
        const approval = document.getElementById('kova-approval');
        const visible = Boolean(approval?.getClientRects().length && !approval.closest('[hidden]'));
        const scoped = activeElement === document.body || Boolean(approval?.contains(activeElement));
        const action = approvalShortcut(e.key, {
          visible,
          scoped,
          allowAcceptEdits: pendingApproval.allowAcceptEdits,
        });
        if (action) {
          e.preventDefault();
          void respondApproval(action);
        }
        return;
      }
      if (pendingQuestion && e.key >= '1' && e.key <= '5') {
        const question = document.getElementById('kova-agent-question');
        if (!question?.getClientRects().length || (activeElement !== document.body && !question.contains(activeElement))) return;
        const option = pendingQuestion.options[Number(e.key) - 1];
        if (option) {
          e.preventDefault();
          void respondQuestion(option);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingApproval, pendingQuestion]);

  useEffect(() => {
    if (!hasContent || !runScrollRef.current || !nearBottomRef.current) return;
    runScrollRef.current.scrollTop = runScrollRef.current.scrollHeight;
    if (turns.length >= THREAD_VIRTUALIZE_THRESHOLD) {
      setVirtualScrollTop(runScrollRef.current.scrollTop);
      scrollAnchorRef.current = null;
    }
  }, [hasContent, turns]);

  const virtualizingThread = turns.length >= THREAD_VIRTUALIZE_THRESHOLD;
  const heights = useMemo(() => virtualizingThread
    ? turns.map(turn => turnHeightsRef.current.get(turn.id) ?? estimatedTurnHeight(turn)) : null,
  [virtualizingThread, turns, virtualHeightVersion]);
  const virtualWindow = heights
    ? computeVirtualWindow({
      heights,
      scrollTop: virtualScrollTop,
      viewportHeight: virtualViewportHeight,
      gap: virtualGap,
      overscan: THREAD_VIRTUAL_OVERSCAN,
    })
    : null;
  const promptTurns = turns.filter(turn => turn.bin !== 'compact');
  const currentIndex = promptTurns.findIndex(turn => turn.id === currentPrompt);
  const renderedTurnStart = virtualWindow?.start ?? 0;
  const visibleTurns = virtualWindow ? turns.slice(virtualWindow.start, virtualWindow.end) : turns;

  function jumpToPrompt(id: string) {
    const index = turns.findIndex(turn => turn.id === id);
    const el = runScrollRef.current;
    const list = turnsRef.current;
    if (!el || !list || index < 0) return;
    const row = Array.from(list.querySelectorAll<HTMLElement>('[data-turn-id]')).find(node => node.dataset.turnId === id);
    const top = (row ?? list).getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    // Offscreen rows use estimated heights until the existing anchor measurement corrects them.
    const offset = !row && heights ? heights.slice(0, index).reduce((sum, h) => sum + h + virtualGap, 0) : 0;
    nearBottomRef.current = false;
    scrollAnchorRef.current = { id, offset: 8 };
    el.scrollTop = top + offset - 8;
    if (heights) setVirtualScrollTop(el.scrollTop);
    setCurrentPrompt(id);
  }

  useLayoutEffect(() => {
    if (!virtualizingThread) return;
    measureVirtualLayout();
  }, [virtualizingThread, virtualWindow?.start, virtualWindow?.end, turns, measureVirtualLayout]);

  useEffect(() => {
    if (!virtualizingThread) return;
    const scrollEl = runScrollRef.current;
    const turnsEl = turnsRef.current;
    if (!scrollEl) return;
    let frame: number | null = null;
    const scheduleMeasure = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        measureVirtualLayout();
      });
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
    observer?.observe(scrollEl);
    if (turnsEl) observer?.observe(turnsEl);
    window.addEventListener('resize', scheduleMeasure);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [virtualizingThread, measureVirtualLayout]);

  const [fallbackDetails, setFallbackDetails] = useState<Record<string, string>>({});
  const fallbackTurn = [...turns].reverse().find(t => t.fallbackFrom && t.sessionId);
  const fallbackSession = fallbackTurn?.sessionId;
  const fallbackSource = fallbackTurn?.fallbackFrom;
  useEffect(() => {
    if (!fallbackSession || !fallbackSource || !available) return;
    let alive = true;
    void invoke<Array<{ eventType: string; payloadJson: string }>>('engine_session_events', { sessionId: fallbackSession })
      .then(events => {
        for (const event of [...events].reverse()) {
          if (event.eventType !== 'provider_fallback') continue;
          try {
            const data = JSON.parse(event.payloadJson) as { midRun?: boolean; toProvider?: string; toModel?: string; resumedAfterTurn?: number };
            if (alive && data.midRun && data.toProvider && data.toModel && Number.isSafeInteger(data.resumedAfterTurn)) {
              setFallbackDetails(prev => ({ ...prev, [fallbackSession]: `Switched to ${data.toProvider}/${data.toModel} after turn ${data.resumedAfterTurn} · context preserved` }));
              break;
            }
          } catch { /* Ignore malformed historical events. */ }
        }
      }).catch(() => {});
    return () => { alive = false; };
  }, [fallbackSession, fallbackSource, available]);

  if (!hasContent) return null;

  const approvalTarget = document.getElementById('kova-prompt-approval');
  const currentDecision = pendingApproval ?? pendingQuestion;
  const decisionKey = currentDecision ? `${activeRun?.runId}:${currentDecision.callId}` : null;
  const decisionBusy = decisionKey !== null && pendingDecisionKey === decisionKey;
  const decisionFeedback = decisionError && decisionError.key === decisionKey
    ? <p className="kova-run-error kova-decision-error" role="alert">{decisionError.message}</p>
    : null;
  const queue = queuedPrompts?.length ? (
    <ol className="kova-prompt-queue" aria-label="Queued messages">
      {queuedPrompts.map(({ prompt }, index) => (
        <li key={index}>
          <span className="kova-prompt-queue-label">Queued {index + 1}</span>
          {queueEdit?.index === index ? <>
            <input aria-label="Edit queued message" value={queueEdit.text} onChange={e => setQueueEdit({ index, text: e.target.value })} />
            <button type="button" className="kova-run-link" disabled={!queueEdit.text.trim()} onClick={() => {
              setQueuedBySession(prev => ({ ...prev, [queueKey]: prev[queueKey].map((item, i) => i === index ? { ...item, prompt: queueEdit.text.trim() } : item) }));
              setQueueEdit(null);
            }}>Save</button>
            <button type="button" className="kova-run-link" onClick={() => setQueueEdit(null)}>Cancel</button>
          </> : <>
            <span className="kova-prompt-queue-text" title={prompt}>{prompt}</span>
            <button type="button" className="kova-run-link" onClick={() => setQueueEdit({ index, text: prompt })}>Edit</button>
            <button type="button" className="kova-run-link" disabled={!activeRun || activeRun.mode !== 'engine' || !!queuedPrompts[index].images?.length}
              onClick={() => {
                if (!activeRun) return;
                void invoke('engine_run_steer', { runId: activeRun.runId, message: prompt }).then(() =>
                  setQueuedBySession(prev => ({ ...prev, [queueKey]: (prev[queueKey] ?? []).filter((_, i) => i !== index) }))
                ).catch(reason => emitToast({ category: 'question_permission', title: 'Could not send message', body: String(reason) }));
              }}>Send now</button>
          </>}
          <button type="button" className="kova-run-link" aria-label={`Remove queued message ${index + 1}`} onClick={() => {
            setQueueEdit(null);
            setQueuedBySession(previous => ({ ...previous, [queueKey]: previous[queueKey].filter((_, i) => i !== index) }));
          }}>Remove</button>
        </li>
      ))}
    </ol>
  ) : null;
  const approvalCard = pendingApproval ? (
    <div id="kova-approval" key={pendingApproval.callId} className="kova-trust-card kova-approval-card" role="dialog" aria-labelledby="kova-approval-title">
      <div className="kova-approval-copy">
        <strong id="kova-approval-title" className="kova-trust-title">
          {pendingApproval.toolName === 'run_command' ? 'Run command?' : `Allow ${pendingApproval.toolName.replaceAll('_', ' ')}?`}
        </strong>
        {pendingApproval.summary && <p className="kova-trust-desc">{pendingApproval.summary}</p>}
      </div>
      <div className="kova-trust-actions">
        {pendingApproval.allowAcceptEdits && (
          <button type="button" className="kova-trust-btn" disabled={decisionBusy} onClick={() => void respondApproval('accept_edits')}>
            Accept edits (A)
          </button>
        )}
        <button type="button" className="kova-trust-btn" disabled={decisionBusy} onClick={() => void respondApproval('deny')} title="Deny (N)" aria-keyshortcuts="N Escape">
          Deny
        </button>
        <button type="button" className="kova-trust-btn-primary" disabled={decisionBusy} onClick={() => void respondApproval('approve')} title="Allow once (Y)" aria-keyshortcuts="Y">
          Allow once
        </button>
      </div>
      {decisionFeedback}
      {pendingApproval.argsPreview && (
        <details className="kova-approval-args">
          <summary>Tool arguments</summary>
          <pre className="kova-run-log kova-trust-preview" tabIndex={0}>{pendingApproval.argsPreview}</pre>
        </details>
      )}
    </div>
  ) : null;

  const questionCard = !pendingApproval && pendingQuestion ? (
        <div id="kova-agent-question" className="kova-trust-card kova-question-card" role="dialog" aria-label="Agent question">
          <strong className="kova-trust-title">{pendingQuestion.question}</strong>
          {decisionFeedback}
          {pendingQuestion.options.length > 0 && (
            <div className="kova-trust-actions kova-trust-actions--wrap">
              {pendingQuestion.options.map((opt, oi) => (
                <button
                  key={opt}
                  type="button"
                  className="kova-trust-btn"
                  disabled={decisionBusy}
                  onClick={() => void respondQuestion(opt)}
                >
                  {oi + 1}. {opt}
                </button>
              ))}
            </div>
          )}
          <div className="kova-trust-row">
            <input
              type="text"
              className="kova-trust-input"
              aria-label="Custom answer"
              placeholder="Type a custom answer…"
              value={questionDraft}
              onChange={e => setQuestionDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && questionDraft.trim()) {
                  e.preventDefault();
                  void respondQuestion(questionDraft.trim());
                }
              }}
            />
            <button
              type="button"
              className="kova-trust-btn-primary"
              disabled={decisionBusy || !questionDraft.trim()}
              onClick={() => void respondQuestion(questionDraft.trim())}
            >
              Send
            </button>
            <button type="button" className="kova-trust-btn" disabled={decisionBusy} onClick={() => void respondQuestion('')}>
              Skip
            </button>
          </div>
        </div>
  ) : null;

  const todoList = findLatestTodoList(turns);
  const todoDoneCount = todoList ? todoList.filter(item => item.status === 'completed').length : 0;

  return (
    <div className="kova-transcript">
    <section ref={runScrollRef} onScroll={handleRunScroll} className="kova-run" aria-label="Live agent output">
      {interruptedRun && turns.length === 0 && !running && !trustPrompt && (
        <div className="kova-trust-card" role="status" aria-label="Interrupted run">
          <strong className="kova-trust-title">Interrupted run detected</strong>
          <p className="kova-trust-desc">
            {interruptedRun.title || interruptedRun.lastPrompt}
            {interruptedRun.repoCwd.trim()
              ? ` · ${interruptedRun.repoCwd.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop()}`
              : ''}
            {interruptedRun.toolCallsCompleted > 0
              ? ` · ${interruptedRun.toolCallsCompleted} tool calls completed`
              : ''}
          </p>
          <div className="kova-trust-actions">
            <button type="button" className="kova-trust-btn-primary" disabled={resumeBusy} onClick={() => resumeInterruptedRun()}>
              Resume run
            </button>
            <button type="button" className="kova-trust-btn" disabled={resumeBusy} onClick={() => void dismissInterruptedRun()}>
              Dismiss
            </button>
          </div>
        </div>
      )}
      {trustPrompt && (
        <div className="kova-trust-card" role="dialog" aria-label="Trust this folder">
          <strong className="kova-trust-title">Select a working directory</strong>
          <p className="kova-trust-desc">
            Choose a trusted project folder so KOVA can read/edit files and run allowlisted commands.
          </p>
          <div className="kova-trust-row">
            <input
              type="text"
              className="kova-trust-input kova-trust-input--grow"
              aria-label="Folder path to trust"
              placeholder="/path/to/your/project"
              value={trustCandidate}
              disabled={trustBusy}
              onChange={e => setTrustCandidate(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void confirmTrustFolder(); }}
            />
            <button type="button" className="kova-trust-btn" disabled={trustBusy} onClick={() => void browseTrustFolder()}>
              Browse…
            </button>
          </div>
          {trustError && <p className="kova-run-error" role="alert">{trustError}</p>}
          <div className="kova-trust-actions">
            <button type="button" className="kova-trust-btn-primary" disabled={trustBusy || !trustCandidate.trim()} onClick={() => void confirmTrustFolder()}>
              {trustBusy ? 'Trusting…' : 'Yes, trust this folder'}
            </button>
            <button type="button" className="kova-trust-btn" disabled={trustBusy} onClick={() => setTrustPrompt(null)}>
              Not now
            </button>
          </div>
        </div>
      )}
      {imagePreview && <div className="kova-lightbox" role="dialog" aria-modal="true" aria-label="Sent image preview" onClick={() => setImagePreview(null)}
        onKeyDown={e => { if (e.key === 'Escape') setImagePreview(null); }}>
        <div onClick={e => e.stopPropagation()}>
          <img className="kova-lightbox-img" src={`data:${imagePreview.mediaType};base64,${imagePreview.dataBase64}`} alt="Sent attachment" />
          <div>
            <a className="kova-ui-btn" download={`attachment.${imagePreview.mediaType.split('/')[1] || 'png'}`} href={`data:${imagePreview.mediaType};base64,${imagePreview.dataBase64}`}>Download</a>
            <button type="button" className="kova-ui-btn" onClick={() => {
              const bytes = Uint8Array.from(atob(imagePreview.dataBase64), c => c.charCodeAt(0));
              void navigator.clipboard.write([new ClipboardItem({ [imagePreview.mediaType]: new Blob([bytes], { type: imagePreview.mediaType }) })])
                .catch(() => setImageError('Could not copy this image to the clipboard.'));
            }}>Copy image</button>
            <button autoFocus type="button" className="kova-ui-btn" onClick={() => setImagePreview(null)}>Close</button>
          </div>
          {imageError && <p role="alert">{imageError}</p>}
        </div>
      </div>}
      {queue && (approvalTarget ? createPortal(queue, approvalTarget) : queue)}
      {approvalCard && (approvalTarget ? createPortal(approvalCard, approvalTarget) : approvalCard)}
      {questionCard && (approvalTarget ? createPortal(questionCard, approvalTarget) : questionCard)}
      {turns.length > 0 && (
        <div ref={turnsRef} className="kova-turns" data-virtualized={virtualizingThread ? 'true' : undefined}>
          {virtualWindow && virtualWindow.topSpacer > 0 && (
            <div className="kova-turns-spacer" style={{ height: virtualWindow.topSpacer }} aria-hidden="true" />
          )}
          {visibleTurns.map((turn, offset) => {
            const idx = renderedTurnStart + offset;
            const parsed = parsedTurn(turn);
            const currentTool = turn.status === 'running' ? turn.toolCalls?.find(tc => tc.running) : undefined;
            const activeSearch = currentTool?.name === 'run_command' ? searchActivity(currentTool.summary) : null;
            const isLast = idx === turns.length - 1;
            const followUps = isLast && turn.status === 'done' && parsed.body
              ? suggestFollowUps(turn.prompt, parsed.body)
              : [];
            const toolCount = turn.toolCalls?.length ?? 0;
            const haveActivity = Boolean(turn.plan || turn.steeredMessages?.length || toolCount);
            const stepsOpen = expandedThinking[turn.id] ?? (turn.status === 'running' || turn.error === 'Cancelled');
            const elapsed = turn.status === 'running' ? '' : compactRunDuration(turn.durationMs);
            const changes = turn.toolCalls?.flatMap(tool => tool.change ? [{ id: tool.call_id, ...tool.change }] : []) ?? [];
            const changedFileCount = new Set(changes.map(change => change.path)).size;

            return (
              <div key={turn.id} className="kova-turn" data-turn-id={turn.id}>
                {turn.bin !== 'compact' && (
                <div className="kova-msg kova-msg-user">
                  <RunTimestamp timestamp={turn.startedAt} />
                  {editingIdx === idx ? (
                    <div className="kova-inline-edit">
                      <textarea
                        aria-label="Edit prompt"
                        value={editDraft}
                        autoFocus
                        onChange={e => setEditDraft(e.target.value)}
                        onKeyDown={e => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            rerunFromIndex(idx, editDraft);
                          } else if (e.key === 'Escape') {
                            setEditingIdx(null);
                          }
                        }}
                      />
                      <div className="kova-inline-edit-actions">
                        <button type="button" className="kova-ui-btn" onClick={() => setEditingIdx(null)}>
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="kova-ui-btn"
                          disabled={!editDraft.trim()}
                          onClick={() => rerunFromIndex(idx, editDraft)}
                        >
                          Save &amp; Send
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="kova-msg-bubble">
                        {turn.images && turn.images.length > 0 ? (
                          turn.images.map((img, i) => (
                            <button type="button" key={`img-${i}`} className="kova-msg-thumb-btn" onClick={() => { setImageError(''); setImagePreview(img); }}>
                              <img className="kova-msg-thumb" src={`data:${img.mediaType};base64,${img.dataBase64}`} alt={`Preview image ${i + 1}`} />
                            </button>
                          ))
                        ) : null}
                        <p className="kova-msg-text">{stripContextHints(turn.prompt)}</p>
                      </div>
                      <MessageActions
                        targetKey={`${turn.id}-u`}
                        copiedKey={copiedKey}
                        onCopy={() => copyText(`${turn.id}-u`, stripContextHints(turn.prompt))}
                        onEdit={() => { setEditingIdx(idx); setEditDraft(stripContextHints(turn.prompt)); }}
                        onFork={() => onForkPrompt(stripContextHints(turn.prompt), turns.slice(0, idx), turn.sessionId ?? null, idx > 0 ? turns[idx - 1].endSeq ?? null : null)}
                        onRevert={() => revertTo(idx)}
                      />
                    </>
                  )}
                </div>
                )}

                {turn.fallbackFrom && <p className="kova-run-metric" role="status">
                  {turn.sessionId && fallbackDetails[turn.sessionId] || `Switched from ${turn.fallbackFrom}`}
                </p>}

                {turn.error && (() => {
                  const targetSection = settingsSectionForError(turn.error);
                  const isWebSearchBlocked =
                    turn.error.includes('Live web search was rate-limited') ||
                    turn.error.includes('Brave Search, Exa, or Tavily');
                  return (
                    <div className="kova-run-error" role="alert">
                      <p>{turn.error}</p>
                      <div className="kova-run-recovery">
                        {!running && (
                          <button type="button" className="kova-run-link" onClick={() => rerunFromIndex(idx, turn.prompt)}>Retry</button>
                        )}
                        {(turn.error.includes('not trusted') || turn.error.includes('Trusted repos')) && (
                          <button type="button" className="kova-run-link" onClick={() => void pickFolderAndRetry(turn.prompt)}>Choose folder…</button>
                        )}
                        {isWebSearchBlocked && onOpenConnectors && (
                          <button type="button" className="kova-run-link" onClick={onOpenConnectors}>Set up search connector</button>
                        )}
                        {targetSection && (
                          <button type="button" className="kova-run-link" onClick={() => onOpenSettings(targetSection)}>Open Settings</button>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {turn.bin === 'compact' ? (
                  <div className="kova-compact-block" role="status">
                    <div className="kova-compact-divider">
                      <span className="kova-compact-pill">
                        {turn.compactStats ? `Conversation compacted · ${turn.compactStats}` : 'Conversation compacted'}
                      </span>
                    </div>
                    {parsed.body && (
                      <details className="kova-compact-summary">
                        <summary>View compaction summary</summary>
                        <MarkdownOutput text={parsed.body} />
                      </details>
                    )}
                  </div>
                ) : (parsed.body || haveActivity || turn.status === 'running' || Boolean(turn.contextCompactions)) && (
                  <div className="kova-msg kova-msg-ai" data-running={turn.status === 'running' ? 'true' : undefined}>
                    <div className="kova-ai-row">
                      <RunTimestamp timestamp={turn.status !== 'running' ? completedAt(turn.startedAt, turn.durationMs) : undefined} />
                      <span className="kova-ai-gutter" aria-hidden="true">
                        <img src={kovaLogo} alt="" width={20} height={20} />
                      </span>
                      <div className="kova-ai-body">
                        {turn.contextCompacting ? <span className="kova-memory-pill" role="status">Compacting context…</span>
                          : turn.compactionSummary ? <details className="kova-compact-summary">
                            <summary>Context compacted</summary>
                            <p>{turn.compactionSummary}</p>
                          </details> : turn.contextCompactions ? <span className="kova-memory-pill">Context compacted</span> : null}
                        {turn.toolCalls?.some(tc => tc.ok && !tc.running && (tc.name === 'memory_save' || tc.name === 'memory_note_save')) && (
                          <button type="button" className="kova-memory-pill" onClick={() => onOpenMemory?.()}>
                            <Icon name="sparkle" size={12} />
                            <span>Updated memory</span>
                          </button>
                        )}
                        {todoList && todoList.length > 0 && idx === turns.length - 1 && (
                          <div className="kova-todo-card">
                            <button
                              type="button"
                              className="kova-steps-toggle"
                              aria-expanded={expandedTodoList}
                              onClick={() => setExpandedTodoList(prev => !prev)}
                            >
                              <Icon name="chevron-down" size={13} />
                              <span>Todo checklist ({todoDoneCount}/{todoList.length} done)</span>
                            </button>
                            {expandedTodoList && (
                              <div className="kova-todo-list">
                                {todoList.map(item => {
                                  const icon = item.status === 'completed' ? 'check-circle' : item.status === 'in_progress' ? 'activity' : 'list';
                                  return (
                                    <div key={item.id} className={`kova-todo-item kova-todo-item--${item.status}`}>
                                      <Icon name={icon} size={14} />
                                      <span className={item.status === 'completed' ? 'kova-todo-item--done' : undefined}>{item.content}</span>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                        {haveActivity && (
                          <div className="kova-steps">
                            <button
                              type="button"
                              className="kova-steps-toggle"
                              aria-expanded={stepsOpen}
                              onClick={() => setExpandedThinking(prev => ({ ...prev, [turn.id]: !stepsOpen }))}
                            >
                              <Icon name="chevron-down" size={13} />
                              <span>
                                {toolCount ? (() => {
                                  const segs = summarizeTurnToolSegments(turn.toolCalls);
                                  if (segs.length === 0) return `${toolCount} tool ${toolCount === 1 ? 'call' : 'calls'}`;
                                  return segs.map((seg, i) => (
                                    <span key={`${seg.verb}-${i}`}>
                                      {i > 0 && ' · '}
                                      {seg.verb}
                                      {seg.count && <> <strong>{seg.count}</strong></>}
                                      {seg.detail && <> ({seg.detail})</>}
                                    </span>
                                  ));
                                })() : 'Activity'}
                              </span>
                              {elapsed && <span aria-label={`Worked for ${elapsed}`} className="kova-steps-duration">{elapsed}</span>}
                            </button>
                            {stepsOpen && (
                              <div className="kova-steps-body">
                                {turn.steeredMessages && turn.steeredMessages.length > 0 && (
                                  <div className="kova-steered-list">
                                    {turn.steeredMessages.map((msg, si) => (
                                      <div key={si} className="kova-steered-chip">
                                        <strong>Steered:</strong> {msg}
                                      </div>
                                    ))}
                                  </div>
                                )}
                                {turn.plan && <div><strong>Plan</strong><div>{turn.plan}</div></div>}
                                {turn.toolCalls?.map(tc => {
                                  const query = tc.name === 'run_command' ? searchActivity(tc.summary) : null;
                                  const { label, icon } = toolActivityLabel({ name: tc.name, running: tc.running, changed: Boolean(tc.change) }, query !== null);
                                  const display = query ?? (tc.change ? tc.change.path.split(/[\\/]/).pop() : tc.summary);
                                  const state = tc.running ? 'Running' : tc.ok ? 'Completed' : 'Failed';
                                  const expanded = openToolCalls[tc.call_id] ?? (tc.running && Boolean(tc.output?.trim()));
                                  const duration = formatToolDuration(tc.duration_ms);
                                  const lang = detectToolLanguage(tc.name, tc.change?.path ?? tc.summary);
                                  return (
                                    <details
                                      className="kova-activity-item"
                                      key={tc.call_id}
                                      data-state={state.toLowerCase()}
                                      open={expanded}
                                      onToggle={e => {
                                        const isOpen = (e.currentTarget as HTMLDetailsElement).open;
                                        setOpenToolCalls(prev => (prev[tc.call_id] === isOpen ? prev : { ...prev, [tc.call_id]: isOpen }));
                                      }}
                                    >
                                      <summary>
                                        <Icon name={icon} size={15} strokeWidth={1.55} />
                                        <span>{label}</span>
                                        {lang && <LanguageLogo code={lang.code} label={lang.label} />}
                                        {display && display !== tc.name && <span title={tc.change?.path ?? display} className={tc.change ? 'kova-activity-file' : 'kova-activity-text'}>{display}</span>}
                                        {tc.change && <><b className="change-added">+{tc.change.added}</b><b className="change-removed">−{tc.change.removed}</b></>}
                                        {duration && <span className="kova-activity-duration">{duration}</span>}
                                        <span className="kova-activity-state" role="img" aria-label={state} title={state}>
                                          <Icon name={tc.running ? 'activity' : tc.ok ? 'check' : 'close'} size={15} />
                                        </span>
                                      </summary>
                                      {!expanded ? null : tc.change?.diff ? (
                                        <div className="kova-diff-more">Diff shown below in Written code changes.</div>
                                      ) : tc.output ? (
                                        <div>
                                          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 4 }}>
                                            <button
                                              type="button"
                                              className="kova-msg-act"
                                              aria-label="Copy output" title="Copy output"
                                              onClick={() => {
                                                const notify = (title: string) => emitToast({ category: 'question_permission', title, body: tc.name });
                                                if (!navigator.clipboard) { notify('Could not copy output'); return; }
                                                void navigator.clipboard.writeText(tc.output).then(
                                                  () => notify('Copied output'), () => notify('Could not copy output'),
                                                );
                                              }}
                                            >
                                              <ActionGlyph kind="copy" />
                                            </button>
                                          </div>
                                          {(tc.name === 'spawn_subagent' || tc.name === 'subagent_status') && <SubagentSummary output={tc.output} />}
                                          <ToolOutput output={tc.output} running={tc.running} />
                                        </div>
                                      ) : <p className="kova-activity-note">{tc.running ? 'Running…' : 'No output recorded.'}</p>}
                                    </details>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                        {turn.status === 'running' && (turn.retryState || turn.retryNotice) && (
                          <RetryStatusBanner retry={turn.retryState} fallbackNotice={turn.retryNotice} />
                        )}
                        {turn.status === 'running' && !turn.contextCompacting && !(turn.retryState || turn.retryNotice) && !currentDecision && !parsed.body && (
                          <KovaThinking
                            startedAt={turn.startedAt}
                            activity={(() => {
                              if (typeof turn.activity === 'string' && turn.activity.trim().length > 0) {
                                return turn.activity;
                              }
                              if (activeSearch) return `Searching ${activeSearch}`;
                              return describeLiveActivity(turn.toolCalls);
                            })()}
                            activityTool={turn.activity?.trim() ? undefined : activeSearch ? 'search_text' : currentTool?.name}
                            label={turn.toolCalls && turn.toolCalls.length > 0
                              ? turn.toolCalls[turn.toolCalls.length - 1].name
                              : (turn.bin || undefined)}
                          />
                        )}
                        {parsed.body && (
                          <div className="kova-run-panel">
                            <MarkdownOutput
                              text={parsed.body}
                              onPrompt={stableSendPrompt}
                              onOpenCanvas={onOpenKit ? stableOpenCanvas : undefined}
                            />
                            {turn.status !== 'running' && (() => {
                              const blocks = extractCodeBlocks(parsed.body);
                              if (blocks.length < 2) return null;
                              return (
                                <div style={{ marginTop: 6 }}>
                                  <button
                                    type="button"
                                    className="kova-run-link"
                                    onClick={() => {
                                      const joined = blocks.map(b => b.code).join('\n\n');
                                      void navigator.clipboard?.writeText(joined).catch(() => {});
                                      emitToast({
                                        category: 'question_permission',
                                        title: 'Copied code',
                                        body: `Copied ${blocks.length} code block(s)`,
                                      });
                                    }}
                                  >
                                    Copy code ({blocks.length})
                                  </button>
                                </div>
                              );
                            })()}
                          </div>
                        )}
                        {turn.status === 'running' && !turn.contextCompacting && !(turn.retryState || turn.retryNotice) && !currentDecision && parsed.body && (
                          <KovaThinking
                            compact
                            startedAt={turn.startedAt}
                            label={turn.toolCalls && turn.toolCalls.length > 0
                              ? turn.toolCalls[turn.toolCalls.length - 1].name
                              : undefined}
                          />
                        )}
                        {(() => {
                          const turnKits = kitsEnabled && turn.status === 'done' ? extractKitsFromOutput(parsed.body || turn.output, turn.id, turn.prompt) : [];
                          if (turnKits.length === 0) return null;
                          return (
                            <div className="kova-kit-cards" aria-label="Generated Kits">
                              {turnKits.map(kit => (
                                <button
                                  key={kit.id}
                                  type="button"
                                  className="kova-kit-card"
                                  onClick={() => onOpenKit?.(kit)}
                                >
                                  <span className="kova-kit-card-left">
                                    <span className="kits-kind-pill">{kitKindLabel(kit.kind, kit.language)}</span>
                                    <span className="kova-kit-card-copy">
                                      <span className="kova-kit-card-title">{kit.title}</span>
                                      <span className="kova-kit-card-meta">v{kit.version} · {kit.content.split('\n').length} lines</span>
                                    </span>
                                  </span>
                                  <span className="kova-kit-card-cta">Open Kit ›</span>
                                </button>
                              ))}
                            </div>
                          );
                        })()}
                        {turn.status === 'done' && !running && turn.permissionMode === 'plan' && turn.id === turns[turns.length - 1]?.id && (
                          <div className="kova-trust-card kova-plan-approval" role="region" aria-label="Approve plan">
                            <strong className="kova-trust-title">Plan ready</strong>
                            <div className="kova-trust-actions">
                              <button
                                type="button"
                                className="kova-trust-btn-primary"
                                onClick={() => approvePlanAndRun('accept_edits')}
                              >
                                Approve &amp; execute
                              </button>
                              <button
                                type="button"
                                className="kova-trust-btn"
                                onClick={() => approvePlanAndRun('bypass')}
                              >
                                Approve &amp; run (Bypass)
                              </button>
                            </div>
                          </div>
                        )}
                        {turn.status !== 'running' && changedFileCount > 0 && (
                          <div className="kova-file-changes">
                            <button type="button" className="kova-run-link" onClick={() => {
                              const first = changes.find(change => change.diff);
                              if (first) onOpenFileChange(first);
                              else onOpenChanges?.();
                            }}><Icon name="folder" size={15} /> Edited {changedFileCount} {changedFileCount === 1 ? 'file' : 'files'}</button>
                            <div className="kova-file-actions">
                              {available && !running && turn.mode === 'engine' && (rewindTurnId === turn.id ? <>
                                <span>Overwrite and stage tracked files and remove this and later chat turns? Untracked files may remain. Save local edits first.</span>
                                <button type="button" className="kova-run-link" disabled={undoBusy} onClick={() => void rewindTurn(turns.findIndex(t => t.id === turn.id))}>Confirm rewind</button>
                                <button type="button" className="kova-run-link" disabled={undoBusy} onClick={() => setRewindTurnId(null)}>Cancel</button>
                              </> : <button type="button" className="kova-run-link" onClick={() => setRewindTurnId(turn.id)}>Rewind turn</button>)}
                              {available && !running && (
                                undoTurnId === turn.id ? (
                                  <>
                                    <button type="button" className="kova-run-link" disabled={undoBusy} onClick={() => void undoLatestCheckpoint()}>
                                      {undoBusy ? 'Reverting…' : 'Confirm undo'}
                                    </button>
                                    <button type="button" className="kova-run-link" disabled={undoBusy} onClick={() => setUndoTurnId(null)}>Cancel</button>
                                  </>
                                ) : (
                                  <button type="button" className="kova-run-link" onClick={() => setUndoTurnId(turn.id)}>Undo edits</button>
                                )
                              )}
                              {onOpenChanges && (
                                <button type="button" className="kova-run-link kova-open-changes" onClick={() => onOpenChanges()}>Open in Changes</button>
                              )}
                            </div>
                          </div>
                        )}
                        {parsed.body && (() => {
                          const metrics = buildRunFooterMetrics({
                            status: turn.status,
                            usage: turn.usage,
                            durationMs: turn.durationMs,
                            tokensPerSec: turn.tokensPerSec,
                            maxTokensBudget: turn.maxTokensBudget ?? DEFAULT_MAX_TOKENS_BUDGET,
                            fallbackFrom: turn.fallbackFrom,
                          });
                          return (
                            <MessageActions
                              targetKey={`${turn.id}-a`}
                              copiedKey={copiedKey}
                              onCopy={() => copyText(`${turn.id}-a`, parsed.body)}
                              onRegen={() => rerunFromIndex(idx, turn.prompt)}
                              onFork={() => onForkPrompt(stripContextHints(turn.prompt), turns.slice(0, idx), turn.sessionId ?? null, idx > 0 ? turns[idx - 1].endSeq ?? null : null)}
                              onRevert={() => revertTo(idx)}
                              meta={<RunFooterBadge metrics={metrics} />}
                            />
                          );
                        })()}
                        {followUps.length > 0 && (
                          <div className="kova-followups" aria-label="Follow-up suggestions">
                            {followUps.map(label => (
                              <button
                                key={label}
                                type="button"
                                className="kova-followup-chip"
                                onClick={() => sendInteractivePrompt(label)}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {virtualWindow && virtualWindow.bottomSpacer > 0 && (
            <div className="kova-turns-spacer" style={{ height: virtualWindow.bottomSpacer }} aria-hidden="true" />
          )}
        </div>
      )}
      {compacting && (
        <div className="kova-compact-block kova-compact-live" role="status" aria-live="polite">
          <div className="kova-compact-divider">
            <span className="kova-compact-pill kova-compact-pill--active">
              <span className="kova-compact-dot" aria-hidden="true" />
              Compacting conversation…
            </span>
          </div>
        </div>
      )}
      {showJumpDown && (
        <button type="button" className="kova-jump-bottom" onClick={jumpToBottom} aria-label="Scroll to latest message">
          ↓ Latest
        </button>
      )}
      {undoPreview && <CheckpointRestoreDialog id={undoPreview.id} repoCwd={undoPreview.repoCwd}
        onCancel={() => setUndoPreview(null)} onConfirm={() => void confirmUndoCheckpoint()} />}
    </section>
    {promptTurns.length > 0 && <PromptRail key={chatSessionId} turns={promptTurns}
      current={currentIndex < 0 ? currentPrompt ? 0 : promptTurns.length - 1 : currentIndex}
      onJump={jumpToPrompt} />}
    </div>
  );
}

export default memo(KovaWorkRun);
