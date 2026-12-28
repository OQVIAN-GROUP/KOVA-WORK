export type TaskAgentRequest = {
  workspace: 'company' | 'personal';
  workspaceId: string | null;
  name: string;
  area: string;
  draft: string;
};

export function findTaskAgent<T extends { name: string; department: string }>(
  agents: readonly T[],
  request: Pick<TaskAgentRequest, 'name' | 'area'>,
): T | undefined {
  const name = request.name.trim().toLowerCase();
  const matches = agents.filter(agent => agent.name.trim().toLowerCase() === name);
  if (matches.length === 1) return matches[0];
  const inArea = matches.filter(agent => agent.department === request.area);
  return inArea.length === 1 ? inArea[0] : undefined;
}
