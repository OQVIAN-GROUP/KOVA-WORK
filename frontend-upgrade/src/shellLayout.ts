import type { ChatSessionItem } from './chatSessions';
import type { WorkbenchView } from './workbenchLogic';

type ShellLayout = 'start' | 'thread' | 'focus' | 'activity' | 'review' | 'browser' | 'tools' | 'workspace' | 'settings';

export function resolveShellLayout({ inChat, inSettings, hasThread, busy, focused, workbench }: {
  inChat: boolean;
  inSettings: boolean;
  hasThread: boolean;
  busy: boolean;
  focused: boolean;
  workbench: WorkbenchView | null;
}): ShellLayout {
  if (inSettings) return 'settings';
  if (!inChat) return 'workspace';
  if (workbench === 'changes' || workbench === 'diff') return 'review';
  if (workbench === 'browser') return 'browser';
  if (workbench) return 'tools';
  if (busy) return 'activity';
  if (hasThread) return focused ? 'focus' : 'thread';
  return 'start';
}

export function groupThreadsByDate(items: ReadonlyArray<ChatSessionItem>, now = new Date()) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const groups: { label: string; items: ChatSessionItem[] }[] = [
    { label: 'Today', items: [] },
    { label: 'Yesterday', items: [] },
    { label: 'Earlier', items: [] },
  ];
  for (const item of items) {
    const index = item.createdAt >= today.getTime() ? 0 : item.createdAt >= yesterday.getTime() ? 1 : 2;
    groups[index].items.push(item);
  }
  return groups.filter(group => group.items.length > 0);
}

export function recentThreadAge(createdAt: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - createdAt) / 60_000));
  if (minutes < 1) return 'Now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
