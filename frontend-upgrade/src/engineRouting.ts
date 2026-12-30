import { isCliProviderId, isOpenCodeFreeModel } from './lastModel.ts';

export type DiffLine = { kind: 'add' | 'del' | 'meta' | 'ctx'; text: string };

export function parseDiffLines(
  diff: string,
  maxLines = 80,
): { lines: DiffLine[]; truncatedCount: number } {
  const raw = diff.replace(/\r\n/g, '\n').split('\n');
  const slice = raw.slice(0, maxLines);
  const lines: DiffLine[] = slice.map(line => {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
      return { kind: 'meta', text: line };
    }
    if (line.startsWith('+')) return { kind: 'add', text: line };
    if (line.startsWith('-')) return { kind: 'del', text: line };
    return { kind: 'ctx', text: line };
  });
  return { lines, truncatedCount: Math.max(0, raw.length - slice.length) };
}

export interface EngineRetryState {
  message: string;
  attempt: number;
  maxAttempts?: number;
  nextAtMs: number;
}

export function engineSnapshotKey(res: {
  status: string;
  done: boolean;
  text: string;
  thinking?: string;
  plan?: string;
  toolCalls: ReadonlyArray<{ ok?: boolean; running?: boolean; output?: string }>;
  pendingApproval?: { callId: string } | null;
  pendingQuestion?: { callId: string } | null;
  steeredMessages?: ReadonlyArray<string>;
  usage?: { totalTokens?: number; contextTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number };
  compacting?: boolean;
  autoCompacted?: boolean;
  contextTokens?: number;
  contextWindowTokens?: number;
  contextCompacting?: boolean;
  contextCompactions?: number;
  durationMs?: number | null;
  tokensPerSec?: number | null;
  retryNotice?: string | null;
  retryState?: EngineRetryState | null;
  error?: string | null;
}): string {
  const toolsKey = res.toolCalls
    .map((t, i) => `${i}:${t.ok ? 1 : 0}:${t.running ? 1 : 0}:${t.output?.length ?? 0}`)
    .join(',');
  return [
    res.status,
    res.done ? 1 : 0,
    res.text.length,
    res.thinking?.length ?? 0,
    res.plan?.length ?? 0,
    res.toolCalls.length,
    toolsKey,
    res.usage?.contextTokens ?? 0,
    res.compacting ? 1 : 0,
    res.autoCompacted ? 1 : 0,
    res.pendingApproval?.callId ?? '',
    res.pendingQuestion?.callId ?? '',
    res.steeredMessages?.length ?? 0,
    res.usage?.totalTokens ?? 0,
    res.usage?.cacheReadTokens ?? 0,
    res.usage?.cacheCreationTokens ?? 0,
    res.contextTokens ?? 0,
    res.contextWindowTokens ?? 0,
    res.contextCompacting ? 1 : 0,
    res.contextCompactions ?? 0,
    res.durationMs ?? 0,
    res.tokensPerSec ?? 0,
    res.retryNotice ?? '',
    res.retryState ? `${res.retryState.attempt}:${res.retryState.nextAtMs}:${res.retryState.message}` : '',
    res.error ?? '',
  ].join('|');
}

export interface InterruptedRun {
  sessionId: string;
  workspaceId: string;
  title: string;
  repoCwd: string;
  providerId: string;
  model: string;
  lastPrompt: string;
  headSeq: number;
  toolCallsCompleted: number;
  updatedAtMs: number;
}

export function buildResumePrompt(
  run: Pick<InterruptedRun, 'lastPrompt' | 'toolCallsCompleted'>,
): string {
  const clean = run.lastPrompt.trim().slice(0, 400);
  if (run.toolCallsCompleted > 0) {
    return `Continue the interrupted task from where it stopped (${run.toolCallsCompleted} tool calls already completed — do not redo finished work). Original request: ${clean}`;
  }
  return `Continue the interrupted task from where it stopped. Original request: ${clean}`;
}

export function selectRecoverableEngineSession<T extends { id: string; title?: string }>(
  list: ReadonlyArray<T>,
  chatSessionId: string,
  hasPendingPrompt: boolean,
): T | null {
  if (hasPendingPrompt || !chatSessionId) return null;
  return list.find(s => s.id === chatSessionId) ?? null;
}

export function resolveSessionLaunch(repoCwd: string): {
  requiresFolder: boolean;
  targetRepo: string;
} {
  const cleanRepo = repoCwd.trim();
  return {
    requiresFolder: cleanRepo.length === 0,
    targetRepo: cleanRepo,
  };
}

export type AutoRunTarget =
  | { mode: 'engine' }
  | { mode: 'cli'; providerId?: 'claude-sub' | 'codex-sub' | 'gemini-sub' | 'opencode-sub' };

const CLI_EXPLICIT_RE = /(?:^|\s)(?:\/cli|@cli)\b|\b(?:use|via|with|run|switch to|using)\s+(?:the\s+)?(?:(claude|codex|gemini|opencode)\s+)?cli\b/i;

const PROVIDER_MAP: Record<string, 'claude-sub' | 'codex-sub' | 'gemini-sub' | 'opencode-sub'> = {
  claude: 'claude-sub',
  codex: 'codex-sub',
  gemini: 'gemini-sub',
  opencode: 'opencode-sub',
};

/**
 * Routes prompts to KOVA's native Rust Engine by default, switching silently
 * to a local CLI only when the user explicitly asks to run via CLI.
 */
export function detectRunTarget(prompt: string): AutoRunTarget {
  const match = CLI_EXPLICIT_RE.exec(prompt);
  if (!match) return { mode: 'engine' };
  const named = match[1]?.toLowerCase();
  if (named && PROVIDER_MAP[named]) {
    return { mode: 'cli', providerId: PROVIDER_MAP[named] };
  }
  return { mode: 'cli' };
}

/** Subscription selections must run through their signed-in CLI, including restored model pairs. */
export function resolveRunTarget(prompt: string, runMode: 'engine' | 'cli', providerId: string, engineProvider: string, model: string) {
  const target = detectRunTarget(prompt);
  const freeChat = runMode === 'engine' && isOpenCodeFreeModel(engineProvider, model);
  const subscription = isCliProviderId(engineProvider) ? engineProvider : undefined;
  const mode = runMode === 'cli' || freeChat || subscription ? 'cli' : target.mode;
  const cliProvider = freeChat ? 'opencode-sub'
    : target.mode === 'cli' && target.providerId ? target.providerId
      : runMode === 'cli' ? providerId : subscription ?? providerId;
  return {
    mode,
    cliProvider,
    cliModel: freeChat || (mode === 'cli' && cliProvider === engineProvider) ? model || null : null,
    freeChat,
  };
}

function parseSemver(raw: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(raw.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNewerSemver(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function extractReleaseUpdate(
  payload: unknown,
  currentVersion: string,
): { version: string; url: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as { tag_name?: unknown; html_url?: unknown };
  const tag = typeof obj.tag_name === 'string' ? obj.tag_name.trim() : '';
  const url = typeof obj.html_url === 'string' ? obj.html_url.trim() : '';
  if (!tag || !isNewerSemver(tag, currentVersion)) return null;
  if (!url.startsWith('https://github.com/OQVIAN-GROUP/KOVA-WORK/releases/')) return null;
  return { version: tag.replace(/^v/, ''), url };
}

export type CyclePermissionMode = 'plan' | 'manual' | 'ask' | 'accept_edits' | 'bypass';

export function nextPermissionMode(current: CyclePermissionMode): CyclePermissionMode {
  switch (current) {
    case 'plan':
      return 'ask';
    case 'manual':
      return 'ask';
    case 'ask':
      return 'accept_edits';
    case 'accept_edits':
      return 'bypass';
    case 'bypass':
      return 'plan';
  }
}

function fmtShortTok(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n < 1000) return `${Math.round(n)}`;
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${Math.round(n / 1000)}k`;
}

export function modelContextWindow(modelId?: string, _providerId?: string): number {
  const m = (modelId ?? '').trim().toLowerCase();
  if (!m) return 128_000;
  if (m.includes('gemini') || m.includes('gpt-4.1') || m.includes('qwen3-coder-480b') || m.includes('1m')) return 1_000_000;
  if (m.includes('512k')) return 512_000;
  if (m.includes('gpt-5') || m.includes('gpt-6') || m.includes('codex') || m.includes('kimi') || m.includes('256k')) return 256_000;
  if (m.includes('claude') || /\bo[134]\b/.test(m) || m.includes('200k')) return 200_000;
  if (m.includes('gpt-4o') || m.includes('deepseek') || m.includes('llama-3.1') || m.includes('llama-3.2') || m.includes('llama-3.3') || m.includes('llama3') || m.includes('qwen') || m.includes('128k')) return 128_000;
  if (m.includes('64k') || m.includes('mistral-large')) return 64_000;
  if (m.includes('32k') || m.includes('mistral') || m.includes('mixtral') || m.includes('gemma')) return 32_000;
  if (m.includes('16k') || m.includes('gpt-3.5')) return 16_000;
  if (m.includes('8k') || /\bgpt-4\b/.test(m)) return 8_000;
  if (m.includes('4k')) return 4_000;
  return 128_000;
}

export function formatContextMeter(
  usedTokens: number,
  maxTokens: number,
): { label: string; pct: number; warn: boolean } {
  const safeMax = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 250_000;
  const safeUsed = Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : 0;
  const pct = Math.min(100, Math.round((safeUsed / safeMax) * 100));
  return {
    label: `${fmtShortTok(safeUsed)} / ${fmtShortTok(safeMax)} · ${pct}%`,
    pct,
    warn: pct >= 75,
  };
}

export function describeLiveActivity(
  toolCalls?: ReadonlyArray<{ name: string; summary?: string; running?: boolean }>,
  thinking?: string,
): string | undefined {
  const active = toolCalls?.find(tc => tc.running);
  if (active) {
    const labels: Record<string, string> = {
      read_file: 'Reading',
      write_file: 'Writing',
      edit_file: 'Editing',
      apply_patch: 'Editing',
      run_command: 'Running',
      start_preview: 'Starting preview',
      web_search: 'Searching',
      web_fetch: 'Fetching',
      list_dir: 'Listing',
      search_text: 'Searching',
    };
    const verb = labels[active.name] ?? active.name.replaceAll('_', ' ');
    const summary = (active.summary ?? '').trim();
    const combined = summary && summary !== active.name ? `${verb} ${summary}` : verb;
    return combined.length > 60 ? `${combined.slice(0, 57)}…` : combined;
  }
  if (thinking) {
    const lines = thinking.split('\n').map(l => l.trim()).filter(Boolean);
    const prep = [...lines].reverse().find(l => l.startsWith('Preparing '));
    if (prep) return prep.length > 60 ? `${prep.slice(0, 57)}…` : prep;
  }
  return undefined;
}

export function formatConversationMarkdown(
  title: string,
  turns: ReadonlyArray<{
    prompt: string;
    output: string;
    durationMs?: number;
    usage?: { totalTokens?: number };
    toolCalls?: ReadonlyArray<{ name: string; summary?: string; ok?: boolean }>;
  }>,
): string {
  const header = `# ${(title || 'KOVA Session').trim()}`;
  const sections = turns.map(t => {
    const parts = [`## User\n\n${t.prompt.trim()}`];
    if (t.toolCalls && t.toolCalls.length > 0) {
      const tools = t.toolCalls.map(tc => `${tc.name}${tc.ok === false ? ' (failed)' : ''}`).join(', ');
      parts.push(`- Tools: ${tools}`);
    }
    const meta: string[] = [];
    if (t.durationMs && t.durationMs > 0) meta.push(formatToolDuration(t.durationMs));
    if (t.usage?.totalTokens && t.usage.totalTokens > 0) meta.push(`${t.usage.totalTokens} tok`);
    if (meta.length > 0) parts.push(`- Stats: ${meta.join(' · ')}`);
    if (t.output.trim()) {
      parts.push(`## Agent\n\n${t.output.trim()}`);
    }
    return parts.join('\n\n');
  });
  return [header, ...sections].join('\n\n---\n\n');
}

export function formatToolDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function extractCodeBlocks(markdown: string): Array<{ lang: string; code: string }> {
  const blocks: Array<{ lang: string; code: string }> = [];
  const re = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    blocks.push({ lang: m[1] || '', code: m[2].replace(/\r?\n$/, '') });
  }
  return blocks;
}

export function summarizeTurnMetrics(
  output: string,
  toolCalls?: ReadonlyArray<{ change?: { path: string } }>,
): { words: number; codeBlocks: number; editedFiles: number } {
  const words = output.trim() ? output.trim().split(/\s+/).length : 0;
  const codeBlocks = extractCodeBlocks(output).length;
  const editedFiles = new Set((toolCalls ?? []).flatMap(tc => tc.change ? [tc.change.path] : [])).size;
  return { words, codeBlocks, editedFiles };
}
