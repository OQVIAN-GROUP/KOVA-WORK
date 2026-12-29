import { useEffect, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  BrainIcon, ChartLineIcon, CloudIcon, ComputerIcon, File01Icon,
  Folder01Icon, GitBranchIcon, HammerIcon, ListTodoIcon, MapsIcon, PencilIcon, PuzzleIcon,
  Search01Icon, SettingsIcon, SparklesIcon, TargetIcon, TerminalIcon, TextAlignLeftIcon,
} from '@hugeicons/core-free-icons';
import { KOVA_THINKING_VERBS, pickThinkingVerb } from './outputLogic.ts';

export { KOVA_THINKING_VERBS, pickThinkingVerb } from './outputLogic.ts';

const ICONS = {
  chart: ChartLineIcon, target: TargetIcon, map: MapsIcon, branch: GitBranchIcon,
  pencil: PencilIcon, gear: SettingsIcon, brain: BrainIcon, hammer: HammerIcon,
  align: TextAlignLeftIcon, sparkles: SparklesIcon, puzzle: PuzzleIcon, checklist: ListTodoIcon,
  cloud: CloudIcon, search: Search01Icon, folder: Folder01Icon, document: File01Icon,
  terminal: TerminalIcon, monitor: ComputerIcon,
};
type IconName = keyof typeof ICONS;
const WORD_ICONS = {
  Charting: 'chart', Scoping: 'target', Mapping: 'map', Threading: 'branch',
  Drafting: 'pencil', Calibrating: 'gear', Weighing: 'brain', Assembling: 'hammer',
  Aligning: 'align', Refining: 'sparkles', Resolving: 'puzzle', Checking: 'checklist',
} satisfies Record<(typeof KOVA_THINKING_VERBS)[number], IconName>;
const TOOL_ICONS = new Map<string, IconName>([
  ['web_search', 'cloud'], ['web_fetch', 'cloud'], ['search_text', 'search'],
  ['list_dir', 'folder'], ['read_file', 'document'], ['write_file', 'pencil'],
  ['edit_file', 'pencil'], ['apply_patch', 'pencil'], ['run_command', 'terminal'],
  ['start_preview', 'monitor'],
]);

function ThinkingIcon({ name }: { name: IconName }) {
  return (
    <span className="kova-thinking-icon" data-icon={name} aria-hidden="true">
      <HugeiconsIcon icon={ICONS[name]} size={16} />
      <span className="kova-thinking-highlight">
        <HugeiconsIcon icon={ICONS[name]} size={16} />
      </span>
    </span>
  );
}

export function KovaThinking({
  startedAt,
  label,
  activity,
  activityTool,
  compact = false,
}: {
  startedAt?: number;
  label?: string;
  activity?: string;
  activityTool?: string;
  compact?: boolean;
}) {
  const [verbTick, setVerbTick] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const start = startedAt ?? Date.now();
    setElapsedSec(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    let ticks = 0;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      ticks += 1;
      setElapsedSec(Math.max(0, Math.floor((Date.now() - start) / 1000)));
      if (ticks % 3 === 0) setVerbTick(prev => prev + 1);
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [startedAt]);

  const verb = pickThinkingVerb(verbTick);
  const toolIcon = activityTool ? TOOL_ICONS.get(activityTool) : undefined;

  if (activity) return (
    <div className="kova-thinking kova-thinking-activity" role="status">
      {toolIcon && <ThinkingIcon key={toolIcon} name={toolIcon} />}
      <span>{activity}</span>
    </div>
  );

  return (
    <div
      className={compact ? 'kova-thinking kova-thinking-compact' : 'kova-thinking'}
      role="status"
      aria-live="polite"
    >
      <ThinkingIcon key={`icon-${verb}`} name={WORD_ICONS[verb]} />
      <span key={verb} className="kova-thinking-verb">{verb}</span>
      {label ? <span className="kova-thinking-meta">· {label}</span> : null}
      <span className="kova-thinking-time">{elapsedSec}s</span>
    </div>
  );
}
