import { invoke } from '@tauri-apps/api/core';

export interface RuntimeHealth {
  activeRuns: number;
  backgroundProcs: number;
  warmMcpSessions: number;
  openBreakers: string[];
  platform: string;
}

export interface EngineDoctorReport extends RuntimeHealth {
  sandbox: SandboxStatus;
  tools: Record<string, boolean>;
  repo: {
    exists: boolean;
    isGitRepo: boolean;
    stack: string;
  };
}

export interface CheckpointRestorePreview {
  id: string;
  commit: string;
  identical: boolean;
  fileCount: number;
  insertions: number;
  deletions: number;
  truncated: boolean;
  files: Array<{
    path: string;
    status: string;
    added: number;
    removed: number;
  }>;
}

export interface SandboxStatus {
  platform: string;
  backend: 'bwrap' | 'seatbelt' | 'none' | string;
  available: boolean;
  policyEnabled: boolean;
  envOverride: boolean;
}

export interface ActiveRunSummary {
  runId: string;
  sessionId: string;
  status: string;
  turns: number;
  maxTurns: number;
  done: boolean;
  permissionMode: string;
  hasPendingApproval: boolean;
  hasPendingQuestion: boolean;
  deskdiveToolsMounted: boolean | null;
}

export interface BgProcSummary {
  id: string;
  status: string;
  uptimeSecs: number;
  lastLine: string;
}

export interface McpPoolSession {
  serverId: string;
  pid: number;
  idleSecs: number;
  requestsHandled: number;
}

export interface CodeSymbol {
  file: string;
  line: number;
  kind: string;
  name: string;
  signature: string;
}

export interface RankedCodeHit {
  file: string;
  score: number;
  line: number;
  snippet: string;
  matchedTerms: string[];
}

export interface ModelHarnessProfile {
  family: 'claude' | 'openAiCodex' | 'gemini' | 'openWeight' | string;
  preferParallelReads: boolean;
  maxToolsPerTurn: number;
  supportsReasoningEffort: boolean;
  promptHint: string;
}

export interface MemoryEntrySummary {
  id: string;
  workspaceId: string;
  scopeTag: string;
  title: string;
  content: string;
  salience: number;
  accessCount: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SessionSummary {
  id: string;
  workspaceId: string;
  title: string;
  repoCwd: string;
  providerId: string;
  model: string;
  headSeq: number;
  forkedFromSessionId: string | null;
  forkedFromSeq: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SessionDeleteResult {
  deleted: boolean;
  sessionId: string;
}

export interface SessionStatsSummary {
  sessionId: string;
  title: string;
  totalEvents: number;
  userTurns: number;
  assistantTurns: number;
  toolCalls: number;
  failedToolCalls: number;
  chainValid: boolean;
}

export interface RepoOverviewSummary {
  stack: string;
  instructionFiles: string[];
  topLevelEntries: string[];
  npmScripts: string[];
}

export interface RepoGitSummary {
  isGitRepo: boolean;
  branch: string;
  staged: number;
  unstaged: number;
  untracked: number;
  clean: boolean;
}

export interface WorktreeHealth {
  branch: string;
  ahead: number;
  behind: number;
  staged: number;
  modified: number;
  untracked: number;
  clean: boolean;
}

export interface WorktreeSubagentHandle {
  runId: string;
  sessionId: string;
  taskId: string;
  worktreePath: string;
  branch: string;
}

export interface WorktreeDiffSummary {
  branch: string;
  changedFiles: string[];
  diffStat: string;
  diff: string;
}

export interface WorktreeSubagentStatus {
  taskId: string;
  branch: string;
  path: string;
  dirtyFiles: number;
}

export function getRuntimeHealth(): Promise<RuntimeHealth> {
  return invoke<RuntimeHealth>('engine_runtime_health');
}

export function getEngineDoctorReport(repoCwd?: string): Promise<EngineDoctorReport> {
  return invoke<EngineDoctorReport>('engine_doctor_report', {
    repoCwd: repoCwd ?? null,
  });
}

export function getSandboxStatus(): Promise<SandboxStatus> {
  return invoke<SandboxStatus>('harness_sandbox_status');
}

export function previewSandboxCommand(
  bin: string,
  args: string[],
  cwd: string,
): Promise<Record<string, unknown>> {
  return invoke<Record<string, unknown>>('harness_sandbox_preview', {
    bin,
    args,
    cwd,
  });
}

export function listActiveRuns(): Promise<ActiveRunSummary[]> {
  return invoke<ActiveRunSummary[]>('engine_active_runs_list');
}

export function cancelAllRuns(): Promise<{ ok: boolean }> {
  return invoke<{ ok: boolean }>('engine_cancel_all');
}

export function resetAllBreakers(): Promise<number> {
  return invoke<number>('harness_breaker_reset_all');
}

export function listBgProcs(): Promise<BgProcSummary[]> {
  return invoke<BgProcSummary[]>('engine_bg_list');
}

export function stopAllBgProcs(): Promise<{ stopped: number }> {
  return invoke<{ stopped: number }>('engine_bg_stop_all');
}

export function getMcpPoolStatus(): Promise<McpPoolSession[]> {
  return invoke<McpPoolSession[]>('extensions_mcp_pool_status');
}

export function evictMcpPool(serverId?: string): Promise<{ evicted: number }> {
  return invoke<{ evicted: number }>('extensions_mcp_pool_evict', {
    serverId: serverId ?? null,
  });
}

export function pruneCheckpoints(
  keepLast?: number,
  repoCwd?: string,
): Promise<{ pruned: number; kept: number }> {
  return invoke<{ pruned: number; kept: number }>('checkpoint_prune', {
    keepLast: keepLast ?? 20,
    repoCwd: repoCwd ?? null,
  });
}

export function previewCheckpointRestore(
  id: string,
  repoCwd?: string,
): Promise<CheckpointRestorePreview> {
  return invoke<CheckpointRestorePreview>('checkpoint_restore_preview', {
    id,
    repoCwd: repoCwd ?? null,
  });
}

export function renameSession(sessionId: string, title: string): Promise<SessionSummary> {
  return invoke<SessionSummary>('engine_session_rename', { sessionId, title });
}

export function deleteSession(sessionId: string): Promise<SessionDeleteResult> {
  return invoke<SessionDeleteResult>('engine_session_delete', { sessionId });
}

export function searchSessions(
  workspaceId: string,
  query: string,
  limit?: number,
): Promise<SessionSummary[]> {
  return invoke<SessionSummary[]>('engine_session_search', {
    workspaceId,
    query,
    limit: limit ?? null,
  });
}

export function exportSessionMd(sessionId: string): Promise<string> {
  return invoke<string>('engine_session_export_md', { sessionId });
}

export function rewindSessionFiles(
  sessionId: string,
  targetSeq: number,
  repoCwd: string | null,
  rollbackFiles: boolean,
): Promise<{ targetSeq: number; gitRef: string | null; filesRolledBack: boolean }> {
  return invoke('engine_session_rewind_files', {
    sessionId,
    targetSeq,
    repoCwd,
    rollbackFiles,
  });
}

export function oauthOpenrouterStart(): Promise<{
  authUrl: string;
  callbackUrl: string;
  state: string;
}> {
  return invoke('oauth_openrouter_start');
}

export function oauthOpenrouterStatus(): Promise<{
  state: string;
  secretName: string | null;
  error: string | null;
}> {
  return invoke('oauth_openrouter_status');
}

export function getUsageAnalytics(
  workspaceId?: string | null,
  days?: number,
): Promise<Record<string, unknown>> {
  return invoke('engine_usage_analytics', {
    workspaceId: workspaceId ?? null,
    days: days ?? 30,
  });
}

export function getSessionStats(sessionId: string): Promise<SessionStatsSummary> {
  return invoke<SessionStatsSummary>('engine_session_stats', { sessionId });
}

export function listMemories(
  workspaceId: string,
  limit?: number,
): Promise<MemoryEntrySummary[]> {
  return invoke<MemoryEntrySummary[]>('engine_memory_list', { workspaceId, limit: limit ?? 100 });
}

export function deleteMemory(
  workspaceId: string,
  id: string,
): Promise<{ removed: boolean }> {
  return invoke<{ removed: boolean }>('engine_memory_delete', { workspaceId, id });
}

export function updateMemory(
  workspaceId: string,
  id: string,
  patch: { title?: string; content?: string; scopeTag?: string; salience?: number },
): Promise<MemoryEntrySummary> {
  return invoke<MemoryEntrySummary>('engine_memory_update', {
    workspaceId,
    id,
    ...patch,
  });
}

export function clearMemories(workspaceId: string): Promise<{ cleared: number }> {
  return invoke<{ cleared: number }>('engine_memory_clear', { workspaceId });
}

export function getRepoOverview(repoCwd: string): Promise<RepoOverviewSummary> {
  return invoke<RepoOverviewSummary>('engine_repo_overview', { repoCwd });
}

export function getRepoGitSummary(repoCwd: string): Promise<RepoGitSummary> {
  return invoke<RepoGitSummary>('engine_repo_git_summary', { repoCwd });
}

export function getWorktreeHealth(repoCwd?: string): Promise<WorktreeHealth> {
  return invoke<WorktreeHealth>('harness_worktree_health', {
    repoCwd: repoCwd?.trim() || null,
  });
}

export function queryCodeSymbols(
  repoCwd: string,
  query?: string,
  fileFilter?: string,
  limit?: number,
): Promise<CodeSymbol[]> {
  return invoke<CodeSymbol[]>('engine_code_symbols', {
    repoCwd,
    query,
    fileFilter,
    limit,
  });
}

export function searchCodebaseRanked(
  repoCwd: string,
  query: string,
  limit?: number,
): Promise<RankedCodeHit[]> {
  return invoke<RankedCodeHit[]>('engine_code_search_ranked', {
    repoCwd,
    query,
    limit,
  });
}

export function getModelProfile(
  provider: string,
  model: string,
): Promise<ModelHarnessProfile> {
  return invoke<ModelHarnessProfile>('engine_model_profile', { provider, model });
}

export function startWorktreeSubagent(params: {
  workspaceId: string;
  taskId: string;
  provider: string;
  model: string;
  repoCwd: string;
  prompt: string;
  secretName?: string;
  maxTurns?: number;
  permissionMode?: string;
  systemPrompt?: string;
  effort?: string;
}): Promise<WorktreeSubagentHandle> {
  return invoke<WorktreeSubagentHandle>('engine_subagent_worktree_start', params);
}

export function cleanupWorktreeSubagent(
  taskId: string,
  repoCwd: string,
  force?: boolean,
): Promise<{ removed: boolean; taskId: string }> {
  return invoke<{ removed: boolean; taskId: string }>(
    'engine_subagent_worktree_cleanup',
    { taskId, repoCwd, force },
  );
}

export function listWorktreeSubagents(
  repoCwd: string,
): Promise<WorktreeSubagentStatus[]> {
  return invoke<WorktreeSubagentStatus[]>('engine_subagent_worktree_list', {
    repoCwd,
  });
}

export function getWorktreeSubagentDiff(
  worktreePath: string,
): Promise<WorktreeDiffSummary> {
  return invoke<WorktreeDiffSummary>('engine_subagent_worktree_diff', {
    worktreePath,
  });
}

export function mergeWorktreeSubagent(
  repoCwd: string,
  branch: string,
  squash?: boolean,
): Promise<{ merged: boolean; branch: string; squash: boolean; output: string }> {
  return invoke('engine_subagent_worktree_merge', {
    repoCwd,
    branch,
    squash,
  });
}

export function startWorktreeSubagentBatch(params: {
  workspaceId: string;
  provider: string;
  model: string;
  repoCwd: string;
  slices: Array<{ taskId: string; prompt: string }>;
  secretName?: string;
  maxTurns?: number;
  permissionMode?: string;
  systemPrompt?: string;
  effort?: string;
}): Promise<{
  started: WorktreeSubagentHandle[];
  errors: Array<{ taskId: string; error: string }>;
}> {
  return invoke('engine_subagent_worktree_batch', params);
}
