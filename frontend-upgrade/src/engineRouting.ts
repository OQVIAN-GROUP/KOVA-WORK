export function engineSnapshotKey(res: {
  status: string;
  done: boolean;
  text: string;
  plan?: string;
  toolCalls: ReadonlyArray<{ ok?: boolean; running?: boolean }>;
  pendingApproval?: { callId: string } | null;
  usage?: { totalTokens?: number };
  error?: string | null;
}): string {
  const lastTool = res.toolCalls[res.toolCalls.length - 1];
  return [
    res.status,
    res.done ? 1 : 0,
    res.text.length,
    res.plan?.length ?? 0,
    res.toolCalls.length,
    lastTool ? `${lastTool.ok ? 1 : 0}${lastTool.running ? 1 : 0}` : '',
    res.pendingApproval?.callId ?? '',
    res.usage?.totalTokens ?? 0,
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
