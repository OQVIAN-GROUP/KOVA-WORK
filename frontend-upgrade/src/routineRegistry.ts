type Routine = Record<string, unknown>;
type Registry = Record<string, unknown> & { routines: Routine[] };

export function parseRegistry(raw: unknown): Registry {
  if (!raw || typeof raw !== 'object' || !('routines' in raw) || !Array.isArray(raw.routines) ||
    !raw.routines.every(r => r && typeof r === 'object' && !Array.isArray(r) &&
      (r.enabled === undefined || typeof r.enabled === 'boolean'))) {
    throw new Error('Invalid routine registry. No changes saved.');
  }
  return raw as Registry;
}

export function toggleRoutine(current: Registry, index: number, expected: Routine): Registry {
  const routines = [...current.routines];
  if (!routines[index] || JSON.stringify(routines[index]) !== JSON.stringify(expected)) {
    throw new Error('Routine changed on disk. Refresh before editing.');
  }
  routines[index] = { ...routines[index], enabled: !expected.enabled };
  return { ...current, routines };
}
