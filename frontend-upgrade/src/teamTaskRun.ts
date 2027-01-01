export function canStartTeamTask(status?: string) {
  return !status || ['failed', 'cancelled', 'interrupted', 'incomplete', 'limited'].includes(status);
}
