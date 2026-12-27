import type { RuntimeHealth, SandboxStatus } from './engineRuntimeIpc.ts';

export function formatSandboxLabel(status: SandboxStatus | null): string {
  if (!status) return 'Checking';
  if (!status.available || status.backend === 'none') return 'Unavailable';
  const active = status.policyEnabled || status.envOverride;
  return active ? `${status.backend} active` : `${status.backend} (off)`;
}

export function summarizeRuntimeHealth(health: RuntimeHealth | null): {
  state: 'live' | 'warn' | 'off';
  label: string;
} {
  if (!health) return { state: 'off', label: 'Offline' };
  const breakers = health.openBreakers.length;
  if (breakers > 0) {
    return {
      state: 'warn',
      label: `${breakers} breaker${breakers === 1 ? '' : 's'} open`,
    };
  }
  if (health.activeRuns > 0) {
    return {
      state: 'live',
      label: `${health.activeRuns} running`,
    };
  }
  return { state: 'live', label: 'Idle' };
}
