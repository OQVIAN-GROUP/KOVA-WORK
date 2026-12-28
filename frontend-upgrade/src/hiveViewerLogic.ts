/** Pure helpers for multi-agent Hive roster, shared board, and memory viewer (#387). */

export interface HiveAgentView {
  id: string;
  name: string;
  role: string;
  status: string;
}

export function parseHiveAgents(raw: unknown): HiveAgentView[] {
  if (!Array.isArray(raw)) return [];
  const out: HiveAgentView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : typeof obj.agentId === 'string' ? obj.agentId.trim() : '';
    if (!id) continue;
    out.push({
      id,
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id,
      role: typeof obj.role === 'string' ? obj.role.trim() : 'agent',
      status: typeof obj.status === 'string' ? obj.status.trim() : 'idle',
    });
  }
  return out;
}

export function formatHiveBoard(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim() || 'Shared board is empty.';
  if (raw == null) return 'Shared board is empty.';
  return JSON.stringify(raw, null, 2);
}

export function formatHiveMemory(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim() || 'No shared memory recorded for this agent.';
  if (raw == null) return 'No shared memory recorded for this agent.';
  return JSON.stringify(raw, null, 2);
}
