import AgentCodeTools from './AgentCodeTools';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { Icon } from './screens/work-icons';
import { useVisibilityPoll } from './hooks/useVisibilityPoll';
import { modelContextWindow } from './engineRouting';
import { MiniPipIcon, PanelRightIcon } from './KovaWorkbench';
import { formatCompactUsage, type WorkbenchWidthMode } from './workbenchLogic';
import { TRUSTED_REPOS_CHANGED_EVENT } from './pickFolder';
import { RELAY_MAX_BODY } from './relayChat';
import type { ReportTask } from './reportTasks';
import {
  cancelAllRuns,
  clearMemories,
  evictMcpPool,
  getEngineDoctorReport,
  getRuntimeHealth,
  getSandboxStatus,
  getSessionStats,
  listBgProcs,
  listMemories,
  pruneCheckpoints,
  resetAllBreakers,
  stopAllBgProcs,
  type BgProcSummary,
  type MemoryEntrySummary,
  type RuntimeHealth,
  type SandboxStatus,
  type SessionStatsSummary,
} from './engineRuntimeIpc';
import { formatSessionChainBadge, parseSessionStats } from './enginePanelLogic';
import { formatSandboxLabel, summarizeRuntimeHealth } from './runtimeStatusLogic';
import './kova-status-panel.css';
import './kova-workbench.css';

type CacheStats = {
  cacheDir: string;
  files: number;
  bytes: number;
};

type RelayStatus = {
  running: boolean;
  host: string;
  port: number;
  rooms: number;
  totalMessages: number;
};

type EventStreamStatus = {
  running: boolean;
  port: number;
  subscribers: number;
  buffered: number;
  droppedEvents: number;
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function pathBasename(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) {
    const k = tokens / 1000;
    return `${k < 10 ? k.toFixed(1) : Math.round(k)}k`;
  }
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

export function computeContextUsage(
  usedTokens: number,
  maxTokens: number,
  draftBytes: number,
): {
  used: number;
  max: number;
  pct: number;
  ringPct: number;
  tone: 'ok' | 'warn' | 'danger';
  compactLabel: string;
  detailLabel: string;
} {
  const safeMax = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 250_000;
  const safeUsed = Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : 0;
  if (safeUsed > 0) {
    const pct = Math.min(100, Math.round((safeUsed / safeMax) * 100));
    const ringPct = Math.max(3, pct);
    const tone: 'ok' | 'warn' | 'danger' = pct >= 85 ? 'danger' : pct >= 60 ? 'warn' : 'ok';
    return {
      used: safeUsed,
      max: safeMax,
      pct,
      ringPct,
      tone,
      compactLabel: `${formatCompactTokens(safeUsed)} · ${pct}%`,
      detailLabel: `${formatCompactTokens(safeUsed)} / ${formatCompactTokens(safeMax)} tok`,
    };
  }
  const safeDraft = Number.isFinite(draftBytes) && draftBytes > 0 ? draftBytes : 0;
  const draftPct = Math.min(100, Math.round((safeDraft / RELAY_MAX_BODY) * 100));
  const ringPct = safeDraft > 0 ? Math.max(3, draftPct) : 0;
  return {
    used: 0,
    max: safeMax,
    pct: draftPct,
    ringPct,
    tone: 'ok',
    compactLabel: safeDraft > 0 ? formatBytes(safeDraft) : '0%',
    detailLabel: `${formatBytes(safeDraft)} / 8 KB draft`,
  };
}

/** Circular context-window ring gauge matching desktop agent inspector aesthetics. */
function UsageRing({ pct, tone }: { pct: number; tone: 'ok' | 'warn' | 'danger' }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, pct));
  const offset = c - (clamped / 100) * c;
  const strokeColor = tone === 'danger' ? '#ef4444' : tone === 'warn' ? '#f59e0b' : '#22c55e';
  return (
    <svg className="ksp-ring" data-tone={tone} width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
      <circle className="ksp-ring-track" cx="8" cy="8" r={r} fill="none" strokeWidth="1.9" />
      <circle
        className="ksp-ring-fill"
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke={strokeColor}
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={offset}
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

export default function KovaStatusPanel({
  workspace,
  engineProvider,
  engineModel,
  workspaceId,
  draft,
  modelName,
  runMode = 'engine',
  cliProviderId = 'claude-sub',
  onRunModeChange,
  onCliProviderChange,
  tasks,
  workbenchOpen,
  workbenchWidth,
  onToggleWorkbench,
  onOpenSettings,
  onOpenExtensions,
  sessionId,
  sessionUsage,
  onOpenMemory,
}: {
  workspace: 'company' | 'personal';
  engineProvider: string;
  engineModel: string;
  workspaceId: string;
  draft: string;
  modelName: string;
  runMode?: 'engine' | 'cli';
  cliProviderId?: string;
  onRunModeChange?: (mode: 'engine' | 'cli') => void;
  onCliProviderChange?: (providerId: string) => void;
  tasks: ReportTask[] | null;
  workbenchOpen: boolean;
  workbenchWidth: WorkbenchWidthMode;
  onToggleWorkbench: () => void;
  onOpenSettings: () => void;
  onOpenExtensions?: () => void;
  sessionId?: string | null;
  sessionUsage?: { used: number; max: number };
  onOpenMemory?: () => void;
}) {
  const available = isTauri();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [popover, setPopover] = useState<'none' | 'context' | 'mcp'>('none');
  const open = popover === 'context';
  const mcpOpen = popover === 'mcp';
  const [sectionsOpen, setSectionsOpen] = useState({
    session: true,
    context: true,
    extensions: true,
    progress: true,
    runtime: true,
    memories: false,
    folder: true,
  });
  const [cache, setCache] = useState<CacheStats | null>(null);
  const [relay, setRelay] = useState<RelayStatus | null>(null);
  const [stream, setStream] = useState<EventStreamStatus | null>(null);
  const [skillDraftCount, setSkillDraftCount] = useState<number | null>(null);
  const [mcpCounts, setMcpCounts] = useState<{ total: number; enabled: number } | null>(null);
  const [bundleCounts, setBundleCounts] = useState<{ plugins: number; skills: number } | null>(null);
  const [runtimeHealth, setRuntimeHealth] = useState<RuntimeHealth | null>(null);
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus | null>(null);
  const [bgProcs, setBgProcs] = useState<BgProcSummary[]>([]);
  const [memories, setMemories] = useState<MemoryEntrySummary[]>([]);
  const [runtimeNotice, setRuntimeNotice] = useState('');
  const [sessionStats, setSessionStats] = useState<SessionStatsSummary | null>(null);
  const [sessionStatsError, setSessionStatsError] = useState('');
  const [sessionStatsLoading, setSessionStatsLoading] = useState(false);
  const sessionStatsSeqRef = useRef(0);
  const [trustedRoot, setTrustedRoot] = useState('');
  const [statusErr, setStatusErr] = useState('');
  const [loading, setLoading] = useState(available);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadLiveStatus = useCallback(async (): Promise<boolean> => {
    if (!available) return true;
    const [cacheRes, relayRes, streamRes, skillsRes, mcpRes, bundlesRes, reposRes, healthRes, sandboxRes, bgRes, memRes] = await Promise.allSettled([
      invoke<CacheStats>('ox_cache_stats'),
      invoke<RelayStatus>('relay_status'),
      invoke<EventStreamStatus>('event_stream_status'),
      invoke<unknown[]>('skills_suggest_from_reflections'),
      invoke<Array<{ enabled?: boolean }>>('mcp_server_list'),
      invoke<Array<{ kind?: string; enabled?: boolean }>>('plugin_bundle_list'),
      invoke<string[]>('harness_trusted_repos_list'),
      getRuntimeHealth(),
      getSandboxStatus(),
      listBgProcs(),
      listMemories(workspace, 20),
    ]);
    if (!mountedRef.current) return true;
    let failures = 0;
    if (cacheRes.status === 'fulfilled') setCache(cacheRes.value); else failures += 1;
    if (relayRes.status === 'fulfilled') setRelay(relayRes.value); else failures += 1;
    if (streamRes.status === 'fulfilled') setStream(streamRes.value); else failures += 1;
    if (skillsRes.status === 'fulfilled' && Array.isArray(skillsRes.value)) {
      setSkillDraftCount(skillsRes.value.length);
    } else failures += 1;
    if (mcpRes.status === 'fulfilled' && Array.isArray(mcpRes.value)) {
      setMcpCounts({
        total: mcpRes.value.length,
        enabled: mcpRes.value.filter(s => s.enabled !== false).length,
      });
    } else failures += 1;
    if (bundlesRes.status === 'fulfilled' && Array.isArray(bundlesRes.value)) {
      const enabled = bundlesRes.value.filter(b => b.enabled !== false);
      setBundleCounts({
        plugins: enabled.filter(b => b.kind === 'plugin').length,
        skills: enabled.filter(b => b.kind === 'skill').length,
      });
    } else failures += 1;
    if (reposRes.status === 'fulfilled' && Array.isArray(reposRes.value)) {
      setTrustedRoot(reposRes.value[0] ?? '');
    } else failures += 1;
    if (healthRes.status === 'fulfilled') setRuntimeHealth(healthRes.value);
    if (sandboxRes.status === 'fulfilled') setSandboxStatus(sandboxRes.value);
    if (bgRes.status === 'fulfilled' && Array.isArray(bgRes.value)) setBgProcs(bgRes.value);
    if (memRes.status === 'fulfilled' && Array.isArray(memRes.value)) setMemories(memRes.value);
    setStatusErr(failures > 0 ? `${failures} status check${failures === 1 ? '' : 's'} unavailable` : '');
    setLoading(false);
    return failures < 7;
  }, [available]);

  const loadSessionStats = useCallback(async () => {
    const seq = ++sessionStatsSeqRef.current;
    if (!available || !sessionId) {
      setSessionStats(null);
      setSessionStatsError('');
      setSessionStatsLoading(false);
      return;
    }
    setSessionStatsLoading(true);
    setSessionStatsError('');
    try {
      const raw = await getSessionStats(sessionId);
      if (seq !== sessionStatsSeqRef.current) return;
      setSessionStats(parseSessionStats(raw));
    } catch (reason) {
      if (seq !== sessionStatsSeqRef.current) return;
      setSessionStats(null);
      setSessionStatsError(String(reason));
    } finally {
      if (seq === sessionStatsSeqRef.current) setSessionStatsLoading(false);
    }
  }, [available, sessionId]);

  useEffect(() => {
    if (!open || !available || !sessionId) return;
    void loadSessionStats();
    return () => { sessionStatsSeqRef.current += 1; };
  }, [open, available, sessionId, loadSessionStats]);

  useVisibilityPoll(loadLiveStatus, {
    intervalMs: 15_000,
    maxBackoffMs: 120_000,
    enabled: available,
    immediate: true,
  });

  useEffect(() => {
    if (!available) return;
    const onReposChanged = () => { void loadLiveStatus(); };
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, onReposChanged);
    return () => {
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, onReposChanged);
    };
  }, [available, loadLiveStatus]);

  const draftBytes = useMemo(() => utf8Bytes(draft), [draft]);
  const modelCtx = useMemo(
    () => modelContextWindow(runMode === 'cli' ? modelName : (engineModel || modelName), runMode === 'cli' ? cliProviderId : engineProvider),
    [runMode, modelName, engineModel, cliProviderId, engineProvider],
  );
  const ctxUsage = useMemo(
    () => computeContextUsage(sessionUsage?.used ?? 0, modelCtx, draftBytes),
    [sessionUsage?.used, modelCtx, draftBytes],
  );
  const draftPct = ctxUsage.pct;
  const draftTone = ctxUsage.tone;

  const taskStats = useMemo(() => {
    if (!tasks || tasks.length === 0) return null;
    const done = tasks.filter(t => t.status === 'done').length;
    const openCount = tasks.length - done;
    return { total: tasks.length, done, openCount, pct: Math.round((done / tasks.length) * 100) };
  }, [tasks]);

  const liveOnline = Boolean(available && (relay?.running || stream?.running));
  const mcpLiveCount = mcpCounts?.enabled ?? 0;
  const pluginLiveCount = bundleCounts?.plugins ?? 0;
  const skillsLiveLabel = !available
    ? 'Desktop only'
    : loading
      ? 'Checking'
      : `${(bundleCounts?.skills ?? 0) > 0 ? `${bundleCounts!.skills} active · ` : ''}${skillDraftCount ?? 0} draft${(skillDraftCount ?? 0) === 1 ? '' : 's'}`;

  const chainBadge = formatSessionChainBadge(sessionStats);

  function toggleSection(key: 'session' | 'context' | 'extensions' | 'progress' | 'runtime' | 'memories' | 'folder') {
    setSectionsOpen(prev => ({ ...prev, [key]: !prev[key] }));
  }

  return (
    <div className="kova-top-tools" data-shifted={workbenchOpen ? workbenchWidth : undefined}>
      <button
        type="button"
        className="kova-tool-usage"
        aria-expanded={open}
        aria-controls="kova-session-box"
        title="Context, plugins, skills & MCP"
        onClick={() => setPopover(p => (p === 'context' ? 'none' : 'context'))}
      >
        <UsageRing pct={ctxUsage.ringPct} tone={draftTone} />
        <span>{ctxUsage.compactLabel}</span>
      </button>
      <button
        type="button"
        className="kova-tool-icon"
        aria-label="MCP connections"
        title="MCP connections"
        aria-expanded={mcpOpen}
        aria-controls="kova-mcp-box"
        aria-pressed={mcpOpen}
        onClick={() => setPopover(p => (p === 'mcp' ? 'none' : 'mcp'))}
      >
        <MiniPipIcon size={15} />
      </button>
      <button
        type="button"
        className="kova-tool-icon"
        aria-label={workbenchOpen ? 'Hide right workbench' : 'Open right workbench'}
        title={workbenchOpen ? 'Hide right panel' : 'Open / widen right panel (Browser, Terminal, Computer)'}
        aria-pressed={workbenchOpen}
        onClick={onToggleWorkbench}
      >
        <PanelRightIcon size={15} filled={workbenchOpen} />
      </button>

      {mcpOpen && (
        <aside className="ksp ksp-mcp" id="kova-mcp-box" aria-label="MCP connections">
          <div className="ksp-head">
            <MiniPipIcon size={13} />
            <span className="ksp-head-title">MCP connections</span>
            <span className="ksp-head-chip" data-live={available && mcpLiveCount > 0 ? 'true' : undefined}>
              {available ? `${mcpLiveCount} active` : 'Preview'}
            </span>
          </div>
          <div className="ksp-body">
            <div className="ksp-group" data-open="true">
              <div className="ksp-group-body ksp-mcp-body">
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="branch" size={11} strokeWidth={1.65} />
                    <span>MCP servers</span>
                  </span>
                  <span className="ksp-status" data-state={available && mcpLiveCount > 0 ? 'live' : 'off'}>
                    <i aria-hidden="true" />
                    <span>{!available ? 'Desktop only' : mcpLiveCount > 0 ? `${mcpLiveCount}/${mcpCounts?.total ?? mcpLiveCount} enabled` : '0 enabled'}</span>
                  </span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="cube" size={11} strokeWidth={1.65} />
                    <span>Plugins</span>
                  </span>
                  <span className="ksp-status" data-state={available && pluginLiveCount > 0 ? 'live' : 'off'}>
                    <i aria-hidden="true" />
                    <span>{!available ? 'Desktop only' : pluginLiveCount > 0 ? `${pluginLiveCount} enabled` : '0 enabled'}</span>
                  </span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="sparkle" size={11} strokeWidth={1.65} />
                    <span>Skills</span>
                  </span>
                  <span className="ksp-row-val">{skillsLiveLabel}</span>
                </div>
                <p className="ksp-mcp-note">
                  {statusErr
                    ? statusErr
                    : available
                      ? 'Enabled MCP servers, plugins & skills bind automatically into Kova Work prompts.'
                      : 'Open the desktop app to manage MCP servers, plugins & skills.'}
                </p>
              </div>
            </div>
            <button type="button" className="ksp-toggle-side" onClick={() => { setPopover('none'); (onOpenExtensions ?? onOpenSettings)(); }}>
              <span>Manage Extensions</span>
              <Icon name="gear" size={11} strokeWidth={1.7} />
            </button>
          </div>
        </aside>
      )}

      {open && (
        <aside className="ksp" data-open="true" aria-label="Session inspector">
          <div className="ksp-head">
            <UsageRing pct={ctxUsage.ringPct} tone={draftTone} />
            <span className="ksp-head-title">Context</span>
            <span className="ksp-head-pct" data-tone={draftTone}>{draftPct}%</span>
            <span className="ksp-head-chip" data-live={liveOnline ? 'true' : undefined}>
              {available ? 'Desktop' : 'Preview'}
            </span>
          </div>

          <div className="ksp-body" id="kova-session-box">
          {/* Session stats & hash-chain integrity */}
          <div className="ksp-group" data-open={sectionsOpen.session ? 'true' : 'false'}>
            <button
              type="button"
              className="ksp-group-head"
              aria-expanded={sectionsOpen.session}
              onClick={() => toggleSection('session')}
            >
              <Icon name="list" size={11} strokeWidth={1.7} />
              <span>Session</span>
              <span className="ksp-group-meta" data-state={sessionId ? chainBadge.state : undefined}>
                {!sessionId ? '—' : sessionStats ? chainBadge.label : sessionStatsError ? 'Error' : 'Loading'}
              </span>
              <Icon name="chevron-down" size={10} strokeWidth={2} className="ksp-chevron" />
            </button>
            {sectionsOpen.session && (
              <div className="ksp-group-body">
                {!available ? (
                  <p className="ksp-mcp-note">Open the desktop app to inspect session stats and hash-chain integrity.</p>
                ) : !sessionId ? (
                  <p className="ksp-mcp-note">No engine session yet. Send a prompt to start one.</p>
                ) : sessionStatsError ? (
                  <p className="ksp-mcp-note" role="alert">Session stats unavailable: {sessionStatsError}</p>
                ) : sessionStats ? (
                  <>
                    <div className="ksp-row">
                      <span className="ksp-row-key"><span>Title</span></span>
                      <span className="ksp-row-val" title={sessionStats.title}>{sessionStats.title || 'Untitled'}</span>
                    </div>
                    <div className="ksp-row">
                      <span className="ksp-row-key"><span>Events</span></span>
                      <span className="ksp-row-val">{sessionStats.totalEvents}</span>
                    </div>
                    <div className="ksp-row">
                      <span className="ksp-row-key"><span>Turns</span></span>
                      <span className="ksp-row-val">{sessionStats.userTurns} user · {sessionStats.assistantTurns} assistant</span>
                    </div>
                    <div className="ksp-row">
                      <span className="ksp-row-key"><span>Tool calls</span></span>
                      <span className="ksp-row-val">
                        {sessionStats.toolCalls}
                        {sessionStats.failedToolCalls > 0 ? ` (${sessionStats.failedToolCalls} failed)` : ''}
                      </span>
                    </div>
                    <div className="ksp-row">
                      <span className="ksp-row-key"><span>Hash chain</span></span>
                      <span className="ksp-status" data-state={chainBadge.state}>
                        <i aria-hidden="true" />
                        <span>{chainBadge.label}</span>
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ksp-toggle-side"
                      disabled={sessionStatsLoading}
                      onClick={() => void loadSessionStats()}
                    >
                      <span>{sessionStatsLoading ? 'Refreshing…' : 'Refresh stats'}</span>
                      <Icon name="activity" size={11} strokeWidth={1.7} />
                    </button>
                  </>
                ) : (
                  <p className="ksp-mcp-note">Loading session stats…</p>
                )}
              </div>
            )}
          </div>

          {/* Context section */}
          <div className="ksp-group" data-open={sectionsOpen.context ? 'true' : 'false'}>
            <button
              type="button"
              className="ksp-group-head"
              aria-expanded={sectionsOpen.context}
              onClick={() => toggleSection('context')}
            >
              <Icon name="layers" size={11} strokeWidth={1.7} />
              <span>Usage</span>
              <span className="ksp-group-meta" data-tone={draftTone}>{ctxUsage.detailLabel}</span>
              <Icon name="chevron-down" size={10} strokeWidth={2} className="ksp-chevron" />
            </button>
            {sectionsOpen.context && (
              <div className="ksp-group-body">
                <div className="ksp-meter" role="progressbar" aria-label="Draft size" aria-valuemin={0} aria-valuemax={RELAY_MAX_BODY} aria-valuenow={Math.min(draftBytes, RELAY_MAX_BODY)}>
                  <span className="ksp-meter-fill" data-tone={draftTone} style={{ transform: `scaleX(${draftPct / 100})` }} />
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="sparkle" size={11} strokeWidth={1.65} />
                    <span>{runMode === 'cli' ? 'CLI' : 'Model'}</span>
                  </span>
                  <span className="ksp-row-val">{runMode === 'cli' ? cliProviderId.replace('-sub', ' CLI') : modelName}</span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="code" size={11} strokeWidth={1.65} />
                    <span>Runtime</span>
                  </span>
                  <span className="ksp-runtime-seg" role="group" aria-label="Execution runtime">
                    <button
                      type="button"
                      className="ksp-runtime-btn"
                      aria-pressed={runMode === 'engine'}
                      onClick={() => onRunModeChange?.('engine')}
                    >
                      Engine
                    </button>
                    <button
                      type="button"
                      className="ksp-runtime-btn"
                      aria-pressed={runMode === 'cli'}
                      onClick={() => onRunModeChange?.('cli')}
                    >
                      CLI
                    </button>
                  </span>
                </div>
                {runMode === 'cli' && (
                  <div className="ksp-row">
                    <span className="ksp-row-key">
                      <Icon name="code" size={11} strokeWidth={1.65} />
                      <span>CLI tool</span>
                    </span>
                    <select
                      className="ksp-runtime-select"
                      aria-label="Signed-in CLI tool"
                      value={cliProviderId}
                      onChange={e => onCliProviderChange?.(e.target.value)}
                    >
                      <option value="claude-sub">Claude CLI</option>
                      <option value="codex-sub">Codex CLI</option>
                      <option value="gemini-sub">Gemini CLI</option>
                      <option value="opencode-sub">OpenCode CLI</option>
                    </select>
                  </div>
                )}
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="database" size={11} strokeWidth={1.65} />
                    <span>Cache</span>
                  </span>
                  <span className="ksp-row-val">
                    {!available ? 'Desktop only' : loading ? 'Loading…' : cache ? `${cache.files} · ${formatBytes(cache.bytes)}` : 'Unavailable'}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Extensions section: Plugins, Skills, MCP */}
          <div className="ksp-group" data-open={sectionsOpen.extensions ? 'true' : 'false'}>
            <button
              type="button"
              className="ksp-group-head"
              aria-expanded={sectionsOpen.extensions}
              onClick={() => toggleSection('extensions')}
            >
              <Icon name="cube" size={11} strokeWidth={1.7} />
              <span>Extensions</span>
              <span className="ksp-group-meta">
                {available ? `${mcpLiveCount + pluginLiveCount + (bundleCounts?.skills ?? 0)} active` : 'Preview'}
              </span>
              <Icon name="chevron-down" size={10} strokeWidth={2} className="ksp-chevron" />
            </button>
            {sectionsOpen.extensions && (
              <div className="ksp-group-body">
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="cube" size={11} strokeWidth={1.65} />
                    <span>Plugins</span>
                  </span>
                  <span className="ksp-status" data-state={available && pluginLiveCount > 0 ? 'live' : 'off'}>
                    <i aria-hidden="true" />
                    <span>{!available ? 'Desktop only' : `${pluginLiveCount} enabled`}</span>
                  </span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="sparkle" size={11} strokeWidth={1.65} />
                    <span>Skills</span>
                  </span>
                  <span className="ksp-row-val">{skillsLiveLabel}</span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="branch" size={11} strokeWidth={1.65} />
                    <span>MCP</span>
                  </span>
                  <span className="ksp-status" data-state={available && mcpLiveCount > 0 ? 'live' : 'off'}>
                    <i aria-hidden="true" />
                    <span>{!available ? 'Desktop only' : `${mcpLiveCount} enabled`}</span>
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Progress section */}
          <div className="ksp-group" data-open={sectionsOpen.progress ? 'true' : 'false'}>
            <button
              type="button"
              className="ksp-group-head"
              aria-expanded={sectionsOpen.progress}
              onClick={() => toggleSection('progress')}
            >
              <Icon name="check-circle" size={11} strokeWidth={1.7} />
              <span>Progress</span>
              <span className="ksp-group-meta">
                {taskStats ? `${taskStats.done}/${taskStats.total}` : '—'}
              </span>
              <Icon name="chevron-down" size={10} strokeWidth={2} className="ksp-chevron" />
            </button>
            {sectionsOpen.progress && (
              <div className="ksp-group-body">
                {taskStats && (
                  <div className="ksp-meter" role="progressbar" aria-label="Task completion" aria-valuemin={0} aria-valuemax={taskStats.total} aria-valuenow={taskStats.done}>
                    <span className="ksp-meter-fill" data-tone="good" style={{ transform: `scaleX(${taskStats.pct / 100})` }} />
                  </div>
                )}
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="check-square" size={11} strokeWidth={1.65} />
                    <span>Open tasks</span>
                  </span>
                  <span className="ksp-row-val">{taskStats ? `${taskStats.openCount} open` : '—'}</span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="branch" size={11} strokeWidth={1.65} />
                    <span>Relay</span>
                  </span>
                  <span className="ksp-status" data-state={relay?.running ? 'live' : 'off'}>
                    <i aria-hidden="true" />
                    <span>{!available ? 'Preview' : loading ? 'Checking' : relay?.running ? `:${relay.port}` : 'Stopped'}</span>
                  </span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="activity" size={11} strokeWidth={1.65} />
                    <span>Events</span>
                  </span>
                  <span className="ksp-status" data-state={stream?.running ? 'live' : 'off'}>
                    <i aria-hidden="true" />
                    <span>{!available ? 'Preview' : loading ? 'Checking' : stream?.running ? `${stream.buffered} buf` : 'Offline'}</span>
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Runtime & Safety section */}
          <div className="ksp-group" data-open={sectionsOpen.runtime ? 'true' : 'false'}>
            <button
              type="button"
              className="ksp-group-head"
              aria-expanded={sectionsOpen.runtime}
              onClick={() => toggleSection('runtime')}
            >
              <Icon name="activity" size={11} strokeWidth={1.7} />
              <span>Runtime &amp; Safety</span>
              <span className="ksp-group-meta">
                {!available ? 'Preview' : summarizeRuntimeHealth(runtimeHealth).label}
              </span>
              <Icon name="chevron-down" size={10} strokeWidth={2} className="ksp-chevron" />
            </button>
            {sectionsOpen.runtime && (
              <div className="ksp-group-body">
                <div className="ksp-row">
                  <span className="ksp-row-key"><span>Active runs</span></span>
                  <span className="ksp-row-val">{runtimeHealth ? runtimeHealth.activeRuns : '—'}</span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key"><span>Bg processes</span></span>
                  <span className="ksp-row-val">{runtimeHealth ? runtimeHealth.backgroundProcs : '—'}</span>
                </div>
                {bgProcs.length > 0 && (
                  <div className="ksp-mcp-note">
                    {bgProcs.slice(0, 4).map(p => (
                      <div key={p.id}>
                        {p.id.slice(0, 8)} · {p.status}{p.lastLine ? ` · ${p.lastLine.slice(0, 40)}` : ''}
                      </div>
                    ))}
                  </div>
                )}
                <div className="ksp-row">
                  <span className="ksp-row-key"><span>Warm MCP</span></span>
                  <span className="ksp-row-val">{runtimeHealth ? runtimeHealth.warmMcpSessions : '—'}</span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key"><span>Open breakers</span></span>
                  <span className="ksp-row-val">{runtimeHealth ? runtimeHealth.openBreakers.length : '—'}</span>
                </div>
                <div className="ksp-row">
                  <span className="ksp-row-key"><span>OS sandbox</span></span>
                  <span className="ksp-row-val">{available ? formatSandboxLabel(sandboxStatus) : 'Preview'}</span>
                </div>
                <div className="ksp-row ksp-runtime-actions">
                  <button
                    type="button"
                    disabled={!available || !runtimeHealth || runtimeHealth.openBreakers.length === 0}
                    onClick={async () => {
                      try {
                        const r = await resetAllBreakers();
                        setRuntimeNotice(`Reset ${r} breaker(s)`);
                        await loadLiveStatus();
                      } catch (e) { setRuntimeNotice(String(e)); }
                    }}
                  >
                    Reset breakers
                  </button>
                  <button
                    type="button"
                    disabled={!available || !runtimeHealth || runtimeHealth.backgroundProcs === 0}
                    onClick={async () => {
                      try {
                        const r = await stopAllBgProcs();
                        setRuntimeNotice(`Stopped ${r.stopped} bg proc(s)`);
                        await loadLiveStatus();
                      } catch (e) { setRuntimeNotice(String(e)); }
                    }}
                  >
                    Stop bg
                  </button>
                  <button
                    type="button"
                    disabled={!available || !runtimeHealth || runtimeHealth.warmMcpSessions === 0}
                    onClick={async () => {
                      try {
                        const r = await evictMcpPool();
                        setRuntimeNotice(`Evicted ${r.evicted} MCP session(s)`);
                        await loadLiveStatus();
                      } catch (e) { setRuntimeNotice(String(e)); }
                    }}
                  >
                    Evict MCP
                  </button>
                  <button
                    type="button"
                    disabled={!available || !trustedRoot}
                    onClick={async () => {
                      if (!trustedRoot || !window.confirm(`Permanently prune older checkpoints in ${trustedRoot}, keeping the newest 20?`)) return;
                      try {
                        const r = await pruneCheckpoints(20, trustedRoot);
                        setRuntimeNotice(`Pruned ${r.pruned} checkpoint(s), kept ${r.kept}`);
                      } catch (e) { setRuntimeNotice(String(e)); }
                    }}
                  >
                    Prune cps
                  </button>
                  <button
                    type="button"
                    disabled={!available || !runtimeHealth || runtimeHealth.activeRuns === 0}
                    onClick={async () => {
                      try {
                        await cancelAllRuns();
                        setRuntimeNotice('Cancelled all active runs');
                        await loadLiveStatus();
                      } catch (e) { setRuntimeNotice(String(e)); }
                    }}
                  >
                    Stop all
                  </button>
                  <button
                    type="button"
                    disabled={!available}
                    onClick={async () => {
                      try {
                        const doc = await getEngineDoctorReport(trustedRoot || undefined);
                        const found = Object.entries(doc.tools)
                          .filter(([, ok]) => ok)
                          .map(([name]) => name)
                          .join(', ');
                        const stack = doc.repo.stack || 'none';
                        setRuntimeNotice(`Tools: ${found || 'none'} · stack: ${stack}`);
                      } catch (e) { setRuntimeNotice(String(e)); }
                    }}
                  >
                    Doctor
                  </button>
                </div>
                {runtimeNotice && (
                  <p className="ksp-mcp-note">{runtimeNotice}</p>
                )}
              </div>
            )}
          </div>

          {/* Memories section */}
          <div className="ksp-group" data-open={sectionsOpen.memories ? 'true' : 'false'}>
            <button
              type="button"
              className="ksp-group-head"
              aria-expanded={sectionsOpen.memories}
              onClick={() => toggleSection('memories')}
            >
              <Icon name="database" size={11} strokeWidth={1.7} />
              <span>Memories</span>
              <span className="ksp-group-meta">{!available ? 'Preview' : memories.length}</span>
              <Icon name="chevron-down" size={10} strokeWidth={2} className="ksp-chevron" />
            </button>
            {sectionsOpen.memories && (
              <div className="ksp-group-body">
                {memories.length === 0 ? (
                  <p className="ksp-mcp-note">{available ? 'No memories stored yet.' : 'Desktop only'}</p>
                ) : (
                  memories.slice(0, 6).map(m => (
                    <div key={m.id} className="ksp-row">
                      <span className="ksp-row-key" title={m.content}><span>{m.title}</span></span>
                      <span className="ksp-row-val">{m.scopeTag}</span>
                    </div>
                  ))
                )}
                <div className="ksp-row">
                  <button
                    type="button"
                    disabled={!available || memories.length === 0}
                    onClick={async () => {
                      try {
                        const r = await clearMemories(workspace);
                        setRuntimeNotice(`Cleared ${r.cleared} memor(ies)`);
                        await loadLiveStatus();
                      } catch (e) { setRuntimeNotice(String(e)); }
                    }}
                  >
                    Clear memories
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="ksp-group">
            <button type="button" className="ksp-group-head" disabled={!available || !trustedRoot}
              onClick={() => setToolsOpen(true)}>Repository tools</button>
          </div>
          {toolsOpen && <AgentCodeTools repoCwd={trustedRoot} workspaceId={workspaceId}
            provider={engineProvider} model={engineModel} onClose={() => setToolsOpen(false)} />}

          {/* Working folder section */}
          <div className="ksp-group" data-open={sectionsOpen.folder ? 'true' : 'false'}>
            <button
              type="button"
              className="ksp-group-head"
              aria-expanded={sectionsOpen.folder}
              onClick={() => toggleSection('folder')}
            >
              <Icon name="folder" size={11} strokeWidth={1.7} />
              <span>Working folder</span>
              <span className="ksp-group-meta">{workspace === 'company' ? 'Company' : 'Personal'}</span>
              <Icon name="chevron-down" size={10} strokeWidth={2} className="ksp-chevron" />
            </button>
            {sectionsOpen.folder && (
              <div className="ksp-group-body">
                <div className="ksp-row">
                  <span className="ksp-row-key">
                    <Icon name="file-text" size={11} strokeWidth={1.65} />
                    <span>Root</span>
                  </span>
                  <span className="ksp-row-val" title={trustedRoot || undefined}>
                    {!available ? 'Desktop only' : trustedRoot ? pathBasename(trustedRoot) : 'Not selected'}
                  </span>
                </div>
              </div>
            )}
          </div>

          {onOpenMemory && (
            <button type="button" className="ksp-toggle-side" onClick={() => { setPopover('none'); onOpenMemory(); }}>
              <span>Memory browser</span>
              <Icon name="database" size={11} strokeWidth={1.7} />
            </button>
          )}
          <button type="button" className="ksp-toggle-side" onClick={onToggleWorkbench}>
            <span>{workbenchOpen ? 'Hide right panel' : 'Open right panel'}</span>
            <PanelRightIcon size={12} filled={workbenchOpen} />
          </button>
        </div>
        </aside>
      )}
    </div>
  );
}
