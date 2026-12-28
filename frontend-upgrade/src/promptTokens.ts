/** Pure helpers for PromptBar `/` slash commands and `@` context mentions. */

export type PromptToken = {
  kind: 'at' | 'slash';
  query: string;
  start: number;
  end: number;
};

/**
 * Finds an active `/` or `@` token ending at `caret` (defaults to end of `draft`).
 * Allows `:`, `.`, `-`, `_`, and alphanumerics so `@mcp:github` and `@skill:audit` match.
 */
export function parsePromptToken(draft: string, caret?: number | null): PromptToken | null {
  const end =
    typeof caret === 'number' && Number.isFinite(caret)
      ? Math.max(0, Math.min(draft.length, caret))
      : draft.length;
  const before = draft.slice(0, end);
  const slashMatch = /^(\s*)(\/)([\w-]*)$/.exec(before);
  if (slashMatch) {
    const start = slashMatch[1].length;
    return { kind: 'slash', query: slashMatch[3].toLowerCase(), start, end };
  }
  const atMatch = /(^|\s)(@)([\w:./-]*)$/.exec(before);
  if (atMatch) {
    const start = atMatch.index + atMatch[1].length;
    return { kind: 'at', query: atMatch[3].toLowerCase(), start, end };
  }
  return null;
}

/** Splits a submitted slash command like `/browser https://example.com` into `[cmd, rest]`. */
export function splitSlashCommand(text: string): { cmd: string; rest: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const m = /^(\/[A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), rest: (m[2] ?? '').trim() };
}

const MENTION_HINTS: ReadonlyArray<[RegExp, string]> = [
  [/(^|\s)@browser\b/i, 'Use browser tools (browser_tabs / browser_snapshot / browser_action) or web_fetch to inspect the referenced browser tab.'],
  [/(^|\s)@web\b/i, 'Use web_search and web_fetch to ground the answer in live web results.'],
  [/(^|\s)@git\b/i, 'Inspect git status and git diff in the trusted repo before answering.'],
  [/(^|\s)@code\b/i, 'Search and read the relevant source files in the trusted repo.'],
  [/(^|\s)@docs\b/i, 'Search and read project docs/markdown files in the trusted repo.'],
  [/(^|\s)@terminal\b/i, 'Use run_command / shell diagnostics carefully when relevant.'],
  [/(^|\s)@mcp\b(?!:)/i, 'Use mounted MCP server tools when relevant.'],
  [/(^|\s)@computer\b/i, 'Reference local desktop/workspace status if needed.'],
  [/(^|\s)@skills\b(?!:)/i, 'Check active workspace skills if applicable.'],
  [/(^|\s)@plugins\b(?!:)/i, 'Check active workspace plugin bundles if applicable.'],
  [/(^|\s)@tasks\b/i, 'Consider active workspace tasks in your response.'],
  [/(^|\s)@kits\b/i, 'Format reusable outputs cleanly so they can be saved as Kits.'],
  [/(^|\s)@file\b/i, 'Read and inspect the referenced workspace file(s) before answering.'],
  [/(^|\s)@(folder|dir)\b/i, 'List and inspect the referenced directory in the trusted repository.'],
  [/(^|\s)@diff\b/i, 'Inspect the current staged and unstaged git diff (git diff) before answering.'],
  [/(^|\s)@branch\b/i, 'Inspect the current git branch, recent commits, and ahead/behind status before answering.'],
  [/(^|\s)@commit\b/i, 'Inspect recent git commits (git log) and commit diffs before answering.'],
  [/(^|\s)@pr\b/i, 'Inspect the current branch diff and pull request context before answering.'],
  [/(^|\s)@(errors|diagnostics|problems)\b/i, 'Inspect compiler/LSP diagnostics and test errors in the workspace before answering.'],
  [/(^|\s)@tests\b/i, 'Inspect and run relevant unit/integration tests in the workspace.'],
  [/(^|\s)@memory\b/i, 'Consult saved workspace memory and prior learnings relevant to this request.'],
  [/(^|\s)@canvas\b/i, 'Format the output cleanly as a structured document/artifact suitable for Kits / Canvas.'],
  [/(^|\s)@search\b/i, 'Use live web search (web_search) to ground the answer in up-to-date sources.'],
  [/(^|\s)@(agent|subagent)\b/i, 'Delegate independent subtasks to specialized workspace agents when helpful.'],
  [/(^|\s)@(workspace|repo)\b/i, 'Inspect the repository layout, manifests, and architecture before answering.'],
  [/(^|\s)@symbol\b/i, 'Locate and inspect the referenced symbol definition and references in the codebase.'],
  [/(^|\s)@url\b/i, 'Fetch and read the referenced URL using web_fetch before answering.'],
  [/(^|\s)@aiteam\b/i, 'Consult the workspace AI Team roster and agent roles when relevant.'],
  [/(^|\s)@meetings\b/i, 'Consult recent workspace meeting notes and decisions when relevant.'],
  [/(^|\s)@metrics\b/i, 'Consult workspace usage, cost, and evaluation metrics when relevant.'],
  [/(^|\s)@files\b/i, 'Inspect attached or referenced workspace files before answering.'],
];

/** Prompt-driven Claude Code & ChatGPT/Codex slash commands. */
export const PROMPT_SLASH_PREFIXES: Readonly<Record<string, string>> = {
  '/init': 'Inspect this repository and create or update a concise AGENTS.md/CLAUDE.md guide covering project structure, build/test commands, and conventions.',
  '/commit': 'Review the current git status and diff, then propose or create a clear, atomic git commit.',
  '/pr': 'Review the current branch commits and diff, and draft a concise pull request title and summary with verification notes.',
  '/test': 'Run the relevant test suite for the current changes, report results, and fix any failures.',
  '/fix': 'Diagnose and fix the reported bug or error with the smallest safe change, then verify.',
  '/explain': 'Explain clearly how the referenced code or concept works, step by step.',
  '/refactor': 'Refactor the referenced code for clarity and maintainability without changing behavior, then verify.',
  '/debug': 'Investigate the root cause systematically using evidence from logs, code, and tests before proposing or applying a fix.',
  '/bugs': 'Audit the current changes or referenced code for real bugs, edge cases, and regressions.',
  '/security-review': 'Perform a focused security review of the current diff or referenced code (auth, injection, secrets, path traversal, permissions).',
  '/web': 'Use web search and web fetch to answer this using current, cited online sources.',
  '/think': 'Reason carefully through the problem step by step before giving your answer.',
  '/reason': 'Analyze the tradeoffs and edge cases thoroughly before recommending or implementing a solution.',
  '/research': 'Research this topic thoroughly using repository files and/or web search, then synthesize findings with sources.',
  '/deep-research': 'Conduct a comprehensive, multi-source investigation and produce a structured report with verified citations.',
  '/code': 'Write clean, minimal, production-ready code matching the repository style and verify it.',
  '/summarize': 'Provide a concise, bulleted summary of the key points, decisions, and next steps.',
};

/** Expands a prompt-driven slash command like `/fix login bug` into its full instruction. */
export function expandSlashPrompt(cmd: string, rest: string): string | null {
  const prefix = PROMPT_SLASH_PREFIXES[cmd.trim().toLowerCase()];
  if (!prefix) return null;
  const trimmed = rest.trim();
  return trimmed ? `${prefix}\n\n${trimmed}` : prefix;
}

const TRAILING_CONTEXT_HINTS_RE = /(?:(?:\r?\n){1,2}\[Workspace context hints:[^\r\n\]]*\])+\s*$/;

/**
 * Adds concise, deterministic tool-routing hints when the user includes `@` mentions
 * so both cloud and smaller/free models know which tools/sources to consult.
 * Replaces any trailing hint block so newly added `@` mentions are reflected.
 */
export function expandAtMentions(text: string): string {
  const base = text.replace(TRAILING_CONTEXT_HINTS_RE, '');
  const hints: string[] = [];
  for (const [pattern, hint] of MENTION_HINTS) {
    if (pattern.test(base)) hints.push(hint);
  }
  const dynamicMatches = base.matchAll(/(?:^|\s)@(mcp|skill|plugin):([A-Za-z0-9._-]+)/gi);
  for (const m of dynamicMatches) {
    const kind = m[1].toLowerCase();
    const id = m[2];
    if (kind === 'mcp') {
      hints.push(`Prefer enabled MCP server '${id}' tools for this request.`);
    } else {
      hints.push(`Apply enabled ${kind} '${id}' if relevant.`);
    }
  }
  const filePathMatches = base.matchAll(
    /(?:^|\s)@([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+|[A-Za-z0-9._-]+\.(?:ts|tsx|rs|py|js|jsx|json|md|css|go|java|cpp|toml|yaml|yml|sh|bash|zsh|sql|html|xml|txt|mjs|cjs|mts|cts|svelte|vue|rb|php|swift|kt|c|h|hpp)|(?:Makefile|Dockerfile|Procfile|Justfile|Vagrantfile|Gemfile|Rakefile|Brewfile|README|LICENSE|CHANGELOG))(?=$|[\s.,;:!?)\]])/gi
  );
  for (const m of filePathMatches) {
    const filePath = m[1].replace(/[.,;:!?)]+$/, '');
    if (filePath && !filePath.includes(':')) {
      hints.push(`Read the referenced file '${filePath}' before answering.`);
    }
  }
  if (hints.length === 0) return base;
  const unique = Array.from(new Set(hints));
  return `${base}\n\n[Workspace context hints: ${unique.join(' ')}]`;
}

/** Strips trailing internal `[Workspace context hints: ...]` blocks without altering mid-text logs. */
export function stripContextHints(text: string): string {
  return text.replace(TRAILING_CONTEXT_HINTS_RE, '').trim();
}
