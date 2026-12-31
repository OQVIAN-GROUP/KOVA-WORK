import { nextPermissionMode } from './engineRouting';
import { selectedContextUsage, type SessionContextUsage } from './contextGauge';
import { KOVA_EFFORT_LEVELS, modelEfforts, resolveModelEffort, withEffortGuidance } from './lastModel';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  Attachment01Icon,
  Calendar03Icon,
  ChartLineData01Icon,
  CodeIcon,
  CommandIcon,
  CpuIcon,
  File02Icon,
  GitBranchIcon,
  Globe02Icon,
  Layers01Icon,
  PlugSocketIcon,
  SparklesIcon,
  Task01Icon,
  UserGroupIcon,
} from '@hugeicons/core-free-icons';
import ComposerContextMeter from './components/ComposerContextMeter';
import PromptBar, { EffortSelector, type PromptBarCommand, type PromptBarModel, type PromptBarSource } from './components/PromptBar';
import { expandAtMentions, expandSlashPrompt, splitSlashCommand } from './promptTokens';
import type { SlashCommandCategory } from './promptAutocomplete';
import { PREVIEW_PROVIDERS, type ModelCatalogResult, type ProviderCatalogStatus, type ProviderStatus } from './providersCatalog';
import { firstReadyModel } from './firstModel';
import { fetchLocalDiscoveredModels, localProviderLabel } from './providersLocalDiscovery';
import { PROVIDERS_CHANGED_EVENT } from './connectProviderLogic';
import { DEFAULT_LAST_MODEL, UNCONFIGURED_MODEL, selectionFromPromptModel, type LastModelSelection } from './lastModel';
import { TRUSTED_REPOS_CHANGED_EVENT, findMatchingFolder, loadLastFolder, pickAndTrustFolder } from './pickFolder';
import { getWorktreeHealth, type WorktreeHealth } from './engineRuntimeIpc';
import { formatBranchPill, parseWorktreeHealth } from './branchPill';
import type { CapabilitiesState } from './capabilities';
import type { WorkbenchTab } from './workbenchLogic';
import './kova-prompt.css';
import { RELAY_MAX_BODY } from './relayChat';

export type PastedImage = {
  mediaType: string;
  dataBase64: string;
};

const MAX_AGENT_PROMPT_BYTES = 2 * 1024 * 1024;
const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;
import {
  AGENT_RUN_POLL_MS,
  agentRunCancelPayload,
  agentRunPollPayload,
  agentRunStatusLabel,
  applyAgentRunSnapshot,
  createAgentRunState,
  formatAgentRunUsage,
  parseAgentRunCancelResult,
  parseAgentRunRoutes,
  parseAgentRunSnapshot,
  terminalAgentRunState,
  type AgentRunRoute,
  type AgentRunViewState,
} from './agentRun';
import {
  EXECUTION_MODE_LABEL,
  isCodingPrompt,
  resolveComposerDispatch,
  startDirectCompletion,
} from './composerDispatch';

type SpeechResult = { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> };
type SpeechInput = {
  onresult: ((event: SpeechResult) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechInput;
  webkitSpeechRecognition?: new () => SpeechInput;
};

type SlashAction =
  | { kind: 'nav'; page: string; description: string }
  | { kind: 'workbench'; tab: WorkbenchTab; description: string }
  | { kind: 'mode'; mode: PermissionOptionId; description: string }
  | { kind: 'prompt'; prefix: string; description: string }
  | { kind: 'action'; id: 'hidebot' | 'new' | 'clear' | 'compact' | 'export' | 'pin' | 'undo' | 'rewind' | 'help' | 'search' | 'connect' | 'memory'; description: string };

const SLASH_COMMANDS: ReadonlyArray<{ cmd: string; category: SlashCommandCategory; target: SlashAction }> = [
  // Claude Code — workbench tools, session controls & coding prompts
  { cmd: '/connect', category: 'Claude Code', target: { kind: 'action', id: 'connect', description: 'Connect a provider API key to Vault' } },
  { cmd: '/plan', category: 'Claude Code', target: { kind: 'mode', mode: 'plan', description: 'Switch to Plan mode (read-only)' } },
  { cmd: '/bypass', category: 'Claude Code', target: { kind: 'mode', mode: 'bypass', description: 'Switch to Bypass permissions mode' } },
  { cmd: '/ask', category: 'Claude Code', target: { kind: 'mode', mode: 'ask', description: 'Switch to Ask for approval mode' } },
  { cmd: '/diff', category: 'Claude Code', target: { kind: 'workbench', tab: 'changes', description: 'Open Git Changes / Diff pane' } },
  { cmd: '/kits', category: 'Claude Code', target: { kind: 'workbench', tab: 'kits', description: 'Open Kits panel (Artifacts)' } },
  { cmd: '/browser', category: 'Claude Code', target: { kind: 'workbench', tab: 'browser', description: 'Open built-in Browser pane' } },
  { cmd: '/term', category: 'Claude Code', target: { kind: 'workbench', tab: 'terminal', description: 'Open right-side Terminal pane' } },
  { cmd: '/computer', category: 'Claude Code', target: { kind: 'workbench', tab: 'computer', description: 'Open Computer control pane' } },
  { cmd: '/files', category: 'Claude Code', target: { kind: 'workbench', tab: 'files', description: 'Open workspace Files pane' } },
  { cmd: '/review', category: 'Claude Code', target: { kind: 'workbench', tab: 'changes', description: 'Open Git Changes / Review pane' } },
  { cmd: '/new', category: 'Claude Code', target: { kind: 'action', id: 'new', description: 'Start a new session' } },
  { cmd: '/clear', category: 'Claude Code', target: { kind: 'action', id: 'clear', description: 'Clear the current draft & turns' } },
  { cmd: '/compact', category: 'Claude Code', target: { kind: 'action', id: 'compact', description: 'Summarize older turns to keep thread snappy' } },
  { cmd: '/export', category: 'Claude Code', target: { kind: 'action', id: 'export', description: 'Download this conversation as HTML' } },
  { cmd: '/pin', category: 'Claude Code', target: { kind: 'action', id: 'pin', description: 'Pin or unpin the current chat thread' } },
  { cmd: '/undo', category: 'Claude Code', target: { kind: 'action', id: 'undo', description: 'Revert the latest git checkpoint edits' } },
  { cmd: '/help', category: 'Claude Code', target: { kind: 'action', id: 'help', description: 'Show keyboard shortcuts' } },
  { cmd: '/hidebot', category: 'Claude Code', target: { kind: 'action', id: 'hidebot', description: 'Hide the floating agent bot' } },
  { cmd: '/doctor', category: 'Claude Code', target: { kind: 'nav', page: 'Diagnostics', description: 'Run system & environment diagnostics' } },
  { cmd: '/cost', category: 'Claude Code', target: { kind: 'nav', page: 'Report', description: 'View token usage & cost report' } },
  { cmd: '/usage', category: 'Claude Code', target: { kind: 'nav', page: 'Report', description: 'View token usage & metrics' } },
  { cmd: '/permissions', category: 'Claude Code', target: { kind: 'nav', page: 'Governor', description: 'Manage permissions, policies & limits' } },
  { cmd: '/approvals', category: 'Claude Code', target: { kind: 'nav', page: 'Governor', description: 'Configure approval & sandbox policies' } },
  { cmd: '/status', category: 'Claude Code', target: { kind: 'nav', page: 'Live dashboard', description: 'View active runs & workspace status' } },
  { cmd: '/resume', category: 'Claude Code', target: { kind: 'nav', page: 'Recent', description: 'Resume a recent conversation' } },
  { cmd: '/rewind', category: 'Claude Code', target: { kind: 'action', id: 'rewind', description: 'Rewind conversation and tracked files to a turn' } },
  { cmd: '/agents', category: 'Claude Code', target: { kind: 'nav', page: 'AI Team', description: 'Open AI Team & subagents' } },
  { cmd: '/config', category: 'Claude Code', target: { kind: 'nav', page: 'Workspace settings', description: 'Open workspace configuration' } },
  { cmd: '/memory', category: 'Claude Code', target: { kind: 'action', id: 'memory', description: 'Open workspace memory & learnings' } },
  { cmd: '/init', category: 'Claude Code', target: { kind: 'prompt', prefix: '/init', description: 'Create/update AGENTS.md project guide' } },
  { cmd: '/commit', category: 'Claude Code', target: { kind: 'prompt', prefix: '/commit', description: 'Review diff and create a git commit' } },
  { cmd: '/pr', category: 'Claude Code', target: { kind: 'prompt', prefix: '/pr', description: 'Draft a pull request title & summary' } },
  { cmd: '/test', category: 'Claude Code', target: { kind: 'prompt', prefix: '/test', description: 'Run relevant tests and fix failures' } },
  { cmd: '/fix', category: 'Claude Code', target: { kind: 'prompt', prefix: '/fix', description: 'Diagnose and fix a bug or error' } },
  { cmd: '/explain', category: 'Claude Code', target: { kind: 'prompt', prefix: '/explain', description: 'Explain code or a concept step by step' } },
  { cmd: '/refactor', category: 'Claude Code', target: { kind: 'prompt', prefix: '/refactor', description: 'Refactor code without changing behavior' } },
  { cmd: '/debug', category: 'Claude Code', target: { kind: 'prompt', prefix: '/debug', description: 'Investigate root cause systematically' } },
  { cmd: '/bugs', category: 'Claude Code', target: { kind: 'prompt', prefix: '/bugs', description: 'Audit changes for bugs & regressions' } },
  { cmd: '/security-review', category: 'Claude Code', target: { kind: 'prompt', prefix: '/security-review', description: 'Security audit of diff or code' } },
  // ChatGPT/Codex — chat-style prompts & aliases
  { cmd: '/web', category: 'ChatGPT/Codex', target: { kind: 'prompt', prefix: '/web', description: 'Search the web with citations' } },
  { cmd: '/think', category: 'ChatGPT/Codex', target: { kind: 'prompt', prefix: '/think', description: 'Reason carefully step by step' } },
  { cmd: '/reason', category: 'ChatGPT/Codex', target: { kind: 'prompt', prefix: '/reason', description: 'Deep tradeoff & edge-case analysis' } },
  { cmd: '/research', category: 'ChatGPT/Codex', target: { kind: 'prompt', prefix: '/research', description: 'Multi-source research & synthesis' } },
  { cmd: '/deep-research', category: 'ChatGPT/Codex', target: { kind: 'prompt', prefix: '/deep-research', description: 'Comprehensive cited research report' } },
  { cmd: '/code', category: 'ChatGPT/Codex', target: { kind: 'prompt', prefix: '/code', description: 'Write clean production-ready code' } },
  { cmd: '/summarize', category: 'ChatGPT/Codex', target: { kind: 'prompt', prefix: '/summarize', description: 'Concise bulleted summary' } },
  { cmd: '/canvas', category: 'ChatGPT/Codex', target: { kind: 'workbench', tab: 'kits', description: 'Open Canvas / Kits artifact panel' } },
  { cmd: '/fork', category: 'ChatGPT/Codex', target: { kind: 'action', id: 'new', description: 'Start a fresh branched session' } },
  // Navigation — app screens & palette
  { cmd: '/search', category: 'Navigation', target: { kind: 'action', id: 'search', description: 'Open command palette (Ctrl K)' } },
  { cmd: '/recent', category: 'Navigation', target: { kind: 'nav', page: 'Recent', description: 'Open Recent DM & Relay chats' } },
  { cmd: '/connected', category: 'Navigation', target: { kind: 'nav', page: 'Connected', description: 'Open Connected directory' } },
  { cmd: '/groups', category: 'Navigation', target: { kind: 'nav', page: 'Groups', description: 'Open Groups conversations' } },
  { cmd: '/meetings', category: 'Navigation', target: { kind: 'nav', page: 'Meetings', description: 'Open Meeting Room' } },
  { cmd: '/tasks', category: 'Navigation', target: { kind: 'nav', page: 'Tasks', description: 'Open Tasks board' } },
  { cmd: '/aiteam', category: 'Navigation', target: { kind: 'nav', page: 'AI Team', description: 'Open AI Team roster' } },
  { cmd: '/report', category: 'Navigation', target: { kind: 'nav', page: 'Report', description: 'Open Workspace report' } },
  { cmd: '/operations', category: 'Navigation', target: { kind: 'nav', page: 'Operations', description: 'Open Operations hub' } },
  { cmd: '/livedashboard', category: 'Navigation', target: { kind: 'nav', page: 'Live dashboard', description: 'Open Live dashboard' } },
  { cmd: '/governor', category: 'Navigation', target: { kind: 'nav', page: 'Governor', description: 'Limits & budgets' } },
  { cmd: '/evals', category: 'Navigation', target: { kind: 'nav', page: 'Evals', description: 'Evals & benchmarks' } },
  { cmd: '/checkpoints', category: 'Navigation', target: { kind: 'nav', page: 'Checkpoints', description: 'Git checkpoints & diffs' } },
  { cmd: '/audit', category: 'Navigation', target: { kind: 'nav', page: 'Audit log', description: 'Security & action audit log' } },
  { cmd: '/diagnostics', category: 'Navigation', target: { kind: 'nav', page: 'Diagnostics', description: 'System & runtime diagnostics' } },
  { cmd: '/webhooks', category: 'Navigation', target: { kind: 'nav', page: 'Webhook server', description: 'Local webhook server' } },
  { cmd: '/vault', category: 'Navigation', target: { kind: 'nav', page: 'Vault', description: 'Write-only secret vault' } },
  { cmd: '/harness', category: 'Navigation', target: { kind: 'nav', page: 'Harness tools', description: 'Trusted repos & worktrees' } },
  { cmd: '/context', category: 'Navigation', target: { kind: 'nav', page: 'Context explorer', description: 'Repo context explorer' } },
  { cmd: '/terminal', category: 'Navigation', target: { kind: 'nav', page: 'Terminal', description: 'Open full Terminal screen' } },
  { cmd: '/jobs', category: 'Navigation', target: { kind: 'nav', page: 'Jobs', description: 'Background job queue' } },
  { cmd: '/settings', category: 'Navigation', target: { kind: 'nav', page: 'Workspace settings', description: 'Open Workspace settings' } },
  { cmd: '/mcp', category: 'Navigation', target: { kind: 'nav', page: 'MCP', description: 'Open MCP Servers page' } },
  { cmd: '/plugins', category: 'Navigation', target: { kind: 'nav', page: 'Plugins', description: 'Open Plugins page' } },
  { cmd: '/skills', category: 'Navigation', target: { kind: 'nav', page: 'Skills', description: 'Open Skills install page' } },
  { cmd: '/connectors', category: 'Navigation', target: { kind: 'nav', page: 'Connectors', description: 'Open Connectors page' } },
];

const SLASH_MAP = new Map(SLASH_COMMANDS.map(item => [item.cmd, item.target]));

const BASE_SOURCES: PromptBarSource[] = [
  { key: 'files', name: 'files', description: 'Attach images (10 MB) or text and code (256 KB)', icon: Attachment01Icon, attach: true },
  { key: 'browser', name: 'browser', description: 'Reference the built-in Browser pane', icon: Globe02Icon },
  { key: 'terminal', name: 'terminal', description: 'Reference Terminal output / shell', icon: CommandIcon },
  { key: 'computer', name: 'computer', description: 'Reference desktop Computer status', icon: CpuIcon },
  { key: 'git', name: 'git', description: 'Reference current Git diff & changes', icon: GitBranchIcon },
  { key: 'docs', name: 'docs', description: 'Reference repo specs & docs', icon: File02Icon },
  { key: 'code', name: 'code', description: 'Reference source files in trusted repo', icon: CodeIcon },
  { key: 'web', name: 'web', description: 'Include a web search request', icon: Globe02Icon },
  { key: 'mcp', name: 'mcp', description: 'Reference enabled MCP server tools', icon: PlugSocketIcon },
  { key: 'kits', name: 'kits', description: 'Reference saved Kits (Artifacts)', icon: Layers01Icon },
  { key: 'skills', name: 'skills', description: 'Reference active skills & drafts', icon: SparklesIcon },
  { key: 'plugins', name: 'plugins', description: 'Reference enabled plugin bundles', icon: Layers01Icon },
  { key: 'tasks', name: 'tasks', description: 'Reference active workspace tasks', icon: Task01Icon },
  { key: 'aiteam', name: 'aiteam', description: 'Reference workspace AI agents', icon: UserGroupIcon },
  { key: 'meetings', name: 'meetings', description: 'Reference recent meeting notes', icon: Calendar03Icon },
  { key: 'metrics', name: 'metrics', description: 'Reference usage & eval metrics', icon: ChartLineData01Icon },
  { key: 'file', name: 'file', description: 'Reference a specific workspace file', icon: File02Icon },
  { key: 'folder', name: 'folder', description: 'Reference a directory in the repo', icon: File02Icon },
  { key: 'diff', name: 'diff', description: 'Reference staged & unstaged git diff', icon: GitBranchIcon },
  { key: 'branch', name: 'branch', description: 'Reference current git branch & status', icon: GitBranchIcon },
  { key: 'commit', name: 'commit', description: 'Reference recent git commits', icon: GitBranchIcon },
  { key: 'pr', name: 'pr', description: 'Reference branch diff / PR context', icon: GitBranchIcon },
  { key: 'errors', name: 'errors', description: 'Reference compiler/LSP diagnostics', icon: CommandIcon },
  { key: 'tests', name: 'tests', description: 'Reference & run relevant tests', icon: CommandIcon },
  { key: 'memory', name: 'memory', description: 'Reference saved workspace memory', icon: SparklesIcon },
  { key: 'canvas', name: 'canvas', description: 'Output as a Canvas / Kits document', icon: Layers01Icon },
  { key: 'search', name: 'search', description: 'Search the live web for sources', icon: Globe02Icon },
  { key: 'agent', name: 'agent', description: 'Delegate to a specialized agent', icon: UserGroupIcon },
  { key: 'workspace', name: 'workspace', description: 'Reference full repo structure', icon: CodeIcon },
  { key: 'symbol', name: 'symbol', description: 'Reference a symbol definition', icon: CodeIcon },
  { key: 'url', name: 'url', description: 'Fetch and read a URL', icon: Globe02Icon },
];

const ENGINE_CATALOG_MODELS: PromptBarModel[] = [
  { key: 'claude-sub', name: 'Claude Code (Subscription)', group: 'Subscriptions', tier: 'CLI' },
  { key: 'codex-sub', name: 'Codex (Subscription)', group: 'Subscriptions', tier: 'CLI' },
  { key: 'gemini-sub', name: 'Gemini CLI (Subscription)', group: 'Subscriptions', tier: 'CLI' },
  { key: 'openrouter-api::anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', group: 'OpenRouter', tier: 'Medium' },
  { key: 'openrouter-api::openai/gpt-4.1', name: 'GPT-4.1', group: 'OpenRouter', tier: 'Medium' },
  { key: 'openrouter-api::deepseek/deepseek-chat', name: 'DeepSeek V3', group: 'OpenRouter', tier: 'Low' },
  { key: 'openrouter-api::google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', group: 'OpenRouter', tier: 'High' },
  { key: 'kilocode-api::kilo-auto/free', name: 'Kilo Auto Free', group: 'Kilo Code Gateway', free: true },
  { key: 'kilocode-api::anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', group: 'Kilo Code Gateway', tier: 'Medium' },
  { key: 'tokenharbor-api::gpt-4.1', name: 'GPT-4.1', group: 'Token Harbor', tier: 'Medium' },
  { key: 'gemini-api::gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', group: 'Google Gemini', tier: 'Low' },
  { key: 'gemini-api::gemini-2.5-pro', name: 'Gemini 2.5 Pro', group: 'Google Gemini', tier: 'High' },
  { key: 'anthropic-api::claude-sonnet-4', name: 'Claude Sonnet 4', group: 'Anthropic', tier: 'Medium' },
  { key: 'openai-api::gpt-4.1', name: 'GPT-4.1', group: 'OpenAI', tier: 'Medium' },
  ...PREVIEW_PROVIDERS
    .filter(p => (p.authMethod === 'api_key' || p.authMethod === 'local')
      && !['opencode-zen', 'opencode-go', 'openrouter-api', 'kilocode-api', 'tokenharbor-api', 'anthropic-api', 'openai-api', 'gemini-api'].includes(p.id))
    .map(p => ({
      key: `${p.id}::${p.modelHint ?? ''}`,
      name: p.modelHint ?? p.label,
      group: p.label,
      tier: p.authMethod === 'local' ? 'Local' : undefined,
    })),
];

function errorMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  const text = String(reason ?? '').trim();
  return text || 'Direct API run failed';
}

const promptCommands: PromptBarCommand[] = SLASH_COMMANDS.map(item => ({
  key: item.cmd.slice(1),
  name: item.cmd,
  description: item.target.description,
  category: item.category,
}));

type PermissionOptionId = 'plan' | 'manual' | 'ask' | 'accept_edits' | 'bypass';

const PERMISSION_OPTIONS: ReadonlyArray<{ id: PermissionOptionId; short: string; label: string; desc: string }> = [
  { id: 'plan', short: 'Plan', label: 'Plan mode', desc: 'Read-only: inspect & propose a plan without editing' },
  { id: 'manual', short: 'Manual', label: 'Manual', desc: 'Confirm every edit, command & MCP call' },
  { id: 'ask', short: 'Ask', label: 'Ask for approval', desc: 'Read freely; confirm edits & commands' },
  { id: 'accept_edits', short: 'Accept edits', label: 'Accept edits', desc: 'Auto-apply edits; confirm deletes & commands' },
  { id: 'bypass', short: 'Bypass', label: 'Bypass permissions', desc: 'Run all allowlisted repo actions automatically' },
];

export default function HomeComposer({
  draft,
  setDraft,
  onNavigate,
  onHideBot,
  onModelChange,
  onProviderChange,
  onEngineSelect,
  defaultModelKey,
  savedModel,
  onPersistModel,
  onEffortChange,
  defaultEffort,
  agentPersona,
  onAgentPersonaChange,
  permissionMode = 'bypass',
  onPermissionModeChange,
  sessionUsage,
  onOpenRepos,
  workspaceId = null,
  externalBusy = false,
  onExternalStop,
  capabilities,
  onStartSession,
  onOpenWorkbench,
  onNewSession,
  onClearSession,
  onCompactSession,
  onExportSession,
  onPinSession,
  onUndoSession,
  onRewindSession,
  onOpenShortcuts,
  onOpenPalette,
  onOpenConnect,
  onOpenMemory,
  placeholder = 'Ask KOVA anything…',
  folderAbove = false,
  compactContext = false,
  welcome,
}: {
  draft: string;
  setDraft: (value: string) => void;
  onNavigate: (page: string) => void;
  onHideBot?: () => void;
  onModelChange?: (name: string) => void;
  onProviderChange?: (id: string) => void;
  onEngineSelect?: (providerId: string, model: string, label: string) => void;
  defaultModelKey?: string;
  savedModel?: LastModelSelection;
  onPersistModel?: (selection: LastModelSelection) => void;
  onEffortChange?: (effort: string) => void;
  defaultEffort?: string;
  agentPersona?: string;
  onAgentPersonaChange?: (name: string) => void;
  permissionMode?: PermissionOptionId;
  onPermissionModeChange?: (mode: PermissionOptionId) => void;
  sessionUsage?: SessionContextUsage;
  onOpenRepos?: () => void;
  workspaceId?: string | null;
  externalBusy?: boolean;
  onExternalStop?: () => void;
  capabilities?: CapabilitiesState;
  onStartSession?: (message: string, effort?: string, images?: PastedImage[], intent?: 'queue' | 'steer') => void;
  onOpenWorkbench?: (tab: WorkbenchTab) => void;
  onNewSession?: () => void;
  onClearSession?: () => void;
  onCompactSession?: (focus?: string) => void;
  onExportSession?: () => void;
  onPinSession?: () => void;
  onUndoSession?: () => void;
  onRewindSession?: () => void;
  onOpenShortcuts?: () => void;
  onOpenPalette?: () => void;
  onOpenConnect?: (initialQuery?: string) => void;
  onOpenMemory?: () => void;
  placeholder?: string;
  folderAbove?: boolean;
  compactContext?: boolean;
  welcome?: ReactNode;
}) {
  const available = isTauri();
  const file = useRef<HTMLInputElement>(null);
  const fileResult = useRef<((name?: string) => void) | null>(null);
  const contents = useRef(new Map<string, string>());
  const imagesRef = useRef(new Map<string, PastedImage>());
  const [, setImagesRevision] = useState(0);
  const speech = useRef<SpeechInput | null>(null);
  const startSeqRef = useRef(0);
  const lastSentPromptRef = useRef('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.shiftKey && e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const active = document.activeElement;
        if (active?.closest('dialog[open], [aria-modal="true"]') || document.querySelector('dialog[open], [aria-modal="true"]')) return;
        e.preventDefault();
        onPermissionModeChange?.(nextPermissionMode(permissionMode));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        onNewSession?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [permissionMode, onPermissionModeChange, onNewSession]);
  const runRef = useRef<AgentRunViewState | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [notice, setNotice] = useState('');
  const [routes, setRoutes] = useState<AgentRunRoute[]>([]);
  const [routesLoaded, setRoutesLoaded] = useState(!available);
  const [routeLoadError, setRouteLoadError] = useState('');
  const [run, setRun] = useState<AgentRunViewState | null>(null);
  const [runPrompt, setRunPrompt] = useState('');
  const [runRouteName, setRunRouteName] = useState('');
  const [runError, setRunError] = useState('');
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [dynamicSources, setDynamicSources] = useState<PromptBarSource[]>([]);
  const [workspaceFileSources, setWorkspaceFileSources] = useState<PromptBarSource[]>([]);
  const [customCommandRows, setCustomCommandRows] = useState<PromptBarCommand[]>([]);
  const [liveModels, setLiveModels] = useState<PromptBarModel[]>([]);
  const savedModelRef = useRef(savedModel);
  savedModelRef.current = savedModel;
  const [modelsStatus, setModelsStatus] = useState('');
  const [catalogStatuses, setCatalogStatuses] = useState<ProviderCatalogStatus[]>([]);
  const [permOpen, setPermOpen] = useState(false);
  const [activeFolder, setActiveFolder] = useState('');
  const [folderTrusted, setFolderTrusted] = useState(true);
  const [worktreeHealth, setWorktreeHealth] = useState<WorktreeHealth | null>(null);
  const [pickingFolder, setPickingFolder] = useState(false);
  const permRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!permOpen) return;
    const onDown = (e: MouseEvent) => {
      if (permRef.current && !permRef.current.contains(e.target as Node)) setPermOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPermOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [permOpen]);

  useEffect(() => {
    setPermOpen(false);
  }, [draft]);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    const refreshFolder = (ev?: Event) => {
      const selected = (ev as CustomEvent<{ selected?: string }> | undefined)?.detail?.selected;
      if (selected) {
        setActiveFolder(selected);
        setFolderTrusted(true);
        return;
      }
      invoke<string[]>('harness_trusted_repos_list').then(list => {
        if (!alive) return;
        if (Array.isArray(list) && list.length > 0) {
          const saved = loadLastFolder();
          setActiveFolder(prev => {
            if (prev) {
              const matched = findMatchingFolder(list, prev);
              if (matched) return matched;
            }
            if (saved) {
              const matched = findMatchingFolder(list, saved);
              if (matched) return matched;
            }
            return '';
          });
          setFolderTrusted(true);
        } else {
          setActiveFolder('');
          setFolderTrusted(false);
        }
      }, () => {});
    };
    refreshFolder();
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, refreshFolder);
    window.addEventListener('focus', refreshFolder);
    return () => {
      alive = false;
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, refreshFolder);
      window.removeEventListener('focus', refreshFolder);
    };
  }, [available]);

  useEffect(() => {
    if (!savedModel || savedModel.engineProviderId !== 'opencode-zen') return;
    const cliModel = liveModels.find(m => m.key === `opencode-sub::opencode/${savedModel.engineModel}`);
    if (!cliModel) return;
    const next = selectionFromPromptModel(cliModel, savedModel, 'OpenCode CLI');
    if (next) {
      onPersistModel?.(next);
      onEngineSelect?.(next.engineProviderId, next.engineModel, next.label);
    }
  }, [liveModels, savedModel, onPersistModel, onEngineSelect]);

  async function chooseFolder() {
    if (!available) {
      setNotice('Open the KOVA desktop app to select a local folder with your OS file manager.');
      return;
    }
    if (pickingFolder) return;
    setPickingFolder(true);
    setNotice('');
    try {
      const selected = await pickAndTrustFolder(activeFolder);
      if (selected) {
        setActiveFolder(selected);
        setFolderTrusted(true);
      }
    } catch (reason) {
      setNotice(errorMessage(reason));
    } finally {
      setPickingFolder(false);
    }
  }

  const activeFolderLabel = activeFolder
    ? activeFolder.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() ?? activeFolder
    : 'Select folder';
  const currentPerm = PERMISSION_OPTIONS.find(o => o.id === permissionMode) ?? PERMISSION_OPTIONS[1];

  const enabledRoutes = useMemo(() => routes.filter(route => route.enabled), [routes]);
  const promptModels = useMemo(() => {
    const directModels: PromptBarModel[] = enabledRoutes.map(route => ({
      key: route.id,
      name: route.model,
      group: 'Configured routes',
      tier: route.tier,
      tag: `${route.provider} · ${route.tier}`,
      execution: 'direct',
    }));

    const out: PromptBarModel[] = [];
    const seen = new Set<string>();
    const savedFallback: PromptBarModel[] =
      savedModel && savedModel.modelKey.includes('::')
        ? [{ key: savedModel.modelKey, name: savedModel.name, group: savedModel.group }]
        : [];
    for (const m of [...liveModels, ...ENGINE_CATALOG_MODELS, ...savedFallback]) {
      if (seen.has(m.key)) continue;
      seen.add(m.key);
      out.push({ ...m, execution: 'tools' });
    }
    return [...out, ...directModels].map(m => ({ ...m, efforts: modelEfforts(m.key) }));
  }, [enabledRoutes, liveModels, savedModel]);
  const selectedModelKey = defaultModelKey ?? savedModel?.modelKey ?? '';
  const [personas, setPersonas] = useState<Array<{name: string; description: string}>>([]);
  useEffect(() => {
    let live = true;
    if (isTauri()) {
      let repo: string | null = null;
      try { repo = localStorage.getItem('kova-repo-cwd') || null; } catch {}
      void invoke<Array<{name: string; description: string}>>('subagent_personas_list', { repoRoot: repo })
        .then(list => { if (live && Array.isArray(list)) setPersonas(list); }).catch(() => {});
    }
    return () => { live = false; };
  }, [workspaceId]);
  const [effortByModel, setEffortByModel] = useState<Record<string, string>>({});
  const effortChoices = KOVA_EFFORT_LEVELS;
  const selectedEffort = effortByModel[selectedModelKey] ?? KOVA_EFFORT_LEVELS.find(e => e.toLowerCase() === defaultEffort?.toLowerCase()) ?? 'Medium';
  const selectedDirectRoute = available
    ? enabledRoutes.find(route => route.id === selectedModelKey)
    : undefined;
  const codingPrompt = isCodingPrompt(draft);
  const toolCapableTarget = useMemo(() => {
    const fallback = savedModel ?? DEFAULT_LAST_MODEL;
    const engineKey = `${fallback.engineProviderId}::${fallback.engineModel}`;
    return promptModels.find(m => m.execution === 'tools' && m.key === engineKey)
      ?? promptModels.find(m => m.execution === 'tools' && m.key === DEFAULT_LAST_MODEL.modelKey)
      ?? promptModels.find(m => m.execution === 'tools');
  }, [promptModels, savedModel]);

  const activeRunId = run && !run.done ? run.runId : null;
  const running = Boolean(run && !run.done);

  useEffect(() => {
    runRef.current = run;
  }, [run]);

  // In desktop mode, include enabled MCP servers and plugins/skills in the @ menu.
  useEffect(() => {
    if (!available) return;
    let active = true;
    void Promise.allSettled([
      invoke<Array<{ id?: string; name?: string; enabled?: boolean }>>('mcp_server_list'),
      invoke<Array<{ id?: string; name?: string; kind?: string; enabled?: boolean }>>('plugin_bundle_list'),
    ]).then(([mcpRes, bundleRes]) => {
      if (!active) return;
      const extra: PromptBarSource[] = [];
      if (mcpRes.status === 'fulfilled' && Array.isArray(mcpRes.value) && (!capabilities || capabilities.mcpBinding)) {
        for (const s of mcpRes.value) {
          if (s.enabled !== false && s.id) {
            extra.push({ key: `mcp-${s.id}`, name: `mcp:${s.id}`, description: s.name || 'MCP server', icon: PlugSocketIcon });
          }
        }
      }
      if (bundleRes.status === 'fulfilled' && Array.isArray(bundleRes.value) && (!capabilities || capabilities.pluginsSkills)) {
        for (const b of bundleRes.value) {
          if (b.enabled !== false && b.id) {
            extra.push({
              key: `bundle-${b.id}`,
              name: `${b.kind === 'skill' ? 'skill' : 'plugin'}:${b.id}`,
              description: b.name || (b.kind === 'skill' ? 'Skill' : 'Plugin'),
              icon: b.kind === 'skill' ? SparklesIcon : Layers01Icon,
            });
          }
        }
      }
      setDynamicSources(extra);
    });
    return () => { active = false; };
  }, [available, capabilities]);

  const sources = useMemo(() => {
    const filteredBase = BASE_SOURCES.filter(s => {
      if (!capabilities) return true;
      if (s.key === 'kits') return capabilities.kits;
      if (s.key === 'mcp') return capabilities.mcpBinding;
      if (s.key === 'skills' || s.key === 'plugins') return capabilities.pluginsSkills;
      if (s.key === 'browser') return capabilities.browser;
      if (s.key === 'terminal') return capabilities.terminal;
      if (s.key === 'computer') return capabilities.computer;
      return true;
    });
    return [...filteredBase, ...dynamicSources, ...workspaceFileSources];
  }, [dynamicSources, workspaceFileSources, capabilities]);

  useEffect(() => {
    const clean = activeFolder.trim();
    if (!available || !clean) {
      setWorkspaceFileSources([]);
      return;
    }
    let alive = true;
    const refreshFiles = () => {
      void invoke<string[]>('engine_workspace_files', { repoCwd: clean, limit: 2000 })
        .then(files => {
          if (!alive || !Array.isArray(files)) return;
          setWorkspaceFileSources(
            files.map(rel => ({
              key: `file:${rel}`,
              name: rel,
              repoPath: rel,
              description: 'Workspace file',
              icon: File02Icon,
            })),
          );
        })
        .catch(() => {
          if (alive) setWorkspaceFileSources([]);
        });
    };
    refreshFiles();
    window.addEventListener('focus', refreshFiles);
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, refreshFiles);
    return () => {
      alive = false;
      window.removeEventListener('focus', refreshFiles);
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, refreshFiles);
    };
  }, [available, activeFolder]);

  const branchPill = useMemo(() => formatBranchPill(worktreeHealth), [worktreeHealth]);

  useEffect(() => {
    const clean = activeFolder.trim();
    if (!available || !clean || !folderTrusted) {
      setWorktreeHealth(null);
      return;
    }
    let alive = true;
    const refresh = () => {
      void getWorktreeHealth(clean).then(
        raw => {
          if (alive) setWorktreeHealth(parseWorktreeHealth(raw));
        },
        () => {
          if (alive) setWorktreeHealth(null);
        },
      );
    };
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener(TRUSTED_REPOS_CHANGED_EVENT, refresh);
    return () => {
      alive = false;
      window.removeEventListener('focus', refresh);
      window.removeEventListener(TRUSTED_REPOS_CHANGED_EVENT, refresh);
    };
  }, [available, activeFolder, folderTrusted, externalBusy]);

  const customCommandsActive = draft.startsWith('/');
  useEffect(() => {
    if (!available || !customCommandsActive) return;
    let alive = true;
    const clean = activeFolder.trim();
    void invoke<unknown[]>('custom_commands_list', { repoRoot: clean || null })
      .then(items => {
        if (!alive || !Array.isArray(items)) return;
        const rows: PromptBarCommand[] = [];
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const raw = item as Record<string, unknown>;
          if (typeof raw.name !== 'string' || !raw.name.trim()) continue;
          const description = typeof raw.description === 'string' && raw.description.trim()
            ? raw.description.trim()
            : typeof raw.argumentHint === 'string' && raw.argumentHint.trim()
              ? raw.argumentHint.trim()
              : 'Custom command';
          rows.push({
            key: `custom:${raw.name}`,
            name: `/${raw.name.replace(/^\/+/, '')}`,
            description,
            category: 'Custom commands',
            preview: typeof raw.content === 'string' ? raw.content.slice(0, 1500) : undefined,
          });
        }
        setCustomCommandRows(rows);
      })
      .catch(() => {
        if (alive) setCustomCommandRows([]);
      });
    return () => { alive = false; };
  }, [available, activeFolder, customCommandsActive]);

  const visibleCommands = useMemo(
    () => [
      ...promptCommands.filter(c => !(capabilities && !capabilities.kits && c.name === '/kits')),
      ...customCommandRows,
    ],
    [capabilities, customCommandRows],
  );

  useEffect(() => {
    const input = file.current;
    const cancel = () => { fileResult.current?.(); fileResult.current = null; };
    input?.addEventListener('cancel', cancel);
    return () => {
      input?.removeEventListener('cancel', cancel);
      cancel();
      speech.current?.stop();
    };
  }, []);

  // Fetch live model catalogs from every ready provider (OS Keychain / env / local).
  useEffect(() => {
    if (!available) return;
    let active = true;
    let request = 0;
    const fetchModels = () => {
      const current = ++request;
      setModelsStatus('Loading models…');
      invoke<ModelCatalogResult>('providers_fetch_catalog')
        .then(async catalog => {
          if (!active || current !== request) return;
          const items = Array.isArray(catalog?.models) ? catalog.models : [];
          const statuses = Array.isArray(catalog?.statuses) ? catalog.statuses : [];
          const summary = catalog?.incomplete && !statuses.some(status => !status.ok || status.truncated)
            ? 'The model catalog is incomplete.' : '';
          const mapped: {
            key: string;
            name: string;
            group: string;
            free?: boolean;
          }[] = items.map(m => ({
            key: `${m.providerId}::${m.id}`,
            name: m.name,
            group: m.providerLabel,
            free: m.free,
          }));
          const localModels = await fetchLocalDiscoveredModels();
          if (!active || current !== request) return;
          const existing = new Set(mapped.map(m => m.key));
          for (const local of localModels) {
            const key = `${local.providerId}::${local.id}`;
            if (existing.has(key)) continue;
            existing.add(key);
            mapped.push({ key, name: local.label, group: localProviderLabel(local.providerId), free: false });
          }
          if (mapped.length > 0) {
            setLiveModels(mapped);
            setCatalogStatuses(statuses);
            setModelsStatus(summary);
          } else {
            setLiveModels([]);
            setCatalogStatuses(statuses);
            setModelsStatus(summary || 'No live models returned — check API keys in Settings → Providers.');
          }
          void invoke<ProviderStatus[]>('providers_list').then(providers => {
            if (!active || current !== request || savedModelRef.current?.modelKey) return;
            const model = firstReadyModel(catalog, providers);
            if (!model) return;
            const next = selectionFromPromptModel(model, UNCONFIGURED_MODEL, model.group);
            if (!next) return;
            onPersistModel?.(next);
            onModelChange?.(next.label);
            if (!model.key.includes('::')) onProviderChange?.(model.key);
            else onEngineSelect?.(next.engineProviderId, next.engineModel, next.label);
          }).catch(() => {});
        })
        .catch(() => {
          if (active && current === request) {
            setLiveModels([]);
            setCatalogStatuses([]);
            setModelsStatus('Could not load live models. Check provider connections in Settings → Providers and retry.');
          }
        });
    };
    fetchModels();
    window.addEventListener(PROVIDERS_CHANGED_EVENT, fetchModels);
    return () => {
      active = false;
      window.removeEventListener(PROVIDERS_CHANGED_EVENT, fetchModels);
    };
  }, [available]);

  useEffect(() => {
    if (!available) return;
    let active = true;
    setRouteLoadError('');
    invoke<unknown>('router_config_read')
      .then(raw => {
        if (!active) return;
        try {
          setRoutes(parseAgentRunRoutes(raw));
        } catch (reason) {
          setRoutes([]);
          setRouteLoadError(errorMessage(reason));
        } finally {
          setRoutesLoaded(true);
        }
      })
      .catch(reason => {
        if (!active) return;
        setRoutes([]);
        setRouteLoadError(errorMessage(reason));
        setRoutesLoaded(true);
      });
    return () => { active = false; };
  }, [available]);

  useEffect(() => {
    if (!activeRunId || !available) return;
    let stopped = false;
    let timer: number | undefined;
    let pollErrors = 0;
    const MAX_POLL_RETRIES = 3;
    const runId = activeRunId;

    const isNonTransientPollError = (message: string) =>
      /run not found|unknown run|malformed|invalid/i.test(message);

    const poll = async () => {
      try {
        const raw = await invoke<unknown>('agent_run_poll', agentRunPollPayload(runId));
        if (stopped) return;
        const snapshot = parseAgentRunSnapshot(raw);
        if (snapshot.runId !== runId) return;
        pollErrors = 0;
        setRun(previous => (previous && previous.runId === runId ? applyAgentRunSnapshot(previous, snapshot) : previous));
        if (!snapshot.done) {
          timer = window.setTimeout(() => { void poll(); }, AGENT_RUN_POLL_MS);
        }
      } catch (reason) {
        if (stopped) return;
        const message = errorMessage(reason);
        pollErrors += 1;
        if (!isNonTransientPollError(message) && pollErrors <= MAX_POLL_RETRIES) {
          timer = window.setTimeout(() => { void poll(); }, AGENT_RUN_POLL_MS * pollErrors);
          return;
        }
        setRunError(message);
        setRun(previous => (previous && previous.runId === runId ? terminalAgentRunState(previous, 'failed', message) : previous));
      }
    };

    timer = window.setTimeout(() => { void poll(); }, 0);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeRunId, available]);

  useEffect(() => () => {
    startSeqRef.current += 1;
    const active = runRef.current;
    if (active && !active.done) {
      void invoke('agent_run_cancel', agentRunCancelPayload(active.runId)).catch(() => {});
    }
  }, []);

  async function beginRun(
    route: AgentRunRoute,
    prompt: string,
    effort: string | undefined,
    submittedDraft: string,
  ) {
    const seq = ++startSeqRef.current;
    setStarting(true);
    setNotice('');
    setRunError('');
    try {
      const { runId } = await startDirectCompletion({
        invoke: (command, args) => invoke(command, args),
        workspaceId,
        route,
        prompt: withEffortGuidance(prompt, effort),
        effort: undefined,
      });
      if (seq !== startSeqRef.current) return;
      setRun(createAgentRunState(runId));
      setRunPrompt(prompt);
      setRunRouteName(`${route.provider} · ${route.model}`);
      if (draftRef.current === submittedDraft) setDraft('');
    } catch (reason) {
      if (seq !== startSeqRef.current) return;
      setNotice(errorMessage(reason));
    } finally {
      if (seq === startSeqRef.current) setStarting(false);
    }
  }

  useEffect(() => {
    if (!externalBusy && !running && !cancelling) return;
    const interrupt = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (!externalBusy) void cancelRun();
    };
    window.addEventListener('keydown', interrupt);
    return () => window.removeEventListener('keydown', interrupt);
  });

  async function cancelRun() {
    const current = runRef.current;
    if (!available || !current || current.done || cancelling) return;
    setCancelling(true);
    setRunError('');
    try {
      const raw = await invoke<unknown>('agent_run_cancel', agentRunCancelPayload(current.runId));
      setRun(previous => {
        if (!previous || previous.runId !== current.runId) return previous;
        const snapshot = parseAgentRunCancelResult(raw);
        return snapshot && snapshot.runId === previous.runId
          ? applyAgentRunSnapshot(previous, snapshot)
          : terminalAgentRunState(previous, 'cancelled');
      });
    } catch (reason) {
      setRunError(errorMessage(reason));
    } finally {
      setCancelling(false);
    }
  }

  function attach(): Promise<string | undefined> {
    return new Promise(resolve => {
      if (!file.current) { resolve(undefined); return; }
      fileResult.current?.();
      fileResult.current = resolve;
      file.current.click();
    });
  }

  async function readImageFile(selected: File): Promise<string | undefined> {
    if (selected.size > MAX_PASTED_IMAGE_BYTES) {
      setNotice('Choose an image smaller than 10 MB.');
      return undefined;
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(new Error('Could not read the pasted image.'));
        reader.readAsDataURL(selected);
      });
      const comma = dataUrl.indexOf(',');
      const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
      if (!dataBase64) throw new Error('Could not decode the pasted image.');
      const baseName = selected.name && selected.name !== 'image.png'
        ? selected.name
        : `pasted-image-${Date.now()}.png`;
      let name = baseName;
      let suffix = 2;
      while (imagesRef.current.has(name) || contents.current.has(name)) {
        name = `${baseName.replace(/(\.[^.]+)?$/, '')}-${suffix}$1`;
        suffix += 1;
      }
      imagesRef.current.set(name, {
        mediaType: selected.type || 'image/png',
        dataBase64,
      });
      setImagesRevision(value => value + 1);
      setNotice('');
      return name;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not read the pasted image.');
      return undefined;
    }
  }

  async function readFile(selected?: File) {
    const finish = fileResult.current;
    fileResult.current = null;
    if (!selected || !finish) { finish?.(); return; }
    if (selected.type.startsWith('image/')) {
      const name = await readImageFile(selected);
      finish(name);
      return;
    }
    try {
      if (selected.size > RELAY_MAX_BODY) throw new Error('Choose a text file smaller than 8 KB.');
      const text = await selected.text();
      if (text.includes('\0')) throw new Error('Only text files can be added.');
      contents.current.set(selected.name, text);
      setNotice('');
      finish(selected.name);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not read the file.');
      finish();
    }
  }

  function dictate(): Promise<string | undefined> {
    const Recognition = (window as SpeechWindow).SpeechRecognition ?? (window as SpeechWindow).webkitSpeechRecognition;
    if (!Recognition) { setNotice('Voice input is unavailable in this browser.'); return Promise.resolve(undefined); }
    return new Promise(resolve => {
      const session = new Recognition();
      let words = '';
      speech.current = session;
      session.onresult = event => {
        words = Array.from(event.results).filter(result => result.isFinal).map(result => result[0].transcript).join(' ');
      };
      session.onerror = () => setNotice('Microphone access failed. Check browser permissions.');
      session.onend = () => { speech.current = null; resolve(words || undefined); };
      try { session.start(); setNotice(''); }
      catch { speech.current = null; setNotice('Could not start voice input.'); resolve(undefined); }
    });
  }

  function executeSlashCommand(cmdName: string, arg?: string): boolean {
    const target = SLASH_MAP.get(cmdName.trim().toLowerCase());
    if (!target) return false;
    setNotice('');
    if (target.kind === 'prompt') return false;
    if (target.kind === 'nav') {
      onNavigate(target.page);
    } else if (target.kind === 'workbench') {
      onOpenWorkbench?.(target.tab);
    } else if (target.kind === 'mode') {
      onPermissionModeChange?.(target.mode);
    } else if (target.id === 'connect') {
      onOpenConnect?.(arg || undefined);
    } else if (target.id === 'hidebot') {
      onHideBot?.();
    } else if (target.id === 'new') {
      onNewSession?.();
    } else if (target.id === 'clear') {
      onClearSession?.();
    } else if (target.id === 'compact') {
      onCompactSession?.(arg?.trim() || undefined);
    } else if (target.id === 'export') {
      onExportSession?.();
    } else if (target.id === 'pin') {
      onPinSession?.();
    } else if (target.id === 'rewind') {
      onRewindSession?.();
    } else if (target.id === 'undo') {
      onUndoSession?.();
    } else if (target.id === 'help') {
      onOpenShortcuts?.();
    } else if (target.id === 'search') {
      onOpenPalette?.();
    } else if (target.id === 'memory') {
      if (onOpenMemory) onOpenMemory();
      else onNavigate('AI Team');
    }
    return true;
  }

  function applyModelSelection(model: PromptBarModel) {
    const fallback = savedModel ?? DEFAULT_LAST_MODEL;
    const sep = model.key.indexOf('::');
    const prov = sep > 0 ? PREVIEW_PROVIDERS.find(p => p.id === model.key.slice(0, sep)) : undefined;
    const next = selectionFromPromptModel(model, fallback, prov?.label);
    if (next) onPersistModel?.(next);
    if (sep > 0) {
      const provId = model.key.slice(0, sep);
      const modelId = model.key.slice(sep + 2);
      const label = next?.label ?? (prov ? `${prov.label} · ${model.name}` : model.name);
      onEngineSelect?.(provId, modelId, label);
      onModelChange?.(label);
      return;
    }
    onModelChange?.(model.name);
    if (['claude-sub', 'codex-sub', 'gemini-sub', 'opencode-sub'].includes(model.key)) {
      onProviderChange?.(model.key);
    }
  }

  function sendWithCustom(text: string, attachments: string[], model?: PromptBarModel, effort?: string, intent?: 'queue' | 'steer') {
    const parsed = splitSlashCommand(text);
    const command = parsed && customCommandRows.find(row => row.name.toLowerCase() === parsed.cmd.toLowerCase());
    if (!command || !available) return send(text, attachments, model, effort, intent);
    void invoke<string>('custom_command_expand', { repoRoot: activeFolder || null, name: command.name, args: parsed?.rest || '' })
      .then(expanded => { if (!send(expanded, attachments, model, effort, intent)) setDraft(text); })
      .catch(reason => { setNotice(`Could not expand command: ${String(reason)}`); setDraft(text); });
    setDraft('');
    return true;
  }

  function send(text: string, attachments: string[], model?: PromptBarModel, effort?: string, intent?: 'queue' | 'steer') {
    const modelKey = model?.key;
    const parsedSlash = splitSlashCommand(text);
    if (parsedSlash && SLASH_MAP.has(parsedSlash.cmd)) {
      const target = SLASH_MAP.get(parsedSlash.cmd);
      if (target?.kind === 'prompt') {
        text = expandSlashPrompt(parsedSlash.cmd, parsedSlash.rest) ?? text;
      } else if (!attachments.length) {
        executeSlashCommand(parsedSlash.cmd, parsedSlash.rest);
        if (parsedSlash.cmd === '/connect' || !parsedSlash.rest) {
          setDraft('');
          return true;
        }
        // If user supplied follow-up text (e.g. `/browser check this site`), open the target
        // and continue sending the remaining prompt cleanly.
        text = parsedSlash.rest;
      }
    }
    if (!modelKey) {
      setNotice('Select a connected model in the model picker or connect a provider in Settings.');
      return false;
    }
    const expanded = expandAtMentions(text);
    const pastedImages: PastedImage[] = [];
    const textParts: string[] = [expanded];
    for (const name of attachments) {
      const img = imagesRef.current.get(name);
      if (img) pastedImages.push(img);
      const txt = contents.current.get(name);
      if (txt) textParts.push(txt);
    }
    const message = textParts.filter(Boolean).join('\n');
    const maxBytes = onStartSession ? MAX_AGENT_PROMPT_BYTES : RELAY_MAX_BODY;
    if (new TextEncoder().encode(message).byteLength > maxBytes) {
      setNotice(`The message and attachments exceed the ${Math.round(maxBytes / 1024)} KB limit. Remove a file or shorten the draft.`);
      return false;
    }
    const savedKey = savedModel?.modelKey;
    const routePending = Boolean(!routesLoaded && savedKey && !savedKey.includes('::'));
    if (model && !(routePending && model.key !== savedKey)) {
      const fallback = savedModel ?? DEFAULT_LAST_MODEL;
      const sep = model.key.indexOf('::');
      const prov = sep > 0 ? PREVIEW_PROVIDERS.find(p => p.id === model.key.slice(0, sep)) : undefined;
      const next = selectionFromPromptModel(model, fallback, prov?.label);
      if (next) onPersistModel?.(next);
    }
    const dispatch = resolveComposerDispatch({ modelKey, routes: enabledRoutes, available });
    if (dispatch.kind === 'direct') {
      if (externalBusy) {
        setNotice('Wait for the current run to finish before using a direct completion model.');
        return false;
      }
      if (starting || running) return false;
      for (const name of attachments) {
        contents.current.delete(name);
        imagesRef.current.delete(name);
      }
      setNotice('');
      void beginRun(dispatch.route, message, effort, draft);
      return true;
    }
    for (const name of attachments) {
      contents.current.delete(name);
      imagesRef.current.delete(name);
    }
    setNotice('');
    if (onStartSession) {
      const finalPrompt = message || (pastedImages.length > 0 ? 'Describe this image.' : '');
      lastSentPromptRef.current = finalPrompt;
      onStartSession(finalPrompt, effort, pastedImages.length ? pastedImages : undefined, intent);
      setDraft('');
      return true;
    }
    setDraft(message);
    onNavigate('Recent');
    return true;
  }

  const folderControl = (
    <button
      type="button"
      className={`kova-meta-chip kova-meta-chip--folder${!activeFolder ? ' kova-meta-chip--required' : ''}`}
      disabled={pickingFolder}
      title={activeFolder ? `${activeFolder}${folderTrusted ? '' : ' (not trusted yet)'} — click to change folder` : 'Select project folder'}
      onClick={() => void chooseFolder()}
    >
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      </svg>
      <span>{pickingFolder ? 'Opening…' : activeFolderLabel}</span>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
  );

  const canOpenChanges = Boolean(onOpenWorkbench) && (capabilities?.gitReview ?? true);
  const branchControl = branchPill && (
    canOpenChanges ? (
      <button
        type="button"
        className={`kova-branch-pill${branchPill.clean ? '' : ' kova-branch-pill--dirty'}`}
        title={`${branchPill.detail} — open Git Changes`}
        aria-label={`${branchPill.ariaLabel}. Open Git Changes`}
        onClick={() => onOpenWorkbench?.('changes')}
      >
        <span className="kova-branch-dot" aria-hidden="true" />
        <span className="kova-branch-name">{branchPill.label}</span>
      </button>
    ) : (
      <span
        className={`kova-branch-pill kova-branch-pill--static${branchPill.clean ? '' : ' kova-branch-pill--dirty'}`}
        title={branchPill.detail}
        aria-label={branchPill.ariaLabel}
        role="status"
      >
        <span className="kova-branch-dot" aria-hidden="true" />
        <span className="kova-branch-name">{branchPill.label}</span>
      </span>
    )
  );

  const composerMeta = (
    <div className="kova-composer-meta">
      <div className="kova-composer-meta-left">
        {!compactContext && <span className="kova-meta-chip kova-meta-chip--static">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="12" rx="2" />
            <path d="M2 20h20" />
          </svg>
          <span>{available ? 'Local' : 'Preview'}</span>
        </span>}
        {!folderAbove && folderControl}
        {branchControl}
      </div>
      {(() => {
        const modelId = enabledRoutes.find(route => route.id === selectedModelKey)?.model ?? selectedModelKey.split('::')[1];
        const usage = selectedContextUsage(selectedModelKey, modelId || selectedModelKey, sessionUsage);
        if (!usage) return null;
        return (
          <ComposerContextMeter key={selectedModelKey} {...usage}
            {...(!sessionUsage ? { used: 0, breakdown: [0, 0, 0, 0] } : {})} effort={selectedEffort}
            effortGuidance={selectedDirectRoute || resolveModelEffort(selectedModelKey, selectedEffort).guidance
              ? 'KOVA guides the next response. The provider controls native reasoning effort.' : undefined}
            usageActions={sessionUsage?.modelKey === selectedModelKey && sessionUsage.max > 0 && onCompactSession && (
              <button type="button" className="kova-run-link" disabled={externalBusy || usage.compacting} onClick={() => onCompactSession()}>Compact context</button>
            )}>
            {close => <>
              <EffortSelector efforts={effortChoices} index={effortChoices.indexOf(selectedEffort)}
                onChange={index => {
                  const effort = effortChoices[index];
                  setEffortByModel(previous => ({ ...previous, [selectedModelKey]: effort }));
                  onEffortChange?.(effort);
                }} onClose={close} />
            </>}
          </ComposerContextMeter>
        );
      })()}
    </div>
  );

  const composerStatus = (
    <>
      {selectedDirectRoute && (
        <div className="composer-mode-notice" role="status">
          <span>
            <strong>{EXECUTION_MODE_LABEL.direct}</strong> — sends one prompt to the API. Repository tools (read/edit files, run commands) are unavailable.
            {codingPrompt ? ' This looks like a coding request.' : ''}
          </span>
          {toolCapableTarget && (
            <button
              type="button"
              className="composer-run-btn"
              onClick={() => applyModelSelection(toolCapableTarget)}
            >
              Switch to coding tools
            </button>
          )}
        </div>
      )}
      {notice && <p className="composer-notice" role="status">{notice}</p>}
      {starting && <p className="composer-notice" role="status">Starting direct completion…</p>}
    </>
  );

  return <div className="kova-prompt">
    <input ref={file} type="file" accept="image/*,text/*,.md,.json,.csv,.ts,.tsx,.js,.py,.yaml,.yml" hidden
      onChange={event => { void readFile(event.target.files?.[0]); event.target.value = ''; }} />
    {!externalBusy && !starting && !running && !run && welcome}
    {!externalBusy && !starting && !running && !run && welcome && !draft.trim() && (
      <div className="kova-starter-prompts" aria-label="Starter prompts">
        {[
          ['Explore a codebase', 'Explore this codebase and explain its architecture.'],
          ['Fix a bug', 'Help me investigate and fix a bug in this project.'],
          ['Build a feature', 'Help me plan and implement a new feature.'],
          ['Review changes', 'Review the current changes for bugs and risks.'],
        ].map(([label, prompt]) => <button key={label} type="button" onClick={() => setDraft(prompt)}>{label}</button>)}
      </div>
    )}
    {folderAbove && folderControl}
    {compactContext && composerStatus}
    {personas.length > 0 && <label className="kova-persona-picker">Agent persona
      <select value={agentPersona || ''} onChange={e => onAgentPersonaChange?.(e.target.value)}>
        <option value="">Default agent</option>
        {personas.map(p => <option key={p.name} value={p.name} title={p.description}>{p.name}</option>)}
      </select>
    </label>}
    <PromptBar effortInFooter value={draft} onChange={setDraft} placeholder={placeholder}
      sources={sources} commands={visibleCommands} models={promptModels} catalogStatuses={catalogStatuses} modelStatus={[modelsStatus, available && routeLoadError ? `Direct completion routes unavailable (${routeLoadError}).` : ''].filter(Boolean).join(' ')} defaultModel={selectedModelKey}
      busy={running || cancelling || externalBusy}
      onSend={(text, detail) => sendWithCustom(text, detail.attachments, detail.model, selectedEffort)}
      onQueue={externalBusy ? (text, detail) => sendWithCustom(text, detail.attachments, detail.model, selectedEffort, 'queue') : undefined}
      onSteer={externalBusy ? (text, detail) => sendWithCustom(text, detail.attachments, detail.model, selectedEffort, 'steer') : undefined}
      onRecallLastPrompt={() => {
        if (!draft.trim() && lastSentPromptRef.current) setDraft(lastSentPromptRef.current);
      }}
      onCommandSelect={cmd => executeSlashCommand(cmd.name)}
      onStop={() => {
        if (running || cancelling) void cancelRun();
        else onExternalStop?.();
      }}
      onAttach={attach}
      onPasteFile={readImageFile}
      getImage={name => imagesRef.current.get(name)}
      onEditImage={(name, image) => { imagesRef.current.set(name, image); }}
      onDetach={name => { contents.current.delete(name); imagesRef.current.delete(name); }}
      images={Object.fromEntries(imagesRef.current)}
      onDictate={!capabilities || capabilities.voiceInput ? dictate : undefined} onStopDictate={() => speech.current?.stop()}
      onModelChange={applyModelSelection}
      onEffortChange={effort => onEffortChange?.(effort)}
      permissionControl={
        <div className="prompt-bar__perm-wrap" ref={permRef}>
          <button
            type="button"
            className="prompt-bar__perm-btn"
            aria-label="Permission mode"
            title="Permission mode (Shift+Tab to cycle)"
            aria-haspopup="listbox"
            aria-expanded={permOpen}
            data-mode={permissionMode}
            data-bypass={permissionMode === 'bypass' ? 'true' : undefined}
            onMouseDown={e => e.preventDefault()}
            onClick={() => setPermOpen(v => !v)}
          >
            <span className="prompt-bar__perm-dot" aria-hidden="true" />
            <span>{currentPerm.short}</span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
          {permOpen && (
            <div className="prompt-bar__perm-menu" role="listbox" aria-label="Permission modes">
              {PERMISSION_OPTIONS.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  role="option"
                  aria-selected={opt.id === permissionMode}
                  className="prompt-bar__perm-item"
                  onClick={() => {
                    onPermissionModeChange?.(opt.id);
                    setPermOpen(false);
                  }}
                >
                  <span className="prompt-bar__perm-item-head">
                    <span>{opt.label}</span>
                    {opt.id === permissionMode && <span aria-hidden="true">✓</span>}
                  </span>
                  <span className="prompt-bar__perm-item-desc">{opt.desc}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      }
      background="var(--surface)" color="var(--text)" menuBackground="var(--surface)"
      sparkColor="var(--accent)" sparkBoost={0} width={640} radius={18} maxRows={8}
      morphDuration={180} squash={0.04} tilt={0} pressScale={0.96} />
    {composerMeta}
    {!compactContext && composerStatus}
    {run && (
      <section className="composer-run" aria-label="Direct completion response" aria-live="polite">
        <div className="composer-run-head">
          <div>
            <span className="composer-run-eyebrow">{EXECUTION_MODE_LABEL.direct}{runRouteName ? ` · ${runRouteName}` : ''}</span>
            <strong>{agentRunStatusLabel(run.status)}</strong>
          </div>
          {!run.done && (
            <button type="button" className="composer-run-btn" disabled={cancelling} onClick={() => void cancelRun()}>
              {cancelling ? 'Cancelling…' : 'Cancel'}
            </button>
          )}
        </div>
        {run.text
          ? <pre className="composer-run-text">{run.text}</pre>
          : !run.done
            ? <p className="composer-run-placeholder">Waiting for streamed tokens…</p>
            : null}
        {(run.error || runError) && <p className="composer-run-error" role="alert">{run.error ?? runError}</p>}
        <div className="composer-run-foot">
          {run.usage ? <span>{formatAgentRunUsage(run.usage)}</span> : <span>Token usage will appear when reported.</span>}
          {run.done && (
            <div className="composer-run-actions">
              {runPrompt && (
                <button type="button" className="composer-run-btn" onClick={() => {
                  setDraft(runPrompt);
                  setRun(null);
                  setRunError('');
                }}>
                  Reuse prompt
                </button>
              )}
              <button type="button" className="composer-run-btn" onClick={() => {
                setRun(null);
                setRunError('');
              }}>
                Dismiss
              </button>
            </div>
          )}
        </div>
      </section>
    )}
  </div>;
}
